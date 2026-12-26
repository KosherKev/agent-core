import { createMeter, GrantError, priceFor, callCost } from '../grant/index.js';
import { LedgerError } from '../ledger/index.js';
import { validateAnyGrant } from '../validators.js';
import { checkCapabilityAllowed, loadScopeVocabulary, canonicalJson as capCanonicalJson } from '../capability-v2.js';
import { createMcpHost } from './mcphost.js';
import { readManifest, readJsonFile, createSchemaChecker, appendAlert, sanitize, sha256hex, MAX_ARGUMENT_BYTES, MAX_KEPT_RESULT_BYTES } from './capability.js';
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
import { loadContextPaths } from './context-paths.js';
import { readCapHolds, heldFor } from './capholds.js';
import { checkTestRequest, filesSha256, sendTests, shapeAnswer, TEST_LIMITS, SANDBOX_CODES } from './testclient.js';
import { buildMessages, parseVerdict, reasonShape, diffText, runnerProviders, recordReview, readReviews, readClears, countedReviews, overseerCheck, readGrantSpec, createOverseerSpend, worstCase, sha256, capabilityCallRecord, MAX_CAPABILITY_CALLS_KEPT, MAX_CAPABILITY_CALLS_SHOWN, MAX_TOKENS } from './overseer.js';


export const GATEWAY_VERSION = 'm1a.1';
export const NOT_IMPLEMENTED = 'not implemented in M1a';
export const METHODS = Object.freeze(['ping', 'openRun', 'endRun', 'reserve', 'settle', 'release', 'modelCall', 'call_capability', 'journalAppend', 'journalRead', 'pushBranch', 'openPullRequest', 'requestMerge', 'requestReview', 'runTests']);

class RequestError extends Error { constructor(code, message) { super(message); this.name = 'RequestError'; this.code = code; } }
const bad = (m) => new RequestError('invalid_request', m);
const RUN_ID = /^[A-Za-z0-9._:-]{1,100}$/;
const REQUEST_ID = RUN_ID;
// A safe, capped slice of what the provider said when it refused a call, so a human reading a run report learns why without a live round
// trip (diagnosing a groq refusal took hours because nothing captured the body). Any secret is still stripped later by the existing
// redactDeep(..., redact) every response already goes through; this only bounds shape and size.
const sanitizeProviderText = (s) => String(s).replace(/[\r\n]+/g, ' ').replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
const providerErrorText = (out) => {
  const m = out.json?.error?.message ?? (typeof out.json?.error === 'string' ? out.json.error : undefined) ?? out.text;
  return typeof m === 'string' && m.length ? sanitizeProviderText(m) : '';
};
const providerErrorDetail = (out) => { const t = providerErrorText(out); return t ? ` (${t})` : ''; };
const MAX_MESSAGES = 512;
// call_capability (build spec PR B 4.4): exactly these params; a capability is `<server_id>.<tool>` as a grant v2 lists an MCP tool.
const CAP_PARAMS = Object.freeze(['run_id', 'request_id', 'capability', 'definition_hash', 'arguments']);
const CAP_NAME = /^[a-z][a-z0-9-]{1,31}\.[A-Za-z0-9_.-]{1,128}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

function pick(o, keys) { const out = {}; for (const k of keys) if (o && o[k] !== undefined) out[k] = o[k]; return out; }

/**
 * The gateway's request handler. It owns the meter per open run, the ledger store, the run records and the credentials.
 * deps: { config, store, runs, credentials, priceTable, now, transport, log, makeSink(runId), access, layoutInfo, approvals }
 * `approvals` is `grant -> { ok, reason?, hash? }`: the gateway-side list of approved grants. When it is absent, every openRun is refused (fail closed).
 * `transport` is the injectable provider HTTP function (tests only; the default is the real client inside proxy.js).
 * handle(request) -> response; it never throws. Every response (ok or error) for a known run carries `budget`.
 */
export function createGatewayApi({ config, store, runs, credentials, priceTable, now = Date.now, transport, log = () => {}, makeSink, access = 'kernel-permissions', layoutInfo = () => ({}), approvals, pusher, github, riskTable, contextPaths, specDeps, mono = () => process.hrtime.bigint(), mergeDeps = {}, mcpDeps = {}, testDeps = {}, instanceId = randomBytes(16).toString('hex'), requestCacheMax = config.request_cache_max ?? 1024 }) {
  const redact = makeRedactor(credentials.secrets());
  const git = pusher ?? createPusher({ config, credentials, redact, log, now });
  const gh = github ?? createGithubClient({ config, credentials });
  const risk = riskTable === undefined ? loadRiskTable().table : riskTable;
  const ctxPaths = contextPaths === undefined ? loadContextPaths().list : contextPaths;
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

  // ---- call_capability (build spec PR B 4.4) ----
  // One MCP host for this gateway (it serialises sessions per server). It is built even with mcp off; it then answers mcp_off.
  const mcpHost = createMcpHost({ config, log: (o) => { try { log(`mcp: ${JSON.stringify(o).slice(0, 300)}`); } catch { /* logging must not change the outcome */ } }, ...mcpDeps });
  const schemaChecker = createSchemaChecker();
  const capParamsOk = (p) => p && Object.keys(p).every((k) => CAP_PARAMS.includes(k)) && typeof p.run_id === 'string' && RUN_ID.test(p.run_id) && typeof p.request_id === 'string' && REQUEST_ID.test(p.request_id)
    && typeof p.capability === 'string' && CAP_NAME.test(p.capability) && typeof p.definition_hash === 'string' && HEX64.test(p.definition_hash) && isPlainObject(p.arguments);
  /** Canonical JSON of the arguments (sorted keys, no -0, NaN or Infinity), or null when they cannot be canonicalised. */
  const canonArgs = (args) => { try { return capCanonicalJson(args); } catch { return null; } };
  /** The fingerprint of a call_capability request (never equal to a modelCall one, so a request_id reused across methods is a conflict). */
  const capFp = (p, canon) => sha256hex(JSON.stringify(['call_capability', p.capability, p.definition_hash, sha256hex(canon)]));
  const capErr = (code, message) => new RequestError(code, message);
  const deny = (why) => capErr('capability_denied', `the capability is not allowed on this gateway (${why}); refusing`);
  const alert = (o) => {
    try { appendAlert(config.home, { ts: new Date(now()).toISOString(), ...o }); } catch { log('mcp alert could not be written to the alerts file'); }
  };
  // What a refused or failed session means for the runner. Details are fixed tokens from mcphost.js (never a path, uid or server text).
  const SERVER_MSG = {
    server_untrusted: 'the server socket failed the trust check; nothing was sent to it',
    server_busy: 'the server stayed busy (another session holds it); nothing was sent to it',
    server_protocol_mismatch: 'the server answered another MCP protocol version than the pinned one; the tool was not called',
    server_error: 'the session with the server failed before the tool was called; nothing was executed',
    capability_drift: 'the server now describes this tool differently from its pinned definition; the tool was not called and the capability is disabled for the rest of this run',
    capability_input_required: 'the server asked the gateway for input (it was refused); the call ended there',
    mcp_off: 'MCP is switched off on this gateway (no mcp section in its config)',
  };
  const hostErr = (h) => capErr(h.code === 'invalid_request' ? 'internal' : h.code, `${SERVER_MSG[h.code] ?? 'the call could not be made'}${typeof h.detail === 'string' && /^[a-z_]{1,40}$/.test(h.detail) ? ` (${h.detail})` : ''}`);

  /**
   * Steps 4 to 11 of call_capability for an open run whose shape and request_id were checked. `st` records how far it got:
   * st.started (a request_start line was attempted, so an outcome line must follow), st.lid (the open ledger reservation),
   * st.h (what the MCP host returned). Returns the wrapped result or throws a RequestError (or a GrantError from the meter).
   */
  const capCall = async (r, p, canon, fp, st) => {
    const g = r.grant;
    // 3b. the capability holds (N6 K2): a server or tool switched off by the gateway user is refused before anything is reserved or sent.
    // An unreadable holds file refuses every capability call (fail closed); only a missing file means none.
    const hs = readCapHolds(config.home);
    if (!hs.ok) throw capErr('capability_disabled', 'the capability holds file on the gateway cannot be read; every capability call is refused until the gateway user fixes it (agent capability:list)');
    const held = heldFor(hs.holds, p.capability);
    if (held) throw capErr('capability_disabled', `this capability is switched off on the gateway (${held.target === p.capability ? 'this tool' : 'its whole server'}); refusing without connecting`);
    // 4. the grant lists this capability with this hash, and its call limit is not used up (read only; enforced again at the reservation)
    if (g.schema_version !== '2' || !Array.isArray(g.capabilities)) throw capErr('capability_not_granted', 'the grant of this run lists no capabilities (it is not a v2 grant); refusing');
    const listed = g.capabilities.find((c) => c.name === p.capability);
    if (!listed) throw capErr('capability_not_granted', 'the grant of this run does not list this capability; refusing');
    if (listed.definition_hash !== p.definition_hash) throw capErr('capability_not_granted', 'the grant of this run pins another definition hash for this capability; refusing');
    let used;
    try { used = store.read(g).capability_calls?.[p.capability] ?? 0; } catch { throw capErr('ledger', 'the grant ledger cannot be read; refusing (fail closed)'); }
    if (used >= listed.max_calls) throw capErr('capability_calls_exhausted', `the grant allows ${listed.max_calls} call(s) of this capability across all runs and they are used; refusing`);
    if (r.capDrift.has(p.capability)) throw capErr('capability_drift', 'this capability changed earlier in this run and stays disabled for the rest of it; refusing without connecting');
    // 5. manifest, registry and vocabulary from the hand-installed files; the v2 check, then the v1 level 0 gate
    const dot = p.capability.indexOf('.');
    const server = p.capability.slice(0, dot); const tool = p.capability.slice(dot + 1);
    const mf = readManifest(config.mcp.capabilities_dir, server, tool);
    if (!mf.ok) throw deny('no usable manifest in the store');
    const m = mf.manifest;
    if (m.name !== p.capability || m.definition_hash !== p.definition_hash) throw deny('the stored manifest does not match the name and hash');
    const reg = readJsonFile(config.mcp.registry_file);
    if (!reg.ok) throw deny('the trust registry cannot be read');
    let vocabulary;
    try { vocabulary = loadScopeVocabulary(config.mcp.scopes_file); } catch { throw deny('the scope vocabulary cannot be read'); }
    const v = checkCapabilityAllowed({ grant: g, manifest: m, registry: reg.value, now: new Date(now()), vocabulary, builtins: [] });
    if (!v.allowed) {
      const why = String(v.reason).split(':')[0];
      if (why === 'grant_expired') throw expiredErr();
      throw deny(why.slice(0, 40));
    }
    const entry = reg.value.entries.find((e) => e.server_id === server && e.pinned_commit === m.origin.pinned_commit && e.definition_hash === m.definition_hash);
    if (m.origin.kind !== 'mcp') throw deny('origin_not_mcp');
    if (m.effect !== 'read') throw deny('effect_not_read');
    if (m.network?.egress !== 'none') throw deny('egress_not_none');
    if (!Array.isArray(m.credentials) || m.credentials.length !== 0) throw deny('credentials_not_allowed');
    if (entry?.trust_level !== 0) throw deny('trust_level_not_0');
    // 6. arguments: size, then the pinned inputSchema (a schema that does not compile is the capability's fault, not the runner's)
    if (Buffer.byteLength(canon, 'utf8') > MAX_ARGUMENT_BYTES) throw capErr('bad_arguments', 'the arguments are larger than 64 KiB; refusing');
    const ac = schemaChecker.check(`in:${m.definition_hash}`, m.tool_definition.inputSchema, p.arguments);
    if (ac.compile) throw deny('input_schema_unusable');
    if (!ac.ok) throw capErr('bad_arguments', `the arguments do not match the tool's input schema (${ac.errors.join('; ').slice(0, 200)}); refusing`);
    // 7 to 10: trust check, session, drift check, then the durable reservation (beforeCall), then tools/call on the same session
    const beforeCall = async () => {
      st.started = true;
      try { await runs.recordRequestStart(p.run_id, p.request_id, fp); } catch { st.abort = capErr('request_start_not_durable', 'the start of this request could not be made durable on disk; the tool was not called (fail closed); use a new request_id to try again'); return false; }
      try { st.lid = r.meter.reserveCapability(p.capability, listed.max_calls); } catch (e) { st.abort = e; return false; }
      try { await runs.recordRequestReserved(p.run_id, p.request_id, st.lid); } catch {
        try { r.meter.releaseCapability(st.lid); st.lid = null; } catch { /* conservative: the reservation stays counted */ }
        st.abort = capErr('request_start_not_durable', 'the reservation of this request could not be made durable on disk; the tool was not called (fail closed); use a new request_id to try again');
        return false;
      }
      return true;
    };
    const h = await mcpHost.call(server, {
      protocolVersion: m.origin.protocol_version, tool, arguments: p.arguments, pinnedHash: m.definition_hash, timeoutMs: entry.timeout_ms, maxResultBytes: entry.max_result_bytes,
      onServerRequest: () => {}, beforeCall,
    });
    st.h = h;
    const busyAlert = (code) => { if (h.busyWaits?.length >= 3 || code === 'server_busy') alert({ kind: 'busy', run_id: p.run_id, capability: p.capability, busy_retries: h.busyWaits?.length ?? 0, ...(code ? { code } : {}) }); };
    // 11. outcome
    if (!h.ok) {
      busyAlert(h.code);
      if (h.code === 'call_aborted') throw st.abort ?? capErr('internal', 'the call was stopped before it was sent; refusing (fail closed)');
      if (h.code === 'server_untrusted') alert({ kind: 'server_untrusted', run_id: p.run_id, capability: p.capability, part: h.detail });
      if (h.code === 'capability_drift') { r.capDrift.add(p.capability); alert({ kind: 'capability_drift', run_id: p.run_id, capability: p.capability, detail: h.detail, pinned: p.definition_hash, live: h.liveHash }); }
      if (h.code === 'capability_input_required') alert({ kind: 'capability_input_required', run_id: p.run_id, capability: p.capability, method: sanitize(h.detail ?? '').slice(0, 100), sent: h.sent === true });
      if (!h.sent) {
        // Nothing reached the tool. A reservation made on this session is released: both counts are refunded.
        if (st.lid) { try { r.meter.releaseCapability(st.lid); st.lid = null; } catch { /* conservative: it stays counted */ } }
        throw hostErr(h);
      }
      // Bytes of tools/call were written: the tool may have run. The reservation is kept (settled when the server asked for input).
      if (h.code === 'capability_input_required') { r.meter.settleCapability(st.lid); st.lid = null; throw hostErr(h); }
      throw capErr('request_outcome_unknown', `the server may have run this call, but no answer came back (${typeof h.detail === 'string' && /^[a-z_]{1,40}$/.test(h.detail) ? h.detail : 'lost'}); its reservation is kept and the call is not repeated; use a new request_id to try again`);
    }
    busyAlert(null);
    // The server answered tools/call: the call was executed and stays counted.
    r.meter.settleCapability(st.lid); st.lid = null;
    if (h.outcome === 'rpc_error') return { untrusted: true, capability: p.capability, is_error: true, error: { code: h.error?.code ?? null, message: sanitize(h.error?.message ?? '') } };
    const res = h.result;
    st.resultBytes = Buffer.byteLength(JSON.stringify(res), 'utf8');
    if (st.resultBytes > entry.max_result_bytes) throw capErr('capability_bad_output', 'the result is larger than this capability\'s max_result_bytes; nothing is returned (the call was counted)');
    if (m.tool_definition.outputSchema !== undefined && h.outcome === 'result') {
      const oc = res.structuredContent === undefined ? { ok: false } : schemaChecker.check(`out:${m.definition_hash}`, m.tool_definition.outputSchema, res.structuredContent);
      if (!oc.ok) throw capErr('capability_bad_output', 'the result does not match the tool\'s output schema; nothing is returned (the call was counted)');
    }
    return { untrusted: true, capability: p.capability, is_error: h.outcome === 'tool_error', content: Array.isArray(res.content) ? res.content : [], ...(res.structuredContent !== undefined ? { structured_content: res.structuredContent } : {}) };
  };

  const methods = {
    async ping() {
      return { result: { version: GATEWAY_VERSION, uptime_ms: Math.max(0, now() - startedAt), pid: process.pid, instance_id: instanceId, access, layout: layoutInfo() } };
    },
    async openRun(p) {
      if (typeof p.run_id !== 'string' || !RUN_ID.test(p.run_id)) throw bad('run_id is missing or malformed');
      if (open.has(p.run_id) || runs.exists(p.run_id)) throw new RequestError('run_exists', 'run id already used; refusing');
      const g = validateAnyGrant(p.grant);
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
      // One run per grant (Kevin, 2026-12-22 19:32): an approval is good for one run. The ledger records every run on a grant durably, so a
      // second openRun on the same grant is refused here, before it can push or merge, also after a gateway restart. The count and the
      // ledger's own open are done under one lock, so two openRuns cannot both pass. An unreadable ledger refuses (fail closed).
      const meter = store.lock('open-run', () => {
        let used;
        try { used = store.read(p.grant).runs; } catch { throw new RequestError('ledger', 'the grant ledger cannot be read; refusing (fail closed)'); }
        if (!Number.isSafeInteger(used)) throw new RequestError('ledger', 'the grant ledger gave no run count; refusing (fail closed)');
        if (used > 0) throw new RequestError('grant_used', 'this grant was already used by a run (one run per grant); approve a new task to run again');
        return createMeter(p.grant, { now, priceTable, model, ledger: store.meterLedger(), runId: p.run_id, ...(makeSink ? { sink: makeSink(p.run_id) } : {}) });
      });
      const left = Math.max(0, Date.parse(p.grant.expires_at) - now());
      const r = { meter, reservations: new Map(), inflight: 0, grant: structuredClone(p.grant), capDrift: new Set(), capLog: [], capLogTotal: 0, testCalls: 0, testing: false, pushing: false, merging: false, reviewing: false, merged: null, deadline_mono: mono() + BigInt(Number.isFinite(left) ? left : 0) * 1_000_000n };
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
    async call_capability(p) {
      // 0. A run that is not open here can still have recorded requests: a known request_id is answered from its record, before any other check.
      const canon0 = p && isPlainObject(p.arguments) ? canonArgs(p.arguments) : null;
      if (!open.has(p.run_id) && capParamsOk(p) && canon0 !== null && runs.exists(p.run_id)) {
        let rec; try { rec = runs.findRequest(p.run_id, p.request_id); } catch (e) { throw e instanceof RunFileTooLarge ? e : new RequestError('internal', 'cannot read the run record; refusing (fail closed)'); }
        if (rec) { const o = outcomeOf(rec, capFp(p, canon0)); if (o.err) throw o.err; return { result: o.result }; }
      }
      const r = run(p.run_id);
      const refused = (code) => { try { runs.capabilityRefused(p.run_id, { request_id: typeof p.request_id === 'string' && REQUEST_ID.test(p.request_id) ? p.request_id : undefined, capability: typeof p.capability === 'string' && CAP_NAME.test(p.capability) ? p.capability : undefined, code }); } catch { log('a capability_refused line could not be written'); } };
      let canon; let fp; let key; let replay = false;
      try {
        // 1. the run is live (grant still approved, deadline not passed), and MCP is configured
        if (!grantStillApproved(r)) throw revoked();
        if (monoExpired(r) || !(Date.parse(r.grant.expires_at) > now())) throw expiredErr();
        if (!config.mcp) throw capErr('mcp_off', SERVER_MSG.mcp_off);
        // 2. shape: exactly the five params, nothing that could carry a path, command, URL or credential
        for (const k of Object.keys(p)) if (!CAP_PARAMS.includes(k)) throw bad('unknown parameter; call_capability takes run_id, request_id, capability, definition_hash and arguments only');
        if (typeof p.request_id !== 'string' || !REQUEST_ID.test(p.request_id)) throw bad('request_id is required (1 to 100 of A-Z a-z 0-9 . _ : -)');
        if (typeof p.capability !== 'string' || !CAP_NAME.test(p.capability)) throw bad('capability must be <server_id>.<tool>');
        if (typeof p.definition_hash !== 'string' || !HEX64.test(p.definition_hash)) throw bad('definition_hash must be 64 lowercase hex characters');
        if (!isPlainObject(p.arguments)) throw bad('arguments must be a JSON object');
        canon = canonArgs(p.arguments);
        if (canon === null) throw bad('arguments cannot be canonicalised (no -0, NaN or Infinity)');
        // 3. dedup through the shared cache and the run file
        fp = capFp(p, canon);
        key = ckey(p.run_id, p.request_id);
        let seen = cache.get(key);
        if (!seen) {
          let rec; try { rec = runs.findRequest(p.run_id, p.request_id); } catch (e) { throw e instanceof RunFileTooLarge ? e : new RequestError('internal', 'cannot read the run record; refusing (fail closed)'); }
          if (rec) {
            const out = outcomeOf(rec, fp);
            if (rec.pending) { replay = true; throw out.err; }
            seen = { fp, done: Promise.resolve(out), settled: true };
            cache.set(key, seen); evict();
          }
        }
        if (seen) {
          cache.delete(key); cache.set(key, seen);
          if (seen.fp !== fp) throw new RequestError('request_id_conflict', 'request_id was already used on this run with different parameters; refusing');
          replay = true; // the recorded (or in-flight) outcome of this request_id, not a new call: no refusal line
          const o = await seen.done;
          if (o.err) throw o.err;
          return { result: o.result, run: r };
        }
      } catch (e) {
        if (!replay) refused(errorOf(e).code);
        throw e;
      }
      const entry = { fp, done: null, settled: false };
      cache.set(key, entry);
      r.inflight += 1;
      const t0 = now();
      // The call runs to completion even if the client has gone away; its outcome is persisted under the request_id before it counts as settled.
      entry.done = (async () => {
        const st = { started: false, lid: null, h: null, abort: null, resultBytes: 0 };
        let o;
        try { o = { result: await capCall(r, p, canon, fp, st) }; } catch (err) { o = { err }; }
        // what the overseer will see of this call (memory only, capped; a failure here never changes the call's outcome)
        try {
          r.capLogTotal += 1;
          if (r.capLog.length < MAX_CAPABILITY_CALLS_KEPT) r.capLog.push(capabilityCallRecord({ capability: p.capability, canon, redact, ...(o.err ? { error: errorOf(o.err) } : { result: o.result }) }));
        } catch { log('a capability call could not be kept for the review'); }
        try {
          const e = o.err ? errorOf(o.err) : null;
          if (!st.started) {
            // Refused before anything was recorded or reserved: one capability_refused line, the ledger untouched, and the request_id stays free.
            refused(e.code);
            cache.delete(key);
          } else {
            const h = st.h ?? {};
            // The outcome line first (a failed one flushed before the caller hears of it), then the audit line.
            if (e) await runs.recordRequestFailed(p.run_id, p.request_id, { fp, code: e.code, message: redact(e.message) });
            else {
              const text = JSON.stringify(redactDeep(o.result, redact));
              const bytes = Buffer.byteLength(text, 'utf8');
              // A large result is not kept: the line holds its sha256 and size, and a retry of this request_id gets request_result_unavailable (never a second execution).
              runs.recordRequest(p.run_id, p.request_id, bytes <= MAX_KEPT_RESULT_BYTES ? { ok: true, fp, cost_micro: 0, result: JSON.parse(text) } : { ok: true, fp, cost_micro: 0, result_sha256: sha256hex(text), result_bytes: bytes });
            }
            entry.settled = true;
            try { runs.capabilityCall(p.run_id, { request_id: p.request_id, capability: p.capability, definition_hash: p.definition_hash, args_sha256: sha256hex(canon), attempts: h.attempts ?? 0, result_bytes: st.resultBytes, ms: Math.max(0, Math.round(now() - t0)), outcome: e ? 'error' : h.outcome, ...(e ? { code: e.code } : {}), busy_retries: h.busyWaits?.length ?? 0 }); } catch { log('a capability_call line could not be written'); }
          }
        } catch (err2) {
          if (err2 instanceof DurabilityError) o = { err: new RequestError('request_start_not_durable', 'the outcome of this request could not be made durable on disk; the request failed and is not repeated (fail closed); use a new request_id to try again') };
          log('capability call outcome could not be persisted; the entry stays pinned in memory');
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
    async runTests(p) {
      // run_tests (specs/run-tests-spec.md R1, R3, R4, R6): the builder's test file and its scoped files go to the sandbox (uid 2040, no network,
      // no view of this gateway). The gateway checks them against the run's grant, keeps one audit line per call (the files' sha256, never the
      // files; the failing tests' names and first messages) and shows the counts to the overseer. Nothing is reserved or spent, and no merge check reads it: CI stays the merge gate.
      const r = run(p.run_id);
      if (typeof p.request_id !== 'string' || !/^[A-Za-z0-9._:-]{1,100}$/.test(p.request_id)) throw bad('request_id is missing or malformed');
      const line = (extra) => { try { runs.testsRun(p.run_id, { request_id: p.request_id, path: typeof p.path === 'string' ? p.path.slice(0, 300) : '', ...extra }); } catch { log('a tests_run line could not be written'); } };
      if (!grantStillApproved(r)) { line({ outcome: 'refused', code: 'grant_revoked' }); throw new RequestError('grant_revoked', 'the grant behind this run is no longer approved; refusing'); }
      const c = checkTestRequest(p, r.grant);
      if (!c.ok) { line({ outcome: 'refused', code: c.code }); throw new RequestError(c.code, c.message); }
      if (r.testing) throw new RequestError('busy', 'a test run is already in progress on this run');
      if (r.testCalls >= TEST_LIMITS.MAX_CALLS_PER_RUN) { line({ outcome: 'refused', code: 'tests_limit' }); throw new RequestError('tests_limit', `this run has used its ${TEST_LIMITS.MAX_CALLS_PER_RUN} test runs`); }
      r.testing = true; r.testCalls += 1; r.inflight += 1;
      const t0 = now();
      const base = { files_sha256: filesSha256(c.req.files), files: Object.keys(c.req.files).length, bytes: c.bytes };
      try {
        const sent = await (testDeps.send ?? sendTests)(c.req, testDeps.sendOptions ?? {});
        const ms = Math.max(0, Math.round(now() - t0));
        if (sent.answer === undefined) {
          line({ ...base, outcome: 'error', code: 'tests_unavailable', ms, retries: sent.retries });
          throw new RequestError('tests_unavailable', `the test sandbox could not be reached (${String(sent.transport).slice(0, 40)}); the build goes on without it`);
        }
        const a = sent.answer;
        if (!a || typeof a !== 'object' || Array.isArray(a)) { line({ ...base, outcome: 'error', code: 'tests_unavailable', ms }); throw new RequestError('tests_unavailable', 'the test sandbox answered with something that is not a result'); }
        if (typeof a.error === 'string') {
          const known = SANDBOX_CODES.includes(a.error) && a.error !== 'internal';
          line({ ...base, outcome: known ? 'refused' : 'error', code: known ? a.error : 'tests_unavailable', ms, retries: sent.retries });
          throw new RequestError(known ? a.error : 'tests_unavailable', `the test sandbox did not run the test: ${redact(String(a.message ?? a.error)).replace(/[^\x20-\x7e]/g, '?').slice(0, 200)}`);
        }
        const res = shapeAnswer(a, redact);
        line({ ...base, outcome: res.timeout ? 'timeout' : res.ok ? 'passed' : 'failed', passed: res.passed, failed: res.failed, ms, retries: sent.retries, failing: res.failing });
        // what the overseer sees: the file and the counts, never the output text (memory only, like the capability calls)
        try {
          r.capLogTotal += 1;
          if (r.capLog.length < MAX_CAPABILITY_CALLS_KEPT) r.capLog.push(Object.freeze({ capability: 'run_tests (builder-run in a sandbox, not CI)', arguments: c.req.path, outcome: `passed ${res.passed}, failed ${res.failed}${res.timeout ? ', stopped at the time limit' : ''}` }));
        } catch { log('a test run could not be kept for the review'); }
        return { result: res, run: r };
      } finally { r.testing = false; r.inflight -= 1; }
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
      const capCalls = () => { try { return store.read(r.grant).capability_calls ?? null; } catch { return 'unreadable'; } };
      try {
        const owner = rec.repo.split('/')[0];
        let pulls; try { pulls = await gh.listOpenPulls(rec.repo, owner, rec.branch); } catch (e) { throw ghFail(e); }
        if (!Array.isArray(pulls)) throw new RequestError('github_error', 'GitHub request failed: bad_shape');
        if (pulls.length > 1) throw new RequestError('pr_ambiguous', 'more than one open pull request exists for this branch; refusing');
        let pr = pulls[0]; let created = false;
        if (!pr) {
          let info; try { info = await gh.getRepo(rec.repo); } catch (e) { throw ghFail(e); }
          if (typeof info?.default_branch !== 'string' || !info.default_branch) throw new RequestError('github_error', 'GitHub request failed: bad_shape');
          try { pr = await gh.createPull(rec.repo, { title: prTitle(r.grant.task_id, p.run_id), head: rec.branch, base: info.default_branch, body: buildPrBody(rec, capCalls()) }); } catch (e) { throw ghFail(e); }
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
      const capCalls = () => { try { return store.read(r.grant).capability_calls ?? null; } catch { return 'unreadable'; } };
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
        const messages = buildMessages({ delimiter, diff, grant: r.grant, taskSpec, capabilityCalls: r.capLog, capabilityCallsTotal: r.capLogTotal });
        const meta = { prompt_sha256: sha256(JSON.stringify(messages)), diff_sha256: sha256(diff), capability_calls_shown: Math.min(r.capLog.length, MAX_CAPABILITY_CALLS_SHOWN), capability_calls_made: r.capLogTotal };
        const fail = (code, error, message, detail) => {
          try { recordReview(config.runs_dir, p.run_id, { ...base, ...meta, input_tokens: 0, output_tokens: 0, cost_micro: 0, error, ...(detail ? { error_detail: detail } : {}) }); } catch { /* the caller still gets the error below */ }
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
          // what the provider said, capped and redacted, so a refusal explains itself (an xAI key error showed only http_400, 2026-12-20)
          const said = redact(providerErrorText(out));
          throw fail('overseer_unavailable', `http_${out.status}`, `the overseer provider answered HTTP ${out.status}${said ? ` (${said})` : ''}; no review was made`, said || undefined);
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
          const d = evaluate({ mode: evalMode, modeLabel: mode === 'live' || cfgMode !== 'live' ? mode : (!rec0 ? 'dry_run (live configured, no push record)' : hold ? 'dry_run (live configured, merge hold)' : 'dry_run (live configured, repo not listed)'), run: run0, rec: repoOk ? rec : null, facts, cfg: config.github, riskTable: risk, contextPaths: ctxPaths, grant: r.grant, overseer: ov });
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
