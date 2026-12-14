// Übersicht
import { api } from '../api.js';
import { h } from '../ui/dom.js';
import { eur, num } from '../ui/format.js';
import { ordersTable } from './orders.js';
import { go } from '../nav.js';

export async function dashboardView() {
  const [orders, low, sync, settings, schedule] = await Promise.all([
    api.call<any[]>('listOrders'),
    api.call<any[]>('articlesBelowMinStock'),
    api.call('syncStatus'),
    api.call('getSettings'),
    api.call('deliverySchedule'),
  ]);
  const open = orders.filter((o) => o.status === 'ordered' || o.status === 'partially_received');
  const stat = (value: string | number, label: string) => h('div', { class: 'card stat' }, h('div', { class: 'value' }, value), h('div', { class: 'label' }, label));
  return h('div', {},
    h('h1', {}, 'Übersicht'),
    !settings.hasToken && settings.tokenUnreadable && h('div', { class: 'card' },
      h('strong', {}, 'Daten übernommen. '),
      'Der SevDesk-API-Token vom alten Rechner ist hier nicht lesbar (er ist an den alten Rechner gebunden). Bitte in den ',
      h('a', { href: '#', onclick: (e: Event) => (e.preventDefault(), go('settings')) }, 'Einstellungen'),
      ' neu eintragen.'),
    !settings.hasToken && !settings.tokenUnreadable && h('div', { class: 'card' },
      h('strong', {}, 'Willkommen! '),
      'Hinterlege zuerst deinen SevDesk-API-Token in den ',
      h('a', { href: '#', onclick: (e: Event) => (e.preventDefault(), go('settings')) }, 'Einstellungen'),
      '. Danach werden Lieferanten und Artikel automatisch übernommen.'),
    h('div', { class: 'grid' },
      stat(open.length, 'offene Bestellungen'),
      stat(eur(open.reduce((s, o) => s + o.total_net, 0)), 'offenes Bestellvolumen (netto)'),
      stat(low.length, 'Artikel unter Mindestbestand'),
      stat(sync.pending + sync.failed, 'Vorgänge warten auf SevDesk')),
    (schedule.counts.overdue > 0 || schedule.counts.unconfirmed > 0) && h('div', { class: 'grid' },
      h('div', { class: `card stat clickable ${schedule.counts.overdue ? 'alert' : ''}`, onclick: () => go('deliveries') },
        h('div', { class: 'value' }, schedule.counts.overdue), h('div', { class: 'label' }, 'überfällige Lieferungen')),
      h('div', { class: 'card stat clickable', onclick: () => go('deliveries') },
        h('div', { class: 'value' }, schedule.counts.unconfirmed), h('div', { class: 'label' }, 'Bestellungen ohne Auftragsbestätigung'))),
    h('h2', {}, 'Offene Bestellungen'),
    ordersTable(open),
    low.length > 0 && h('div', {},
      h('h2', {}, 'Unter Mindestbestand'),
      h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Artikel'), h('th', { class: 'num' }, 'Bestand'), h('th', { class: 'num' }, 'Mindestbestand'))),
        h('tbody', {}, low.map((a) => h('tr', {}, h('td', {}, a.name), h('td', { class: 'num' }, num(a.stock)), h('td', { class: 'num' }, num(a.min_stock))))))),
  );
}
