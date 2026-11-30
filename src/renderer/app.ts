// Oberfläche der Desktop-App. Bewusst ohne Framework: schnell, keine Abhängigkeiten.
// Alle Daten kommen über window.erp (siehe src/main/preload.ts) aus dem Hauptprozess.

interface ErpBridge {
  call<T = any>(method: string, ...args: unknown[]): Promise<T>;
  saveOrderPdf(orderId: number): Promise<string | null>;
  pickInvoiceFile(): Promise<string | null>;
  pickQuoteFile(): Promise<string | null>;
  attachQuote(orderId: number): Promise<any>;
  pickConfirmationFile(): Promise<string | null>;
  parseQuote(file: string): Promise<any>;
  previewDeliveryNotePdf(id: number): Promise<boolean>;
  saveDeliveryNotePdf(id: number): Promise<string | null>;
  openOrderMailDraft(orderId: number, input: { to: string; cc: string; subject: string; body: string }): Promise<string>;
  openDataFile(file: string): Promise<boolean>;
  pickOrderLogo(): Promise<string | null>;
  clearOrderLogo(): Promise<boolean>;
  previewOrderPdf(orderId: number | null): Promise<boolean>;
  openBackupDir(): Promise<string>;
  chooseBackupDir(): Promise<string | null>;
  restoreBackup(name: string | null): Promise<boolean>;
  saveDiagnostics(): Promise<string | null>;
  openLogDir(): Promise<string>;
  logError(info: { message: string; stack?: string; source?: string }): Promise<boolean>;
}
// Nicht "erp" nennen: contextBridge legt window.erp als globale Bindung an.
const api = (window as unknown as { erp: ErpBridge }).erp;

// Unerwartete Fehler der Oberfläche ins Log des Hauptprozesses schreiben (für Diagnosebericht und Support).
window.addEventListener('error', (e) => void api.logError({ message: e.message, stack: e.error?.stack, source: `${e.filename}:${e.lineno}` }).catch(() => {}));
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason as Error | undefined;
  void api.logError({ message: r?.message ?? String(e.reason), stack: r?.stack, source: 'promise' }).catch(() => {});
});

// ---------------------------------------------------------------------------
// Hilfsfunktionen
// ---------------------------------------------------------------------------

type Child = Node | string | number | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, any> = {},
  ...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') (el as HTMLInputElement).value = String(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const eur = (n: number) => (n ?? 0).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const num = (n: number) => (n ?? 0).toLocaleString('de-DE', { maximumFractionDigits: 3 });
const hrs = (n: number | null | undefined) => `${(n ?? 0).toLocaleString('de-DE', { maximumFractionDigits: 2 })} h`;
const deDate = (iso?: string | null) => (iso ? iso.slice(0, 10).split('-').reverse().join('.') : '–');
// Lokales Kalenderdatum (nicht UTC), passend zu isoToday() im Kern – sonst kurz nach Mitternacht „gestern“.
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const STATUS: Record<string, string> = {
  draft: 'Entwurf', ordered: 'Bestellt', partially_received: 'Teilweise geliefert', received: 'Geliefert',
  cancelled: 'Storniert', issued: 'Ausgestellt', open: 'Offen', pending: 'Wartet', unclear: 'Unklar – bitte prüfen', transferred: 'In SevDesk', failed: 'Fehler', done: 'Erledigt', discarded: 'Verworfen',
};
const badge = (s: string) => h('span', { class: `badge ${s}` }, STATUS[s] ?? s);
const DELIVERY: Record<string, string> = {
  overdue: 'Überfällig', unconfirmed: 'AB fehlt', due_soon: 'Bald fällig', no_date: 'Kein Termin', ok: 'Im Plan', closed: 'Abgeschlossen',
};
const DUE_SOURCE: Record<string, string> = { confirmed: 'bestätigt', requested: 'Wunschtermin', week: 'aus Lieferwoche' };
/** Termin mit Ampel, z. B. „12.01.2027 · Überfällig (3 Tage)“. */
function deliveryCell(d: { state: string; due_date: string | null; due_source: string | null; days_until: number | null; delivery_time?: string | null }) {
  const late = d.state === 'overdue' && d.days_until !== null ? ` (${-d.days_until} ${d.days_until === -1 ? 'Tag' : 'Tage'})` : '';
  // Ohne errechenbares Datum den Freitext zeigen (z. B. „2 Wochen nach Auftrag“).
  return h('span', { class: 'nowrap' }, d.due_date ? deDate(d.due_date) + ' ' : d.delivery_time ? d.delivery_time + ' ' : '',
    d.state !== 'closed' && h('span', { class: `badge ${d.state}`, title: d.due_source ? DUE_SOURCE[d.due_source] : '' }, DELIVERY[d.state] + late));
}
const deletedHint = (x: { deleted_in_sevdesk?: number }) => (x.deleted_in_sevdesk ? ' (in SevDesk gelöscht)' : '');

let toastTimer: number | undefined;
function toast(msg: string, isError = false) {
  const t = document.getElementById('toast')!;
  t.textContent = msg;
  t.className = `toast${isError ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.add('hidden'), isError ? 7000 : 3500);
}

/** Führt eine Aktion aus und zeigt Fehler verständlich an. */
async function run<T>(fn: () => Promise<T>, success?: string): Promise<T | undefined> {
  try {
    const r = await fn();
    if (success) toast(success);
    return r;
  } catch (e) {
    toast(String((e as Error).message).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), true);
    return undefined;
  }
}

function field(label: string, input: HTMLElement) {
  return h('label', {}, label, input);
}

/** Feld über die volle Breite eines Formularrasters. */
function wide<T extends HTMLElement>(el: T): T {
  el.classList.add('wide');
  return el;
}

function readForm(root: HTMLElement): Record<string, string> {
  const out: Record<string, string> = {};
  root.querySelectorAll<HTMLInputElement>('[name]').forEach((el) => (out[el.name] = el.value));
  return out;
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

type View = (params?: any) => Promise<HTMLElement>;
const views: Record<string, { label: string; render: View }> = {
  dashboard: { label: 'Übersicht', render: dashboardView },
  projects: { label: 'Projekte', render: projectsView },
  orders: { label: 'Bestellungen', render: ordersView },
  deliveries: { label: 'Liefertermine', render: deliveriesView },
  deliverynotes: { label: 'Lieferscheine', render: deliveryNotesView },
  timesheet: { label: 'Zeiterfassung', render: timesheetView },
  invoices: { label: 'Lieferantenrechnungen', render: invoicesView },
  articles: { label: 'Artikel & Lager', render: articlesView },
  contacts: { label: 'Kontakte', render: contactsView },
  sync: { label: 'Synchronisation', render: syncView },
  settings: { label: 'Einstellungen', render: settingsView },
};
let current = 'dashboard';

async function go(view: string, params?: any) {
  current = view;
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('active', (a as HTMLElement).dataset.view === view));
  const main = document.getElementById('main')!;
  const content = await run(() =>
    view === 'order' ? orderDetailView(params) : view === 'project' ? projectDetailView(params)
      : view === 'deliverynote' ? deliveryNoteView(params) : views[view].render(params));
  if (content) main.replaceChildren(content);
}

function buildNav() {
  const nav = document.getElementById('nav')!;
  for (const [key, v] of Object.entries(views)) {
    nav.append(h('a', { 'data-view': key, onclick: () => go(key) }, v.label));
  }
}

async function refreshFooter() {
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

// ---------------------------------------------------------------------------
// Übersicht
// ---------------------------------------------------------------------------

async function dashboardView() {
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
    !settings.hasToken && h('div', { class: 'card' },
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

// ---------------------------------------------------------------------------
// Projekte (Kundenaufträge mit Nachkalkulation)
// ---------------------------------------------------------------------------

/** Vor dem Öffnen einer neuen Bestellung gewähltes Projekt („Bestellung für dieses Projekt“). */
let pendingProjectId: number | null = null;
// Zuletzt aus SevDesk geladene Kundenbelege – überlebt das Neuzeichnen der Projektseite.
let loadedProjectDocs: { projectId: number; docs: any[] } | null = null;

function projectSelect(projects: any[], selected: number | null) {
  return h('select', { name: 'project_id' }, h('option', { value: '' }, '– kein Projekt –'),
    projects.filter((p) => p.status === 'open' || p.id === selected)
      .map((p) => h('option', { value: p.id, selected: p.id === selected }, `${p.number} · ${p.name}`)));
}

const pct = (v: number | null) => (v === null || v === undefined ? '–' : `${v.toLocaleString('de-DE', { maximumFractionDigits: 1 })} %`);
const marginClass = (v: number) => (v < 0 ? 'neg' : 'pos');

function projectsTable(list: any[]) {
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

async function projectsView() {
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

async function projectDetailView(id: number | null) {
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
      h('div', { class: 'toolbar mt' }, h('button', { class: 'secondary', onclick: () => { pendingProjectId = p.id; go('order', null); } }, '+ Bestellung für dieses Projekt')),
      p.supplierInvoices.length > 0 && h('div', {}, h('h3', {}, 'Lieferantenrechnungen'),
        h('ul', {}, p.supplierInvoices.map((i: any) => h('li', {}, `${i.supplier_name} · ${i.invoice_number} vom ${deDate(i.invoice_date)}${i.order_number ? ' · zu ' + i.order_number : ''} · ${eur(i.sum_net)} netto`))))),
    await projectHoursCard(p),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Lieferscheine an den Kunden'),
      p.deliveryNotes.length ? deliveryNotesTable(p.deliveryNotes, false) : h('p', { class: 'muted small' }, 'Noch keine Lieferscheine.'),
      h('div', { class: 'toolbar mt' }, h('button', { class: 'secondary', disabled: !p.customer_contact_id,
        onclick: () => { pendingDelivery = { projectId: p.id, customerId: p.customer_contact_id }; go('deliverynote', null); } }, '+ Lieferschein für dieses Projekt'),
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
async function projectHoursCard(p: any) {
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
  const emp = h('select', {}, employees.map((e) => h('option', { value: e.id, selected: e.id === lastEmployeeId }, e.name)));
  const date = h('input', { type: 'date', value: today() });
  const hours = h('input', { type: 'number', min: '0', step: '0.25', placeholder: 'z. B. 7,5', class: 'w70' });
  const activity = h('input', { list: listId, placeholder: 'Tätigkeit' });
  const note = h('input', { placeholder: 'Notiz (optional)' });
  const book = async () => {
    const r = await run(() => api.call('addTimeEntry', { project_id: p.id, employee_id: Number(emp.value), work_date: date.value,
      hours: Number(hours.value), activity: activity.value, note: note.value }), 'Stunden gebucht');
    if (r) { lastEmployeeId = Number(emp.value); go('project', p.id); }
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

// ---------------------------------------------------------------------------
// Zeiterfassung (Wochenzettel je Mitarbeiter)
// ---------------------------------------------------------------------------

let lastEmployeeId: number | null = null;
let timesheetDate: string | null = null;

const WEEKDAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
const shiftDate = (iso: string, days: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
/** ISO-Kalenderwoche für die Überschrift. */
const isoWeek = (iso: string) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7));
  const jan4 = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  return { week: 1 + Math.round(((d.getTime() - jan4.getTime()) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7), year: d.getUTCFullYear() };
};

async function timesheetView() {
  const [employees, projects, activities] = await Promise.all([
    api.call<any[]>('listEmployees'),
    api.call<any[]>('listProjects', { status: 'open' }),
    api.call<string[]>('timeActivities'),
  ]);
  const page = h('div', {}, h('h1', {}, 'Zeiterfassung'));
  // Auch inaktive Mitarbeiter bleiben wählbar, damit alte Wochen und Exporte erreichbar sind; buchen nur aktive.
  if (!employees.length) {
    page.append(h('div', { class: 'card' }, 'Lege zuerst Mitarbeiter mit internem Stundensatz unter ',
      h('a', { href: '#', onclick: (e: Event) => (e.preventDefault(), go('settings')) }, 'Einstellungen › Mitarbeiter'), ' an.'));
    return page;
  }
  if (!employees.some((e) => e.id === lastEmployeeId)) lastEmployeeId = (employees.find((e) => e.active) ?? employees[0]).id;
  timesheetDate ??= today();
  const isActive = () => !!employees.find((e) => e.id === lastEmployeeId)?.active;
  const empLabel = (e: any) => `${e.name}${e.active ? '' : ' (inaktiv)'}`;

  const emp = h('select', {}, employees.map((e) => h('option', { value: e.id, selected: e.id === lastEmployeeId }, empLabel(e))));
  const dateInput = h('input', { type: 'date', value: timesheetDate });
  const title = h('h2', { class: 'm0' });
  const sheetBox = h('div', {});
  const extraRows: { project_id: number; activity: string }[] = [];
  const listId = 'ts-activities';

  const render = async (sheet?: any) => {
    const w = sheet ?? (await run(() => api.call('weekSheet', lastEmployeeId, timesheetDate)));
    if (!w) return;
    const { week, year } = isoWeek(w.days[0]);
    title.textContent = `KW ${week} ${year} · ${deDate(w.days[0])} – ${deDate(w.days[6])}`;
    const rows = [...w.rows];
    for (const x of extraRows) {
      if (!rows.some((r) => r.project_id === x.project_id && r.activity === x.activity)) {
        const p = projects.find((pp) => pp.id === x.project_id);
        rows.push({ project_id: x.project_id, project_number: p?.number, project_name: p?.name, project_status: 'open', activity: x.activity,
          hours: Array(7).fill(0), notes: Array(7).fill(null) });
      }
    }
    // Nach dem Speichern nur Werte und Summen aktualisieren – kein Neuzeichnen, damit Fokus und Eingaben
    // in anderen Zellen (Tab-Taste) erhalten bleiben.
    const rowSums = new Map<string, HTMLElement>();
    const dayTotalCells = w.days.map((_: string, i: number) => h('th', { class: `num ${i >= 5 ? 'weekend' : ''}` }, w.dayTotals[i] ? hrs(w.dayTotals[i]) : ''));
    const totalCell = h('th', { class: 'num' }, hrs(w.total));
    const rowKey = (r: any) => `${r.project_id}|${r.activity}`;
    const applyTotals = (next: any) => {
      next.dayTotals.forEach((t: number, i: number) => (dayTotalCells[i].textContent = t ? hrs(t) : ''));
      totalCell.textContent = hrs(next.total);
      for (const [key, el] of rowSums) {
        const nr = next.rows.find((x: any) => rowKey(x) === key);
        el.textContent = hrs(nr ? nr.hours.reduce((a: number, b: number) => a + b, 0) : 0);
      }
    };
    const editable = isActive();
    const cell = (r: any, i: number) => {
      let saved = r.hours[i] || 0;
      const inp = h('input', { type: 'number', min: '0', max: '24', step: '0.25', class: 'cell', value: saved || '',
        disabled: r.project_status !== 'open' || !editable, title: r.notes[i] ?? '' });
      inp.addEventListener('change', async () => {
        const wanted = Number(inp.value || 0);
        const next = await run(() => api.call('setWeekCell', { employee_id: lastEmployeeId, project_id: r.project_id, activity: r.activity,
          work_date: w.days[i], hours: wanted }));
        if (!next) { inp.value = saved ? String(saved) : ''; return; }
        const nr = next.rows.find((x: any) => rowKey(x) === rowKey(r));
        saved = nr ? nr.hours[i] : 0;
        // Nur zurückschreiben, wenn der Nutzer nicht schon weitergetippt hat.
        if (Number(inp.value || 0) === wanted) inp.value = saved ? String(saved) : '';
        applyTotals(next);
      });
      return h('td', { class: `num ${i >= 5 ? 'weekend' : ''}` }, inp, r.notes[i] && h('span', { class: 'note-dot', title: r.notes[i] }, '•'));
    };
    const sumCell = (r: any) => {
      const el = h('strong', {}, hrs(r.hours.reduce((a: number, b: number) => a + b, 0)));
      rowSums.set(rowKey(r), el);
      return h('td', { class: 'num' }, el);
    };
    sheetBox.replaceChildren(h('div', { class: 'scroll-x' }, h('table', { class: 'timesheet' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Projekt'), h('th', {}, 'Tätigkeit'),
        w.days.map((d: string, i: number) => h('th', { class: `num ${i >= 5 ? 'weekend' : ''}` }, `${WEEKDAYS[i]} ${deDate(d).slice(0, 6)}`)),
        h('th', { class: 'num' }, 'Summe'))),
      h('tbody', {}, rows.length ? rows.map((r) => h('tr', {},
        h('td', {}, h('a', { href: '#', onclick: (e: Event) => (e.preventDefault(), go('project', r.project_id)) }, r.project_number),
          h('div', { class: 'muted small' }, r.project_name, r.project_status !== 'open' ? ' (abgeschlossen)' : '')),
        h('td', {}, r.activity || '–'),
        r.hours.map((_: number, i: number) => cell(r, i)),
        sumCell(r)))
        : h('tr', {}, h('td', { colspan: 10, class: 'muted' }, 'Noch keine Stunden in dieser Woche. Füge unten eine Zeile hinzu.'))),
      h('tfoot', {}, h('tr', {}, h('th', {}, 'Summe'), h('th', {}), dayTotalCells, totalCell))))
      , ...(editable ? [] : [h('p', { class: 'muted small mt' }, 'Mitarbeiter ist inaktiv – Stunden nur ansehen und exportieren.')]));
    addRow.hidden = !editable;
  };

  const setDate = (d: string) => { timesheetDate = d; dateInput.value = d; render(); };
  emp.addEventListener('change', () => { lastEmployeeId = Number(emp.value); extraRows.length = 0; render(); });
  dateInput.addEventListener('change', () => dateInput.value && setDate(dateInput.value));

  const newProject = h('select', {}, h('option', { value: '' }, '– Projekt wählen –'),
    projects.map((p) => h('option', { value: p.id }, `${p.number} · ${p.name}`)));
  const newActivity = h('input', { list: listId, placeholder: 'Tätigkeit (optional)' });
  const addRow = h('div', { class: 'toolbar mt inline-form' }, newProject, newActivity, h('datalist', { id: listId }, activities.map((a) => h('option', { value: a }))),
    h('button', { class: 'secondary', onclick: () => {
      if (!newProject.value) return toast('Bitte ein Projekt wählen', true);
      extraRows.push({ project_id: Number(newProject.value), activity: newActivity.value.trim() });
      newActivity.value = '';
      render();
    } }, '+ Zeile'));

  // Export als CSV (z. B. für Lohnabrechnung oder Kundennachweis)
  const first = `${today().slice(0, 8)}01`;
  const from = h('input', { type: 'date', value: first });
  const to = h('input', { type: 'date', value: today() });
  const who = h('select', {}, h('option', { value: '' }, 'alle Mitarbeiter'), employees.map((e) => h('option', { value: e.id }, empLabel(e))));
  const exportCsv = async () => {
    const list = await run(() => api.call<any[]>('listTimeEntries', { from: from.value, to: to.value, employee_id: Number(who.value) || undefined }));
    if (!list) return;
    if (!list.length) return toast('Keine Buchungen im Zeitraum');
    const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const dec = (n: number) => String(n).replace('.', ',');
    const lines = [['Datum', 'Mitarbeiter', 'Projekt', 'Projektname', 'Tätigkeit', 'Stunden', 'Satz', 'Kosten', 'Notiz'].join(';'),
      ...[...list].reverse().map((e) => [deDate(e.work_date), q(e.employee_name), e.project_number, q(e.project_name), q(e.activity),
        dec(e.hours), dec(e.hourly_cost), dec(e.cost), q(e.note)].join(';'))];
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = h('a', { href: URL.createObjectURL(blob), download: `Stunden_${from.value}_${to.value}.csv` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  };

  page.append(
    h('div', { class: 'toolbar inline-form' }, emp,
      h('button', { class: 'secondary', onclick: () => setDate(shiftDate(timesheetDate!, -7)) }, '◀'),
      dateInput,
      h('button', { class: 'secondary', onclick: () => setDate(shiftDate(timesheetDate!, 7)) }, '▶'),
      h('button', { class: 'secondary', onclick: () => setDate(today()) }, 'Diese Woche')),
    h('div', { class: 'card' }, title, h('p', { class: 'muted small' }, 'Stunden je Projekt und Tätigkeit eintragen – gespeichert wird beim Verlassen des Feldes. 0 oder leer löscht.'),
      sheetBox, addRow),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Stundenliste exportieren'),
      h('div', { class: 'toolbar inline-form' }, from, to, who, h('button', { class: 'secondary', onclick: exportCsv }, 'Als CSV (Excel) speichern'))));
  await render();
  return page;
}

// ---------------------------------------------------------------------------
// Bestellungen
// ---------------------------------------------------------------------------

function ordersTable(orders: any[]) {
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

async function ordersView() {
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
let pendingQuoteFile: string | null = null;

const fileName = (p: string) => p.split(/[\\/]/).pop()!.replace(/^\d+_/, '');

function quoteLink(file: string | null) {
  return file
    ? h('a', { href: '#', onclick: (e: Event) => { e.preventDefault(); void run(() => api.openDataFile(file)); } }, fileName(file))
    : h('span', { class: 'muted small' }, 'kein Angebot hinterlegt');
}

async function orderDetailView(id: number | null) {
  const [suppliers, articles, projects] = await Promise.all([
    api.call<any[]>('listSuppliers'), api.call<any[]>('listArticles'), api.call<any[]>('listProjects'),
  ]);
  // In SevDesk Gelöschtes nur zeigen, wenn es schon in dieser Bestellung steht.
  const order = id ? await api.call('getOrder', id) : null;
  if (!order || order.status === 'draft') return orderEditor(order, suppliers, articles, projects);
  return orderReadonly(order, projects);
}

function orderEditor(order: any | null, suppliers: any[], articles: any[], projects: any[]) {
  if (!order && !suppliers.some((s) => !s.deleted_in_sevdesk)) {
    return h('div', {}, h('h1', {}, 'Neue Bestellung'),
      h('p', {}, 'Es gibt noch keine Lieferanten. Synchronisiere mit SevDesk oder lege einen Lieferanten an.'),
      h('button', { onclick: () => go('contacts', { category: '2' }) }, 'Lieferant anlegen'));
  }
  const project = projectSelect(projects, order?.project_id ?? pendingProjectId);
  pendingProjectId = null;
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
    const q = await run(() => api.parseQuote(quoteFile!));
    if (!q) return;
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
function mailBox(o: any) {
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
function confirmationBox(o: any) {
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

function orderReadonly(o: any, projects: any[]) {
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

// ---------------------------------------------------------------------------
// Lieferscheine an Kunden
// ---------------------------------------------------------------------------

/** Vorbelegung für einen neuen Lieferschein („Lieferschein für dieses Projekt“). */
let pendingDelivery: { projectId: number; customerId: number } | null = null;

function deliveryNotesTable(notes: any[], withProject = true) {
  return h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Nummer'), h('th', {}, 'Datum'), h('th', {}, 'Kunde'), withProject && h('th', {}, 'Projekt'),
      h('th', {}, 'Zu AB'), h('th', {}, 'Status'), h('th', { class: 'num' }, 'Positionen'))),
    h('tbody', {}, notes.map((n) => h('tr', { class: 'clickable', onclick: () => go('deliverynote', n.id) },
      h('td', { class: 'nowrap' }, n.number), h('td', {}, deDate(n.note_date)), h('td', {}, n.customer_name),
      withProject && h('td', { class: 'muted small' }, n.project_number ?? ''), h('td', {}, n.source_order_number ?? ''),
      h('td', {}, badge(n.status)), h('td', { class: 'num' }, n.line_count)))));
}

async function deliveryNotesView() {
  const notes = await api.call<any[]>('listDeliveryNotes');
  return h('div', {},
    h('h1', {}, 'Lieferscheine'),
    h('p', { class: 'muted small' }, 'Lieferscheine an deine Kunden – aus einer Auftragsbestätigung in SevDesk (mit Teillieferungen) oder frei. Lagerartikel werden beim Ausstellen ausgebucht. Rechnungen schreibst du weiter in SevDesk.'),
    h('div', { class: 'toolbar' }, h('button', { onclick: () => go('deliverynote', null) }, '+ Neuer Lieferschein')),
    notes.length ? deliveryNotesTable(notes) : h('p', { class: 'muted' }, 'Noch keine Lieferscheine.'));
}

async function deliveryNoteView(id: number | null) {
  const [contacts, articles, projects] = await Promise.all([
    api.call<any[]>('listContacts'), api.call<any[]>('listArticles'), api.call<any[]>('listProjects'),
  ]);
  const note = id ? await api.call('getDeliveryNote', id) : null;
  if (note && note.status !== 'draft') return deliveryNoteReadonly(note);
  const preset = note ? null : pendingDelivery;
  pendingDelivery = null;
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

function deliveryNoteReadonly(n: any) {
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

// ---------------------------------------------------------------------------
// Liefertermine
// ---------------------------------------------------------------------------

async function deliveriesView() {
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

// ---------------------------------------------------------------------------
// Lieferantenrechnungen
// ---------------------------------------------------------------------------

async function invoicesView() {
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

// ---------------------------------------------------------------------------
// Artikel & Lager
// ---------------------------------------------------------------------------

async function articlesView() {
  const articles = (await api.call<any[]>('listArticles')).filter((a) => !a.deleted_in_sevdesk);
  const form = h('div', { class: 'card form' },
    field('Bezeichnung', h('input', { name: 'name' })), field('Artikelnummer', h('input', { name: 'part_number' })),
    field('EK netto', h('input', { name: 'purchase_price', type: 'number', step: '0.01' })),
    field('VK netto', h('input', { name: 'sale_price_net', type: 'number', step: '0.01' })),
    field('USt. %', h('input', { name: 'tax_rate', type: 'number', value: 19 })),
    field('Mindestbestand', h('input', { name: 'min_stock', type: 'number', step: 'any' })));
  const saveBtn = h('button', { onclick: async () => {
    const f = readForm(form);
    const r = await run(() => api.call('createArticle', { name: f.name, part_number: f.part_number || null,
      purchase_price: Number(f.purchase_price || 0), sale_price_net: f.sale_price_net ? Number(f.sale_price_net) : null,
      tax_rate: Number(f.tax_rate || 19), min_stock: f.min_stock ? Number(f.min_stock) : null }), 'Artikel angelegt, wird in SevDesk angelegt');
    if (r) go('articles');
  } }, 'Artikel speichern');
  const newBox = h('div', { class: 'hidden' }, form, h('div', { class: 'toolbar' }, saveBtn));
  return h('div', {},
    h('h1', {}, 'Artikel & Lager'),
    h('div', { class: 'toolbar' }, h('button', { class: 'secondary', onclick: () => newBox.classList.toggle('hidden') }, '+ Neuer Artikel')),
    newBox,
    articles.length ? stockTable(articles.filter((a) => a.is_stock_item))
      : h('p', { class: 'muted' }, 'Noch keine Artikel. Synchronisiere mit SevDesk oder lege einen an.'),
    otherArticlesTable(articles.filter((a) => !a.is_stock_item)));
}

/** Schalter „Lagerartikel“: rein lokal, ändert nichts in SevDesk. */
function stockItemToggle(a: any) {
  const cb = h('input', { type: 'checkbox', checked: !!a.is_stock_item, title: 'Im Lager führen' });
  cb.addEventListener('change', async () => {
    const ok = await run(() => api.call('updateArticle', a.id, { is_stock_item: cb.checked }),
      cb.checked ? `„${a.name}“ ist jetzt Lagerartikel` : `„${a.name}“ ist kein Lagerartikel mehr`);
    if (ok) go('articles');
    else cb.checked = !cb.checked;
  });
  return cb;
}

function stockTable(articles: any[]) {
  if (!articles.length) return h('p', { class: 'muted' }, 'Keine Lagerartikel. Setze unten bei einem Artikel den Haken „Lager“.');
  return h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Lager'), h('th', {}, 'Nr.'), h('th', {}, 'Bezeichnung'), h('th', { class: 'num' }, 'EK netto'), h('th', { class: 'num' }, 'Bestand'),
      h('th', {}, 'Mindestbestand'), h('th', {}, 'Korrektur'), h('th', {}, 'SevDesk'))),
    h('tbody', {}, articles.map((a) => {
      const min = h('input', { type: 'number', step: 'any', value: a.min_stock ?? '', class: 'w90' });
      min.addEventListener('change', () => run(() => api.call('updateArticle', a.id, { min_stock: min.value === '' ? null : Number(min.value) }), 'Mindestbestand gespeichert'));
      const delta = h('input', { type: 'number', step: 'any', placeholder: '±', class: 'w70' });
      const reason = h('input', { placeholder: 'Grund', class: 'w110' });
      return h('tr', {}, h('td', {}, stockItemToggle(a)), h('td', {}, a.part_number ?? ''), h('td', {}, a.name), h('td', { class: 'num' }, eur(a.purchase_price)),
        h('td', { class: 'num' }, a.stock_enabled ? num(a.stock) : h('span', { class: 'muted' }, 'kein Lager')), h('td', {}, min),
        h('td', {}, delta, ' ', reason, ' ', h('button', { class: 'secondary small-btn', onclick: async () => {
          const d = Number(delta.value);
          if (!d) return;
          if (await run(() => api.call('adjustStock', a.id, d, reason.value || 'Korrektur'), 'Bestand korrigiert') !== undefined) go('articles');
        } }, 'Buchen')),
        h('td', {}, a.sevdesk_id ? h('span', { class: 'badge done' }, 'verbunden') : badge('pending')));
    })));
}

function otherArticlesTable(articles: any[]) {
  if (!articles.length) return null;
  return h('div', {},
    h('h2', {}, 'Keine Lagerartikel'),
    h('p', { class: 'muted' }, 'Zum Beispiel Dienstleistungen. Sie bleiben mit SevDesk verbunden, erscheinen aber nicht im Lager und nicht bei Bestellungen.'),
    h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Lager'), h('th', {}, 'Nr.'), h('th', {}, 'Bezeichnung'), h('th', { class: 'num' }, 'VK netto'), h('th', {}, 'SevDesk'))),
      h('tbody', {}, articles.map((a) => h('tr', {}, h('td', {}, stockItemToggle(a)), h('td', {}, a.part_number ?? ''), h('td', {}, a.name),
        h('td', { class: 'num' }, a.sale_price_net == null ? '' : eur(a.sale_price_net)),
        h('td', {}, a.sevdesk_id ? h('span', { class: 'badge done' }, 'verbunden') : badge('pending')))))));
}

// ---------------------------------------------------------------------------
// Kontakte (alle Kategorien; SevDesk ist führend)
// ---------------------------------------------------------------------------

async function contactsView(params?: { category?: string }) {
  const [list, categories, countries] = await Promise.all([
    api.call<any[]>('listContacts'), api.call<any[]>('contactCategories'), api.call<any[]>('countries'),
  ]);
  // Reiter: alle Kategorien aus SevDesk, auch wenn es noch keinen Kontakt darin gibt.
  let active = params?.category ?? '';
  const tabs = h('div', { class: 'tabs' });
  const search = h('input', { type: 'search', placeholder: 'Name, Kundennr., Ort, E-Mail', class: 'w220' });
  const tbody = h('tbody', {});
  const count = h('span', { class: 'muted' });
  const newBox = h('div', { class: 'hidden' });

  const render = () => {
    tabs.replaceChildren(...[{ id: '', name: 'Alle' }, ...categories].map((c) => {
      const n = c.id ? list.filter((x) => x.category_id === c.id).length : list.length;
      return h('button', { class: c.id === active ? 'tab active' : 'tab', onclick: () => { active = c.id; newBox.classList.add('hidden'); render(); } },
        `${c.name} (${n})`);
    }));
    const q = search.value.trim().toLowerCase();
    const rows = list.filter((c) => (!active || c.category_id === active) &&
      (!q || [c.name, c.customer_number, c.city, c.email].some((v) => (v ?? '').toLowerCase().includes(q))));
    tbody.replaceChildren(...rows.map((c) => h('tr', {},
      h('td', {}, c.customer_number ?? ''),
      h('td', {}, h('div', {}, c.name, c.sevdesk_id ? '' : h('span', {}, ' ', badge('pending'))), h('div', { class: 'muted' },
        c.is_person ? (c.parent_name ? `Ansprechpartner bei ${c.parent_name}` : 'Person') : 'Organisation')),
      h('td', {}, c.category_name ?? ''),
      h('td', {}, [c.street, [c.zip, c.city].filter(Boolean).join(' '), c.country].filter(Boolean).join(', ')),
      h('td', {}, [c.email, c.phone, c.mobile, c.website].filter(Boolean).map((v) => h('div', {}, v))),
      h('td', {}, [c.vat_number ? `USt-IdNr. ${c.vat_number}` : '', c.tax_number ? `St.-Nr. ${c.tax_number}` : '']
        .filter(Boolean).map((v) => h('div', {}, v))))));
    count.textContent = `${rows.length} von ${list.length} Kontakten`;
  };
  search.addEventListener('input', render);

  const openNew = () => {
    const kind = h('select', { name: 'kind' }, h('option', { value: 'org' }, 'Firma / Organisation'), h('option', { value: 'person' }, 'Person'));
    const orgFields = h('div', { class: 'form-row' }, field('Firmenname', h('input', { name: 'name' })));
    const personFields = h('div', { class: 'form-row hidden' },
      field('Vorname', h('input', { name: 'surename' })), field('Nachname', h('input', { name: 'familyname' })));
    kind.addEventListener('change', () => {
      orgFields.classList.toggle('hidden', kind.value === 'person');
      personFields.classList.toggle('hidden', kind.value !== 'person');
    });
    const category = h('select', { name: 'categoryId' }, categories.map((c) => h('option', { value: c.id, selected: c.id === (active || '3') }, c.name)));
    const country = h('select', { name: 'countryId' }, [...countries].sort((a, b) => a.name.localeCompare(b.name, 'de'))
      .map((c) => h('option', { value: c.id, selected: c.id === '1' }, c.name)));
    const form = h('div', { class: 'card form' },
      field('Art', kind), field('Kategorie', category), orgFields, personFields,
      field('Straße', h('input', { name: 'street' })), field('PLZ', h('input', { name: 'zip' })), field('Ort', h('input', { name: 'city' })),
      field('Land', country), field('E-Mail', h('input', { name: 'email', type: 'email' })), field('Telefon', h('input', { name: 'phone' })),
      field('Mobil', h('input', { name: 'mobile' })), field('Webseite', h('input', { name: 'website' })), field('USt-IdNr.', h('input', { name: 'vatNumber' })));
    const save = h('button', { onclick: async () => {
      const f = readForm(form);
      const input = { ...f, name: f.kind === 'org' ? f.name : '', surename: f.kind === 'person' ? f.surename : '',
        familyname: f.kind === 'person' ? f.familyname : '' };
      save.setAttribute('disabled', '');
      const r = await run(() => api.call('createContact', input), 'Kontakt angelegt, wird an SevDesk übertragen');
      save.removeAttribute('disabled');
      if (r) go('contacts', { category: f.categoryId });
    } }, 'Anlegen');
    newBox.replaceChildren(form, h('div', { class: 'toolbar' }, save,
      h('button', { class: 'secondary', onclick: () => newBox.classList.add('hidden') }, 'Abbrechen')));
    newBox.classList.remove('hidden');
  };

  render();
  return h('div', {},
    h('h1', {}, 'Kontakte'),
    h('p', { class: 'muted' }, 'Alle Kontakte aus SevDesk. Neue Kontakte werden sofort an SevDesk übertragen (ohne Verbindung beim nächsten Sync). Bearbeitet werden sie in SevDesk; die App übernimmt Änderungen beim nächsten Sync.'),
    tabs,
    h('div', { class: 'toolbar' }, h('button', { onclick: openNew }, '+ Neuer Kontakt'), ' ', search, ' ', count),
    newBox,
    h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Kundennr.'), h('th', {}, 'Name'), h('th', {}, 'Kategorie'), h('th', {}, 'Adresse'),
      h('th', {}, 'Kontakt'), h('th', {}, 'Steuer'))), tbody));
}

// ---------------------------------------------------------------------------
// Synchronisation
// ---------------------------------------------------------------------------

const OUTBOX_LABEL: Record<string, string> = {
  create_supplier: 'Lieferant anlegen', create_contact: 'Kontakt anlegen', create_article: 'Artikel anlegen', stock_delta: 'Bestand ändern', supplier_invoice: 'Beleg übertragen',
};

async function syncView() {
  const [status, outbox, events] = await Promise.all([api.call('syncStatus'), api.call<any[]>('outbox'), api.call<any[]>('recentEvents')]);
  return h('div', {},
    h('h1', {}, 'Synchronisation'),
    status.heldSince && h('div', { class: 'notice warn' },
      h('strong', {}, 'Übertragung zu SevDesk angehalten. '),
      `Seit ${new Date(status.heldSince.replace(' ', 'T') + 'Z').toLocaleString('de-DE')} ist eine Sicherung eingespielt. `,
      `${status.heldEntries} offene Vorgänge stammen aus der Sicherung und wurden eventuell schon übertragen – vor allem Bestandsänderungen würden sonst doppelt gebucht. `,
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

// ---------------------------------------------------------------------------
// Einstellungen
// ---------------------------------------------------------------------------

/** Mitarbeiter mit internem Stundensatz (Lohn + Nebenkosten), Grundlage für die Projektkosten. */
async function employeesCard(s: any) {
  const list = await api.call<any[]>('listEmployees');
  const row = (e: any) => {
    const name = h('input', { value: e?.name ?? '', placeholder: 'Name' });
    const cost = h('input', { type: 'number', min: '0', step: '0.01', value: e?.hourly_cost ?? '', placeholder: '€ je Stunde', class: 'w120' });
    const active = h('input', { type: 'checkbox', checked: e ? !!e.active : true, title: 'aktiv' });
    return h('tr', {}, h('td', {}, name), h('td', {}, cost), h('td', {}, active),
      h('td', { class: 'nowrap' },
        h('button', { class: 'secondary small-btn', onclick: async () => {
          if (await run(() => api.call('saveEmployee', { id: e?.id ?? null, name: name.value, hourly_cost: Number(cost.value), active: active.checked }), 'Mitarbeiter gespeichert')) go('settings');
        } }, e ? 'Speichern' : 'Anlegen'),
        e && h('button', { class: 'danger small-btn', onclick: async () => {
          const r = await run(() => api.call('deleteEmployee', e.id));
          if (r) { toast(r === 'deleted' ? 'Mitarbeiter gelöscht' : 'Mitarbeiter hat Buchungen und wurde deaktiviert'); go('settings'); }
        } }, '✕')));
  };
  const rate = h('input', { type: 'number', min: '0', step: '0.01', value: s.default_hourly_cost ?? '', placeholder: 'z. B. 55', class: 'w120' });
  return h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Mitarbeiter & Stundensätze'),
    h('p', { class: 'muted small' }, 'Der Stundensatz ist euer interner Kostensatz (Lohn inkl. Nebenkosten und Gemeinkosten-Anteil), nicht der Verkaufspreis. Jede Buchung merkt sich den Satz zum Buchungszeitpunkt.'),
    h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Kostensatz je Stunde'), h('th', {}, 'Aktiv'), h('th', {}))),
      h('tbody', {}, list.map(row), row(null))),
    h('div', { class: 'toolbar mt' }, h('span', {}, 'Standardsatz für Plan-Stunden:'), rate,
      h('button', { class: 'secondary', onclick: () => run(() => api.call('saveSettings', { default_hourly_cost: rate.value }), 'Standardsatz gespeichert') }, 'Übernehmen')));
}

const REASON: Record<string, string> = { taeglich: 'täglich', manuell: 'manuell', 'vor-update': 'vor Update', 'vor-wiederherstellung': 'vor Wiederherstellung' };

/** Datensicherung, Diagnosebericht und Programminfo. */
async function maintenanceCard() {
  const [info, b] = await Promise.all([
    api.call<{ version: string; debug: boolean; dataDir: string }>('appInfo'),
    api.call<{ dir: string; custom: boolean; backups: { name: string; created: string; reason: string; size: number }[] }>('backups'),
  ]);
  const size = (n: number) => `${(n / 1024 / 1024).toLocaleString('de-DE', { maximumFractionDigits: 1 })} MB`;
  const when = (iso: string) => `${deDate(iso.slice(0, 10))} ${iso.slice(11, 16)}`;
  const list = b.backups.length
    ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Erstellt'), h('th', {}, 'Anlass'), h('th', { class: 'num' }, 'Größe'), h('th', {}))),
      h('tbody', {}, b.backups.slice(0, 10).map((x) => h('tr', {}, h('td', {}, when(x.created)), h('td', {}, REASON[x.reason] ?? x.reason),
        h('td', { class: 'num' }, size(x.size)),
        h('td', {}, h('button', { class: 'secondary small-btn', onclick: () => run(() => api.restoreBackup(x.name)) }, 'Wiederherstellen'))))))
    : h('p', { class: 'muted small' }, 'Noch keine Sicherung vorhanden.');
  return h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Datensicherung & Support'),
    h('p', { class: 'muted small' }, `Die App sichert die Datenbank täglich beim Start und vor jedem Update; die letzten 30 Sicherungen bleiben erhalten. Ordner: ${b.dir}`),
    list,
    b.backups.length > 10 && h('p', { class: 'muted small' }, `… und ${b.backups.length - 10} ältere im Sicherungsordner.`),
    h('div', { class: 'toolbar mt' },
      h('button', { class: 'secondary', onclick: async () => { if (await run(() => api.call('createBackup'), 'Sicherung erstellt')) go('settings'); } }, 'Jetzt sichern'),
      h('button', { class: 'secondary', onclick: () => run(() => api.openBackupDir()) }, 'Ordner öffnen'),
      h('button', { class: 'secondary', onclick: async () => { if (await run(() => api.chooseBackupDir(), 'Sicherungsordner geändert')) go('settings'); } }, 'Anderen Ordner wählen …'),
      b.custom && h('button', { class: 'secondary', onclick: async () => { if (await run(() => api.call('resetBackupDir'), 'Standardordner wieder aktiv')) go('settings'); } }, 'Standardordner'),
      h('button', { class: 'secondary', onclick: () => run(() => api.restoreBackup(null)) }, 'Aus Datei wiederherstellen …')),
    h('h3', {}, 'Support'),
    h('p', { class: 'muted small' }, 'Bei einem Problem den Diagnosebericht speichern und an den Support schicken. Er enthält Versionen, Zähler, Fehlermeldungen und das Protokoll, aber keine Passwörter, keine Stammdatenlisten und keine Belege.'),
    h('div', { class: 'toolbar' },
      h('button', { class: 'secondary', onclick: () => run(() => api.saveDiagnostics(), 'Diagnosebericht gespeichert') }, 'Diagnosebericht speichern'),
      h('button', { class: 'secondary', onclick: () => run(() => api.openLogDir()) }, 'Logordner öffnen'),
      h('span', { class: 'muted small' }, `Version ${info.version}${info.debug ? ' · Debug-Modus' : ''} · Daten: ${info.dataDir}`)));
}

async function settingsView() {
  const [s, lic, nextNo, logoUrl, nextDn] = await Promise.all([
    api.call('getSettings'), api.call('licenseStatus'), api.call('nextOrderNumber'), api.call<string>('orderLogoPreview'), api.call('nextDeliveryNumber'),
  ]);
  const token = h('input', { type: 'password', placeholder: s.hasToken ? '•••••••• (hinterlegt)' : 'API-Token aus SevDesk' });
  const inp = (name: string, extra: Record<string, any> = {}) => h('input', { name, value: s[name] ?? '', ...extra });
  // Firmendaten kommen aus SevDesk (Einstellungen › Unternehmen). Gesperrt ist nur, was SevDesk tatsächlich liefert;
  // Felder ohne Wert in SevDesk (z. B. Fax, Finanzamt) bleiben hier änderbar.
  const fromSev = !!s.companyFromSevdesk;
  const locked = new Set<string>(s.companyLockedKeys ?? []);
  const cin = (name: string) => inp(name, locked.has(name) ? { disabled: true, title: 'Kommt aus SevDesk' } : {});
  const company = h('div', { class: 'form' },
    field('Firma', cin('company_name')), field('Inhaber', cin('company_owner')), field('Rechtsform', cin('company_legal_form')),
    field('Straße', cin('company_street')), field('PLZ und Ort', cin('company_zip_city')), field('Land', cin('company_country')),
    field('Telefon', cin('company_phone')), field('Fax', cin('company_fax')), field('E-Mail', cin('company_email')),
    field('Webseite', cin('company_website')), field('Bank', cin('company_bank_name')), field('IBAN', cin('company_iban')),
    field('BIC', cin('company_bic')), field('USt-IdNr.', cin('company_vat_id')), field('Steuernummer', cin('company_tax_number')),
    field('Finanzamt', cin('company_tax_office')));
  const LABELS: Record<string, string> = {
    id: 'Kunden-ID', name: 'Firma', ceoName: 'Inhaber', formOfCompany: 'Rechtsform', addressStreet: 'Straße', addressZip: 'PLZ',
    addressCity: 'Ort', addressCountry: 'Land (ID)', contactPhone: 'Telefon', contactFax: 'Fax', contactEmail: 'E-Mail',
    contactWebsite: 'Webseite', website: 'Webseite', bank: 'Bank', bankIban: 'IBAN', bankBic: 'BIC', vatNumber: 'USt-IdNr.',
    taxNumber: 'Steuernummer', smallSettlement: 'Kleinunternehmer (1 = ja)', status: 'Status', type: 'Tarif',
    chartOfAccounts: 'Kontenrahmen', defaultCurrency: 'Währung', state: 'Bundesland', invoiceTimeToPay: 'Zahlungsziel (Tage)',
    accountingSystem: 'Buchhaltungssystem', accountingChart: 'Kontenrahmen (Nr.)', companySize: 'Unternehmensgröße',
    hasAccountant: 'Steuerberater angebunden (1 = ja)', subscriptionStartDate: 'Kunde seit', subscriptionCycle: 'Abrechnungszyklus (Monate)',
  };
  const sv = (s.sevclientFields ?? {}) as Record<string, string>;
  const chart = (sv.chartOfAccounts ?? '').toUpperCase();
  const accountHint = chart === 'SKR04' ? 'z. B. ID des Kontos 5400 (Wareneingang, SKR04)'
    : chart === 'SKR03' ? 'z. B. ID des Kontos 3400 (Wareneingang, SKR03)' : 'z. B. ID des Kontos Wareneingang';
  const yesNo = (v?: string) => (v === undefined ? '–' : v === '1' || v === 'true' ? 'Ja' : 'Nein');
  const bookkeepingInfo = Object.keys(sv).length
    ? h('div', { class: 'form' },
      field('Kontenrahmen', h('input', { value: chart || '–', disabled: true })),
      field('Kleinunternehmer', h('input', { value: yesNo(sv.smallSettlement), disabled: true })),
      field('Zahlungsziel Rechnungen', h('input', { value: sv.invoiceTimeToPay ? `${sv.invoiceTimeToPay} Tage` : '–', disabled: true })),
      field('Währung', h('input', { value: sv.defaultCurrency || '–', disabled: true })),
      field('Bundesland', h('input', { value: sv.state || '–', disabled: true })))
    : null;
  const rawFields = Object.entries(s.sevclientFields ?? {}) as [string, string][];
  const allFromSev = rawFields.length
    ? h('details', { class: 'mt' }, h('summary', {}, `Alle Angaben aus SevDesk (${rawFields.length})`),
      h('table', {}, h('tbody', {}, rawFields.map(([k, v]) => h('tr', {}, h('td', { class: 'muted' }, LABELS[k] ?? k), h('td', {}, v))))))
    : null;
  const tech = h('div', { class: 'form' },
    field('Präfix Bestellnummer', inp('order_prefix', { placeholder: 'B' })),
    (() => {
      const nextInput = h('input', { type: 'number', min: String(nextNo.next), step: '1', value: nextNo.next });
      const preview = h('div', { class: 'muted small' }, `Nächste Bestellung: ${nextNo.number}`);
      return field(`Nächste laufende Nummer ${nextNo.year}`, h('div', {},
        h('div', { class: 'toolbar' }, nextInput, h('button', { class: 'secondary', onclick: async () => {
          const r = await run(() => api.call('setNextOrderNumber', Number(nextInput.value)), 'Zähler gesetzt');
          if (r) { preview.textContent = `Nächste Bestellung: ${r.number}`; nextInput.min = String(r.next); }
        } }, 'Übernehmen')), preview));
    })(),
    field('Präfix Lieferscheinnummer', inp('delivery_prefix', { placeholder: 'LS' })),
    (() => {
      const nextInput = h('input', { type: 'number', min: String(nextDn.next), step: '1', value: nextDn.next });
      const preview = h('div', { class: 'muted small' }, `Nächster Lieferschein: ${nextDn.number}`);
      return field(`Nächste Lieferscheinnummer ${nextDn.year}`, h('div', {},
        h('div', { class: 'toolbar' }, nextInput, h('button', { class: 'secondary', onclick: async () => {
          const r = await run(() => api.call('setNextDeliveryNumber', Number(nextInput.value)), 'Zähler gesetzt');
          if (r) { preview.textContent = `Nächster Lieferschein: ${r.number}`; nextInput.min = String(r.next); }
        } }, 'Übernehmen')), preview));
    })(),
    field('Buchungskonto für Wareneinkauf (ID in SevDesk)', inp('voucher_account_id', { placeholder: accountHint })),
    field('Steuerregel für Belege (Buchhaltung 2.0)', inp('voucher_tax_rule_id', { placeholder: '9 = Vorsteuerabziehbare Aufwendungen' })),
    field('Abgleich alle … Minuten', inp('sync_interval_minutes', { type: 'number', min: '5', placeholder: '15' })),
    field('API-Adresse (nur für Tests ändern)', inp('sevdesk_base_url', { placeholder: 'https://my.sevdesk.de/api/v1' })));
  const d = s.orderTemplateDefaults ?? {};
  const logoLabel = h('span', { class: 'muted small' }, s.orderLogoFile ? fileName(s.orderLogoFile) : 'Noch kein Logo gewählt – das Bestellschreiben erscheint ohne Logo.');
  const logoImg = h('img', { class: 'logo-preview', alt: 'Logo', src: logoUrl || undefined, hidden: !logoUrl });
  const refreshLogo = async () => {
    const url = await api.call<string>('orderLogoPreview');
    if (url) logoImg.setAttribute('src', url); else logoImg.removeAttribute('src');
    logoImg.hidden = !url;
  };
  const tpl = h('div', { class: 'form' },
    field('Besteller', inp('order_buyer_name', { placeholder: d.buyerName || 'Name' })),
    field('Telefon Besteller', inp('order_buyer_phone', { placeholder: d.buyerPhone || '' })),
    field('E-Mail Besteller', inp('order_buyer_email', { placeholder: d.buyerEmail || '' })),
    field('Feld „Bestellung bestätigt“', h('select', { name: 'order_confirmation_box' },
      h('option', { value: '1', selected: s.order_confirmation_box !== '0' }, 'anzeigen'),
      h('option', { value: '0', selected: s.order_confirmation_box === '0' }, 'weglassen'))),
    field('Einleitung ({angebot} = Bezug auf das Angebot)', h('textarea', { name: 'order_intro', placeholder: d.intro }, s.order_intro ?? '')),
    field('Hinweise „Bitte beachten Sie“ (eine Zeile je Punkt)', h('textarea', { name: 'order_hints', rows: 4, placeholder: d.hints }, s.order_hints ?? '')),
    field('Grußformel', inp('order_closing', { placeholder: 'Mit freundlichen Grüßen' })),
    field('Standard-Lieferanschrift', inp('order_default_delivery_address', { placeholder: 'leer = Firmenadresse' })),
    field('Standard-Versandart', inp('order_default_shipping_method', { placeholder: 'z. B. Spedition' })),
    field('Standard-Lieferbedingungen', inp('order_default_delivery_terms', { placeholder: 'z. B. DAP - Incoterms 2020' })),
    field('Standard-Zahlungsbedingungen', inp('order_default_payment_terms', { placeholder: 'z. B. 30 Tage netto' })));
  const licKey = h('textarea', { placeholder: 'Lizenzschlüssel einfügen' });
  const md = s.orderMailDefaults ?? {};
  const smtpPass = h('input', { type: 'password', placeholder: s.hasSmtpPassword ? '•••••••• (hinterlegt)' : 'Passwort des Postfachs' });
  const smtpBox = h('div', { class: 'form' },
    field('SMTP-Server', inp('smtp_host', { placeholder: 'z. B. smtp.office365.com' })),
    field('Port', inp('smtp_port', { type: 'number', placeholder: '587' })),
    field('Verschlüsselung', h('select', { name: 'smtp_security' },
      h('option', { value: 'starttls', selected: s.smtp_security !== 'ssl' }, 'STARTTLS (Port 587)'),
      h('option', { value: 'ssl', selected: s.smtp_security === 'ssl' }, 'SSL/TLS (Port 465)'))),
    field('Benutzername', inp('smtp_user', { placeholder: 'leer = Absenderadresse' })),
    field('Passwort', smtpPass));
  const modeSel = h('select', { name: 'mail_mode' },
    h('option', { value: 'draft', selected: s.mail_mode !== 'smtp' }, 'Entwurf im eigenen Mailprogramm öffnen (Outlook o. ä.)'),
    h('option', { value: 'smtp', selected: s.mail_mode === 'smtp' }, 'Direkt aus der App senden (SMTP)'));
  const smtpCard = h('div', { class: s.mail_mode === 'smtp' ? '' : 'hidden' }, smtpBox,
    h('p', { class: 'muted small' }, 'Bei Microsoft 365 muss „SMTP AUTH“ für das Postfach freigeschaltet sein; sonst den Entwurfsmodus nutzen.'));
  modeSel.addEventListener('change', () => smtpCard.classList.toggle('hidden', modeSel.value !== 'smtp'));
  const mailForm = h('div', {},
    h('div', { class: 'form' },
      field('Versand', modeSel),
      field('Absender', inp('mail_from', { placeholder: s.company_email || 'bestellung@firma.de' })),
      field('Kopie an mich (Bcc)', h('select', { name: 'mail_bcc_self' },
        h('option', { value: '0', selected: s.mail_bcc_self !== '1' }, 'nein'), h('option', { value: '1', selected: s.mail_bcc_self === '1' }, 'ja'))),
      field('Betreff', inp('order_mail_subject', { placeholder: md.subject })),
      wide(field('Text', h('textarea', { name: 'order_mail_body', rows: 9, placeholder: md.body }, s.order_mail_body ?? '')))),
    h('p', { class: 'muted small' }, 'Platzhalter: {bestellnummer}, {anrede}, {ansprechpartner}, {angebot}, {angebot_satz}, {lieferant}, {liefertermin}, {besteller}, {firma}. Die Bestellung hängt immer als PDF an.'),
    smtpCard);

  return h('div', {},
    h('h1', {}, 'Einstellungen'),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Verbindung zu SevDesk'),
      h('p', { class: 'muted small' }, 'Den API-Token findest du in SevDesk unter Einstellungen › Benutzer. Er wird verschlüsselt auf diesem Rechner gespeichert.'),
      field('API-Token', token),
      h('div', { class: 'toolbar mt' },
        h('button', { onclick: async () => {
          if (token.value) await run(() => api.call('setToken', token.value));
          const r = await run(() => api.call('testConnection'));
          if (r) {
            toast(`Verbindung ok (Buchhaltung ${r.bookkeepingVersion})`);
            await run(() => api.call('syncNow'));
            refreshFooter();
            go('settings'); // Firmendaten aus SevDesk neu anzeigen
          }
        } }, 'Speichern & Verbindung testen'))),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Firmendaten'),
      h('p', { class: 'muted small' }, fromSev
        ? `Aus SevDesk übernommen (Einstellungen › Unternehmen), zuletzt am ${deDate(s.companyFromSevdesk)}. Graue Felder bitte in SevDesk ändern; die App übernimmt sie beim nächsten Sync. Weiße Felder kennt SevDesk nicht, die pflegst du hier. Die Daten stehen im Fuß jeder Bestellung.`
        : 'Werden beim ersten Sync aus SevDesk übernommen. Bis dahin kannst du sie hier eintragen.'),
      company, allFromSev),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Buchhaltung & Abgleich'),
      bookkeepingInfo && h('p', { class: 'muted small' }, 'Aus SevDesk (Buchhaltung & Steuer):'), bookkeepingInfo,
      bookkeepingInfo && h('p', { class: 'muted small mt' }, 'Einstellungen dieser App:'), tech),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Bestellvorlage'),
      h('p', { class: 'muted small' }, 'So sieht das Bestellschreiben an den Lieferanten aus. Leere Felder nutzen den grauen Vorschlag. Konditionen übernimmt jede neue Bestellung aus der letzten beim selben Lieferanten, sonst diese Standardwerte.'),
      h('div', { class: 'toolbar' },
        h('button', { class: 'secondary', onclick: async () => { const f = await run(() => api.pickOrderLogo()); if (f) { logoLabel.textContent = fileName(f); await refreshLogo(); } } }, 'Logo wählen'),
        h('button', { class: 'secondary', onclick: async () => { if (await run(() => api.clearOrderLogo())) { logoLabel.textContent = 'Kein Logo'; await refreshLogo(); } } }, 'Logo entfernen'),
        logoImg, logoLabel,
        h('div', { class: 'spacer' }),
        h('button', { class: 'secondary', onclick: async () => {
          if (await run(async () => (await api.call('saveSettings', readForm(tpl)), true))) await run(() => api.previewOrderPdf(null));
        } }, 'Speichern & Vorschau')),
      h('div', { class: 'mt' }, tpl)),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Bestellung per E-Mail'),
      h('p', { class: 'muted small' }, 'Im Entwurfsmodus erstellt die App eine fertige Mail mit PDF-Anhang und öffnet sie in deinem Mailprogramm – du prüfst und sendest dort. Im SMTP-Modus sendet die App direkt.'),
      mailForm,
      h('div', { class: 'toolbar mt' }, h('div', { class: 'spacer' }),
        h('button', { class: 'secondary', onclick: async () => {
          const ok = await run(async () => {
            await api.call('saveSettings', readForm(mailForm));
            if (smtpPass.value) await api.call('setSmtpPassword', smtpPass.value);
            return api.call('sendTestMail');
          }, 'Testmail gesendet – bitte Posteingang prüfen');
          if (ok) smtpPass.value = '';
        } }, 'Speichern & Testmail senden'))),
    h('div', { class: 'toolbar' }, h('button', { onclick: async () => {
      const companyValues = Object.fromEntries(Object.entries(readForm(company)).filter(([k]) => !locked.has(k)));
      const ok = await run(async () => {
        await api.call('saveSettings', { ...companyValues, ...readForm(tech), ...readForm(tpl), ...readForm(mailForm) });
        if (smtpPass.value) await api.call('setSmtpPassword', smtpPass.value);
        return true;
      }, 'Einstellungen gespeichert');
      if (ok) smtpPass.value = '';
    } }, 'Einstellungen speichern')),
    await employeesCard(s),
    await maintenanceCard(),
    h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Lizenz'),
      h('p', {}, lic.message),
      field('Lizenzschlüssel', licKey),
      h('div', { class: 'toolbar mt' }, h('button', { onclick: async () => {
        if (await run(() => api.call('activateLicense', licKey.value), 'Lizenz aktiviert')) { refreshFooter(); go('settings'); }
      } }, 'Lizenz aktivieren'))));
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

buildNav();
document.getElementById('sync-btn')!.addEventListener('click', async () => {
  const btn = document.getElementById('sync-btn') as HTMLButtonElement;
  btn.disabled = true;
  await run(() => api.call('syncNow'));
  btn.disabled = false;
  await refreshFooter();
  go(current === 'order' ? 'orders' : current);
});
go('dashboard');
refreshFooter();
setInterval(refreshFooter, 15_000);
