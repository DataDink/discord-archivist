// The panel's side of the Archivist's own notes: loading them for a question,
// passing on the changes Claude asks for, and remembering them for the Library
// tab. What a note is and how a change is applied is in src/shared/notes.js;
// the background worker stores them.

import { rpc } from './rpc.js';
import { changed } from './store.js';

const records = new Map(); // campaignId -> { campaignId, notes, updatedAt }

export function cachedNotes(campaignId) {
  return records.get(campaignId) || null;
}

export async function loadNotes(campaignId, { fresh = false } = {}) {
  if (!fresh && records.has(campaignId)) return records.get(campaignId);
  const record = await rpc('notes.get', { campaignId });
  records.set(campaignId, record);
  changed();
  return record;
}

/**
 * Make changes to a campaign's notes (see applyNoteOp for their shape).
 * @returns {Promise<Array<{ changed: boolean, message: string }>>} one outcome per change, in order
 */
export async function applyNoteOps(campaignId, ops) {
  const { record, results } = await rpc('notes.apply', { campaignId, ops });
  records.set(campaignId, record);
  changed();
  return results;
}

/** Drop what is remembered here (after a restore or a wipe changed things underneath). */
export function forgetNotes() {
  records.clear();
  changed();
}
