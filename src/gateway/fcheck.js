import { isGatewayCmdline } from './sys.js';

/**
 * The part of check (f) that decides "is this pid the gateway?", shared by the doctor and by the root attest job (attest.js) so the two
 * cannot drift. It reads nothing itself: the caller gives the pids, a lazy process lookup and the expected gateway uid.
 * Returns { pid, info, problem } where problem is null or { code, why, fix }. The wording of why and fix is the doctor's, unchanged.
 */
export function gatewayProcessProblem({ answering, filePid, getInfo, gw }) {
  const pid = answering ?? filePid;
  const bad = (code, why, fix, info = null) => ({ pid, info, problem: { code, why, fix } });
  if (!pid) return bad('pid_unknown', 'gateway pid is unknown (the gateway did not answer and the pid file is unreadable)', 'start the gateway; if doctor runs as the runner it learns the pid from ping');
  if (answering && filePid && answering !== filePid) return bad('pid_mismatch', `pid file says ${filePid} but the gateway answering on the socket is ${answering}`, 'stop every gateway, remove the stale pid file and start one gateway');
  const info = getInfo(pid);
  if (!info) return bad('process_gone', `pid ${pid} is not running or cannot be inspected`, 'start the gateway as the gateway user');
  if (!isGatewayCmdline(info.cmdline)) return bad('not_gateway_process', `pid ${pid} is not the gateway (its command line is not "agent gateway")`, 'stop whatever holds that pid and start the gateway with: agent gateway', info);
  if (Number.isSafeInteger(info.uid) && info.uid !== gw) return bad('uid_mismatch', `pid ${pid} runs as uid ${info.uid}, not the gateway uid ${gw}`, 'start the gateway under the gateway user', info);
  return { pid, info, problem: null };
}

/** A reply to `ping` is well formed only if it is ok:true with a version, an uptime and a pid. A refused or silent server never gets this far. */
const isInt = (n) => Number.isSafeInteger(n) && n >= 0;
export const wellFormedPing = (r) => !!r && r.ok === true && !!r.result && typeof r.result.version === 'string' && isInt(r.result.uptime_ms) && Number.isSafeInteger(r.result.pid) && r.result.pid > 0;
