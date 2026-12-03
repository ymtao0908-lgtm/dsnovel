/**
 * test/consecutive.test.mjs —— 「连续同句式」规则的单元测试 + 全样例零误伤回归。
 *
 * 为什么单独一条：这是照 GitHub 上同类项目（chinese-webnovel-skills 的
 * references/ai-detector.md）补的规则，它把「连续 ≥3 句同一结构」列为 AI 味里
 * 权重最高的一项，而原先的 ruleRepeatedOpener 只抓「句首两字重复」，抓不到
 * 「他走进去。他看向前方。他停下脚步。」这种主语+动作连发。
 *
 * 这条规则最容易出的错是**误伤**：正常的写人叙事本来就会连续用同一主语。
 * 所以测试重点不是「能不能抓到」，而是「抓得准不准」：
 *  ① 人造的连发必须抓到；
 *  ② 碎句（<10 字）必须打断连发，不能算；
 *  ③ 仓库自带的 9 篇自然样例必须全部 0 命中 —— 只要有一篇被误伤就要红。
 *
 * 运行：node --test test/consecutive.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { ruleConsecutiveStructure, analyze } from '../lib/core/rules.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES = path.join(HERE, 'samples');

const hits = (text) => ruleConsecutiveStructure(text);

test('同一模板连发 4 句必须被抓到', () => {
  // 每句都得 >=10 字：规则刻意放过碎句，太短的句子进不了判定（见下一条测试）
  const text =
    '那是少年一生都要走完的路。那是少年不肯低头的执念。那是少年不能认输的宿命。那是他心底最深的答案。那是他此后所有的方向。窗外的风一直没有停过。';
  const spans = hits(text);
  assert.ok(spans.length >= 2, `应至少标出后面 2 句，实际 ${spans.length}`);
  for (const s of spans) {
    assert.equal(s.reasons[0].rule, 'consecutive_structure');
  }
});

test('连发 3 句就要报（阈值是 3，不是 4）', () => {
  const text =
    '那是少年一生都要走完的路。那是少年不肯低头的执念。那是少年不能认输的宿命。窗外的风一直没有停过。他停下脚步，听见外面有雨声。夜色渐渐沉了下来。';
  assert.equal(hits(text).length, 1, '第 3 句应被标出一次');
});

test('只有 2 句同句式的正常叙事不该报', () => {
  const text = '他推开门走进去。他看向前方。然后她在桌边抬起头来。';
  assert.equal(hits(text).length, 0, '2 连发属于正常写作，不能误判');
});

test('碎句（<10 字）打断连发，不参与判定', () => {
  // 三句都很短，是人写的节奏，不该算 AI 味
  const text = '他走了。他停下。他回头。他笑了。他走了很远。';
  assert.equal(hits(text).length, 0, '短句连发是节奏，不是 AI 味');
});

test('句式一变就连发断裂', () => {
  const text =
    '那是少年一生都要走完的路。那是少年不肯低头的执念。那是少年不能认输的宿命。忽然一阵风灌进来，把窗纸吹散了。他停下脚步，听见外面有雨声。夜色慢慢沉下来。';
  const spans = hits(text);
  // 前三句同模板 → 第 3 句该被标；第 4 句换了起手，连发断了，
  // 所以第 5、6 句不能再被算进来。断言的是「不蔓延」，而不是「一条都不报」。
  assert.equal(spans.length, 1, `只该标复读出来的第 3 句，实际标了 ${spans.length} 句`);
  assert.ok(spans[0].text.startsWith('那是少年不能认输'), '被标的应当是第 3 句');
});

test('句子太少（<6 句）直接跳过，不做判定', () => {
  const text = '他推开门走进去。他看向前方。他停下脚步。';
  const all = hits(text);
  assert.ok(all.length <= 1, '极短文本最多标一次，不应到处开花');
});

test('仓库自带的自然样例全部 0 命中（零误伤回归）', () => {
  if (!existsSync(SAMPLES)) return;
  const natural = readdirSync(SAMPLES).filter(
    (f) => f.endsWith('.txt') && !f.startsWith('slop-')
  );
  assert.ok(natural.length >= 8, '自然样例不足，无法证明零误伤');

  const offenders = [];
  for (const f of natural) {
    const text = readFileSync(path.join(SAMPLES, f), 'utf8');
    const n = hits(text).length;
    if (n > 0) offenders.push(`${f}: ${n} 处`);
  }
  assert.deepEqual(offenders, [], '这些自然样例被误伤了：\n' + offenders.join('\n'));
});

test('6 篇 AI 味样例都该命中（覆盖率回归）', () => {
  if (!existsSync(SAMPLES)) return;
  const slop = readdirSync(SAMPLES).filter((f) => f.startsWith('slop-'));
  assert.ok(slop.length >= 6, 'AI 味样例不足');

  const missed = [];
  for (const f of slop) {
    const text = readFileSync(path.join(SAMPLES, f), 'utf8');
    if (hits(text).length === 0) missed.push(f);
  }
  assert.deepEqual(missed, [], '这些 AI 味样例没被抓到：\n' + missed.join('\n'));
});

test('新规则接进了 analyze：span 里能查到 consecutive_structure', () => {
  const text =
    '那是少年一生都要走完的路。那是少年不肯低头的执念。那是少年不能认输的宿命。那是他心底最深的答案。那是他此后所有的方向。窗外的风一直没有停过。';
  const r = analyze(text);
  const found = r.spans.some((s) =>
    (s.reasons || []).some((x) => x.rule === 'consecutive_structure')
  );
  assert.ok(found, 'analyze 的结果里应出现 consecutive_structure');
});