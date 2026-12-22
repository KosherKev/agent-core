import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Runner-side settings for the run loop. Swappable choices (provider, model, timings, the clone source) live here, not in the loop.
 * A JSON file named by AGENT_RUN_CONFIG overrides these keys; unknown keys are refused.
 */
export const DEFAULTS = Object.freeze({
  repo: 'github.com/KosherKev/agent-core',
  gateway_repo: 'KosherKev/agent-core',
  clone_url: 'https://github.com/KosherKev/agent-core.git',
  provider: 'groq',
  model: 'openai/gpt-oss-120b',
  max_tokens: 4096,
  max_steps: 30,
  review_retry_s: 120,
  ci_wait_first_s: 90,
  ci_poll_s: 60,
  ci_max_decisions: 6,
  call_timeout_ms: 30000,
  model_timeout_ms: 120000,
  push_timeout_ms: 120000,
  review_timeout_ms: 120000,
  merge_timeout_ms: 120000,
  grant_max_usd: 0.25,
  grant_max_tool_calls: 40,
  grant_expires_hours: 2,
  // The highest tiers a scoped task may reach (a ceiling; a scratch task is always ["low"]). The gateway never merges high or payments.
  grant_allowed_risk_tiers: Object.freeze(['low', 'medium']),
  scratch_dir: 'docs/agent-scratch',
  workdir_root: null,
  socket_dir: null,
  // MCP capabilities a task may use, copied by hand from the installed manifests (first-connector spec 3.2). Empty: tasks get v1 grants and
  // the builder offers no capability tool. Each entry: name (server.tool), definition_hash (the pinned hash), max_calls (per grant) and
  // line (what the model is shown for this tool, written by us, never the server's own description; it starts with "<name>: ").
  capabilities: Object.freeze([]),
});

export const MAX_CAPABILITIES = 16;
const CAP_KEYS = ['name', 'definition_hash', 'max_calls', 'line'];
const CAP_NAME = /^[a-z][a-z0-9-]{1,31}\.[A-Za-z0-9_.-]{1,128}$/;

/** Check the capabilities list; returns a frozen copy or throws an Error naming the problem. */
function checkCapabilities(list) {
  if (!Array.isArray(list)) throw new Error('run config: capabilities must be an array');
  if (list.length > MAX_CAPABILITIES) throw new Error(`run config: capabilities holds at most ${MAX_CAPABILITIES} entries`);
  const seen = new Set();
  return Object.freeze(list.map((c, i) => {
    const at = `run config: capabilities[${i}]`;
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error(`${at} must be an object`);
    for (const k of Object.keys(c)) if (!CAP_KEYS.includes(k)) throw new Error(`${at}: unknown key "${k.slice(0, 40)}"`);
    if (typeof c.name !== 'string' || !CAP_NAME.test(c.name)) throw new Error(`${at}.name must be <server>.<tool>`);
    if (seen.has(c.name)) throw new Error(`${at}.name is listed twice`);
    seen.add(c.name);
    if (typeof c.definition_hash !== 'string' || !/^[0-9a-f]{64}$/.test(c.definition_hash)) throw new Error(`${at}.definition_hash must be 64 lower-case hex`);
    if (!Number.isSafeInteger(c.max_calls) || c.max_calls < 1 || c.max_calls > 1000) throw new Error(`${at}.max_calls must be a whole number from 1 to 1000`);
    if (typeof c.line !== 'string' || c.line.length > 500 || !/^[\x20-\x7e]+$/.test(c.line) || !c.line.startsWith(`${c.name}: `)) throw new Error(`${at}.line must be printable ASCII, at most 500 chars, starting with "${c.name}: "`);
    return Object.freeze({ name: c.name, definition_hash: c.definition_hash, max_calls: c.max_calls, line: c.line });
  }));
}

const POSITIVE = ['max_tokens', 'max_steps', 'ci_max_decisions', 'call_timeout_ms', 'model_timeout_ms', 'push_timeout_ms', 'review_timeout_ms', 'merge_timeout_ms', 'grant_max_usd', 'grant_max_tool_calls', 'grant_expires_hours'];
const NON_NEGATIVE = ['review_retry_s', 'ci_wait_first_s', 'ci_poll_s'];
const STRINGS = ['repo', 'gateway_repo', 'clone_url', 'provider', 'model', 'scratch_dir'];

/** Merge overrides over the defaults and check them. Throws an Error naming the bad key. */
export function makeRunConfig(overrides = {}) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) throw new Error('run config must be an object');
  for (const k of Object.keys(overrides)) if (!(k in DEFAULTS)) throw new Error(`run config: unknown key "${k}"`);
  const c = { ...DEFAULTS, ...overrides };
  for (const k of POSITIVE) if (typeof c[k] !== 'number' || !Number.isFinite(c[k]) || c[k] <= 0) throw new Error(`run config: ${k} must be a positive number`);
  for (const k of NON_NEGATIVE) if (typeof c[k] !== 'number' || !Number.isFinite(c[k]) || c[k] < 0) throw new Error(`run config: ${k} must be zero or more`);
  for (const k of STRINGS) if (typeof c[k] !== 'string' || !c[k]) throw new Error(`run config: ${k} must be a non-empty string`);
  if (!Array.isArray(c.grant_allowed_risk_tiers) || !c.grant_allowed_risk_tiers.length || !c.grant_allowed_risk_tiers.every((t) => t === 'low' || t === 'medium')) throw new Error('run config: grant_allowed_risk_tiers must be a non-empty array of "low" and "medium"');
  for (const k of ['workdir_root', 'socket_dir']) if (c[k] !== null && (typeof c[k] !== 'string' || !c[k])) throw new Error(`run config: ${k} must be a path or null`);
  c.capabilities = checkCapabilities(c.capabilities);
  return Object.freeze(c);
}

/** Load the run config for a real run: AGENT_RUN_CONFIG (a JSON file) over the defaults. The socket directory defaults to AGENT_SOCKET_DIR, the work root to a folder under the agent home. */
export function loadRunConfig(env = process.env, read = (p) => readFileSync(p, 'utf8')) {
  let o = {};
  if (env.AGENT_RUN_CONFIG) {
    try { o = JSON.parse(read(env.AGENT_RUN_CONFIG)); } catch { throw new Error('run config: AGENT_RUN_CONFIG is not readable JSON'); }
  }
  const c = makeRunConfig(o);
  const home = env.AGENT_HOME || join(homedir(), '.agent');
  return makeRunConfig({ ...o, socket_dir: c.socket_dir ?? env.AGENT_SOCKET_DIR ?? null, workdir_root: c.workdir_root ?? join(home, 'runs-work') });
}
