// The panel's side of the campaign catalog: loading and saving it, having
// Claude build or update it from the archive, checking it for names it missed,
// and turning it into the index the Archivist is given. The rules themselves live in
// src/shared/catalog.js.

import { rpc } from './rpc.js';
import { changed, state } from './store.js';
import { getIndex } from './archive.js';
import { completeWithApi } from './claude.js';
import { completeWithClaudeCode } from './claude-code.js';
import {
  EXTRACTION_SYSTEM,
  buildExtractionPrompt,
  catalogIndex,
  buildReviewPrompt,
  chunkArchive,
  computeMentions,
  findMissingNames,
  findUntagged,
  mergeEntries,
  normalizeName,
  parseExtraction,
  seedPlayers,
  tagsOf,
} from '../src/shared/catalog.js';

const MISSING_PER_REQUEST = 40;
const UNTAGGED_PER_REQUEST = 60;

const records = new Map(); // campaignId -> { campaignId, entities, through, dismissed, builtAt, updatedAt }

export function cachedCatalog(campaignId) {
  return records.get(campaignId) || null;
}

export async function loadCatalog(campaignId, { fresh = false } = {}) {
  if (!fresh && records.has(campaignId)) return records.get(campaignId);
  const record = await rpc('catalog.get', { campaignId });
  records.set(campaignId, record);
  changed();
  return record;
}

export async function saveCatalog(campaignId, { entities, through, builtAt, dismissed }) {
  const record = await rpc('catalog.set', { campaignId, entities, through, builtAt, dismissed });
  records.set(campaignId, record);
  changed();
  return record;
}

/** Drop what is remembered here (after a restore or a wipe changed things underneath). */
export function forgetCatalogs() {
  records.clear();
  changed();
}

/** Where each entry is mentioned in this archive. Remembered until the catalog or archive changes. */
export function mentionsFor(archive, record) {
  const stamp = `${record.updatedAt}|${record.entities.length}`;
  if (archive.cache.mentions?.stamp !== stamp) {
    archive.cache.mentions = { stamp, map: computeMentions(record.entities, getIndex(archive).index) };
  }
  return archive.cache.mentions.map;
}

/**
 * The index of the catalog that the Archivist is given: { text, described, named }.
 * Remembered until the catalog or archive changes.
 */
export function indexFor(archive, record) {
  const stamp = `${record.updatedAt}|${record.entities.length}`;
  if (archive.cache.catalogIndex?.stamp !== stamp) {
    archive.cache.catalogIndex = { stamp, index: catalogIndex(record.entities, mentionsFor(archive, record)) };
  }
  return archive.cache.catalogIndex.index;
}

/** The catalog as text for the Archivist, or '' when the campaign has none. */
export async function catalogTextFor(campaignId, archive) {
  const record = await loadCatalog(campaignId);
  if (!record.entities.length) return '';
  return indexFor(archive, record).text;
}

/** What a build would read, so the cost can be shown before starting. */
export function planBuild(archive, record, restart = false) {
  const chunks = chunkArchive(archive.entries, { after: restart ? {} : record?.through || {}, renderContext: archive.renderContext });
  const chars = chunks.reduce((sum, c) => sum + c.text.length, 0);
  // Same rough rule as elsewhere: about three characters per token, erring high.
  return { parts: chunks.length, messages: chunks.reduce((sum, c) => sum + c.messages, 0), tokens: Math.ceil(chars / 3) };
}

/**
 * What a review would look at: names the logs keep using that the catalog
 * lacks, and entries without tags. Worked out locally; remembered until the
 * catalog or archive changes.
 */
export function planReview(archive, record) {
  const stamp = `${record.updatedAt}|${record.entities.length}|${(record.dismissed || []).length}`;
  if (archive.cache.review?.stamp !== stamp) {
    const labelOf = (channelId) => archive.entries.find((e) => e.channel.id === channelId)?.label || '#channel';
    archive.cache.review = {
      stamp,
      missing: findMissingNames(archive.entries, record.entities, { dismissed: record.dismissed || [] }),
      untagged: findUntagged(record.entities, mentionsFor(archive, record), labelOf),
    };
  }
  return archive.cache.review;
}

function complete({ system, prompt, signal }) {
  const s = state.settings;
  if (s.backend === 'api') return completeWithApi({ apiKey: s.apiKey, model: s.model, system, prompt, signal });
  return completeWithClaudeCode({ model: s.ccModel, system, prompt, signal });
}

/** One request for catalog entries, retried once if the reply can't be read. */
async function askForEntries(prompt, signal, what) {
  let problem = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { text } = await complete({ system: EXTRACTION_SYSTEM, prompt, signal });
    try {
      return parseExtraction(text);
    } catch (error) {
      problem = error;
    }
  }
  throw new Error(`Claude's reply for ${what} could not be used. ${problem?.message || ''} What was done before this is saved; try again to continue.`);
}

/**
 * Check the catalog against the archive: have Claude look at names that keep
 * coming up but have no entry, and add tags to entries that lack them.
 * Much cheaper than reading the logs again, because only a few sample
 * messages per name are sent.
 *
 * @returns {Promise<{ record: object, added: number, updated: number, parts: number }>}
 */
export async function reviewCatalog({ campaign, archive, signal, onProgress }) {
  let record = await loadCatalog(campaign.id, { fresh: true });
  const plan = planReview(archive, record);
  const batches = [];
  for (let i = 0; i < plan.missing.length; i += MISSING_PER_REQUEST) batches.push({ missing: plan.missing.slice(i, i + MISSING_PER_REQUEST), untagged: [] });
  for (let i = 0; i < plan.untagged.length; i += UNTAGGED_PER_REQUEST) batches.push({ missing: [], untagged: plan.untagged.slice(i, i + UNTAGGED_PER_REQUEST) });

  let entities = record.entities;
  const dismissed = new Set(record.dismissed || []);
  let added = 0;
  let updated = 0;
  for (let i = 0; i < batches.length; i++) {
    if (onProgress) onProgress({ part: i + 1, total: batches.length, phase: 'review' });
    const batch = batches[i];
    const incoming = await askForEntries(buildReviewPrompt({ entities, ...batch }), signal, `review step ${i + 1}`);
    const merged = mergeEntries(entities, incoming);
    entities = merged.entities;
    added += merged.added;
    updated += merged.updated;

    // Names Claude chose to leave out are remembered, so they aren't offered again.
    const known = new Set();
    for (const e of entities) for (const name of [e.name, ...e.aliases]) known.add(normalizeName(name));
    for (const candidate of batch.missing) if (!known.has(normalizeName(candidate.name))) dismissed.add(normalizeName(candidate.name));
    // Likewise entries Claude gave no tags to.
    const asked = new Set(batch.untagged.map((u) => u.entity.id));
    entities = entities.map((e) => (asked.has(e.id) && !tagsOf(e).length ? { ...e, tagsChecked: true } : e));

    record = await saveCatalog(campaign.id, { entities, through: record.through, builtAt: record.builtAt || Date.now(), dismissed: [...dismissed] });
  }
  return { record, added, updated, parts: batches.length };
}

/**
 * Have Claude read what the catalog hasn't seen yet and fold it in, then check
 * the result for names it missed. Progress is saved after every step, so
 * stopping or a failure loses nothing already done; running it again carries on.
 *
 * @param {object} opts
 * @param {object} opts.campaign
 * @param {object} opts.archive
 * @param {boolean} [opts.restart]  read everything again; entries a person edited or added are kept
 * @param {AbortSignal} [opts.signal]
 * @param {(progress: { part: number, total: number, phase: 'read'|'review' }) => void} [opts.onProgress]
 * @returns {Promise<{ record: object, added: number, updated: number, parts: number }>}
 */
export async function buildCatalog({ campaign, archive, restart = false, signal, onProgress }) {
  let record = await loadCatalog(campaign.id, { fresh: true });
  let entities = record.entities;
  let through = record.through || {};
  let dismissed = record.dismissed || [];
  if (restart) {
    entities = entities.filter((e) => e.edited || e.source === 'manual');
    through = {};
    dismissed = [];
  }
  // The people who post are known without asking Claude.
  entities = mergeEntries(entities, seedPlayers(archive.entries)).entities;

  const chunks = chunkArchive(archive.entries, { after: through, renderContext: archive.renderContext });
  let added = 0;
  let updated = 0;
  record = await saveCatalog(campaign.id, { entities, through, builtAt: record.builtAt || (chunks.length ? null : Date.now()), dismissed });

  for (let i = 0; i < chunks.length; i++) {
    if (onProgress) onProgress({ part: i + 1, total: chunks.length, phase: 'read' });
    const incoming = await askForEntries(buildExtractionPrompt({ entities, chunk: chunks[i], part: i + 1, total: chunks.length }), signal, `part ${i + 1}`);
    const merged = mergeEntries(entities, incoming);
    entities = merged.entities;
    added += merged.added;
    updated += merged.updated;
    through = chunks[i].through;
    record = await saveCatalog(campaign.id, { entities, through, builtAt: Date.now(), dismissed });
  }

  const review = await reviewCatalog({ campaign, archive, signal, onProgress });
  return { record: review.record, added: added + review.added, updated: updated + review.updated, parts: chunks.length + review.parts };
}
