#!/usr/bin/env node
// Hersteller-Werkzeug für Lizenzschlüssel.
//   npm run license:keys                     → erzeugt Schlüsselpaar (einmalig!)
//   npm run license:issue -- "Firma GmbH" [JJJJ-MM-TT] [Edition]
// Der private Schlüssel liegt in license-private-key.pem und darf NIE ins Repo oder an Kunden.
import { generateKeyPairSync, createPrivateKey, sign, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const PRIV = 'license-private-key.pem';
const PUB_TS = 'src/core/license-public-key.ts';
const [cmd, ...args] = process.argv.slice(2);
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

if (cmd === 'keys') {
  if (existsSync(PRIV)) {
    console.error(`${PRIV} existiert bereits. Abbruch, damit ausgestellte Lizenzen gültig bleiben.`);
    process.exit(1);
  }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(PRIV, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
  writeFileSync(
    PUB_TS,
    `/**\n * Öffentlicher Schlüssel zur Prüfung von Lizenzschlüsseln (erzeugt mit npm run license:keys).\n */\nexport const LICENSE_PUBLIC_KEY_PEM: string | null = ${JSON.stringify(pem)};\n`,
  );
  console.log(`Schlüsselpaar erzeugt. Privater Schlüssel: ${PRIV} (sicher aufbewahren!)`);
} else if (cmd === 'issue') {
  const [licensee, expiresAt = null, edition = 'standard'] = args;
  if (!licensee) {
    console.error('Aufruf: npm run license:issue -- "Firma GmbH" [JJJJ-MM-TT] [Edition]');
    process.exit(1);
  }
  const payload = { id: randomUUID(), licensee, edition, issuedAt: new Date().toISOString().slice(0, 10), expiresAt };
  const body = `SDERP1.${b64url(JSON.stringify(payload))}`;
  const sig = sign(null, Buffer.from(body), createPrivateKey(readFileSync(PRIV)));
  console.log(`${body}.${b64url(sig)}`);
} else {
  console.error('Befehle: keys | issue');
  process.exit(1);
}
