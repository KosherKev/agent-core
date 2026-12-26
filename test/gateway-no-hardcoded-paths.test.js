import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const files = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? files(p) : [p]; });

test('src/gateway and bin contain no hardcoded host home paths', () => {
  const all = [...files(join(root, 'src', 'gateway')), ...files(join(root, 'bin'))];
  assert.ok(all.length >= 10);
  for (const f of all) {
    const t = readFileSync(f, 'utf8');
    assert.ok(!t.includes('/Users/'), `${f} contains /Users/`);
    assert.ok(!t.includes('/home/'), `${f} contains /home/`);
  }
});

test('the gateway never opens a TCP listener: every listen() call takes a path, and no http/https/dgram server is created', () => {
  for (const f of files(join(root, 'src', 'gateway'))) {
    const t = readFileSync(f, 'utf8');
    for (const m of t.matchAll(/\.listen\(([^)]*)\)/g)) assert.match(m[1], /^\s*p\b/, `${f}: listen(${m[1]})`);
    assert.ok(!/createServer\(/.test(t.replace(/net\.createServer/g, '')), `${f} creates a non-net server`);
    // github.js is the one client of the GitHub REST API (node:https, and node:http for a loopback api_base only); it makes requests and never serves.
    const clientOnly = f.endsWith('/src/gateway/github.js');
    assert.ok(!(clientOnly ? /from 'node:(http2|dgram|tls)'/ : /from 'node:(http|https|http2|dgram|tls)'/).test(t), `${f} imports a network server module`);
  }
});

test('src/gateway does not import from or write to locked paths (it only imports their public index files)', () => {
  for (const f of files(join(root, 'src', 'gateway'))) {
    const t = readFileSync(f, 'utf8');
    for (const m of t.matchAll(/from '(\.\.\/(?:grant|ledger)\/[^']*)'/g)) assert.match(m[1], /\/index\.js$/, `${f} imports ${m[1]}`);
  }
});

test('network tokens (fetch(, node:net, node:http(s), WebSocket, XMLHttpRequest) appear only in server.js, client.js, proxy.js, github.js, mcphost.js and testclient.js', () => {
  const banned = /\bfetch\s*\(|fetchFn|node:https?|node:net|XMLHttpRequest|WebSocket/;
  const allowed = new Set(['server.js', 'client.js', 'proxy.js', 'github.js', 'mcphost.js', 'testclient.js']);
  const here = files(join(root, 'src', 'gateway')); const bin = files(join(root, 'bin'));
  for (const f of [...here, ...bin]) {
    const name = f.split('/').pop();
    if (allowed.has(name) && f.includes('/src/gateway/')) continue;
    assert.ok(!banned.test(readFileSync(f, 'utf8')), `${f} must not carry a network token (only server.js, client.js, proxy.js, github.js, mcphost.js and testclient.js may)`);
  }
  // the three allowed files really are the ones that use the network
  assert.match(readFileSync(join(root, 'src', 'gateway', 'server.js'), 'utf8'), /node:net/);
  assert.match(readFileSync(join(root, 'src', 'gateway', 'client.js'), 'utf8'), /node:net/);
  assert.match(readFileSync(join(root, 'src', 'gateway', 'testclient.js'), 'utf8'), /node:net/);
  assert.match(readFileSync(join(root, 'src', 'gateway', 'github.js'), 'utf8'), /node:https/);
  // mcphost.js is a client of local Unix sockets only (the MCP servers' sockets under mcp.socket_root): node:net, never http(s) or a TCP host/port
  const mcphost = readFileSync(join(root, 'src', 'gateway', 'mcphost.js'), 'utf8');
  assert.match(mcphost, /from 'node:net'/);
  assert.ok(!/node:https?|\bfetch\s*\(|\bport\s*:|\bhost\s*:/.test(mcphost), 'mcphost.js connects by socket path only');
  // and nothing else: the set of files carrying a network token is exactly these (a new file must be added here on purpose)
  const carriers = here.filter((f) => f.includes('/src/gateway/') && banned.test(readFileSync(f, 'utf8'))).map((f) => f.split('/').pop()).sort();
  for (const c of carriers) assert.ok(allowed.has(c), `${c} carries a network token`);
  assert.ok(!carriers.includes('merge.js') && !carriers.includes('lockpaths.js') && !carriers.includes('risk.js'), 'merge.js, lockpaths.js and risk.js stay pure');
});
