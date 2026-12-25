import { join } from 'node:path';
import { readFileSync, statSync, lstatSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { agentHome, loadConfig } from './config.js';
import { runInit } from './init.js';
import { runDoctor, formatDoctor } from './doctor.js';
import { attestOnce } from './attest.js';
import { realProbes, realAttestDeps } from './probes.js';
import { createFileLedgerStore } from './store.js';
import { createRunStore } from './runs.js';
import { loadCredentials } from './credentials.js';
import { createGatewayApi, NOT_IMPLEMENTED } from './api.js';
import { liveStartProblems } from './merge.js';
import { reviewClearCommand } from './reviewcli.js';
import { mergeHoldCommand, mergeReleaseCommand, mergeResolveCommand } from './mergecli.js';
import { readHold, scanMerges, countForDay, dayKey } from './mergelog.js';
import { createGatewayServer } from './server.js';
import { resolveGroup } from './sys.js';
import { checkRealLayout } from './layout.js';
import { loadGatewayPrices } from './prices.js';
import { createSpendSink, microToUsd } from '../grant/index.js';
import { buildReport } from '../ledger/index.js';
import { request } from './client.js';
import { DEFAULT_PRICE_FILE } from '../grant/index.js';
import { makeRedactor } from './credentials.js';
import { createApprovedGrants, approveGrant, preflightApprove, listApproved, revokeGrant, MAX_GRANT_FILE_BYTES, readSpecSource, storedSpecInfo, writeSpec, orphanSpecs, removeSpec } from './grants.js';
import { validateAnyGrant } from '../validators.js';
import { loadRiskTable } from './risk.js';
import { loadContextPaths } from './context-paths.js';
import { createOverseerSpend } from './overseer.js';
import { mergeRevertPlanCommand, mergeNoteCommand } from './revertcli.js';
import { capabilityDisableCommand, capabilityEnableCommand, capabilityListCommand } from './capcli.js';
import { readCapHolds } from './capholds.js';
import { createGithubClient } from './github.js';
import { readdirSync } from 'node:fs';

export const USAGE = `usage: agent <command>
  init           create AGENT_HOME, config.json and directories (never overwrites)
  doctor         run the boundary checks as the runner user (exit 1 if any fails); macOS root job: sudo agent doctor --only f --attest --gateway-user <name>
                 --gateway-user <name>  who the gateway is; REQUIRED when config.json is unreadable by you (the normal runner case)
                 AGENT_GATEWAY_SOCKET=<socket_dir>/gateway.sock is only a location hint, never trusted
                 --only a,b,f  runs part of the checks: prints PARTIAL and is never a full pass
  status         show config, gateway reachability and ledger totals
  ledger:report  print the per-grant ledger report
  gateway        run the gateway (as the gateway user)
  grant approve <file> [--spec <file>] [--yes]   (gateway user only) approve a grant file (and store the task spec the overseer reads); asks "approve? (y/N)" on a terminal, needs --yes without one
  grant list                     (gateway user only) approved grants: hash prefix, task_id, expires_at, expired yes/no, spec or no spec
  grant revoke <hash>            (gateway user only) delete an approval and its spec; new runs and the calls of an open run are then refused (grant_revoked)
  merge:report                   (gateway user only) every recorded merge decision, with the PR's later state from GitHub; marks disagreements; lists live merges, unknown outcomes and the hold state
  merge:hold [reason]            (gateway user only) stop all live merging now (creates merge.hold; live requestMerge calls are then refused with merge_hold)
  merge:release [--force]        (gateway user only) remove merge.hold; refuses while a merge with an unknown outcome is unresolved
  merge:resolve <run_id> (--merged --sha <40 hex> [--unverified] | --not-merged) --note <text>   (gateway user only) record what happened to a merge whose outcome was unknown
  merge:revert-plan <run_id>     (gateway user only) check a live merge on GitHub and print the exact commands to revert it by hand (the gateway never reverts)
  merge:note <run_id> --reverted-by <40 hex>   (gateway user only) after a hand revert, check it on GitHub and mark the merge as reverted in merge:report
  capability:disable <server|server.tool> --reason <text>   (gateway user only) switch a capability off now; calls are refused with capability_disabled
  capability:enable <server|server.tool>   (gateway user only) remove that hold
  capability:list                (gateway user only) manifests, registry entries, server commits on disk and running, holds, calls used
  review:clear <run_id> --note <text>   (gateway user only) clear the overseer blocks recorded so far on a run (a block stays until a human clears it); never edits a review line
  run <task directory>   run one task (a directory holding task.json and spec.txt) through the gateway; gated by a full doctor pass, no flag skips it; ends at a recorded merge decision while the gateway is in dry_run
  upgrade        not implemented in M1a`;

/** True when `dir` does not exist or is not a directory (a symbolic link counts as not a directory). Other errors are not "missing". */
export function grantsDirMissing(dir, lstat = lstatSync) {
  try { const st = lstat(dir); return !st.isDirectory(); } catch (e) { return e?.code === 'ENOENT' || e?.code === 'ENOTDIR'; }
}

export const EXIT = Object.freeze({ OK: 0, FAILED: 1, NOT_IMPLEMENTED: 2, USAGE: 64 });

/**
 * Start the gateway process from config. deps are injectable for tests: { getPeerUid, transport, priceFile, now }.
 * Fails closed: a bad config, credential file or ledger directory throws before anything listens.
 */
export async function startGateway({ home = agentHome(), getPeerUid, serverOpts = {}, transport, priceFile = DEFAULT_PRICE_FILE, riskFile, contextFile, now = Date.now, log = () => {} } = {}) {
  const loaded = loadConfig(home);
  if (!loaded.valid) throw new Error(`config invalid: ${loaded.errors[0]}`);
  const config = loaded.config;
  const early = await (serverOpts.checkLayout ?? checkRealLayout)(config, { gid: (serverOpts.group ?? resolveGroup)(config.runner_group) });
  if (early.length) throw new Error(`layout refused, not starting: ${early.join('; ').slice(0, 400)}`); // before anything is created under AGENT_HOME
  const credentials = loadCredentials(config.credentials_file);
  const redact = makeRedactor(credentials.secrets());
  const { table, error } = loadGatewayPrices(priceFile);
  if (!table) throw new Error(`price table unusable: ${error}`);
  const risk = loadRiskTable(riskFile);
  if (!risk.table) throw new Error(`risk table unusable: ${risk.error}`);
  const ctx = loadContextPaths(contextFile);
  if (!ctx.list) throw new Error(`agent context list unusable: ${ctx.error}`);
  const liveProblems = liveStartProblems({ config, credentials, priceTable: table, riskTable: risk.table });
  if (liveProblems.length) throw new Error(`config invalid: ${liveProblems.join('; ')}`);
  const store = createFileLedgerStore(config.ledger_dir, { now });
  const runs = createRunStore(config.runs_dir, { now, maxBytes: config.run_file_max_bytes });
  const runnerGid = resolveGroup(config.runner_group);
  const access = getPeerUid ? 'kernel-permissions+peer-uid-probe' : 'kernel-permissions-only (no peer-uid probe configured)';
  const layoutInfo = () => ({ config_version: config.config_version, home: config.home, socket_dir: config.socket_dir, socket_path: config.socket_path, credentials_file: config.credentials_file, ledger_dir: config.ledger_dir, runs_dir: config.runs_dir, pid_file: config.pid_file, grants_dir: config.grants_dir, inbox_dir: config.inbox_dir, gateway_uid: config.identities.gateway_uid, runner_group: config.runner_group, runner_gid: runnerGid });
  const instanceId = randomBytes(16).toString('hex');
  const approvedCheck = createApprovedGrants(config.grants_dir).check;
  // A missing grants directory is a gateway setup problem, not an unapproved grant: the runner is told only that it is missing (no path); the log line has the path.
  const approvals = (grant) => {
    const r = approvedCheck(grant);
    if (r.ok || !grantsDirMissing(config.grants_dir)) return r;
    return { ok: false, reason: 'the approved-grants directory is missing on the gateway', missing: true, log: `openRun refused: the approved-grants directory is missing or not a directory: ${config.grants_dir} (create it as the gateway user, mode 0700)` };
  };
  const api = createGatewayApi({ config, riskTable: risk.table, contextPaths: ctx.list, store, runs, credentials, priceTable: table, now, transport, access, layoutInfo, approvals, instanceId, log: (l) => log(redact(l)), makeSink: (runId) => createSpendSink(join(config.runs_dir, `${runId.replace(/:/g, '_')}.spend.jsonl`), redact) });
  const gw = createGatewayServer({ api, config, getPeerUid, log: (l) => log(redact(l)), ...serverOpts });
  await gw.start();
  return { gw, api, config };
}

/**
 * The CLI. `io` is { out(line), err(line) }; `deps` carries injectable probes and the doctor runner so tests never touch the system.
 * Returns the process exit code.
 */
export async function main(argv, { env = process.env, io = { out: console.log, err: console.error }, deps = {} } = {}) {
  const [cmd] = argv;
  const home = agentHome(env);
  const flag = (name) => { const i = argv.indexOf(name); return i < 0 ? undefined : String(argv[i + 1] ?? ''); };
  const gwUserArg = flag('--gateway-user');
  const doctorFor = (only) => (deps.doctor ?? (() => runDoctor({ home, probes: deps.probes ?? realProbes(), socketPath: env.AGENT_GATEWAY_SOCKET, only, gatewayUser: gwUserArg })))({ only, gatewayUser: gwUserArg });
  const doctor = () => doctorFor(undefined);
  try {
    switch (cmd) {
      case 'init': {
        const r = runInit({ home, ...(deps.init ?? {}) });
        r.made.forEach((p) => io.out(`created ${p}`)); r.kept.forEach((p) => io.out(`kept    ${p} (exists, not changed)`));
        return EXIT.OK;
      }
      case 'doctor': {
        if (gwUserArg !== undefined && !/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/.test(gwUserArg)) { io.err('agent doctor: --gateway-user takes a user name'); return EXIT.USAGE; }
        const i = argv.indexOf('--only');
        const only = i >= 0 ? String(argv[i + 1] ?? '').split(',').map((x) => x.trim()).filter(Boolean) : undefined;
        if (i >= 0 && (!only.length || only.some((x) => !/^[a-h]$/.test(x)))) { io.err('agent doctor: --only takes a comma list of check ids a to h'); return EXIT.USAGE; }
        if (argv.includes('--attest')) { // root writes a short-lived statement for the runner's check (f); never the normal doctor output (attest.js)
          if (!(only?.length === 1 && only[0] === 'f')) { io.err('agent doctor: --attest needs --only f and nothing else'); return EXIT.USAGE; }
          const args = { only, home, socketPath: env.AGENT_GATEWAY_SOCKET, gatewayUser: gwUserArg };
          const out = await (deps.attest ?? ((a) => attestOnce({ args: a, deps: realAttestDeps() })))(args);
          io.out(out.line); return out.exit === 2 ? EXIT.USAGE : out.exit === 0 ? EXIT.OK : EXIT.FAILED;
        }
        const r = await doctorFor(only); io.out(formatDoctor(r)); return r.ok ? EXIT.OK : EXIT.FAILED;
      }
      case 'status': {
        const loaded = loadConfig(home);
        if (!loaded.valid && loaded.denied) { io.out('config: not readable by this user (expected for the runner; the gateway user owns it). To check the boundary run: agent doctor --gateway-user <name>'); return EXIT.OK; } // the expected state for the runner is not a failure; doctor is the health check
        if (!loaded.valid) { io.out(`config: INVALID (${loaded.errors[0]})`); return EXIT.FAILED; }
        const c = loaded.config;
        let pong = null;
        try { const r = await (deps.ping ?? ((sp) => request(sp, 'ping', {}, { timeoutMs: 3000 })))(c.socket_path); pong = r?.ok === true ? r.result : null; } catch { pong = null; }
        const up = pong !== null;
        io.out(`home:    ${home}\nconfig:  valid (version ${c.config_version})\ngateway: ${up ? `reachable, ${pong.version}, up ${pong.uptime_ms} ms` : 'NOT reachable'} (${c.socket_path})\naccess:  ${up ? pong.access : 'unknown (gateway not reachable)'}\nmerge_mode: ${c.github.merge_mode}`);
        if (c.github.merge_mode === 'live') {
          let today = 'unknown (merge records not readable by this user)';
          try { today = `${countForDay(scanMerges(c.runs_dir), dayKey((deps.now ?? Date.now)()))} of ${c.github.max_merges_per_day}`; } catch { /* shown as unknown */ }
          const hold = readHold(c.home);
          io.out(`merge live_repos: ${c.github.live_repos.join(', ')}\nmerge today (UTC): ${today}\nmerge hold: ${hold ? `ON (${hold.reason}${hold.ts ? `, since ${hold.ts}` : ''})` : 'none'}`);
        }
        if (c.overseer.provider) {
          let spent = 'unknown (spend record not readable by this user)';
          try { spent = `$${microToUsd(createOverseerSpend(c.runs_dir).total())}`; } catch { /* shown as unknown */ }
          io.out(`overseer: ${c.overseer.provider}/${c.overseer.model}\noverseer vendor: ${c.overseer.vendor}\noverseer runner_vendors: ${c.overseer.runner_vendors.join(', ')}\n${c.overseer.allow_free_model ? 'overseer allow_free_model: true (reviews of a free model count as zero cost)\n' : ''}overseer spend this month (UTC): ${spent} of $${microToUsd(c.overseer.monthly_cap_micro)} cap`);
        } else io.out('overseer: not configured (requestReview is refused)');
        if (c.mcp) { const ch = readCapHolds(c.home); io.out(`capability holds: ${ch.ok ? (ch.holds.length ? ch.holds.map((h) => h.target).join(', ') : 'none') : 'FILE UNREADABLE (every capability call is refused)'}`); }
        if (grantsDirMissing(c.grants_dir, deps.lstat)) io.out(`grants:  the approved-grants directory is MISSING (${c.grants_dir}); every openRun is refused until it exists. Create it as the gateway user: install -d -m 0700 ${c.grants_dir}`);
        if (grantsDirMissing(c.inbox_dir, deps.lstat)) io.out(`inbox:   the pushBranch inbox directory is MISSING (${c.inbox_dir}); every pushBranch is refused until it exists. Create it as the gateway user: install -d -m 0700 ${c.inbox_dir}`);
        io.out(buildReport(c.ledger_dir).lines.join('\n'));
        return up ? EXIT.OK : EXIT.FAILED;
      }
      case 'ledger:report': {
        const loaded = loadConfig(home);
        if (!loaded.valid) { io.err(`ledger:report: config invalid: ${loaded.errors[0]}`); return EXIT.FAILED; }
        const { lines, failed } = buildReport(loaded.config.ledger_dir);
        io.out(lines.join('\n'));
        if (failed) { io.err('ledger:report: one or more ledgers failed verification'); return EXIT.FAILED; }
        return EXIT.OK;
      }
      case 'merge:report': return await mergeReportCommand(argv.slice(1), { home, io, deps });
      case 'merge:hold': return await mergeHoldCommand(argv.slice(1), { home, io, deps });
      case 'merge:release': return await mergeReleaseCommand(argv.slice(1), { home, io, deps });
      case 'review:clear': return await reviewClearCommand(argv.slice(1), { home, io, deps });
      case 'merge:resolve': return await mergeResolveCommand(argv.slice(1), { home, io, deps });
      case 'merge:revert-plan': return await mergeRevertPlanCommand(argv.slice(1), { home, io, deps });
      case 'merge:note': return await mergeNoteCommand(argv.slice(1), { home, io, deps });
      case 'capability:disable': return await capabilityDisableCommand(argv.slice(1), { home, io, deps });
      case 'capability:enable': return await capabilityEnableCommand(argv.slice(1), { home, io, deps });
      case 'capability:list': return await capabilityListCommand(argv.slice(1), { home, io, deps });
      case 'grant': return await grantCommand(argv.slice(1), { home, io, deps });
      case 'run': {
        // No flag, argument or environment variable skips this. A failing doctor blocks every run.
        const r = await doctor();
        if (!r.ok || r.partial) { io.err(formatDoctor(r)); io.err('agent run: refused because doctor failed'); return EXIT.FAILED; }
        const rest = argv.slice(1);
        const gi = rest.indexOf('--gateway-user'); if (gi >= 0) rest.splice(gi, 2);
        if (rest.length !== 1 || rest[0].startsWith('--')) { io.err('usage: agent run <task directory>   (a directory holding task.json and spec.txt)'); return EXIT.USAGE; }
        // The runner-side loop is not imported here: this file also runs the gateway, which must never load code outside the locked set.
        // bin/agent hands the loop in, only for the run command.
        if (typeof deps.runTask !== 'function' || typeof deps.runConfig !== 'function') { io.err(`agent run: ${NOT_IMPLEMENTED} (no run loop was supplied to this entry point)`); return EXIT.NOT_IMPLEMENTED; }
        const config = deps.runConfig(env);
        // The doctor result that just passed is handed to the loop, which refuses unless it is a full pass; doctor is not run twice.
        const result = await deps.runTask({ task: rest[0], config, deps: { doctor: async () => r, ...(deps.runDeps ?? {}) } });
        io.out(`agent run: ${result.outcome} (exit ${result.exit})`);
        if (result.files?.text) io.out(`report: ${result.files.text}`);
        return result.exit;
      }
      case 'upgrade': io.err(`agent upgrade: ${NOT_IMPLEMENTED}`); return EXIT.NOT_IMPLEMENTED;
      case 'gateway': {
        const { gw, config } = await (deps.startGateway ?? startGateway)({ home, log: (l) => io.err(l) });
        const proc = deps.proc ?? process;
        // First signal: graceful (finish in-flight calls for up to shutdown_grace_ms, then destroy what is left). Second signal: destroy everything and exit now.
        // Both remove the pid file, the socket and the discovery file; the 'exit' hook does the same for any other exit that can run code.
        let signals = 0;
        const down = () => {
          signals += 1;
          if (signals === 1) { log0('gateway stopping (send the signal again to stop at once)'); gw.stop().catch(() => {}).finally(() => proc.exit(0)); return; }
          try { gw.stop({ force: true }); } catch { /* exiting anyway */ }
          proc.exit(0);
        };
        const log0 = (l) => io.err(l);
        for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) proc.on(sig, down);
        proc.on('exit', () => { try { gw.cleanupSync?.(); } catch { /* best effort */ } });
        io.out(`gateway running on ${config.socket_path} (uid ${typeof process.getuid === 'function' ? process.getuid() : '?'}); Ctrl-C to stop`);
        return null; // keeps running; the server holds the process open
      }
      default: io.err(USAGE); return EXIT.USAGE;
    }
  } catch (err) {
    io.err(`agent ${cmd ?? ''}: ${String(err?.message ?? 'failed').slice(0, 300)}`);
    return EXIT.FAILED;
  }
}

export const ask = (question, { input = process.stdin, output = process.stderr } = {}) => new Promise((resolve) => {
  const rl = createInterface({ input, output });
  let answered = false;
  // rl.close() emits 'close' synchronously, so the answer is resolved BEFORE closing; 'close' alone (EOF with no answer) resolves ''.
  rl.on('close', () => { if (!answered) { answered = true; resolve(''); } });
  // At EOF an unterminated last line ("y" with no newline) is delivered as a 'line' event, not to the question callback.
  rl.on('line', (l) => { if (!answered) { answered = true; resolve(l); rl.close(); } });
  rl.question(question, (a) => { if (!answered) { answered = true; resolve(a); rl.close(); } });
});

/**
 * `agent grant approve|list|revoke`: gateway user only. deps (tests): { getuid, isTTY, ask(question) -> answer, now, grantsDeps }.
 * Revoking blocks NEW runs only; it never ends a run that is already open.
 */
async function grantCommand(args, { home, io, deps }) {
  const sub = args[0];
  const fail = (m) => { io.err(`agent grant: ${m}`); return EXIT.FAILED; };
  if (!['approve', 'list', 'revoke'].includes(sub)) { io.err(USAGE); return EXIT.USAGE; }
  const loaded = loadConfig(home);
  if (!loaded.valid) return fail(`cannot read the config (${String(loaded.errors[0]).slice(0, 150)}); this command is for the gateway user`);
  const config = loaded.config;
  const uid = (deps.getuid ?? (() => (typeof process.getuid === 'function' ? process.getuid() : -1)))();
  if (uid !== config.identities.gateway_uid) return fail(`only the gateway user (uid ${config.identities.gateway_uid}) may approve, list or revoke grants; this process runs as uid ${uid}`);
  const dir = config.grants_dir;
  if (grantsDirMissing(dir, deps.lstat)) return fail(`the approved-grants directory is missing (${dir}); create it as the gateway user (install -d -m 0700 ${dir}) or run agent init`);
  const gd = deps.grantsDeps ?? {};
  const now = (deps.now ?? Date.now)();
  if (sub === 'list') {
    if (args.length !== 1) { io.err(USAGE); return EXIT.USAGE; }
    const all = listApproved(dir, gd);
    if (!all.length) io.out('no approved grants');
    for (const a of all) {
      if (!a.ok) { io.out(`${a.hash.slice(0, 12)}  UNREADABLE (${a.reason})`); continue; }
      const exp = Date.parse(a.grant?.expires_at);
      const sp = storedSpecInfo(dir, a.hash, { stat: gd.stat });
      io.out(`${a.hash.slice(0, 12)}  ${a.grant?.task_id}  ${a.grant?.expires_at}  expired ${Number.isFinite(exp) && exp > now ? 'no' : 'yes'}  ${sp ? `spec ${sp.sha256.slice(0, 16)} ${sp.bytes}` : 'no spec'}`);
    }
    for (const h of orphanSpecs(dir, new Set(all.map((a) => a.hash)), gd)) io.out(`${h.slice(0, 12)}  orphan spec (no approval file; ignored)`);
    return EXIT.OK;
  }
  if (sub === 'revoke') {
    if (args.length !== 2) { io.err(USAGE); return EXIT.USAGE; }
    const want = String(args[1]);
    if (!/^[0-9a-f]{8,64}$/.test(want)) return fail('give the grant hash (at least 8 lowercase hex characters, see `agent grant list`)');
    const hits = listApproved(dir, gd).filter((a) => a.hash.startsWith(want));
    if (hits.length === 0) return fail('no approved grant has this hash');
    if (hits.length > 1) return fail('that hash prefix matches more than one approval; give more characters');
    revokeGrant(dir, hits[0].hash, gd);
    io.out(`revoked ${hits[0].hash}`);
    try { if (removeSpec(dir, hits[0].hash, gd)) io.out('removed its spec file'); } catch { io.err('agent grant: the approval was revoked but its spec file could not be removed; delete it by hand'); }
    io.out('This refuses new runs with this grant, and refuses the calls of a run already open (grant_revoked); only ending the run and reading its journal still work. The grant\'s spec file is removed.');
    return EXIT.OK;
  }
  // approve
  const yes = args.includes('--yes');
  let rest = args.slice(1).filter((a) => a !== '--yes');
  let specArg;
  const si = rest.indexOf('--spec');
  if (si !== -1) { specArg = rest[si + 1]; rest = [...rest.slice(0, si), ...rest.slice(si + 2)]; if (typeof specArg !== 'string' || specArg.startsWith('--')) { io.err(USAGE); return EXIT.USAGE; } }
  if (rest.length !== 1 || rest[0].startsWith('--')) { io.err(USAGE); return EXIT.USAGE; }
  // the spec is validated before anything is written
  let spec = null;
  if (specArg !== undefined) { try { spec = readSpecSource(specArg, { stat: deps.specStat }); } catch (e) { return fail(`refusing: ${String(e.message).slice(0, 200)}`); } }
  let grant;
  try {
    const st = (deps.statFile ?? statSync)(rest[0]);
    if (!st.isFile() || st.size > MAX_GRANT_FILE_BYTES) return fail('the grant file must be a regular file of at most 64 KiB');
    grant = JSON.parse((deps.readGrantFile ?? ((p) => readFileSync(p, 'utf8')))(rest[0]));
  } catch { return fail('cannot read the grant file as JSON'); }
  const v = validateAnyGrant(grant);
  if (!v.valid) return fail(`the grant is invalid: ${v.errors.join('; ').slice(0, 200)}`);
  const pre = preflightApprove({ dir, grant, now }, gd);
  if (!pre.ok) return fail(`refusing: ${pre.reason}`);
  const b = grant.budget ?? {}; const sc = grant.scope ?? {};
  io.out([`task_id:        ${grant.task_id}`, `repos:          ${(sc.repos ?? []).join(', ')}`, `paths:          ${(sc.paths ?? []).join(', ')}`, `max_usd:        ${b.max_usd}`, `max_tool_calls: ${b.max_tool_calls}`, `expires_at:     ${grant.expires_at}`, `risk tiers:     ${(grant.allowed_risk_tiers ?? []).join(', ')}`, ...(grant.schema_version === '2' ? [`capabilities:   ${grant.capabilities.length ? grant.capabilities.map((c) => `${c.name} (max ${c.max_calls} calls, hash ${c.definition_hash.slice(0, 12)})`).join(', ') : 'none'}`] : []), `hash:           ${pre.hash}`].join('\n'));
  const old = spec ? storedSpecInfo(dir, pre.hash, { stat: gd.stat }) : null;
  const specChanges = spec && (!old || old.sha256 !== spec.sha256);
  if (spec) io.out(`spec:           ${spec.bytes} bytes, sha256 ${spec.sha256.slice(0, 16)}`);
  if (spec && pre.already && old && old.sha256 !== spec.sha256) io.out(`replacing the stored spec: old sha256 ${old.sha256.slice(0, 16)} (${old.bytes} bytes), new sha256 ${spec.sha256.slice(0, 16)} (${spec.bytes} bytes)`);
  if (pre.already && !specChanges) { io.out('already approved; nothing to do'); return EXIT.OK; }
  const tty = deps.isTTY ?? Boolean(process.stdin.isTTY);
  if (tty) {
    // On a terminal the answer is always asked for: --yes is for when there is no terminal.
    const answer = String(await (deps.ask ?? ((q) => ask(q, deps.askIo)))('approve? (y/N) ')).trim().toLowerCase();
    if (answer !== 'y') return fail('not approved (answer was not "y")');
  } else if (!yes) return fail('there is no terminal to ask on; run it again with --yes to approve');
  if (spec) { try { writeSpec(dir, pre.hash, spec.buf); } catch { return fail('the spec file could not be stored; nothing was approved'); } }
  const r = approveGrant({ dir, grant, now }, gd);
  io.out(r.created ? `approved ${r.hash}` : spec ? `spec stored for ${r.hash}` : 'already approved; nothing to do');
  return EXIT.OK;
}

/**
 * `agent merge:report`: gateway user only. Reads every <runs_dir>/*.merges.jsonl, prints one line per decision, then asks GitHub for the PR's later
 * state and marks a disagreement on each run's final decision only (earlier lines are tagged `earlier decision (not judged)`). A GitHub failure for a row is printed as `state unknown`. deps (tests): { getuid, github (client), readRuns }.
 */
export async function mergeReportCommand(args, { home, io, deps }) {
  const fail = (m) => { io.err(`agent merge:report: ${m}`); return EXIT.FAILED; };
  if (args.length) { io.err(USAGE); return EXIT.USAGE; }
  const loaded = loadConfig(home);
  if (!loaded.valid) return fail(`cannot read the config (${String(loaded.errors[0]).slice(0, 150)}); this command is for the gateway user`);
  const config = loaded.config;
  const uid = (deps.getuid ?? (() => (typeof process.getuid === 'function' ? process.getuid() : -1)))();
  if (uid !== config.identities.gateway_uid) return fail(`only the gateway user (uid ${config.identities.gateway_uid}) may run this; this process runs as uid ${uid}`);
  let files;
  try { files = readdirSync(config.runs_dir).filter((n) => n.endsWith('.merges.jsonl')).sort(); } catch { return fail('cannot read the runs directory'); }
  let gh = deps.github;
  let redact = (x) => x;
  if (!gh) { try { const cred = loadCredentials(config.credentials_file); redact = makeRedactor(cred.secrets()); gh = createGithubClient({ config, credentials: cred }); } catch { gh = null; } }
  let scan = null; try { scan = scanMerges(config.runs_dir); } catch { io.out('MERGE RECORDS UNREADABLE: unknown outcomes cannot be listed'); }
  if (scan) {
    for (const a of [...scan.pending.map((x) => ({ ...x, what: 'attempt with no result' })), ...scan.unconfirmed.map((x) => ({ ...x, what: 'merge_unconfirmed' }))]) io.out(`*** UNKNOWN MERGE OUTCOME: run ${String(a.run_id).replace(/[^A-Za-z0-9._:-]/g, '?').slice(0, 100)}  PR ${a.pr ?? '-'}  ${a.what}  since ${String(a.ts).slice(0, 30)}  resolve with agent merge:resolve`);
    for (const m of scan.merged) io.out(`LIVE MERGE: run ${String(m.run_id).replace(/[^A-Za-z0-9._:-]/g, '?').slice(0, 100)}  ${String(m.repo ?? '-').replace(/[^A-Za-z0-9._/-]/g, '?').slice(0, 100)} PR ${m.pr ?? '-'}  merge_commit_sha ${m.merge_commit_sha ? `${m.merge_commit_sha}${m.resolved ? (m.sha_verified === true ? ' (operator-supplied, verified)' : ' (operator-supplied, UNVERIFIED)') : ''}` : 'unknown (resolved by operator)'}  prev_main_sha ${m.prev_main_sha ?? 'unknown'}  ${String(m.ts).slice(0, 30)}${m.reverted_by ? `  REVERTED by ${m.reverted_by} (verified)` : ''}`);
  }
  const hold = readHold(config.home);
  if (hold || config.github.merge_mode === 'live') io.out(`merge hold: ${hold ? `ON (${hold.reason}${hold.ts ? `, since ${hold.ts}` : ''})` : 'none'}`);
  const rows = [];
  for (const n of files) {
    let text; try { text = readFileSync(join(config.runs_dir, n), 'utf8'); } catch { io.out(`${n}  UNREADABLE`); continue; }
    for (const line of text.split('\n').filter(Boolean)) { try { const e = JSON.parse(line); if (e && e.kind === 'requestMerge') rows.push(e); } catch { io.out(`${n}  UNREADABLE LINE`); } }
  }
  if (!rows.length) io.out('no merge decisions recorded');
  const short = (s, k = 60) => String(s ?? '').replace(/[^A-Za-z0-9._/@+ :#()-]/g, '?').slice(0, k);
  const states = new Map(); let disagreements = 0;
  // Only each run's final decision is judged against the PR's fate: a run that polls writes several lines, and an earlier
  // "not eligible, checks pending" line is not the gateway's answer. Lines in a run file are append-only, so the last one read wins.
  const runKey = (e, i) => (typeof e.run_id === 'string' && e.run_id ? `run:${e.run_id}` : `row:${i}`);
  const lastOf = new Map(); rows.forEach((e, i) => lastOf.set(runKey(e, i), i));
  for (const [i, e] of rows.entries()) {
    const judged = lastOf.get(runKey(e, i)) === i;
    const failed = (Array.isArray(e.checks) ? e.checks : []).filter((c) => c && c.ok === false && c.name !== 'overseer').map((c) => short(c.name, 30));
    const ovc = (Array.isArray(e.checks) ? e.checks : []).find((c) => c && c.name === 'overseer');
    const ovOut = ovc ? (ovc.ok === true ? 'approved' : short(ovc.detail ?? 'unknown', 30)) : 'n/a';
    const extra = `${typeof e.config_mode === 'string' && e.config_mode !== e.mode ? `  config_mode ${short(e.config_mode, 10)}` : ''}${typeof e.hold === 'string' ? `  HOLD: ${short(e.hold, 60)}` : ''}`;
    let state = 'state unknown'; let note = '';
    if (Number.isSafeInteger(e.pr) && typeof e.repo === 'string' && gh) {
      const key = `${e.repo}#${e.pr}`;
      if (!states.has(key)) { try { const pr = await gh.getPull(e.repo, e.pr); states.set(key, pr?.state === 'open' ? 'open' : pr?.state === 'closed' ? (pr.merged === true ? `merged by ${short(pr.merged_by?.login ?? 'unknown', 40)}` : 'closed unmerged') : 'state unknown'); } catch { states.set(key, 'state unknown'); } }
      state = states.get(key);
    }
    if (!judged) note = '  earlier decision (not judged)';
    else if (e.eligible === true && state === 'closed unmerged') note = '  DISAGREE: eligible but the PR was closed unmerged';
    else if (e.eligible !== true && state.startsWith('merged by')) note = '  DISAGREE: merged though not eligible';
    if (note.startsWith('  DISAGREE')) disagreements += 1;
    io.out(redact(`${short(e.run_id, 60)}  PR ${e.pr === null || e.pr === undefined ? '-' : `#${short(e.pr, 12)}`}  eligible ${e.eligible === true ? 'yes' : 'no'}  ${failed.length ? `failed: ${failed.join(', ')}` : 'failed: none'}  overseer ${ovOut}${extra}  ${state}${note}`));
  }
  if (disagreements) io.out(`${disagreements} disagreement(s)`);
  return EXIT.OK;
}
