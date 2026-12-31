/**
 * test/style.test.mjs —— 统计层（lib/core/style.mjs）的单元测试。
 *
 * 这一层存在的理由：旧引擎只数词库和结构规则，把 6 篇 slop 的词库命中换成
 * 中性词之后从 67~83 掉到 29~45，一篇都判不回 slop。统计层看的是换词躲不掉
 * 的结构量（相邻句长差、段长抖动、句首多样性、句长种类、n-gram 重复率）。
 *
 * 运行：node --test test/style.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { rhythmPenalty, rhythmStats } from '../lib/core/style.mjs';
import { analyze } from '../lib/core/analyze.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = (name) => fs.readFileSync(path.join(HERE, 'samples', name), 'utf8');

const SLOP = 'slop-xuanhuan.txt';
const NATURAL = 'CONTROL-natural-kouyu.txt';
const NEUTRAL = 'dushi-lingchendian.txt';

test('统计层：slop 样例被罚分，正常样例不罚', () => {
  const slop = rhythmPenalty(SAMPLE(SLOP)).total;
  const natural = rhythmPenalty(SAMPLE(NATURAL)).total;
  const neutral = rhythmPenalty(SAMPLE(NEUTRAL)).total;
  assert.ok(slop >= 20, `slop 样例的统计罚分只有 ${slop.toFixed(1)}，应 ≥20`);
  assert.equal(natural, 0, `自然口语样例不该被统计层罚分（实际 ${natural.toFixed(1)}）`);
  assert.equal(neutral, 0, `中性样例不该被统计层罚分（实际 ${neutral.toFixed(1)}）`);
});

test('统计层：样本量不够一律不计分（短文本不该被统计量判刑）', () => {
  assert.equal(rhythmPenalty('他走进来。'.repeat(6)).total, 0, '段数不够「他走进来。」×6');
  const few = '夜色如墨，缓缓地笼罩了整座城。'.repeat(3).split('').join('');
  assert.equal(rhythmPenalty(few).total, 0, '太少字不该计分');
  const onePara = SAMPLE(SLOP).split('\n').filter(Boolean).slice(0, 1).join('\n');
  assert.equal(rhythmPenalty(onePara).total, 0, '只有 1 段不该计分');
});

test('统计层：换词规避（把词库命中全换成中性字）之后罚分还在', () => {
  const text = SAMPLE(SLOP);
  const r = analyze(text);
  const lex = r.spans.filter((s) => s.reasons.some((x) => String(x.rule).startsWith('lexicon:')));
  assert.ok(lex.length > 0, '样例里应能找到词库命中');
  const FILLER = '他把碗放下起身走了出去门口的风有点凉她没有回头';
  let out = '';
  let pos = 0;
  let cursor = 0;
  for (const s of [...lex].sort((a, b) => a.start - b.start)) {
    let repl = '';
    for (const ch of text.slice(s.start, s.end)) {
      if (/[\u4e00-\u9fffA-Za-z]/.test(ch)) {
        repl += FILLER[cursor % FILLER.length];
        cursor += 1;
      } else repl += ch;
    }
    out += text.slice(pos, s.start) + repl;
    pos = s.end;
  }
  out += text.slice(pos);
  const after = rhythmPenalty(out);
  assert.ok(after.total >= 20, `换词后统计层只剩 ${after.total.toFixed(1)}，应 ≥20（换词躲不掉）`);
});

test('统计层：parts 七项之和等于 total，且每项非负', () => {
  const r = rhythmPenalty(SAMPLE(SLOP));
  const keys = ['adjacent', 'paragraph', 'paraJitter', 'opener', 'functionWord', 'lenUniq', 'repetition'];
  assert.deepEqual(Object.keys(r.parts), keys);
  let sum = 0;
  for (const k of keys) {
    assert.ok(Number.isFinite(r.parts[k]) && r.parts[k] >= 0, `${k} 非法：${r.parts[k]}`);
    sum += r.parts[k];
  }
  assert.ok(Math.abs(sum - r.total) < 1e-9, `parts 之和 ${sum} ≠ total ${r.total}`);
  assert.equal(r.enough, true, 'slop 样例的样本量应足够');
});

test('统计层：正常样例的 parts 全为 0（没有误伤）', () => {
  const r = rhythmPenalty(SAMPLE(NATURAL));
  for (const [k, v] of Object.entries(r.parts)) assert.equal(v, 0, `自然样例的 ${k} 不该有分`);
});

test('统计层：确定性（同文本两次结果一致）', () => {
  const a = rhythmPenalty(SAMPLE(SLOP));
  const b = rhythmPenalty(SAMPLE(SLOP));
  assert.deepEqual(a, b);
  assert.deepEqual(rhythmStats(SAMPLE(SLOP)), rhythmStats(SAMPLE(SLOP)));
});

test('统计层：rhythmStats 的字段齐全且都是有限数', () => {
  const f = rhythmStats(SAMPLE(SLOP));
  const fields = ['sentences', 'paragraphs', 'chars', 'meanSentence', 'adjRatio', 'paraCv',
    'paraAdjRatio', 'uniqLenRatio', 'openerDiv', 'leRatio', 'dePer1k', 'lePer1k', 'particlePer1k', 'rep4'];
  for (const k of fields) assert.ok(Number.isFinite(f[k]), `${k} 不是有限数：${f[k]}`);
  assert.ok(f.paraAdjRatio > 0 && f.paraAdjRatio < 0.3, `slop 的段长抖动 ${f.paraAdjRatio} 应远小于 1`);
});

test('统计层：接进打分（只留 rhythm 权重时，分数来自统计层）', () => {
  const zero = { lexicon: 0, structure: 0, uniformity: 0, punctuation: 0, dialogue: 0 };
  const r = analyze(SAMPLE(SLOP), { weights: zero });
  const rh = rhythmPenalty(SAMPLE(SLOP)).total;
  assert.ok(rh < 70, '统计层单层罚分应低于软压缩拐点（否则测试断言得改）');
  assert.equal(r.score, Math.round(rh), `只留 rhythm 权重时 score 应等于 round(rhythm)=${Math.round(rh)}，实际 ${r.score}`);
  assert.ok(r.counts.breaks.rhythm > 0, 'counts.breaks.rhythm 应被填上');
  const n = analyze(SAMPLE(NATURAL), { weights: zero });
  assert.equal(n.score, 0, '只留 rhythm 权重时自然样例应为 0 分');
});
