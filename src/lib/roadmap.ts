// Roadmap items shown in the admin panel's "Roadmap" tab.
//
// These are PROPOSED features / changes that have been scoped but NOT yet
// implemented — captured here so the decision + scope isn't lost, and so
// they can be revisited with data before building. Add a new entry when a
// feature is proposed; update `status` as it moves through the pipeline.

export type RoadmapStatus =
  | 'proposed' // scoped, pending decisions / not started
  | 'planned' // approved, waiting to be picked up
  | 'in-progress' // being built
  | 'shipped' // live
  | 'deferred'; // explicitly parked

export interface RoadmapItem {
  id: string;
  title: string;
  status: RoadmapStatus;
  summary: string;
  problem: string;
  solution: string;
  scope: string[];
  decisions: string[]; // open questions that need an answer before building
  createdAt: string; // ISO date (YYYY-MM-DD)
}

export const ROADMAP: RoadmapItem[] = [
  {
    id: 'business-free-tier-gating',
    title: 'Gate businesses from the Free tier',
    status: 'proposed',
    summary:
      'Stop business users from signing up on Free — their lowest entry point becomes Plus (or Pro). Controlled by an admin feature flag, default OFF, so today’s behavior is unchanged until you flip it.',
    problem:
      'Businesses on the Free tier cost compute/support without converting, and Free covers enough of their initial needs that they have little incentive to upgrade. A higher entry point for businesses should improve conversion.',
    solution:
      'Self-declaration at signup (Individual vs Business radio, stored as User.accountType), reinforced by the existing Free-tier usage limits (15 invoices/mo, 1 user, no team/entity features). Email-domain heuristic as an optional nudge, not a gate. An admin feature flag (gate_business_from_free, default OFF) controls whether gating is active — flip on when ready, revert instantly if it hurts conversion. Existing users are grandfathered as “individual” so nobody is disrupted.',
    scope: [
      'prisma/schema.prisma — add accountType field + migration (additive, non-breaking)',
      'src/app/api/auth/register — accept + persist accountType',
      'src/components/landing/auth-view — Individual/Business radio at signup',
      'src/app/api/stripe/checkout — reject free for business accounts when flag on',
      'Plan guard (upload/scan routes) — treat business+free as over-limit → prompt upgrade',
      'src/lib/feature-flags.ts — gate_business_from_free flag (default OFF)',
      'src/components/landing/pricing-section — “Free: for individuals” labeling',
    ],
    decisions: [
      'Detection approach: self-declaration (recommended) vs email-domain heuristic vs both?',
      'Lowest allowed plan for businesses: Plus ($99) or Pro ($49)?',
      'Existing free users: grandfather as-is, or force a one-time plan review on next login?',
      'Admin toggle default: OFF (today’s behavior preserved until flipped) — confirming?',
    ],
    createdAt: '2026-11-01',
  },
  {
    id: 'roi-calculator',
    title: 'ROI calculator (dashboard widget + landing slider)',
    status: 'proposed',
    summary:
      'Show concretely how much time and money OmniParse saves: a dashboard widget computed from the user\u2019s real invoice volume, and an interactive landing-page slider for prospects. Deferred until there are real users \u2014 with zero customers the numbers are hypothetical and would be "pointless info" rather than proof.',
    problem:
      'The #2 universal praise theme across competitors is measurable time savings (Digitoo\u2019s Liftago case: 400 hrs/yr saved; Wflow\u2019s Czech Online Expo: CZK 150k/yr saved; "ROI within first month" — KODAP). Competitors prove value with customer case studies; OmniParse has no customers yet, so a calculator is the honest substitute \u2014 but only meaningful once real usage data exists to benchmark against.',
    solution:
      'Formula: hours saved = invoiceCount \u00d7 (manualMinutes \u2212 omniParseMinutes) / 60, with manualMinutes defaulting to ~8 min/invoice (editable) and OmniParse ~1 min. Monetize at an editable hourly wage (CZ finance average \u2248350 CZK/hr). Two surfaces: (1) dashboard widget \u2014 "You\u2019ve saved X hours / Y CZK this month", computed from the user\u2019s actual parse counts; (2) landing-page slider \u2014 "How many invoices/month do you process?" \u2192 live hours + CZK saved, pure marketing before signup. Small effort (~0.5\u20131 ew), but build after launch when real usage data can validate the defaults.',
    scope: [
      'src/components/dashboard \u2014 ROI card in analytics tab (invoiceCount \u00d7 saved-minutes \u00d7 wage)',
      'src/components/landing \u2014 interactive slider section (no login, marketing)',
      'defaults: 8 min manual / 1 min automated / 350 CZK per hour, all editable',
    ],
    decisions: [
      'Build now with defaults, or wait for first real users to benchmark manual-processing time?',
      'Show CZK saved, hours saved, or both as the headline number?',
      'Landing slider: anonymous, or gated behind email capture?',
    ],
    createdAt: '2026-12-09',
  },
  {
    id: 'fio-banka-integration',
    title: 'Fio banka integration (payment matching first, payments later)',
    status: 'proposed',
    summary:
      'Connect OmniParse to a Fio banka account: fetch incoming payments via Fio\u2019s public API and match them to invoices by variabiln\u00ed symbol, marking invoices paid. Deliberately deferred for now \u2014 acknowledged as a big oversight to fix when priorities allow. Read-only matching first; initiating payments (write-side) is a later, carefully-guarded step.',
    problem:
      '"No native payment processing" is universal complaint #7 across competitors (Rossum, Wflow, Bill.com, Stampli). Czech SMEs live on Fio banka + variabiln\u00ed symbol; without bank connectivity, "which invoices are actually paid?" is a manual cross-check that undoes part of the automation value.',
    solution:
      'Phase 1 (READ, ~1.5\u20132 ew): user generates a Fio API token in internet banking \u2192 stored encrypted (same pattern as IMAP credentials). Cron job fetches transactions (GET https://www.fio.cz/ib_api/rest/periods/{from}/{to}/transactions.json) \u2192 matcher looks up invoices by variabiln\u00ed symbol (= invoice number) \u2192 amount match \u2192 mark invoice paid + record transaction id/date/amount. Unmatched transactions surface in a "Payments to review" view. Phase 2 (WRITE, later): initiate payments for approved invoices via Fio\u2019s XML import \u2014 needs strong auth, full audit trail, and ideally dual control; do not build until phase 1 proves out.',
    scope: [
      'prisma \u2014 bank connection settings (encrypted token) + payment records on invoices',
      'src/lib/fio.ts \u2014 transactions fetch + variabiln\u00ed symbol matcher',
      'src/app/api/cron/* \u2014 scheduled transaction sync',
      'dashboard \u2014 Payments view: matched / unmatched transactions, paid badges on invoices',
      'phase 2 (deferred): payment-order XML import, dual control, audit trail',
    ],
    decisions: [
      'Phase 1 timing \u2014 before first customers (value prop) or after (focus)?',
      'Which banks besides Fio? (Fio first per CZ market share; CS/Komer\u010dka later?)',
      'Match strictly by variabiln\u00ed symbol + amount, or fuzzy fallback (sender name + amount)?',
    ],
    createdAt: '2026-12-09',
  },
];
