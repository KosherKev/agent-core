import { createMeter, GrantError, priceFor, callCost } from '../grant/index.js';
import { LedgerError } from '../ledger/index.js';
import { validateGrant } from '../validators.js';
import { priceKey } from './prices.js';
import { callProvider, ProxyError } from './proxy.js';
import { makeRedactor, redactDeep } from './credentials.js';
import { OUTCOMES, DurabilityError, RunFileTooLarge } from './runs.js';
import { createHash, randomBytes } from 'node:crypto';
import { grantHash } from './grants.js';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPusher, PushError } from './push.js';
import { createGithubClient } from './github.js';
import { gatherFacts, evaluate, latestPush, recordMerge, buildPrBody, prTitle, liveMerge } from './merge.js';
import { readHold } from './mergelog.js';
import { loadRiskTable } from './risk.js';
import { buildMessages, parseVerdict, reasonShape, diffText, runnerProviders, recordReview, readReviews, readClears, countedReviews, overseerCheck, readGrantSpec, createOverseerSpend, worstCase, sha256, MAX_TOKENS } from './overseer.js';


export const GATEWAY_VERSION = 'm1a.1';
export const NOT_IMPLEMENTED = 'not implemented in M1a';
export const METHODS = Object.freeze(['ping', 'openRun', 'endRun', 'reserve', 'settle', 'release', 'modelCall', 'journalAppend', 'journalRead', 'pushBranch', 'openPullRequest', 'requestMerge', 'requestReview']);

class RequestError extends Error { constructor(code, message) { super(message); this.name = 'RequestError'; this.code = code; } }
const bad = (m) => new RequestError('invalid_request', m);
const RUN_ID = /^[A-Za-z0-9._:-]{1,100}$/;
const REQUEST_ID = RUN_ID;
// A safe, capped slice of what the provider said when it refused a call, so a human reading a run report learns why without a live round
// trip (diagnosing a groq refusal took hours because nothing captured the body). Any secret is still stripped later by the existing
// redactDeep(..., redact) every response already goes through; this only bounds shape and size.
const sanitizeProviderText = (s) => String(s).replace(/[\r\n]+/g, ' ').replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
const providerErrorDetail = (out) => {
  const m = out.json?.error?.message ?? (typeof out.json?.error === 'string' ? out.json.error : undefined) ?? out.text;
  return typeof m === 'string' && m.length ? ` (${sanitizeProviderText(m)})` : '';
};
const MAX_MESSAGES = 512;

function pick(o, keys) { const out = {}; for (const k of keys) if (o && o[k] !== undefined) out[k] = o[k]; return out; }

/**
 * The gateway's request handler. It owns the meter per open run, the ledger store, the run records and the credentials.
 * deps: { config, store, runs, credentials, priceTable, now, transport, log, makeSink(runId), access, layoutInfo, approvals }
 * `approvals` is `grant -> { ok, reason?, hash? }`: the gateway-side list of approved grants. When it is absent, every openRun is refused (fail closed).
 * `transport` is the injectable provider HTTP function (tests only; the default is the real client inside proxy.js).
 * handle(request) -> response; it never throws. Every response (ok or error) for a known run carries `budget`.
 */
export function createGatewayApi({ config, store, runs, credentials, priceTable, now = Date.now, transport, log = () => {}, makeSink, access = 'kernel-permissions', layoutInfo = () => ({}), approvals, pusher, github, riskTable, specDeps, mono = () => process.hrtime.bigint(), mergeDeps = {}, instanceId = randomBytes(16).toString('hex'), requestCacheMax = config.request_cache_max ?? 1024 }) {
  const redact = makeRedactor(credentials.secrets());
  const git = pusher ?? createPusher({ config, credentials, redact, log, now });
  const gh = github ?? createGithubClient({ config, credentials });
  const risk = riskTable === undefined ? loadRiskTable().table : riskTable;
  const open = new Map(); // run_id -> { meter, reservations: Map, inflight }
  // Bounded LRU of modelCall records, keyed run_id + request_id: { fp, done, settled }. In-flight entries are never evicted; a settled entry is evicted
  // only once its outcome is persisted, and a miss falls back to that persisted record, so eviction can never cause a second reservation or settlement.
  const cache = new Map();
  const ckey = (runId, requestId) => `${runId}\0${requestId}`;
  const evict = () => {
    if (cache.size <= requestCacheMax) return;
    for (const [k, e] of cache) { if (cache.size <= requestCacheMax) break; if (e.settled) cache.delete(k); }
  };
  const overseerSpend = createOverseerSpend(config.runs_dir, { now, lock: (fn) => store.lock('overseer-spend', fn) });
  const startedAt = now();
  const liveLock = { held: false }; // one live merge at a time in this gateway process

  const run = (id) => {
    if (typeof id !== 'string' || !RUN_ID.test(id)) throw bad('run_id is missing or malformed');
    const r = open.get(id);
    if (!r) throw new RequestError('run_not_open', 'run is not open on this gateway; refusing');
    return r;
  };
  /**
   * Whether the approval file for this run's grant still exists in grants_dir: recompute the canonical hash of the run's stored grant, and require
   * `<hash>.json` to be a regular file (lstat, so a symlink is refused) inside a real directory. Reads only that directory and the in-memory grant;
   * writes nothing. Anything else (a missing or symlinked directory, a throw) counts as revoked: fail closed.
   */
  const grantStillApproved = (r) => {
    try {
      const dir = config.grants_dir;
      const d = lstatSync(dir);
      if (d.isSymbolicLink() || !d.isDirectory()) return false;
      const f = lstatSync(join(dir, `${grantHash(r.grant)}.json`));
      return f.isFile() && !f.isSymbolicLink();
    } catch { return false; }
  };
  const revoked = () => new RequestError('grant_revoked', 'the grant for this run is no longer approved; refusing');
  /**
   * The monotonic deadline fixed at openRun (hrtime at open plus the time then left on the grant). A wall-clock step cannot move it: a step back cannot extend a run
   * past its grant, a step forward ends it sooner (fail closed). Checked in addition to the wall-clock expiry tests, never instead of them.
   */
  const monoExpired = (r) => !(typeof r.deadline_mono === 'bigint' && mono() < r.deadline_mono);
  const expiredErr = () => new RequestError('grant_expired', 'the grant for this run has expired; refusing');
  /** `run()` plus the revocation and monotonic-deadline checks: the entry point of every runner-facing method on an open run (not ping, openRun or endRun). */
  const liveRun = (id) => { const r = run(id); if (!grantStillApproved(r)) throw revoked(); if (monoExpired(r)) throw expiredErr(); return r; };
  const budgetOf = (r) => {
    const s = r.meter.snapshot();
    let remaining = s.remaining_micro;
    try { remaining = Math.min(remaining, store.read(r.meter.grant).remaining_micro); } catch { remaining = 0; } // fail closed: unreadable ledger means nothing left
    return { budget_micro: s.budget_micro, settled_micro: s.settled_micro, reserved_micro: s.reserved_micro, remaining_micro: Math.max(0, remaining), tool_calls: s.tool_calls, max_tool_calls: s.max_tool_calls };
  };
  const checkProvider = (provider) => { if (typeof provider !== 'string' || !config.providers[provider]) throw new RequestError('provider', 'unknown provider; refusing'); };
  const keyFor = (provider, model) => { checkProvider(provider); try { return priceKey(provider, model); } catch { throw bad('model id is invalid'); } };

  const doReserve = (r, p) => {
    const key = keyFor(p.provider, p.model);
    if (priceFor(priceTable, key) === null) throw new GrantError('price', 'no trusted price for this provider and model; paid models are refused');
    if (p.max_tokens !== undefined && (!Number.isSafeInteger(p.max_tokens) || p.max_tokens < 1)) throw bad('max_tokens must be a positive integer');
    const res = r.meter.reserve({ model: key, input: p.input, ...(p.max_tokens !== undefined ? { max_tokens: p.max_tokens } : {}) });
    r.reservations.set(res.id, { res, provider: p.provider, model: p.model });
    return res;
  };

  // What a persisted record means for a retry. A finished call is answered from it; a started-but-unfinished one has an unknown outcome and is never re-run.
  const outcomeOf = (rec, fp) => {
    if (rec.fp !== fp) throw new RequestError('request_id_conflict', 'request_id was already used on this run with different parameters; refusing');
    if (rec.pending) {
      // Say only what the run file shows: a reservation line, or none. Never claim a reservation that is not recorded.
      const what = rec.reserved === true ? 'its reservation is kept' : 'the run file shows no reservation for it, so none is claimed here';
      return { err: new RequestError('request_outcome_unknown', `this request_id was started but its outcome was not recorded (the gateway stopped mid-call); ${what}; the call is not repeated; use a new request_id to try again`) };
    }
    if (rec.ok) return rec.result !== undefined ? { result: rec.result } : { err: new RequestError('request_result_unavailable', 'this request_id was already served but its result was not kept; refusing to pay twice') };
    return { err: new RequestError(typeof rec.code === 'string' ? rec.code : 'internal', typeof rec.message === 'string' ? rec.message : 'the recorded call failed') };
  };
  const paramsOk = (p) => typeof p.run_id === 'string' && RUN_ID.test(p.run_id) && typeof p.request_id === 'string' && REQUEST_ID.test(p.request_id) && Array.isArray(p.messages) && p.messages.length >= 1 && p.messages.length <= MAX_MESSAGES && p.messages.every((m) => m && typeof m === 'object' && !Array.isArray(m) && typeof m.role === 'string') && typeof p.provider === 'string';
  const fpOf = (p) => createHash('sha256').update(JSON.stringify([p.provider, p.model, p.messages, p.max_tokens ?? null])).digest('hex');
  const pending = new Set(); // promises of detached modelCall work (the call and the persisting of its outcome)

  const durabilityError = (e, what) => new RequestError('request_start_not_durable', e instanceof DurabilityError ? `${what}; the provider was not called (fail closed); use a new request_id to try again` : `${what.replace('made durable on disk', 'recorded')}; the provider was not called (fail closed); use a new request_id to try again`);
  const callModel = async (r, p) => {
    const res = doReserve(r, { provider: p.provider, model: p.model, input: p.messages, max_tokens: p.max_tokens });
    // The reservation line is flushed BEFORE the provider is called. If it cannot be, nothing was sent anywhere yet: release the reservation and fail closed.
    try { await runs.recordRequestReserved(p.run_id, p.request_id, res.id); } catch (e) {
      r.reservations.delete(res.id); try { r.meter.release(res, 'durability'); } catch { /* conservative: the reservation stays counted */ }
      throw durabilityError(e, 'the reservation of this request could not be made durable on disk');
    }
    let out;
    try { out = await callProvider({ config, credentials, provider: p.provider, model: p.model, messages: p.messages, maxTokens: res.max_tokens, send: transport, timeoutMs: config.provider_timeout_ms, maxBytes: config.max_response_bytes }); } catch (e) { r.reservations.delete(res.id); r.meter.release(res, 'proxy'); throw e; }
    r.reservations.delete(res.id);
    runs.setModel(p.run_id, p.provider, p.model);
    if (out.networkError) { r.meter.settle(res, null); throw new RequestError('provider_error', 'provider request failed; the reservation was settled at worst case'); }
    if (!out.ok) { r.meter.release(res, `http ${out.status}`); throw new RequestError('provider_rejected', `provider rejected the request (HTTP ${out.status})${providerErrorDetail(out)}`); }
    const cost = r.meter.settle(res, out.json?.usage);
    const choice = out.json?.choices?.[0];
    if (!choice || typeof choice !== 'object') throw new RequestError('bad_response', 'provider response has no choices (the call was settled)');
    const u = out.json.usage ?? {};
    return { message: choice.message ?? null, finish_reason: choice.finish_reason ?? null, usage: pick(u, ['prompt_tokens', 'completion_tokens']), cost_micro: cost };
  };

  const methods = {
    async ping() {
      return { result: { version: GATEWAY_VERSION, uptime_ms: Math.max(0, now() - startedAt), pid: process.pid, instance_id: instanceId, access, layout: layoutInfo() } };
    },
    async openRun(p) {
      if (typeof p.run_id !== 'string' || !RUN_ID.test(p.run_id)) throw bad('run_id is missing or malformed');
      if (open.has(p.run_id) || runs.exists(p.run_id)) throw new RequestError('run_exists', 'run id already used; refusing');
      const g = validateGrant(p.grant);
      if (!g.valid) throw new RequestError('invalid_grant', `grant is invalid: ${g.errors.join('; ').slice(0, 200)}`);
      let verdict = { ok: false, reason: 'no approved-grants list is configured' };
      if (typeof approvals === 'function') { try { verdict = approvals(p.grant); } catch { verdict = { ok: false, reason: 'the approval check failed' }; } }
      if (verdict?.ok !== true) {
        let h = '';
        try { h = grantHash(p.grant).slice(0, 12); } catch { h = 'unknown'; }
        log(typeof verdict?.log === 'string' ? verdict.log.slice(0, 400) : `openRun refused: grant not approved (${String(verdict?.reason ?? 'no reason').slice(0, 200)})`);
        // A missing approved-grants directory is a gateway setup problem: say so, without a path.
        throw new RequestError('grant_not_approved', `grant is not approved on this gateway; refusing (hash ${h})${verdict?.missing === true ? ': the approved-grants directory is missing on the gateway' : ''}`);
      }
      let model;
      if (p.provider !== undefined || p.model !== undefined) model = keyFor(p.provider, p.model);
      const meter = createMeter(p.grant, { now, priceTable, model, ledger: store.meterLedger(), runId: p.run_id, ...(makeSink ? { sink: makeSink(p.run_id) } : {}) });
      const left = Math.max(0, Date.parse(p.grant.expires_at) - now());
      const r = { meter, reservations: new Map(), inflight: 0, grant: structuredClone(p.grant), pushing: false, merging: false, reviewing: false, merged: null, deadline_mono: mono() + BigInt(Number.isFinite(left) ? left : 0) * 1_000_000n };
      open.set(p.run_id, r);
      try { await runs.start(p.run_id, { provider: p.provider, model: p.model }); } catch (e) { open.delete(p.run_id); try { meter.end('failed'); } catch { /* conservative: reservations stay counted */ } throw e instanceof DurabilityError ? new RequestError('request_start_not_durable', 'the run record could not be made durable on disk; the run was not opened (fail closed); use a new run_id to try again') : e; }
      return { result: { run_id: p.run_id }, run: r };
    },
    async endRun(p) {
      const r = run(p.run_id);
      if (r.inflight > 0) throw new RequestError('busy', 'a push, merge or review call is still in flight; try again');
      if (!OUTCOMES.includes(p.outcome)) throw bad(`outcome must be one of ${OUTCOMES.join(', ')}`);
      r.meter.end(p.outcome); // ledger run_end; open reservations stay counted against the grant (conservative)
      runs.end(p.run_id, p.outcome);
      const budget = budgetOf(r);
      open.delete(p.run_id);
      for (const k of [...cache.keys()]) if (k.startsWith(`${p.run_id}\0`)) cache.delete(k);
      return { result: { run_id: p.run_id, record: runs.read(p.run_id).record }, run: r, budget };
    },
    async reserve(p) {
      const r = liveRun(p.run_id);
      const res = doReserve(r, p);
      return { result: { reservation_id: res.id, max_tokens: res.max_tokens, reserved_micro: res.reserved_micro }, run: r };
    },
    async settle(p) {
      // The runner's own usage numbers are never trusted: a paid reservation settles at its full worst case and a free one at 0.
      // Measured cost only comes from modelCall, where the gateway reads the provider's response itself.
      const r = liveRun(p.run_id);
      if (!r.reservations.has(p.reservation_id)) throw new RequestError('reservation', 'unknown reservation; refusing');
      const cost = r.meter.settle({ id: p.reservation_id }, null);
      r.reservations.delete(p.reservation_id);
      return { result: { cost_micro: cost }, run: r };
    },
    async release(p) {
      const r = liveRun(p.run_id);
      if (!r.reservations.has(p.reservation_id)) throw new RequestError('reservation', 'unknown reservation; refusing');
      r.meter.release({ id: p.reservation_id }, typeof p.reason === 'string' ? p.reason : 'released');
      r.reservations.delete(p.reservation_id);
      return { result: { cost_micro: 0 }, run: r };
    },
    async modelCall(p) {
      // A run that is not open here (it was ended, or the gateway restarted) can still have recorded requests. The persisted record is
      // consulted BEFORE the run-state check, so a retry gets its recorded answer and nothing can reserve a second time for a known request_id.
      if (!open.has(p.run_id) && paramsOk(p) && runs.exists(p.run_id)) {
        let rec; try { rec = runs.findRequest(p.run_id, p.request_id); } catch (e) { throw e instanceof RunFileTooLarge ? e : new RequestError('internal', 'cannot read the run record; refusing (fail closed)'); }
        if (rec) { const o = outcomeOf(rec, fpOf(p)); if (o.err) throw o.err; return { result: o.result }; }
      }
      const r = liveRun(p.run_id);
      if (typeof p.request_id !== 'string' || !REQUEST_ID.test(p.request_id)) throw bad('request_id is required (1 to 100 of A-Z a-z 0-9 . _ : -)');
      if (!Array.isArray(p.messages) || p.messages.length < 1 || p.messages.length > MAX_MESSAGES || !p.messages.every((m) => m && typeof m === 'object' && !Array.isArray(m) && typeof m.role === 'string')) throw bad('messages must be a non-empty array of { role, content }');
      checkProvider(p.provider);
      if (!credentials.get(p.provider)) throw new RequestError('credential', 'no credential for this provider; refusing');
      // One logical call per request_id on a run: a repeat never reserves or settles again. It gets the recorded outcome (or waits for the in-flight one).
      const fp = fpOf(p);
      const key = ckey(p.run_id, p.request_id);
      let seen = cache.get(key);
      if (!seen) {
        // Not in memory (never seen, or evicted): the run's persisted record decides. A record means the call already happened and must not be paid again.
        let rec; try { rec = runs.findRequest(p.run_id, p.request_id); } catch (e) { throw e instanceof RunFileTooLarge ? e : new RequestError('internal', 'cannot read the run record; refusing (fail closed)'); }
        if (rec) {
          const out = outcomeOf(rec, fp);
          if (rec.pending) throw out.err; // not cached: nothing here will ever finish it
          seen = { fp, done: Promise.resolve(out), settled: true };
          cache.set(key, seen); evict();
        }
      }
      if (seen) {
        cache.delete(key); cache.set(key, seen); // most recently used
        if (seen.fp !== fp) throw new RequestError('request_id_conflict', 'request_id was already used on this run with different parameters; refusing');
        const o = await seen.done;
        if (o.err) throw o.err;
        return { result: o.result, run: r };
      }
      const entry = { fp, done: null, settled: false };
      cache.set(key, entry);
      r.inflight += 1;
      // The call runs to completion and settles even if the client has gone away; its outcome is persisted under the request_id before it counts as settled.
      entry.done = (async () => {
        let o;
        // The start line goes down, flushed to disk, BEFORE anything is reserved or the provider is called, so a call cut off by a stop or a power loss is recognisable after a restart.
        // If it cannot be written or flushed, nothing is reserved and the provider is never called (fail closed, with its own error code).
        try {
          try { await runs.recordRequestStart(p.run_id, p.request_id, fp); } catch (e) { throw durabilityError(e, 'the start of this request could not be made durable on disk'); }
          o = { result: await callModel(r, p) };
        } catch (err) { o = { err }; }
        try {
          const e = o.err ? errorOf(o.err) : null;
          // A failed or released request's outcome line is flushed before the caller hears of it; if that flush fails the caller gets the durability error (fail closed)
          // and the entry stays pinned in memory. A successful call's outcome line is still written without a flush (the call was paid and settled, so a lost line
          // can only make a retry say "outcome unknown", never reserve or pay twice).
          if (e) await runs.recordRequestFailed(p.run_id, p.request_id, { fp, code: e.code, message: redact(e.message) });
          else runs.recordRequest(p.run_id, p.request_id, { ok: true, fp, cost_micro: o.result.cost_micro, result: redactDeep(o.result, redact) });
          entry.settled = true;
        } catch (err2) {
          if (err2 instanceof DurabilityError) o = { err: new RequestError('request_start_not_durable', 'the outcome of this request could not be made durable on disk; the request failed and is not repeated (fail closed); use a new request_id to try again') };
          log('request outcome could not be persisted; the entry stays pinned in memory');
        }
        r.inflight -= 1;
        evict();
        return o;
      })();
      pending.add(entry.done); entry.done.finally(() => pending.delete(entry.done)).catch(() => {});
      const o = await entry.done;
      if (o.err) throw o.err;
      return { result: o.result, run: r };
    },
    async journalAppend(p) {
      const r = liveRun(p.run_id);
      const hasEntry = p.entry !== undefined; const hasCap = p.capability_added !== undefined;
      if (hasEntry === hasCap) throw bad('give exactly one of entry or capability_added');
      if (hasEntry) runs.journal(p.run_id, p.entry); else runs.capabilityAdded(p.run_id, p.capability_added);
      return { result: { appended: true }, run: r };
    },
    async journalRead(p) {
      if (typeof p.run_id !== 'string' || !RUN_ID.test(p.run_id)) throw bad('run_id is missing or malformed');
      const v = runs.read(p.run_id, { kind: p.kind });
      if (!v) throw new RequestError('run_unknown', 'no such run');
      return { result: v, run: open.get(p.run_id) };
    },
    async pushBranch(p) {
      // Authorised by the grant bound to an OPEN run, never by who is calling (there is no caller identity). It spends no budget and is not a metered tool call.
      const r = liveRun(p.run_id);
      if (r.reviewing) throw new RequestError('busy', 'a review is in progress on this run; refusing');
      if (r.merging) throw new RequestError('busy', 'a pull request or merge request is in progress on this run; refusing');
      if (r.pushing) throw new RequestError('busy', 'a push is already in progress on this run');
      r.pushing = true; r.inflight += 1;
      try {
        const out = await git.push({ run_id: p.run_id, grant: r.grant, repo: p.repo, branch: p.branch, bundle_b64: p.bundle_b64 });
        const rec = { ts: new Date(now()).toISOString(), run_id: p.run_id, repo: p.repo, branch: p.branch, head_sha: out.head_sha, base_sha: out.base_sha, changed_paths: out.changed_paths, bundle_sha256: out.bundle_sha256 };
        try { git.record(p.run_id, rec); } catch { throw new RequestError('push_record_failed', `the branch was pushed (head ${out.head_sha}) but the gateway could not record it; do not rely on this push for a merge until the record is repaired`); }
        return { result: { pushed: true, head_sha: out.head_sha, base_sha: out.base_sha, branch: p.branch, locked_paths_touched: out.locked_paths_touched }, run: r };
      } catch (e) {
        if (e instanceof PushError) throw new RequestError(e.code, e.message);
        throw e;
      } finally { r.pushing = false; r.inflight -= 1; }
    },
    async openPullRequest(p) {
      // The gateway opens the PR for the branch it pushed, with its own token. Nothing the runner sends reaches GitHub: the title and body are built here from recorded facts.
      const r = liveRun(p.run_id);
      if (r.pushing) throw new RequestError('busy', 'a push is in progress on this run; refusing');
      if (config.github.merge_mode === 'off') throw new RequestError('merge_off', 'pull requests and merges are switched off on this gateway (github.merge_mode is off); refusing');
      if (Date.parse(r.grant.expires_at) <= now()) throw expiredErr();
      const rec = latestPush(config.runs_dir, p.run_id);
      if (!rec) throw new RequestError('no_push', 'no usable push record exists for this run; push a branch first');
      if (!r.grant.scope?.repos?.includes(rec.repo) || rec.branch !== `task/${r.grant.task_id}`) throw new RequestError('push_not_allowed', 'the recorded push does not match the grant of this run; refusing');
      if (r.reviewing) throw new RequestError('busy', 'a review is in progress on this run; refusing');
      if (r.merging) throw new RequestError('busy', 'a pull request or merge request is already in progress on this run');
      r.merging = true; r.inflight += 1;
      const ghFail = (e) => new RequestError('github_error', `GitHub request failed: ${typeof e?.kind === 'string' ? e.kind : 'error'}`);
      try {
        const owner = rec.repo.split('/')[0];
        let pulls; try { pulls = await gh.listOpenPulls(rec.repo, owner, rec.branch); } catch (e) { throw ghFail(e); }
        if (!Array.isArray(pulls)) throw new RequestError('github_error', 'GitHub request failed: bad_shape');
        if (pulls.length > 1) throw new RequestError('pr_ambiguous', 'more than one open pull request exists for this branch; refusing');
        let pr = pulls[0]; let created = false;
        if (!pr) {
          let info; try { info = await gh.getRepo(rec.repo); } catch (e) { throw ghFail(e); }
          if (typeof info?.default_branch !== 'string' || !info.default_branch) throw new RequestError('github_error', 'GitHub request failed: bad_shape');
          try { pr = await gh.createPull(rec.repo, { title: prTitle(r.grant.task_id, p.run_id), head: rec.branch, base: info.default_branch, body: buildPrBody(rec) }); } catch (e) { throw ghFail(e); }
          created = true;
        }
        if (!Number.isSafeInteger(pr?.number)) throw new RequestError('github_error', 'GitHub request failed: bad_shape');
        const url = typeof pr.html_url === 'string' ? pr.html_url : null;
        try { recordMerge(config.runs_dir, p.run_id, { ts: new Date(now()).toISOString(), kind: 'openPullRequest', run_id: p.run_id, mode: config.github.merge_mode, repo: rec.repo, branch: rec.branch, pr: pr.number, created, head_sha: rec.head_sha, base_sha: rec.base_sha }); } catch { throw new RequestError('merge_log_failed', `the pull request ${created ? 'was opened' : 'exists'} (#${pr.number}) but the gateway could not record the call; refusing to continue`); }
        return { result: { pr: pr.number, url, created }, run: r };
      } finally { r.merging = false; r.inflight -= 1; }
    },
    async requestReview(p) {
      // The gateway, not the runner, calls the overseer. The runner gets back only the verdict and its reasons; the diff, prompt and raw reply are never stored or returned.
      const r = liveRun(p.run_id);
      if (Date.parse(r.grant.expires_at) <= now()) throw expiredErr();
      const ov = config.overseer;
      if (!ov?.provider || !ov?.model) throw new RequestError('overseer_not_configured', 'the overseer is not configured on this gateway (overseer.provider and overseer.model); refusing');
      if (r.pushing) throw new RequestError('busy', 'a push is in progress on this run; refusing');
      if (r.merging) throw new RequestError('busy', 'a pull request, merge request or review is already in progress on this run');
      const rec = latestPush(config.runs_dir, p.run_id);
      if (!rec) throw new RequestError('no_push', 'no usable push record exists for this run; push a branch first');
      if (!r.grant.scope?.repos?.includes(rec.repo) || rec.branch !== `task/${r.grant.task_id}`) throw new RequestError('push_not_allowed', 'the recorded push does not match the grant of this run; refusing');
      // vendor rule: the overseer must not be the runner's vendor, and the runner's vendor must be knowable
      if ((ov.runner_vendors ?? []).includes(ov.vendor)) throw new RequestError('same_vendor', 'the overseer vendor is declared as a runner vendor; refusing');
      let used;
      try { used = runnerProviders(readFileSync(join(config.runs_dir, `${p.run_id.replace(/:/g, '_')}.spend.jsonl`), 'utf8')); } catch { throw new RequestError('runner_vendor_unknown', 'the providers this run called cannot be determined; refusing'); }
      if (used.unknown) throw new RequestError('runner_vendor_unknown', 'the providers this run called cannot be determined; refusing');
      if ([...used.providers].some((k) => (config.providers[k]?.vendor ?? k) === ov.vendor)) throw new RequestError('same_vendor', 'the overseer must be a different vendor from the one this run called; refusing');
      const key = priceKey(ov.provider, ov.model);
      const price = priceFor(priceTable, key);
      if (price === null || price === undefined) throw new RequestError('no_price', 'no trusted price for the overseer model; refusing');
      if (!credentials.get(ov.provider)) throw new RequestError('credential', 'no credential for the overseer provider; refusing');
      // the review cap: reviews that ran since the last human clear (a review that failed to run does not count); nothing is recorded and no model is called past it
      if (countedReviews(readReviews(config.runs_dir, p.run_id), readClears(config.runs_dir, p.run_id)) >= ov.max_reviews_per_run) throw new RequestError('review_cap', 'the review limit for this run is reached; a human must clear it (agent review:clear); refusing');
      r.merging = true; r.reviewing = true; r.inflight += 1;
      const ghFail = (e) => new RequestError('github_error', `GitHub request failed: ${typeof e?.kind === 'string' ? e.kind : 'error'}`);
      try {
        const owner = rec.repo.split('/')[0];
        let pulls; try { pulls = await gh.listOpenPulls(rec.repo, owner, rec.branch); } catch (e) { throw ghFail(e); }
        if (!Array.isArray(pulls)) throw new RequestError('github_error', 'GitHub request failed: bad_shape');
        if (pulls.length === 0) throw new RequestError('no_pr', 'no open pull request exists for the pushed branch; open one first');
        if (pulls.length > 1) throw new RequestError('pr_ambiguous', 'more than one open pull request exists for this branch; refusing');
        let pr; try { pr = await gh.getPull(rec.repo, pulls[0].number); } catch (e) { throw ghFail(e); }
        if (!Number.isSafeInteger(pr?.number) || typeof pr.base?.sha !== 'string') throw new RequestError('github_error', 'GitHub request failed: bad_shape');
        if (pr.head?.sha !== rec.head_sha) throw new RequestError('pr_head_mismatch', 'the pull request is not on the pushed head; refusing');
        const spec = readGrantSpec({ grantsDir: config.grants_dir, grant: r.grant, ...(specDeps ?? {}) });
        const base = { ts: new Date(now()).toISOString(), run_id: p.run_id, repo: rec.repo, branch: rec.branch, head_sha: rec.head_sha, base_sha: pr.base.sha, model: ov.model, provider: ov.provider, spec_sha256: spec.ok ? spec.sha256 : null };
        const done = (rv, extra = {}) => {
          const line = { ...base, verdict: rv.verdict, reasons: rv.reasons.map((x) => redact(x)), prompt_sha256: null, diff_sha256: null, input_tokens: 0, output_tokens: 0, cost_micro: 0, ...extra };
          try { recordReview(config.runs_dir, p.run_id, line); } catch { throw new RequestError('review_log_failed', 'the review could not be recorded; refusing (fail closed)'); }
          return { result: { verdict: rv.verdict, reasons: line.reasons }, run: r };
        };
        const blockNoCall = (reason) => done({ verdict: 'block', reasons: [reason] });
        // inputs that make a review impossible are a block, recorded without calling the model
        if (!spec.ok) return blockNoCall(spec.code);
        const taskSpec = spec.text;
        let cmp; try { cmp = await gh.compare(rec.repo, pr.base.sha, rec.head_sha); } catch (e) { throw ghFail(e); }
        const files = Array.isArray(cmp?.files) ? cmp.files : null;
        if (!files || files.length === 0 || files.length >= 300 || !files.every((f) => f && typeof f.filename === 'string' && typeof f.status === 'string' && typeof f.patch === 'string')) return blockNoCall('diff_not_reviewable');
        const diff = diffText(files.map((f) => ({ path: f.filename, status: f.status, patch: f.patch })));
        if (Buffer.byteLength(diff, 'utf8') > ov.max_diff_bytes) return blockNoCall('diff_not_reviewable');
        const delimiter = randomBytes(16).toString('hex');
        const messages = buildMessages({ delimiter, diff, grant: r.grant, taskSpec });
        const meta = { prompt_sha256: sha256(JSON.stringify(messages)), diff_sha256: sha256(diff) };
        const fail = (code, error, message) => {
          try { recordReview(config.runs_dir, p.run_id, { ...base, ...meta, input_tokens: 0, output_tokens: 0, cost_micro: 0, error }); } catch { /* the caller still gets the error below */ }
          return new RequestError(code, message);
        };
        const worst = worstCase(messages, price);
        let hold;
        try { hold = overseerSpend.reserve(worst, ov.monthly_cap_micro); } catch { throw fail('overseer_spend_unreadable', 'spend_unreadable', 'the overseer spend record cannot be read; refusing (fail closed)'); }
        if (hold.refused) throw fail('overseer_cap_reached', 'cap_reached', 'the monthly overseer spend cap would be exceeded; refusing');
        let out;
        try { out = await callProvider({ config, credentials, provider: ov.provider, model: ov.model, messages, maxTokens: MAX_TOKENS, temperature: 0, send: transport, timeoutMs: ov.timeout_ms, maxBytes: config.max_response_bytes }); } catch { overseerSpend.release(hold.id); throw fail('overseer_unavailable', 'provider_error', 'the overseer provider could not be called; no review was made'); }
        if (out.networkError) { overseerSpend.release(hold.id); throw fail('overseer_unavailable', 'unreachable_or_timeout', 'the overseer provider was unreachable or timed out; no review was made'); }
        if (!out.ok) {
          overseerSpend.release(hold.id);
          if (out.status === 429) throw fail('overseer_rate_limited', 'rate_limited', 'the overseer provider is rate limiting; no review was made');
          throw fail('overseer_unavailable', `http_${out.status}`, `the overseer provider answered HTTP ${out.status}; no review was made`);
        }
        const u = out.json?.usage ?? {};
        const inTok = Number.isSafeInteger(u.prompt_tokens) && u.prompt_tokens >= 0 ? u.prompt_tokens : null;
        const outTok = Number.isSafeInteger(u.completion_tokens) && u.completion_tokens >= 0 ? u.completion_tokens : null;
        const cost = inTok !== null && outTok !== null ? callCost(inTok, outTok, price) : worst; // unknown usage settles at the worst case
        overseerSpend.settle(hold.id, cost);
        const reply = out.json?.choices?.[0]?.message?.content;
        const rv = parseVerdict(typeof reply === 'string' ? reply : null, redact);
        return done(rv, { ...meta, input_tokens: inTok ?? 0, output_tokens: outTok ?? 0, cost_micro: cost, ...reasonShape(reply), ...(rv.clamped ? { reasons_clamped: true } : {}) });
      } finally { r.merging = false; r.reviewing = false; r.inflight -= 1; }
    },
    async requestMerge(p) {
      // Every fact is read from GitHub by the gateway; nothing comes from the caller but the run id. In dry_run (and off) this is a DECISION only and nothing is merged.
      // In live mode, for a repo in github.live_repos, an eligible decision is followed by liveMerge (merge.js): the one path that can call the merge endpoint.
      const r = run(p.run_id);
      const approved = grantStillApproved(r); // a revoked grant is a failed `run` check in a logged decision, not a throw
      if (r.merging) throw new RequestError('busy', 'a pull request or merge request is already in progress on this run');
      r.merging = true; r.inflight += 1;
      try {
        if (r.merged) return { result: { eligible: true, would_merge: false, mode: 'live', checks: r.merged.checks, pr: r.merged.pr, merge: { merged: true, merge_commit_sha: r.merged.merge_commit_sha, prev_main_sha: r.merged.prev_main_sha, already_recorded: true } }, run: r }; // no GitHub call, no PUT
        const cfgMode = config.github.merge_mode;
        const rec0 = latestPush(config.runs_dir, p.run_id);
        const hold = cfgMode === 'live' ? readHold(config.home) : null;
        const liveRepo = cfgMode === 'live' && rec0 && config.github.live_repos.includes(rec0.repo) && !hold;
        // live for a repo that is not listed, or while the hold file exists, is a dry run for this call; the decision logic itself always runs as dry_run
        const mode = cfgMode === 'live' ? (liveRepo ? 'live' : 'dry_run') : cfgMode;
        const evalMode = mode === 'live' ? 'dry_run' : mode;
        const decide = async () => {
          const rec = latestPush(config.runs_dir, p.run_id);
          const b = budgetOf(r);
          const run0 = { open: true, grant_revoked: !grantStillApproved(r), grant_expired: !(Date.parse(r.grant.expires_at) > now()) || monoExpired(r), budget_ok: b.settled_micro + b.reserved_micro <= b.budget_micro && b.tool_calls <= b.max_tool_calls };
          const repoOk = rec && r.grant.scope?.repos?.includes(rec.repo) && rec.branch === `task/${r.grant.task_id}`;
          const facts = evalMode === 'dry_run' && repoOk && !run0.grant_revoked && !run0.grant_expired ? await gatherFacts({ gh, rec }) : null;
          const ov = overseerCheck({ spec: readGrantSpec({ grantsDir: config.grants_dir, grant: r.grant, ...(specDeps ?? {}) }), rec: repoOk ? rec : null, reviews: readReviews(config.runs_dir, p.run_id), clears: readClears(config.runs_dir, p.run_id), now: now(), ttlSeconds: config.overseer.review_ttl_seconds });
          const d = evaluate({ mode: evalMode, modeLabel: mode === 'live' || cfgMode !== 'live' ? mode : (!rec0 ? 'dry_run (live configured, no push record)' : hold ? 'dry_run (live configured, merge hold)' : 'dry_run (live configured, repo not listed)'), run: run0, rec: repoOk ? rec : null, facts, cfg: config.github, riskTable: risk, grant: r.grant, overseer: ov });
          return { rec, run0, repoOk, facts, d };
        };
        const first = await decide();
        const { rec, facts, d } = first;
        const wouldMerge = liveRepo === true && d.eligible === true; // live mode, listed repo, no hold, eligible: what this call will go on to do
        const entry = { ts: new Date(now()).toISOString(), kind: 'requestMerge', run_id: p.run_id, mode, config_mode: cfgMode, ...(hold ? { hold: hold.reason } : {}), repo: rec?.repo ?? null, branch: rec?.branch ?? null, pr: d.pr?.number ?? null, head_sha: rec?.head_sha ?? null, base_sha: rec?.base_sha ?? null,
          pr_head_sha: facts && !facts.pr?.error ? facts.pr.head?.sha ?? null : null, pr_base_sha: facts && !facts.pr?.error ? facts.pr.base?.sha ?? null : null, default_tip: facts && typeof facts.tip === 'string' ? facts.tip : null, mergeable_state: facts && !facts.pr?.error ? facts.pr.mergeable_state ?? null : null,
          check_runs: d.log.check_runs, paths: d.log.paths, checks: d.checks, eligible: d.eligible, would_merge: wouldMerge };
        try { (mergeDeps.record ?? recordMerge)(config.runs_dir, p.run_id, entry); } catch { throw new RequestError('merge_log_failed', 'the decision could not be recorded; no decision is returned (fail closed)'); }
        const out = { eligible: d.eligible, would_merge: wouldMerge, mode, ...(hold ? { hold: hold.reason } : {}), checks: d.checks, pr: d.pr };
        if (cfgMode === 'live' && hold) throw new RequestError('merge_hold', 'merging is on hold (merge.hold exists); refusing'); // the decision line above is already recorded
        if (mode !== 'live' || !d.eligible) return { result: out, run: r };
        const fail = (code, message) => new RequestError(code, message);
        const m = await liveMerge({ config, gh, runId: p.run_id, grant: r.grant, rec, first, decide, lock: liveLock, now, fail, hooks: mergeDeps.hooks ?? {}, ...(mergeDeps.record ? { record: mergeDeps.record } : {}),
          grantOk: () => (!grantStillApproved(r) ? 'grant_revoked' : (!(Date.parse(r.grant.expires_at) > now()) || monoExpired(r)) ? 'grant_expired' : null) });
        if (m.merged) r.merged = { merge_commit_sha: m.merge_commit_sha, prev_main_sha: m.prev_main_sha, checks: d.checks, pr: d.pr };
        return { result: { ...out, merge: m.merged ? { merged: true, merge_commit_sha: m.merge_commit_sha, prev_main_sha: m.prev_main_sha } : { merged: false, outcome: m.outcome, error: m.error } }, run: r };
      } finally { r.merging = false; r.inflight -= 1; }
    },
  };

  const errorOf = (err) => {
    if (err instanceof RequestError || err instanceof ProxyError) return { code: err.code, message: err.message };
    if (err instanceof RunFileTooLarge) return { code: err.code, message: err.message };
    if (err instanceof GrantError) return { code: err.limit, message: err.message };
    if (err instanceof LedgerError) return { code: err.kind === 'budget' || err.kind === 'tool_calls' ? err.kind : 'ledger', message: err.message };
    if (err instanceof RangeError) return { code: 'invalid_request', message: String(err.message).slice(0, 300) };
    return { code: 'internal', message: 'internal error; refusing (fail closed)' };
  };

  async function handle(req) {
    let id = null; let run0 = null;
    try {
      if (!req || typeof req !== 'object' || Array.isArray(req)) throw bad('request must be a JSON object');
      id = req.id ?? null;
      if (typeof req.method !== 'string' || !METHODS.includes(req.method)) throw bad('unknown method');
      const params = req.params ?? {};
      if (typeof params !== 'object' || Array.isArray(params) || params === null) throw bad('params must be an object');
      run0 = open.get(params.run_id) ?? null;
      const out = await methods[req.method](params);
      const budget = out.budget ?? (out.run ? budgetOf(out.run) : undefined);
      return redactDeep({ id, ok: true, result: out.result, ...(budget ? { budget } : {}) }, redact);
    } catch (err) {
      const e = errorOf(err);
      log(`request refused: ${e.code}`);
      let budget;
      try { if (run0) budget = budgetOf(run0); } catch { /* none */ }
      return redactDeep({ id, ok: false, error: e, ...(budget ? { budget } : {}) }, redact);
    }
  }

  return Object.freeze({ handle, openRuns: () => [...open.keys()], instanceId, cacheSize: () => cache.size, /** Resolves once every detached modelCall has finished and persisted its outcome (used by shutdown). */ async drain() { while (pending.size) await Promise.allSettled([...pending]); } });
}
