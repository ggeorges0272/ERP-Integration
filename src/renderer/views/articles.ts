// Artikel & Lager
import { api } from '../api.js';
import { field, h, readForm, run } from '../ui/dom.js';
import { eur, num } from '../ui/format.js';
import { badge } from '../ui/status.js';
import { go } from '../nav.js';

export async function articlesView() {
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
export function stockItemToggle(a: any) {
  const cb = h('input', { type: 'checkbox', checked: !!a.is_stock_item, title: 'Im Lager führen' });
  cb.addEventListener('change', async () => {
    const ok = await run(() => api.call('updateArticle', a.id, { is_stock_item: cb.checked }),
      cb.checked ? `„${a.name}“ ist jetzt Lagerartikel` : `„${a.name}“ ist kein Lagerartikel mehr`);
    if (ok) go('articles');
    else cb.checked = !cb.checked;
  });
  return cb;
}

export function stockTable(articles: any[]) {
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

export function otherArticlesTable(articles: any[]) {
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
