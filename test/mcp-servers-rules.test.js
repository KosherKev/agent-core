import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, lstatSync, mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// The host rules for every MCP server folder (N5, specs/extension-requests-spec.md X6). An agent may write a new folder under mcp-servers/
// (tier high, so only a human merges it); this check runs in CI before Kevin reads a line. It is lexical: the server's systemd sandbox
// (no network, read-only code, one uid) is what enforces the rules at run time. Locked.
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
export const ALLOWED_IMPORTS = Object.freeze(['node:fs', 'node:path', 'node:readline', 'node:crypto', 'node:url', 'node:process']);
const CODE = new Set(['.mjs', '.js', '.cjs']);
const FILES = new Set(['.mjs', '.js', '.cjs', '.json', '.md']);
const BANNED = [
  [/\bchild_process\b/, 'child_process'], [/\bworker_threads\b/, 'worker_threads'], [/\beval\s*\(/, 'eval('], [/\bnew\s+Function\b/, 'new Function'],
  [/\bFunction\s*\(/, 'Function('], [/\bprocess\s*\.\s*(binding|dlopen|_linkedBinding)\b/, 'process internals'], [/\bWebAssembly\b/, 'WebAssembly'],
  [/\brequire\s*\(/, 'require('], [/\bimport\s*\(/, 'dynamic import('], [/\bmodule\s*\.\s*createRequire\b|\bcreateRequire\b/, 'createRequire'],
  [/\bfetch\s*\(/, 'fetch('], [/\bWebSocket\b/, 'WebSocket'], [/\bnode:(net|http|https|http2|dgram|tls|dns|vm|cluster|inspector|repl)\b/, 'a network or code module'],
];
const SPEC = /\b(?:import|export)\b[^'"`;]*?\bfrom\s*(['"])([^'"]+)\1|\bimport\s*(['"])([^'"]+)\3/g;
const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'preprepare', 'postprepare'];

/** The problems in one server folder, as strings; an empty list means it follows the rules. */
export function checkServerFolder(dir) {
  const bad = [];
  const walk = (d, rel) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n); const r = rel ? `${rel}/${n}` : n; const st = lstatSync(p);
      if (st.isSymbolicLink()) { bad.push(`${r}: a symbolic link`); continue; }
      if (st.isDirectory()) { if (n === 'node_modules') bad.push(`${r}: node_modules (no dependencies)`); else walk(p, r); continue; }
      if (!st.isFile()) { bad.push(`${r}: not a regular file`); continue; }
      if (!FILES.has(extname(n))) { bad.push(`${r}: only .mjs, .js, .cjs, .json and .md files`); continue; }
      if (CODE.has(extname(n))) checkCode(readFileSync(p, 'utf8'), r, bad);
    }
  };
  walk(dir, '');
  const pkgFile = join(dir, 'package.json');
  let pkg = null;
  try { pkg = JSON.parse(readFileSync(pkgFile, 'utf8')); } catch { bad.push('package.json: missing or not valid JSON'); }
  if (pkg) {
    for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) {
      if (pkg[k] !== undefined && !(typeof pkg[k] === 'object' && pkg[k] !== null && Object.keys(pkg[k]).length === 0)) bad.push(`package.json: ${k} (no dependencies)`);
    }
    for (const h of INSTALL_HOOKS) if (pkg.scripts && pkg.scripts[h] !== undefined) bad.push(`package.json: an install script (${h})`);
  }
  let lock = null;
  try { lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')); } catch (e) { if (e.code !== 'ENOENT') bad.push('package-lock.json: not valid JSON'); }
  if (lock && lock.packages && Object.keys(lock.packages).some((k) => k !== '')) bad.push('package-lock.json: lists packages (no dependencies)');
  return bad;
}

function checkCode(src, rel, bad) {
  for (const [re, what] of BANNED) if (re.test(src)) bad.push(`${rel}: ${what}`);
  for (const m of src.matchAll(SPEC)) {
    const spec = m[2] ?? m[4];
    if (spec.startsWith('./')) { if (spec.includes('..')) bad.push(`${rel}: import ${spec} leaves the folder`); continue; }
    if (!ALLOWED_IMPORTS.includes(spec)) bad.push(`${rel}: import ${spec} (allowed: ${ALLOWED_IMPORTS.join(', ')}, and ./ files)`);
  }
}

test('every folder under mcp-servers/ follows the host rules', () => {
  const root = join(repo, 'mcp-servers');
  const dirs = readdirSync(root).filter((n) => lstatSync(join(root, n)).isDirectory());
  assert.ok(dirs.includes('docs-search'));
  for (const n of readdirSync(root)) assert.ok(lstatSync(join(root, n)).isDirectory(), `mcp-servers/${n}: only server folders at the top`);
  for (const d of dirs) assert.deepEqual(checkServerFolder(join(root, d)), [], `mcp-servers/${d}`);
});

test('the rules catch each kind of break (fixtures)', () => {
  const base = mkdtempSync(join(tmpdir(), 'mcprules-'));
  let n = 0;
  const folder = (files) => {
    const d = join(base, `s${++n}`); mkdirSync(d);
    const all = { 'package.json': '{"name":"x","type":"module"}', ...files };
    for (const [f, t] of Object.entries(all)) { mkdirSync(dirname(join(d, f)), { recursive: true }); writeFileSync(join(d, f), t); }
    return d;
  };
  const good = "import { readFileSync } from 'node:fs';\nimport { join } from 'node:path';\nimport { helper } from './lib/helper.mjs';\nexport const x = 1;\n";
  assert.deepEqual(checkServerFolder(folder({ 'server.mjs': good, 'lib/helper.mjs': 'export const helper = 2;\n' })), []);
  const cases = [
    [{ 'server.mjs': "import { spawn } from 'node:child_process';\n" }, /child_process/],
    [{ 'server.mjs': "import cp from 'child_process';\n" }, /child_process/],
    [{ 'server.mjs': "import https from 'node:https';\n" }, /network or code module|import node:https/],
    [{ 'server.mjs': "import x from 'left-pad';\n" }, /import left-pad/],
    [{ 'server.mjs': "import x from '../other/x.mjs';\n" }, /import \.\.\/other\/x\.mjs/],
    [{ 'server.mjs': "const m = await import('node:fs');\n" }, /dynamic import/],
    [{ 'server.cjs': "const fs = require('fs');\n" }, /require\(/],
    [{ 'server.mjs': "eval('1');\n" }, /eval\(/],
    [{ 'server.mjs': "const f = new Function('return 1');\n" }, /new Function/],
    [{ 'server.mjs': "await fetch('https://x');\n" }, /fetch\(/],
    [{ 'server.mjs': "export { a } from 'node:vm';\n" }, /network or code module|import node:vm/],
    [{ 'server.mjs': good, 'package.json': '{"name":"x","dependencies":{"a":"1"}}' }, /dependencies/],
    [{ 'server.mjs': good, 'package.json': '{"name":"x","scripts":{"postinstall":"x"}}' }, /install script/],
    [{ 'server.mjs': good, 'package-lock.json': '{"packages":{"":{},"node_modules/a":{}}}' }, /lists packages/],
    [{ 'server.mjs': good, 'run.sh': 'echo hi' }, /only \.mjs/],
    [{ 'server.mjs': good, 'node_modules/a/index.js': '' }, /node_modules/],
  ];
  for (const [files, re] of cases) { const bad = checkServerFolder(folder(files)); assert.ok(bad.some((b) => re.test(b)), `${JSON.stringify(Object.keys(files))}: ${bad.join('; ')}`); }
  const d = folder({ 'server.mjs': good }); symlinkSync('/etc/passwd', join(d, 'link.md'));
  assert.ok(checkServerFolder(d).some((b) => /symbolic link/.test(b)));
  assert.ok(checkServerFolder(folder({ 'server.mjs': good, 'package.json': 'nope' })).some((b) => /package\.json/.test(b)));
});
