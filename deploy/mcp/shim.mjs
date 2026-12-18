// The agent-core MCP shim (root-owned, locked; shipped copy of the phase B proof shim, same behaviour).
// install-server.sh installs it at /opt/agent-mcp/shim/<sha256>/shim.mjs and the server unit names that path.
// Started by systemd as the server uid with the listening socket on fd 3 (socket activation, Accept=no).
// Serves ONE connection at a time: on connect it starts the pinned server as a stdio child (fresh session),
// bridges bytes both ways, and kills the child when the connection drops. A second connection while one is
// open gets one JSON-RPC error line and is closed. The gateway (src/gateway/mcphost.js) retries on exactly that line,
// byte for byte, so do not change its wording.
// Usage: node shim.mjs <runtime> <server entry file> [<server argument>]
// The optional third value (install-server.sh --arg, for example a docs folder) is passed to the server as its one
// argument. It must be an absolute path; anything more is refused.
import net from 'node:net';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
const [runtime, entry, arg] = args;
const log = (m) => process.stderr.write(`shim: ${m}\n`);
if (args.length > 3 || !runtime?.startsWith('/') || !entry?.startsWith('/') || (args.length === 3 && !arg.startsWith('/'))) {
  log('usage: shim.mjs <absolute runtime> <absolute entry> [<absolute server argument>]'); process.exit(2);
}
if (process.env.LISTEN_FDS !== '1' || process.env.LISTEN_PID !== String(process.pid)) { log('no socket from systemd (LISTEN_FDS/LISTEN_PID); refusing'); process.exit(3); }
let busy = false;
const server = net.createServer({ pauseOnConnect: true }, (sock) => {
  if (busy) { log('second connection refused'); sock.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'busy: one session at a time' } }) + '\n'); return; }
  busy = true;
  // fd 3 is the listening socket: replace it with /dev/null in the child ('ignore'), and pass an empty environment.
  const child = spawn(runtime, arg === undefined ? [entry] : [entry, arg], { stdio: ['pipe', 'pipe', 'inherit', 'ignore'], env: {}, cwd: '/' });
  log(`session start, child pid ${child.pid}`);
  let done = false;
  const end = (why) => {
    if (done) return; done = true; log(`session end: ${why}`);
    sock.destroy();
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 2000).unref(); }
    const free = () => { busy = false; };
    if (child.exitCode !== null || child.signalCode !== null) free(); else child.once('exit', free);
  };
  sock.pipe(child.stdin); child.stdout.pipe(sock);
  child.stdin.on('error', () => end('child stdin error'));
  sock.on('error', () => end('socket error'));
  sock.on('close', () => end('client closed'));
  child.on('exit', (code, sig) => end(`child exited code ${code} signal ${sig}`));
  child.on('error', (e) => end(`child failed: ${e.code}`));
  sock.resume();
});
server.on('error', (e) => { log(`listen error ${e.code}`); process.exit(4); });
server.listen({ fd: 3 }, () => log(`listening on fd 3, pid ${process.pid}`));
