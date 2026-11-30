// 校准表：把 test/samples 与 out 下的样例全部跑一遍 analyze()，按分数降序打印。
//
// 用法：
//   node tools/calib.mjs            # 只跑 test/samples（干净样例集）
//   node tools/calib.mjs --all      # 连 out/ 下的临时产物一起跑
//   node tools/calib.mjs --json     # 机器可读
//
// 目标校验只针对 test/samples 里的三类命名：
//   CONTROL-*.txt / *natural*.txt  → 自然对照，score 必须 <= 25
//   slop-*.txt                     → AI 味阳性样例，score 必须 >= 60
// 其余题材样例是「中性档」，只要求落在 0~100 且不做正负断言（见 detect.test.mjs）。
import fs from 'node:fs';
import path from 'node:path';
import { analyze } from '../lib/core/analyze.mjs';

const args = process.argv.slice(2);
const all = args.includes('--all');
const asJson = args.includes('--json');

const dirs = all ? ['test/samples', 'out'] : ['test/samples'];
// out/ 下的临时产物（prompt dump、*.fixed.txt 等）不是样例，默认排除
const SKIP = /\.prompt\.txt$|\.fixed\.txt$|\.report\.md$/;

const rows = [];
for (const d of dirs) {
  const abs = path.resolve(import.meta.dirname, '..', d);
  if (!fs.existsSync(abs)) continue;
  for (const f of fs.readdirSync(abs).filter((x) => x.endsWith('.txt')).sort()) {
    if (SKIP.test(f)) continue;
    const t = fs.readFileSync(path.join(abs, f), 'utf8');
    const r = analyze(t);
    rows.push({
      f: `${d}/${f}`,
      score: r.score,
      level: r.level,
      words: r.stats.words,
      lx: r.counts.lexiconHits,
      st: r.counts.structureHits,
      cv: r.stats.sentenceCv,
    });
  }
}

if (asJson) {
  console.log(JSON.stringify(rows, null, 2));
} else {
  rows.sort((a, b) => b.score - a.score || a.f.localeCompare(b.f));
  const pad = (s, n) => String(s).padEnd(n, ' ');
  // 中文列宽按 2 个字符算，避免表格错位
  const w = (s) => [...String(s)].reduce((n, c) => n + (/[\u2e80-\u9fff\uff00-\uffef]/.test(c) ? 2 : 1), 0);
  const padw = (s, n) => String(s) + ' '.repeat(Math.max(0, n - w(s)));
  console.log(padw('file', 46) + padw('score', 7) + padw('level', 9) + padw('words', 8) + padw('lx', 5) + padw('st', 5) + 'cv');
  for (const r of rows) {
    console.log(padw(r.f, 46) + padw(r.score, 7) + padw(r.level, 9) + padw(r.words, 8) + padw(r.lx, 5) + padw(r.st, 5) + r.cv);
  }
}

const samples = rows.filter((r) => r.f.startsWith('test/samples/'));
const nat = samples.filter((r) => /natural|CONTROL/i.test(r.f));
const slop = samples.filter((r) => /(^|\/)slop-/.test(r.f));
const neutral = samples.filter((r) => !nat.includes(r) && !slop.includes(r));

const checks = [];
if (nat.length) checks.push({ name: '自然对照 max score', got: Math.max(...nat.map((r) => r.score)), want: '<= 25', pass: Math.max(...nat.map((r) => r.score)) <= 25, n: nat.length });
if (slop.length) checks.push({ name: 'AI 味样例 min score', got: Math.min(...slop.map((r) => r.score)), want: '>= 60', pass: Math.min(...slop.map((r) => r.score)) >= 60, n: slop.length });
if (neutral.length) {
  const mid = neutral.map((r) => r.score);
  checks.push({ name: '中性档 score 范围', got: `${Math.min(...mid)}~${Math.max(...mid)}`, want: '0~100', pass: mid.every((s) => s >= 0 && s <= 100), n: neutral.length });
}

if (asJson) {
  console.log(JSON.stringify({ checks }, null, 2));
} else {
  console.log('\n--- 目标校验 ---');
  for (const c of checks) {
    console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name} = ${c.got}（要求 ${c.want}；样例 ${c.n} 个）`);
  }
  const bad = checks.filter((c) => !c.pass);
  console.log(bad.length ? `\n${bad.length} 项未达标` : '\n全部达标');
  process.exitCode = bad.length ? 1 : 0;
}
