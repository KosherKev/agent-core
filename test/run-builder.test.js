import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, symlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeToolbox, ScopeError, runBuilder, parseReply } from '../src/run/builder.js';
import { makeRunConfig } from '../src/run/config.js';
import { ConfineError } from '../src/builder-confine.js';

const TARGET = 'docs/agent-scratch/mine.txt';
function tree() {
  const dir = mkdtempSync(join(tmpdir(), 'bt-'));
  mkdirSync(join(dir, 'docs', 'agent-scratch'), { recursive: true });
  writeFileSync(join(dir, 'README.md'), 'readme\n');
  writeFileSync(join(dir, 'docs', 'agent-scratch', 'other.txt'), 'other task output\n');
  writeFileSync(join(dir, 'docs', 'guide.md'), 'guide\n');
  mkdirSync(join(dir, '.git')); writeFileSync(join(dir, '.git', 'config'), 'x');
  return dir;
}
const files = (dir) => readdirSync(dir, { recursive: true }).map(String).sort();

test('T15 reading another task scratch file is refused; README.md and the own file read; the folder lists only the own file', () => {
  const dir = tree();
  writeFileSync(join(dir, TARGET), 'mine\n');
  const tb = makeToolbox({ workdir: dir, target: TARGET });
  assert.throws(() => tb.read_file('docs/agent-scratch/other.txt'), ConfineError);
  assert.throws(() => tb.read_file('Docs/Agent-Scratch/other.txt'), ConfineError);
  assert.equal(tb.read_file('README.md'), 'readme\n');
  assert.equal(tb.read_file(TARGET), 'mine\n');
  assert.equal(tb.list_dir('docs/agent-scratch'), 'mine.txt');
  assert.ok(tb.list_dir('docs').includes('agent-scratch/'));
  assert.ok(!tb.list_dir('.').includes('.git'));
  assert.throws(() => tb.read_file('.git/config'), ConfineError);
  assert.throws(() => tb.read_file('../outside.txt'), ConfineError);
});

test('T18 write_file reaches only the scoped file; every other spelling is refused and creates nothing', () => {
  const dir = tree();
  const before = files(dir);
  const tb = makeToolbox({ workdir: dir, target: TARGET });
  for (const p of ['README.md', 'docs/guide.md', 'docs/agent-scratch/other.txt', 'docs/agent-scratch/new.txt', 'docs/agent-scratch/mine.txt/x', 'docs/newfile.md', '../escape.txt', 'docs/../README.md', 'DOCS/AGENT-SCRATCH/mine.txt', 'Docs/agent-scratch/mine.txt', 'docs/agent-scratch/MINE.txt', '/abs/path.txt', '.git/hooks/pre-commit']) {
    assert.throws(() => tb.write_file(p, 'x'), (e) => e instanceof ScopeError || e instanceof ConfineError, p);
  }
  assert.deepEqual(files(dir), before, 'no file was created');
  assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), 'readme\n');
  symlinkSync(join(dir, 'README.md'), join(dir, 'docs', 'agent-scratch', 'link.txt'));
  assert.throws(() => tb.write_file('docs/agent-scratch/link.txt', 'x'), (e) => e instanceof ScopeError || e instanceof ConfineError);
  assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), 'readme\n');
  assert.match(tb.write_file(TARGET, 'hello\n'), /wrote docs\/agent-scratch\/mine.txt/);
  assert.equal(readFileSync(join(dir, TARGET), 'utf8'), 'hello\n');
  assert.throws(() => tb.write_file(TARGET, 'x'.repeat(200001)));
});

test('a write outside the scope ends the build with status scope', async () => {
  const dir = tree();
  const task = { target: TARGET, goal: 'g', grant: { budget: { max_tool_calls: 10 } } };
  const model = async () => ({ ok: true, message: { content: JSON.stringify({ tool: 'write_file', path: 'README.md', content: 'x' }) }, finish_reason: 'stop' });
  const r = await runBuilder({ workdir: dir, task, config: makeRunConfig(), model });
  assert.equal(r.status, 'scope');
  assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), 'readme\n');
});

test('stop rules: tool call limit, truncation, step limit, finishing without a write, refusal', async () => {
  const dir = tree();
  const mk = (n) => ({ target: TARGET, goal: 'g', grant: { budget: { max_tool_calls: n } } });
  const read = async () => ({ ok: true, message: { content: JSON.stringify({ tool: 'read_file', path: 'README.md' }) }, finish_reason: 'stop' });
  const lim = await runBuilder({ workdir: dir, task: mk(2), config: makeRunConfig(), model: read });
  assert.equal(lim.status, 'grant_limit'); assert.equal(lim.tool_calls, 2);
  const cut = async () => ({ ok: true, message: { content: '{"tool"' }, finish_reason: 'length' });
  assert.equal((await runBuilder({ workdir: dir, task: mk(5), config: makeRunConfig(), model: cut })).detail, 'truncated_twice');
  const steps = await runBuilder({ workdir: dir, task: mk(100), config: makeRunConfig({ max_steps: 3 }), model: read });
  assert.equal(steps.detail, 'max_steps');
  const early = async () => ({ ok: true, message: { content: 'all done' }, finish_reason: 'stop' });
  assert.equal((await runBuilder({ workdir: dir, task: mk(5), config: makeRunConfig(), model: early })).status, 'failed');
  const ref = async () => ({ ok: true, message: { content: null, refusal: 'no' }, finish_reason: 'stop' });
  assert.equal((await runBuilder({ workdir: dir, task: mk(5), config: makeRunConfig(), model: ref })).detail, 'model_refused');
});

test('parseReply: plain text is a final answer, JSON is a tool call, fenced JSON works, other braces are malformed', () => {
  assert.deepEqual(parseReply('Wrote the file.'), { final: 'Wrote the file.' });
  assert.equal(parseReply('{"tool":"read_file","path":"a"}').call.name, 'read_file');
  assert.equal(parseReply('```json\n{"tool":"list_dir","path":"."}\n```').call.name, 'list_dir');
  for (const bad of ['', '   ', '{', '{"tool":"rm","path":"a"}', '{"tool":"read_file"}', '{"tool":"write_file","path":"a"}', null]) assert.ok(parseReply(bad).malformed, String(bad));
});
