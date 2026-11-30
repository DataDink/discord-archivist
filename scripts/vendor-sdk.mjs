// Bundles the official Anthropic SDK into a single browser-ready file so the
// extension itself needs no build step and no node_modules.
// Run with: npm run vendor
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sdkDir = path.join(root, 'node_modules/@anthropic-ai/sdk');
const { version } = JSON.parse(fs.readFileSync(path.join(sdkDir, 'package.json'), 'utf8'));
const outfile = path.join(root, 'extension/vendor/anthropic-sdk.js');

await build({
  stdin: {
    contents: "export { default, default as Anthropic } from '@anthropic-ai/sdk';\n",
    resolveDir: root,
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome120',
  outfile,
  legalComments: 'inline',
  banner: {
    js: `/* @anthropic-ai/sdk ${version} - the official Anthropic SDK, bundled unmodified with esbuild.\n   License: see anthropic-sdk.LICENSE.txt next to this file.\n   Source: https://github.com/anthropics/anthropic-sdk-typescript\n   Rebuild with: npm run vendor */`,
  },
  logLevel: 'info',
});

fs.copyFileSync(path.join(sdkDir, 'LICENSE'), path.join(root, 'extension/vendor/anthropic-sdk.LICENSE.txt'));
console.log(`Vendored @anthropic-ai/sdk ${version} -> ${path.relative(root, outfile)}`);
