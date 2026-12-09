// ─── Deterministic field verification (pure code — no AI, no credits) ───────
//
// The #1 universal failure mode of VLM-based OCR is hallucination: the model
// "fills in" a plausible value that is not on the document. For identity
// fields (IBAN, VAT ID, IČO) a single hallucinated digit means real money
// lost. These fields carry built-in checksums specifically designed to catch
// single-digit typos and transpositions — so we verify them algorithmically
// after every extraction, regardless of which engine produced the values.
//
// Checks implemented here:
//   1. IBAN mod-97 checksum (ISO 13616) — catches ~99% of single-digit
//      errors and adjacent transpositions. Engine-agnostic and country-
//      agnostic: works for any valid IBAN (CZ, DE, SK, PL, GB, ...).
//   2. Czech IČO mod-11 checksum — run ONLY when the vendor is detected
//      as Czech (via VAT prefix or IBAN prefix). Never applied to foreign
//      company IDs (Slovak IČO, German HRB, Polish REGON use different or
//      no checksums) so valid foreign IDs are never falsely flagged.
//
// All functions are synchronous, dependency-free, and side-effect free.

import type { ValidationRuleResult } from './invoice-engine';

// ─── Normalizers ────────────────────────────────────────────────────────────

/** Strip whitespace, uppercase — canonical IBAN form (e.g. "CZ65080000000019200145399"). */
export function normalizeIban(value: string): string {
  return value.replace(/\s+/g, '').toUpperCase();
}

/** Uppercase, strip spaces and dots — canonical VAT form (e.g. "CZ12345678"). */
export function normalizeVatId(value: string): string {
  return value.replace(/[\s.]/g, '').toUpperCase();
}

/** Digits only; pad a 7-digit form to 8 with a leading zero (common OCR drop). */
export function normalizeIco(value: string): string {
  const digits = value.replace(/\D/g, '');
  return digits.length === 7 ? `0${digits}` : digits;
}

// ─── IBAN: format + mod-97 checksum ────────────────────────────────────────

const IBAN_RE = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;

/** Structural check: 2-letter country + 2 check digits + BBAN (total 15–34 chars). */
export function isValidIbanFormat(iban: string): boolean {
  const v = normalizeIban(iban);
  return v.length >= 15 && v.length <= 34 && IBAN_RE.test(v);
}

/**
 * ISO 13616 mod-97 checksum: move the first 4 chars (country + check digits)
 * to the end, convert letters to numbers (A=10 … Z=35), interpret as a big
 * integer — the remainder must be exactly 1. Catches single-digit
 * substitutions and most adjacent transpositions with ~99% reliability.
 */
export function isValidIbanChecksum(iban: string): boolean {
  const v = normalizeIban(iban);
  if (!IBAN_RE.test(v)) return false;
  const rearranged = v.slice(4) + v.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    // '0'–'9' → 0–9, 'A'–'Z' → 10–35 (two digits, processed sequentially)
    const numStr = code >= 48 && code <= 57 ? ch : String(code - 55);
    for (const d of numStr) {
      remainder = (remainder * 10 + (d.charCodeAt(0) - 48)) % 97;
    }
  }
  return remainder === 1;
}

// ─── Czech IČO: mod-11 checksum ─────────────────────────────────────────────

/**
 * Czech company registration number (IČO) checksum per the Ministry of
 * Finance spec: weight the first 7 digits by 8,7,6,5,4,3,2; sum mod 11 → r;
 * check digit = r===0 ? 1 : r===1 ? 0 : 11 − r.
 */
export function isValidCzechIco(ico: string): boolean {
  const v = normalizeIco(ico);
  if (!/^\d{8}$/.test(v)) return false;
  const digits = v.split('').map(Number);
  const weights = [8, 7, 6, 5, 4, 3, 2];
  let sum = 0;
  for (let i = 0; i < 7; i++) sum += digits[i] * weights[i];
  const r = sum % 11;
  const expected = r === 0 ? 1 : r === 1 ? 0 : 11 - r;
  return expected === digits[7];
}

// ─── Country detection (for safe, country-aware validation) ─────────────────

/**
 * Detect the vendor's country (ISO 2-letter) from the VAT ID prefix
 * (strongest signal, e.g. "CZ12345678") or, failing that, the IBAN prefix.
 * Returns null when unknown — callers must SKIP country-specific checks
 * in that case rather than guess (a foreign ID must never be validated
 * against Czech rules).
 */
export function detectCountry(identity: { vatId?: string | null; iban?: string | null }): string | null {
  const vat = identity.vatId ? normalizeVatId(identity.vatId) : '';
  if (/^[A-Z]{2}/.test(vat)) return vat.slice(0, 2);
  const iban = identity.iban ? normalizeIban(identity.iban) : '';
  if (/^[A-Z]{2}/.test(iban)) return iban.slice(0, 2);
  return null;
}

// ─── Identity extraction from parsed invoice data ───────────────────────────

export interface IdentityFields {
  iban: string | null;
  vatId: string | null;
  ico: string | null;
  country: string | null;
}

// Key synonyms across languages/templates — compared case/space-insensitive.
const IBAN_KEYS = ['iban', 'bankaccount', 'accountnumber', 'account', 'bankacct', 'ucet', 'cislouctu'];
const VAT_KEYS = ['vatid', 'vatnumber', 'vatin', 'vat', 'dic', 'danovecislo'];
const ICO_KEYS = ['ico', 'ic', 'companyid', 'companyregistrationnumber', 'registrationnumber', 'registernumber'];

function keyMatches(key: string, synonyms: string[]): boolean {
  const norm = key.toLowerCase().replace(/[\s_.-]/g, '');
  return synonyms.includes(norm);
}

/**
 * Best-effort IBAN regex scan over free text (raw OCR strings) — finds
 * "CZ65 0800 0000 1920 0014 5399"-style sequences even when the template
 * has no dedicated field.
 */
const IBAN_TEXT_RE = /[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{2,4}){3,8}/g;

function scanTextForIban(values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v !== 'string' || v.length < 10) continue;
    const matches = v.toUpperCase().match(IBAN_TEXT_RE);
    if (!matches) continue;
    for (const m of matches) {
      const candidate = normalizeIban(m);
      if (isValidIbanFormat(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Pull identity fields (IBAN / VAT ID / IČO) out of a parsed invoice:
 * custom template fields first (by key synonym), then any top-level
 * extraction fields, then a free-text IBAN regex scan. Never throws on
 * unexpected shapes — missing fields simply stay null.
 */
export function extractIdentityFields(input: {
  customFields?: Record<string, unknown> | null;
  rawExtraction?: Record<string, unknown> | null;
}): IdentityFields {
  const sources: Array<Record<string, unknown>> = [];
  if (input.customFields && typeof input.customFields === 'object') sources.push(input.customFields);
  if (input.rawExtraction && typeof input.rawExtraction === 'object') sources.push(input.rawExtraction);

  let iban: string | null = null;
  let vatId: string | null = null;
  let ico: string | null = null;

  for (const src of sources) {
    for (const [key, value] of Object.entries(src)) {
      if (typeof value !== 'string' || !value.trim()) continue;
      if (iban === null && keyMatches(key, IBAN_KEYS)) {
        const candidate = normalizeIban(value);
        if (isValidIbanFormat(candidate)) iban = candidate;
      } else if (vatId === null && keyMatches(key, VAT_KEYS)) {
        vatId = normalizeVatId(value);
      } else if (ico === null && keyMatches(key, ICO_KEYS)) {
        const candidate = normalizeIco(value);
        if (/^\d{8}$/.test(candidate)) ico = candidate;
      }
    }
    if (iban === null) {
      iban = scanTextForIban(Object.values(src));
    }
    if (iban && vatId && ico) break;
  }

  const country = detectCountry({ vatId, iban });
  return { iban, vatId, ico, country };
}

// ─── Verification → validation results ──────────────────────────────────────

/**
 * Run all applicable deterministic identity checks and return them in the
 * standard ValidationRuleResult shape so they merge seamlessly into the
 * existing validation pipeline (validationResults.rules).
 *
 * Severity policy:
 *   - IBAN checksum failure → 'error' (wrong account = money lost; the
 *     invoice should go to review before any payment/export).
 *   - IBAN malformed (right shape rejected by checksum is covered above;
 *     wrong shape entirely) → 'warning'.
 *   - Czech IČO checksum failure → 'warning' (vendor misidentification is
 *     serious but not directly a payment loss).
 *   - Non-Czech IČO or unknown country → NO check (never falsely flag
 *     foreign registration numbers).
 */
export function verifyIdentityFields(identity: IdentityFields): ValidationRuleResult[] {
  const results: ValidationRuleResult[] = [];

  if (identity.iban) {
    if (isValidIbanFormat(identity.iban)) {
      if (!isValidIbanChecksum(identity.iban)) {
        results.push({
          rule: 'iban_checksum',
          severity: 'error',
          message: `IBAN "${identity.iban}" fails its mod-97 checksum — a digit was likely misread or hallucinated. Verify against the document before paying.`,
          field: 'iban',
        });
      }
    } else {
      results.push({
        rule: 'iban_format',
        severity: 'warning',
        message: `Extracted IBAN "${identity.iban}" is not a valid IBAN format (15–34 chars: country + check digits + account). Verify manually.`,
        field: 'iban',
      });
    }
  }

  // Country-aware IČO check: ONLY for vendors detected as Czech.
  if (identity.ico && identity.country === 'CZ' && !isValidCzechIco(identity.ico)) {
    results.push({
      rule: 'ico_checksum',
      severity: 'warning',
      message: `Czech IČO "${identity.ico}" fails its mod-11 checksum — likely an OCR error. Verify the company registration number.`,
      field: 'ico',
    });
  }

  return results;
}
