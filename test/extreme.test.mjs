/**
 * test/extreme.test.mjs —— 「极端词」词类的行为测试。
 *
 * 背景：这类词取自同类项目的量化口径（「删九成，每千字残留 ≤ 2–3 个」）。
 * 加它的时候最容易出的错是**把正常写作判成 AI 味**——「彻底」这种词人也天天用。
 *
 * 所以这里不测「能不能抓到」，而是测**阈值行为**：
 *  ① 单次出现几乎不影响分数（权重压到 0.55，靠密度曲线才起作用）；
 *  ② 密集堆砌必须明显抬高分数；
 *  ③ 仓库自带的自然样例不能被顶到「中度」以上。
 *
 * 运行：node --test test/extreme.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { analyze, CATEGORY_WEIGHT } from '../lib/core/rules.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES = path.join(HERE, 'samples');

/** 一段不含任何 AI 味特征的「底稿」，用来隔离极端词的影响。 */
// 必须真的分段：单段文本会被「段落长度均匀度」判满（一项就 +22），
// 那是引擎在说"全文只有一段，谈不上长短交错"，不是我们要测的东西。
const BASE = [
  '老赵把车停在巷口，摘下帽子扇了两下。',
  '“面呢？”他朝里头喊。',
  '“锅还没开。”她探头出来，额头上有一道白印，是刚才靠着墙睡出来的。',
  '老赵从兜里摸出半包烟，抽出两根比了比，把长的那根塞回去，短的点上。烟灰落在他鞋面上，他低头看了一眼，没拍。',
  '巷子那头有人在剁什么东西，一下一下的，不紧不慢。',
  '早上的雾还没散。',
].join('\n\n');

test('底稿本身的分数很低（对照组前提成立）', () => {
  const r = analyze(BASE);
  assert.ok(r.score <= 15, `底稿分数应很低，实际 ${r.score}`);
});

test('极端词单次出现：分数增幅很小（≤ 3 分）', () => {
  const before = analyze(BASE).score;
  const one = BASE + '\n\n他彻底没了话。';
  const after = analyze(one).score;
  assert.ok(
    after - before <= 3,
    `单次「彻底」不该明显抬分：${before} → ${after}（增幅 ${after - before}）`
  );
});

test('极端词密集堆砌：分数必须明显抬高（≥ 8 分）', () => {
  const before = analyze(BASE).score;
  const pile =
    BASE +
    '\n\n刹那间，一股极度震撼的感觉铺天盖地涌来，令人窒息。' +
    '\n\n他彻底地、毫无保留地崩溃了，痛彻心扉，刻骨铭心。' +
    '\n\n这瞬间的一切铺天盖地，毁天灭地，震撼人心，莫可名状，难以言喻。';
  const after = analyze(pile).score;
  assert.ok(
    after - before >= 8,
    `密集堆砌应明显抬分：${before} → ${after}（增幅 ${after - before}）`
  );
});

test('extreme 的类别权重必须低于强信号词（防止单次误伤）', () => {
  assert.ok(
    CATEGORY_WEIGHT.extreme < CATEGORY_WEIGHT.body,
    'extreme 权重应低于 body（眸子/嘴角勾起）'
  );
  assert.ok(
    CATEGORY_WEIGHT.extreme < 1.0,
    'extreme 权重应低于 1.0，否则单次出现就会被当成强信号'
  );
});

test('自然样例不能被极端词顶到中度以上（零误伤回归）', () => {
  if (!existsSync(SAMPLES)) return;
  const natural = readdirSync(SAMPLES).filter(
    (f) => f.endsWith('.txt') && !f.startsWith('slop-')
  );
  assert.ok(natural.length >= 8, '自然样例不足，无法证明零误伤');

  const bad = [];
  for (const f of natural) {
    const r = analyze(readFileSync(path.join(SAMPLES, f), 'utf8'));
    if (r.score >= 45) bad.push(`${f}: ${r.score} 分 (${r.level})`);
  }
  assert.deepEqual(bad, [], '这些自然样例被顶到中度以上了：\n' + bad.join('\n'));
});

test('AI 味样例仍然全部 ≥ 60（覆盖率没被稀释）', () => {
  if (!existsSync(SAMPLES)) return;
  const slop = readdirSync(SAMPLES).filter((f) => f.startsWith('slop-'));
  assert.ok(slop.length >= 6);

  const low = [];
  for (const f of slop) {
    const r = analyze(readFileSync(path.join(SAMPLES, f), 'utf8'));
    if (r.score < 60) low.push(`${f}: ${r.score} 分`);
  }
  assert.deepEqual(low, [], '这些 AI 味样例掉到 60 以下了：\n' + low.join('\n'));
});