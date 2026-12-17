// ─── Vendor Profiles — deterministic vendor memory (no AI, no credits) ──────
//
// Founder-specified design, implemented 100% algorithmically:
//   1. Static vendor facts (VAT ID, IBAN, IČO, email, phone, address) are
//      remembered per vendor, per user.
//   2. After EVERY extraction the parsed identity fields are checked against
//      the profile — mismatches are FLAGGED as validation warnings (possible
//      hallucinations) but never auto-changed.
//   3. New vendors get a profile automatically on first extraction.
//   4. Profile updates use weighted voting so the profile can't "overwrite
//      itself into slop":
//        - a value matching the canonical one increments its weight
//        - a DIFFERENT value only becomes canonical after CANONICAL_FLIP_MIN
//          consistent sightings AND reaching the old value's weight — a
//          single misread can never flip anything
//        - human corrections carry CORRECTION_WEIGHT votes and clear the
//          field's candidates (a confirmed correction wins outright)
//   5. Amount plausibility: with enough history (MIN_AMOUNT_SAMPLES), an
//      amount far outside the vendor's typical range (>10× max or <min/10)
//      is flagged for review.
//
// Everything here is pure code + DB reads/writes. No LLM calls, so using
// vendor profiles never burns AI credits.

import { Prisma, VendorProfile as VendorProfileRow } from '@prisma/client';
import { db } from '@/lib/db';
import type { ValidationRuleResult } from './invoice-engine';
import { normalizeIban, normalizeVatId, normalizeIco } from './verify-fields';

// ─── Tunables ───────────────────────────────────────────────────────────────

/** A differing value must be seen at least this many times to flip canonical. */
export const CANONICAL_FLIP_MIN = 3;
/** A human-confirmed correction counts as this many votes. */
export const CORRECTION_WEIGHT = 5;
/** Amount plausibility is only checked once this many samples exist. */
export const MIN_AMOUNT_SAMPLES = 5;
/** Flag when amount > 10× the vendor's historical max, or < min/10. */
export const AMOUNT_OUTLIER_FACTOR = 10;

// ─── Types ──────────────────────────────────────────────────────────────────

/** Canonical (weighted-voted) value of one static field. */
export interface VendorFieldValue {
  value: string;
  count: number;
}

/** Alternative values seen so far, per field: { [field]: { [value]: count } } */
export type CandidateMap = Record<string, Record<string, number>>;

/** Per-currency amount statistics. */
export interface AmountStats {
  count: number;
  sum: number;
  min: number;
  max: number;
}

export type ProfileField = 'vat' | 'iban' | 'ico' | 'email' | 'phone' | 'address';

const PROFILE_FIELDS: ProfileField[] = ['vat', 'iban', 'ico', 'email', 'phone', 'address'];

/** Identity facts from one extraction (all optional — missing = unknown). */
export interface VendorIdentity {
  vendorName: string | null;
  vatId?: string | null;
  iban?: string | null;
  ico?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
}

// ─── Vendor name normalization (match key) ──────────────────────────────────

// Legal-form suffixes (CZ/SK/PL/DE/EN) removed so "Alfa Tech s.r.o." and
// "alfa tech spol. s r.o." resolve to the same vendor.
const LEGAL_FORM_RE =
  /\b(s\.?\s*r\.?\s*o\.?|spol\.?\s*s\s*r\.?\s*o\.?|a\.?\s*s\.?|v\.?\s*o\.?\s*s\.?|z\.?\s*s\.?|o\.?\s*p\.?\s*s\.?|k\.?\s*s\.?|s\.?\s*p\.?\s*z\s*o\.?\s*o\.?|s\.?\s*p\.?\s*o\.?|gmbh|ltd|llc|inc|plc)\b/gi;

/**
 * Normalize a vendor name into a stable match key: strip diacritics (OCR
 * often drops them), lowercase, remove legal-form suffixes and punctuation,
 * collapse whitespace.
 */
export function normalizeVendorKey(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // strip diacritics
    .toLowerCase()
    .replace(LEGAL_FORM_RE, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Per-field value normalization for comparison. */
function normalizeFieldValue(field: ProfileField, value: string): string {
  switch (field) {
    case 'vat':
      return normalizeVatId(value);
    case 'iban':
      return normalizeIban(value);
    case 'ico':
      return normalizeIco(value);
    case 'email':
      return value.trim().toLowerCase();
    case 'phone':
      return value.replace(/[\s()+.-]/g, '');
    case 'address':
      return value.trim().toLowerCase().replace(/\s+/g, ' ');
  }
}

/** Human-readable label for validation messages. */
const FIELD_LABELS: Record<ProfileField, string> = {
  vat: 'VAT ID',
  iban: 'IBAN',
  ico: 'IČO',
  email: 'email',
  phone: 'phone',
  address: 'address',
};

// ─── Profile lookup ─────────────────────────────────────────────────────────


/**
 * Find the user's vendor profile for this identity. VAT ID (exact, strongest)
 * first, then normalized vendor name. Returns null for unknown vendors —
 * the caller then creates a profile on first sight.
 */
export async function findVendorProfile(
  userId: string,
  identity: VendorIdentity,
): Promise<VendorProfileRow | null> {
  if (identity.vatId) {
    const vat = normalizeVatId(identity.vatId);
    const byVat = await db.vendorProfile.findFirst({
      where: { userId, vatId: vat },
    });
    if (byVat) return byVat;
  }
  if (identity.vendorName) {
    const key = normalizeVendorKey(identity.vendorName);
    if (!key) return null;
    return db.vendorProfile.findUnique({
      where: { userId_matchKey: { userId, matchKey: key } },
    });
  }
  return null;
}

// ─── Profile check (flag mismatches — never auto-change) ────────────────────

/**
 * Compare an extraction against the vendor's learned profile.
 * Returns validation warnings (standard ValidationRuleResult shape) for:
 *   - identity fields that differ from the canonical value (possible OCR
 *     hallucination — or a genuine vendor change; a human decides)
 *   - amounts far outside the vendor's typical range (with enough samples)
 * Always pure flags — this function NEVER writes to the profile.
 */
export function checkVendorProfile(
  profile: VendorProfileRow,
  identity: VendorIdentity,
  amount: number | null,
  currency: string | null,
): ValidationRuleResult[] {
  const results: ValidationRuleResult[] = [];

  const extracted: Partial<Record<ProfileField, string>> = {
    vat: identity.vatId ?? undefined,
    iban: identity.iban ?? undefined,
    ico: identity.ico ?? undefined,
    email: identity.email ?? undefined,
    phone: identity.phone ?? undefined,
    address: identity.address ?? undefined,
  };

  for (const field of PROFILE_FIELDS) {
    const rawValue = extracted[field];
    if (!rawValue) continue;
    const canonical = profile[field] as VendorFieldValue | null;
    if (!canonical || typeof canonical.value !== 'string') continue;

    const extractedNorm = normalizeFieldValue(field, rawValue);
    const canonicalNorm = normalizeFieldValue(field, canonical.value);
    if (extractedNorm === canonicalNorm) continue;

    results.push({
      rule: 'vendor_profile',
      severity: 'warning',
      message: `Extracted ${FIELD_LABELS[field]} "${rawValue}" differs from the learned vendor profile ("${canonical.value}", seen ${canonical.count}×) — possible OCR error or vendor change. Verify before paying.`,
      field,
    });
  }

  // Amount plausibility (needs enough history to be meaningful)
  if (amount !== null && currency) {
    const stats = (profile.amountStats as Record<string, AmountStats> | null)?.[currency];
    if (stats && stats.count >= MIN_AMOUNT_SAMPLES) {
      const tooHigh = amount > stats.max * AMOUNT_OUTLIER_FACTOR;
      const tooLow = stats.min > 0 && amount > 0 && amount < stats.min / AMOUNT_OUTLIER_FACTOR;
      if (tooHigh || tooLow) {
        results.push({
          rule: 'vendor_profile',
          severity: 'warning',
          message: `Amount (${amount.toLocaleString('en-US')} ${currency}) is far outside the typical range for this vendor (${stats.min.toLocaleString('en-US')}–${stats.max.toLocaleString('en-US')} ${currency} across ${stats.count} invoices) — verify the amount and decimal placement.`,
          field: 'amount',
        });
      }
    }
  }

  return results;
}

// ─── Weighted vote (pure — the anti-slop core) ─────────────────────────────

export interface VoteOutcome {
  canonical: VendorFieldValue;
  candidates: Record<string, number>;
}

/**
 * One weighted vote on a single field. Pure — no DB.
 *
 * - No canonical yet → adopt the value at weight 1.
 * - Value matches canonical → reinforce (count + 1), drop any stale candidate.
 * - Value differs → accumulate as a candidate; flip the canonical ONLY when
 *   the candidate has been seen CANONICAL_FLIP_MIN+ times AND at least as
 *   often as the current canonical. On flip, the old canonical is kept as a
 *   candidate (a genuine re-confirmation can win it back later).
 *
 * Always returns the new state (every path changes at least a counter).
 */
export function voteFieldUpdate(
  canonical: VendorFieldValue | null,
  fieldCandidates: Record<string, number> | undefined,
  value: string,
): VoteOutcome {
  const cands = { ...(fieldCandidates ?? {}) };

  if (!canonical) {
    delete cands[value];
    return { canonical: { value, count: 1 }, candidates: cands };
  }

  if (canonical.value === value) {
    delete cands[value];
    return { canonical: { value, count: canonical.count + 1 }, candidates: cands };
  }

  cands[value] = (cands[value] ?? 0) + 1;
  if (cands[value] >= CANONICAL_FLIP_MIN && cands[value] >= canonical.count) {
    // Proven: flip. Old canonical becomes a candidate with its weight.
    const newCount = cands[value];
    cands[canonical.value] = canonical.count;
    delete cands[value];
    return { canonical: { value, count: newCount }, candidates: cands };
  }

  return { canonical, candidates: cands }; // no flip — canonical unchanged
}

// ─── Profile update (weighted voting) ───────────────────────────────────────

/** Read the stored canonical value of a field (or null). */
function readCanonical(profile: VendorProfileRow | null, field: ProfileField): VendorFieldValue | null {
  const v = profile?.[field] as VendorFieldValue | null | undefined;
  return v && typeof v.value === 'string' && typeof v.count === 'number' ? v : null;
}

/**
 * Register one extraction against the user's vendor profiles (create if new).
 * Weighted voting per the module header: matching values increment their
 * weight; differing values accumulate as candidates and only flip the
 * canonical value after CANONICAL_FLIP_MIN consistent sightings AND reaching
 * the old weight. Wrapped by callers in try/catch — best-effort, never
 * blocks parsing.
 */
export async function updateVendorProfile(
  userId: string,
  identity: VendorIdentity,
  amount: number | null,
  currency: string | null,
): Promise<void> {
  const key = identity.vendorName ? normalizeVendorKey(identity.vendorName) : '';
  if (!key) return; // nothing to key a profile on

  const existing = await findVendorProfile(userId, identity);

  const extracted: Partial<Record<ProfileField, string>> = {
    vat: identity.vatId ?? undefined,
    iban: identity.iban ?? undefined,
    ico: identity.ico ?? undefined,
    email: identity.email ?? undefined,
    phone: identity.phone ?? undefined,
    address: identity.address ?? undefined,
  };

  // ── New vendor → create the profile (weight 1 per present field) ──
  if (!existing) {
    const fields: Record<string, VendorFieldValue> = {};
    for (const field of PROFILE_FIELDS) {
      const raw = extracted[field];
      if (raw) fields[field] = { value: normalizeFieldValue(field, raw), count: 1 };
    }
    const amountStats = amount !== null && currency
      ? { [currency]: { count: 1, sum: amount, min: amount, max: amount } as AmountStats }
      : undefined;
    await db.vendorProfile.create({
      data: {
        userId,
        matchKey: key,
        vatId: identity.vatId ? normalizeVatId(identity.vatId) : null,
        vat: (fields.vat as unknown as Prisma.InputJsonValue) ?? undefined,
        iban: (fields.iban as unknown as Prisma.InputJsonValue) ?? undefined,
        ico: (fields.ico as unknown as Prisma.InputJsonValue) ?? undefined,
        email: (fields.email as unknown as Prisma.InputJsonValue) ?? undefined,
        phone: (fields.phone as unknown as Prisma.InputJsonValue) ?? undefined,
        address: (fields.address as unknown as Prisma.InputJsonValue) ?? undefined,
        amountStats: (amountStats as unknown as Prisma.InputJsonValue) ?? undefined,
        invoiceCount: 1,
      },
    });
    return;
  }

  // ── Known vendor → weighted vote ──
  const candidates: CandidateMap = { ...((existing.candidates as CandidateMap | null) ?? {}) };
  const updates: Record<string, unknown> = {
    invoiceCount: existing.invoiceCount + 1,
    lastSeenAt: new Date(),
  };

  for (const field of PROFILE_FIELDS) {
    const raw = extracted[field];
    if (!raw) continue;
    const value = normalizeFieldValue(field, raw);
    const canonical = readCanonical(existing, field);

    const outcome = voteFieldUpdate(canonical, candidates[field], value);
    updates[field] = outcome.canonical;
    candidates[field] = outcome.candidates;
  }

  // Adopt the strong VAT key if we don't have one yet.
  if (!existing.vatId && identity.vatId) {
    updates.vatId = normalizeVatId(identity.vatId);
  }

  // ── Amount stats ──
  if (amount !== null && currency) {
    const allStats = { ...((existing.amountStats as Record<string, AmountStats> | null) ?? {}) };
    const s = allStats[currency];
    allStats[currency] = {
      count: (s?.count ?? 0) + 1,
      sum: (s?.sum ?? 0) + amount,
      min: Math.min(s?.min ?? amount, amount),
      max: Math.max(s?.max ?? amount, amount),
    };
    updates.amountStats = allStats;
  }

  await db.vendorProfile.update({
    where: { id: existing.id },
    data: updates as Prisma.VendorProfileUpdateInput,
  });
}

// ─── Human corrections ──────────────────────────────────────────────────────

/**
 * Apply a human-confirmed correction to a vendor profile: the corrected
 * value becomes canonical with a CORRECTION_WEIGHT boost, and the field's
 * candidate list is CLEARED (the human has spoken — stale OCR votes must
 * not drag the profile back). Exported for the (future) profile-editing UI.
 */
export async function applyVendorCorrection(
  userId: string,
  vendorName: string,
  field: ProfileField,
  correctedValue: string,
): Promise<void> {
  const key = normalizeVendorKey(vendorName);
  if (!key) throw new Error('Cannot normalize vendor name');
  const profile = await db.vendorProfile.findUnique({
    where: { userId_matchKey: { userId, matchKey: key } },
  });
  if (!profile) throw new Error('Vendor profile not found');

  const value = normalizeFieldValue(field, correctedValue);
  const canonical = readCanonical(profile, field);
  const candidates: CandidateMap = { ...((profile.candidates as CandidateMap | null) ?? {}) };
  delete candidates[field]; // cleared — correction wins outright

  const updates: Record<string, unknown> = {
    candidates,
    [field]: {
      value,
      count: (canonical && normalizeFieldValue(field, canonical.value) === value ? canonical.count : 0) + CORRECTION_WEIGHT,
    },
  };
  if (field === 'vat') updates.vatId = value;

  await db.vendorProfile.update({
    where: { id: profile.id },
    data: updates as Prisma.VendorProfileUpdateInput,
  });
}
