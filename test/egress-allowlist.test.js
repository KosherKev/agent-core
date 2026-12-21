import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, realpathSync, existsSync, chmodSync, mkdirSync, symlinkSync, statSync, linkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// The gateway's egress allowlist (specs/egress-allowlist-spec.md): the SNI proxy, the watcher's outbox and the root sender.
// The firewall rules and their checks are tested with the fake iptables in test/vm-service-deploy.test.js; the VM proof
// (proof/egress-allowlist/) proves the whole on systemd and real networks.
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const PROXY = join(repo, 'deploy', 'egress-proxy', 'sni-proxy.mjs');
const NOTIFY = join(repo, 'deploy', 'watch', 'notify.sh');
const px = await import(PROXY);
const watch = await import(join(repo, 'deploy', 'watch', 'watch.mjs'));
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'egress-allow-')));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const read = (p) => readFileSync(p, 'utf8');

/** The first bytes a real Node TLS client sends: its ClientHello. */
function captureHello(opts) {
  return new Promise((resolve) => {
    const srv = net.createServer((c) => { c.once('data', (d) => { resolve(d); c.destroy(); srv.close(); }); });
    srv.listen(0, '127.0.0.1', () => { const t = tls.connect({ host: '127.0.0.1', port: srv.address().port, ...opts }); t.on('error', () => {}); });
  });
}
const HELLO = await captureHello({ servername: 'api.github.com' });
const HELLO_OTHER = await captureHello({ servername: 'example.com' });
const HELLO_NO_SNI = await captureHello({});

// ---- the list and the parser ----

test('the allowlist: "allow 443 <host>" lines, exact lower-case names, port 443 only, never empty', () => {
  assert.deepEqual([...px.parseAllowList('# c\nallow 443 API.GitHub.com\n\nallow 443 github.com # x\n')].sort(), ['api.github.com', 'github.com']);
  for (const bad of ['', '# only\n', 'allow 80 github.com\n', 'allow 443 *.github.com\n', 'allow 443 github\n', 'permit 443 github.com\n', 'allow 443 github.com extra\n', 'allow 443 1.2.3.4x_\n']) {
    assert.throws(() => px.parseAllowList(bad), undefined, JSON.stringify(bad));
  }
});

test('the ClientHello parser finds the SNI name, waits for more bytes, and refuses no SNI, not-TLS, junk and oversize', () => {
  assert.deepEqual(px.parseClientHello(HELLO), { name: 'api.github.com' });
  assert.deepEqual(px.parseClientHello(HELLO_NO_SNI), { error: 'no_sni' });
  for (const cut of [0, 3, 5, 40, HELLO.length - 1]) assert.deepEqual(px.parseClientHello(HELLO.subarray(0, cut)), { need: true }, String(cut));
  assert.deepEqual(px.parseClientHello(Buffer.from('GET / HTTP/1.1\r\n\r\n')), { error: 'not_tls' });
  const big = Buffer.from([0x16, 0x03, 0x01, 0x40, 0x00, 0x01, 0xff, 0xff, 0xff]); // claims a 16 MB handshake
  assert.deepEqual(px.parseClientHello(Buffer.concat([big, Buffer.alloc(0x4000 - 4)])), { error: 'too_big' });
  // the same hello split over two TLS records still parses
  const body = HELLO.subarray(5); const a = body.subarray(0, 100); const b = body.subarray(100);
  const rec = (x) => Buffer.concat([Buffer.from([0x16, 0x03, 0x01, x.length >> 8, x.length & 0xff]), x]);
  assert.deepEqual(px.parseClientHello(Buffer.concat([rec(a), rec(b)])), { name: 'api.github.com' });
  assert.deepEqual(px.parseClientHello(rec(a)), { need: true });
});

test('blocked addresses: loopback, private, link-local, CGNAT, documentation, mapped and NAT64 forms; public ones pass', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '192.0.2.1', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::a00:1', 'not-an-ip']) assert.equal(px.isBlockedAddress(a), true, a);
  for (const a of ['140.82.112.3', '104.18.2.115', '2606:4700::6810:1', '::ffff:140.82.112.3']) assert.equal(px.isBlockedAddress(a), false, a);
});

test('configHosts: every provider base_url, the GitHub API and an https remote, with the gateway defaults', () => {
  assert.deepEqual([...px.configHosts({ providers: { a: { base_url: 'https://OpenRouter.ai/api/v1' }, b: { base_url: 'https://api.x.ai/v1' } } })].sort(), ['api.github.com', 'api.x.ai', 'github.com', 'openrouter.ai']);
  assert.deepEqual([...px.configHosts({ github: { remote_base: '/srv/git', api_base: 'https://ghe.example.com' } })].sort(), ['ghe.example.com']);
});

test('--check-config and --check-list from the command line', () => {
  const d = join(tmp, 'cc'); mkdirSync(d);
  writeFileSync(join(d, 'allow'), 'allow 443 api.github.com\nallow 443 github.com\nallow 443 openrouter.ai\n');
  writeFileSync(join(d, 'cfg'), JSON.stringify({ providers: { o: { base_url: 'https://openrouter.ai/api/v1' }, x: { base_url: 'https://api.x.ai/v1' } } }));
  let r = spawnSync(process.execPath, [PROXY, '--check-config', join(d, 'cfg'), join(d, 'allow')], { encoding: 'utf8' });
  assert.equal(r.status, 1); assert.equal(r.stdout.trim(), 'missing api.x.ai');
  writeFileSync(join(d, 'allow'), `${read(join(d, 'allow'))}allow 443 api.x.ai\n`);
  r = spawnSync(process.execPath, [PROXY, '--check-config', join(d, 'cfg'), join(d, 'allow')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(spawnSync(process.execPath, [PROXY, '--check-config', join(d, 'nope'), join(d, 'allow')]).status, 2);
  assert.equal(spawnSync(process.execPath, [PROXY, '--check-list', join(d, 'allow')]).status, 0);
  writeFileSync(join(d, 'bad'), 'allow 443 *.x.ai\n');
  assert.equal(spawnSync(process.execPath, [PROXY, '--check-list', join(d, 'bad')]).status, 2);
});

// ---- the proxy end to end, against a local upstream ----

async function proxyWorld({ allow = ['api.github.com'], answers = [{ address: '127.0.0.1', family: 4 }], blocked = () => false, helloTimeoutMs = 2000, lookup = async () => answers, onUpstream = null } = {}) {
  const upstreamGot = []; let upstreamConns = 0;
  const upstream = net.createServer((c) => { upstreamConns += 1; if (onUpstream) { onUpstream(c, upstreamGot); return; } c.on('data', (d) => { upstreamGot.push(d); c.write('pong'); }); });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const lines = [];
  const proxy = px.createProxy({ allow: new Set(allow), lookup, blocked, upstreamPort: upstream.address().port, log: (l) => lines.push(l), helloTimeoutMs });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const talk = (bytes, { waitMs = 400 } = {}) => new Promise((resolve) => {
    const c = net.connect(proxy.address().port, '127.0.0.1'); const got = []; let closed = false;
    c.on('data', (d) => got.push(d)); c.on('error', () => {}); c.on('close', () => { closed = true; });
    c.on('connect', () => { if (bytes) c.write(bytes); });
    setTimeout(() => { c.destroy(); resolve({ reply: Buffer.concat(got).toString(), closed }); }, waitMs);
  });
  const stop = async () => { await new Promise((r) => proxy.close(r)); await new Promise((r) => upstream.close(r)); };
  return { talk, lines, upstreamGot: () => Buffer.concat(upstreamGot), upstreamConns: () => upstreamConns, stop, port: () => proxy.address().port };
}
const settle = () => new Promise((r) => setTimeout(r, 100));

test('an allowed name is spliced to the name it asked for: the upstream gets the hello byte for byte, the reply comes back', async () => {
  const w = await proxyWorld();
  const r = await w.talk(HELLO);
  assert.equal(r.reply, 'pong');
  assert.ok(w.upstreamGot().equals(HELLO));
  await settle(); await w.stop(); await settle();
  assert.match(w.lines.join('\n'), new RegExp(`^allow api\\.github\\.com ${HELLO.length} 4$`, 'm'));
  assert.deepEqual(w.lines.filter((l) => /^(open|allow) /.test(l)), ['open api.github.com', `allow api.github.com ${HELLO.length} 4`], 'open is logged first, allow at close');
});

test('the splice relays a server flight that arrives in many pieces, and later client writes, both ways in order', async () => {
  const flight = Buffer.alloc(9000, 7); for (let i = 0; i < flight.length; i += 1) flight[i] = i % 251;
  const w = await proxyWorld({ onUpstream: (c, got) => {
    let sent = false;
    c.on('data', (d) => { got.push(d); if (sent) { c.write(Buffer.from('ack')); return; } sent = true;
      let off = 0; const step = () => { if (off >= flight.length) return; c.write(flight.subarray(off, off + 1400)); off += 1400; setTimeout(step, 5); }; step(); });
  } });
  const r = await new Promise((resolve) => {
    const c = net.connect(w.port(), '127.0.0.1'); const got = [];
    c.on('connect', () => c.write(HELLO));
    c.on('data', (d) => { got.push(d); if (Buffer.concat(got).length === flight.length) c.write(Buffer.from('finished')); if (Buffer.concat(got).length === flight.length + 3) { c.end(); } });
    c.on('close', () => resolve(Buffer.concat(got)));
    setTimeout(() => c.destroy(), 3000);
  });
  assert.ok(r.subarray(0, flight.length).equals(flight), 'the whole flight arrives intact');
  assert.equal(r.subarray(flight.length).toString(), 'ack');
  assert.equal(w.upstreamGot().toString('latin1'), Buffer.concat([HELLO, Buffer.from('finished')]).toString('latin1'));
  await settle(); await w.stop(); await settle();
  assert.ok(w.lines.includes(`allow api.github.com ${HELLO.length + 8} ${flight.length + 3}`), w.lines.join(' | '));
});

test('a client that leaves after "open" and before the splice gets one deny client_gone line, and no upstream dial', async () => {
  let release; const slow = new Promise((r) => { release = r; });
  const w = await proxyWorld({ lookup: async () => { await slow; return [{ address: '127.0.0.1', family: 4 }]; } });
  await w.talk(HELLO, { waitMs: 200 });
  await settle(); release(); await settle();
  assert.deepEqual(w.lines, ['open api.github.com', 'deny client_gone api.github.com']);
  assert.equal(w.upstreamConns(), 0);
  await w.stop();
});

test('refused: a name not on the list, no SNI, not TLS, silence; the upstream is never contacted', async () => {
  const w = await proxyWorld({ helloTimeoutMs: 200 });
  for (const [bytes, line] of [[HELLO_OTHER, 'deny not_allowed example.com'], [HELLO_NO_SNI, 'deny no_sni none'], [Buffer.from('GET / HTTP/1.1\r\nHost: x\r\n\r\n'), 'deny not_tls none'], [null, 'deny hello_timeout none']]) {
    const r = await w.talk(bytes, { waitMs: 500 });
    assert.equal(r.reply, ''); assert.equal(r.closed, true, line);
    assert.ok(w.lines.includes(line), `${line} in ${w.lines.join(' | ')}`);
  }
  assert.equal(w.upstreamConns(), 0);
  await w.stop();
});

test('DNS rebinding: an allowed name that resolves to a loopback or private address is refused (the real blocked list)', async () => {
  const w = await proxyWorld({ blocked: px.isBlockedAddress, answers: [{ address: '127.0.0.1', family: 4 }] });
  const r = await w.talk(HELLO);
  assert.equal(r.reply, ''); assert.ok(w.lines.includes('deny private_address api.github.com'));
  assert.equal(w.upstreamConns(), 0);
  await w.stop();
  const mixed = await proxyWorld({ blocked: px.isBlockedAddress, answers: [{ address: '140.82.112.3', family: 4 }, { address: '10.0.0.5', family: 4 }] });
  await mixed.talk(HELLO, { waitMs: 200 });
  assert.ok(mixed.lines.includes('deny private_address api.github.com'), 'any private answer refuses the name');
  await mixed.stop();
});

test('the proxy refuses to start without a valid list, and runs when started through a symlinked tree', async () => {
  const d = join(tmp, 'run'); mkdirSync(join(d, 'tree', 'deploy', 'egress-proxy'), { recursive: true });
  writeFileSync(join(d, 'tree', 'deploy', 'egress-proxy', 'sni-proxy.mjs'), read(PROXY));
  symlinkSync(join(d, 'tree'), join(d, 'current'));
  const entry = join(d, 'current', 'deploy', 'egress-proxy', 'sni-proxy.mjs');
  let r = spawnSync(process.execPath, [entry], { encoding: 'utf8', env: { ...process.env, PROXY_ALLOW_FILE: join(d, 'none') }, timeout: 10000 });
  assert.equal(r.status, 2); assert.match(r.stderr, /refusing to start/);
  writeFileSync(join(d, 'allow'), 'allow 443 api.github.com\n');
  r = spawnSync(process.execPath, ['-e', `
    const { spawn } = require('child_process');
    const p = spawn(process.execPath, [${JSON.stringify(entry)}], { env: { ...process.env, PROXY_ALLOW_FILE: ${JSON.stringify(join(d, 'allow'))}, PROXY_LISTEN_PORT: '0' } });
    let out = ''; p.stdout.on('data', (c) => { out += c; if (out.includes('listening')) { p.kill('SIGTERM'); } });
    p.on('exit', () => { console.log(out.trim()); });
    setTimeout(() => { p.kill('SIGKILL'); }, 8000);
  `], { encoding: 'utf8', timeout: 15000 });
  assert.match(r.stdout, /sni-proxy: listening on 127\.0\.0\.1:0, 1 hosts: api\.github\.com/);
});

// ---- the watcher's outbox ----

test('watcher outbox mode: messages and the gateway-up ping go to the outbox; no topic or ping file is read', async () => {
  const o0 = watch.optionsFromEnv({ WATCH_OUTBOX: '/var/lib/agent-watch/outbox' });
  assert.equal(o0.outbox, '/var/lib/agent-watch/outbox'); assert.equal(o0.topicFile, undefined); assert.equal(o0.deadmanFile, undefined); assert.equal(o0.deadmanIntervalMs, 300000);
  const d = join(tmp, 'wo'); mkdirSync(join(d, 'home', 'runs'), { recursive: true });
  writeFileSync(join(d, 'home', 'gateway.pid'), `${process.pid}\n`);
  let t = Date.UTC(2026, 11, 21, 3, 0, 0);
  const o = { runsDir: join(d, 'home', 'runs'), homeDir: join(d, 'home'), stateDir: join(d, 'state'), outbox: join(d, 'state', 'outbox'), deadmanIntervalMs: 300000, now: () => t, aliveHourUtc: 8 };
  await watch.runCycle(o);
  assert.deepEqual(read(o.outbox).split('\n').filter(Boolean).map((l) => l.replace(/ver=[0-9a-f]{8}/, 'ver=V')), ['PING', '3 STARTED baselined=0 ver=V']);
  t += 60000; await watch.runCycle(o);
  assert.equal(read(o.outbox).split('\n').filter(Boolean).length, 2, 'no second ping inside the interval');
  t += 300000; await watch.runCycle(o);
  assert.equal(read(o.outbox).split('\n').filter(Boolean).at(-1), 'PING');
  assert.equal((statSync(o.outbox).mode & 0o777), 0o600);
});

// ---- the root sender (notify.sh) against a fake curl ----

const nbin = join(tmp, 'nbin'); mkdirSync(nbin);
writeFileSync(join(nbin, 'curl'), '#!/bin/sh\necho "ARGV $*" >> "$FAKE_CURL_LOG"; cat >> "$FAKE_CURL_LOG"; echo "--" >> "$FAKE_CURL_LOG"; [ -e "$FAKE_CURL_FAIL" ] && exit 22; exit 0\n');
chmodSync(join(nbin, 'curl'), 0o755);
const TOPIC = 'https://ntfy.sh/kev-topic_1';
const HC = 'https://hc-ping.com/0a1b2c3d-1111-2222-3333-444455556666';
let nn = 0;
function notifyWorld({ topic = TOPIC, ping = HC } = {}) {
  const d = join(tmp, `n${(nn += 1)}`); mkdirSync(join(d, 'watch'), { recursive: true }); mkdirSync(join(d, 'spool'));
  if (topic !== null) writeFileSync(join(d, 'topic'), `${topic}\n`);
  if (ping !== null) writeFileSync(join(d, 'ping'), `${ping}\n`);
  const env = { PATH: '/usr/bin:/bin', AGENT_NOTIFY_OUTBOX: join(d, 'watch', 'outbox'), AGENT_NOTIFY_SPOOL: join(d, 'spool'), AGENT_NOTIFY_TOPIC: join(d, 'topic'),
    AGENT_NOTIFY_PING: join(d, 'ping'), AGENT_NOTIFY_CURL: join(nbin, 'curl'), AGENT_NOTIFY_OWNER: String(process.getuid()), FAKE_CURL_LOG: join(d, 'curl.log'), FAKE_CURL_FAIL: join(d, 'fail') };
  const run = () => spawnSync('/bin/bash', [NOTIFY], { encoding: 'utf8', env });
  const curl = () => { try { return read(env.FAKE_CURL_LOG); } catch { return ''; } };
  return { d, env, run, curl, outbox: env.AGENT_NOTIFY_OUTBOX, fail: () => writeFileSync(env.FAKE_CURL_FAIL, '') };
}

test('the sender sends checked messages to the topic and one ping per batch, with every URL on stdin; bad lines are dropped', () => {
  const w = notifyWorld();
  writeFileSync(w.outbox, '3 STARTED baselined=0 ver=abcd1234\nPING\n5 GATEWAY_DOWN last_pid=9 checks=2 key=abcdef01\nPING\n9 BAD prio\n3 has "quote"\n3 $(rm -rf /)\njust junk\n', { mode: 0o600 });
  const r = w.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /sent 2, ping yes, dropped 4, kept 0/);
  const log = w.curl();
  assert.equal((log.match(/^url = "https:\/\/hc-ping\.com\//gm) ?? []).length, 1, 'one ping per batch');
  assert.match(log, /url = "https:\/\/ntfy\.sh\/kev-topic_1"\nheader = "Title: agent-core watcher"\nheader = "Priority: 3"\ndata = "STARTED baselined=0 ver=abcd1234"\n/);
  assert.match(log, /header = "Priority: 5"\ndata = "GATEWAY_DOWN last_pid=9 checks=2 key=abcdef01"\n/);
  assert.doesNotMatch(log.split('\n').filter((l) => l.startsWith('ARGV')).join('\n'), /ntfy|hc-ping/, 'no URL on a command line');
  assert.doesNotMatch(log, /quote|rm -rf|junk|BAD/);
  assert.equal(existsSync(w.outbox), false, 'the outbox was taken');
  assert.equal(w.run().stdout, '', 'nothing to do: no output, no curl');
});

test('the sender keeps failed lines for the next run and sends them then', () => {
  const w = notifyWorld(); w.fail();
  writeFileSync(w.outbox, '4 GATEWAY_CHANGED old_pid=1 new_pid=2 key=abcdef01\nPING\n', { mode: 0o600 });
  let r = w.run(); assert.match(r.stdout, /sent 0, ping failed, dropped 0, kept 2/);
  rmSync(join(w.d, 'fail'));
  r = w.run(); assert.match(r.stdout, /sent 1, ping yes, dropped 0, kept 0/);
  assert.equal(existsSync(join(w.d, 'spool', 'retry')), false);
});

test('the sender refuses an outbox that is a symbolic link, a hard link or not a plain file, and keeps messages when no topic is usable', () => {
  const secret = join(tmp, 'secret'); writeFileSync(secret, '3 SECRET line=one\n');
  const ws = notifyWorld(); symlinkSync(secret, ws.outbox);
  let r = ws.run(); assert.match(r.stdout, /the outbox was not a plain file; dropped/); assert.doesNotMatch(ws.curl(), /SECRET/);
  assert.ok(existsSync(secret), 'the link target is untouched');
  const wh = notifyWorld(); linkSync(secret, wh.outbox);
  r = wh.run(); assert.match(r.stdout, /more than one link; dropped/); assert.doesNotMatch(wh.curl(), /SECRET/);
  const wd = notifyWorld(); mkdirSync(wd.outbox);
  r = wd.run(); assert.match(r.stdout, /not a plain file; dropped/);
  const wt = notifyWorld({ topic: 'http://ntfy.sh/x' });
  writeFileSync(wt.outbox, '3 STARTED baselined=0 ver=abcd1234\n', { mode: 0o600 });
  r = wt.run(); assert.match(r.stdout, /no usable ntfy topic file/); assert.match(r.stdout, /kept 1/); assert.equal(wt.curl(), '');
});

test('the sender and proxy units, and the sender script parses and is executable', () => {
  assert.equal(spawnSync('/bin/bash', ['-n', NOTIFY]).status, 0);
  assert.ok((statSync(NOTIFY).mode & 0o111) !== 0);
  const unit = read(join(repo, 'deploy', 'watch', 'agent-core-notify.service'));
  for (const l of ['Type=oneshot', 'ExecStart=/opt/agent-core-current/deploy/watch/notify.sh', 'StateDirectory=agent-notify', 'StateDirectoryMode=0700', 'ReadWritePaths=/var/lib/agent-watch']) assert.ok(unit.split('\n').includes(l), l);
  const timer = read(join(repo, 'deploy', 'watch', 'agent-core-notify.timer'));
  for (const l of ['OnUnitActiveSec=30s', 'WantedBy=timers.target']) assert.ok(timer.split('\n').includes(l), l);
  const p = read(join(repo, 'deploy', 'egress-proxy', 'agent-egress-proxy.service'));
  for (const l of ['User=agentproxy', 'Environment=PROXY_ALLOW_FILE=/etc/agent-core/egress-allow.conf', 'Environment=PROXY_LISTEN_HOST=127.0.0.1', 'Environment=PROXY_LISTEN_PORT=8443',
    'ExecStart=/opt/agent-core-node /opt/agent-core-current/deploy/egress-proxy/sni-proxy.mjs', 'ProtectSystem=strict', 'CapabilityBoundingSet=', 'ProtectProc=invisible', 'WantedBy=multi-user.target']) assert.ok(p.split('\n').includes(l), l);
});
