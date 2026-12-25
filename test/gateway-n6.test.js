import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, mkdtempSync, symlinkSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempHome, makeGrant } from './gateway-helpers.js';
import { loadConfig } from '../src/gateway/config.js';
import { readCapHolds, writeCapHolds, heldFor, holdsPath } from '../src/gateway/capholds.js';
import { capabilityDisableCommand, capabilityEnableCommand, capabilityListCommand, activeCommit } from '../src/gateway/capcli.js';
import { mergeRevertPlanCommand, mergeNoteCommand } from '../src/gateway/revertcli.js';
import { recordMerge } from '../src/gateway/merge.js';
import { scanMerges } from '../src/gateway/mergelog.js';
import { mergeReportCommand } from '../src/gateway/cli.js';
import { approveGrant } from '../src/gateway/grants.js';
import { definitionHash } from '../src/capability-v2.js';

// N6 (specs/registry-rollback-spec.md): capability holds, capability:list, merge:revert-plan, merge:note and the REVERTED line.

const io = () => { const o = { out: [], err: [] }; return { o, io: { out: (l) => o.out.push(l), err: (l) => o.err.push(l) } }; };
const ctxFor = (t, deps = {}) => { const x = io(); return { x, ctx: { home: t.home, io: x.io, deps } }; };

// ---------- the holds file ----------
test('readCapHolds: no file is no holds; a good file reads back; every other state is not ok (fail closed)', () => {
  const t = tempHome();
  assert.deepEqual(readCapHolds(t.home), { ok: true, holds: [] });
  writeCapHolds(t.home, [{ target: 'repo-history', reason: 'drill', ts: '2026-12-25T00:00:00.000Z' }]);
  assert.equal(statSync(holdsPath(t.home)).mode & 0o777, 0o600);
  assert.deepEqual(readCapHolds(t.home).holds, [{ target: 'repo-history', reason: 'drill', ts: '2026-12-25T00:00:00.000Z' }]);
  const bad = ['not json', '[]', '{"schema_version":"2","holds":[]}', '{"schema_version":"1"}', '{"schema_version":"1","holds":[],"x":1}', '{"schema_version":"1","holds":[{"target":"Bad Target","reason":"r","ts":"t"}]}', '{"schema_version":"1","holds":[{"target":"a1","reason":"r","ts":"t","extra":1}]}', '{"schema_version":"1","holds":[{"target":"ab","reason":5,"ts":"t"}]}'];
  for (const b of bad) { writeFileSync(holdsPath(t.home), b); assert.equal(readCapHolds(t.home).ok, false, b); }
  const t2 = tempHome(); const real = join(t2.home, 'real.json'); writeFileSync(real, '{"schema_version":"1","holds":[]}'); symlinkSync(real, holdsPath(t2.home));
  assert.equal(readCapHolds(t2.home).ok, false, 'a symlink is refused');
  assert.equal(readCapHolds('/nonexistent-home-xyz').ok, true, 'a missing home has no file');
  assert.deepEqual(readCapHolds(t.home, { stat: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } }), { ok: false });
  assert.throws(() => writeCapHolds(t.home, [{ target: '../x', reason: 'r', ts: 't' }]));
});

test('heldFor: a server hold stops all its tools; a tool hold stops that tool only', () => {
  const holds = [{ target: 'repo-history', reason: 'r', ts: 't' }, { target: 'docs-search.read_doc', reason: 'r', ts: 't' }];
  assert.equal(heldFor(holds, 'repo-history.recent_commits').target, 'repo-history');
  assert.equal(heldFor(holds, 'docs-search.read_doc').target, 'docs-search.read_doc');
  assert.equal(heldFor(holds, 'docs-search.search_docs'), null);
  assert.equal(heldFor(holds, 'repo-historyx.recent_commits'), null);
  assert.equal(heldFor([], 'a.b'), null);
});

// ---------- capability:disable / enable / list ----------
const TOOL = { name: 'recent_commits', description: 'd', inputSchema: { type: 'object' } };
const PIN1 = '1'.repeat(40); const PIN2 = '2'.repeat(40);
function mcpWorld({ active = PIN1, onDisk = [PIN1, PIN2], reg = true } = {}) {
  const t = tempHome();
  const base = mkdtempSync(join(tmpdir(), 'n6-'));
  const caps = join(base, 'caps'); mkdirSync(join(caps, 'repo-history'), { recursive: true });
  const m = { schema_version: '2', name: 'repo-history.recent_commits', origin: { kind: 'mcp', server_id: 'repo-history', pinned_commit: PIN1 }, definition_hash: definitionHash(TOOL), tool_definition: TOOL };
  writeFileSync(join(caps, 'repo-history', 'recent_commits.json'), JSON.stringify(m));
  writeFileSync(join(base, 'registry.json'), JSON.stringify({ schema_version: '2', entries: reg ? [{ server_id: 'repo-history', pinned_commit: PIN1, definition_hash: m.definition_hash }] : [] }));
  writeFileSync(join(base, 'scopes.json'), JSON.stringify({ schema_version: '2', scopes: [] }));
  const raw = JSON.parse(readFileSync(join(t.home, 'config.json'), 'utf8'));
  raw.mcp = { gid: process.getgid(), socket_root: join(base, 'run'), capabilities_dir: caps, registry_file: join(base, 'registry.json'), scopes_file: join(base, 'scopes.json') };
  writeFileSync(join(t.home, 'config.json'), JSON.stringify(raw), { mode: 0o600 });
  const codeRoot = join(base, 'code'); for (const c of onDisk) mkdirSync(join(codeRoot, 'repo-history', c), { recursive: true });
  const unitDir = join(base, 'units'); mkdirSync(unitDir);
  if (active) writeFileSync(join(unitDir, 'agent-mcp-repo-history.service'), `[Service]\nExecStart=/opt/agent-core-node /opt/agent-mcp/shim/${'f'.repeat(64)}/shim.mjs /opt/agent-core-node /opt/agent-mcp/repo-history/${active}/server.mjs /opt/agent-docs/h\n`);
  return { t: { ...t, config: loadConfig(t.home).config }, base, codeRoot, unitDir, hash: m.definition_hash };
}

test('capability:disable and enable: record and remove one hold; usage errors; nothing changes on a duplicate; the reason is cleaned', async () => {
  const t = tempHome();
  let r = ctxFor(t); assert.equal(await capabilityDisableCommand(['repo-history', '--reason', 'N6 drill\u0007'], r.ctx), 0);
  assert.match(r.x.o.out[0], /^switched off: repo-history \(N6 drill\?\); calls are refused with capability_disabled from now on$/);
  r = ctxFor(t); assert.equal(await capabilityDisableCommand(['repo-history', '--reason', 'again'], r.ctx), 0); assert.match(r.x.o.out[0], /already switched off/);
  assert.equal(readCapHolds(t.home).holds.length, 1);
  for (const argv of [[], ['repo-history'], ['repo-history', '--reason'], ['repo-history', '--reason', ''], ['Bad', '--reason', 'x'], ['--reason', 'x', 'repo-history'], ['repo-history', '--reason', 'x', 'y']]) { const q = ctxFor(t); assert.equal(await capabilityDisableCommand(argv, q.ctx), 64, argv.join(' ')); }
  r = ctxFor(t); assert.equal(await capabilityDisableCommand(['repo-history.recent_commits', '--reason', 'tool'], r.ctx), 0);
  r = ctxFor(t); assert.equal(await capabilityEnableCommand(['repo-history.recent_commits'], r.ctx), 0); assert.match(r.x.o.out[0], /switched back on: repo-history\.recent_commits \(but it is still off through the hold on repo-history\)/);
  r = ctxFor(t); assert.equal(await capabilityEnableCommand(['repo-history.commit_files'], r.ctx), 0); assert.match(r.x.o.out[0], /has no hold of its own; nothing changed \(it is still off through the hold on repo-history\)/);
  r = ctxFor(t); assert.equal(await capabilityEnableCommand(['repo-history'], r.ctx), 0); assert.equal(r.x.o.out[0], 'switched back on: repo-history');
  assert.deepEqual(readCapHolds(t.home).holds, []);
  writeFileSync(holdsPath(t.home), 'garbage');
  r = ctxFor(t); assert.equal(await capabilityDisableCommand(['repo-history', '--reason', 'x'], r.ctx), 1); assert.match(r.x.o.err[0], /cannot be read/);
  r = ctxFor(t); assert.equal(await capabilityEnableCommand(['repo-history'], r.ctx), 1);
  assert.equal(readFileSync(holdsPath(t.home), 'utf8'), 'garbage', 'an unreadable file is never overwritten');
});

test('capability commands are for the gateway user only', async () => {
  const t = tempHome();
  for (const f of [() => capabilityDisableCommand(['a1', '--reason', 'x'], ctxFor(t, { getuid: () => 99999 }).ctx), () => capabilityEnableCommand(['a1'], ctxFor(t, { getuid: () => 99999 }).ctx), () => capabilityListCommand([], ctxFor(t, { getuid: () => 99999 }).ctx)]) assert.equal(await f(), 1);
  assert.equal(existsSync(holdsPath(t.home)), false);
});

test('capability:list: the active commit with a star, both folders on disk, the pin, the hash, the registry entry, holds and calls used', async () => {
  const w = mcpWorld();
  const grant = { ...makeGrant({ task_id: 'n6list', expires_at: '2099-01-01T00:00:00Z' }), schema_version: '2', capabilities: [{ name: 'repo-history.recent_commits', definition_hash: w.hash, max_calls: 5 }] };
  approveGrant({ dir: w.t.config.grants_dir, grant });
  writeCapHolds(w.t.home, [{ target: 'repo-history.recent_commits', reason: 'drill', ts: '2026-12-25T00:00:00Z' }]);
  const r = ctxFor(w.t, { codeRoot: w.codeRoot, unitDir: w.unitDir });
  assert.equal(await capabilityListCommand([], r.ctx), 0, r.x.o.err.join());
  const text = r.x.o.out.join('\n');
  assert.match(text, /^holds: repo-history\.recent_commits \(drill, since 2026-12-25T00:00:00Z\)$/m);
  assert.match(text, new RegExp(`^server repo-history: active ${PIN1}  on disk: ${PIN1}\\* ${PIN2}$`, 'm'));
  assert.match(text, new RegExp(`^  repo-history\\.recent_commits: pinned ${PIN1}  hash ${w.hash}  registry yes  calls used 0  OFF \\(tool hold\\)$`, 'm'));
  assert.doesNotMatch(text, /DIFFERS/);
});

test('capability:list warns when the running commit is not the pin, and shows a missing registry entry and a missing unit', async () => {
  const w = mcpWorld({ active: PIN2, reg: false });
  const r = ctxFor(w.t, { codeRoot: w.codeRoot, unitDir: w.unitDir });
  assert.equal(await capabilityListCommand([], r.ctx), 0);
  const text = r.x.o.out.join('\n');
  assert.match(text, /registry NO/); assert.match(text, /ACTIVE COMMIT DIFFERS FROM THE PIN \(a changed definition ends in capability_drift; an unchanged one runs the other commit's code\)/);
  const w2 = mcpWorld({ active: null, onDisk: [] });
  const r2 = ctxFor(w2.t, { codeRoot: w2.codeRoot, unitDir: w2.unitDir });
  assert.equal(await capabilityListCommand([], r2.ctx), 0);
  assert.match(r2.x.o.out.join('\n'), /^server repo-history: active no unit  on disk: none$/m);
  const t3 = tempHome(); const r3 = ctxFor(t3); assert.equal(await capabilityListCommand([], r3.ctx), 0); assert.match(r3.x.o.out.join('\n'), /mcp: off/);
  writeFileSync(holdsPath(w.t.home), '{'); const r4 = ctxFor(w.t, { codeRoot: w.codeRoot, unitDir: w.unitDir }); await capabilityListCommand([], r4.ctx);
  assert.match(r4.x.o.out[0], /holds: FILE UNREADABLE: every capability call is refused/);
});

test('activeCommit reads only the 40-hex folder of this server in ExecStart', () => {
  assert.equal(activeCommit(`x\nExecStart=/n /opt/agent-mcp/shim/s/shim.mjs /n /opt/agent-mcp/repo-history/${PIN1}/server.mjs\n`, 'repo-history'), PIN1);
  assert.equal(activeCommit(`ExecStart=/n /opt/agent-mcp/docs-search/${PIN1}/server.mjs`, 'repo-history'), null);
  assert.equal(activeCommit('ExecStart=/n /opt/agent-mcp/repo-history/abc/server.mjs', 'repo-history'), null);
  assert.equal(activeCommit('no exec line', 'repo-history'), null);
});

// ---------- merge:revert-plan / merge:note / the report ----------
const REPO = 'acme/widgets'; const MERGE = 'a'.repeat(40); const PARENT = 'b'.repeat(40); const REVERT = 'c'.repeat(40); const TIP = 'd'.repeat(40);
function mergedRun(t, runId = 'run-n6-1') {
  recordMerge(t.config.runs_dir, runId, { kind: 'merge_attempt', run_id: runId, repo: REPO, pr: 41, head_sha: 'e'.repeat(40), ts: '2026-12-25T01:00:00.000Z' });
  recordMerge(t.config.runs_dir, runId, { kind: 'merge_result', run_id: runId, merged: true, merge_commit_sha: MERGE, prev_main_sha: PARENT, ts: '2026-12-25T01:00:05.000Z' });
  return runId;
}
const locked = (text) => ({ type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') });
function fakeGh(over = {}) {
  const calls = [];
  const gh = {
    getPull: async (repo, n) => { calls.push(['getPull', repo, n]); return over.pull ?? { merged: true, merge_commit_sha: MERGE, state: 'closed', merged_by: { login: 'bot' } }; },
    getCommit: async (repo, sha) => { calls.push(['getCommit', sha]); if (sha === MERGE) return { sha, parents: [{ sha: PARENT }, { sha: 'e'.repeat(40) }] }; if (over.commit) return over.commit(sha); return { sha, commit: { message: `Revert "Merge task"\n\nThis reverts commit ${MERGE}, reversing\nchanges made to ${PARENT}.` } }; },
    compare: async (repo, a, b) => { calls.push(['compare', a, b]); if (a === PARENT && b === MERGE) return { files: over.files ?? [{ filename: 'docs/agent-scratch/n6.txt' }] }; if (a === MERGE) return { status: over.after ?? 'ahead' }; return { status: over.onMain ?? 'ahead' }; },
    getRepo: async () => ({ default_branch: 'main' }),
    getBranchTip: async () => ({ commit: { sha: TIP } }),
    getLockedPathsFile: async () => locked(over.lockList ?? 'src/gateway/\nconfig/\n'),
    createPull: async () => { throw new Error('must not write'); },
    mergePull: async () => { throw new Error('must not write'); },
  };
  return { gh, calls };
}

test('merge:revert-plan: checks the merge on GitHub and prints the exact commands; locked files say an operator merges; writes nothing', async () => {
  const t = tempHome(); const run = mergedRun(t);
  const before = readFileSync(join(t.config.runs_dir, `${run}.merges.jsonl`), 'utf8');
  const { gh, calls } = fakeGh();
  let r = ctxFor(t, { github: gh });
  assert.equal(await mergeRevertPlanCommand([run], r.ctx), 0, r.x.o.err.join());
  const out = r.x.o.out.join('\n');
  assert.match(out, new RegExp(`^revert plan for run ${run}: acme/widgets PR #41, merged as ${MERGE} \\(checked on GitHub just now\\)$`, 'm'));
  assert.match(out, /^files changed: 1; locked paths among them: no$/m);
  assert.match(out, new RegExp(`^  git revert --no-edit -m 1 ${MERGE}$`, 'm')); assert.match(out, /^  git switch -c revert-aaaaaaa origin\/main$/m);
  assert.match(out, /merge it with a merge commit\. Never through the gateway\./);
  assert.match(out, new RegExp(`agent merge:note ${run} --reverted-by <the revert commit sha`));
  assert.ok(calls.every(([m]) => ['getPull', 'getCommit', 'compare'].includes(m)));
  assert.equal(readFileSync(join(t.config.runs_dir, `${run}.merges.jsonl`), 'utf8'), before, 'nothing written');
  r = ctxFor(t, { github: fakeGh({ files: [{ filename: 'src/gateway/api.js' }, { filename: 'docs/x.md' }] }).gh });
  assert.equal(await mergeRevertPlanCommand([run], r.ctx), 0);
  assert.match(r.x.o.out.join('\n'), /locked paths among them: YES: src\/gateway\/api\.js/); assert.match(r.x.o.out.join('\n'), /an operator with bypass merges it/);
});

test('merge:revert-plan refuses: no recorded merge, a PR GitHub says is not merged, another merge sha, usage errors', async () => {
  const t = tempHome(); const run = mergedRun(t);
  let r = ctxFor(t, { github: fakeGh().gh }); assert.equal(await mergeRevertPlanCommand(['run-other'], r.ctx), 1); assert.match(r.x.o.err[0], /has no recorded merge/);
  r = ctxFor(t, { github: fakeGh({ pull: { merged: false } }).gh }); assert.equal(await mergeRevertPlanCommand([run], r.ctx), 1); assert.match(r.x.o.err[0], /not merged; refusing/);
  r = ctxFor(t, { github: fakeGh({ pull: { merged: true, merge_commit_sha: 'f'.repeat(40) } }).gh }); assert.equal(await mergeRevertPlanCommand([run], r.ctx), 1); assert.match(r.x.o.err[0], /differs from the gateway record/);
  for (const argv of [[], ['../x'], [run, 'extra']]) { const q = ctxFor(t, { github: fakeGh().gh }); assert.equal(await mergeRevertPlanCommand(argv, q.ctx), 64); }
});

test('merge:note: a verified revert writes one revert_note line; merge:report shows REVERTED by; a second note writes nothing; the daily count is unchanged', async () => {
  const t = tempHome(); const run = mergedRun(t);
  const before = scanMerges(t.config.runs_dir).merged.length;
  let r = ctxFor(t, { github: fakeGh().gh, now: () => Date.parse('2026-12-25T02:00:00Z') });
  assert.equal(await mergeNoteCommand([run, '--reverted-by', REVERT], r.ctx), 0, r.x.o.err.join());
  assert.match(r.x.o.out[0], new RegExp(`reverted by ${REVERT} \\(verified on GitHub\\)`));
  const lines = readFileSync(join(t.config.runs_dir, `${run}.merges.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.at(-1), { kind: 'revert_note', run_id: run, merge_commit_sha: MERGE, reverted_by: REVERT, verified: true, noted_by: 'operator', ts: '2026-12-25T02:00:00.000Z' });
  const scan = scanMerges(t.config.runs_dir); assert.equal(scan.merged.length, before); assert.equal(scan.merged[0].reverted_by, REVERT);
  r = ctxFor(t, { github: fakeGh().gh }); assert.equal(await mergeNoteCommand([run, '--reverted-by', REVERT], r.ctx), 0); assert.match(r.x.o.out[0], /already recorded as reverted/);
  assert.equal(readFileSync(join(t.config.runs_dir, `${run}.merges.jsonl`), 'utf8').trim().split('\n').length, lines.length);
  const rep = ctxFor(t, { github: fakeGh().gh });
  assert.equal(await mergeReportCommand([], rep.ctx), 0);
  assert.match(rep.x.o.out.join('\n'), new RegExp(`^LIVE MERGE: run ${run}  acme/widgets PR 41  merge_commit_sha ${MERGE}  prev_main_sha ${PARENT}  2026-12-25T01:00:05.000Z  REVERTED by ${REVERT} \\(verified\\)$`, 'm'));
});

test('merge:note refuses and writes nothing: a message that reverts another commit, a revert before the merge, a revert not on main, the merge sha itself, GitHub down', async () => {
  const t = tempHome(); const run = mergedRun(t);
  const file = join(t.config.runs_dir, `${run}.merges.jsonl`); const before = readFileSync(file, 'utf8');
  const cases = [
    [fakeGh({ commit: () => ({ commit: { message: `This reverts commit ${'9'.repeat(40)}.` } }) }).gh, /does not say "This reverts commit/],
    [fakeGh({ after: 'behind' }).gh, /does not come after the merge commit/],
    [fakeGh({ onMain: 'diverged' }).gh, /not on the default branch yet/],
    [fakeGh({ pull: { merged: false } }).gh, /not merged/],
    [{ ...fakeGh().gh, getCommit: async () => { throw new Error('down'); } }, /could not read that commit/],
  ];
  for (const [gh, re] of cases) { const r = ctxFor(t, { github: gh }); assert.equal(await mergeNoteCommand([run, '--reverted-by', REVERT], r.ctx), 1); assert.match(r.x.o.err[0], re); assert.match(r.x.o.err[0], /nothing written/); }
  let r = ctxFor(t, { github: fakeGh().gh }); assert.equal(await mergeNoteCommand([run, '--reverted-by', MERGE], r.ctx), 1); assert.match(r.x.o.err[0], /the merge commit itself/);
  for (const argv of [[run], [run, '--reverted-by'], [run, '--reverted-by', 'abc'], [run, '--revert', REVERT], ['../x', '--reverted-by', REVERT]]) { r = ctxFor(t, { github: fakeGh().gh }); assert.equal(await mergeNoteCommand(argv, r.ctx), 64, argv.join(' ')); }
  r = ctxFor(t, { github: fakeGh().gh, getuid: () => 99999 }); assert.equal(await mergeNoteCommand([run, '--reverted-by', REVERT], r.ctx), 1);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('a revert_note for another merge sha does not mark this merge', () => {
  const t = tempHome(); const run = mergedRun(t);
  recordMerge(t.config.runs_dir, run, { kind: 'revert_note', run_id: run, merge_commit_sha: '9'.repeat(40), reverted_by: REVERT, verified: true, ts: 'x' });
  assert.equal(scanMerges(t.config.runs_dir).merged[0].reverted_by, undefined);
});
