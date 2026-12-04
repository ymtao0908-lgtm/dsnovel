/**
 * test/friction.test.mjs —— 「阅读摩擦」（连续长段）规则。
 *
 * 参考口径：「连续出现长段 + 纯环境 + 解释设定，叠在一起没有对话/动作透气
 * = 手机阅读劝退」。健康写法是长短段交错，每隔几段有对话换气。
 *
 * 写这条规则时犯过一次错误，记在这里：
 *   一开始把入口门槛写成 `paras.length < 4 直接返回`，而判据本身就是
 *   「连续 3 段重负载」—— 等于把刚好踩线的全部放过了（实测 3 段连续长段返回 0）。
 *   门槛必须是 3。
 *
 * 运行：node --test test/friction.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { ruleReadingFriction, analyze, RULE_CN } from '../lib/core/rules.mjs';
import { countWords } from '../lib/core/segment.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES = path.join(HERE, 'samples');

/** 一段 120 字以上、不含对话引号的环境描写。 */
const HEAVY =
  '窗外是一整片低垂的灰云，光从云缝里漏下来，落在旧楼的水泥墙面上，把那些细小的裂纹照得很清楚，' +
  '墙根处堆着几只被雨水泡软的纸箱，边角已经塌下去，里面不知道装过什么。远处有施工的声音，' +
  '一下一下的，听不出是在拆还是在建，风把尘土吹过来，落在窗台上薄薄一层，用手指一抹就能写字，' +
  '他没有去抹。';

const hits = (t) => ruleReadingFriction(t);

test('测试夹具本身够长（否则后面的断言没有意义）', () => {
  assert.ok(countWords(HEAVY) >= 120, `夹具只有 ${countWords(HEAVY)} 字，够不到 120 字门槛`);
  assert.ok(!/[“「"]/.test(HEAVY), '夹具里不该有对话引号');
});

test('连续 3 段重负载：第 3 段要被标出', () => {
  const t = [HEAVY, HEAVY, HEAVY].join('\n\n');
  const spans = hits(t);
  assert.equal(spans.length, 1, `3 段连续应标 1 处（第 3 段），实际 ${spans.length}`);
  assert.equal(spans[0].reasons[0].rule, 'reading_friction');
});

test('连续 4 段：标 2 处，且权重升到 mid', () => {
  const t = [HEAVY, HEAVY, HEAVY, HEAVY].join('\n\n');
  const spans = hits(t);
  assert.equal(spans.length, 2, `4 段连续应标 2 处，实际 ${spans.length}`);
  // 第 3 段（spans[0]）是刚踩线，第 4 段（spans[1]）连得更长所以更重。
  // 要看的是**最后一个**，不是第一个 —— 第一版写成 spans[0] 导致误判失败。
  assert.ok(
    spans[spans.length - 1].reasons[0].weight > spans[0].reasons[0].weight,
    '连得越长权重应越高（第 4 段应重于第 3 段）'
  );
  assert.ok(spans[spans.length - 1].severity >= 0.6, '第 4 段应升到 mid');
});

test('中间插一句对话就打断连发', () => {
  const t = [HEAVY, '“你来了。”她说。', HEAVY, HEAVY].join('\n\n');
  assert.equal(hits(t).length, 0, '对话是「换气」，插进去就不该继续算连续长段');
});

test('只有 2 段长段：不报（还没到「连续」）', () => {
  assert.equal(hits([HEAVY, HEAVY].join('\n\n')).length, 0);
});

test('短段不算重负载', () => {
  const short = '他推开门。屋里没人。';
  assert.equal(hits([short, short, short].join('\n\n')).length, 0);
});

test('带对话引号的长段不算重负载（有对话就是有透气）', () => {
  const withQuote =
    HEAVY.slice(0, 110) + '“你还来吗？”她问。' + '他说不来了，声音很轻，像是怕吵到谁。';
  assert.equal(hits([withQuote, withQuote, withQuote].join('\n\n')).length, 0);
});

test('仓库里的 15 篇样例零误伤', () => {
  if (!existsSync(SAMPLES)) return;
  const bad = [];
  for (const f of readdirSync(SAMPLES).filter((x) => x.endsWith('.txt'))) {
    const r = analyze(readFileSync(path.join(SAMPLES, f), 'utf8'));
    const n = r.spans.filter((s) => (s.reasons || []).some((x) => x.rule === 'reading_friction')).length;
    if (n > 0) bad.push(`${f}: ${n} 处`);
  }
  assert.deepEqual(bad, [], '这些样例被误伤了：\n' + bad.join('\n'));
});

test('规则名有中文翻译', () => {
  assert.ok(RULE_CN.reading_friction, 'RULE_CN 缺少 reading_friction');
  assert.ok(/[\u4e00-\u9fff]/.test(RULE_CN.reading_friction));
});

test('span 偏移量能精确切回原文', () => {
  const t = [HEAVY, HEAVY, HEAVY].join('\n\n');
  for (const s of hits(t)) assert.equal(t.slice(s.start, s.end), s.text);
});