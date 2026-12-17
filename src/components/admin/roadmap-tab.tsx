import {
  CalendarClock,
  CircleDot,
  Lightbulb,
  ListChecks,
  AlertCircle,
} from 'lucide-react';
import { ROADMAP, type RoadmapStatus } from '@/lib/roadmap';

const STATUS_STYLES: Record<
  RoadmapStatus,
  { label: string; className: string }
> = {
  proposed: {
    label: 'Proposed',
    className:
      'border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400',
  },
  planned: {
    label: 'Planned',
    className:
      'border-teal-500/40 bg-teal-500/10 text-teal-600 dark:text-teal-400',
  },
  'in-progress': {
    label: 'In progress',
    className:
      'border-orange-500/40 bg-orange-500/10 text-orange-600 dark:text-orange-400',
  },
  shipped: {
    label: 'Shipped',
    className:
      'border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
  },
  deferred: {
    label: 'Deferred',
    className: 'border-border bg-muted text-muted-foreground',
  },
};

export function RoadmapTab() {
  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-border bg-card p-6">
        <h3 className="text-lg font-semibold mb-1">Roadmap</h3>
        <p className="text-sm text-muted-foreground">
          Proposed changes that have been scoped but not yet built. Each entry
          captures the problem, the proposed solution, the scope, and the open
          decisions to resolve before implementation. Revisit with data before
          building.
        </p>
      </div>

      {ROADMAP.length === 0 && (
        <div className="rounded-xl border border-dashed border-border p-10 text-center text-sm text-muted-foreground">
          No roadmap items yet.
        </div>
      )}

      {ROADMAP.map((item) => {
        const status = STATUS_STYLES[item.status];
        return (
          <div
            key={item.id}
            className="rounded-xl border border-border bg-card p-6 space-y-4"
          >
            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0">
                <h4 className="text-base font-semibold">{item.title}</h4>
                <p className="mt-1 text-sm text-muted-foreground">
                  {item.summary}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span
                  className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${status.className}`}
                >
                  <CircleDot className="mr-1 h-3 w-3" /> {status.label}
                </span>
                <span className="inline-flex items-center text-xs text-muted-foreground">
                  <CalendarClock className="mr-1 h-3 w-3" /> {item.createdAt}
                </span>
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="rounded-lg border border-border/60 bg-muted/20 p-4">
                <p className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <AlertCircle className="h-3.5 w-3.5" /> Problem
                </p>
                <p className="text-sm leading-relaxed">{item.problem}</p>
              </div>
              <div className="rounded-lg border border-border/60 bg-muted/20 p-4">
                <p className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <Lightbulb className="h-3.5 w-3.5" /> Proposed solution
                </p>
                <p className="text-sm leading-relaxed">{item.solution}</p>
              </div>
            </div>

            <div>
              <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <ListChecks className="h-3.5 w-3.5" /> Scope
              </p>
              <ul className="space-y-1">
                {item.scope.map((s, i) => (
                  <li
                    key={i}
                    className="flex items-start gap-2 text-sm text-muted-foreground"
                  >
                    <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-muted-foreground/60" />
                    <span className="font-mono text-xs leading-relaxed">{s}</span>
                  </li>
                ))}
              </ul>
            </div>

            {item.decisions.length > 0 && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-4">
                <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-amber-600 dark:text-amber-400">
                  <AlertCircle className="h-3.5 w-3.5" /> Open decisions (resolve
                  before building)
                </p>
                <ul className="space-y-1.5">
                  {item.decisions.map((d, i) => (
                    <li
                      key={i}
                      className="flex items-start gap-2 text-sm text-foreground/90"
                    >
                      <span className="shrink-0 text-amber-500">{i + 1}.</span>
                      <span>{d}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
