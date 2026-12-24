import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, readdirSync, lstatSync, rmSync, truncateSync, accessSync, constants, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { createServer, runStdio, checkRoot, walk, TOOLS, ERR, LIMITS, PROTOCOLS } from '../mcp-servers/docs-search/server.mjs';
import { definitionHash } from '../src/capability-v2.js';
import * as guard from '../.github/scripts/locked-paths.mjs';

// The first connector's own server (first-connector spec 2.2): read-only content search over one docs folder.
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(repo, 'mcp-servers', 'docs-search');
const SERVER = join(dir, 'server.mjs');
const SRC = readFileSync(SERVER, 'utf8');

// A temp prefix stands in for /opt/agent-docs/ (realpath: the server refuses a root with a symlink in it).
const base = realpathSync(mkdtempSync(join(tmpdir(), 'docs-search-')));
const PREFIX = `${base}/`;
let n = 0;
const corpus = (files = {}) => {
  const root = join(base, `c${n++}`);
  mkdirSync(root);
  for (const [p, body] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), body); }
  return root;
};
const start = (root) => {
  const s = createServer({ root, prefix: PREFIX });
  assert.ok(s, 'server starts');
  const init = s.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  return s;
};
let id = 1;
const call = (s, name, args) => s.handle({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } }).result;
const okBody = (r) => { assert.notEqual(r.isError, true, r.content?.[0]?.text); return JSON.parse(r.content[0].text); };
const errText = (r) => { assert.equal(r.isError, true); return r.content[0].text; };
const bytes = (r) => Buffer.byteLength(JSON.stringify(r), 'utf8');

test.after(() => rmSync(base, { recursive: true, force: true }));

// ---- code rules (spec 2.2: each enforced by a test) ----

test('source: imports only node:fs, node:path and node:process', () => {
  const specs = [...SRC.matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.deepEqual([...new Set(specs)].sort(), ['node:fs', 'node:path', 'node:process']);
  assert.doesNotMatch(SRC, /\bimport\s*\(/, 'no dynamic import');
  assert.doesNotMatch(SRC, /\brequire\b/, 'no require');
  assert.doesNotMatch(SRC, /^\s*import\s+['"]/m, 'no bare side-effect import');
});

test('source: none of the banned words (other programs, sockets, workers, eval)', () => {
  for (const re of [/child_process/, /\bnet\b/, /\bhttps?\b/, /\bdgram\b/, /worker_threads/, /\bvm\b/, /\beval\b/, /new\s+Function/, /\bFunction\s*\(/, /process\.binding/, /process\.dlopen/, /process\.env/, /\bspawn\b/, /\bexec(File|Sync)?\s*\(/, /\bfetch\s*\(/, /\bWebSocket\b/]) {
    assert.doesNotMatch(SRC, re, `banned: ${re}`);
  }
});

test('source: no write of any kind (files, dirs, links, modes, temp files)', () => {
  for (const re of [/write(File|Sync|v)\b/, /\bappendFile/, /createWriteStream/, /\bmkdir/, /\bmkdtemp/, /\brmdir/, /\brm(Sync)?\s*\(/, /\bunlink/, /\brename/, /\bsymlink(Sync)?\s*\(/, /\blink(Sync)?\s*\(/, /\bchmod/, /\bchown/, /\bcopyFile/, /\bcp(Sync)?\s*\(/, /\btruncate(Sync)?\s*\(/, /\bftruncate/, /\butimes/, /\bopen(Sync)?\s*\(/, /\bfutimes/, /\bfsync/]) {
    assert.doesNotMatch(SRC, re, `write call: ${re}`);
  }
  const fsNames = /import\s*\{([^}]*)\}\s*from\s*'node:fs'/.exec(SRC)[1].split(',').map((x) => x.trim()).filter(Boolean).sort();
  assert.deepEqual(fsNames, ['lstatSync', 'readFileSync', 'readdirSync', 'realpathSync']);
});

test('package.json and package-lock.json: no dependencies at all', () => {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'scripts']) assert.equal(pkg[k], undefined, k);
  const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
  assert.equal(lock.lockfileVersion, 3);
  assert.deepEqual(Object.keys(lock.packages), ['']);
  assert.deepEqual(readdirSync(dir).sort(), ['package-lock.json', 'package.json', 'server.mjs']);
});

test('the server folder and these tests are locked paths, in the lock list and CODEOWNERS', () => {
  const locked = guard.parseLocked(readFileSync(join(repo, '.github', 'locked-paths.txt'), 'utf8'));
  for (const p of ['mcp-servers/docs-search/server.mjs', 'mcp-servers/docs-search/package-lock.json', 'test/docs-search.test.js', 'test/mcp-deploy.test.js']) assert.equal(guard.isLocked(p, locked), true, p);
  // N5: a new server folder is not locked (an agent may write it; it is tier high, so only a human merges it); its pin PR locks it
  assert.equal(guard.isLocked('mcp-servers/other/x.js', locked), false);
  const owners = readFileSync(join(repo, '.github', 'CODEOWNERS'), 'utf8');
  for (const p of ['/mcp-servers/docs-search/ @KosherKev', '/test/docs-search.test.js @KosherKev', '/test/mcp-deploy.test.js @KosherKev']) assert.ok(owners.split('\n').includes(p), p);
});

test('config/capability-scopes.json holds docs:read:corpus', () => {
  const doc = JSON.parse(readFileSync(join(repo, 'config', 'capability-scopes.json'), 'utf8'));
  assert.ok(doc.scopes.includes('docs:read:corpus'));
});

// ---- the root ----

test('checkRoot: only a real directory under the prefix, with no symlink anywhere in its path', () => {
  const root = corpus({ 'a.md': 'x\n' });
  assert.equal(checkRoot(root, PREFIX), true);
  assert.equal(checkRoot(`${root}/`, PREFIX), true);
  mkdirSync(join(root, 'sub'));
  symlinkSync(root, join(base, `link${n}`));
  writeFileSync(join(base, 'plainfile'), 'x');
  for (const bad of ['', 'relative/x', PREFIX, base, '/etc', `${root}/../${base.split('/').pop()}`, `${root}/./sub`, join(base, `link${n}`), join(base, `link${n}`, 'sub'), join(base, 'plainfile'), join(base, 'missing'), `${root} x`, `${root}"`, `${root}%`, 7, null]) {
    assert.equal(checkRoot(bad, PREFIX), false, String(bad));
  }
  assert.equal(checkRoot(root), false, 'the default prefix is /opt/agent-docs/, which this temp root is not under');
  assert.equal(createServer({ root: '/etc' }), null);
});

test('as a program: refuses to start without exactly one acceptable root, with a fixed line and exit 2', () => {
  for (const argv of [[], ['/etc'], ['relative'], ['/opt/agent-docs/'], ['/opt/agent-docs/../etc'], ['/opt/agent-docs/missing-dir-x'], ['/opt/agent-docs/a', '/opt/agent-docs/b']]) {
    const r = spawnSync(process.execPath, [SERVER, ...argv], { input: '', encoding: 'utf8', env: {}, timeout: 10000 });
    assert.equal(r.status, 2, JSON.stringify(argv));
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'docs-search: usage: server.mjs <root>, where <root> is a real directory under /opt/agent-docs/; refusing to start\n');
  }
});

// ---- protocol ----

test('initialize echoes a supported protocol version and refuses any other', () => {
  const root = corpus({ 'a.md': 'x\n' });
  for (const v of PROTOCOLS) {
    const s = createServer({ root, prefix: PREFIX });
    const r = s.handle({ jsonrpc: '2.0', id: 'i', method: 'initialize', params: { protocolVersion: v } });
    assert.deepEqual(r, { jsonrpc: '2.0', id: 'i', result: { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'docs-search', version: '1.0.0' } } });
  }
  const s = createServer({ root, prefix: PREFIX });
  for (const v of ['2024-11-05', '2099-01-01', '', undefined, 5]) {
    assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: v } }), { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Unsupported protocol version' } });
  }
});

test('tools are served only after initialize; ping, notifications and unknown methods', () => {
  const s = createServer({ root: corpus({ 'a.md': 'x\n' }), prefix: PREFIX });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).error, { code: -32600, message: 'Not initialized' });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_docs', arguments: {} } }).error, { code: -32600, message: 'Not initialized' });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 3, method: 'ping' }), { jsonrpc: '2.0', id: 3, result: {} });
  assert.equal(s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(s.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }), null);
  for (const m of ['resources/list', 'prompts/list', 'sampling/createMessage', 'roots/list', 'completion/complete', 'logging/setLevel', 'tools/listx']) {
    assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 9, method: m }), { jsonrpc: '2.0', id: 9, error: { code: -32601, message: 'Method not found' } }, m);
  }
});

test('malformed requests get fixed JSON-RPC errors', () => {
  const s = start(corpus({ 'a.md': 'x\n' }));
  const bad = (m) => s.handle(m).error;
  assert.deepEqual(bad({ jsonrpc: '1.0', id: 1, method: 'ping' }), { code: -32600, message: 'Invalid request' });
  assert.deepEqual(bad([{ jsonrpc: '2.0', id: 1, method: 'ping' }]), { code: -32600, message: 'Invalid request' });
  assert.deepEqual(bad({ jsonrpc: '2.0', id: 1 }), { code: -32600, message: 'Invalid request' });
  assert.deepEqual(bad({ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' }), { code: -32600, message: 'Invalid request' });
  assert.deepEqual(bad({ jsonrpc: '2.0', id: 1, method: 'ping', params: [1] }), { code: -32602, message: 'Invalid params' });
  assert.deepEqual(bad({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope' } }), { code: -32602, message: 'Unknown tool' });
  assert.deepEqual(bad({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'toString' } }), { code: -32602, message: 'Unknown tool' });
  assert.equal(s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_docs', arguments: [1] } }).result.content[0].text, ERR.args);
});

test('tools/list: exactly the three fixed tools, the same definition hashes on every start', () => {
  const root = corpus({ 'a.md': 'x\n' });
  const list = () => start(root).handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).result;
  const a = list(); const b = list();
  assert.deepEqual(a.tools.map((t) => t.name), ['search_docs', 'read_doc', 'list_docs']);
  assert.equal(a.nextCursor, undefined);
  assert.deepEqual(a.tools.map(definitionHash), b.tools.map(definitionHash));
  assert.deepEqual(JSON.parse(JSON.stringify(a.tools)), JSON.parse(JSON.stringify(TOOLS)));
  for (const t of a.tools) {
    assert.deepEqual(Object.keys(t).sort(), ['annotations', 'description', 'inputSchema', 'name']);
    assert.deepEqual(t.annotations, { readOnlyHint: true, openWorldHint: false });
    assert.equal(t.inputSchema.additionalProperties, false);
  }
});

test('the input schemas refuse at the gateway what the server refuses (same Ajv set-up as call_capability)', () => {
  const ajv = new Ajv2020({ strict: false, logger: false, validateSchema: false, addUsedSchema: false, allErrors: false });
  const v = Object.fromEntries(TOOLS.map((t) => [t.name, ajv.compile(t.inputSchema)]));
  const yes = [['search_docs', { query: 'ab' }], ['search_docs', { query: 'x'.repeat(200), max_results: 50 }], ['read_doc', { path: 'fs.md' }], ['read_doc', { path: 'a/b-c_d.e.md', start_line: 1, max_lines: 400 }], ['list_docs', {}], ['list_docs', { prefix: '' }], ['list_docs', { prefix: 'a/b' }]];
  const no = [['search_docs', {}], ['search_docs', { query: 'a' }], ['search_docs', { query: 'x'.repeat(201) }], ['search_docs', { query: 'ab', max_results: 0 }], ['search_docs', { query: 'ab', max_results: 51 }], ['search_docs', { query: 'ab', max_results: 1.5 }], ['search_docs', { query: 'ab', extra: 1 }],
    ['read_doc', { path: '../../etc/passwd' }], ['read_doc', { path: '/etc/x.md' }], ['read_doc', { path: 'a/../b.md' }], ['read_doc', { path: 'a//b.md' }], ['read_doc', { path: 'x.txt' }], ['read_doc', { path: 'a b.md' }], ['read_doc', { path: '.md' }], ['read_doc', { path: 'fs.md', max_lines: 401 }], ['read_doc', { path: 'fs.md', max_lines: 0 }], ['read_doc', { path: 'fs.md', start_line: 0 }], ['read_doc', { path: 'fs.md', x: 1 }],
    ['list_docs', { prefix: '/' }], ['list_docs', { prefix: '..' }], ['list_docs', { prefix: 'x'.repeat(101) }], ['list_docs', { prefix: 'a b' }], ['list_docs', { other: 1 }]];
  const s = start(corpus({ 'fs.md': 'x\n', 'a/b-c_d.e.md': 'y\n' }));
  for (const [t, a] of yes) { assert.equal(v[t](a), true, `${t} ${JSON.stringify(a)}`); assert.notEqual(call(s, t, a).isError, true, `${t} ${JSON.stringify(a)}`); }
  for (const [t, a] of no) {
    assert.equal(v[t](a), false, `schema ${t} ${JSON.stringify(a)}`);
    assert.equal(call(s, t, a).isError, true, `server ${t} ${JSON.stringify(a)}`);
  }
});

// ---- search_docs ----

test('search_docs: literal, not case-sensitive, every word on the same line', () => {
  const s = start(corpus({ 'b.md': 'Use fs.createReadStream() here\nread stream\nSTREAM READ two\n(a+b)* regex.\n', 'a.md': 'nothing\ncreate a read stream\n' }));
  let b = okBody(call(s, 'search_docs', { query: 'CREATEREADSTREAM' }));
  assert.deepEqual(b, { matches: [{ path: 'b.md', line: 1, text: 'Use fs.createReadStream() here' }], total_matches: 1, files_matched: 1, truncated: false });
  b = okBody(call(s, 'search_docs', { query: '  read   stream ' }));
  assert.deepEqual(b.matches.map((m) => `${m.path}:${m.line}`), ['a.md:2', 'b.md:1', 'b.md:2', 'b.md:3'], 'words match inside longer words too');
  assert.equal(b.files_matched, 2);
  b = okBody(call(s, 'search_docs', { query: '(a+b)*' }));
  assert.deepEqual(b.matches.map((m) => m.line), [4], 'regex characters are plain text');
  b = okBody(call(s, 'search_docs', { query: 'zzzz' }));
  assert.deepEqual(b, { matches: [], total_matches: 0, files_matched: 0, truncated: false });
});

test('search_docs: 1 to 8 words; max_results default 20, at most 50', () => {
  const s = start(corpus({ 'a.md': `${'alpha beta\n'.repeat(60)}` }));
  assert.equal(errText(call(s, 'search_docs', { query: '   ' })), ERR.words);
  assert.equal(errText(call(s, 'search_docs', { query: 'a b c d e f g h i' })), ERR.words);
  assert.equal(okBody(call(s, 'search_docs', { query: 'a b c d e f g h' })).total_matches, 0);
  let b = okBody(call(s, 'search_docs', { query: 'alpha' }));
  assert.equal(b.matches.length, 20); assert.equal(b.total_matches, 60); assert.equal(b.truncated, true);
  b = okBody(call(s, 'search_docs', { query: 'alpha', max_results: 50 }));
  assert.equal(b.matches.length, 50);
  b = okBody(call(s, 'search_docs', { query: 'beta', max_results: 1 }));
  assert.equal(b.matches.length, 1);
});

test('search_docs: text is 300 chars around the first word', () => {
  const line = `${'x'.repeat(700)}NEEDLE${'y'.repeat(700)}`;
  const s = start(corpus({ 'a.md': `${line}\nshort needle line\n` }));
  const b = okBody(call(s, 'search_docs', { query: 'needle' }));
  assert.equal(b.matches[0].text.length, 300);
  assert.equal(b.matches[0].text, line.slice(600, 900));
  assert.equal(b.matches[1].text, 'short needle line');
});

test('search_docs: counting stops at 10,000 matches', () => {
  const s = start(corpus({ 'a.md': 'hit\n'.repeat(12000), 'b.md': 'hit\n' }));
  const b = okBody(call(s, 'search_docs', { query: 'hit' }));
  assert.equal(b.total_matches, 10000); assert.equal(b.files_matched, 1); assert.equal(b.truncated, true);
});

test('search_docs: the reply stays under 60,000 bytes, dropping matches from the end', () => {
  const s = start(corpus({ 'a.md': `${`q ${'"\\'.repeat(200)}\n`.repeat(60)}` }));
  const r = call(s, 'search_docs', { query: 'q "', max_results: 50 });
  assert.ok(bytes(r) <= LIMITS.reply, `${bytes(r)}`);
  const b = okBody(r);
  assert.ok(b.matches.length > 0 && b.matches.length < 50, `${b.matches.length}`);
  assert.equal(b.truncated, true); assert.equal(b.total_matches, 60);
});

// ---- read_doc ----

test('read_doc: numbered lines, start_line and max_lines, default 200', () => {
  const body = Array.from({ length: 450 }, (_, i) => `line ${i + 1}`).join('\n');
  const s = start(corpus({ 'd/x.md': `${body}\n`, 'crlf.md': 'a\r\nb\r\n' }));
  let b = okBody(call(s, 'read_doc', { path: 'd/x.md' }));
  assert.equal(b.start_line, 1); assert.equal(b.end_line, 200); assert.equal(b.total_lines, 450); assert.equal(b.truncated, false);
  assert.equal(b.text.split('\n').length, 200);
  assert.equal(b.text.split('\n')[0], '1: line 1');
  b = okBody(call(s, 'read_doc', { path: 'd/x.md', start_line: 440, max_lines: 400 }));
  assert.deepEqual([b.start_line, b.end_line], [440, 450]);
  assert.equal(b.text.split('\n').at(-1), '450: line 450');
  b = okBody(call(s, 'read_doc', { path: 'd/x.md', start_line: 2, max_lines: 3 }));
  assert.equal(b.text, '2: line 2\n3: line 3\n4: line 4');
  b = okBody(call(s, 'read_doc', { path: 'crlf.md' }));
  assert.equal(b.text, '1: a\n2: b'); assert.equal(b.total_lines, 2);
  assert.equal(errText(call(s, 'read_doc', { path: 'd/x.md', start_line: 451 })), ERR.pastEnd);
});

test('read_doc: only a path the walk took; a symlink or a non-.md file is not found', () => {
  const root = corpus({ 'real.md': 'secret\n', 'notes.txt': 'x\n' });
  symlinkSync(join(root, 'real.md'), join(root, 'link.md'));
  symlinkSync('/etc/hostname', join(root, 'host.md'));
  const s = start(root);
  for (const p of ['link.md', 'host.md', 'missing.md']) assert.equal(errText(call(s, 'read_doc', { path: p })), ERR.notFound, p);
  assert.equal(errText(call(s, 'read_doc', { path: 'notes.txt' })), ERR.args);
  assert.equal(errText(call(s, 'read_doc', { path: '../../etc/passwd' })), ERR.args);
});

test('read_doc: a line over 4,000 chars is cut, and the reply stays under 60,000 bytes', () => {
  const s = start(corpus({ 'w.md': `${'w'.repeat(5000)}\n`.repeat(100) }));
  const r = call(s, 'read_doc', { path: 'w.md', max_lines: 400 });
  assert.ok(bytes(r) <= LIMITS.reply, `${bytes(r)}`);
  const b = okBody(r);
  assert.equal(b.truncated, true);
  const lines = b.text.split('\n');
  assert.equal(lines.length, b.end_line);
  assert.ok(b.end_line > 0 && b.end_line < 100);
  assert.equal(lines[0], `1: ${'w'.repeat(4000)}`);
});

// ---- list_docs ----

test('list_docs: sorted paths and sizes, prefix filter, at most 500 entries', () => {
  const files = { 'b.md': 'bb\n', 'a/z.md': 'z\n', 'a/c.md': 'ccc\n' };
  for (let i = 0; i < 600; i++) files[`many/f${String(i).padStart(3, '0')}.md`] = '';
  const s = start(corpus(files));
  let b = okBody(call(s, 'list_docs', { prefix: 'a/' }));
  assert.deepEqual(b, { files: [{ path: 'a/c.md', bytes: 4 }, { path: 'a/z.md', bytes: 2 }], total: 2, truncated: false });
  b = okBody(call(s, 'list_docs', {}));
  assert.equal(b.total, 603); assert.equal(b.files.length, 500); assert.equal(b.truncated, true);
  assert.equal(b.files[0].path, 'a/c.md');
  assert.equal(okBody(call(s, 'list_docs', { prefix: 'nothing' })).total, 0);
});

// ---- the walk and its limits ----

test('walk: no symlinks followed, only .md regular files with plain names', () => {
  const root = corpus({ 'ok.md': 'x\n', 'sub/deep/ok2.md': 'y\n', 'img.png': 'p', 'a b.md': 'spaced\n', 'x.MD': 'upper\n' });
  const outside = corpus({ 'out.md': 'outside\n' });
  symlinkSync(outside, join(root, 'linkdir'));
  mkdirSync(join(root, 'dir.md'));
  const t = walk(root);
  assert.deepEqual(t.files.map((f) => f.path), ['ok.md', 'sub/deep/ok2.md']);
  assert.equal(t.over, false);
});

test('walk: a file over 4 MiB is skipped and counted', () => {
  const root = corpus({ 'small.md': 'needle\n' });
  writeFileSync(join(root, 'big.md'), 'needle\n'); truncateSync(join(root, 'big.md'), LIMITS.fileBytes + 1);
  writeFileSync(join(root, 'edge.md'), ''); truncateSync(join(root, 'edge.md'), LIMITS.fileBytes);
  const t = walk(root);
  assert.deepEqual(t.files.map((f) => f.path), ['edge.md', 'small.md']);
  assert.equal(t.skippedBig, 1);
  const s = start(root);
  assert.equal(errText(call(s, 'read_doc', { path: 'big.md' })), ERR.notFound);
});

test('walk limits: over 5,000 files, 128 MiB in all or 32 folders deep, and every call is refused (tools/list still works)', () => {
  const many = corpus({});
  for (let i = 0; i <= LIMITS.files; i++) writeFileSync(join(many, `f${i}.md`), '');
  const heavy = corpus({});
  for (let i = 0; i < 33; i++) { writeFileSync(join(heavy, `h${i}.md`), ''); truncateSync(join(heavy, `h${i}.md`), LIMITS.fileBytes); } // sparse: no disk used
  const deep = corpus({});
  let d = deep; for (let i = 0; i < 34; i++) d = join(d, 'd'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'x.md'), 'x\n');
  const fine = corpus({});
  for (let i = 0; i < LIMITS.files; i++) writeFileSync(join(fine, `f${i}.md`), '');
  for (const root of [many, heavy, deep]) {
    assert.equal(walk(root).over, true, root);
    const s = start(root);
    assert.equal(s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools.length, 3);
    for (const [t, a] of [['search_docs', { query: 'xx' }], ['read_doc', { path: 'f1.md' }], ['list_docs', {}]]) assert.equal(errText(call(s, t, a)), ERR.overLimit);
  }
  assert.equal(walk(fine).over, false, 'exactly 5,000 files is allowed');
});

test('errors never carry an absolute path, a stack or an argument', () => {
  const root = corpus({ 'a.md': 'x\n' });
  const s = start(root);
  const texts = [
    call(s, 'read_doc', { path: 'missing.md' }), call(s, 'read_doc', { path: '/etc/passwd' }), call(s, 'search_docs', { query: 'x' }),
    call(s, 'search_docs', { query: 'a b c d e f g h i j' }), call(s, 'list_docs', { prefix: '/abs' }), call(s, 'read_doc', { path: 'a.md', start_line: 9 }),
  ].map(errText);
  for (const t of texts) { assert.ok(Object.values(ERR).includes(t), t); assert.ok(!t.includes(base)); }
});

// ---- writes nothing ----

test('a run of every tool changes nothing in the docs folder or next to it', () => {
  const root = corpus({ 'a.md': 'alpha\n', 'sub/b.md': 'beta\n'.repeat(500) });
  const snap = (p) => {
    const out = [];
    const go = (x) => { for (const e of readdirSync(x).sort()) { const f = join(x, e); const st = lstatSync(f); out.push(`${f} ${st.mode} ${st.size} ${st.mtimeMs} ${st.ino}`); if (st.isDirectory()) go(f); } };
    go(p); return out.join('\n');
  };
  const before = snap(base);
  const s = start(root);
  for (let i = 0; i < 3; i++) {
    call(s, 'search_docs', { query: 'alpha' }); call(s, 'search_docs', { query: 'beta', max_results: 50 }); call(s, 'read_doc', { path: 'sub/b.md', max_lines: 400 }); call(s, 'list_docs', {});
  }
  assert.equal(snap(base), before);
});

// ---- stdio framing ----

test('runStdio: newline framing across chunks, parse errors, notifications, end of input', async () => {
  const s = createServer({ root: corpus({ 'a.md': 'alpha\n' }), prefix: PREFIX });
  const input = new PassThrough(); const output = new PassThrough();
  let out = ''; output.on('data', (d) => { out += d; });
  const done = runStdio(s, input, output);
  const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  input.write(init.slice(0, 10)); input.write(`${init.slice(10)}\n${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  input.write('not json\n\n');
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_docs', arguments: { query: 'alpha' } } })}`);
  input.end();
  assert.equal(await done, 'end');
  const lines = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(lines[1], { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  assert.equal(JSON.parse(lines[2].result.content[0].text).total_matches, 1);
});

test('runStdio: a message over 1 MiB without a newline ends the session with one error', async () => {
  const s = createServer({ root: corpus({ 'a.md': 'alpha\n' }), prefix: PREFIX });
  const input = new PassThrough(); const output = new PassThrough();
  let out = ''; output.on('data', (d) => { out += d; });
  const done = runStdio(s, input, output);
  input.write('x'.repeat(LIMITS.inputLine + 10));
  assert.equal(await done, 'too_large');
  assert.deepEqual(out.trim().split('\n').map((l) => JSON.parse(l)), [{ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message too large' } }]);
});

// ---- the real program over stdio, where /opt/agent-docs/ exists and can be written (the cloud box; skipped elsewhere) ----

const optOk = (() => { try { accessSync('/opt/agent-docs', constants.W_OK); return realpathSync('/opt/agent-docs') === '/opt/agent-docs'; } catch { return false; } })();
test('as a program over stdio under /opt/agent-docs/ (env empty, cwd /, as the shim starts it)', { skip: !optOk && 'no writable /opt/agent-docs here' }, async () => {
  const root = `/opt/agent-docs/test-docs-search-${process.pid}`;
  mkdirSync(root); writeFileSync(join(root, 'fs.md'), '# fs\nfs.createReadStream(path)\n');
  try {
    const c = spawn(process.execPath, [SERVER, root], { stdio: ['pipe', 'pipe', 'pipe'], env: {}, cwd: '/' });
    let out = ''; c.stdout.on('data', (d) => { out += d; });
    const msgs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_docs', arguments: { query: 'createreadstream' } } },
    ];
    c.stdin.end(msgs.map((m) => `${JSON.stringify(m)}\n`).join(''));
    const code = await new Promise((r) => c.on('exit', r));
    assert.equal(code, 0);
    const lines = out.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.id), [1, 2, 3]);
    assert.equal(lines[1].result.tools.length, 3);
    assert.deepEqual(JSON.parse(lines[2].result.content[0].text).matches, [{ path: 'fs.md', line: 2, text: 'fs.createReadStream(path)' }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
