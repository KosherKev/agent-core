import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { tempHome } from './gateway-helpers.js';
import { FAKE_TOKEN } from './knowledge-helpers.js';
import { main } from '../src/recall-cli.js';

const j = (o) => `${JSON.stringify(o)}\n`;
function world() {
  const t = tempHome();
  const runs = t.config.runs_dir;
  writeFileSync(join(runs, 'kb1.reviews.jsonl'), j({ ts: '2026-12-01T10:00:00.000Z', run_id: 'kb1', verdict: 'block', reasons: ['zebrafinch marker line one'] }) + j({ ts: '2026-12-02T10:00:00.000Z', run_id: 'kb1', verdict: 'approve', reasons: [`zebrafinch marker line two token=${FAKE_TOKEN}`] }));
  const run = async (argv, { uid } = {}) => {
    const out = []; const err = [];
    const code = await main(argv, { env: { AGENT_HOME: t.home }, io: { out: (l) => out.push(l), err: (l) => err.push(l) }, deps: { getuid: () => uid ?? t.config.identities.gateway_uid, ping: async () => null } });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  return { t, runs, run, hideFile: join(t.config.home, 'knowledge.hide') };
}

test('K0b: a non-gateway uid is refused for search, ref and hide', async () => {
  const w = world();
  const other = w.t.config.identities.gateway_uid + 1;
  for (const argv of [['search', 'zebrafinch'], ['ref', 'review:kb1#1'], ['hide', 'review:kb1#1', '--reason', 'x']]) {
    const r = await w.run(argv, { uid: other });
    assert.equal(r.code, 1, argv[0]);
    assert.match(r.err, /only the gateway user/);
    assert.equal(r.out, '');
  }
  assert.equal(existsSync(w.hideFile), false);
});

test('K0b: search prints one tab-separated line per result with its ref and no raw secret; no results and truncation lines', async () => {
  const w = world();
  const r = await w.run(['search', 'zebrafinch', '--run', 'kb1']);
  assert.equal(r.code, 0);
  const lines = r.out.split('\n');
  assert.equal(lines.length, 2);
  for (const l of lines) { const f = l.split('\t'); assert.equal(f.length, 5); assert.match(f[0], /^review:kb1#[12]$/); assert.equal(f[1], 'FACT'); assert.equal(f[2], 'review'); }
  assert.equal(r.out.includes(FAKE_TOKEN), false);
  assert.equal((await w.run(['search', 'zzzznomatchzzzz'])).out, 'no results');
  const t = await w.run(['search', 'zebrafinch', '--run', 'kb1', '--limit', '1']);
  assert.equal(t.out.split('\n').pop(), 'more results exist; raise --limit');
});

test('K0b: search usage errors exit 64: missing query, unknown flag, bad --limit (0, -1, abc), and library refusals', async () => {
  const w = world();
  for (const argv of [['search'], ['search', 'a', '--bogus', 'x'], ['search', 'a', '--limit', '0'], ['search', 'a', '--limit', '-1'], ['search', 'a', '--limit', 'abc'], ['search', 'a', '--limit'], ['search', 'a', 'b'], ['search', 'a', '--since', 'not-a-date'], ['search', 'a', '--kind', 'nope'], ['search', '--limit', '3']]) {
    const r = await w.run(argv);
    assert.equal(r.code, 64, argv.join(' '));
    assert.equal(r.out, '');
  }
  assert.match((await w.run(['search', 'a', '--since', 'not-a-date'])).err, /bad_since/);
  assert.match((await w.run(['search', 'a', '--kind', 'nope'])).err, /bad_kind/);
});

test('K0b: ref prints the scrubbed line: [REDACTED] and never the planted token; failures exit 1, a malformed ref exits 64', async () => {
  const w = world();
  const r = await w.run(['ref', 'review:kb1#2']);
  assert.equal(r.code, 0);
  assert.match(r.out, /\[REDACTED\]/);
  assert.equal(r.out.includes(FAKE_TOKEN), false);
  assert.match(r.out, /zebrafinch marker line two/);
  const miss = await w.run(['ref', 'review:kb1#9']);
  assert.equal(miss.code, 1); assert.match(miss.err, /no_such_line/);
  assert.equal((await w.run(['ref', 'review:../x#1'])).code, 64);
  assert.equal((await w.run(['ref'])).code, 64);
  assert.equal((await w.run(['ref', 'review:kb1#1', 'extra'])).code, 64);
});

test('K0b: hide refuses an unresolvable ref and writes nothing; a hide then hides the result in the next search; the source is unchanged', async () => {
  const w = world();
  const bad = await w.run(['hide', 'review:kb1#9', '--reason', 'gone']);
  assert.equal(bad.code, 1);
  assert.equal(existsSync(w.hideFile), false);
  assert.equal((await w.run(['hide', 'review:kb1#1'])).code, 64);
  assert.equal((await w.run(['hide', 'review:kb1#1', '--reason', '   '])).code, 1);
  assert.equal(existsSync(w.hideFile), false);
  const src = join(w.runs, 'kb1.reviews.jsonl'); const before = readFileSync(src);
  const ok = await w.run(['hide', 'review:kb1#1', '--reason', 'noise']);
  assert.equal(ok.code, 0); assert.equal(ok.out, 'hidden review:kb1#1');
  assert.equal(statSync(w.hideFile).mode & 0o777, 0o600);
  const rec = JSON.parse(readFileSync(w.hideFile, 'utf8').trim());
  assert.equal(rec.by, 'operator'); assert.equal('line_sha' in rec, false);
  const after = await w.run(['search', 'zebrafinch', '--run', 'kb1']);
  assert.deepEqual(after.out.split('\n').map((l) => l.split('\t')[0]), ['review:kb1#2']);
  assert.equal(readFileSync(src).equals(before), true);
});

test('K0b: hide on a DOC ref stores line_sha, the first 12 hex of the SHA-256 of the resolved line', async () => {
  const w = world();
  const ref = 'doc:docs/knowledge.md@install:3';
  const line = (await w.run(['ref', ref]));
  assert.equal(line.code, 0);
  const raw = readFileSync(new URL('../docs/knowledge.md', import.meta.url), 'utf8').split('\n')[2];
  const ok = await w.run(['hide', ref, '--reason', 'test']);
  assert.equal(ok.code, 0);
  const rec = JSON.parse(readFileSync(w.hideFile, 'utf8').trim());
  assert.equal(rec.line_sha, createHash('sha256').update(raw).digest('hex').slice(0, 12));
  assert.match(rec.line_sha, /^[0-9a-f]{12}$/);
});

test('K0b: an unknown or missing subcommand exits 64 with usage on stderr; --help exits 0 on stdout', async () => {
  const w = world();
  for (const argv of [[], ['bogus'], ['recall'], ['recall:ref', 'x']]) { const r = await w.run(argv); assert.equal(r.code, 64, argv.join(' ')); assert.match(r.err, /usage: agent-recall/); assert.equal(r.out, ''); }
  const h = await w.run(['--help']);
  assert.equal(h.code, 0); assert.match(h.out, /usage: agent-recall/); assert.equal(h.err, '');
});

test('K0b: bin/agent-recall exists, is executable and runs --help with exit 0', () => {
  const file = new URL('../bin/agent-recall', import.meta.url);
  assert.ok(statSync(file).mode & 0o111, 'executable');
  const r = spawnSync(process.execPath, [fileURLToPath(file), '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0); assert.match(r.stdout, /usage: agent-recall/);
});
