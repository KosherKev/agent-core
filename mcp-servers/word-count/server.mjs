// word-count: a read-only MCP server that counts words, lines, and characters in a provided string.
// Structure, stdio protocol, and handler pattern copied from docs-search but with no file access.
import process from 'node:process';
import readline from 'node:readline';

export const PROTOCOLS = Object.freeze(['2025-06-18', '2025-03-26']);
export const SERVER_INFO = Object.freeze({ name: 'word-count', version: '1.0.0' });
export const LIMITS = Object.freeze({
  text: 100_000, // max text length for count_words
  inputLine: 1024 * 1024, // one JSON-RPC message from the client
  reply: 60000, // bytes of the JSON tools/call result
});

export const TOOLS = Object.freeze([
  {
    name: 'count_words',
    description: 'Count the words, lines, and characters in the given text.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', maxLength: LIMITS.text, description: 'Text to count (max 100,000 characters).' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]);

export const ERR = Object.freeze({
  args: 'The arguments are not valid for this tool.',
});

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Count words (runs of non-space), lines (by newline), and characters
function countWords(_unused, args) {
  if (!isPlain(args) || typeof args.text !== 'string' || args.text.length > LIMITS.text) {
    return fail(ERR.args);
  }
  const text = args.text;
  const characters = text.length;
  let lines = 0;
  if (text.length === 0) {
    lines = 0;
  } else {
    // Count number of newlines
    lines = text.split('\n').length;
  }
  // Count words as runs of non-space
  // Using /\S+/g to match non-whitespace runs
  const matches = text.match(/\S+/g);
  const words = matches ? matches.length : 0;
  return ok({ words, lines, characters });
}

const ok = (payload) => ({ content: [{ type: 'text', text: JSON.stringify(payload) }] });
const fail = (sentence) => ({ content: [{ type: 'text', text: sentence }], isError: true });

const HANDLERS = { count_words: countWords };

/** A plain server object, not tied to files or folders. */
export function createServer() {
  let initialized = false;
  const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
  const error = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  const handle = (m) => {
    if (!isPlain(m) || m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
      const id = isPlain(m) && (typeof m.id === 'string' || Number.isSafeInteger(m.id)) ? m.id : null;
      return error(id, -32600, 'Invalid request');
    }
    const isNote = !has(m, 'id');
    if (isNote) return null; // notifications and such: no reply
    const { id } = m;
    if (!(typeof id === 'string' || Number.isSafeInteger(id))) return error(null, -32600, 'Invalid request');
    const params = has(m, 'params') ? m.params : {};
    if (!isPlain(params)) return error(id, -32602, 'Invalid params');
    switch (m.method) {
      case 'initialize': {
        if (!PROTOCOLS.includes(params.protocolVersion))
          return error(id, -32602, 'Unsupported protocol version');
        initialized = true;
        return reply(id, {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        });
      }
      case 'ping':
        return reply(id, {});
      case 'tools/list':
        if (!initialized) return error(id, -32600, 'Not initialized');
        return reply(id, { tools: TOOLS });
      case 'tools/call': {
        if (!initialized) return error(id, -32600, 'Not initialized');
        const h = typeof params.name === 'string' && has(HANDLERS, params.name) ? HANDLERS[params.name] : null;
        if (!h) return error(id, -32602, 'Unknown tool');
        const args = has(params, 'arguments') ? params.arguments : {};
        if (!isPlain(args)) return reply(id, fail(ERR.args));
        try {
          return reply(id, h(null, args));
        } catch {
          return reply(id, fail(ERR.args));
        }
      }
      default:
        return error(id, -32601, 'Method not found');
    }
  };
  return { handle };
}

/**
 * Reads JSON-RPC requests from `input` and writes replies to `output`.
 * Drains input on error or session end.
 */
export function runStdio(server, input, output) {
  return new Promise((resolve) => {
    let buf = '';
    let closed = false;
    const finish = (why) => { if (!closed) { closed = true; resolve(why); } };
    const line = (text) => {
      if (text.trim() === '') return;
      let m;
      try { m = JSON.parse(text); } catch {
        output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
        return;
      }
      const r = server.handle(m);
      if (r !== null) output.write(`${JSON.stringify(r)}\n`);
    };
    input.setEncoding('utf8');
    input.on('data', (chunk) => {
      if (closed) return;
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const t = buf.slice(0, i); buf = buf.slice(i + 1); line(t); }
      if (buf.length > LIMITS.inputLine) {
        output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message too large' } })}\n`);
        buf = '';
        input.destroy?.();
        finish('too_large');
      }
    });
    input.on('end', () => { if (!closed && buf !== '') line(buf); finish('end'); });
    input.on('error', () => finish('end'));
  });
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length !== 0) {
    process.stderr.write('word-count: usage: server.mjs (no arguments allowed); refusing to start\n');
    process.exit(2);
  }
  const server = createServer();
  if ((await runStdio(server, process.stdin, process.stdout)) === 'too_large') process.exitCode = 1;
}

const self = decodeURIComponent(new URL(import.meta.url).pathname);
if (process.argv[1] === self) main();
