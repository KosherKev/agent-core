import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, mkdtempSync, existsSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, EXIT } from '../src/gateway/cli.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cap = () => { const out = []; const err = []; return { io: { out: (l) => out.push(l), err: (l) => err.push(l) }, out, err }; };
const failing = async () => ({ ok: false, checks: [{ id: 'b', name: 'gateway reachable', ok: false, why: 'nope', fix: 'start it' }] });
const passing = async () => ({ ok: true, checks: [{ id: 'a', name: 'config valid', ok: true, why: 'fine', fix: null }] });
const newHome = () => join(mkdtempSync(join(tmpdir(), 'gw-cli-')), 'ah');

test('a failing doctor blocks agent run, whatever flags or environment are given', async () => {
  for (const argv of [['run'], ['run', '--skip-doctor'], ['run', '--force', '--no-doctor'], ['run', '--', '--doctor=off']]) {
    const c = cap();
    const code = await main(argv, { env: { AGENT_HOME: newHome(), AGENT_SKIP_DOCTOR: '1', SKIP_DOCTOR: '1', CI: '1' }, io: c.io, deps: { doctor: failing } });
    assert.equal(code, EXIT.FAILED, argv.join(' '));
    assert.match(c.err.join('\n'), /refused because doctor failed/);
    assert.ok(!c.err.join('\n').includes('not implemented'), 'never reaches the run body');
  }
});

test('with doctor passing, run needs exactly one task directory', async () => {
  for (const argv of [['run'], ['run', 'a', 'b'], ['run', '--skip-doctor']]) {
    const c = cap();
    let called = false;
    const code = await main(argv, { env: { AGENT_HOME: newHome() }, io: c.io, deps: { doctor: passing, runTask: async () => { called = true; return { outcome: 'ok', exit: 0 }; } } });
    assert.equal(code, EXIT.USAGE, argv.join(' '));
    assert.match(c.err.join('\n'), /usage: agent run <task directory>/);
    assert.equal(called, false);
  }
});

test('with doctor passing, run hands the task directory and the passed doctor result to the loop and returns its exit code', async () => {
  const c = cap();
  const seen = [];
  const run = async (a) => { seen.push({ task: a.task, doctor: await a.deps.doctor() }); return { outcome: 'blocked', exit: 3, files: { text: '/w/reports/x.txt' } }; };
  const code = await main(['run', '/t/one'], { env: { AGENT_HOME: newHome() }, io: c.io, deps: { doctor: passing, runConfig: () => ({}), runTask: run } });
  assert.equal(code, 3);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].task, '/t/one');
  assert.equal(seen[0].doctor.ok, true);
  assert.equal(seen[0].doctor.checks[0].id, 'a', 'the very doctor result that passed, not a made-up one');
  assert.match(c.out.join('\n'), /agent run: blocked \(exit 3\)/);
  assert.match(c.out.join('\n'), /report: \/w\/reports\/x\.txt/);
});

test('run: a bad run config or a loop that throws ends exit 1 with a short message and no stack', async () => {
  const bad = cap();
  assert.equal(await main(['run', '/t/one'], { env: { AGENT_HOME: newHome() }, io: bad.io, deps: { doctor: passing, runTask: async () => ({ outcome: 'ok', exit: 0 }), runConfig: () => { throw new Error('run config: unknown key "x"'); } } }), EXIT.FAILED);
  assert.match(bad.err.join('\n'), /run config: unknown key/);
  const boom = cap();
  assert.equal(await main(['run', '/t/one'], { env: { AGENT_HOME: newHome() }, io: boom.io, deps: { doctor: passing, runConfig: () => ({}), runTask: async () => { throw new Error('x'.repeat(500)); } } }), EXIT.FAILED);
  assert.ok(boom.err.join('\n').length < 400);
});

test('without a supplied loop, run says not implemented; and only bin/agent, only for run, imports the runner code', async () => {
  const c = cap();
  assert.equal(await main(['run', '/t/one'], { env: { AGENT_HOME: newHome() }, io: c.io, deps: { doctor: passing } }), EXIT.NOT_IMPLEMENTED);
  assert.match(c.err.join('\n'), /not implemented in M1a/);
  assert.ok(!/\.\.\/run\//.test(readFileSync(join(root, 'src', 'gateway', 'cli.js'), 'utf8')), 'cli.js must not import src/run (it also runs the gateway)');
  const bin = readFileSync(join(root, 'bin', 'agent'), 'utf8');
  const [before, afterIf] = bin.split("if (argv[0] === 'run') {");
  assert.ok(afterIf !== undefined && !before.includes('src/run/'), 'the runner imports come after the run check');
  const block = afterIf.slice(0, afterIf.indexOf('\n}\n'));
  assert.ok(block.includes("import('../src/run/loop.js')") && block.includes("import('../src/run/config.js')"), 'both imports are inside the run block');
  assert.equal((bin.match(/src\/run\//g) ?? []).length, 2, 'only the two imports inside the run block');
  assert.ok(!/^import .*src\/run/m.test(bin), 'no static import of the runner code');
});

test('a failing or partial doctor never reaches the loop', async () => {
  const partial = async () => ({ ok: true, partial: { run: 2, of: 8 }, notes: [], checks: [] });
  for (const doc of [failing, partial]) {
    let called = false;
    const c = cap();
    const code = await main(['run', '/t/one'], { env: { AGENT_HOME: newHome() }, io: c.io, deps: { doctor: doc, runTask: async () => { called = true; return { outcome: 'ok', exit: 0 }; } } });
    assert.equal(code, EXIT.FAILED);
    assert.equal(called, false);
  }
});

test('upgrade is not implemented; unknown commands print usage', async () => {
  const c = cap();
  assert.equal(await main(['upgrade'], { env: { AGENT_HOME: newHome() }, io: c.io }), EXIT.NOT_IMPLEMENTED);
  assert.match(c.err.join('\n'), /not implemented in M1a/);
  const d = cap();
  assert.equal(await main(['frobnicate'], { env: { AGENT_HOME: newHome() }, io: d.io }), EXIT.USAGE);
  assert.match(d.err.join('\n'), /usage: agent/);
});

test('doctor exits non-zero on any failure and zero when all pass', async () => {
  const c = cap();
  assert.equal(await main(['doctor'], { env: { AGENT_HOME: newHome() }, io: c.io, deps: { doctor: failing } }), EXIT.FAILED);
  assert.match(c.out.join('\n'), /FAIL \(b\)/);
  assert.equal(await main(['doctor'], { env: { AGENT_HOME: newHome() }, io: cap().io, deps: { doctor: passing } }), EXIT.OK);
});

test('init creates the home and never overwrites; status and ledger:report work on it', async () => {
  const home = newHome(); const env = { AGENT_HOME: home };
  const c = cap();
  assert.equal(await main(['init'], { env, io: c.io }), EXIT.OK);
  assert.ok(existsSync(join(home, 'config.json')));
  assert.equal(statSync(join(home, 'ledger')).mode & 0o777, 0o700);
  const before = readFileSync(join(home, 'config.json'), 'utf8');
  const c2 = cap();
  assert.equal(await main(['init'], { env, io: c2.io }), EXIT.OK);
  assert.match(c2.out.join('\n'), /kept/); assert.equal(readFileSync(join(home, 'config.json'), 'utf8'), before);
  const rep = cap();
  assert.equal(await main(['ledger:report'], { env, io: rep.io }), EXIT.OK);
  assert.match(rep.out.join('\n'), /No grant ledgers found/);
  const st = cap();
  assert.equal(await main(['status'], { env, io: st.io, deps: { ping: async () => { throw new Error('down'); } } }), EXIT.FAILED);
  assert.match(st.out.join('\n'), /NOT reachable/);
  const up = cap();
  assert.equal(await main(['status'], { env, io: up.io, deps: { ping: async () => ({ ok: true, result: { version: 'm1a.1', uptime_ms: 5, access: 'kernel-permissions-only (no peer-uid probe configured)' } }) } }), EXIT.OK);
  assert.match(up.out.join('\n'), /access:\s+kernel-permissions-only/);
});

test('commands that need a config fail closed without one', async () => {
  const env = { AGENT_HOME: newHome() };
  const c = cap();
  assert.equal(await main(['status'], { env, io: c.io }), EXIT.FAILED);
  assert.equal(await main(['ledger:report'], { env, io: cap().io }), EXIT.FAILED);
});

test('bin/agent is a real executable: doctor against an empty home exits 1, init then run is refused', () => {
  const home = newHome();
  const env = { ...process.env, AGENT_HOME: home };
  const bin = join(root, 'bin', 'agent');
  assert.ok(statSync(bin).mode & 0o100, 'executable bit');
  assert.equal(spawnSync(process.execPath, [bin, 'doctor'], { env, encoding: 'utf8' }).status, 1);
  assert.equal(spawnSync(process.execPath, [bin, 'init'], { env, encoding: 'utf8' }).status, 0);
  const r = spawnSync(process.execPath, [bin, 'run'], { env, encoding: 'utf8' });
  assert.equal(r.status, 1); assert.match(r.stderr, /refused because doctor failed/);
  assert.equal(spawnSync(process.execPath, [bin, 'upgrade'], { env, encoding: 'utf8' }).status, 2);
});

test('agent run requires the FULL doctor: a partial pass is refused', async () => {
  const partial = async () => ({ ok: true, partial: { run: 2, of: 8 }, notes: [], checks: [{ id: 'a', name: 'config valid', ok: true, why: 'fine', fix: null }] });
  const c = cap();
  assert.equal(await main(['run', '--only', 'a'], { env: { AGENT_HOME: newHome() }, io: c.io, deps: { doctor: partial } }), EXIT.FAILED);
  assert.match(c.err.join('\n'), /refused because doctor failed/);
});

test('doctor --only prints PARTIAL and exits non-zero when a selected check fails, zero when the selected ones pass', async () => {
  const mk = (ok) => async () => ({ ok, partial: { run: 1, of: 8 }, notes: [], checks: [{ id: 'a', name: 'config valid', ok, why: ok ? 'fine' : 'bad', fix: ok ? null : 'fix it' }] });
  const a = cap(); assert.equal(await main(['doctor', '--only', 'a'], { env: { AGENT_HOME: newHome() }, io: a.io, deps: { doctor: mk(true) } }), EXIT.OK);
  assert.match(a.out.join('\n'), /PARTIAL: 1 of 8 checks run/); assert.ok(!a.out.join('\n').includes('all checks passed'));
  const b = cap(); assert.equal(await main(['doctor', '--only', 'a'], { env: { AGENT_HOME: newHome() }, io: b.io, deps: { doctor: mk(false) } }), EXIT.FAILED);
  assert.match(b.out.join('\n'), /PARTIAL: 1 of 8 checks run; 1 FAILED/);
});

test('doctor passes --gateway-user to the doctor, rejects a malformed one, and never takes the gateway identity from the environment', async () => {
  let seen; const spy = async (o) => { seen = o; return { ok: true, checks: [], partial: null, notes: [] }; };
  await main(['doctor', '--gateway-user', 'agentgw'], { env: { AGENT_HOME: newHome(), AGENT_GATEWAY_USER: 'evil', AGENT_GATEWAY_SOCKET: '/tmp/x.sock' }, io: cap().io, deps: { doctor: spy } });
  assert.equal(seen.gatewayUser, 'agentgw');
  const c = cap();
  assert.equal(await main(['doctor', '--gateway-user', 'bad name;rm'], { env: { AGENT_HOME: newHome() }, io: c.io, deps: { doctor: spy } }), EXIT.USAGE);
  seen = undefined;
  await main(['doctor'], { env: { AGENT_HOME: newHome(), AGENT_GATEWAY_USER: 'evil' }, io: cap().io, deps: { doctor: spy } });
  assert.equal(seen.gatewayUser, undefined);
});

test('doctor with an unreadable config, AGENT_GATEWAY_SOCKET set and no --gateway-user refuses the trust checks without touching the socket', async () => {
  let pinged = 0;
  const probes = { readConfig: () => ({ valid: false, errors: ['denied'], config: null, denied: true }), ping: async () => { pinged += 1; return { ok: true }; }, uid: () => 2002, stat: () => ({ ok: false, code: 'ENOENT' }), resolveGroup: () => null, lockedChecksum: () => ({ sha256: 'a'.repeat(64), files: 1 }) };
  const c = cap();
  const code = await main(['doctor'], { env: { AGENT_HOME: newHome(), AGENT_GATEWAY_SOCKET: '/tmp/impostor.sock' }, io: c.io, deps: { probes } });
  assert.equal(code, EXIT.FAILED); assert.equal(pinged, 0);
  assert.match(c.out.join('\n'), /--gateway-user/);
  for (const id of ['b', 'c', 'd', 'f']) assert.match(c.out.join('\n'), new RegExp(`FAIL \\(${id}\\)`));
});

test('status: an unreadable config.json is "not readable by this user" (expected for the runner); a readable bad one stays INVALID', async (t) => {
  const home = newHome(); const env = { AGENT_HOME: home };
  assert.equal(await main(['init'], { env, io: cap().io }), EXIT.OK);
  const cfg = join(home, 'config.json');
  const good = readFileSync(cfg, 'utf8');
  writeFileSync(cfg, '{ not json');
  const bad = cap();
  assert.equal(await main(['status'], { env, io: bad.io }), EXIT.FAILED);
  assert.match(bad.out.join('\n'), /config: INVALID/);
  writeFileSync(cfg, good); chmodSync(cfg, 0o000);
  try {
    if (process.getuid?.() === 0) { t.skip('root ignores file modes'); return; }
    const den = cap();
    assert.equal(await main(['status'], { env, io: den.io }), EXIT.OK, 'the denied state is expected for the runner: exit 0 (round 4 item 4); doctor is the real health check');
    const text = den.out.join('\n');
    assert.match(text, /not readable by this user \(expected for the runner/); assert.match(text, /agent doctor --gateway-user/);
    assert.doesNotMatch(text, /INVALID|EACCES/);
  } finally { chmodSync(cfg, 0o600); }
  // any other failure still exits non-zero: a missing config is not the expected runner state
  const missing = cap();
  assert.equal(await main(['status'], { env: { AGENT_HOME: newHome() }, io: missing.io }), EXIT.FAILED);
  assert.match(missing.out.join('\n'), /config: INVALID/);
});
