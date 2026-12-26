import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, unlinkSync, rmSync, copyFileSync, lstatSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as gatewayRequest } from '../gateway/client.js';
import { discoveryPath, readDiscovery } from '../gateway/discovery.js';
import { makeRedactor } from '../builder-redact.js';
import { makeRunConfig } from './config.js';
import { checkTask, loadTask, TASK_ID } from './task.js';
import { runBuilder, HAND_MERGE_MAX_TOKENS } from './builder.js';
import { checkScopeInClone, checkChanges, lockedEntries, parseRaw, parseKind, jsModes, SCOPE_LIMITS } from './scope.js';
import { writeReport } from './report.js';

// LIVE (6) is no longer returned: a live run is polled like a dry run and a confirmed merge exits OK. The value stays reserved.
export const EXIT = Object.freeze({ OK: 0, FAILED: 1, REFUSED: 2, BLOCKED: 3, GRANT_LIMIT: 4, UNKNOWN: 5, LIVE: 6 });
const GRANT_CODES = new Set(['budget', 'tool_calls', 'grant_expired', 'grant_revoked']);
const LOST_CODES = new Set(['run_not_open', 'request_outcome_unknown']);
// requestMerge refusals made before any merge call: the decision is asked again, within ci_max_decisions.
const MERGE_RETRY = new Set(['busy', 'decision_changed']);
const NO_RETRY_REVIEW = new Set(['overseer_cap_reached', 'same_vendor', 'runner_vendor_unknown', 'no_price', 'overseer_not_configured', 'credential']);
const CI_PENDING = /^(not_completed:|required_check_missing_or_not_successful:)/;
// A pull request lookup that failed or came back empty is retried like pending CI: `no_open_pr` and the `pulls_*` / `pr_*` GitHub errors
// can be a lagging or failed read, not a real problem. Real ones (more_than_one_open_pr, draft_or_unknown, a base, repo or head mismatch) stay terminal.
const PR_TRANSIENT = /^(no_open_pr|pulls_|pr_)/;
const detailText = (c) => String(c?.detail ?? '');
/** The failed checks of one decision, as { name, detail } with the detail cleaned to one short printable ASCII line, for the report. */
export const failingDetails = (failing) => failing.map((c) => ({ name: String(c.name), detail: detailText(c).replace(/[\r\n]+/g, ' ').replace(/[^\x20-\x7e]/g, '?').slice(0, 160) }));
/** True when every failing check is a reason to ask again: CI still running, or the pull request lookup failed or was empty (and what follows from it). */
export function decisionPending(failing) {
  const pr = failing.find((c) => c.name === 'pr');
  const prTransient = !!pr && detailText(pr).split(', ').every((x) => PR_TRANSIENT.test(x));
  const ci = failing.find((c) => c.name === 'checks');
  const ciPending = !!ci && detailText(ci).split('; ').every((x) => CI_PENDING.test(x));
  const allowed = (c) => (c.name === 'pr' && prTransient) || (c.name === 'checks' && ciPending)
    || (c.name === 'up_to_date' && (/blocked by rules|retry/.test(detailText(c)) || (prTransient && detailText(c) === 'no_pr')));
  return failing.length > 0 && failing.every(allowed) && (prTransient || ciPending);
}

/** run_tests (specs/run-tests-spec.md R1, R4): the files a test run sends, which are the run's scoped files as they are now in its clone. Regular files
 * only (no links), at most 50 files and 400000 bytes; more is refused with files_too_large so the model can narrow its scope or files. */
export const TEST_FILES_LIMITS = Object.freeze({ MAX_FILES: 50, MAX_BYTES: 400_000 });
export function scopedFiles(workdir, scope) {
  const out = {}; let bytes = 0; let count = 0;
  const tooMany = () => Object.assign(new Error(`the scoped files are over ${TEST_FILES_LIMITS.MAX_FILES} files or ${TEST_FILES_LIMITS.MAX_BYTES} bytes`), { code: 'files_too_large' });
  const add = (rel) => {
    const st = lstatSync(join(workdir, rel));
    if (!st.isFile()) return;
    count += 1; bytes += st.size;
    if (count > TEST_FILES_LIMITS.MAX_FILES || bytes > TEST_FILES_LIMITS.MAX_BYTES) throw tooMany();
    out[rel] = readFileSync(join(workdir, rel), 'utf8');
  };
  const walk = (rel) => {
    for (const n of readdirSync(join(workdir, rel)).sort()) {
      if (n === '.git' || n === 'node_modules' || n === '.agent-runs') continue;
      const r = `${rel}/${n}`; const st = lstatSync(join(workdir, r));
      if (st.isDirectory()) walk(r); else if (st.isFile()) add(r);
    }
  };
  for (const e of scope) {
    const rel = e.replace(/\/+$/, '');
    if (!existsSync(join(workdir, rel))) continue;
    const st = lstatSync(join(workdir, rel));
    if (e.endsWith('/') && st.isDirectory()) walk(rel); else if (st.isFile()) add(rel);
  }
  return out;
}
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '');
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const defaultPidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const defaultGit = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 64 * 1024 * 1024 }).trim();

// ------------------------------------------------------------------ the single-run lock
function readLock(file) {
  let o; try { o = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
  if (!o || typeof o !== 'object' || !Number.isSafeInteger(o.pid) || o.pid < 1 || typeof o.run_id !== 'string' || typeof o.started_at !== 'string') return null;
  return o;
}

/** Take the lock with an exclusive create. A live holder is never displaced; a dead holder is replaced and named; anything unreadable refuses. */
export function acquireLock(file, info, pidAlive = defaultPidAlive) {
  const mine = JSON.stringify(info) + '\n';
  const make = () => { writeFileSync(file, mine, { flag: 'wx', mode: 0o600 }); };
  try { make(); return { ok: true }; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const h = readLock(file);
  if (!h) return { ok: false, code: 'run_lock_unreadable' };
  if (pidAlive(h.pid)) return { ok: false, code: 'run_locked', holder: h.run_id };
  try { unlinkSync(file); make(); } catch (e) { if (e.code === 'EEXIST') return { ok: false, code: 'run_locked', holder: null }; throw e; }
  return { ok: true, takeover: { run_id: h.run_id, started_at: h.started_at } };
}

/** Remove the lock only if it still names this run. */
export function releaseLock(file, runId) {
  const h = readLock(file);
  if (h && h.run_id === runId) { try { unlinkSync(file); } catch { /* already gone */ } }
}

// ------------------------------------------------------------------ the loop
/**
 * One task in, one report out. `task` is a task directory path or a parsed task.json. `deps` carries the doctor result and the
 * injectable pieces (request, now, sleep, pidAlive, git, redact) so tests never touch the system. The loop ends at a recorded decision.
 */
export async function runTask({ task, config = makeRunConfig(), deps = {} }) {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const git = deps.git ?? defaultGit;
  const send = deps.request ?? gatewayRequest;
  const redact = deps.redact ?? makeRedactor(deps.secret ?? null);
  const startedMs = now();
  const rep = { run_id: null, task_id: null, outcome: 'refused', exit: EXIT.REFUSED, started_at: new Date(startedMs).toISOString(), ended_at: null, goal_sha256: null, base_sha: null, head_sha: null, calls: [], decisions: [], final_decision: null, review: null, stop: null, notes: [], journal_errors: 0 };
  const paths = [config.workdir_root, config.socket_dir, process.cwd(), process.env.HOME].filter(Boolean);
  const finishReport = () => {
    rep.ended_at = new Date(now()).toISOString();
    if (!config.workdir_root) return { clean: rep, files: null };
    const w = writeReport(join(config.workdir_root, 'reports'), rep, { redact, paths });
    return { clean: w.clean, files: { json: w.json, text: w.text } };
  };
  const result = (exit, outcome, stop) => {
    rep.exit = exit; rep.outcome = outcome; if (stop) rep.stop = stop;
    const { clean, files } = finishReport();
    return { exit, outcome, report: clean, files };
  };

  if (typeof deps.doctor !== 'function') { rep.stop = { code: 'doctor_missing', detail: 'no doctor result supplied; refusing (fail closed)' }; return result(EXIT.REFUSED, 'refused'); }
  let dr; try { dr = await deps.doctor(); } catch { dr = null; }
  if (!dr || dr.ok !== true || dr.partial) return result(EXIT.REFUSED, 'refused', { code: 'doctor_failed', detail: 'the boundary checks did not pass' });
  if (!config.workdir_root || !config.socket_dir) return result(EXIT.REFUSED, 'refused', { code: 'config_incomplete', detail: 'workdir_root and socket_dir are required' });

  // 1. the single-run lock
  const peekId = (() => { try { const d = typeof task === 'string' ? JSON.parse(readFileSync(join(task, 'task.json'), 'utf8')) : task; const id = d?.grant?.task_id ?? d?.task_id; return TASK_ID.test(id) ? id : 'unknown'; } catch { return 'unknown'; } })();
  const runId = `run-${peekId}-${stamp(startedMs)}`;
  rep.run_id = runId; rep.task_id = peekId;
  mkdirSync(config.workdir_root, { recursive: true, mode: 0o700 });
  const lockFile = join(config.workdir_root, 'agent-run.lock');
  const lock = acquireLock(lockFile, { pid: process.pid, run_id: runId, started_at: new Date(startedMs).toISOString(), task_id: peekId }, deps.pidAlive ?? defaultPidAlive);
  if (!lock.ok) return result(EXIT.REFUSED, 'refused', { code: lock.code, detail: lock.holder ? `another run holds the lock: ${lock.holder}` : 'the lock could not be taken; a human checks it' });
  if (lock.takeover) { rep.lock_takeover = lock.takeover; rep.notes.push(`stale lock from run ${lock.takeover.run_id} replaced`); }
  try {
    return await runLocked();
  } catch (e) {
    rep.notes.push(`unexpected error: ${e && e.message ? e.message : String(e)}`);
    return result(EXIT.FAILED, 'failed', { code: 'internal_error', detail: 'unexpected error in the loop' });
  } finally { releaseLock(lockFile, runId); }

  async function runLocked() {
    // 2. the task
    const loaded = typeof task === 'string' ? loadTask(task, config) : checkTask(task, config);
    if (!loaded.ok) return result(EXIT.REFUSED, 'refused', { code: loaded.reason.split(':')[0], detail: loaded.reason });
    const t = loaded.task;
    // a hand-merge task (N5): its grant allows tier high, which the gateway never merges; makeTask allows it only with --hand-merge
    const handMerge = t.kind === 'scoped' && t.grant.allowed_risk_tiers.includes('high');
    rep.task_id = t.task_id; rep.goal_sha256 = t.goal_sha256;

    // 3. the gateway
    const disc = readDiscovery(discoveryPath(config.socket_dir));
    if (!disc) return result(EXIT.REFUSED, 'refused', { code: 'gateway_unreachable', detail: 'no valid discovery file' });
    let gone = false; // set when nothing more may be sent to the gateway
    const call = async (method, params, timeoutMs = config.call_timeout_ms) => {
      try {
        const r = await send(disc.socket_path, method, params, { timeoutMs });
        if (r && r.ok === true) { rep.calls.push({ method }); return { ok: true, result: r.result }; }
        const code = typeof r?.error?.code === 'string' ? r.error.code : 'unknown';
        rep.calls.push({ method, code });
        return { ok: false, error: { code, message: String(r?.error?.message ?? '').slice(0, 300) } };
      } catch (e) {
        rep.calls.push({ method, code: 'transport' });
        return { transport: true, message: String(e && e.message ? e.message : e).slice(0, 200) };
      }
    };
    const ping = await call('ping', {});
    if (!ping.ok || (ping.result?.instance_id !== undefined && ping.result.instance_id !== disc.instance_id)) return result(EXIT.REFUSED, 'refused', { code: 'gateway_unreachable', detail: 'ping failed or the instance does not match the discovery file' });

    // 4. the workdir
    const workdir = join(config.workdir_root, runId);
    try {
      git(['clone', '--quiet', '--', config.clone_url, workdir]);
      rep.base_sha = git(['rev-parse', 'origin/main'], workdir);
      git(['checkout', '-q', '-b', t.branch, 'origin/main'], workdir);
    } catch { return result(EXIT.FAILED, 'failed', { code: 'clone_failed', detail: 'could not prepare the workdir' }); }
    if (t.kind === 'scratch' && existsSync(join(workdir, t.target))) return result(EXIT.REFUSED, 'refused', { code: 'target_exists', detail: 'the scratch file already exists on main' });
    // a scoped task: every path exists on main as the kind it says (file, or dir/), and none is locked there (the gateway reads the list at the base)
    if (t.kind === 'scoped') {
      const sc = checkScopeInClone(t.scope, workdir, lockedEntries(workdir), { allowMissing: handMerge });
      if (!sc.ok) return result(EXIT.REFUSED, 'refused', { code: sc.code, detail: sc.detail });
    }

    // 5. openRun
    const open = await call('openRun', { run_id: runId, grant: t.grant, provider: config.provider, model: config.model });
    if (open.transport) { rep.unknown_at = 'openRun'; return result(EXIT.UNKNOWN, 'failed', { code: 'outcome_unknown', detail: 'outcome unknown at openRun' }); }
    // grant_not_approved, invalid_grant and run_exists are the expected refusals; any other openRun error also stops before a run exists.
    if (!open.ok) return result(EXIT.REFUSED, 'refused', { code: open.error.code, detail: open.error.message });

    // 6. the journal
    let jn = 0;
    const journal = async (fields) => {
      if (gone) return;
      jn += 1;
      const r = await call('journalAppend', { run_id: runId, entry: { schema_version: '1', id: `${runId}:j${jn}`, run_id: runId, at: new Date(now()).toISOString(), ...fields } });
      if (!r.ok) rep.journal_errors += 1;
    };
    const attempt = (tried, outcome, reason) => journal({ kind: 'attempt', tried: String(tried).slice(0, 200), outcome, reason: String(reason || outcome).slice(0, 300) });
    const issue = (category, severity, description, suggested_fix, issue_kind) => journal({ kind: 'issue', category, description, severity, suggested_fix, ...(issue_kind ? { issue_kind } : {}) });
    await journal(t.kind === 'scoped'
      ? { kind: 'reservation', doubt: 'The model may fail to finish, change files outside its scope, break a file, or be blocked by the overseer or CI.', action_taken: `The run may add and edit files only under ${t.scope.join(', ').slice(0, 150)}; parse checks run before the push; it stops at a recorded merge decision in dry run, or after one merge attempt in live mode.` }
      : { kind: 'reservation', doubt: 'The model may fail to finish, write outside its one file, or be blocked by the overseer.', action_taken: 'The run is limited to one scratch file and stops at a recorded merge decision in dry run, or after one merge attempt in live mode.' });

    const end = async (exit, outcome, stop, { endOutcome } = {}) => {
      if (!gone) {
        await attempt(`run ${outcome}`, endOutcome === 'ok' ? 'ok' : endOutcome, stop ? `${stop.code}: ${stop.detail}` : rep.merge?.merged ? `merged as ${rep.merge.merge_commit_sha}` : 'eligible decision');
        const e = await call('endRun', { run_id: runId, outcome: endOutcome });
        if (!e.ok) rep.notes.push(`endRun did not complete: ${e.error?.code ?? 'transport'}`);
      }
      return result(exit, outcome, stop);
    };
    // Stops after which nothing more is sent: the outcome is unknown (a merge outcome included) or the gateway is gone.
    const unknown = (at, extra = {}) => { gone = true; rep.unknown_at = at; if (extra.merge_report) rep.needs_merge_report = true; return result(EXIT.UNKNOWN, 'failed', { code: extra.code ?? 'outcome_unknown', detail: extra.detail ?? `outcome unknown at ${at}` }); };
    const fromError = async (step, e) => {
      const { code, message } = e;
      if (LOST_CODES.has(code)) { gone = true; return result(EXIT.UNKNOWN, 'failed', { code, detail: `${step}: the gateway no longer has this run open or lost the request` }); }
      if (code === 'merge_outcome_unknown') { gone = true; rep.needs_merge_report = true; rep.notes.push('Run agent merge:resolve for the earlier merge with an unknown outcome (gateway user only).'); return result(EXIT.UNKNOWN, 'failed', { code, detail: `${step}: ${message}` }); }
      if (GRANT_CODES.has(code)) return end(EXIT.GRANT_LIMIT, 'failed', { code, detail: `${step}: ${message}` }, { endOutcome: 'failed' });
      return end(EXIT.FAILED, 'failed', { code, detail: `${step}: ${message}` }, { endOutcome: 'failed' });
    };

    // 7. build
    let n = 0;
    // R7: a hand-merge build (a new server or the like) asks for room to write a whole file in one reply; the meter still clamps it to the grant
    const maxTokens = handMerge ? Math.max(config.max_tokens, HAND_MERGE_MAX_TOKENS) : config.max_tokens;
    const model = async (messages) => {
      n += 1; const request_id = `${runId}:m${n}`;
      for (let tryNo = 0; tryNo < 2; tryNo += 1) {
        const r = await call('modelCall', { run_id: runId, request_id, provider: config.provider, model: config.model, messages, max_tokens: maxTokens }, config.model_timeout_ms);
        if (r.transport) { if (tryNo === 0) continue; return { ok: false, kind: 'failed', code: 'transport', message: 'the model call failed twice' }; }
        if (r.ok) return { ok: true, message: r.result?.message ?? null, finish_reason: r.result?.finish_reason ?? null };
        const { code, message } = r.error;
        return { ok: false, kind: GRANT_CODES.has(code) ? 'grant_limit' : LOST_CODES.has(code) ? 'lost' : 'failed', code, message };
      }
      return { ok: false, kind: 'failed', code: 'transport', message: 'the model call failed' };
    };
    // A capability call (only when the grant lists capabilities): the hash comes from the grant, never from the model. Read-only calls,
    // so a refused or failed one goes back to the model as an error; only a lost run or a used-up grant ends the build.
    let cn = 0;
    const capability = async (name, args) => {
      const def = t.capabilities.find((c) => c.name === name);
      cn += 1; const request_id = `${runId}:c${cn}`;
      if (!def) return { ok: false, kind: 'error', code: 'capability_not_granted', message: 'not in this run\'s grant', request_id };
      const r = await call('call_capability', { run_id: runId, request_id, capability: name, definition_hash: def.definition_hash, arguments: args });
      if (r.transport) return { ok: false, kind: 'error', code: 'transport', message: 'the capability call got no answer from the gateway', request_id };
      if (r.ok) return { ok: true, result: r.result, request_id };
      const { code, message } = r.error;
      return { ok: false, kind: GRANT_CODES.has(code) ? 'grant_limit' : code === 'run_not_open' ? 'lost' : 'error', code, message, request_id };
    };
    // the parse checks for a scoped run: read, never run, the changed code (node --check parses only; JSON.parse)
    const check = t.kind !== 'scoped' ? null : async () => {
      try {
        git(['add', '-A'], workdir);
        const names = git(['diff', '--cached', '--name-only', '-z', '--no-renames', rep.base_sha], workdir).split('\0').filter(Boolean);
        for (const f of names) {
          const kind = parseKind(f); const abs = join(workdir, f);
          if (!kind || !existsSync(abs)) continue;
          if (kind === 'json') { try { JSON.parse(readFileSync(abs, 'utf8')); } catch (e) { return `${f}: not valid JSON (${String(e.message).slice(0, 200)})`; } continue; }
          let err = null;
          for (const ext of jsModes(f, workdir)) {
            const tmp = mkdtempSync(join(tmpdir(), 'agent-check-'));
            const copy = join(tmp, `check${ext}`);
            try {
              copyFileSync(abs, copy);
              const r = (deps.spawnSync ?? spawnSync)(process.execPath, ['--check', copy], { encoding: 'utf8', timeout: 20_000, env: { PATH: process.env.PATH ?? '' } });
              if (r.status === 0) { err = null; break; }
              err = String(r.stderr || r.error?.message || 'node --check failed').split(copy).join(f);
            } finally { rmSync(tmp, { recursive: true, force: true }); }
          }
          if (err !== null) return `${f}: does not parse (${err.slice(0, 600)})`;
        }
        return null;
      } catch { return 'the changed files could not be listed'; }
    };
    // run_tests (scoped runs): the test file and the scoped files go to the gateway, which checks them and runs them in the sandbox. A refusal or an
    // unreachable sandbox goes back to the model as an error; only a lost run or a used-up grant ends the build.
    let tn = 0;
    const runTests = t.kind !== 'scoped' ? null : async (path) => {
      tn += 1; const request_id = `${runId}:t${tn}`;
      let files; try { files = scopedFiles(workdir, t.scope); } catch (e) { return { ok: false, kind: 'error', code: e.code ?? 'files_unreadable', message: e.code ? e.message : 'the scoped files could not be read' }; }
      const r = await call('runTests', { run_id: runId, request_id, path, base_sha: rep.base_sha, files }, config.model_timeout_ms);
      if (r.transport) return { ok: false, kind: 'error', code: 'transport', message: 'the test run got no answer from the gateway' };
      if (r.ok) return { ok: true, result: r.result };
      const { code, message } = r.error;
      return { ok: false, kind: LOST_CODES.has(code) ? 'lost' : GRANT_CODES.has(code) ? 'grant_limit' : 'error', code, message };
    };
    const built = await runBuilder({ workdir, task: t, config, model, capability, check, runTests, redact, rec: { attempt: (a, b, c) => attempt(a, b, c), issue: (k, c, s, d, f) => issue(c, s, d, f, k) } });
    rep.builder = { status: built.status, steps: built.steps, tool_calls: built.tool_calls, ...(built.capability_calls ? { capability_calls: built.capability_calls } : {}), ...(built.tests ? { tests: built.tests } : {}) };
    if (built.status === 'lost') { gone = true; return result(EXIT.UNKNOWN, 'failed', { code: built.code ?? 'run_not_open', detail: 'the gateway lost the run during the build' }); }
    if (built.status === 'grant_limit') return end(EXIT.GRANT_LIMIT, 'failed', { code: built.code ?? 'grant_limit', detail: built.detail }, { endOutcome: 'failed' });
    if (built.status === 'scope') return end(EXIT.FAILED, 'refused', { code: 'write_outside_scope', detail: built.detail }, { endOutcome: 'refused' });
    if (built.status === 'needs_capability') {
      // an extension request (N5): recorded in the gateway ledger as a journal issue and in the report; nothing is pushed
      const q = built.request;
      rep.extension_request = q;
      await issue('improvement', 'low', `extension request: ${q.missing_capability}: ${q.why}`.slice(0, 600), `proposed: ${q.proposed_approach}`.slice(0, 600), 'extension-request');
      return end(EXIT.FAILED, 'failed', { code: 'needs_capability', detail: `the builder asked for a capability it lacks: ${q.missing_capability}` }, { endOutcome: 'failed' });
    }
    // R5: a test the run wrote never passed in the sandbox, after one push-back: nothing is pushed, no PR opens with red CI
    if (built.status === 'tests_failed') return end(EXIT.FAILED, 'failed', { code: 'tests_failed_locally', detail: built.detail }, { endOutcome: 'failed' });
    if (built.status !== 'completed') return end(EXIT.FAILED, 'failed', { code: 'build_failed', detail: built.detail }, { endOutcome: 'failed' });

    // 8 and 9. commit, then the pre-push check; nothing leaves this machine until the check passes
    const gitc = (args) => git(['-c', 'user.name=agent-builder', '-c', 'user.email=agent-builder@localhost', '-c', 'commit.gpgsign=false', ...args], workdir);
    const subject = `${t.task_id}: ${t.goal.replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)}`;
    try { gitc(['add', '-A']); gitc(['commit', '-q', '--no-verify', '-m', subject]); rep.head_sha = git(['rev-parse', 'HEAD'], workdir); } catch { return end(EXIT.FAILED, 'failed', { code: 'commit_failed', detail: 'git commit failed' }, { endOutcome: 'failed' }); }
    const scopeOk = (() => {
      try {
        const names = git(['diff', '--name-only', `${rep.base_sha}..HEAD`], workdir).split('\n').filter(Boolean);
        const raw = git(['diff', '--raw', '--no-renames', `${rep.base_sha}..HEAD`], workdir).split('\n').filter(Boolean);
        return names.length === 1 && names[0] === t.target && raw.length === 1 && /^:000000 100644 \S+ \S+ A\t/.test(raw[0]);
      } catch { return false; }
    })();
    if (t.kind === 'scratch' && !scopeOk) return end(EXIT.FAILED, 'failed', { code: 'prepush_scope_failed', detail: 'the change is not exactly the one scoped new file; nothing was pushed' }, { endOutcome: 'failed' });
    if (t.kind === 'scoped') {
      // add and modify only, at most SCOPE_LIMITS files and bytes, every path inside the scope by the gateway's own matcher, none locked, text only
      let verdict;
      try {
        const changes = parseRaw(git(['diff', '--raw', '-z', '--no-renames', `${rep.base_sha}..HEAD`], workdir));
        const bytes = Buffer.byteLength(git(['diff', '--no-renames', `${rep.base_sha}..HEAD`], workdir), 'utf8');
        const binary = git(['diff', '--numstat', '-z', '--no-renames', `${rep.base_sha}..HEAD`], workdir).split('\0').filter((l) => l.startsWith('-\t-\t')).map((l) => l.slice(4));
        verdict = checkChanges({ changes, bytes, binary, scope: t.scope, locked: lockedEntries(workdir), scratchDir: config.scratch_dir });
        if (verdict.ok) rep.changed_files = changes.map((c) => `${c.status} ${c.path}`).slice(0, SCOPE_LIMITS.MAX_FILES);
      } catch { verdict = { ok: false, detail: 'the change could not be read' }; }
      if (!verdict.ok) return end(EXIT.FAILED, 'failed', { code: 'prepush_scope_failed', detail: `${verdict.detail}; nothing was pushed` }, { endOutcome: 'failed' });
    }

    // 10. pushBranch, never retried
    const bundleFile = join(config.workdir_root, `${runId}.bundle`);
    let b64;
    try { git(['bundle', 'create', bundleFile, t.branch, '^origin/main'], workdir); b64 = readFileSync(bundleFile).toString('base64'); } catch { return end(EXIT.FAILED, 'failed', { code: 'bundle_failed', detail: 'could not create the bundle' }, { endOutcome: 'failed' }); } finally { try { rmSync(bundleFile, { force: true }); } catch { /* none */ } }
    const push = await call('pushBranch', { run_id: runId, repo: config.gateway_repo, branch: t.branch, bundle_b64: b64 }, config.push_timeout_ms);
    if (push.transport) return unknown('pushBranch');
    if (!push.ok) return fromError('pushBranch', push.error);
    await attempt('pushBranch', 'ok', 'branch pushed');

    // 11. openPullRequest, never retried
    const pr = await call('openPullRequest', { run_id: runId });
    if (pr.transport) return unknown('openPullRequest');
    if (!pr.ok) return fromError('openPullRequest', pr.error);
    await attempt('openPullRequest', 'ok', 'pull request opened');

    // 12. requestReview: at most two calls, the second only after an error that was not a verdict
    let verdict = null;
    for (let k = 1; k <= 2 && !verdict; k += 1) {
      const r = await call('requestReview', { run_id: runId }, config.review_timeout_ms);
      if (r.transport) return unknown('requestReview');
      if (r.ok) { verdict = r.result; break; }
      const { code } = r.error;
      if ((code === 'overseer_unavailable' || code === 'overseer_rate_limited') && k === 1) { await sleep(config.review_retry_s * 1000); continue; }
      if (code === 'review_cap') { rep.review_cap = true; return end(EXIT.FAILED, 'failed', { code, detail: 'the review limit is reached; a human must run agent review:clear' }, { endOutcome: 'failed' }); }
      if (NO_RETRY_REVIEW.has(code) || code === 'overseer_unavailable' || code === 'overseer_rate_limited') return end(EXIT.FAILED, 'failed', { code, detail: `requestReview: ${r.error.message}` }, { endOutcome: 'failed' });
      return fromError('requestReview', r.error);
    }
    if (!verdict || (verdict.verdict !== 'approve' && verdict.verdict !== 'block')) return end(EXIT.FAILED, 'failed', { code: 'review_unusable', detail: 'the review answer had no verdict' }, { endOutcome: 'failed' });
    rep.review = { verdict: verdict.verdict, reasons: Array.isArray(verdict.reasons) ? verdict.reasons.map(String).slice(0, 5) : [] };
    if (verdict.verdict === 'block') { rep.needs_review_clear = true; return end(EXIT.BLOCKED, 'blocked', { code: 'overseer_block', detail: 'the overseer blocked this change' }, { endOutcome: 'blocked' }); }
    await attempt('requestReview', 'ok', 'overseer approved');

    // 13. requestMerge, the decision. Dry run and live mode are polled the same way. In live mode the gateway follows an eligible
    // decision with its one merge attempt; after any answer that carries a merge result, or an unconfirmed attempt, the loop never
    // asks again. The gateway refuses a second merge of a run on its own as well (recorded result, already_merged, unknown-outcome block).
    await sleep(config.ci_wait_first_s * 1000);
    const SHA40 = /^[0-9a-f]{40}$/;
    const unclearMerge = (code, detail) => { gone = true; rep.needs_merge_report = true; return result(EXIT.UNKNOWN, 'failed', { code, detail }); };
    for (let k = 1; k <= config.ci_max_decisions; k += 1) {
      const r = await call('requestMerge', { run_id: runId }, config.merge_timeout_ms);
      if (r.transport) return unknown('requestMerge', { merge_report: true });
      let failing = [];
      if (!r.ok) {
        const { code, message } = r.error;
        if (code === 'merge_hold') { rep.hold = true; return end(EXIT.BLOCKED, 'blocked', { code, detail: 'a merge hold is set on the gateway' }, { endOutcome: 'blocked' }); }
        if (code === 'daily_cap_reached') return end(EXIT.BLOCKED, 'blocked', { code, detail: 'the daily merge cap is reached' }, { endOutcome: 'blocked' });
        if (code === 'merge_unconfirmed') {
          rep.merge = { merged: false, outcome: 'merge_unconfirmed' };
          return unclearMerge(code, 'requestMerge: the merge call was sent but its result could not be confirmed; the gateway set merge.hold');
        }
        if (code === 'already_merged') {
          rep.notes.push('The pull request was already merged or closed when the gateway checked it; this run made no merge call. Check agent merge:report and the pull request.');
          return end(EXIT.FAILED, 'failed', { code, detail: `requestMerge: ${message}` }, { endOutcome: 'failed' });
        }
        if (!MERGE_RETRY.has(code)) return fromError('requestMerge', { code, message });
        rep.notes.push(`requestMerge ${k}: ${code} (no merge call was made); asked again`);
      } else {
        const d = r.result ?? {};
        const checks = Array.isArray(d.checks) ? d.checks : [];
        failing = checks.filter((c) => c && c.ok !== true);
        rep.decisions.push({ mode: typeof d.mode === 'string' ? d.mode : 'unknown', eligible: d.eligible === true, would_merge: d.would_merge === true, failing: failing.map((c) => String(c.name)), failing_detail: failingDetails(failing) });
        rep.final_decision = rep.decisions.length - 1;
        const prNo = Number.isSafeInteger(d.pr?.number) ? d.pr.number : null;
        if (d.merge !== undefined) {
          const m = d.merge;
          if (m && m.merged === true && SHA40.test(String(m.merge_commit_sha))) {
            rep.merge = { merged: true, pr: prNo, merge_commit_sha: m.merge_commit_sha, prev_main_sha: SHA40.test(String(m.prev_main_sha)) ? m.prev_main_sha : null };
            return end(EXIT.OK, 'merged', null, { endOutcome: 'ok' });
          }
          if (m && m.merged === false && m.outcome === 'merge_failed') {
            const error = String(m.error ?? 'unknown').replace(/[^A-Za-z0-9_.-]/g, '?').slice(0, 40);
            rep.merge = { merged: false, pr: prNo, outcome: 'merge_failed', error };
            return end(EXIT.FAILED, 'failed', { code: 'merge_failed', detail: `the merge call was refused: ${error}` }, { endOutcome: 'failed' });
          }
          rep.merge = { merged: false, pr: prNo, outcome: 'merge_outcome_unclear' };
          return unclearMerge('merge_outcome_unclear', 'the merge answer had an unexpected shape');
        }
        if (d.mode === 'live' && d.eligible === true) {
          rep.merge = { merged: false, pr: prNo, outcome: 'merge_outcome_unclear' };
          return unclearMerge('merge_outcome_unclear', 'an eligible live decision came back without a merge result');
        }
        if (d.mode !== 'live' && d.eligible === true && checks.length === 8 && failing.length === 0) return end(EXIT.OK, 'ok', null, { endOutcome: 'ok' });
        // a hand-merge task (N5 X5): the gateway never merges tier high, so the risk_tier check fails by design; with every other check
        // passing the run is done and the pull request waits for a human merge
        if (handMerge) {
          const rest = failing.filter((c) => !(c.name === 'risk_tier' && /^highest tier high is never merged/.test(detailText(c))));
          if (rest.length < failing.length && rest.length === 0 && checks.length === 8) { rep.hand_merge = { pr: prNo }; return end(EXIT.OK, 'ready_for_hand_merge', null, { endOutcome: 'ok' }); }
          if (rest.length < failing.length && decisionPending(rest)) failing = rest;
        }
        if (!decisionPending(failing)) return end(EXIT.FAILED, 'failed', { code: 'not_eligible', detail: `failing checks: ${failing.map((c) => c.name).join(', ') || 'none'}` }, { endOutcome: 'failed' });
      }
      if (k === config.ci_max_decisions) return end(EXIT.FAILED, 'failed', { code: 'ci_timeout', detail: failing.some((c) => c.name === 'pr') ? 'the pull request lookup did not succeed in time' : failing.length ? 'the required checks did not finish in time' : 'the merge decision did not settle in time' }, { endOutcome: 'failed' });
      await sleep(config.ci_poll_s * 1000);
    }
    return end(EXIT.FAILED, 'failed', { code: 'ci_timeout', detail: 'no decision' }, { endOutcome: 'failed' });
  }
}
