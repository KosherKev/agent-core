import { join, dirname, resolve } from 'node:path';
import { agentHome } from './config.js';
import { loadGatewayPrices, checkPriceTable } from './prices.js';
import { DEFAULT_PRICE_FILE } from '../grant/index.js';
import { homeProblems, configFileProblems, socketDirProblems, socketProblems } from './layout.js';
import { gatewayProcessProblem, wellFormedPing } from './fcheck.js';
import { verifyAttestation } from './attest.js';
import { MIN_GIT } from './push.js';

const pass = (id, name, why) => ({ id, name, ok: true, why, fix: null });
const fail = (id, name, why, fix) => ({ id, name, ok: false, why, fix });
const CHECK_NAMES = { b: 'gateway answers ping', c: 'socket owner, group and mode', d: 'boundary probes denied', e: 'peer-uid probe or kernel permissions only', f: 'no TCP listener' };
const one = (s) => String(s).replace(/\s+/g, ' ').slice(0, 220);
const isInt = (n) => Number.isSafeInteger(n) && n >= 0;
const known = (v) => (v === undefined || v === null ? null : String(v));
const isStr = (s) => typeof s === 'string' && s.length > 0 && s.length < 1024;

export { wellFormedPing };

function describedConfig(layout, home) {
  const l = layout;
  if (!l || typeof l !== 'object' || l.home !== home) return null;
  for (const k of ['socket_dir', 'socket_path', 'credentials_file', 'ledger_dir', 'runs_dir', 'pid_file']) if (!isStr(l[k])) return null;
  if (!isInt(l.gateway_uid) || !(isInt(l.runner_group) || isStr(l.runner_group))) return null;
  return { home, ...(isStr(l.grants_dir) ? { grants_dir: l.grants_dir } : {}), ...(isStr(l.inbox_dir) ? { inbox_dir: l.inbox_dir } : {}), socket_dir: l.socket_dir, socket_path: l.socket_path, credentials_file: l.credentials_file, ledger_dir: l.ledger_dir, runs_dir: l.runs_dir, pid_file: l.pid_file, runner_group: l.runner_group, runner_gid: isInt(l.runner_gid) ? l.runner_gid : null, identities: { gateway_uid: l.gateway_uid } };
}

/**
 * agent doctor. Every check returns { id, name, ok, why (one line), fix (exact remediation, or null when ok) }.
 * All system access goes through `probes` so tests use fakes; a probe that throws or answers "unknown" is a failure (fail closed).
 * Run it as the RUNNER user: the boundary probes (d) are only meaningful as the identity that must be kept out.
 * When config.json itself is unreadable by this identity (which is what the boundary demands of the runner), the layout is taken
 * from the running gateway's own `ping` answer, and NOTHING in this identity's environment is trusted for who the gateway is:
 * `socketPath` (the AGENT_GATEWAY_SOCKET variable) is only a location hint. The trust anchor is `gatewayUser`, a name the human
 * types on the command line (--gateway-user). The socket, its directory and the discovery file must be owned by that user's uid,
 * the directory must not be writable by this identity, and the ping's instance_id must equal the discovery file's. Without it
 * the trust checks are refused. A run with a readable config.json (the gateway user's own) proves nothing about the runner boundary.
 * Returns { ok, checks, partial, notes }; `partial` is { run, of } when --only left checks out, else null.
 */
export async function runDoctor({ home = agentHome(), probes, priceFile = DEFAULT_PRICE_FILE, socketPath, only, gatewayUser, platform = process.platform } = {}) {
  const checks = [];
  const safe = async (id, name, fn, fixOnError) => {
    try { checks.push(await fn()); } catch { checks.push(fail(id, name, 'check could not run (probe error)', fixOnError)); }
  };

  // The handshake runs at most once; (a) may need it to learn the layout and (b), (e), (f) reuse it.
  let pinged = null;
  /** The root attestation for this pid, judged by attest.js; absent probes mean "none available" (fail closed). { ok, ... } or { ok:false, reason }. */
  const tryAttestation = (pid, instanceId) => {
    try {
      if (typeof probes.readAttestation !== 'function' || typeof probes.processStart !== 'function') return { ok: false, reason: 'this probe set has no attestation support' };
      const read = probes.readAttestation();
      const nowMs = typeof probes.now === 'function' ? probes.now() : Date.now();
      return verifyAttestation({ read, nowMs, pid, liveStart: probes.processStart(pid), instanceId });
    } catch { return { ok: false, reason: 'the attestation could not be checked' }; }
  };
  const ping = async (path) => {
    if (!pinged) { try { const r = await probes.ping(path); pinged = wellFormedPing(r) ? { ok: true, reply: r.result } : { ok: false, why: 'the gateway answered, but not with a well-formed ping reply' }; } catch { pinged = { ok: false, why: 'the gateway refused the connection, closed it or did not answer' }; } }
    return pinged;
  };

  let gid = null;
  const trustFix = 'do not trust this socket: as the real gateway user find what created it (ls -l the socket_dir), stop any impostor, restart the gateway, then re-run agent doctor --gateway-user <name>';
  // ---- trust anchor stage 1: the filesystem only (no socket traffic) ----
  let trustMemo = null; let fsWhy = null; let fsState = { dSt: null, d: null };
  function fsTrust(c) {
    if (fsWhy) return fsWhy;
    const why = [];
    const hint = resolve(socketPath);
    const owner = (st, what) => {
      if (!st || st.ok !== true) why.push(`${what} cannot be inspected (${known(st?.code) ?? 'no reason given'})`);
      else if (!isInt(st.uid)) why.push(`the owner of ${what} was not reported`);
      else if (st.uid !== anchorUid) why.push(`${what} is owned by uid ${st.uid}, not ${one(gatewayUser).slice(0, 40)} (uid ${anchorUid})`);
    };
    const me = probes.uid();
    if (me === 0 || me === anchorUid) why.push(`doctor runs as uid ${me}, which cannot prove the boundary`);
    owner(probes.stat(c.socket_dir), 'socket_dir'); owner(probes.stat(c.socket_path), 'the socket');
    const dFile = join(c.socket_dir, 'gateway.json');
    const dSt = probes.stat(dFile);
    owner(dSt, 'the discovery file (gateway.json)');
    if (dSt?.ok === true && isInt(dSt.mode) && (dSt.mode & 0o022) !== 0) why.push('the discovery file (gateway.json) is writable by group or others');
    // No component from the filesystem root down to AGENT_HOME, socket_dir, the socket or the discovery file may be a symbolic link (lstat on each).
    const seen = new Set();
    for (const [what, p] of [['AGENT_HOME', home], ['socket_dir', c.socket_dir], ['the socket', c.socket_path], ['the discovery file (gateway.json)', dFile]]) {
      let r = null; try { r = typeof probes.symlinkComponent === 'function' ? probes.symlinkComponent(p) : null; } catch { r = null; }
      if (!r) why.push(`the path of ${what} cannot be checked for symbolic links (no probe answered; fail closed)`);
      else if (r.ok !== true) why.push(`the path of ${what} cannot be checked for symbolic links (${known(r.code) ?? 'no reason given'} at ${one(r.at ?? 'unknown').slice(0, 80)})`);
      else if (r.link && !seen.has(r.link)) { seen.add(r.link); why.push(`${one(r.link).slice(0, 80)} on the path of ${what} is a symbolic link${r.target ? ` (to ${one(r.target).slice(0, 60)})` : ''}`); }
    }
    const v = probes.tryCreate(c.socket_dir);
    if (v !== 'denied') why.push(`socket_dir is writable by this identity (${v === 'allowed' ? 'ALLOWED' : `not proven denied: ${v}`}), so anyone here could plant a socket`);
    let d = null; try { d = probes.readDiscovery(dFile); } catch { d = null; }
    if (!d) why.push('the discovery file is missing, unreadable or malformed');
    else {
      if (!isInt(d.gateway_uid)) why.push('the discovery file did not report gateway_uid');
      else if (d.gateway_uid !== anchorUid) why.push(`the discovery file names uid ${d.gateway_uid}, not the gateway uid ${anchorUid}`);
      if (d.socket_path !== hint) why.push('the discovery file names a different socket path');
    }
    fsState = { dSt, d };
    fsWhy = why;
    return why;
  }
  // ---- stage 2: needs the ping answer ----
  function pingTrust(c) {
    const why = [];
    if (pinged?.skipped) return why; // nothing was sent (the filesystem stage failed), so there is nothing to compare
    const hint = resolve(socketPath);
    const { dSt, d } = fsState;
    if (c.socket_path !== hint) why.push('the gateway describes a socket path that is not the one asked for');
    if (c.socket_dir !== dirname(hint)) why.push('the described socket_dir is not the directory of the socket asked for');
    if (dSt?.ok === true) { // the gateway hands the file to the runner group; any other group (or an unknown one) is not the file it wrote
      if (gid === null || gid === undefined) why.push('the discovery file (gateway.json) group cannot be checked: the runner group is not configured or does not resolve to a gid (fail closed)');
      else if (!isInt(dSt.gid)) why.push('the group of the discovery file (gateway.json) was not reported');
      else if (dSt.gid !== gid) why.push(`the discovery file (gateway.json) is in group gid ${dSt.gid}, not the configured runner group ${one(c.runner_group).slice(0, 40)} (gid ${gid})`);
    }
    if (d) {
      if (pinged?.ok && Number.isSafeInteger(d.pid) && d.pid !== pinged.reply.pid) why.push(`the discovery file names pid ${d.pid} but the answering gateway reports pid ${pinged.reply.pid}`);
      const pi = pinged?.ok ? pinged.reply.instance_id : null;
      if (typeof pi !== 'string' || pi !== d.instance_id) why.push('the instance_id from ping does not match the discovery file (the answering process is not the one that wrote it)');
    }
    if (!pinged?.ok) why.push('the gateway did not answer a ping');
    else if (!isInt(pinged.reply.layout?.gateway_uid)) why.push('the gateway did not report gateway_uid in its layout');
    else if (pinged.reply.layout.gateway_uid !== anchorUid) why.push(`the gateway describes its own uid as ${pinged.reply.layout.gateway_uid}, not ${anchorUid}`);
    return why;
  }

  let loaded; try { loaded = probes.readConfig(home); } catch { loaded = { valid: false, errors: ['config probe error'] }; }
  let cfg = loaded.valid ? loaded.config : null; let described = false; let aFail = null; let anchorUid = null; let fsBlock = [];
  const notes = [];
  if (cfg) notes.push('config.json is readable by this identity, so this run is the gateway side looking at itself: it proves nothing about the runner boundary. The proof is a human running `agent doctor --gateway-user <name>` as the runner (docs/gateway.md).');
  if (!cfg) {
    if (loaded.denied && !gatewayUser) aFail = 'config.json is not readable by this user (expected for the runner), so the trust checks are refused: say who the gateway is with --gateway-user <name>';
    else if (loaded.denied && !socketPath) aFail = 'config.json is not readable by this user (expected for the runner) and AGENT_GATEWAY_SOCKET (the location hint) is not set';
    else if (loaded.denied) {
      let userRefusal = null; // the refusal reason of THIS lookup only, passed by value; nothing is shared between checks
      try { anchorUid = probes.resolveUser(gatewayUser, { onRefusal: (m) => { userRefusal = m; } }); } catch { anchorUid = null; }
      if (!isInt(anchorUid)) aFail = `--gateway-user ${one(gatewayUser).slice(0, 40)} does not resolve to a user on this machine${userRefusal ? ` (${userRefusal})` : ''}`;
      else {
        // The filesystem trust checks (owners, modes, symlinks, discovery file) run FIRST, from the paths the human gave. Only if they pass is a single ping sent;
        // until then not one byte goes to the socket. (The layout, and so the runner group, can only come from that ping: the group check follows it.)
        const hint0 = resolve(socketPath);
        fsBlock = fsTrust({ socket_dir: dirname(hint0), socket_path: hint0 });
        if (fsBlock.length) {
          pinged = { ok: false, skipped: true, why: 'not attempted: the filesystem trust checks failed, so nothing was sent to the socket' };
          cfg = { home, socket_dir: dirname(hint0), socket_path: hint0, credentials_file: '', ledger_dir: '', runs_dir: '', pid_file: '', runner_group: null, runner_gid: null, identities: { gateway_uid: anchorUid } };
        } else {
          const p = await ping(socketPath);
          cfg = p.ok ? describedConfig(p.reply.layout, home) : null;
          if (cfg) cfg = { ...cfg, identities: { gateway_uid: anchorUid } }; // the human-supplied identity, never the one the socket claims
          described = !!cfg;
          if (!cfg) aFail = p.ok ? 'config.json is not readable here and the gateway did not describe its layout' : `config.json is not readable here and the gateway did not answer (${p.why})`;
        }
      }
    } else if (/\(ENOENT\)/.test(String(loaded.errors?.[0]))) aFail = `config.json is missing. If you are the runner, set AGENT_HOME to the gateway's AGENT_HOME. (${loaded.errors[0]})`;
    else aFail = loaded.errors[0];
  }
  const aFix = loaded.denied ? 'run `agent doctor --gateway-user <name>` with AGENT_GATEWAY_SOCKET=<socket_dir>/gateway.sock as a location hint (docs/gateway.md), and start the gateway' : 'run `agent init` to create a config, or fix config.json by hand (see docs/gateway.md); unknown keys and versions are refused';
  const gw = cfg?.identities.gateway_uid;
  if (cfg) { try { gid = probes.resolveGroup(cfg.runner_group); } catch { gid = null; } if (gid === null || gid === undefined) gid = cfg.runner_gid ?? null; }
  const cfgFile = join(home, 'config.json');

  // (a) config valid, and the owners and modes of config.json, AGENT_HOME and socket_dir
  if (!cfg) checks.push(fail('a', 'config valid, owners and modes', one(aFail), aFix));
  else await safe('a', 'config valid, owners and modes', async () => {
    if (fsBlock.length) return fail('a', 'config valid, owners and modes', one(`trust anchor failed: ${fsBlock.join('; ')}`), trustFix);
    const probs = [
      ...homeProblems(probes.stat(home), home, gw, { deniedOk: true }),
      ...configFileProblems(probes.stat(cfgFile), cfgFile, gw, { deniedOk: true }),
      ...socketDirProblems(probes.stat(cfg.socket_dir), cfg.socket_dir, gw, gid),
    ];
    if (probs.length) return fail('a', 'config valid, owners and modes', one(probs[0].why) + (probs.length > 1 ? ` (+${probs.length - 1} more)` : ''), probs[0].fix);
    // pushBranch runs git as a subprocess: it must be there (and new enough to take the token through the environment)
    let gv = null; try { gv = typeof probes.gitVersion === 'function' ? await probes.gitVersion() : null; } catch { gv = null; }
    if (!Array.isArray(gv) || gv[0] < MIN_GIT[0] || (gv[0] === MIN_GIT[0] && gv[1] < MIN_GIT[1])) return fail('a', 'config valid, owners and modes', 'git is missing or older than 2.31 on this host (pushBranch cannot work)', 'install git 2.31 or newer and put it on the gateway user\'s PATH');
    return pass('a', 'config valid, owners and modes', described ? 'config.json was NOT read by doctor (unreadable here, expected); the layout is the gateway\'s own report, unverified by doctor; doctor checked AGENT_HOME and socket_dir only as far as this user can see them' : 'config valid; AGENT_HOME 700, config.json not group/other writable, socket_dir 750, all owned correctly');
  }, 'check ownership and modes of AGENT_HOME, config.json and socket_dir by hand (ls -ld)');

  // Trust anchor (only when config.json is unreadable): everything is checked against the human-supplied gateway user, never against the environment.
  // Two stages. fsTrust needs no byte sent to the socket (owners, modes, symlinks, discovery file) and runs first. pingTrust compares what the answering
  // process says with what the filesystem showed, so it can only run after a ping.
  const trust = (c) => {
    if (trustMemo) return trustMemo;
    trustMemo = [...fsTrust(c), ...pingTrust(c)];
    return trustMemo;
  }
  const needCfg = (id, name) => fail(id, name, 'skipped: config is not valid', 'fix check (a) first');
  // b, c, d and f rest on the gateway being who it says it is; without a human-supplied anchor they cannot pass, so each is refused if the anchor does not hold.
  const anchored = (id, fn) => async (c) => {
    if (anchorUid !== null && !(id === 'b' && !pinged?.ok && !pinged?.skipped)) { const why = trust(c); if (why.length) return fail(id, CHECK_NAMES[id], one(`trust anchor failed: ${why.join('; ')}`), trustFix); }
    return fn(c);
  };
  const withCfg = (id, name, fn, fixOnError) => (cfg ? safe(id, name, () => anchored(id, fn)(cfg), fixOnError) : checks.push(needCfg(id, name)));

  // (b) a real handshake, not just an open socket
  await withCfg('b', 'gateway answers ping', async (c) => {
    const p = await ping(c.socket_path);
    if (!p.ok) return fail('b', 'gateway answers ping', one(p.why), `start the gateway as the gateway user (agent gateway), and make sure this user is in the runner group; socket: ${c.socket_path}`);
    return pass('b', 'gateway answers ping', `gateway ${p.reply.version}, up ${p.reply.uptime_ms} ms, access: ${one(p.reply.access ?? 'unreported')}`);
  }, 'start the gateway: agent gateway');

  // (c) the socket itself
  await withCfg('c', 'socket owner, group and mode', async (c) => {
    const probs = socketProblems(probes.stat(c.socket_path), c.socket_path, gw, gid);
    if (probs.length) return fail('c', 'socket owner, group and mode', one(probs[0].why), probs[0].fix);
    return pass('c', 'socket owner, group and mode', 'socket is 660, owned by the gateway user, group is the runner group');
  }, 'check the socket by hand: ls -l on the socket path');

  // (d) boundary probes, run as the identity running doctor
  await withCfg('d', 'boundary probes denied', async (c) => {
    const me = probes.uid();
    if (me === gw || me === 0) return fail('d', 'boundary probes denied', `doctor is running as uid ${me} (${me === 0 ? 'root, which ignores file permissions' : 'the gateway identity'}); these probes proved nothing`, 'run doctor as the runner user');
    const attempts = [
      ['read the credential file', () => probes.tryRead(c.credentials_file)],
      ['list the ledger directory', () => probes.tryList(c.ledger_dir)],
      ['read config.json', () => probes.tryRead(cfgFile)],
      ['create a file in AGENT_HOME', () => probes.tryCreate(home)],
      ['create a file in socket_dir', () => probes.tryCreate(c.socket_dir)],
      ...(typeof c.inbox_dir === 'string' ? [['read the inbox directory', () => probes.tryRead(c.inbox_dir)], ['list the inbox directory', () => probes.tryList(c.inbox_dir)]] : []),
      ...(typeof c.grants_dir === 'string' ? [['read the grants directory', () => probes.tryRead(c.grants_dir)], ['list the grants directory', () => probes.tryList(c.grants_dir)]] : []),
    ];
    const bad = [];
    if (typeof c.inbox_dir !== 'string') bad.push('the gateway did not report inbox_dir, so it is too old to be checked (the inbox directory is not proven denied)');
    if (typeof c.grants_dir !== 'string') bad.push('the gateway did not report grants_dir, so it is too old to be checked (the grants directory is not proven denied)');
    for (const [what, run] of attempts) { const v = run(); if (v !== 'denied') bad.push(`${what} was ${v === 'allowed' ? 'ALLOWED' : `not proven denied (${v})`}`); }
    if (bad.length) return fail('d', 'boundary probes denied', one(bad.join('; ')), 'as the gateway user fix modes and owners so this user is refused: chmod 700 AGENT_HOME, chmod 600 credentials.json, chmod 750 socket_dir (group read and traverse only); remove this user from the gateway group');
    return pass('d', 'boundary probes denied', `as uid ${me}: credential file, ledger, config.json, the grants and inbox directories and both directories refused every attempt`);
  }, 'run the probes by hand as the runner user (cat the credential file, ls the ledger, touch a file in AGENT_HOME)');

  // (e) peer-uid probe if one is in use, otherwise kernel permissions only
  await withCfg('e', 'peer-uid probe or kernel permissions only', async () => {
    const reported = pinged?.ok ? String(pinged.reply.access ?? '') : '';
    const probeInUse = reported.includes('peer-uid-probe') || typeof probes.peerDecision === 'function';
    if (probeInUse) {
      if (typeof probes.peerDecision !== 'function') return fail('e', 'peer-uid probe or kernel permissions only', 'the gateway uses a peer-uid probe that doctor cannot exercise', 'provide the probe to doctor, or run the gateway without one (kernel permissions only)');
      const d = await probes.peerDecision();
      if (d?.runnerAdmitted === true && d?.otherAdmitted === false) return pass('e', 'peer-uid probe or kernel permissions only', 'the real probe admits the runner uid and refuses another uid');
      const seen = d && typeof d === 'object' ? `runnerAdmitted=${known(d.runnerAdmitted) ?? 'not reported'}, otherAdmitted=${known(d.otherAdmitted) ?? 'not reported'}` : 'no decision was returned';
      return fail('e', 'peer-uid probe or kernel permissions only', one(`the probe did not give the required answer (${seen}); it must admit the runner and refuse others`), 'fix the probe or allowed_peer_uids; unknown answers must refuse');
    }
    const earlier = checks.filter((k) => ['a', 'b', 'c', 'd'].includes(k.id));
    if (earlier.length === 4 && earlier.every((k) => k.ok)) return pass('e', 'peer-uid probe or kernel permissions only', 'kernel permissions only (no peer-uid probe); access rests on checks a, b, c and d, which passed');
    return fail('e', 'peer-uid probe or kernel permissions only', 'kernel permissions only, and checks a to d did not all pass', 'fix the failing checks among a, b, c and d first');
  }, 'check the access mode by hand');

  // (f) no TCP listener, without trusting the pid file
  await withCfg('f', 'no TCP listener', async (c) => {
    const answering = pinged?.ok ? pinged.reply.pid : null;
    const filePid = probes.readPid(c.pid_file);
    const { pid, info, problem } = gatewayProcessProblem({ answering, filePid, getInfo: (p) => probes.processInfo(p), gw });
    if (problem) return fail('f', 'no TCP listener', problem.why, problem.fix);
    let listenRefusal = null; // this check's own refusal reason, by value
    const l = await probes.tcpListeners(info, { gatewayUid: gw, onRefusal: (m) => { listenRefusal = m; } });
    if (l === null || l === undefined) {
      // macOS: this user cannot see another user's sockets. A fresh statement written by root for this exact process may stand in (attest.js); anything less is today's FAIL.
      const via = platform === 'darwin' && probes.uid() !== 0 ? tryAttestation(pid, pinged?.ok ? pinged.reply.instance_id : null) : null;
      if (via?.ok) {
        const age = Math.floor(via.ageMs / 1000); const left = Math.max(0, Math.floor(via.remainingMs / 1000));
        notes.push(`(f) passed through a root attestation written ${age} s ago, not by a scan of this user; it covers pid ${pid} until it expires in ${left} s`);
        return { ...pass('f', 'no TCP listener', `${age} s old, pid ${pid} start ${via.doc.gateway_start}; checked by root, not by this user; expires in ${left} s`), via: 'attestation' };
      }
      if (via) notes.push(`(f) attestation not used: ${via.reason}`);
      return fail('f', 'no TCP listener', `cannot inspect the gateway process\'s sockets as this user${listenRefusal ? ` (${listenRefusal})` : ''}`, 'on Linux read /proc needs no help; on macOS run only this check as root: sudo agent doctor --only f');
    }
    if (l.length) return fail('f', 'no TCP listener', `gateway listens on TCP: ${l.join(', ').slice(0, 100)}`, 'stop the gateway; it must listen only on its Unix socket');
    return pass('f', 'no TCP listener', `verified pid ${pid} is the gateway; it has no TCP listening socket`);
  }, 'check listeners by hand (lsof -nP -iTCP -sTCP:LISTEN, or ss -ltnp)');

  await safe('g', 'price table', async () => {
    const { table, error } = loadGatewayPrices(priceFile);
    if (!table) return fail('g', 'price table', `price table is unusable: ${error}`, 'every entry in the tracked price file needs integer input and output prices; fix it by hand (it is a locked file)');
    const r = checkPriceTable(table);
    return r.ok ? pass('g', 'price table', r.why) : fail('g', 'price table', r.why, 'fix the tracked price file by hand (it is a locked file)');
  }, 'check the tracked price file by hand');

  await safe('h', 'locked-set checksum', async () => {
    const r = probes.lockedChecksum();
    return pass('h', 'locked-set checksum', `sha256 ${r.sha256} over ${r.files} locked files (compare with the value you recorded when you locked it)`);
  }, 'make sure .github/locked-paths.txt exists in the repository');

  const shown = only ? checks.filter((c) => only.includes(c.id)) : checks;
  return { ok: shown.length > 0 && shown.every((c) => c.ok), checks: shown, partial: shown.length < checks.length ? { run: shown.length, of: checks.length } : null, notes };
}

export const EGRESS_LINE = 'egress: not checked (host firewall, see docs/DEPLOY-egress.md)';

export function formatDoctor({ ok, checks, partial = null, notes = [] }) {
  const lines = checks.map((c) => `${c.ok ? (c.via === 'attestation' ? 'PASS via attestation' : 'PASS') : 'FAIL'} (${c.id}) ${c.name}: ${c.why}${c.ok ? '' : `\n       fix: ${c.fix}`}`);
  for (const n of notes) lines.push('', `NOTE: ${n}`);
  const failedN = checks.filter((c) => !c.ok).length;
  lines.push('', EGRESS_LINE); // information only: it never affects `ok` or the exit code
  lines.push('', partial ? `doctor: PARTIAL: ${partial.run} of ${partial.of} checks run${failedN ? `; ${failedN} FAILED` : '; the ones run passed, which is NOT a full pass'}` : ok ? 'doctor: all checks passed' : `doctor: ${failedN} check(s) FAILED`);
  return lines.join('\n');
}
