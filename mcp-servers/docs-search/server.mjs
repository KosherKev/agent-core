// docs-search: a read-only MCP server over one folder of Markdown docs (agent-core first-connector spec, section 2.2).
// Locked path. It imports only node:fs, node:path and node:process. It starts no other program, opens no sockets and
// writes no files; test/docs-search.test.js holds it to that by reading this source.
//
// Usage: node server.mjs <root>
//   <root> must be an absolute, real directory (no symlink anywhere in it) under /opt/agent-docs/.
// It speaks MCP over stdin/stdout as newline-delimited JSON-RPC 2.0 and answers only initialize,
// notifications/initialized, ping, tools/list and tools/call. It offers no resources, prompts, sampling or roots and
// never sends a request to the client. The gateway starts a fresh copy for every call, so the walk below runs per call.
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

export const ROOT_PREFIX = '/opt/agent-docs/';
export const PROTOCOLS = Object.freeze(['2025-06-18', '2025-03-26']);
export const SERVER_INFO = Object.freeze({ name: 'docs-search', version: '1.0.0' });
export const LIMITS = Object.freeze({
  files: 5000, // .md files taken by the walk
  entries: 50000, // directory entries looked at, of any kind
  depth: 32, // folder depth
  fileBytes: 4 * 1024 * 1024, // a bigger .md file is skipped and counted
  totalBytes: 128 * 1024 * 1024, // all taken files together
  reply: 60000, // bytes of the JSON tools/call result; under the registry's max_result_bytes (65536)
  countStop: 10000, // search_docs stops counting matches here
  matchText: 300, // chars of a matching line returned around the first word
  words: 8, // search_docs words
  lineChars: 4000, // read_doc cuts a longer line here
  listEntries: 500, // list_docs entries
  inputLine: 1024 * 1024, // one JSON-RPC message from the client
});

// Relative doc paths: letters, digits and ._-/ only, no leading "/", no "..", no empty segment.
const PATH_RE = /^(?!\/)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,197}\.md$/;
const PREFIX_RE = /^(?!\/)(?!.*\.\.)[A-Za-z0-9._/-]{0,100}$/;
const NAME_RE = /^[A-Za-z0-9._-]+$/;

// The tool definitions are fixed, so their definition hashes change only when this file does.
export const TOOLS = Object.freeze([
  {
    name: 'search_docs',
    description: 'Search the docs for lines that contain all of the given words. Literal and not case-sensitive (no regex); at most 8 words. Returns the file, line number and text of each matching line, up to max_results.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 2, maxLength: 200, description: 'Words separated by spaces; a line matches when it holds every word.' },
        max_results: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'read_doc',
    description: 'Read part of one doc by the relative path that search_docs or list_docs gave. Each returned line starts with its line number. At most 400 lines per call.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', pattern: PATH_RE.source, maxLength: 200 },
        start_line: { type: 'integer', minimum: 1, maximum: 10000000, default: 1 },
        max_lines: { type: 'integer', minimum: 1, maximum: 400, default: 200 },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'list_docs',
    description: 'List the doc files and their sizes, optionally only those whose path starts with prefix. At most 500 entries.',
    inputSchema: {
      type: 'object',
      properties: {
        prefix: { type: 'string', pattern: PREFIX_RE.source, maxLength: 100 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]);

// Every tool error is one of these fixed sentences: never a stack trace, an absolute path or an echoed argument.
export const ERR = Object.freeze({
  overLimit: 'The docs folder is over this server\'s limits; no call is served.',
  args: 'The arguments are not valid for this tool.',
  words: 'The query must hold 1 to 8 words.',
  notFound: 'No such document.',
  pastEnd: 'start_line is past the end of the document.',
  internal: 'The server could not complete this call.',
});

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** Is `root` acceptable as the docs root under `prefix`? Absolute, plain characters, a real directory, no symlink in it. */
export function checkRoot(root, prefix = ROOT_PREFIX) {
  if (typeof root !== 'string' || !/^\/[A-Za-z0-9._/-]+$/.test(root)) return false;
  const r = root.endsWith('/') ? root.slice(0, -1) : root;
  if (!`${r}/`.startsWith(prefix) || `${r}/` === prefix) return false;
  if (r.split('/').some((s) => s === '..' || s === '.')) return false;
  try {
    const st = lstatSync(r);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    return realpathSync(r) === r;
  } catch {
    return false;
  }
}

/** Walk `root` without following symlinks. Returns { files: [{path, abs, bytes}] sorted by path, over, skippedBig }. */
export function walk(root) {
  const files = [];
  let entries = 0; let total = 0; let skippedBig = 0; let over = false;
  const visit = (abs, rel, depth) => {
    if (over) return;
    if (depth > LIMITS.depth) { over = true; return; }
    let list;
    try { list = readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (over) return;
      if (++entries > LIMITS.entries) { over = true; return; }
      if (!NAME_RE.test(e.name) || e.name === '.' || e.name === '..') continue;
      const childRel = rel === '' ? e.name : `${rel}/${e.name}`;
      const childAbs = join(abs, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { visit(childAbs, childRel, depth + 1); continue; }
      if (!e.isFile() || !e.name.endsWith('.md') || !PATH_RE.test(childRel)) continue;
      let st;
      try { st = lstatSync(childAbs); } catch { continue; }
      if (!st.isFile()) continue;
      if (st.size > LIMITS.fileBytes) { skippedBig++; continue; }
      if (files.length >= LIMITS.files) { over = true; return; }
      total += st.size;
      if (total > LIMITS.totalBytes) { over = true; return; }
      files.push({ path: childRel, abs: childAbs, bytes: st.size });
    }
  };
  visit(root, '', 0);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, over, skippedBig };
}

/** Read one taken file again, refusing anything that is no longer a regular file within the size limit. */
function readTaken(f) {
  const st = lstatSync(f.abs);
  if (!st.isFile() || st.size > LIMITS.fileBytes) throw new Error('changed');
  const lines = readFileSync(f.abs, 'utf8').split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop(); // a final newline ends the last line, it is not one more
  return lines;
}

// A tools/call result: the payload as JSON text in one text part.
const ok = (payload) => ({ content: [{ type: 'text', text: JSON.stringify(payload) }] });
const fail = (sentence) => ({ content: [{ type: 'text', text: sentence }], isError: true });
const size = (result) => Buffer.byteLength(JSON.stringify(result), 'utf8');

/** Drop items from the end of payload[key] until the result fits the reply limit; sets truncated when anything goes. */
function fit(payload, key, after) {
  if (size(ok(payload)) <= LIMITS.reply) return ok(payload);
  payload.truncated = true;
  const items = payload[key];
  // Halve first, then step, so a large list is not re-measured once per item.
  while (items.length > 0 && size(ok(payload)) > LIMITS.reply * 2) { items.length = Math.floor(items.length / 2); after?.(payload); }
  while (items.length > 0 && size(ok(payload)) > LIMITS.reply) { items.pop(); after?.(payload); }
  return ok(payload);
}

function searchDocs(files, args) {
  const keys = Object.keys(args);
  if (!keys.every((k) => k === 'query' || k === 'max_results')) return fail(ERR.args);
  const { query } = args;
  const max = has(args, 'max_results') ? args.max_results : 20;
  if (typeof query !== 'string' || query.length < 2 || query.length > 200 || !isInt(max, 1, 50)) return fail(ERR.args);
  const words = query.toLowerCase().split(/\s+/).filter((w) => w !== '');
  if (words.length < 1 || words.length > LIMITS.words) return fail(ERR.words);
  const matches = []; let total = 0; let filesMatched = 0; let stopped = false;
  for (const f of files) {
    if (stopped) break;
    const lines = readTaken(f);
    let hit = false;
    for (let i = 0; i < lines.length; i++) {
      const low = lines[i].toLowerCase();
      if (!words.every((w) => low.includes(w))) continue;
      hit = true;
      total++;
      if (matches.length < max) {
        const line = lines[i];
        const at = Math.min(low.indexOf(words[0]), line.length);
        const start = Math.max(0, Math.min(at - 100, line.length - LIMITS.matchText));
        matches.push({ path: f.path, line: i + 1, text: line.slice(start, start + LIMITS.matchText) });
      }
      if (total >= LIMITS.countStop) { stopped = true; break; }
    }
    if (hit) filesMatched++;
  }
  const payload = { matches, total_matches: total, files_matched: filesMatched, truncated: stopped || total > matches.length };
  return fit(payload, 'matches');
}

function readDoc(files, args) {
  const keys = Object.keys(args);
  if (!keys.every((k) => k === 'path' || k === 'start_line' || k === 'max_lines')) return fail(ERR.args);
  const { path } = args;
  const start = has(args, 'start_line') ? args.start_line : 1;
  const max = has(args, 'max_lines') ? args.max_lines : 200;
  if (typeof path !== 'string' || path.length > 200 || !PATH_RE.test(path) || !isInt(start, 1, 10000000) || !isInt(max, 1, 400)) return fail(ERR.args);
  const f = files.find((x) => x.path === path);
  if (!f) return fail(ERR.notFound);
  const lines = readTaken(f);
  if (start > lines.length) return fail(ERR.pastEnd);
  let cut = false;
  const out = lines.slice(start - 1, start - 1 + max).map((l, i) => {
    let t = l;
    if (t.length > LIMITS.lineChars) { t = t.slice(0, LIMITS.lineChars); cut = true; }
    return `${start + i}: ${t}`;
  });
  const payload = { path, start_line: start, end_line: start - 1 + out.length, total_lines: lines.length, truncated: cut, lines: out };
  const setEnd = (p) => { p.end_line = start - 1 + p.lines.length; };
  fit(payload, 'lines', setEnd);
  const { lines: kept, ...rest } = payload;
  return ok({ ...rest, text: kept.join('\n') });
}

function listDocs(files, args) {
  const keys = Object.keys(args);
  if (!keys.every((k) => k === 'prefix')) return fail(ERR.args);
  const prefix = has(args, 'prefix') ? args.prefix : '';
  if (typeof prefix !== 'string' || prefix.length > 100 || !PREFIX_RE.test(prefix)) return fail(ERR.args);
  const all = files.filter((f) => f.path.startsWith(prefix));
  const payload = { files: all.slice(0, LIMITS.listEntries).map((f) => ({ path: f.path, bytes: f.bytes })), total: all.length, truncated: all.length > LIMITS.listEntries };
  return fit(payload, 'files');
}

const HANDLERS = { search_docs: searchDocs, read_doc: readDoc, list_docs: listDocs };

/**
 * A server over one root. `prefix` is fixed to /opt/agent-docs/ when run as a program; tests pass their own temp prefix.
 * Returns null when the root is refused. handle(message) returns the reply object, or null for a notification.
 */
export function createServer({ root, prefix = ROOT_PREFIX }) {
  if (!checkRoot(root, prefix)) return null;
  const r = root.endsWith('/') ? root.slice(0, -1) : root;
  const tree = walk(r);
  let initialized = false;
  const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
  const error = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  const handle = (m) => {
    if (!isPlain(m) || m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
      const id = isPlain(m) && (typeof m.id === 'string' || Number.isSafeInteger(m.id)) ? m.id : null;
      return error(id, -32600, 'Invalid request');
    }
    const isNote = !has(m, 'id');
    if (isNote) return null; // notifications/initialized and any other notification: no reply
    const { id } = m;
    if (!(typeof id === 'string' || Number.isSafeInteger(id))) return error(null, -32600, 'Invalid request');
    const params = has(m, 'params') ? m.params : {};
    if (!isPlain(params)) return error(id, -32602, 'Invalid params');
    switch (m.method) {
      case 'initialize': {
        if (!PROTOCOLS.includes(params.protocolVersion)) return error(id, -32602, 'Unsupported protocol version');
        initialized = true;
        return reply(id, { protocolVersion: params.protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO });
      }
      case 'ping':
        return reply(id, {});
      case 'tools/list':
        if (!initialized) return error(id, -32600, 'Not initialized');
        return reply(id, { tools: TOOLS });
      case 'tools/call': {
        if (!initialized) return error(id, -32600, 'Not initialized');
        const h = typeof params.name === 'string' && has(HANDLERS, params.name) ? HANDLERS[params.name] : null;
        if (!h) return error(id, -32602, 'Unknown tool');
        const args = has(params, 'arguments') ? params.arguments : {};
        if (!isPlain(args)) return reply(id, fail(ERR.args));
        if (tree.over) return reply(id, fail(ERR.overLimit));
        try { return reply(id, h(tree.files, args)); } catch { return reply(id, fail(ERR.internal)); }
      }
      default:
        return error(id, -32601, 'Method not found');
    }
  };
  return { handle, tree };
}

/** Read newline-delimited JSON-RPC from `input`, write one reply line per request to `output`. Resolves 'end' when input
 * ends, or 'too_large' after refusing a message over the input limit (the session is over then). */
export function runStdio(server, input, output) {
  return new Promise((resolve) => {
    let buf = '';
    let closed = false;
    const finish = (why) => { if (!closed) { closed = true; resolve(why); } };
    const line = (text) => {
      if (text.trim() === '') return;
      let m;
      try { m = JSON.parse(text); } catch { output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`); return; }
      const r = server.handle(m);
      if (r !== null) output.write(`${JSON.stringify(r)}\n`);
    };
    input.setEncoding('utf8');
    input.on('data', (chunk) => {
      if (closed) return;
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const t = buf.slice(0, i); buf = buf.slice(i + 1); line(t); }
      if (buf.length > LIMITS.inputLine) {
        output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message too large' } })}\n`);
        buf = '';
        input.destroy();
        finish('too_large');
      }
    });
    input.on('end', () => { if (!closed && buf !== '') line(buf); finish('end'); });
    input.on('error', () => finish('end'));
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const server = argv.length === 1 ? createServer({ root: argv[0] }) : null;
  if (server === null) {
    process.stderr.write(`docs-search: usage: server.mjs <root>, where <root> is a real directory under ${ROOT_PREFIX}; refusing to start\n`);
    process.exit(2);
  }
  // No process.exit here: the process ends once stdin has ended and the last reply is flushed.
  if ((await runStdio(server, process.stdin, process.stdout)) === 'too_large') process.exitCode = 1;
}

const self = decodeURIComponent(new URL(import.meta.url).pathname);
if (process.argv[1] === self) main();
