import { NextRequest, NextResponse } from 'next/server';
import { Prisma, type Invoice } from '@prisma/client';
import { db } from '@/lib/db';
import { getUserFromRequest, hasFeature, PLAN_LIMITS } from '@/lib/auth';
import { fireWebhook } from '@/lib/webhook';
import { checkMonthlyParseLimit, incrementMonthlyParseCount } from '@/lib/parse-limit';
import { extractIdentityFields, verifyIdentityFields } from '@/lib/verify-fields';
import {
  findVendorProfile,
  checkVendorProfile,
  updateVendorProfile,
  type VendorIdentity,
} from '@/lib/vendor-profiles';
import {
  runValidationRules,
  runVarianceChecks,
  normalizeInvoiceData,
  checkTampering,
  extractImageMetadata,
  buildCustomFieldPrompt,
  evaluateCustomRules,
  DEFAULT_SETTINGS,
  type UserSettings,
  type ImageMetadata,
  type TamperingCheck,
} from '@/lib/invoice-engine';
import { analyzeImageForAiArtifacts } from '@/lib/ai-visual-analysis';
import { geminiVisionCall, geminiChatCall } from '@/lib/gemini';
import { extractPdfText as extractPdfContent } from '@/lib/pdf-extractor';
import { buildVlmPrompt, buildSplitVlmPrompt } from '@/lib/ai-prompts';
import {
  analyzePdfPages,
  detectInvoiceBoundaries,
  buildPageRangePdf,
  extractPageListFromSplitInvoice,
  isPlausibleSplitInvoice,
  SPLIT_MAX_INVOICES,
  type PageGroup,
} from '@/lib/invoice-split';

const ALLOWED_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
const MAX_SIZE = 10 * 1024 * 1024;

/**
 * Detect the actual file type by inspecting magic bytes (file signature).
 *
 * The Content-Type header set by the browser can be spoofed — a malicious
 * user could upload an executable or a polyglot file with a .pdf extension
 * and Content-Type: application/pdf. This function inspects the actual bytes
 * to verify the file is what it claims to be.
 *
 * Returns one of the ALLOWED_TYPES, or 'unknown' if the signature doesn't
 * match any known type.
 *
 * Signature reference: https://en.wikipedia.org/wiki/List_of_file_signatures
 */
function detectFileTypeFromMagicBytes(buf: Buffer): string {
  if (buf.length < 12) return 'unknown';

  // PDF: starts with %PDF- (hex: 25 50 44 46 2D)
  if (
    buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 &&
    buf[3] === 0x46 && buf[4] === 0x2D
  ) {
    return 'application/pdf';
  }

  // JPEG: starts with \xFF\xD8\xFF
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
    return 'image/jpeg';
  }

  // PNG: starts with \x89PNG\r\n\x1A\n (8 bytes)
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
    buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A
  ) {
    return 'image/png';
  }

  // WebP: RIFF....WEBP
  // Bytes 0-3: "RIFF" (52 49 46 46)
  // Bytes 4-7: file size (any)
  // Bytes 8-11: "WEBP" (57 45 42 50)
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return 'image/webp';
  }

  return 'unknown';
}

/**
 * Recursively strip NUL (\u0000) bytes from any string value nested inside
 * objects or arrays. SQLite (and therefore Prisma) rejects strings that
 * contain NUL bytes with a "database disk image is malformed" error.
 * Vision models occasionally emit NUL bytes (especially when OCR'ing
 * scanned PDFs with embedded font subsets), so we sanitize the entire
 * parsed payload before persisting it.
 */
function stripNullBytes(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/\u0000/g, '');
  if (Array.isArray(value)) return value.map(stripNullBytes);
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) result[key] = stripNullBytes(val);
    return result;
  }
  return value;
}

/**
 * Extract invoice fields from prose text (last resort when the AI model
 * doesn't output JSON but writes its analysis as text).
 *
 * Example input: "The vendor is Acme Corp. The invoice number is INV-001.
 * The date is 2026-09-01. The total is $641.24."
 *
 * Looks for patterns like:
 * - "Vendor: Acme Corp" or "vendor is Acme Corp" or "Vendor" ... "Acme Corp"
 * - "Invoice #: INV-001" or "Invoice Number: INV-001"
 * - "Date: 2026-09-01" or "Invoice Date: 2026-09-01"
 * - "Total: $641.24" or "Total: 641.24"
 * - etc.
 */
function extractFieldsFromProse(text: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  // ─── Multilingual field extraction ────────────────────────────────────
  // Matches field labels in English, Czech, German, French, Spanish, and
  // other languages. The patterns look for the label keyword followed by
  // a value (after a colon, equals, or "is").

  // Vendor: English, Czech, Slovak, German, French, Spanish, Italian, Polish, Portuguese
  // Also handles reasoning model format: **Vendor (Dodavatel):** "Alfa Tech s.r.o."
  const vendorPatterns = [
    // Reasoning model format: **Vendor (Dodavatel):** "value" or **Vendor:** value
    /\*{0,2}vendor\s*\(?(?:dodavatel|prodávající|lieferant|fournisseur|proveedor)?\)?\*{0,2}\s*[:=]\s*["']?([A-Za-z][A-Za-z0-9\s&.,ěščřžýáíéúůťďňóöüäëïçàâîûôąćęłńóśźżãõáàéêóô]+?)["']?(?:\s*[.\n,(]|$)/i,
    // Standard format
    /(?:vendor|company|from|supplier|seller)\s*(?:is|:|=)\s*["']?([A-Za-z][A-Za-z0-9\s&.,ěščřžýáíéúůťďňóöüäëïçàâîûôąćęłńóśźżãõáàéêóô]+?)["']?(?:\s*[.\n,]|$)/i,
    // Czech
    /(?:dodavatel|poskytovatel|prodávající)\s*(?:is|:|=|je)?\s*["']?([A-Za-z][A-Za-z0-9\s&.,ěščřžýáíéúůťďňóöüäëïçàâîûôąćęłńóśźż]+?)["']?(?:\s*[.\n,]|$)/i,
    // Slovak
    /(?:dodávateľ|poskytovateľ|predávajúci)\s*(?:is|:|=|je)?\s*["']?([A-Za-z][A-Za-z0-9\s&.,ěščřžýáíéúůťďňóöüäëïçàâîûôąćęłńóśźžľščťžýáíéú]+?)["']?(?:\s*[.\n,]|$)/i,
    // German
    /(?:lieferant|anbieter|rechnung\s+von|verkäufer)\s*(?:is|:|=|ist)?\s*["']?([A-Za-z][A-Za-z0-9\s&.,ěščřžýáíéúůťďňöüäëïçàâîûô]+?)["']?(?:\s*[.\n,]|$)/i,
    // French
    /(?:fournisseur|vendeur|émetteur)\s*(?:est|:|=)?\s*["']?([A-Za-z][A-Za-z0-9\s&.,ěščřžýáíéúůťďňöüäëïçàâîûô]+?)["']?(?:\s*[.\n,]|$)/i,
    // Spanish
    /(?:proveedor|empresa|emisor)\s*(?:es|:|=)?\s*["']?([A-Za-z][A-Za-z0-9\s&.,ěščřžýáíéúůťďňöüäëïçàâîûô]+?)["']?(?:\s*[.\n,]|$)/i,
    // Italian
    /(?:fornitore|venditore|emittente)\s*(?:è|:|=)?\s*["']?([A-Za-z][A-Za-z0-9\s&.,ěščřžýáíéúůťďňöüäëïçàâîûô]+?)["']?(?:\s*[.\n,]|$)/i,
    // Polish
    /(?:dostawca|sprzedawca|wystawca)\s*(?:to|:|=|jest)?\s*["']?([A-Za-z][A-Za-z0-9\s&.,ęąćłńóśźżěščřžýáíéúůťďňöüäëïçàâîûô]+?)["']?(?:\s*[.\n,]|$)/i,
    // Portuguese
    /(?:fornecedor|empresa|emitente|vendedor)\s*(?:é|:|=)?\s*["']?([A-Za-z][A-Za-z0-9\s&.,ěščřžýáíéúůťďňöüäëïçàâîûôãõáàéêóô]+?)["']?(?:\s*[.\n,]|$)/i,
  ];
  for (const p of vendorPatterns) {
    const m = text.match(p);
    if (m) {
      let v = m[1].trim().replace(/^\*+|\*+$/g, '').replace(/^[-*]\s*/, '');
      if (v.length > 1 && !/^(the|this|that|it|a|an|none|null)$/i.test(v)) {
        result.vendor = v;
        break;
      }
    }
  }

  // Invoice number: match patterns in multiple languages
  const invNumPatterns = [
    // Reasoning model format: **Invoice Number (Číslo dokladu):** "202609015"
    /\*{0,2}invoice\s*number\s*\(?(?:číslo\s*dokladu|variabilný\s*symbol|rechnungsnummer|numéro)?\)?\*{0,2}\s*[:=]?\s*["']?([0-9A-Z][0-9A-Z\-\/.]+)["']?/i,
    // English
    /(?:invoice\s*(?:number|#|no))\s*(?:is|:|=)?\s*["']?([A-Z0-9][A-Z0-9\-\/.]+)["']?/i,
    // Czech
    /(?:číslo\s*dokladu|č\.?\s*dokladu|doklad\s*č\.?)\s*[:=]?\s*["']?([0-9A-Z][0-9A-Z\-\/.]+)["']?/i,
    // Slovak
    /(?:číslo\s*dokladu|variabilný\s*symbol|č\.?\s*dokladu)\s*[:=]?\s*["']?([0-9A-Z][0-9A-Z\-\/.]+)["']?/i,
    // German
    /(?:rechnungsnummer|rechnung\s*nr\.?|belegnummer)\s*[:=]?\s*["']?([0-9A-Z][0-9A-Z\-\/.]+)["']?/i,
    // French
    /(?:numéro\s*(?:de\s*)?facture|n°?\s*facture|facture\s*n°?)\s*[:=]?\s*["']?([0-9A-Z][0-9A-Z\-\/.]+)["']?/i,
    // Spanish
    /(?:número\s*de\s*factura|factura\s*n°?)\s*[:=]?\s*["']?([0-9A-Z][0-9A-Z\-\/.]+)["']?/i,
    // Italian
    /(?:numero\s*fattura|fattura\s*n\.?|n\.?\s*fattura)\s*[:=]?\s*["']?([0-9A-Z][0-9A-Z\-\/.]+)["']?/i,
    // Polish
    /(?:numer\s*faktury|faktura\s*nr\.?|nr\.?\s*faktury)\s*[:=]?\s*["']?([0-9A-Z][0-9A-Z\-\/.]+)["']?/i,
    // Portuguese
    /(?:número\s*da\s*nota\s*fiscal|nota\s*fiscal\s*n°?|n°?\s*nota)\s*[:=]?\s*["']?([0-9A-Z][0-9A-Z\-\/.]+)["']?/i,
    // Generic
    /\b(INV[-A-Z0-9\-\/.]+)\b/i,
    /\b(20\d{4,}[-]?\d{2,})\b/i,
  ];
  for (const p of invNumPatterns) {
    const m = text.match(p);
    if (m) {
      result.invoiceNumber = m[1].trim();
      break;
    }
  }

  // Invoice date: multiple languages
  const datePatterns = [
    // English
    /(?:invoice\s*date|date\s*of\s*issue|issue\s*date)\s*(?:is|:|=)\s*["']?(\d{4}-\d{2}-\d{2}|\d{1,2}[.\/]\d{1,2}[.\/]\d{4})["']?/i,
    // Czech / Slovak
    /(?:datum\s*vystavení|datum\s*vydania|datum)\s*[:=]?\s*["']?(\d{1,2}[.\/]\d{1,2}[.\/]\d{4}|\d{4}-\d{2}-\d{2})["']?/i,
    // German
    /(?:rechnungsdatum|datum)\s*[:=]?\s*["']?(\d{1,2}[.\/]\d{1,2}[.\/]\d{4}|\d{4}-\d{2}-\d{2})["']?/i,
    // French
    /(?:date\s*d[ée]mission|date)\s*[:=]?\s*["']?(\d{1,2}[.\/]\d{1,2}[.\/]\d{4}|\d{4}-\d{2}-\d{2})["']?/i,
    // Spanish
    /(?:fecha)\s*[:=]?\s*["']?(\d{1,2}[.\/]\d{1,2}[.\/]\d{4}|\d{4}-\d{2}-\d{2})["']?/i,
    // Italian
    /(?:data\s*(?:emissione|fattura|documento)|data)\s*[:=]?\s*["']?(\d{1,2}[.\/]\d{1,2}[.\/]\d{4}|\d{4}-\d{2}-\d{2})["']?/i,
    // Polish
    /(?:data\s*wystawienia|data)\s*[:=]?\s*["']?(\d{1,2}[.\/]\d{1,2}[.\/]\d{4}|\d{4}-\d{2}-\d{2})["']?/i,
    // Portuguese
    /(?:data\s*(?:emissão|emissao)|data)\s*[:=]?\s*["']?(\d{1,2}[.\/]\d{1,2}[.\/]\d{4}|\d{4}-\d{2}-\d{2})["']?/i,
    // Generic
    /(?:date|datum)\s*[:=]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[.\/]\d{1,2}[.\/]\d{4})/i,
  ];
  for (const p of datePatterns) {
    const m = text.match(p);
    if (m) {
      // Normalize date to YYYY-MM-DD
      let dateStr = m[1];
      // If DD.MM.YYYY or DD/MM/YYYY, convert
      const dmyMatch = dateStr.match(/^(\d{1,2})[.\/](\d{1,2})[.\/](\d{4})$/);
      if (dmyMatch) {
        dateStr = `${dmyMatch[3]}-${dmyMatch[2].padStart(2,'0')}-${dmyMatch[1].padStart(2,'0')}`;
      }
      result.invoiceDate = dateStr;
      break;
    }
  }

  // Due date: multiple languages
  const dueDatePatterns = [
    /(?:due\s*date|date\s*due)\s*(?:is|:|=)\s*["']?(\d{4}-\d{2}-\d{2}|\d{1,2}[.\/]\d{1,2}[.\/]\d{4})["']?/i,
    // Czech / Slovak
    /(?:datum\s*splatnosti|splatnosť|splatnost)\s*[:=]?\s*["']?(\d{1,2}[.\/]\d{1,2}[.\/]\d{4}|\d{4}-\d{2}-\d{2})["']?/i,
    // German
    /(?:fälligkeitsdatum|fällig\s*am|zahlbar\s*bis)\s*[:=]?\s*["']?(\d{1,2}[.\/]\d{1,2}[.\/]\d{4}|\d{4}-\d{2}-\d{2})["']?/i,
    // French
    /(?:date\s*d[ée]chéance|échéance)\s*[:=]?\s*["']?(\d{1,2}[.\/]\d{1,2}[.\/]\d{4}|\d{4}-\d{2}-\d{2})["']?/i,
    // Spanish
    /(?:fecha\s*vencimiento|vencimiento|vence)\s*[:=]?\s*["']?(\d{1,2}[.\/]\d{1,2}[.\/]\d{4}|\d{4}-\d{2}-\d{2})["']?/i,
    // Italian
    /(?:scadenza|data\s*scadenza)\s*[:=]?\s*["']?(\d{1,2}[.\/]\d{1,2}[.\/]\d{4}|\d{4}-\d{2}-\d{2})["']?/i,
    // Polish
    /(?:termin\s*platności|termin\s*platnosci|płatne\s*do)\s*[:=]?\s*["']?(\d{1,2}[.\/]\d{1,2}[.\/]\d{4}|\d{4}-\d{2}-\d{2})["']?/i,
    // Portuguese
    /(?:data\s*vencimento|vencimento)\s*[:=]?\s*["']?(\d{1,2}[.\/]\d{1,2}[.\/]\d{4}|\d{4}-\d{2}-\d{2})["']?/i,
  ];
  for (const p of dueDatePatterns) {
    const m = text.match(p);
    if (m) {
      let dateStr = m[1];
      const dmyMatch = dateStr.match(/^(\d{1,2})[.\/](\d{1,2})[.\/](\d{4})$/);
      if (dmyMatch) {
        dateStr = `${dmyMatch[3]}-${dmyMatch[2].padStart(2,'0')}-${dmyMatch[1].padStart(2,'0')}`;
      }
      result.dueDate = dateStr;
      break;
    }
  }

  // Amount (subtotal): multiple languages
  const amountPatterns = [
    /(?:subtotal|amount\s*(?:excl|net))\s*(?:is|:|=)\s*["']?[\$€£ Kč]*\s*([\d.,]+)\s*["']?/i,
    // Czech / Slovak
    /(?:základ|základ\s*daně|bez\s*DPH)\s*[:=]?\s*["']?([\d.,]+)\s* Kč?/i,
    // German
    /(?:betrag|netto|zwischensumme)\s*[:=]?\s*["']?€?\s*([\d.,]+)/i,
    // French
    /(?:montant\s*HT|sous-total|base\s*imposable)\s*[:=]?\s*["']?€?\s*([\d.,]+)/i,
    // Spanish
    /(?:base\s*imponible|subtotal|importe\s*base)\s*[:=]?\s*["']?[\$€]?\s*([\d.,]+)/i,
    // Italian
    /(?:imponibile|totale\s*imponibile|subtotale)\s*[:=]?\s*["']?€?\s*([\d.,]+)/i,
    // Polish
    /(?:wartość\s*netto|netto|podstawa)\s*[:=]?\s*["']?([\d.,]+)\s*zł?/i,
    // Portuguese
    /(?:valor\s*líquido|base\s*de\s*cálculo|subtotal)\s*[:=]?\s*["']?R?\$?\s*([\d.,]+)/i,
  ];
  for (const p of amountPatterns) {
    const m = text.match(p);
    if (m) {
      // Parse number (handle European format: 27.500,00 vs US: 27,500.00)
      let numStr = m[1].replace(/\s/g, '');
      // If it has both . and , → European format (. = thousands, , = decimal)
      if (numStr.includes('.') && numStr.includes(',')) {
        numStr = numStr.replace(/\./g, '').replace(',', '.');
      } else if (numStr.includes(',') && !numStr.includes('.')) {
        // Could be European decimal (27500,00) or US thousands (27,500)
        // If 2 digits after comma, treat as decimal
        const parts = numStr.split(',');
        if (parts[1] && parts[1].length <= 2) {
          numStr = numStr.replace(',', '.');
        } else {
          numStr = numStr.replace(/,/g, '');
        }
      }
      const val = parseFloat(numStr);
      if (!isNaN(val) && val > 0) {
        result.amount = val;
        break;
      }
    }
  }

  // VAT: multiple languages
  const vatPatterns = [
    /(?:vat|tax)\s*(?:is|:|=)\s*["']?[\$€£ Kč]*\s*([\d.,]+)\s*["']?/i,
    // Czech / Slovak
    /(?:dph|daň\s*z\s*přidané\s*hodnoty)\s*[:=]?\s*["']?([\d.,]+)\s* Kč?/i,
    // German
    /(?:mwst|ust\.?|umsatzsteuer)\s*[:=]?\s*["']?€?\s*([\d.,]+)/i,
    // French
    /(?:tva|taxe)\s*[:=]?\s*["']?€?\s*([\d.,]+)/i,
    // Spanish
    /(?:iva|impuesto)\s*[:=]?\s*["']?[\$€]?\s*([\d.,]+)/i,
    // Italian
    /(?:iva|imposta)\s*[:=]?\s*["']?€?\s*([\d.,]+)/i,
    // Polish
    /(?:vat|podatek\s*vat|ptu)\s*[:=]?\s*["']?([\d.,]+)\s*zł?/i,
    // Portuguese
    /(?:iva|imposto)\s*[:=]?\s*["']?R?\$?\s*([\d.,]+)/i,
  ];
  for (const p of vatPatterns) {
    const m = text.match(p);
    if (m) {
      let numStr = m[1].replace(/\s/g, '');
      if (numStr.includes('.') && numStr.includes(',')) {
        numStr = numStr.replace(/\./g, '').replace(',', '.');
      } else if (numStr.includes(',') && !numStr.includes('.')) {
        const parts = numStr.split(',');
        if (parts[1] && parts[1].length <= 2) {
          numStr = numStr.replace(',', '.');
        } else {
          numStr = numStr.replace(/,/g, '');
        }
      }
      const val = parseFloat(numStr);
      if (!isNaN(val)) {
        result.vatAmount = val;
        break;
      }
    }
  }

  // Total: multiple languages
  const totalPatterns = [
    /(?:^|\n|\.\s)(?:grand\s*)?total\s*(?:is|:|=)\s*["']?[\$€£ Kč]*\s*([\d.,]+)\s*["']?/i,
    // Czech / Slovak
    /(?:celkem|celková\s*částka|celkom)\s*(?:k\s*úhradě|k\s*úhrade)?\s*[:=]?\s*["']?([\d.,]+)\s* Kč?/i,
    // German
    /(?:gesamt|gesamtbetrag|endbetrag|summe|rechnungsbetrag)\s*[:=]?\s*["']?€?\s*([\d.,]+)/i,
    // French
    /(?:total\s*TTC|total\s*à\s*payer|montant\s*TTC|net\s*à\s*payer)\s*[:=]?\s*["']?€?\s*([\d.,]+)/i,
    // Spanish
    /(?:total|importe\s*total|total\s*a\s*pagar)\s*[:=]?\s*["']?[\$€]?\s*([\d.,]+)/i,
    // Italian
    /(?:totale|importo\s*totale|totale\s*da\s*pagare)\s*[:=]?\s*["']?€?\s*([\d.,]+)/i,
    // Polish
    /(?:razem|do\s*zapłaty|kwota\s*brutto)\s*[:=]?\s*["']?([\d.,]+)\s*zł?/i,
    // Portuguese
    /(?:total|valor\s*total|total\s*a\s*pagar)\s*[:=]?\s*["']?R?\$?\s*([\d.,]+)/i,
  ];
  for (const p of totalPatterns) {
    const m = text.match(p);
    if (m) {
      let numStr = m[1].replace(/\s/g, '');
      if (numStr.includes('.') && numStr.includes(',')) {
        numStr = numStr.replace(/\./g, '').replace(',', '.');
      } else if (numStr.includes(',') && !numStr.includes('.')) {
        const parts = numStr.split(',');
        if (parts[1] && parts[1].length <= 2) {
          numStr = numStr.replace(',', '.');
        } else {
          numStr = numStr.replace(/,/g, '');
        }
      }
      const val = parseFloat(numStr);
      if (!isNaN(val) && val > 0) {
        result.total = val;
        break;
      }
    }
  }
  // If no total found, try to compute from amount + vat
  if (!result.total && result.amount && result.vatAmount) {
    const amt = result.amount as number;
    const vat = result.vatAmount as number;
    result.total = Math.round((amt + vat) * 100) / 100;
  }

  // Currency: detect from symbols and codes
  if (text.includes('Kč') || text.includes('CZK')) result.currency = 'CZK';
  else if (text.includes('€') || text.includes('EUR')) result.currency = 'EUR';
  else if (text.includes('$') || text.includes('USD')) result.currency = 'USD';
  else if (text.includes('£') || text.includes('GBP')) result.currency = 'GBP';
  else if (text.includes('zł') || text.includes('PLN')) result.currency = 'PLN';
  else if (text.includes('SEK') || text.includes('kr')) result.currency = 'SEK';
  else if (text.includes('NOK')) result.currency = 'NOK';
  else if (text.includes('DKK')) result.currency = 'DKK';
  else if (text.includes('HUF') || text.includes('Ft')) result.currency = 'HUF';
  else if (text.includes('RON') || text.includes('lei')) result.currency = 'RON';
  else if (text.includes('¥') || text.includes('JPY')) result.currency = 'JPY';
  else if (text.includes('R$') || text.includes('BRL')) result.currency = 'BRL';
  else {
    const currMatch = text.match(/(?:currency|měna|währung|devise|moneda|valuta|moeda)\s*[:=]?\s*(CZK|EUR|USD|GBP|JPY|CAD|AUD|CHF|PLN|SEK|NOK|DKK|HUF|RON|BRL)/i);
    if (currMatch) result.currency = currMatch[1].toUpperCase();
  }

  // Confidence
  result.confidence = 0.7;
  result.fieldConfidence = {
    vendor: result.vendor ? 0.7 : 0,
    invoiceNumber: result.invoiceNumber ? 0.7 : 0,
    invoiceDate: result.invoiceDate ? 0.7 : 0,
    dueDate: result.dueDate ? 0.7 : 0,
    amount: result.amount ? 0.7 : 0,
    vatAmount: result.vatAmount ? 0.7 : 0,
    total: result.total ? 0.7 : 0,
    currency: result.currency ? 0.8 : 0,
  };

  return result;
}

function extractPdfMetadata(buffer: Buffer): Record<string, unknown> | null {
  // Simple PDF metadata extraction from raw bytes
  // Look for /CreationDate, /Producer, /Creator, /ModDate in PDF cross-reference
  try {
    const text = buffer.toString('latin1');
    const meta: Record<string, unknown> = {};

    const extractField = (pattern: RegExp, key: string) => {
      const match = text.match(pattern);
      if (match) {
        meta[key] = match[1].trim();
      }
    };

    extractField(/\/CreationDate\s*\(([^)]*)\)/, 'CreationDate');
    extractField(/\/CreationDate\s*([^/\]\s]+)/, 'CreationDate');
    extractField(/\/Producer\s*\(([^)]*)\)/, 'Producer');
    extractField(/\/Producer\s*([^/\]\s]+)/, 'Producer');
    extractField(/\/Creator\s*\(([^)]*)\)/, 'Creator');
    extractField(/\/Creator\s*([^/\]\s]+)/, 'Creator');
    extractField(/\/ModDate\s*\(([^)]*)\)/, 'ModDate');
    extractField(/\/ModDate\s*([^/\]\s]+)/, 'ModDate');
    extractField(/\/Author\s*\(([^)]*)\)/, 'Author');
    extractField(/\/Author\s*([^/\]\s]+)/, 'Author');

    return Object.keys(meta).length > 0 ? meta : null;
  } catch {
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Shared post-extraction pipeline (single invoice AND split invoices)
// ═══════════════════════════════════════════════════════════════════════════
//
// Invoice splitting runs the SAME per-invoice pipeline for every invoice it
// detects — validation rules, variance checks, identity checksums (IBAN
// mod-97 / IČO mod-11), vendor-profile verification, duplicate detection,
// approval rules, custom rules, audit log, webhook. The helpers below were
// extracted verbatim from the former inline POST code so the single-invoice
// path and every split invoice get identical treatment — no drift.

type VisionContent = Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;

/**
 * Extract a JSON object from a raw AI response (single-invoice or split schema).
 *
 * Handles: markdown fences, reasoning-model thinking-leak prefixes, the
 * {"vendor": anchor heuristic, first/last brace fallback, markdown residue,
 * and the prose-salvage last resort (extractFieldsFromProse).
 * Returns null when nothing usable can be recovered.
 */
function extractJsonObjectFromResponse(responseText: string): Record<string, unknown> | null {
  let cleanResponse = responseText;

  // Strategy 1: Extract from markdown code fences (```json ... ```)
  const fenceMatch = cleanResponse.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenceMatch) {
    cleanResponse = fenceMatch[1].trim();
  }

  // Strategy 2: find the ACTUAL JSON object — the {"vendor anchor, else the
  // first { ... last } span (also matches the split schema {"invoices": [...]}).
  if (!fenceMatch) {
    const jsonStartMatch = cleanResponse.match(/\{\s*"vendor"\s*:/);
    if (jsonStartMatch && jsonStartMatch.index !== undefined) {
      const lastBrace = cleanResponse.lastIndexOf('}');
      if (lastBrace > jsonStartMatch.index) {
        cleanResponse = cleanResponse.slice(jsonStartMatch.index, lastBrace + 1);
      }
    } else {
      const firstBrace = cleanResponse.indexOf('{');
      const lastBrace = cleanResponse.lastIndexOf('}');
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        cleanResponse = cleanResponse.slice(firstBrace, lastBrace + 1);
      }
    }
  }

  // Strategy 3: remove common thinking prefixes
  cleanResponse = cleanResponse.replace(/^[\s\S]*?(?=\{)/, (match) => {
    const beforeJson = match.trim();
    if (beforeJson.length < 5) return match;
    if (/the user wants|I need to|I should|I will|I'll|I'm going to|Let me|The user is/i.test(beforeJson)) {
      return '';
    }
    return match;
  });

  // Clean up any remaining markdown
  cleanResponse = cleanResponse.replace(/```json\s*/g, '').replace(/```\s*$/g, '').trim();

  try {
    return JSON.parse(cleanResponse) as Record<string, unknown>;
  } catch {
    const jsonRegex = /\{[\s\S]*\}/;
    const jsonMatch = responseText.match(jsonRegex);
    if (jsonMatch) {
      try {
        return JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      } catch {
        const prose = extractFieldsFromProse(responseText);
        return Object.keys(prose).length > 0 ? prose : null;
      }
    }
    const prose = extractFieldsFromProse(responseText);
    return Object.keys(prose).length > 0 ? prose : null;
  }
}

/**
 * Clean one parsed invoice object (from any schema): thinking-leak values,
 * non-string coercion, European→US number conversion for numeric fields,
 * missing-total fallbacks (amount+VAT, line items), VAT-rate/amount confusion.
 * Mutates and returns the same object — same code the route used inline.
 */
function cleanParsedInvoice(parsed: Record<string, unknown>): Record<string, unknown> {
  // ─── Post-parse cleanup: detect and fix thinking-leak field values ──
  const THINKING_LEAK_PATTERNS = /^(high|low|medium|none|n\/a|not found|unknown|the vendor is|the invoice number is|confidence:?\s)/i;
  const stringFields = ['vendor', 'invoiceNumber', 'invoiceDate', 'dueDate', 'currency'];
  for (const field of stringFields) {
    if (typeof parsed[field] === 'string') {
      const val = (parsed[field] as string).trim();
      // Check for thinking leaks
      if (THINKING_LEAK_PATTERNS.test(val) || val.toLowerCase() === 'high confidence') {
        console.warn(`[parse] Detected thinking-leak in field "${field}": "${val}" → setting to null`);
        parsed[field] = null;
      }
      // Check for "The vendor is X" pattern → extract X
      const prefixMatch = val.match(/^the\s+(?:vendor|invoice\s+number|date|currency)\s+is\s+(.+)/i);
      if (prefixMatch) {
        parsed[field] = prefixMatch[1].trim();
      }
    }
  }

  // ─── Coerce non-string fields to strings (defensive) ──────────────
  for (const field of stringFields) {
    const val = parsed[field];
    if (val === null || val === undefined) continue;
    if (typeof val === 'string') continue;
    if (Array.isArray(val)) {
      parsed[field] = typeof val[0] === 'string' ? val[0] : String(val[0] ?? '');
      console.warn(`[parse] Coerced ${field} from array to string: ${JSON.stringify(val)} → ${parsed[field]}`);
    } else if (typeof val === 'object') {
      const v = val as Record<string, unknown>;
      const candidate = v.name ?? v.vendor ?? v.company ?? v.value ?? '';
      parsed[field] = typeof candidate === 'string' ? candidate : String(candidate ?? '');
      console.warn(`[parse] Coerced ${field} from object to string: ${JSON.stringify(val)} → ${parsed[field]}`);
    } else {
      parsed[field] = String(val);
      console.warn(`[parse] Coerced ${field} from ${typeof val} to string: ${val} → ${parsed[field]}`);
    }
  }

  // ─── Fix European number format in numeric fields ─────────────────
  const numericFields = ['amount', 'vatAmount', 'total'];
  for (const field of numericFields) {
    if (typeof parsed[field] === 'string') {
      const strVal = parsed[field] as string;
      let cleaned = strVal;

      // Step 1: Remove currency symbols and labels
      cleaned = cleaned
        .replace(/[€$£¥Kč\sczk]/gi, '')
        .trim();

      // Step 2: Detect format
      const lastComma = cleaned.lastIndexOf(',');
      const lastDot = cleaned.lastIndexOf('.');

      if (lastComma > lastDot) {
        cleaned = cleaned.replace(/\./g, '');
        cleaned = cleaned.replace(/,/g, '.');
      } else if (lastDot > lastComma) {
        cleaned = cleaned.replace(/,/g, '');
      }

      const num = parseFloat(cleaned);
      if (!isNaN(num)) {
        parsed[field] = num;
        console.warn(`[parse] Converted field "${field}" from string "${strVal}" to number ${num} (cleaned: ${cleaned})`);
      } else {
        console.warn(`[parse] Could not parse number from "${strVal}" (cleaned: ${cleaned})`);
      }
    }
  }

  // ─── Fallback: compute total from amount + VAT if total is missing ──
  if (typeof parsed.total !== 'number' || parsed.total === null) {
    const amt = typeof parsed.amount === 'number' ? parsed.amount : null;
    const vat = typeof parsed.vatAmount === 'number' ? parsed.vatAmount : null;
    if (amt !== null && vat !== null) {
      const computedTotal = Math.round((amt + vat) * 100) / 100;
      parsed.total = computedTotal;
      console.warn(`[parse] Total was missing — computed from amount(${amt}) + vat(${vat}) = ${computedTotal}`);
    } else if (amt !== null && vat === null) {
      parsed.total = amt;
      console.warn(`[parse] Total was missing — using amount(${amt}) as total (no VAT extracted)`);
    }
  }

  // ─── Fallback: compute total from line items if still missing ──────
  if (typeof parsed.total !== 'number' || parsed.total === null) {
    if (Array.isArray(parsed.lineItems) && parsed.lineItems.length > 0) {
      const lineTotal = (parsed.lineItems as Array<Record<string, unknown>>).reduce((sum: number, item: Record<string, unknown>) => {
        const qty = typeof item.quantity === 'number' ? item.quantity : 1;
        const price = typeof item.unitPrice === 'number' ? item.unitPrice : 0;
        return sum + (qty * price);
      }, 0);
      if (lineTotal > 0) {
        parsed.total = Math.round(lineTotal * 100) / 100;
        console.warn(`[parse] Total was missing — computed from ${parsed.lineItems.length} line items = ${parsed.total}`);
      }
    }
  }

  // ─── Detect VAT rate mistaken for VAT amount ───────────────────────
  if (typeof parsed.vatAmount === 'number' && typeof parsed.total === 'number' && parsed.total > 0) {
    const vat = parsed.vatAmount as number;
    const total = parsed.total as number;
    if (vat > 0 && vat <= 100 && vat < total * 0.01) {
      const possibleRates = [21, 20, 19, 15, 10, 25, 12, 5, 0];
      for (const rate of possibleRates) {
        if (Math.abs(vat - rate) < 0.5) {
          const calculatedVat = Math.round(total * rate / (100 + rate) * 100) / 100;
          console.warn(`[parse] VAT ${vat} looks like rate ${rate}%, not amount. Recalculated VAT amount: ${calculatedVat} (from total ${total})`);
          parsed.vatAmount = calculatedVat;
          parsed.amount = Math.round((total - calculatedVat) * 100) / 100;
          break;
        }
      }
    }
  }

  return parsed;
}

/** Overall confidence from a parsed invoice (parsed.confidence, else the
 *  fieldConfidence average, else the historical 0.8 default). */
function computeOverallConfidence(parsed: Record<string, unknown>): number {
  const fieldConfidence = parsed.fieldConfidence as Record<string, number> | undefined;
  return typeof parsed.confidence === 'number'
    ? Math.min(1, Math.max(0, parsed.confidence as number))
    : (fieldConfidence
      ? Object.values(fieldConfidence).reduce((a, b) => a + b, 0) / Object.values(fieldConfidence).length
      : 0.8);
}

/** Per-invoice filename for a split: "batch.pdf" → "batch [p.2-3].pdf". */
function makeSplitFileName(original: string, start: number, end: number): string {
  const extMatch = original.match(/\.pdf$/i);
  const base = extMatch ? original.slice(0, original.length - extMatch[0].length) : original;
  const ext = extMatch ? extMatch[0].toLowerCase() : '.pdf';
  const range = start === end ? `p.${start}` : `p.${start}-${end}`;
  return `${base} [${range}]${ext}`;
}

/** Context shared by every invoice processed in one request (single or split). */
interface InvoiceProcessContext {
  authUserId: string;
  user: { plan: string };
  userSettings: UserSettings;
  enabledCustomFields: Array<{ name: string }>;
  fileMimeType: string;
  fileMetadata: Record<string, unknown> | ImageMetadata | null;
  /** Original image base64 — only set for image uploads (visual AI artifact check). */
  imageBase64ForVisualCheck: string | null;
  emailSource: boolean;
  emailFromAddress: string | null;
  emailFromName: string | null;
  emailSubject: string | null;
  emailDate: string | null;
  pendingReviewId: string | null;
  addDebugLog: (step: string, data: unknown) => void;
}

interface InvoiceProcessOptions {
  parsed: Record<string, unknown>;
  overallConfidence: number;
  fileName: string;
  fileDataBase64: string;
  processingTime: number;
  splitMeta: { from: string; pages: string; index: number; total: number } | null;
}

interface InvoiceProcessResult {
  invoice: Invoice;
  duplicateCheckResult: { isDuplicate: boolean; duplicateCount: number } | null;
  approvalCheckResult: { approvalStatus: string; matchedRuleId: string | null } | null;
  tamperingCheck: TamperingCheck;
}

/**
 * Run the full per-invoice pipeline for ONE cleaned extraction: validation
 * rules → variance checks → normalization → tampering → identity checksums →
 * vendor-profile check → save → duplicate detection → vendor-profile update →
 * approval workflow → custom rules → audit log → webhook.
 *
 * Also increments the monthly parse counter per SAVED invoice — a split PDF
 * with N invoices consumes N parses, which is the fair accounting model
 * (each invoice is a real parse of real data).
 */
async function processAndSaveInvoice(
  ctx: InvoiceProcessContext,
  opts: InvoiceProcessOptions,
): Promise<InvoiceProcessResult> {
  const { parsed, overallConfidence } = opts;

  // ---- Validation Rules Engine ----
  const validationResults = runValidationRules(
    {
      vendor: parsed.vendor as string | null,
      invoiceNumber: parsed.invoiceNumber as string | null,
      invoiceDate: parsed.invoiceDate as string | null,
      dueDate: parsed.dueDate as string | null,
      amount: typeof parsed.amount === 'number' ? parsed.amount : null,
      vatAmount: typeof parsed.vatAmount === 'number' ? parsed.vatAmount : null,
      total: typeof parsed.total === 'number' ? parsed.total : null,
      lineItems: Array.isArray(parsed.lineItems) ? parsed.lineItems as Array<{ description?: string; quantity?: number; unitPrice?: number }> : null,
    },
    ctx.userSettings.validationRules,
  );

  // ---- Variance Tolerance Checking ----
  const varianceChecks = runVarianceChecks(
    {
      amount: typeof parsed.amount === 'number' ? parsed.amount : null,
      total: typeof parsed.total === 'number' ? parsed.total : null,
      vatAmount: typeof parsed.vatAmount === 'number' ? parsed.vatAmount : null,
      lineItems: Array.isArray(parsed.lineItems) ? parsed.lineItems as Array<{ quantity?: number; unitPrice?: number; unitTotal?: number }> : null,
    },
    ctx.userSettings.varianceThresholds,
  );

  // ---- Automatic Data Normalization ----
  const normalized = normalizeInvoiceData({
    vendor: parsed.vendor as string | null,
    invoiceDate: parsed.invoiceDate as string | null,
    dueDate: parsed.dueDate as string | null,
    amount: typeof parsed.amount === 'number' ? parsed.amount : null,
    total: typeof parsed.total === 'number' ? parsed.total : null,
    currency: parsed.currency as string | null,
  });

  // ---- Metadata Tampering Detection (PDF + Image EXIF + AI patterns) ----
  const metadataTamperingCheck = checkTampering(ctx.fileMetadata, ctx.fileMimeType, {
    invoiceDate: parsed.invoiceDate as string | null,
    vendor: parsed.vendor as string | null,
  });

  // ---- AI Visual Artifact Detection (VLM-based, for image files only) ----
  let visualAiCheck: TamperingCheck | null = null;
  if (ctx.fileMimeType.startsWith('image/') && ctx.imageBase64ForVisualCheck) {
    visualAiCheck = await analyzeImageForAiArtifacts(ctx.imageBase64ForVisualCheck, ctx.fileMimeType);
  }

  let tamperingCheck = metadataTamperingCheck;
  if (visualAiCheck) {
    const mergedChecks = [...metadataTamperingCheck.checks, ...visualAiCheck.checks];
    tamperingCheck = {
      isSuspicious: metadataTamperingCheck.isSuspicious || visualAiCheck.isSuspicious,
      checks: mergedChecks,
    };
  }

  // Extract custom field values if present
  const customFieldValues: Record<string, unknown> = {};
  if (ctx.enabledCustomFields.length > 0) {
    for (const cf of ctx.enabledCustomFields) {
      if (parsed[cf.name] !== undefined) {
        customFieldValues[cf.name] = parsed[cf.name];
      }
    }
  }

  // Stamp email provenance onto customFields
  if (ctx.emailSource) {
    customFieldValues.source = 'email';
    if (ctx.emailFromAddress) customFieldValues.emailFromAddress = ctx.emailFromAddress;
    if (ctx.emailFromName) customFieldValues.emailFromName = ctx.emailFromName;
    if (ctx.emailSubject) customFieldValues.emailSubject = ctx.emailSubject;
    if (ctx.emailDate) customFieldValues.emailDate = ctx.emailDate;
    if (ctx.pendingReviewId) customFieldValues.pendingReviewId = ctx.pendingReviewId;
  }

  // Stamp split provenance (invoice-splitting) onto customFields
  if (opts.splitMeta) {
    customFieldValues.splitFrom = opts.splitMeta.from;
    customFieldValues.splitPages = opts.splitMeta.pages;
    customFieldValues.splitIndex = opts.splitMeta.index;
    customFieldValues.splitTotal = opts.splitMeta.total;
  }

  // ─── Deterministic identity verification (IBAN / IČO) ───────────────
  const identityFields = extractIdentityFields({
    customFields: customFieldValues,
    rawExtraction: parsed as Record<string, unknown>,
  });
  const identityChecks = verifyIdentityFields(identityFields);

  // ─── Vendor profile check (deterministic, no AI) ────────────────────
  const pickStrField = (keys: string[]): string | null => {
    for (const k of keys) {
      const v = (parsed as Record<string, unknown>)[k];
      if (typeof v === 'string' && v.trim()) return v;
    }
    return null;
  };
  const vendorIdentity: VendorIdentity = {
    vendorName: (parsed.vendor as string) || null,
    vatId: identityFields.vatId,
    iban: identityFields.iban,
    ico: identityFields.ico,
    email: pickStrField(['email', 'emailAddress']),
    phone: pickStrField(['phone', 'phone_number', 'telephone']),
    address: pickStrField(['address', 'vendorAddress']),
  };
  let vendorProfileChecks: import('@/lib/invoice-engine').ValidationRuleResult[] = [];
  try {
    if (vendorIdentity.vendorName) {
      const profile = await findVendorProfile(ctx.authUserId, vendorIdentity);
      if (profile) {
        vendorProfileChecks = checkVendorProfile(
          profile,
          vendorIdentity,
          typeof parsed.total === 'number' ? parsed.total : (typeof parsed.amount === 'number' ? parsed.amount : null),
          (parsed.currency as string) || null,
        );
      }
    }
  } catch {
    // Vendor profiles are best-effort — never block the parse.
  }

  // Combine validation + variance into full results
  const fullValidationResults = {
    ...validationResults,
    rules: [...validationResults.rules, ...identityChecks, ...vendorProfileChecks],
    varianceChecks,
    tamperingCheck,
  };

  // Determine overall validation status
  let validationStatus = validationResults.status;
  if (varianceChecks.some((v) => v.status === 'reject')) validationStatus = 'fail';
  else if (varianceChecks.some((v) => v.status === 'warn') && validationStatus === 'pass') validationStatus = 'warning';
  if (tamperingCheck.isSuspicious) validationStatus = 'fail';
  if (identityChecks.some((c) => c.severity === 'error')) validationStatus = 'fail';
  else if (identityChecks.some((c) => c.severity === 'warning') && validationStatus === 'pass') validationStatus = 'warning';
  if (vendorProfileChecks.some((c) => c.severity === 'error')) validationStatus = 'fail';
  else if (vendorProfileChecks.some((c) => c.severity === 'warning') && validationStatus === 'pass') validationStatus = 'warning';

  // ─── NULL byte sanitization ──────────────────────────────────────────
  const sanitizedParsed = stripNullBytes(parsed) as Record<string, unknown>;
  const sanitizedVendor = (sanitizedParsed.vendor as string) || null;
  const sanitizedInvNumber = (sanitizedParsed.invoiceNumber as string) || null;
  const sanitizedInvDate = (sanitizedParsed.invoiceDate as string) || null;
  const sanitizedDueDate = (sanitizedParsed.dueDate as string) || null;
  const sanitizedCurrency = (sanitizedParsed.currency as string) || 'USD';
  const fieldConfidence = parsed.fieldConfidence as Record<string, number> | undefined;
  const sanitizedFieldConfidence = fieldConfidence ? stripNullBytes(fieldConfidence) : fieldConfidence;
  const sanitizedRawExtraction = stripNullBytes(parsed);
  const sanitizedLineItems = parsed.lineItems ? stripNullBytes(parsed.lineItems) : parsed.lineItems;
  const sanitizedValidationResults = stripNullBytes(fullValidationResults);
  const sanitizedCustomFieldValues = Object.keys(customFieldValues).length > 0 ? stripNullBytes(customFieldValues) as Record<string, unknown> : customFieldValues;
  const sanitizedNormalized = stripNullBytes(normalized) as { vendor?: string; invDate?: string; dueDate?: string; amount?: number | null; total?: number | null; currency?: string };
  const sanitizedFileMetadata = ctx.fileMetadata ? stripNullBytes(ctx.fileMetadata) : ctx.fileMetadata;

  ctx.addDebugLog('ai_response_parsed', {
    vendor: sanitizedVendor,
    invNumber: sanitizedInvNumber,
    invDate: sanitizedInvDate,
    total: sanitizedParsed.total,
    confidence: overallConfidence,
  });

  // Save to database
  const invoice = await db.invoice.create({
    data: {
      userId: ctx.authUserId,
      filename: opts.fileName,
      vendor: sanitizedVendor,
      invNumber: sanitizedInvNumber,
      invDate: sanitizedInvDate,
      dueDate: sanitizedDueDate,
      amount: typeof sanitizedParsed.amount === 'number' ? sanitizedParsed.amount : null,
      vatAmount: typeof sanitizedParsed.vatAmount === 'number' ? sanitizedParsed.vatAmount : null,
      total: typeof sanitizedParsed.total === 'number' ? sanitizedParsed.total : null,
      currency: sanitizedCurrency,
      status: validationStatus === 'fail' ? 'review' : validationStatus === 'warning' ? 'review' : overallConfidence >= 0.85 ? 'done' : 'review',
      confidence: overallConfidence,
      fieldConfidence: sanitizedFieldConfidence ? JSON.parse(JSON.stringify(sanitizedFieldConfidence)) : Prisma.JsonNull,
      rawExtraction: JSON.parse(JSON.stringify(sanitizedRawExtraction)),
      lineItems: Array.isArray(sanitizedLineItems) ? JSON.parse(JSON.stringify(sanitizedLineItems)) : Prisma.JsonNull,
      validationResults: JSON.parse(JSON.stringify(sanitizedValidationResults)),
      validationStatus,
      normalizedVendor: sanitizedNormalized.vendor || null,
      normalizedInvDate: sanitizedNormalized.invDate || null,
      normalizedDueDate: sanitizedNormalized.dueDate || null,
      normalizedAmount: sanitizedNormalized.amount,
      normalizedTotal: sanitizedNormalized.total,
      normalizedCurrency: sanitizedNormalized.currency,
      pdfMetadata: sanitizedFileMetadata ? JSON.parse(JSON.stringify(sanitizedFileMetadata)) : Prisma.JsonNull,
      processingTime: Math.round(opts.processingTime * 100) / 100,
      customFields: Object.keys(sanitizedCustomFieldValues).length > 0 ? JSON.parse(JSON.stringify(sanitizedCustomFieldValues)) : Prisma.JsonNull,
      fileData: opts.fileDataBase64,
      fileType: ctx.fileMimeType,
      fileDataExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
  });

  // ─── Increment the hard monthly parse counter (per saved invoice) ───
  await incrementMonthlyParseCount(ctx.authUserId);

  // ---- Duplicate Detection ----
  let duplicateCheckResult: { isDuplicate: boolean; duplicateCount: number } | null = null;
  if (hasFeature(ctx.user.plan, 'duplicate_detection') && invoice.vendor && invoice.total !== null && invoice.invDate) {
    const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const duplicates = await db.invoice.findMany({
      where: {
        userId: ctx.authUserId,
        id: { not: invoice.id },
        vendor: invoice.vendor,
        total: invoice.total,
        invDate: invoice.invDate,
        createdAt: { gte: new Date(ninetyDaysAgo) },
      },
      take: 5,
    });
    if (duplicates.length > 0) {
      await db.invoice.update({ where: { id: invoice.id }, data: { isDuplicate: true } });
      await db.auditLog.create({
        data: {
          userId: ctx.authUserId,
          invoiceId: invoice.id,
          action: 'uploaded',
          details: { filename: opts.fileName, confidence: overallConfidence, flaggedAsDuplicate: true, duplicateCount: duplicates.length },
        },
      });
      duplicateCheckResult = { isDuplicate: true, duplicateCount: duplicates.length };
    } else {
      duplicateCheckResult = { isDuplicate: false, duplicateCount: 0 };
    }
  }

  // ─── Vendor profile update (weighted vote; deterministic, no AI) ─────
  try {
    await updateVendorProfile(
      ctx.authUserId,
      vendorIdentity,
      invoice.total ?? (typeof invoice.amount === 'number' ? invoice.amount : null),
      invoice.currency,
    );
  } catch {
    // Vendor profiles are best-effort — never block the parse.
  }

  // ---- Approval Workflow ----
  let approvalCheckResult: { approvalStatus: string; matchedRuleId: string | null } | null = null;
  if (hasFeature(ctx.user.plan, 'approval_workflows')) {
    const rules = await db.approvalRule.findMany({
      where: { userId: ctx.authUserId, active: true },
      orderBy: { createdAt: 'desc' },
    });
    const total = invoice.total ?? 0;

    const matching = rules.filter((rule) => {
      const min = rule.minAmount ?? -Infinity;
      const max = rule.maxAmount ?? Infinity;
      const amountMatch = total >= min && total <= max;
      const currencyMatch = !rule.currency ||
        (invoice.currency?.toUpperCase() === rule.currency.toUpperCase());
      const vendorMatch = !rule.vendor ||
        (invoice.vendor && invoice.vendor.toLowerCase().includes(rule.vendor.toLowerCase()));
      return amountMatch && currencyMatch && vendorMatch;
    });

    let approvalStatus = 'none';
    let matchedRuleId: string | null = null;
    const blockRule = matching.find((r) => r.action === 'block');
    const flagRule = matching.find((r) => r.action === 'flag_for_review');
    const autoRule = matching.find((r) => r.action === 'auto_approve');
    if (blockRule) {
      approvalStatus = 'blocked';
      matchedRuleId = blockRule.id;
    } else if (flagRule) {
      approvalStatus = 'pending_review';
      matchedRuleId = flagRule.id;
    } else if (autoRule) {
      approvalStatus = 'auto_approved';
      matchedRuleId = autoRule.id;
    }

    if (approvalStatus !== 'none') {
      const updateData: Record<string, unknown> = { approvalStatus, approvalRuleId: matchedRuleId };
      if (approvalStatus === 'auto_approved') {
        const existingCustomFields = (invoice.customFields as Record<string, unknown> | null) ?? {};
        updateData.customFields = {
          ...existingCustomFields,
          reviewed: true,
          reviewedAt: new Date().toISOString(),
          autoApproved: true,
        };
        if (!invoice.lifecycleStatus || invoice.lifecycleStatus === '' || invoice.lifecycleStatus === 'pending') {
          updateData.lifecycleStatus = 'approved';
        }
      }
      await db.invoice.update({ where: { id: invoice.id }, data: updateData });
    }
    approvalCheckResult = { approvalStatus, matchedRuleId };
  }

  // ---- Custom Validation Rules (Pro+ user-defined IF/THEN rules) ────────
  let customRuleResults: Array<{ ruleId: string; ruleName: string; action: string; matchedConditions: string[] }> = [];
  if (hasFeature(ctx.user.plan, 'custom_validation_rules')) {
    const customRules = await db.customRule.findMany({
      where: { userId: ctx.authUserId, active: true },
      orderBy: { createdAt: 'desc' },
    });

    if (customRules.length > 0) {
      const customMatches = evaluateCustomRules(
        customRules.map((r) => ({
          id: r.id,
          name: r.name,
          conditionJson: r.conditionJson,
          action: r.action,
        })),
        {
          vendor: sanitizedVendor,
          invNumber: sanitizedInvNumber,
          invDate: sanitizedInvDate,
          dueDate: sanitizedDueDate,
          amount: typeof sanitizedParsed.amount === 'number' ? sanitizedParsed.amount : null,
          vatAmount: typeof sanitizedParsed.vatAmount === 'number' ? sanitizedParsed.vatAmount : null,
          total: typeof sanitizedParsed.total === 'number' ? sanitizedParsed.total : null,
          currency: sanitizedCurrency,
        },
      );

      if (customMatches.length > 0) {
        customRuleResults = customMatches;

        const newRuleResults = customMatches.map((m) => {
          const severity: 'warning' | 'error' = m.action === 'flag_as_warning' ? 'warning' : 'error';
          return {
            rule: `custom:${m.ruleName}`,
            severity,
            message: `Custom rule "${m.ruleName}" matched: ${m.matchedConditions.join('; ')}.${m.action === 'block' ? ' This invoice is BLOCKED from approval.' : ''}`,
            field: 'custom',
          };
        });

        const existingResults = (invoice.validationResults as { rules?: Array<{ rule: string; severity: string; message: string; field?: string }> } | null) ?? { rules: [] };
        const mergedRules = [...(existingResults.rules || []), ...newRuleResults];

        let newValidationStatus = validationStatus;
        if (newRuleResults.some((r) => r.severity === 'error')) {
          newValidationStatus = 'fail';
        } else if (newRuleResults.some((r) => r.severity === 'warning') && newValidationStatus === 'pass') {
          newValidationStatus = 'warning';
        }

        const blockMatch = customMatches.find((m) => m.action === 'block');
        const updateData: Record<string, unknown> = {
          validationResults: { ...existingResults, rules: mergedRules },
          validationStatus: newValidationStatus,
          status: newValidationStatus === 'fail' ? 'review' : newValidationStatus === 'warning' ? 'review' : (invoice.status || 'review'),
        };
        if (blockMatch) {
          updateData.approvalStatus = 'blocked';
          updateData.approvalRuleId = blockMatch.ruleId;
          if (approvalCheckResult) {
            approvalCheckResult.approvalStatus = 'blocked';
            approvalCheckResult.matchedRuleId = blockMatch.ruleId;
          } else {
            approvalCheckResult = { approvalStatus: 'blocked', matchedRuleId: blockMatch.ruleId };
          }
        }

        await db.invoice.update({ where: { id: invoice.id }, data: updateData });

        await db.auditLog.create({
          data: {
            userId: ctx.authUserId,
            invoiceId: invoice.id,
            action: 'custom_rule_matched',
            details: {
              matches: customMatches.map((m) => ({
                ruleId: m.ruleId,
                ruleName: m.ruleName,
                action: m.action,
                matchedConditions: m.matchedConditions,
              })),
            },
          },
        });
      }
    }
  }

  // ---- Audit Log (always) ----
  if (!duplicateCheckResult?.isDuplicate) {
    await db.auditLog.create({
      data: {
        userId: ctx.authUserId,
        invoiceId: invoice.id,
        action: 'uploaded',
        details: { filename: opts.fileName, confidence: overallConfidence },
      },
    });
  }

  // Fire webhook: invoice.parsed
  fireWebhook(ctx.authUserId, 'invoice.parsed', {
    invoiceId: invoice.id,
    vendor: invoice.vendor,
    total: invoice.total,
    currency: invoice.currency,
    status: invoice.status,
    approvalStatus: approvalCheckResult?.approvalStatus ?? 'none',
    lifecycleStatus: invoice.lifecycleStatus,
    confidence: invoice.confidence,
    filename: invoice.filename,
  }).catch(() => {});

  return { invoice, duplicateCheckResult, approvalCheckResult, tamperingCheck };
}

/** Build the per-invoice API response object (identical shape for single and
 *  split invoices — split consumers get an array of these). */
function buildInvoiceResponse(
  invoice: Invoice,
  duplicateCheckResult: { isDuplicate: boolean; duplicateCount: number } | null,
  approvalCheckResult: { approvalStatus: string; matchedRuleId: string | null } | null,
  tamperingCheck: TamperingCheck,
) {
  return {
    id: invoice.id,
    filename: invoice.filename,
    vendor: invoice.vendor,
    invoiceNumber: invoice.invNumber,
    invoiceDate: invoice.invDate,
    dueDate: invoice.dueDate,
    amount: invoice.amount,
    vatAmount: invoice.vatAmount,
    total: invoice.total,
    currency: invoice.currency,
    status: invoice.status,
    confidence: invoice.confidence,
    fieldConfidence: invoice.fieldConfidence,
    lineItems: invoice.lineItems,
    createdAt: invoice.createdAt,
    validationResults: invoice.validationResults,
    validationStatus: invoice.validationStatus,
    normalizedData: {
      vendor: invoice.normalizedVendor,
      invDate: invoice.normalizedInvDate,
      dueDate: invoice.normalizedDueDate,
      amount: invoice.normalizedAmount,
      total: invoice.normalizedTotal,
      currency: invoice.normalizedCurrency,
    },
    tamperingCheck,
    processingTime: invoice.processingTime,
    customFields: invoice.customFields,
    isDuplicate: duplicateCheckResult?.isDuplicate ?? invoice.isDuplicate,
    approvalStatus: approvalCheckResult?.approvalStatus ?? invoice.approvalStatus,
    duplicateCheck: duplicateCheckResult,
    approvalCheck: approvalCheckResult,
  };
}

export async function POST(req: NextRequest) {
  const startTime = Date.now();

  // ─── Debug log collector ───────────────────────────────────────────────
  // Users with `debugEnabled` get a full trace of every step of the parse
  // pipeline (PDF extraction, cascade calls, AI response, post-processing)
  // persisted to ParseDebugLog. This is invaluable for diagnosing "the AI
  // returned nothing" tickets without asking the user to re-upload.
  let debugEnabled = false;
  let debugAuthUserId: string | null = null;
  const debugLogs: Array<{ timestamp: string; step: string; data: unknown }> = [];
  const addDebugLog = (step: string, data: unknown) => {
    if (debugEnabled) {
      debugLogs.push({ timestamp: new Date().toISOString(), step, data });
      console.warn(`[parse-debug] ${step}:`, typeof data === 'string' ? data.slice(0, 200) : data);
    }
  };
  let debugFileName: string | null = null;
  let debugFileType: string | null = null;
  let _debugLogSaved = false;

  // Hoisted so the catch block can read it for the pending_retry fallback.
  let buffer: Buffer | undefined;

  try {
    const auth = await getUserFromRequest(req);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized. Please sign in.' }, { status: 401 });
    }

    // Check plan limits
    const user = await db.user.findUnique({ where: { id: auth.userId } });
    if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 });

    debugEnabled = user.debugEnabled === true;
    debugAuthUserId = auth.userId;
    addDebugLog('parse_start', { debugEnabled });

    // Frozen account check — admin can freeze accounts for abuse prevention
    if (!user.active) {
      return NextResponse.json(
        { error: user.frozenReason || 'Your account has been frozen. Please contact support.', code: 'ACCOUNT_FROZEN' },
        { status: 403 },
      );
    }

    // ─── Hard monthly parse limit ────────────────────────────────────
    // Uses a persistent counter on the User model — if a Free user parses
    // 15 invoices, deletes them all, they STILL can't parse more this month.
    // Counter resets on the 1st of each month (checked at runtime).
    const parseLimit = await checkMonthlyParseLimit(auth.userId, user.plan);
    if (!parseLimit.allowed) {
      return NextResponse.json(
        { error: parseLimit.message || `Monthly limit reached (${parseLimit.count}/${parseLimit.limit}). Resets on the 1st of next month.`, code: 'MONTHLY_LIMIT_REACHED' },
        { status: 429 },
      );
    }

    // Load user settings for custom fields and validation rules
    const userSettings: UserSettings = (user.settings as unknown as UserSettings) || DEFAULT_SETTINGS;
    const customFields = userSettings.customFields?.filter((f) => f.enabled) || [];
    const customFieldPrompt = buildCustomFieldPrompt(customFields);
    const VLM_PROMPT = buildVlmPrompt(customFieldPrompt);

    const formData = await req.formData();
    const file = formData.get('file');

    // ─── Email source provenance ────────────────────────────────────────
    // When the request comes from the email approval flow (or future
    // auto-approval webhook), the caller passes email metadata as FormData
    // fields. We stamp these onto the Invoice at creation time so the
    // "From Email" badge shows up regardless of which path triggered parse.
    //
    // Fields (all optional):
    //   emailSource         — 'true' to mark this invoice as email-originated
    //   emailFromAddress    — sender email address
    //   emailFromName       — sender display name
    //   emailSubject        — email subject line
    //   emailDate           — ISO date string when email was received
    //   pendingReviewId     — ID of the PendingReview record this came from
    const emailSource = formData.get('emailSource') === 'true';
    const emailFromAddress = (formData.get('emailFromAddress') as string | null) || null;
    const emailFromName = (formData.get('emailFromName') as string | null) || null;
    const emailSubject = (formData.get('emailSubject') as string | null) || null;
    const emailDate = (formData.get('emailDate') as string | null) || null;
    const pendingReviewId = (formData.get('pendingReviewId') as string | null) || null;

    if (!file || !(file instanceof File)) {
      return NextResponse.json({ error: 'No file provided. Send a file in the "file" field.' }, { status: 400 });
    }

    if (!ALLOWED_TYPES.has(file.type)) {
      return NextResponse.json({ error: 'Invalid file type. Accepted: PDF, JPEG, PNG, WebP.' }, { status: 400 });
    }

    if (file.size > MAX_SIZE) {
      return NextResponse.json({ error: 'File too large. Maximum size is 10MB.' }, { status: 400 });
    }

    // ─── Filename sanitization (defense-in-depth) ──────────────────────
    // Strip everything except [A-Za-z0-9_.\-] — defends against CRLF header
    // injection and path traversal. Also reject suspicious extensions.
    const sanitizedName = (file.name || 'invoice').replace(/[^\w.\-]/g, '_').slice(0, 100);
    if (/\.(exe|bat|cmd|sh|php|js|html?|svg|swf|jar|apk|dll|so)$/i.test(sanitizedName)) {
      return NextResponse.json(
        { error: 'Suspicious filename extension. Upload rejected.' },
        { status: 400 },
      );
    }

    debugFileName = sanitizedName;
    debugFileType = file.type;
    addDebugLog('file_received', { filename: sanitizedName, fileType: file.type, fileSize: file.size });

    buffer = Buffer.from(await file.arrayBuffer());
    const base64 = buffer.toString('base64');

    // ─── Magic byte validation ────────────────────────────────────────
    // The Content-Type header is set by the browser and can be spoofed.
    // Verify the actual file content matches the claimed MIME type by
    // inspecting the first few bytes (file signature).
    //
    // Signatures:
    //   PDF:   %PDF- (25 50 44 46 2D)
    //   JPEG:  \xFF\xD8\xFF
    //   PNG:   \x89PNG\r\n\x1A\n (89 50 4E 47 0D 0A 1A 0A)
    //   WebP:  RIFF....WEBP (52 49 46 46 ?? ?? ?? ?? 57 45 42 50)
    //
    // Rejects polyglot files, MIME-type spoofing, and corrupted uploads
    // that could crash pdfjs-dist or the image parser.
    const detectedType = detectFileTypeFromMagicBytes(buffer);
    if (detectedType !== file.type) {
      console.warn(`[parse] Magic byte mismatch: claimed=${file.type} detected=${detectedType}`);
      return NextResponse.json(
        { error: `File content does not match its claimed type. Claimed ${file.type}, but file signature indicates ${detectedType}. Upload rejected for security.` },
        { status: 400 },
      );
    }

    // ─── PDF JavaScript detection ─────────────────────────────────────
    // PDFs can contain embedded JavaScript (/JS, /JavaScript, /OpenAction,
    // /AA entries). When rendered inline, this JS executes in the user's
    // session context. As defense-in-depth (we also force Content-Disposition:
    // attachment on the download endpoint), scan for these markers and reject.
    if (file.type === 'application/pdf') {
      const pdfText = buffer.toString('latin1');
      const jsPatterns: Array<{ pattern: RegExp; label: string }> = [
        { pattern: /\/JS\s*\(/g, label: '/JS' },
        { pattern: /\/JavaScript\s*\(/g, label: '/JavaScript' },
        { pattern: /\/JavaScript\s*\//g, label: '/JavaScript (ref)' },
        { pattern: /\/OpenAction\s*\(/g, label: '/OpenAction' },
        { pattern: /\/AA\s*\(/g, label: '/AA (additional actions)' },
      ];
      const detected = jsPatterns.find((p) => p.pattern.test(pdfText));
      if (detected) {
        console.warn(`[parse] PDF with embedded JavaScript detected (${detected.label}). Rejecting upload.`);
        return NextResponse.json(
          {
            error: 'PDF contains embedded JavaScript or auto-launch actions. For security, such PDFs cannot be uploaded. Please remove the embedded scripts and try again.',
            reason: 'pdf_embedded_js',
            pattern: detected.label,
          },
          { status: 400 },
        );
      }
    }

    // ─── Image resizing for vision models ──────────────────────────────
    // Vision providers reject payloads over ~2MB and time out on huge
    // images. resizeForVisionAI downsamples to a max long edge of 1568px
    // and re-encodes as JPEG q85 — well under every provider's limit.
    // For PDFs we keep the raw buffer (the PDF extractor handles images).
    let visionBuffer: Buffer = buffer;
    let visionMimeType = file.type;
    if (file.type.startsWith('image/')) {
      const { resizeForVisionAI } = await import('@/lib/image-resize');
      const resized = await resizeForVisionAI(buffer, file.type);
      visionBuffer = resized.buffer;
      visionMimeType = resized.mimeType;
      addDebugLog('image_resized', { originalSize: buffer.length, resizedSize: visionBuffer.length, mimeType: visionMimeType });
    }
    const visionBase64 = visionBuffer.toString('base64');
    const dataUri = `data:${visionMimeType};base64,${visionBase64}`;

    // ── Metadata extraction for tampering detection ──
    let fileMetadata: Record<string, unknown> | ImageMetadata | null = null;
    if (file.type === 'application/pdf') {
      fileMetadata = extractPdfMetadata(buffer);
    } else if (file.type.startsWith('image/')) {
      fileMetadata = await extractImageMetadata(buffer, file.type);
    }

    // ═══════════════════════════════════════════════════════════════════
    // Invoice splitting — multi-invoice PDF detection
    // ═══════════════════════════════════════════════════════════════════
    // One uploaded PDF may contain SEVERAL separate invoices (batch scans,
    // accountant bundles, scan-to-email jobs). Without splitting, the whole
    // document is parsed as ONE invoice and the model either extracts the
    // first invoice or blends fields across invoices.
    //
    // Two split strategies, deterministic-first:
    //   S1 (text PDFs):  per-page text analysis → conservative boundary
    //                    detection → zero AI calls for the boundaries, one
    //                    extraction call per detected invoice.
    //   S2 (scans):       no text layer → ONE vision call with all page
    //                    images in page order; the model detects the
    //                    boundaries and returns {"invoices": [...]}.
    //
    // Both paths run every detected invoice through the SAME per-invoice
    // pipeline (validation, identity checksums, vendor profiles, duplicates,
    // approvals) and consume one parse per SAVED invoice.
    // Everything below is best-effort: on any failure we fall through to the
    // legacy single-invoice extraction unchanged.
    if (file.type === 'application/pdf') {
      const analysis = await analyzePdfPages(buffer);
      addDebugLog('split_page_analysis', {
        pageCount: analysis.pageCount,
        hasTextLayer: analysis.hasTextLayer,
        perPageTextLength: analysis.pages.map((p) => p.text.length),
      });

      const remainingParses = parseLimit.limit - parseLimit.count;

      // Shared per-invoice context for every invoice in this request
      const invoiceCtx: InvoiceProcessContext = {
        authUserId: auth.userId,
        user: { plan: user.plan },
        userSettings,
        enabledCustomFields: customFields,
        fileMimeType: file.type,
        fileMetadata,
        imageBase64ForVisualCheck: null, // PDFs never run the image visual-AI check
        emailSource,
        emailFromAddress,
        emailFromName,
        emailSubject,
        emailDate,
        pendingReviewId,
        addDebugLog,
      };

      // ── S1: text-based multi-invoice PDF — deterministic boundaries ──
      if (analysis.hasTextLayer) {
        const groups = detectInvoiceBoundaries(analysis.pages.map((p) => p.text));
        addDebugLog('split_boundary_detection', {
          mode: 'text',
          groups: groups.map((g) => `${g.start}-${g.end}`),
        });

        if (groups.length > 1) {
          if (remainingParses < groups.length) {
            return NextResponse.json(
              {
                error: `This PDF contains ${groups.length} separate invoices, but you only have ${remainingParses} parse${remainingParses === 1 ? '' : 's'} left this month (limit ${parseLimit.limit}). Each invoice in a multi-invoice PDF consumes one parse. Upgrade your plan or wait for the 1st of next month.`,
                code: 'SPLIT_LIMIT_EXCEEDED',
                detectedInvoices: groups.length,
                remaining: remainingParses,
                limit: parseLimit.limit,
              },
              { status: 422 },
            );
          }

          console.warn(`[parse] Splitting text PDF into ${groups.length} invoices: ${groups.map((g) => `p.${g.start}-${g.end}`).join(', ')}`);
          const splitInvoices: ReturnType<typeof buildInvoiceResponse>[] = [];
          const splitErrors: string[] = [];

          for (let g = 0; g < groups.length; g++) {
            const group = groups[g];
            const groupLabel = group.start === group.end ? `page ${group.start}` : `pages ${group.start}-${group.end}`;
            const groupStart = Date.now();
            try {
              const groupText = analysis.pages
                .slice(group.start - 1, group.end)
                .map((p) => p.text)
                .join('\n--- Page Break ---\n');
              const normalizedText = groupText
                .replace(/(\d)\s(\d{3}),(\d{2})/g, '$1$2.$3')
                .replace(/(\d)\.(\d{3}),(\d{2})/g, '$1$2.$3')
                .replace(/(\d),(\d{2})\b/g, '$1.$2');
              const textPrompt = VLM_PROMPT + '\n\n--- EXTRACTED PDF TEXT ---\n' + normalizedText;
              addDebugLog(`split_invoice_${g + 1}_start`, { pages: groupLabel, textLength: normalizedText.length });

              let groupResponseText: string;
              try {
                groupResponseText = await geminiChatCall(
                  'You are an invoice parser. Extract all fields and return ONLY valid JSON.',
                  [{ role: 'user', content: textPrompt }],
                );
              } catch (textErr) {
                addDebugLog(`split_invoice_${g + 1}_text_failed`, { error: textErr instanceof Error ? textErr.message : String(textErr) });
                const visionTextContent: VisionContent = [
                  { type: 'text', text: VLM_PROMPT },
                  { type: 'text', text: '--- EXTRACTED PDF TEXT ---\n' + normalizedText },
                ];
                groupResponseText = await geminiVisionCall([{ role: 'user', content: visionTextContent }]);
              }
              addDebugLog(`split_invoice_${g + 1}_extracted`, { responsePreview: groupResponseText.slice(0, 300) });

              let groupParsed = extractJsonObjectFromResponse(groupResponseText);
              if (!groupParsed) throw new Error('AI response could not be parsed as valid JSON');
              groupParsed = cleanParsedInvoice(groupParsed);
              const groupConfidence = computeOverallConfidence(groupParsed);

              // All-primary-nulls guard: boundary detection came from real
              // text, so a completely empty extraction is an AI glitch on
              // this call — report it, don't save a junk row.
              if (groupParsed.vendor == null && groupParsed.invoiceNumber == null && groupParsed.total == null && groupParsed.amount == null) {
                throw new Error('AI returned no usable data for this invoice');
              }

              // Per-invoice fileData: sub-PDF with only this invoice's pages
              const subPdf = await buildPageRangePdf(buffer, group.start, group.end);
              const invoiceFileData = (subPdf ?? buffer).toString('base64');
              const invoiceFileName = makeSplitFileName(sanitizedName, group.start, group.end);

              const r = await processAndSaveInvoice(invoiceCtx, {
                parsed: groupParsed,
                overallConfidence: groupConfidence,
                fileName: invoiceFileName,
                fileDataBase64: invoiceFileData,
                processingTime: (Date.now() - groupStart) / 1000,
                splitMeta: {
                  from: sanitizedName,
                  pages: group.start === group.end ? `${group.start}` : `${group.start}-${group.end}`,
                  index: g + 1,
                  total: groups.length,
                },
              });
              splitInvoices.push(buildInvoiceResponse(r.invoice, r.duplicateCheckResult, r.approvalCheckResult, r.tamperingCheck));
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              addDebugLog(`split_invoice_${g + 1}_failed`, { error: msg });
              // First invoice hard-failed — most likely a provider outage;
              // rethrow so the catch block saves the whole file as
              // pending_retry for the background reaper.
              if (g === 0) throw err;
              splitErrors.push(`Invoice ${g + 1} (${groupLabel}): ${msg}`);
            }
          }

          if (splitInvoices.length === 0) {
            throw new Error(splitErrors[0] || 'All invoices in this PDF failed to parse');
          }

          addDebugLog('split_complete', { saved: splitInvoices.length, errors: splitErrors.length });

          // Persist the debug trace (success path) before returning
          if (debugEnabled && debugAuthUserId && debugLogs.length > 0) {
            try {
              await db.parseDebugLog.create({
                data: {
                  userId: debugAuthUserId,
                  filename: debugFileName ?? undefined,
                  fileType: debugFileType ?? undefined,
                  logs: JSON.parse(JSON.stringify(debugLogs)),
                  success: true,
                },
              });
              _debugLogSaved = true;
            } catch (logErr) {
              console.warn('[parse-debug] Failed to save split debug log:', logErr instanceof Error ? logErr.message : String(logErr));
            }
          }

          return NextResponse.json({
            split: true,
            splitCount: splitInvoices.length,
            filename: sanitizedName,
            invoices: splitInvoices,
            errors: splitErrors,
          });
        }
      }
      // ── S2: scanned multi-page PDF — AI-assisted boundaries ──────────
      else if (analysis.pageCount > 1) {
        const SPLIT_VLM_PROMPT = buildSplitVlmPrompt(customFieldPrompt, analysis.pageCount);
        const MAX_SPLIT_RENDER_PAGES = 6;
        const scanStart = Date.now();

        // Page-ordered images when the page count fits; otherwise the raw
        // PDF (Gemini renders all pages server-side, in order).
        let splitVisionContent: VisionContent;
        if (analysis.pageCount <= MAX_SPLIT_RENDER_PAGES) {
          const { renderPdfPagesToPng } = await import('@/lib/pdf-to-image');
          const pageImages = await renderPdfPagesToPng(buffer, analysis.pageCount, 1568);
          if (pageImages.length === analysis.pageCount) {
            splitVisionContent = [
              { type: 'text', text: SPLIT_VLM_PROMPT },
              ...pageImages.map((png) => ({
                type: 'image_url' as const,
                image_url: { url: `data:image/png;base64,${png.toString('base64')}` },
              })),
            ];
          } else {
            addDebugLog('split_scan_render_incomplete', { rendered: pageImages.length, expected: analysis.pageCount });
            splitVisionContent = [
              { type: 'text', text: SPLIT_VLM_PROMPT },
              { type: 'image_url', image_url: { url: `data:application/pdf;base64,${buffer.toString('base64')}` } },
            ];
          }
        } else {
          splitVisionContent = [
            { type: 'text', text: SPLIT_VLM_PROMPT },
            { type: 'image_url', image_url: { url: `data:application/pdf;base64,${buffer.toString('base64')}` } },
          ];
        }

        try {
          const splitResponseText = await geminiVisionCall([{ role: 'user', content: splitVisionContent }]);
          addDebugLog('split_scan_vision_success', { responsePreview: splitResponseText.slice(0, 300) });
          const splitParsed = extractJsonObjectFromResponse(splitResponseText);

          // Accept the array schema, the legacy single schema, or nothing.
          let invoiceEntries: Array<Record<string, unknown>> = [];
          if (splitParsed && Array.isArray(splitParsed.invoices)) {
            invoiceEntries = (splitParsed.invoices as unknown[])
              .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
              .filter((e) => isPlausibleSplitInvoice(e))
              .slice(0, SPLIT_MAX_INVOICES);
          } else if (splitParsed && (splitParsed.vendor != null || splitParsed.invoiceNumber != null || splitParsed.total != null || splitParsed.amount != null)) {
            invoiceEntries = [splitParsed];
          }
          addDebugLog('split_scan_detection', { modelClaimedInvoices: invoiceEntries.length });

          if (invoiceEntries.length >= 2) {
            if (remainingParses < invoiceEntries.length) {
              return NextResponse.json(
                {
                  error: `This PDF contains ${invoiceEntries.length} separate invoices, but you only have ${remainingParses} parse${remainingParses === 1 ? '' : 's'} left this month (limit ${parseLimit.limit}). Each invoice in a multi-invoice PDF consumes one parse. Upgrade your plan or wait for the 1st of next month.`,
                  code: 'SPLIT_LIMIT_EXCEEDED',
                  detectedInvoices: invoiceEntries.length,
                  remaining: remainingParses,
                  limit: parseLimit.limit,
                },
                { status: 422 },
              );
            }

            console.warn(`[parse] Splitting scanned PDF into ${invoiceEntries.length} invoices (AI-detected boundaries)`);
            const splitInvoices: ReturnType<typeof buildInvoiceResponse>[] = [];
            const splitErrors: string[] = [];

            for (let i = 0; i < invoiceEntries.length; i++) {
              const entryStart = Date.now();
              try {
                const entry = cleanParsedInvoice(invoiceEntries[i]);
                const entryConfidence = computeOverallConfidence(entry);

                if (entry.vendor == null && entry.invoiceNumber == null && entry.total == null && entry.amount == null) {
                  throw new Error('AI returned no usable data for this invoice');
                }

                // Page attribution → per-invoice sub-PDF preview + filename
                const pages = extractPageListFromSplitInvoice(invoiceEntries[i], analysis.pageCount);
                let invoiceFileName = sanitizedName;
                let invoiceFileData = buffer.toString('base64');
                let pagesLabel: string | null = null;
                if (pages && pages.length > 0) {
                  pagesLabel = pages.join(',');
                  const subPdf = await buildPageRangePdf(buffer, pages[0], pages[pages.length - 1]);
                  if (subPdf) {
                    invoiceFileData = subPdf.toString('base64');
                    invoiceFileName = makeSplitFileName(sanitizedName, pages[0], pages[pages.length - 1]);
                  }
                }

                const r = await processAndSaveInvoice(invoiceCtx, {
                  parsed: entry,
                  overallConfidence: entryConfidence,
                  fileName: invoiceFileName,
                  fileDataBase64: invoiceFileData,
                  processingTime: (Date.now() - entryStart) / 1000,
                  splitMeta: pagesLabel
                    ? { from: sanitizedName, pages: pagesLabel, index: i + 1, total: invoiceEntries.length }
                    : { from: sanitizedName, pages: 'unknown', index: i + 1, total: invoiceEntries.length },
                });
                splitInvoices.push(buildInvoiceResponse(r.invoice, r.duplicateCheckResult, r.approvalCheckResult, r.tamperingCheck));
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                addDebugLog(`split_invoice_${i + 1}_failed`, { error: msg });
                if (i === 0) throw err;
                splitErrors.push(`Invoice ${i + 1}: ${msg}`);
              }
            }

            if (splitInvoices.length === 0) {
              throw new Error(splitErrors[0] || 'All invoices in this PDF failed to parse');
            }

            addDebugLog('split_complete', { saved: splitInvoices.length, errors: splitErrors.length });

            if (debugEnabled && debugAuthUserId && debugLogs.length > 0) {
              try {
                await db.parseDebugLog.create({
                  data: {
                    userId: debugAuthUserId,
                    filename: debugFileName ?? undefined,
                    fileType: debugFileType ?? undefined,
                    logs: JSON.parse(JSON.stringify(debugLogs)),
                    success: true,
                  },
                });
                _debugLogSaved = true;
              } catch (logErr) {
                console.warn('[parse-debug] Failed to save split debug log:', logErr instanceof Error ? logErr.message : String(logErr));
              }
            }

            return NextResponse.json({
              split: true,
              splitCount: splitInvoices.length,
              filename: sanitizedName,
              invoices: splitInvoices,
              errors: splitErrors,
            });
          } else if (invoiceEntries.length === 1) {
            // Single invoice claimed (common: multi-page scan of ONE invoice).
            // Process with the standard pipeline, response in today's shape.
            const entry = cleanParsedInvoice(invoiceEntries[0]);
            const entryConfidence = computeOverallConfidence(entry);

            if (entry.vendor == null && entry.invoiceNumber == null && entry.total == null && entry.amount == null) {
              addDebugLog('split_scan_single_empty', {});
              // fall through to legacy extraction
            } else {
              const pages = extractPageListFromSplitInvoice(invoiceEntries[0], analysis.pageCount);
              let invoiceFileName = sanitizedName;
              let invoiceFileData = buffer.toString('base64');
              if (pages && pages.length > 0) {
                const subPdf = await buildPageRangePdf(buffer, pages[0], pages[pages.length - 1]);
                if (subPdf) {
                  invoiceFileData = subPdf.toString('base64');
                  invoiceFileName = makeSplitFileName(sanitizedName, pages[0], pages[pages.length - 1]);
                }
              }

              const r = await processAndSaveInvoice(invoiceCtx, {
                parsed: entry,
                overallConfidence: entryConfidence,
                fileName: invoiceFileName,
                fileDataBase64: invoiceFileData,
                processingTime: (Date.now() - scanStart) / 1000,
                splitMeta: null,
              });

              if (debugEnabled && debugAuthUserId && debugLogs.length > 0) {
                try {
                  await db.parseDebugLog.create({
                    data: {
                      userId: debugAuthUserId,
                      filename: debugFileName ?? undefined,
                      fileType: debugFileType ?? undefined,
                      logs: JSON.parse(JSON.stringify(debugLogs)),
                      success: true,
                    },
                  });
                  _debugLogSaved = true;
                } catch (logErr) {
                  console.warn('[parse-debug] Failed to save debug log:', logErr instanceof Error ? logErr.message : String(logErr));
                }
              }

              return NextResponse.json(buildInvoiceResponse(r.invoice, r.duplicateCheckResult, r.approvalCheckResult, r.tamperingCheck));
            }
          }
          // invoiceEntries.length === 0 → nothing usable from the split call;
          // fall through to the legacy extraction below (debug-logged).
        } catch (splitErr) {
          addDebugLog('split_scan_vision_failed', { error: splitErr instanceof Error ? splitErr.message : String(splitErr) });
          // Fall through to the legacy extraction pipeline — the raw-JPEG /
          // direct-PDF paths may still succeed via different providers.
        }
      }
    }

    // ── AI extraction: PDFs and images both go to vision model ──────
    // Previously, text-based PDFs used geminiChatCall (text cascade) which
    // has fewer providers and fails more often. Now ALL files go through
    // geminiVisionCall (4-provider vision cascade) for reliability.
    // Text extraction is only used as a fallback if vision also fails.
    // Initialized to '' so the definite-assignment check below is also the
    // "empty response" guard (fixes a pre-existing TS2454 on main).
    let responseText: string = '';

    if (file.type === 'application/pdf') {
      const pdfResult = await extractPdfContent(buffer);
      addDebugLog('pdf_extraction_result', {
        source: pdfResult.source,
        textLength: pdfResult.text?.length ?? 0,
        textPreview: pdfResult.text?.slice(0, 500) ?? '',
        imageCount: pdfResult.images?.length ?? 0,
        errors: pdfResult.errors,
      });

      // ── Path A: PDF has extractable images (scanned PDFs) ────────
      // Send images directly to vision model.
      if (pdfResult.source === 'image' && pdfResult.images && pdfResult.images.length > 0) {
        const visionContent: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [
          { type: 'text', text: VLM_PROMPT },
        ];
        const MAX_IMG_RAW_BYTES = 3 * 1024 * 1024;
        for (const imgBuf of pdfResult.images.slice(0, 3)) {
          const isJpeg = imgBuf.length >= 3 && imgBuf[0] === 0xFF && imgBuf[1] === 0xD8 && imgBuf[2] === 0xFF;
          const isPng = imgBuf.length >= 8 && imgBuf[0] === 0x89 && imgBuf[1] === 0x50 && imgBuf[2] === 0x4E && imgBuf[3] === 0x47;
          if (!isJpeg && !isPng) continue;
          if (imgBuf.length > MAX_IMG_RAW_BYTES) continue;
          const imgMime = isJpeg ? 'image/jpeg' : 'image/png';
          visionContent.push({
            type: 'image_url' as const,
            image_url: { url: `data:${imgMime};base64,${imgBuf.toString('base64')}` },
          });
        }
        if (visionContent.length > 1) {
          try {
            responseText = await geminiVisionCall([{ role: 'user', content: visionContent }]);
            addDebugLog('pdf_vision_success', { responseLength: responseText.length });
          } catch (visionErr) {
            // Vision cascade failed entirely — try text extraction as fallback.
            // Scanned PDFs sometimes have OCR text layer; if so, use text cascade.
            addDebugLog('pdf_vision_failed', { error: visionErr instanceof Error ? visionErr.message : String(visionErr) });
            console.warn('[parse] Vision cascade failed, trying text fallback:', visionErr instanceof Error ? visionErr.message : String(visionErr));
            if (pdfResult.text.trim()) {
              const textPrompt = VLM_PROMPT + '\n\n--- EXTRACTED PDF TEXT (fallback) ---\n' + pdfResult.text;
              addDebugLog('text_cascade_start', { promptLength: textPrompt.length, trigger: 'vision_failed' });
              try {
                responseText = await geminiChatCall(
                  'You are an invoice parser. Extract all fields and return ONLY valid JSON.',
                  [{ role: 'user', content: textPrompt }],
                );
                addDebugLog('text_cascade_success', { responseLength: responseText.length, responsePreview: responseText.slice(0, 300) });
              } catch (textErr) {
                addDebugLog('text_cascade_failed', { error: textErr instanceof Error ? textErr.message : String(textErr) });
                throw visionErr; // No text — re-throw the vision error
              }
            } else {
              throw visionErr; // No text — re-throw the vision error
            }
          }
        } else {
          // Images were invalid — try text path as fallback
          if (pdfResult.text.trim()) {
            const textPrompt = VLM_PROMPT + '\n\n--- EXTRACTED PDF TEXT ---\n' + pdfResult.text;
            addDebugLog('text_cascade_start', { promptLength: textPrompt.length, trigger: 'invalid_images' });
            responseText = await geminiChatCall('You are an invoice parser. Extract all fields and return ONLY valid JSON.', [{ role: 'user', content: textPrompt }]);
            addDebugLog('text_cascade_success', { responseLength: responseText.length, responsePreview: responseText.slice(0, 300) });
          } else {
            return NextResponse.json({ error: 'Could not extract usable content from this PDF.', diagnostics: pdfResult.errors }, { status: 400 });
          }
        }
      }
      // ── Path B: PDF has extractable text (text-based PDFs) ───────
      // Send the text to the TEXT chat cascade (NOT vision). Text models
      // have much higher rate limits (30k OTPM on Groq vs 2k on vision)
      // and more available free-tier models. This fixes the "all vision
      // models unavailable" error that happens when vision providers are
      // rate-limited but text providers are fine.
      else if (pdfResult.text.trim()) {
        const normalizedText = pdfResult.text
          .replace(/(\d)\s(\d{3}),(\d{2})/g, '$1$2.$3')
          .replace(/(\d)\.(\d{3}),(\d{2})/g, '$1$2.$3')
          .replace(/(\d),(\d{2})\b/g, '$1.$2');

        // Use text cascade (Mistral small/open-mistral-7b → Groq llama-3.1)
        // instead of vision cascade (pixtral → Groq vision). Text models
        // are more reliable and have higher rate limits.
        const textPrompt = VLM_PROMPT + '\n\n--- EXTRACTED PDF TEXT ---\n' + normalizedText;
        addDebugLog('text_cascade_start', { promptLength: textPrompt.length });
        try {
          responseText = await geminiChatCall(
            'You are an invoice parser. Extract all fields and return ONLY valid JSON.',
            [{ role: 'user', content: textPrompt }],
          );
          addDebugLog('text_cascade_success', { responseLength: responseText.length, responsePreview: responseText.slice(0, 300) });
        } catch (textErr) {
          // Text cascade failed — try the vision cascade with a text-only
          // payload (no image). Some vision providers accept pure-text
          // turns and have different rate-limit pools than the text
          // providers, so this often recovers a parse that would otherwise
          // hard-fail.
          addDebugLog('text_cascade_failed', { error: textErr instanceof Error ? textErr.message : String(textErr) });
          addDebugLog('vision_text_fallback_start', {});
          const visionTextContent = [
            { type: 'text' as const, text: VLM_PROMPT },
            { type: 'text' as const, text: '--- EXTRACTED PDF TEXT ---\n' + normalizedText },
          ];
          try {
            responseText = await geminiVisionCall([{ role: 'user', content: visionTextContent }]);
            addDebugLog('vision_text_fallback_success', { responseLength: responseText.length, responsePreview: responseText.slice(0, 300) });
          } catch (visionErr) {
            addDebugLog('vision_text_fallback_failed', { error: visionErr instanceof Error ? visionErr.message : String(visionErr) });
            throw textErr;
          }
        }
      } else {
        // No text and no images — try direct PDF-to-vision (send raw PDF
        // bytes as a base64 application/pdf data URI). Several vision
        // providers (Gemini, OpenAI) accept PDFs directly and will render
        // the pages server-side. If that also fails we fall back to
        // rendering the first page to a PNG with pdfjs-dist + canvas.
        addDebugLog('no_text_no_images', { source: pdfResult.source, errors: pdfResult.errors });
        let pdfVisionSucceeded = false;
        try {
          const pdfBase64 = buffer.toString('base64');
          const pdfVisionContent: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [
            { type: 'text', text: VLM_PROMPT },
            { type: 'image_url', image_url: { url: `data:application/pdf;base64,${pdfBase64}` } },
          ];
          addDebugLog('direct_pdf_to_vision_start', { pdfBytes: buffer.length });
          responseText = await geminiVisionCall([{ role: 'user', content: pdfVisionContent }]);
          addDebugLog('direct_pdf_to_vision_success', { responseLength: responseText.length, responsePreview: responseText.slice(0, 300) });
          pdfVisionSucceeded = true;
        } catch (visionErr) {
          addDebugLog('direct_pdf_to_vision_failed', { error: visionErr instanceof Error ? visionErr.message : String(visionErr) });
        }

        if (!pdfVisionSucceeded) {
          // Fall back to rendering the first page to a PNG image, then
          // sending that to the vision cascade.
          try {
            const { renderPdfFirstPageToPng } = await import('@/lib/pdf-to-image');
            const imgBuf = await renderPdfFirstPageToPng(buffer);
            if (imgBuf) {
              addDebugLog('pdf_to_image_render_success', { imageBytes: imgBuf.length });
              const imgContent: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [
                { type: 'text', text: VLM_PROMPT },
                { type: 'image_url', image_url: { url: `data:image/png;base64,${imgBuf.toString('base64')}` } },
              ];
              responseText = await geminiVisionCall([{ role: 'user', content: imgContent }]);
              addDebugLog('pdf_to_image_vision_success', { responseLength: responseText.length, responsePreview: responseText.slice(0, 300) });
            } else {
              addDebugLog('pdf_to_image_render_empty', {});
              return NextResponse.json(
                { error: 'Could not extract any text or images from this PDF.', hint: 'Try uploading a photo/screenshot (JPG or PNG) instead.', diagnostics: pdfResult.errors },
                { status: 400 },
              );
            }
          } catch (renderErr) {
            addDebugLog('pdf_to_image_fallback_failed', { error: renderErr instanceof Error ? renderErr.message : String(renderErr) });
            return NextResponse.json(
              { error: 'Could not extract any text or images from this PDF.', hint: 'Try uploading a photo/screenshot (JPG or PNG) instead.', diagnostics: pdfResult.errors },
              { status: 400 },
            );
          }
        }
      }
    } else {
      // Image files: send to vision model
      const content = [
        { type: 'text' as const, text: VLM_PROMPT },
        { type: 'image_url' as const, image_url: { url: dataUri } },
      ];
      addDebugLog('image_vision_start', { mimeType: visionMimeType, dataUriBytes: visionBase64.length });
      try {
        responseText = await geminiVisionCall([{ role: 'user', content }]);
        addDebugLog('image_vision_success', { responseLength: responseText.length, responsePreview: responseText.slice(0, 300) });
      } catch (visionErr) {
        addDebugLog('image_vision_failed', { error: visionErr instanceof Error ? visionErr.message : String(visionErr) });
        throw visionErr;
      }
    }

    if (!responseText) {
      addDebugLog('empty_ai_response', {});
      return NextResponse.json({ error: 'AI returned an empty response. The document may be unreadable.' }, { status: 500 });
    }

    addDebugLog('raw_ai_response', { length: responseText.length, preview: responseText.slice(0, 500) });

    // ─── Clean + parse the AI response (shared with the split pipeline) ──
    // Handles markdown fences, reasoning-model thinking leaks, the
    // {"vendor anchor heuristic, and the prose-salvage last resort.
    // See extractJsonObjectFromResponse for the full strategy chain.
    let parsed = extractJsonObjectFromResponse(responseText);
    if (!parsed || Object.keys(parsed).length === 0) {
      return NextResponse.json({ error: 'AI response could not be parsed as valid JSON.', raw: responseText }, { status: 500 });
    }

    // ─── Clean the parsed invoice ────────────────────────────────────────
    // Thinking-leak values, non-string coercion, European number formats,
    // missing-total fallbacks, VAT rate/amount confusion. See cleanParsedInvoice.
    parsed = cleanParsedInvoice(parsed);
    let overallConfidence = computeOverallConfidence(parsed);

    // ─── All-nulls fallback ──────────────────────────────────────────────
    // If the AI returned confidence === 0 AND every primary field is null,
    // the text extraction likely produced garbage that confused the model.
    // For PDFs, render the first page to a PNG and re-run the vision
    // cascade — this usually recovers a real parse from scanned PDFs
    // whose embedded text layer is corrupt or empty.
    if (file.type === 'application/pdf' && overallConfidence === 0) {
      const allFieldsNull =
        parsed.vendor == null &&
        parsed.invoiceNumber == null &&
        parsed.invoiceDate == null &&
        parsed.total == null &&
        parsed.amount == null;
      if (allFieldsNull) {
        addDebugLog('all_nulls_fallback_start', {});
        try {
          const { renderPdfFirstPageToPng } = await import('@/lib/pdf-to-image');
          const imgBuf = await renderPdfFirstPageToPng(buffer);
          if (imgBuf) {
            addDebugLog('all_nulls_fallback_rendered', { imageBytes: imgBuf.length });
            const fallbackContent: VisionContent = [
              { type: 'text', text: VLM_PROMPT },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${imgBuf.toString('base64')}` } },
            ];
            const fallbackResponse = await geminiVisionCall([{ role: 'user', content: fallbackContent }]);
            addDebugLog('all_nulls_fallback_response', { responseLength: fallbackResponse.length, responsePreview: fallbackResponse.slice(0, 300) });

            // Extract JSON from the fallback response (same cleaning chain)
            const fallbackParsed = extractJsonObjectFromResponse(fallbackResponse);
            // Only adopt the fallback if it produced at least one real
            // field — otherwise we'd be replacing one empty parse with another.
            if (fallbackParsed) {
              const fbVendor = fallbackParsed.vendor;
              const fbInvNum = fallbackParsed.invoiceNumber;
              const fbTotal = fallbackParsed.total;
              if (fbVendor != null || fbInvNum != null || fbTotal != null) {
                parsed = cleanParsedInvoice(fallbackParsed);
                overallConfidence = computeOverallConfidence(parsed);
                addDebugLog('all_nulls_fallback_used', { vendor: parsed.vendor, total: parsed.total, confidence: overallConfidence });
              } else {
                addDebugLog('all_nulls_fallback_empty', {});
              }
            } else {
              addDebugLog('all_nulls_fallback_parse_failed', {});
            }
          } else {
            addDebugLog('all_nulls_fallback_no_image', {});
          }
        } catch (fallbackErr) {
          addDebugLog('all_nulls_fallback_failed', { error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr) });
        }
      }
    }

    const processingTime = (Date.now() - startTime) / 1000;

    // ─── Per-invoice pipeline (shared with the split pipeline) ───────────
    // Validation rules → variance → normalization → tampering → identity
    // checksums → vendor profiles → save → duplicates → approvals →
    // custom rules → audit log → webhook. See processAndSaveInvoice.
    const result = await processAndSaveInvoice(
      {
        authUserId: auth.userId,
        user: { plan: user.plan },
        userSettings,
        enabledCustomFields: customFields,
        fileMimeType: file.type,
        fileMetadata,
        imageBase64ForVisualCheck: file.type.startsWith('image/') ? base64 : null,
        emailSource,
        emailFromAddress,
        emailFromName,
        emailSubject,
        emailDate,
        pendingReviewId,
        addDebugLog,
      },
      {
        parsed,
        overallConfidence,
        fileName: sanitizedName,
        fileDataBase64: base64,
        processingTime,
        splitMeta: null,
      },
    );

    // ─── Persist debug logs (success path) ──────────────────────────────
    // We save the trace only AFTER all the post-parse side effects
    // (duplicate check, approval rules, audit log) have completed, so a
    // late failure doesn't double-write. _debugLogSaved gates the finally
    // block from adding a duplicate "early return" entry.
    if (debugEnabled && debugAuthUserId && debugLogs.length > 0) {
      try {
        await db.parseDebugLog.create({
          data: {
            userId: debugAuthUserId,
            filename: debugFileName ?? undefined,
            fileType: debugFileType ?? undefined,
            logs: JSON.parse(JSON.stringify(debugLogs)),
            success: true,
          },
        });
        _debugLogSaved = true;
      } catch (logErr) {
        console.warn('[parse-debug] Failed to save success debug log:', logErr instanceof Error ? logErr.message : String(logErr));
      }
    }

    return NextResponse.json(buildInvoiceResponse(result.invoice, result.duplicateCheckResult, result.approvalCheckResult, result.tamperingCheck));
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error during AI processing';
    console.error('[parse] Error:', message);
    addDebugLog('parse_failed', { error: message });

    // ─── Graceful degradation: save as pending_retry ────────────────────
    // Instead of returning a hard 500 to the user (which forces them to
    // re-upload the file later when the AI service is back), persist the
    // raw file as a pending_retry invoice. A background reaper will pick
    // these up and re-run the parse once the providers recover.
    //
    // We do this BEFORE saving debug logs so the pending_retry_saved
    // entry is included in the persisted trace.
    let pendingRetryResponse: NextResponse | null = null;
    if (debugAuthUserId && debugFileName && debugFileType) {
      try {
        const pendingInvoice = await db.invoice.create({
          data: {
            userId: debugAuthUserId,
            filename: debugFileName,
            status: 'pending_retry',
            confidence: 0,
            currency: 'USD',
            fileData: buffer?.toString('base64') || null,
            fileType: debugFileType,
            fileDataExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
            errorMessage: message.slice(0, 500),
          },
        });
        addDebugLog('pending_retry_saved', { invoiceId: pendingInvoice.id });
        pendingRetryResponse = NextResponse.json({
          id: pendingInvoice.id,
          filename: pendingInvoice.filename,
          status: 'pending_retry',
          message: 'Your document has been saved. We\'ll process it automatically when service is restored.',
        });
      } catch (saveErr) {
        addDebugLog('pending_retry_save_failed', { error: saveErr instanceof Error ? saveErr.message : String(saveErr) });
        console.error('[parse] Failed to save pending_retry invoice:', saveErr instanceof Error ? saveErr.message : String(saveErr));
      }
    }

    // ─── Persist debug logs (failure path) ──────────────────────────────
    if (debugEnabled && debugAuthUserId && debugLogs.length > 0 && !_debugLogSaved) {
      try {
        await db.parseDebugLog.create({
          data: {
            userId: debugAuthUserId,
            filename: debugFileName ?? undefined,
            fileType: debugFileType ?? undefined,
            logs: JSON.parse(JSON.stringify(debugLogs)),
            success: false,
            error: message.slice(0, 500),
          },
        });
        _debugLogSaved = true;
      } catch (logErr) {
        console.warn('[parse-debug] Failed to save failure debug log:', logErr instanceof Error ? logErr.message : String(logErr));
      }
    }

    if (pendingRetryResponse) return pendingRetryResponse;
    return NextResponse.json({ error: message }, { status: 500 });
  } finally {
    // ─── Safety net for early returns ────────────────────────────────────
    // If we bailed out before the success/catch blocks had a chance to
    // persist the trace (e.g. a 4xx return from inside the try block,
    // or a thrown error inside the catch's pending_retry branch), make
    // one last attempt to save whatever debug logs we collected.
    if (debugEnabled && debugAuthUserId && debugLogs.length > 0 && !_debugLogSaved) {
      try {
        await db.parseDebugLog.create({
          data: {
            userId: debugAuthUserId,
            filename: debugFileName ?? undefined,
            fileType: debugFileType ?? undefined,
            logs: JSON.parse(JSON.stringify(debugLogs)),
            success: false,
            error: 'Early return (no AI processing reached)',
          },
        });
      } catch {}
    }
  }
}
