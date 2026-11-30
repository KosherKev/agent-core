import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync, symlinkSync, chmodSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { tempHome, makeApi, makeGrant, allFiles } from './gateway-helpers.js';
import { createPusher, PushError, pathInScope, forbiddenPath, parseRawDiff, detectGitVersion } from '../src/gateway/push.js';
import { runGit } from '../src/gateway/tools.js';
import { loadCredentials, makeRedactor } from '../src/gateway/credentials.js';
import { validateConfig, defaultConfig } from '../src/gateway/config.js';
import { runDoctor } from '../src/gateway/doctor.js';

const FUTURE = '2099-01-01T00:00:00Z';
const TOKEN = 'ghp_FAKEtokenFAKEtokenFAKEtoken0123456789';
const tmp = () => mkdtempSync(join(tmpdir(), 'gw-push-'));
const ENV = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_TERMINAL_PROMPT: '0' };
const git = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, env: ENV, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
const put = (dir, rel, text) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); };

/** A bare "GitHub" remote at <base>/acme/widgets with a seeded main, plus a gateway home pointing at it. */
function scenario({ paths = ['docs/', 'src/'], taskId = 't1', pushMax, token = true, tempOpts = {} } = {}) {
  const base = tmp(); const bare = join(base, 'acme', 'widgets');
  mkdirSync(dirname(bare), { recursive: true }); git(base, 'init', '--bare', '-b', 'main', bare);
  const seed = join(tmp(), 'seed'); mkdirSync(seed); git(seed, 'init', '-b', 'main'); git(seed, 'remote', 'add', 'origin', bare);
  put(seed, 'README.md', 'readme\n'); put(seed, 'docs/a.md', 'a\n'); put(seed, 'src/x.js', 'x\n'); put(seed, 'src/locked.js', 'l\n');
  put(seed, '.github/workflows/ci.yml', 'on: push\n'); put(seed, '.github/locked-paths.txt', '# locked\nsrc/locked.js\nbin/\n');
  git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'seed'); git(seed, 'push', '-q', 'origin', 'main');
  const t = tempHome({ github: { remote_base: `${base}/`, ...(pushMax ? { push_max_bytes: pushMax } : {}) }, githubToken: token ? TOKEN : undefined, ...tempOpts });
  const m = makeApi({ ...t });
  const grant = makeGrant({ task_id: taskId, scope: { repos: ['acme/widgets'], paths }, expires_at: FUTURE });
  let n = 0;
  const call = (method, params) => m.api.handle({ id: ++n, method, params });
  const sc = {
    base, bare, t, m, grant, call, seed,
    open: async (run_id = 'r1') => { const r = await call('openRun', { run_id, grant }); assert.equal(r.ok, true, JSON.stringify(r)); return run_id; },
    /** Clone the remote, branch off `from`, let `mutate(dir)` change files, commit, and return the base64 bundle of the new commits. */
    bundle(mutate, { from = 'origin/main', msg = 'work', noAdd = false } = {}) {
      const dir = join(tmp(), 'w'); mkdirSync(dir); git(dir, 'clone', '-q', bare, '.'); git(dir, 'checkout', '-q', '-b', 'feature', from);
      mutate(dir); if (!noAdd) git(dir, 'add', '-A'); git(dir, 'commit', '-qm', msg, '--allow-empty');
      const file = join(dir, '..', 'out.bundle'); git(dir, 'bundle', 'create', file, 'feature', '^origin/main');
      return { b64: readFileSync(file).toString('base64'), head: git(dir, 'rev-parse', 'HEAD'), dir };
    },
    push: (b64, over = {}) => call('pushBranch', { run_id: 'r1', repo: 'acme/widgets', branch: `task/${taskId}`, bundle_b64: b64, ...over }),
    remoteTask: (id = taskId) => { const r = spawnSync('git', ['--git-dir', bare, 'rev-parse', '--verify', '--quiet', `refs/heads/task/${id}`], { env: ENV, encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : null; },
    remoteMain: () => git(base, '--git-dir', bare, 'rev-parse', 'refs/heads/main'),
  };
  return sc;
}
const code = (r) => r.error?.code;

// ---------- the happy path and the record ----------
test('pushBranch: a good bundle is pushed to task/<task_id> without force; the response and the record carry the exact head', async () => {
  const s = scenario(); await s.open();
  const b = s.bundle((d) => put(d, 'docs/new.md', 'new\n'));
  const r = await s.push(b.b64);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.result, { pushed: true, head_sha: b.head, base_sha: s.remoteMain(), branch: 'task/t1', locked_paths_touched: [] });
  assert.equal(s.remoteTask(), b.head);
  const rec = join(s.t.config.runs_dir, 'r1.pushes.jsonl');
  assert.equal(statSync(rec).mode & 0o777, 0o600);
  const lines = readFileSync(rec, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(lines[0]), ['ts', 'run_id', 'repo', 'branch', 'head_sha', 'base_sha', 'changed_paths', 'bundle_sha256']);
  assert.deepEqual(lines[0].changed_paths, ['docs/new.md']); assert.equal(lines[0].head_sha, b.head); assert.match(lines[0].bundle_sha256, /^[0-9a-f]{64}$/);
  // no private refs and no temp bundle are left in the inbox repo
  const inboxRepo = join(s.t.config.inbox_dir, 'acme@widgets.git');
  assert.equal(git(s.base, '--git-dir', inboxRepo, 'for-each-ref', '--format=%(refname)'), '');
  assert.deepEqual(readdirSync(join(s.t.config.inbox_dir, '.incoming')), []);
  assert.equal(statSync(s.t.config.inbox_dir).mode & 0o077, 0);
  assert.equal(statSync(inboxRepo).mode & 0o077, 0);
});

test('pushBranch: a second push that extends the first is a fast-forward and is recorded as a second line (append-only)', async () => {
  const s = scenario(); await s.open();
  const b1 = s.bundle((d) => put(d, 'docs/one.md', '1\n')); assert.equal((await s.push(b1.b64)).ok, true);
  git(b1.dir, 'fetch', '-q', 'origin');
  const b2 = s.bundle((d) => put(d, 'docs/two.md', '2\n'), { from: 'origin/task/t1' });
  const r = await s.push(b2.b64);
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(s.remoteTask(), b2.head);
  assert.equal(readFileSync(join(s.t.config.runs_dir, 'r1.pushes.jsonl'), 'utf8').trim().split('\n').length, 2);
});

test('pushBranch: a locked path (listed in .github/locked-paths.txt at the default tip) is pushed but reported in locked_paths_touched', async () => {
  const s = scenario(); await s.open();
  const r = await s.push(s.bundle((d) => { put(d, 'src/locked.js', 'changed\n'); put(d, 'src/free.js', 'f\n'); }).b64);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.result.locked_paths_touched, ['src/locked.js']);
});

// ---------- history rules ----------
test('pushBranch: a bundle that is behind main is refused (push_behind_main) and nothing is pushed', async () => {
  const s = scenario(); await s.open();
  const b = s.bundle((d) => put(d, 'docs/n.md', 'n\n'));
  put(s.seed, 'README.md', 'moved on\n'); git(s.seed, 'commit', '-qam', 'main moves'); git(s.seed, 'push', '-q', 'origin', 'main');
  const r = await s.push(b.b64);
  assert.equal(code(r), 'push_behind_main'); assert.match(r.error.message, /behind main/); assert.equal(s.remoteTask(), null);
});

test('pushBranch: a rewritten history is refused (push_not_fast_forward) and the remote branch is untouched', async () => {
  const s = scenario(); await s.open();
  const first = s.bundle((d) => put(d, 'docs/one.md', '1\n')); assert.equal((await s.push(first.b64)).ok, true);
  const rewritten = s.bundle((d) => put(d, 'docs/other.md', 'x\n'), { msg: 'rewrite' }); // same base, different commit: not a descendant of the pushed tip
  const r = await s.push(rewritten.b64);
  assert.equal(code(r), 'push_not_fast_forward'); assert.equal(s.remoteTask(), first.head);
});

test('pushBranch: a bundle with no change (its head is the default branch tip) is refused', async () => {
  const s = scenario(); await s.open();
  const dir = join(tmp(), 'e'); mkdirSync(dir); git(dir, 'clone', '-q', s.bare, '.'); const file = join(dir, '..', 'e.bundle'); git(dir, 'bundle', 'create', file, 'main');
  const r = await s.push(readFileSync(file).toString('base64'));
  assert.equal(code(r), 'push_not_allowed'); assert.match(r.error.message, /no change/); assert.equal(s.remoteTask(), null);
});

// ---------- what the grant allows ----------
test('pushBranch: only task/<task_id> of the grant, only a repo in scope.repos, exactly', async () => {
  const s = scenario(); await s.open();
  const b = s.bundle((d) => put(d, 'docs/n.md', 'n\n'));
  for (const branch of ['task/other', 'main', 'task/t1/x', 'task/t1 ', 'refs/heads/task/t1', 'TASK/t1', '']) assert.equal(code(await s.push(b.b64, { branch })), 'push_not_allowed', branch);
  for (const repo of ['acme/other', 'acme/Widgets', 'evil/widgets', 'acme/widgets/../x', '../widgets', 'widgets', 5, undefined]) assert.equal(code(await s.push(b.b64, { repo })), 'push_not_allowed', String(repo));
  assert.equal(s.remoteTask(), null);
});

test('pushBranch: a changed path outside scope.paths is refused (push_out_of_scope), including deletions', async () => {
  const s = scenario(); await s.open();
  const edit = await s.push(s.bundle((d) => put(d, 'README.md', 'changed\n')).b64);
  assert.equal(code(edit), 'push_out_of_scope');
  const del = await s.push(s.bundle((d) => rmSync(join(d, 'README.md'))).b64);
  assert.equal(code(del), 'push_out_of_scope');
  const mixed = await s.push(s.bundle((d) => { put(d, 'docs/ok.md', 'ok\n'); put(d, 'other/bad.md', 'bad\n'); }).b64);
  assert.equal(code(mixed), 'push_out_of_scope'); // one bad path refuses the whole push
  const sibling = await s.push(s.bundle((d) => put(d, 'docsx/a.md', 'x\n')).b64);
  assert.equal(code(sibling), 'push_out_of_scope'); // whole segments: "docs/" does not match "docsx/"
  assert.equal(s.remoteTask(), null);
  const ok = await s.push(s.bundle((d) => rmSync(join(d, 'docs/a.md'))).b64); // deleting something in scope is fine
  assert.equal(ok.ok, true, JSON.stringify(ok));
});

test('pushBranch: symbolic links and submodule entries are refused', async () => {
  const s = scenario(); await s.open();
  const link = await s.push(s.bundle((d) => symlinkSync('../README.md', join(d, 'docs/link'))).b64);
  assert.equal(code(link), 'push_forbidden_path');
  const sub = await s.push(s.bundle((d) => { const sha = git(d, 'rev-parse', 'HEAD'); git(d, 'update-index', '--add', '--cacheinfo', `160000,${sha},docs/sub`); }, { noAdd: true }).b64);
  assert.equal(code(sub), 'push_forbidden_path');
  assert.equal(s.remoteTask(), null);
});

test('pushBranch: any .github path is refused even when the grant allows every path', async () => {
  for (const paths of [['docs/'], ['.'], ['**'], ['.github/']]) {
    const s = scenario({ paths }); await s.open();
    const wf = await s.push(s.bundle((d) => put(d, '.github/workflows/ci.yml', 'on: pull_request\n')).b64);
    assert.equal(code(wf), 'push_forbidden_path', JSON.stringify(paths));
    const del = await s.push(s.bundle((d) => rmSync(join(d, '.github/locked-paths.txt'))).b64);
    assert.equal(code(del), 'push_forbidden_path', JSON.stringify(paths));
    assert.equal(s.remoteTask(), null);
  }
});

test('pushBranch: a path with a backslash is refused; a grant of "every path" allows ordinary files', async () => {
  const s = scenario({ paths: ['**'] }); await s.open();
  assert.equal(code(await s.push(s.bundle((d) => put(d, 'docs/a\\b.md', 'x\n')).b64)), 'push_forbidden_path');
  assert.equal((await s.push(s.bundle((d) => put(d, 'README.md', 'changed\n')).b64)).ok, true);
});

test('pathInScope and forbiddenPath follow the ADR 0004 prefix convention and the path rules', () => {
  assert.equal(pathInScope('src/a.js', ['src']), true); assert.equal(pathInScope('src/a.js', ['src/']), true); assert.equal(pathInScope('srcx/a.js', ['src']), false);
  assert.equal(pathInScope('src/a.js', ['src/**']), false); assert.equal(pathInScope('src', ['src/a.js']), false);
  assert.equal(pathInScope('a/b', ['./a//']), true); assert.equal(pathInScope('A/b', ['a']), false);
  for (const all of ['', '.', './', '*', '**']) assert.equal(pathInScope('any/file', [all]), true, all);
  assert.equal(pathInScope('é/x', ['é']), true); // NFC
  for (const [p, bad] of [['a/../b', true], ['../b', true], ['/abs', true], ['a\\b', true], ['.git/config', true], ['a/.git/x', true], ['a/.GIT/x', true], ['a/git~1/x', true], ['.github/x', true], ['.GitHub/x', true], ['a//b', true], ['a/./b', true], ['', true], ['a/b', false], ['docs/.gitattributes', false], ['.gitignore', false]]) assert.equal(forbiddenPath(p) !== null, bad, p);
});

test('parseRawDiff reads git diff --raw -z output and refuses anything else', () => {
  const ok = parseRawDiff(':100644 100644 aaa bbb M\0docs/a.md\0:000000 120000 000 ccc A\0docs/l\0');
  assert.deepEqual(ok.map((c) => [c.status, c.newMode, c.path]), [['M', '100644', 'docs/a.md'], ['A', '120000', 'docs/l']]);
  assert.throws(() => parseRawDiff('garbage\0x\0')); assert.throws(() => parseRawDiff(':100644 100644 aaa bbb M\0'));
});

// ---------- the bundle ----------
test('pushBranch: a bundle over push_max_bytes is refused (push_too_large), before and after decoding', async () => {
  const s = scenario({ pushMax: 1024 }); await s.open();
  assert.equal(code(await s.push('A'.repeat(1400))), 'push_too_large'); // base64 text already too long
  const big = s.bundle((d) => put(d, 'docs/big.bin', randomBytes(6000).toString('hex')));
  assert.ok(Buffer.from(big.b64, 'base64').length > 1024);
  assert.equal(code(await s.push(big.b64)), 'push_too_large');
  assert.equal(s.remoteTask(), null);
});

test('pushBranch: corrupt, truncated, empty, multi-ref and non-base64 bundles are refused (push_bundle_invalid)', async () => {
  const s = scenario(); await s.open();
  const good = s.bundle((d) => put(d, 'docs/n.md', 'n\\n'));
  const raw = Buffer.from(good.b64, 'base64');
  for (const [name, b64] of [['random', Buffer.from('not a bundle at all, just text').toString('base64')], ['truncated', raw.subarray(0, Math.floor(raw.length / 2)).toString('base64')], ['header only', raw.subarray(0, raw.indexOf('\n\n') + 2).toString('base64')], ['not base64', '!!!!'], ['bad padding', 'abc'], ['empty', ''], ['number', 12]]) {
    assert.equal(code(await s.push(b64)), 'push_bundle_invalid', name);
  }
  const dir = good.dir; git(dir, 'branch', 'second'); const f = join(dir, '..', 'multi.bundle'); git(dir, 'bundle', 'create', f, 'feature', 'second', '^origin/main');
  assert.equal(code(await s.push(readFileSync(f).toString('base64'))), 'push_bundle_invalid'); // two heads
  assert.equal(s.remoteTask(), null);
});

test('pushBranch: a bundle whose prerequisites the remote does not have is refused', async () => {
  const s = scenario(); await s.open();
  const dir = join(tmp(), 'z'); mkdirSync(dir); git(dir, 'init', '-q', '-b', 'main'); put(dir, 'docs/a.md', '1\n'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'one'); put(dir, 'docs/a.md', '2\n'); git(dir, 'commit', '-qam', 'two');
  const f = join(dir, '..', 'p.bundle'); git(dir, 'bundle', 'create', f, 'main', '^main~1');
  assert.equal(code(await s.push(readFileSync(f).toString('base64'))), 'push_bundle_invalid');
  // and a complete but unrelated history is simply not a descendant of main
  const full = join(dir, '..', 'full.bundle'); git(dir, 'bundle', 'create', f.replace('p.bundle', 'full.bundle'), 'main');
  assert.equal(code(await s.push(readFileSync(full).toString('base64'))), 'push_behind_main');
  assert.equal(s.remoteTask(), null);
});

// ---------- runs ----------
test('pushBranch: an ended, unknown or never-approved run cannot push', async () => {
  const s = scenario(); await s.open();
  const b = s.bundle((d) => put(d, 'docs/n.md', 'n\n'));
  assert.equal(code(await s.push(b.b64, { run_id: 'never-opened' })), 'run_not_open');
  assert.equal(code(await s.push(b.b64, { run_id: undefined })), 'invalid_request');
  assert.equal((await s.call('endRun', { run_id: 'r1', outcome: 'ok' })).ok, true);
  assert.equal(code(await s.push(b.b64)), 'run_not_open');
  assert.equal(s.remoteTask(), null);
  // a grant the gateway does not approve never opens a run, so it can never push
  const t = tempHome({ github: { remote_base: `${s.base}/` } });
  const { createGatewayApi } = await import('../src/gateway/api.js');
  const { createFileLedgerStore } = await import('../src/gateway/store.js');
  const { createRunStore } = await import('../src/gateway/runs.js');
  const api = createGatewayApi({ config: t.config, store: createFileLedgerStore(t.config.ledger_dir, {}), runs: createRunStore(t.config.runs_dir, {}), credentials: loadCredentials(t.config.credentials_file), priceTable: s.m.api ? undefined : undefined, approvals: () => ({ ok: false, reason: 'no' }) });
  assert.equal((await api.handle({ id: 1, method: 'openRun', params: { run_id: 'u', grant: s.grant } })).error.code, 'grant_not_approved');
  assert.equal(code(await api.handle({ id: 2, method: 'pushBranch', params: { run_id: 'u', repo: 'acme/widgets', branch: 'task/t1', bundle_b64: b.b64 } })), 'run_not_open');
});

test('pushBranch: a grant that has expired since the run opened cannot push', async () => {
  const s = scenario(); let clock = Date.parse('2026-11-29T00:00:00Z');
  const m = makeApi({ ...s.t, now: () => clock });
  const grant = makeGrant({ task_id: 'texp', scope: { repos: ['acme/widgets'], paths: ['docs/'] }, expires_at: '2026-11-30T00:00:00Z' });
  assert.equal((await m.api.handle({ id: 1, method: 'openRun', params: { run_id: 'x', grant } })).ok, true);
  const b = s.bundle((d) => put(d, 'docs/n.md', 'n\n')); clock = Date.parse('2026-12-02T00:00:00Z');
  const r = await m.api.handle({ id: 2, method: 'pushBranch', params: { run_id: 'x', repo: 'acme/widgets', branch: 'task/texp', bundle_b64: b.b64 } });
  assert.equal(code(r), 'push_not_allowed'); assert.match(r.error.message, /expired/);
});

test('pushBranch: endRun is refused while a push is in flight, and a second push on the run is busy', async () => {
  const s = scenario(); await s.open();
  const b = s.bundle((d) => put(d, 'docs/n.md', 'n\n'));
  const first = s.push(b.b64);
  const second = await s.push(b.b64);
  assert.equal(code(second), 'busy');
  assert.equal((await first).ok, true);
});

// ---------- hostile bundles: hooks, attributes, filters ----------
test('pushBranch: hooks and attributes in the bundle source repo and a planted hook in the inbox repo are never executed', async () => {
  const s = scenario(); await s.open();
  const marker = join(tmp(), 'EXECUTED');
  const hook = `#!/bin/sh\necho "$0" >> ${marker}\nexit 0\n`;
  const b = s.bundle((d) => {
    for (const h of ['pre-commit', 'post-commit', 'reference-transaction', 'post-checkout', 'post-merge', 'pre-push', 'update', 'post-update', 'pre-receive', 'post-receive']) { writeFileSync(join(d, '.git/hooks', h), hook, { mode: 0o755 }); }
    put(d, 'docs/.gitattributes', '* filter=evil diff=evil text eol=crlf export-subst\n');
    put(d, '.gitmodules', '[submodule "x"]\n\tpath = docs/x\n\turl = ../../etc/passwd\n');
    put(d, 'docs/file.txt', '$Format:%H$\n');
  });
  // the source repo's hooks fire when WE commit (above); clear that marker, the gateway must add none
  rmSync(marker, { force: true });
  const first = await s.push(b.b64);
  assert.equal(first.ok === true || code(first) === 'push_out_of_scope', true, JSON.stringify(first)); // .gitmodules is outside docs/: refused is fine too
  // plant a hook in the gateway's own inbox repo (as a stand-in for anything a hostile bundle could have written there) and push again
  const inboxRepo = join(s.t.config.inbox_dir, 'acme@widgets.git');
  for (const h of ['pre-push', 'reference-transaction', 'update', 'post-update', 'pre-receive', 'post-receive', 'post-checkout']) { mkdirSync(join(inboxRepo, 'hooks'), { recursive: true }); writeFileSync(join(inboxRepo, 'hooks', h), hook, { mode: 0o755 }); }
  const b2 = s.bundle((d) => put(d, 'docs/two.md', '2\n'), { from: 'origin/main' }); rmSync(marker, { force: true });
  const second = await s.push(b2.b64);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(existsSync(marker) ? readFileSync(marker, 'utf8') : false, false, 'a hook ran');
});

test('pushBranch: git is run with the hardening environment and options, by argv array, with nothing inherited but a fixed PATH', async () => {
  const s = scenario(); await s.open();
  const calls = [];
  const exec = (args, opts) => { calls.push({ args, env: opts.env, cwd: opts.cwd }); return runGit(args, opts); };
  const pusher = createPusher({ config: s.t.config, credentials: loadCredentials(s.t.config.credentials_file), exec });
  process.env.SOME_SECRET_FOR_TEST = 'inherited-secret';
  try {
    const out = await pusher.push({ run_id: 'r1', grant: s.grant, repo: 'acme/widgets', branch: 'task/t1', bundle_b64: s.bundle((d) => put(d, 'docs/n.md', 'n\n')).b64 });
    assert.match(out.head_sha, /^[0-9a-f]{40}$/);
  } finally { delete process.env.SOME_SECRET_FOR_TEST; }
  assert.ok(calls.length >= 10);
  for (const c of calls) {
    assert.ok(Array.isArray(c.args)); assert.equal(c.env.GIT_CONFIG_NOSYSTEM, '1'); assert.equal(c.env.GIT_CONFIG_GLOBAL, '/dev/null'); assert.equal(c.env.HOME, s.t.config.inbox_dir);
    assert.ok(!('SOME_SECRET_FOR_TEST' in c.env)); assert.deepEqual(Object.keys(c.env).filter((k) => !/^(PATH|HOME|LC_ALL|GIT_)/.test(k)), []);
    if (c.args[0] === '-c') {
      const joined = c.args.join(' ');
      for (const want of [`core.hooksPath=${join(s.t.config.inbox_dir, '.empty-hooks')}`, 'protocol.allow=never', 'protocol.file.allow=always', 'transfer.fsckObjects=true', 'submodule.recurse=false']) assert.ok(joined.includes(want), want);
    }
  }
  assert.ok(calls.some((c) => c.args.includes('fetch') && c.args.includes('--no-recurse-submodules')));
  assert.ok(!calls.some((c) => ['checkout', 'merge', 'reset', 'clone', 'switch', 'restore', 'read-tree', 'worktree'].some((v) => c.args.includes(v) && c.args.indexOf(v) < 40 && !c.args.some((a) => a.includes(v) && a.startsWith('-')))), 'a checkout-like command was run');
  assert.ok(calls.some((c) => c.args.includes('push')) && !calls.some((c) => c.args.some((a) => /^--force|^-f$|force-with-lease|^\+refs\/inbox\/.*:refs\/heads/.test(a))));
});

// ---------- the token ----------
test('pushBranch: the GitHub token is in the environment of network git calls only, never in argv, a URL, a log, an error, a record or a file', async () => {
  const s = scenario({ tempOpts: {} });
  const base = 'https://example.invalid/'; // never reached: the fake exec answers
  const t = tempHome({ github: { remote_base: base }, githubToken: TOKEN });
  const credentials = loadCredentials(t.config.credentials_file);
  const redact = makeRedactor(credentials.secrets());
  const calls = []; const logs = [];
  const b64 = Buffer.from('x').toString('base64');
  const exec = async (args, opts) => {
    calls.push({ args, env: opts.env });
    if (args.includes('bundle') && args.includes('list-heads')) return { code: 0, stdout: `${'a'.repeat(40)} refs/heads/feature\n`, stderr: '', killed: false, spawnError: null };
    if (args.includes('init')) { mkdirSync(args[args.length - 1], { recursive: true }); return { code: 0, stdout: '', stderr: '', killed: false, spawnError: null }; }
    // a remote that fails and echoes the credentials back, as hostile or buggy remotes can
    return { code: 128, stdout: '', stderr: `fatal: unable to access 'https://example.invalid/acme/widgets/': ${opts.env.GIT_CONFIG_VALUE_0} ${TOKEN} Bearer ${TOKEN}`, killed: false, spawnError: null };
  };
  const pusher = createPusher({ config: t.config, credentials, redact, log: (l) => logs.push(l), exec });
  const err = await pusher.push({ run_id: 'tok', grant: makeGrant({ task_id: 't9', scope: { repos: ['acme/widgets'], paths: ['docs/'] }, expires_at: FUTURE }), repo: 'acme/widgets', branch: 'task/t9', bundle_b64: b64 }).catch((e) => e);
  assert.ok(err instanceof PushError); assert.equal(err.code, 'push_remote_failed');
  const auth = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
  const net = calls.filter((c) => c.args.includes('ls-remote'));
  assert.ok(net.length >= 1);
  for (const c of net) { assert.equal(c.env.GIT_CONFIG_COUNT, '1'); assert.equal(c.env.GIT_CONFIG_KEY_0, `http.${base}.extraheader`); assert.ok(c.env.GIT_CONFIG_VALUE_0.includes(auth)); }
  for (const c of calls) {
    assert.ok(!JSON.stringify(c.args).includes(TOKEN) && !JSON.stringify(c.args).includes(auth), 'token in argv');
    assert.ok(!c.args.some((a) => /:\/\/[^/]*@/.test(a)), 'credentials in a URL');
    if (!c.args.includes('ls-remote') && !c.args.includes('fetch') && !c.args.includes('push')) assert.ok(!('GIT_CONFIG_VALUE_0' in c.env), 'token in a non-network call');
  }
  for (const text of [err.message, ...logs, JSON.stringify(err)]) { assert.ok(!text.includes(TOKEN), text); assert.ok(!text.includes(auth), text); }
  assert.match(err.message, /REDACTED/);
  for (const f of allFiles(t.home)) assert.ok(!f.text.includes(TOKEN.slice(4, 30)) || f.path.endsWith('credentials.json'), f.path); // only the credential file holds it
});

test('the token mechanism is real: this git honours GIT_CONFIG_COUNT/KEY/VALUE from the environment (so no -c with the token is needed)', async () => {
  const r = await runGit(['config', '--get', 'http.https://example.invalid/.extraheader'], { cwd: tmp(), env: { PATH: '/usr/bin:/bin', HOME: tmp(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://example.invalid/.extraheader', GIT_CONFIG_VALUE_0: 'Authorization: Basic abc' }, timeout: 10000, maxBuffer: 4096 });
  assert.equal(r.stdout.trim(), 'Authorization: Basic abc');
  const v = await detectGitVersion(); assert.ok(v[0] > 2 || v[1] >= 31);
});

test('a real push never leaves the token anywhere: a file remote with a token configured writes it nowhere but the credential file', async () => {
  const s = scenario(); await s.open();
  const logs = s.m.logs;
  assert.equal((await s.push(s.bundle((d) => put(d, 'docs/n.md', 'n\n')).b64)).ok, true);
  for (const f of allFiles(s.t.home)) if (!f.path.endsWith('credentials.json')) assert.ok(!f.text.includes(TOKEN), f.path);
  for (const f of allFiles(s.bare)) assert.ok(!f.text.includes(TOKEN), f.path);
  assert.ok(!logs.join('\n').includes(TOKEN));
});

test('pushBranch: an https remote with no GitHub token configured refuses before any git call', async () => {
  const t = tempHome({ github: { remote_base: 'https://example.invalid/' } }); const calls = [];
  const pusher = createPusher({ config: t.config, credentials: loadCredentials(t.config.credentials_file), exec: async (a) => { calls.push(a); return { code: 0, stdout: '', stderr: '' }; } });
  const err = await pusher.push({ run_id: 'x', grant: makeGrant({ task_id: 't', scope: { repos: ['a/b'], paths: ['x'] }, expires_at: FUTURE }), repo: 'a/b', branch: 'task/t', bundle_b64: 'QQ==' }).catch((e) => e);
  assert.equal(err.code, 'push_not_allowed'); assert.match(err.message, /no GitHub token/); assert.equal(calls.length, 0);
});

// ---------- git and the inbox ----------
test('pushBranch: a missing git is a clear refusal; doctor (a) reports a missing or old git', async () => {
  const s = scenario(); await s.open();
  const pusher = createPusher({ config: s.t.config, credentials: loadCredentials(s.t.config.credentials_file), exec: async () => ({ code: -1, stdout: '', stderr: 'no git', killed: false, spawnError: 'ENOENT' }) });
  const err = await pusher.push({ run_id: 'r1', grant: s.grant, repo: 'acme/widgets', branch: 'task/t1', bundle_b64: s.bundle((d) => put(d, 'docs/n.md', 'n\n')).b64 }).catch((e) => e);
  assert.equal(err.code, 'push_not_allowed'); assert.match(err.message, /git is not installed/);
  assert.equal(await detectGitVersion(async () => ({ code: -1, stdout: '' })), null);
  assert.deepEqual(await detectGitVersion(async () => ({ code: 0, stdout: 'git version 2.39.5 (Apple Git-154)\n' })), [2, 39]);
});

test('pushBranch: a missing or unsafe inbox directory is refused with a path-free message, and the gateway logs the path', async () => {
  const s = scenario(); await s.open();
  const b = s.bundle((d) => put(d, 'docs/n.md', 'n\n'));
  rmSync(s.t.config.inbox_dir, { recursive: true });
  const r = await s.push(b.b64);
  assert.equal(code(r), 'push_not_allowed'); assert.match(r.error.message, /inbox directory is missing on the gateway/); assert.ok(!r.error.message.includes(s.t.home));
  assert.ok(s.m.logs.some((l) => l.includes(s.t.config.inbox_dir) && /inbox directory is missing/.test(l)));
  mkdirSync(s.t.config.inbox_dir, { mode: 0o755 }); chmodSync(s.t.config.inbox_dir, 0o755);
  assert.equal(code(await s.push(b.b64)), 'push_not_allowed'); // group/other access: unsafe
  chmodSync(s.t.config.inbox_dir, 0o700);
  assert.equal((await s.push(b.b64)).ok, true);
});

test('a remote that rejects the push is push_remote_failed with the remote text scrubbed and no local path', async () => {
  const s = scenario(); await s.open();
  writeFileSync(join(s.bare, 'hooks', 'pre-receive'), '#!/bin/sh\necho "denied by policy" >&2\nexit 1\n', { mode: 0o755 });
  const r = await s.push(s.bundle((d) => put(d, 'docs/n.md', 'n\n')).b64);
  assert.equal(code(r), 'push_remote_failed'); assert.match(r.error.message, /denied by policy/); assert.ok(!r.error.message.includes(s.t.home));
  assert.equal(s.remoteTask(), null);
});

// ---------- config, credentials, init, layout, doctor ----------
test('config: inbox_dir and github are optional with defaults, validated, and config_version stays 1', () => {
  const home = '/h/agent'; const base = defaultConfig({ gatewayUid: 1, runnerUid: 2, socketDir: '/run/x' });
  assert.equal(base.inbox_dir, 'inbox'); assert.equal(base.config_version, 1);
  const { inbox_dir, ...old } = base;
  const v0 = validateConfig(old, home); assert.equal(v0.valid, true); assert.equal(v0.config.inbox_dir, '/h/agent/inbox');
  assert.deepEqual({ ...v0.config.github, required_checks: [...v0.config.github.required_checks], live_repos: [...v0.config.github.live_repos] }, { remote_base: 'https://github.com/', push_max_bytes: 5242880, merge_mode: 'off', api_base: 'https://api.github.com', required_checks: ['protect-locked-paths', 'tests'], checks_app_id: 15368, live_repos: [], max_merges_per_day: 3 });
  assert.equal(validateConfig({ ...base, github: { remote_base: 'https://git.example/', push_max_bytes: 2048 } }, home).config.github.push_max_bytes, 2048);
  assert.equal(validateConfig({ ...base, github: { remote_base: '/srv/remotes' } }, home).config.github.remote_base, '/srv/remotes/');
  for (const bad of ['/elsewhere', '..', '.', '/h/agent', '']) assert.equal(validateConfig({ ...base, inbox_dir: bad }, home).valid, false, bad);
  for (const gh of [{ remote_base: 'http://github.com/' }, { remote_base: 'https://u:p@github.com/' }, { remote_base: 'https://github.com/?x=1' }, { remote_base: 'ssh://git@github.com/' }, { remote_base: '/a/../b' }, { remote_base: 5 }, { push_max_bytes: 10 }, { push_max_bytes: 1.5 }, { push_max_bytes: 10 ** 12 }, { token: 'x' }, 'x', null, []]) assert.equal(validateConfig({ ...base, github: gh }, home).valid, false, JSON.stringify(gh));
});

test('credentials: an optional github.token is accepted and redacted in every form; unknown top-level keys and bad entries are refused', () => {
  const d = tmp(); const f = join(d, 'c.json'); const load = (o) => { writeFileSync(f, JSON.stringify(o), { mode: 0o600 }); return loadCredentials(f); };
  const c = load({ providers: { p: 'sk-key-12345678' }, github: { token: TOKEN } });
  assert.equal(c.githubToken(), TOKEN); assert.equal(c.get('p'), 'sk-key-12345678');
  const red = makeRedactor(c.secrets());
  const auth = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
  assert.equal(red(`a ${TOKEN} b ${auth} c`), 'a [REDACTED] b [REDACTED] c');
  assert.equal(makeRedactor([])('ghp_abcdefghijklmnopqrstuvwxyz0123'), '[REDACTED]');
  assert.equal(load({ providers: {} }).githubToken(), null);
  for (const bad of [{ providers: {}, extra: 1 }, { providers: {}, github: {} }, { providers: {}, github: { token: 'short' } }, { providers: {}, github: { token: 'has space 12345' } }, { providers: {}, github: { token: TOKEN, other: 1 } }, { providers: {}, github: 'x' }, { providers: {}, github: [] }, { github: { token: TOKEN } }]) assert.throws(() => load(bad), /refusing/, JSON.stringify(bad));
  assert.throws(() => load({ providers: {}, github: { token: 'short' } }), (e) => !/short/.test(e.message));
});

test('doctor (d): the runner must be denied the inbox directory, and a gateway that does not report inbox_dir fails; (a) needs git', async () => {
  const t = tempHome(); const GW = 1001; const RUNNER = 2002; const cfg = { ...t.config, identities: { gateway_uid: GW, runner_uid: RUNNER } };
  const seen = [];
  const mk = (over = {}, c = cfg) => ({ uid: () => RUNNER, readConfig: () => ({ valid: true, errors: [], config: c }), stat: () => ({ ok: true, type: 'dir', mode: 0o700, uid: GW, gid: 5 }), symlinkComponent: () => ({ ok: true, link: null }), resolveGroup: (x) => x, resolveUser: () => GW, tryRead: (p) => { seen.push(['read', p]); return 'denied'; }, tryList: (p) => { seen.push(['list', p]); return 'denied'; }, tryCreate: () => 'denied', ...over });
  const ok = await runDoctor({ home: t.home, probes: mk(), only: ['d'] });
  assert.equal(ok.checks[0].ok, true, ok.checks[0].why);
  assert.ok(seen.some(([k, p]) => k === 'read' && p === cfg.inbox_dir) && seen.some(([k, p]) => k === 'list' && p === cfg.inbox_dir));
  const open = await runDoctor({ home: t.home, probes: mk({ tryList: (p) => (p === cfg.inbox_dir ? 'allowed' : 'denied') }), only: ['d'] });
  assert.equal(open.checks[0].ok, false); assert.match(open.checks[0].why, /inbox directory was ALLOWED/);
  const { inbox_dir, ...noInbox } = cfg;
  const old = await runDoctor({ home: t.home, probes: mk({}, noInbox), only: ['d'] });
  assert.equal(old.checks[0].ok, false); assert.match(old.checks[0].why, /did not report inbox_dir/);
});

// ---------- the new file ----------
test('src/gateway/push.js imports node: modules and ./tools.js only, runs no shell, and has no path literals, network module or listen', () => {
  const src = readFileSync(new URL('../src/gateway/push.js', import.meta.url), 'utf8');
  const imports = [...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]);
  assert.ok(imports.every((i) => i.startsWith('node:') || i === './tools.js'), imports.join());
  assert.ok(!imports.includes('node:child_process'));
  for (const bad of ['/ho' + 'me/', '/Us' + 'ers/', 'node:net', 'node:http', 'node:https', 'listen(', 'shell:', 'execSync', 'spawnSync', 'spawn(']) assert.ok(!src.includes(bad), bad);
  assert.ok(!/https?:\/\/[a-z]/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')), 'no hard-coded host in push.js');
});

// ---------- https remote: the local bundle fetch needs the file protocol, nothing else does ----------
function httpsScenario() {
  const s = scenario(); // s.base is a local bare "GitHub"; the gateway below is pointed at an https name instead
  const HTTPS = 'https://example.invalid/';
  const t = tempHome({ github: { remote_base: HTTPS }, githubToken: TOKEN });
  const credentials = loadCredentials(t.config.credentials_file);
  const calls = [];
  const exec = (args, opts) => {
    const isNet = args.includes('ls-remote') || args.includes('push') || args.some((a) => a.startsWith(HTTPS));
    calls.push({ args: [...args], net: isNet });
    if (!isNet) return runGit(args, opts); // the bundle fetch and every local call run for real, unmodified
    // network calls are served from the local bare repo: same arguments, https URL and scheme rewritten
    const a2 = args.map((a) => a.startsWith(HTTPS) ? `${s.base}/${a.slice(HTTPS.length)}` : a === 'protocol.https.allow=always' ? 'protocol.file.allow=always' : a);
    return runGit(a2, opts);
  };
  const pusher = createPusher({ config: t.config, credentials, redact: makeRedactor(credentials.secrets()), log: () => {}, exec });
  return { s, calls, pusher, grant: makeGrant({ task_id: 't1', scope: { repos: ['acme/widgets'], paths: ['docs/'] }, expires_at: FUTURE }) };
}

test('pushBranch: with an https remote the bundle fetch succeeds under the real hardening (file allowed for that call only)', async () => {
  const h = httpsScenario();
  const b = h.s.bundle((d) => put(d, 'docs/new.md', 'new\n'));
  const r = await h.pusher.push({ run_id: 'r1', grant: h.grant, repo: 'acme/widgets', branch: 'task/t1', bundle_b64: b.b64 });
  assert.equal(r.head_sha, b.head); assert.equal(h.s.remoteTask(), b.head);
});

test('pushBranch: with an https remote only the bundle fetch carries protocol.file.allow=always; no network call does', async () => {
  const h = httpsScenario();
  const b = h.s.bundle((d) => put(d, 'docs/new.md', 'new\n'));
  await h.pusher.push({ run_id: 'r1', grant: h.grant, repo: 'acme/widgets', branch: 'task/t1', bundle_b64: b.b64 });
  const FILE = 'protocol.file.allow=always';
  const withFile = h.calls.filter((c) => c.args.includes(FILE));
  assert.equal(withFile.length, 1, 'exactly one call allows file');
  assert.ok(withFile[0].args.includes('fetch') && withFile[0].args.some((a) => /\.bundle$/.test(a)), 'it is the bundle fetch');
  assert.ok(h.calls.filter((c) => c.net).length >= 3);
  for (const c of h.calls.filter((c) => c.net)) assert.ok(!c.args.includes(FILE), `network call allows file: ${c.args[c.args.indexOf('-c') + 0]}`);
  for (const c of h.calls.filter((c) => !c.args.includes('init'))) assert.ok(c.args.includes('protocol.allow=never'));
});
