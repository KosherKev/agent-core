import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// a made-up token of the shape the scrub catches, built at run time so no secret-shaped literal sits in the source
export const FAKE_TOKEN = `sk-${'Zq9xK2'.repeat(5)}`;

export function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-'));
  const home = join(root, 'home'); const runsDir = join(home, 'runs'); const repoRoot = join(root, 'repo');
  mkdirSync(runsDir, { recursive: true }); mkdirSync(join(repoRoot, 'docs', 'adr'), { recursive: true });
  const j = (o) => `${JSON.stringify(o)}\n`;
  writeFileSync(join(runsDir, 'r1.reviews.jsonl'), j({ ts: '2026-12-01T10:00:00.000Z', run_id: 'r1', verdict: 'block', reasons: ['diff touches the lockfile'] }) + j({ ts: '2026-12-02T10:00:00.000Z', run_id: 'r1', verdict: 'approve', reasons: ['matches the spec'] }));
  writeFileSync(join(runsDir, 'r1.merges.jsonl'), j({ ts: '2026-12-02T11:00:00.000Z', kind: 'requestMerge', run_id: 'r1', eligible: true }) + j({ ts: '2026-12-02T11:05:00.000Z', kind: 'merge_attempt', run_id: 'r1', pr: 7 }));
  writeFileSync(join(runsDir, 'r2_x.pushes.jsonl'), j({ ts: '2026-11-30T09:00:00.000Z', run_id: 'r2:x', repo: 'acme/widgets', note: 'pushed the lockfile change' }));
  writeFileSync(join(runsDir, 'r1.spend.jsonl'), j({ ts: '2026-12-02T09:00:00.000Z', event: 'reserve', model: 'prov|m' }));
  writeFileSync(join(runsDir, 'r1.jsonl'), j({ at: '2026-12-02T08:00:00.000Z', type: 'run_start' }));
  writeFileSync(join(runsDir, 'overseer-spend.jsonl'), j({ ts: '2026-12-02T12:00:00.000Z', event: 'settle', amount: 5 }));
  writeFileSync(join(repoRoot, 'LOG.md'), '# LOG\n\n## Entry\n- lockfile policy notes\n');
  writeFileSync(join(repoRoot, 'docs', 'a.md'), '# A\nthe lockfile is generated\n');
  writeFileSync(join(repoRoot, 'docs', 'adr', '0001.md'), '# ADR\nDecision about review limits\n');
  return { root, home, runsDir, repoRoot };
}
