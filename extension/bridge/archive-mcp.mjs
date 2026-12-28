#!/usr/bin/env node
// A tiny MCP server (stdio, newline-delimited JSON-RPC) that gives Claude Code
// the Archivist's own tools: the two lookups over one campaign's archived
// messages, and the two tools for keeping notes.
//
// It is started by Claude Code itself for the length of a single question:
//   node archive-mcp.mjs [--archive archive.json] [--notes notes.json --note-log changes.jsonl]
// (A bare first argument is taken as the archive file.) Which tools it offers
// follows from what it is given. It reads those files and nothing else, and
// has no network access. The tool logic is the very same code the panel uses
// in the browser.
//
// Notes are not stored here. The notes file holds them as they stood when the
// question was asked; every change a note tool accepts is added as one line to
// the note log, which the bridge passes back to the panel, and the panel is
// what stores it.

import fs from 'node:fs';
import readline from 'node:readline';
import { TOOLS, buildArchive, runTool, validateToolInput } from '../panel/archive.js';
import { NOTE_TOOLS, applyNoteOp, cleanNotes, isNoteTool, noteOpFromCall, validateNoteInput } from '../src/shared/notes.js';

const argv = process.argv.slice(2);
const option = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] || null : null;
};
const archiveFile = option('--archive') || (argv[0] && !argv[0].startsWith('--') ? argv[0] : null);
const notesFile = option('--notes');
const noteLog = option('--note-log');
const noting = !!(notesFile && noteLog);
const tools = [...(archiveFile ? TOOLS : []), ...(noting ? NOTE_TOOLS : [])];

let archive = null;
function getArchive() {
  if (!archive) {
    const data = JSON.parse(fs.readFileSync(archiveFile, 'utf8'));
    archive = buildArchive(data.campaign || { name: 'Campaign', notes: '' }, data.entries || []);
  }
  return archive;
}

let notes = null;
function getNotes() {
  if (!notes) {
    notes = cleanNotes(JSON.parse(fs.readFileSync(notesFile, 'utf8')));
    // Changes already made during this question (if this server was restarted part-way).
    for (const line of fs.existsSync(noteLog) ? fs.readFileSync(noteLog, 'utf8').split('\n') : []) {
      if (line.trim()) notes = applyNoteOp(notes, JSON.parse(line)).notes;
    }
  }
  return notes;
}

/** Make one change to the notes and put it on record for the panel. Returns what Claude is told. */
function changeNotes(name, input) {
  const op = noteOpFromCall(name, input);
  const outcome = applyNoteOp(getNotes(), op);
  if (outcome.changed) {
    notes = outcome.notes;
    fs.appendFileSync(noteLog, `${JSON.stringify(op)}\n`);
  }
  return outcome.message;
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function handle(message) {
  const { id, method, params } = message;
  const expectsReply = id !== undefined && id !== null;

  if (method === 'initialize') {
    reply(id, {
      protocolVersion: params?.protocolVersion || '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'discord-archivist', version: '1.1.0' },
    });
  } else if (method === 'ping') {
    reply(id, {});
  } else if (method === 'tools/list') {
    reply(id, {
      tools: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.input_schema })),
    });
  } else if (method === 'tools/call') {
    const name = params?.name;
    const input = params?.arguments || {};
    if (!tools.some((tool) => tool.name === name)) {
      reply(id, { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true });
      return;
    }
    const noteCall = isNoteTool(name);
    const problem = noteCall ? validateNoteInput(name, input) : validateToolInput(name, input);
    if (problem) {
      reply(id, { content: [{ type: 'text', text: `Invalid input: ${problem}` }], isError: true });
      return;
    }
    try {
      reply(id, { content: [{ type: 'text', text: noteCall ? changeNotes(name, input) : runTool(getArchive(), name, input) }], isError: false });
    } catch (error) {
      reply(id, { content: [{ type: 'text', text: `${noteCall ? 'The note could not be saved' : 'The lookup failed'}: ${error?.message || error}` }], isError: true });
    }
  } else if (expectsReply) {
    fail(id, -32601, `Method not found: ${method}`);
  }
  // Notifications (no id), such as notifications/initialized, need no answer.
}

if (!tools.length) {
  process.stderr.write('usage: archive-mcp.mjs [--archive archive.json] [--notes notes.json --note-log changes.jsonl]\n');
  process.exit(2);
}

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  handle(message);
});
lines.on('close', () => process.exit(0));
