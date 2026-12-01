// Zeiterfassung (Wochenzettel je Mitarbeiter)
import { api } from '../api.js';
import { h, run, toast } from '../ui/dom.js';
import { deDate, hrs, today } from '../ui/format.js';
import { state } from '../state.js';
import { go } from '../nav.js';

export let timesheetDate: string | null = null;

export const WEEKDAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
export const shiftDate = (iso: string, days: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
/** ISO-Kalenderwoche für die Überschrift. */
export const isoWeek = (iso: string) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7));
  const jan4 = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  return { week: 1 + Math.round(((d.getTime() - jan4.getTime()) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7), year: d.getUTCFullYear() };
};

export async function timesheetView() {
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
  if (!employees.some((e) => e.id === state.lastEmployeeId)) state.lastEmployeeId = (employees.find((e) => e.active) ?? employees[0]).id;
  timesheetDate ??= today();
  const isActive = () => !!employees.find((e) => e.id === state.lastEmployeeId)?.active;
  const empLabel = (e: any) => `${e.name}${e.active ? '' : ' (inaktiv)'}`;

  const emp = h('select', {}, employees.map((e) => h('option', { value: e.id, selected: e.id === state.lastEmployeeId }, empLabel(e))));
  const dateInput = h('input', { type: 'date', value: timesheetDate });
  const title = h('h2', { class: 'm0' });
  const sheetBox = h('div', {});
  const extraRows: { project_id: number; activity: string }[] = [];
  const listId = 'ts-activities';

  const render = async (sheet?: any) => {
    const w = sheet ?? (await run(() => api.call('weekSheet', state.lastEmployeeId, timesheetDate)));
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
        const next = await run(() => api.call('setWeekCell', { employee_id: state.lastEmployeeId, project_id: r.project_id, activity: r.activity,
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
  emp.addEventListener('change', () => { state.lastEmployeeId = Number(emp.value); extraRows.length = 0; render(); });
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
