/** Text scrubbing for recall output and the query log: printable ASCII only, secret-shaped substrings redacted, then cut to a maximum. */

const REDACTED = '[REDACTED]';
const SHA_CONTEXT = /(sha|commit|head|base|tip|hash|digest)[A-Za-z0-9_]*["']?\s*[:=]?\s*["']?$/i;

const PATTERNS = [
  [/-----BEGIN[\s\S]*?(?:-----END[^-]*-----|$)/g, REDACTED],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{8,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{8,}/g, REDACTED],
  [/\bxai-[A-Za-z0-9]{8,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{12,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, REDACTED],
  [/\b(?:sk_live_|sk_test_|rk_live_|rk_test_)[a-zA-Z0-9]{8,}\b/g, REDACTED],
  [/\b(password|passwd|secret|token|api[_-]?key|apikey)(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi, `$1$2${REDACTED}`],
];

/** Hex runs of 32 or more are redacted unless they follow a sha-like field name (commit and file hashes are references, not secrets). */
function redactLongHex(s) {
  return s.replace(/\b[0-9a-fA-F]{32,}\b/g, (m, off) => (SHA_CONTEXT.test(s.slice(Math.max(0, off - 40), off)) ? m : REDACTED));
}

/** Base64-looking runs of 40 or more characters that mix letters and digits. */
function redactLongBase64(s) {
  return s.replace(/[A-Za-z0-9+/]{40,}={0,2}/g, (m) => (/[A-Za-z]/.test(m) && /[0-9]/.test(m) && !/^[0-9a-fA-F]+$/.test(m) ? REDACTED : m));
}

export function scrub(text, max = 160) {
  let s = String(text ?? '').replace(/[^\x20-\x7e]/g, '?');
  for (const [re, to] of PATTERNS) s = s.replace(re, to);
  s = redactLongHex(s);
  s = redactLongBase64(s);
  const cap = Number.isSafeInteger(max) && max >= 0 ? max : 160;
  return s.length > cap ? s.slice(0, cap) : s;
}

/** True for file names recall must never read. */
export function DENY_FILE(name) {
  const n = String(name ?? '').toLowerCase();
  return n === 'credentials.json' || n.endsWith('.pem') || n.endsWith('.key') || n.startsWith('.env') || n.startsWith('id_') || n.endsWith('.p12') || n.includes('secret') || n.includes('token') || n.endsWith('.bak');
}
