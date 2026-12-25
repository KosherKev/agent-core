import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, realpathSync, existsSync, chmodSync, mkdirSync, symlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// The one-command run (specs/one-command-run-spec.md, BOARD N1): deploy/run/agent-task.sh. The VM proof runs it for real; these run it
// with fake id, systemctl, runuser, install, git and a fake gateway install, and check the order of the steps, which user runs each one,
// the refusals, and that it never approves by itself.
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(repo, 'deploy', 'run', 'agent-task.sh');
const text = readFileSync(SCRIPT, 'utf8');
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'agent-task-')));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const MAIN = 'a'.repeat(40);
let n = 0;

function world({ uid = '0', gwActive = true, state = 'mode=live live_repos=KosherKev/agent-core today=0 cap=3 hold=none unknown=0 live=1', approve = 0, runExit = 0, stateError = '', runConfig } = {}) {
  const d = join(tmp, `w${++n}`);
  const bin = join(d, 'bin'); const I = join(d, 'install'); const R = join(d, 'runner'); const S = join(d, 'state'); const H = join(d, 'home');
  const log = join(d, 'log');
  for (const p of [bin, join(I, 'bin'), join(I, 'src', 'gateway'), join(R, 'origin.git'), join(R, 'tasks'), H]) mkdirSync(p, { recursive: true });
  writeFileSync(log, '');
  // what the fake git ls-tree shows on main, for the --path checks
  writeFileSync(join(d, 'tree'), ['100644 blob b1\tdocs/merge-runbook.md', '040000 tree t1\tsrc/knowledge', '100644 blob b2\ttest/knowledge-scrub.test.js', '120000 blob b3\tdocs/link.md', '100644 blob b4\tREADME.md', '040000 tree t2\tdeploy', '040000 tree t3\tdocs'].join('\n') + '\n');
  const sh = (name, body) => { writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  sh('id', `[ "$1" = -u ] && echo ${uid} || /usr/bin/id "$@"`);
  sh('systemctl', `echo "systemctl $*" >>"${log}"; exit ${gwActive ? 0 : 3}`);
  // runuser -u USER -- CMD...: log the user and the command, then run it as the test's own user
  sh('runuser', `[ "$1" = -u ] && [ "$3" = -- ] || exit 90\nu="$2"; shift 3\necho "runuser $u $*" >>"${log}"\nexec "$@"`);
  // install: log, drop -o/-g (the test is not always root)
  sh('install', `echo "install $*" >>"${log}"\na=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) a+=("$1"); shift ;; esac; done\nexec /usr/bin/install "\${a[@]}"`);
  sh('git', `echo "git $*" >>"${log}"\ncase "$*" in *" ls-tree "*) awk -F'\\t' -v p="\${@: -1}" '$2==p' "${join(d, 'tree')}" ;; *"init -q --bare "*) mkdir -p "\${@: -1}" ;; *"bundle create -q "*) : >"\${@: -2:1}" ;; *"rev-parse"*) echo ${MAIN} ;; *" log --no-color "*) printf 'commit %s 2026-12-05 Merge task x\\nM\\tdocs/a.md\\n' ${MAIN} ;; esac\nexit 0`);
  // the fake install: src/run is the real one (makeTask), src/gateway answers the state read, bin/agent logs its arguments
  symlinkSync(join(repo, 'src', 'run'), join(I, 'src', 'run'));
  writeFileSync(join(I, 'src', 'gateway', 'config.js'), `export const loadConfig = () => (${JSON.stringify(stateError === 'config')} ? { valid: false } : { valid: true, config: { github: {}, runs_dir: '.', home: '.' } });\n`);
  writeFileSync(join(I, 'src', 'gateway', 'mergelog.js'), 'export const readHold = () => null; export const scanMerges = () => ({ pending: [], unconfirmed: [], merged: [] }); export const countForDay = () => 0; export const dayKey = () => "x";\n');
  writeFileSync(join(I, 'bin', 'agent'), `const fs = require('fs'); const a = process.argv.slice(2); fs.appendFileSync(${JSON.stringify(log)}, 'agent ' + a.join(' ') + '\\n');
if (a[0] === 'grant') process.exit(${approve});
if (a[0] === 'run') { console.log('agent run: merged (exit ${runExit})'); console.log('report: ${join(d, 'report.txt')}'); process.exit(${runExit}); }\n`);
  writeFileSync(join(d, 'report.txt'), 'LIVE MERGE: PR 9 merged as abc\noutcome: merged  exit: 0\nchanged: M docs/merge-runbook.md\nhand merge: PR 9 passed every check but the tier\nrequest: repo-history: needs git log\nnoise line\n');
  // as on the VM: the runner clones from its own origin.git (proof/step3-real-run/run-config.json); repo stays the default github.com/KosherKev/agent-core
  writeFileSync(join(R, 'run-config.json'), `${JSON.stringify(runConfig ? runConfig(R) : { clone_url: join(R, 'origin.git') })}\n`);
  // the state line the script parses comes from its own node snippet; a stub node prints the scripted line for that one call
  const realNode = process.execPath;
  sh('node', `if [ "$1" = --input-type=module ] && [[ "$3" == *mergelog.js* ]]; then ${stateError === 'merge' ? 'echo error=merge_records' : `echo "${state}"`}; exit 0; fi\nexec "${realNode}" "$@"`);
  const env = { PATH: `${bin}:/usr/bin:/bin`, AGENT_TASK_HISTORY_DIR: join(d, 'history'), AGENT_TASK_RUNS_DIR: join(d, 'runs'), AGENT_TASK_INSTALL: I, AGENT_TASK_NODE: join(bin, 'node'), AGENT_TASK_HOME: H, AGENT_TASK_RUNNER_ROOT: R, AGENT_TASK_STATE: S, HOME: d };
  return { d, I, R, S, log, env, lines: () => readFileSync(log, 'utf8').split('\n').filter(Boolean) };
}
const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
// on a terminal: util-linux `script` gives the child a pty (the approval needs one); -e passes the child's exit code back
const runTty = (w, args) => {
  const r = spawnSync('script', ['-qec', ['/bin/bash', SCRIPT, ...args].map(q).join(' '), '/dev/null'], { encoding: 'utf8', env: w.env, timeout: 60000 });
  return { code: r.status, out: (r.stdout + r.stderr).replace(/\r/g, '') };
};
const runPipe = (w, args) => { const r = spawnSync('/bin/bash', [SCRIPT, ...args], { encoding: 'utf8', env: w.env, timeout: 60000 }); return { code: r.status, out: r.stdout + r.stderr }; };
const GOAL = 'Write one line saying what path.join returns in Node.js 22.';

test('agent-task: the whole run in order, each step as the right user; the approval has no --yes; the summary and the exit code are the run\'s', () => {
  const w = world({ runExit: 0 });
  const r = runTty(w, ['--id', 'q-one', GOAL]);
  assert.equal(r.code, 0, r.out);
  const L = w.lines();
  const at = (re) => { const i = L.findIndex((l) => re.test(l)); assert.ok(i >= 0, `missing ${re} in\n${L.join('\n')}`); return i; };
  const steps = [
    at(/^systemctl is-active --quiet agent-gateway$/),
    at(/^runuser agentgw .*--input-type=module/), // the state read, as the gateway user
    at(/^runuser agentrun .*src\/run\/config\.js/), // clone_url, as the runner
    at(/^git -C .*main\.git fetch -q --no-tags https:\/\/github\.com\/KosherKev\/agent-core\.git \+refs\/heads\/main:refs\/heads\/main$/), // as root
    at(/^runuser agentrun git -C .*origin\.git fetch -q .*main\.bundle \+refs\/heads\/main:refs\/heads\/main$/),
    at(/^runuser agentrun .*AGENT_TASK_ID=q-one /), // makeTask, as the runner
    at(/^runuser agentrun cat -- .*\/tasks\/q-one\/grant\.json$/),
    at(/^runuser agentgw .*bin\/agent grant approve .*\/state\/tasks\/q-one\/grant\.json --spec .*\/state\/tasks\/q-one\/spec\.txt$/),
    at(/^runuser agentrun .*bin\/agent run .*\/tasks\/q-one --gateway-user agentgw$/),
  ];
  assert.deepEqual([...steps].sort((a, b) => a - b), steps, `steps out of order:\n${L.join('\n')}`);
  assert.ok(!L.some((l) => /--yes/.test(l)), 'never approves by itself');
  assert.ok(!L.some((l) => /^runuser agentgw .*bin\/agent (run|merge:|grant revoke)/.test(l)), 'the gateway user only reads state and approves');
  // the task is the real makeTask's, and the approved copy is root's, byte for byte
  for (const f of ['grant.json', 'spec.txt']) assert.equal(readFileSync(join(w.S, 'tasks', 'q-one', f), 'utf8'), readFileSync(join(w.R, 'tasks', 'q-one', f), 'utf8'), f);
  assert.equal(readFileSync(join(w.S, 'tasks', 'q-one', 'spec.txt'), 'utf8'), GOAL);
  assert.equal(JSON.parse(readFileSync(join(w.R, 'tasks', 'q-one', 'grant.json'), 'utf8')).task_id, 'q-one');
  assert.match(r.out, /agent-task: main: a{40}/);
  assert.match(r.out, /agent-task summary: task q-one, exit 0/);
  assert.match(r.out, /LIVE MERGE: PR 9 merged as abc/); assert.match(r.out, /outcome: merged/); assert.match(r.out, /changed: M docs\/merge-runbook\.md/); assert.doesNotMatch(r.out, /noise line/);
  assert.match(r.out, /gateway after: mode=live/);
  assert.ok(existsSync(join(w.S, 'tasks', 'q-one', 'run.log')));
});

test('agent-task: a failed run passes its exit code through; the id defaults to t-<yyyymmdd>-<hhmmss>', () => {
  const w = world({ runExit: 5 });
  const r = runTty(w, [GOAL]);
  assert.equal(r.code, 5, r.out);
  assert.match(r.out, /agent-task summary: task t-\d{8}-\d{6}, exit 5/);
});

test('agent-task: approval refused: stops with "not approved", no run, the task kept for the record', () => {
  const w = world({ approve: 1 });
  const r = runTty(w, ['--id', 'q-no', GOAL]);
  assert.equal(r.code, 1); assert.match(r.out, /not approved; nothing was run/);
  assert.ok(!w.lines().some((l) => / run /.test(l) && /bin\/agent run/.test(l)), 'no run after a refused approval');
  assert.ok(existsSync(join(w.R, 'tasks', 'q-no', 'task.json')));
});

test('agent-task: refusals before anything is written or spent', () => {
  const cases = [
    [{ uid: '1000' }, ['g'], /run as root/, 'tty'],
    [{}, ['g'], /needs a terminal/, 'pipe'],
    [{ gwActive: false }, ['g'], /gateway \(agent-gateway\) is not active/, 'tty'],
    [{ state: 'mode=live live_repos=x today=0 cap=3 hold=on unknown=0 live=1' }, ['g'], /a merge hold is set/, 'tty'],
    [{ state: 'mode=live live_repos=x today=0 cap=3 hold=none unknown=1 live=1' }, ['g'], /unknown outcome is unresolved/, 'tty'],
    [{ state: 'mode=live live_repos=x today=3 cap=3 hold=none unknown=0 live=1' }, ['g'], /today's merge cap is used \(3 of 3/, 'tty'],
    [{ stateError: 'merge' }, ['g'], /could not read the gateway's state \(merge_records\)/, 'tty'],
    [{}, ['--id', 'Bad_Id', 'g'], /task id must be/, 'tty'],
    [{}, ['--id', 'ok-id'], /goal is empty/, 'tty'],
    [{}, ['--id', 'ok-id', '   '], /goal is empty/, 'tty'],
    [{}, ['one', 'two'], /one pair of quotes/, 'tty'],
    [{}, ['--yes', 'g'], /unknown option --yes/, 'tty'],
    [{ runConfig: () => ({}) }, ['g'], /clone_url must be the runner's origin\.git/, 'tty'],
    [{ runConfig: (R) => ({ clone_url: join(R, 'origin.git'), repo: 'gitlab.com/x/y' }) }, ['g'], /repo is not github\.com\/<owner>\/<repo>/, 'tty'],
    [{ runConfig: (R) => ({ clone_url: join(R, 'origin.git'), repo: 'github.com/x/y z' }) }, ['g'], /repo is not github\.com\/<owner>\/<repo>/, 'tty'],
  ];
  for (const [opts, args, re, how] of cases) {
    const w = world(opts);
    const r = how === 'tty' ? runTty(w, args) : runPipe(w, args);
    assert.notEqual(r.code, 0, `${re} ${r.out}`); assert.match(r.out, re);
    const L = w.lines();
    assert.ok(!L.some((l) => /^git |bin\/agent|AGENT_TASK_ID=/.test(l)), `${re}: nothing fetched, made, approved or run\n${L.join('\n')}`);
    assert.ok(!existsSync(join(w.S, 'tasks')), `${re}: nothing written`);
  }
});

test('agent-task: an existing task id is refused; in dry_run the cap is not checked (nothing can merge)', () => {
  const w = world();
  mkdirSync(join(w.R, 'tasks', 'q-dup'));
  const r = runTty(w, ['--id', 'q-dup', GOAL]);
  assert.equal(r.code, 1); assert.match(r.out, /task q-dup already exists/);
  const d = world({ state: 'mode=dry_run live_repos=none today=5 cap=3 hold=none unknown=0 live=0' });
  const r2 = runTty(d, ['--id', 'q-dry', GOAL]);
  assert.equal(r2.code, 0, r2.out);
});

test('agent-task: the script never approves by itself, never edits config, never touches the hold or a resolution; install-service links it', () => {
  const code = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(code, /--yes/);
  assert.doesNotMatch(code, /(?<!run-)config\.json/, "the gateway config is never touched (run-config.json is the runner's)");
  assert.doesNotMatch(code, /bin\/agent"\s+(merge:|grant revoke)/, 'it never runs merge:hold, merge:release, merge:resolve or grant revoke');
  assert.deepEqual(code.match(/"\$N" "\$I\/bin\/agent" [a-z]+/g), ['"$N" "$I/bin/agent" grant', '"$N" "$I/bin/agent" run'], 'two agent commands only: grant approve and run');
  assert.match(code, /grant approve "\$T\/grant\.json" --spec "\$T\/spec\.txt" \|\| die/);
  assert.equal(spawnSync('/bin/bash', ['-n', SCRIPT]).status, 0);
  const inst = readFileSync(join(repo, 'deploy', 'gateway', 'install-service.sh'), 'utf8');
  assert.match(inst, /ln -sfn \/opt\/agent-core-current\/deploy\/run\/agent-task\.sh \/usr\/local\/sbin\/agent-task\.new && mv -Tf \/usr\/local\/sbin\/agent-task\.new \/usr\/local\/sbin\/agent-task/);
  assert.match(inst, /deploy\/run\/agent-task\.sh; do/);
});

test('agent-task --path: the paths reach makeTask; the grant holds them with their tiers; each is checked on the fetched main first', () => {
  const w = world();
  const r = runTty(w, ['--id', 'scoped-one', '--path', 'src/knowledge/', '--path', 'test/knowledge-scrub.test.js', '--path', 'docs/merge-runbook.md', GOAL]);
  assert.equal(r.code, 0, r.out);
  const g = JSON.parse(readFileSync(join(w.S, 'tasks', 'scoped-one', 'grant.json'), 'utf8'));
  assert.deepEqual(g.scope.paths, ['src/knowledge/', 'test/knowledge-scrub.test.js', 'docs/merge-runbook.md']);
  assert.deepEqual(g.allowed_risk_tiers, ['low', 'medium']);
  const L = w.lines();
  const ls = L.findIndex((l) => /^git -C .*main\.git ls-tree refs\/heads\/main -- src\/knowledge$/.test(l));
  const made = L.findIndex((l) => /AGENT_TASK_ID=scoped-one /.test(l));
  assert.ok(ls >= 0 && ls < made, `ls-tree before makeTask\n${L.join('\n')}`);
  // no --path: a scratch task, as before
  const w2 = world();
  assert.equal(runTty(w2, ['--id', 'scratch-two', GOAL]).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(w2.S, 'tasks', 'scratch-two', 'grant.json'), 'utf8')).scope.paths, ['docs/agent-scratch/scratch-two.txt']);
});

test('agent-task --path refusals: bad characters and more than 10 before anything; not on main, wrong kind and a symlink before the task is made; locked, agent-read and root by makeTask; never an approval', () => {
  const early = [
    [['--path', 'docs/a b.md', 'g'], /--path may hold only/],
    [['--path', 'docs/*.md', 'g'], /--path may hold only/],
    [['--path', '', 'g'], /--path may hold only/],
    [[...Array.from({ length: 11 }, (_, i) => ['--path', `docs/f${i}.md`]).flat(), 'g'], /at most 10 --path/],
    [['--path'], /usage/],
  ];
  for (const [args, re] of early) {
    const w = world(); const r = runTty(w, args);
    assert.notEqual(r.code, 0); assert.match(r.out, re);
    assert.ok(!w.lines().some((l) => /^git |bin\/agent|AGENT_TASK_ID=/.test(l)), `${re}: nothing fetched or made`);
  }
  const before = [
    [['--path', 'docs/nope.md', 'g'], /--path docs\/nope\.md is not on main/],
    [['--path', 'docs/merge-runbook.md/', 'g'], /is not a directory on main/],
    [['--path', 'src/knowledge', 'g'], /not a regular file on main \(a directory needs a trailing \/\)/],
    [['--path', 'docs/link.md', 'g'], /not a regular file on main/],
    [['--path', '.', 'g'], /--path \. is not on main/],
  ];
  for (const [args, re] of before) {
    const w = world(); const r = runTty(w, ['--id', 'pre-x', ...args]);
    assert.notEqual(r.code, 0); assert.match(r.out, re);
    assert.ok(!w.lines().some((l) => /bin\/agent|AGENT_TASK_ID=/.test(l)), `${re}: no task, no approval`);
    assert.ok(!existsSync(join(w.R, 'tasks', 'pre-x')), `${re}: no task folder`);
  }
  const byTask = [[['--path', 'deploy/', 'g'], /scope_locked/], [['--path', 'README.md', 'g'], /scope_agent_read/], [['--path', 'docs/', '--path', 'docs/', 'g'], /scope_invalid: a path is listed twice/]];
  for (const [args, re] of byTask) {
    const w = world(); const r = runTty(w, ['--id', 'tk-x', ...args]);
    assert.notEqual(r.code, 0); assert.match(r.out, re); assert.match(r.out, /could not make the task/); assert.doesNotMatch(r.out, /at scopeTiers|Node\.js v/, 'one line, no stack');
    assert.ok(!w.lines().some((l) => /bin\/agent grant/.test(l)), `${re}: no approval`);
    assert.ok(!existsSync(join(w.R, 'tasks', 'tk-x')), `${re}: no task folder`);
  }
});

test('agent-task --hand-merge: a new path may be missing on main; the grant takes tier high; it needs a --path; the summary shows request and hand merge lines', () => {
  const w = world();
  const r = runTty(w, ['--id', 'build-one', '--hand-merge', '--path', 'mcp-servers/next-server/', '--path', 'test/mcp-next-server.test.js', GOAL]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /--path mcp-servers\/next-server\/ is new \(not on main\)/);
  const g = JSON.parse(readFileSync(join(w.S, 'tasks', 'build-one', 'grant.json'), 'utf8'));
  assert.deepEqual(g.scope.paths, ['mcp-servers/next-server/', 'test/mcp-next-server.test.js']); assert.deepEqual(g.allowed_risk_tiers, ['medium', 'high']);
  assert.match(r.out, /^hand merge: PR 9/m); assert.match(r.out, /^request: repo-history: needs git log/m);
  // without the flag the same paths stop before a task exists
  const w2 = world(); const r2 = runTty(w2, ['--id', 'build-two', '--path', 'mcp-servers/next-server/', GOAL]);
  assert.notEqual(r2.code, 0); assert.match(r2.out, /--path mcp-servers\/next-server\/ is not on main/);
  const w3 = world(); const r3 = runTty(w3, ['--id', 'build-three', '--hand-merge', '--path', 'docs/merge-runbook.md', GOAL]);
  assert.notEqual(r3.code, 0); assert.match(r3.out, /hand_merge_unneeded/); assert.ok(!existsSync(join(w3.R, 'tasks', 'build-three')));
  const w4 = world(); const r4 = runTty(w4, ['--hand-merge', GOAL]);
  assert.notEqual(r4.code, 0); assert.match(r4.out, /--hand-merge needs at least one --path/); assert.ok(!w4.lines().some((l) => /^git /.test(l)));
});

test('agent-task writes the history export for repo-history only when its folder exists, root-made, after the fetch', () => {
  const w = world();
  assert.equal(runTty(w, ['--id', 'no-hist', GOAL]).code, 0);
  assert.ok(!existsSync(join(w.d, 'history')), 'no folder, nothing written');
  const w2 = world(); mkdirSync(join(w2.d, 'history'));
  const r = runTty(w2, ['--id', 'with-hist', GOAL]);
  assert.equal(r.code, 0, r.out);
  assert.equal(readFileSync(join(w2.d, 'history', 'history.txt'), 'utf8'), `commit ${MAIN} 2026-12-05 Merge task x\nM\tdocs/a.md\n`);
  assert.match(r.out, /history: .*history\.txt \(1 commits\)/);
  const L = w2.lines();
  assert.ok(L.findIndex((l) => /fetch -q --no-tags/.test(l)) < L.findIndex((l) => /log --no-color --diff-merges=first-parent/.test(l)), 'after the fetch');
  // a symlinked folder is never written through
  const w3 = world(); mkdirSync(join(w3.d, 'elsewhere')); symlinkSync(join(w3.d, 'elsewhere'), join(w3.d, 'history'));
  assert.equal(runTty(w3, ['--id', 'link-hist', GOAL]).code, 0); assert.ok(!existsSync(join(w3.d, 'elsewhere', 'history.txt')));
});

test('agent-task writes the runs export for run-history only when its folder exists, as the runner, before the task is made', () => {
  const w = world();
  assert.equal(runTty(w, ['--id', 'no-runs', GOAL]).code, 0);
  assert.ok(!existsSync(join(w.d, 'runs')), 'no folder, nothing written');
  const w2 = world(); mkdirSync(join(w2.d, 'runs'));
  // the runner's reports: workdir_root defaults to AGENT_HOME/runs-work, so <H>/runs-work/reports; goals from <R>/tasks/<id>/task.json
  const rep = join(w2.d, 'home', 'runs-work', 'reports'); mkdirSync(rep, { recursive: true });
  const old = { run_id: 'run-old', task_id: 'old-task', outcome: 'blocked', exit: 3, started_at: '2026-12-21T09:00:00.000Z', review: { verdict: 'block', reasons: ['too wide'] }, calls: [{ prompt: 'PROMPT TEXT' }], decisions: [] };
  const nu = { run_id: 'run-new', task_id: 'new-task', outcome: 'merged', exit: 0, started_at: '2026-12-24T09:00:00.000Z', merge: { merged: true, pr: 140, merge_commit_sha: 'd'.repeat(40) }, decisions: [] };
  writeFileSync(join(rep, 'run-old.json'), JSON.stringify(old)); writeFileSync(join(rep, 'run-new.json'), JSON.stringify(nu));
  mkdirSync(join(w2.R, 'tasks', 'old-task')); writeFileSync(join(w2.R, 'tasks', 'old-task', 'task.json'), JSON.stringify({ goal: 'Tidy the runbook' }));
  const r = runTty(w2, ['--id', 'with-runs', GOAL]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /runs: .*runs\.jsonl \(2 runs\)/);
  const lines = readFileSync(join(w2.d, 'runs', 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.run_id), ['run-new', 'run-old']);
  assert.equal(lines[0].pr, 140); assert.equal(lines[0].merged, true); assert.equal(lines[1].goal, 'Tidy the runbook'); assert.deepEqual(lines[1].review.reasons, ['too wide']);
  assert.ok(!readFileSync(join(w2.d, 'runs', 'runs.jsonl'), 'utf8').includes('PROMPT TEXT'));
  const L = w2.lines();
  const exp = L.findIndex((l) => /runexport\.js/.test(l));
  assert.match(L.slice(0, exp).filter((l) => /^runuser /.test(l)).at(-1), /^runuser agentrun env /, 'run as the runner, not root');
  assert.ok(exp > L.findIndex((l) => /fetch -q --no-tags/.test(l)), 'after the fetch');
  assert.ok(exp < L.findIndex((l) => /makeTask/.test(l)), 'before the task is made, so the new run is not in it');
  // a symlinked folder is never written through
  const w3 = world(); mkdirSync(join(w3.d, 'elsewhere')); symlinkSync(join(w3.d, 'elsewhere'), join(w3.d, 'runs'));
  assert.equal(runTty(w3, ['--id', 'link-runs', GOAL]).code, 0); assert.ok(!existsSync(join(w3.d, 'elsewhere', 'runs.jsonl')));
  // a failed export keeps the old file and stops nothing
  const w4 = world(); mkdirSync(join(w4.d, 'runs')); writeFileSync(join(w4.d, 'runs', 'runs.jsonl'), 'OLD\n');
  // the runner's export step fails (here: runuser refuses that one command)
  writeFileSync(join(w4.d, 'bin', 'runuser'), `#!/bin/bash\n[ "$1" = -u ] && [ "$3" = -- ] || exit 90\nu="$2"; shift 3\necho "runuser $u $*" >>"${w4.log}"\ncase "$*" in *runexport.js*) exit 1 ;; esac\nexec "$@"\n`);
  const r4 = runTty(w4, ['--id', 'bad-runs', GOAL]);
  assert.equal(r4.code, 0, r4.out); assert.match(r4.out, /runs: not written/); assert.equal(readFileSync(join(w4.d, 'runs', 'runs.jsonl'), 'utf8'), 'OLD\n'); assert.ok(!existsSync(join(w4.d, 'runs', '.runs.jsonl.new')));
});
