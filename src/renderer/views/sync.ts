// Synchronisation
import { api } from '../api.js';
import { h, run } from '../ui/dom.js';
import { badge } from '../ui/status.js';
import { go } from '../nav.js';

export const OUTBOX_LABEL: Record<string, string> = {
  create_supplier: 'Lieferant anlegen', create_contact: 'Kontakt anlegen', create_article: 'Artikel anlegen', stock_delta: 'Bestand ändern', supplier_invoice: 'Beleg übertragen',
};

export async function syncView() {
  const [status, outbox, events] = await Promise.all([api.call('syncStatus'), api.call<any[]>('outbox'), api.call<any[]>('recentEvents')]);
  return h('div', {},
    h('h1', {}, 'Synchronisation'),
    status.heldSince && h('div', { class: 'notice warn' },
      h('strong', {}, 'Übertragung zu SevDesk angehalten. '),
      `Seit ${new Date(status.heldSince.replace(' ', 'T') + 'Z').toLocaleString('de-DE')} ist eine Sicherung eingespielt. `,
      `${status.heldEntries} offene oder fehlgeschlagene Vorgänge stammen aus der Sicherung und wurden eventuell schon übertragen – vor allem Bestandsänderungen würden sonst doppelt gebucht. `,
      'Bitte in SevDesk prüfen und dann entscheiden. „Verwerfen“ betrifft nur diese Vorgänge, später erfasste bleiben erhalten; Belege kannst du danach einzeln unter Rechnungen klären.',
      h('div', { class: 'toolbar mt' },
        h('button', { onclick: async () => { if ((await run(() => api.call('releaseOutboxHold', false), 'Übertragung freigegeben')) !== undefined) go('sync'); } }, 'Offene Vorgänge senden'),
        h('button', { class: 'secondary', onclick: async () => { if ((await run(() => api.call('releaseOutboxHold', true), 'Offene Vorgänge verworfen')) !== undefined) go('sync'); } }, 'Offene Vorgänge verwerfen'))),
    h('div', { class: 'card' },
      h('p', {}, status.lastResult ?? 'Noch kein Abgleich in dieser Sitzung.'),
      status.lastError && h('p', { class: 'error' }, status.lastError),
      h('div', { class: 'toolbar' },
        h('button', { onclick: async () => { await run(() => api.call('syncNow')); go('sync'); } }, 'Jetzt synchronisieren'),
        status.failed > 0 && h('button', { class: 'secondary', onclick: async () => { await run(() => api.call('retryFailed'), 'Fehlgeschlagene Vorgänge neu eingereiht'); go('sync'); } }, 'Fehlgeschlagene erneut versuchen'))),
    h('h2', {}, 'Warteschlange Richtung SevDesk'),
    outbox.length ? h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Vorgang'), h('th', {}, 'Status'), h('th', { class: 'num' }, 'Versuche'), h('th', {}, 'Letzter Fehler'))),
      h('tbody', {}, outbox.map((e) => h('tr', {}, h('td', {}, OUTBOX_LABEL[e.type] ?? e.type), h('td', {}, badge(e.status)),
        h('td', { class: 'num' }, e.attempts), h('td', { class: 'error small' }, e.last_error ?? ''))))) : h('p', { class: 'muted' }, 'Alles übertragen.'),
    h('h2', {}, 'Protokoll'),
    h('table', {}, h('tbody', {}, events.map((e) => h('tr', {}, h('td', { class: 'muted small w170' }, new Date(e.created_at + 'Z').toLocaleString('de-DE')), h('td', {}, e.message))))));
}
