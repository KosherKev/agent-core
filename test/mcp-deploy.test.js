import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// The docs folder setting (first-connector spec 2.3): install-server.sh --arg, the unit's @ARGS@, and the shim passing
// that one argument on to the server. The VM kit proves the install itself (rows F1 and F2); these check the pieces.
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const MCP = join(repo, 'deploy', 'mcp');
const SHIM = join(MCP, 'shim.mjs');
const INSTALL = readFileSync(join(MCP, 'install-server.sh'), 'utf8');
const UNIT = readFileSync(join(MCP, 'agent-mcp@.service.in'), 'utf8');
const BUSY_LINE = JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'busy: one session at a time' } });
const linux = process.platform === 'linux';

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-deploy-')));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

// ---- install-server.sh --arg ----

const bash = (script, env = {}) => spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ...env } });

test('install-server.sh parses, documents --arg and checks it before writing anything', () => {
  assert.equal(bash(`bash -n ${JSON.stringify(join(MCP, 'install-server.sh'))}`).status, 0);
  assert.match(INSTALL, /\[--arg \/opt\/agent-docs\/<dir>\]/);
  assert.match(INSTALL, /--arg\) ARG="\$2"; ARG_SET=1 ;;/);
  // every --arg check sits before the first write (the first `install -d`)
  const lastCheck = INSTALL.lastIndexOf('die "everything under --arg');
  assert.ok(lastCheck > 0 && lastCheck < INSTALL.indexOf('install -d -o root'), 'checks come before writes');
});

test('install-server.sh --arg: only a plain path under /opt/agent-docs/, never .., spaces, quotes, % or |', () => {
  const checks = INSTALL.split('\n').filter((l) => /^ {2}\[\[ "\$ARG" /.test(l));
  assert.equal(checks.length, 2, 'the pattern line and the .. line');
  const run = (arg) => bash(`die() { echo "DIE $*"; exit 1; }\nARG=$1\n${checks.join('\n')}\necho OK`.replace('$1', `'${arg.replace(/'/g, "'\\''")}'`));
  for (const a of ['/opt/agent-docs/abc', '/opt/agent-docs/804b86112', '/opt/agent-docs/test-1.2_x', '/opt/agent-docs/a/b']) assert.equal(run(a).stdout.trim(), 'OK', a);
  for (const a of ['', 'opt/agent-docs/a', '/opt/agent-docs', '/opt/agent-docs/', '/opt/agent-docs/a/', '/etc/passwd', '/opt/agent-docsx/a', '/opt/agent-docs/../etc', '/opt/agent-docs/a/../../etc', '/opt/agent-docs/a..b',
    '/opt/agent-docs/a b', '/opt/agent-docs/a"b', "/opt/agent-docs/a'b", '/opt/agent-docs/a%n', '/opt/agent-docs/a|b', '/opt/agent-docs/a;b', '/opt/agent-docs/a\nb', '/opt/agent-docs/a$b', '/opt/agent-docs//a']) {
    assert.match(run(a).stdout, /^DIE /, JSON.stringify(a));
  }
});

test('the unit renders the entry alone without --arg, and the entry plus one path with it; no placeholder is left', () => {
  const render = INSTALL.split('\n').find((l) => l.startsWith('render() {'));
  assert.ok(render.includes('-e "s|@ARGS@|$ARGS|g"'));
  const tpl = join(tmp, 'unit.in'); writeFileSync(tpl, UNIT);
  const go = (args) => bash(`${render}\nID=docs-search UIDN=2032 SHIMSHA=${'a'.repeat(64)} COMMIT=${'b'.repeat(40)} ENTRY=server.mjs RUNTIME=/opt/agent-core-node ARGS="${args}"\nrender ${JSON.stringify(tpl)}`).stdout;
  const exec = (u) => u.split('\n').filter((l) => l.startsWith('ExecStart='));
  const plain = go('');
  assert.deepEqual(exec(plain), [`ExecStart=/opt/agent-core-node /opt/agent-mcp/shim/${'a'.repeat(64)}/shim.mjs /opt/agent-core-node /opt/agent-mcp/docs-search/${'b'.repeat(40)}/server.mjs`]);
  const withArg = go(' /opt/agent-docs/804b8611');
  assert.deepEqual(exec(withArg), [`ExecStart=/opt/agent-core-node /opt/agent-mcp/shim/${'a'.repeat(64)}/shim.mjs /opt/agent-core-node /opt/agent-mcp/docs-search/${'b'.repeat(40)}/server.mjs /opt/agent-docs/804b8611`]);
  for (const u of [plain, withArg]) assert.doesNotMatch(u, /@[A-Z]*@/);
  assert.equal(plain.replace(exec(plain)[0], ''), withArg.replace(exec(withArg)[0], ''), 'only ExecStart differs');
});

// ---- the shim ----

test('the shim refuses a relative or extra argument before anything else', () => {
  for (const argv of [['/r', '/e', 'relative'], ['/r', '/e', '/a', '/b'], ['r', '/e'], ['/r', 'e'], []]) {
    const r = spawnSync(process.execPath, [SHIM, ...argv], { encoding: 'utf8', env: {} });
    assert.equal(r.status, 2, JSON.stringify(argv));
    assert.equal(r.stderr, 'shim: usage: shim.mjs <absolute runtime> <absolute entry> [<absolute server argument>]\n');
  }
  assert.match(readFileSync(SHIM, 'utf8'), /'busy: one session at a time'/, 'the busy line the gateway retries on is unchanged');
});

// A launcher stands in for systemd: it listens on a Unix socket, starts the shim with that socket as fd 3 and
// LISTEN_FDS/LISTEN_PID set (exec keeps the pid), prints the shim's pid and exits, so only the shim accepts.
const LAUNCH = `
import net from 'node:net'; import { spawn } from 'node:child_process'; import { openSync } from 'node:fs';
const [sock, log, ...rest] = process.argv.slice(2);
const srv = net.createServer(); srv.listen(sock, () => {
  const c = spawn('/bin/sh', ['-c', 'LISTEN_FDS=1 LISTEN_PID=$$ exec "$0" "$@"', process.execPath, ...rest], { stdio: ['ignore', 'ignore', openSync(log, 'a'), srv._handle.fd], detached: true });
  process.stdout.write(String(c.pid) + '\\n'); c.unref(); process.exit(0);
});`;
// The fake server prints its arguments, environment keys and working directory on its first input.
const FAKE = "process.stdin.once('data', () => process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(process.env).filter((k) => k !== '__CF_USER_TEXT_ENCODING'), cwd: process.cwd() }) + '\\n'));";

async function startShim(name, extra) {
  const launcher = join(tmp, 'launch.mjs'); writeFileSync(launcher, LAUNCH);
  const fake = join(tmp, 'fake.mjs'); writeFileSync(fake, FAKE);
  const sock = join(tmp, `${name}.sock`); const log = join(tmp, `${name}.log`);
  const p = spawn(process.execPath, [launcher, sock, log, SHIM, process.execPath, fake, ...extra], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; p.stdout.on('data', (d) => { out += d; });
  await new Promise((r) => p.on('exit', r));
  const pid = Number(out.trim());
  for (let i = 0; i < 100 && !readFileSync(log, 'utf8').includes('listening on fd 3'); i++) await new Promise((r) => setTimeout(r, 50));
  return { sock, log, pid, stop: () => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } };
}
const session = (sock) => new Promise((resolve, reject) => {
  const c = net.connect(sock); let buf = '';
  c.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) resolve({ line: buf.slice(0, i), c }); });
  c.on('error', reject);
  c.write('hi\n');
});

test('the shim passes the optional third argument to the server as its only argument (env empty, cwd /)', { skip: !linux && 'Linux only (systemd socket passing)' }, async () => {
  const s = await startShim('arg', ['/opt/agent-docs/804b8611']);
  try {
    const { line, c } = await session(s.sock);
    assert.deepEqual(JSON.parse(line), { argv: ['/opt/agent-docs/804b8611'], env: [], cwd: '/' });
    // a second connection while the first is open gets the busy line, byte for byte
    const second = await new Promise((resolve) => { const d = net.connect(s.sock); let b = ''; d.on('data', (x) => { b += x; }); d.on('close', () => resolve(b)); });
    assert.equal(second, `${BUSY_LINE}\n`);
    c.destroy();
  } finally { s.stop(); }
});

test('without a third argument the server gets none, as before', { skip: !linux && 'Linux only (systemd socket passing)' }, async () => {
  const s = await startShim('plain', []);
  try {
    const { line, c } = await session(s.sock);
    assert.deepEqual(JSON.parse(line), { argv: [], env: [], cwd: '/' });
    c.destroy();
  } finally { s.stop(); }
});

// ---- install-server.sh activate (N6 K4: version rollback to a commit folder that is already installed) ----
test('install-server.sh activate: documented; takes no --tree; needs the commit folder install made; copies nothing; restarts the socket', () => {
  assert.equal(bash(`bash -n ${JSON.stringify(join(MCP, 'install-server.sh'))}`).status, 0);
  assert.match(INSTALL, /^#   install-server\.sh activate --id <server_id> --uid <uid> --entry <file> --manifest <manifest\.json>$/m);
  assert.match(INSTALL, /^\s+install\|activate\) ;;$/m);
  assert.match(INSTALL, /\[ -z "\$TREE" \] \|\| die "activate takes no --tree/);
  // the folder is the manifest's pinned commit, under the fixed root; it must already exist, root-owned, nothing writable
  assert.match(INSTALL, /DEST="\/opt\/agent-mcp\/\$ID\/\$COMMIT"\nif \[ "\$cmd" = activate \]; then/);
  assert.match(INSTALL, /\[ -d "\$DEST" \] && \[ ! -L "\$DEST" \] \|\| die "\$DEST is not installed; activate only switches to a commit folder that install made"/);
  assert.match(INSTALL, /find "\$DEST" \\\( ! -user root -o \\\( ! -type l -perm \/022 \\\) \\\) -print -quit\)" \] \|\| die "everything under \$DEST must be root-owned/);
  // the lockfile check runs for both commands, after TREE is the installed folder
  const act = INSTALL.indexOf('TREE="$DEST"'); const lock = INSTALL.indexOf('LOCK_SHA=$(sha256sum "$TREE/$LOCKFILE"');
  assert.ok(act > 0 && lock > act, 'activate sets TREE before the lockfile check');
  // the copy and the "already exists" refusal are inside the install-only block
  const instOnly = INSTALL.indexOf('if [ "$cmd" = install ]; then\n[ -e "$DEST" ]'); const elseAct = INSTALL.indexOf('echo "activating server');
  assert.ok(instOnly > 0 && elseAct > instOnly);
  const block = INSTALL.slice(instOnly, elseAct);
  assert.match(block, /cp -R --no-dereference/); assert.match(block, /mv "\$DEST\.tmp" "\$DEST"/);
  assert.doesNotMatch(INSTALL.slice(elseAct, INSTALL.indexOf('render() {')), /cp |mv |rm /, 'activate copies, moves and removes nothing');
  assert.match(INSTALL, /systemctl stop "agent-mcp-\$ID\.service" \|\| true\n  systemctl enable "agent-mcp-\$ID\.socket"\n  systemctl restart "agent-mcp-\$ID\.socket"/);
});
