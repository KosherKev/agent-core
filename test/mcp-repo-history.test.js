import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createServer } from '../mcp-servers/repo-history/server.mjs';

// Helper to write a history.txt file
function writeHistory(dir, lines) {
  const file = path.join(dir, 'history.txt');
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  return file;
}

// Create a simple client handler for the server's runStdio
// It sends requests line by line and collects responses line by line
class JsonRpcClient {
  constructor(server) {
    this._responses = [];
    this._server = server;
    this._requests = [];
    this._nextId = 1;
  }

  async _write(chunk) {
    // chunk is a string
    const buf = Buffer.from(chunk, 'utf8');
    // split by newlines
    const lines = chunk.split('\n').filter(l => l.length > 0);
    for (const line of lines) {
      await this._server(Buffer.from(line + '\n', 'utf8'), async output => {
        const outStr = output.toString('utf8');
        this._responses.push(outStr.trim());
      });
    }
  }

  async call(method, params) {
    const id = this._nextId++;
    const req = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

    // call server
    let result = null;
    let error = null;

    await this._server(Buffer.from(req, 'utf8'), async output => {
      // parse output
      const text = output.toString('utf8').trim();
      const res = JSON.parse(text);
      if (res.id === id) {
        if ('error' in res) {
          error = res.error;
        } else {
          result = res.result;
        }
      }
    });

    if (error) {
      const e = new Error(error.message);
      e.code = error.code;
      throw e;
    }

    return result;
  }
}

// Create server function that bridges the runStdio interface
// runStdio(read: async iterable<Buffer>, write: async func(Buffer))
// We simulate single request single response for simplicity
function createSyncServerHandler(runStdio) {
  // The server expects async iterable input and async write function
  // We'll wrap and provide an async iterator over a single Buffer
  return async function serverHandler(inputBuf, writeFn) {
    // Create async iterable
    async function* arg() {
      yield inputBuf;
    }
    await runStdio(arg(), writeFn);
  };
}

// Compose a small test history text
const sampleHistoryLines = [
  'commit 0000000000000000000000000000000000000001 2023-01-01 First commit',
  'A\tsrc/index.js',
  'commit 1111111111111111111111111111111111111111 2023-01-02 Add feature',
  'M\tsrc/feature.js',
  'commit 2222222222222222222222222222222222222222 2023-01-03 Fix bug',
  'D\tsrc/feature.js',
  'commit 3333333333333333333333333333333333333333 2023-01-04 Another commit',
  'A\tsrc/other.js'
];

test('repo-history basic recent_commits', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-')) + path.sep;
  fs.mkdirSync(tmp, { recursive: true });
  writeHistory(tmp, sampleHistoryLines);
  const server = createServer(tmp);
  const handler = createSyncServerHandler(server.runStdio);
  const client = new JsonRpcClient(handler);

  // tools/list
  const tools = await client.call('tools/list');
  assert.deepEqual(tools, ['recent_commits', 'commit_files']);

  // recent_commits no filter
  const recent = await client.call('tools/call', { name: 'recent_commits' });
  assert.ok(recent.commits.length > 0);
  assert.strictEqual(recent.total_matches, 4);
  assert.strictEqual(recent.truncated, false);

  // recent_commits with path_prefix that matches 1 commit
  const filtered = await client.call('tools/call', {
    name: 'recent_commits',
    params: { path_prefix: 'src/feature.js' }
  });
  assert.strictEqual(filtered.total_matches, 2); // commit 1111 and 2222

  // recent_commits with words filter (case insensitive)
  const wordFiltered = await client.call('tools/call', {
    name: 'recent_commits',
    params: { words: ['commit'] }
  });
  assert.strictEqual(wordFiltered.total_matches, 1);
  assert.ok(wordFiltered.commits[0].subject.toLowerCase().includes('commit'));

  // recent_commits with max_results limits
  const maxRes = await client.call('tools/call', {
    name: 'recent_commits',
    params: { max_results: 2 }
  });
  assert.strictEqual(maxRes.commits.length, 2);

  // commit_files by full sha
  const commit1 = await client.call('tools/call', {
    name: 'commit_files',
    params: { sha: '0000000000000000000000000000000000000001' }
  });
  assert.strictEqual(commit1.sha, '0000000000000000000000000000000000000001');
  assert.strictEqual(commit1.files.length, 1);
  assert.strictEqual(commit1.files[0].path, 'src/index.js');

  // commit_files by 7-char short sha
  const commitShort = await client.call('tools/call', {
    name: 'commit_files',
    params: { sha: '1111111' }
  });
  assert.strictEqual(commitShort.sha, '1111111111111111111111111111111111111111');

  // commit_files unknown sha
  await assert.rejects(async () => {
    await client.call('tools/call', { name: 'commit_files', params: { sha: 'deadbeef' } });
  }, /commit not found/);

  // Oversize file test: create a too-large history.txt
  const lines = ['commit ' + 'f'.repeat(40) + ' 2023-01-01 Big Commit'];
  // Add a million lines
  for (let i = 0; i < 600000; i++) {
    lines.push('A\tsomefile.txt');
  }
  writeHistory(tmp, lines);

  // The recent_commits call should fail due to file too large
  const bigServer = createServer(tmp);
  const bigHandler = createSyncServerHandler(bigServer.runStdio);
  const bigClient = new JsonRpcClient(bigHandler);

  await assert.rejects(async () => {
    await bigClient.call('tools/call', { name: 'recent_commits' });
  }, /file too large/);

  // Clean up
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {}
});
