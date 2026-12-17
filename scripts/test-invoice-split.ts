/* tslint:disable */
/**
 * OmniParse AI — Invoice Splitting Test
 *
 * Verifies the deterministic half of the invoice-splitting pipeline WITHOUT
 * any AI provider keys or a database — pure library tests plus an end-to-end
 * text-PDF integration test using the repo's own PDF generator (make-pdf.ts)
 * merged into a multi-invoice "batch bundle" with pdf-lib.
 *
 * USAGE: bun run scripts/test-invoice-split.ts
 *
 * Covers:
 *   1. detectInvoiceBoundaries — Czech / German / English synthetic pages
 *      (multi-invoice splits, multi-page continuation, no-signal safety)
 *   2. extractPageListFromSplitInvoice / isPlausibleSplitInvoice — AI-claim guards
 *   3. analyzePdfPages + detectInvoiceBoundaries + buildPageRangePdf on a real
 *      generated 3-invoice PDF (the exact S1 path /api/parse takes)
 */

import {
  detectInvoiceBoundaries,
  analyzePdfPages,
  buildPageRangePdf,
  extractPageListFromSplitInvoice,
  isPlausibleSplitInvoice,
} from '../src/lib/invoice-split';
import { makeInvoicePdf, type InvoiceLayout } from '../src/lib/make-pdf';
import { PDFDocument } from 'pdf-lib';

let passed = 0;
let failed = 0;
const failures: string[] = [];

function assert(cond: boolean, msg: string) {
  if (cond) {
    passed++;
    console.log('  ✓ ' + msg);
  } else {
    failed++;
    failures.push(msg);
    console.log('  ✗ FAIL: ' + msg);
  }
}

function groupsLabel(groups: Array<{ start: number; end: number }>): string {
  return groups.map((g) => (g.start === g.end ? `${g.start}` : `${g.start}-${g.end}`)).join(' | ');
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. detectInvoiceBoundaries — synthetic page texts
// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── detectInvoiceBoundaries: unit tests ──');

{
  // Case 1: 3 Czech invoices over 5 pages (A: p1-2, B: p3, C: p4-5).
  // Continuation page 2 repeats invoice A's number; page 5 repeats C's.
  const pages = [
    `Alfa Tech s.r.o.\nFaktura\nčíslo dokladu: 2026001\nVariabilní symbol: 2026001\nDatum vystavení: 10.01.2026\nIČO: 275 84 416\nDIČ: CZ27584416\nZáklad daně: 10 000,00\nDPH 21%: 2 100,00\nCelkem: 12 100,00 Kč`,
    `Alfa Tech s.r.o. — pokračování\nFaktura č. 2026001 (strana 2/2)\nPoložka: Konzultace\nMnožství: 5\nCelkem: 12 100,00 Kč`,
    `Beta Services a.s.\nFAKTURA č. 2026-0042\nVariabilní symbol 20260042\nIČO: 292 84 199\nCelkem k úhradě: 8 500,00 Kč`,
    `Delta obchod s.r.o.\nDaňový doklad\nč. dokladu: 77123\nIČ: 12345678\nK úhradě: 3 200,00`,
    `Delta obchod — příloha\nčíslo dokladu 77123 (strana 2)\nCelkem: 3 200,00 Kč`,
  ];
  const groups = detectInvoiceBoundaries(pages);
  assert(groups.length === 3, `3 CZ invoices over 5 pages → 3 groups (got ${groups.length}: ${groupsLabel(groups)})`);
  assert(groups.length === 3 && groups[0].start === 1 && groups[0].end === 2, `group 1 = pages 1-2 (got ${groups[0] ? `${groups[0].start}-${groups[0].end}` : 'none'})`);
  assert(groups.length === 3 && groups[1].start === 3 && groups[1].end === 3, `group 2 = page 3 (got ${groups[1] ? `${groups[1].start}-${groups[1].end}` : 'none'})`);
  assert(groups.length === 3 && groups[2].start === 4 && groups[2].end === 5, `group 3 = pages 4-5 (got ${groups[2] ? `${groups[2].start}-${groups[2].end}` : 'none'})`);
}

{
  // Case 2: single multi-page invoice (same number repeats on every page) → 1 group
  const pages = [
    `ACME Corp\nINVOICE #INV-100\nInvoice Number: INV-100\nTotal Due: $1,500.00`,
    `ACME Corp — page 2\nInvoice #INV-100 (continued)\nline items…\nTotal: $1,500.00`,
    `ACME Corp — page 3\nInvoice #INV-100 (continued)\nTerms and conditions`,
  ];
  const groups = detectInvoiceBoundaries(pages);
  assert(groups.length === 1, `single multi-page EN invoice → 1 group (got ${groups.length}: ${groupsLabel(groups)})`);
}

{
  // Case 3: no invoice signals at all → 1 group (never split blind)
  const pages = [
    `some random text without any keywords 123`,
    `more text here and there 456`,
  ];
  const groups = detectInvoiceBoundaries(pages);
  assert(groups.length === 1, `no-signal pages → 1 group (got ${groups.length})`);
}

{
  // Case 4: German invoices with different Rechnungsnummer → split
  const pages = [
    `Müller GmbH\nRechnung\nRechnungsnummer: 2026-001\nGesamtbetrag: 2.340,56 EUR`,
    `Schmidt AG\nRechnung\nRechnungsnummer: 2026-002\nGesamtbetrag: 980,00 EUR`,
  ];
  const groups = detectInvoiceBoundaries(pages);
  assert(groups.length === 2, `2 DE invoices → 2 groups (got ${groups.length}: ${groupsLabel(groups)})`);
}

{
  // Case 5: two invoices, SAME vendor, numbers differ → split (rule A)
  const pages = [
    `Alfa Tech s.r.o.\nFaktura č. 2026001\nIČO: 27584416\nCelkem: 1 000,00`,
    `Alfa Tech s.r.o.\nFaktura č. 2026002\nIČO: 27584416\nCelkem: 2 000,00`,
  ];
  const groups = detectInvoiceBoundaries(pages);
  assert(groups.length === 2, `same vendor, different invoice numbers → 2 groups (got ${groups.length})`);
}

{
  // Case 6: continuation page WITHOUT number, next page starts fresh doc (rule B)
  const pages = [
    `ACME\nINVOICE\nInvoice Number: INV-77\nTotal Due: $99.00`,
    `ACME — page 2 (line items, no header number)`,  // no title, no number
    `NEWCO\nINVOICE\nInvoice Number: INV-78\nTotal Due: $120.00`, // fresh header
  ];
  const groups = detectInvoiceBoundaries(pages);
  assert(groups.length === 2, `fresh-header page after numberless continuation → 2 groups (got ${groups.length}: ${groupsLabel(groups)})`);
}

{
  // Case 7: text layer with stripped diacritics (no accents) still detects
  const pages = [
    `Obchod spol s r.o.\nFaktura\ncislo dokladu: 2026100\nvariabilni symbol: 2026100\nICO: 27584416\ncelkem: 5 000,00`,
    `Jina firma a.s.\nFaktura\ncislo dokladu: 2026101\nICO: 29284199\ncelkem: 7 500,00`,
  ];
  const groups = detectInvoiceBoundaries(pages);
  assert(groups.length === 2, `diacritic-stripped CZ text → 2 groups (got ${groups.length}: ${groupsLabel(groups)})`);
}

{
  // Case 8: different vendor identity (IČO) with title → split (rule C)
  const pages = [
    `Alfa Tech s.r.o.\nFaktura č. 100\nIČO: 27584416\nDIČ: CZ27584416\nCelkem: 1 000,00`,
    `Beta Services a.s.\nFaktura č. 100\nIČO: 29284199\nDIČ: CZ29284199\nCelkem: 4 000,00`,
  ];
  const groups = detectInvoiceBoundaries(pages);
  // Same invoice number "100" on both pages — but different IČO + title → rule C
  assert(groups.length === 2, `different vendor IČO → 2 groups (got ${groups.length}: ${groupsLabel(groups)})`);
}

{
  // Case 9: empty input → single group (defensive)
  const groups = detectInvoiceBoundaries([]);
  assert(groups.length === 1, `empty input → 1 group`);
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. AI-claim guards
// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── split-invoice claim guards ──');

assert(
  JSON.stringify(extractPageListFromSplitInvoice({ pages: [3, 1, 1, 2] }, 5)) === JSON.stringify([1, 2, 3]),
  'valid page claim → sorted deduped list',
);
assert(extractPageListFromSplitInvoice({ pages: [0, 2] }, 5) === null, 'page 0 → null');
assert(extractPageListFromSplitInvoice({ pages: [2, 9] }, 5) === null, 'page beyond pageCount → null');
assert(extractPageListFromSplitInvoice({ pages: '2' }, 5) === null, 'non-array pages → null');
assert(extractPageListFromSplitInvoice({ pages: [] }, 5) === null, 'empty array → null');
assert(extractPageListFromSplitInvoice({}, 5) === null, 'missing pages → null');

assert(isPlausibleSplitInvoice({ vendor: 'ACME', total: 100 }), 'vendor+total entry → plausible');
assert(isPlausibleSplitInvoice({ invoiceNumber: 'INV-1' }), 'invoiceNumber-only entry → plausible');
assert(!isPlausibleSplitInvoice({ lineItems: [{ description: 'x' }] }), 'no vendor/number/amount → NOT plausible');
assert(!isPlausibleSplitInvoice({ vendor: null, total: null, invoiceNumber: null }), 'all-null entry → NOT plausible');

// ═══════════════════════════════════════════════════════════════════════════
// 3. Integration: real generated 3-invoice PDF (the exact S1 pipeline)
// ═══════════════════════════════════════════════════════════════════════════
console.log('\n── integration: generated multi-invoice PDF ──');

function czInvoiceLayout(vendor: string, invNo: string, ico: string, total: string): InvoiceLayout {
  return {
    vendorName: vendor,
    vendorSubtitle: 'Dodavatel — IČO ' + ico,
    documentTitle: 'FAKTURA',
    sections: [
      { type: 'header', title: 'Platební údaje' },
      { type: 'row', label: 'Číslo dokladu', value: invNo },
      { type: 'row', label: 'Variabilní symbol', value: invNo },
      { type: 'row', label: 'Datum vystavení', value: '10.01.2026' },
      { type: 'row', label: 'IČO', value: ico },
      { type: 'header', title: 'Položky' },
      {
        type: 'table',
        columns: ['Položka', 'Množství', 'Cena'],
        rows: [['Konzultace', '5', '1 000,00']],
      },
      { type: 'spacing' },
    ],
    totalLabel: 'Celkem k úhradě:',
    totalValue: total,
  };
}

const batch = await (async () => {
  // Three separate Czech invoices, each generated by the repo's own
  // makeInvoicePdf, merged into ONE PDF = a realistic batch bundle.
  const p1 = makeInvoicePdf(czInvoiceLayout('Alfa Tech s.r.o.', '2026001', '27584416', '12 100,00 Kč'));
  const p2 = makeInvoicePdf(czInvoiceLayout('Beta Services a.s.', '2026-0042', '29284199', '8 500,00 Kč'));
  const p3 = makeInvoicePdf(czInvoiceLayout('Delta obchod s.r.o.', '77123', '12345678', '3 200,00 Kč'));

  const merged = await PDFDocument.create();
  for (const buf of [p1, p2, p3]) {
    const src = await PDFDocument.load(buf, { ignoreEncryption: true });
    const pages = await merged.copyPages(src, src.getPageIndices());
    for (const page of pages) merged.addPage(page);
  }
  return Buffer.from(await merged.save());
})();

{
  const analysis = await analyzePdfPages(batch);
  assert(analysis.pageCount === 3, `batch PDF has 3 pages (got ${analysis.pageCount})`);
  assert(analysis.hasTextLayer, 'batch PDF has a usable text layer');
  assert(
    analysis.pages.every((p) => p.text.trim().length > 30),
    'every page extracted text',
  );

  const groups = detectInvoiceBoundaries(analysis.pages.map((p) => p.text));
  assert(groups.length === 3, `3 generated invoices → 3 groups (got ${groups.length}: ${groupsLabel(groups)})`);

  // Per-group sub-PDFs: correct page counts and correct content attribution
  const sub2 = await buildPageRangePdf(batch, groups[1].start, groups[1].end);
  assert(!!sub2, 'sub-PDF for group 2 built');
  if (sub2) {
    const subAnalysis = await analyzePdfPages(sub2);
    assert(subAnalysis.pageCount === 1, `sub-PDF 2 has 1 page (got ${subAnalysis.pageCount})`);
    assert(subAnalysis.pages[0].text.includes('2026-0042'), 'sub-PDF 2 contains invoice 2 number (2026-0042)');
    assert(!subAnalysis.pages[0].text.includes('2026001'), 'sub-PDF 2 does NOT contain invoice 1 number');
    assert(!subAnalysis.pages[0].text.includes('77123'), 'sub-PDF 2 does NOT contain invoice 3 number');
  }

  const sub3 = await buildPageRangePdf(batch, groups[2].start, groups[2].end);
  if (sub3) {
    const subAnalysis = await analyzePdfPages(sub3);
    assert(subAnalysis.pages[0].text.includes('77123'), 'sub-PDF 3 contains invoice 3 number (77123)');
    assert(!subAnalysis.pages[0].text.includes('2026001'), 'sub-PDF 3 does NOT contain invoice 1 number');
  } else {
    assert(false, 'sub-PDF for group 3 built');
  }

  // Full-range sub-PDF = whole document
  const full = await buildPageRangePdf(batch, 1, 3);
  if (full) {
    const fullAnalysis = await analyzePdfPages(full);
    assert(fullAnalysis.pageCount === 3, 'full-range sub-PDF has 3 pages');
  } else {
    assert(false, 'full-range sub-PDF built');
  }

  // Invalid ranges → null (never throws)
  assert((await buildPageRangePdf(batch, 3, 2)) === null, 'inverted range → null');
  assert((await buildPageRangePdf(batch, 0, 2)) === null, 'start 0 → null');
  assert((await buildPageRangePdf(batch, 2, 99)) === null, 'end beyond pageCount → null');
}

// ═══════════════════════════════════════════════════════════════════════════
// Summary
// ═══════════════════════════════════════════════════════════════════════════
console.log(`\n═══ invoice-split tests: ${passed} passed, ${failed} failed ═══`);
if (failures.length > 0) {
  console.log('Failures:');
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}
