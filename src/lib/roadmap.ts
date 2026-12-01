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
];
