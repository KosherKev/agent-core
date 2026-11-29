import { readFileSync, statSync } from 'node:fs';

/**
 * Load the gateway's credential store: a JSON file { "providers": { "<name>": "<key>" }, "github": { "token": "<token>" } (optional) }, mode 0600, owned by the gateway uid.
 * Fails closed (throws) on a loose mode, a foreign owner, or a malformed file. Error messages never contain a key.
 * Returns { get(provider) -> string|null, githubToken() -> string|null, secrets() -> string[] } ; the secrets list exists only so the redactor can scrub them.
 */
export function loadCredentials(path, { uid = typeof process.getuid === 'function' ? process.getuid() : undefined, io = { statSync, readFileSync } } = {}) {
  let st;
  try { st = io.statSync(path); } catch { throw new Error('credential file is missing or unreadable; refusing'); }
  if (!st.isFile()) throw new Error('credential path is not a regular file; refusing');
  if ((st.mode & 0o077) !== 0) throw new Error('credential file must be mode 0600 (chmod 600 it); refusing');
  if (uid !== undefined && st.uid !== uid) throw new Error('credential file is not owned by the gateway user; refusing');
  let data;
  try { data = JSON.parse(io.readFileSync(path, 'utf8')); } catch { throw new Error('credential file is not valid JSON; refusing'); }
  const p = data?.providers;
  if (!data || typeof data !== 'object' || Object.keys(data).some((k) => k !== 'providers' && k !== 'github') || !p || typeof p !== 'object' || Array.isArray(p)) throw new Error('credential file must be { "providers": { name: key } } with an optional "github" entry; refusing');
  let ghToken = null;
  if (data.github !== undefined) {
    const gh = data.github;
    if (!gh || typeof gh !== 'object' || Array.isArray(gh) || Object.keys(gh).some((k) => k !== 'token') || typeof gh.token !== 'string' || gh.token.length < 8 || /\s/.test(gh.token)) throw new Error('credential file github entry must be { "token": "<token>" }; refusing');
    ghToken = gh.token;
  }
  const keys = new Map();
  for (const [name, key] of Object.entries(p)) {
    if (typeof key !== 'string' || key.length < 8 || /\s/.test(key)) throw new Error('credential file has a malformed key; refusing');
    keys.set(name, key);
  }
  // The token is also redacted in the form it takes inside an Authorization header (base64 of x-access-token:<token>).
  const extra = ghToken === null ? [] : [ghToken, Buffer.from(`x-access-token:${ghToken}`).toString('base64')];
  return Object.freeze({ get: (name) => keys.get(name) ?? null, githubToken: () => ghToken, secrets: () => [...keys.values(), ...extra] });
}

/** Redactor that removes every known key verbatim plus common key and bearer shapes. */
export function makeRedactor(secrets = []) {
  const known = secrets.filter((s) => typeof s === 'string' && s.length >= 4);
  return (text) => {
    let s = String(text);
    for (const k of known) s = s.split(k).join('[REDACTED]');
    return s.replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]').replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]').replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  };
}

/** Deep-redact every string in a JSON-able value. */
export function redactDeep(v, redact) {
  if (typeof v === 'string') return redact(v);
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, redact));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x, redact)]));
  return v;
}
