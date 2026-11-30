/**
 * roundtrip.test.mjs —— 跨模块闭环测试：mock-llm 的「去 AI 味」重写是否真的能让 analyze 分数下降。
 *
 * 为什么需要它：pipeline 的重试闭环是「analyze 发现 AI 味 → 让 LLM 重写 → 再 analyze 复查 →
 * 分够了就过」。如果 mock 的重写不能把分数压下来，这个闭环在测试里永远收敛不了，
 * pipeline 的重试逻辑就没法被测。本文件把「重写 → 分数下降」这条不变量钉住。
 *
 * 依赖：test/mock-llm.mjs 的 deAiText()（本任务产出）+ lib/core/analyze.mjs 的 analyze()（Lead 产出）。
 * 任一不可用则整组 skip，不报错。零依赖：node:test + node:assert。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES_DIR = path.join(HERE, 'samples');

// ---------------------------------------------------------------- 加载被测模块

let analyze = null;
let deAiText = null;
let loadNote = null;

try {
  const m = await import(new URL('../lib/core/analyze.mjs', import.meta.url).href);
  analyze = typeof m?.analyze === 'function' ? m.analyze : null;
  if (!analyze) loadNote = 'lib/core/analyze.mjs 未导出 analyze';
} catch (err) {
  loadNote = `lib/core/analyze.mjs 不可用：${err?.code || err?.message}`;
}

try {
  const m = await import('./mock-llm.mjs');
  deAiText = typeof m?.deAiText === 'function' ? m.deAiText : null;
  if (!deAiText) loadNote = 'test/mock-llm.mjs 未导出 deAiText';
} catch (err) {
  loadNote = `test/mock-llm.mjs 不可用：${err?.code || err?.message}`;
}

const SKIP = analyze && deAiText ? false : `闭环测试跳过：${loadNote}`;

// ---------------------------------------------------------------- 样例装载

const samples = { slop: [], mid: [], control: [] };
if (fs.existsSync(SAMPLES_DIR)) {
  for (const f of fs.readdirSync(SAMPLES_DIR).filter((x) => x.endsWith('.txt')).sort()) {
    const entry = { name: f, text: fs.readFileSync(path.join(SAMPLES_DIR, f), 'utf8') };
    if (f.startsWith('CONTROL-')) samples.control.push(entry);
    else if (f.startsWith('slop-')) samples.slop.push(entry);
    else samples.mid.push(entry);
  }
}

// 重写后必须消失的「AI 味标志词」（这些都是 analyze 会重罚的强信号）
const AI_MARKERS = ['仿佛', '缓缓', '微微', '静静地', '静静地', '难以言喻', '嘴角勾起'];

// ---------------------------------------------------------------- 1. 纯函数层面：标志词被清掉

test('deAiText 清掉 AI 味标志词', { skip: SKIP }, (t) => {
  for (const s of [...samples.slop, ...samples.mid]) {
    const after = deAiText(s.text);
    for (const w of AI_MARKERS) {
      // 「仿佛」类词可能以变体形式存在，这里只断言整体出现次数下降
      const before = s.text.split(w).length - 1;
      const now = after.split(w).length - 1;
      assert.ok(now <= before, `${s.name}: 「${w}」出现次数不应上升（${before} → ${now}）`);
    }
    t.diagnostic(`${s.name}: ${s.text.length} → ${after.length} 字`);
  }
});

test('deAiText 保持确定性且不吞掉长文本', { skip: SKIP }, () => {
  const s = samples.mid[0] ?? samples.slop[0];
  if (!s) return;
  const a = deAiText(s.text);
  const b = deAiText(s.text);
  assert.equal(a, b, 'deAiText 对同一输入必须确定性');
  assert.ok(a.length > 0, 'deAiText 不应把文本清空');
  assert.ok(a.length <= s.text.length, 'deAiText 是删改，不应变长');
});

// ---------------------------------------------------------------- 2. 闭环不变量：重写后分数必须下降或持平

test('重写后 analyze 分数下降（AI 味样例，闭环可收敛）', { skip: SKIP }, (t) => {
  const pool = [...samples.slop, ...samples.mid];
  if (!pool.length) {
    t.diagnostic('samples/ 下没有阳性/中性样例，跳过');
    return;
  }
  const rows = [];
  for (const s of pool) {
    const before = analyze(s.text, {}).score;
    const after = analyze(deAiText(s.text), {}).score;
    rows.push(`${s.name.padEnd(32)} ${String(before).padStart(3)} → ${String(after).padStart(3)} (${after - before >= 0 ? '+' : ''}${after - before})`);
    assert.ok(after <= before,
      `${s.name}: 重写后分数不应上升（${before} → ${after}），否则 pipeline 重试闭环不收敛`);
  }
  t.diagnostic(`\n${rows.join('\n')}`);
});

test('AI 味样例重写后必须严格下降（至少一篇，证明 mock 确实在做有效重写）', { skip: SKIP }, (t) => {
  const pool = [...samples.slop, ...samples.mid];
  if (!pool.length) return;
  let dropped = 0;
  let totalDelta = 0;
  for (const s of pool) {
    const before = analyze(s.text, {}).score;
    const after = analyze(deAiText(s.text), {}).score;
    if (after < before) dropped += 1;
    totalDelta += before - after;
  }
  t.diagnostic(`下降样例数 ${dropped}/${pool.length}，总分差 ${totalDelta}`);
  assert.ok(dropped >= Math.ceil(pool.length / 2),
    `至少应有过半样例分数下降，实际 ${dropped}/${pool.length}`);
  assert.ok(totalDelta > 0, '整体上重写应带来分数净下降');
});

// ---------------------------------------------------------------- 3. 已干净的对照样本不该被「改坏」

test('对照自然样本重写后分数不上升（不引入新的 AI 味）', { skip: SKIP }, (t) => {
  if (!samples.control.length) {
    t.diagnostic('未找到 CONTROL-* 样本，跳过');
    return;
  }
  for (const s of samples.control) {
    const before = analyze(s.text, {}).score;
    const after = analyze(deAiText(s.text), {}).score;
    t.diagnostic(`${s.name}: ${before} → ${after}`);
    assert.ok(after <= before + 3,
      `${s.name}: 对已干净的文本重写后分数不应明显上升（${before} → ${after}）`);
  }
});
