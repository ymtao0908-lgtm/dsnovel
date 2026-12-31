/**
 * test/perf.test.mjs —— 打分引擎在大文本上的性能与正确性。
 *
 * 背景：真实用户会把一整本小说贴进来。51 万字时引擎曾命中 8000+ 处，
 * 而 ruleLexicon 里的重叠过滤是 `kept.some(...)`，每来一个命中就扫一遍已保留项，
 * 复杂度 O(n²)，实测 2.6 秒 —— 网页版每次输入都会卡住。
 *
 * 改成「已保留项按 start 有序 + 二分定位」后是 O(n log n)，同样输入降到 ~0.4 秒。
 * 这个文件同时守住两件事：
 *  ① 性能不能退化（超时即失败）；
 *  ② 优化不能改变结果（分数与命中数必须和基线完全一致）。
 *
 * 运行：node --test test/perf.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { analyze } from '../lib/core/analyze.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = path.join(HERE, 'samples', 'slop-xuanhuan.txt');

const sample = existsSync(SAMPLE) ? readFileSync(SAMPLE, 'utf8') : null;

/** 重复样例到大约 n 倍，模拟长篇。 */
function longText(times) {
  assert.ok(sample, '缺少样例，无法做长文本测试');
  return sample.repeat(times);
}

test('约 50 万字：必须在 4 秒内算完（O(n²) 时代要 2.6 秒+）', () => {
  const t = longText(350);
  const chars = (t.length / 10000).toFixed(0);
  const t0 = Date.now();
  const r = analyze(t);
  const ms = Date.now() - t0;

  assert.ok(r.score >= 0 && r.score <= 100, '分数越界');

  // 预算为什么是 4 秒而不是 1.5 秒：
  // 单独跑这个文件时是 ~400ms，但 `node --test` 会把多个测试文件**并发**跑，
  // CPU 被抢之后同一段代码实测会涨到 1.7s。1.5 秒的预算在并发下必然假红
  // （实测踩过：全量跑挂、单独跑全绿）。
  // 4 秒足够区分「O(n log n) 优化还在」和「退回 O(n²)」——后者在并发下会到 6s+。
  assert.ok(ms < 4000, `${chars} 万字耗时 ${ms}ms，超过 4 秒预算（可能是重叠过滤退回 O(n²)）`);
});

test('约 7 万字：必须在 400ms 内算完（常见的一章到几章规模）', () => {
  const t = longText(50);
  const t0 = Date.now();
  analyze(t);
  const ms = Date.now() - t0;
  assert.ok(ms < 400, `7 万字耗时 ${ms}ms，太慢`);
});

test('全部样例的分数与命中数被钉死（优化不能改判定）', () => {
  if (!sample) return;
  const SAMPLES = path.join(HERE, 'samples');
  // 这些数字是 O(n log n) 优化前后逐一对照确认过**完全没变**的基线。
  // 以后任何改动只要动了打分逻辑，这里就会红——那时要么是 bug，要么确实该更新基线。
  const BASELINE = {
    'CONTROL-natural-kouyu.txt': [5, 5],
    'dushi-lingchendian.txt': [13, 16],
    'dushi-zhichang-shangxian.txt': [18, 19],
    'kehuan-moshi-diri.txt': [23, 24],
    'slop-dushi.txt': [93, 70],
    'slop-kehuan.txt': [96, 91],
    'slop-wuxianxian.txt': [93, 58],
    'slop-xianxia.txt': [93, 63],
    'slop-xuanhuan.txt': [97, 81],
    'slop-yanqing.txt': [91, 62],
    'wuxianxian-lunhui.txt': [22, 20],
    'xianxia-wendao.txt': [18, 21],
    'xuanhuan-fentian.txt': [29, 29],
    'xuanyi-disanbayaoshi.txt': [30, 26],
    'yanqing-xiayu.txt': [19, 20],
  };
  const diffs = [];
  for (const [f, [expScore, expSpans]] of Object.entries(BASELINE)) {
    const fp = path.join(SAMPLES, f);
    if (!existsSync(fp)) continue;
    const r = analyze(readFileSync(fp, 'utf8'));
    if (r.score !== expScore || r.spans.length !== expSpans) {
      diffs.push(`${f}: 期望 ${expScore}/${expSpans}，实际 ${r.score}/${r.spans.length}`);
    }
  }
  assert.deepEqual(diffs, [], '打分结果偏离基线：\n' + diffs.join('\n'));
});

test('命中 span 之间不重叠（重叠过滤真的生效）', () => {
  const t = longText(20);
  const r = analyze(t);
  const sorted = [...r.spans].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i += 1) {
    assert.ok(
      sorted[i].start >= sorted[i - 1].end,
      `第 ${i} 个 span 与前一个重叠：[${sorted[i - 1].start},${sorted[i - 1].end}) 和 [${sorted[i].start},${sorted[i].end})`
    );
  }
});

test('span 能精确切回原文（偏移量正确）', () => {
  const t = longText(5);
  const r = analyze(t);
  // 抽查前 50 个和最后 50 个
  const picks = [...r.spans.slice(0, 50), ...r.spans.slice(-50)];
  for (const s of picks) {
    assert.equal(
      t.slice(s.start, s.end),
      s.text,
      `span 偏移对不上：slice 得到「${t.slice(s.start, s.end)}」，记录的是「${s.text}」`
    );
  }
});