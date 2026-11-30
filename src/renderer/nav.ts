import { api } from './api.js';
import { h, run } from './ui/dom.js';

// Navigation: Seiten anmelden, wechseln, Fußzeile aktualisieren.
export type View = (params?: any) => Promise<HTMLElement>;
/** Seiten mit `label` erscheinen im Menü, die anderen sind Detailseiten. */
export type ViewEntry = { label?: string; render: View };

let views: Record<string, ViewEntry> = {};
export let current = 'dashboard';

export function registerViews(v: Record<string, ViewEntry>) {
  views = v;
}

export async function go(view: string, params?: any) {
  current = view;
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('active', (a as HTMLElement).dataset.view === view));
  const main = document.getElementById('main')!;
  const content = await run(() => views[view].render(params));
  if (content) main.replaceChildren(content);
}

export function buildNav() {
  const nav = document.getElementById('nav')!;
  for (const [key, v] of Object.entries(views)) {
    if (v.label) nav.append(h('a', { 'data-view': key, onclick: () => go(key) }, v.label));
  }
}
export async function refreshFooter() {
  const [sync, lic] = await Promise.all([api.call('syncStatus'), api.call('licenseStatus')]);
  const s = document.getElementById('sync-status')!;
  s.textContent = sync.running
    ? 'Synchronisiere …'
    : sync.lastError
      ? `Fehler: ${sync.lastError}`
      : `Letzter Abgleich: ${sync.lastPullAt ? new Date(sync.lastPullAt).toLocaleString('de-DE') : 'noch nie'}` +
        (sync.pending ? ` · ${sync.pending} offen` : '') +
        (sync.heldSince ? ' · Übertragung angehalten' : '') +
        (sync.failed ? ` · ${sync.failed} Fehler` : '');
  s.classList.toggle('error', Boolean(sync.lastError || sync.failed || sync.heldSince));
  const l = document.getElementById('license-status')!;
  l.textContent = lic.message;
  l.classList.toggle('error', !lic.canWrite);
}
