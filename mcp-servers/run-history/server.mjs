// run-history: a read-only MCP server for run history in runs.jsonl, as written by agent-task (N7). See repo-history for structure.
// Written by the planner for specs/first-real-round-trip-spec.md T2. Imports only node:fs, node:path, node:url, node:process. No fs writes.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import process from 'node:process';
import { join } from 'node:path';

export const ROOT_PREFIX = '/opt/agent-docs/';
export const RUNS_FILE = 'runs.jsonl';
export const PROTOCOLS = Object.freeze(['2025-06-18', '2025-03-26']);
export const SERVER_INFO = Object.freeze({ name: 'run-history', version: '1.0.0' });
export const LIMITS = Object.freeze({
  runsBytes: 2000000,
  reply: 60000, // bytes of a JSON tool/call result
  inputLine: 1024 * 1024,
  maxRuns: 100,
});

export const TOOLS = Object.freeze([
  {
    name: 'recent_runs',
    description: 'List recent run records, newest first. Optional since and until (YYYY-MM-DD, inclusive), optional outcome (exact match), and max_results (1-100, default 50). Returns run_id, task_id, started_at, outcome, stop_code, pr, merged, verdict, reasons.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Start date, inclusive, YYYY-MM-DD.' },
        until: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'End date, inclusive, YYYY-MM-DD.' },
        outcome: { type: 'string', minLength: 1, maxLength: 100, description: 'Filter by exact outcome.' },
        max_results: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'run_review',
    description: 'Show the complete record for a run by run_id (1-100 chars, letters, digits, dot, underscore, colon, hyphen).',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,100}$' }
      },
      required: ['run_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]);

export const ERR = Object.freeze({
  noRuns: 'The run history is not available.',
  tooBig: 'The run history is over this server\'s size limit; no call is served.',
  args: 'The arguments are not valid for this tool.',
  notFound: 'No run matches that run_id.',
  internal: 'The server could not complete this call.',
});

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const RUN_ID_RE = /^[A-Za-z0-9._:-]{1,100}$/;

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

function safeSlice(x, n) {
  if (Array.isArray(x)) return x.slice(0, n);
  return [];
}

/** Read runs.jsonl, newest first. Skips lines that are not JSON objects. Refuses if missing, directory, or over LIMITS.runsBytes. */
export function readRuns(root) {
  const f = join(root, RUNS_FILE);
  let st;
  try { st = lstatSync(f); } catch { return { error: ERR.noRuns }; }
  if (!st.isFile()) return { error: ERR.noRuns };
  if (st.size > LIMITS.runsBytes) return { error: ERR.tooBig };
  let text;
  try {
    text = readFileSync(f, 'utf8');
  } catch { return { error: ERR.noRuns }; }
  if (Buffer.byteLength(text, 'utf8') > LIMITS.runsBytes) return { error: ERR.tooBig };
  const runs = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (!isPlain(j)) continue;
    runs.push(j);
  }
  return { runs };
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
  if (!Object.keys(args).every(k => k === 'since' || k === 'until' || k === 'outcome' || k === 'max_results'))
    return fail(ERR.args);
  const max = has(args, 'max_results') ? args.max_results : 50;
  if (!isInt(max, 1, LIMITS.maxRuns)) return fail(ERR.args);
  let since = null, until = null, outcome = null;
  if (has(args, 'since')) {
    if (typeof args.since !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(args.since)) return fail(ERR.args);
    since = args.since;
  }
  if (has(args, 'until')) {
    if (typeof args.until !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(args.until)) return fail(ERR.args);
    until = args.until;
  }
  if (has(args, 'outcome')) {
    if (typeof args.outcome !== 'string' || args.outcome.length < 1 || args.outcome.length > 100) return fail(ERR.args);
    outcome = args.outcome;
  }
  let hits = runs;
  if (since !== null) hits = hits.filter(x => typeof x.started_at === 'string' && x.started_at.slice(0, 10) >= since);
  if (until !== null) hits = hits.filter(x => typeof x.started_at === 'string' && x.started_at.slice(0, 10) <= until);
  if (outcome !== null) hits = hits.filter(x => x.outcome === outcome);
  const result = hits.slice(0, max).map(x => ({
    run_id: x.run_id,
    task_id: x.task_id,
    started_at: x.started_at,
    outcome: x.outcome,
    stop_code: x.stop?.code ?? null,
    pr: x.pr ?? null,
    merged: x.merged ?? null,
    verdict: x.review?.verdict ?? null,
    reasons: safeSlice(x.review?.reasons, 5) || [],
  }));
  const payload = { runs: result, total_matches: hits.length, truncated: hits.length > max };
  return fit(payload, 'runs');
}

function runReview(runs, args) {
  if (!Object.keys(args).every(k => k === 'run_id')) return fail(ERR.args);
  if (typeof args.run_id !== 'string' || !RUN_ID_RE.test(args.run_id)) return fail(ERR.args);
  const hit = runs.find(r => r.run_id === args.run_id);
  if (!hit) return fail(ERR.notFound);
  return fit(hit, '');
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
    if (isNote) return null; // notifications/initialized, etc.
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
          const rs = readRuns(r);
          if (rs.error) return reply(id, fail(rs.error));
          return reply(id, h(rs.runs, args));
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
