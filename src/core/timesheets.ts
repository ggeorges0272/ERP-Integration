import { DB, getSetting } from './db';
import { round } from './sevdesk/client';

/**
 * Zeiterfassung: Stunden der Mitarbeiter je Projekt und Tätigkeit.
 * Jede Buchung merkt sich den Stundensatz des Mitarbeiters zum Buchungszeitpunkt (interne Kosten, nicht Verkaufspreis).
 */

export const DEFAULT_ACTIVITIES = ['Konstruktion', 'Fertigung', 'Montage', 'Inbetriebnahme', 'Programmierung', 'Projektleitung', 'Reise'];

export interface Employee {
  id: number;
  name: string;
  hourly_cost: number;
  active: number;
}

export interface TimeEntry {
  id: number;
  project_id: number;
  employee_id: number;
  work_date: string;
  hours: number;
  activity: string;
  note: string | null;
  hourly_cost: number;
}

export interface TimeEntryRow extends TimeEntry {
  employee_name: string;
  project_number: string;
  project_name: string;
  cost: number;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAY_HOURS = 24;

// --- Mitarbeiter -------------------------------------------------------------------

export function listEmployees(db: DB, opts: { activeOnly?: boolean } = {}): Employee[] {
  return db
    .prepare(`SELECT * FROM employees ${opts.activeOnly ? 'WHERE active = 1' : ''} ORDER BY active DESC, name COLLATE NOCASE`)
    .all() as Employee[];
}

function employeeRow(db: DB, id: number): Employee {
  const e = db.prepare('SELECT * FROM employees WHERE id = ?').get(id) as Employee | undefined;
  if (!e) throw new Error('Mitarbeiter nicht gefunden');
  return e;
}

export function saveEmployee(db: DB, input: { id?: number | null; name: string; hourly_cost: number; active?: boolean }): Employee {
  const name = input.name?.trim();
  if (!name) throw new Error('Bitte einen Namen angeben');
  const cost = Number(input.hourly_cost);
  if (!Number.isFinite(cost) || cost < 0) throw new Error('Stundensatz ungültig');
  const active = input.active === false ? 0 : 1;
  if (input.id) {
    employeeRow(db, input.id);
    db.prepare('UPDATE employees SET name = ?, hourly_cost = ?, active = ? WHERE id = ?').run(name, round(cost, 2), active, input.id);
    return employeeRow(db, input.id);
  }
  const id = Number(db.prepare('INSERT INTO employees (name, hourly_cost, active) VALUES (?, ?, ?)').run(name, round(cost, 2), active).lastInsertRowid);
  return employeeRow(db, id);
}

/** Löscht einen Mitarbeiter ohne Buchungen; mit Buchungen wird er nur deaktiviert. Gibt zurück, was passiert ist. */
export function deleteEmployee(db: DB, id: number): 'deleted' | 'deactivated' {
  employeeRow(db, id);
  const used = (db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE employee_id = ?').get(id) as { n: number }).n;
  if (used) {
    db.prepare('UPDATE employees SET active = 0 WHERE id = ?').run(id);
    return 'deactivated';
  }
  db.prepare('DELETE FROM employees WHERE id = ?').run(id);
  return 'deleted';
}

// --- Buchungen --------------------------------------------------------------------

export interface TimeEntryInput {
  project_id: number;
  employee_id: number;
  work_date: string;
  hours: number;
  activity?: string | null;
  note?: string | null;
}

function openProject(db: DB, projectId: number) {
  const p = db.prepare('SELECT number, status FROM projects WHERE id = ?').get(projectId) as { number: string; status: string } | undefined;
  if (!p) throw new Error('Projekt nicht gefunden');
  if (p.status !== 'open') throw new Error(`Projekt ${p.number} ist abgeschlossen – zum Buchen bitte erst wieder öffnen`);
  return p;
}

function dayTotal(db: DB, employeeId: number, date: string, exceptIds: number[] = []): number {
  const rows = db.prepare('SELECT id, hours FROM time_entries WHERE employee_id = ? AND work_date = ?').all(employeeId, date) as { id: number; hours: number }[];
  return rows.filter((r) => !exceptIds.includes(r.id)).reduce((s, r) => s + r.hours, 0);
}

function validateEntry(db: DB, input: TimeEntryInput, exceptIds: number[] = []) {
  openProject(db, Number(input.project_id));
  const employee = employeeRow(db, Number(input.employee_id));
  if (!ISO_DATE.test(input.work_date ?? '')) throw new Error('Datum fehlt oder ist ungültig');
  const hours = round(Number(input.hours), 2);
  if (!(hours > 0)) throw new Error('Stunden müssen größer als 0 sein');
  const total = dayTotal(db, employee.id, input.work_date, exceptIds) + hours;
  if (total > MAX_DAY_HOURS) throw new Error(`${employee.name} hätte am ${deDate(input.work_date)} dann ${fmt(total)} Stunden – mehr als ${MAX_DAY_HOURS} geht nicht`);
  return {
    project_id: Number(input.project_id),
    employee,
    work_date: input.work_date,
    hours,
    activity: input.activity?.trim() ?? '',
    note: input.note?.trim() || null,
  };
}

const deDate = (iso: string) => iso.split('-').reverse().join('.');
const fmt = (n: number) => String(round(n, 2)).replace('.', ',');

export function addTimeEntry(db: DB, input: TimeEntryInput): TimeEntry {
  const v = validateEntry(db, input);
  if (!v.employee.active) throw new Error(`${v.employee.name} ist nicht mehr aktiv`);
  const id = Number(
    db
      .prepare('INSERT INTO time_entries (project_id, employee_id, work_date, hours, activity, note, hourly_cost) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(v.project_id, v.employee.id, v.work_date, v.hours, v.activity, v.note, v.employee.hourly_cost).lastInsertRowid,
  );
  return entryRow(db, id);
}

function entryRow(db: DB, id: number): TimeEntry {
  const e = db.prepare('SELECT * FROM time_entries WHERE id = ?').get(id) as TimeEntry | undefined;
  if (!e) throw new Error('Buchung nicht gefunden');
  return e;
}

/** Ändert eine Buchung. Der gemerkte Stundensatz bleibt, außer der Mitarbeiter wechselt. */
export function updateTimeEntry(db: DB, id: number, input: TimeEntryInput): TimeEntry {
  const old = entryRow(db, id);
  openProject(db, old.project_id);
  const v = validateEntry(db, input, [id]);
  const cost = v.employee.id === old.employee_id ? old.hourly_cost : v.employee.hourly_cost;
  db.prepare('UPDATE time_entries SET project_id = ?, employee_id = ?, work_date = ?, hours = ?, activity = ?, note = ?, hourly_cost = ? WHERE id = ?')
    .run(v.project_id, v.employee.id, v.work_date, v.hours, v.activity, v.note, cost, id);
  return entryRow(db, id);
}

export function deleteTimeEntry(db: DB, id: number): void {
  const e = entryRow(db, id);
  openProject(db, e.project_id);
  db.prepare('DELETE FROM time_entries WHERE id = ?').run(id);
}

export function listTimeEntries(db: DB, filter: { project_id?: number; employee_id?: number; from?: string; to?: string } = {}): TimeEntryRow[] {
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.project_id) (where.push('t.project_id = ?'), args.push(filter.project_id));
  if (filter.employee_id) (where.push('t.employee_id = ?'), args.push(filter.employee_id));
  if (filter.from) (where.push('t.work_date >= ?'), args.push(filter.from));
  if (filter.to) (where.push('t.work_date <= ?'), args.push(filter.to));
  return (
    db
      .prepare(
        `SELECT t.*, e.name AS employee_name, p.number AS project_number, p.name AS project_name
         FROM time_entries t JOIN employees e ON e.id = t.employee_id JOIN projects p ON p.id = t.project_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY t.work_date DESC, t.id DESC`,
      )
      .all(...args) as Omit<TimeEntryRow, 'cost'>[]
  ).map((r) => ({ ...r, cost: round(r.hours * r.hourly_cost, 2) }));
}

// --- Wochenzettel -----------------------------------------------------------------

/** Montag der Woche, in der das Datum liegt (lokales Kalenderdatum, ohne Zeitzonen-Verschiebung). */
export function mondayOf(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export interface WeekRow {
  project_id: number;
  project_number: string;
  project_name: string;
  project_status: string;
  activity: string;
  hours: number[];
  /** Tage, an denen eine Zelle mehrere Buchungen oder eine Notiz zusammenfasst. */
  notes: (string | null)[];
}

export interface WeekSheet {
  employee: Employee;
  days: string[];
  rows: WeekRow[];
  dayTotals: number[];
  total: number;
}

export function weekSheet(db: DB, employeeId: number, date: string): WeekSheet {
  const employee = employeeRow(db, employeeId);
  if (!ISO_DATE.test(date ?? '')) throw new Error('Datum ungültig');
  const monday = mondayOf(date);
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const entries = db
    .prepare(
      `SELECT t.*, p.number AS project_number, p.name AS project_name, p.status AS project_status
       FROM time_entries t JOIN projects p ON p.id = t.project_id
       WHERE t.employee_id = ? AND t.work_date BETWEEN ? AND ? ORDER BY p.number, t.activity, t.id`,
    )
    .all(employeeId, days[0], days[6]) as (TimeEntry & { project_number: string; project_name: string; project_status: string })[];
  const rows = new Map<string, WeekRow>();
  for (const e of entries) {
    const key = `${e.project_id}|${e.activity}`;
    let row = rows.get(key);
    if (!row) {
      row = { project_id: e.project_id, project_number: e.project_number, project_name: e.project_name, project_status: e.project_status,
        activity: e.activity, hours: Array(7).fill(0), notes: Array(7).fill(null) };
      rows.set(key, row);
    }
    const i = days.indexOf(e.work_date);
    row.hours[i] = round(row.hours[i] + e.hours, 2);
    if (e.note) row.notes[i] = row.notes[i] ? `${row.notes[i]}; ${e.note}` : e.note;
  }
  const list = [...rows.values()];
  const dayTotals = days.map((_, i) => round(list.reduce((s, r) => s + r.hours[i], 0), 2));
  return { employee, days, rows: list, dayTotals, total: round(dayTotals.reduce((a, b) => a + b, 0), 2) };
}

/**
 * Setzt die Stunden einer Zelle im Wochenzettel (Mitarbeiter × Projekt × Tätigkeit × Tag).
 * Mehrere Buchungen dieser Zelle werden zu einer zusammengefasst, Notizen bleiben erhalten; 0 löscht die Zelle.
 */
export function setWeekCell(
  db: DB,
  input: { employee_id: number; project_id: number; activity?: string | null; work_date: string; hours: number },
): WeekSheet {
  const activity = input.activity?.trim() ?? '';
  return db.transaction(() => {
    const existing = db
      .prepare('SELECT * FROM time_entries WHERE employee_id = ? AND project_id = ? AND activity = ? AND work_date = ? ORDER BY id')
      .all(input.employee_id, input.project_id, activity, input.work_date) as TimeEntry[];
    const hours = round(Number(input.hours) || 0, 2);
    if (hours < 0) throw new Error('Stunden dürfen nicht negativ sein');
    const current = round(existing.reduce((s, e) => s + e.hours, 0), 2);
    if (hours === current) return weekSheet(db, input.employee_id, input.work_date);
    if (hours === 0) {
      openProject(db, input.project_id);
      db.prepare(`DELETE FROM time_entries WHERE id IN (${existing.map(() => '?').join(',')})`).run(...existing.map((e) => e.id));
      return weekSheet(db, input.employee_id, input.work_date);
    }
    const note = existing.map((e) => e.note).filter(Boolean).join('; ') || null;
    const entry = { project_id: input.project_id, employee_id: input.employee_id, work_date: input.work_date, hours, activity, note };
    if (existing.length) {
      // Erst die zusammengefassten Buchungen entfernen, damit die 24-Stunden-Prüfung sie nicht doppelt zählt
      // (die Transaktion rollt bei einem Fehler alles zurück).
      const rest = existing.slice(1).map((e) => e.id);
      if (rest.length) db.prepare(`DELETE FROM time_entries WHERE id IN (${rest.map(() => '?').join(',')})`).run(...rest);
      updateTimeEntry(db, existing[0].id, entry);
    } else {
      addTimeEntry(db, entry);
    }
    return weekSheet(db, input.employee_id, input.work_date);
  })();
}

// --- Auswertung je Projekt --------------------------------------------------------

export interface ProjectHours {
  hoursActual: number;
  laborActual: number;
  hoursPlan: number | null;
  laborPlan: number | null;
  /** Satz für die Plan-Stunden: am Projekt hinterlegt, sonst Standard aus den Einstellungen. */
  planRate: number | null;
  byActivity: { activity: string; hours: number; cost: number }[];
  byEmployee: { employee_id: number; name: string; hours: number; cost: number }[];
}

export function defaultHourlyCost(db: DB): number | null {
  const v = Number(getSetting(db, 'default_hourly_cost'));
  return Number.isFinite(v) && v > 0 ? v : null;
}

export function projectHours(db: DB, projectId: number): ProjectHours {
  const p = db.prepare('SELECT planned_hours, planned_hourly_cost FROM projects WHERE id = ?').get(projectId) as
    | { planned_hours: number | null; planned_hourly_cost: number | null }
    | undefined;
  const totals = db
    .prepare('SELECT COALESCE(SUM(hours), 0) AS h, COALESCE(SUM(hours * hourly_cost), 0) AS c FROM time_entries WHERE project_id = ?')
    .get(projectId) as { h: number; c: number };
  const byActivity = (
    db
      .prepare(`SELECT activity, SUM(hours) AS hours, SUM(hours * hourly_cost) AS cost FROM time_entries WHERE project_id = ? GROUP BY activity ORDER BY hours DESC`)
      .all(projectId) as { activity: string; hours: number; cost: number }[]
  ).map((r) => ({ ...r, hours: round(r.hours, 2), cost: round(r.cost, 2) }));
  const byEmployee = (
    db
      .prepare(
        `SELECT e.id AS employee_id, e.name, SUM(t.hours) AS hours, SUM(t.hours * t.hourly_cost) AS cost
         FROM time_entries t JOIN employees e ON e.id = t.employee_id WHERE t.project_id = ? GROUP BY e.id ORDER BY hours DESC`,
      )
      .all(projectId) as { employee_id: number; name: string; hours: number; cost: number }[]
  ).map((r) => ({ ...r, hours: round(r.hours, 2), cost: round(r.cost, 2) }));
  const planRate = p?.planned_hourly_cost ?? defaultHourlyCost(db);
  const hoursPlan = p?.planned_hours ?? null;
  return {
    hoursActual: round(totals.h, 2),
    laborActual: round(totals.c, 2),
    hoursPlan,
    laborPlan: hoursPlan !== null && planRate !== null ? round(hoursPlan * planRate, 2) : null,
    planRate,
    byActivity,
    byEmployee,
  };
}
