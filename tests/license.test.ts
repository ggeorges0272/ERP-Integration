import { describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { openDatabase } from '../src/core/db';
import { activateLicense, licenseStatus, verifyLicenseKey } from '../src/core/license';
import { ErpService } from '../src/core/service';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PUB = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const b64url = (b: Buffer | string) =>
  Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function issue(payload: object, key = privateKey) {
  const body = `SDERP1.${b64url(JSON.stringify(payload))}`;
  return `${body}.${b64url(sign(null, Buffer.from(body), key))}`;
}

const valid = { id: 'L1', licensee: 'Beispiel GmbH', edition: 'standard', issuedAt: '2026-11-29', expiresAt: null };

describe('Lizenz', () => {
  it('prüft gültige Schlüssel', () => {
    expect(verifyLicenseKey(issue(valid), PUB).licensee).toBe('Beispiel GmbH');
  });

  it('lehnt manipulierte oder fremde Schlüssel ab', () => {
    const key = issue(valid);
    const [p, , s] = key.split('.');
    const forged = `${p}.${b64url(JSON.stringify({ ...valid, licensee: 'Hacker' }))}.${s}`;
    expect(() => verifyLicenseKey(forged, PUB)).toThrow(/ungültig/);
    const other = generateKeyPairSync('ed25519').privateKey;
    expect(() => verifyLicenseKey(issue(valid, other), PUB)).toThrow(/ungültig/);
    expect(() => verifyLicenseKey('abc', PUB)).toThrow(/Format/);
    expect(() => verifyLicenseKey(issue(valid), null)).toThrow();
  });

  it('Testphase läuft nach 30 Tagen ab, Lizenz schaltet frei', () => {
    const db = openDatabase(':memory:');
    const start = new Date('2026-11-01T10:00:00Z');
    expect(licenseStatus(db, start, PUB)).toMatchObject({ mode: 'trial', canWrite: true, trialDaysLeft: 30 });
    expect(licenseStatus(db, new Date('2026-11-20T10:00:00Z'), PUB).trialDaysLeft).toBe(11);
    expect(licenseStatus(db, new Date('2026-12-02T10:00:00Z'), PUB)).toMatchObject({ mode: 'expired', canWrite: false });
    activateLicense(db, issue(valid), PUB);
    expect(licenseStatus(db, new Date('2027-06-01T10:00:00Z'), PUB)).toMatchObject({ mode: 'licensed', canWrite: true });
  });

  it('befristete Lizenz läuft ab', () => {
    const db = openDatabase(':memory:');
    activateLicense(db, issue({ ...valid, expiresAt: '2027-01-31' }), PUB);
    expect(licenseStatus(db, new Date('2027-01-31T12:00:00Z'), PUB).mode).toBe('licensed');
    expect(licenseStatus(db, new Date('2027-02-01T12:00:00Z'), PUB).mode).toBe('expired');
  });

  it('sperrt neue Vorgänge nach Ablauf, Lesen bleibt möglich', () => {
    const db = openDatabase(':memory:');
    db.prepare("INSERT INTO settings (key, value) VALUES ('first_start_at', '2020-01-01T00:00:00Z')").run();
    const svc = new ErpService(db, { get: () => undefined, set: () => {} });
    expect(() => svc.createSupplier({ name: 'X' })).toThrow(/Testphase ist abgelaufen/);
    expect(svc.listSuppliers()).toEqual([]);
  });
});
