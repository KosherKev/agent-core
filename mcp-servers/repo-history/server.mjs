// repo-history: a read-only MCP server over agent-core's commit history (N5, specs/extension-requests-spec.md X10).
// Written by the planner after two agent build runs did not pass (X4 fallback). Same structure as mcp-servers/docs-search/server.mjs.
// It imports only node:fs and node:process. It starts no other program, opens no sockets, runs no git and writes no files;
// test/mcp-repo-history.test.js and test/mcp-servers-rules.test.js hold it to that by reading this source.
//
// Usage: node server.mjs <root>
//   <root> must be an absolute, real directory (no symlink anywhere in it) under /opt/agent-docs/. It holds history.txt, which
//   agent-task writes as root after each fetch: for each commit, newest first, a line 'commit <40-hex sha> <YYYY-MM-DD> <subject>',
//   then zero or more lines '<status><TAB><path>' (a moved or copied file: '<R|C><score><TAB><old><TAB><new>'); a merge commit lists the files
//   it changed against its first parent. The file is read again on every call.
// It speaks MCP over stdin/stdout as newline-delimited JSON-RPC 2.0 and answers only initialize, notifications/initialized, ping,
// tools/list and tools/call. It offers no resources, prompts, sampling or roots and never sends a request to the client.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import process from 'node:process';

export const ROOT_PREFIX = '/opt/agent-docs/';
export const HISTORY_FILE = 'history.txt';
export const PROTOCOLS = Object.freeze(['2025-06-18', '2025-03-26']);
export const SERVER_INFO = Object.freeze({ name: 'repo-history', version: '1.1.0' });
export const LIMITS = Object.freeze({
  historyBytes: 5000000, // a bigger history.txt is refused (agent-task writes at most this)
  reply: 60000, // bytes of the JSON tools/call result; under the registry's max_result_bytes (65536)
  words: 8, // recent_commits words
  subject: 300, // chars of a subject returned
  path: 400, // chars of a path returned
  inputLine: 1024 * 1024, // one JSON-RPC message from the client
});

const PREFIX_RE = /^(?!\/)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const COMMIT_RE = /^commit ([0-9a-f]{40}) (\d{4}-\d{2}-\d{2})(?: (.*))?$/;
const FILE_RE = /^([A-Z])[0-9]{0,3}\t([^\t]+)(?:\t([^\t]+))?$/;

// The tool definitions are fixed, so their definition hashes change only when this file does.
export const TOOLS = Object.freeze([
  {
    name: 'recent_commits',
    description: 'List commits on main, newest first (or oldest first with oldest_first): the history of the agent-core repository. Optional path_prefix keeps commits that changed a file under it; optional subject_starts_with keeps commits whose subject starts with that text (literal, case-sensitive); optional words keeps commits whose subject holds every word (literal, not case-sensitive, at most 8); optional since and until (YYYY-MM-DD, both inclusive) keep commits dated in that range. Returns sha, date and subject, up to max_results.',
    inputSchema: {
      type: 'object',
      properties: {
        path_prefix: { type: 'string', pattern: PREFIX_RE.source, maxLength: 200, description: 'A repo path or folder, for example docs/ or src/run/loop.js.' },
        subject_starts_with: { type: 'string', minLength: 1, maxLength: 200, description: 'A commit matches when its subject starts with this exact text, for example Merge task.' },
        words: { type: 'string', minLength: 1, maxLength: 200, description: 'Words separated by spaces; a commit matches when its subject holds every word.' },
        since: { type: 'string', pattern: DATE_RE.source, description: 'Keep commits dated on or after this day, YYYY-MM-DD.' },
        until: { type: 'string', pattern: DATE_RE.source, description: 'Keep commits dated on or before this day, YYYY-MM-DD.' },
        oldest_first: { type: 'boolean', default: false, description: 'List the oldest matching commits first.' },
        max_results: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'commit_files',
    description: 'Show one commit on main by its sha or a unique prefix of at least 7 hex characters: sha, date, subject and the files it changed (status A, M, D, R or C, and the path). A merge commit shows the files it changed against its first parent.',
    inputSchema: {
      type: 'object',
      properties: {
        sha: { type: 'string', pattern: SHA_RE.source },
      },
      required: ['sha'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]);

// Every tool error is one of these fixed sentences: never a stack trace, an absolute path or an echoed argument.
export const ERR = Object.freeze({
  noHistory: 'The commit history is not available.',
  tooBig: 'The commit history is over this server\'s size limit; no call is served.',
  args: 'The arguments are not valid for this tool.',
  words: 'words must hold 1 to 8 words.',
  notFound: 'No commit on main matches that sha.',
  ambiguous: 'More than one commit matches that sha prefix; give more characters.',
  internal: 'The server could not complete this call.',
});

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const clean = (s, max) => String(s).replace(/[^\x20-\x7e]/g, '?').slice(0, max);

/** Is `root` acceptable under `prefix`? Absolute, plain characters, a real directory, no symlink in it. */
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

/** Parse history text into [{ sha, date, subject, files: [{ status, path, from? }] }], in file order (newest first). Lines that fit
 * neither form are skipped. */
export function parseHistory(text) {
  const commits = [];
  let cur = null;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line === '') continue;
    const c = COMMIT_RE.exec(line);
    if (c) { cur = { sha: c[1], date: c[2], subject: clean(c[3] ?? '', LIMITS.subject), files: [] }; commits.push(cur); continue; }
    const f = FILE_RE.exec(line);
    if (f && cur) {
      if (f[3] !== undefined) cur.files.push({ status: f[1], path: clean(f[3], LIMITS.path), from: clean(f[2], LIMITS.path) });
      else cur.files.push({ status: f[1], path: clean(f[2], LIMITS.path) });
    }
  }
  return commits;
}

/** Read history.txt again: a regular file (not a symlink) within the size limit. Returns { commits } or { error }. */
export function readHistory(root) {
  const f = `${root}/${HISTORY_FILE}`;
  let st;
  try { st = lstatSync(f); } catch { return { error: ERR.noHistory }; }
  if (!st.isFile()) return { error: ERR.noHistory };
  if (st.size > LIMITS.historyBytes) return { error: ERR.tooBig };
  let text;
  try { text = readFileSync(f, 'utf8'); } catch { return { error: ERR.noHistory }; }
  if (Buffer.byteLength(text, 'utf8') > LIMITS.historyBytes) return { error: ERR.tooBig };
  return { commits: parseHistory(text) };
}

// A tools/call result: the payload as JSON text in one text part.
const ok = (payload) => ({ content: [{ type: 'text', text: JSON.stringify(payload) }] });
const fail = (sentence) => ({ content: [{ type: 'text', text: sentence }], isError: true });
const size = (result) => Buffer.byteLength(JSON.stringify(result), 'utf8');

/** Drop items from the end of payload[key] until the result fits the reply limit; sets truncated when anything goes. */
function fit(payload, key) {
  if (size(ok(payload)) <= LIMITS.reply) return ok(payload);
  payload.truncated = true;
  const items = payload[key];
  while (items.length > 0 && size(ok(payload)) > LIMITS.reply * 2) items.length = Math.floor(items.length / 2);
  while (items.length > 0 && size(ok(payload)) > LIMITS.reply) items.pop();
  return ok(payload);
}

const under = (path, prefix) => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`);

function recentCommits(commits, args) {
  if (!Object.keys(args).every((k) => ['path_prefix', 'subject_starts_with', 'words', 'since', 'until', 'oldest_first', 'max_results'].includes(k))) return fail(ERR.args);
  const max = has(args, 'max_results') ? args.max_results : 20;
  if (!isInt(max, 1, 50)) return fail(ERR.args);
  const oldest = has(args, 'oldest_first') ? args.oldest_first : false;
  if (typeof oldest !== 'boolean') return fail(ERR.args);
  let starts = null;
  if (has(args, 'subject_starts_with')) {
    if (typeof args.subject_starts_with !== 'string' || args.subject_starts_with.length < 1 || args.subject_starts_with.length > 200) return fail(ERR.args);
    starts = args.subject_starts_with;
  }
  let prefix = null;
  if (has(args, 'path_prefix')) {
    if (typeof args.path_prefix !== 'string' || args.path_prefix.length > 200 || !PREFIX_RE.test(args.path_prefix)) return fail(ERR.args);
    prefix = args.path_prefix;
  }
  let words = [];
  if (has(args, 'words')) {
    if (typeof args.words !== 'string' || args.words.length < 1 || args.words.length > 200) return fail(ERR.args);
    words = args.words.toLowerCase().split(/\s+/).filter((w) => w !== '');
    if (words.length < 1 || words.length > LIMITS.words) return fail(ERR.words);
  }
  let since = null; let until = null;
  if (has(args, 'since')) { if (typeof args.since !== 'string' || !DATE_RE.test(args.since)) return fail(ERR.args); since = args.since; }
  if (has(args, 'until')) { if (typeof args.until !== 'string' || !DATE_RE.test(args.until)) return fail(ERR.args); until = args.until; }
  const hits = commits.filter((c) => {
    // dates are YYYY-MM-DD, so string order is date order
    if (since !== null && c.date < since) return false;
    if (until !== null && c.date > until) return false;
    if (starts !== null && !c.subject.startsWith(starts)) return false;
    if (words.length && !words.every((w) => c.subject.toLowerCase().includes(w))) return false;
    if (prefix !== null && !c.files.some((f) => under(f.path, prefix) || (f.from !== undefined && under(f.from, prefix)))) return false;
    return true;
  });
  if (oldest) hits.reverse();
  const payload = { commits: hits.slice(0, max).map((c) => ({ sha: c.sha, date: c.date, subject: c.subject })), total_matches: hits.length, truncated: hits.length > max };
  return fit(payload, 'commits');
}

function commitFiles(commits, args) {
  if (!Object.keys(args).every((k) => k === 'sha')) return fail(ERR.args);
  if (typeof args.sha !== 'string' || !SHA_RE.test(args.sha)) return fail(ERR.args);
  const hits = commits.filter((c) => c.sha.startsWith(args.sha));
  if (hits.length === 0) return fail(ERR.notFound);
  if (hits.length > 1) return fail(ERR.ambiguous);
  const c = hits[0];
  const payload = { sha: c.sha, date: c.date, subject: c.subject, files: c.files.map((f) => ({ ...f })), total_files: c.files.length, truncated: false };
  return fit(payload, 'files');
}

const HANDLERS = { recent_commits: recentCommits, commit_files: commitFiles };

/**
 * A server over one root. `prefix` is fixed to /opt/agent-docs/ when run as a program; tests pass their own temp prefix.
 * Returns null when the root is refused. handle(message) returns the reply object, or null for a notification.
 */
export function createServer({ root, prefix = ROOT_PREFIX }) {
  if (!checkRoot(root, prefix)) return null;
  const r = root.endsWith('/') ? root.slice(0, -1) : root;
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
        try {
          const hist = readHistory(r);
          if (hist.error) return reply(id, fail(hist.error));
          return reply(id, h(hist.commits, args));
        } catch { return reply(id, fail(ERR.internal)); }
      }
      default:
        return error(id, -32601, 'Method not found');
    }
  };
  return { handle };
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
    process.stderr.write(`repo-history: usage: server.mjs <root>, where <root> is a real directory under ${ROOT_PREFIX}; refusing to start\n`);
    process.exit(2);
  }
  // No process.exit here: the process ends once stdin has ended and the last reply is flushed.
  if ((await runStdio(server, process.stdin, process.stdout)) === 'too_large') process.exitCode = 1;
}

const self = decodeURIComponent(new URL(import.meta.url).pathname);
if (process.argv[1] === self) main();
