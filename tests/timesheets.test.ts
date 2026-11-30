import { describe, expect, it, beforeEach } from 'vitest';
import { openDatabase, DB, setSetting } from '../src/core/db';
import { createProject, deleteProject, getProject, setProjectStatus, updateProject } from '../src/core/projects';
import {
  addTimeEntry,
  deleteEmployee,
  deleteTimeEntry,
  listEmployees,
  listTimeEntries,
  mondayOf,
  saveEmployee,
  setWeekCell,
  updateTimeEntry,
  weekSheet,
} from '../src/core/timesheets';

let db: DB;
beforeEach(() => {
  db = openDatabase(':memory:');
});

describe('Zeiterfassung', () => {
  it('bucht Stunden mit dem Satz zum Buchungszeitpunkt und rechnet sie in die Nachkalkulation', () => {
    const georg = saveEmployee(db, { name: 'Georg', hourly_cost: 65 });
    const anna = saveEmployee(db, { name: 'Anna', hourly_cost: 48.5 });
    const p = createProject(db, { name: 'Vorrichtung', planned_hours: 40, planned_hourly_cost: 60 });
    addTimeEntry(db, { project_id: p.id, employee_id: georg.id, work_date: '2026-11-30', hours: 8, activity: 'Konstruktion' });
    addTimeEntry(db, { project_id: p.id, employee_id: anna.id, work_date: '2026-12-01', hours: 6.5, activity: 'Montage', note: 'Aufbau beim Kunden' });
    // späterer Satzwechsel ändert gebuchte Stunden nicht
    saveEmployee(db, { id: georg.id, name: 'Georg', hourly_cost: 80 });
    addTimeEntry(db, { project_id: p.id, employee_id: georg.id, work_date: '2026-12-01', hours: 2, activity: 'Konstruktion' });

    const d = getProject(db, p.id);
    expect(d.hours).toMatchObject({ hoursActual: 16.5, laborActual: 8 * 65 + 6.5 * 48.5 + 2 * 80, hoursPlan: 40, laborPlan: 2400, planRate: 60 });
    expect(d.hours.byActivity.map((a) => [a.activity, a.hours])).toEqual([['Konstruktion', 10], ['Montage', 6.5]]);
    expect(d.figures).toMatchObject({ costActual: 995.25, costPlan: 2400, laborActual: 995.25, laborPlan: 2400 });
    expect(listTimeEntries(db, { employee_id: anna.id })[0]).toMatchObject({ employee_name: 'Anna', project_number: p.number, cost: 315.25 });
  });

  it('nimmt ohne Projektsatz den Standardsatz und rechnet bei Überschreitung mit dem Ist', () => {
    setSetting(db, 'default_hourly_cost', '50');
    const e = saveEmployee(db, { name: 'Georg', hourly_cost: 70 });
    const p = createProject(db, { name: 'X', planned_hours: 10 });
    expect(getProject(db, p.id).figures).toMatchObject({ laborPlan: 500, costPlan: 500, hoursPlan: 10 });
    addTimeEntry(db, { project_id: p.id, employee_id: e.id, work_date: '2026-11-30', hours: 9 });
    expect(getProject(db, p.id).figures).toMatchObject({ laborActual: 630, laborPlan: 630, costPlan: 630 });
    updateProject(db, p.id, { name: 'X', planned_hours: null });
    expect(getProject(db, p.id).hours).toMatchObject({ hoursPlan: null, laborPlan: null });
    expect(() => updateProject(db, p.id, { name: 'X', planned_hours: -1 })).toThrow(/Plan-Stunden/);
  });

  it('prüft Buchungen', () => {
    const e = saveEmployee(db, { name: 'Georg', hourly_cost: 60 });
    const p = createProject(db, { name: 'X' });
    const base = { project_id: p.id, employee_id: e.id, work_date: '2026-11-30' };
    expect(() => addTimeEntry(db, { ...base, hours: 0 })).toThrow(/größer als 0/);
    expect(() => addTimeEntry(db, { ...base, work_date: '30.11.2026', hours: 1 })).toThrow(/Datum/);
    const first = addTimeEntry(db, { ...base, hours: 20 });
    expect(() => addTimeEntry(db, { ...base, hours: 5 })).toThrow(/mehr als 24/);
    expect(updateTimeEntry(db, first.id, { ...base, hours: 24 }).hours).toBe(24);
    setProjectStatus(db, p.id, 'done');
    expect(() => addTimeEntry(db, { ...base, work_date: '2026-12-01', hours: 1 })).toThrow(/abgeschlossen/);
    expect(() => deleteTimeEntry(db, first.id)).toThrow(/abgeschlossen/);
    setProjectStatus(db, p.id, 'open');
    expect(() => deleteProject(db, p.id)).toThrow(/Stunden/);
    // Mitarbeiter mit Buchungen werden nur deaktiviert
    expect(deleteEmployee(db, e.id)).toBe('deactivated');
    expect(listEmployees(db, { activeOnly: true })).toEqual([]);
    expect(() => addTimeEntry(db, { ...base, work_date: '2026-12-02', hours: 1 })).toThrow(/nicht mehr aktiv/);
    expect(deleteEmployee(db, saveEmployee(db, { name: 'Neu', hourly_cost: 0 }).id)).toBe('deleted');
  });

  it('füllt den Wochenzettel und fasst Zellen beim Ändern zusammen', () => {
    expect(mondayOf('2026-12-06')).toBe('2026-11-30');
    expect(mondayOf('2026-11-30')).toBe('2026-11-30');
    const e = saveEmployee(db, { name: 'Georg', hourly_cost: 60 });
    const p = createProject(db, { name: 'Vorrichtung' });
    const q = createProject(db, { name: 'Anlage' });
    addTimeEntry(db, { project_id: p.id, employee_id: e.id, work_date: '2026-12-01', hours: 2, activity: 'Montage', note: 'vormittags' });
    addTimeEntry(db, { project_id: p.id, employee_id: e.id, work_date: '2026-12-01', hours: 3, activity: 'Montage', note: 'nachmittags' });
    let w = setWeekCell(db, { employee_id: e.id, project_id: q.id, activity: 'Konstruktion', work_date: '2026-12-03', hours: 7.5 });
    expect(w.days[0]).toBe('2026-11-30');
    expect(w.rows.find((r) => r.project_id === p.id)).toMatchObject({ activity: 'Montage', hours: [0, 5, 0, 0, 0, 0, 0], notes: [null, 'vormittags; nachmittags', null, null, null, null, null] });
    expect(w.total).toBe(12.5);

    // Weniger Stunden: von der jüngsten Buchung abziehen, Notizen und Sätze bleiben
    w = setWeekCell(db, { employee_id: e.id, project_id: p.id, activity: 'Montage', work_date: '2026-12-01', hours: 4 });
    expect(listTimeEntries(db, { project_id: p.id }).map((x) => [x.hours, x.note])).toEqual([[2, 'nachmittags'], [2, 'vormittags']]);
    // Mehr Stunden: Differenz als neue Buchung zum aktuellen Satz – alte Buchungen behalten ihren Satz
    saveEmployee(db, { id: e.id, name: 'Georg', hourly_cost: 80 });
    setWeekCell(db, { employee_id: e.id, project_id: p.id, activity: 'Montage', work_date: '2026-12-01', hours: 5 });
    expect(listTimeEntries(db, { project_id: p.id }).map((x) => [x.hours, x.hourly_cost])).toEqual([[1, 80], [2, 60], [2, 60]]);
    expect(getProject(db, p.id).hours.laborActual).toBe(4 * 60 + 80);
    setWeekCell(db, { employee_id: e.id, project_id: p.id, activity: 'Montage', work_date: '2026-12-01', hours: 24 });
    expect(() => setWeekCell(db, { employee_id: e.id, project_id: q.id, activity: '', work_date: '2026-12-01', hours: 1 })).toThrow(/24/);
    expect(() => setWeekCell(db, { employee_id: e.id, project_id: p.id, activity: 'Montage', work_date: '2026-12-01', hours: 25 })).toThrow(/24/);

    w = setWeekCell(db, { employee_id: e.id, project_id: p.id, activity: 'Montage', work_date: '2026-12-01', hours: 0 });
    expect(w.rows.map((r) => r.project_id)).toEqual([q.id]);
    expect(weekSheet(db, e.id, '2026-12-07').rows).toEqual([]);
  });
});
