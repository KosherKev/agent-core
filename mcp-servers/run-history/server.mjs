// run-history: a read-only MCP server over agent-core's runs.jsonl (N7, specs/first-real-round-trip-spec.md T2)
// Written to match the same protocol structure as mcp-servers/repo-history/server.mjs but for runs.jsonl from src/run/runexport.js.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import process from 'node:process';
import path from 'node:path';

export const ROOT_PREFIX = '/opt/agent-docs/';
export const RUNS_FILE = 'runs.jsonl';
export const PROTOCOLS = Object.freeze(['2025-06-18', '2025-03-26']);
export const SERVER_INFO = Object.freeze({ name: 'run-history', version: '1.0.0' });
export const LIMITS = Object.freeze({
  runsBytes: 2_000_000,
  reply: 60000,
  run_id: /^[A-Za-z0-9._:-]{1,100}$/,
  inputLine: 1024 * 1024,
});

export const TOOLS = Object.freeze([
  {
    name: 'recent_runs',
    description: 'List recent task runs, newest first (optional since/until YYYY-MM-DD, outcome exact match, max_results 1-100, default 50).',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Keep runs started at or after this date.' },
        until: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Keep runs started at or before this date.' },
        outcome: { type: 'string', minLength: 1, maxLength: 100, description: 'Keep runs whose outcome field matches this string exactly.' },
        max_results: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'run_review',
    description: 'Show a single run (by run_id), including review if present. Returns the full record of that run or an error if not found.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,100}$' },
      },
      required: ['run_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]);

export const ERR = Object.freeze({
  noRuns: "The run history is not available.",
  tooBig: "The run history file is over this server's size limit; no call is served.",
  args: "The arguments are not valid for this tool.",
  outcome: "outcome must be a non-empty string up to 100 characters.",
  notFound: "No run matches that run_id.",
  internal: "The server could not complete this call.",
});

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const clean = (s, max) => typeof s === 'string' ? s.replace(/[\x00-\x1F\x7F]/g, '?').slice(0, max) : '';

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

function parseRuns(text) {
  // Returns array of valid JSON objects (valid recordOf objects), skipping non-objects or parse errors.
  const runs = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let obj = null;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!isPlain(obj)) continue;
    // Needed fields: run_id, task_id, started_at, outcome, stop, pr, merged, verdict, reasons (from review)
    runs.push(obj);
  }
  return runs;
}

export function readRuns(root) {
  const f = path.join(root, RUNS_FILE);
  let st;
  try { st = lstatSync(f); } catch { return { error: ERR.noRuns }; }
  if (!st.isFile()) return { error: ERR.noRuns };
  if (st.size > LIMITS.runsBytes) return { error: ERR.tooBig };
  let text;
  try { text = readFileSync(f, 'utf8'); } catch { return { error: ERR.noRuns }; }
  if (Buffer.byteLength(text, 'utf8') > LIMITS.runsBytes) return { error: ERR.tooBig };
  return { runs: parseRuns(text) };
}

const ok = (payload) => ({ content: [{ type: 'text', text: JSON.stringify(payload) }] });
const fail = (sentence) => ({ content: [{ type: 'text', text: sentence }], isError: true });
const size = (result) => Buffer.byteLength(JSON.stringify(result), 'utf8');

function fit(payload, key) {
  if (size(ok(payload)) <= LIMITS.reply) return ok(payload);
  payload.truncated = true;
  const items = payload[key];
  while (items.length > 0 && size(ok(payload)) > LIMITS.reply * 2) items.length = Math.floor(items.length / 2);
  while (items.length > 0 && size(ok(payload)) > LIMITS.reply) items.pop();
  return ok(payload);
}

function recentRuns(runs, args) {
  // Allowed args: since, until, outcome, max_results
  if (!Object.keys(args).every((k) => ["since", "until", "outcome", "max_results"].includes(k))) return fail(ERR.args);
  let max = has(args, 'max_results') ? args.max_results : 50;
  if (!isInt(max, 1, 100)) return fail(ERR.args);
  let since = has(args, 'since') ? args.since : null;
  let until = has(args, 'until') ? args.until : null;
  let outcome = has(args, 'outcome') ? args.outcome : undefined;
  if (since !== null && (typeof since !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(since))) return fail(ERR.args);
  if (until !== null && (typeof until !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(until))) return fail(ERR.args);
  if (outcome !== undefined && (typeof outcome !== 'string' || !outcome.length || outcome.length > 100)) return fail(ERR.outcome);
  // newest first in file; compare with first 10 chars of started_at.
  let filtered = runs.filter((r) => {
    if (since && (!r.started_at || typeof r.started_at !== 'string' || r.started_at.slice(0, 10) < since)) return false;
    if (until && (!r.started_at || typeof r.started_at !== 'string' || r.started_at.slice(0, 10) > until)) return false;
    if (outcome !== undefined && r.outcome !== outcome) return false;
    return true;
  });
  const mapped = filtered.slice(0, max).map((r) => {
    return {
      run_id: r.run_id ?? null,
      task_id: r.task_id ?? null,
      started_at: r.started_at ?? null,
      outcome: r.outcome ?? null,
      stop_code: r.stop && typeof r.stop === 'object' ? r.stop.code ?? null : null,
      pr: r.pr ?? null,
      merged: r.merged ?? null,
      verdict: r.review && typeof r.review === 'object' ? r.review.verdict ?? null : null,
      reasons: r.review && Array.isArray(r.review.reasons) ? r.review.reasons : [],
    };
  });
  const payload = { runs: mapped, total_matches: filtered.length, truncated: filtered.length > max };
  return fit(payload, 'runs');
}

function runReview(runs, args) {
  if (!Object.keys(args).every((k) => k === 'run_id')) return fail(ERR.args);
  const pat = LIMITS.run_id;
  if (typeof args.run_id !== 'string' || !pat.test(args.run_id)) return fail(ERR.args);
  const found = runs.find((r) => r.run_id === args.run_id);
  if (!found) return fail(ERR.notFound);
  return fit(found, null); // fit to reply limit but no key to truncate
}

const HANDLERS = { recent_runs: recentRuns, run_review: runReview };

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
    if (isNote) return null;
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
          const runsData = readRuns(r);
          if (runsData.error) return reply(id, fail(runsData.error));
          return reply(id, h(runsData.runs, args));
        } catch { return reply(id, fail(ERR.internal)); }
      }
      default:
        return error(id, -32601, 'Method not found');
    }
  };
  return { handle };
}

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
    process.stderr.write(`run-history: usage: server.mjs <root>, where <root> is a real directory under ${ROOT_PREFIX}; refusing to start\n`);
    process.exit(2);
  }
  if ((await runStdio(server, process.stdin, process.stdout)) === 'too_large') process.exitCode = 1;
}

const self = decodeURIComponent(new URL(import.meta.url).pathname);
if (process.argv[1] === self) main();
