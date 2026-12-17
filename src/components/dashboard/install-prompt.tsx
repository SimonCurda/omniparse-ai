'use client';

// ─── Opt-in PWA install prompt ──────────────────────────────────────────────
//
// Shows a small, dismissible "Install app" card when the browser fires
// `beforeinstallprompt` (Chrome/Edge/Android). The user is NEVER forced:
//   - the card only appears if the browser offers installation,
//   - "Not now" hides it and the choice is remembered in localStorage,
//   - the app is fully functional in the browser without installing.
// iOS Safari never fires beforeinstallprompt (Apple policy) — iOS users can
// still install via Share → Add to Home Screen; no prompt is shown.

import { useEffect, useState } from 'react';
import { Download, Smartphone, X } from 'lucide-react';

const DISMISS_KEY = 'op_pwa_prompt_dismissed';

// beforeinstallprompt event shape (not in standard TS lib)
interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export function InstallPrompt() {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    // Already installed / already dismissed → never show
    if (window.matchMedia('(display-mode: standalone)').matches) return;
    try {
      if (localStorage.getItem(DISMISS_KEY) === '1') return;
    } catch {
      // localStorage unavailable — proceed
    }

    const onPrompt = (e: Event) => {
      e.preventDefault(); // keep the browser's own mini-infobar out of the way
      setDeferred(e as BeforeInstallPromptEvent);
      setVisible(true);
    };
    const onInstalled = () => {
      setVisible(false);
      setDeferred(null);
    };

    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  if (!visible || !deferred) return null;

  const install = async () => {
    await deferred.prompt();
    const choice = await deferred.userChoice;
    if (choice.outcome === 'accepted') {
      setVisible(false);
      setDeferred(null);
    }
  };

  const dismiss = () => {
    setVisible(false);
    try {
      localStorage.setItem(DISMISS_KEY, '1');
    } catch {
      // ignore
    }
  };

  return (
    <div
      role="dialog"
      aria-label="Install OmniParse app"
      className="fixed bottom-4 right-4 z-50 w-[calc(100vw-2rem)] max-w-xs rounded-xl border border-border bg-card p-4 shadow-lg"
    >
      <button
        onClick={dismiss}
        aria-label="Dismiss"
        className="absolute right-2 top-2 rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <X className="h-3.5 w-3.5" />
      </button>
      <div className="flex items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-amber-500/10 text-amber-500">
          <Smartphone className="h-4.5 w-4.5" />
        </div>
        <div className="min-w-0 pr-4">
          <p className="text-sm font-semibold">Install OmniParse</p>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            Add the app to your home screen for faster access — it works exactly like the browser
            version, in its own window.
          </p>
          <div className="mt-3 flex gap-2">
            <button
              onClick={install}
              className="inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-amber-600"
            >
              <Download className="h-3.5 w-3.5" /> Install
            </button>
            <button
              onClick={dismiss}
              className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              Not now
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
