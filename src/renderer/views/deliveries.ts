// Liefertermine
import { api } from '../api.js';
import { h } from '../ui/dom.js';
import { deDate, eur, num, pct } from '../ui/format.js';
import { DELIVERY, DUE_SOURCE, deliveryCell } from '../ui/status.js';
import { go } from '../nav.js';

export async function deliveriesView() {
  const sch = await api.call('deliverySchedule');
  const stat = (key: string, label: string) => h('div', { class: `card stat ${key === 'overdue' && sch.counts.overdue ? 'alert' : ''}` },
    h('div', { class: 'value' }, sch.counts[key]), h('div', { class: 'label' }, label));
  const filter = h('select', { class: 'w220' }, h('option', { value: '' }, 'Alle offenen'),
    ['overdue', 'unconfirmed', 'due_soon', 'ok', 'no_date'].map((k) => h('option', { value: k }, DELIVERY[k])));
  const table = (items: any[]) => items.length ? h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Termin'), h('th', {}, 'Bestellung'), h('th', {}, 'Lieferant'), h('th', {}, 'Projekt'),
      h('th', {}, 'AB'), h('th', {}, 'Bestellt am'), h('th', { class: 'num' }, 'Offen (netto)'))),
    h('tbody', {}, items.map((i) => h('tr', { class: 'clickable', onclick: () => go('order', i.id) },
      h('td', {}, deliveryCell(i), i.due_source && h('div', { class: 'muted small' }, DUE_SOURCE[i.due_source] + (i.postponements ? ` · ${i.postponements}× verschoben` : ''))),
      h('td', { class: 'nowrap' }, i.number, i.status === 'partially_received' && h('div', { class: 'muted small' }, 'teilweise geliefert')),
      h('td', {}, i.supplier_name), h('td', { class: 'muted small' }, i.project_number ?? ''),
      h('td', {}, i.confirmed ? (i.confirmation_number ?? '✓') : h('span', { class: 'muted small' }, 'fehlt')),
      h('td', {}, deDate(i.order_date)), h('td', { class: 'num' }, eur(i.open_net))))))
    : h('p', { class: 'muted' }, 'Keine offenen Bestellungen.');
  const box = h('div', {}, table(sch.items));
  filter.addEventListener('change', () => box.replaceChildren(table(filter.value ? sch.items.filter((i: any) => i.state === filter.value) : sch.items)));
  const rel = sch.reliability;
  return h('div', {},
    h('h1', {}, 'Liefertermine'),
    h('p', { class: 'muted small' }, 'Termin = bestätigter Termin aus der Auftragsbestätigung, sonst dein Wunschtermin bzw. die Lieferwoche (z. B. „KW 04 2027“ → Freitag dieser Woche). Ohne AB nach 3 Tagen erscheint „AB fehlt“.'),
    h('div', { class: 'grid' }, stat('overdue', 'überfällig'), stat('unconfirmed', 'AB fehlt'), stat('due_soon', 'in den nächsten 7 Tagen fällig'), stat('ok', 'im Plan')),
    h('div', { class: 'toolbar' }, h('div', { class: 'spacer' }), filter),
    box,
    h('h2', {}, 'Termintreue der Lieferanten'),
    h('p', { class: 'muted small' }, 'Verglichen wird der letzte Wareneingang mit dem zuerst zugesagten Termin. Spätere Verschiebungen zählen also als Verspätung.'),
    rel.length ? h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Lieferant'), h('th', { class: 'num' }, 'Lieferungen'), h('th', { class: 'num' }, 'pünktlich'),
        h('th', { class: 'num' }, 'Ø Verspätung'), h('th', { class: 'num' }, 'Verschiebungen'))),
      h('tbody', {}, rel.map((r: any) => h('tr', {}, h('td', {}, r.supplier_name), h('td', { class: 'num' }, r.deliveries),
        h('td', { class: `num ${r.on_time_pct !== null && r.on_time_pct < 80 ? 'neg' : ''}` }, r.on_time_pct === null ? '–' : `${r.on_time} (${pct(r.on_time_pct)})`),
        h('td', { class: 'num' }, r.avg_delay_days === null ? '–' : `${num(r.avg_delay_days)} Tage`), h('td', { class: 'num' }, r.postponements)))))
      : h('p', { class: 'muted small' }, 'Noch keine abgeschlossenen Lieferungen mit Termin.'));
}
