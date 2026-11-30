// A small, safe Markdown renderer for Claude's answers. It builds DOM nodes
// directly (never innerHTML). Supports headings, paragraphs, lists, block
// quotes, code, tables, rules, emphasis, links, and archive citations of the
// form [#channel-name 2024-03-12 19:42], which become clickable chips.

import { h } from './dom.js';

const FENCE = /^\s*(```|~~~)(.*)$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

export const CITATION = /\[#([^\]\n]{1,90}?)[ ,]+(\d{4}-\d{1,2}-\d{1,2})(?:[ T,]+(\d{1,2}:\d{2}))?\]/;

const INLINE = new RegExp(
  [
    '(?<code>`+)(?<codeText>[\\s\\S]*?[^`])\\k<code>(?!`)',
    `(?<cite>${CITATION.source})`,
    '\\[(?<linkText>[^\\]\\n]+)\\]\\((?<linkUrl>https?:\\/\\/[^\\s)]+)\\)',
    '\\*\\*(?<bold>(?=\\S)[\\s\\S]+?(?<=\\S))\\*\\*',
    '(?<![\\w*])\\*(?<em>(?=[^\\s*])[\\s\\S]+?(?<=[^\\s*]))\\*(?![\\w*])',
    '(?<![\\w_])_(?<em2>(?=[^\\s_])[\\s\\S]+?(?<=[^\\s_]))_(?![\\w_])',
    '~~(?<strike>(?=\\S)[\\s\\S]+?(?<=\\S))~~',
    '(?<url>https?:\\/\\/[^\\s<>()\\[\\]]+[^\\s<>()\\[\\].,;:!?\'"])',
  ].join('|'),
  'u',
);

function citationChip(channel, date, time) {
  const label = `#${channel.trim()} ${date}${time ? ` ${time}` : ''}`;
  return h('button', { class: 'cite', type: 'button', title: 'Jump to this moment in Discord', dataset: { channel: channel.trim(), date, time: time || '' } }, label);
}

function renderInline(text, parent, depth = 0) {
  let rest = text;
  while (rest) {
    const match = depth > 6 ? null : INLINE.exec(rest);
    if (!match) {
      appendText(parent, rest);
      return;
    }
    if (match.index > 0) appendText(parent, rest.slice(0, match.index));
    const g = match.groups;
    if (g.codeText !== undefined) {
      parent.appendChild(h('code', null, g.codeText.trim()));
    } else if (g.cite !== undefined) {
      const m = CITATION.exec(g.cite);
      parent.appendChild(citationChip(m[1], m[2], m[3]));
    } else if (g.linkUrl !== undefined) {
      const a = h('a', { href: g.linkUrl, target: '_blank', rel: 'noopener noreferrer' });
      renderInline(g.linkText, a, depth + 1);
      parent.appendChild(a);
    } else if (g.bold !== undefined) {
      const el = h('strong');
      renderInline(g.bold, el, depth + 1);
      parent.appendChild(el);
    } else if (g.em !== undefined || g.em2 !== undefined) {
      const el = h('em');
      renderInline(g.em ?? g.em2, el, depth + 1);
      parent.appendChild(el);
    } else if (g.strike !== undefined) {
      const el = h('del');
      renderInline(g.strike, el, depth + 1);
      parent.appendChild(el);
    } else if (g.url !== undefined) {
      parent.appendChild(h('a', { href: g.url, target: '_blank', rel: 'noopener noreferrer' }, g.url));
    }
    rest = rest.slice(match.index + match[0].length);
  }
}

function appendText(parent, text) {
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (i > 0) parent.appendChild(document.createElement('br'));
    if (line) parent.appendChild(document.createTextNode(line));
  });
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'));
}

function indentWidth(text) {
  let width = 0;
  for (const ch of text) {
    if (ch === ' ') width += 1;
    else if (ch === '\t') width += 4;
    else break;
  }
  return width;
}

function renderList(lines, parent) {
  // Each item: { indent, ordered, start, text[], children[] }
  const root = { indent: -1, children: [] };
  const stack = [root];
  let current = null;
  for (const line of lines) {
    const m = LIST_ITEM.exec(line);
    if (m) {
      const indent = indentWidth(m[1]);
      while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
      const item = { indent, ordered: /\d/.test(m[2]), start: parseInt(m[2], 10), text: [m[3]], children: [] };
      stack[stack.length - 1].children.push(item);
      stack.push(item);
      current = item;
    } else if (current && line.trim()) {
      current.text.push(line.trim());
    }
  }
  const build = (items, container) => {
    let list = null;
    let listOrdered = null;
    for (const item of items) {
      if (!list || listOrdered !== item.ordered) {
        list = h(item.ordered ? 'ol' : 'ul');
        if (item.ordered && item.start > 1) list.setAttribute('start', String(item.start));
        listOrdered = item.ordered;
        container.appendChild(list);
      }
      const li = h('li');
      renderInline(item.text.join('\n'), li);
      if (item.children.length) build(item.children, li);
      list.appendChild(li);
    }
  };
  build(root.children, parent);
}

function renderBlocks(lines, parent) {
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i++; // closing fence (or end of text while still streaming)
      parent.appendChild(h('pre', null, h('code', null, body.join('\n'))));
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      // '#' and '##' are section titles, '###' a sub-heading, deeper levels small labels.
      const level = heading[1].length;
      const el = h(level <= 2 ? 'h3' : level === 3 ? 'h4' : 'h5');
      renderInline(heading[2], el);
      parent.appendChild(el);
      i++;
      continue;
    }

    if (RULE.test(line)) {
      parent.appendChild(h('hr'));
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const body = [];
      while (i < lines.length && QUOTE.test(lines[i])) body.push(QUOTE.exec(lines[i++])[1]);
      const quote = h('blockquote');
      renderBlocks(body, quote);
      parent.appendChild(quote);
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_DIVIDER.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const header = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(splitRow(lines[i++]));
      const table = h('table');
      const headRow = h('tr');
      for (const cell of header) {
        const th = h('th');
        renderInline(cell, th);
        headRow.appendChild(th);
      }
      table.appendChild(h('thead', null, headRow));
      const tbody = h('tbody');
      for (const row of rows) {
        const tr = h('tr');
        for (let c = 0; c < header.length; c++) {
          const td = h('td');
          renderInline(row[c] || '', td);
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      parent.appendChild(h('div', { class: 'table-wrap' }, table));
      continue;
    }

    if (LIST_ITEM.test(line)) {
      const body = [];
      while (i < lines.length) {
        const current = lines[i];
        if (LIST_ITEM.test(current)) body.push(current);
        else if (!current.trim()) {
          // A blank line ends the list unless the list clearly continues after it.
          const next = lines[i + 1];
          if (next === undefined || !(LIST_ITEM.test(next) || /^\s{2,}\S/.test(next))) break;
        } else if (/^\s+\S/.test(current)) body.push(current);
        else break;
        i++;
      }
      renderList(body, parent);
      continue;
    }

    const body = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !FENCE.test(lines[i]) &&
      !HEADING.test(lines[i]) &&
      !RULE.test(lines[i]) &&
      !QUOTE.test(lines[i]) &&
      !(LIST_ITEM.test(lines[i]) && body.length > 0)
    ) {
      body.push(lines[i].trim());
      i++;
    }
    if (body.length === 0) {
      // A lone list-like line that didn't open a list; treat as text to guarantee progress.
      body.push(lines[i].trim());
      i++;
    }
    const p = h('p');
    renderInline(body.join('\n'), p);
    parent.appendChild(p);
  }
}

/** Render Markdown text into a new element. */
export function renderMarkdown(text) {
  const root = h('div', { class: 'md' });
  renderBlocks(String(text || '').replace(/\r\n?/g, '\n').split('\n'), root);
  return root;
}
