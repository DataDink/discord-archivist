// Locates a Chrome that can load unpacked extensions from the command line
// (Chrome for Testing or Chromium; regular Chrome no longer allows it).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const cache = path.join(os.homedir(), '.cache/puppeteer/chrome');
  if (fs.existsSync(cache)) {
    for (const version of fs.readdirSync(cache).sort().reverse()) {
      const candidates = [
        path.join(cache, version, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(cache, version, 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(cache, version, 'chrome-linux64/chrome'),
        path.join(cache, version, 'chrome-win64/chrome.exe'),
      ];
      const found = candidates.find((p) => fs.existsSync(p));
      if (found) return found;
    }
  }
  throw new Error('No Chrome for Testing found. Install one with "npx @puppeteer/browsers install chrome@stable" or set CHROME_PATH.');
}
