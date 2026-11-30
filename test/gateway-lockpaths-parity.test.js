import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as guard from '../.github/scripts/locked-paths.mjs';
import * as copy from '../src/gateway/lockpaths.js';

// The gateway may not import .github/, so src/gateway/lockpaths.js is a COPY of the guard's matcher. This test (in test/, which may import the guard)
// runs both over the guard-hardening corpus plus extra cases and requires identical verdicts. If the guard changes, this fails until the copy follows.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const realLocked = guard.parseLocked(readFileSync(join(root, '.github', 'locked-paths.txt'), 'utf8'));
const corpusSrc = readFileSync(join(root, 'acceptance', 'guard-hardening.test.js'), 'utf8');
const arrayOf = (name) => { const m = new RegExp(`const ${name} = (\\[[\\s\\S]*?\\n\\]);`).exec(corpusSrc); assert.ok(m, `corpus ${name} found`); return Function(`return ${m[1]}`)(); };
const CORPUS = [...arrayOf('MUST_BE_LOCKED'), ...arrayOf('MUST_NOT_BE_LOCKED')];

const EXTRA = [
  // case
  'SRC/GATEWAY/x.js', 'Src/Gateway/a.js', 'Docs/A.md', 'DOCS/a.md', 'readme.md', 'README.MD',
  // NFC / NFD
  'src/gateway/caf\u00e9.js', 'src/gateway/cafe\u0301.js', 'docs/caf\u00e9.md', 'docs/cafe\u0301.md', 'config/\u00e9', 'config/e\u0301',
  // zero-width, bidi, soft hyphen, word joiner, BOM
  'src/\u200bgateway/x.js', 'src/gate\u200dway/x.js', 'src/\u202egateway/x.js', 'sr\u2060c/gateway/x.js', '\ufeffconfig/x', 'conf\u00adig/x', 'docs/a\u200b.md',
  // backslash
  'src\\gateway\\x.js', 'docs\\a.md', '.github\\workflows\\x.yml', 'docs/a\\b.md', '\\src/gateway/x.js',
  // ":" stream suffix
  'src/gateway:stream/x.js', 'config:$DATA', '.github::$INDEX_ALLOCATION', 'docs/a.md:evil', 'README.md:Zone.Identifier', 'src/x.js::$DATA',
  // trailing dots and spaces
  'src/gateway./x.js', 'src/gateway /x.js', 'src/gateway.. ./x.js', 'config./x', 'docs./a.md', 'docs/a.md.', 'docs/a.md ', 'README.md...',
  // dot segments and empties
  './src/gateway/x.js', 'src//gateway/x.js', 'src/./gateway/x.js', '', '.', '/', 'src/gateway/', '/src/gateway/x.js',
  // git-like names
  '.git', '.git/hooks/x', '.GIT/x', '.git./x', '.git /x', '.git~1/x', '.git~/x', 'GIT~1', 'git~12/x', 'a/.git/x', '.gitmodules', 'a/.GITMODULES', '.gitattributes', 'docs/.gitattributes',
  '.gitignore', '.gitkeep', '.gitx/y', 'my.git/x', 'git~/x', 'gitx~1/x', '.git~1x/y', '.github-notes.md', 'x/.github/y',
  // CODEOWNERS
  'CODEOWNERS', 'codeowners', 'docs/CODEOWNERS', 'a/b/CodeOwners', 'CODEOWNERS.md', 'CODEOWNERS/x', 'docs/CODEOWNERS ', 'docs/CODEOWNERS.', 'docs/CODEOWNERS:x',
  // ordinary
  'src/other.js', 'docs/new.md', 'LOG.md', 'README.md', 'test/x.test.js', 'package.json', 'scripts/x', 'config/risk-tiers.json', 'src/gateway', 'src/gatewayx/y',
];
const LISTS = {
  real: realLocked,
  custom: ['src/gateway/', 'config', 'docs/A.md', 'caf\u00e9/', '.github/', 'test/x.test.js', 'a b/', 'dot./', 'sp ace /'],
  weird: ['SRC/Gateway', 'conf\u200big/', 'docs\\a.md', 'readme.md', '', '   ', './src/', 'x:y/'],
  empty: [],
};
const show = (p) => JSON.stringify(p).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

test('lockpaths.js gives the same verdict as the guard for every corpus and extra path, against every lock list', () => {
  assert.ok(CORPUS.length >= 30);
  for (const [name, list] of Object.entries(LISTS)) {
    const g = guard.parseLocked(list.join('\n')); const c = copy.parseLocked(list.join('\n'));
    assert.deepEqual(c, g, `parseLocked differs for ${name}`);
    for (const p of [...CORPUS, ...EXTRA]) assert.equal(copy.isLocked(p, c), guard.isLocked(p, g), `${name}: ${show(p)}`);
  }
});

test('lockpaths.js folding helpers match the guard', () => {
  for (const s of [...CORPUS, ...EXTRA, 'ǅ', 'ſ', 'ß', '\u212a', 'İ', 'ı']) {
    assert.equal(copy.foldSegment(s), guard.foldSegment(s), show(s));
    assert.deepEqual(copy.foldPath(s), guard.foldPath(s), show(s));
    assert.equal(copy.isGitLikeSegment(s), guard.isGitLikeSegment(s), show(s));
  }
});

test('the parity cases are not vacuous: the corpus and extras contain both locked and unlocked verdicts, and each rule family changes a verdict', () => {
  const verdicts = new Set([...CORPUS, ...EXTRA].map((p) => guard.isLocked(p, realLocked)));
  assert.deepEqual([...verdicts].sort(), [false, true]);
  // one case per rule that, if the rule were removed from a copy, would flip a verdict
  const must = { case: 'SRC/GATEWAY/x.js', nfd: 'src/gateway/cafe\u0301.js', zero_width: 'src/\u200bgateway/x.js', backslash: 'src\\gateway\\x.js', stream: 'src/gateway:s/x.js', trailing_dot: 'src/gateway./x.js', trailing_space: 'src/gateway /x.js', git_like: 'a/.git~1/x', codeowners: 'docs/CODEOWNERS' };
  for (const [rule, p] of Object.entries(must)) assert.equal(guard.isLocked(p, ['src/gateway/', ...(rule === 'nfd' ? ['src/gateway/caf\u00e9.js'] : [])]), true, rule);
});

test('the gateway module imports nothing from .github/', () => {
  const src = readFileSync(join(root, 'src', 'gateway', 'lockpaths.js'), 'utf8');
  assert.ok(!/^\s*import\b/m.test(src) && !/from\s+['"][^'"]*\.github/.test(src));
});
