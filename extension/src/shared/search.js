// A small local full-text search (BM25 ranking) over archived messages.
// Everything runs in the browser; nothing is sent anywhere to search.

import { messagePlainText } from './messages.js';

const K1 = 1.2;
const B = 0.75;
const PREFIX_WEIGHT = 0.6;
const MIN_PREFIX_LENGTH = 4;

/** Lowercase word tokens with possessives and simple plurals folded together. */
export function tokenize(text) {
  const words = String(text || '').toLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu);
  if (!words) return [];
  return words.map(normalizeToken);
}

function normalizeToken(word) {
  let w = word.replace(/['’]s$/, '').replace(/['’]/g, '');
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  return w;
}

/**
 * @param {Array<object>} docs stored message records (kept by reference)
 * @returns index object for `searchIndex`
 */
export function buildIndex(docs) {
  const postings = new Map(); // term -> { docs: number[], tfs: number[] }
  const lengths = new Float64Array(docs.length);
  const texts = new Array(docs.length);
  let total = 0;

  for (let i = 0; i < docs.length; i++) {
    const text = messagePlainText(docs[i]);
    texts[i] = text.toLowerCase();
    const tokens = tokenize(text);
    lengths[i] = tokens.length;
    total += tokens.length;
    const counts = new Map();
    for (const t of tokens) counts.set(t, (counts.get(t) || 0) + 1);
    for (const [term, tf] of counts) {
      let p = postings.get(term);
      if (!p) postings.set(term, (p = { docs: [], tfs: [] }));
      p.docs.push(i);
      p.tfs.push(tf);
    }
  }
  return { docs, postings, lengths, texts, avgLength: docs.length ? total / docs.length : 0 };
}

function parseQuery(query) {
  const phrases = [];
  const rest = String(query || '').replace(/"([^"]+)"/g, (whole, phrase) => {
    const p = phrase.trim().toLowerCase();
    if (p) phrases.push(p);
    return ` ${phrase} `;
  });
  return { terms: [...new Set(tokenize(rest))], phrases };
}

/**
 * @param {object} index from buildIndex
 * @param {object} opts
 * @param {string} [opts.query]      words to look for; "double quotes" require an exact phrase
 * @param {(doc: object) => boolean} [opts.filter] extra per-message filter
 * @param {number} [opts.limit=20]
 * @param {'relevance'|'newest'|'oldest'} [opts.sort='relevance']
 * @returns {{ hits: Array<{ doc: object, index: number, score: number }>, total: number }}
 */
export function searchIndex(index, { query = '', filter, limit = 20, sort = 'relevance' } = {}) {
  const { terms, phrases } = parseQuery(query);
  const n = index.docs.length;
  const scores = new Map();

  if (terms.length === 0) {
    // No words to rank by: every message that passes the filter matches.
    for (let i = 0; i < n; i++) scores.set(i, 0);
  } else {
    for (const term of terms) {
      const matches = [];
      if (index.postings.has(term)) matches.push([term, 1]);
      if (term.length >= MIN_PREFIX_LENGTH) {
        for (const candidate of index.postings.keys()) {
          if (candidate !== term && candidate.startsWith(term)) matches.push([candidate, PREFIX_WEIGHT]);
        }
      }
      for (const [candidate, weight] of matches) {
        const p = index.postings.get(candidate);
        const idf = Math.log(1 + (n - p.docs.length + 0.5) / (p.docs.length + 0.5));
        for (let j = 0; j < p.docs.length; j++) {
          const doc = p.docs[j];
          const tf = p.tfs[j];
          const norm = 1 - B + B * (index.lengths[doc] / (index.avgLength || 1));
          const s = weight * idf * ((tf * (K1 + 1)) / (tf + K1 * norm));
          scores.set(doc, (scores.get(doc) || 0) + s);
        }
      }
    }
  }

  let hits = [];
  for (const [i, score] of scores) {
    const doc = index.docs[i];
    if (filter && !filter(doc)) continue;
    if (phrases.length && !phrases.every((p) => index.texts[i].includes(p))) continue;
    hits.push({ doc, index: i, score });
  }
  const total = hits.length;

  const effectiveSort = terms.length === 0 && sort === 'relevance' ? 'newest' : sort;
  if (effectiveSort === 'newest') hits.sort((a, b) => b.doc.ts - a.doc.ts);
  else if (effectiveSort === 'oldest') hits.sort((a, b) => a.doc.ts - b.doc.ts);
  else hits.sort((a, b) => b.score - a.score || b.doc.ts - a.doc.ts);

  // For time-sorted results over a ranked query, keep only the better half of
  // matches first so weak prefix hits don't crowd out the real ones.
  if (terms.length && effectiveSort !== 'relevance' && hits.length > limit) {
    const byScore = [...hits].sort((a, b) => b.score - a.score).slice(0, Math.max(limit, Math.ceil(hits.length / 2)));
    const keep = new Set(byScore.map((h) => h.index));
    hits = hits.filter((h) => keep.has(h.index));
  }

  return { hits: hits.slice(0, limit), total };
}
