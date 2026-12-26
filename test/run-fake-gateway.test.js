import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from '../src/gateway/client.js';
import { makeRunConfig } from '../src/run/config.js';
import { makeTask } from '../src/run/task.js';

export const CHECKS = ['run', 'pr', 'up_to_date', 'checks', 'locked_paths', 'risk_tier', 'context_paths', 'overseer'];
export const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const stripNames = (calls) => calls.map((c) => c.method);

/** A temp world: a local bare origin with one commit on main, a work root, a socket dir and a run config pointing at them. */
export function makeEnv(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rl-'));
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'init', '-q', '-b', 'main', seed);
  mkdirSync(join(seed, 'docs', 'agent-scratch'), { recursive: true });
  writeFileSync(join(seed, 'README.md'), 'readme text\n');
  writeFileSync(join(seed, 'docs', 'agent-scratch', 'other-task.txt'), 'another task output\n');
  git(seed, 'add', '-A');
  git(seed, '-c', 'user.name=seed', '-c', 'user.email=seed@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'seed');
  git(seed, 'push', '-q', origin, 'main');
  const socket_dir = join(root, 's'); mkdirSync(socket_dir);
  const workdir_root = join(root, 'w');
  const config = makeRunConfig({ clone_url: origin, workdir_root, socket_dir, review_retry_s: 0, ci_wait_first_s: 0, ci_poll_s: 0, model_timeout_ms: 5000, call_timeout_ms: 5000, push_timeout_ms: 5000, review_timeout_ms: 5000, merge_timeout_ms: 5000, ...extra });
  return { root, origin, config, socket_dir, workdir_root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

export function newTask(env, id = 'demo-task', goal = 'Write one line of text describing the scratch file.') {
  const dir = join(env.root, `task-${id}`);
  makeTask({ task_id: id, goal, dir, config: env.config });
  return { dir, id, target: `docs/agent-scratch/${id}.txt`, doc: JSON.parse(readFileSync(join(dir, 'task.json'), 'utf8')) };
}

export const toolReply = (obj) => ({ message: { content: JSON.stringify(obj) }, finish_reason: 'stop' });
export const writeReply = (target, content = 'hello from the builder\n') => toolReply({ tool: 'write_file', path: target, content });
export const finalReply = (text = 'Done: wrote the file.') => ({ message: { content: text }, finish_reason: 'stop' });
export const goodDecision = (over = {}) => ({ eligible: true, would_merge: false, mode: 'dry_run', checks: CHECKS.map((name) => ({ name, ok: true, detail: 'ok' })), pr: { number: 1 }, ...over });
export const decisionWith = (failing, over = {}) => goodDecision({ eligible: false, checks: CHECKS.map((name) => (failing[name] ? { name, ok: false, detail: failing[name] } : { name, ok: true, detail: 'ok' })), ...over });

/**
 * A fake gateway on a real Unix socket, speaking the one-line-per-request protocol the real client uses.
 * script[method] is a value, a function (params, ctx) => value, or an array consumed one per call.
 * A value is the result; { error: { code, message } } is an error reply; 'close' drops the connection with no reply.
 */
export async function startFakeGateway(env, script = {}) {
  const calls = [];
  const instance_id = 'a'.repeat(32);
  const sock = join(env.socket_dir, 'gateway.sock');
  const defaults = {
    ping: () => ({ instance_id }), openRun: () => ({ run_id: 'x' }), journalAppend: () => ({}),
    pushBranch: () => ({ pushed: true, head_sha: 'b'.repeat(40) }), openPullRequest: () => ({ number: 1 }),
    requestReview: () => ({ verdict: 'approve', reasons: ['matches the spec'] }), requestMerge: () => goodDecision(), endRun: () => ({}),
    modelCall: () => ({ error: { code: 'script_exhausted', message: 'no more scripted model replies' } }),
    runTests: () => ({ ok: true, passed: 1, failed: 0, timeout: false, failing: [], output: '', ms: 1 }),
  };
  const queues = new Map();
  const answer = async (method, params) => {
    let h = script[method] ?? defaults[method];
    if (Array.isArray(h)) { if (!queues.has(method)) queues.set(method, [...h]); const q = queues.get(method); h = q.length > 1 ? q.shift() : q[0]; }
    return typeof h === 'function' ? h(params, { env, calls }) : h;
  };
  const server = net.createServer((c) => {
    let buf = '';
    c.setEncoding('utf8');
    c.on('error', () => {});
    c.on('data', async (d) => {
      buf += d; const i = buf.indexOf('\n'); if (i < 0) return;
      const req = JSON.parse(buf.slice(0, i)); buf = '';
      calls.push({ method: req.method, params: req.params });
      let out; try { out = await answer(req.method, req.params); } catch (e) { out = { error: { code: 'fake_failure', message: String(e.message) } }; }
      if (out === 'close') { c.destroy(); return; }
      const reply = out && typeof out === 'object' && out.error ? { id: req.id, ok: false, error: out.error } : { id: req.id, ok: true, result: out };
      c.end(JSON.stringify(reply) + '\n');
    });
  });
  await new Promise((r) => server.listen(sock, r));
  writeFileSync(join(env.socket_dir, 'gateway.json'), JSON.stringify({ socket_path: sock, instance_id, gateway_uid: 1, gateway_gid: 1, pid: process.pid }) + '\n');
  return { calls, methods: () => calls.map((c) => c.method), count: (m) => calls.filter((c) => c.method === m).length, close: () => new Promise((r) => server.close(r)), sock };
}

// The fake gateway and the helpers above are shared by the run-*.test.js files. The self-test below runs only when this file is the entry point.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  test('the fake gateway answers the real client with the same line protocol and records each call', async () => {
    const env = makeEnv();
    const gw = await startFakeGateway(env, { openRun: { error: { code: 'grant_not_approved', message: 'no' } }, journalAppend: 'close' });
    const ok = await request(gw.sock, 'ping', {});
    assert.equal(ok.ok, true); assert.equal(ok.result.instance_id, 'a'.repeat(32));
    const bad = await request(gw.sock, 'openRun', { run_id: 'r' });
    assert.deepEqual([bad.ok, bad.error.code], [false, 'grant_not_approved']);
    await assert.rejects(request(gw.sock, 'journalAppend', {}, { timeoutMs: 2000 }));
    assert.deepEqual(gw.methods(), ['ping', 'openRun', 'journalAppend']);
    await gw.close(); env.cleanup();
  });
}

export const okDoctor = async () => ({ ok: true, partial: false });
export const baseDeps = (extra = {}) => ({ doctor: okDoctor, sleep: async () => {}, ...extra });
export const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
export { existsSync, readFileSync, join, writeFileSync, mkdirSync };
