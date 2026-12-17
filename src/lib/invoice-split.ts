// ============================================================================
// Invoice Splitting — detect and split multi-invoice PDFs
//
// A batch scan or accountant bundle can contain N separate invoices in ONE
// PDF. Without splitting, the whole document goes to the AI as a single
// "invoice" and the model either extracts the first invoice or blends fields
// across invoices (hallucination). This module provides the deterministic
// half of the split pipeline:
//
//   1. analyzePdfPages()          — per-page text layer analysis (pdfjs)
//   2. detectInvoiceBoundaries()  — conservative, zero-AI-cost boundary
//                                   detection for text-based PDFs
//   3. buildPageRangePdf()        — pdf-lib sub-PDF extraction so each split
//                                   invoice stores only ITS pages as fileData
//   4. sanitizeSplitInvoices()    — guards for the AI-assisted path (scanned
//                                   PDFs, where boundaries come from the
//                                   vision model instead of the text layer)
//
// Design philosophy (matches IBAN/IČO verification + vendor profiles):
// deterministic first, zero AI credits for boundary detection, conservative
// by design — a false NEGATIVE (missed split) degrades to today's behaviour
// (one merged invoice), while a false POSITIVE (wrong split) would corrupt
// data. So boundaries are only drawn where multiple independent signals
// agree.
//
// Server-only module (pdfjs-dist + pdf-lib).
// ============================================================================

import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface PdfPageInfo {
  /** 1-based page number */
  pageNumber: number;
  /** Extracted text-layer content of this page ('' when the page is a scan) */
  text: string;
}

export interface PdfPageAnalysis {
  pageCount: number;
  pages: PdfPageInfo[];
  /** True when enough text was found to trust deterministic boundary detection */
  hasTextLayer: boolean;
}

/** 1-based inclusive page range belonging to one invoice */
export interface PageGroup {
  start: number;
  end: number;
}

/** Hard cap on AI-claimed invoice count — guards against model hallucination */
export const SPLIT_MAX_INVOICES = 15;

// ─────────────────────────────────────────────────────────────────────────────
// 1. Per-page text analysis (pdfjs-dist, same heuristic text ordering as
//    extractTextWithPdfjs in pdf-extractor.ts Path 1)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extract text per page from a PDF buffer.
 *
 * Never throws — on any failure it returns { pageCount: 0, pages: [], hasTextLayer: false }
 * and the caller falls back to the legacy extraction pipeline unchanged.
 */
export async function analyzePdfPages(buffer: Buffer): Promise<PdfPageAnalysis> {
  try {
    const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
    try {
      const workerPath = req.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
      pdfjsLib.GlobalWorkerOptions.workerSrc = workerPath;
    } catch {
      try {
        const pdfPath = req.resolve('pdfjs-dist/legacy/build/pdf.mjs');
        pdfjsLib.GlobalWorkerOptions.workerSrc = pdfPath.replace(/pdf\.mjs$/, 'pdf.worker.mjs');
      } catch {
        pdfjsLib.GlobalWorkerOptions.workerSrc = './pdf.worker.mjs';
      }
    }

    const doc = await pdfjsLib.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true }).promise;
    const pageCount = doc.numPages;
    const pages: PdfPageInfo[] = [];

    // Cap analysis pages to keep parse latency bounded on huge PDFs. Boundary
    // detection only needs the pages; the cap mirrors the vision payload cap.
    const MAX_ANALYZE_PAGES = 20;
    const pagesToAnalyze = Math.min(pageCount, MAX_ANALYZE_PAGES);

    for (let i = 1; i <= pagesToAnalyze; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      let lastY: number | null = null;
      let lastX: number | null = null;
      let pageStr = '';

      for (const item of content.items) {
        const ti = item as { str: string; transform: number[] };
        if (!ti.str || !ti.transform) continue;
        const x = ti.transform[4];
        const y = ti.transform[5];
        if (lastY !== null && Math.abs(y - lastY) > 2) pageStr += '\n';
        else if (lastX !== null && x - lastX > 5) pageStr += ' ';
        pageStr += ti.str;
        lastY = y;
        lastX = x + ti.str.length * 3;
      }
      pages.push({ pageNumber: i, text: pageStr });
    }

    const totalText = pages.reduce((sum, p) => sum + p.text.trim().length, 0);
    // Same threshold as extractPdfContent Path 0 — below this the "text" is
    // usually metadata noise, not a real text layer.
    const hasTextLayer = totalText >= 100;

    return { pageCount, pages, hasTextLayer };
  } catch {
    return { pageCount: 0, pages: [], hasTextLayer: false };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Deterministic boundary detection
// ─────────────────────────────────────────────────────────────────────────────

// Invoice-title keywords (Czech, English, German, French, Spanish, Slovak).
// Diacritic-tolerant (č/c, í/i, ň/ň, ý/y) — some PDF text layers strip accents.
// Word-bounded where the word is also a common label on continuation pages.
const TITLE_PATTERNS: RegExp[] = [
  /\bfaktur[ay]\b/i,
  /da[nň]ov[yý]\s+doklad/i,
  /\btax\s+invoice\b/i,
  /\binvoice\b/i,
  /\brechnung\b/i,
  /\bfacture\b/i,
  /\bfactura\b/i,
];

// Total-amount keywords — the "final amount to pay" block every invoice has.
// Diacritic-tolerant (ú/u, ě/e).
const TOTAL_PATTERNS: RegExp[] = [
  /k\s*[uú]hrad[eě]/i,
  /k\s*uhrad[eě]/i,
  /celkem/i,
  /grand\s+total/i,
  /total\s+due/i,
  /amount\s+due/i,
  /balance\s+due/i,
  /gesamtbetrag/i,
  /gesamtsumme/i,
  /total\s+ttc/i,
  /importe\s+total/i,
  /monto\s+total/i,
  /\btotal\b/i,
];

// Invoice-number keyword prefixes. The number value is captured as the first
// token (within ~30 chars after the keyword) that contains a digit and is at
// least 3 chars long — robust across "Faktura č. 2026001",
// "Invoice Number: INV-2026-042", "Rechnungsnummer 4711", "číslo dokladu 123",
// and text layers with stripped diacritics ("cislo dokladu", "variabilni symbol").
const NUMBER_KEYWORD_PATTERNS: RegExp[] = [
  // Czech / Slovak
  /faktura\s*(?:[cč]\.?|cis\.?|[cč]\.?slo|[cč]is\.?|[cč][ií]slo|number)?\s*[:#]?\s*/i,
  /[cč](?:[ií]slo|islo|is\.?|\.)?\s*dokladu\s*[:#]?\s*/i,
  /variabiln[ií]\s+symbol\s*[:.]?\s*/i,
  /variac(?:n[eé]|ni)\s+symb(?:ol)?\s*[:.]?\s*/i,
  // English
  /invoice\s*(?:#|no\.?|nr\.?|number)?\s*[:#]?\s*/i,
  // German
  /rechnungs(?:nummer|nr\.?|no\.?)\s*[:#]?\s*/i,
  // French
  /num(?:é|e)ro\s+de\s+facture\s*[:#]?\s*/i,
  /facture\s*n[o°]?\s*[:#]?\s*/i,
  // Spanish
  /n[uú]mero\s+de\s+factura\s*[:#]?\s*/i,
  /factura\s*n[o°]?\s*[:#]?\s*/i,
];

// Vendor identity markers — IČO (8 digits, CZ/SK), DIČ/VAT ID, IBAN.
// Diacritic-tolerant (IČO/ICO, DIČ/DIC).
const ICO_PATTERN = /\b(?:[ií][cč]o|[ií][cč])\s*[:.]?\s*(\d[\s]?\d[\s]?\d[\s]?\d[\s]?\d[\s]?\d[\s]?\d[\s]?\d)\b/i;
const VAT_PATTERN = /\b(?:di[cč]|dic|vat\s*(?:id|number|no\.?)?|v\.?u\.?i\.?)\s*[:.]?\s*([A-Z]{2}\s?\d{8,12})\b/i;
const IBAN_PATTERN = /\b([A-Z]{2}\d{2}[A-Z0-9]{10,28})\b/;

interface PageSignals {
  /** Normalized invoice-number candidates found on the page */
  numbers: Set<string>;
  hasTitle: boolean;
  hasTotal: boolean;
  /** Normalized vendor identity markers (IČO digits, VAT ids, IBANs) */
  vendorIds: Set<string>;
}

/** Normalize an invoice-number candidate: uppercase, strip spaces. */
function normalizeNumberToken(token: string): string {
  return token.toUpperCase().replace(/\s+/g, '');
}

/**
 * Extract invoice-number candidates from a page.
 *
 * Strategy: for each NUMBER_KEYWORD match, look at the next ~30 chars and
 * capture the first token that (a) contains a digit, (b) is ≥ 3 chars,
 * (c) isn't a bare year (4 digits starting 19/20 — those are usually dates).
 */
function extractNumberCandidates(text: string): Set<string> {
  const found = new Set<string>();
  for (const kw of NUMBER_KEYWORD_PATTERNS) {
    const kwRegex = new RegExp(kw.source, kw.flags.includes('g') ? kw.flags : kw.flags + 'g');
    let m: RegExpExecArray | null;
    while ((m = kwRegex.exec(text)) !== null) {
      const after = text.slice(m.index + m[0].length, m.index + m[0].length + 30);
      const tokenMatch = after.match(/([A-Za-z0-9][A-Za-z0-9\/\-\.]{2,})/);
      if (!tokenMatch) continue;
      const token = normalizeNumberToken(tokenMatch[1]);
      // Skip pure years (likely a date next to the keyword, not the number)
      if (/^(19|20)\d{2}$/.test(token)) continue;
      // Skip values that are clearly dates like 2026-01-31 (contain full date shape)
      if (/^\d{4}-\d{2}-\d{2}$/.test(token)) continue;
      if (/[0-9]/.test(token)) found.add(token);
    }
  }
  return found;
}

function extractVendorIds(text: string): Set<string> {
  const ids = new Set<string>();
  const ico = text.match(ICO_PATTERN);
  if (ico) ids.add('ICO:' + ico[1].replace(/\s+/g, ''));
  const vat = text.match(VAT_PATTERN);
  if (vat) ids.add('VAT:' + vat[1].replace(/\s+/g, '').toUpperCase());
  const iban = text.match(IBAN_PATTERN);
  if (iban) ids.add('IBAN:' + iban[1].replace(/\s+/g, ''));
  return ids;
}

function computePageSignals(text: string): PageSignals {
  return {
    numbers: extractNumberCandidates(text),
    hasTitle: TITLE_PATTERNS.some((p) => p.test(text)),
    hasTotal: TOTAL_PATTERNS.some((p) => p.test(text)),
    vendorIds: extractVendorIds(text),
  };
}

/**
 * Detect invoice boundaries in a multi-page, text-based PDF.
 *
 * CONSERVATIVE BY DESIGN. A new invoice starts at page P (P ≥ 2) only when
 * one of these strong signals fires:
 *
 *   (A) Invoice number changed — page P and P-1 both carry an invoice-number
 *       candidate and they differ. Multi-page invoices repeat the same number
 *       on continuation pages (or omit it entirely), so a change means a
 *       different document.
 *   (B) Fresh document header — page P has an invoice-title keyword, page P-1
 *       does NOT, AND page P also carries its own invoice number and a
 *       total-amount block (the anatomy of a first page).
 *   (C) Vendor identity changed — both pages carry a vendor identity marker
 *       (IČO / VAT / IBAN), they differ, AND page P has an invoice title.
 *
 * Missed boundaries degrade to today's behaviour (single merged parse) —
 * never worse. Wrong boundaries would corrupt data, so when in doubt: don't.
 *
 * @param pageTexts per-page text, in page order (index 0 = page 1)
 * @returns page groups; always non-empty; length 1 when no split detected
 */
export function detectInvoiceBoundaries(pageTexts: string[]): PageGroup[] {
  const n = pageTexts.length;
  if (n === 0) return [{ start: 1, end: 1 }];

  const signals = pageTexts.map(computePageSignals);
  const groups: PageGroup[] = [{ start: 1, end: 1 }];

  for (let p = 2; p <= n; p++) {
    const cur = signals[p - 1];
    const prev = signals[p - 2];

    // (A) invoice number changed between consecutive pages
    const numberChanged =
      cur.numbers.size > 0 &&
      prev.numbers.size > 0 &&
      ![...cur.numbers].some((num) => prev.numbers.has(num));

    // (B) fresh document header: title appears, previous page had none,
    //     and this page has both its own number and a total block
    const freshHeader = cur.hasTitle && !prev.hasTitle && cur.numbers.size > 0 && cur.hasTotal;

    // (C) vendor identity marker changed and this page looks like a document start
    const vendorChanged =
      cur.vendorIds.size > 0 &&
      prev.vendorIds.size > 0 &&
      ![...cur.vendorIds].some((id) => prev.vendorIds.has(id)) &&
      cur.hasTitle;

    if (numberChanged || freshHeader || vendorChanged) {
      // Start a new group at page P
      groups.push({ start: p, end: p });
    } else {
      // Extend the current group
      groups[groups.length - 1].end = p;
    }
  }

  return groups;
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Sub-PDF building (pdf-lib) — per-invoice fileData
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build a new PDF containing only pages [start, end] (1-based, inclusive)
 * of the source document. Used so each split invoice's stored preview shows
 * exactly the pages belonging to that invoice.
 *
 * Never throws — returns null on failure (encrypted/corrupt PDFs) and the
 * caller falls back to storing the whole original PDF.
 */
export async function buildPageRangePdf(buffer: Buffer, start: number, end: number): Promise<Buffer | null> {
  try {
    const { PDFDocument } = await import('pdf-lib');
    const src = await PDFDocument.load(buffer, { ignoreEncryption: true });
    const pageCount = src.getPageCount();
    if (start < 1 || end < start || end > pageCount) return null;

    const out = await PDFDocument.create();
    const indices: number[] = [];
    for (let i = start - 1; i <= end - 1; i++) indices.push(i);
    const copied = await out.copyPages(src, indices);
    for (const page of copied) out.addPage(page);
    const bytes = await out.save();
    return Buffer.from(bytes);
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Guards for the AI-assisted path (scanned PDFs)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Validate a page list claimed by the vision model for one split invoice.
 *
 * The model is asked to include "pages": [1, 2, ...] in each invoice object.
 * This function sanitizes that claim: integers only, 1..pageCount, deduped,
 * sorted. Returns null when the claim is missing or unusable — the caller
 * then falls back to storing the whole original PDF as fileData.
 */
export function extractPageListFromSplitInvoice(
  entry: Record<string, unknown>,
  pageCount: number,
): number[] | null {
  const raw = entry.pages;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const pages: number[] = [];
  for (const v of raw) {
    const num = typeof v === 'number' ? v : parseInt(String(v), 10);
    if (!Number.isInteger(num) || num < 1 || num > pageCount) return null;
    if (!pages.includes(num)) pages.push(num);
  }
  pages.sort((a, b) => a - b);
  return pages;
}

/**
 * Decide whether an AI-returned split entry represents a real invoice.
 * Entries with neither vendor, nor invoice number, nor any amount are
 * hallucination artifacts and are dropped.
 */
export function isPlausibleSplitInvoice(entry: Record<string, unknown>): boolean {
  const hasVendor = typeof entry.vendor === 'string' && entry.vendor.trim().length > 0;
  const hasNumber = typeof entry.invoiceNumber === 'string' && entry.invoiceNumber.trim().length > 0;
  const hasAmount =
    typeof entry.total === 'number' ||
    typeof entry.amount === 'number' ||
    (typeof entry.total === 'string' && entry.total.trim().length > 0) ||
    (typeof entry.amount === 'string' && entry.amount.trim().length > 0);
  return hasVendor || hasNumber || hasAmount;
}
