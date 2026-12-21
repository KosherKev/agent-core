// sni-proxy.mjs: the gateway's egress allowlist (specs/egress-allowlist-spec.md). Zero dependencies, Node 22, ASCII only.
// The firewall redirects every new tcp 443 connection of the gateway uid here. For each one: read the TLS ClientHello, take the
// host name from its SNI field, refuse unless the name is on the root-owned list, resolve the name here (never the address the
// client dialled), refuse if any answer is a loopback, private or otherwise non-public address, then splice bytes both ways.
// Nothing is decrypted. One journal line per connection: "allow <host> <up> <down>" or "deny <reason> <host|none>". No payloads.
//
//   node sni-proxy.mjs                                  run (PROXY_ALLOW_FILE, PROXY_LISTEN_HOST, PROXY_LISTEN_PORT)
//   node sni-proxy.mjs --check-list <list>              exit 0 if the list is valid (prints the host count), else 2
//   node sni-proxy.mjs --check-config <config> <list>   exit 0 if every host the gateway config names is on the list; else
//                                                       print "missing <host>" lines and exit 1 (exit 2 on an unreadable file)
import net from 'node:net';
import dns from 'node:dns';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MAX_HELLO_BYTES = 16384;
export const HELLO_TIMEOUT_MS = 5000;
export const CONNECT_TIMEOUT_MS = 10000;
export const MAX_CONNECTIONS = 64;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** The list: "allow 443 <host>" per line, # comments. v1 allows port 443 only and exact names (no wildcards). Throws on any bad line. */
export function parseAllowList(text) {
  const hosts = new Set(); let n = 0;
  for (const raw of String(text).split('\n')) {
    n += 1; const line = raw.replace(/#.*/, '').trim(); if (!line) continue;
    const w = line.split(/\s+/);
    if (w.length !== 3 || w[0] !== 'allow') throw new Error(`list line ${n}: use "allow 443 <host>"`);
    if (w[1] !== '443') throw new Error(`list line ${n}: only port 443 is allowed`);
    const h = w[2].toLowerCase();
    if (!HOST.test(h)) throw new Error(`list line ${n}: not a plain host name`);
    hosts.add(h);
  }
  if (hosts.size === 0) throw new Error('the list is empty');
  return hosts;
}

/**
 * Find the SNI host name in the first bytes of a TLS connection. Returns { need: true } while more bytes are needed,
 * { name } on success, or { error } (not_tls, bad_hello, no_sni, too_big). The handshake may span several records.
 */
export function parseClientHello(buf) {
  const hs = []; let off = 0; let total = 0; let want = null;
  for (;;) {
    if (buf.length < off + 5) return { need: true };
    if (buf[off] !== 0x16) return { error: off === 0 ? 'not_tls' : 'bad_hello' };
    if (buf[off + 1] !== 0x03) return { error: 'not_tls' };
    const len = buf.readUInt16BE(off + 3);
    if (len === 0 || len > 16384 + 2048) return { error: 'bad_hello' };
    if (buf.length < off + 5 + len) return off + 5 + len > MAX_HELLO_BYTES ? { error: 'too_big' } : { need: true };
    hs.push(buf.subarray(off + 5, off + 5 + len)); total += len; off += 5 + len;
    const h = Buffer.concat(hs, total);
    if (want === null && h.length >= 4) {
      if (h[0] !== 0x01) return { error: 'bad_hello' };
      want = 4 + h.readUIntBE(1, 3);
      if (want > MAX_HELLO_BYTES) return { error: 'too_big' };
    }
    if (want !== null && h.length >= want) return sniFromHello(h.subarray(0, want));
    if (off >= MAX_HELLO_BYTES) return { error: 'too_big' };
  }
}

function sniFromHello(h) {
  try {
    let p = 4 + 2 + 32; // type + length, client_version, random
    p += 1 + h[p]; // session id
    p += 2 + h.readUInt16BE(p); // cipher suites
    p += 1 + h[p]; // compression methods
    if (p === h.length) return { error: 'no_sni' };
    const extEnd = p + 2 + h.readUInt16BE(p); p += 2;
    if (extEnd > h.length) return { error: 'bad_hello' };
    let name = null;
    while (p + 4 <= extEnd) {
      const type = h.readUInt16BE(p); const len = h.readUInt16BE(p + 2); p += 4;
      if (p + len > extEnd) return { error: 'bad_hello' };
      if (type === 0) {
        if (name !== null) return { error: 'bad_hello' }; // two SNI extensions
        let q = p; const listEnd = q + 2 + h.readUInt16BE(q); q += 2;
        if (listEnd > p + len) return { error: 'bad_hello' };
        const names = [];
        while (q + 3 <= listEnd) {
          const t = h[q]; const l = h.readUInt16BE(q + 1); q += 3;
          if (q + l > listEnd) return { error: 'bad_hello' };
          if (t === 0) names.push(h.subarray(q, q + l).toString('latin1'));
          q += l;
        }
        if (names.length !== 1) return { error: names.length ? 'bad_hello' : 'no_sni' };
        name = names[0];
      }
      p += len;
    }
    if (name === null) return { error: 'no_sni' };
    const n = name.toLowerCase().replace(/\.$/, '');
    return HOST.test(n) ? { name: n } : { error: 'bad_name' };
  } catch { return { error: 'bad_hello' }; }
}

/** Addresses the proxy never connects to: loopback, private, link-local, carrier-grade NAT, documentation, benchmark, multicast, reserved. */
const BLOCK = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) BLOCK.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) BLOCK.addSubnet(a, p, 'ipv6');
export function isBlockedAddress(addr) {
  const t = net.isIP(addr);
  if (t === 4) return BLOCK.check(addr, 'ipv4');
  if (t !== 6) return true;
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  if (m) return BLOCK.check(m[1], 'ipv4');
  if (/^::ffff:/i.test(addr)) return true;
  return BLOCK.check(addr, 'ipv6');
}

/**
 * The proxy server. `allow` is the Set from parseAllowList. Injectable for tests: `lookup(name) -> Promise<[{address, family}]>`,
 * `blocked(addr)`, `upstreamPort` (443), `log(line)`, timeouts.
 */
export function createProxy({ allow, lookup = (n) => dns.promises.lookup(n, { all: true, verbatim: true }), blocked = isBlockedAddress, upstreamPort = 443, log = (l) => console.log(l), helloTimeoutMs = HELLO_TIMEOUT_MS, connectTimeoutMs = CONNECT_TIMEOUT_MS, maxConnections = MAX_CONNECTIONS } = {}) {
  const server = net.createServer((client) => {
    let buf = Buffer.alloc(0); let done = false; let forwarding = false; let host = null;
    const deny = (reason, host) => { if (done) return; done = true; log(`deny ${reason} ${host ?? 'none'}`); client.destroy(); };
    const timer = setTimeout(() => deny('hello_timeout'), helloTimeoutMs);
    // A client that leaves after its name was allowed but before the splice (during the lookup or the upstream dial) gets one
    // "deny client_gone <host>" line, so every "open" line is followed by exactly one allow or deny line.
    const gone = () => { if (!done && forwarding) { done = true; log(`deny client_gone ${host}`); } };
    client.on('error', () => { clearTimeout(timer); gone(); done = true; client.destroy(); });
    client.on('close', () => { clearTimeout(timer); gone(); if (!done && buf && !forwarding) { done = true; log('deny client_closed none'); } });
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_HELLO_BYTES + 5) { clearTimeout(timer); deny('too_big'); return; }
      const r = parseClientHello(buf);
      if (r.need) return;
      clearTimeout(timer); client.off('data', onData); client.pause();
      if (r.error) { deny(r.error); return; }
      if (!allow.has(r.name)) { deny('not_allowed', r.name); return; }
      host = r.name; forwarding = true; log(`open ${r.name}`); forward(r.name);
    };
    client.on('data', onData);
    async function forward(name) {
      let answers;
      try { answers = await lookup(name); } catch { deny('resolve_failed', name); return; }
      if (!Array.isArray(answers) || answers.length === 0) { deny('resolve_failed', name); return; }
      if (answers.some((a) => blocked(a.address))) { deny('private_address', name); return; }
      if (done || client.destroyed) return;
      let up = 0; let down = 0;
      const upstream = net.connect({ host: answers[0].address, port: upstreamPort });
      const ct = setTimeout(() => { upstream.destroy(); deny('connect_timeout', name); }, connectTimeoutMs);
      upstream.on('error', () => { clearTimeout(ct); if (!done) deny('connect_failed', name); upstream.destroy(); client.destroy(); });
      upstream.once('connect', () => {
        clearTimeout(ct);
        if (done || client.destroyed) { upstream.destroy(); return; }
        done = true;
        upstream.write(buf); up += buf.length; buf = null;
        client.on('data', (c) => { up += c.length; if (!upstream.write(c)) client.pause(); });
        upstream.on('drain', () => client.resume());
        upstream.on('data', (c) => { down += c.length; if (!client.write(c)) upstream.pause(); });
        client.on('drain', () => upstream.resume());
        let closed = false;
        const close = () => { if (closed) return; closed = true; log(`allow ${name} ${up} ${down}`); client.destroy(); upstream.destroy(); };
        client.on('end', () => upstream.end()); upstream.on('end', () => client.end());
        client.on('close', close); upstream.on('close', close);
        client.resume();
      });
    }
  });
  server.maxConnections = maxConnections;
  return server;
}

/** The hosts a gateway config.json names: every provider base_url, github.api_base and an https github.remote_base (defaults as in src/gateway/config.js). */
export function configHosts(cfg) {
  const hosts = new Set();
  const add = (u) => { try { const x = new URL(u); if (x.protocol === 'https:') hosts.add(x.hostname.toLowerCase()); } catch { /* not a URL: a local path */ } };
  for (const p of Object.values(cfg?.providers ?? {})) add(p?.base_url);
  add(cfg?.github?.api_base ?? 'https://api.github.com');
  add(cfg?.github?.remote_base ?? 'https://github.com/');
  return hosts;
}

function checkConfig(configPath, listPath) {
  let cfg; let allow;
  try { cfg = JSON.parse(readFileSync(configPath, 'utf8')); } catch { console.log('unreadable config'); return 2; }
  try { allow = parseAllowList(readFileSync(listPath, 'utf8')); } catch (e) { console.log(`unreadable list: ${String(e.message).slice(0, 80)}`); return 2; }
  const missing = [...configHosts(cfg)].filter((h) => !allow.has(h)).sort();
  for (const h of missing) console.log(`missing ${HOST.test(h) ? h : 'invalid-host'}`);
  return missing.length ? 1 : 0;
}

function main(argv) {
  if (argv[0] === '--check-config') process.exit(checkConfig(argv[1], argv[2]));
  if (argv[0] === '--check-list') {
    try { const a = parseAllowList(readFileSync(argv[1], 'utf8')); console.log(`list ok: ${a.size} hosts`); process.exit(0); }
    catch (e) { console.log(`list refused: ${String(e.message).slice(0, 120)}`); process.exit(2); }
  }
  let allow;
  try { allow = parseAllowList(readFileSync(process.env.PROXY_ALLOW_FILE ?? '/etc/agent-core/egress-allow.conf', 'utf8')); }
  catch (e) { console.error(`sni-proxy: refusing to start: ${String(e.message).slice(0, 120)}`); process.exit(2); }
  const host = process.env.PROXY_LISTEN_HOST ?? '127.0.0.1'; const port = Number(process.env.PROXY_LISTEN_PORT ?? 8443);
  const server = createProxy({ allow });
  server.on('error', (e) => { console.error(`sni-proxy: ${e.code ?? 'error'}`); process.exit(1); });
  server.listen(port, host, () => console.log(`sni-proxy: listening on ${host}:${port}, ${allow.size} hosts: ${[...allow].sort().join(' ')}`));
  const bye = () => server.close(() => process.exit(0));
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
}

// compare real paths: the unit runs this through the /opt/agent-core-current symlink (the watcher bug of VM proof V4)
const isMain = () => { try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } };
if (process.argv[1] && isMain()) main(process.argv.slice(2));
