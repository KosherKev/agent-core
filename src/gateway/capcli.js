import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { asGatewayUser } from './mergecli.js';
import { readCapHolds, writeCapHolds, heldFor, HOLD_TARGET } from './capholds.js';
import { readManifest, readJsonFile } from './capability.js';
import { listApproved } from './grants.js';
import { createFileLedgerStore } from './store.js';

/**
 * N6 (specs/registry-rollback-spec.md K2, K3): `agent capability:disable`, `capability:enable` and `capability:list`, gateway user only.
 * Output holds ids, hashes, commits and counts only: never server text, and never a reason from anywhere but the operator's own argument.
 */

const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 64 });
const clean = (s, max) => String(s).replace(/[^\x20-\x7e]/g, '?').slice(0, max);
const SERVER = /^[a-z][a-z0-9-]{1,31}$/;
const TOOL_FILE = /^([A-Za-z0-9_.-]{1,128})\.json$/;
const HEX40 = /^[0-9a-f]{40}$/;
/** Where install-server.sh puts server code and units. Fixed in that script; injectable here for tests. */
export const MCP_CODE_ROOT = '/opt/agent-mcp';
export const UNIT_DIR = '/etc/systemd/system';

/** `agent capability:disable <server|server.tool> --reason <text>`: switch it off now (recorded in capability-holds.json). */
export async function capabilityDisableCommand(args, ctx) {
  const g = asGatewayUser('capability:disable', ctx); if (!g.config) return g.code;
  const { io, deps } = ctx; const now = deps.now ?? Date.now;
  const usage = () => { io.err('usage: agent capability:disable <server_id | server_id.tool> --reason <text>'); return EXIT.USAGE; };
  const target = args[0]; const ri = args.indexOf('--reason');
  const reason = ri >= 0 ? clean(args[ri + 1] ?? '', 200).trim() : '';
  if (typeof target !== 'string' || !HOLD_TARGET.test(target) || !reason || args.length !== 3 || ri !== 1) return usage();
  const cur = readCapHolds(g.config.home);
  if (!cur.ok) { io.err('agent capability:disable: the holds file cannot be read; fix or remove it by hand first (every capability call is refused meanwhile)'); return EXIT.FAILED; }
  if (cur.holds.some((h) => h.target === target)) { io.out(`${target} is already switched off; nothing changed`); return EXIT.OK; }
  try { writeCapHolds(g.config.home, [...cur.holds, { target, reason, ts: new Date(now()).toISOString() }]); } catch { io.err('agent capability:disable: could not write the holds file; nothing changed'); return EXIT.FAILED; }
  io.out(`switched off: ${target} (${reason}); calls are refused with capability_disabled from now on`);
  return EXIT.OK;
}

/** `agent capability:enable <server|server.tool>`: remove that exact hold. */
export async function capabilityEnableCommand(args, ctx) {
  const g = asGatewayUser('capability:enable', ctx); if (!g.config) return g.code;
  const { io } = ctx;
  const target = args[0];
  if (args.length !== 1 || typeof target !== 'string' || !HOLD_TARGET.test(target)) { io.err('usage: agent capability:enable <server_id | server_id.tool>'); return EXIT.USAGE; }
  const cur = readCapHolds(g.config.home);
  if (!cur.ok) { io.err('agent capability:enable: the holds file cannot be read; fix or remove it by hand (every capability call is refused meanwhile)'); return EXIT.FAILED; }
  const rest = cur.holds.filter((h) => h.target !== target);
  if (rest.length === cur.holds.length) {
    const wider = heldFor(cur.holds, target);
    io.out(`${target} has no hold of its own; nothing changed${wider ? ` (it is still off through the hold on ${wider.target})` : ''}`);
    return EXIT.OK;
  }
  try { writeCapHolds(g.config.home, rest); } catch { io.err('agent capability:enable: could not write the holds file; nothing changed'); return EXIT.FAILED; }
  const wider = heldFor(rest, target);
  io.out(`switched back on: ${target}${wider ? ` (but it is still off through the hold on ${wider.target})` : ''}`);
  return EXIT.OK;
}

/** The commit a rendered server unit runs: the 40-hex folder in its ExecStart line, or null. */
export function activeCommit(unitText, id) {
  const line = String(unitText).split('\n').find((l) => l.startsWith('ExecStart='));
  if (!line) return null;
  const m = new RegExp(`/opt/agent-mcp/${id.replace(/[^a-z0-9-]/g, '')}/([0-9a-f]{40})/`).exec(line);
  return m ? m[1] : null;
}

/**
 * `agent capability:list`: for each server in the manifest store, its tools (hash, pinned commit, registry entry), the commit folders on disk,
 * the commit its unit runs, any hold, and the calls used on grants that have not expired. deps (tests): { codeRoot, unitDir, now }.
 */
export async function capabilityListCommand(args, ctx) {
  const g = asGatewayUser('capability:list', ctx); if (!g.config) return g.code;
  const { io, deps } = ctx; const now = (deps.now ?? Date.now)();
  if (args.length) { io.err('usage: agent capability:list'); return EXIT.USAGE; }
  const c = g.config;
  const holds = readCapHolds(c.home);
  io.out(holds.ok ? `holds: ${holds.holds.length ? holds.holds.map((h) => `${h.target} (${clean(h.reason, 80)}, since ${clean(h.ts, 30)})`).join('; ') : 'none'}` : 'holds: FILE UNREADABLE: every capability call is refused');
  if (!c.mcp) { io.out('mcp: off (no mcp section in the config); no capabilities'); return EXIT.OK; }
  const reg = readJsonFile(c.mcp.registry_file);
  const entries = reg.ok && Array.isArray(reg.value?.entries) ? reg.value.entries : null;
  if (!entries) io.out('registry: UNREADABLE');
  // calls used on approved grants that have not expired (the ledger counts per grant, across its runs)
  const used = new Map(); let usedNote = '';
  try {
    const store = createFileLedgerStore(c.ledger_dir);
    for (const a of listApproved(c.grants_dir)) {
      if (!a.ok || !(Date.parse(a.grant?.expires_at) > now) || !Array.isArray(a.grant?.capabilities)) continue;
      for (const [k, v] of Object.entries(store.read(a.grant).capability_calls ?? {})) used.set(k, (used.get(k) ?? 0) + v);
    }
  } catch { usedNote = ' (calls used: unknown, the grants or ledger cannot be read)'; }
  let servers;
  try { servers = readdirSync(c.mcp.capabilities_dir).filter((n) => SERVER.test(n)).sort(); } catch { io.err('agent capability:list: the manifest store cannot be read'); return EXIT.FAILED; }
  if (!servers.length) io.out('no capabilities in the manifest store');
  const codeRoot = deps.codeRoot ?? MCP_CODE_ROOT; const unitDir = deps.unitDir ?? UNIT_DIR;
  for (const id of servers) {
    let onDisk = [];
    try { onDisk = readdirSync(join(codeRoot, id)).filter((n) => HEX40.test(n) && lstatSync(join(codeRoot, id, n)).isDirectory()).sort(); } catch { onDisk = []; }
    let active = null; let unitNote = '';
    try { active = activeCommit(readFileSync(join(unitDir, `agent-mcp-${id}.service`), 'utf8'), id); } catch { unitNote = 'no unit'; }
    const srvHold = holds.ok ? holds.holds.find((h) => h.target === id) : null;
    io.out(`server ${id}: active ${active ?? (unitNote || 'unknown')}  on disk: ${onDisk.length ? onDisk.map((x) => (x === active ? `${x}*` : x)).join(' ') : 'none'}${srvHold ? '  OFF (server hold)' : ''}`);
    let tools = [];
    try { tools = readdirSync(join(c.mcp.capabilities_dir, id)).map((n) => TOOL_FILE.exec(n)?.[1]).filter(Boolean).sort(); } catch { tools = []; }
    for (const t of tools) {
      const mf = readManifest(c.mcp.capabilities_dir, id, t);
      if (!mf.ok) { io.out(`  ${id}.${t}: MANIFEST UNREADABLE`); continue; }
      const m = mf.manifest; const pin = m.origin?.pinned_commit; const h = m.definition_hash;
      const inReg = entries ? entries.some((e) => e.server_id === id && e.pinned_commit === pin && e.definition_hash === h) : null;
      const name = `${id}.${t}`;
      const toolHold = holds.ok ? holds.holds.find((x) => x.target === name) : null;
      const drift = active && pin && active !== pin ? "  ACTIVE COMMIT DIFFERS FROM THE PIN (a changed definition ends in capability_drift; an unchanged one runs the other commit's code)" : '';
      io.out(`  ${name}: pinned ${HEX40.test(String(pin)) ? pin : 'invalid'}  hash ${/^[0-9a-f]{64}$/.test(String(h)) ? h : 'invalid'}  registry ${inReg === null ? 'unknown' : inReg ? 'yes' : 'NO'}  calls used ${usedNote ? 'unknown' : (used.get(name) ?? 0)}${toolHold ? '  OFF (tool hold)' : ''}${drift}`);
    }
  }
  if (usedNote) io.out(usedNote.trim());
  return EXIT.OK;
}
