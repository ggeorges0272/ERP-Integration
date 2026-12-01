// Lieferscheine an Kunden
import { api } from '../api.js';
import { field, h, run, toast } from '../ui/dom.js';
import { deDate, eur, num, today } from '../ui/format.js';
import { badge } from '../ui/status.js';
import { projectSelect } from './projects.js';
import { state } from '../state.js';
import { go } from '../nav.js';

export function deliveryNotesTable(notes: any[], withProject = true) {
  return h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Nummer'), h('th', {}, 'Datum'), h('th', {}, 'Kunde'), withProject && h('th', {}, 'Projekt'),
      h('th', {}, 'Zu AB'), h('th', {}, 'Status'), h('th', { class: 'num' }, 'Positionen'))),
    h('tbody', {}, notes.map((n) => h('tr', { class: 'clickable', onclick: () => go('deliverynote', n.id) },
      h('td', { class: 'nowrap' }, n.number), h('td', {}, deDate(n.note_date)), h('td', {}, n.customer_name),
      withProject && h('td', { class: 'muted small' }, n.project_number ?? ''), h('td', {}, n.source_order_number ?? ''),
      h('td', {}, badge(n.status)), h('td', { class: 'num' }, n.line_count)))));
}

export async function deliveryNotesView() {
  const notes = await api.call<any[]>('listDeliveryNotes');
  return h('div', {},
    h('h1', {}, 'Lieferscheine'),
    h('p', { class: 'muted small' }, 'Lieferscheine an deine Kunden – aus einer Auftragsbestätigung in SevDesk (mit Teillieferungen) oder frei. Lagerartikel werden beim Ausstellen ausgebucht. Rechnungen schreibst du weiter in SevDesk.'),
    h('div', { class: 'toolbar' }, h('button', { onclick: () => go('deliverynote', null) }, '+ Neuer Lieferschein')),
    notes.length ? deliveryNotesTable(notes) : h('p', { class: 'muted' }, 'Noch keine Lieferscheine.'));
}

export async function deliveryNoteView(id: number | null) {
  const [contacts, articles, projects] = await Promise.all([
    api.call<any[]>('listContacts'), api.call<any[]>('listArticles'), api.call<any[]>('listProjects'),
  ]);
  const note = id ? await api.call('getDeliveryNote', id) : null;
  if (note && note.status !== 'draft') return deliveryNoteReadonly(note);
  const preset = note ? null : state.pendingDelivery;
  state.pendingDelivery = null;
  const selectedCustomer = note?.customer_contact_id ?? preset?.customerId ?? null;
  const customers = contacts.filter((c) => c.id === selectedCustomer
    || (!c.deleted_in_sevdesk && !(c.is_person && c.parent_sevdesk_id) && c.category_id !== '2'));
  const customer = h('select', {}, h('option', { value: '' }, '– Kunde wählen –'),
    customers.map((c) => h('option', { value: c.id, selected: c.id === selectedCustomer }, `${c.name}${c.customer_number ? ' · ' + c.customer_number : ''}`)));
  const project = projectSelect(projects, note?.project_id ?? preset?.projectId ?? null);
  const v = (k: string) => note?.[k] ?? '';
  const date = h('input', { type: 'date', value: v('note_date') || today() });
  const contactPerson = h('input', { value: v('contact_person'), placeholder: 'z. Hd. (optional)' });
  const address = h('textarea', { rows: 4, placeholder: 'leer = Adresse des Kunden' }, v('delivery_address'));
  const reference = h('input', { value: v('customer_reference'), placeholder: 'Bestellnummer des Kunden' });
  const shipping = h('input', { value: v('shipping_method'), placeholder: 'z. B. Spedition, Abholung' });
  const notes = h('textarea', { rows: 2, placeholder: 'Hinweis auf dem Lieferschein (optional)' }, v('notes'));
  let source: { id: string | null; number: string | null } = { id: note?.source_sevdesk_order_id ?? null, number: note?.source_order_number ?? null };
  const sourceLabel = h('span', { class: 'muted small' });
  const showSource = () => { sourceLabel.textContent = source.number ? `Positionen aus ${source.number}` : ''; };
  showSource();
  // Kunde aus dem Projekt übernehmen
  // Wechselt Kunde oder Projekt, passt eine übernommene AB nicht mehr – Bezug und Positions-IDs lösen.
  const dropSource = () => {
    if (!source.id) return;
    source = { id: null, number: null };
    tbody.querySelectorAll('tr').forEach((tr) => tr.setAttribute('data-pos', ''));
    showSource();
    toast('Bezug zur Auftragsbestätigung gelöst – Positionen bleiben als freie Positionen stehen');
  };
  project.addEventListener('change', () => {
    const p = projects.find((x) => String(x.id) === project.value);
    if (p?.customer_contact_id && !customer.value) customer.value = String(p.customer_contact_id);
    dropSource();
    void loadSources();
  });
  customer.addEventListener('change', dropSource);

  // Positionen
  const tbody = h('tbody', {});
  const byId = new Map(articles.map((a) => [String(a.id), a]));
  const addLine = (l: any = {}) => {
    const art = h('select', { 'data-f': 'article' }, h('option', { value: '' }, '– freie Position –'),
      articles.filter((a) => !a.deleted_in_sevdesk || l.article_id === a.id)
        .map((a) => h('option', { value: a.id, selected: l.article_id === a.id }, `${a.part_number ? a.part_number + ' · ' : ''}${a.name}`)));
    const partNo = h('input', { 'data-f': 'partno', value: l.part_number ?? '', placeholder: 'Art.-Nr.' });
    const desc = h('input', { 'data-f': 'desc', value: l.description ?? '', placeholder: 'Bezeichnung' });
    const longText = h('textarea', { 'data-f': 'long', rows: 2, placeholder: 'Details (optional)' }, l.long_text ?? '');
    const qty = h('input', { 'data-f': 'qty', type: 'number', min: '0', step: 'any', value: l.quantity ?? 1 });
    const unit = h('input', { 'data-f': 'unit', class: 'w70', value: l.unit ?? 'Stk.' });
    art.addEventListener('change', () => { const a = byId.get(art.value); if (a) { desc.value = a.name; partNo.value = a.part_number ?? ''; } });
    const tr = h('tr', { 'data-pos': l.source_pos_id ?? '' }, h('td', {}, art, partNo), h('td', { class: 'desc-cell' }, desc, longText),
      h('td', {}, qty, l.open !== undefined && h('div', { class: 'muted small' }, `offen ${num(l.open)} von ${num(l.ordered)}`)), h('td', {}, unit),
      h('td', {}, h('button', { class: 'danger small-btn', onclick: () => tr.remove() }, '✕')));
    tbody.append(tr);
  };
  (note?.lines?.length ? note.lines : [{}]).forEach(addLine);

  // Auftragsbestätigungen des Projekts als Quelle
  const sourceSel = h('select', {}, h('option', { value: '' }, '– Projekt mit AB wählen –'));
  const sourceBox = h('div', { class: 'toolbar' }, sourceSel,
    h('button', { class: 'secondary', onclick: async () => {
      const opt = sourceSel.selectedOptions[0];
      if (!opt?.value) return toast('Bitte eine Auftragsbestätigung wählen', true);
      const pos = await run(() => api.call<any[]>('deliverySourcePositions', opt.value));
      if (!pos) return;
      const open = pos.filter((x) => x.open > 0);
      if (!open.length) return toast('Alle Positionen dieser AB sind bereits geliefert');
      tbody.replaceChildren();
      open.forEach((x) => addLine({ ...x, quantity: x.open }));
      source = { id: opt.value, number: opt.dataset.number ?? null };
      showSource();
      toast(`${open.length} offene Position${open.length === 1 ? '' : 'en'} übernommen – Mengen ggf. anpassen`);
    } }, 'Offene Positionen übernehmen'), sourceLabel);
  const loadSources = async () => {
    sourceSel.replaceChildren(h('option', { value: '' }, '– Auftragsbestätigung wählen –'));
    const pid = Number(project.value);
    if (!pid) return;
    const p = await run(() => api.call('getProject', pid));
    const docs = (p?.documents ?? []).filter((d: any) => d.sevdesk_type === 'Order' && (d.kind === 'AB' || d.kind === 'AN') && !d.deleted_in_sevdesk);
    for (const d of docs) sourceSel.append(h('option', { value: d.sevdesk_id, 'data-number': d.number ?? '', selected: d.sevdesk_id === source.id },
      `${d.kind === 'AB' ? 'AB' : 'Angebot'} ${d.number ?? ''} · ${deDate(d.doc_date)} · ${eur(d.sum_net)}`));
    if (!docs.length) sourceSel.append(h('option', { value: '', disabled: true }, 'Im Projekt ist keine AB aus SevDesk verknüpft'));
  };
  void loadSources();

  const input = () => ({
    customer_contact_id: Number(customer.value),
    project_id: Number(project.value) || null,
    note_date: date.value || null,
    contact_person: contactPerson.value || null,
    delivery_address: address.value || null,
    customer_reference: reference.value || null,
    shipping_method: shipping.value || null,
    notes: notes.value || null,
    source_sevdesk_order_id: source.id,
    source_order_number: source.number,
    lines: [...tbody.querySelectorAll('tr')].map((tr) => ({
      article_id: Number((tr.querySelector('[data-f=article]') as HTMLSelectElement).value) || null,
      part_number: (tr.querySelector('[data-f=partno]') as HTMLInputElement).value || null,
      description: (tr.querySelector('[data-f=desc]') as HTMLInputElement).value,
      long_text: (tr.querySelector('[data-f=long]') as HTMLTextAreaElement).value || null,
      quantity: Number((tr.querySelector('[data-f=qty]') as HTMLInputElement).value),
      unit: (tr.querySelector('[data-f=unit]') as HTMLInputElement).value || null,
      source_pos_id: (tr as HTMLElement).dataset.pos || null,
    })),
  });
  const save = async () => {
    if (!customer.value) { toast('Bitte einen Kunden wählen', true); return undefined; }
    return run(() => (note ? api.call('updateDeliveryNote', note.id, input()) : api.call('createDeliveryNote', input())), 'Gespeichert') as Promise<any>;
  };

  return h('div', {},
    h('h1', {}, note ? 'Lieferschein (Entwurf)' : 'Neuer Lieferschein'),
    h('p', { class: 'muted small' }, 'Die fortlaufende Lieferscheinnummer wird beim Ausstellen vergeben.'),
    h('div', { class: 'card form' }, field('Kunde', customer), field('Projekt', project), field('Lieferdatum', date),
      field('Ihre Bestellung (Referenz)', reference), field('z. Hd.', contactPerson), field('Versandart', shipping),
      field('Lieferanschrift', address), field('Hinweis', notes)),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Aus Auftragsbestätigung'),
      h('p', { class: 'muted small' }, 'Holt die Positionen der im Projekt verknüpften AB aus SevDesk – mit der noch offenen Menge, falls schon Teile geliefert wurden.'),
      sourceBox),
    h('table', { class: 'lines' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Artikel / Art.-Nr.'), h('th', {}, 'Bezeichnung und Details'), h('th', {}, 'Menge'), h('th', {}, 'Einheit'), h('th', {}))),
      tbody),
    h('div', { class: 'toolbar mt' }, h('button', { class: 'secondary', onclick: () => addLine() }, '+ Position')),
    h('div', { class: 'toolbar' },
      h('button', { onclick: async () => { const r = await save(); if (r) go('deliverynote', r.id); } }, 'Speichern'),
      h('button', { class: 'secondary', onclick: async () => {
        const r = await save();
        if (!r) return;
        await run(() => api.previewDeliveryNotePdf(r.id));
        if (!note) go('deliverynote', r.id);
      } }, 'Vorschau'),
      h('button', { onclick: async () => {
        const r = await save();
        if (!r) return;
        const issued = await run(() => api.call('issueDeliveryNote', r.id), 'Lieferschein ausgestellt');
        if (issued) { await run(() => api.saveDeliveryNotePdf(r.id)); go('deliverynote', r.id); } else if (!note) go('deliverynote', r.id);
      } }, 'Speichern & ausstellen (PDF)'),
      h('div', { class: 'spacer' }),
      note && h('button', { class: 'danger', onclick: async () => {
        if (await run(() => api.call('deleteDeliveryDraft', note.id), 'Entwurf gelöscht') !== undefined) go('deliverynotes');
      } }, 'Entwurf löschen'),
      h('button', { class: 'secondary', onclick: () => go('deliverynotes') }, 'Zurück')));
}

export function deliveryNoteReadonly(n: any) {
  const info = (label: string, value: any) => value ? h('div', {}, h('div', { class: 'muted small' }, label), value) : null;
  return h('div', {},
    h('div', { class: 'toolbar' }, h('h1', { class: 'm0' }, `Lieferschein ${n.number}`), badge(n.status), h('div', { class: 'spacer' }),
      h('button', { class: 'secondary', onclick: () => run(() => api.previewDeliveryNotePdf(n.id)) }, 'Vorschau'),
      h('button', { class: 'secondary', onclick: () => run(() => api.saveDeliveryNotePdf(n.id)) }, 'PDF speichern'),
      n.status === 'issued' && h('button', { class: 'danger', onclick: async () => {
        if (await run(() => api.call('cancelDeliveryNote', n.id), 'Lieferschein storniert, Lager zurückgebucht')) go('deliverynote', n.id);
      } }, 'Stornieren'),
      h('button', { class: 'secondary', onclick: () => go('deliverynotes') }, 'Zurück')),
    h('div', { class: 'card grid' },
      info('Kunde', n.customer.name), info('Lieferdatum', deDate(n.note_date)),
      info('Projekt', n.project_number && h('a', { href: '#', onclick: (e: Event) => { e.preventDefault(); go('project', n.project_id); } }, `${n.project_number} · ${n.project_name}`)),
      info('Zu AB', n.source_order_number), info('Ihre Bestellung', n.customer_reference), info('Versandart', n.shipping_method),
      info('Lieferanschrift', n.delivery_address && h('div', { class: 'pre' }, n.delivery_address))),
    h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Pos.'), h('th', {}, 'Art.-Nr.'), h('th', {}, 'Bezeichnung'), h('th', { class: 'num' }, 'Menge'), h('th', {}, 'Einheit'))),
      h('tbody', {}, n.lines.map((l: any) => h('tr', {}, h('td', {}, l.position), h('td', { class: 'muted small' }, l.part_number ?? ''),
        h('td', {}, l.description, l.long_text ? h('div', { class: 'muted small pre' }, l.long_text) : null),
        h('td', { class: 'num' }, num(l.quantity)), h('td', {}, l.unit ?? ''))))),
    n.notes && h('p', { class: 'pre' }, n.notes));
}
