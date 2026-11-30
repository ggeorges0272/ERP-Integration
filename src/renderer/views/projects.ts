// Projekte (Kundenaufträge mit Nachkalkulation)
import { api } from '../api.js';
import { field, h, run } from '../ui/dom.js';
import { deDate, eur, hrs, marginClass, pct, today } from '../ui/format.js';
import { badge, deliveryCell } from '../ui/status.js';
import { deliveryNotesTable } from './deliveryNotes.js';
import { state } from '../state.js';
import { go } from '../nav.js';

// Zuletzt aus SevDesk geladene Kundenbelege – überlebt das Neuzeichnen der Projektseite.
export let loadedProjectDocs: { projectId: number; docs: any[] } | null = null;

export function projectSelect(projects: any[], selected: number | null) {
  return h('select', { name: 'project_id' }, h('option', { value: '' }, '– kein Projekt –'),
    projects.filter((p) => p.status === 'open' || p.id === selected)
      .map((p) => h('option', { value: p.id, selected: p.id === selected }, `${p.number} · ${p.name}`)));
}

export function projectsTable(list: any[]) {
  if (!list.length) return h('p', { class: 'muted' }, 'Noch keine Projekte. Lege ein Projekt je Kundenauftrag an und ordne Bestellungen zu.');
  return h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Nummer'), h('th', {}, 'Projekt'), h('th', {}, 'Kunde'), h('th', {}, 'Status'),
      h('th', { class: 'num' }, 'Umsatz Plan'), h('th', { class: 'num' }, 'Marge Plan'),
      h('th', { class: 'num' }, 'Umsatz Ist'), h('th', { class: 'num' }, 'Marge Ist'))),
    h('tbody', {}, list.map((p) => {
      const f = p.figures;
      return h('tr', { class: 'clickable', onclick: () => go('project', p.id) },
        h('td', { class: 'nowrap' }, p.number), h('td', {}, p.name), h('td', {}, p.customer_name ?? '–'), h('td', {}, badge(p.status)),
        h('td', { class: 'num' }, eur(f.revenuePlan)),
        h('td', { class: `num ${marginClass(f.marginPlan)}` }, eur(f.marginPlan), h('div', { class: 'small' }, pct(f.marginPlanPct))),
        h('td', { class: 'num' }, eur(f.revenueActual)),
        h('td', { class: `num ${marginClass(f.marginActual)}` }, eur(f.marginActual), h('div', { class: 'small' }, pct(f.marginActualPct))));
    })));
}

export async function projectsView() {
  const list = await api.call<any[]>('listProjects');
  const filter = h('select', { class: 'w220' }, h('option', { value: '' }, 'Alle'), h('option', { value: 'open' }, 'Offen'), h('option', { value: 'done' }, 'Abgeschlossen'));
  const box = h('div', {}, projectsTable(list));
  filter.addEventListener('change', async () => box.replaceChildren(projectsTable(await api.call<any[]>('listProjects', filter.value ? { status: filter.value } : {}))));
  return h('div', {},
    h('h1', {}, 'Projekte'),
    h('p', { class: 'muted small' }, 'Ein Projekt ist ein Kundenauftrag. Umsatz kommt aus SevDesk (Angebot bzw. Auftragsbestätigung als Plan, Rechnungen als Ist), Kosten aus deinen Bestellungen, Lieferantenrechnungen und weiteren Kosten.'),
    h('div', { class: 'toolbar' }, h('button', { onclick: () => go('project', null) }, '+ Neues Projekt'), h('div', { class: 'spacer' }), filter),
    box);
}

export async function projectDetailView(id: number | null) {
  const contacts = await api.call<any[]>('listContacts');
  // Kunden: Firmen und Privatpersonen; Ansprechpartner einer Firma (Person mit übergeordnetem Kontakt) nicht.
  const p = id ? await api.call('getProject', id) : null;
  // Der bereits zugeordnete Kunde bleibt wählbar, auch wenn er in SevDesk gelöscht oder umkategorisiert wurde.
  const customers = contacts.filter((c) => c.id === p?.customer_contact_id
    || (!c.deleted_in_sevdesk && !(c.is_person && c.parent_sevdesk_id) && c.category_id !== '2'));
  const name = h('input', { value: p?.name ?? '', placeholder: 'z. B. Schweißvorrichtungen Ecksäule' });
  const customer = h('select', {}, h('option', { value: '' }, '– Kunde wählen –'),
    customers.map((c) => h('option', { value: c.id, selected: p?.customer_contact_id === c.id }, `${c.name}${c.customer_number ? ' · ' + c.customer_number : ''}`)));
  const notes = h('textarea', {}, p?.notes ?? '');
  const defaultRate = (await api.call('getSettings')).default_hourly_cost;
  const plannedHours = h('input', { type: 'number', min: '0', step: '0.5', value: p?.planned_hours ?? '', placeholder: 'z. B. 120' });
  const plannedRate = h('input', { type: 'number', min: '0', step: '0.01', value: p?.planned_hourly_cost ?? '',
    placeholder: defaultRate ? `Standard ${eur(Number(defaultRate))}` : 'Stundensatz intern' });
  const input = () => ({ name: name.value, customer_contact_id: Number(customer.value) || null, notes: notes.value || null,
    planned_hours: plannedHours.value === '' ? null : Number(plannedHours.value),
    planned_hourly_cost: plannedRate.value === '' ? null : Number(plannedRate.value) });
  const head = h('div', { class: 'card form' }, field('Projektname', name), field('Kunde', customer),
    field('Geplante eigene Stunden', plannedHours), field('Kostensatz je Stunde (Plan)', plannedRate), field('Notizen', notes));

  if (!p) {
    return h('div', {}, h('h1', {}, 'Neues Projekt'), head,
      h('div', { class: 'toolbar' },
        h('button', { onclick: async () => { const r = await run(() => api.call('createProject', input()), 'Projekt angelegt'); if (r) go('project', r.id); } }, 'Anlegen'),
        h('button', { class: 'secondary', onclick: () => go('projects') }, 'Zurück')));
  }

  const f = p.figures;
  const tile = (label: string, plan: string, actual: string, cls = '', sub = '') =>
    h('div', { class: 'card stat' }, h('div', { class: 'label' }, label + (sub ? ` · ${sub}` : '')),
      h('div', { class: `value ${cls}` }, actual), h('div', { class: 'muted small' }, `Plan: ${plan}`));
  const tiles = h('div', { class: 'grid' },
    tile('Umsatz (Ist)', eur(f.revenuePlan), eur(f.revenueActual)),
    tile('Kosten (Ist)', eur(f.costPlan), eur(f.costActual)),
    tile('Marge (Ist)', `${eur(f.marginPlan)} · ${pct(f.marginPlanPct)}`, eur(f.marginActual), marginClass(f.marginActual), pct(f.marginActualPct)),
    h('div', { class: 'card stat' }, h('div', { class: 'label' }, 'Bestellt, noch nicht berechnet'), h('div', { class: 'value' }, eur(f.costOpen)),
      h('div', { class: 'muted small' }, 'offene Lieferantenkosten')),
    h('div', { class: 'card stat' }, h('div', { class: 'label' }, 'Eigene Stunden'),
      h('div', { class: `value ${f.hoursPlan !== null && f.hoursActual > f.hoursPlan ? 'neg' : ''}` }, hrs(f.hoursActual)),
      h('div', { class: 'muted small' }, `${f.hoursPlan !== null ? `Plan: ${hrs(f.hoursPlan)}` : 'ohne Plan'} · Kosten ${eur(f.laborActual)}`)));

  // Kundenbelege aus SevDesk
  const KIND: Record<string, string> = { AN: 'Angebot', AB: 'Auftragsbestätigung', LI: 'Lieferschein', RE: 'Rechnung', AR: 'Abschlagsrechnung', TR: 'Teilrechnung', ER: 'Schlussrechnung', SR: 'Stornorechnung', MA: 'Mahnung' };
  const DSTATUS: Record<string, string> = { '100': 'Entwurf', '200': 'Offen/versendet', '300': 'Abgelehnt', '500': 'Angenommen', '750': 'Teilweise', '1000': 'Erledigt' };
  const docRow = (d: any) => {
    const counts = h('input', { type: 'checkbox', checked: !!d.counts, title: 'In die Kalkulation einrechnen' });
    counts.addEventListener('change', async () => { if (await run(() => api.call('setProjectDocumentCounts', d.id, counts.checked))) go('project', p.id); });
    return h('tr', {}, h('td', { class: 'w70' }, counts), h('td', {}, KIND[d.kind] ?? d.kind ?? ''), h('td', {}, d.number ?? '–'), h('td', {}, deDate(d.doc_date)),
      h('td', { class: 'muted small' }, d.deleted_in_sevdesk ? 'in SevDesk gelöscht' : DSTATUS[d.status] ?? d.status ?? ''),
      h('td', { class: 'num' }, eur(d.sum_net)),
      h('td', {}, h('button', { class: 'danger small-btn', title: 'Verknüpfung lösen', onclick: async () => { if (await run(() => api.call('unlinkProjectDocument', d.id))) go('project', p.id); } }, '✕')));
  };
  const pickBox = h('div', {});
  // Laden aktualisiert auch die verknüpften Belege – danach die ganze Seite neu zeichnen, damit Tabelle und Kennzahlen stimmen.
  const loadDocs = async () => {
    const docs = await run(() => api.call<any[]>('projectDocuments', p.id), 'Belege aus SevDesk geladen');
    if (!docs) return;
    loadedProjectDocs = { projectId: p.id, docs };
    go('project', p.id);
  };
  const showDocs = (docs: any[]) => {
    const free = docs.filter((d) => !d.linked);
    pickBox.replaceChildren(free.length
      ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Art'), h('th', {}, 'Nummer'), h('th', {}, 'Datum'), h('th', { class: 'num' }, 'Netto'), h('th', {}))),
        h('tbody', {}, free.map((d) => h('tr', {}, h('td', {}, KIND[d.kind] ?? d.kind ?? ''), h('td', {}, d.number ?? '–'), h('td', {}, deDate(d.doc_date)),
          h('td', { class: 'num' }, eur(d.sum_net)),
          h('td', {}, d.otherProject ? h('span', { class: 'muted small' }, `in ${d.otherProject}`)
            : h('button', { class: 'secondary small-btn', onclick: async () => { if (await run(() => api.call('linkProjectDocument', p.id, d))) go('project', p.id); } }, 'Zuordnen'))))))
      : h('p', { class: 'muted small' }, 'Keine weiteren Belege dieses Kunden in SevDesk.'));
  };
  const cached = loadedProjectDocs?.projectId === p.id ? loadedProjectDocs : null;
  loadedProjectDocs = cached;
  if (cached) {
    const linkedKeys = new Set(p.documents.map((d: any) => `${d.sevdesk_type}:${d.sevdesk_id}`));
    showDocs(cached.docs.map((d) => ({ ...d, linked: linkedKeys.has(`${d.sevdesk_type}:${d.sevdesk_id}`) })));
  }

  // Weitere Kosten
  const costDate = h('input', { type: 'date', value: today() });
  const costDesc = h('input', { placeholder: 'z. B. Montage, Reisekosten, eigene Stunden' });
  const costAmount = h('input', { type: 'number', step: '0.01', placeholder: 'Netto' });
  const costPlanned = h('select', {}, h('option', { value: '0' }, 'angefallen'), h('option', { value: '1' }, 'nur geplant'));

  return h('div', {},
    h('div', { class: 'toolbar' }, h('h1', { class: 'm0' }, `${p.number} · ${p.name}`), badge(p.status), h('div', { class: 'spacer' }),
      h('button', { class: 'secondary', onclick: async () => {
        if (await run(() => api.call('setProjectStatus', p.id, p.status === 'open' ? 'done' : 'open'))) go('project', p.id);
      } }, p.status === 'open' ? 'Abschließen' : 'Wieder öffnen'),
      h('button', { class: 'secondary', onclick: () => go('projects') }, 'Zurück')),
    tiles,
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Kundenbelege aus SevDesk'),
      h('p', { class: 'muted small' }, 'Plan-Umsatz = Auftragsbestätigung (sonst Angebot), Ist-Umsatz = Rechnungen. Mit dem Haken legst du fest, was zählt – z. B. Abschlagsrechnungen abwählen, wenn die Schlussrechnung den Gesamtbetrag enthält.'),
      p.documents.length ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Zählt'), h('th', {}, 'Art'), h('th', {}, 'Nummer'), h('th', {}, 'Datum'), h('th', {}, 'Status'), h('th', { class: 'num' }, 'Netto'), h('th', {}))),
        h('tbody', {}, p.documents.map(docRow))) : h('p', { class: 'muted small' }, 'Noch keine Belege zugeordnet.'),
      h('div', { class: 'toolbar mt' }, h('button', { class: 'secondary', onclick: loadDocs, disabled: !p.customer_sevdesk_id },
        'Belege des Kunden aus SevDesk laden'), !p.customer_sevdesk_id && h('span', { class: 'muted small' }, 'Erst einen Kunden aus SevDesk wählen.')),
      pickBox),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Bestellungen'),
      p.orders.length ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Nummer'), h('th', {}, 'Lieferant'), h('th', {}, 'Status'), h('th', {}, 'Bestellt am'), h('th', {}, 'Liefertermin'), h('th', { class: 'num' }, 'Netto'), h('th', { class: 'num' }, 'Berechnet'))),
        h('tbody', {}, p.orders.map((o: any) => h('tr', { class: 'clickable', onclick: () => go('order', o.id) }, h('td', {}, o.number), h('td', {}, o.supplier_name), h('td', {}, badge(o.status)),
          h('td', {}, deDate(o.order_date)), h('td', {}, o.status === 'draft' ? '–' : deliveryCell(o)), h('td', { class: 'num' }, eur(o.total_net)), h('td', { class: 'num' }, eur(o.invoiced_net))))))
        : h('p', { class: 'muted small' }, 'Noch keine Bestellungen zugeordnet.'),
      h('div', { class: 'toolbar mt' }, h('button', { class: 'secondary', onclick: () => { state.pendingProjectId = p.id; go('order', null); } }, '+ Bestellung für dieses Projekt')),
      p.supplierInvoices.length > 0 && h('div', {}, h('h3', {}, 'Lieferantenrechnungen'),
        h('ul', {}, p.supplierInvoices.map((i: any) => h('li', {}, `${i.supplier_name} · ${i.invoice_number} vom ${deDate(i.invoice_date)}${i.order_number ? ' · zu ' + i.order_number : ''} · ${eur(i.sum_net)} netto`))))),
    await projectHoursCard(p),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Lieferscheine an den Kunden'),
      p.deliveryNotes.length ? deliveryNotesTable(p.deliveryNotes, false) : h('p', { class: 'muted small' }, 'Noch keine Lieferscheine.'),
      h('div', { class: 'toolbar mt' }, h('button', { class: 'secondary', disabled: !p.customer_contact_id,
        onclick: () => { state.pendingDelivery = { projectId: p.id, customerId: p.customer_contact_id }; go('deliverynote', null); } }, '+ Lieferschein für dieses Projekt'),
        !p.customer_contact_id && h('span', { class: 'muted small' }, 'Erst einen Kunden wählen.'))),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Weitere Kosten'),
      p.costs.length > 0 && h('table', {}, h('tbody', {}, p.costs.map((c: any) => h('tr', {}, h('td', {}, deDate(c.cost_date)), h('td', {}, c.description),
        h('td', { class: 'muted small' }, c.planned ? 'nur geplant' : ''), h('td', { class: 'num' }, eur(c.amount_net)),
        h('td', {}, h('button', { class: 'danger small-btn', onclick: async () => { if (await run(() => api.call('deleteProjectCost', c.id))) go('project', p.id); } }, '✕')))))),
      h('div', { class: 'form mt' }, field('Datum', costDate), field('Beschreibung', costDesc), field('Betrag netto', costAmount), field('Art', costPlanned)),
      h('div', { class: 'toolbar mt' }, h('button', { class: 'secondary', onclick: async () => {
        const r = await run(() => api.call('addProjectCost', p.id, { cost_date: costDate.value, description: costDesc.value, amount_net: Number(costAmount.value), planned: costPlanned.value === '1' }), 'Kosten erfasst');
        if (r) go('project', p.id);
      } }, 'Kosten hinzufügen'))),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Projektdaten'), head,
      h('div', { class: 'toolbar mt' },
        h('button', { onclick: async () => { if (await run(() => api.call('updateProject', p.id, input()), 'Gespeichert')) go('project', p.id); } }, 'Speichern'),
        h('div', { class: 'spacer' }),
        h('button', { class: 'danger', onclick: async () => { if (await run(() => api.call('deleteProject', p.id), 'Projekt gelöscht')) go('projects'); } }, 'Projekt löschen'))));
}

/** Eigene Stunden im Projekt: Plan/Ist, Aufteilung, schnelle Buchung und letzte Buchungen. */
export async function projectHoursCard(p: any) {
  const [employees, activities, entries] = await Promise.all([
    api.call<any[]>('listEmployees', { activeOnly: true }),
    api.call<string[]>('timeActivities'),
    api.call<any[]>('listTimeEntries', { project_id: p.id }),
  ]);
  const hs = p.hours;
  const open = p.status === 'open';
  const ratio = hs.hoursPlan ? hs.hoursActual / hs.hoursPlan : null;
  // Breite per CSSOM setzen – style-Attribute verbietet die Content-Security-Policy.
  const bar = h('div', { class: `bar ${ratio !== null && ratio > 1 ? 'over' : ratio !== null && ratio > 0.85 ? 'warn' : ''}` });
  if (ratio !== null) bar.style.width = `${Math.min(100, ratio * 100)}%`;
  const progress = ratio !== null && h('div', { class: 'progress', title: `${Math.round(ratio * 100)} % der geplanten Stunden` }, bar);
  const summary = h('p', {},
    h('strong', {}, hrs(hs.hoursActual)),
    hs.hoursPlan !== null ? ` von ${hrs(hs.hoursPlan)} geplant (${Math.round((ratio ?? 0) * 100)} %)` : ' gebucht, keine Plan-Stunden hinterlegt',
    ` · Kosten ${eur(hs.laborActual)}`, hs.laborPlan !== null ? ` von ${eur(hs.laborPlan)}` : '',
    ratio !== null && ratio > 1 ? h('span', { class: 'neg' }, ` · ${hrs(hs.hoursActual - hs.hoursPlan)} über Plan`) : '');
  const split = (hs.byActivity.length > 0) && h('div', { class: 'grid two' },
    h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Tätigkeit'), h('th', { class: 'num' }, 'Stunden'), h('th', { class: 'num' }, 'Kosten'))),
      h('tbody', {}, hs.byActivity.map((a: any) => h('tr', {}, h('td', {}, a.activity || '–'), h('td', { class: 'num' }, hrs(a.hours)), h('td', { class: 'num' }, eur(a.cost)))))),
    h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Mitarbeiter'), h('th', { class: 'num' }, 'Stunden'), h('th', { class: 'num' }, 'Kosten'))),
      h('tbody', {}, hs.byEmployee.map((e: any) => h('tr', {}, h('td', {}, e.name), h('td', { class: 'num' }, hrs(e.hours)), h('td', { class: 'num' }, eur(e.cost)))))));

  const listId = `act-${p.id}`;
  const datalist = h('datalist', { id: listId }, activities.map((a) => h('option', { value: a })));
  const emp = h('select', {}, employees.map((e) => h('option', { value: e.id, selected: e.id === state.lastEmployeeId }, e.name)));
  const date = h('input', { type: 'date', value: today() });
  const hours = h('input', { type: 'number', min: '0', step: '0.25', placeholder: 'z. B. 7,5', class: 'w70' });
  const activity = h('input', { list: listId, placeholder: 'Tätigkeit' });
  const note = h('input', { placeholder: 'Notiz (optional)' });
  const book = async () => {
    const r = await run(() => api.call('addTimeEntry', { project_id: p.id, employee_id: Number(emp.value), work_date: date.value,
      hours: Number(hours.value), activity: activity.value, note: note.value }), 'Stunden gebucht');
    if (r) { state.lastEmployeeId = Number(emp.value); go('project', p.id); }
  };
  const form = !open ? h('p', { class: 'muted small' }, 'Projekt ist abgeschlossen – zum Buchen bitte wieder öffnen.')
    : !employees.length ? h('p', { class: 'muted small' }, 'Lege zuerst Mitarbeiter mit Stundensatz unter ',
      h('a', { href: '#', onclick: (e: Event) => (e.preventDefault(), go('settings')) }, 'Einstellungen'), ' an.')
      : h('div', { class: 'toolbar mt inline-form' }, emp, date, hours, activity, note, datalist, h('button', { class: 'secondary', onclick: book }, 'Buchen'));

  const shown = h('tbody', {});
  const showRows = (all: boolean) => shown.replaceChildren(...(all ? entries : entries.slice(0, 10)).map((e) => h('tr', {},
    h('td', { class: 'nowrap' }, deDate(e.work_date)), h('td', {}, e.employee_name), h('td', {}, e.activity || '–'),
    h('td', { class: 'muted small' }, e.note ?? ''), h('td', { class: 'num' }, hrs(e.hours)), h('td', { class: 'num' }, eur(e.cost)),
    h('td', {}, open && h('button', { class: 'danger small-btn', title: 'Buchung löschen', onclick: async () => {
      if (await run(() => api.call('deleteTimeEntry', e.id), 'Buchung gelöscht')) go('project', p.id);
    } }, '✕')))));
  showRows(false);
  return h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Eigene Stunden'),
    summary, progress, split, form,
    entries.length > 0 && h('div', { class: 'mt' },
      h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Datum'), h('th', {}, 'Mitarbeiter'), h('th', {}, 'Tätigkeit'), h('th', {}, 'Notiz'),
        h('th', { class: 'num' }, 'Stunden'), h('th', { class: 'num' }, 'Kosten'), h('th', {}))), shown),
      entries.length > 10 && h('button', { class: 'secondary small-btn mt', onclick: (ev: Event) => { showRows(true); (ev.target as HTMLElement).remove(); } },
        `Alle ${entries.length} Buchungen anzeigen`)));
}
