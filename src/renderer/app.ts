// Einstieg der Oberfläche. Bewusst ohne Framework: schnell, keine Abhängigkeiten.
// Aufbau: api.ts (Brücke), nav.ts (Seitenwechsel), ui/ (Bausteine), views/ (eine Datei je Bereich).
// Alle Daten kommen über window.erp (siehe src/main/preload.ts) aus dem Hauptprozess.
import { api } from './api.js';
import { run } from './ui/dom.js';
import { dashboardView } from './views/dashboard.js';
import { projectDetailView, projectsView } from './views/projects.js';
import { timesheetView } from './views/timesheet.js';
import { orderDetailView, ordersView } from './views/orders.js';
import { deliveryNoteView, deliveryNotesView } from './views/deliveryNotes.js';
import { deliveriesView } from './views/deliveries.js';
import { invoicesView } from './views/invoices.js';
import { articlesView } from './views/articles.js';
import { contactsView } from './views/contacts.js';
import { syncView } from './views/sync.js';
import { settingsView } from './views/settings.js';
import { buildNav, current, go, refreshFooter, registerViews } from './nav.js';

// Unerwartete Fehler der Oberfläche ins Log des Hauptprozesses schreiben (für Diagnosebericht und Support).
window.addEventListener('error', (e) => void api.call('logRendererError', { message: e.message, stack: e.error?.stack, source: `${e.filename}:${e.lineno}` }).catch(() => {}));
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason as Error | undefined;
  void api.call('logRendererError', { message: r?.message ?? String(e.reason), stack: r?.stack, source: 'promise' }).catch(() => {});
});

registerViews({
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
  // Detailseiten (nicht im Menü)
  project: { render: projectDetailView },
  order: { render: orderDetailView },
  deliverynote: { render: deliveryNoteView },
});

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
