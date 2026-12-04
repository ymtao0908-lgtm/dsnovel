/**
 * test/wording.test.mjs —— 面向人的文案必须是中文。
 *
 * 发现过程：跑 `cli.mjs check` 时看到
 *   「「modern」类词命中 1 次，优先删改」
 *   「结构问题：long_sentence」
 * 新手完全不知道 modern / long_sentence 是什么。引擎内部用英文规则名是对的
 * （程序要靠它判断），但**给人看的建议文案**必须翻成中文。
 *
 * 这个文件守两件事：
 *  ① 建议文案里不出现裸露的英文规则名 / 类名；
 *  ② 干净档（<20 分）不能给「优先删改」这种指令性措辞 —— 那会让人误以为要动刀。
 *
 * 运行：node --test test/wording.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { analyze, CATEGORY_CN, RULE_CN } from '../lib/core/rules.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES = path.join(HERE, 'samples');

/** 合法的英文标识：只允许出现在 span.reasons[].rule 这类机器可读的地方。 */
const ENGLISH_TERMS = [
  'abstract', 'adverbs', 'body', 'weather', 'emotion', 'connective',
  'cliché', 'cliche', 'modern', 'extreme', 'unknown',
  'long_sentence', 'repeated_opener', 'consecutive_structure', 'negation_then',
  'parallel_triple', 'golden_ending', 'direct_emotion', 'stiff_dialogue',
  'translationese', 'dash_flood', 'ellipsis_flood', 'word_repeat',
];

function samples() {
  if (!existsSync(SAMPLES)) return [];
  return readdirSync(SAMPLES)
    .filter((f) => f.endsWith('.txt'))
    .map((f) => ({ name: f, text: readFileSync(path.join(SAMPLES, f), 'utf8') }));
}

test('建议文案里不出现裸露的英文规则名/类名', () => {
  const offenders = [];
  for (const { name, text } of samples()) {
    const r = analyze(text);
    for (const sug of r.suggestions) {
      for (const term of ENGLISH_TERMS) {
        // 「」里应当是中文，不该是英文标识符
        if (sug.includes('「' + term + '」') || new RegExp('\\b' + term + '\\b').test(sug)) {
          offenders.push(`${name}: ${sug.slice(0, 60)}`);
          break;
        }
      }
    }
  }
  assert.deepEqual(offenders, [], '这些建议文案里还有英文术语：\n' + offenders.join('\n'));
});

test('CATEGORY_CN 覆盖词库里的所有类名', () => {
  // 从样例里收集实际出现过的类名
  const seen = new Set();
  for (const { text } of samples()) {
    for (const s of analyze(text).spans) {
      for (const reason of s.reasons || []) {
        if (reason.rule?.startsWith('lexicon:')) seen.add(reason.rule.slice(8));
      }
    }
  }
  const missing = [...seen].filter((c) => !CATEGORY_CN[c]);
  assert.deepEqual(missing, [], '这些类名还没有中文翻译：' + missing.join(', '));
});

test('RULE_CN 覆盖实际出现过的结构规则名', () => {
  const seen = new Set();
  for (const { text } of samples()) {
    for (const s of analyze(text).spans) {
      for (const reason of s.reasons || []) {
        const rule = reason.rule;
        if (rule && !rule.startsWith('lexicon:')) seen.add(rule);
      }
    }
  }
  const missing = [...seen].filter((c) => !RULE_CN[c]);
  assert.deepEqual(missing, [], '这些规则名还没有中文翻译：' + missing.join(', '));
});

test('干净档里不出现「优先删改」这种指令性措辞', () => {
  for (const { name, text } of samples()) {
    const r = analyze(text);
    if (r.score >= 20) continue; // 只看干净档
    for (const sug of r.suggestions) {
      assert.ok(
        !sug.includes('优先删改'),
        `${name}（${r.score} 分，干净档）的建议里出现了「优先删改」：${sug}`
      );
    }
  }
});

test('span.reasons[].rule 仍保留英文原名（机器可读的地方不能翻）', () => {
  const r = analyze(readFileSync(path.join(SAMPLES, 'slop-xuanhuan.txt'), 'utf8'));
  assert.ok(r.spans.length > 0);
  const hasEnglishRule = r.spans.some((s) =>
    (s.reasons || []).some((x) => /^[a-z_]+$|^lexicon:[a-zé]+$/i.test(x.rule))
  );
  assert.ok(hasEnglishRule, 'rule 字段被翻译了，程序判断会失效');
});