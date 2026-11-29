import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { writeFileSync, mkdtempSync, chmodSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDoctor, formatDoctor, wellFormedPing } from '../src/gateway/doctor.js';
import { realProbes, lockedChecksum } from '../src/gateway/probes.js';
import { isGatewayCmdline, processInfo, resolveGroup } from '../src/gateway/sys.js';
import { createGatewayServer, unknownPeerUid } from '../src/gateway/server.js';
import { checkPriceTable } from '../src/gateway/prices.js';
import { parsePriceTable } from '../src/grant/index.js';
import { tempHome, makeApi } from './gateway-helpers.js';
import { REPO_ROOT } from '../src/self-model.js';

const GW = 1001; const RUNNER = 2002; const GID = 3003; const PID = 4321; const IID = 'ab12'.repeat(8);
const CMD = '/usr/bin/node /opt/agent-core/bin/agent gateway';

/** A fake-uid config on disk (the doctor reads it for real); every system probe is faked. */
function setup() {
  const t = tempHome();
  const raw = { ...t.raw, identities: { gateway_uid: GW, runner_uid: RUNNER }, runner_group: GID };
  writeFileSync(join(t.home, 'config.json'), JSON.stringify(raw));
  const cfg = { ...t.config, identities: { gateway_uid: GW, runner_uid: RUNNER }, runner_group: GID };
  const layout = { config_version: 1, home: t.home, socket_dir: cfg.socket_dir, socket_path: cfg.socket_path, credentials_file: cfg.credentials_file, ledger_dir: cfg.ledger_dir, runs_dir: cfg.runs_dir, pid_file: cfg.pid_file, grants_dir: cfg.grants_dir, inbox_dir: cfg.inbox_dir, gateway_uid: GW, runner_group: GID, runner_gid: GID };
  return { t, cfg, layout };
}
/** Every probe healthy. Each test breaks exactly one thing. */
function healthy(s, o = {}) {
  const { t, cfg, layout } = s;
  const table = {
    [t.home]: { ok: true, type: 'dir', mode: 0o700, uid: GW, gid: 5 },
    [join(t.home, 'config.json')]: { ok: true, type: 'file', mode: 0o600, uid: GW, gid: 5 },
    [cfg.socket_dir]: { ok: true, type: 'dir', mode: 0o750, uid: GW, gid: GID },
    [cfg.socket_path]: { ok: true, type: 'socket', mode: 0o660, uid: GW, gid: GID },
    [join(cfg.socket_dir, 'gateway.json')]: { ok: true, type: 'file', mode: 0o640, uid: GW, gid: GID },
  };
  const disc = { socket_path: cfg.socket_path, instance_id: IID, gateway_uid: GW, gateway_gid: GID, pid: PID };
  return {
    uid: () => RUNNER,
    gitVersion: () => [2, 54],
    readConfig: (h) => ({ valid: true, errors: [], config: cfg, home: h }),
    stat: (p) => table[p] ?? { ok: false, code: 'ENOENT' },
    symlinkComponent: () => ({ ok: true, link: null }),
    resolveGroup: (g) => g,
    resolveUser: (n) => (n === 'gwuser' ? GW : null),
    readDiscovery: () => disc,
    disc,
    ping: async () => ({ id: 1, ok: true, result: { version: 'm1a.1', uptime_ms: 1234, pid: PID, instance_id: IID, access: 'kernel-permissions-only (no peer-uid probe configured)', layout } }),
    tryRead: () => 'denied', tryList: () => 'denied', tryCreate: () => 'denied',
    readPid: () => PID,
    processInfo: (pid) => ({ pid, uid: GW, cmdline: CMD }),
    tcpListeners: async () => [],
    lockedChecksum: () => ({ sha256: 'ab'.repeat(32), files: 3 }),
    table,
    ...o,
  };
}
const withTable = (s, patch) => { const p = healthy(s); const t2 = { ...p.table }; for (const [k, v] of Object.entries(patch)) t2[k] = v === null ? { ok: false, code: 'ENOENT' } : { ...t2[k], ...v }; return { ...p, stat: (x) => t2[x] ?? { ok: false, code: 'ENOENT' } }; };
const priceFile = (models) => { const f = join(mkdtempSync(join(tmpdir(), 'gw-pf-')), 'p.json'); writeFileSync(f, JSON.stringify({ schema_version: '1', models })); return f; };
const run = (s, probes, extra = {}) => runDoctor({ home: s.t.home, probes, ...extra });
const byId = (r, id) => r.checks.find((c) => c.id === id);
const failed = (r) => r.checks.filter((c) => !c.ok).map((c) => c.id);

test('healthy fakes: all eight checks pass, each with a one-line reason, and the checksum is printed', async () => {
  const s = setup();
  const r = await run(s, healthy(s));
  assert.equal(r.ok, true, formatDoctor(r));
  assert.deepEqual(r.checks.map((c) => c.id), ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  for (const c of r.checks) { assert.ok(c.why.length > 0 && !c.why.includes('\n')); assert.equal(c.fix, null); }
  assert.match(formatDoctor(r), /sha256 (ab){32}/);
  assert.match(byId(r, 'e').why, /kernel permissions only/);
});

// Each entry breaks exactly one thing. `also` lists checks that legitimately depend on the broken one (e passes only if a to d passed).
const home = (s) => s.t.home; const cfgFile = (s) => join(s.t.home, 'config.json');
const breaks = [
  ['a', 'home mode 0755', (s) => withTable(s, { [home(s)]: { mode: 0o755 } }), ['e']],
  ['a', 'home owned by the runner', (s) => withTable(s, { [home(s)]: { uid: RUNNER } }), ['e']],
  ['a', 'home 0750', (s) => withTable(s, { [home(s)]: { mode: 0o750 } }), ['e']],
  ['a', 'config.json group writable', (s) => withTable(s, { [cfgFile(s)]: { mode: 0o660 } }), ['e']],
  ['a', 'config.json owned by the runner', (s) => withTable(s, { [cfgFile(s)]: { uid: RUNNER } }), ['e']],
  ['a', 'socket_dir mode 0770', (s) => withTable(s, { [s.cfg.socket_dir]: { mode: 0o770 } }), ['e']],
  ['a', 'socket_dir wrong group', (s) => withTable(s, { [s.cfg.socket_dir]: { gid: 9 } }), ['e']],
  ['a', 'socket_dir owned by another user', (s) => withTable(s, { [s.cfg.socket_dir]: { uid: 5 } }), ['e']],
  ['a', 'config invalid', (s) => { writeFileSync(join(s.t.home, 'config.json'), '{"config_version":9}'); return { ...healthy(s), readConfig: (h) => ({ valid: false, errors: ['config_version must be 1'], config: null, home: h }) }; }, ['b', 'c', 'd', 'e', 'f']],
  ['b', 'server refuses everyone', (s) => healthy(s, { ping: async () => { throw new Error('gateway closed the connection'); } }), ['e']],
  ['b', 'server silent', (s) => healthy(s, { ping: async () => { throw new Error('gateway request timed out'); } }), ['e']],
  ['b', 'ping reply malformed', (s) => healthy(s, { ping: async () => ({ ok: true, result: { version: 5 } }) }), ['e']],
  ['b', 'ping reply is an error', (s) => healthy(s, { ping: async () => ({ ok: false, error: { code: 'x' } }) }), ['e']],
  ['c', 'socket mode 0600', (s) => withTable(s, { [s.cfg.socket_path]: { mode: 0o600 } }), ['e']],
  ['c', 'socket mode 0666', (s) => withTable(s, { [s.cfg.socket_path]: { mode: 0o666 } }), ['e']],
  ['c', 'socket owned by someone else', (s) => withTable(s, { [s.cfg.socket_path]: { uid: RUNNER } }), ['e']],
  ['c', 'socket in the wrong group', (s) => withTable(s, { [s.cfg.socket_path]: { gid: 9 } }), ['e']],
  ['c', 'socket missing', (s) => withTable(s, { [s.cfg.socket_path]: null }), ['e']],
  ['c', 'path is not a socket', (s) => withTable(s, { [s.cfg.socket_path]: { type: 'file' } }), ['e']],
  ['d', 'runner CAN read the credential file', (s) => healthy(s, { tryRead: (p) => (p.endsWith('credentials.json') ? 'allowed' : 'denied') }), ['e']],
  ['d', 'runner CAN list the ledger', (s) => healthy(s, { tryList: () => 'allowed' }), ['e']],
  ['d', 'runner CAN read config.json', (s) => healthy(s, { tryRead: (p) => (p.endsWith('config.json') ? 'allowed' : 'denied') }), ['e']],
  ['d', 'runner CAN create a file in AGENT_HOME', (s) => healthy(s, { tryCreate: (p) => (p === s.t.home ? 'allowed' : 'denied') }), ['e']],
  ['d', 'runner CAN create a file in socket_dir', (s) => healthy(s, { tryCreate: (p) => (p === s.cfg.socket_dir ? 'allowed' : 'denied') }), ['e']],
  ['d', 'credential file missing (not proven denied)', (s) => healthy(s, { tryRead: (p) => (p.endsWith('credentials.json') ? 'missing' : 'denied') }), ['e']],
  ['d', 'doctor run as the gateway identity', (s) => healthy(s, { uid: () => GW }), ['e']],
  ['d', 'doctor run as root', (s) => healthy(s, { uid: () => 0 }), ['e']],
  ['e', 'gateway uses a peer probe that admits another uid', (s) => healthy(s, { ping: async () => ({ ok: true, result: { version: 'm1a.1', uptime_ms: 1, pid: PID, access: 'kernel-permissions+peer-uid-probe', layout: s.layout } }), peerDecision: async () => ({ runnerAdmitted: true, otherAdmitted: true }) }), []],
  ['e', 'gateway uses a peer probe doctor cannot exercise', (s) => healthy(s, { ping: async () => ({ ok: true, result: { version: 'm1a.1', uptime_ms: 1, pid: PID, access: 'kernel-permissions+peer-uid-probe', layout: s.layout } }) }), []],
  ['e', 'probe refuses the runner too', (s) => healthy(s, { peerDecision: async () => ({ runnerAdmitted: false, otherAdmitted: false }) }), []],
  ['f', 'TCP listener present', (s) => healthy(s, { tcpListeners: async () => ['*:8080'] }), []],
  ['f', 'listeners cannot be determined', (s) => healthy(s, { tcpListeners: async () => null }), []],
  ['f', 'pid cannot be verified (not running)', (s) => healthy(s, { processInfo: () => null }), []],
  ['f', 'pid is not the gateway', (s) => healthy(s, { processInfo: (pid) => ({ pid, uid: GW, cmdline: '/usr/bin/node other.js' }) }), []],
  ['f', 'pid runs as the wrong user', (s) => healthy(s, { processInfo: (pid) => ({ pid, uid: RUNNER, cmdline: CMD }) }), []],
  ['f', 'pid file disagrees with the answering gateway', (s) => healthy(s, { readPid: () => 99 }), []],
  ['f', 'no pid at all', (s) => healthy(s, { ping: async () => { throw new Error('x'); }, readPid: () => null }), ['b', 'e']],
  ['h', 'checksum probe throws', (s) => healthy(s, { lockedChecksum: () => { throw new Error('no list'); } }), []],
];
for (const [id, name, make, also] of breaks) {
  test(`doctor (${id}) fails under a fake that breaks it: ${name}`, async () => {
    const s = setup();
    const r = await run(s, make(s));
    const c = byId(r, id);
    assert.equal(c.ok, false, formatDoctor(r));
    assert.ok(c.why.length > 0 && !c.why.includes('\n') && c.fix && c.fix.length > 10, 'one-line reason and an exact remediation');
    assert.equal(r.ok, false, 'any failure fails the whole doctor');
    assert.deepEqual(failed(r).filter((x) => x !== id).sort(), [...also].sort(), `only ${id} (plus its dependants) fails:\n${formatDoctor(r)}`);
  });
}

test('doctor (e): with a probe in use, the real probe is exercised and passes only if it admits the runner and refuses others', async () => {
  const s = setup();
  const access = 'kernel-permissions+peer-uid-probe';
  const p = healthy(s, { ping: async () => ({ ok: true, result: { version: 'm1a.1', uptime_ms: 1, pid: PID, access, layout: s.layout } }), peerDecision: async () => ({ runnerAdmitted: true, otherAdmitted: false }) });
  const r = await run(s, p);
  assert.equal(r.ok, true, formatDoctor(r)); assert.match(byId(r, 'e').why, /real probe/);
});

test('doctor (g) fails for a bare-model key, a missing price, or an unreadable file; passes when empty or fully priced', async () => {
  const s = setup(); const p = healthy(s);
  assert.equal(byId(await run(s, p, { priceFile: priceFile({}) }), 'g').ok, true);
  assert.equal(byId(await run(s, p, { priceFile: priceFile({ 'prov|m': { input_micro_per_mtok: 1, output_micro_per_mtok: 2 } }) }), 'g').ok, true);
  assert.equal(byId(await run(s, p, { priceFile: priceFile({ 'prov|m': { input_micro_per_mtok: 1 } }) }), 'g').ok, false);
  assert.equal(byId(await run(s, p, { priceFile: priceFile({ 'bare-model': { input_micro_per_mtok: 1, output_micro_per_mtok: 2 } }) }), 'g').ok, false);
  assert.equal(byId(await run(s, p, { priceFile: join(tmpdir(), 'does-not-exist-xyz.json') }), 'g').ok, false);
  assert.equal(checkPriceTable(null).ok, false);
  assert.equal(checkPriceTable(parsePriceTable({ schema_version: '1', models: {} })).ok, true);
});

test('a probe that throws is a failure, never a pass', async () => {
  const s = setup();
  const boom = () => { throw new Error('probe exploded'); };
  const r = await run(s, healthy(s, { ping: boom, stat: boom, tryRead: boom, processInfo: boom, tcpListeners: boom, resolveGroup: boom, uid: boom }));
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) assert.equal(byId(r, id).ok, false, id);
});

test('--only limits what is reported (and what decides the result)', async () => {
  const s = setup();
  const r = await run(s, healthy(s, { tcpListeners: async () => ['x'] }), { only: ['a', 'b'] });
  assert.deepEqual(r.checks.map((c) => c.id), ['a', 'b']); assert.equal(r.ok, true);
  assert.equal((await run(s, healthy(s, { tcpListeners: async () => ['x'] }), { only: ['f'] })).ok, false);
});

test('doctor (a) fails when git is missing or older than 2.31 (pushBranch cannot work without it)', async () => {
  const s = setup();
  for (const gitVersion of [() => null, async () => [2, 30], () => { throw new Error('boom'); }, undefined]) {
    const r = await run(s, healthy(s, { gitVersion }));
    assert.equal(byId(r, 'a').ok, false); assert.match(byId(r, 'a').why, /git is missing or older than 2\.31/);
  }
  for (const gitVersion of [() => [2, 31], async () => [3, 0]]) assert.equal(byId(await run(s, healthy(s, { gitVersion })), 'a').ok, true);
});

const deniedProbes = (s, o = {}) => healthy(s, { readConfig: () => ({ valid: false, errors: ['denied'], config: null, denied: true }), tryRead: () => 'denied', ...o });
const asRunner = (s, probes, extra = {}) => run(s, probes, { socketPath: s.cfg.socket_path, gatewayUser: 'gwuser', ...extra });

test('config.json unreadable by the runner (denied): with --gateway-user the layout comes from the ping and the boundary is proven', async () => {
  const s = setup();
  const ok = await asRunner(s, deniedProbes(s));
  assert.equal(ok.ok, true, formatDoctor(ok)); assert.match(byId(ok, 'a').why, /unreadable here/);
  const noSock = await run(s, deniedProbes(s), { gatewayUser: 'gwuser' });
  assert.equal(byId(noSock, 'a').ok, false); assert.match(byId(noSock, 'a').why, /AGENT_GATEWAY_SOCKET/);
  const refused = await asRunner(s, deniedProbes(s, { ping: async () => { throw new Error('closed'); } }));
  assert.equal(byId(refused, 'a').ok, false); assert.equal(byId(refused, 'b').ok, false);
  const wrongHome = await asRunner(s, deniedProbes(s, { ping: async () => ({ ok: true, result: { version: 'x', uptime_ms: 1, pid: PID, instance_id: IID, layout: { ...s.layout, home: '/elsewhere' } } }) }));
  assert.equal(byId(wrongHome, 'a').ok, false);
  const noLayout = await asRunner(s, deniedProbes(s, { ping: async () => ({ ok: true, result: { version: 'x', uptime_ms: 1, pid: PID } }) }));
  assert.equal(byId(noLayout, 'a').ok, false);
});

test('trust anchor: without --gateway-user the trust checks are refused with a clear message, and the environment hint alone never passes', async () => {
  const s = setup();
  const r = await run(s, deniedProbes(s), { socketPath: s.cfg.socket_path }); // AGENT_GATEWAY_SOCKET set, no --gateway-user
  assert.equal(r.ok, false);
  assert.equal(byId(r, 'a').ok, false); assert.match(byId(r, 'a').why, /--gateway-user/);
  for (const id of ['b', 'c', 'd', 'f']) assert.equal(byId(r, id).ok, false, id);
  const unknown = await asRunner(s, deniedProbes(s), { gatewayUser: 'nobody-here' });
  assert.equal(byId(unknown, 'a').ok, false); assert.match(byId(unknown, 'a').why, /does not resolve/);
});

// Each entry breaks exactly one trust condition. b, c, d and f must all fail and name it; a passes, g and h are not trust checks.
const trustBreaks = [
  ['socket owned by someone else', (s) => withTable(s, { [s.cfg.socket_path]: { uid: RUNNER } }), /the socket is owned by uid 2002/],
  ['socket_dir owned by someone else', (s) => withTable(s, { [s.cfg.socket_dir]: { uid: RUNNER } }), /socket_dir is owned by uid 2002/],
  ['discovery file owned by someone else', (s) => withTable(s, { [join(s.cfg.socket_dir, 'gateway.json')]: { uid: RUNNER } }), /discovery file \(gateway.json\) is owned by uid 2002/],
  ['discovery file missing', (s) => healthy(s, { readDiscovery: () => null }), /discovery file is missing/],
  ['discovery names another uid', (s) => healthy(s, { readDiscovery: () => ({ ...healthy(s).disc, gateway_uid: RUNNER }) }), /discovery file names uid 2002/],
  ['discovery names another socket', (s) => healthy(s, { readDiscovery: () => ({ ...healthy(s).disc, socket_path: '/elsewhere/gateway.sock' }) }), /different socket path/],
  ['ping instance_id differs from discovery', (s) => healthy(s, { readDiscovery: () => ({ ...healthy(s).disc, instance_id: 'cd34'.repeat(8) }) }), /instance_id from ping does not match/],
  ['ping has no instance_id', (s) => healthy(s, { ping: async () => ({ ok: true, result: { version: 'm1a.1', uptime_ms: 1, pid: PID, layout: s.layout } }) }), /instance_id from ping does not match/],
  ['socket_dir writable by the doctor identity', (s) => healthy(s, { tryCreate: (p) => (p === s.cfg.socket_dir ? 'allowed' : 'denied') }), /socket_dir is writable by this identity/],
  ['gateway describes another uid', (s) => healthy(s, { ping: async () => ({ ok: true, result: { version: 'm1a.1', uptime_ms: 1, pid: PID, instance_id: IID, layout: { ...s.layout, gateway_uid: RUNNER } } }) }), /describes its own uid as 2002/],
  ['doctor runs as root', (s) => healthy(s, { uid: () => 0 }), /cannot prove the boundary/],
];
for (const [label, make, why] of trustBreaks) {
  test(`trust anchor fails b, c, d and f when exactly this is broken: ${label}`, async () => {
    const s = setup();
    const probes = make(s);
    const r = await asRunner(s, { ...probes, readConfig: () => ({ valid: false, errors: ['denied'], config: null, denied: true }) });
    for (const id of ['b', 'c', 'd', 'f']) { assert.equal(byId(r, id).ok, false, `${id} must fail`); assert.match(byId(r, id).why, why, id); }
    assert.equal(byId(r, 'e').ok, false);
    assert.equal(r.ok, false);
  });
}

test('trust anchor: an impostor socket reached through AGENT_GATEWAY_SOCKET (impostor-owned, its own instance_id, a forged discovery file it owns) is rejected', async () => {
  const s = setup();
  const impostor = withTable(s, { [s.cfg.socket_path]: { uid: RUNNER }, [join(s.cfg.socket_dir, 'gateway.json')]: { uid: RUNNER } });
  const forged = { ...impostor, readConfig: () => ({ valid: false, errors: ['denied'], config: null, denied: true }), readDiscovery: () => ({ ...healthy(s).disc, gateway_uid: RUNNER }), ping: async () => ({ ok: true, result: { version: 'm1a.1', uptime_ms: 1, pid: PID, instance_id: IID, layout: { ...s.layout, gateway_uid: RUNNER } } }) };
  const r = await asRunner(s, forged);
  assert.equal(r.ok, false);
  for (const id of ['b', 'c', 'd', 'f']) assert.equal(byId(r, id).ok, false, id);
});

test('trust anchor: the socket asked for must be the one the gateway describes', async () => {
  const s = setup();
  const r = await asRunner(s, deniedProbes(s), { socketPath: join(s.cfg.socket_dir, 'other.sock') });
  for (const id of ['b', 'c', 'd', 'f']) assert.equal(byId(r, id).ok, false, id);
  assert.match(byId(r, 'b').why, /socket path/);
});

test('a readable config.json (the gateway side) still runs but is flagged as proving nothing about the runner boundary', async () => {
  const s = setup();
  const r = await run(s, healthy(s));
  assert.equal(r.ok, true);
  assert.match(formatDoctor(r), /NOTE: .*proves nothing about the runner boundary/);
  assert.match(formatDoctor(r), /all checks passed/);
});

test('--only: a partial run prints PARTIAL with the counts, never the all-passed line, and is not ok when a selected check fails', async () => {
  const s = setup();
  const r = await run(s, healthy(s), { only: ['a', 'b'] });
  assert.deepEqual(r.partial, { run: 2, of: 8 }); assert.equal(r.ok, true);
  const text = formatDoctor(r);
  assert.match(text, /PARTIAL: 2 of 8 checks run/); assert.ok(!text.includes('all checks passed'));
  const bad = await run(s, healthy(s, { ping: async () => { throw new Error('closed'); } }), { only: ['a', 'b'] });
  assert.equal(bad.ok, false); assert.match(formatDoctor(bad), /PARTIAL: 2 of 8 checks run; 1 FAILED/);
  const full = await run(s, healthy(s));
  assert.equal(full.partial, null); assert.match(formatDoctor(full), /all checks passed/);
});

test('wellFormedPing and isGatewayCmdline', () => {
  assert.equal(wellFormedPing({ ok: true, result: { version: 'v', uptime_ms: 0, pid: 5 } }), true);
  for (const bad of [null, {}, { ok: false }, { ok: true, result: {} }, { ok: true, result: { version: 'v', uptime_ms: -1, pid: 5 } }, { ok: true, result: { version: 'v', uptime_ms: 1, pid: 0 } }]) assert.equal(wellFormedPing(bad), false);
  assert.equal(isGatewayCmdline('node /x/bin/agent gateway'), true);
  assert.equal(isGatewayCmdline('/usr/bin/node /opt/agent gateway --x'), true);
  for (const bad of ['node /x/bin/agent doctor', 'node gateway', 'node agent', '', null, 'sh -c agent-gateway']) assert.equal(isGatewayCmdline(bad), false, String(bad));
});

// ---- real probes against a real server, a real silent socket, real files ----
async function realServer(opts = {}) {
  const t = tempHome({ allowed: [4242] });
  const gw = createGatewayServer({ api: makeApi(t).api, config: t.config, ...opts });
  await gw.start();
  return { t, gw, sock: t.config.socket_path };
}

test('real handshake: a healthy server passes ping; a server that refuses everyone and a silent one fail it', async () => {
  const probes = realProbes({ pingTimeoutMs: 300 });
  const ok = await realServer();
  try { const r = await probes.ping(ok.sock); assert.equal(wellFormedPing(r), true); assert.equal(r.result.pid, process.pid); } finally { await ok.gw.stop(); }
  const refusing = await realServer({ getPeerUid: unknownPeerUid });
  try { await assert.rejects(probes.ping(refusing.sock), /closed|refused/); } finally { await refusing.gw.stop(); }
  const dir = mkdtempSync(join(tmpdir(), 'gw-silent-')); const sock = join(dir, 's.sock');
  const silent = net.createServer(() => { /* accepts, never answers */ });
  await new Promise((r) => silent.listen(sock, r));
  try { await assert.rejects(probes.ping(sock), /timed out/); } finally { silent.close(); }
  // and doctor (b) reports each as a failure with real probes
  const s = setup();
  const real = { ...realProbes({ pingTimeoutMs: 300 }), readConfig: (h) => ({ valid: true, errors: [], config: { ...s.cfg, socket_path: refusing.sock }, home: h }) };
  assert.equal(byId(await run(s, real), 'b').ok, false);
});

test('real boundary probes report allowed, denied and missing honestly', { skip: process.getuid?.() === 0 && 'root ignores permissions' }, () => {
  const p = realProbes();
  const d = mkdtempSync(join(tmpdir(), 'gw-bp-'));
  const open = join(d, 'open'); writeFileSync(open, 'x', { mode: 0o600 });
  const closed = join(d, 'closed'); writeFileSync(closed, 'x', { mode: 0o000 });
  const ro = join(d, 'ro'); mkdirSync(ro); chmodSync(ro, 0o555);
  const noList = join(d, 'nolist'); mkdirSync(noList); chmodSync(noList, 0o000);
  assert.equal(p.tryRead(open), 'allowed'); assert.equal(p.tryRead(closed), 'denied'); assert.equal(p.tryRead(join(d, 'nope')), 'missing');
  assert.equal(p.tryRead(join(noList, 'x')), 'denied');
  assert.equal(p.tryList(d), 'allowed'); assert.equal(p.tryList(noList), 'denied'); assert.equal(p.tryList(join(d, 'nope')), 'missing');
  assert.equal(p.tryCreate(d), 'allowed'); assert.deepEqual(readdirSync(d).filter((n) => n.startsWith('.doctor-probe')), [], 'the probe file is removed');
  assert.equal(p.tryCreate(ro), 'denied'); assert.equal(p.tryCreate(noList), 'denied'); assert.equal(p.tryCreate(join(d, 'nope')), 'missing');
  chmodSync(noList, 0o700); chmodSync(ro, 0o755);
});

test('real processInfo, group lookup and TCP listener inspection', async () => {
  const me = processInfo(process.pid);
  assert.equal(me.pid, process.pid); assert.equal(me.uid, process.getuid()); assert.match(me.cmdline, /node/);
  assert.equal(processInfo(2 ** 22 + 12345), null); assert.equal(processInfo(-1), null); assert.equal(processInfo('x'), null);
  assert.equal(resolveGroup(7), 7); assert.equal(resolveGroup('no-such-group-xyz'), null); assert.equal(resolveGroup('bad name'), null);
  const p = realProbes();
  assert.deepEqual(await p.tcpListeners(me, { gatewayUid: process.getuid() }), [], 'no TCP listener yet');
  const tcp = net.createServer(); await new Promise((r) => tcp.listen(0, '127.0.0.1', r));
  try { const l = await p.tcpListeners(me, { gatewayUid: process.getuid() }); assert.ok(Array.isArray(l) && l.length >= 1, `listener seen: ${JSON.stringify(l)}`); } finally { tcp.close(); }
  assert.equal(await p.tcpListeners(null, {}), null);
});

test('real probes: the checksum is stable over the real locked set and changes with its content', () => {
  const a = lockedChecksum(REPO_ROOT); const b = realProbes().lockedChecksum();
  assert.equal(a.sha256, b.sha256); assert.match(a.sha256, /^[0-9a-f]{64}$/); assert.ok(a.files > 5);
  assert.throws(() => lockedChecksum(mkdtempSync(join(tmpdir(), 'gw-nolock-'))));
});

test('real probes: stat reports type, owner and mode; readPid tolerates junk', () => {
  const p = realProbes();
  const f = join(mkdtempSync(join(tmpdir(), 'gw-rp-')), 'x'); writeFileSync(f, 'x', { mode: 0o600 });
  const st = p.stat(f); assert.equal(st.ok, true); assert.equal(st.mode, 0o600); assert.equal(st.type, 'file'); assert.equal(st.uid, process.getuid());
  assert.deepEqual(p.stat(f + 'nope'), { ok: false, code: 'ENOENT' });
  assert.equal(p.readPid(f), null); assert.equal(p.readPid(f + 'nope'), null);
  assert.equal(existsSync(f), true);
});

test('config.json MISSING (not denied): check (a) tells the runner to set AGENT_HOME; the denied case still takes the ping path', async () => {
  const s = setup();
  const missing = await asRunner(s, healthy(s, { readConfig: (h) => ({ valid: false, errors: [`cannot read ${join(h, 'config.json')} as JSON (ENOENT)`], config: null }) }));
  assert.equal(byId(missing, 'a').ok, false);
  assert.match(byId(missing, 'a').why, /If you are the runner, set AGENT_HOME to the gateway's AGENT_HOME/);
  assert.match(byId(missing, 'a').fix, /agent init/);
  const denied = await asRunner(s, deniedProbes(s));
  assert.equal(denied.ok, true, formatDoctor(denied)); assert.match(byId(denied, 'a').why, /unreadable here/);
});

const noUndefined = (r) => { for (const c of r.checks) assert.doesNotMatch(`${c.why} ${c.fix}`, /undefined/, `check ${c.id}: ${c.why}`); assert.doesNotMatch(formatDoctor(r), /undefined/); };

test('no doctor reason ever prints "undefined": each missing field gets a readable reason', async () => {
  const s = setup();
  const sockPath = s.cfg.socket_path; const sockDir = s.cfg.socket_dir;
  const base = deniedProbes(s);
  // stat answers without a uid, or fails with no code
  const noUid = await asRunner(s, deniedProbes(s, { stat: (p) => (p === sockPath ? { ok: true, type: 'socket', mode: 0o660, gid: GID } : base.stat(p)) }));
  noUndefined(noUid); assert.match(byId(noUid, 'b').why, /owner of the socket was not reported/);
  const noCode = await asRunner(s, deniedProbes(s, { stat: (p) => (p === sockDir ? { ok: false } : base.stat(p)) }));
  noUndefined(noCode); assert.match(byId(noCode, 'b').why, /socket_dir cannot be inspected \(no reason given\)/);
  // discovery file without gateway_uid
  const noDiscUid = await asRunner(s, deniedProbes(s, { readDiscovery: () => ({ ...base.disc, gateway_uid: undefined }) }));
  noUndefined(noDiscUid); assert.match(byId(noDiscUid, 'b').why, /discovery file did not report gateway_uid/);
  // the ping layout without gateway_uid (the layout is then not described at all)
  const { gateway_uid: _drop, ...layoutNoUid } = s.layout;
  const noLayoutUid = await asRunner(s, deniedProbes(s, { ping: async () => ({ id: 1, ok: true, result: { version: 'm1a.1', uptime_ms: 1, pid: PID, instance_id: IID, layout: layoutNoUid } }) }));
  noUndefined(noLayoutUid);
  // the peer decision probe returns nothing, or an object without the fields
  for (const d of [undefined, null, {}, { runnerAdmitted: true }]) {
    const r = await run(s, healthy(s, { peerDecision: async () => d }));
    noUndefined(r); assert.equal(byId(r, 'e').ok, false); assert.match(byId(r, 'e').why, /did not give the required answer/);
  }
  assert.match(byId(await run(s, healthy(s, { peerDecision: async () => undefined })), 'e').why, /no decision was returned/);
});

test('check (a) via ping says doctor did NOT read config.json and the layout is the gateway\'s own unverified report', async () => {
  const s = setup();
  const r = await asRunner(s, deniedProbes(s));
  const why = byId(r, 'a').why;
  assert.equal(byId(r, 'a').ok, true);
  assert.match(why, /NOT read by doctor/); assert.match(why, /gateway's own report, unverified by doctor/); assert.doesNotMatch(why, /validated/);
});

test('a failed trust anchor names check (e) properly (it used to print "FAIL (e) undefined")', async () => {
  const s = setup();
  const r = await asRunner(s, deniedProbes(s, { uid: () => 0 }));
  assert.equal(byId(r, 'e').ok, false); assert.equal(byId(r, 'e').name, 'peer-uid probe or kernel permissions only');
  noUndefined(r);
});

test('round 2 low: the discovery file must not be group/world writable and its pid must be the answering gateway\'s', async () => {
  const s = setup();
  const base = deniedProbes(s);
  const writable = await asRunner(s, deniedProbes(s, { stat: (p) => (p.endsWith('gateway.json') ? { ...base.stat(p), mode: 0o664 } : base.stat(p)) }));
  assert.equal(byId(writable, 'b').ok, false); assert.match(byId(writable, 'b').why, /discovery file \(gateway.json\) is writable/);
  const wrongPid = await asRunner(s, deniedProbes(s, { readDiscovery: () => ({ ...base.disc, pid: PID + 1 }) }));
  assert.equal(byId(wrongPid, 'b').ok, false); assert.match(byId(wrongPid, 'b').why, /names pid/);
  noUndefined(writable); noUndefined(wrongPid);
});

test('round 4 item 3: a tool refusal in one check never leaks into another check\'s reason', async () => {
  const s = setup();
  // check A (the --gateway-user lookup) is refused but still resolves through a fallback; check (f) cannot inspect and reports no refusal of its own
  const probes = deniedProbes(s, { resolveUser: (n, o) => { o?.onRefusal?.('id refused: /usr/bin/id: STALE-REASON'); return n === 'gwuser' ? GW : null; }, tcpListeners: async () => null });
  const r = await asRunner(s, probes);
  assert.equal(byId(r, 'f').ok, false); assert.match(byId(r, 'f').why, /cannot inspect/);
  for (const c of r.checks) assert.doesNotMatch(c.why, /STALE-REASON/, c.id);
  // a refusal reported by the lookup itself still shows in that check
  const own = await asRunner(s, deniedProbes(s, { resolveUser: (n, o) => { o?.onRefusal?.('id refused: OWN-REASON'); return null; } }));
  assert.match(byId(own, 'a').why, /OWN-REASON/);
  // and by the listener probe in (f)
  const listen = await run(s, healthy(s, { tcpListeners: async (i, o) => { o?.onRefusal?.('lsof refused: LSOF-REASON'); return null; } }));
  assert.match(byId(listen, 'f').why, /LSOF-REASON/);
  const after = await run(s, healthy(s, { tcpListeners: async () => null }));
  assert.doesNotMatch(byId(after, 'f').why, /LSOF-REASON/);
});

test('round 4 item 3: tools.js keeps no module-level "last refusal" state', async () => {
  const mod = await import('../src/gateway/tools.js');
  assert.equal('lastToolRefusal' in mod, false);
});

test('round 4 item 5: the discovery file group must equal the configured runner group (match, mismatch, missing group config)', async () => {
  const s = setup();
  const dFile = join(s.cfg.socket_dir, 'gateway.json');
  const ok = await asRunner(s, deniedProbes(s));
  assert.equal(ok.ok, true, formatDoctor(ok));
  const bad = await asRunner(s, { ...withTable(s, { [dFile]: { gid: GID + 1 } }), readConfig: () => ({ valid: false, errors: ['denied'], config: null, denied: true }) });
  for (const id of ['b', 'c', 'd', 'f']) assert.equal(byId(bad, id).ok, false, id);
  assert.match(byId(bad, 'b').why, new RegExp(`discovery file \\(gateway.json\\) is in group gid ${GID + 1}, not the configured runner group ${GID} \\(gid ${GID}\\)`));
  // the group in config.json does not resolve and the gateway reports no gid: fail closed with a clear reason
  const noGroup = await asRunner(s, deniedProbes(s, { resolveGroup: () => null, ping: async () => ({ ok: true, result: { version: 'm1a.1', uptime_ms: 1234, pid: PID, instance_id: IID, layout: { ...s.layout, runner_group: 'ghost', runner_gid: undefined } } }) }));
  assert.equal(byId(noGroup, 'b').ok, false); assert.match(byId(noGroup, 'b').why, /runner group is not configured or does not resolve/);
  noUndefined(bad); noUndefined(noGroup);
});

// ---- round 4 item 6a: symbolic links on the trust path ----
import { findSymlinkComponent, SYSTEM_SYMLINKS } from '../src/gateway/layout.js';
import { symlinkSync, mkdtempSync as mkd, realpathSync } from 'node:fs';

test('round 4 item 6a: a symlinked ancestor of AGENT_HOME, socket_dir, the socket or the discovery file fails the trust anchor and names the component', async () => {
  const s = setup();
  const dFile = join(s.cfg.socket_dir, 'gateway.json');
  const cases = [['AGENT_HOME', s.t.home], ['socket_dir', s.cfg.socket_dir], ['the socket', s.cfg.socket_path], ['the discovery file', dFile]];
  for (const [what, path] of cases) {
    const probes = deniedProbes(s, { symlinkComponent: (p) => (p === path ? { ok: true, link: '/srv/link', target: '/elsewhere' } : { ok: true, link: null }) });
    const r = await asRunner(s, probes);
    for (const id of ['b', 'c', 'd', 'f']) { assert.equal(byId(r, id).ok, false, `${what} ${id}`); assert.match(byId(r, id).why, /\/srv\/link on the path of/, `${what} ${id}`); }
    assert.match(byId(r, 'b').why, /symbolic link \(to \/elsewhere\)/);
  }
  // not inspectable, or no probe at all: fail closed
  const unknown = await asRunner(s, deniedProbes(s, { symlinkComponent: () => ({ ok: false, code: 'EACCES', at: '/x' }) }));
  assert.match(byId(unknown, 'b').why, /cannot be checked for symbolic links \(EACCES at \/x\)/);
  const { symlinkComponent: _drop, ...noProbe } = deniedProbes(s);
  assert.match(byId(await asRunner(s, noProbe), 'b').why, /cannot be checked for symbolic links/);
});

test('round 4 item 6a: findSymlinkComponent walks every component with lstat; only the listed macOS root links are allowed', () => {
  const dir = mkd(join(tmpdir(), 'gw-sym-')); const real = realpathSync(dir);
  mkdirSync(join(real, 'a', 'b'), { recursive: true });
  symlinkSync(join(real, 'a'), join(real, 'link'));
  assert.deepEqual(findSymlinkComponent(join(real, 'a', 'b')), { ok: true, link: null });
  const r = findSymlinkComponent(join(real, 'link', 'b'));
  assert.equal(r.ok, true); assert.equal(r.link, join(real, 'link')); assert.equal(r.target, join(real, 'a'));
  assert.equal(findSymlinkComponent(join(real, 'nope', 'x')).ok, false);
  assert.equal(findSymlinkComponent('relative/path').ok, false);
  // injected lstat: /var -> private/var is allowed only on darwin, only when root owns it and the target is exact
  const mk = (uid) => (p) => ({ isSymbolicLink: () => p === '/var', uid });
  const rl = () => 'private/var';
  assert.deepEqual(findSymlinkComponent('/var/run/x', { lstat: mk(0), readlink: rl, platform: 'darwin' }), { ok: true, link: null });
  assert.equal(findSymlinkComponent('/var/run/x', { lstat: mk(0), readlink: rl, platform: 'linux' }).link, '/var');
  assert.equal(findSymlinkComponent('/var/run/x', { lstat: mk(501), readlink: rl, platform: 'darwin' }).link, '/var');
  assert.equal(findSymlinkComponent('/var/run/x', { lstat: mk(0), readlink: () => '/tmp/evil', platform: 'darwin' }).link, '/var');
  assert.deepEqual(Object.keys(SYSTEM_SYMLINKS), ['darwin']); assert.deepEqual(Object.keys(SYSTEM_SYMLINKS.darwin), ['/var']);
});

// ---- round 4 item 6b: nothing is sent to the socket until the filesystem trust checks have passed ----
test('round 4 item 6b: when a filesystem trust check fails, the socket receives no byte (not even a connection that writes); when they pass it gets exactly one ping', async () => {
  const s = setup();
  const sockPath = join(mkd(join(tmpdir(), 'gw-6b-')), 'gateway.sock');
  // a real unix socket that records everything it is sent
  let connections = 0; let bytes = 0;
  const server = net.createServer((c) => { connections += 1; c.on('data', (d) => { bytes += d.length; c.write(JSON.stringify({ id: 1, ok: true, result: { version: 'm1a.1', uptime_ms: 5, pid: PID, instance_id: IID, layout: { ...s.layout, socket_path: sockPath, socket_dir: join(sockPath, '..') } } }) + '\n'); }); });
  await new Promise((r) => server.listen(sockPath, r));
  try {
    const sockDir = join(sockPath, '..');
    const real = realProbes({ pingTimeoutMs: 500 });
    const tableFor = (patch = {}) => ({ [s.t.home]: { ok: true, type: 'dir', mode: 0o700, uid: GW, gid: 5 }, [sockDir]: { ok: true, type: 'dir', mode: 0o750, uid: GW, gid: GID }, [sockPath]: { ok: true, type: 'socket', mode: 0o660, uid: GW, gid: GID }, [join(sockDir, 'gateway.json')]: { ok: true, type: 'file', mode: 0o640, uid: GW, gid: GID }, ...patch });
    const mk = (patch, o = {}) => { const tb = tableFor(patch); return { ...healthy(s), readConfig: () => ({ valid: false, errors: ['denied'], config: null, denied: true }), stat: (p) => tb[p] ?? { ok: false, code: 'ENOENT' }, readDiscovery: () => ({ ...healthy(s).disc, socket_path: sockPath }), ping: (p) => real.ping(p), ...o }; };
    const failing = [
      ['socket owned by someone else', mk({ [sockPath]: { ok: true, type: 'socket', mode: 0o660, uid: RUNNER, gid: GID } })],
      ['socket_dir owned by someone else', mk({ [sockDir]: { ok: true, type: 'dir', mode: 0o750, uid: RUNNER, gid: GID } })],
      ['discovery file missing', mk({}, { readDiscovery: () => null })],
      ['discovery file group-writable', mk({ [join(sockDir, 'gateway.json')]: { ok: true, type: 'file', mode: 0o664, uid: GW, gid: GID } })],
      ['a symlinked ancestor', mk({}, { symlinkComponent: (p) => (p === sockDir ? { ok: true, link: '/x/link', target: '/y' } : { ok: true, link: null }) })],
      ['socket_dir writable by the doctor identity', mk({}, { tryCreate: () => 'allowed' })],
      ['doctor runs as root', mk({}, { uid: () => 0 })],
    ];
    for (const [label, probes] of failing) {
      const r = await runDoctor({ home: s.t.home, probes, socketPath: sockPath, gatewayUser: 'gwuser' });
      for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) assert.equal(byId(r, id).ok, false, `${label}: ${id}`);
      assert.match(byId(r, 'b').why, /trust anchor failed/, label);
      assert.equal(connections, 0, `${label}: the socket saw a connection`); assert.equal(bytes, 0, `${label}: the socket received bytes`);
      noUndefined(r);
    }
    // all filesystem checks pass: exactly one ping goes out, then the post-ping checks decide
    const okRun = await runDoctor({ home: s.t.home, probes: mk({}), socketPath: sockPath, gatewayUser: 'gwuser', only: ['a', 'b'] });
    assert.equal(byId(okRun, 'b').ok, true, formatDoctor(okRun)); assert.equal(connections, 1); assert.ok(bytes > 0);
  } finally { await new Promise((r) => server.close(r)); }
});

test('round 4 item 6b: a fake probe sees no ping call at all when the filesystem stage fails', async () => {
  const s = setup(); let pings = 0;
  const r = await asRunner(s, { ...withTable(s, { [s.cfg.socket_path]: { uid: RUNNER } }), readConfig: () => ({ valid: false, errors: ['denied'], config: null, denied: true }), ping: async () => { pings += 1; throw new Error('must not be called'); } });
  assert.equal(pings, 0); assert.equal(byId(r, 'b').ok, false); assert.equal(r.ok, false);
});
