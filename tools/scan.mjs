import fs from 'node:fs';
import { analyze } from '../lib/core/analyze.mjs';
const files = process.argv.slice(2);
for (const f of files) {
  const t = fs.readFileSync(f, 'utf8');
  const r = analyze(t);
  const b = r.counts.breaks;
  const fmt = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, +v.toFixed(1)]));
  console.log('===', f, '| score', r.score, r.level, '| words', r.stats.words, '| spans', r.spans.length,
    '| cv', r.stats.sentenceCv, '| unifPara', r.stats.uniformParagraphRatio, '| dlg', r.stats.dialogueRatio);
  console.log('    breakdown', JSON.stringify(fmt(b)));
  console.log('    top:', r.spans.slice(0, 6).map((s) => JSON.stringify(s.text) + '<' + [...new Set(s.reasons.map((x) => x.rule))].join(',') + '>').join(' '));
  if (process.env.DSNOVEL_VERBOSE) console.log('    suggestions', r.suggestions);
}
