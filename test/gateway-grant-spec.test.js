import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { grantHash, canonicalize, createApprovedGrants } from '../src/gateway/grants.js';
import { main, EXIT } from '../src/gateway/cli.js';
import { tempHome, makeGrant } from './gateway-helpers.js';

const UID = process.getuid();
const NOW = Date.parse('2026-11-29T00:00:00Z');
const FUTURE = '2099-01-01T00:00:00Z';
const tmp = () => mkdtempSync(join(tmpdir(), 'gw-spec-'));
const sha = (b) => createHash('sha256').update(b).digest('hex');
function cli(t, argv, deps = {}) {
  const out = []; const err = [];
  return main(argv, { env: { AGENT_HOME: t.home }, io: { out: (l) => out.push(l), err: (l) => err.push(l) }, deps: { getuid: () => UID, now: () => NOW, isTTY: false, ...deps } }).then((code) => ({ code, out: out.join('\n'), err: err.join('\n') }));
}
const grantFile = (grant) => { const f = join(tmp(), 'grant.json'); writeFileSync(f, JSON.stringify(grant)); return f; };
const specFile = (content) => { const f = join(tmp(), 'TASK_SPEC.md'); writeFileSync(f, content); return f; };
const specPathOf = (t, grant) => join(t.config.grants_dir, `${grantHash(grant)}.spec.md`);

test('approve --spec writes <hash>.spec.md (0600) then the approval; the approval file is unchanged', async () => {
  const t = tempHome(); const grant = makeGrant({ expires_at: FUTURE }); const sf = specFile('Do the thing.\n');
  const r = await cli(t, ['grant', 'approve', grantFile(grant), '--spec', sf, '--yes']);
  assert.equal(r.code, EXIT.OK, r.err);
  assert.equal(statSync(specPathOf(t, grant)).mode & 0o777, 0o600);
  assert.equal(readFileSync(specPathOf(t, grant), 'utf8'), 'Do the thing.\n');
  assert.equal(readFileSync(join(t.config.grants_dir, `${grantHash(grant)}.json`), 'utf8'), canonicalize(grant));
  assert.equal(createApprovedGrants(t.config.grants_dir).check(grant).ok, true);
  assert.deepEqual(readdirSync(t.config.grants_dir).sort(), [`${grantHash(grant)}.json`, `${grantHash(grant)}.spec.md`]);
  assert.match(r.out, /14 bytes/); assert.ok(r.out.includes(sha('Do the thing.\n').slice(0, 16)));
});

test('approve without --spec writes no spec file and removes nothing', async () => {
  const t = tempHome(); const grant = makeGrant({ expires_at: FUTURE });
  assert.equal((await cli(t, ['grant', 'approve', grantFile(grant), '--spec', specFile('keep me'), '--yes'])).code, EXIT.OK);
  assert.equal((await cli(t, ['grant', 'approve', grantFile(grant), '--yes'])).code, EXIT.OK);
  assert.equal(readFileSync(specPathOf(t, grant), 'utf8'), 'keep me');
  const t2 = tempHome(); const g2 = makeGrant({ expires_at: FUTURE });
  assert.equal((await cli(t2, ['grant', 'approve', grantFile(g2), '--yes'])).code, EXIT.OK);
  assert.deepEqual(readdirSync(t2.config.grants_dir), [`${grantHash(g2)}.json`]);
});

test('a bad spec (over 20000 bytes, empty, NUL, invalid UTF-8, symlink, missing, directory) is refused and nothing is written', async () => {
  const link = join(tmp(), 'link.md'); const real = specFile('real'); symlinkSync(real, link);
  const cases = [specFile('x'.repeat(20001)), specFile(''), specFile(Buffer.from('a\0b')), specFile(Buffer.from([0xc3, 0x28])), link, join(tmp(), 'missing.md'), tmp()];
  for (const sf of cases) {
    const t = tempHome(); const grant = makeGrant({ expires_at: FUTURE });
    const r = await cli(t, ['grant', 'approve', grantFile(grant), '--spec', sf, '--yes']);
    assert.equal(r.code, EXIT.FAILED, sf); assert.match(r.err, /spec/);
    assert.deepEqual(readdirSync(t.config.grants_dir), [], sf);
  }
  const ok = tempHome(); assert.equal((await cli(ok, ['grant', 'approve', grantFile(makeGrant({ expires_at: FUTURE })), '--spec', specFile('x'.repeat(20000)), '--yes'])).code, EXIT.OK);
  const t = tempHome();
  assert.equal((await cli(t, ['grant', 'approve', grantFile(makeGrant()), '--spec'])).code, EXIT.USAGE);
});

test('terminal prompt shows the spec byte count and sha prefix; non-terminal without --yes refuses and writes nothing', async () => {
  const t = tempHome(); const grant = makeGrant({ expires_at: FUTURE }); const sf = specFile('héllo');
  const no = await cli(t, ['grant', 'approve', grantFile(grant), '--spec', sf]);
  assert.equal(no.code, EXIT.FAILED); assert.match(no.err, /--yes/); assert.deepEqual(readdirSync(t.config.grants_dir), []);
  const asked = []; let shown = '';
  const r = await cli(t, ['grant', 'approve', grantFile(grant), '--spec', sf, '--yes'], { isTTY: true, ask: async (q) => { asked.push(q); return 'n'; } });
  assert.equal(r.code, EXIT.FAILED); assert.equal(asked.length, 1); assert.deepEqual(readdirSync(t.config.grants_dir), []);
  shown = r.out; assert.ok(shown.includes('6 bytes') && shown.includes(sha(Buffer.from('héllo')).slice(0, 16)));
  const y = await cli(t, ['grant', 'approve', grantFile(grant), '--spec', sf, '--yes'], { isTTY: true, ask: async () => 'y' });
  assert.equal(y.code, EXIT.OK); assert.equal(readdirSync(t.config.grants_dir).length, 2);
});

test('replacing the spec of an approved grant shows old and new prefixes, asks, and needs --yes without a terminal', async () => {
  const t = tempHome(); const grant = makeGrant({ expires_at: FUTURE }); const gf = grantFile(grant);
  await cli(t, ['grant', 'approve', gf, '--spec', specFile('old text'), '--yes']);
  const nf = specFile('new text!');
  const no = await cli(t, ['grant', 'approve', gf, '--spec', nf]);
  assert.equal(no.code, EXIT.FAILED); assert.equal(readFileSync(specPathOf(t, grant), 'utf8'), 'old text');
  const asked = [];
  const nope = await cli(t, ['grant', 'approve', gf, '--spec', nf, '--yes'], { isTTY: true, ask: async (q) => { asked.push(q); return 'n'; } });
  assert.equal(nope.code, EXIT.FAILED); assert.equal(asked.length, 1); assert.equal(readFileSync(specPathOf(t, grant), 'utf8'), 'old text');
  assert.ok(nope.out.includes(sha('old text').slice(0, 16)) && nope.out.includes(sha('new text!').slice(0, 16)));
  const yes = await cli(t, ['grant', 'approve', gf, '--spec', nf, '--yes']);
  assert.equal(yes.code, EXIT.OK, yes.err); assert.equal(readFileSync(specPathOf(t, grant), 'utf8'), 'new text!');
  assert.equal(statSync(specPathOf(t, grant)).mode & 0o777, 0o600);
  assert.equal(createApprovedGrants(t.config.grants_dir).check(grant).ok, true);
  const same = await cli(t, ['grant', 'approve', gf, '--spec', nf, '--yes']);
  assert.match(same.out, /already approved/);
});

test('grant list shows spec <sha16> <bytes>, no spec, and orphan spec; revoke removes both files', async () => {
  const t = tempHome(); const a = makeGrant({ task_id: 'with-spec', expires_at: FUTURE }); const b = makeGrant({ task_id: 'no-spec', expires_at: FUTURE });
  await cli(t, ['grant', 'approve', grantFile(a), '--spec', specFile('abc'), '--yes']); await cli(t, ['grant', 'approve', grantFile(b), '--yes']);
  const orphan = 'c'.repeat(64); writeFileSync(join(t.config.grants_dir, `${orphan}.spec.md`), 'zzz', { mode: 0o600 });
  const out = (await cli(t, ['grant', 'list'])).out.split('\n');
  assert.ok(out.some((l) => l.includes('with-spec') && l.includes(`spec ${sha('abc').slice(0, 16)} 3`)), out.join('|'));
  assert.ok(out.some((l) => l.includes('no-spec') && l.endsWith('no spec')));
  assert.ok(out.some((l) => l.startsWith(orphan.slice(0, 12)) && l.includes('orphan spec')));
  const rv = await cli(t, ['grant', 'revoke', grantHash(a)]);
  assert.equal(rv.code, EXIT.OK); assert.deepEqual(readdirSync(t.config.grants_dir).filter((n) => n.startsWith(grantHash(a))), []);
  assert.equal(existsSync(join(t.config.grants_dir, `${orphan}.spec.md`)), true, 'an orphan is only shown, never touched');
  assert.equal((await cli(t, ['grant', 'revoke', grantHash(b)])).code, EXIT.OK);
});
