import { createPublicKey, verify } from 'node:crypto';
import { DB, getSetting, setSetting } from './db';
import { LICENSE_PUBLIC_KEY_PEM } from './license-public-key';

export const LICENSE_PREFIX = 'SDERP1';
export const TRIAL_DAYS = 30;

export interface LicensePayload {
  id: string;
  licensee: string;
  edition: string;
  issuedAt: string;
  /** ISO-Datum oder null für unbefristet */
  expiresAt: string | null;
}

export interface LicenseStatus {
  mode: 'licensed' | 'trial' | 'expired';
  /** Darf der Nutzer neue Vorgänge anlegen? */
  canWrite: boolean;
  licensee?: string;
  edition?: string;
  expiresAt?: string | null;
  trialDaysLeft?: number;
  message: string;
}

const b64url = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/** Prüft einen Lizenzschlüssel kryptografisch. Wirft bei ungültigem Schlüssel. */
export function verifyLicenseKey(key: string, publicKeyPem: string | null = LICENSE_PUBLIC_KEY_PEM): LicensePayload {
  if (!publicKeyPem) throw new Error('Diese Version enthält keinen Lizenzschlüssel-Prüfer');
  const parts = key.trim().split('.');
  if (parts.length !== 3 || parts[0] !== LICENSE_PREFIX) throw new Error('Lizenzschlüssel hat ein ungültiges Format');
  const [, payloadB64, sigB64] = parts;
  const ok = verify(null, Buffer.from(`${LICENSE_PREFIX}.${payloadB64}`), createPublicKey(publicKeyPem), b64url(sigB64));
  if (!ok) throw new Error('Lizenzschlüssel ist ungültig');
  let payload: LicensePayload;
  try {
    payload = JSON.parse(b64url(payloadB64).toString('utf8'));
  } catch {
    throw new Error('Lizenzschlüssel ist beschädigt');
  }
  if (!payload.licensee || !payload.id) throw new Error('Lizenzschlüssel ist unvollständig');
  return payload;
}

export function licenseStatus(db: DB, now = new Date(), publicKeyPem = LICENSE_PUBLIC_KEY_PEM): LicenseStatus {
  let firstStart = getSetting(db, 'first_start_at');
  if (!firstStart) {
    firstStart = now.toISOString();
    setSetting(db, 'first_start_at', firstStart);
  }

  const key = getSetting(db, 'license_key');
  if (key) {
    try {
      const p = verifyLicenseKey(key, publicKeyPem);
      if (p.expiresAt && new Date(p.expiresAt + 'T23:59:59') < now) {
        return { mode: 'expired', canWrite: false, licensee: p.licensee, edition: p.edition, expiresAt: p.expiresAt,
          message: `Die Lizenz ist am ${p.expiresAt} abgelaufen.` };
      }
      return { mode: 'licensed', canWrite: true, licensee: p.licensee, edition: p.edition, expiresAt: p.expiresAt,
        message: `Lizenziert für ${p.licensee}` };
    } catch {
      /* ungültiger Schlüssel → wie ohne Lizenz behandeln */
    }
  }

  const elapsedDays = (now.getTime() - new Date(firstStart).getTime()) / 86_400_000;
  const left = Math.max(0, Math.ceil(TRIAL_DAYS - elapsedDays));
  if (left > 0) {
    return { mode: 'trial', canWrite: true, trialDaysLeft: left, message: `Testversion: noch ${left} Tage` };
  }
  return { mode: 'expired', canWrite: false, trialDaysLeft: 0,
    message: 'Die Testphase ist abgelaufen. Bitte einen Lizenzschlüssel eingeben.' };
}

export function activateLicense(db: DB, key: string, publicKeyPem = LICENSE_PUBLIC_KEY_PEM): LicensePayload {
  const payload = verifyLicenseKey(key, publicKeyPem);
  setSetting(db, 'license_key', key.trim());
  return payload;
}
