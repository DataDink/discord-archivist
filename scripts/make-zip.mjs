// Builds the shareable ZIP: dist/discord-archivist-v<version>.zip
// It contains one folder, "discord-archivist", which is what people pick in
// Chrome's "Load unpacked". Run with: npm run zip
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'extension');
const { version } = JSON.parse(fs.readFileSync(path.join(source, 'manifest.json'), 'utf8'));

const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-archivist-zip-'));
const folder = path.join(staging, 'discord-archivist');
fs.cpSync(source, folder, { recursive: true, filter: (file) => path.basename(file) !== '.DS_Store' });
// The shared folder carries the license too.
if (fs.existsSync(path.join(root, 'LICENSE'))) fs.copyFileSync(path.join(root, 'LICENSE'), path.join(folder, 'LICENSE.txt'));

const outDir = path.join(root, 'dist');
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, `discord-archivist-v${version}.zip`);
fs.rmSync(out, { force: true });

execFileSync('zip', ['-r', '-X', '-q', out, 'discord-archivist'], { cwd: staging });
fs.rmSync(staging, { recursive: true, force: true });

const kb = Math.round(fs.statSync(out).size / 1024);
console.log(`${path.relative(root, out)} (${kb} KB)`);
