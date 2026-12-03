import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentHome } from './gateway/config.js';
import { asGatewayUser } from './gateway/mergecli.js';
import { recall, resolveRef, hideRef, parseRef, scrub, lineSha } from './knowledge/index.js';

const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 64 });
/** The checkout this command runs from: the directory above src/. Not read from config, not accepted from the command line. */
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const LABEL = 'install';
const clean = (s, max) => String(s).replace(/[^\x20-\x7e]/g, '?').slice(0, max);

const USAGE = `usage: agent-recall <command>
  search <query> [--run <run_id>] [--kind <kind>] [--since <iso date>] [--limit <n>]   (gateway user only) search past runs, decisions and docs; prints scrubbed results with refs
  ref <ref>                       (gateway user only) print the scrubbed source line a ref names
  hide <ref> --reason <text>      (gateway user only) hide a ref from search with a tombstone; never edits a source`;

/** Parse `<positional> [--flag value]...` against an allowed flag list. Returns { pos, flags } or null on an unknown or repeated flag, a missing value or any other argument count. */
function parseArgs(args, allowed) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (typeof a === 'string' && a.startsWith('--')) {
      if (!allowed.includes(a) || a in flags || i + 1 >= args.length) return null;
      flags[a] = args[i + 1]; i += 1;
    } else pos.push(a);
  }
  if (pos.length !== 1) return null;
  return { pos: pos[0], flags };
}

function searchCommand(args, ctx) {
  const g = asGatewayUser('recall search', ctx); if (!g.config) return g.code;
  const { io } = ctx;
  const usage = () => { io.err('usage: agent-recall search <query> [--run <run_id>] [--kind <kind>] [--since <iso date>] [--limit <n>]'); return EXIT.USAGE; };
  const p = parseArgs(args, ['--run', '--kind', '--since', '--limit']);
  if (!p) return usage();
  let limit;
  if ('--limit' in p.flags) {
    if (!/^[1-9][0-9]{0,8}$/.test(p.flags['--limit'])) return usage();
    limit = Number(p.flags['--limit']);
  }
  const r = recall({ home: g.config.home, runsDir: g.config.runs_dir, repoRoot: REPO_ROOT, label: LABEL, query: p.pos, run: p.flags['--run'], kind: p.flags['--kind'], since: p.flags['--since'], limit });
  if (!r.ok) { io.err(clean(r.code, 40)); return EXIT.USAGE; }
  if (r.results.length === 0) io.out('no results');
  for (const x of r.results) io.out([x.ref, x.class, x.kind, x.ts, x.snippet].map((v) => clean(v, 300)).join('\t'));
  if (r.truncated) io.out('more results exist; raise --limit');
  return EXIT.OK;
}

function refCommand(args, ctx) {
  const g = asGatewayUser('recall ref', ctx); if (!g.config) return g.code;
  const { io } = ctx;
  if (args.length !== 1 || !parseRef(args[0])) { io.err('usage: agent-recall ref <ref>'); return EXIT.USAGE; }
  const r = resolveRef(args[0], { runsDir: g.config.runs_dir, repoRoot: REPO_ROOT, home: g.config.home });
  if (!r.ok) { io.err(clean(r.code, 40)); return EXIT.FAILED; }
  io.out(scrub(r.line, 2000));
  return EXIT.OK;
}

function hideCommand(args, ctx) {
  const g = asGatewayUser('recall hide', ctx); if (!g.config) return g.code;
  const { io, deps } = ctx;
  const usage = () => { io.err('usage: agent-recall hide <ref> --reason <text>'); return EXIT.USAGE; };
  const p = parseArgs(args, ['--reason']);
  if (!p || !('--reason' in p.flags)) return usage();
  const parsed = parseRef(p.pos);
  if (!parsed) return usage();
  const r = resolveRef(p.pos, { runsDir: g.config.runs_dir, repoRoot: REPO_ROOT, home: g.config.home });
  if (!r.ok) { io.err(clean(r.code, 40)); return EXIT.FAILED; }
  const h = hideRef(join(g.config.home, 'knowledge.hide'), { ref: p.pos, reason: p.flags['--reason'], by: 'operator', now: (deps.now ?? Date.now)(), ...(parsed.class === 'DOC' ? { line_sha: lineSha(r.line) } : {}) });
  if (!h.ok) { io.err(clean(h.code, 40)); return EXIT.FAILED; }
  io.out(`hidden ${p.pos}`);
  return EXIT.OK;
}

/** `agent-recall search|ref|hide`: gateway user only. Returns the exit code. */
export async function main(argv, { env = process.env, io = { out: console.log, err: console.error }, deps = {} } = {}) {
  const [cmd] = argv;
  if (cmd === '--help' || cmd === '-h') { io.out(USAGE); return EXIT.OK; }
  const ctx = { home: agentHome(env), io, deps };
  switch (cmd) {
    case 'search': return searchCommand(argv.slice(1), ctx);
    case 'ref': return refCommand(argv.slice(1), ctx);
    case 'hide': return hideCommand(argv.slice(1), ctx);
    default: io.err(USAGE); return EXIT.USAGE;
  }
}
