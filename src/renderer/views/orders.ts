// Bestellungen
import { api } from '../api.js';
import { field, h, run } from '../ui/dom.js';
import { deDate, eur, fileName, num, today } from '../ui/format.js';
import { DUE_SOURCE, STATUS, badge, deletedHint, deliveryCell } from '../ui/status.js';
import { projectSelect } from './projects.js';
import { state } from '../state.js';
import { go } from '../nav.js';

export function ordersTable(orders: any[]) {
  if (!orders.length) return h('p', { class: 'muted' }, 'Keine Bestellungen.');
  return h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Nummer'), h('th', {}, 'Lieferant'), h('th', {}, 'Projekt'), h('th', {}, 'Status'), h('th', {}, 'Bestellt am'),
      h('th', {}, 'Liefertermin'), h('th', { class: 'num' }, 'Netto'))),
    h('tbody', {}, orders.map((o) =>
      h('tr', { class: 'clickable', onclick: () => go('order', o.id) },
        h('td', {}, o.number), h('td', {}, o.supplier_name), h('td', { class: 'muted small' }, o.project_number ?? ''), h('td', {}, badge(o.status)), h('td', {}, deDate(o.order_date)),
        h('td', {}, o.confirmed_date ? h('span', { title: 'vom Lieferanten bestätigt' }, `${deDate(o.confirmed_date)} ✓`) : (o.delivery_time || deDate(o.expected_date))),
        h('td', { class: 'num' }, eur(o.total_net))))));
}

export async function ordersView() {
  const orders = await api.call<any[]>('listOrders');
  const filter = h('select', {},
    h('option', { value: '' }, 'Alle Status'),
    Object.entries(STATUS).slice(0, 5).map(([k, v]) => h('option', { value: k }, v)));
  const tableBox = h('div', {}, ordersTable(orders));
  filter.addEventListener('change', async () => {
    const list = await api.call<any[]>('listOrders', filter.value ? { status: filter.value } : {});
    tableBox.replaceChildren(ordersTable(list));
  });
  return h('div', {},
    h('h1', {}, 'Bestellungen'),
    h('div', { class: 'toolbar' },
      h('button', { onclick: async () => {
        const file = await run(() => api.pickQuoteFile());
        if (file) { pendingQuoteFile = file; go('order', null); }
      } }, '+ Bestellung aus Angebot'),
      h('button', { class: 'secondary', onclick: () => go('order', null) }, '+ Neue Bestellung'),
      h('div', { class: 'spacer' }), filter),
    tableBox);
}

/** Vor dem Öffnen einer neuen Bestellung gewähltes Angebot (Schnellbestellung). */
export let pendingQuoteFile: string | null = null;


export function quoteLink(file: string | null) {
  return file
    ? h('a', { href: '#', onclick: (e: Event) => { e.preventDefault(); void run(() => api.openDataFile(file)); } }, fileName(file))
    : h('span', { class: 'muted small' }, 'kein Angebot hinterlegt');
}

export async function orderDetailView(id: number | null) {
  const [suppliers, articles, projects] = await Promise.all([
    api.call<any[]>('listSuppliers'), api.call<any[]>('listArticles'), api.call<any[]>('listProjects'),
  ]);
  // In SevDesk Gelöschtes nur zeigen, wenn es schon in dieser Bestellung steht.
  const order = id ? await api.call('getOrder', id) : null;
  if (!order || order.status === 'draft') return orderEditor(order, suppliers, articles, projects);
  return orderReadonly(order, projects);
}

export function orderEditor(order: any | null, suppliers: any[], articles: any[], projects: any[]) {
  if (!order && !suppliers.some((s) => !s.deleted_in_sevdesk)) {
    return h('div', {}, h('h1', {}, 'Neue Bestellung'),
      h('p', {}, 'Es gibt noch keine Lieferanten. Synchronisiere mit SevDesk oder lege einen Lieferanten an.'),
      h('button', { onclick: () => go('contacts', { category: '2' }) }, 'Lieferant anlegen'));
  }
  const project = projectSelect(projects, order?.project_id ?? state.pendingProjectId);
  state.pendingProjectId = null;
  const supplier = h('select', { name: 'supplier_id' }, suppliers.filter((s) => !s.deleted_in_sevdesk || order?.supplier_id === s.id)
    .map((s) => h('option', { value: s.id, selected: order?.supplier_id === s.id }, s.name + deletedHint(s))));
  const txt = (name: string, placeholder = '') => h('input', { name, value: order?.[name] ?? '', placeholder });
  const expected = h('input', { type: 'date', name: 'expected_date', value: order?.expected_date ?? '' });
  const notes = h('textarea', { name: 'notes' }, order?.notes ?? '');
  const personsList = h('datalist', { id: 'contact-persons' });
  const contactPerson = h('input', { name: 'contact_person', value: order?.contact_person ?? '', list: 'contact-persons', placeholder: 'z. B. Herr Martin Wermeier' });
  const header = {
    quote_number: txt('quote_number', 'z. B. 2026-30192'),
    quote_date: h('input', { type: 'date', name: 'quote_date', value: order?.quote_date ?? '' }),
    contact_person: contactPerson,
    our_customer_number: txt('our_customer_number', 'Kundennummer beim Lieferanten'),
    delivery_time: txt('delivery_time', 'z. B. KW 04 2027'),
    delivery_address: txt('delivery_address', 'leer = an unsere Firmenadresse'),
    shipping_method: txt('shipping_method', 'z. B. Spedition'),
    delivery_terms: txt('delivery_terms', 'z. B. DAP - Incoterms 2020, inkl. Verpackung'),
    payment_terms: txt('payment_terms', 'z. B. 30 Tage netto'),
  };
  let quoteFile: string | null = order?.quote_file ?? pendingQuoteFile;
  pendingQuoteFile = null;
  const quoteBox = h('span', {}, quoteLink(quoteFile));
  const parseNote = h('div', {});
  const parseBtn = h('button', { class: 'secondary', hidden: !/\.pdf$/i.test(quoteFile ?? ''), onclick: () => void readQuote() }, 'Positionen aus Angebot übernehmen');
  const pickQuote = async () => {
    const f = await run(() => api.pickQuoteFile());
    if (!f) return;
    quoteFile = f;
    quoteBox.replaceChildren(quoteLink(f));
    parseBtn.hidden = !/\.pdf$/i.test(f);
    if (!parseBtn.hidden) await readQuote();
  };
  /** Angebots-PDF auslesen und leere Felder bzw. Positionen vorschlagen. */
  const readQuote = async () => {
    if (!quoteFile) return;
    parseNote.replaceChildren(h('div', { class: 'notice' }, 'Angebot wird ausgelesen …'));
    let q: any;
    try {
      q = await api.parseQuote(quoteFile!);
    } catch (e) {
      const msg = String((e as Error).message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
      parseNote.replaceChildren(h('div', { class: 'notice warn' }, `Das Angebot konnte nicht ausgelesen werden: ${msg}. Bitte die Angaben von Hand erfassen.`));
      return;
    }
    const filled: string[] = [];
    if (q.quote_number && !header.quote_number.value) { header.quote_number.value = q.quote_number; filled.push('Angebots-Nr.'); }
    if (q.quote_date && !(header.quote_date as HTMLInputElement).value) { (header.quote_date as HTMLInputElement).value = q.quote_date; filled.push('Datum'); }
    if (q.supplier_id && !order && String(q.supplier_id) !== supplier.value) {
      supplier.value = String(q.supplier_id);
      await onSupplier(true);
      filled.push(`Lieferant ${q.supplier_name}`);
    }
    if (q.lines.length) {
      // Nur eine leere Startzeile? Dann ersetzen, sonst anhängen.
      const rows = [...tbody.querySelectorAll('tr')];
      const blank = rows.length === 1 && !(rows[0].querySelector('[data-f=desc]') as HTMLInputElement).value;
      if (blank) rows[0].remove();
      q.lines.forEach((l: any) => addLine({ ...l, unit: l.unit ?? 'Stk.' }));
      filled.push(`${q.lines.length} Position${q.lines.length === 1 ? '' : 'en'}`);
    }
    const sum = q.lines.reduce((s: number, l: any) => s + l.total_net, 0);
    parseNote.replaceChildren(h('div', { class: `notice ${q.warnings.length ? 'warn' : 'ok'}` },
      filled.length ? h('div', {}, `Aus dem Angebot übernommen: ${filled.join(', ')}.`) : h('div', {}, 'Nichts Neues übernommen.'),
      q.lines.length > 0 && h('div', { class: 'small' }, `Summe der Positionen ${eur(sum)}${q.net_total !== null ? ` · Angebot netto ${eur(q.net_total)}` : ''}. Bitte prüfen.`),
      q.warnings.map((w: string) => h('div', { class: 'small' }, '⚠ ' + w))));
  };
  const autoFilled = new Map<string, string>();
  // Lieferantenwechsel: Ansprechpartner laden und leere Felder mit Werten der letzten Bestellung füllen.
  const onSupplier = async (fillDefaults: boolean) => {
    const id = Number(supplier.value);
    if (!id) return;
    const [persons, defaults] = await Promise.all([
      api.call<string[]>('supplierContactPersons', id), api.call<Record<string, string>>('orderDefaults', id),
    ]);
    if (Number(supplier.value) !== id) return; // inzwischen anderer Lieferant gewählt (z. B. aus dem Angebot erkannt)
    personsList.replaceChildren(...persons.map((p) => h('option', { value: p })));
    if (!fillDefaults) return;
    // Automatisch gesetzte Werte des vorigen Lieferanten ersetzen; von Hand geänderte Felder bleiben.
    for (const [k, el] of Object.entries(header as Record<string, HTMLInputElement>)) {
      if (!['contact_person', 'our_customer_number', 'delivery_address', 'shipping_method', 'delivery_terms', 'payment_terms'].includes(k)) continue;
      if (el.value && el.value !== autoFilled.get(k)) continue;
      el.value = defaults[k] ?? '';
      autoFilled.set(k, el.value);
    }
  };
  supplier.addEventListener('change', () => void onSupplier(true));
  void onSupplier(!order);
  const tbody = h('tbody', {});
  const totalsBox = h('div', {});
  const byId = new Map(articles.map((a) => [String(a.id), a]));

  const recalc = () => {
    let net = 0;
    const tax = new Map<number, number>();
    tbody.querySelectorAll('tr').forEach((tr) => {
      const q = Number((tr.querySelector('[data-f=qty]') as HTMLInputElement).value || 0);
      const p = Number((tr.querySelector('[data-f=price]') as HTMLInputElement).value || 0);
      const t = Number((tr.querySelector('[data-f=tax]') as HTMLInputElement).value || 0);
      const lineNet = q * p;
      (tr.querySelector('[data-f=total]') as HTMLElement).textContent = eur(lineNet);
      net += lineNet;
      tax.set(t, (tax.get(t) ?? 0) + (lineNet * t) / 100);
    });
    const taxSum = [...tax.values()].reduce((a, b) => a + b, 0);
    totalsBox.replaceChildren(h('table', { class: 'totals' }, h('tbody', {},
      h('tr', {}, h('td', {}, 'Netto'), h('td', { class: 'num' }, eur(net))),
      [...tax.entries()].map(([r, v]) => h('tr', {}, h('td', {}, `USt. ${r} %`), h('td', { class: 'num' }, eur(v)))),
      h('tr', {}, h('td', {}, h('strong', {}, 'Gesamt')), h('td', { class: 'num' }, h('strong', {}, eur(net + taxSum)))))));
  };

  const addLine = (l: any = {}) => {
    const art = h('select', { 'data-f': 'article' }, h('option', { value: '' }, '– freie Position –'),
      articles.filter((a) => !a.deleted_in_sevdesk || l.article_id === a.id)
        .map((a) => h('option', { value: a.id, selected: l.article_id === a.id }, `${a.part_number ? a.part_number + ' · ' : ''}${a.name}${deletedHint(a)}`)));
    const desc = h('input', { 'data-f': 'desc', value: l.description ?? '', placeholder: 'Bezeichnung' });
    const longText = h('textarea', { 'data-f': 'long', rows: 2, placeholder: 'Details, eine Zeile je Punkt (optional)' }, l.long_text ?? '');
    const partNo = h('input', { 'data-f': 'partno', value: l.part_number ?? '', placeholder: 'Art.-Nr.' });
    const unit = h('input', { 'data-f': 'unit', value: l.unit ?? 'Stk.', class: 'w70' });
    const qty = h('input', { 'data-f': 'qty', type: 'number', min: '0', step: 'any', value: l.quantity ?? 1 });
    const price = h('input', { 'data-f': 'price', type: 'number', min: '0', step: '0.01', value: l.unit_price_net ?? 0 });
    const tax = h('input', { 'data-f': 'tax', type: 'number', min: '0', step: '1', value: l.tax_rate ?? 19 });
    art.addEventListener('change', () => {
      const a = byId.get(art.value);
      if (a) { desc.value = a.name; partNo.value = a.part_number ?? ''; price.value = String(a.purchase_price ?? 0); tax.value = String(a.tax_rate ?? 19); }
      recalc();
    });
    const tr = h('tr', {}, h('td', {}, art, partNo), h('td', { class: 'desc-cell' }, desc, longText), h('td', {}, qty), h('td', {}, unit), h('td', {}, price), h('td', {}, tax),
      h('td', { class: 'num', 'data-f': 'total' }),
      h('td', {}, h('button', { class: 'danger small-btn', onclick: () => (tr.remove(), recalc()) }, '✕')));
    [qty, price, tax].forEach((i) => i.addEventListener('input', recalc));
    tbody.append(tr);
    recalc();
  };
  (order?.lines?.length ? order.lines : [{}]).forEach(addLine);
  // „Bestellung aus Angebot“ mit PDF: gleich auslesen.
  if (!order && /\.pdf$/i.test(quoteFile ?? '')) void readQuote();

  const collect = () => ({
    supplier_id: Number(supplier.value),
    project_id: Number(project.value) || null,
    expected_date: expected.value || null,
    notes: notes.value || null,
    quote_file: quoteFile,
    ...Object.fromEntries(Object.entries(header).map(([k, el]) => [k, (el as HTMLInputElement).value || null])),
    lines: [...tbody.querySelectorAll('tr')].map((tr) => ({
      article_id: Number((tr.querySelector('[data-f=article]') as HTMLSelectElement).value) || null,
      description: (tr.querySelector('[data-f=desc]') as HTMLInputElement).value,
      long_text: (tr.querySelector('[data-f=long]') as HTMLTextAreaElement).value || null,
      part_number: (tr.querySelector('[data-f=partno]') as HTMLInputElement).value || null,
      unit: (tr.querySelector('[data-f=unit]') as HTMLInputElement).value || null,
      quantity: Number((tr.querySelector('[data-f=qty]') as HTMLInputElement).value),
      unit_price_net: Number((tr.querySelector('[data-f=price]') as HTMLInputElement).value),
      tax_rate: Number((tr.querySelector('[data-f=tax]') as HTMLInputElement).value),
    })),
  });
  const save = async () => {
    const r = await run(() => (order ? api.call('updateOrder', order.id, collect()) : api.call('createOrder', collect())), 'Gespeichert');
    return r as any;
  };

  return h('div', {},
    h('h1', {}, order ? 'Bestellung (Entwurf)' : 'Neue Bestellung'),
    h('p', { class: 'muted small' }, 'Die fortlaufende Bestellnummer wird beim Bestellen vergeben, damit gelöschte Entwürfe keine Lücken hinterlassen.'),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Angebot des Lieferanten'),
      h('div', { class: 'toolbar' }, h('button', { class: 'secondary', onclick: pickQuote }, quoteFile ? 'Anderes Angebot wählen' : 'Angebot hochladen'), quoteBox,
        h('div', { class: 'spacer' }), parseBtn),
      parseNote,
      h('div', { class: 'form mt' }, field('Angebots-Nr.', header.quote_number), field('Angebot vom', header.quote_date))),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Lieferant'),
      h('div', { class: 'form' }, field('Lieferant', supplier), field('z. Hd. (Ansprechpartner)', contactPerson), personsList,
        field('Unsere Kunden-Nr. beim Lieferanten', header.our_customer_number), field('Projekt', project))),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Lieferung und Konditionen'),
      h('div', { class: 'form' }, field('Gewünschter Liefertermin (Text)', header.delivery_time), field('oder als Datum', expected),
        field('Lieferanschrift', header.delivery_address), field('Versandart', header.shipping_method),
        field('Lieferbedingungen', header.delivery_terms), field('Zahlungsbedingungen', header.payment_terms),
        field('Weitere Hinweise für den Lieferanten', notes))),
    h('table', { class: 'lines' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Artikel / Art.-Nr.'), h('th', {}, 'Bezeichnung und Details'), h('th', {}, 'Menge'), h('th', {}, 'Einheit'), h('th', {}, 'EK netto'), h('th', {}, 'USt. %'), h('th', { class: 'num' }, 'Gesamt'), h('th', {}))),
      tbody),
    h('div', { class: 'toolbar mt' }, h('button', { class: 'secondary', onclick: () => addLine() }, '+ Position')),
    totalsBox,
    h('div', { class: 'toolbar' },
      h('button', { onclick: async () => { const r = await save(); if (r) go('order', r.id); } }, 'Speichern'),
      h('button', { class: 'secondary', onclick: async () => {
        const r = await save();
        if (!r) return;
        await run(() => api.previewOrderPdf(r.id));
        if (!order) go('order', r.id); // neuer Entwurf: ab jetzt bearbeiten statt neu anlegen
      } }, 'Vorschau'),
      h('button', { onclick: async () => {
        const r = await save();
        if (!r) return;
        const placed = await run(() => api.call('placeOrder', r.id), 'Bestellung ausgelöst');
        if (placed) { await run(() => api.saveOrderPdf(r.id)); go('order', r.id); }
      } }, 'Speichern & bestellen (PDF)'),
      h('div', { class: 'spacer' }),
      order && h('button', { class: 'danger', onclick: async () => {
        if (await run(() => api.call('deleteDraft', order.id), 'Entwurf gelöscht') !== undefined) go('orders');
      } }, 'Entwurf löschen'),
      h('button', { class: 'secondary', onclick: () => go('orders') }, 'Zurück')));
}

/** Bestellung per E-Mail an den Lieferanten: Empfänger, Betreff und Text prüfen, dann senden bzw. Entwurf öffnen. */
export function mailBox(o: any) {
  if (o.status === 'draft' || o.status === 'cancelled') return null;
  const status = o.mailed_at
    ? h('p', { class: 'small' }, o.mail_method === 'smtp' ? '✓ Gesendet ' : 'Mail-Entwurf erstellt ',
      `am ${new Date(o.mailed_at.replace(' ', 'T') + 'Z').toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })} an ${o.mailed_to}`)
    : h('p', { class: 'muted small' }, 'Noch nicht per E-Mail verschickt.');
  const box = h('div', { class: 'hidden ab-form' });
  const open = async () => {
    const m = await run(() => api.call('orderMail', o.id));
    if (!m) return;
    const to = h('input', { value: m.to, placeholder: 'empfaenger@lieferant.de' });
    const cc = h('input', { value: m.cc, placeholder: 'optional, mehrere mit ; trennen' });
    const subject = h('input', { value: m.subject });
    const body = h('textarea', { rows: 10 }, m.body);
    const input = () => ({ to: to.value, cc: cc.value, subject: subject.value, body: body.value });
    box.replaceChildren(
      h('div', { class: 'form' }, field('An', to), field('Cc', cc), field('Betreff', subject)),
      field('Text', body),
      h('p', { class: 'muted small' }, `Anhang: ${m.attachmentName}`),
      h('div', { class: 'toolbar' }, h('div', { class: 'spacer' }),
        h('button', { class: 'secondary', onclick: () => box.classList.add('hidden') }, 'Abbrechen'),
        m.mode === 'smtp'
          ? h('button', { onclick: async () => { if (await run(() => api.call('sendOrderMail', o.id, input()), 'Bestellung gesendet')) go('order', o.id); } }, 'Jetzt senden')
          : h('button', { onclick: async () => { if (await run(() => api.openOrderMailDraft(o.id, input()), 'Entwurf im Mailprogramm geöffnet')) go('order', o.id); } }, 'Im Mailprogramm öffnen')));
    box.classList.remove('hidden');
  };
  return h('div', { class: 'card' },
    h('div', { class: 'toolbar' }, h('h2', { class: 'm0' }, 'Bestellung per E-Mail'), h('div', { class: 'spacer' }),
      h('button', { class: o.mailed_at ? 'secondary' : '', onclick: open }, o.mailed_at ? 'Erneut senden' : 'Per E-Mail senden')),
    status, box);
}

/** Auftragsbestätigung des Lieferanten: AB-Nummer, Datum, bestätigter Termin, Datei und Terminverschiebungen. */
export function confirmationBox(o: any) {
  if (o.status === 'draft' || o.status === 'cancelled') return null;
  const has = Boolean(o.confirmation_number || o.confirmation_date);
  const nr = h('input', { value: o.confirmation_number ?? '', placeholder: 'AB-Nummer des Lieferanten' });
  const date = h('input', { type: 'date', value: o.confirmation_date ?? today() });
  const confirmed = h('input', { type: 'date', value: o.confirmed_date ?? '' });
  const reason = h('input', { placeholder: 'z. B. Material fehlt beim Lieferanten' });
  const reasonField = field('Grund der Terminänderung', reason);
  const syncReason = () => reasonField.classList.toggle('hidden', !o.confirmed_date || confirmed.value === o.confirmed_date);
  confirmed.addEventListener('input', syncReason);
  syncReason();
  let file: string | null = null;
  const fileBox = h('span', { class: 'small' }, o.confirmation_file ? quoteLink(o.confirmation_file) : h('span', { class: 'muted' }, 'keine Datei'));
  const form = h('div', { class: has ? 'hidden ab-form' : '' },
    h('div', { class: 'form' }, field('AB-Nummer', nr), field('AB-Datum', date), field('Bestätigter Liefertermin', confirmed), reasonField),
    h('div', { class: 'toolbar mt' },
      h('button', { class: 'secondary', onclick: async () => {
        const f = await run(() => api.pickConfirmationFile());
        if (f) { file = f; fileBox.replaceChildren(quoteLink(f)); }
      } }, 'AB-Datei anhängen'), fileBox, h('div', { class: 'spacer' }),
      h('button', { onclick: async () => {
        const r = await run(() => api.call('recordConfirmation', o.id, { confirmation_number: nr.value, confirmation_date: date.value || null,
          confirmed_date: confirmed.value || null, confirmation_file: file, reason: reason.value }), has ? 'Auftragsbestätigung aktualisiert' : 'Auftragsbestätigung erfasst');
        if (r) go('order', o.id);
      } }, has ? 'Speichern' : 'AB erfassen')));
  const summary = has && h('div', { class: 'grid' },
    h('div', {}, h('div', { class: 'muted small' }, 'AB'), [o.confirmation_number, o.confirmation_date ? 'vom ' + deDate(o.confirmation_date) : ''].filter(Boolean).join(' ') || '–'),
    h('div', {}, h('div', { class: 'muted small' }, 'Bestätigter Liefertermin'), o.confirmed_date ? deDate(o.confirmed_date) : 'Termin folgt'),
    h('div', {}, h('div', { class: 'muted small' }, 'Datei'), o.confirmation_file ? quoteLink(o.confirmation_file) : '–'),
    h('div', {}, h('button', { class: 'secondary small-btn', onclick: () => form.classList.toggle('hidden') }, 'AB ändern / Termin verschieben')));
  return h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Auftragsbestätigung des Lieferanten'),
    !has && h('p', { class: 'muted small' }, 'Trage die AB ein, sobald sie da ist. Der bestätigte Termin ersetzt dann deinen Wunschtermin in der Terminübersicht.'),
    summary, form,
    o.date_changes.length > 0 && h('div', { class: 'mt' }, h('div', { class: 'muted small' }, `Terminverschiebungen (${o.date_changes.length})`),
      h('ul', { class: 'history small' }, o.date_changes.map((c: any) => h('li', {},
        `${deDate(c.changed_on)}: ${c.old_date ? deDate(c.old_date) : 'offen'} → ${c.new_date ? deDate(c.new_date) : 'offen'}${c.reason ? ' · ' + c.reason : ''}`)))));
}

export function orderReadonly(o: any, projects: any[]) {
  const projectSel = projectSelect(projects, o.project_id);
  projectSel.addEventListener('change', () => void run(() => api.call('setOrderProject', o.id, Number(projectSel.value) || null), 'Projekt zugeordnet'));
  const open = o.status === 'ordered' || o.status === 'partially_received';
  const receiptInputs = new Map<number, HTMLInputElement>();
  const lines = h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Pos.'), h('th', {}, 'Bezeichnung'), h('th', { class: 'num' }, 'Bestellt'),
      h('th', { class: 'num' }, 'Geliefert'), h('th', { class: 'num' }, 'EK netto'), h('th', { class: 'num' }, 'Gesamt'),
      open && h('th', {}, 'Jetzt eingegangen'))),
    h('tbody', {}, o.lines.map((l: any) => {
      const rest = Math.max(0, l.quantity - l.received_quantity);
      const inp = h('input', { type: 'number', min: '0', step: 'any', value: rest });
      receiptInputs.set(l.id, inp);
      return h('tr', {}, h('td', {}, l.position), h('td', {}, l.part_number ? h('span', { class: 'muted small' }, l.part_number + ' · ') : null, l.description,
        l.long_text ? h('div', { class: 'muted small pre' }, l.long_text) : null), h('td', { class: 'num' }, num(l.quantity)),
        h('td', { class: 'num' }, num(l.received_quantity)), h('td', { class: 'num' }, eur(l.unit_price_net)),
        h('td', { class: 'num' }, eur(l.quantity * l.unit_price_net)), open && h('td', {}, inp));
    })));

  const receiptBox = open ? (() => {
    const date = h('input', { type: 'date', value: today() });
    const note = h('input', { placeholder: 'Lieferschein-Nr. (optional)' });
    return h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Wareneingang buchen'),
      h('div', { class: 'form' }, field('Eingangsdatum', date), field('Lieferschein', note)),
      h('div', { class: 'toolbar mt' }, h('button', { onclick: async () => {
        const r = await run(() => api.call('receiveGoods', {
          order_id: o.id, receipt_date: date.value, delivery_note: note.value || null,
          lines: [...receiptInputs.entries()].map(([id, i]) => ({ order_line_id: id, quantity: Number(i.value || 0) })),
        }), 'Wareneingang gebucht, Bestand aktualisiert');
        if (r) go('order', o.id);
      } }, 'Wareneingang buchen')));
  })() : null;

  const invoiceBox = o.status !== 'cancelled' ? (() => {
    const nr = h('input', { placeholder: 'Rechnungsnummer des Lieferanten' });
    const date = h('input', { type: 'date', value: today() });
    const due = h('input', { type: 'date' });
    let filePath: string | null = null;
    const fileLabel = h('span', { class: 'muted small' }, 'keine Datei');
    return h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Lieferantenrechnung erfassen'),
      h('p', { class: 'muted small' }, `Beträge werden aus der Bestellung übernommen (${eur(o.totals.net)} netto) und als Beleg an SevDesk übertragen.`),
      h('div', { class: 'form' }, field('Rechnungsnummer', nr), field('Rechnungsdatum', date), field('Fällig am', due)),
      h('div', { class: 'toolbar mt' },
        h('button', { class: 'secondary', onclick: async () => { filePath = await api.pickInvoiceFile(); fileLabel.textContent = filePath ? filePath.split(/[\\/]/).pop()! : 'keine Datei'; } }, 'Rechnungs-PDF anhängen'),
        fileLabel, h('div', { class: 'spacer' }),
        h('button', { onclick: async () => {
          const r = await run(() => api.call('recordInvoice', { order_id: o.id, invoice_number: nr.value, invoice_date: date.value, due_date: due.value || null, file_path: filePath }),
            'Rechnung erfasst, Übertragung an SevDesk läuft');
          if (r) go('order', o.id);
        } }, 'Rechnung erfassen')));
  })() : null;

  return h('div', {},
    h('div', { class: 'toolbar' }, h('h1', { class: 'm0' }, `Bestellung ${o.number}`), badge(o.status), h('div', { class: 'spacer' }),
      h('button', { class: 'secondary', onclick: () => run(() => api.previewOrderPdf(o.id)) }, 'Vorschau'),
      h('button', { class: 'secondary', onclick: () => run(() => api.saveOrderPdf(o.id)) }, 'PDF speichern'),
      o.status === 'ordered' && h('button', { class: 'danger', onclick: async () => { if (await run(() => api.call('cancelOrder', o.id), 'Storniert')) go('order', o.id); } }, 'Stornieren'),
      h('button', { class: 'secondary', onclick: () => go('orders') }, 'Zurück')),
    h('div', { class: 'card grid' },
      h('div', {}, h('div', { class: 'muted small' }, 'Lieferant'), o.supplier.name, o.contact_person ? h('div', { class: 'small' }, `z. Hd. ${o.contact_person}`) : null),
      h('div', {}, h('div', { class: 'muted small' }, 'Projekt'), projectSel),
      h('div', {}, h('div', { class: 'muted small' }, 'Bestellt am'), deDate(o.order_date)),
      h('div', {}, h('div', { class: 'muted small' }, 'Liefertermin'), o.status === 'draft' ? (o.delivery_time || deDate(o.expected_date)) : deliveryCell({ ...o.delivery, delivery_time: o.delivery_time }),
        o.status !== 'draft' && o.delivery_time && o.delivery?.due_date && h('div', { class: 'muted small' }, `Angabe: ${o.delivery_time}`),
        o.delivery?.due_source && h('div', { class: 'muted small' }, DUE_SOURCE[o.delivery.due_source])),
      h('div', {}, h('div', { class: 'muted small' }, 'Summe'), `${eur(o.totals.net)} netto · ${eur(o.totals.gross)} brutto`),
      h('div', {}, h('div', { class: 'muted small' }, 'Angebot'),
        [o.quote_number, o.quote_date ? deDate(o.quote_date) : ''].filter(Boolean).join(' vom ') || '–', h('div', { class: 'small' }, quoteLink(o.quote_file)),
        o.status !== 'cancelled' && h('button', { class: 'secondary small-btn mt', onclick: async () => { if (await run(() => api.attachQuote(o.id), 'Angebot hinterlegt')) go('order', o.id); } },
          o.quote_file ? 'Angebot ersetzen' : 'Angebot hochladen')),
      [['Lieferanschrift', o.delivery_address], ['Versandart', o.shipping_method], ['Lieferbedingungen', o.delivery_terms], ['Zahlungsbedingungen', o.payment_terms]]
        .filter(([, v]) => v).map(([k, v]) => h('div', {}, h('div', { class: 'muted small' }, k), v))),
    mailBox(o),
    confirmationBox(o),
    lines,
    receiptBox,
    o.receipts.length > 0 && h('div', {}, h('h2', {}, 'Wareneingänge'),
      h('ul', {}, o.receipts.map((r: any) => h('li', {}, `${deDate(r.receipt_date)}${r.delivery_note ? ' · Lieferschein ' + r.delivery_note : ''}`)))),
    o.invoices.length > 0 && h('div', {}, h('h2', {}, 'Rechnungen'),
      h('ul', {}, o.invoices.map((i: any) => h('li', {}, `${i.invoice_number} vom ${deDate(i.invoice_date)} · ${eur(i.sum_gross)} `, badge(i.status), i.error ? h('span', { class: 'error small' }, ' ' + i.error) : null)))),
    invoiceBox);
}
