// End-to-end test: loads the real extension into Chrome for Testing and drives
// it against the local mock of Discord and the Claude API (mock-server.mjs),
// and against a stand-in for the Claude Code CLI (test/bridge/fake-claude.mjs)
// reached through Chrome's real native-messaging channel.
// Nothing here touches the real discord.com, api.anthropic.com or a real sign-in.
//
// Run with: npm run test:e2e        (takes about three minutes; the scan is slow on purpose)

import puppeteer from 'puppeteer-core';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChrome } from '../../scripts/find-chrome.mjs';
import { dayHeader, dayKey, timeKey } from '../../extension/src/shared/transcript.js';
import { API_KEY, CH_FORUM, CH_LOGS, CH_LORE, CH_SECRET, GUILD, USER_TOKEN, startMockServer } from './mock-server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const extensionDir = path.join(root, 'extension');
const outDir = path.join(here, 'output');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const WIDTH = 1280;
const HEIGHT = 800;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;

function step(name) {
  console.log(`\n== ${name}`);
}
function check(condition, description, detail) {
  if (!condition) throw new Error(`CHECK FAILED: ${description}${detail !== undefined ? `\n   got: ${typeof detail === 'string' ? detail : JSON.stringify(detail, null, 1)}` : ''}`);
  passed++;
  console.log(`   ok  ${description}`);
}
async function waitFor(fn, { timeout = 30000, interval = 250, what = 'condition' } = {}) {
  const start = Date.now();
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    if (Date.now() - start > timeout) throw new Error(`Timed out after ${timeout}ms waiting for ${what} (last: ${JSON.stringify(last)})`);
    await sleep(interval);
  }
}

// A throwaway browser profile, so the test can register the Claude Code bridge
// for this browser only, and a throwaway folder for the bridge's own files.
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'da-e2e-profile-'));
const bridgeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'da-e2e-bridge-'));
const fakeClaude = path.join(root, 'test/bridge/fake-claude.mjs');
const fakeLog = path.join(bridgeHome, 'runs.jsonl');
// While this file exists, the stand-in Claude Code behaves as its contents say ("expired").
const fakeState = path.join(bridgeHome, 'sign-in-state');
const fakeRuns = () => (fs.existsSync(fakeLog) ? fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);

const server = await startMockServer();
const browser = await puppeteer.launch({
  executablePath: findChrome(),
  headless: true,
  userDataDir: profileDir,
  env: { ...process.env, FAKE_CLAUDE_LOG: fakeLog, FAKE_CLAUDE_STATE: fakeState },
  defaultViewport: { width: WIDTH, height: HEIGHT, deviceScaleFactor: 2 },
  args: [
    `--disable-extensions-except=${extensionDir}`,
    `--load-extension=${extensionDir}`,
    `--host-resolver-rules=MAP discord.com 127.0.0.1:${server.port}, MAP api.anthropic.com 127.0.0.1:${server.port}, MAP claude.ai 127.0.0.1:${server.port}`,
    '--ignore-certificate-errors',
    '--no-first-run',
    '--no-default-browser-check',
  ],
});

const problems = [];
function watch(page, label) {
  page.on('pageerror', (error) => problems.push(`[${label}] uncaught: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    // Expected: the browser logs failed HTTP responses that the tests provoke on purpose.
    if (/Failed to load resource/.test(text)) return;
    problems.push(`[${label}] console.error: ${text}`);
  });
}

let page;
const panelFrame = () => page.frames().find((f) => f.url().startsWith('chrome-extension://') && f.url().includes('/panel/panel.html'));
const panelText = () => panelFrame().evaluate(() => document.body.innerText);
const rpc = (name, args) => panelFrame().evaluate((n, a) => chrome.runtime.sendMessage({ da: n, args: a || {} }).then((r) => r.result), name, args);
const historyRequests = () => server.log.discord.filter((r) => r.path.includes('/messages'));
const posts = () => server.log.anthropic.filter((r) => r.method === 'POST' && r.path.startsWith('/v1/messages'));
const argAfter = (run, name) => run.args[run.args.indexOf(name) + 1];
const chatRuns = () => fakeRuns().filter((run) => !run.system.includes('reference catalog'));
const catalogRuns = () => fakeRuns().filter((run) => run.system.includes('reference catalog'));
const catalogOf = async () => rpc('catalog.get', { campaignId: (await rpc('state')).campaigns[0].id });
const notesOf = async () => (await rpc('notes.get', { campaignId: (await rpc('state')).campaigns[0].id })).notes;
const NOTE_TOOLS_ALLOWED = 'mcp__archive__write_note,mcp__archive__delete_note';
async function askInPanel(text) {
  await panelFrame().type('.composer textarea', text);
  await panelFrame().focus('.composer textarea');
  await page.keyboard.press('Enter');
}
const answerCount = () => panelFrame().evaluate(() => document.querySelectorAll('.turn.assistant .meta').length);
const lastAnswer = () => panelFrame().evaluate(() => [...document.querySelectorAll('.turn.assistant')].pop().querySelector('.md').innerText);
const lastMeta = () => panelFrame().evaluate(() => [...document.querySelectorAll('.turn.assistant .meta')].pop().innerText);

async function clickByText(selector, text) {
  const ok = await panelFrame().evaluate(
    (sel, t) => {
      const el = [...document.querySelectorAll(sel)].find((e) => e.textContent.trim().includes(t) && !e.disabled);
      if (!el) return false;
      el.click();
      return true;
    },
    selector,
    text,
  );
  if (!ok) throw new Error(`Nothing clickable matching ${selector} with text "${text}".\nPanel says:\n${await panelText()}`);
}
async function setValue(selector, value) {
  await panelFrame().evaluate(
    (sel, v) => {
      const el = document.querySelector(sel);
      if (!el) throw new Error(`No element ${sel}`);
      el.focus();
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    },
    selector,
    value,
  );
}
async function shot(name) {
  await page.screenshot({ path: path.join(outDir, `${name}.png`) });
}
async function gotoChannel(channelId) {
  // The way Discord's own router changes pages: no reload.
  await page.evaluate((p) => {
    history.pushState({}, '', p);
    window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
  }, `/channels/${GUILD}/${channelId}`);
}
async function openPanel() {
  await page.waitForSelector('#discord-archivist-root', { timeout: 15000 });
  await sleep(1200); // the launcher appears on the content script's first tick
  await page.mouse.click(WIDTH - 15, Math.round(HEIGHT * 0.38) + 23);
  await waitFor(() => panelFrame(), { what: 'the panel frame' });
  await waitFor(() => panelFrame().evaluate(() => !!document.querySelector('.header') && !document.querySelector('.view:not([hidden]) .empty p')?.textContent.includes('Opening the archive')), { what: 'the panel to finish loading' });
  await sleep(400);
}
async function waitForChannel(channelId, predicate, what, timeout = 150000) {
  return waitFor(
    async () => {
      const state = await rpc('state');
      const channel = state.channels.find((c) => c.id === channelId);
      return channel && predicate(channel, state) ? channel : null;
    },
    { timeout, interval: 500, what },
  );
}

try {
  // ------------------------------------------------------------------------
  step('Install: the welcome page opens');
  const welcomeTarget = await browser.waitForTarget((t) => t.url().includes('/welcome/welcome.html'), { timeout: 20000 });
  const welcome = await welcomeTarget.page();
  watch(welcome, 'welcome');
  await welcome.waitForSelector('ol.steps li');
  check((await welcome.$$('ol.steps li')).length === 5, 'welcome page lists the five setup steps');
  await welcome.screenshot({ path: path.join(outDir, '00-welcome.png'), fullPage: true });
  await welcome.close();

  // ------------------------------------------------------------------------
  step('Discord page: launcher appears and opens the panel (under a strict page security policy)');
  page = await browser.newPage();
  watch(page, 'discord tab');
  await page.goto(`https://discord.com/channels/${GUILD}/${CH_LOGS}`, { waitUntil: 'load' });
  await openPanel();
  check(true, 'clicking the launcher opened the Archivist panel inside the page');
  check(/Connect Claude/.test(await panelText()), 'first run asks to connect Claude');
  await shot('01-connect-claude');

  // ------------------------------------------------------------------------
  step('Claude subscription: the panel explains the one-time setup and then connects by itself');
  const firstRun = await panelText();
  check(/No API key needed/.test(firstRun) && /Set up the bridge/.test(firstRun) && /install\.mjs/.test(firstRun), 'first run explains how to connect a Claude subscription', firstRun);
  // What the person does once in a terminal (here pointed at a stand-in for Claude Code).
  execFileSync(process.execPath, [path.join(extensionDir, 'bridge/install.mjs'), '--home', bridgeHome, '--manifest-dir', path.join(profileDir, 'NativeMessagingHosts'), '--claude-command', `${process.execPath},${fakeClaude}`]);
  await waitFor(async () => /Nothing archived yet/.test(await panelText()), { what: 'the panel to notice the bridge', timeout: 40000 });
  check(true, 'after the installer runs, the panel connects on its own (no reload, no key)');
  check(fakeRuns().length === 0, 'checking the connection asks Claude nothing');

  // ------------------------------------------------------------------------
  step('Library: add the channel on screen to a new campaign');
  await clickByText('button', 'Go to Library');
  await waitFor(async () => /On your screen now/.test(await panelText()) && /session-logs/.test(await panelText()), { what: 'the on-screen channel' });
  check(/Test Server/.test(await panelText()), 'shows the channel and server currently on screen');
  check(historyRequests().length === 0 && server.log.discord.length === 0, 'no Discord requests are made before the user adds a channel', server.log.discord);
  await setValue('input[aria-label="New campaign name"]', 'Curse of the Amulet');
  await clickByText('button', 'Add to archive');
  await waitForChannel(CH_LOGS, () => true, 'the channel to be added', 20000);
  check(true, 'channel added and queued');

  let sawScanning = false;
  let sawSlowDown = false;
  let midShot = false;
  const done = await waitFor(
    async () => {
      const text = await panelText();
      if (/Scanning #session-logs/.test(text)) {
        sawScanning = true;
        if (!midShot) {
          midShot = true;
          await shot('02-scanning');
        }
      }
      if (/Discord asked us to slow down/.test(text)) {
        if (!sawSlowDown) await shot('03-rate-limited');
        sawSlowDown = true;
      }
      const state = await rpc('state');
      const channel = state.channels.find((c) => c.id === CH_LOGS);
      return channel?.initialDone ? channel : null;
    },
    { timeout: 180000, interval: 700, what: 'the first scan to finish' },
  );
  check(sawScanning, 'panel showed scan progress');
  check(sawSlowDown, 'panel explained the pause when Discord answered 429');
  check(done.count === 259, 'all 259 real messages stored (the join notice was skipped)', done.count);
  check(done.sync === 'idle' && !done.error, 'channel is idle and healthy after the scan');
  check(done.threads?.length === 1 && done.threads[0].name === 'Loot split', 'thread found in the channel is offered', done.threads);

  const hist = historyRequests();
  check(hist.every((r) => r.auth === USER_TOKEN), 'every request carried the sign-in seen from the page');
  check(hist.length === 4 && hist.map((r) => r.status).join() === '200,429,200,200', 'four history requests: page, rate-limit, retried page, last page', hist.map((r) => `${r.status} ${r.path}`));
  check(/after=0$/.test(hist[0].path), 'the scan starts from the beginning of the channel');
  check(hist[1].path === hist[2].path, 'after the 429 the same page is asked for again (nothing skipped)');
  const gaps = hist.slice(1).map((r, i) => r.at - hist[i].at);
  check(gaps[0] >= 2300, `normal pace: ${gaps[0]}ms between the first two requests (at least ~2.4s)`);
  check(gaps[1] >= 29000, `after a 429 it waited ${Math.round(gaps[1] / 1000)}s before trying again (at least 30s)`);
  check(gaps[2] >= 4500, `and then continued at half speed: ${gaps[2]}ms between requests`);
  const meta = server.log.discord.filter((r) => !r.path.includes('/messages'));
  check(meta.length === 2, 'only two metadata requests were needed (channel, server)', meta.map((r) => r.path));
  await shot('04-library-ready');

  // ------------------------------------------------------------------------
  step('Library: add a second channel to the same campaign; refuse forums and channels without access');
  await gotoChannel(CH_LORE);
  await waitFor(async () => /lore/.test((await panelText()).split('Campaigns')[0]), { what: 'the panel to notice the channel change' });
  await clickByText('button', 'Add to archive');
  const lore = await waitForChannel(CH_LORE, (c) => c.initialDone, 'the second channel to finish');
  check(lore.count === 29, 'second channel archived', lore.count);
  const stateAfterLore = await rpc('state');
  check(stateAfterLore.campaigns.length === 1 && stateAfterLore.channels.every((c) => c.campaignId === stateAfterLore.campaigns[0].id), 'both channels are grouped in one campaign');
  check(server.log.discord.filter((r) => /\/guilds\//.test(r.path)).length === 1, 'the server name was not looked up twice');

  await gotoChannel(CH_FORUM);
  await waitFor(async () => /recaps/.test((await panelText()).split('Campaigns')[0]), { what: 'the forum to be on screen' });
  await clickByText('button', 'Add to archive');
  await waitFor(async () => /forum/i.test(await panelFrame().evaluate(() => document.querySelector('.toast.error')?.textContent || '')), { what: 'the forum explanation' });
  check(true, 'forum channels are refused with an explanation');

  await gotoChannel(CH_SECRET);
  await waitFor(async () => /gm-only/.test((await panelText()).split('Campaigns')[0]), { what: 'the private channel to be on screen' });
  await sleep(7500); // let the previous toast clear
  await clickByText('button', 'Add to archive');
  await waitFor(async () => /don't have access/.test(await panelFrame().evaluate(() => [...document.querySelectorAll('.toast.error')].map((e) => e.textContent).join(' '))), { what: 'the no-access explanation' });
  check((await rpc('state')).channels.length === 2, 'a channel Discord refuses is not added');
  await gotoChannel(CH_LOGS);

  // ------------------------------------------------------------------------
  step('Ask through the subscription: Claude Code answers from the whole archive');
  await clickByText('.tab', 'Ask');
  await waitFor(() => panelFrame().evaluate(() => !document.querySelector('.composer-wrap').hidden), { what: 'the composer' });
  await shot('05-ask-empty');
  const subQuestion = 'What does the Baron demand?';
  await askInPanel(subQuestion);
  await waitFor(async () => (await answerCount()) === 1, { what: 'the answer from Claude Code' });
  const subAnswer = await lastAnswer();
  check(/From the whole archive/.test(subAnswer) && /Baron demanded the amulet/.test(subAnswer), 'the answer streamed back from Claude Code is shown', subAnswer);
  check(/read the whole archive/.test(await lastMeta()) && /Fake 1/.test(await lastMeta()), 'the answer shows how it was produced', await lastMeta());
  const run1 = fakeRuns()[0];
  check(fakeRuns().length === 1 && run1.system.includes('Bob: The Baron greets us coldly and demands the amulet.') && run1.system.includes('===== #lore (Test Server) ====='), 'Claude Code received the campaign transcript');
  check(run1.prompt.startsWith(subQuestion) && /\(Sent .+\)/.test(run1.prompt), 'and the question as typed', run1.prompt);
  // One archived message holds a link to an earlier one. Claude cannot open an address, so it is given the place instead.
  const linked = server.data.messages[CH_LOGS][1];
  const linkedAddress = `https://discord.com/channels/${GUILD}/${CH_LOGS}/${linked.id}`;
  const pointer = `[link to #session-logs ${dayKey(Date.parse(linked.timestamp))} ${timeKey(Date.parse(linked.timestamp))}, Bob: "The Baron greets us coldly and demands the amulet."]`;
  const noteAt = run1.system.indexOf('Note for the archivist');
  check(run1.system.includes(`Alice: Note for the archivist: the background to all this is at ${pointer}`) && !run1.system.includes('discord.com/channels'), 'a link to an earlier message reaches Claude as a pointer to that message: channel, date, time, author and how it starts', run1.system.slice(noteAt, noteAt + 260));
  // Another message, a week on, is a reply to one from the first session.
  const [, , , warned] = server.data.messages[CH_LOGS];
  const replied = server.data.messages[CH_LOGS][46];
  const replyLine = `${timeKey(Date.parse(replied.timestamp))} Bob (replying to Alice on ${dayKey(Date.parse(warned.timestamp))} ${timeKey(Date.parse(warned.timestamp))}: "The hermit warned us about the cursed amulet last week."): For the archivist: this is the warning we keep coming back to.`;
  check(run1.system.includes(replyLine), 'a reply to an older message tells Claude which message it answers', run1.system.slice(run1.system.indexOf('For the archivist') - 140, run1.system.indexOf('For the archivist') + 70));
  check(argAfter(run1, '--tools') === '' && run1.args.includes('--no-session-persistence') && argAfter(run1, '--allowedTools') === NOTE_TOOLS_ALLOWED && run1.cwdEntries.length === 0, 'Claude Code ran with every built-in tool off (only the two note tools are allowed), no saved session, in an empty folder', run1.args);
  const notesAt = run1.system.indexOf('## Archivist Notes');
  check(notesAt > run1.system.indexOf('===== #lore (Test Server) =====') && run1.system.endsWith('(No notes are saved yet.)') && /write_note saves a note under a key/.test(run1.system.slice(notesAt)), "the prompt ends with the Archivist's own notes (none yet) and how to keep them", run1.system.slice(notesAt, notesAt + 200));
  check(posts().length === 0, 'nothing was sent with an API key');
  const subChip = await panelFrame().evaluate(() => {
    const el = document.querySelector('.cite');
    el?.click();
    return el?.textContent;
  });
  const baron = server.data.messages[CH_LOGS][1];
  check(subChip === `#session-logs ${dayKey(Date.parse(baron.timestamp))} ${timeKey(Date.parse(baron.timestamp))}`, 'its citation is a chip', subChip);
  await waitFor(() => page.evaluate(() => document.body.dataset.path).then((p) => p === `/channels/${GUILD}/${CH_LOGS}/${baron.id}`), { what: 'Discord to navigate to the cited message' });
  check(true, 'and clicking it jumps Discord to that message');
  await shot('05b-ask-subscription');
  await gotoChannel(CH_LOGS);

  // ------------------------------------------------------------------------
  step('Catalog: Claude reads the campaign once and lists who and what is in it');
  await clickByText('.tab', 'Catalog');
  await waitFor(async () => /A catalog for Curse of the Amulet/.test(await panelText()), { what: 'the catalog introduction' });
  check(/Claude will read 288 messages in 1 part/.test(await panelText()), 'the cost of building is shown before anything is read', await panelText());
  check(catalogRuns().length === 0, 'opening the tab asks Claude nothing');
  await shot('05c-catalog-intro');
  await clickByText('button', 'Build the catalog');
  await waitFor(async () => /Up to date with the archive/.test(await panelText()), { what: 'the catalog to be built', timeout: 40000 });
  const built = await catalogOf();
  const named = (name) => built.entities.find((e) => e.name === name);
  check(['Alice', 'Bob', 'Carol'].every((n) => named(n)?.kind === 'player') && !named('DiceBot'), 'the people who post are listed as players (the dice bot is not)', built.entities.map((e) => `${e.kind}:${e.name}`));
  check(named('The Baron')?.kind === 'npc' && named('The Baron').aliases.join() === 'His Lordship' && named('Blackwater Keep')?.kind === 'place' && named('The Amulet')?.kind === 'item', "entries from Claude's reply were added by kind (an alias that only repeats the name is dropped)", built.entities.map((e) => [e.kind, e.name, e.aliases]));
  check(named('Carol').summary === 'Hid the amulet in her boot.' && named('The Baron').links[0].to === 'Blackwater Keep', 'existing players are filled in and connections are kept');
  const catalogRun = catalogRuns()[0];
  check(catalogRun.prompt.includes('{"name":"Alice","kind":"player"}') && catalogRun.prompt.includes('Portion 1 of 1 of the logs:') && catalogRun.prompt.includes('Bob: The Baron greets us coldly'), 'Claude was given the known players and the logs, in one request');
  const reviewRuns = catalogRuns().slice(1);
  check(catalogRuns().length === 3 && /1\. Rikka \(\d+ messages\)\n   \[#session-logs \d{4}-\d{2}-\d{2}\] \w+: Session 1 note 7/.test(reviewRuns[0].prompt), 'a name that keeps coming up but got no entry (Rikka) was found locally and put to Claude with sample messages', reviewRuns.map((r) => r.prompt.slice(-600)));
  check(named('Rikka')?.kind === 'npc' && named('Rikka').tags.join() === 'smith', 'and was added to the catalog');
  check(/1\. The Hermit \(npc\): Warned the party about the amulet\./.test(reviewRuns[1].prompt) && named('The Hermit').tags.join() === 'hermit', 'an entry that came back without tags was sent for tagging');
  check(named('The Baron').tags.join() === 'noble,Blackwater', 'entries carry tags');
  check(argAfter(catalogRun, '--effort') === 'low' && catalogRun.maxThinking === '4000' && argAfter(catalogRun, '--tools') === '', 'catalog building runs with light thinking and no tools');
  check(/The first sentence says only what the thing is/.test(catalogRun.system), 'Claude is asked to open each description with what the thing is, for the index');
  const indexNote = await panelFrame().evaluate(() => document.querySelector('.view:not([hidden]) .index-note')?.textContent || '');
  check(/^With every question the Archivist gets an index of this catalog, about [\d.]+k? tokens: for each entry its names, the first sentence of its description and its main connections\.$/.test(indexNote), 'the tab says what the Archivist is given of the catalog, and how much that is', indexNote);

  const baronRow = await panelFrame().evaluate(() => {
    const row = [...document.querySelectorAll('.entity-row')].find((r) => r.querySelector('.entity-name')?.textContent.startsWith('The Baron'));
    const count = row?.querySelector('.entity-count')?.textContent;
    row?.click();
    return count;
  });
  check(Number(baronRow) >= 2, 'each entry shows how many messages mention it (counted locally)', baronRow);
  await waitFor(async () => /rules Blackwater Keep/.test(await panelText()) && /Go to first/.test(await panelText()), { what: 'the expanded entry' });
  await shot('05d-catalog-built');

  // Expanding or collapsing an entry must leave the list where it was scrolled
  // to. This uses real mouse clicks on purpose: the list jumped when the row
  // that was clicked held the focus, which a scripted click() does not give it.
  // The row is put at the very top of what is visible (just under its pinned
  // category header), where the browser's own scroll adjustment would
  // otherwise move the list as the entry opens.
  const catalogScroll = () => panelFrame().evaluate(() => Math.round(document.querySelector('.view:not([hidden]) .scroll').scrollTop));
  const firstRowExpanded = () => panelFrame().evaluate(() => document.querySelector('.view:not([hidden]) .entity-row').getAttribute('aria-expanded'));
  await panelFrame().evaluate(() => {
    const scroller = document.querySelector('.view:not([hidden]) .scroll');
    // Make the tab short enough that this small list has to scroll.
    scroller.style.flex = 'none';
    scroller.style.height = '160px';
    scroller.scrollTop += scroller.querySelector('.entity-row').getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.querySelector('.group-head').offsetHeight;
  });
  const scrolledTo = await catalogScroll();
  // Click where the row is, without the automatic scroll-into-view that element.click() does first.
  const clickFirstRow = async () => {
    const point = await (await panelFrame().$('.view:not([hidden]) .entity-row')).clickablePoint();
    await page.mouse.click(point.x, point.y);
  };
  await clickFirstRow();
  await waitFor(async () => (await firstRowExpanded()) === 'true', { what: 'the first entry to expand' });
  await sleep(300);
  const afterExpand = await catalogScroll();
  const focusKept = await panelFrame().evaluate(() => document.activeElement === document.querySelector('.view:not([hidden]) .entity-row'));
  await clickFirstRow();
  await waitFor(async () => (await firstRowExpanded()) === 'false', { what: 'the first entry to collapse' });
  await sleep(300);
  const afterCollapse = await catalogScroll();
  await panelFrame().evaluate(() => {
    const scroller = document.querySelector('.view:not([hidden]) .scroll');
    scroller.style.flex = '';
    scroller.style.height = '';
  });
  check(scrolledTo > 0 && afterExpand === scrolledTo && afterCollapse === scrolledTo, 'expanding and collapsing an entry leaves the list where it was scrolled to', { scrolledTo, afterExpand, afterCollapse });
  check(focusKept, 'and the keyboard focus stays on that entry');

  // ------------------------------------------------------------------------
  step('Catalog: each category can be put in a different order, and folded away');
  const namesIn = (kind) => panelFrame().evaluate((k) => [...document.querySelectorAll(`.catalog-group[data-kind="${k}"] .entity-name`)].map((n) => n.firstChild.textContent), kind);
  const sortBy = (id) =>
    panelFrame().evaluate((value) => {
      const select = document.querySelector('select[aria-label="Sort by"]');
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }, id);
  const directionLabel = () => panelFrame().evaluate(() => document.querySelector('.catalog-sort button').textContent);
  const stored = (keys) => panelFrame().evaluate((k) => chrome.storage.local.get(k), keys);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const group = (kind) =>
    panelFrame().evaluate((k) => {
      const el = document.querySelector(`.catalog-group[data-kind="${k}"]`);
      const head = el?.querySelector('.group-head');
      return el ? { collapsed: el.classList.contains('collapsed'), rows: el.querySelectorAll('.entity-row').length, head: head.textContent, expanded: head.getAttribute('aria-expanded') } : null;
    }, kind);

  const byMentions = await namesIn('npc');
  check(byMentions.length === 3 && (await directionLabel()) === 'Most first', 'the catalog starts with the most mentioned first', byMentions);
  await sortBy('name');
  check(same(await namesIn('npc'), ['The Baron', 'The Hermit', 'Rikka']) && same(await namesIn('player'), ['Alice', 'Bob', 'Carol']) && (await directionLabel()) === 'A to Z', 'by name, each category is in alphabetical order (a leading "The" is not counted)', await namesIn('npc'));
  await clickByText('.catalog-sort button', 'A to Z');
  check(same(await namesIn('npc'), ['Rikka', 'The Hermit', 'The Baron']) && same(await namesIn('player'), ['Carol', 'Bob', 'Alice']) && (await directionLabel()) === 'Z to A', 'the order can be reversed', await namesIn('npc'));
  await sortBy('recent');
  const whenLabels = await panelFrame().evaluate(() => [...document.querySelectorAll('.catalog-group[data-kind="npc"] .entity-count')].map((n) => `${n.title}: ${n.textContent}`));
  check((await directionLabel()) === 'Newest first' && whenLabels.length > 0 && whenLabels.every((t) => /^Latest mention: .*\d{4}/.test(t)), 'by latest mention, each entry shows that date; a new order starts in its usual direction', whenLabels);
  check(same(await stored(['catalogSort', 'catalogReverse']), { catalogReverse: false, catalogSort: 'recent' }), 'the chosen order is remembered', await stored(['catalogSort', 'catalogReverse']));
  await shot('05e-catalog-sorted');
  await sortBy('mentions');
  check(same(await namesIn('npc'), byMentions), 'and back to most mentioned first');

  await clickByText('.group-head', 'Non-player characters');
  let npcs = await group('npc');
  check(npcs.collapsed && npcs.rows === 0 && npcs.expanded === 'false' && npcs.head === 'Non-player characters (3)' && (await group('player')).rows === 3, 'a category folds away, leaving its header and count; the others stay as they were', npcs);
  check(same((await stored(['catalogCollapsed'])).catalogCollapsed, ['npc']), 'which categories are folded is remembered');
  await shot('05f-catalog-folded');
  await setValue('input[aria-label="Filter the catalog"]', 'hermit');
  npcs = await group('npc');
  check(npcs && !npcs.collapsed && same(await namesIn('npc'), ['The Hermit']) && npcs.head === 'Non-player characters (1)', 'filtering shows matches even in a folded category', npcs);
  await setValue('input[aria-label="Filter the catalog"]', '');
  check((await group('npc')).collapsed, 'and clearing the filter folds it away again');
  await clickByText('.group-head', 'Non-player characters');
  npcs = await group('npc');
  check(!npcs.collapsed && npcs.rows === 3 && npcs.expanded === 'true' && same((await stored(['catalogCollapsed'])).catalogCollapsed, []), 'the category opens again', npcs);

  step('Catalog: an entry can be corrected by hand');

  await clickByText('.entity.open button', 'Edit');
  check(/The Archivist is given the names, the first sentence of the description and the main connections\./.test(await panelFrame().evaluate(() => document.querySelector('.entity-form .form-note')?.textContent || '')), 'the form says which part of an entry the Archivist is given');
  await setValue('.entity-form textarea[aria-label="Summary"]', 'Baron Aldric Vey, lord of Blackwater Keep. Corrected by the GM.');
  await clickByText('.entity-form button', 'Save');
  await waitFor(async () => (await catalogOf()).entities.find((e) => e.name === 'The Baron')?.edited === true, { what: 'the corrected entry to be saved' });
  check((await catalogOf()).entities.find((e) => e.name === 'The Baron').summary.startsWith('Baron Aldric Vey'), 'a correction is saved and marked as checked');

  // The entry stays expanded after saving; expand it only if it is not.
  await panelFrame().evaluate(() => {
    if (!document.querySelector('.entity.open .entity-detail')) [...document.querySelectorAll('.entity-row')].find((r) => r.querySelector('.entity-name')?.textContent.startsWith('The Baron')).click();
  });
  await waitFor(() => panelFrame().evaluate(() => !!document.querySelector('.entity.open .entity-detail')), { what: 'the entry to be expanded' });
  check(/checked by you/.test(await panelText()), 'the corrected entry is marked as checked by you');
  await clickByText('.entity.open button', 'Ask about');
  await waitFor(() => panelFrame().evaluate(() => document.querySelector('.composer textarea').value.includes('The Baron')), { what: 'the question to be filled in on the Ask tab' });
  check(true, '"Ask about" opens the Ask tab with a question ready');
  await setValue('.composer textarea', '');

  step('Ask through the subscription: large-archive mode uses the local lookup tools');
  await panelFrame().evaluate(() => chrome.storage.local.set({ readMode: 'search' }));
  await sleep(500);
  await askInPanel(`Where is the amulet now? Start from ${linkedAddress}`);
  await waitFor(async () => (await answerCount()) === 2, { what: 'the searched answer from Claude Code' });
  const searched = await lastAnswer();
  check(/Let me check the archive\./.test(searched) && /After searching \(search_messages, read_messages, write_note, delete_note\)/.test(searched) && /amulet/.test(searched), 'Claude Code reached the archive lookups and answered from a real search result', searched);
  check(/1 lookup/.test(await lastMeta()), 'the answer shows it used one lookup', await lastMeta());
  const run2 = chatRuns()[1];
  const catalogSent = run2.system.slice(run2.system.indexOf('## Catalog of people, places and things'), run2.system.indexOf('## What is archived'));
  check(run2.system.includes('## Catalog of people, places and things') && catalogSent.includes('\n- The Baron (also: His Lordship): Baron Aldric Vey, lord of Blackwater Keep | rules Blackwater Keep\n') && /### Index by tag\n- Blackwater: /.test(catalogSent), 'the Archivist is given the catalog as an index: names, what each entry is in a line, its connections, and a tag index', catalogSent.slice(0, 1600));
  check(catalogSent.includes('\n- The Amulet (also: cursed amulet): Wanted by the Baron; said to be cursed | hidden by Carol\n') && catalogSent.includes('\n- Carol: Hid the amulet in her boot\n'), 'every entry is there in that form', catalogSent.slice(0, 1600));
  check(!catalogSent.includes('Corrected by the GM') && !/\{noble|\d+ mentions?,/.test(catalogSent) && /It is brief on purpose and it is not a record/.test(catalogSent), 'the rest of a description, the tags on each entry and the mention counts are left out, and the Archivist is told to go to the messages for more');
  check(argAfter(run2, '--allowedTools') === `mcp__archive__search_messages,mcp__archive__read_messages,${NOTE_TOOLS_ALLOWED}` && argAfter(run2, '--tools') === '', 'only the two archive lookups and the two note tools are allowed');
  check(!run2.system.includes('Bob: The Baron greets') && /Activity calendar/.test(run2.system), 'the transcript itself is not sent in this mode');
  check(run2.prompt.includes('Earlier in this conversation') && run2.prompt.includes(subQuestion) && run2.prompt.includes('demanded the amulet'), 'the earlier exchange is passed along');
  check(run2.prompt.includes(`Where is the amulet now? Start from ${pointer}`) && !run2.prompt.includes('discord.com/channels'), 'a link pasted into the question is explained to Claude the same way', run2.prompt.slice(-400));
  check(/To follow a link pointer, or a reply to an older message, call read_messages/.test(run2.system) && /About links and replies:/.test(run2.system), 'and Claude is told how to follow such a pointer with the lookup tools');
  check(await panelFrame().evaluate((address) => [...document.querySelectorAll('.turn.user .bubble')].pop().textContent.endsWith(address), linkedAddress), 'while the panel still shows the question as it was typed');
  await panelFrame().evaluate(() => chrome.storage.local.set({ readMode: 'auto' }));
  await sleep(500);

  // ------------------------------------------------------------------------
  step('Notes: the Archivist keeps what it is told, for later conversations');
  check((await notesOf()).length === 0, 'no notes to begin with');
  await askInPanel("Remember that the Baron's first name is Aldric.");
  await waitFor(async () => (await answerCount()) === 3, { what: 'the answer after noting' });
  check(/Saved the note "the Baron's first name"\. \(Tools: write_note, delete_note\.\)/.test(await lastAnswer()), "Claude Code reached the note tools (and, reading the whole archive, only those)", await lastAnswer());
  const firstNote = { key: "the Baron's first name", text: "the Baron's first name is Aldric.", source: 'the user' };
  // Once a note's time is known (`at`), it must stay exactly that.
  const sameNote = (note, wanted) => !!note && note.key === wanted.key && note.text === wanted.text && note.source === wanted.source && (wanted.at ? note.at === wanted.at : Math.abs(note.at - Date.now()) < 60000);
  const kept = await notesOf();
  check(kept.length === 1 && sameNote(kept[0], firstNote), 'the note is stored by the extension, with its source and the time it was made', kept);
  firstNote.at = kept[0].at;
  check(/read the whole archive/.test(await lastMeta()) && /updated 1 note/.test(await lastMeta()), 'the answer says a note was updated', await lastMeta());
  const firstNoteLine = `the Baron's first name [as-of ${dayKey(kept[0].at)}, the user]: the Baron's first name is Aldric.`;

  // ------------------------------------------------------------------------
  step('Signing in again: when Claude Code’s sign-in has expired, it is renewed from the panel');
  fs.writeFileSync(fakeState, 'expired');
  await askInPanel('And who warned us about it?');
  await waitFor(async () => /sign-in has expired/.test(await panelText()), { what: 'the expired sign-in to be reported' });
  check(await panelFrame().evaluate(() => [...document.querySelectorAll('.notice button')].some((b) => b.textContent.trim() === 'Sign in again')), 'an answer that fails because the sign-in has expired offers to sign in again');
  check((await answerCount()) === 3, 'and nothing is added to the conversation');
  const pagesBefore = (await browser.pages()).length;
  await clickByText('.notice button', 'Sign in again');
  // The panel moves to Settings and the helper starts Claude Code's own sign-in. Its page opens
  // in a new tab; the mock of claude.ai approves at once and sends the browser back to the
  // address Claude Code is listening on.
  await waitFor(() => server.log.claude.length >= 1, { what: "Claude's sign-in page to be opened" });
  const signInPath = server.log.claude[0].path;
  check(signInPath.startsWith('/oauth/authorize?') && /redirect_uri=http%3A%2F%2Flocalhost%3A\d+%2Fcallback/.test(signInPath), 'the sign-in page Claude Code named is opened in a browser tab', signInPath);
  let sawToast = false;
  await waitFor(
    async () => {
      sawToast ||= /Claude Code is signed in again/.test(await panelFrame().evaluate(() => [...document.querySelectorAll('.toast')].map((e) => e.textContent).join(' ')));
      return !fs.existsSync(fakeState) && sawToast;
    },
    { what: 'the sign-in to finish' },
  );
  check(true, 'Claude Code finishes its own sign-in when the browser comes back, and the panel says so');
  const settingsText = await panelText();
  check(/Connected: Claude Code 9\.9\.9, Max plan/.test(settingsText) && !/sign-in page is open|Starting Claude Code/.test(settingsText) && /Sign in again/i.test(settingsText), 'Settings shows the connection, with the button to sign in again', settingsText.slice(0, 400));
  const openTabs = await browser.pages();
  const signInTab = openTabs.find((p) => /^http:\/\/localhost:\d+\/callback/.test(p.url()));
  check(openTabs.length === pagesBefore + 1 && !!signInTab && server.log.claude.length === 1, 'all of it in one new tab', openTabs.map((p) => p.url()));
  await signInTab.close();
  await page.bringToFront();
  await clickByText('.tab', 'Ask');
  await clickByText('.notice button', 'Try again');
  await waitFor(async () => (await answerCount()) === 4, { what: 'the answer after signing in again' });
  check(/Baron demanded the amulet/.test(await lastAnswer()), 'and the question is answered once signed in again');
  const afterNote = chatRuns().pop();
  check(afterNote.system.endsWith(`\n\n${firstNoteLine}`) && afterNote.system.indexOf('## Archivist Notes') > afterNote.system.indexOf('===== #lore (Test Server) ====='), 'the note from before is now part of what Claude is given, as "key [as-of date, source]: text" at the end of the prompt', afterNote.system.slice(-200));

  // ------------------------------------------------------------------------
  step('Switching to an API key instead: a bad key is rejected, a good key is saved');
  await clickByText('.tab', 'Settings');
  await waitFor(async () => /Connected: Claude Code 9\.9\.9, Max plan/.test(await panelText()), { what: 'the connected subscription in Settings' });
  check(true, 'Settings shows the connected subscription');
  await shot('06a-settings-subscription');
  await panelFrame().evaluate(() => {
    const select = document.querySelector('select[aria-label="Answer with"]');
    select.value = 'api';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await waitFor(() => panelFrame().evaluate(() => !!document.querySelector('input[type=password]')), { what: 'the key field' });
  await setValue('input[type=password]', 'sk-ant-wrong');
  await clickByText('button', 'Save key');
  await waitFor(async () => /rejected the API key/.test(await panelText()), { what: 'the bad-key message' });
  check(true, 'bad key shows a clear error and is not saved');
  await setValue('input[type=password]', API_KEY);
  await clickByText('button', 'Save key');
  await waitFor(async () => /Key saved/.test(await panelText()), { what: 'the saved key' });
  check(true, 'good key accepted');
  await clickByText('.tab', 'Ask');
  await clickByText('.context-line button', 'New chat');

  // ------------------------------------------------------------------------
  step('Ask with an API key: a small campaign is read in full, in one cached request');
  await waitFor(async () => /Curse of the Amulet/.test(await panelText()), { what: 'the chat welcome' });
  const question = 'What does the Baron want from us?';
  await askInPanel(question);
  await waitFor(() => panelFrame().evaluate(() => document.querySelectorAll('.turn.assistant .meta').length === 1), { what: 'the first answer' });
  const firstAnswer = await panelFrame().evaluate(() => document.querySelector('.turn.assistant .md').innerText);
  check(/Baron/.test(firstAnswer) && /hermit called it cursed/.test(firstAnswer), 'the streamed answer is shown, rendered as Markdown');
  check(await panelFrame().evaluate(() => !!document.querySelector('.turn.assistant .md h4') && document.querySelectorAll('.turn.assistant .md li').length === 2 && !!document.querySelector('.turn.assistant .md strong')), 'headings, bold and lists render');

  const first = posts()[0];
  check(posts().length === 1, 'exactly one request to Claude for this question', posts().length);
  check(first.path.startsWith('/v1/messages') && first.headers.authorization === `Bearer ${API_KEY}` && first.headers['anthropic-version'] === '2026-10-21', 'sent with the saved key via the official SDK (current API version)', { path: first.path, version: first.headers['anthropic-version'] });
  check(String(first.headers['anthropic-beta']).includes('server-side-fallback-2026-07-01') && first.body.fallbacks === 'default' && first.body.betas === undefined, 'refusal fallback is enabled', { beta: first.headers['anthropic-beta'], fallbacks: first.body.fallbacks });
  check(first.body.model === 'claude-opus-5-5' && first.body.thinking?.type === 'adaptive' && first.body.output_config?.effort === 'medium' && first.body.stream === true, 'model, adaptive thinking, effort and streaming are set', { model: first.body.model, thinking: first.body.thinking, output_config: first.body.output_config });
  check(first.body.tools?.map((t) => t.name).join() === 'write_note,delete_note' && first.body.tools.every((t) => t.eager_input_streaming === true), 'in whole-archive mode the only tools are the two note tools', first.body.tools);
  check(first.body.system.map((b) => b.text).join('\n').includes('## Catalog of people, places and things'), 'the catalog is included with API-key questions too');
  const systemText = first.body.system.map((b) => b.text).join('\n');
  check(systemText.includes('===== #session-logs (Test Server) =====') && systemText.includes('===== #lore (Test Server) ====='), 'both channels of the campaign are in the prompt');
  const logs = server.data.messages[CH_LOGS];
  const at = (i) => timeKey(Date.parse(logs[i].timestamp));
  const expectedOpening = `${dayHeader(Date.parse(logs[0].timestamp))}\n${at(0)} Alice: We arrive at Blackwater Keep at dusk.\n${at(1)} Bob: The Baron greets us coldly and demands the amulet.\n${at(2)} Carol (replying to Bob): I hide the amulet in my boot and smile.`;
  const logsStart = systemText.indexOf('===== #session-logs');
  check(systemText.includes(expectedOpening), 'transcript format: day header, local times, authors, replies', systemText.slice(logsStart, logsStart + 420));
  check(systemText.includes(`${at(4)} DiceBot: \n  [embed] Stealth check - 1d20 + 3 = 17`), 'bot embeds are included', systemText.slice(systemText.indexOf('DiceBot') - 10, systemText.indexOf('DiceBot') + 120));
  check(systemText.includes('Hey @Bob, your turn.') && !systemText.includes('joined'), 'mentions are resolved to names');
  check(systemText.includes(`the background to all this is at ${pointer}`) && !systemText.includes('discord.com/channels'), 'links to earlier messages are pointers here too', systemText.slice(systemText.indexOf('Note for the archivist'), systemText.indexOf('Note for the archivist') + 260));
  check(first.body.system.length === 3 && first.body.system[1].cache_control?.type === 'ephemeral' && first.body.cache_control?.type === 'ephemeral', 'the archive part of the prompt is marked for caching');
  check(!first.body.system[2].cache_control && first.body.system[2].text.startsWith('## Archivist Notes\n') && first.body.system[2].text.endsWith(`\n\n${firstNoteLine}`) && !first.body.system[1].text.includes('Archivist Notes'), 'the note made through the subscription survived the new chat and follows the cached part, so a new note does not cost a re-read of the archive', first.body.system[2].text.slice(-200));
  check(first.body.messages.length === 1 && first.body.messages[0].content[0].text === question, 'the question is sent as typed');

  step('Ask: citations jump to the message in Discord');
  const chip = await panelFrame().evaluate(() => {
    const el = document.querySelector('.cite');
    el?.click();
    return el?.textContent;
  });
  const citedTs = Date.parse(logs[1].timestamp);
  check(chip === `#session-logs ${dayKey(citedTs)} ${timeKey(citedTs)}`, 'the citation became a chip', chip);
  const cited = server.data.messages[CH_LOGS][1].id;
  await waitFor(() => page.evaluate(() => document.body.dataset.path).then((p) => p === `/channels/${GUILD}/${CH_LOGS}/${cited}`), { what: 'Discord to navigate to the cited message' });
  check(true, "clicking it navigated Discord's own router to that exact message");
  await shot('06-ask-answer');

  // ------------------------------------------------------------------------
  step('Ask: in search mode Claude uses the local lookup tools');
  await clickByText('.tab', 'Settings');
  await waitFor(async () => /How the Archivist reads/i.test(await panelText()), { what: "settings" });
  await panelFrame().evaluate(() => {
    const select = [...document.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.value === 'search'));
    select.value = 'search';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await shot('07-settings');
  await clickByText('.tab', 'Ask');
  const followUp = `And where is the amulet now? See ${linkedAddress}`;
  await panelFrame().type('.composer textarea', followUp);
  await panelFrame().focus('.composer textarea');
  await page.keyboard.press('Enter');
  await waitFor(() => panelFrame().evaluate(() => document.querySelectorAll('.turn.assistant .meta').length === 2), { what: 'the second answer' });
  check(posts().length === 3, 'two more requests: one that asks for a lookup, one that answers', posts().length);
  const [, lookupRequest, answerRequest] = posts();
  check(lookupRequest.body.tools?.map((t) => t.name).join() === 'search_messages,read_messages,write_note,delete_note' && lookupRequest.body.tools.every((t) => t.eager_input_streaming === true), 'both lookup tools are offered, with the two note tools');
  check(!lookupRequest.body.system.map((b) => b.text).join('\n').includes('Bob: The Baron greets') && /Activity calendar/.test(lookupRequest.body.system[1].text), 'search mode sends a calendar, not the whole transcript');
  check(lookupRequest.body.messages.length === 3 && lookupRequest.body.messages[0].content[0].text === question && typeof lookupRequest.body.messages[1].content === 'string' && lookupRequest.body.messages[1].content.includes('Baron'), 'the earlier exchange is sent as conversation history');
  check(lookupRequest.body.messages[2].content[0].text === `And where is the amulet now? See ${pointer}`, 'a link in the question is sent as a pointer into the archive', lookupRequest.body.messages[2].content[0].text);
  const assistantTurn = answerRequest.body.messages[answerRequest.body.messages.length - 2];
  const toolTurn = answerRequest.body.messages[answerRequest.body.messages.length - 1];
  check(assistantTurn.role === 'assistant' && assistantTurn.content.some((b) => b.type === 'thinking' && b.signature === 'sig-abc123') && assistantTurn.content.some((b) => b.type === 'tool_use' && b.input.query === 'amulet'), "Claude's thinking and tool call are passed back unchanged within the turn");
  const toolResult = toolTurn.content.find((b) => b.type === 'tool_result');
  check(toolTurn.role === 'user' && toolResult?.tool_use_id === 'toolu_mock_1' && !toolResult.is_error, 'the lookup result is returned for the right call');
  check(/messages matched/.test(toolResult.content) && toolResult.content.includes(`> ${at(2)} Carol (replying to Bob): I hide the amulet in my boot and smile.`), 'the local search found the right messages', toolResult.content.slice(0, 400));
  const secondMeta = await panelFrame().evaluate(() => [...document.querySelectorAll('.turn.assistant .meta')].pop().innerText);
  check(/1 lookup/.test(secondMeta) && /tokens in/.test(secondMeta), 'the answer shows how it was produced', secondMeta);
  await shot('08-ask-search-mode');

  // ------------------------------------------------------------------------
  step('Notes: with an API key the Archivist keeps notes the same way');
  const postsBeforeNote = posts().length;
  await askInPanel('Remember that Rikka is the smith who keeps disagreeing with the party.');
  await waitFor(() => panelFrame().evaluate(() => document.querySelectorAll('.turn.assistant .meta').length === 3), { what: 'the answer after noting' });
  const [noteRequest, afterNoteRequest] = posts().slice(postsBeforeNote);
  check(posts().length === postsBeforeNote + 2 && noteRequest.body.system[2].text.endsWith(firstNoteLine), 'two requests: one in which Claude saves the note, one that answers', posts().length - postsBeforeNote);
  const noteTurn = afterNoteRequest.body.messages[afterNoteRequest.body.messages.length - 1];
  const noteResult = noteTurn.content.find((b) => b.type === 'tool_result');
  check(noteResult?.tool_use_id === 'toolu_mock_note' && !noteResult.is_error && noteResult.content === 'Saved the note "Rikka".', 'Claude is told the note was saved', noteResult);
  check(afterNoteRequest.body.system[2].text === noteRequest.body.system[2].text, 'the prompt stays as it was for the rest of that answer');
  const secondNote = { key: 'Rikka', text: 'Rikka is the smith who keeps disagreeing with the party.', source: 'the user' };
  const twoNotes = await notesOf();
  check(twoNotes.length === 2 && sameNote(twoNotes[0], firstNote) && sameNote(twoNotes[1], secondNote), 'both notes are stored, in the order they were made', twoNotes);
  secondNote.at = twoNotes[1].at;
  check(/I will keep that in mind\./.test(await lastAnswer()) && /Noted\. Saved the note "Rikka"\./.test(await lastAnswer()) && /0 lookups/.test(await lastMeta()) && /updated 1 note/.test(await lastMeta()), 'the answer says a note was updated, and saving it is not counted as a lookup', [await lastAnswer(), await lastMeta()]);
  const notesKept = async (what) => {
    const now = await notesOf();
    check(now.length === 2 && sameNote(now[0], firstNote) && sameNote(now[1], secondNote), what, now);
  };

  // ------------------------------------------------------------------------
  step('Incremental sync: only what is new is fetched');
  const before = historyRequests().length;
  const cursorBefore = (await rpc('state')).channels.find((c) => c.id === CH_LOGS).cursor;
  server.postNewMessages(CH_LOGS, ['Session 8 begins.', 'We return the amulet.', 'The Baron smiles.', 'Roll initiative.', 'End of session.']);
  await clickByText('.context-line button', 'Check for new');
  const updated = await waitForChannel(CH_LOGS, (c, s) => c.count === 264 && s.channels.every((x) => x.sync === 'idle'), 'the new messages to arrive', 60000);
  check(updated.count === 264, 'the five new messages were added');
  const fresh = historyRequests().slice(before);
  check(fresh.length === 2, 'one request per channel, no rescan', fresh.map((r) => r.path));
  check(fresh.some((r) => r.path === `/api/v9/channels/${CH_LOGS}/messages?limit=100&after=${cursorBefore}`), 'the request asked only for messages after the last one stored', fresh.map((r) => r.path));

  // ------------------------------------------------------------------------
  step('Catalog: an update reads only the new messages and keeps corrections');
  await clickByText('.tab', 'Catalog');
  await waitFor(async () => /5 new messages not read into the catalog yet/.test(await panelText()), { what: 'the catalog to notice the new messages', timeout: 40000 });
  check(/Claude will read 5 messages in 1 part/.test(await panelText()), 'the update will read just the five new messages');
  const postsBeforeUpdate = posts().length;
  await clickByText('button', 'Update');
  await waitFor(async () => /Up to date with the archive/.test(await panelText()), { what: 'the catalog update', timeout: 40000 });
  const updateRequest = posts()[postsBeforeUpdate];
  check(posts().length === postsBeforeUpdate + 1 && updateRequest.body.system.includes('reference catalog') && updateRequest.body.output_config?.effort === 'low', 'one request to Claude, through the API key, with light thinking');
  const updatePrompt = updateRequest.body.messages[0].content;
  check(updatePrompt.includes('Session 8 begins.') && !updatePrompt.includes('We arrive at Blackwater Keep') && updatePrompt.includes('"confirmed":true'), 'it was given only the new messages, plus the catalog so far with the correction marked');
  const afterUpdate = await catalogOf();
  const baronAfter = afterUpdate.entities.find((e) => e.name === 'The Baron');
  check(baronAfter.summary.startsWith('Baron Aldric Vey') && baronAfter.aliases.includes('Lord of the Keep') && baronAfter.tags.includes('appeased'), 'the corrected entry kept its text and gained the new alias and tag', baronAfter);
  check(afterUpdate.entities.some((e) => e.name === 'Return of the amulet' && e.kind === 'thread'), 'new entries were added');
  await notesKept("checking for new messages and updating the catalog left the Archivist's notes as they were");
  await clickByText('.tab', 'Ask');

  // ------------------------------------------------------------------------
  step('Persistence: reloading Discord keeps the archive and the conversation, with no rescan');
  const beforeReload = server.log.discord.length;
  await page.reload({ waitUntil: 'load' });
  await openPanel();
  await waitFor(() => panelFrame().evaluate(() => document.querySelectorAll('.turn.assistant').length === 3), { what: 'the saved conversation' });
  check(true, 'the conversation was restored');
  await notesKept('and so were the notes');
  await sleep(5000);
  check(server.log.discord.length === beforeReload, 'reloading caused no Discord requests at all', server.log.discord.slice(beforeReload).map((r) => r.path));

  // ------------------------------------------------------------------------
  step('Ask: if the API key cannot send the whole archive at once, it searches instead');
  await panelFrame().evaluate(() => chrome.storage.local.set({ readMode: 'auto' }));
  await sleep(500);
  const postsBefore = posts().length;
  server.log.rejectNextMessages = true;
  await panelFrame().type('.composer textarea', 'Who is the hermit?');
  await panelFrame().focus('.composer textarea');
  await page.keyboard.press('Enter');
  await waitFor(() => panelFrame().evaluate(() => document.querySelectorAll('.turn.assistant .meta').length === 4), { what: 'the answer after falling back' });
  const fallbackPosts = posts().slice(postsBefore);
  const toolsOf = (request) => (request.body.tools || []).map((t) => t.name).join();
  check(fallbackPosts.length === 3 && toolsOf(fallbackPosts[0]) === 'write_note,delete_note' && toolsOf(fallbackPosts[1]) === 'search_messages,read_messages,write_note,delete_note', 'the refused whole-archive request was followed by a search-mode request', fallbackPosts.map(toolsOf));
  check(/could not send the whole archive/.test(await panelText()), 'the panel says why it searched instead');
  await shot('08b-fallback-note');

  // ------------------------------------------------------------------------
  step('Notes: rescanning a channel and starting a new chat leave them alone');
  const loreScan = (await rpc('state')).channels.find((c) => c.id === CH_LORE).scanId;
  const beforeRescan = historyRequests().length;
  await rpc('channel.rescan', { channelId: CH_LORE });
  const rescanned = await waitForChannel(CH_LORE, (c) => c.initialDone && c.sync === 'idle' && c.scanId !== loreScan, 'the rescan to finish');
  const rescanRequests = historyRequests().slice(beforeRescan).map((r) => r.path);
  check(rescanned.count === 29 && rescanRequests.includes(`/api/v9/channels/${CH_LORE}/messages?limit=100&after=0`), 'a rescan throws away the stored copy of a channel and downloads it again from the start', rescanRequests);
  await notesKept('the notes are untouched by the rescan');
  await clickByText('.context-line button', 'New chat');
  await waitFor(async () => (await rpc('chat.get', { campaignId: (await rpc('state')).campaigns[0].id })).turns.length === 0, { what: 'the conversation to be cleared' });
  await notesKept('and by clearing the conversation');

  // ------------------------------------------------------------------------
  step('Backup, wipe, restore');
  await clickByText('.tab', 'Settings');
  await clickByText('button', 'Back up');
  await waitFor(async () => /Ready: 1 campaign, 2 channels, 293 messages/.test(await panelText()), { what: 'the backup to be ready' });
  const backupText = await panelFrame().evaluate(() => fetch(document.querySelector('.dialog a[download]').href).then((r) => r.text()));
  const backup = JSON.parse(backupText);
  check(backup.catalogs?.length === 1 && backup.catalogs[0].entities.some((e) => e.name === 'The Baron' && e.edited), 'the backup includes the catalog');
  check(backup.notes?.length === 1 && backup.notes[0].notes.map((n) => n.key).join('|') === "the Baron's first name|Rikka", "and the Archivist's notes", backup.notes);
  check(backup.format === 'discord-archivist-backup' && backup.messages.length === 293 && !backupText.includes(API_KEY) && !backupText.includes(USER_TOKEN), 'the backup holds the archive and no credentials');
  const backupPath = path.join(outDir, 'backup.json');
  fs.writeFileSync(backupPath, backupText);
  await clickByText('.dialog button', 'Close');

  await clickByText('button', 'Delete all archived data');
  await clickByText('.dialog button', 'Delete everything');
  await waitFor(async () => (await rpc('state')).channels.length === 0, { what: 'the wipe' });
  check((await rpc('messages.page', { channelId: CH_LOGS, limit: 10 })).messages.length === 0, 'delete removes the stored messages');
  check((await rpc('notes.all')).length === 0, "and the Archivist's notes");

  const beforeImport = server.log.discord.length;
  const fileInput = await panelFrame().$('input[type=file]');
  await fileInput.uploadFile(backupPath);
  await waitFor(async () => /Imported 293 messages/.test(await panelText()), { what: 'the restore', timeout: 60000 });
  const restored = await rpc('state');
  check(restored.campaigns.length === 1 && restored.channels.length === 2, 'campaign and channels restored');
  const restoredCatalog = await catalogOf();
  check(restoredCatalog.entities.some((e) => e.name === 'The Baron' && e.edited) && restoredCatalog.entities.some((e) => e.name === 'Return of the amulet'), 'the catalog was restored with its corrections');
  check(restored.channels.find((c) => c.id === CH_LOGS).count === 264 && restored.channels.every((c) => c.initialDone && c.sync === 'idle'), 'restored channels are ready immediately', restored.channels.map((c) => [c.name, c.count, c.sync]));
  await notesKept("the Archivist's notes were restored");
  await sleep(4000);
  check(server.log.discord.length === beforeImport, 'restoring a backup makes no Discord requests');

  // ------------------------------------------------------------------------
  step("Library: the Archivist's notes can be read, and removed one at a time");
  await clickByText('.tab', 'Library');
  await waitFor(async () => /The Archivist’s own notes \(2\)/.test(await panelText()), { what: 'the notes to be listed in the Library' });
  await panelFrame().evaluate(() => document.querySelector('details.own-notes summary').click());
  await waitFor(() => panelFrame().evaluate(() => document.querySelectorAll('details.own-notes[open] .own-note-list li').length === 2), { what: 'the list of notes to open' });
  const listed = await panelFrame().evaluate(() => [...document.querySelectorAll('.own-note-list li')].map((li) => [li.querySelector('.own-note-key').textContent, li.querySelector('.own-note-text').textContent, li.querySelector('.own-note-meta').textContent]));
  check(listed[0][0] === firstNote.key && listed[0][1] === firstNote.text && listed[0][2] === `As of ${dayKey(firstNote.at)} · from the user` && listed[1][0] === 'Rikka', 'each note is shown with its key, its text, its date and where it came from', listed);
  await shot('08c-library-notes');
  await panelFrame().evaluate(() => document.querySelector(`button[aria-label="Remove the note the Baron's first name"]`).click());
  await clickByText('.dialog button', 'Remove');
  await waitFor(async () => (await notesOf()).length === 1, { what: 'the note to be removed' });
  const left = await notesOf();
  check(sameNote(left[0], secondNote), 'removing a note removes just that one', left);
  await waitFor(async () => /The Archivist’s own notes \(1\)/.test(await panelText()), { what: 'the list to show one note' });
  check(await panelFrame().evaluate(() => !!document.querySelector('details.own-notes[open]') && document.querySelectorAll('.own-note-list li').length === 1), 'and the list stays open, showing what is left');

  // ------------------------------------------------------------------------
  step('Appearance: light theme follows Discord');
  await clickByText('.tab', 'Library');
  await page.evaluate(() => {
    document.documentElement.className = 'theme-light';
  });
  await waitFor(() => panelFrame().evaluate(() => document.documentElement.dataset.theme === 'light'), { what: 'the light theme' });
  check(true, 'panel switched to the light theme');
  await sleep(400);
  await shot('09-library-light');
  await page.evaluate(() => {
    document.documentElement.className = 'theme-dark';
  });

  step('Closing the panel');
  await panelFrame().evaluate(() => document.querySelector('.icon-btn[aria-label="Close the Archivist"]').click());
  await sleep(600);
  await shot('10-closed-launcher');

  check(problems.length === 0, 'no script errors in the page, the panel or the welcome page', problems);
  console.log(`\nAll ${passed} checks passed.`);
} catch (error) {
  console.error(`\n${error.message}`);
  if (problems.length) console.error(`Script errors seen:\n  ${problems.join('\n  ')}`);
  try {
    if (page) await page.screenshot({ path: path.join(outDir, 'failure.png') });
    if (page && panelFrame()) console.error(`\nPanel text at failure:\n${await panelText()}`);
    console.error('\nRecent Claude API requests seen by the mock:', JSON.stringify(server.log.anthropic.slice(-4).map((r) => ({ method: r.method, path: r.path, key: r.headers['x-api-key'], auth: r.headers.authorization })), null, 1));
    console.error('Recent Discord requests seen by the mock:', JSON.stringify(server.log.discord.slice(-6).map((r) => `${r.status} ${r.path}`), null, 1));
  } catch {
    // best effort
  }
  process.exitCode = 1;
} finally {
  await browser.close();
  await server.close();
  fs.rmSync(profileDir, { recursive: true, force: true });
  fs.rmSync(bridgeHome, { recursive: true, force: true });
}
