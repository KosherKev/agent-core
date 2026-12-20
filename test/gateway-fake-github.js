import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tempHome, makeApi, makeGrant, writeSpecFor } from './gateway-helpers.js';

export const TOKEN = 'ghp_FAKEtokenFAKEtokenFAKEtoken0123456789';
export const TIP = 'a'.repeat(40);
export const HEAD = 'b'.repeat(40);
export const OLD_TIP = 'c'.repeat(40);
export const REPO = 'acme/widgets';
export const FUTURE = '2099-01-01T00:00:00Z';
export const MERGE_SHA = 'd'.repeat(40);
const b64 = (t) => Buffer.from(t).toString('base64');

/** The facts of a healthy world; tests copy and break one thing. */
export function goodWorld() {
  const prObj = { number: 7, draft: false, state: 'open', html_url: 'https://github.example/acme/widgets/pull/7', mergeable_state: 'clean', head: { sha: HEAD, ref: 'task/t1', repo: { full_name: REPO } }, base: { sha: TIP, ref: 'main', repo: { full_name: REPO } } };
  const run = (name, over = {}) => ({ id: name.length * 100 + 1, name, status: 'completed', conclusion: 'success', head_sha: HEAD, app: { id: 15368 }, ...over });
  return {
    repo: { default_branch: 'main' },
    tip: TIP,
    pulls: [{ number: 7 }],
    pr: prObj,
    checks: { total_count: 2, check_runs: [run('protect-locked-paths'), run('tests')] },
    compare: { files: [{ filename: 'docs/a.md', status: 'added' }] },
    lockedText: '# locked\nsrc/gateway/\n.github/\nconfig/\n',
    run,
  };
}

/**
 * A fake GitHub on 127.0.0.1. `world` is read on every request (mutate it between calls). `override(fn)` can answer a request itself:
 * fn(req, url) -> undefined (fall through) | { status, body, raw, headers, delay }. Every request is recorded in `requests`.
 */
export async function startFakeGithub(world, { override } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const body = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
      requests.push({ method: req.method, path: req.url, pathname: url.pathname, query: url.searchParams, headers: req.headers, body });
      const send = ({ status = 200, body: b, raw, headers = {}, delay = 0, destroy }) => setTimeout(() => { if (destroy) { req.socket.destroy(); return; } res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(raw !== undefined ? raw : JSON.stringify(b)); }, delay);
      const o = override?.(req, url, body);
      if (o) return send(o);
      const m = (re) => re.exec(url.pathname);
      let x;
      if (req.method === 'GET' && m(/^\/repos\/[^/]+\/[^/]+$/)) return send({ body: world.repo });
      if (req.method === 'GET' && m(/^\/repos\/[^/]+\/[^/]+\/branches\/[^/]+$/)) return send({ body: { commit: { sha: world.tip } } });
      if (req.method === 'GET' && m(/^\/repos\/[^/]+\/[^/]+\/pulls$/)) return send({ body: world.pulls });
      if (req.method === 'POST' && m(/^\/repos\/[^/]+\/[^/]+\/pulls$/)) { const j = JSON.parse(body); world.created = j; return send({ status: 201, body: { number: 9, html_url: 'https://github.example/acme/widgets/pull/9', ...j } }); }
      if (req.method === 'GET' && (x = m(/^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/))) return send({ body: world.pr });
      if (req.method === 'GET' && m(/\/check-runs$/)) return send({ body: world.checks });
      if (req.method === 'PUT' && m(/^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/merge$/)) {
        // a merge: applied to the world (the PR reads as merged afterwards) unless world.mergeApplies === false
        world.mergeBody = JSON.parse(body);
        if (world.mergeApplies !== false) world.pr = { ...world.pr, state: 'closed', merged: true, merge_commit_sha: MERGE_SHA };
        return send({ body: { sha: MERGE_SHA, merged: true, message: 'Pull Request successfully merged' } });
      }
      if (req.method === 'GET' && url.pathname.endsWith(`...${MERGE_SHA}`)) return send({ body: { commits: [{ sha: MERGE_SHA, parents: [{ sha: world.mergeParent ?? world.tip }, { sha: HEAD }] }], files: [] } });
      if (req.method === 'GET' && m(/\/compare\//)) return send({ body: world.compare });
      if (req.method === 'GET' && m(/\/contents\/\.github\/locked-paths\.txt$/)) return send({ body: { type: 'file', encoding: 'base64', content: b64(world.lockedText) } });
      return send({ status: 404, body: { message: 'Not Found' } });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

/** A gateway home pointed at the fake GitHub, with an open run `r1` (grant task t1) and a push record for it, as pushBranch would have left. */
export async function mergeScenario({ world = goodWorld(), mode = 'dry_run', override, grantOver = {}, rec = {}, noRecord = false, tempOpts = {}, clock, reviewed = true, overseerCfg, mono, mergeDeps, runId = 'r1', taskId = 't1', ghTimeoutMs, contextPaths, specText = 'Write docs/a.md saying hello.' } = {}) {
  const fake = await startFakeGithub(world, { override });
  const t = tempHome({ github: { api_base: fake.url, merge_mode: mode, ...tempOpts }, githubToken: TOKEN, overseer: overseerCfg });
  const m = makeApi({ ...t, ...(ghTimeoutMs ? { ghTimeoutMs } : {}), ...(clock ? { now: () => clock.t } : {}), ...(mono ? { mono: () => mono.t } : {}), ...(mergeDeps ? { mergeDeps } : {}), ...(contextPaths !== undefined ? { contextPaths } : {}) });
  world.pr = { ...world.pr, head: { ...world.pr.head, ref: `task/${taskId}` } };
  const grant = makeGrant({ task_id: taskId, scope: { repos: [REPO], paths: ['docs/', 'src/'] }, allowed_risk_tiers: ['low', 'medium'], expires_at: FUTURE, ...grantOver });
  let n = 0;
  const call = (method, params) => m.api.handle({ id: ++n, method, params });
  const o = await call('openRun', { run_id: runId, grant });
  if (!o.ok) throw new Error(JSON.stringify(o));
  const fname = runId.replace(/:/g, '_');
  const record = { ts: '2026-11-29T00:00:00.000Z', run_id: runId, repo: REPO, branch: `task/${taskId}`, head_sha: HEAD, base_sha: TIP, changed_paths: ['docs/a.md'], bundle_sha256: 'f'.repeat(64), ...rec };
  const pushes = join(t.config.runs_dir, `${fname}.pushes.jsonl`);
  if (!noRecord) { writeFileSync(pushes, `${JSON.stringify(record)}\n`, { mode: 0o600 }); }
  // an approving review of the pushed head, as requestReview would have recorded it (reviewed:false leaves none)
  const reviews = join(t.config.runs_dir, `${fname}.reviews.jsonl`);
  const specSha = specText ? writeSpecFor(t.config, grant, specText) : null;
  if (reviewed && !noRecord) writeFileSync(reviews, `${JSON.stringify({ ts: new Date(clock ? clock.t : Date.now()).toISOString(), run_id: runId, repo: REPO, branch: `task/${taskId}`, head_sha: record.head_sha, base_sha: record.base_sha, verdict: 'approve', reasons: [], model: 'm', provider: 'ovp', spec_sha256: specSha })}\n`, { mode: 0o600 });
  const merges = join(t.config.runs_dir, `${fname}.merges.jsonl`);
  const lines = () => (existsSync(merges) ? readFileSync(merges, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { fake, t, m, world, grant, call, specSha, merges, pushes, reviews, lines, config: t.config, close: () => fake.close() };
}
export const failed = (r) => r.result.checks.filter((c) => !c.ok).map((c) => c.name);
export const check = (r, name) => r.result.checks.find((c) => c.name === name);
