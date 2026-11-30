#!/usr/bin/env node
// A tiny MCP server (stdio, newline-delimited JSON-RPC) that gives Claude Code
// the Archivist's two lookup tools over one campaign's archived messages.
//
// It is started by Claude Code itself for the length of a single question:
//   node archive-mcp.mjs /path/to/archive.json
// It reads that one file and nothing else, and has no network access. The tool
// logic is the very same code the panel uses in the browser.

import fs from 'node:fs';
import readline from 'node:readline';
import { TOOLS, buildArchive, runTool, validateToolInput } from '../panel/archive.js';

const archiveFile = process.argv[2];
let archive = null;

function getArchive() {
  if (!archive) {
    const data = JSON.parse(fs.readFileSync(archiveFile, 'utf8'));
    archive = buildArchive(data.campaign || { name: 'Campaign', notes: '' }, data.entries || []);
  }
  return archive;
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
      serverInfo: { name: 'discord-archivist', version: '1.0.0' },
    });
  } else if (method === 'ping') {
    reply(id, {});
  } else if (method === 'tools/list') {
    reply(id, {
      tools: TOOLS.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.input_schema })),
    });
  } else if (method === 'tools/call') {
    const name = params?.name;
    const input = params?.arguments || {};
    const problem = validateToolInput(name, input);
    if (problem) {
      reply(id, { content: [{ type: 'text', text: `Invalid input: ${problem}` }], isError: true });
      return;
    }
    try {
      reply(id, { content: [{ type: 'text', text: runTool(getArchive(), name, input) }], isError: false });
    } catch (error) {
      reply(id, { content: [{ type: 'text', text: `The lookup failed: ${error?.message || error}` }], isError: true });
    }
  } else if (expectsReply) {
    fail(id, -32601, `Method not found: ${method}`);
  }
  // Notifications (no id), such as notifications/initialized, need no answer.
}

if (!archiveFile) {
  process.stderr.write('usage: archive-mcp.mjs <archive.json>\n');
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
