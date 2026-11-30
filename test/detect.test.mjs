/**
 * detect.test.mjs —— 对 lib/core/analyze.mjs 的单元测试（零依赖：node:test + node:assert）。
 *
 * 被测接口：
 *   analyze(text, opts) → { score, stats, spans:[{start,end,severity,reasons:[{rule,weight,word?}],text}], suggestions }
 *   score 0~100，越高越像 AI 生成文本（0 = 干净的自然文，100 = 满屏 AI 腔）。
 *   level 分级阈值：score >= 70 'heavy' / >= 45 'medium' / >= 20 'light' / else 'clean'。
 *
 * 运行：
 *   node --test test/detect.test.mjs
 *   node --test "test/*.test.mjs"
 *
 * 样例分档（归口由 Lead 定义）：
 *   slop-*.txt   阳性档：刻意拉满 AI 味 → 断言 score ≥ 60（由 teammate slop-dev 产出）
 *   CONTROL-*.txt 阴性档：自然口语     → 断言 score ≤ 25
 *   其余 .txt     中性档：只断言「结构合法、spans 可 slice 回原文、score 落在 0~100、结果稳定」，
 *                 不断言分数高低（本任务自撰的 8 篇题材样例即属此档）
 *
 * 说明：lib/core/analyze.mjs 由 Lead 编写。文件不存在时全部用例以 skip 形式登记（骨架不报错），
 * 文件一落地，同样的断言立刻变成真跑。阳性档样例未产出时，对应用例同样 skip 而非 fail。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES_DIR = path.join(HERE, 'samples');
const ANALYZE_PATH = path.join(HERE, '..', 'lib', 'core', 'analyze.mjs');

// Lead 确认的 level 分级阈值（保持与此处同步）
const LEVEL_THRESHOLDS = [
  [70, 'heavy'],
  [45, 'medium'],
  [20, 'light'],
  [0, 'clean'],
];

// ---------------------------------------------------------------- 加载被测模块

let analyze = null;
let loadError = null;
try {
  const mod = await import(new URL('../lib/core/analyze.mjs', import.meta.url).href);
  const candidate =
    (typeof mod?.analyze === 'function' && mod.analyze) ||
    (typeof mod?.default === 'function' && mod.default) ||
    (typeof mod?.default?.analyze === 'function' && mod.default.analyze) ||
    null;
  if (candidate) analyze = candidate;
  else loadError = new Error('模块已存在但没有导出 analyze 函数（named export `analyze` 或 default function 皆可）');
} catch (err) {
  loadError = err;
}

const SKIP = analyze ? false : `lib/core/analyze.mjs 不可用：${loadError?.code || loadError?.message}`;

// ---------------------------------------------------------------- 样例装载

function readSamples() {
  const out = { slop: [], mid: [], control: [] };
  if (!fs.existsSync(SAMPLES_DIR)) return out;
  const files = fs.readdirSync(SAMPLES_DIR).filter((f) => f.endsWith('.txt')).sort();
  for (const f of files) {
    const entry = { name: f, text: fs.readFileSync(path.join(SAMPLES_DIR, f), 'utf8') };
    if (f.startsWith('CONTROL-')) out.control.push(entry);
    else if (f.startsWith('slop-')) out.slop.push(entry);
    else out.mid.push(entry);
  }
  return out;
}

const samples = readSamples();
const ALL_SAMPLES = [...samples.slop, ...samples.mid, ...samples.control];
const FIRST = samples.slop[0] ?? samples.mid[0] ?? samples.control[0] ?? null;

// 阳性档尚未落地时 skip，而不是让整份测试变红
const SKIP_NO_SLOP =
  samples.slop.length > 0 ? false : 'samples/slop-*.txt 尚未产出（阳性样例由 slop-dev 负责）';
const SKIP_NO_MID =
  samples.mid.length > 0 ? false : 'samples/ 下没有中性档样例';

// 内联的自然口语负样本（不依赖文件，长度短，用来兜住「人类随手写的字」这一档）
const NATURAL_INLINE = [
  '今天下班晚了，地铁上人不多，我坐着刷了会儿手机。到家煮了包面，加了两个蛋，有点咸，不过还行。',
  '我妈刚才打电话来问周末回不回去，我说再说吧，她说那你自己看着办。然后就聊了几句天气，挂了。',
].join('\n');

// 内联的「AI 味拉满」文本：不做断言，只在诊断里打印分数，
// 给 Lead 一个「饱和端能打到多少分」的可观测点（阳性档样例缺席时尤其有用）。
const SLOP_INLINE = [
  '他缓缓抬起头，嘴角勾起一抹若有若无的弧度，仿佛在这一刻，时间都为之凝固。',
  '她的眸子微微眯起，眼底深处闪过一丝难以言喻的情绪，宛如秋水长天，如同星辰坠入深海。',
  '那一刻，他终于明白，所谓成长，不是变得冷漠，而是学会在沉默中把眼泪咽回去。',
].join('\n');

// ---------------------------------------------------------------- 工具

function assertShape(result, label) {
  assert.ok(result && typeof result === 'object', `${label}: analyze 应返回对象`);
  assert.equal(typeof result.score, 'number', `${label}: score 应为 number`);
  assert.ok(Number.isFinite(result.score), `${label}: score 应为有限数`);
  assert.ok(result.score >= 0 && result.score <= 100, `${label}: score 应在 0~100，实际 ${result.score}`);
  assert.ok(Array.isArray(result.spans), `${label}: spans 应为数组`);
  assert.ok('stats' in result, `${label}: 应包含 stats`);
  assert.ok('suggestions' in result, `${label}: 应包含 suggestions`);
  return result;
}

function assertSpansIntegrity(result, text, label) {
  for (const [i, s] of result.spans.entries()) {
    const where = `${label} spans[${i}]`;
    assert.equal(typeof s.start, 'number', `${where}: start 应为 number`);
    assert.equal(typeof s.end, 'number', `${where}: end 应为 number`);
    assert.ok(Number.isInteger(s.start) && Number.isInteger(s.end), `${where}: start/end 应为整数`);
    assert.ok(s.start >= 0, `${where}: start(${s.start}) 不应为负`);
    assert.ok(s.end > s.start, `${where}: end(${s.end}) 应大于 start(${s.start})`);
    assert.ok(s.end <= text.length, `${where}: end(${s.end}) 不应超过原文长度(${text.length})`);

    const slice = text.slice(s.start, s.end);
    assert.ok(slice.length > 0, `${where}: text.slice(start,end) 不应为空`);
    assert.ok(text.includes(slice), `${where}: slice 应能在原文中找到`);
    if (typeof s.text === 'string') {
      assert.equal(s.text, slice, `${where}: s.text 应与 text.slice(start,end) 一致`);
    }
    // severity 接口未规定刻度：接受字符串标签，或 rules.mjs 的 SEVERITY 数值（0~1）
    const sevOk =
      typeof s.severity === 'string'
        ? s.severity.length > 0
        : typeof s.severity === 'number' && Number.isFinite(s.severity) && s.severity >= 0 && s.severity <= 1;
    assert.ok(sevOk, `${where}: severity 缺失或类型异常（实际 ${JSON.stringify(s.severity)}）`);
    assert.ok(Array.isArray(s.reasons), `${where}: reasons 应为数组`);
    for (const [j, r] of s.reasons.entries()) {
      assert.ok(r && typeof r === 'object', `${where} reasons[${j}]: 应为对象`);
      assert.equal(typeof r.rule, 'string', `${where} reasons[${j}]: rule 应为 string`);
      assert.equal(typeof r.weight, 'number', `${where} reasons[${j}]: weight 应为 number`);
    }
  }
}

// ---------------------------------------------------------------- 1. 阳性档（slop-*.txt）应高分

test('样例目录：阳性档齐备（samples/slop-*.txt ≥ 6 篇）', { skip: SKIP || SKIP_NO_SLOP }, () => {
  assert.ok(samples.slop.length >= 6, `samples/slop-*.txt 应 ≥6，实际 ${samples.slop.length}`);
  assert.ok(samples.control.length >= 1, 'samples/ 下应有至少 1 个 CONTROL-* 自然口语对照样本');
});

for (const s of samples.slop) {
  test(`阳性档高分：${s.name}（score ≥ 60）`, { skip: SKIP }, (t) => {
    const result = assertShape(analyze(s.text, {}), s.name);
    assertSpansIntegrity(result, s.text, s.name);
    t.diagnostic(`${s.name}: score=${result.score} spans=${result.spans.length} chars=${s.text.length}`);
    assert.ok(result.score >= 60, `${s.name}: 期望 score ≥ 60，实际 ${result.score}`);
  });
}

test('阳性档缺席时登记提示（骨架自检）', { skip: SKIP || (samples.slop.length ? false : undefined) }, () => {
  assert.ok(true, `已检出 ${samples.slop.length} 篇 slop-*.txt`);
});

// ---------------------------------------------------------------- 1b. 中性档：只校结构，不校高低分

test('中性档样例：结构合法 + spans 可 slice 回原文（不断言分数高低）',
  { skip: SKIP || SKIP_NO_MID }, (t) => {
    for (const s of samples.mid) {
      const result = assertShape(analyze(s.text, {}), s.name);
      assertSpansIntegrity(result, s.text, s.name);
      t.diagnostic(`${s.name}: score=${result.score} spans=${result.spans.length} chars=${s.text.length}`);
    }
  });

// ---------------------------------------------------------------- 2. 阴性档应低分

test('自然口语对照样本低分（score ≤ 25）', { skip: SKIP }, (t) => {
  const control = samples.control.filter((s) => s.name.startsWith('CONTROL-'));
  if (!control.length) {
    t.diagnostic('未找到 CONTROL-* 对照样本，跳过断言');
    return;
  }
  for (const s of control) {
    const result = assertShape(analyze(s.text, {}), s.name);
    assertSpansIntegrity(result, s.text, s.name);
    t.diagnostic(`${s.name}: score=${result.score} chars=${s.text.length}`);
    assert.ok(result.score <= 25, `${s.name}: 期望 score ≤ 25，实际 ${result.score}`);
  }
});

test('内联自然口语低分（score ≤ 25）', { skip: SKIP }, (t) => {
  const result = assertShape(analyze(NATURAL_INLINE, {}), 'NATURAL_INLINE');
  t.diagnostic(`NATURAL_INLINE: score=${result.score}`);
  assert.ok(result.score <= 25, `内联自然口语：期望 score ≤ 25，实际 ${result.score}`);
});

// ---------------------------------------------------------------- 3. spans 必须能 slice 回原文

test('spans 的 start/end 能与原文 slice 对上（全部样例）', { skip: SKIP }, (t) => {
  if (!ALL_SAMPLES.length) {
    t.diagnostic('samples/ 下没有 .txt，跳过');
    return;
  }
  let total = 0;
  for (const s of ALL_SAMPLES) {
    const result = assertShape(analyze(s.text, {}), s.name);
    assertSpansIntegrity(result, s.text, s.name);
    total += result.spans.length;
    // 记录顺序信息（不强制断言，供 Lead 参考）
    const sorted = result.spans.every((sp, i, arr) => i === 0 || arr[i - 1].start <= sp.start);
    t.diagnostic(`${s.name}: spans=${result.spans.length} sorted=${sorted}`);
  }
  assert.ok(total > 0, '样例上应当至少命中一些 spans（全部为 0 说明规则没生效）');
});

test('spans 不越界、不重叠（同一段文字内）', { skip: SKIP }, () => {
  if (!FIRST) return;
  const result = assertShape(analyze(FIRST.text, {}), FIRST.name);
  const spans = [...result.spans].sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i += 1) {
    assert.ok(spans[i].start >= spans[i - 1].end,
      `spans 重叠：[${spans[i - 1].start},${spans[i - 1].end}) 与 [${spans[i].start},${spans[i].end})（${FIRST.name}）`);
  }
});

// ---------------------------------------------------------------- 4. 边界输入不崩

test('空输入不崩', { skip: SKIP }, () => {
  const r = assertShape(analyze('', {}), 'empty');
  assert.equal(r.spans.length, 0, '空输入不应产生 spans');
  assert.equal(r.score, 0, `空输入 score 应为 0，实际 ${r.score}`);
  assert.equal(r.level, 'clean', `空输入 level 应为 clean，实际 ${r.level}`);
});

test('纯空白输入不崩', { skip: SKIP }, () => {
  const r = assertShape(analyze('   \n\t  ', {}), 'whitespace');
  assert.equal(r.score, 0);
});

test('纯 ASCII 英文输入不崩', { skip: SKIP }, () => {
  const text = 'The quick brown fox jumps over the lazy dog. It was a bright cold day in April, and the clocks were striking thirteen.';
  const r = assertShape(analyze(text, {}), 'ascii');
  assertSpansIntegrity(r, text, 'ascii');
});

test('超短输入（单字）不崩', { skip: SKIP }, () => {
  const r = assertShape(analyze('嗯', {}), 'single-char');
  assert.ok(r.score >= 0 && r.score <= 100);
});

test('emoji / 代理对输入不崩，且 spans 下标按 UTF-16 对齐', { skip: SKIP }, () => {
  const text = '他缓缓抬起头😀，仿佛看见了什么🚀，嘴角勾起一抹弧度。';
  const r = assertShape(analyze(text, {}), 'emoji');
  assertSpansIntegrity(r, text, 'emoji');
});

test('opts 省略或传 undefined 均不崩', { skip: SKIP }, () => {
  assertShape(analyze('他缓缓抬起头，仿佛看见了什么。'), 'no-opts');
  if (FIRST) assertShape(analyze(FIRST.text), `${FIRST.name}-no-opts`);
});

test('重复分析同一段文字结果稳定（score 一致）', { skip: SKIP }, () => {
  if (!FIRST) return;
  const a = analyze(FIRST.text, {});
  const b = analyze(FIRST.text, {});
  assert.equal(a.score, b.score, `score 不稳定：${a.score} vs ${b.score}`);
  assert.equal(a.spans.length, b.spans.length, 'spans 数量不稳定');
});

// ---------------------------------------------------------------- 5. level 与 score 的阈值一致性

test('level 与 score 的阈值一致（70/45/20）', { skip: SKIP }, (t) => {
  const probes = [
    ['', 'clean'],
    ['   ', 'clean'],
    // 内联自然口语只断言「低分」（见上一节 ≤25），这里让阈值推导来定 level，避免把 20~25 的边界写死
    [NATURAL_INLINE, null],
    [SLOP_INLINE, null],
  ];
  for (const s of ALL_SAMPLES) probes.push([s.text, null]);
  if (FIRST) probes.push([FIRST.text, null]);
  for (const [text, expected] of probes) {
    const r = analyze(text, {});
    const want = LEVEL_THRESHOLDS.find(([min]) => r.score >= min)[1];
    if (expected !== null) {
      assert.equal(r.level, expected, `level 期望 ${expected}，实际 ${r.level}（score=${r.score}）`);
    }
    assert.equal(r.level, want, `level=${r.level} 与 score=${r.score} 不符（阈值 70/45/20）`);
  }
  t.diagnostic('level 阈值一致性 OK（80/45/20 边界样例见诊断）');
});

// ---------------------------------------------------------------- 6. 报告（供 Lead 看阈值分布）

test('样例分数分布报告', { skip: SKIP }, (t) => {
  const rows = [];
  const band = (s) => (samples.slop.includes(s) ? 'slop' : samples.control.includes(s) ? 'ctrl' : 'mid ');
  for (const s of ALL_SAMPLES) {
    let score;
    let spans;
    let level;
    try {
      const r = analyze(s.text, {});
      score = r.score;
      spans = r.spans.length;
      level = r.level;
    } catch (err) {
      score = `THROW: ${err.message}`;
      spans = '-';
      level = '-';
    }
    rows.push(`[${band(s)}] ${s.name.padEnd(32)} score=${String(score).padStart(6)} level=${String(level).padEnd(6)} spans=${spans} chars=${s.text.length}`);
  }
  for (const [label, text] of [['INLINE-natural', NATURAL_INLINE], ['INLINE-slop', SLOP_INLINE]]) {
    const r = analyze(text, {});
    rows.push(`[inln] ${label.padEnd(32)} score=${String(r.score).padStart(6)} level=${String(r.level).padEnd(6)} spans=${r.spans.length} chars=${text.length}`);
  }
  t.diagnostic(`\n${rows.join('\n')}`);
});

test('analyze.mjs 缺失时给出明确提示（骨架自检）', () => {
  if (analyze) {
    assert.ok(true, 'analyze.mjs 已加载，无需 skip');
    return;
  }
  assert.ok(fs.existsSync(ANALYZE_PATH) === false || loadError,
    `analyze.mjs 存在但加载失败：${loadError?.message}`);
});
