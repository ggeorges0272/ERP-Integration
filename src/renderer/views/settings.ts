// Einstellungen
import { api } from '../api.js';
import { field, h, readForm, run, toast, wide } from '../ui/dom.js';
import { deDate, fileName } from '../ui/format.js';
import { go, refreshFooter } from '../nav.js';

export async function employeesCard(s: any) {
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

export const REASON: Record<string, string> = { taeglich: 'täglich', manuell: 'manuell', 'vor-update': 'vor Update', 'vor-wiederherstellung': 'vor Wiederherstellung' };

/** Datensicherung, Diagnosebericht und Programminfo. */
export async function maintenanceCard() {
  const [info, b] = await Promise.all([
    api.call<{ version: string; debug: boolean; dataDir: string; dataDirSource?: string }>('appInfo'),
    api.call<{ dir: string; custom: boolean; current: string;
      backups: { name: string; created: string; reason: string; size: number; content?: string; losesData?: boolean }[] }>('backups'),
  ]);
  const size = (n: number) => `${(n / 1024 / 1024).toLocaleString('de-DE', { maximumFractionDigits: 1 })} MB`;
  const when = (iso: string) => `${deDate(iso.slice(0, 10))} ${iso.slice(11, 16)}`;
  const list = b.backups.length
    ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Erstellt'), h('th', {}, 'Anlass'), h('th', {}, 'Inhalt'), h('th', { class: 'num' }, 'Größe'), h('th', {}))),
      h('tbody', {}, b.backups.slice(0, 10).map((x) => h('tr', {}, h('td', {}, when(x.created)), h('td', {}, REASON[x.reason] ?? x.reason),
        h('td', { class: x.losesData ? 'small warn-text' : 'small', title: x.losesData ? 'Enthält deutlich weniger Daten als der aktuelle Stand' : '' },
          x.content ?? ''),
        h('td', { class: 'num' }, size(x.size)),
        h('td', {}, h('button', { class: 'secondary small-btn', onclick: () => run(() => api.restoreBackup(x.name)) }, 'Wiederherstellen'))))))
    : h('p', { class: 'muted small' }, 'Noch keine Sicherung vorhanden.');
  const dirSource = info.dataDirSource === 'env' ? ' (festgelegt über Umgebungsvariable ERP_DATA_DIR)'
    : info.dataDirSource === 'pointer' ? ' (in der App verlegt)' : ' (Standard)';
  return h('div', { class: 'card' }, h('h2', { class: 'mt0' }, 'Datenordner, Umzug & Sicherung'),
    h('h3', { class: 'mt0' }, 'Datenordner'),
    h('p', { class: 'small' }, h('strong', {}, info.dataDir), h('span', { class: 'muted' }, dirSource)),
    h('p', { class: 'muted small' }, `Hier liegen Datenbank, Belege, Angebote, Auftragsbestätigungen und Logo. Aktueller Stand: ${b.current}.`),
    h('div', { class: 'toolbar' },
      h('button', { class: 'secondary', onclick: () => run(() => api.openDataDir()) }, 'Ordner öffnen'),
      h('button', { class: 'secondary', disabled: info.dataDirSource === 'env', onclick: () => run(() => api.moveDataDir()) }, 'Datenordner verlegen …')),
    h('h3', {}, 'Umzug auf einen neuen Rechner'),
    h('p', { class: 'muted small' }, 'Das Umzugspaket ist eine einzige Datei mit allen Daten und Dateien. Auf dem neuen Rechner SevDesk ERP installieren und beim ersten Start „Daten vom alten Rechner übernehmen“ wählen (oder hier „Sicherung oder Umzugspaket einspielen“). SevDesk-Token und SMTP-Passwort danach neu eintragen.'),
    h('div', { class: 'toolbar' },
      h('button', { class: 'secondary', onclick: () => run(() => api.exportMovePackage()) }, 'Umzugspaket erstellen …')),
    h('h3', {}, 'Sicherungen'),
    h('p', { class: 'muted small' }, `Die App sichert die Datenbank täglich beim Start und vor jedem Update; die letzten 30 Sicherungen bleiben erhalten. Ordner: ${b.dir}`),
    list,
    b.backups.length > 10 && h('p', { class: 'muted small' }, `… und ${b.backups.length - 10} ältere im Sicherungsordner.`),
    h('div', { class: 'toolbar mt' },
      h('button', { class: 'secondary', onclick: async () => { if (await run(() => api.call('createBackup'), 'Sicherung erstellt')) go('settings'); } }, 'Jetzt sichern'),
      h('button', { class: 'secondary', onclick: () => run(() => api.openBackupDir()) }, 'Ordner öffnen'),
      h('button', { class: 'secondary', onclick: async () => { if (await run(() => api.chooseBackupDir(), 'Sicherungsordner geändert')) go('settings'); } }, 'Anderen Ordner wählen …'),
      b.custom && h('button', { class: 'secondary', onclick: async () => { if (await run(() => api.call('resetBackupDir'), 'Standardordner wieder aktiv')) go('settings'); } }, 'Standardordner'),
      h('button', { class: 'secondary', onclick: () => run(() => api.restoreBackup(null)) }, 'Sicherung oder Umzugspaket einspielen …')),
    h('h3', {}, 'Support'),
    h('p', { class: 'muted small' }, 'Bei einem Problem den Diagnosebericht speichern und an den Support schicken. Er enthält Versionen, Zähler, Fehlermeldungen und das Protokoll, aber keine Passwörter, keine Stammdatenlisten und keine Belege.'),
    h('div', { class: 'toolbar' },
      h('button', { class: 'secondary', onclick: () => run(() => api.saveDiagnostics(), 'Diagnosebericht gespeichert') }, 'Diagnosebericht speichern'),
      h('button', { class: 'secondary', onclick: () => run(() => api.openLogDir()) }, 'Logordner öffnen'),
      h('span', { class: 'muted small' }, `Version ${info.version}${info.debug ? ' · Debug-Modus' : ''} · Daten: ${info.dataDir}`)));
}

export async function settingsView() {
  const [s, lic, nextNo, logoUrl, nextDn] = await Promise.all([
    api.call('getSettings'), api.call('licenseStatus'), api.call('nextOrderNumber'), api.call<string>('orderLogoPreview'), api.call('nextDeliveryNumber'),
  ]);
  const token = h('input', { type: 'password', placeholder: s.hasToken ? '•••••••• (hinterlegt)' : s.tokenUnreadable ? 'Token vom alten Rechner nicht lesbar – bitte neu eintragen' : 'API-Token aus SevDesk' });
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
  const smtpPass = h('input', { type: 'password', placeholder: s.hasSmtpPassword ? '•••••••• (hinterlegt)' : s.smtpPasswordUnreadable ? 'Passwort vom alten Rechner nicht lesbar – bitte neu eintragen' : 'Passwort des Postfachs' });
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
            toast(`Verbindung zu ${r.system} ok (${r.detail})`);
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
