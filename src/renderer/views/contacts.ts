// Kontakte (alle Kategorien; SevDesk ist führend)
import { api } from '../api.js';
import { field, h, readForm, run } from '../ui/dom.js';
import { badge } from '../ui/status.js';
import { go } from '../nav.js';

export async function contactsView(params?: { category?: string }) {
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
