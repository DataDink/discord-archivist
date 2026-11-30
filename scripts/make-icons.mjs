// Renders the extension icons (PNG) from one inline SVG using a local Chrome.
// Run with: node scripts/make-icons.mjs   (only needed if the icon design changes)
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChrome } from './find-chrome.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'extension/icons');

const svg = (size) => `
<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 128 128">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#2f3136"/>
      <stop offset="1" stop-color="#1b1c1f"/>
    </linearGradient>
    <linearGradient id="page" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#f7cf82"/>
      <stop offset="1" stop-color="#e2a445"/>
    </linearGradient>
  </defs>
  <rect x="6" y="6" width="116" height="116" rx="28" fill="url(#bg)"/>
  <rect x="6.75" y="6.75" width="114.5" height="114.5" rx="27.25" fill="none" stroke="#e9b458" stroke-opacity=".55" stroke-width="1.5"/>
  <path d="M61 43C51 35 37 33 25 36.5V91c12-3.500 26-1.500 36 6.500Z" fill="url(#page)"/>
  <path d="M67 43c10-8 24-10 36-6.500V91c-12-3.500-26-1.500-36 6.500Z" fill="url(#page)"/>
  <g stroke="#7a4d0c" stroke-opacity=".55" stroke-width="3.2" stroke-linecap="round" fill="none">
    <path d="M34 51c6-1 12-.2 18 2.600"/>
    <path d="M34 63c6-1 12-.2 18 2.600"/>
    <path d="M34 75c6-1 12-.2 18 2.600"/>
    <path d="M76 53.600c6-2.800 12-3.600 18-2.600"/>
    <path d="M76 65.600c6-2.800 12-3.600 18-2.600"/>
    <path d="M76 77.600c6-2.800 12-3.600 18-2.600"/>
  </g>
</svg>`;

const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true });
const page = await browser.newPage();
fs.mkdirSync(outDir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  await page.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
  await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${svg(size)}</body></html>`);
  await page.screenshot({ path: path.join(outDir, `icon${size}.png`), omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  console.log(`icon${size}.png`);
}
await browser.close();
