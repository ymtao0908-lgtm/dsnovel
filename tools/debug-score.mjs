import fs from 'node:fs';
import { analyze } from '../lib/core/analyze.mjs';
for (const f of process.argv.slice(2)) {
  const t = fs.readFileSync(f, 'utf8');
  const r = analyze(t);
  const b = r.counts.breaks;
  const fmt = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, +Number(v).toFixed(2)]));
  console.log('===', f);
  console.log('   score', r.score, r.level, 'conf', r.counts.confidence, 'lx', r.counts.lexiconHits, 'st', r.counts.structureHits);
  console.log('   density', JSON.stringify(fmt(b)));
  console.log('   penalty', JSON.stringify(fmt(r.counts.penalty)));
  console.log('   top:', r.spans.slice(0, 4).map((s) => s.text.slice(0, 14) + '<' + [...new Set(s.reasons.map((x) => x.rule))].join(',') + '>').join(' '));
}
