// better-sqlite3 ist ein natives Modul. Für die App wird es für Electron gebaut,
// für die Tests für Node. Dieses Skript baut es bei Bedarf für Node zurück.
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
const require = createRequire(import.meta.url);
try {
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  console.log('better-sqlite3 wird für Node neu gebaut …');
  execSync('npm rebuild better-sqlite3', { stdio: 'inherit' });
}
