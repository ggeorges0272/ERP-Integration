// Lieferantenrechnungen
import { api } from '../api.js';
import { field, h, readForm, run } from '../ui/dom.js';
import { deDate, eur, today } from '../ui/format.js';
import { badge } from '../ui/status.js';
import { projectSelect } from './projects.js';
import { go } from '../nav.js';

export async function invoicesView() {
  const [list, allSuppliers, projects] = await Promise.all([
    api.call<any[]>('listInvoices'), api.call<any[]>('listSuppliers'), api.call<any[]>('listProjects'),
  ]);
  const suppliers = allSuppliers.filter((s) => !s.deleted_in_sevdesk);
  const form = h('div', { class: 'card form' },
    field('Lieferant', h('select', { name: 'supplier_id' }, suppliers.map((s) => h('option', { value: s.id }, s.name)))),
    field('Rechnungsnummer', h('input', { name: 'invoice_number' })),
    field('Rechnungsdatum', h('input', { name: 'invoice_date', type: 'date', value: today() })),
    field('Fällig am', h('input', { name: 'due_date', type: 'date' })),
    field('Netto-Betrag', h('input', { name: 'net', type: 'number', step: '0.01' })),
    field('USt. %', h('input', { name: 'tax', type: 'number', value: 19 })),
    field('Projekt', projectSelect(projects, null)));
  return h('div', {},
    h('h1', {}, 'Lieferantenrechnungen'),
    h('p', { class: 'muted' }, 'Rechnungen zu Bestellungen erfasst du direkt in der Bestellung. Hier kannst du Rechnungen ohne Bestellung erfassen.'),
    suppliers.length ? h('div', {}, form, h('div', { class: 'toolbar' }, h('button', { onclick: async () => {
      const f = readForm(form);
      const r = await run(() => api.call('recordInvoice', { supplier_id: Number(f.supplier_id), invoice_number: f.invoice_number,
        invoice_date: f.invoice_date, due_date: f.due_date || null, positions: [{ net: Number(f.net), taxRate: Number(f.tax) }],
        project_id: Number(f.project_id) || null }), 'Rechnung erfasst');
      if (r) go('invoices');
    } }, 'Rechnung erfassen'))) : null,
    list.length ? h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Rechnung'), h('th', {}, 'Lieferant'), h('th', {}, 'Bestellung'), h('th', {}, 'Projekt'), h('th', {}, 'Datum'), h('th', { class: 'num' }, 'Brutto'), h('th', {}, 'Status'))),
      h('tbody', {}, list.map((i) => h('tr', {}, h('td', {}, i.invoice_number), h('td', {}, i.supplier_name), h('td', {}, i.order_number ?? '–'),
        h('td', {}, i.order_id ? (i.project_number ?? '–') : (() => {
          const sel = projectSelect(projects, i.project_id);
          sel.addEventListener('change', () => void run(() => api.call('setInvoiceProject', i.id, Number(sel.value) || null), 'Projekt zugeordnet'));
          return sel;
        })()),
        h('td', {}, deDate(i.invoice_date)), h('td', { class: 'num' }, eur(i.sum_gross)),
        h('td', {}, badge(i.status), i.error ? h('div', { class: 'error small' }, i.error) : null,
          i.status === 'unclear' && h('div', { class: 'toolbar mt' },
            h('button', { class: 'secondary small-btn', onclick: async () => {
              if (await run(() => api.call('resolveUnclearInvoice', i.id, true), 'Als übertragen markiert')) go('invoices');
            } }, 'Ist in SevDesk vorhanden'),
            h('button', { class: 'secondary small-btn', onclick: async () => {
              if (await run(() => api.call('resolveUnclearInvoice', i.id, false), 'Wird erneut gesendet')) go('invoices');
            } }, 'Fehlt – erneut senden'))))))) : h('p', { class: 'muted' }, 'Noch keine Rechnungen erfasst.'));
}
