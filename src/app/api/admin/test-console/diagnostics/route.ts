import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import {
  isValidIbanFormat,
  isValidIbanChecksum,
  normalizeIban,
  isValidCzechIco,
  normalizeIco,
  detectCountry,
} from '@/lib/verify-fields';
import { normalizeVendorKey } from '@/lib/vendor-profiles';

// ─── Admin Test Console — Diagnostics ─────────────────────────────────────────
//
// Runs the deterministic validation functions against a user-supplied value so
// the admin can confirm IBAN mod-97, Czech IČO mod-11, and vendor-profile
// lookups work correctly — without needing to parse an invoice.
//
// POST /api/admin/test-console/diagnostics?key=CRON_SECRET
// Body: { type: 'iban' | 'ico' | 'vendor', value: string }

async function authenticate(req: NextRequest): Promise<boolean> {
  const key = new URL(req.url).searchParams.get('key');
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return false;
  return !!key && key === cronSecret;
}

interface DiagnosticLine {
  label: string;
  value: string;
  pass: boolean | null; // null = informational, not pass/fail
}

interface DiagnosticResult {
  input: string;
  lines: DiagnosticLine[];
  error?: string;
}

function runIbanDiagnostics(raw: string): DiagnosticResult {
  const lines: DiagnosticLine[] = [];
  const normalized = normalizeIban(raw);
  const formatValid = isValidIbanFormat(normalized);
  const checksumValid = formatValid ? isValidIbanChecksum(normalized) : false;
  const country = normalized.slice(0, 2) || null;

  lines.push({ label: 'Input', value: raw, pass: null });
  lines.push({ label: 'Normalized', value: normalized || '(empty)', pass: null });
  lines.push({ label: 'Length', value: `${normalized.length} chars`, pass: normalized.length >= 15 && normalized.length <= 34 ? true : null });
  lines.push({ label: 'Country prefix', value: country || '—', pass: null });
  lines.push({
    label: 'Format (ISO 13616)',
    value: formatValid ? 'valid — 2-letter country + 2 check digits + BBAN' : 'invalid — expected 15–34 chars: country + check digits + account',
    pass: formatValid,
  });
  lines.push({
    label: 'Mod-97 checksum',
    value: checksumValid ? 'valid' : (formatValid ? 'FAILED — likely a transcription error' : 'skipped (format invalid)'),
    pass: formatValid ? checksumValid : null,
  });

  return { input: raw, lines };
}

function runIcoDiagnostics(raw: string): DiagnosticResult {
  const lines: DiagnosticLine[] = [];
  const normalized = normalizeIco(raw);
  const isCzechFormat = /^\d{8}$/.test(normalized);
  const checksumValid = isCzechFormat ? isValidCzechIco(normalized) : false;

  lines.push({ label: 'Input', value: raw, pass: null });
  lines.push({ label: 'Normalized', value: normalized || '(empty)', pass: null });
  lines.push({ label: 'Length', value: `${normalized.length} digits`, pass: null });
  lines.push({
    label: 'Format (Czech IČO)',
    value: isCzechFormat ? 'valid — 8 digits' : 'invalid — Czech IČO is exactly 8 digits',
    pass: isCzechFormat,
  });
  lines.push({
    label: 'Mod-11 checksum',
    value: checksumValid ? 'valid' : (isCzechFormat ? 'FAILED — likely a transcription error' : 'skipped (not 8 digits)'),
    pass: isCzechFormat ? checksumValid : null,
  });
  lines.push({
    label: 'Country note',
    value: 'Mod-11 check only runs for Czech vendors. Foreign company IDs (German Steuernummer, etc.) are never false-flagged.',
    pass: null,
  });

  return { input: raw, lines };
}

async function runVendorDiagnostics(raw: string): Promise<DiagnosticResult> {
  const lines: DiagnosticLine[] = [];
  const matchKey = normalizeVendorKey(raw);

  lines.push({ label: 'Input', value: raw, pass: null });
  lines.push({ label: 'Normalized matchKey', value: matchKey || '(empty)', pass: null });

  if (!matchKey) {
    lines.push({ label: 'Result', value: 'No matchKey — cannot search.', pass: false });
    return { input: raw, lines };
  }

  // Search all users' profiles (admin context) for this vendor.
  const profiles = await db.vendorProfile.findMany({
    where: { matchKey },
    select: {
      userId: true,
      matchKey: true,
      vatId: true,
      vat: true,
      iban: true,
      ico: true,
      email: true,
      phone: true,
      address: true,
      candidates: true,
      amountStats: true,
      invoiceCount: true,
      firstSeenAt: true,
      lastSeenAt: true,
    },
    orderBy: { lastSeenAt: 'desc' },
    take: 50,
  });

  if (profiles.length === 0) {
    lines.push({ label: 'Result', value: `No VendorProfile rows found for matchKey "${matchKey}".`, pass: false });
    lines.push({ label: 'Hint', value: 'Parse an invoice from this vendor first — a profile is created on first save.', pass: null });
    return { input: raw, lines };
  }

  lines.push({ label: 'Profiles found', value: `${profiles.length} (across ${new Set(profiles.map((p) => p.userId)).size} user(s))`, pass: true });

  for (const p of profiles) {
    lines.push({ label: `— User ${p.userId.slice(0, 8)}…`, value: `${p.invoiceCount} invoice(s), last seen ${new Date(p.lastSeenAt).toISOString().slice(0, 10)}`, pass: null });
    const fields: Array<[string, unknown]> = [
      ['VAT ID', p.vat],
      ['IBAN', p.iban],
      ['IČO', p.ico],
      ['Email', p.email],
      ['Phone', p.phone],
      ['Address', p.address],
    ];
    for (const [label, val] of fields) {
      if (val && typeof val === 'object' && 'value' in (val as Record<string, unknown>)) {
        const fv = val as { value: string; count: number };
        lines.push({ label: `  ${label}`, value: `"${fv.value}" (seen ${fv.count}×)`, pass: null });
      }
    }
    if (p.candidates && typeof p.candidates === 'object' && Object.keys(p.candidates as object).length > 0) {
      lines.push({ label: '  Candidates', value: JSON.stringify(p.candidates), pass: null });
    }
  }

  return { input: raw, lines };
}

export async function POST(req: NextRequest) {
  const isAuthed = await authenticate(req);
  if (!isAuthed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let type: string;
  let value: string;
  try {
    const body = await req.json();
    type = body?.type;
    value = body?.value;
    if (typeof type !== 'string' || typeof value !== 'string') {
      return NextResponse.json({ error: 'type (string) and value (string) are required.' }, { status: 400 });
    }
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  try {
    let result: DiagnosticResult;
    switch (type) {
      case 'iban':
        result = runIbanDiagnostics(value);
        break;
      case 'ico':
        result = runIcoDiagnostics(value);
        break;
      case 'vendor':
        result = await runVendorDiagnostics(value);
        break;
      default:
        return NextResponse.json(
          { error: `Unknown type "${type}". Valid: iban, ico, vendor.` },
          { status: 400 },
        );
    }
    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
