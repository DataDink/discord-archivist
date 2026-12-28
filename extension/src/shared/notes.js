// The Archivist's own notes: a small key -> text store per campaign that Claude
// writes to itself with two tools, so that something learned in one
// conversation is still known in the next.
//
// The notes are kept apart from the archived messages and from the catalog, so
// rescanning a channel or rebuilding the catalog leaves them as they are. This
// file holds the rules (what a note is, the two tools, how a change is applied,
// how the notes are shown to Claude); where they are stored is src/bg.
//
// Shown to Claude one per line:
//
//   the incident [as-of 2026-12-25, #session-logs 2024-02-13 11:40]: The fire at the Gilded Stag.

import { dayKey } from './transcript.js';

export const NOTE_LIMITS = {
  key: 80, // characters in a key
  text: 2000, // characters in one note
  source: 200,
  count: 200, // notes per campaign
  total: 40000, // characters over all notes of a campaign; every one of them goes into every prompt
};

export const NOTE_TOOLS = [
  {
    name: 'write_note',
    description:
      "Save a note for yourself that will still be there in later conversations about this campaign, or replace the note already saved under the same key. It is stamped with today's date. Use it for things worth knowing next time that the archive would not readily give you again.",
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: `A short name you would recognise later, such as a name or a topic ("the incident", "who plays whom"). Writing to a key that already exists replaces that note. At most ${NOTE_LIMITS.key} characters.` },
        text: { type: 'string', description: `The note itself, complete enough to be understood on its own. At most ${NOTE_LIMITS.text.toLocaleString('en-US')} characters.` },
        source: { type: 'string', description: 'Where this comes from: "the user" for something they told you in conversation, or the citation of the message that establishes it, such as "#session-logs 2024-03-12 19:42".' },
      },
      required: ['key', 'text', 'source'],
    },
  },
  {
    name: 'delete_note',
    description: 'Remove one of your saved notes when it is wrong, out of date or no longer useful.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'The key of the note to remove, as it is listed under "Archivist Notes".' },
      },
      required: ['key'],
    },
  },
];

const NOTE_TOOL_NAMES = new Set(NOTE_TOOLS.map((tool) => tool.name));

export function isNoteTool(name) {
  return NOTE_TOOL_NAMES.has(name);
}

/** Check a note tool's input against its schema. Returns an error string, or null if valid. */
export function validateNoteInput(name, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'input is not an object';
  if (name === 'write_note') {
    for (const field of ['key', 'text', 'source']) if (typeof input[field] !== 'string') return `${field} must be a string`;
    return null;
  }
  if (name === 'delete_note') return typeof input.key === 'string' ? null : 'key must be a string';
  return `unknown tool ${name}`;
}

/** A validated tool call as the change it asks for. */
export function noteOpFromCall(name, input) {
  if (name === 'write_note') return { op: 'write', key: input.key, text: input.text, source: input.source };
  return { op: 'delete', key: input.key };
}

/** One line of text: notes are listed one per line, so line breaks inside one become spaces. */
function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** Two keys name the same note when they differ only in capitals or spacing. */
export function noteId(key) {
  return oneLine(key).toLowerCase();
}

function sizeOf(note) {
  return note.key.length + note.text.length + note.source.length;
}

/** Notes as they are stored: [{ key, text, source, at }]. Anything malformed (from a backup, say) is dropped. */
export function cleanNotes(list) {
  const seen = new Set();
  const notes = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw.key !== 'string' || typeof raw.text !== 'string') continue;
    const note = {
      key: oneLine(raw.key).slice(0, NOTE_LIMITS.key),
      text: oneLine(raw.text).slice(0, NOTE_LIMITS.text),
      source: oneLine(raw.source).slice(0, NOTE_LIMITS.source),
      at: Number(raw.at) || Date.now(),
    };
    if (!note.key || !note.text || seen.has(noteId(note.key)) || notes.length >= NOTE_LIMITS.count) continue;
    seen.add(noteId(note.key));
    notes.push(note);
  }
  return notes;
}

/**
 * Apply one change to a list of notes.
 * @param {Array<object>} notes   the current notes (not modified)
 * @param {{ op: 'write', key: string, text: string, source: string } | { op: 'delete', key: string }} op
 * @param {number} [now]          when the change is made (ms); a written note is stamped with it
 * @returns {{ notes: Array<object>, changed: boolean, message: string }}  the message is what Claude is told
 */
export function applyNoteOp(notes, op, now = Date.now()) {
  const refuse = (message) => ({ notes, changed: false, message });
  const key = oneLine(op?.key);
  if (!key) return refuse('Nothing was changed: the key is empty.');
  const at = notes.findIndex((note) => noteId(note.key) === noteId(key));

  if (op.op === 'delete') {
    if (at < 0) {
      const keys = notes.map((note) => `"${note.key}"`).join(', ');
      return refuse(`Nothing was deleted: no note is saved under "${key}". ${keys ? `The saved keys are: ${keys}.` : 'No notes are saved.'}`);
    }
    return { notes: notes.filter((_, i) => i !== at), changed: true, message: `Deleted the note "${notes[at].key}".` };
  }
  if (op.op !== 'write') return refuse('Nothing was changed: unknown kind of change.');

  const text = oneLine(op.text);
  const source = oneLine(op.source);
  if (key.length > NOTE_LIMITS.key) return refuse(`Not saved: the key is ${key.length} characters long and the most allowed is ${NOTE_LIMITS.key}. Use a shorter key.`);
  if (!text) return refuse('Not saved: the note has no text.');
  if (text.length > NOTE_LIMITS.text) return refuse(`Not saved: the text is ${text.length} characters long and the most allowed is ${NOTE_LIMITS.text}. Shorten it, or split it over several keys.`);
  if (!source) return refuse('Not saved: say where this comes from in "source" ("the user", or the citation of the message).');
  if (source.length > NOTE_LIMITS.source) return refuse(`Not saved: the source is ${source.length} characters long and the most allowed is ${NOTE_LIMITS.source}.`);
  if (at < 0 && notes.length >= NOTE_LIMITS.count) return refuse(`Not saved: ${NOTE_LIMITS.count} notes are already kept, which is the most allowed. Delete or combine some first.`);

  const note = { key, text, source, at: now };
  const next = at < 0 ? [...notes, note] : notes.map((old, i) => (i === at ? note : old));
  const total = next.reduce((sum, n) => sum + sizeOf(n), 0);
  if (total > NOTE_LIMITS.total) {
    return refuse(`Not saved: with this the notes would come to ${total} characters and the most allowed is ${NOTE_LIMITS.total}. Shorten it, or delete or combine older notes first.`);
  }
  return { notes: next, changed: true, message: at < 0 ? `Saved the note "${key}".` : `Replaced the note "${key}".` };
}

/** One note as Claude sees it: key [as-of YYYY-MM-DD, source]: text */
export function renderNote(note) {
  return `${note.key} [as-of ${dayKey(note.at)}${note.source ? `, ${note.source}` : ''}]: ${note.text}`;
}

/** All notes, one per line, in the order they were first written. */
export function renderNotes(notes) {
  return (notes || []).map(renderNote).join('\n');
}

/** A short human description of a note tool call, for the status line. */
export function describeNoteCall(name, input) {
  const key = oneLine(input?.key);
  const shown = key.length > 40 ? `${key.slice(0, 40)}…` : key;
  if (name === 'delete_note') return shown ? `Removing the note “${shown}”` : 'Removing a note';
  return shown ? `Noting “${shown}”` : 'Making a note';
}
