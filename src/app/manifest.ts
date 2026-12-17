import type { MetadataRoute } from 'next';

// ─── PWA manifest ───────────────────────────────────────────────────────────
//
// Makes OmniParse installable as an app (Add to Home Screen / desktop install)
// for users who WANT it. Fully opt-in: the app works identically in the
// browser; installing only adds a standalone window + home-screen icon.
// Mobile approval (the #1 praise theme across AP competitors) works from the
// installed app exactly like in the browser.
//
// Served automatically by Next at /manifest.webmanifest.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'OmniParse — AI Invoice Parsing',
    short_name: 'OmniParse',
    description:
      'Upload invoices and receipts. AI extracts vendor, dates, amounts, and line items as structured JSON. Chat with your data, generate interactive tables and charts.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait-primary',
    background_color: '#09090b',
    theme_color: '#f59e0b',
    icons: [
      {
        src: '/icons/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
      },
      {
        src: '/icons/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
      },
      {
        src: '/icons/maskable-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'maskable',
      },
      {
        src: '/icons/maskable-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
