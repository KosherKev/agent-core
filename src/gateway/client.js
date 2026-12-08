import net from 'node:net';

/** One request over the gateway socket. Resolves with the parsed response; rejects on connection close or timeout. */
export function request(socketPath, method, params = {}, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const c = net.connect(socketPath);
    let buf = '';
    const t = setTimeout(() => { c.destroy(); reject(new Error('gateway request timed out')); }, timeoutMs);
    c.setEncoding('utf8');
    c.once('error', (e) => { clearTimeout(t); reject(e.code === 'EPIPE' || e.code === 'ECONNRESET' ? new Error('gateway closed the connection (refused or unavailable)') : e); });
    c.once('close', () => { clearTimeout(t); reject(new Error('gateway closed the connection (refused or unavailable)')); });
    c.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) { clearTimeout(t); try { resolve(JSON.parse(buf.slice(0, i))); } catch (e) { reject(e); } c.destroy(); } });
    c.once('connect', () => c.write(JSON.stringify({ id: 1, method, params }) + '\n'));
  });
}

/** Just open and close a connection: is something accepting on this socket path? */
export const canConnect = (socketPath, timeoutMs = 3000) => new Promise((resolve) => {
  const c = net.connect(socketPath);
  const t = setTimeout(() => { c.destroy(); resolve(false); }, timeoutMs);
  c.once('connect', () => { clearTimeout(t); c.destroy(); resolve(true); });
  c.once('error', () => { clearTimeout(t); resolve(false); });
});

/**
 * One `ping` with every limit in place, for the root attest job: the reply is read up to `maxBytes` (a longer line, or a stream with no newline, is
 * cut), within `timeoutMs`. Resolves { ok:true, value } or { ok:false, code } with code ping_failed, ping_too_large or ping_malformed. Never rejects.
 * The text of the reply is never returned in an error.
 */
export function pingBounded(socketPath, { timeoutMs = 5000, maxBytes = 4096, connect = net.connect } = {}) {
  return new Promise((resolve) => {
    let done = false; let bytes = 0; const chunks = [];
    const c = connect(socketPath);
    const end = (r) => { if (done) return; done = true; clearTimeout(t); try { c.destroy(); } catch { /* ignore */ } resolve(r); };
    const t = setTimeout(() => end({ ok: false, code: 'ping_failed' }), timeoutMs);
    c.once('error', () => end({ ok: false, code: 'ping_failed' }));
    c.once('close', () => end({ ok: false, code: 'ping_failed' }));
    c.once('connect', () => c.write(JSON.stringify({ id: 1, method: 'ping', params: {} }) + '\n'));
    c.on('data', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(String(d));
      const nl = b.indexOf(10);
      bytes += nl >= 0 ? nl : b.length;
      if (bytes > maxBytes) { end({ ok: false, code: 'ping_too_large' }); return; }
      chunks.push(nl >= 0 ? b.subarray(0, nl) : b);
      if (nl < 0) return;
      let v; try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { end({ ok: false, code: 'ping_malformed' }); return; }
      end(v && typeof v === 'object' && !Array.isArray(v) ? { ok: true, value: v } : { ok: false, code: 'ping_malformed' });
    });
  });
}
