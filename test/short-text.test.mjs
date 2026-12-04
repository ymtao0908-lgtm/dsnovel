/**
 * test/short-text.test.mjs —— 短文本不该被判成「有 AI 味」。
 *
 * 发现过程：跑边界输入时看到「一个字「他」」得 31 分（中度），而 spans = 0。
 * 零命中却判中度，用户会认为这工具在瞎说。根因是均匀度/标点两项用了
 * 统计量（句长变异系数、每千字标点、最高频 10 字占比），而**样本量太少时
 * 这些统计量没有意义**：
 *   · 只有 1 句话 → 句长方差恒为 0 → 被判「极其均匀」吃满 22 分
 *   · 只有 1 个字 → 最高频 10 字占比恒为 100% → 再吃一笔
 *
 * 修法是给每项设样本量门槛（句子 ≥8、段落 ≥4、字数 ≥200）。
 * 这个文件守两件事：
 *  ① 极短/无意义输入必须得 0 分；
 *  ② 门槛不能误伤正常长度的文本 —— 15 篇样例的分数与命中数被钉成基线。
 *
 * 运行：node --test test/short-text.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { analyze } from '../lib/core/analyze.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES = path.join(HERE, 'samples');

test('单个字得 0 分（零命中却判中度是错的）', () => {
  for (const t of ['他', '。', 'a', '1']) {
    const r = analyze(t);
    assert.equal(r.score, 0, `「${t}」应得 0 分，实际 ${r.score}`);
    assert.equal(r.spans.length, 0, `「${t}」不该有命中 span`);
  }
});

test('纯标点/纯 emoji/纯数字/纯空白都得 0 分', () => {
  const cases = ['。。。。', '！！！？？', '😀😀😀😀', '1234567890', '   \n\n   ', ''];
  for (const t of cases) {
    const r = analyze(t);
    assert.equal(r.score, 0, `「${t.slice(0, 12)}」应得 0 分，实际 ${r.score}`);
  }
});

test('几句话的自然短文不该被判中度（样本量不足时不下结论）', () => {
  const t = '他走进来又走出去，站在门口看了很久。天快黑了，他还没走。';
  const r = analyze(t);
  assert.ok(r.score < 20, `两句自然短文被判 ${r.score} 分，应低于轻度线 20`);
});

test('重复的短句（5000 次）仍能识别出单一句式', () => {
  // 这是真的 AI 味特征：同一句话刷屏。样本量足够，应当报出来。
  const t = '他走进来。'.repeat(5000);
  const r = analyze(t);
  assert.ok(r.score >= 45, `同一句刷屏 5000 次应判中度以上，实际 ${r.score}`);
});

test('门槛没有误伤正常文本：15 篇样例的分数与命中数不变', () => {
  if (!existsSync(SAMPLES)) return;
  const BASELINE = {
    'CONTROL-natural-kouyu.txt': [5, 5],
    'dushi-lingchendian.txt': [13, 16],
    'dushi-zhichang-shangxian.txt': [16, 19],
    'kehuan-moshi-diri.txt': [22, 24],
    'slop-dushi.txt': [75, 70],
    'slop-kehuan.txt': [77, 91],
    'slop-wuxianxian.txt': [69, 58],
    'slop-xianxia.txt': [69, 63],
    'slop-xuanhuan.txt': [83, 81],
    'slop-yanqing.txt': [67, 62],
    'wuxianxian-lunhui.txt': [19, 20],
    'xianxia-wendao.txt': [18, 21],
    'xuanhuan-fentian.txt': [29, 29],
    'xuanyi-disanbayaoshi.txt': [27, 26],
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
  assert.deepEqual(diffs, [], '样例外加样本量门槛后结果变了：\n' + diffs.join('\n'));
});

test('分数与命中数一致：0 命中不该有非零分（全样例）', () => {
  if (!existsSync(SAMPLES)) return;
  const bad = [];
  for (const f of readdirSync(SAMPLES).filter((x) => x.endsWith('.txt'))) {
    const r = analyze(readFileSync(path.join(SAMPLES, f), 'utf8'));
    // 允许少量分来自密度类指标（无 span 但密度超标），但完全 0 命中还给 20+ 分就是问题
    if (r.spans.length === 0 && r.score >= 20) {
      bad.push(`${f}: ${r.score} 分但 0 命中`);
    }
  }
  assert.deepEqual(bad, [], '这些文件零命中却被判中度以上：\n' + bad.join('\n'));
});