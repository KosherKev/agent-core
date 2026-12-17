import { homedir } from 'node:os';
import { join, resolve, isAbsolute, dirname, sep } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isFreeModelId } from '../grant/index.js';

/** The only config version this code understands. Anything else is refused. */
export const CONFIG_VERSION = 1;

/** `AGENT_HOME`, else `~/.agent`. Everything the gateway owns lives under it (or at an explicit path in config.json). */
export function agentHome(env = process.env) {
  const h = env.AGENT_HOME;
  return resolve(typeof h === 'string' && h.trim() ? h : join(homedir(), '.agent'));
}

export const configPath = (home) => join(home, 'config.json');

const TOP_KEYS = ['config_version', 'socket_dir', 'socket_path', 'runner_group', 'ledger_dir', 'credentials_file', 'runs_dir', 'pid_file', 'grants_dir', 'inbox_dir', 'github', 'overseer', 'mcp', 'identities', 'allowed_peer_uids', 'providers',
  'provider_timeout_ms', 'idle_timeout_ms', 'max_response_bytes', 'max_request_bytes', 'max_connections', 'shutdown_grace_ms', 'request_read_timeout_ms', 'request_cache_max', 'run_file_max_bytes'];
/** Limits: [default, min, max]. All integers. */
export const LIMITS = Object.freeze({
  provider_timeout_ms: [120_000, 1, 600_000],
  idle_timeout_ms: [30_000, 1, 3_600_000],
  max_response_bytes: [8 * 1024 * 1024, 1024, 64 * 1024 * 1024],
  max_request_bytes: [1024 * 1024, 1024, 16 * 1024 * 1024],
  max_connections: [8, 1, 256],
  shutdown_grace_ms: [10_000, 0, 600_000],
  request_read_timeout_ms: [10_000, 1, 3_600_000],
  request_cache_max: [1024, 1, 1_000_000],
  run_file_max_bytes: [64 * 1024 * 1024, 1024, 256 * 1024 * 1024],
});
/** pushBranch settings: [default, min, max] for the bundle size cap. */
export const PUSH_MAX_BYTES = [5 * 1024 * 1024, 1024, 64 * 1024 * 1024];
export const DEFAULT_REMOTE_BASE = 'https://github.com/';
const OVERSEER_KEYS = ['provider', 'model', 'runner_vendors', 'allow_free_model', 'max_reviews_per_run', 'max_diff_bytes', 'monthly_cap_micro', 'review_ttl_seconds', 'timeout_ms'];
const OVERSEER_LIMITS = { max_diff_bytes: [200000, 1, 2_000_000], monthly_cap_micro: [5_000_000, 0, 1_000_000_000_000], review_ttl_seconds: [3600, 1, 86400], max_reviews_per_run: [3, 1, 10], timeout_ms: [60000, 1000, 300000] };
const GITHUB_KEYS = ['remote_base', 'push_max_bytes', 'merge_mode', 'api_base', 'required_checks', 'checks_app_id', 'live_repos', 'max_merges_per_day'];
export const MAX_MERGES_PER_DAY = [3, 1, 20];
const LIVE_REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const DEFAULT_API_BASE = 'https://api.github.com';
export const DEFAULT_REQUIRED_CHECKS = Object.freeze(['protect-locked-paths', 'tests']);
export const DEFAULT_CHECKS_APP_ID = 15368;
export const MERGE_MODES = Object.freeze(['off', 'dry_run', 'live']);
const CHECK_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._:\/()@+-]{0,99}$/;
/** https, or http only for 127.0.0.1 / localhost with a port (tests); origin only. */
export function checkApiBase(b) {
  if (typeof b !== 'string' || !b || b.length > 200 || /\s/.test(b)) return 'must be a non-empty string without whitespace';
  let u; try { u = new URL(b); } catch { return 'must be an https URL'; }
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return 'must be an origin only (no credentials, path, query or fragment)';
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.port) return null;
  return 'must be https (plain http only for 127.0.0.1 or localhost with a port)';
}
const normBase = (b) => (b.endsWith('/') ? b : `${b}/`);
/** https only (no credentials, query or fragment), or an absolute local path (for tests with a bare repo as the remote). */
export function checkRemoteBase(b) {
  if (typeof b !== 'string' || !b || b.length > 300 || b.includes('\0') || /\s/.test(b)) return 'must be a non-empty string without whitespace';
  if (b.startsWith('/')) return b.split('/').includes('..') ? 'a local path must not contain ..' : null;
  let u; try { u = new URL(b); } catch { return 'must be an https URL or an absolute local path'; }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return 'must be an https URL without credentials, query or fragment, or an absolute local path';
  return null;
}
const GROUP_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;
const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
const ID_KEYS = ['gateway_uid', 'runner_uid'];
// MCP host (build spec PR A). Optional; absent means the host is off. Linux only.
const MCP_KEYS = ['socket_root', 'gid', 'capabilities_dir', 'registry_file', 'scopes_file'];
export const DEFAULT_MCP_SOCKET_ROOT = '/run/agent-mcp';
const REPO_CONFIG = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'config');
/** The hand-installed manifest store (one v2 manifest per `<server_id>/<tool>.json`), the trust registry and the scope vocabulary: all under the locked config/ by default. */
export const DEFAULT_CAPABILITIES_DIR = join(REPO_CONFIG, 'capabilities');
export const DEFAULT_REGISTRY_FILE = join(REPO_CONFIG, 'trust-registry.json');
export const DEFAULT_SCOPES_FILE = join(REPO_CONFIG, 'capability-scopes.json');
const PROVIDER_KEYS = ['base_url', 'vendor'];
const VENDOR = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** Which rule overseer.runner_vendors breaks, or null. Never echoes a value (an entry could be a secret pasted by mistake): only the rule and an index. */
function runnerVendorsProblem(v) {
  if (v === undefined) return 'is required';
  if (!Array.isArray(v)) return 'must be an array';
  if (v.length === 0) return 'must not be empty';
  const bad = v.findIndex((x) => typeof x !== 'string' || !VENDOR.test(x));
  if (bad !== -1) return `entry ${bad} must match ^[a-z0-9][a-z0-9._-]{0,63}$`;
  if (new Set(v).size !== v.length) return 'contains a duplicate entry';
  return null;
}
const PROVIDER_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

const isUid = (n) => Number.isSafeInteger(n) && n >= 0;
const isPath = (s) => typeof s === 'string' && s.length > 0 && s.length < 1024 && !s.includes('\0');

/** https always; plain http only for loopback (so the test mock works and nothing can leave the machine in cleartext). */
export function checkBaseUrl(u) {
  let url;
  try { url = new URL(u); } catch { return 'base_url is not a valid URL'; }
  if (url.username || url.password || url.search || url.hash) return 'base_url must not carry credentials, a query or a fragment';
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return null;
  return 'base_url must be https (plain http only for loopback)';
}

/**
 * Validate a parsed config. Unknown keys and unknown versions are refused (fail closed).
 * Returns { valid, errors, config } where config has every path resolved against `home`.
 */
export function validateConfig(raw, home, platform = process.platform) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { valid: false, errors: ['config must be a JSON object'], config: null };
  if (raw.config_version !== CONFIG_VERSION) errors.push(`config_version must be ${CONFIG_VERSION} (got ${JSON.stringify(raw.config_version)?.slice(0, 30)}); unknown versions are refused`);
  for (const k of Object.keys(raw)) if (!TOP_KEYS.includes(k)) errors.push(`unknown key "${k.slice(0, 40)}"`);
  for (const k of ['socket_dir', 'ledger_dir', 'credentials_file', 'runs_dir', 'pid_file']) if (!isPath(raw[k])) errors.push(`${k} must be a non-empty path string`);
  if (raw.socket_path !== undefined && !isPath(raw.socket_path)) errors.push('socket_path must be a non-empty path string');
  if (raw.grants_dir !== undefined && !isPath(raw.grants_dir)) errors.push('grants_dir must be a non-empty path string');
  if (raw.inbox_dir !== undefined && !isPath(raw.inbox_dir)) errors.push('inbox_dir must be a non-empty path string');
  const gh = raw.github;
  if (gh !== undefined) {
    if (!gh || typeof gh !== 'object' || Array.isArray(gh)) errors.push('github must be an object');
    else {
      for (const k of Object.keys(gh)) if (!GITHUB_KEYS.includes(k)) errors.push(`unknown key "github.${k.slice(0, 40)}"`);
      if (gh.remote_base !== undefined) { const why = checkRemoteBase(gh.remote_base); if (why) errors.push(`github.remote_base: ${why}`); }
      const [, lo, hi] = PUSH_MAX_BYTES;
      if (gh.merge_mode !== undefined) {
        if (!MERGE_MODES.includes(gh.merge_mode)) errors.push('github.merge_mode must be "off", "dry_run" or "live"');
      }
      // live_repos and the daily cap are checked in every mode; "live" additionally needs the pieces below. No value is echoed (an entry is only named by its index).
      if (gh.live_repos !== undefined) {
        if (!Array.isArray(gh.live_repos)) errors.push('github.live_repos must be an array of owner/repo strings');
        else {
          const badRepo = gh.live_repos.findIndex((x) => typeof x !== 'string' || !LIVE_REPO.test(x));
          if (gh.live_repos.length > 50) errors.push('github.live_repos must have at most 50 entries');
          else if (badRepo !== -1) errors.push(`github.live_repos entry ${badRepo} must be owner/repo (letters, digits, . _ -)`);
          else if (new Set(gh.live_repos).size !== gh.live_repos.length) errors.push('github.live_repos contains a duplicate entry');
        }
      }
      if (gh.max_merges_per_day !== undefined && !(Number.isSafeInteger(gh.max_merges_per_day) && gh.max_merges_per_day >= MAX_MERGES_PER_DAY[1] && gh.max_merges_per_day <= MAX_MERGES_PER_DAY[2])) errors.push(`github.max_merges_per_day must be an integer from ${MAX_MERGES_PER_DAY[1]} to ${MAX_MERGES_PER_DAY[2]}`);
      if (gh.merge_mode === 'live') {
        if (gh.live_repos === undefined || (Array.isArray(gh.live_repos) && gh.live_repos.length === 0)) errors.push('github.merge_mode "live" requires github.live_repos (a non-empty list of owner/repo)');
        const o = raw.overseer;
        const overseerOk = o && typeof o === 'object' && !Array.isArray(o) && typeof o.provider === 'string' && typeof o.model === 'string' && runnerVendorsProblem(o.runner_vendors) === null && raw.providers && typeof raw.providers === 'object' && raw.providers[o.provider];
        if (!overseerOk) errors.push('github.merge_mode "live" requires a valid overseer section (provider, model and runner_vendors)');
      }
      if (gh.api_base !== undefined) { const why = checkApiBase(gh.api_base); if (why) errors.push(`github.api_base: ${why}`); }
      if (gh.required_checks !== undefined && !(Array.isArray(gh.required_checks) && gh.required_checks.length >= 1 && gh.required_checks.length <= 20 && gh.required_checks.every((n) => typeof n === 'string' && CHECK_NAME.test(n)) && new Set(gh.required_checks).size === gh.required_checks.length)) errors.push('github.required_checks must be 1 to 20 distinct check names');
      if (gh.checks_app_id !== undefined && !(Number.isSafeInteger(gh.checks_app_id) && gh.checks_app_id > 0)) errors.push('github.checks_app_id must be a positive integer');
      if (gh.push_max_bytes !== undefined && !(Number.isSafeInteger(gh.push_max_bytes) && gh.push_max_bytes >= lo && gh.push_max_bytes <= hi)) errors.push(`github.push_max_bytes must be an integer from ${lo} to ${hi}`);
    }
  }
  const mc = raw.mcp;
  if (mc !== undefined) {
    if (!mc || typeof mc !== 'object' || Array.isArray(mc)) errors.push('mcp must be an object');
    else {
      if (platform !== 'linux') errors.push('mcp is supported on Linux only; remove the mcp section on this platform');
      for (const k of Object.keys(mc)) if (!MCP_KEYS.includes(k)) errors.push(`unknown key "mcp.${k.slice(0, 40)}"`);
      if (!isUid(mc.gid)) errors.push('mcp.gid must be a non-negative integer gid (the group of the MCP server sockets)');
      for (const k of ['socket_root', 'capabilities_dir', 'registry_file', 'scopes_file']) if (mc[k] !== undefined && !(isPath(mc[k]) && isAbsolute(mc[k]))) errors.push(`mcp.${k} must be an absolute path`);
      if (isPath(mc.socket_root) && isAbsolute(mc.socket_root) && (inside(resolve(mc.socket_root), home) || inside(home, resolve(mc.socket_root)))) errors.push('mcp.socket_root and AGENT_HOME must be separate directories');
    }
  }
  const ov = raw.overseer;
  if (ov !== undefined) {
    if (!ov || typeof ov !== 'object' || Array.isArray(ov)) errors.push('overseer must be an object');
    else {
      for (const k of Object.keys(ov)) if (!OVERSEER_KEYS.includes(k)) errors.push(`unknown key "overseer.${k.slice(0, 40)}"`);
      if ((ov.provider === undefined) !== (ov.model === undefined)) errors.push('overseer.provider and overseer.model must be given together (there are no defaults)');
      if (ov.provider !== undefined && !(typeof ov.provider === 'string' && PROVIDER_NAME.test(ov.provider) && raw.providers && typeof raw.providers === 'object' && raw.providers[ov.provider])) errors.push('overseer.provider must name a provider listed in providers');
      const rvErr = runnerVendorsProblem(ov.runner_vendors);
      if (rvErr) errors.push(`overseer.runner_vendors ${rvErr}`);
      else if (ov.provider !== undefined && typeof ov.provider === 'string' && raw.providers?.[ov.provider] && typeof raw.providers[ov.provider] === 'object') {
        const v = raw.providers[ov.provider].vendor ?? ov.provider;
        if (typeof v === 'string' && ov.runner_vendors.includes(v)) errors.push(`overseer vendor "${v.slice(0, 64)}" is listed in overseer.runner_vendors; the overseer must be a different vendor from the runner`);
      }
      if (ov.allow_free_model !== undefined && typeof ov.allow_free_model !== 'boolean') errors.push('overseer.allow_free_model must be true or false');
      else if (typeof ov.model === 'string' && isFreeModelId(ov.model) && ov.allow_free_model !== true) errors.push('overseer.allow_free_model must be true to use a free model id (ending in ":free"): reviews of a free model count as zero cost against the monthly cap, so the cap cannot protect you');
      if (ov.model !== undefined && !(typeof ov.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,120}$/.test(ov.model))) errors.push('overseer.model is not a valid model id');
      for (const [k, [, lo, hi]] of Object.entries(OVERSEER_LIMITS)) if (ov[k] !== undefined && !(Number.isSafeInteger(ov[k]) && ov[k] >= lo && ov[k] <= hi)) errors.push(`overseer.${k} must be an integer from ${lo} to ${hi}`);
    }
  }
  if (isPath(raw.socket_dir) && !isAbsolute(raw.socket_dir)) errors.push('socket_dir must be an absolute path (it lives outside AGENT_HOME)');
  const grp = raw.runner_group;
  if (!(typeof grp === 'string' && GROUP_NAME.test(grp)) && !isUid(grp)) errors.push('runner_group must be a group name or a non-negative integer gid');
  for (const [k, [, lo, hi]] of Object.entries(LIMITS)) {
    if (raw[k] === undefined || (Number.isSafeInteger(raw[k]) && raw[k] >= lo && raw[k] <= hi)) continue;
    errors.push(k === 'run_file_max_bytes' && Number.isSafeInteger(raw[k]) && raw[k] > hi
      ? `${k} is ${raw[k]}, over the ceiling of ${hi} bytes (256 MiB): a run file is read into one JavaScript string, and larger values cannot be read reliably; lower it`
      : `${k} must be an integer from ${lo} to ${hi}`);
  }
  const ids = raw.identities;
  if (!ids || typeof ids !== 'object' || Array.isArray(ids)) errors.push('identities must be an object');
  else {
    for (const k of Object.keys(ids)) if (!ID_KEYS.includes(k)) errors.push(`unknown key "identities.${k.slice(0, 40)}"`);
    for (const k of ID_KEYS) if (!isUid(ids[k])) errors.push(`identities.${k} must be a non-negative integer uid`);
  }
  if (raw.allowed_peer_uids !== undefined && (!Array.isArray(raw.allowed_peer_uids) || !raw.allowed_peer_uids.every(isUid))) errors.push('allowed_peer_uids must be an array of non-negative integer uids (optional: only used with a peer-uid probe)');
  const prov = raw.providers;
  if (!prov || typeof prov !== 'object' || Array.isArray(prov)) errors.push('providers must be an object');
  else {
    for (const [name, p] of Object.entries(prov)) {
      if (!PROVIDER_NAME.test(name)) { errors.push(`provider name "${name.slice(0, 40)}" is invalid`); continue; }
      if (!p || typeof p !== 'object' || Array.isArray(p)) { errors.push(`providers.${name} must be an object`); continue; }
      for (const k of Object.keys(p)) if (!PROVIDER_KEYS.includes(k)) errors.push(`unknown key "providers.${name}.${k.slice(0, 40)}"`);
      const why = typeof p.base_url === 'string' ? checkBaseUrl(p.base_url) : 'base_url must be a string';
      if (why) errors.push(`providers.${name}: ${why}`);
      if (p.vendor !== undefined && !(typeof p.vendor === 'string' && VENDOR.test(p.vendor))) errors.push(`providers.${name}.vendor must match ^[a-z0-9][a-z0-9._-]{0,63}$`);
    }
  }
  if (errors.length) return { valid: false, errors, config: null };
  const at = (p) => (isAbsolute(p) ? resolve(p) : resolve(home, p));
  const socketDir = resolve(raw.socket_dir);
  const socketPath = raw.socket_path === undefined ? join(socketDir, 'gateway.sock') : resolve(socketDir, raw.socket_path);
  if (dirname(socketPath) !== socketDir) errors.push('socket_path must be directly inside socket_dir');
  if (inside(socketDir, home) || inside(home, socketDir)) errors.push('socket_dir and AGENT_HOME must be separate directories (the runner reaches the socket but never the state)');
  for (const k of ['ledger_dir', 'credentials_file', 'runs_dir', 'pid_file']) if (!inside(at(raw[k]), home) || at(raw[k]) === home) errors.push(`${k} must be inside AGENT_HOME`);
  const grantsDir = at(raw.grants_dir ?? 'grants');
  if (!inside(grantsDir, home) || grantsDir === home) errors.push('grants_dir must be inside AGENT_HOME and not AGENT_HOME itself');
  const inboxDir = at(raw.inbox_dir ?? 'inbox');
  if (!inside(inboxDir, home) || inboxDir === home) errors.push('inbox_dir must be inside AGENT_HOME and not AGENT_HOME itself');
  if (errors.length) return { valid: false, errors, config: null };
  const config = Object.freeze({
    config_version: CONFIG_VERSION, home,
    socket_dir: socketDir, socket_path: socketPath, runner_group: raw.runner_group, ledger_dir: at(raw.ledger_dir), credentials_file: at(raw.credentials_file), runs_dir: at(raw.runs_dir), pid_file: at(raw.pid_file), grants_dir: grantsDir, inbox_dir: inboxDir,
    github: Object.freeze({ remote_base: normBase(raw.github?.remote_base ?? DEFAULT_REMOTE_BASE), push_max_bytes: raw.github?.push_max_bytes ?? PUSH_MAX_BYTES[0], merge_mode: raw.github?.merge_mode ?? 'off', api_base: new URL(raw.github?.api_base ?? DEFAULT_API_BASE).origin, live_repos: Object.freeze([...(raw.github?.live_repos ?? [])]), max_merges_per_day: raw.github?.max_merges_per_day ?? MAX_MERGES_PER_DAY[0], required_checks: Object.freeze([...(raw.github?.required_checks ?? DEFAULT_REQUIRED_CHECKS)]), checks_app_id: raw.github?.checks_app_id ?? DEFAULT_CHECKS_APP_ID }),
    overseer: Object.freeze({ provider: raw.overseer?.provider ?? null, model: raw.overseer?.model ?? null, runner_vendors: Object.freeze([...(raw.overseer?.runner_vendors ?? [])]), allow_free_model: raw.overseer?.allow_free_model === true, vendor: raw.overseer?.provider ? (prov[raw.overseer.provider].vendor ?? raw.overseer.provider) : null, ...Object.fromEntries(Object.entries(OVERSEER_LIMITS).map(([k, [d]]) => [k, raw.overseer?.[k] ?? d])) }),
    mcp: raw.mcp === undefined ? null : Object.freeze({ socket_root: resolve(raw.mcp.socket_root ?? DEFAULT_MCP_SOCKET_ROOT), gid: raw.mcp.gid, capabilities_dir: resolve(raw.mcp.capabilities_dir ?? DEFAULT_CAPABILITIES_DIR), registry_file: resolve(raw.mcp.registry_file ?? DEFAULT_REGISTRY_FILE), scopes_file: resolve(raw.mcp.scopes_file ?? DEFAULT_SCOPES_FILE) }),
    identities: Object.freeze({ gateway_uid: ids.gateway_uid, runner_uid: ids.runner_uid }),
    allowed_peer_uids: Object.freeze([...(raw.allowed_peer_uids ?? [])]),
    ...Object.fromEntries(Object.entries(LIMITS).map(([k, [d]]) => [k, raw[k] ?? d])),
    providers: Object.freeze(Object.fromEntries(Object.entries(prov).map(([k, v]) => [k, Object.freeze({ base_url: v.base_url.replace(/\/+$/, ''), vendor: v.vendor ?? k })]))),
  });
  return { valid: true, errors: [], config };
}

/** Read and validate `<home>/config.json`. Never throws: { valid:false, errors } on any problem. */
export function loadConfig(home = agentHome(), readFile = (p) => readFileSync(p, 'utf8')) {
  let raw;
  try { raw = JSON.parse(readFile(configPath(home))); } catch (e) { return { valid: false, errors: [`cannot read ${configPath(home)} as JSON (${e?.code ?? 'parse error'})`], config: null, denied: e?.code === 'EACCES' || e?.code === 'EPERM' }; }
  return validateConfig(raw, home);
}

// Linux: /var/run is a symlink to /run and doctor rejects it, so use /run.
// macOS: /var/run sits under the allowed /var -> private/var link.
export function defaultSocketDir(platform = process.platform) {
  return platform === 'darwin' ? '/var/run/agent-gateway' : '/run/agent-gateway';
}

/** The default config.json content for a fresh home (paths relative to home). */
export function defaultConfig({ gatewayUid, runnerUid, socketDir = defaultSocketDir(), runnerGroup = 'agent-runner' }) {
  return {
    config_version: CONFIG_VERSION,
    socket_dir: socketDir, runner_group: runnerGroup,
    ledger_dir: 'ledger', credentials_file: 'credentials.json', runs_dir: 'runs', pid_file: 'gateway.pid', grants_dir: 'grants', inbox_dir: 'inbox',
    identities: { gateway_uid: gatewayUid, runner_uid: runnerUid },
    providers: {},
  };
}
