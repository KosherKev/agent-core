import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, readdirSync, rmSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { createServer, runStdio, checkRoot, parseHistory, readHistory, TOOLS, ERR, LIMITS, PROTOCOLS, HISTORY_FILE } from '../mcp-servers/repo-history/server.mjs';
import { definitionHash } from '../src/capability-v2.js';

// repo-history (N5, specs/extension-requests-spec.md X10): a read-only MCP server over the history.txt that agent-task writes.
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(repo, 'mcp-servers', 'repo-history');
const SERVER = join(dir, 'server.mjs');
const SRC = readFileSync(SERVER, 'utf8');

// A temp prefix stands in for /opt/agent-docs/ (realpath: the server refuses a root with a symlink in it).
const base = realpathSync(mkdtempSync(join(tmpdir(), 'repo-history-')));
const PREFIX = `${base}/`;
test.after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const folder = (history) => { const root = join(base, `h${n++}`); mkdirSync(root); if (history !== undefined) writeFileSync(join(root, HISTORY_FILE), history); return root; };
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

// git log --diff-merges=first-parent --format='commit %H %cs %s' --name-status, newest first, as agent-task writes it
const S = (c) => c.repeat(40);
const HISTORY = [
  `commit ${S('e')} 2026-12-24 Merge task w4c-stripe (run run-w4c-stripe-20261224T011149)`, 'M\tsrc/knowledge/scrub.js', 'M\ttest/knowledge-scrub.test.js', '',
  `commit ${S('d')} 2026-12-22 Docs: move the runbook`, 'R087\tdocs/old-runbook.md\tdocs/merge-runbook.md', 'A\tdocs/new.md', '',
  `commit ${S('c')} 2026-12-11 Merge task m2-live-run-1 (run run-m2-live-run-1-20261211T172233)`, 'A\tdocs/agent-scratch/m2.txt', '',
  `commit ${S('b')} 2026-12-05 Merge task m59live1t062732 (run dr-m59live1t062732)`, 'A\tdocs/agent-scratch/m59.txt', '',
  `commit ${'b'.repeat(7)}${S('a').slice(7)} 2026-12-01 Initial commit with caf\u00e9`, 'A\tREADME.md', 'D\tsrc/gone.js', '',
].join('\n');

// ---- code rules ----

test('source: imports only node:fs and node:process; no other program, socket, git or write', () => {
  const specs = [...SRC.matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.deepEqual([...new Set(specs)].sort(), ['node:fs', 'node:process']);
  for (const re of [/child_process/, /\bnet\b/, /\bhttps?\b/, /\bdgram\b/, /worker_threads/, /\bvm\b/, /\beval\b/, /new\s+Function/, /\bFunction\s*\(/, /process\.binding/, /process\.dlopen/, /process\.env/, /\bspawn\b/, /(?<!\.)\bexec(File|Sync)?\s*\(/, /\bfetch\s*\(/, /\bimport\s*\(/, /\brequire\b/]) assert.doesNotMatch(SRC, re, `banned: ${re}`);
  for (const re of [/write(File|Sync|v)\b/, /\bappendFile/, /createWriteStream/, /\bmkdir/, /\bunlink/, /\brename/, /\bsymlink(Sync)?\s*\(/, /\bchmod/, /\bchown/, /\bcopyFile/, /\btruncate(Sync)?\s*\(/, /\bopen(Sync)?\s*\(/]) assert.doesNotMatch(SRC, re, `write call: ${re}`);
  const fsNames = /import\s*\{([^}]*)\}\s*from\s*'node:fs'/.exec(SRC)[1].split(',').map((x) => x.trim()).filter(Boolean).sort();
  assert.deepEqual(fsNames, ['lstatSync', 'readFileSync', 'realpathSync']);
});

test('package.json and package-lock.json: no dependencies at all; three files', () => {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'repo-history'); assert.equal(pkg.type, 'module');
  for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'scripts']) assert.equal(pkg[k], undefined, k);
  const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
  assert.equal(lock.lockfileVersion, 3); assert.deepEqual(Object.keys(lock.packages), ['']);
  assert.deepEqual(readdirSync(dir).sort(), ['package-lock.json', 'package.json', 'server.mjs']);
});

// ---- root and program ----

test('checkRoot: only a real directory under the prefix, with no symlink anywhere in its path', () => {
  const root = folder(HISTORY);
  assert.equal(checkRoot(root, PREFIX), true);
  assert.equal(checkRoot(`${root}/`, PREFIX), true);
  symlinkSync(root, join(base, 'link'));
  for (const bad of [join(base, 'link'), base, PREFIX, '/etc', 'relative', `${root}/../x`, join(base, 'missing'), `${root} x`]) assert.equal(checkRoot(bad, PREFIX), false, bad);
  assert.equal(createServer({ root: '/etc', prefix: PREFIX }), null);
});

test('as a program: refuses to start without exactly one acceptable root, with a fixed line and exit 2', () => {
  for (const argv of [[], ['/etc'], ['relative'], ['/opt/agent-docs/'], ['/opt/agent-docs/../etc'], ['/opt/agent-docs/missing-dir-x'], ['/opt/agent-docs/a', '/opt/agent-docs/b']]) {
    const r = spawnSync(process.execPath, [SERVER, ...argv], { input: '', encoding: 'utf8', env: {}, timeout: 10000 });
    assert.equal(r.status, 2, JSON.stringify(argv)); assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'repo-history: usage: server.mjs <root>, where <root> is a real directory under /opt/agent-docs/; refusing to start\n');
  }
});

// ---- protocol ----

test('initialize echoes a supported protocol version and refuses any other; tools only after initialize; unknown methods and tools', () => {
  const s = createServer({ root: folder(HISTORY), prefix: PREFIX });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).error, { code: -32600, message: 'Not initialized' });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2024-11-05' } }).error, { code: -32602, message: 'Unsupported protocol version' });
  for (const p of PROTOCOLS) assert.equal(s.handle({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: p } }).result.protocolVersion, p);
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 4, method: 'initialize', params: { protocolVersion: '2025-06-18' } }).result.serverInfo, { name: 'repo-history', version: '1.1.0' });
  assert.equal(s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 5, method: 'ping' }).result, {});
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 6, method: 'resources/list' }).error, { code: -32601, message: 'Method not found' });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'nope', arguments: {} } }).error, { code: -32602, message: 'Unknown tool' });
  assert.deepEqual(s.handle({ jsonrpc: '1.0', id: 8, method: 'ping' }).error, { code: -32600, message: 'Invalid request' });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: [] }).error, { code: -32602, message: 'Invalid params' });
  assert.equal(errText(s.handle({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'recent_commits', arguments: [] } }).result), ERR.args);
});

test('tools/list: exactly the two fixed tools, the same definition hashes on every start', () => {
  const list = () => start(folder(HISTORY)).handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).result;
  const a = list(); const b = list();
  assert.deepEqual(a.tools.map((t) => t.name), ['recent_commits', 'commit_files']);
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
  const yes = [['recent_commits', {}], ['recent_commits', { path_prefix: 'docs/', words: 'merge task', max_results: 50 }], ['recent_commits', { subject_starts_with: 'Merge task', oldest_first: true }], ['recent_commits', { path_prefix: 'src/run/loop.js', max_results: 1 }], ['recent_commits', { since: '2026-12-05', until: '2026-12-22' }], ['recent_commits', { since: '2026-02-29' }], ['commit_files', { sha: 'ccccccc' }], ['commit_files', { sha: S('e') }]];
  const no = [['recent_commits', { max_results: 0 }], ['recent_commits', { max_results: 51 }], ['recent_commits', { max_results: 2.5 }], ['recent_commits', { path_prefix: '/etc' }], ['recent_commits', { path_prefix: '../x' }], ['recent_commits', { path_prefix: 'a b' }], ['recent_commits', { path_prefix: '' }], ['recent_commits', { words: '' }], ['recent_commits', { words: 'x'.repeat(201) }], ['recent_commits', { other: 1 }], ['recent_commits', { subject_starts_with: '' }], ['recent_commits', { oldest_first: 'yes' }], ['recent_commits', { subject_starts_with: 'x'.repeat(201) }], ['recent_commits', { since: '2026-12-5' }], ['recent_commits', { since: '2026-13-01' }], ['recent_commits', { until: '2026-12-32' }], ['recent_commits', { until: 20261205 }], ['recent_commits', { since: '2026-12-05T00:00' }], ['recent_commits', { since: '' }],
    ['commit_files', {}], ['commit_files', { sha: 'abc' }], ['commit_files', { sha: 'ABCDEFG' }], ['commit_files', { sha: S('a') + 'a' }], ['commit_files', { sha: 'bbbbbbb', x: 1 }]];
  const s = start(folder(HISTORY));
  for (const [t, a] of yes) { assert.equal(v[t](a), true, `${t} ${JSON.stringify(a)}`); assert.notEqual(call(s, t, a).isError, true, `${t} ${JSON.stringify(a)}`); }
  for (const [t, a] of no) { assert.equal(v[t](a), false, `schema ${t} ${JSON.stringify(a)}`); assert.equal(call(s, t, a).isError, true, `server ${t} ${JSON.stringify(a)}`); }
});

// ---- history ----

test('parseHistory: commits newest first, files with status, renames with from, merges with no files, other lines skipped, text cleaned', () => {
  const c = parseHistory(`${HISTORY}\nnot a commit line\nX\n`);
  assert.equal(c.length, 5);
  assert.deepEqual(c[0], { sha: S('e'), date: '2026-12-24', subject: 'Merge task w4c-stripe (run run-w4c-stripe-20261224T011149)', files: [{ status: 'M', path: 'src/knowledge/scrub.js' }, { status: 'M', path: 'test/knowledge-scrub.test.js' }] });
  assert.deepEqual(c[1].files, [{ status: 'R', path: 'docs/merge-runbook.md', from: 'docs/old-runbook.md' }, { status: 'A', path: 'docs/new.md' }]);
  assert.equal(c[4].subject, 'Initial commit with caf?');
  assert.deepEqual(parseHistory(`commit ${S('f')} 2026-12-24\n\nM\tx\n`), [{ sha: S('f'), date: '2026-12-24', subject: '', files: [{ status: 'M', path: 'x' }] }]);
  assert.deepEqual(parseHistory('M\torphan\n'), []);
});

test('the real export format parses: this repo\'s own git log, as agent-task writes it', () => {
  const r = spawnSync('git', ['-C', repo, 'log', '--no-color', '--diff-merges=first-parent', '--format=commit %H %cs %s', '--name-status', '-n', '40'], { encoding: 'utf8' });
  if (r.status !== 0) return; // no git history here (a tarball): nothing to check
  const lines = r.stdout.split('\n').filter((l) => l.startsWith('commit ')).length;
  const c = parseHistory(r.stdout);
  assert.equal(c.length, lines); assert.ok(c.length >= 1);
  for (const x of c) { assert.match(x.sha, /^[0-9a-f]{40}$/); assert.match(x.date, /^\d{4}-\d{2}-\d{2}$/); for (const f of x.files) assert.match(f.status, /^[A-Z]$/); }
});

test('recent_commits: newest first; words (every word, not case-sensitive); path_prefix (folder, file, rename source); max_results', () => {
  const s = start(folder(HISTORY));
  const all = okBody(call(s, 'recent_commits', {}));
  assert.deepEqual(all.commits.map((c) => c.date), ['2026-12-24', '2026-12-22', '2026-12-11', '2026-12-05', '2026-12-01']);
  assert.deepEqual(Object.keys(all.commits[0]).sort(), ['date', 'sha', 'subject']);
  assert.equal(all.total_matches, 5); assert.equal(all.truncated, false);
  const merges = okBody(call(s, 'recent_commits', { words: 'MERGE task', max_results: 50 }));
  assert.deepEqual(merges.commits.map((c) => c.sha), [S('e'), S('c'), S('b')]);
  assert.equal(merges.commits.at(-1).date, '2026-12-05', 'the oldest "Merge task" is the last one');
  assert.equal(okBody(call(s, 'recent_commits', { words: 'merge runbook' })).total_matches, 0);
  // the E6 question: the first commit whose subject starts with "Merge task" (words alone also match "Merge pull request ... task/x")
  const first = okBody(call(s, 'recent_commits', { subject_starts_with: 'Merge task', oldest_first: true, max_results: 1 }));
  assert.deepEqual(first.commits, [{ sha: S('b'), date: '2026-12-05', subject: 'Merge task m59live1t062732 (run dr-m59live1t062732)' }]);
  assert.equal(first.total_matches, 3); assert.equal(first.truncated, true);
  assert.equal(okBody(call(s, 'recent_commits', { subject_starts_with: 'merge task' })).total_matches, 0, 'case-sensitive');
  assert.equal(okBody(call(s, 'recent_commits', { subject_starts_with: 'Merge', words: 'w4c' })).total_matches, 1);
  assert.deepEqual(okBody(call(s, 'recent_commits', { oldest_first: true, max_results: 2 })).commits.map((c) => c.date), ['2026-12-01', '2026-12-05']);
  assert.deepEqual(okBody(call(s, 'recent_commits', { path_prefix: 'docs/agent-scratch/' })).commits.map((c) => c.sha), [S('c'), S('b')]);
  assert.deepEqual(okBody(call(s, 'recent_commits', { path_prefix: 'docs/agent-scratch' })).commits.map((c) => c.sha), [S('c'), S('b')]);
  assert.deepEqual(okBody(call(s, 'recent_commits', { path_prefix: 'docs/old-runbook.md' })).commits.map((c) => c.sha), [S('d')]);
  assert.equal(okBody(call(s, 'recent_commits', { path_prefix: 'doc' })).total_matches, 0, 'a prefix matches whole path parts');
  assert.deepEqual(okBody(call(s, 'recent_commits', { path_prefix: 'src/gone.js' })).commits.map((c) => c.date), ['2026-12-01']);
  const two = okBody(call(s, 'recent_commits', { max_results: 2 }));
  assert.equal(two.commits.length, 2); assert.equal(two.total_matches, 5); assert.equal(two.truncated, true);
  assert.equal(errText(call(s, 'recent_commits', { words: 'a b c d e f g h i' })), ERR.words);
  assert.equal(errText(call(s, 'recent_commits', { words: '   ' })), ERR.words);
});

test('recent_commits: default 20, at most 50, the reply under 60,000 bytes', () => {
  const lines = [];
  for (let i = 0; i < 300; i++) lines.push(`commit ${i.toString(16).padStart(40, '0')} 2026-12-01 ${'long subject '.repeat(40)}${i}`, `M\tsrc/f${i}.js`);
  const s = start(folder(lines.join('\n')));
  const d = okBody(call(s, 'recent_commits', {}));
  assert.equal(d.commits.length, 20); assert.equal(d.total_matches, 300);
  const r = call(s, 'recent_commits', { max_results: 50 });
  assert.equal(okBody(r).commits.length, 50); assert.ok(bytes(r) <= LIMITS.reply);
  assert.equal(okBody(r).commits[0].subject.length, LIMITS.subject);
});

test('commit_files: a full sha or a unique prefix; unknown and ambiguous are fixed errors; a merge lists its first-parent files', () => {
  const s = start(folder(HISTORY));
  assert.deepEqual(okBody(call(s, 'commit_files', { sha: S('e') })), { sha: S('e'), date: '2026-12-24', subject: 'Merge task w4c-stripe (run run-w4c-stripe-20261224T011149)', files: [{ status: 'M', path: 'src/knowledge/scrub.js' }, { status: 'M', path: 'test/knowledge-scrub.test.js' }], total_files: 2, truncated: false });
  assert.equal(okBody(call(s, 'commit_files', { sha: 'ddddddd' })).files[0].from, 'docs/old-runbook.md');
  assert.equal(errText(call(s, 'commit_files', { sha: 'bbbbbbb' })), ERR.ambiguous, 'two commits start with bbbbbbb');
  assert.equal(okBody(call(s, 'commit_files', { sha: S('b') })).date, '2026-12-05');
  assert.equal(errText(call(s, 'commit_files', { sha: '0123456' })), ERR.notFound);
});

test('commit_files: a commit with thousands of files stays under 60,000 bytes and says it was cut', () => {
  const lines = [`commit ${S('9')} 2026-12-01 big`];
  for (let i = 0; i < 3000; i++) lines.push(`A\tdocs/${'x'.repeat(100)}/${i}.md`);
  const r = call(start(folder(lines.join('\n'))), 'commit_files', { sha: S('9') });
  const d = okBody(r);
  assert.ok(bytes(r) <= LIMITS.reply); assert.equal(d.truncated, true); assert.equal(d.total_files, 3000); assert.ok(d.files.length > 100 && d.files.length < 3000);
});

test('the history file: read fresh on every call; missing, a symlink or a directory is not available; over 5,000,000 bytes is refused', () => {
  const root = folder(HISTORY);
  const s = start(root);
  assert.equal(okBody(call(s, 'recent_commits', {})).total_matches, 5);
  writeFileSync(join(root, HISTORY_FILE), `commit ${S('1')} 2026-12-25 New one\n${HISTORY}`);
  assert.equal(okBody(call(s, 'recent_commits', {})).commits[0].subject, 'New one');
  assert.equal(errText(call(start(folder()), 'recent_commits', {})), ERR.noHistory);
  const linked = folder(); writeFileSync(join(base, 'real-history.txt'), HISTORY); symlinkSync(join(base, 'real-history.txt'), join(linked, HISTORY_FILE));
  assert.equal(errText(call(start(linked), 'recent_commits', {})), ERR.noHistory);
  const asDir = folder(); mkdirSync(join(asDir, HISTORY_FILE));
  assert.equal(errText(call(start(asDir), 'commit_files', { sha: 'bbbbbbb' })), ERR.noHistory);
  const big = folder(`commit ${S('2')} 2026-12-01 x\n${'M\tf\n'.repeat(1250001)}`);
  assert.equal(errText(call(start(big), 'recent_commits', {})), ERR.tooBig);
  assert.deepEqual(readHistory(join(base, 'nowhere')), { error: ERR.noHistory });
});

test('errors never carry an absolute path, a stack or an argument', () => {
  const s = start(folder());
  for (const r of [call(s, 'recent_commits', {}), call(s, 'commit_files', { sha: '/etc/passwd' }), call(s, 'recent_commits', { words: 'SECRETWORD a b c d e f g h' })]) {
    const t = errText(r);
    assert.ok(Object.values(ERR).includes(t), t);
    assert.doesNotMatch(t, new RegExp(base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))); assert.doesNotMatch(t, /SECRETWORD|at \w+ \(/);
  }
});

test('runStdio: newline framing across chunks, parse errors, notifications, end of input', async () => {
  const s = createServer({ root: folder(HISTORY), prefix: PREFIX });
  const input = new PassThrough(); const output = new PassThrough();
  let out = ''; output.on('data', (d) => { out += d; });
  const done = runStdio(s, input, output);
  const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  input.write(init.slice(0, 10)); input.write(`${init.slice(10)}\n${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  input.write('not json\n\n');
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'recent_commits', arguments: { words: 'merge task' } } })}`);
  input.end();
  assert.equal(await done, 'end');
  const lines = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(lines[1], { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  assert.equal(JSON.parse(lines[2].result.content[0].text).total_matches, 3);
});

test('runStdio: a message over 1 MiB without a newline ends the session with one error', async () => {
  const s = createServer({ root: folder(HISTORY), prefix: PREFIX });
  const input = new PassThrough(); const output = new PassThrough();
  let out = ''; output.on('data', (d) => { out += d; });
  const done = runStdio(s, input, output);
  input.write('x'.repeat(LIMITS.inputLine + 10));
  assert.equal(await done, 'too_large');
  assert.deepEqual(JSON.parse(out.trim()), { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message too large' } });
});

test('recent_commits v1.1: since and until keep commits dated in the range, both days included, with the other filters', () => {
  const s = start(folder(HISTORY));
  assert.deepEqual(okBody(call(s, 'recent_commits', { since: '2026-12-05', until: '2026-12-22' })).commits.map((c) => c.date), ['2026-12-22', '2026-12-11', '2026-12-05']);
  assert.deepEqual(okBody(call(s, 'recent_commits', { since: '2026-12-23' })).commits.map((c) => c.date), ['2026-12-24']);
  assert.deepEqual(okBody(call(s, 'recent_commits', { until: '2026-12-01' })).commits.map((c) => c.date), ['2026-12-01']);
  assert.equal(okBody(call(s, 'recent_commits', { since: '2026-12-25' })).total_matches, 0);
  assert.equal(okBody(call(s, 'recent_commits', { since: '2026-12-22', until: '2026-12-05' })).total_matches, 0, 'an empty range is no match, not an error');
  const firstAfter = okBody(call(s, 'recent_commits', { subject_starts_with: 'Merge task', since: '2026-12-06', oldest_first: true, max_results: 1 }));
  assert.deepEqual(firstAfter.commits.map((c) => c.sha), [S('c')]);
  assert.equal(errText(call(s, 'recent_commits', { since: '05-12-2026' })), ERR.args);
});
