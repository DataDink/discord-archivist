// Unit tests for the Archivist's own notes: the rules for keeping them and how
// they are shown to Claude. Run with: npm test
process.env.TZ = 'UTC';

import test from 'node:test';
import assert from 'node:assert/strict';

import { NOTE_LIMITS, NOTE_TOOLS, applyNoteOp, cleanNotes, describeNoteCall, isNoteTool, noteOpFromCall, renderNotes, validateNoteInput } from '../../extension/src/shared/notes.js';
import { slimMessage } from '../../extension/src/shared/messages.js';
import { buildArchive } from '../../extension/panel/archive.js';
import { buildSystem } from '../../extension/panel/claude.js';

const DAY1 = Date.parse('2026-12-24T15:00:00.000Z');
const DAY2 = Date.parse('2026-12-25T09:30:00.000Z');

const write = (key, text, source = 'the user') => ({ op: 'write', key, text, source });

test('a note is written, replaced under the same key, and deleted', () => {
  let { notes, changed, message } = applyNoteOp([], write('the incident', 'The fire at the Gilded Stag.', '#session-logs 2024-02-13 11:40'), DAY1);
  assert.equal(changed, true);
  assert.equal(message, 'Saved the note "the incident".');
  assert.deepEqual(notes, [{ key: 'the incident', text: 'The fire at the Gilded Stag.', source: '#session-logs 2024-02-13 11:40', at: DAY1 }]);

  ({ notes } = applyNoteOp(notes, write('who plays whom', 'Wren plays Pell.'), DAY1));
  // The same key, written with other capitals and spacing, replaces the note where it stands and restamps it.
  const replaced = applyNoteOp(notes, write('  The   Incident ', 'The fire at the Gilded Stag in Harrowgate. Dorn started it.'), DAY2);
  assert.equal(replaced.message, 'Replaced the note "The Incident".');
  assert.deepEqual(replaced.notes.map((n) => [n.key, n.at]), [['The Incident', DAY2], ['who plays whom', DAY1]]);
  assert.equal(replaced.notes[0].source, 'the user');
  assert.equal(notes[0].text, 'The fire at the Gilded Stag.', 'the list passed in is not modified');

  const deleted = applyNoteOp(replaced.notes, { op: 'delete', key: 'the incident' }, DAY2);
  assert.equal(deleted.changed, true);
  assert.equal(deleted.message, 'Deleted the note "The Incident".');
  assert.deepEqual(deleted.notes.map((n) => n.key), ['who plays whom']);

  // Deleting what isn't there changes nothing and says what is there.
  const missing = applyNoteOp(deleted.notes, { op: 'delete', key: 'the accident' }, DAY2);
  assert.equal(missing.changed, false);
  assert.equal(missing.notes, deleted.notes);
  assert.match(missing.message, /no note is saved under "the accident"\. The saved keys are: "who plays whom"\./);
  assert.match(applyNoteOp([], { op: 'delete', key: 'x' }).message, /No notes are saved\./);
});

test('notes are shown to Claude one per line as "key [as-of date, source]: text"', () => {
  let notes = [];
  ({ notes } = applyNoteOp(notes, write('the incident', 'The fire at the Gilded Stag.\n\nDorn   started it.', '#session-logs 2024-02-13 11:40'), DAY1));
  ({ notes } = applyNoteOp(notes, write('who plays whom', 'Wren plays Pell.'), DAY2));
  assert.equal(
    renderNotes(notes),
    ['the incident [as-of 2026-12-24, #session-logs 2024-02-13 11:40]: The fire at the Gilded Stag. Dorn started it.', 'who plays whom [as-of 2026-12-25, the user]: Wren plays Pell.'].join('\n'),
  );
  assert.equal(renderNotes([]), '');
});

test('a note that cannot be kept is refused with a reason Claude can act on', () => {
  const refused = (notes, op) => {
    const outcome = applyNoteOp(notes, op, DAY1);
    assert.equal(outcome.changed, false, outcome.message);
    assert.equal(outcome.notes, notes);
    return outcome.message;
  };
  assert.match(refused([], write('  ', 'text')), /key is empty/);
  assert.match(refused([], write('k', '   ')), /no text/);
  assert.match(refused([], write('k', 'text', ' ')), /where this comes from/);
  assert.match(refused([], write('k'.repeat(NOTE_LIMITS.key + 1), 'text')), new RegExp(`key is ${NOTE_LIMITS.key + 1} characters long and the most allowed is ${NOTE_LIMITS.key}`));
  assert.match(refused([], write('k', 'x'.repeat(NOTE_LIMITS.text + 1))), /Shorten it, or split it/);
  assert.match(refused([], write('k', 'text', 's'.repeat(NOTE_LIMITS.source + 1))), /source is/);

  // No more than a fixed number of notes; replacing one of them is still possible.
  const full = Array.from({ length: NOTE_LIMITS.count }, (_, i) => ({ key: `k${i}`, text: 't', source: 's', at: DAY1 }));
  assert.match(refused(full, write('one more', 'text')), /Delete or combine some first/);
  assert.equal(applyNoteOp(full, write('K7', 'new text'), DAY2).changed, true);

  // Nor more text in all than every prompt can carry.
  const big = Array.from({ length: Math.floor(NOTE_LIMITS.total / NOTE_LIMITS.text) }, (_, i) => ({ key: `k${i}`, text: 'x'.repeat(NOTE_LIMITS.text - 10), source: 's', at: DAY1 }));
  assert.match(refused(big, write('one more', 'y'.repeat(NOTE_LIMITS.text))), /the notes would come to \d+ characters/);
});

test('the note tools: schemas, input checks and what a call asks for', () => {
  assert.deepEqual(NOTE_TOOLS.map((t) => t.name), ['write_note', 'delete_note']);
  assert.deepEqual(NOTE_TOOLS[0].input_schema.required, ['key', 'text', 'source']);
  assert.deepEqual(NOTE_TOOLS[1].input_schema.required, ['key']);
  assert.ok(isNoteTool('write_note') && isNoteTool('delete_note') && !isNoteTool('search_messages'));

  assert.equal(validateNoteInput('write_note', { key: 'k', text: 't', source: 's' }), null);
  assert.equal(validateNoteInput('write_note', { key: 'k', text: 't' }), 'source must be a string');
  assert.equal(validateNoteInput('write_note', { key: 7, text: 't', source: 's' }), 'key must be a string');
  assert.equal(validateNoteInput('delete_note', { key: 'k' }), null);
  assert.equal(validateNoteInput('delete_note', {}), 'key must be a string');
  assert.equal(validateNoteInput('write_note', null), 'input is not an object');
  assert.equal(validateNoteInput('other', {}), 'unknown tool other');

  assert.deepEqual(noteOpFromCall('write_note', { key: 'k', text: 't', source: 's', extra: 1 }), { op: 'write', key: 'k', text: 't', source: 's' });
  assert.deepEqual(noteOpFromCall('delete_note', { key: 'k' }), { op: 'delete', key: 'k' });
  assert.equal(describeNoteCall('write_note', { key: 'the incident' }), 'Noting “the incident”');
  assert.equal(describeNoteCall('delete_note', { key: 'the incident' }), 'Removing the note “the incident”');
});

test('notes read back from storage or a backup are tidied, and anything malformed is dropped', () => {
  const kept = cleanNotes([
    { key: ' the  incident ', text: 'The fire.\nAt the inn.', source: 'the user', at: DAY1 },
    { key: 'The Incident', text: 'A second note under the same key.', source: 's', at: DAY2 },
    { key: 'no text', text: '' },
    { text: 'no key' },
    null,
    'a string',
    { key: 'long', text: 'x'.repeat(NOTE_LIMITS.text + 50), source: 7 },
  ]);
  assert.deepEqual(kept.map((n) => n.key), ['the incident', 'long']);
  assert.equal(kept[0].text, 'The fire. At the inn.');
  assert.equal(kept[1].text.length, NOTE_LIMITS.text);
  assert.equal(typeof kept[1].at, 'number');
  assert.deepEqual(cleanNotes(undefined), []);
});

// ---- In the prompt ----------------------------------------------------------------

const EPOCH = 1420070400000n;
const idAt = (iso, seq) => String(((BigInt(Date.parse(iso)) - EPOCH) << 22n) + BigInt(seq));

function sampleArchive() {
  const channel = { id: '900000000000000001', name: 'session-logs', kind: 'text', guildId: '800000000000000001', guildName: 'Test Server' };
  const iso = '2024-03-12T19:42:00.000Z';
  const messages = [slimMessage({ id: idAt(iso, 0), type: 0, timestamp: iso, author: { id: 'u1', username: 'bob', global_name: 'Bob' }, content: 'The Baron greets us coldly and demands the amulet.' }, channel.id)];
  return buildArchive({ name: 'Test', notes: '' }, [{ channel, label: '#session-logs', messages }]);
}

test('the notes go at the end of the prompt, after the part that is cached', () => {
  for (const mode of ['full', 'search']) {
    const archive = sampleArchive();
    archive.notes = [{ key: 'the incident', text: 'The fire at the Gilded Stag.', source: 'the user', at: DAY1 }];
    const blocks = buildSystem(archive, mode, { noteTools: true });
    assert.equal(blocks.length, 3, mode);
    assert.deepEqual(blocks.map((b) => !!b.cache_control), [false, true, false], 'a new note leaves the cached archive part as it was');
    const noted = blocks[2].text;
    assert.ok(noted.startsWith('## Archivist Notes\n'), noted.slice(0, 80));
    assert.ok(noted.endsWith('\n\nthe incident [as-of 2026-12-24, the user]: The fire at the Gilded Stag.'), noted.slice(-120));
    assert.match(noted, /write_note saves a note under a key.*delete_note removes one/);
    assert.ok(!blocks[1].text.includes('Archivist Notes') && !blocks[0].text.includes('write_note'));

    // The cached part is the same text whatever the notes say.
    const other = sampleArchive();
    other.notes = [];
    assert.equal(buildSystem(other, mode, { noteTools: true })[1].text, blocks[1].text);
  }
});

test('the notes section follows what can be done with notes', () => {
  const archive = sampleArchive();

  // No notes loaded at all (not asked for): nothing is said about notes.
  assert.equal(buildSystem(archive, 'full').length, 2);
  assert.equal(buildSystem(archive, 'full', { noteTools: true }).length, 2);

  // Notes can be written but none exist yet: the tools are explained and the list is empty.
  archive.notes = [];
  const fresh = buildSystem(archive, 'full', { noteTools: true })[2].text;
  assert.match(fresh, /write_note/);
  assert.ok(fresh.endsWith('(No notes are saved yet.)'));
  // Nothing to read and no way to write: nothing is said.
  assert.equal(buildSystem(archive, 'full').length, 2);

  // Notes exist but cannot be changed (an older bridge helper): they are shown, and the tools are not mentioned.
  archive.notes = [{ key: 'the incident', text: 'The fire.', source: 'the user', at: DAY1 }];
  const readOnly = buildSystem(archive, 'search')[2].text;
  assert.ok(readOnly.includes('the incident [as-of 2026-12-24, the user]: The fire.'));
  assert.ok(!readOnly.includes('write_note') && /read these notes but not add to or change them/.test(readOnly));
});
