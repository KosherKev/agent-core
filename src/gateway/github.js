import https from 'node:https';
import http from 'node:http';

/**
 * A small GitHub REST client for the merge decision. node:https only (node:http only for a loopback api_base, so tests can run a fake GitHub).
 * It can call exactly the endpoints below and nothing else: eight reads and TWO writes (POST /repos/{o}/{r}/pulls, and PUT /repos/{o}/{r}/pulls/{n}/merge).
 * There is no method for a PATCH or a DELETE, no branch deletion and no revert, and the request function refuses any method and path that is not on the allowlist.
 * Limits: 1 MiB response, 15 s, no redirects (any 3xx is an error), JSON only. Every failure is a GithubError carrying a short class; a response body,
 * a header or the token is never put in an error.
 */

export class GithubError extends Error { constructor(kind, message) { super(message ?? kind); this.name = 'GithubError'; this.kind = kind; } }

export const API_VERSION = '2022-11-28';
export const USER_AGENT = 'agent-core-gateway';
export const MAX_RESPONSE_BYTES = 1024 * 1024;
export const TIMEOUT_MS = 15_000;

const SEG = '[A-Za-z0-9._-]{1,100}';
const SHA = '[0-9a-f]{40,64}';
/** The allowlist: [method, path pattern]. Anything else is refused before a socket is opened. */
export const ALLOWED = Object.freeze([
  ['GET', new RegExp(`^/repos/${SEG}/${SEG}$`)],
  ['GET', new RegExp(`^/repos/${SEG}/${SEG}/branches/[A-Za-z0-9._%-]{1,300}$`)],
  ['GET', new RegExp(`^/repos/${SEG}/${SEG}/pulls\\?state=open&head=[A-Za-z0-9._%-]{1,400}&per_page=100$`)],
  ['GET', new RegExp(`^/repos/${SEG}/${SEG}/pulls/[0-9]{1,9}$`)],
  ['GET', new RegExp(`^/repos/${SEG}/${SEG}/commits/${SHA}/check-runs\\?per_page=100$`)],
  // N6 (merge:revert-plan, merge:note): one commit, read only (message, parents, files)
  ['GET', new RegExp(`^/repos/${SEG}/${SEG}/commits/${SHA}$`)],
  ['GET', new RegExp(`^/repos/${SEG}/${SEG}/compare/${SHA}\\.\\.\\.${SHA}$`)],
  ['GET', new RegExp(`^/repos/${SEG}/${SEG}/contents/\\.github/locked-paths\\.txt\\?ref=${SHA}$`)],
  ['POST', new RegExp(`^/repos/${SEG}/${SEG}/pulls$`)],
  ['PUT', new RegExp(`^/repos/${SEG}/${SEG}/pulls/[0-9]{1,9}/merge$`)],
]);
export const endpointAllowed = (method, path) => ALLOWED.some(([m, re]) => m === method && re.test(path));

const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SHA_RE = /^[0-9a-f]{40,64}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,200}$/;
const need = (ok, what) => { if (!ok) throw new GithubError('bad_argument', `bad ${what}`); };

/**
 * createGithubClient({ config, credentials, timeoutMs, maxBytes }): { getRepo, getBranchTip, listOpenPulls, getPull, getCheckRuns, getCommit, compare, getLockedPathsFile, createPull }.
 * `config.github.api_base` fixes the host. The token is read from `credentials` at call time and used only in the Authorization header.
 */
export function createGithubClient({ config, credentials, timeoutMs = TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES }) {
  const base = new URL(config.github.api_base);
  const lib = base.protocol === 'https:' ? https : http;

  function request(method, path, body) {
    if (!endpointAllowed(method, path)) return Promise.reject(new GithubError('endpoint_not_allowed'));
    const token = credentials?.githubToken?.() ?? null;
    if (!token) return Promise.reject(new GithubError('no_token'));
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v); };
      const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION, 'user-agent': USER_AGENT, 'accept-encoding': 'identity' };
      if (payload) { headers['content-type'] = 'application/json'; headers['content-length'] = String(payload.length); }
      let req;
      const timer = setTimeout(() => { finish(reject, new GithubError('timeout')); try { req?.destroy(); } catch { /* gone */ } }, timeoutMs);
      try {
        req = lib.request({ protocol: base.protocol, hostname: base.hostname.replace(/^\[|\]$/g, ''), port: base.port || undefined, method, path, headers, agent: false }, (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) { res.destroy(); return finish(reject, new GithubError('redirect')); }
          const declared = Number(res.headers['content-length']);
          if (Number.isFinite(declared) && declared > maxBytes) { res.destroy(); return finish(reject, new GithubError('too_large')); }
          const chunks = []; let total = 0;
          res.on('data', (c) => { total += c.length; if (total > maxBytes) { res.destroy(); finish(reject, new GithubError('too_large')); return; } chunks.push(c); });
          res.on('error', () => finish(reject, new GithubError('network')));
          res.on('end', () => {
            if (status === 403 || status === 429) return finish(reject, new GithubError('rate_limited', `rate_limited_or_forbidden_${status}`));
            if (status < 200 || status >= 300) return finish(reject, new GithubError(`http_${status}`));
            let json;
            try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return finish(reject, new GithubError('bad_json')); }
            if (json === null || typeof json !== 'object') return finish(reject, new GithubError('bad_json'));
            finish(resolve, json);
          });
        });
        req.on('error', () => finish(reject, new GithubError('network')));
        if (payload) req.write(payload);
        req.end();
      } catch { finish(reject, new GithubError('network')); }
    });
  }

  const repoPath = (repo) => { need(typeof repo === 'string' && REPO.test(repo), 'repo'); return `/repos/${repo}`; };
  const enc = encodeURIComponent;
  return Object.freeze({
    getRepo: (repo) => request('GET', repoPath(repo)),
    getBranchTip: (repo, branch) => { need(typeof branch === 'string' && BRANCH.test(branch), 'branch'); return request('GET', `${repoPath(repo)}/branches/${enc(branch)}`); },
    listOpenPulls: (repo, owner, branch) => { need(typeof owner === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(owner), 'owner'); need(typeof branch === 'string' && BRANCH.test(branch), 'branch'); return request('GET', `${repoPath(repo)}/pulls?state=open&head=${enc(`${owner}:${branch}`)}&per_page=100`); },
    getPull: (repo, n) => { need(Number.isSafeInteger(n) && n > 0 && n < 1e9, 'pull number'); return request('GET', `${repoPath(repo)}/pulls/${n}`); },
    getCheckRuns: (repo, sha) => { need(typeof sha === 'string' && SHA_RE.test(sha), 'sha'); return request('GET', `${repoPath(repo)}/commits/${sha}/check-runs?per_page=100`); },
    getCommit: (repo, sha) => { need(typeof sha === 'string' && SHA_RE.test(sha), 'sha'); return request('GET', `${repoPath(repo)}/commits/${sha}`); },
    compare: (repo, baseSha, headSha) => { need(SHA_RE.test(baseSha) && SHA_RE.test(headSha), 'sha'); return request('GET', `${repoPath(repo)}/compare/${baseSha}...${headSha}`); },
    getLockedPathsFile: (repo, baseSha) => { need(typeof baseSha === 'string' && SHA_RE.test(baseSha), 'sha'); return request('GET', `${repoPath(repo)}/contents/.github/locked-paths.txt?ref=${baseSha}`); },
    /** The one write: open a pull request. `body` is built by the gateway (merge.js), never from runner text. */
    createPull: (repo, { title, head, base, body }) => { need(typeof title === 'string' && typeof head === 'string' && typeof base === 'string' && typeof body === 'string', 'pull request'); return request('POST', `${repoPath(repo)}/pulls`, { title, head, base, body, draft: false }); },
    /**
     * The second write: merge a pull request (merge commit only). The body is built here from a verified head sha and a title the gateway composed;
     * there is no commit_message and nothing the runner wrote. A 200 is returned as parsed JSON; any other status is a GithubError (kind http_<status>, or rate_limited for 403/429).
     */
    mergePull: (repo, n, { sha, title }) => { need(Number.isSafeInteger(n) && n > 0 && n < 1e9, 'pull number'); need(typeof sha === 'string' && SHA_RE.test(sha), 'sha'); need(typeof title === 'string' && title.length > 0 && title.length <= 300, 'merge title'); return request('PUT', `${repoPath(repo)}/pulls/${n}/merge`, { sha, merge_method: 'merge', commit_title: title }); },
  });
}
