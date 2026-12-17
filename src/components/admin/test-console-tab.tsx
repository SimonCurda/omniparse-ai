'use client';

import { useState, useCallback, useRef, useEffect } from 'react';
import {
  Terminal,
  Play,
  Trash2,
  Save,
  Database,
  ShieldCheck,
  Search,
  Loader2,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Bookmark,
  ChevronRight,
} from 'lucide-react';
import { toast } from 'sonner';

// ─── Admin Test Console Tab ───────────────────────────────────────────────────
//
// Browser-based testing surface for the admin: run read-only SQL against prod,
// verify IBAN/IČO checksums, look up vendor profiles — without needing the
// codebase locally or opening Supabase Studio.
//
// Three sections:
//   1. SQL Sandbox — textarea + results table + saved queries (localStorage)
//   2. Diagnostics — IBAN / IČO / vendor-profile one-click validators
//   3. Output panel — terminal-style streaming log

interface TestConsoleTabProps {
  secret: string;
}

interface SqlResult {
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
  durationMs: number;
  error?: string;
}

interface DiagnosticLine {
  label: string;
  value: string;
  pass: boolean | null;
}

interface DiagnosticResult {
  input: string;
  lines: DiagnosticLine[];
  error?: string;
}

interface SavedQuery {
  label: string;
  sql: string;
}

const QUICK_QUERIES: SavedQuery[] = [
  {
    label: 'Vendor Profiles',
    sql: 'SELECT "matchKey", "vatId", "invoiceCount", "iban"->>\'value\' AS canonical_iban, "candidates" IS NOT NULL AS has_disagreements, "lastSeenAt" FROM "VendorProfile" ORDER BY "invoiceCount" DESC, "lastSeenAt" DESC LIMIT 20',
  },
  {
    label: 'Recent Invoices',
    sql: 'SELECT "invNumber", "vendor", "total", "currency", "validationStatus", "approvalStatus", "createdAt" FROM "Invoice" ORDER BY "createdAt" DESC LIMIT 20',
  },
  {
    label: 'Audit Log',
    // NOTE: AuditLog has no createdAt column — it's an append-only log;
    // order isn't guaranteed without a timestamp, so we take the latest IDs.
    sql: 'SELECT "action", "invoiceId", "userId", "details" FROM "AuditLog" LIMIT 20',
  },
  {
    label: 'Parse Errors',
    sql: 'SELECT "invNumber", "vendor", "validationStatus", "errorMessage", "createdAt" FROM "Invoice" WHERE "validationStatus" = \'fail\' ORDER BY "createdAt" DESC LIMIT 20',
  },
  {
    label: 'Pending Reviews',
    // PendingReview holds raw inbound emails, not parsed invoices —
    // its columns are the email metadata itself.
    sql: 'SELECT "fromAddress", "subject", "classification", "status", "receivedAt" FROM "PendingReview" ORDER BY "receivedAt" DESC LIMIT 20',
  },
  {
    label: 'User Count by Plan',
    sql: 'SELECT "plan", COUNT(*) AS user_count FROM "User" GROUP BY "plan" ORDER BY user_count DESC',
  },
];

const STORAGE_KEY = 'omniparse-test-console-saved-queries';

export function TestConsoleTab({ secret }: TestConsoleTabProps) {
  // ── SQL Sandbox state ──
  const [sql, setSql] = useState('');
  const [sqlResult, setSqlResult] = useState<SqlResult | null>(null);
  const [sqlLoading, setSqlLoading] = useState(false);
  const [savedQueries, setSavedQueries] = useState<SavedQuery[]>([]);
  const [newQueryLabel, setNewQueryLabel] = useState('');
  const outputRef = useRef<HTMLDivElement>(null);

  // ── Diagnostics state ──
  const [ibanInput, setIbanInput] = useState('');
  const [icoInput, setIcoInput] = useState('');
  const [vendorInput, setVendorInput] = useState('');
  const [diagLoading, setDiagLoading] = useState<string | null>(null);

  // ── Output log (terminal-style) ──
  const [logLines, setLogLines] = useState<{ text: string; type: 'cmd' | 'ok' | 'err' | 'info' }[]>([]);

  // ── Load saved queries from localStorage ──
  useEffect(() => {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored) setSavedQueries(JSON.parse(stored));
    } catch {
      // ignore parse errors
    }
  }, []);

  const appendLog = useCallback((text: string, type: 'cmd' | 'ok' | 'err' | 'info' = 'info') => {
    setLogLines((prev) => [...prev, { text, type }]);
    // Auto-scroll to bottom
    requestAnimationFrame(() => {
      if (outputRef.current) {
        outputRef.current.scrollTop = outputRef.current.scrollHeight;
      }
    });
  }, []);

  // ── Run SQL ──
  const runSql = useCallback(async () => {
    if (!sql.trim()) {
      toast.error('Query is empty');
      return;
    }
    if (!secret) {
      toast.error('Admin secret required');
      return;
    }
    setSqlLoading(true);
    appendLog(`> ${sql.trim().slice(0, 120)}${sql.trim().length > 120 ? '…' : ''}`, 'cmd');
    try {
      const res = await fetch(`/api/admin/test-console/sql?key=${encodeURIComponent(secret)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: sql }),
      });
      const data: SqlResult = await res.json();
      if (!res.ok) {
        setSqlResult(null);
        appendLog(`✗ ERROR: ${data.error || res.statusText}`, 'err');
        toast.error(data.error || 'Query failed');
      } else {
        setSqlResult(data);
        appendLog(
          `✓ ${data.rowCount} row(s)${data.truncated ? ' (truncated at 1000)' : ''} in ${data.durationMs}ms`,
          'ok',
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      appendLog(`✗ FETCH ERROR: ${msg}`, 'err');
      toast.error(msg);
    } finally {
      setSqlLoading(false);
    }
  }, [sql, secret, appendLog]);

  // ── Run diagnostics ──
  const runDiagnostic = useCallback(
    async (type: 'iban' | 'ico' | 'vendor', value: string) => {
      if (!value.trim()) {
        toast.error(`Enter a value to verify`);
        return;
      }
      if (!secret) {
        toast.error('Admin secret required');
        return;
      }
      setDiagLoading(type);
      appendLog(`> verify ${type}: "${value}"`, 'cmd');
      try {
        const res = await fetch(`/api/admin/test-console/diagnostics?key=${encodeURIComponent(secret)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type, value }),
        });
        const data: DiagnosticResult = await res.json();
        if (!res.ok) {
          appendLog(`✗ ERROR: ${data.error || res.statusText}`, 'err');
          toast.error(data.error || 'Diagnostic failed');
          return;
        }
        for (const line of data.lines) {
          const icon = line.pass === true ? '✓' : line.pass === false ? '✗' : '·';
          appendLog(`  ${icon} ${line.label}: ${line.value}`, line.pass === false ? 'err' : line.pass === true ? 'ok' : 'info');
        }
        appendLog('─'.repeat(60), 'info');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendLog(`✗ FETCH ERROR: ${msg}`, 'err');
        toast.error(msg);
      } finally {
        setDiagLoading(null);
      }
    },
    [secret, appendLog],
  );

  // ── Saved query management ──
  const saveCurrentQuery = useCallback(() => {
    if (!sql.trim()) {
      toast.error('Write a query first');
      return;
    }
    if (!newQueryLabel.trim()) {
      toast.error('Enter a label for the saved query');
      return;
    }
    const updated = [...savedQueries.filter((q) => q.label !== newQueryLabel.trim()), { label: newQueryLabel.trim(), sql }];
    setSavedQueries(updated);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
    } catch {
      // ignore storage errors
    }
    setNewQueryLabel('');
    toast.success('Query saved');
  }, [sql, newQueryLabel, savedQueries]);

  const deleteSavedQuery = useCallback(
    (label: string) => {
      const updated = savedQueries.filter((q) => q.label !== label);
      setSavedQueries(updated);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
      } catch {
        // ignore
      }
    },
    [savedQueries],
  );

  const clearLog = useCallback(() => setLogLines([]), []);

  // ── Render helpers ──
  const logColor = (type: string) => {
    switch (type) {
      case 'cmd': return 'text-amber-400';
      case 'ok': return 'text-emerald-400';
      case 'err': return 'text-red-400';
      default: return 'text-zinc-300';
    }
  };

  const columns = sqlResult?.rows.length ? Object.keys(sqlResult.rows[0]) : [];

  return (
    <div className="space-y-6">
      {/* ── Header ── */}
      <div className="flex items-center gap-2">
        <Terminal className="h-5 w-5 text-amber-500" />
        <h2 className="text-lg font-semibold">Test Console</h2>
        <span className="text-xs text-muted-foreground ml-2">
          Run read-only SQL, verify checksums, look up vendor profiles — all from the browser.
        </span>
      </div>

      {/* ── SQL Sandbox ── */}
      <div className="rounded-xl border border-border bg-card p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Database className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">SQL Sandbox</h3>
          <span className="text-xs text-muted-foreground ml-auto">
            Read-only · SELECT/WITH only · 1000 row cap · 10s timeout · audit-logged
          </span>
        </div>

        <textarea
          value={sql}
          onChange={(e) => setSql(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              runSql();
            }
          }}
          placeholder='SELECT * FROM "VendorProfile" ORDER BY "lastSeenAt" DESC LIMIT 10;'
          className="w-full h-28 px-3 py-2 rounded-lg border border-border bg-zinc-950 text-zinc-100 font-mono text-xs resize-y focus:outline-none focus:ring-1 focus:ring-amber-500"
          spellCheck={false}
        />

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={runSql}
            disabled={sqlLoading || !sql.trim()}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500 text-white text-xs font-medium hover:bg-amber-600 transition-colors disabled:opacity-50"
          >
            {sqlLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
            Run Query
            <span className="text-amber-200 ml-1 hidden sm:inline">⌘↵</span>
          </button>
          <button
            onClick={() => { setSql(''); setSqlResult(null); }}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs hover:bg-muted/50 transition-colors"
          >
            <Trash2 className="h-3 w-3" /> Clear
          </button>
          <input
            type="text"
            value={newQueryLabel}
            onChange={(e) => setNewQueryLabel(e.target.value)}
            placeholder="Label…"
            className="px-2 py-1.5 rounded-lg border border-border bg-card text-xs w-32"
          />
          <button
            onClick={saveCurrentQuery}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs hover:bg-muted/50 transition-colors"
          >
            <Save className="h-3 w-3" /> Save
          </button>
        </div>

        {/* Quick + saved queries */}
        <div className="flex flex-wrap gap-1.5">
          {QUICK_QUERIES.map((q) => (
            <button
              key={q.label}
              onClick={() => setSql(q.sql)}
              className="flex items-center gap-1 px-2.5 py-1 rounded-md border border-border bg-muted/30 text-xs hover:bg-muted/70 transition-colors"
              title={q.sql}
            >
              <ChevronRight className="h-3 w-3 text-muted-foreground" />
              {q.label}
            </button>
          ))}
          {savedQueries.map((q) => (
            <div key={q.label} className="flex items-center group">
              <button
                onClick={() => setSql(q.sql)}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md border border-amber-500/30 bg-amber-500/5 text-xs hover:bg-amber-500/10 transition-colors"
                title={q.sql}
              >
                <Bookmark className="h-3 w-3 text-amber-500" />
                {q.label}
              </button>
              <button
                onClick={() => deleteSavedQuery(q.label)}
                className="ml-0.5 text-muted-foreground hover:text-red-500 opacity-0 group-hover:opacity-100 transition-opacity"
                title="Delete saved query"
              >
                <XCircle className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>

        {/* Results table */}
        {sqlResult && sqlResult.rows.length > 0 && (
          <div className="rounded-lg border border-border overflow-hidden">
            <div className="flex items-center justify-between px-3 py-1.5 bg-muted/50 border-b border-border text-xs text-muted-foreground">
              <span>
                {sqlResult.rowCount} row(s){sqlResult.truncated ? ' (truncated at 1000)' : ''} · {sqlResult.durationMs}ms
              </span>
            </div>
            <div className="overflow-x-auto max-h-96 overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-zinc-900 text-zinc-300">
                  <tr>
                    {columns.map((col) => (
                      <th key={col} className="text-left px-3 py-2 font-medium whitespace-nowrap">
                        {col}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="font-mono text-zinc-400">
                  {sqlResult.rows.map((row, i) => (
                    <tr key={i} className="border-t border-zinc-800 hover:bg-zinc-900/50">
                      {columns.map((col) => (
                        <td key={col} className="px-3 py-1.5 whitespace-nowrap max-w-xs truncate" title={String(row[col] ?? '')}>
                          {row[col] === null ? <span className="text-zinc-600 italic">null</span> : String(row[col] ?? '')}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {sqlResult && sqlResult.rows.length === 0 && !sqlResult.error && (
          <div className="text-center py-6 text-xs text-muted-foreground">
            Query returned 0 rows
          </div>
        )}
      </div>

      {/* ── Diagnostics ── */}
      <div className="rounded-xl border border-border bg-card p-4 space-y-3">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-sm font-semibold">Diagnostics</h3>
          <span className="text-xs text-muted-foreground ml-auto">
            Verify checksums + look up vendor profiles without parsing an invoice
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {/* IBAN */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-muted-foreground">IBAN (mod-97)</label>
            <div className="flex gap-1.5">
              <input
                type="text"
                value={ibanInput}
                onChange={(e) => setIbanInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') runDiagnostic('iban', ibanInput); }}
                placeholder="CZ1234567890123456789010"
                className="flex-1 px-2.5 py-1.5 rounded-lg border border-border bg-card text-xs font-mono"
                spellCheck={false}
              />
              <button
                onClick={() => runDiagnostic('iban', ibanInput)}
                disabled={diagLoading === 'iban'}
                className="px-2.5 py-1.5 rounded-lg bg-amber-500 text-white text-xs hover:bg-amber-600 disabled:opacity-50"
              >
                {diagLoading === 'iban' ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Check'}
              </button>
            </div>
          </div>

          {/* IČO */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-muted-foreground">IČO (CZ mod-11)</label>
            <div className="flex gap-1.5">
              <input
                type="text"
                value={icoInput}
                onChange={(e) => setIcoInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') runDiagnostic('ico', icoInput); }}
                placeholder="12345678"
                className="flex-1 px-2.5 py-1.5 rounded-lg border border-border bg-card text-xs font-mono"
                spellCheck={false}
              />
              <button
                onClick={() => runDiagnostic('ico', icoInput)}
                disabled={diagLoading === 'ico'}
                className="px-2.5 py-1.5 rounded-lg bg-amber-500 text-white text-xs hover:bg-amber-600 disabled:opacity-50"
              >
                {diagLoading === 'ico' ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Check'}
              </button>
            </div>
          </div>

          {/* Vendor */}
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-muted-foreground">Vendor Profile Lookup</label>
            <div className="flex gap-1.5">
              <input
                type="text"
                value={vendorInput}
                onChange={(e) => setVendorInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') runDiagnostic('vendor', vendorInput); }}
                placeholder="ABC s.r.o."
                className="flex-1 px-2.5 py-1.5 rounded-lg border border-border bg-card text-xs"
                spellCheck={false}
              />
              <button
                onClick={() => runDiagnostic('vendor', vendorInput)}
                disabled={diagLoading === 'vendor'}
                className="px-2.5 py-1.5 rounded-lg bg-amber-500 text-white text-xs hover:bg-amber-600 disabled:opacity-50"
              >
                {diagLoading === 'vendor' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Search className="h-3 w-3" />}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* ── Terminal Output ── */}
      <div className="rounded-xl border border-border bg-zinc-950 overflow-hidden">
        <div className="flex items-center justify-between px-3 py-2 bg-zinc-900 border-b border-zinc-800">
          <div className="flex items-center gap-2">
            <Terminal className="h-3.5 w-3.5 text-zinc-500" />
            <span className="text-xs font-mono text-zinc-400">output</span>
          </div>
          <button
            onClick={clearLog}
            className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            Clear
          </button>
        </div>
        <div
          ref={outputRef}
          className="h-64 overflow-y-auto p-3 font-mono text-xs space-y-0.5"
        >
          {logLines.length === 0 ? (
            <div className="text-zinc-600 italic">
              Output will appear here. Run a query or diagnostic to get started.
            </div>
          ) : (
            logLines.map((line, i) => (
              <div key={i} className={`${logColor(line.type)} whitespace-pre-wrap break-all`}>
                {line.text}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
