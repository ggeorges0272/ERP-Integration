// Kopiert statische Dateien der Oberfläche nach dist/ und baut die Oberfläche.
import { cpSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
mkdirSync('dist/renderer', { recursive: true });
for (const f of ['index.html', 'styles.css']) cpSync(`src/renderer/${f}`, `dist/renderer/${f}`);
execSync('npx tsc -p tsconfig.renderer.json', { stdio: 'inherit' });
