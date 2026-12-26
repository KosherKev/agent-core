import { connect } from 'node:net';
import { createHash } from 'node:crypto';
import { pathInScope } from './push.js';

/**
 * run_tests, part 2 (specs/run-tests-spec.md R1, R3, R4): the gateway's side of a builder test run. The gateway checks the request against the
 * run's grant, sends it to the test sandbox (deploy/test/test-runner.mjs on /run/agent-test/test.sock, uid 2040, no network) and records it.
 * The sandbox takes one connection at a time; a connection it closes with no answer byte is tried again under the F2 busy rule.
 */
export const TEST_SOCKET = '/run/agent-test/test.sock';
export const TEST_LIMITS = Object.freeze({ MAX_CALLS_PER_RUN: 6, FILES_BYTES: 400_000, MAX_FILES: 50, OUTPUT_CHARS: 6000, FAILING_KEPT: 20, ANSWER_BYTES: 64 * 1024, TIMEOUT_MS: 100_000 });
export const TEST_RETRY = Object.freeze({ RETRIES: 5, FIRST_MS: 100, MAX_MS: 1600, CAP_MS: 3000 });
export const TEST_PATH = /^test\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.test\.(?:js|mjs)$/;
const SEG = /^[A-Za-z0-9._-]{1,100}$/;
const SHA40 = /^[0-9a-f]{40}$/;
const RETRYABLE = new Set(['ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'EAGAIN', 'closed']);
/** Codes the sandbox answers with; the gateway passes them on as the request's error code. */
export const SANDBOX_CODES = Object.freeze(['bad_request', 'not_a_test_file', 'bad_path', 'files_too_large', 'request_too_large', 'base_unknown', 'internal']);

const plainPath = (p) => typeof p === 'string' && p.length > 0 && p.length <= 300 && p.split('/').every((s) => SEG.test(s) && s !== '.' && s !== '..' && s !== '.git' && s !== 'node_modules');

/**
 * Check a runTests request against the run's grant. Returns { ok: true, req } (the request for the sandbox) or { ok: false, code, message }.
 * The test file and every file sent must be inside the grant's scope paths; the base must be a full commit sha.
 */
export function checkTestRequest(p, grant) {
  const no = (code, message) => ({ ok: false, code, message });
  const scope = Array.isArray(grant?.scope?.paths) ? grant.scope.paths : [];
  if (!scope.length || scope.some((s) => typeof s !== 'string')) return no('tests_not_allowed', 'this run has no scope paths, so it cannot run tests');
  if (typeof p.path !== 'string' || !TEST_PATH.test(p.path) || !plainPath(p.path)) return no('not_a_test_file', 'path must be a test file under test/ ending in .test.js or .test.mjs');
  if (!pathInScope(p.path, scope)) return no('outside_scope', 'the test file is not inside this run\'s scope');
  if (typeof p.base_sha !== 'string' || !SHA40.test(p.base_sha)) return no('invalid_request', 'base_sha must be a 40-hex commit');
  if (!p.files || typeof p.files !== 'object' || Array.isArray(p.files)) return no('invalid_request', 'files must be an object');
  const names = Object.keys(p.files);
  if (names.length === 0 || names.length > TEST_LIMITS.MAX_FILES) return no('invalid_request', `files must hold 1 to ${TEST_LIMITS.MAX_FILES} entries`);
  let bytes = 0;
  for (const n of names) {
    if (!plainPath(n)) return no('bad_path', 'a file path is not a plain repository path');
    if (!pathInScope(n, scope)) return no('outside_scope', 'a file sent is not inside this run\'s scope');
    if (typeof p.files[n] !== 'string') return no('invalid_request', 'each file content must be a string');
    bytes += Buffer.byteLength(p.files[n], 'utf8');
  }
  if (bytes > TEST_LIMITS.FILES_BYTES) return no('files_too_large', `the files are over ${TEST_LIMITS.FILES_BYTES} bytes`);
  return { ok: true, req: { base_sha: p.base_sha, path: p.path, files: p.files }, bytes };
}

/** sha256 of the files sent, in path order: what the run file keeps instead of the files. */
export function filesSha256(files) {
  const h = createHash('sha256');
  for (const n of Object.keys(files).sort()) h.update(`${n}\0${Buffer.byteLength(files[n], 'utf8')}\0`).update(files[n]).update('\0');
  return h.digest('hex');
}

/** One attempt on the socket: one request line out, one answer line in, or { transport: code, answered }. */
export function sendOnce(req, socketPath = TEST_SOCKET, timeoutMs = TEST_LIMITS.TIMEOUT_MS) {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0); let settled = false; let answered = false;
    const end = (v) => { if (!settled) { settled = true; resolve(v); } };
    const s = connect(socketPath);
    s.setTimeout(timeoutMs, () => { s.destroy(); end({ transport: 'timeout', answered }); });
    s.on('connect', () => s.write(`${JSON.stringify(req)}\n`));
    s.on('data', (b) => {
      answered = true; buf = Buffer.concat([buf, b]);
      if (buf.length > TEST_LIMITS.ANSWER_BYTES) { s.destroy(); end({ transport: 'answer_too_large', answered }); return; }
      const nl = buf.indexOf(10);
      if (nl >= 0) { s.destroy(); try { end({ answer: JSON.parse(buf.subarray(0, nl).toString('utf8')) }); } catch { end({ transport: 'bad_answer', answered }); } }
    });
    s.on('error', (e) => end({ transport: String(e?.code ?? 'error'), answered }));
    s.on('close', () => end({ transport: 'closed', answered }));
  });
}

/** Send with the F2 busy rule: a no-answer refusal is tried again (nothing ran on it); anything else is final. Returns { answer } or { transport, retries }. */
export async function sendTests(req, { socketPath = TEST_SOCKET, once = sendOnce, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), timeoutMs = TEST_LIMITS.TIMEOUT_MS } = {}) {
  let waited = 0; let delay = TEST_RETRY.FIRST_MS;
  for (let i = 0; ; i += 1) {
    const a = await once(req, socketPath, timeoutMs);
    if (a.answer !== undefined) return { answer: a.answer, retries: i };
    if (a.answered || !RETRYABLE.has(a.transport) || i >= TEST_RETRY.RETRIES || waited + delay > TEST_RETRY.CAP_MS) return { transport: a.transport, retries: i };
    await sleep(delay); waited += delay; delay = Math.min(delay * 2, TEST_RETRY.MAX_MS);
  }
}

/** The sandbox's answer, shaped and cut for the builder: counts, failing names and messages, the output tail (each text redacted). */
export function shapeAnswer(a, redact = (x) => x) {
  const n = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
  const text = (v, max) => redact(String(v ?? '')).replace(/[^\x09\x0a\x20-\x7e]/g, '?').slice(0, max);
  const failing = (Array.isArray(a.failing) ? a.failing : []).slice(0, TEST_LIMITS.FAILING_KEPT).map((f) => ({ name: text(f?.name, 200), message: text(f?.message, 200) }));
  const out = text(a.output, 1_000_000);
  return { ok: a.ok === true, passed: n(a.passed), failed: n(a.failed), timeout: a.timeout === true, failing, output: out.length > TEST_LIMITS.OUTPUT_CHARS ? `...${out.slice(-(TEST_LIMITS.OUTPUT_CHARS - 3))}` : out, ms: n(a.ms) };
}
