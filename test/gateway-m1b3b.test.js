import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { rmSync, renameSync, symlinkSync, mkdirSync, writeFileSync, statSync, readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { mergeScenario, goodWorld, failed, check, REPO } from './gateway-fake-github.js';
import { tempHome, makeApi, makeGrant, FREE_MODEL } from './gateway-helpers.js';
import { grantHash } from '../src/gateway/grants.js';
import { createGatewayServer } from '../src/gateway/server.js';
import { formatDoctor, EGRESS_LINE } from '../src/gateway/doctor.js';
import { main, EXIT } from '../src/gateway/cli.js';

const code = (r) => r.error?.code;
const approvalFile = (s) => join(s.config.grants_dir, `${grantHash(s.grant)}.json`);
const REVOKED = /no longer approved; refusing/;

// ---------- 1. a revoked grant stops an OPEN run ----------
test('revoking the approval while a run is open: the next pushBranch, openPullRequest, requestMerge and budget-spending calls refuse', async () => {
  const s = await mergeScenario();
  try {
    const before = await s.call('requestMerge', { run_id: 'r1' });
    assert.equal(before.result.eligible, true); // control: the same call is eligible while the approval exists
    rmSync(approvalFile(s));
    for (const [method, params] of [
      ['pushBranch', { run_id: 'r1', repo: REPO, branch: 'task/t1', bundle_b64: 'AA==' }],
      ['openPullRequest', { run_id: 'r1' }],
      ['reserve', { run_id: 'r1', provider: 'mockprov', model: FREE_MODEL, input: [{ role: 'user', content: 'x' }] }],
      ['settle', { run_id: 'r1', reservation_id: 'nope' }],
      ['release', { run_id: 'r1', reservation_id: 'nope' }],
      ['modelCall', { run_id: 'r1', request_id: 'q1', provider: 'mockprov', model: FREE_MODEL, messages: [{ role: 'user', content: 'x' }] }],
      ['journalAppend', { run_id: 'r1', entry: {} }],
    ]) {
      const r = await s.call(method, params);
      assert.equal(r.ok, false, method); assert.equal(code(r), 'grant_revoked', method); assert.match(r.error.message, REVOKED, method);
      assert.ok(!r.error.message.includes(grantHash(s.grant)), 'no hash in the message');
    }
    // requestMerge does not throw: it logs a decision whose `run` check failed with grant_revoked
    const n = s.lines().length;
    const r = await s.call('requestMerge', { run_id: 'r1' });
    assert.equal(r.ok, true); assert.equal(r.result.eligible, false); assert.equal(r.result.would_merge, false);
    assert.equal(check(r, 'run').ok, false); assert.match(check(r, 'run').detail, /grant_revoked/);
    assert.equal(r.result.checks.length, 7);
    const lines = s.lines(); assert.equal(lines.length, n + 1);
    assert.equal(lines.at(-1).eligible, false); assert.match(lines.at(-1).checks.find((c) => c.name === 'run').detail, /grant_revoked/);
    // nothing on the revoked run reached GitHub after the revoke, and nothing else was recorded
    assert.ok(s.fake.requests.every((q) => q.method === 'GET'));
    // ping, journalRead and endRun still work on a revoked run
    assert.equal((await s.call('endRun', { run_id: 'r1', outcome: 'ok' })).ok, true);
  } finally { await s.close(); }
});

test('revocation: a missing grants_dir, a symlink in its place, and an approval that is a symlink all refuse', async () => {
  for (const how of ['missing', 'dir-symlink', 'file-symlink', 'file-is-dir']) {
    const s = await mergeScenario();
    try {
      const dir = s.config.grants_dir; const f = approvalFile(s);
      assert.equal((await s.call('openPullRequest', { run_id: 'r1' })).ok, true, 'control');
      if (how === 'missing') rmSync(dir, { recursive: true });
      if (how === 'dir-symlink') { const moved = `${dir}.real`; renameSync(dir, moved); symlinkSync(moved, dir); assert.ok(lstatSync(dir).isSymbolicLink()); }
      if (how === 'file-symlink') { const other = `${f}.copy`; writeFileSync(other, readFileSync(f)); rmSync(f); symlinkSync(other, f); }
      if (how === 'file-is-dir') { rmSync(f); mkdirSync(f); }
      assert.equal(code(await s.call('openPullRequest', { run_id: 'r1' })), 'grant_revoked', how);
      const r = await s.call('requestMerge', { run_id: 'r1' });
      assert.equal(r.result.eligible, false, how); assert.match(check(r, 'run').detail, /grant_revoked/, how);
    } finally { await s.close(); }
  }
});

// ---------- 2. mergeable_state ----------
for (const [state, okExpected, detail] of [
  ['clean', true, 'clean'], ['has_hooks', true, 'has_hooks'], ['unstable', true, 'unstable'],
  ['behind', false, 'behind main'], ['dirty', false, 'conflicts'], ['unknown', false, 'retry'], [null, false, 'retry'],
  ['blocked', false, 'current with main; GitHub reports blocked by rules (usually the required checks: see checks)'], ['draft', false, 'unrecognized_state'], ['something_new', false, 'unrecognized_state'],
]) test(`up_to_date for mergeable_state ${state}`, async () => {
  const w = goodWorld(); w.pr.mergeable_state = state;
  const s = await mergeScenario({ world: w });
  try {
    const r = await s.call('requestMerge', { run_id: 'r1' });
    assert.equal(check(r, 'up_to_date').ok, okExpected); assert.equal(check(r, 'up_to_date').detail, detail);
  } finally { await s.close(); }
});

test('unstable with a required check still pending: up_to_date passes and `checks` carries the failure', async () => {
  const w = goodWorld(); w.pr.mergeable_state = 'unstable';
  w.checks.check_runs[1] = w.run('tests', { status: 'in_progress', conclusion: null });
  const s = await mergeScenario({ world: w });
  try {
    const r = await s.call('requestMerge', { run_id: 'r1' });
    assert.equal(check(r, 'up_to_date').ok, true); assert.equal(check(r, 'checks').ok, false);
    assert.deepEqual(failed(r).filter((n) => n !== 'overseer'), ['checks']); assert.equal(r.result.eligible, false);
    assert.ok(!JSON.stringify(r.result).includes('mergeable_state_unstable'));
  } finally { await s.close(); }
});

// ---------- 3. oversize request ----------
async function gateway(limits) {
  const t = tempHome({ limits }); const logs = [];
  const gw = createGatewayServer({ api: makeApi(t).api, config: t.config, log: (l) => logs.push(l) });
  await gw.start();
  const talk = (payload, { end = false } = {}) => new Promise((res) => {
    const c = net.connect(t.config.socket_path); let got = '';
    c.setEncoding('utf8'); c.on('data', (d) => { got += d; }); c.on('error', () => {}); c.on('close', () => res(got));
    c.once('connect', () => { for (const p of payload) c.write(p); if (end) c.end(); });
  });
  return { t, logs, talk, sock: t.config.socket_path, close: () => gw.stop() };
}

test('a request over max_request_bytes: one request_too_large log line, the error code to the caller, and the server stays up', async () => {
  const g = await gateway({ max_request_bytes: 2048 });
  try {
    for (const payload of [['x'.repeat(5000)], [`${'x'.repeat(5000)}\n`], ['x'.repeat(1500), 'x'.repeat(1500), 'x'.repeat(1500), 'x'.repeat(1500)]]) {
      g.logs.length = 0;
      const got = await g.talk(payload);
      assert.deepEqual(JSON.parse(got.trim()), { id: null, ok: false, error: { code: 'request_too_large' } });
      assert.equal(g.logs.filter((l) => l === 'request_too_large').length, 1, JSON.stringify(g.logs));
      assert.ok(g.logs.every((l) => !l.includes('xxxx')));
    }
    const ok = await g.talk(['{"id":1,"method":"ping","params":{}}\n'], { end: true });
    assert.equal(JSON.parse(ok.trim()).ok, true); // still serving
  } finally { await g.close(); }
});

// ---------- 4. busy message ----------
test('endRun while a push or merge call is in flight says so, and does not mention model calls', async () => {
  const s = await mergeScenario({ override: (req, url) => (url.pathname.endsWith('/pulls') && req.method === 'GET' ? { body: [], delay: 300 } : undefined) });
  try {
    const slow = s.call('openPullRequest', { run_id: 'r1' });
    await new Promise((r) => setTimeout(r, 80));
    const e = await s.call('endRun', { run_id: 'r1', outcome: 'ok' });
    assert.equal(code(e), 'busy'); assert.equal(e.error.message, 'a push, merge or review call is still in flight; try again'); assert.ok(!/model/i.test(e.error.message));
    await slow;
  } finally { await s.close(); }
});

// ---------- 5. spend file mode ----------
test('a new spend file is created 0600; an existing one is left as it is', async () => {
  const t = tempHome(); const m = makeApi(t);
  const grant = (id) => makeGrant({ task_id: id });
  assert.equal((await m.api.handle({ id: 1, method: 'openRun', params: { run_id: 'n1', grant: grant('a1') } })).ok, true);
  assert.equal(statSync(join(t.config.runs_dir, 'n1.spend.jsonl')).mode & 0o777, 0o600);
  const pre = join(t.config.runs_dir, 'n2.spend.jsonl'); writeFileSync(pre, '', { mode: 0o644 });
  assert.equal((await m.api.handle({ id: 2, method: 'openRun', params: { run_id: 'n2', grant: grant('a2') } })).ok, true);
  assert.equal(statSync(pre).mode & 0o777, 0o644);
});

// ---------- 6. doctor egress line ----------
test('doctor prints the egress line on pass and on fail, and the exit code does not depend on it', async () => {
  const pass = { ok: true, checks: [{ id: 'a', name: 'x', ok: true, why: 'fine' }], partial: null, notes: [] };
  const fail = { ok: false, checks: [{ id: 'a', name: 'x', ok: false, why: 'bad', fix: 'fix it' }], partial: null, notes: [] };
  assert.equal(EGRESS_LINE, 'egress: not checked (host firewall, see docs/DEPLOY-egress.md)');
  assert.ok(formatDoctor(pass).split('\n').includes(EGRESS_LINE)); assert.ok(formatDoctor(fail).split('\n').includes(EGRESS_LINE));
  for (const [r, want] of [[pass, EXIT.OK], [fail, EXIT.FAILED]]) {
    const out = []; const home = tempHome().home;
    const c = await main(['doctor'], { env: { AGENT_HOME: home }, io: { out: (l) => out.push(l), err: () => {} }, deps: { doctor: async () => r } });
    assert.equal(c, want); assert.ok(out.join('\n').includes(EGRESS_LINE));
  }
});
