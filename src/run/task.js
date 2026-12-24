import { readFileSync, writeFileSync, mkdirSync, existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { validateTaskSpec } from '../task-spec.js';
import { validateAnyGrant } from '../validators.js';
import { makeRunConfig } from './config.js';
import { checkScopeEntries, installTables, lockedEntries } from './scope.js';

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
  // A scratch task (the default): exactly its own new file under the scratch folder, tier low. A scoped task (widen-runs spec): 1 to 10
  // existing files or dir/ prefixes, checked against the installed risk table, agent-read list and locked list; its tiers are exactly the
  // tiers its paths have, so the approve screen shows the real reach.
  const scratch = sameList(g.scope.paths, [scratchPath(g.task_id, config)]);
  let scope = null;
  if (scratch) {
    if (!sameList(g.allowed_risk_tiers, ['low'])) return { ok: false, reason: 'task_tiers_invalid: allowed_risk_tiers must be exactly ["low"]' };
  } else {
    let tables;
    try { tables = installTables(); } catch (e) { return { ok: false, reason: `task_scope_tables: ${String(e.message).slice(0, 120)}` }; }
    // a grant that allows tier high is a hand-merge task (N5): the approve screen showed "high", and the gateway never merges it
    const sc = checkScopeEntries(g.scope.paths, { ...tables, locked: lockedEntries(), scratchDir: config.scratch_dir, ceiling: config.grant_allowed_risk_tiers, allowHigh: Array.isArray(g.allowed_risk_tiers) && g.allowed_risk_tiers.includes('high') });
    if (!sc.ok) return { ok: false, reason: `task_${sc.reason}` };
    if (!sameList(g.allowed_risk_tiers, sc.tiers)) return { ok: false, reason: `task_tiers_invalid: allowed_risk_tiers must be exactly ${JSON.stringify(sc.tiers)} for these paths` };
    scope = Object.freeze([...g.scope.paths]);
  }
  // Every capability the grant lists must be one the run config lists with the same hash: the config holds the line the model is shown.
  const capabilities = [];
  for (const c of v2 ? g.capabilities : []) {
    const known = config.capabilities.find((k) => k.name === c.name);
    if (!known || known.definition_hash !== c.definition_hash) return { ok: false, reason: `task_capability_unknown: ${c.name} is not in the run config with this definition hash` };
    capabilities.push(Object.freeze({ name: c.name, definition_hash: c.definition_hash, max_calls: c.max_calls, line: known.line }));
  }
  return { ok: true, task: { task_id: g.task_id, goal: doc.goal, repo: doc.repo, branch: doc.branch, grant: g, kind: scratch ? 'scratch' : 'scoped', target: scratch ? g.scope.paths[0] : null, scope, goal_sha256: sha256(doc.goal), capabilities: Object.freeze(capabilities) } };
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

/** The tiers a scoped task's paths have (checkTask then requires exactly these). Throws with the refusal when a path is not allowed. */
function scopeTiers(paths, config, handMerge = false) {
  const sc = checkScopeEntries(paths, { ...installTables(), locked: lockedEntries(), scratchDir: config.scratch_dir, ceiling: config.grant_allowed_risk_tiers, allowHigh: handMerge });
  if (!sc.ok) throw new Error(`makeTask: ${sc.reason}`);
  if (handMerge && !sc.tiers.includes('high')) throw new Error('makeTask: hand_merge_unneeded: no path is risk tier high, so this task needs no --hand-merge');
  return sc.tiers;
}

/**
 * Write task.json, grant.json and spec.txt for a task id and a goal. The owner runs this, then approves grant.json with spec.txt.
 * `paths` null (the default) makes a scratch task; a list makes a scoped task over those paths (widen-runs spec). `handMerge` (N5) lets
 * the paths include tier high (a new MCP server folder); such a run stops at the pull request, for a human to merge.
 */
export function makeTask({ task_id, goal, dir, config = makeRunConfig(), now = () => Date.now(), paths = null, handMerge = false }) {
  if (handMerge && paths === null) throw new Error('makeTask: hand_merge_needs_paths: a hand-merge task needs --path');
  if (typeof goal !== 'string' || !/\S/.test(goal)) throw new Error('makeTask: goal must be non-empty text');
  // A v2 grant only when the run config lists capabilities; every other task keeps the v1 grant it always had.
  const caps = config.capabilities.map((c) => ({ name: c.name, definition_hash: c.definition_hash, max_calls: c.max_calls }));
  const grant = {
    schema_version: caps.length ? '2' : '1', task_id,
    scope: { repos: [config.gateway_repo], paths: paths === null ? [scratchPath(task_id, config)] : [...paths] },
    budget: { max_usd: config.grant_max_usd, max_tool_calls: config.grant_max_tool_calls },
    expires_at: new Date(now() + config.grant_expires_hours * 3600 * 1000).toISOString(),
    allowed_risk_tiers: paths === null ? ['low'] : scopeTiers(paths, config, handMerge),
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
