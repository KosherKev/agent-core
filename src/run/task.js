import { readFileSync, writeFileSync, mkdirSync, existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { validateTaskSpec } from '../task-spec.js';
import { validateAnyGrant } from '../validators.js';
import { makeRunConfig } from './config.js';

export const TASK_ID = /^[a-z0-9][a-z0-9-]{2,60}$/;
export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const scratchPath = (taskId, config) => `${config.scratch_dir}/${taskId}.txt`;
const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

/** Check a parsed task.json against the schema and the loop rules. Returns { ok: true, task } or { ok: false, reason }. Nothing here touches the gateway. */
export function checkTask(doc, config = makeRunConfig()) {
  // The task-spec schema embeds a v1 grant. A v2 grant (one that lists capabilities) is checked as two parts: the task with the grant's
  // v1 fields, against the task-spec schema, and the whole grant against the v2 grant rules.
  const v2 = doc?.grant?.schema_version === '2';
  const asV1 = v2 ? (() => { const { capabilities, ...rest } = doc.grant; return { ...doc, grant: { ...rest, schema_version: '1' } }; })() : doc;
  const r = validateTaskSpec(asV1);
  if (!r.valid) return { ok: false, reason: `task_invalid: ${r.errors.join('; ').slice(0, 200)}` };
  if (!doc.grant) return { ok: false, reason: 'task_invalid: the task must embed its grant' };
  if (v2) { const gv = validateAnyGrant(doc.grant); if (!gv.valid) return { ok: false, reason: `task_invalid: ${gv.errors.join('; ').slice(0, 200)}` }; }
  const g = doc.grant;
  if (doc.repo !== config.repo) return { ok: false, reason: 'task_repo_not_allowed: the loop runs against one configured repo' };
  if (!TASK_ID.test(g.task_id)) return { ok: false, reason: 'task_id_invalid: use 3 to 61 of a-z, 0-9 and "-", starting with a letter or digit' };
  if (doc.branch !== `task/${g.task_id}`) return { ok: false, reason: 'task_branch_invalid: the branch must be task/<task_id>' };
  if (!sameList(g.scope.repos, [config.gateway_repo])) return { ok: false, reason: 'task_scope_repos_invalid: the grant repos must be exactly the configured repo' };
  if (!sameList(g.scope.paths, [scratchPath(g.task_id, config)])) return { ok: false, reason: 'task_scope_paths_invalid: the grant paths must be exactly the one scratch file' };
  if (!sameList(g.allowed_risk_tiers, ['low'])) return { ok: false, reason: 'task_tiers_invalid: allowed_risk_tiers must be exactly ["low"]' };
  // Every capability the grant lists must be one the run config lists with the same hash: the config holds the line the model is shown.
  const capabilities = [];
  for (const c of v2 ? g.capabilities : []) {
    const known = config.capabilities.find((k) => k.name === c.name);
    if (!known || known.definition_hash !== c.definition_hash) return { ok: false, reason: `task_capability_unknown: ${c.name} is not in the run config with this definition hash` };
    capabilities.push(Object.freeze({ name: c.name, definition_hash: c.definition_hash, max_calls: c.max_calls, line: known.line }));
  }
  return { ok: true, task: { task_id: g.task_id, goal: doc.goal, repo: doc.repo, branch: doc.branch, grant: g, target: g.scope.paths[0], goal_sha256: sha256(doc.goal), capabilities: Object.freeze(capabilities) } };
}

/** Read a task directory (task.json, and spec.txt when present, which must equal the goal byte for byte), then check it. */
export function loadTask(dir, config = makeRunConfig()) {
  let doc;
  try {
    const f = join(dir, 'task.json');
    if (!lstatSync(f).isFile()) throw new Error('not a file');
    doc = JSON.parse(readFileSync(f, 'utf8'));
  } catch { return { ok: false, reason: 'task_unreadable: task.json is missing or is not JSON' }; }
  const c = checkTask(doc, config);
  if (!c.ok) return c;
  const spec = join(dir, 'spec.txt');
  if (existsSync(spec)) {
    let text; try { text = readFileSync(spec, 'utf8'); } catch { return { ok: false, reason: 'task_unreadable: spec.txt cannot be read' }; }
    if (text !== c.task.goal) return { ok: false, reason: 'task_spec_mismatch: spec.txt differs from the goal' };
  }
  return c;
}

/** Write task.json, grant.json and spec.txt for a task id and a goal. The owner runs this, then approves grant.json with spec.txt. */
export function makeTask({ task_id, goal, dir, config = makeRunConfig(), now = () => Date.now() }) {
  if (typeof goal !== 'string' || !/\S/.test(goal)) throw new Error('makeTask: goal must be non-empty text');
  // A v2 grant only when the run config lists capabilities; every other task keeps the v1 grant it always had.
  const caps = config.capabilities.map((c) => ({ name: c.name, definition_hash: c.definition_hash, max_calls: c.max_calls }));
  const grant = {
    schema_version: caps.length ? '2' : '1', task_id,
    scope: { repos: [config.gateway_repo], paths: [scratchPath(task_id, config)] },
    budget: { max_usd: config.grant_max_usd, max_tool_calls: config.grant_max_tool_calls },
    expires_at: new Date(now() + config.grant_expires_hours * 3600 * 1000).toISOString(),
    allowed_risk_tiers: [...config.grant_allowed_risk_tiers],
    ...(caps.length ? { capabilities: caps } : {}),
  };
  const doc = { schema_version: '1', goal, repo: config.repo, branch: `task/${task_id}`, grant };
  const c = checkTask(doc, config);
  if (!c.ok) throw new Error(`makeTask: ${c.reason}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'task.json'), JSON.stringify(doc, null, 2) + '\n');
  writeFileSync(join(dir, 'grant.json'), JSON.stringify(grant, null, 2) + '\n');
  writeFileSync(join(dir, 'spec.txt'), goal);
  return { dir, task_id, goal_sha256: sha256(goal) };
}
