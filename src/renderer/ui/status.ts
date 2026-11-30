// Status-Anzeigen (Badges, Liefertermine), die mehrere Seiten nutzen.
import { h } from './dom.js';
import { deDate } from './format.js';

export const STATUS: Record<string, string> = {
  draft: 'Entwurf', ordered: 'Bestellt', partially_received: 'Teilweise geliefert', received: 'Geliefert',
  cancelled: 'Storniert', issued: 'Ausgestellt', open: 'Offen', pending: 'Wartet', unclear: 'Unklar – bitte prüfen', transferred: 'In SevDesk', failed: 'Fehler', done: 'Erledigt', discarded: 'Verworfen',
};
export const badge = (s: string) => h('span', { class: `badge ${s}` }, STATUS[s] ?? s);
export const DELIVERY: Record<string, string> = {
  overdue: 'Überfällig', unconfirmed: 'AB fehlt', due_soon: 'Bald fällig', no_date: 'Kein Termin', ok: 'Im Plan', closed: 'Abgeschlossen',
};
export const DUE_SOURCE: Record<string, string> = { confirmed: 'bestätigt', requested: 'Wunschtermin', week: 'aus Lieferwoche' };
/** Termin mit Ampel, z. B. „12.01.2027 · Überfällig (3 Tage)“. */
export function deliveryCell(d: { state: string; due_date: string | null; due_source: string | null; days_until: number | null; delivery_time?: string | null }) {
  const late = d.state === 'overdue' && d.days_until !== null ? ` (${-d.days_until} ${d.days_until === -1 ? 'Tag' : 'Tage'})` : '';
  // Ohne errechenbares Datum den Freitext zeigen (z. B. „2 Wochen nach Auftrag“).
  return h('span', { class: 'nowrap' }, d.due_date ? deDate(d.due_date) + ' ' : d.delivery_time ? d.delivery_time + ' ' : '',
    d.state !== 'closed' && h('span', { class: `badge ${d.state}`, title: d.due_source ? DUE_SOURCE[d.due_source] : '' }, DELIVERY[d.state] + late));
}
export const deletedHint = (x: { deleted_in_sevdesk?: number }) => (x.deleted_in_sevdesk ? ' (in SevDesk gelöscht)' : '');
