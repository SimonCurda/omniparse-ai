import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';

// ─── Admin Test Console — SQL Sandbox ─────────────────────────────────────────
//
// Runs read-only SQL queries against the production database from the admin
// panel, so the admin can verify vendor profiles, inspect invoices, check audit
// logs, etc. without opening Supabase Studio.
//
// SAFETY (defense in depth — all four layers must pass):
//   1. Admin auth via ?key=CRON_SECRET (same as every other admin route).
//   2. Single-statement only: reject if the trimmed query contains a semicolon
//      anywhere (prevents statement stacking).
//   3. Read-only prefix: the first keyword must be SELECT or WITH (case-
//      insensitive). Rejects INSERT/UPDATE/DELETE/DROP/ALTER/etc. upfront.
//   4. Subquery wrap: the user SQL is embedded as `SELECT * FROM (<sql>) AS _q
//      LIMIT 1000` — even if a malicious keyword slipped through layer 3, it
//      cannot mutate data inside a subquery.
//
// Every query (success or failure) is written to AuditLog so there's a
// permanent record of what the admin ran.
//
// POST /api/admin/test-console/sql?key=CRON_SECRET
// Body: { query: string }

async function authenticate(req: NextRequest): Promise<boolean> {
  const key = new URL(req.url).searchParams.get('key');
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return false;
  return !!key && key === cronSecret;
}

const MAX_ROWS = 1000;
const QUERY_TIMEOUT_MS = 10_000;

export async function POST(req: NextRequest) {
  const isAuthed = await authenticate(req);
  if (!isAuthed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let query: string;
  try {
    const body = await req.json();
    if (typeof body?.query !== 'string' || !body.query.trim()) {
      return NextResponse.json({ error: 'query (string) is required.' }, { status: 400 });
    }
    query = body.query;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  // ── Layer 2: strip trailing semicolons, reject any remaining semicolons ──
  const trimmed = query.trim().replace(/;+\s*$/, '');
  if (trimmed.includes(';')) {
    return NextResponse.json(
      { error: 'Multiple statements are not allowed. Run one query at a time.' },
      { status: 400 },
    );
  }

  // ── Layer 3: read-only prefix check ──
  const firstWord = (trimmed.match(/^\s*(\w+)/)?.[1] ?? '').toUpperCase();
  if (firstWord !== 'SELECT' && firstWord !== 'WITH') {
    return NextResponse.json(
      { error: `Only SELECT / WITH queries are allowed (got "${firstWord || 'empty'}").` },
      { status: 400 },
    );
  }

  // ── Layer 4: wrap in a read-only subquery with a hard row cap ──
  const wrappedSql = `SELECT * FROM (${trimmed}) AS _q LIMIT ${MAX_ROWS}`;

  const startedAt = Date.now();
  let result: Record<string, unknown>[] = [];
  let error: string | null = null;

  try {
    // Race the query against a timeout — protects against runaway queries.
    const queryPromise = db.$queryRawUnsafe<Record<string, unknown>[]>(wrappedSql);
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`Query timed out after ${QUERY_TIMEOUT_MS / 1000}s`)),
        QUERY_TIMEOUT_MS,
      ),
    );
    const raw = await Promise.race([queryPromise, timeoutPromise]);
    // Prisma returns arrays; BigInt values must be serialized to strings.
    result = (raw as unknown[]).map((row) => {
      if (row && typeof row === 'object' && !Array.isArray(row)) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
          out[k] = typeof v === 'bigint' ? v.toString() : v;
        }
        return out;
      }
      return { value: row };
    });
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  const durationMs = Date.now() - startedAt;

  // ── Audit log (best-effort — never block on it) ──
  // AuditLog.userId has a FK to User, so we need a real user ID. Look up the
  // admin by ADMIN_EMAIL (the same env var that grants admin panel access).
  // If the lookup fails, skip logging — the query result is still returned.
  try {
    const adminEmail = process.env.ADMIN_EMAIL;
    if (adminEmail) {
      const adminUser = await db.user.findFirst({
        where: { email: { equals: adminEmail, mode: 'insensitive' } },
        select: { id: true },
      });
      if (adminUser) {
        await db.auditLog.create({
          data: {
            userId: adminUser.id,
            action: 'admin_sql_query',
            details: {
              query: trimmed.slice(0, 2000),
              success: error === null,
              error: error?.slice(0, 500) ?? null,
              rowCount: result.length,
              durationMs,
            },
          },
        });
      }
    }
  } catch {
    // If audit logging fails, still return the query result.
  }

  if (error) {
    return NextResponse.json({ error, durationMs }, { status: 400 });
  }

  return NextResponse.json({
    rows: result,
    rowCount: result.length,
    truncated: result.length >= MAX_ROWS,
    durationMs,
  });
}
