// dsnovel/test/patch.test.mjs
// 钉住 patch.mjs 的四个不变量：
//   1. buildUnits 的 id 必须等于段落序号（回填与上下文都依赖这个对应关系）；
//   2. unit.start/end 必须能 slice 回原文，且互不重叠；
//   3. buildMessages 的骨架必须是「窗口」而不是整篇（省 token 的关键），且窗口随选中段数收缩；
//   4. parsePatches → applyPatches 的闭环：只改指定单元、其它段落一字不动、拒绝越界长度。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

import { analyze } from '../lib/core/analyze.mjs';
import { paragraphs } from '../lib/core/segment.mjs';
import { buildUnits, buildMessages, parsePatches, resolvePatches, applyPatches, savings } from '../lib/core/patch.mjs';

const SAMPLES = path.resolve(import.meta.dirname, 'samples');
const SLOP = path.join(SAMPLES, 'slop-xuanhuan.txt');
const hasSlop = existsSync(SLOP);

const AI_TEXT =
  '夜色如墨，缓缓地笼罩了整座城。空气中仿佛弥漫着一股淡淡的寒意，让人不禁微微瑟缩。\n' +
  '这一刻，时间仿佛静止了。所有人都愣住了，只剩下心脏跳动的声音。\n' +
  '他明白，他选择的不是一条平坦的道路，而是一条充满荆棘的征程。\n' +
  '风轻轻地吹过，撩动着他的衣角。\n';

test('buildUnits: 单元 id 等于段落序号，且与原文偏移一致', () => {
  const units = buildUnits(AI_TEXT);
  assert.ok(units.length > 0, '重度 AI 味文本应该命中至少一段');
  const paras = paragraphs(AI_TEXT);
  const byIndex = new Map(paras.map((p) => [p.index, p]));
  for (const u of units) {
    const p = byIndex.get(u.id);
    assert.ok(p, `单元 ${u.id} 应对应一个真实段落`);
    assert.equal(AI_TEXT.slice(u.start, u.end), u.text, `单元 ${u.id} 的 text 必须能从原文 slice 回来`);
    assert.equal(u.start, p.start);
    assert.equal(u.end, p.end);
  }
});

test('buildUnits: 单元之间不重叠且按 start 升序', () => {
  const text = hasSlop ? readFileSync(SLOP, 'utf8') : AI_TEXT;
  const units = buildUnits(text);
  for (let i = 1; i < units.length; i += 1) {
    assert.ok(units[i].start >= units[i - 1].end, `单元 ${i} 与上一段重叠`);
  }
});

test('buildUnits: minScore 过滤掉低分命中', () => {
  const all = buildUnits(AI_TEXT, { minScore: 0 });
  const high = buildUnits(AI_TEXT, { minScore: 5 });
  assert.ok(high.length <= all.length);
  assert.ok(high.every((u) => u.score >= 5));
});

test('buildMessages: 骨架是窗口而非整篇，且不重复发送同一段', () => {
  // 造一篇足够长的文，让「整篇骨架」明显比窗口大
  const long = Array.from({ length: 60 }, (_, i) =>
    i % 3 === 0
      ? `第${i}段：夜色如墨，缓缓地笼罩了整座城，仿佛一切都静止了。`
      : `第${i}段：他把碗放下，起身走了出去，外头下着小雨。`,
  ).join('\n\n');

  const units = buildUnits(long);
  assert.ok(units.length >= 12, `需要足够多的命中段来测窗口，实际 ${units.length}`);

  // 选「首段 + 末段」：中间隔了几十段，窗口模式下必然要省略
  const spread = [units[0], units[units.length - 1]];
  const many = buildMessages(long, units, { selected: units.slice(0, 20) });
  const few = buildMessages(long, units, { selected: spread });
  const userMany = many.messages[1].content;
  const userFew = few.messages[1].content;

  assert.ok(userFew.includes('…（省略'), '两端选段的骨架应出现省略标记');
  assert.ok(!userFew.includes('省略 Infinity'), '省略数不能是 Infinity');
  assert.ok((userFew.match(/\| /g) || []).length < 60, '骨架不该退化成整篇');

  // 骨架行数守恒：窗口内已被完整送出的段落不重复出现在骨架里
  const skelLines = (s) => (s.slice(0, s.indexOf('【需要改写的段落')).match(/\| /g) || []).length;
  assert.ok(skelLines(userMany) <= skelLines(userFew), '命中段多时骨架行数不该变多');

  // 选中的段必须都在「需要改写」区里出现，且带单元编号
  for (const u of spread) {
    assert.ok(userFew.includes(`--- 单元 ${u.id}（`), `缺少单元 ${u.id} 的正文块`);
  }
  assert.ok(userFew.includes('请按契约返回 JSON 数组'));

  // 「需要改写」区里的正文块数量 == 选段数（不重复送、也不漏）
  const bodyFew = userFew.slice(userFew.indexOf('【需要改写的段落'));
  assert.ok(bodyFew.length > 0, '应该存在「需要改写的段落」区块');
  assert.equal((bodyFew.match(/--- 单元 /g) || []).length, spread.length);
  // 相邻段以「仅供衔接，不要返回」出现，每条最多上下各一条
  const marked = (bodyFew.match(/仅供衔接，不要返回/g) || []).length;
  assert.ok(marked <= spread.length * 2, `相邻段标注过多：${marked}`);
  assert.ok(marked >= 1, '首段至少应带一条相邻段作为衔接');
});

test('buildMessages: compact 模式只贴一次原文，且不再用骨架', () => {
  const units = buildUnits(AI_TEXT);
  const { messages, compact } = buildMessages(AI_TEXT, units, { selected: units, compact: true });
  const user = messages[1].content;
  assert.equal(compact, true);
  assert.ok(!user.includes('附近段落骨架'), 'compact 不该再有骨架区');
  assert.ok(user.includes('--- 要改的段落'), 'compact 用「要改的段落」标记');
  // 选中全部时没有未命中段，因此不该出现「不要改」；若只选一部分则必须出现
  const partial = buildMessages(AI_TEXT, units, { selected: units.slice(0, 2), compact: true });
  assert.ok(partial.messages[1].content.includes('（不要改）'), '未命中段应以「不要改」标注');

  // compact 契约同样带段落编号 {i,t}（早先的「纯字符串数组 + 相似度配对」已废弃：
  // 大改写时整段对不上，会把内容填错段或整段丢弃）
  assert.ok(messages[0].content.includes('"i"'), 'compact 契约也要带段落编号');
  assert.ok(messages[0].content.includes('改写后的一整段'));
  assert.ok(user.includes('段落编号'), 'compact 要说明 i 就是段落前面标的数字');
  assert.ok(user.includes('数组顺序不限'), 'compact 只要编号对得上，顺序不限');
  // 全文只贴一遍：把每段原文抠出来数出现次数
  for (const u of units) {
    const body = u.text.replace(/\s+/g, '');
    const seen = user.replace(/\s+/g, '').split(body).length - 1;
    assert.equal(seen, 1, `段落 ${u.id} 在 compact prompt 里出现了 ${seen} 次`);
  }
});

test('buildMessages: --no-context 时不带骨架', () => {
  const units = buildUnits(AI_TEXT);
  const { messages } = buildMessages(AI_TEXT, units, { withContext: false });
  assert.ok(!messages[1].content.includes('骨架'));
  assert.ok(messages[1].content.includes('需要改写的段落'));
});

test('parsePatches: 容忍 ```json 包裹与前后废话', () => {
  const a = parsePatches('[{"i":0,"t":"甲"}]');
  assert.equal(a.error, null);
  assert.deepEqual(a.patches, [{ i: 0, t: '甲' }]);

  const b = parsePatches('好的，这是结果：\n```json\n[{"i":3,"t":"乙"}]\n```\n希望有帮助');
  assert.equal(b.error, null);
  assert.deepEqual(b.patches, [{ i: 3, t: '乙' }]);

  assert.equal(parsePatches('我不知道怎么改').error, 'no_json_array');
  const broken = parsePatches('[{"i": 1, "t": "甲"'); // 没有右括号 → 连数组都抠不出来
  assert.equal(broken.patches.length, 0);
  assert.equal(broken.error, 'no_json_array');
  const broken2 = parsePatches('[{"i": 1, "t": "甲",]'); // 有右括号但 JSON 非法
  assert.equal(broken2.patches.length, 0);
  assert.ok(String(broken2.error).startsWith('json_parse_failed'), `实际 error=${broken2.error}`);
  assert.equal(parsePatches('[1,2,3]').patches.length, 0);
});

test('parsePatches: 模型只回一个对象（不是数组）也照样能用', () => {
  // 模型偶尔回 {"i":6,"t":"…"} 而不是 [{"i":6,"t":"…"}]。以前直接判 no_json_array，
  // 于是这一次调用的钱白花、正文一个字没动（applied=0）。内容都在，没理由扔掉。
  const one = parsePatches('{"i":6,"t":"改写后的一整段"}');
  assert.equal(one.error, null, `实际 error=${one.error}`);
  assert.deepEqual(one.patches, [{ i: 6, t: '改写后的一整段' }]);

  // 键名换一种也认（i / id / index、t / text）
  assert.deepEqual(parsePatches('{"index":2,"text":"丙"}').patches, [{ i: 2, t: '丙' }]);

  // 不是改写结果的对象、或根本不是 JSON：仍然老实报 no_json_array
  assert.equal(parsePatches('{"error":"太长了"}').error, 'no_json_array');
  assert.equal(parsePatches('{}').error, 'no_json_array');
  assert.equal(parsePatches('{不是 JSON}').error, 'no_json_array');
});

test('resolvePatches: 编号全落在选中集合内才直接用，否则回退相似度配对', () => {
  const units = buildUnits(AI_TEXT);
  const sel = units.slice(0, 3);

  // 1) 编号都在选中集合里 → 直接采用，不需要回退
  const good = sel.map((u) => ({ i: u.id, t: u.text + '。他走了。' }));
  const r1 = resolvePatches(sel, good);
  assert.equal(r1.how, 'numbered');
  assert.equal(r1.patches.length, 3);
  assert.equal(r1.unmatched.length, 0);

  // 2) 有编号落在集合外（模型按「数组第几项」从 0 开始编的情况）→ 必须回退，
  //    否则会把 A 段的改写填到 B 段。选中子集要从 id 非 0 处开始，才有区分度。
  const selTail = units.slice(3, 6);
  const shifted = selTail.map((u, k) => ({ i: k, t: u.text + '。他走了。' }));
  const r2 = resolvePatches(selTail, shifted);
  assert.equal(r2.how, 'similarity');
  assert.ok(r2.patches.every((p) => selTail.some((u) => u.id === p.i)), '回退后也只能落在选中集合内');

  // 3) 纯字符串数组 → 相似度配对
  const r3 = resolvePatches(sel, sel.map((u) => u.text + '。他走了。'));
  assert.equal(r3.how, 'similarity');
  assert.equal(r3.patches.length, 3);
  for (const p of r3.patches) assert.ok(sel.some((u) => u.id === p.i));

  // 4) 对不上的完全无关文本不该被硬塞进某一段
  const r4 = resolvePatches(sel, ['完全不相干的一句话。']);
  assert.equal(r4.patches.length, 0);
  assert.equal(r4.unmatched.length, 1);
});

test('applyPatches: 只改指定单元，其它段落逐字不动', () => {
  const units = buildUnits(AI_TEXT);
  const target = units[0];
  const others = paragraphs(AI_TEXT).filter((p) => p.index !== target.id);

  // 长度控制在 0.5~3 倍内，避免被 ratio 校验拒掉
  const newText = '很短的一句话。他把碗放下，走出去，外头在下雨。';
  const { text, applied, rejected } = applyPatches(AI_TEXT, units, [{ i: target.id, t: newText }]);
  assert.equal(rejected.length, 0);
  assert.equal(applied.length, 1);
  assert.ok(text.includes(newText));
  assert.ok(!text.includes(target.text), '被替换的原文段落不该残留');
  for (const p of others) {
    assert.ok(text.includes(p.text), `第 ${p.index} 段被误改了`);
  }
});

test('applyPatches: 拒绝未知单元 / 重复 / 空文本 / 长度越界', () => {
  const units = buildUnits(AI_TEXT);
  const t0 = units[0];
  const tooShort = '嗯。';
  const tooLong = '啊'.repeat(t0.words * 5 + 20);

  const r = applyPatches(AI_TEXT, units, [
    { i: 9999, t: '不存在的单元。' },
    { i: t0.id, t: tooShort },
    { i: t0.id, t: tooShort },
    { i: t0.id, t: tooLong },
    { i: t0.id, t: '' },
  ]);
  assert.equal(r.applied.length, 0);
  const whys = r.rejected.map((x) => String(x.why));
  assert.ok(whys.some((w) => w === 'unknown_unit'));
  assert.ok(whys.some((w) => w.startsWith('too_short')));
  assert.ok(whys.some((w) => w.startsWith('too_long')));
  assert.ok(whys.some((w) => w === 'empty_text'));
  assert.equal(r.text, AI_TEXT, '全部被拒时原文必须逐字不变');
});

test('applyPatches: 多单元替换按 start 倒序回填，偏移不漂移', () => {
  const units = buildUnits(AI_TEXT);
  if (units.length < 2) return;
  // 每个替换文本都保持在原文 0.5~3 倍之间，免得被 ratio 校验拒掉而测不到偏移逻辑
  const patches = units.map((u, i) => {
    const target = Math.max(6, Math.round(u.words * 1.1));
    let t = `${i}号替换：他把碗放下，走出去，外头在下雨，路上没什么人。`;
    while (t.length < target) t += '他又站了一会儿。';
    return { i: u.id, t };
  });
  const { text, applied, rejected } = applyPatches(AI_TEXT, units, patches);
  assert.equal(rejected.length, 0, `不该有拒绝：${JSON.stringify(rejected)}`);
  assert.equal(applied.length, units.length);
  for (const p of patches) assert.ok(text.includes(p.t), `单元 ${p.i} 的替换文本没落到成稿里`);
  // 成稿再分析不应报错，且分数不应上浮
  const after = analyze(text);
  assert.ok(after.score <= analyze(AI_TEXT).score + 1, '替换后分数不该反而升高');
});

test('savings: 只统计被选中段落的字数', () => {
  const units = buildUnits(AI_TEXT);
  const two = units.slice(0, 2);
  const sv = savings(AI_TEXT, units, two);
  assert.equal(sv.sentWords, two.reduce((a, u) => a + u.words, 0));
  assert.ok(sv.ratio > 0 && sv.ratio <= 1);
  assert.ok(sv.note.includes('省掉'));
});

// 有真实阳性样例时，额外钉一遍：重度 AI 味样例必须能产出单元，且重写后分数下降
test('真样例闭环：slop-xuanhuan 重写后 AI 味必须下降', { skip: !hasSlop }, () => {
  const text = readFileSync(SLOP, 'utf8');
  const before = analyze(text);
  const units = buildUnits(text);
  assert.ok(units.length >= 5, `阳性样例应命中多段，实际 ${units.length}`);

  // 用一段确定性的确定性改写模拟模型返回（删掉 span 里的高频词）
  const patches = units.slice(0, 5).map((u) => {
    let t = u.text;
    for (const s of u.spans) t = t.replace(s.text, '');
    t = t.replace(/[，,]{2,}/g, '，').replace(/^[，、。]+/, '');
    if (t.trim().length < 8) t = u.text.slice(0, Math.max(8, Math.floor(u.text.length * 0.6)));
    return { i: u.id, t: t.trim() };
  });
  const { text: after, applied } = applyPatches(text, units, patches);
  assert.ok(applied.length > 0, '至少应采纳一段');
  assert.ok(analyze(after).score <= before.score, `重写后 ${analyze(after).score} 应 ≤ 改写前 ${before.score}`);
});
