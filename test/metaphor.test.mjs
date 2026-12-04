/**
 * test/metaphor.test.mjs —— 「比喻连用」规则。
 *
 * 参考同类项目的量化口径：「比喻密度 ≤ 3 次/千字，且不连用；
 * 连续 2–3 句都带比喻（『他像猎豹。眼神似利刃。声音宛如寒风。』）= 比喻污染」。
 * 我们此前完全没有这一项 —— 实测「他像猎豹一样冲过来。眼神似利刃。声音宛如寒风。」
 * 只命中了 parallel_triple，比喻本身没被识别。
 *
 * 这条规则最容易犯的错是**误伤正常的文学比喻**，所以阈值与排除条件都是被真实样例教出来的：
 *   · 「好像有人来过」「他似乎明白了」是揣测，不是比喻 —— 必须排除
 *   · 正常小说里有「上线前夜是最像战场的一夜。曲线像一条随时会翻脸的河。」
 *     连续两句都带比喻，那是文采 —— 所以阈值定在**连续 3 句**，不是 2 句
 *
 * 运行：node --test test/metaphor.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { ruleMetaphorRun, analyze, RULE_CN } from '../lib/core/rules.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES = path.join(HERE, 'samples');

const hits = (t) => ruleMetaphorRun(t);

test('连续 3 句带比喻必须被抓到（参考口径的典型例子）', () => {
  const t = '他像猎豹一样冲过来。眼神似利刃。声音宛如寒风。';
  const spans = hits(t);
  assert.ok(spans.length >= 1, `应抓到一起比喻连用，实际 ${spans.length}`);
  assert.equal(spans[0].reasons[0].rule, 'metaphor_run');
});

test('连续 4 句升到 high 权重', () => {
  const t = '他像猎豹一样冲过来。眼神似利刃。声音宛如寒风。步伐如同鼓点。';
  const spans = hits(t);
  assert.ok(spans.length >= 1);
  assert.ok(spans[spans.length - 1].reasons[0].weight >= 0.8, '连得越长权重应越高');
});

test('只有 1 句有比喻：不报（单个比喻是好东西）', () => {
  assert.equal(hits('他像猎豹一样冲过来。然后他停下了。她走过去。').length, 0);
});

test('连续 2 句有比喻：不报（正常文学写法，阈值是 3）', () => {
  // 这句是真实样例里摘的：作者有文采，不是 AI 味
  const t = '上线前夜永远是职场里最像战场的一夜。咖啡凉了，监控大屏上的曲线像一条随时会翻脸的河。';
  assert.equal(hits(t).length, 0, '连续两句比喻属于正常写作，不能误判');
});

test('揣测语气的「好像 / 似乎」不算比喻', () => {
  for (const t of [
    '好像有人来过。好像门没锁。好像灯还亮着。',
    '他似乎明白了。她似乎很高兴。他似乎在犹豫。',
    '相似的情况发生过。类似的问题也有。',
  ]) {
    assert.equal(hits(t).length, 0, `「${t.slice(0, 14)}」是揣测/比较，不该判成比喻`);
  }
});

test('否定形式的「不像」不算比喻', () => {
  const t = '他一点也不像他父亲。这不像是个玩笑。那不像样。';
  assert.equal(hits(t).length, 0, '否定/反问不是比喻');
});

test('仓库里的 15 篇样例全部零误伤', () => {
  if (!existsSync(SAMPLES)) return;
  const bad = [];
  for (const f of readdirSync(SAMPLES).filter((x) => x.endsWith('.txt'))) {
    const r = analyze(readFileSync(path.join(SAMPLES, f), 'utf8'));
    const n = r.spans.filter((s) => (s.reasons || []).some((x) => x.rule === 'metaphor_run')).length;
    if (n > 0) bad.push(`${f}: ${n} 处`);
  }
  assert.deepEqual(bad, [], '这些样例被误伤了：\n' + bad.join('\n'));
});

test('规则名有中文翻译（面向人的文案不能出现英文）', () => {
  assert.ok(RULE_CN.metaphor_run, 'RULE_CN 缺少 metaphor_run');
  assert.ok(/[\u4e00-\u9fff]/.test(RULE_CN.metaphor_run), '中文名里应当有中文');
});

test('span 偏移量能精确切回原文', () => {
  const t = '他像猎豹一样冲过来。眼神似利刃。声音宛如寒风。';
  for (const s of hits(t)) {
    assert.equal(t.slice(s.start, s.end), s.text);
  }
});