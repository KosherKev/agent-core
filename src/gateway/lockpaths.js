/**
 * Locked-path matching for the merge decision. This is a COPY of the matcher in .github/scripts/locked-paths.mjs
 * (parseLocked, foldSegment, foldPath, isGitLikeSegment, isLocked), because a src/gateway module may not import .github/.
 * test/gateway-lockpaths-parity.test.js runs both over the same cases and requires identical verdicts; keep them in step.
 * Over-matching is the safe direction: compare paths the way case-insensitive, normalisation-insensitive disks do.
 */

export function parseLocked(text) {
  return text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
}

// Zero-width, bidi and soft-hyphen characters that some filesystems ignore when comparing names.
const IGNORABLE = /[­​-‏‪-‮⁠-⁯﻿]/g;

/** One path segment, folded the way a case-insensitive, normalisation-insensitive filesystem compares it. */
export function foldSegment(s) {
  return s.normalize('NFD').replace(IGNORABLE, '').normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
}
// Trailing dots and spaces are dropped (Windows). A ":" starts an NTFS alternate data stream.
const fold = (seg) => foldSegment(seg.split(':')[0]).replace(/[. ]+$/, '');

/** A path as folded segments. A backslash separates segments, as it does on Windows. */
export function foldPath(p) {
  return p.split(/[\\/]/).filter((s) => s && s !== '.').map(fold);
}

/** `.git` and every spelling a filesystem could resolve to it, plus `.gitmodules` and `.gitattributes`. */
export function isGitLikeSegment(seg) {
  const f = fold(seg);
  return f === '.git' || f === '.gitmodules' || f === '.gitattributes' || /^\.git~\d*/.test(f) || /^git~\d+$/.test(f);
}

function underFolded(segs, entry) {
  const e = foldPath(entry);
  return e.length > 0 && e.length <= segs.length && e.every((s, i) => s === segs[i]);
}

/** Is this repo-relative path locked? (See the guard's isLocked: folded entries, any .git-like segment, any CODEOWNERS file.) */
export function isLocked(file, locked) {
  const segs = foldPath(file);
  if (segs.some(isGitLikeSegment)) return true;
  if (segs.length && segs[segs.length - 1] === 'codeowners') return true;
  return locked.some((p) => underFolded(segs, p));
}
