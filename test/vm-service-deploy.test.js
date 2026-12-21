import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, realpathSync, existsSync, chmodSync, mkdirSync, statSync, symlinkSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// The VM service (specs/vm-service-spec.md): the gateway unit, the egress rules script and units, the socket folder line and the
// watcher. The VM proof (proof/vm-service/) proves them on systemd; these check the files and the script's logic with fakes.
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const G = join(repo, 'deploy', 'gateway');
const W = join(repo, 'deploy', 'watch');
const read = (p) => readFileSync(p, 'utf8');
const EGRESS = join(G, 'agent-egress.sh');
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'vm-service-')));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const directives = (text) => text.split('\n').filter((l) => /^[A-Za-z]+=/.test(l));
const has = (text, line) => directives(text).includes(line);
const keyIn = (text, key) => directives(text).some((l) => l.startsWith(`${key}=`));

// ---- unit files ----

test('the gateway unit: agentgw, crash-only restart, gated on the egress units, hardened, /proc left visible', () => {
  const u = read(join(G, 'agent-gateway.service'));
  for (const l of ['User=agentgw', 'Group=agentgw', 'Type=simple', 'Restart=on-failure', 'RestartSec=5', 'StartLimitIntervalSec=300', 'StartLimitBurst=5',
    'Requires=agent-egress.service agent-gateway-egress.service agent-egress-proxy.service', 'After=agent-egress.service agent-gateway-egress.service agent-egress-proxy.service network-online.target',
    'BindReadOnlyPaths=/etc/agent-core/gateway-hosts:/etc/hosts',
    'Environment=AGENT_HOME=/var/lib/agent-gateway/agent-home', 'ExecStart=/opt/agent-core-node /opt/agent-core-current/bin/agent gateway',
    'NoNewPrivileges=yes', 'ProtectSystem=strict', 'ReadWritePaths=/var/lib/agent-gateway/agent-home /run/agent-gateway', 'ProtectHome=yes',
    'PrivateTmp=yes', 'PrivateDevices=yes', 'PrivateIPC=yes', 'CapabilityBoundingSet=', 'AmbientCapabilities=', 'RestrictNamespaces=yes',
    'SystemCallFilter=@system-service', 'UMask=0077', 'WantedBy=multi-user.target']) assert.ok(has(u, l), l);
  // the gateway reads /proc/<runner pid> and doctor (f) reads /proc/<pid>/fd; it needs the network; Node's JIT needs W+X
  for (const k of ['ProtectProc', 'ProcSubset', 'PrivateNetwork', 'MemoryDenyWriteExecute', 'RuntimeDirectory', 'ExecStartPre']) assert.ok(!keyIn(u, k), k);
});

test('the egress units: rules before the network at boot, a check on every gateway start, a verify timer every 5 minutes', () => {
  const e = read(join(G, 'agent-egress.service'));
  for (const l of ['DefaultDependencies=no', 'Before=network-pre.target shutdown.target', 'Wants=network-pre.target systemd-modules-load.service local-fs.target',
    'Type=oneshot', 'RemainAfterExit=yes', 'ExecStart=/opt/agent-core-current/deploy/gateway/agent-egress.sh apply', 'WantedBy=multi-user.target']) assert.ok(has(e, l), l);
  const c = read(join(G, 'agent-gateway-egress.service'));
  for (const l of ['Type=oneshot', 'StartLimitIntervalSec=0', 'After=agent-egress.service agent-egress-proxy.service', 'ExecStart=/opt/agent-core-current/deploy/gateway/agent-egress.sh check']) assert.ok(has(c, l), l);
  assert.ok(!keyIn(c, 'RemainAfterExit'), 'the check must run again on every start');
  const v = read(join(G, 'agent-egress-verify.service'));
  assert.ok(has(v, 'ExecStart=/opt/agent-core-current/deploy/gateway/agent-egress.sh verify'));
  const t = read(join(G, 'agent-egress-verify.timer'));
  for (const l of ['OnBootSec=2min', 'OnUnitActiveSec=5min', 'WantedBy=timers.target']) assert.ok(has(t, l), l);
});

test('the socket folder line and the watcher unit', () => {
  const lines = read(join(G, 'agent-gateway.tmpfiles.conf')).split('\n').filter((l) => l && !l.startsWith('#'));
  assert.deepEqual(lines, ['d /run/agent-gateway 0750 agentgw agent-runner -']);
  const w = read(join(W, 'agent-core-watch.service'));
  for (const l of ['User=agentgw', 'Restart=always', 'StateDirectory=agent-watch', 'StateDirectoryMode=0700', 'ProtectSystem=strict', 'ProtectHome=yes',
    'Environment=WATCH_DEADMAN_INTERVAL_MS=300000', 'Environment=WATCH_OUTBOX=/var/lib/agent-watch/outbox', 'PrivateNetwork=yes', 'RestrictAddressFamilies=AF_UNIX',
    'ExecStart=/opt/agent-core-node /opt/agent-core-current/deploy/watch/watch.mjs', 'CapabilityBoundingSet=']) assert.ok(has(w, l), l);
  assert.ok(!keyIn(w, 'ReadWritePaths'), 'the watcher writes only its state folder');
  assert.doesNotMatch(w, /ntfy-topic|hc-gateway-up/, 'the watcher never reads the topic or the ping URL (egress allowlist E4)');
});

test('every path a unit runs from the install tree exists in the repo, and the scripts parse', () => {
  const units = ['agent-gateway.service', 'agent-gateway-egress.service', 'agent-egress.service', 'agent-egress-verify.service'].map((f) => read(join(G, f)));
  units.push(read(join(W, 'agent-core-watch.service')), read(join(W, 'agent-core-notify.service')), read(join(repo, 'deploy', 'egress-proxy', 'agent-egress-proxy.service')));
  const paths = units.flatMap((u) => [...u.matchAll(/\/opt\/agent-core-current\/(\S+)/g)].map((m) => m[1]));
  assert.ok(paths.length >= 5);
  for (const p of paths) assert.ok(existsSync(join(repo, p)), p);
  for (const s of ['agent-egress.sh', 'install-service.sh']) {
    assert.equal(spawnSync('/bin/bash', ['-n', join(G, s)]).status, 0, s);
    assert.ok((statSync(join(G, s)).mode & 0o111) !== 0, `${s} is executable`);
  }
  const inst = read(join(G, 'install-service.sh'));
  assert.match(inst, /systemctl enable agent-egress\.service agent-egress-proxy\.service agent-gateway\.service agent-egress-verify\.timer agent-core-watch\.service agent-core-notify\.timer/);
  assert.doesNotMatch(inst, /systemctl (start|restart)/, 'the install starts nothing');
});

// ---- agent-egress.sh against fake iptables, systemctl and curl ----

const FAKE_IPT = `#!${process.execPath}
const fs = require('fs'); const f = process.env.FAKE_STATE + '.' + require('path').basename(process.argv[1]);
let s; try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { s = {}; }
let argv = process.argv.slice(2); let table = 'filter'; if (argv[0] === '-t') { table = argv[1]; argv = argv.slice(2); }
const all = s; s = all[table] ?? (all[table] = { OUTPUT: [] });
const [op, chain, ...rest] = argv; const save = () => fs.writeFileSync(f, JSON.stringify(all));
const rule = (a) => a.join(' ');
const shown = (r) => (r.endsWith('-j REJECT') ? r + ' --reject-with icmp-port-unreachable' : r);
switch (op) {
  case '-N': if (s[chain]) process.exit(1); s[chain] = []; save(); break;
  case '-F': if (!s[chain]) process.exit(1); s[chain] = []; save(); break;
  case '-X': if (!s[chain]) process.exit(1); delete s[chain]; save(); break;
  case '-A': if (!s[chain]) process.exit(1); s[chain].push(rule(rest)); save(); break;
  case '-I': if (!s[chain]) process.exit(1); s[chain].splice(Number(rest[0]) - 1, 0, rule(rest.slice(1))); save(); break;
  case '-D': { if (!s[chain]) process.exit(1); const i = s[chain].indexOf(rule(rest)); if (i < 0) process.exit(1); s[chain].splice(i, 1); save(); break; }
  case '-C': process.exit(s[chain] && s[chain].includes(rule(rest)) ? 0 : 1);
  case '-S': if (!s[chain]) process.exit(1); console.log(chain === 'OUTPUT' ? '-P OUTPUT ACCEPT' : '-N ' + chain); for (const r of s[chain]) console.log('-A ' + chain + ' ' + shown(r)); break;
  default: process.exit(3);
}
`;
const bin = join(tmp, 'bin'); mkdirSync(bin);
for (const n of ['iptables', 'ip6tables']) { writeFileSync(join(bin, n), FAKE_IPT); chmodSync(join(bin, n), 0o755); }
writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nif [ "$1" = is-active ]; then [ -e "$FAKE_STATE.proxydown" ] && exit 3; exit 0; fi\necho "$@" >> "$FAKE_STATE.systemctl"\n'); chmodSync(join(bin, 'systemctl'), 0o755);
writeFileSync(join(bin, 'curl'), '#!/bin/sh\necho "ARGV $*" >> "$FAKE_STATE.curl"; cat >> "$FAKE_STATE.curl"\n'); chmodSync(join(bin, 'curl'), 0o755);
const PING = 'https://hc-ping.com/0a1b2c3d-1111-2222-3333-444455556666';
let n = 0;
const ALLOW_LIST = 'allow 443 api.github.com\nallow 443 github.com\nallow 443 openrouter.ai\nallow 443 api.x.ai\n';
const GW_CONFIG = { providers: { openrouter: { base_url: 'https://openrouter.ai/api/v1' }, xai: { base_url: 'https://api.x.ai/v1' } } };
function world({ conf = 'gateway 2010\nrunner 2020\nproxy 2015\nmcp 2032\nmcp 2033\n', ping = PING, allow = ALLOW_LIST, gwConfig = GW_CONFIG } = {}) {
  const d = join(tmp, `w${(n += 1)}`); mkdirSync(d);
  writeFileSync(join(d, 'egress.conf'), conf);
  writeFileSync(join(d, 'allow'), allow); writeFileSync(join(d, 'config.json'), JSON.stringify(gwConfig));
  if (ping !== null) writeFileSync(join(d, 'hc'), `${ping}\n`);
  const env = { PATH: `${bin}:/usr/bin:/bin`, FAKE_STATE: join(d, 'state'), AGENT_EGRESS_CONF: join(d, 'egress.conf'), AGENT_EGRESS_IPTABLES: join(bin, 'iptables'),
    AGENT_EGRESS_IP6TABLES: join(bin, 'ip6tables'), AGENT_EGRESS_SYSTEMCTL: join(bin, 'systemctl'), AGENT_EGRESS_CURL: join(bin, 'curl'), AGENT_EGRESS_PING_FILE: join(d, 'hc'),
    AGENT_EGRESS_NODE: process.execPath, AGENT_EGRESS_PROXY_JS: join(repo, 'deploy', 'egress-proxy', 'sni-proxy.mjs'), AGENT_EGRESS_GW_CONFIG: join(d, 'config.json'), AGENT_EGRESS_ALLOW: join(d, 'allow') };
  const run = (mode) => spawnSync('/bin/bash', [EGRESS, mode], { encoding: 'utf8', env });
  const ipt = (t, ...a) => spawnSync(join(bin, t), a, { encoding: 'utf8', env });
  const log = (k) => { try { return read(`${env.FAKE_STATE}.${k}`); } catch { return ''; } };
  const proxyDown = () => writeFileSync(`${env.FAKE_STATE}.proxydown`, '');
  return { run, ipt, log, proxyDown, dir: d };
}

test('apply builds the chain, the nat redirect, the MCP rules and the jumps for IPv4 and IPv6, idempotently; check then passes', () => {
  const w = world();
  for (let i = 0; i < 2; i += 1) { const r = w.run('apply'); assert.equal(r.status, 0, r.stderr + r.stdout); }
  for (const t of ['iptables', 'ip6tables']) {
    const chain = w.ipt(t, '-S', 'AGENT-REAL').stdout.trim().split('\n');
    const lo = t === 'iptables' ? '127.0.0.1' : '::1';
    // by destination, never "-o lo": after the nat REDIRECT the filter table still sees the original route's device (proof X5)
    assert.ok(!chain.some((l) => l.includes('-o lo') && l.includes('8443')));
    assert.deepEqual(chain, ['-N AGENT-REAL',
      `-A AGENT-REAL -d ${lo} -p tcp --dport 8443 -m conntrack --ctstate NEW -m owner ! --uid-owner 2010 -j REJECT --reject-with icmp-port-unreachable`,
      `-A AGENT-REAL -d ${lo} -m owner --uid-owner 2010 -p tcp --dport 8443 -j RETURN`,
      '-A AGENT-REAL -m owner --uid-owner 2010 -j REJECT --reject-with icmp-port-unreachable',
      '-A AGENT-REAL -o lo -j RETURN',
      '-A AGENT-REAL -m owner --uid-owner 2015 -p udp --dport 53 -j RETURN', '-A AGENT-REAL -m owner --uid-owner 2015 -p tcp --dport 53 -j RETURN',
      '-A AGENT-REAL -m owner --uid-owner 2015 -p tcp --dport 443 -j RETURN',
      '-A AGENT-REAL -m owner --uid-owner 2015 -m conntrack --ctstate NEW -j REJECT --reject-with icmp-port-unreachable',
      '-A AGENT-REAL -m owner --uid-owner 2020 -m conntrack --ctstate NEW -j REJECT --reject-with icmp-port-unreachable']);
    const out = w.ipt(t, '-S', 'OUTPUT').stdout.trim().split('\n');
    assert.equal(out.length, 4); // policy, the jump, two MCP rules: nothing added twice
    assert.equal(out[1], '-A OUTPUT -j AGENT-REAL');
    // the MCP rule has exactly the form install-server.sh egress-on and egress-check.sh use
    assert.equal(w.ipt(t, '-C', 'OUTPUT', ...'-m owner --uid-owner 2032 -m conntrack --ctstate NEW -j REJECT'.split(' ')).status, 0);
  }
  // the gateway's 443 goes to the proxy (IPv4 nat); nothing in the IPv6 nat table
  assert.deepEqual(w.ipt('iptables', '-t', 'nat', '-S', 'AGENT-REAL-NAT').stdout.trim().split('\n'), ['-N AGENT-REAL-NAT', '-A AGENT-REAL-NAT -m owner --uid-owner 2010 -p tcp --dport 443 -j REDIRECT --to-ports 8443']);
  assert.deepEqual(w.ipt('iptables', '-t', 'nat', '-S', 'OUTPUT').stdout.trim().split('\n'), ['-P OUTPUT ACCEPT', '-A OUTPUT -j AGENT-REAL-NAT']);
  assert.notEqual(w.ipt('ip6tables', '-t', 'nat', '-S', 'AGENT-REAL-NAT').status, 0);
  const r = w.run('check'); assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('check refuses when a chain rule, an MCP rule, the jump or the chain is missing, or something else is in the way', () => {
  const cases = [
    ['ip6tables', '-D', 'AGENT-REAL', ...'-m owner --uid-owner 2015 -p tcp --dport 443 -j RETURN'.split(' ')],
    ['iptables', '-D', 'AGENT-REAL', ...'-d 127.0.0.1 -p tcp --dport 8443 -m conntrack --ctstate NEW -m owner ! --uid-owner 2010 -j REJECT'.split(' ')],
    ['ip6tables', '-D', 'AGENT-REAL', ...'-d ::1 -m owner --uid-owner 2010 -p tcp --dport 8443 -j RETURN'.split(' ')],
    ['iptables', '-I', 'AGENT-REAL', '1', ...'-m owner --uid-owner 2010 -p tcp --dport 443 -j RETURN'.split(' ')],
    ['iptables', '-t', 'nat', '-D', 'AGENT-REAL-NAT', ...'-m owner --uid-owner 2010 -p tcp --dport 443 -j REDIRECT --to-ports 8443'.split(' ')],
    ['iptables', '-t', 'nat', '-D', 'OUTPUT', '-j', 'AGENT-REAL-NAT'],
    ['iptables', '-t', 'nat', '-I', 'OUTPUT', '1', ...'-m owner --uid-owner 2010 -j RETURN'.split(' ')],
    ['iptables', '-t', 'nat', '-A', 'AGENT-REAL-NAT', ...'-m owner --uid-owner 2010 -j RETURN'.split(' ')],
    ['iptables', '-D', 'AGENT-REAL', ...'-m owner --uid-owner 2020 -m conntrack --ctstate NEW -j REJECT'.split(' ')],
    ['iptables', '-D', 'OUTPUT', ...'-m owner --uid-owner 2033 -m conntrack --ctstate NEW -j REJECT'.split(' ')],
    ['iptables', '-D', 'OUTPUT', '-j', 'AGENT-REAL'],
    ['iptables', '-I', 'OUTPUT', '1', ...'-m owner --uid-owner 2010 -j ACCEPT'.split(' ')],
    ['ip6tables', '-A', 'AGENT-REAL', '-j', 'RETURN'],
  ];
  for (const c of cases) {
    const w = world(); assert.equal(w.run('apply').status, 0);
    assert.equal(w.ipt(...c).status, 0, c.join(' '));
    const r = w.run('check');
    assert.equal(r.status, 1, c.join(' '));
    assert.match(r.stdout, /refusing: egress rules are not all in place/);
  }
  const w = world(); // nothing applied at all (after a reboot without agent-egress)
  assert.equal(w.run('check').status, 1);
});

test('check refuses when the proxy is down or the gateway config names a host that is not on the allowlist', () => {
  const down = world(); assert.equal(down.run('apply').status, 0); down.proxyDown();
  let r = down.run('check'); assert.equal(r.status, 1); assert.match(r.stdout, /allowlist proxy \(agent-egress-proxy\) is not active/);
  const extra = world({ gwConfig: { ...GW_CONFIG, providers: { ...GW_CONFIG.providers, groq: { base_url: 'https://api.groq.com/openai/v1' } } } });
  assert.equal(extra.run('apply').status, 0);
  r = extra.run('check'); assert.equal(r.status, 1); assert.match(r.stdout, /allowlist: missing api\.groq\.com/);
  const gh = world({ gwConfig: { ...GW_CONFIG, github: { api_base: 'https://ghe.example.com/api/v3' } } });
  assert.equal(gh.run('apply').status, 0);
  r = gh.run('check'); assert.equal(r.status, 1); assert.match(r.stdout, /allowlist: missing ghe\.example\.com/);
  const badList = world({ allow: 'allow 443 *.github.com\n' });
  assert.equal(badList.run('apply').status, 0);
  r = badList.run('check'); assert.equal(r.status, 1); assert.match(r.stdout, /unreadable list/);
  const v = world(); assert.equal(v.run('apply').status, 0); v.proxyDown();
  r = v.run('verify'); assert.equal(r.status, 1); assert.equal(v.log('systemctl').trim(), 'stop agent-gateway.service');
});

test('a REJECT rule above the jump (install-server.sh egress-on inserts at the top) does not trip the check', () => {
  const w = world(); assert.equal(w.run('apply').status, 0);
  assert.equal(w.ipt('iptables', '-I', 'OUTPUT', '1', ...'-m owner --uid-owner 2040 -m conntrack --ctstate NEW -j REJECT'.split(' ')).status, 0);
  assert.equal(w.run('check').status, 0);
});

test('verify: rules in place pings vm-alive (URL on stdin, never on argv); a miss stops the gateway and pings /fail', () => {
  const w = world(); assert.equal(w.run('apply').status, 0);
  let r = w.run('verify');
  assert.equal(r.status, 0); assert.match(r.stdout, /vm-alive pinged/);
  assert.equal(w.log('systemctl'), '');
  let curl = w.log('curl');
  assert.match(curl, new RegExp(`url = "${PING}"\\n`));
  assert.doesNotMatch(curl.split('\n').filter((l) => l.startsWith('ARGV')).join('\n'), /hc-ping/);
  assert.equal(w.ipt('iptables', '-D', 'OUTPUT', '-j', 'AGENT-REAL').status, 0);
  r = w.run('verify');
  assert.equal(r.status, 1);
  assert.equal(w.log('systemctl').trim(), 'stop agent-gateway.service');
  curl = w.log('curl');
  assert.match(curl, new RegExp(`url = "${PING}/fail"\\n`));
});

test('verify with no ping file or a ping file that is not a plain https URL still checks, and calls no curl', () => {
  for (const ping of [null, 'http://hc-ping.com/abc', 'https://hc-ping.com/abc" -o /tmp/x "', 'https://hc-ping.com/abc?x=1']) {
    const w = world({ ping }); assert.equal(w.run('apply').status, 0);
    const r = w.run('verify');
    assert.equal(r.status, 0, String(ping));
    assert.equal(w.log('curl'), '', String(ping));
  }
});

test('a bad conf is refused before any rule is touched, and verify then fails closed', () => {
  const bad = ['runner 2020\nproxy 2015\n', 'gateway 2010\nproxy 2015\n', 'gateway 2010\nrunner 2020\n', 'gateway 2010\ngateway 2011\nrunner 2020\nproxy 2015\n',
    'gateway 2010\nrunner 2010\nproxy 2015\n', 'gateway 0\nrunner 2020\nproxy 2015\n', 'gateway 2010\nrunner 2020\nproxy 2015\nmcp x\n',
    'gateway 2010\nrunner 2020\nproxy 2015\nproxy 2016\n', 'gateway 2010\nrunner 2020\nproxy 2015\nfirewall 2050\n', 'gateway 2010 extra\nrunner 2020\nproxy 2015\n'];
  for (const conf of bad) {
    const w = world({ conf });
    const r = w.run('apply');
    assert.equal(r.status, 2, conf); assert.equal(w.log('iptables'), '', conf);
    assert.equal(w.run('check').status, 2, conf);
    const v = w.run('verify');
    assert.equal(v.status, 2, conf);
    assert.equal(w.log('systemctl').trim(), 'stop agent-gateway.service', conf);
  }
  const ok = world({ conf: '# comment\n\ngateway 2010   # the gateway\nrunner 2020\nproxy 2015\n' });
  assert.equal(ok.run('apply').status, 0);
});

// ---- the watcher ----

const watch = await import(join(W, 'watch.mjs'));

test('watcher options: Linux defaults, systemd StateDirectory, the dead-man file can be turned off', () => {
  const o = watch.optionsFromEnv({});
  assert.equal(o.homeDir, '/var/lib/agent-gateway/agent-home');
  assert.equal(o.runsDir, '/var/lib/agent-gateway/agent-home/runs');
  assert.equal(o.stateDir, '/var/lib/agent-watch');
  assert.equal(o.topicFile, '/etc/agent-core/ntfy-topic');
  assert.equal(o.deadmanFile, '/etc/agent-core/hc-gateway-up');
  assert.equal(o.deadmanIntervalMs, 300000);
  assert.equal(watch.optionsFromEnv({ STATE_DIRECTORY: '/var/lib/x' }).stateDir, '/var/lib/x');
  assert.equal(watch.optionsFromEnv({ WATCH_DEADMAN_FILE: '' }).deadmanFile, undefined);
});

test('watcher templates are a whitelist: ids are checked, anything else is replaced', () => {
  assert.equal(watch.render('merged', { run: 'r-1', pr: 7, key: 'abcdef0123' }), 'MERGED run=r-1 pr=7 key=abcdef01');
  assert.match(watch.render('block', { run: 'bad id;rm', task: 't', n: 2, key: 'abcdef0123' }), /^BLOCK run=invalid-[0-9a-f]{8} /);
  assert.equal(watch.render('nope', {}), 'TEMPLATE_ERROR');
  assert.equal(watch.render('revfail', { run: 'r', task: 't', reason: 'http_400 secret', key: 'abcdef0123' }), 'REVIEW_FAILED run=r task=t reason=other key=abcdef01');
});

test('watcher reads review and merge logs into events', () => {
  const m = new Map();
  const rv = watch.eventsFromFile('r1.reviews.jsonl', `${JSON.stringify({ branch: 'task/t1', verdict: 'block', reasons: ['a', 'b'] })}\n${JSON.stringify({ error: 'cap_reached' })}\n`, 0, 1000, m);
  assert.deepEqual(rv.ev.map((e) => e.type), ['block', 'revfail']);
  assert.equal(rv.ev[0].task, 't1');
  const mg = watch.eventsFromFile('r1.merges.jsonl', `${JSON.stringify({ kind: 'merge_attempt', ts: new Date(0).toISOString(), pr: 9 })}\n${JSON.stringify({ kind: 'merge_result', merged: true })}\n{"partial`, 0, 1000, m);
  assert.deepEqual(mg.ev.map((e) => [e.type, e.pr]), [['merged', 9]]);
});

function deadPid() {
  const r = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
  return Number(r.stdout.trim());
}

test('watcher cycle: STARTED once, dead-man ping only while the gateway is up and at most once per interval, GATEWAY_DOWN after two misses', async () => {
  const hits = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { hits.push(`${req.method} ${req.url} ${b}`); res.end('ok'); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const d = join(tmp, 'watch1'); mkdirSync(join(d, 'home', 'runs'), { recursive: true });
    writeFileSync(join(d, 'topic'), `${base}/topic\n`); writeFileSync(join(d, 'hc'), `${base}/hc\n`);
    writeFileSync(join(d, 'home', 'gateway.pid'), `${process.pid}\n`);
    let t = Date.UTC(2026, 11, 20, 3, 0, 0);
    const o = { runsDir: join(d, 'home', 'runs'), homeDir: join(d, 'home'), stateDir: join(d, 'state'), topicFile: join(d, 'topic'), deadmanFile: join(d, 'hc'),
      deadmanIntervalMs: 300000, allowHttpLocal: true, now: () => t, aliveHourUtc: 8 };
    await watch.runCycle(o);
    assert.deepEqual(hits.map((h) => h.split(' ').slice(0, 2).join(' ')), ['GET /hc', 'POST /topic']);
    assert.match(hits[1], /STARTED baselined=0/);
    hits.length = 0; t += 60000; await watch.runCycle(o);
    assert.deepEqual(hits, [], 'no second ping inside the interval');
    t += 300000; await watch.runCycle(o);
    assert.deepEqual(hits.map((h) => h.split(' ')[1]), ['/hc']);
    hits.length = 0; writeFileSync(join(d, 'home', 'gateway.pid'), `${deadPid()}\n`);
    t += 300000; await watch.runCycle(o);
    assert.deepEqual(hits, [], 'one miss: no ping, no alert yet');
    t += 30000; await watch.runCycle(o);
    assert.equal(hits.length, 1); assert.match(hits[0], /^POST \/topic GATEWAY_DOWN last_pid=/);
  } finally { srv.close(); }
});

test('watcher main refuses a second live watcher but not a stale lock left by a reboot', async () => {
  const d = join(tmp, 'watch2'); mkdirSync(d);
  writeFileSync(join(d, 'lock'), String(process.pid)); // a live pid that is not a watcher (this test runner)
  const env = { ...process.env, WATCH_STATE_DIR: d, WATCH_HOME: join(d, 'nohome'), WATCH_TOPIC_FILE: join(d, 'nope'), WATCH_DEADMAN_FILE: '' };
  const r = spawnSync(process.execPath, [join(W, 'watch.mjs'), '--once'], { encoding: 'utf8', env, timeout: 20000 });
  if (process.platform === 'linux') {
    assert.doesNotMatch(r.stderr, /another watcher is running/);
    assert.match(r.stdout, /cycle sent=0 failed=/);
  }
  const live = spawn(process.execPath, [join(W, 'watch.mjs')], { env: { ...env, WATCH_INTERVAL_MS: '60000' } });
  try {
    await new Promise((res) => setTimeout(res, 800));
    const r2 = spawnSync(process.execPath, [join(W, 'watch.mjs'), '--once'], { encoding: 'utf8', env, timeout: 20000 });
    assert.equal(r2.status, 2); assert.match(r2.stderr, /another watcher is running/);
  } finally { live.kill('SIGTERM'); await new Promise((res) => live.once('exit', res)); }
});

test('the watcher runs its loop when started through a symlinked install tree, as the unit does (/opt/agent-core-current)', () => {
  const d = join(tmp, 'watch3'); mkdirSync(join(d, 'tree', 'deploy', 'watch'), { recursive: true });
  cpSync(join(W, 'watch.mjs'), join(d, 'tree', 'deploy', 'watch', 'watch.mjs'));
  symlinkSync(join(d, 'tree'), join(d, 'current'));
  const env = { ...process.env, WATCH_STATE_DIR: join(d, 'state'), WATCH_HOME: join(d, 'nohome'), WATCH_TOPIC_FILE: join(d, 'nope'), WATCH_DEADMAN_FILE: '' };
  const r = spawnSync(process.execPath, [join(d, 'current', 'deploy', 'watch', 'watch.mjs'), '--once'], { encoding: 'utf8', env, timeout: 20000 });
  assert.match(r.stdout, /^cycle sent=0 failed=\d+$/m, 'main() ran: one cycle line');
  assert.ok(existsSync(join(d, 'state')), 'main() made its state folder');
});
