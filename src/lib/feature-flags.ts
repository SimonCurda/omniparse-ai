import { db } from '@/lib/db';

export const FEATURE_FLAG_DEFAULTS: Record<string, boolean> = {
  show_cost_per_invoice: true,
  show_normalized_toggle: true,
  // Entity selector is hidden by default until multi-entity features ship.
  // Admin can flip it ON from the admin panel to preview/develop.
  show_entity_selector: false,
  // Language toggle (the globe icon in navbar + the Language card in Settings)
  // is OFF by default — translations are work-in-progress and most browsers
  // have Google Translate built-in. Flip ON from the admin panel when
  // translations are ready for prime time.
  show_language_toggle: false,
  // Browser-language auto-detection. OFF by default — every visitor gets
  // English (the DEFAULT_LANGUAGE). When ON, I18nProvider calls
  // detectBrowserLanguage() on first load (no stored preference) and serves
  // the visitor's browser language (EN/CZ/SK/DE). Czech translations stay
  // in translations.ts regardless; this flag only controls auto-selection.
  locale_auto_detect: false,
};

let _flagCache: { data: Record<string, boolean> | null; timestamp: number } = {
  data: null, timestamp: 0,
};
const FLAG_CACHE_TTL_MS = 30_000;

export async function getAllFeatureFlags(): Promise<Record<string, boolean>> {
  if (_flagCache.data && Date.now() - _flagCache.timestamp < FLAG_CACHE_TTL_MS) return _flagCache.data;
  const result: Record<string, boolean> = { ...FEATURE_FLAG_DEFAULTS };
  try {
    const rows = await db.featureFlag.findMany();
    for (const row of rows) result[row.flag] = row.enabled;
  } catch {}
  _flagCache = { data: result, timestamp: Date.now() };
  return result;
}

export async function getFeatureFlag(flag: string): Promise<boolean> {
  const all = await getAllFeatureFlags();
  return all[flag] ?? FEATURE_FLAG_DEFAULTS[flag] ?? false;
}

export function invalidateFeatureFlagCache(): void {
  _flagCache = { data: null, timestamp: 0 };
}

export const ALL_KNOWN_FLAGS: Array<{ flag: string; label: string; description: string; defaultEnabled: boolean }> = [
  { flag: 'show_cost_per_invoice', label: 'Show "Cost Per Invoice" to users', description: 'When ON, the analytics tab shows the Cost Per Invoice metric. When OFF, hidden from users.', defaultEnabled: true },
  { flag: 'show_normalized_toggle', label: 'Show "Show Normalized" toggle on invoices tab', description: 'When ON, users see a "Show Normalized" toggle. When OFF, hidden.', defaultEnabled: true },
  { flag: 'show_entity_selector', label: 'Show "Entity selector" bar on dashboard', description: 'When ON, Business/Enterprise users see the Entity selector bar below the header. When OFF (default), the bar is hidden — no real multi-entity feature yet, so it is pure distraction. Flip ON to preview/develop.', defaultEnabled: false },
  { flag: 'show_language_toggle', label: 'Show language toggle (EN/CZ/SK/DE)', description: 'When ON, the globe-icon language toggle appears in the navbar (and the Language card in Settings). When OFF (default), it is hidden — translations are work-in-progress and most browsers have Google Translate built-in. Flip ON when translations are ready for prime time.', defaultEnabled: false },
  { flag: 'locale_auto_detect', label: 'Auto-detect visitor language (browser-based)', description: 'When ON, the page auto-switches to the visitor\'s browser language (EN/CZ/SK/DE) on first load (no stored preference). When OFF (default), everyone gets English — no Czech switching. Czech translations stay in the repo; flip this ON (alongside show_language_toggle) when you want locale selection live.', defaultEnabled: false },
];
