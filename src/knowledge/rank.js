const words = (s) => String(s).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const code = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const tsMs = (t) => { const v = Date.parse(t); return Number.isFinite(v) ? v : 0; };

/** Records are { ref, ts, text }. Score: for each query term, the words of the line equal to it, or starting with it when the term has 3 or more characters. Zero scores are dropped. */
export function rank(records, query) {
  const terms = words(query);
  if (terms.length === 0) return [];
  const scored = [];
  for (const r of records) {
    const ws = words(r.text);
    let score = 0;
    for (const t of terms) for (const w of ws) if (w === t || (t.length >= 3 && w.startsWith(t))) score += 1;
    if (score > 0) scored.push({ ...r, score });
  }
  scored.sort((a, b) => b.score - a.score || tsMs(b.ts) - tsMs(a.ts) || code(a.ref, b.ref));
  return scored;
}
