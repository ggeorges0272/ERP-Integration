// Zahlen-, Geld- und Datumsformate (deutsch).

export const eur = (n: number) => (n ?? 0).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
export const num = (n: number) => (n ?? 0).toLocaleString('de-DE', { maximumFractionDigits: 3 });
export const hrs = (n: number | null | undefined) => `${(n ?? 0).toLocaleString('de-DE', { maximumFractionDigits: 2 })} h`;
export const deDate = (iso?: string | null) => (iso ? iso.slice(0, 10).split('-').reverse().join('.') : '–');
// Lokales Kalenderdatum (nicht UTC), passend zu isoToday() im Kern – sonst kurz nach Mitternacht „gestern“.
export const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export const pct = (v: number | null) => (v === null || v === undefined ? '–' : `${v.toLocaleString('de-DE', { maximumFractionDigits: 1 })} %`);
export const marginClass = (v: number) => (v < 0 ? 'neg' : 'pos');

export const fileName = (p: string) => p.split(/[\\/]/).pop()!.replace(/^\d+_/, '');
