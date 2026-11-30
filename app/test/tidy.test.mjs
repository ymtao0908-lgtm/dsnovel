/**
 * test/tidy.test.mjs —— lib/tidy.mjs 的测试。
 *
 * 为什么测试专门强调这几类内容（都是被实测缺陷教会的）：
 *  1. **每条规则必须能命中**：真样例 slop-xuanhuan.txt 排版很规矩，11 条规则全 0 命中，
 *     所以「在真样例上命中 0」完全不能证明规则是死代码 —— 必须另造乱样例逐条验证。
 *  2. **每条规则至少 3 个反例**：`3.14` / `2024.10.03` / `example.com` / `don't` / `？！`
 *     这类「看着像错其实没错」的写法一旦被改坏就是真实数据损坏。
 *  3. **真幂等**：`tidyText(tidyText(t).text).text === tidyText(t).text` 要用混合乱样例真跑断言，
 *     不是只写不断言 —— dash 的 `——`→`———`、ellipsis 的 `。..` 两类缺陷就是它抓到的。
 *  4. **count 必须等于该规则自己实际改的处数**：改对了却报 0 是用户一眼能看穿的缺陷。
 *
 * 单规则测试用 `only(id)`（关掉其余规则）而不是直接调导出的单函数：
 * 前者走的是真实流水线代码路径，能顺带验证「关掉别的规则不影响这一条的计数」。
 *
 * 运行：node --test test/tidy.test.mjs   （Node 24 下必须给具体文件路径）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tidyText, tidyReport, TIDY_RULES } from '../lib/tidy.mjs';

const E2 = '\u2026\u2026'; // ……
const REAL_SAMPLE = fileURLToPath(new URL('./samples/slop-xuanhuan.txt', import.meta.url));

/** 真样例：读得到才算，读不到就跳过（换机器也能跑）。 */
const realText = existsSync(REAL_SAMPLE) ? readFileSync(REAL_SAMPLE, 'utf8') : null;

const ALL_IDS = TIDY_RULES.map((r) => r.id);

/** 只开某一条规则，其余全关 —— 用来独立验证单条规则的行为与计数。 */
function only(id) {
  const enabled = {};
  for (const other of ALL_IDS) enabled[other] = other === id;
  return { enabled };
}

/** 单规则跑：返回 {text, count}。 */
function runOnly(id, src) {
  const r = tidyText(src, only(id));
  const c = r.changes.find((x) => x.id === id);
  return { text: r.text, count: c ? c.count : 0 };
}

/** 每条规则至少 3 个「改了就是错」的反例（单规则跑，必须 count 0 且文本不变）。 */
const COUNTER_EXAMPLES = {
  collapseSpaces: ['Hello world', '版本 v1.2', ' 前导缩进', '中文 与英文 abc'],
  trailingSpace: ['行尾没空格', '  前导有空格', 'a\tb', '中间 有空格'],
  blankLines: ['一段\n\n二段', '一段\n二段', '段首\n\n正文', '上下相连'],
  halfToFull: ['3.14', '2024.10.03', 'example.com', "don't", 'v1.2.3', 'https://a.b/c?q=1', 'Hello, world', '中文.NET', 'ABC'],
  quoteStyle: ["don't", "it's a test", 'x = "abc";', "Rock 'n' Roll", 'no quotes here'],
  ellipsis: ['e.g. 这样', '等..', '1..2', 'i.e. 即', '他说。'],
  dash: ['2024-10-03', 'well-known', '-5 度', 'a - b', '--flag'],
  spaceBeforePunct: ['中文，正常', 'code(x)', 'a,b', 'Hello, world', '他说。'],
  fullToHalfDigits: ['2024 年', 'abc', '中文', 'ABC'],
  dupPunct: ['？！', '！？', '……', '你好。', '，'],
  quotePairs: ['“成对”', '正常文本', '‘成对’', 'no quotes'],
};

/** 每条规则「应该被改对」的样例：证明它真能命中。 */
const SHOULD_FIRE = {
  collapseSpaces: '他说 了  一句    话',
  trailingSpace: '第一行   \n第二行\t\n',
  blankLines: '上段\n\n\n\n\n下段',
  halfToFull: '他说, 这样. 好吗? 真的!',
  quoteStyle: '他说\u0022你好\u0022。',
  ellipsis: '外面下雨了... 然后。。。 再\u2026 停',
  dash: '他停顿--然后走了',
  spaceBeforePunct: '他说 ，走吧',
  fullToHalfDigits: '２０２４年 ＡＢＣ',
  dupPunct: '真的！！ 好吧？？ 行。。',
  quotePairs: '他说“你好。',
};

/** 造一段「什么都乱」的混合样例，专门用来验幂等。 */
const MESSY = [
  '他说\u0022你好\u0022。。。 我来了... 真的！！',
  '２０２４年 3.14 版 example.com don\u0027t ？！ 好   吧',
  '',
  '',
  '',
  '收尾   ',
].join('\n');

// ─────────────────────────────────────────────────────────────
// 接口形状
// ─────────────────────────────────────────────────────────────

test('TIDY_RULES：11 条规则，顺序固定，id/name/desc/risk 齐备且 id 唯一', () => {
  assert.equal(TIDY_RULES.length, 11);
  const ids = TIDY_RULES.map((r) => r.id);
  assert.equal(new Set(ids).size, 11, 'id 不能重复');
  for (const r of TIDY_RULES) {
    assert.equal(typeof r.id, 'string');
    assert.equal(typeof r.name, 'string');
    assert.equal(typeof r.desc, 'string');
    assert.ok(r.risk === 'safe' || r.risk === 'careful', `${r.id} 的 risk 只能是 safe/careful`);
  }
  // 展示顺序 = 任务规定的顺序
  assert.deepEqual(ids, [
    'collapseSpaces', 'trailingSpace', 'blankLines', 'halfToFull', 'quoteStyle',
    'ellipsis', 'dash', 'spaceBeforePunct', 'fullToHalfDigits', 'dupPunct', 'quotePairs',
  ]);
});

test('tidyText 返回形状：text / changes / changedChars / before / after', () => {
  const r = tidyText('他说 ，好');
  assert.equal(typeof r.text, 'string');
  assert.ok(Array.isArray(r.changes));
  assert.equal(typeof r.changedChars, 'number');
  assert.ok(Array.isArray(r.before));
  assert.ok(Array.isArray(r.after));
});

test('changes 里每条规则都出现（改了 0 处也要有 count:0），samples ≤3 且每条 ≤40 字', () => {
  const r = tidyText(MESSY);
  for (const rule of TIDY_RULES) {
    const c = r.changes.find((x) => x.id === rule.id);
    assert.ok(c, `${rule.id} 必须出现在 changes 里`);
    assert.equal(c.name, rule.name);
    assert.equal(typeof c.count, 'number');
    assert.ok(c.count >= 0);
    assert.ok(Array.isArray(c.samples));
    assert.ok(c.samples.length <= 3, `${rule.id} 的 samples 最多 3 条`);
    for (const s of c.samples) {
      assert.ok(s.before.length <= 40, `${rule.id} sample.before 超 40 字`);
      assert.ok(s.after.length <= 40, `${rule.id} sample.after 超 40 字`);
      assert.notEqual(s.before, s.after, 'samples 里不应放没变化的片段');
      // 样本必须能单行显示：报告与界面都是一行一格，混进 \n 会把排版撑破
      // （实测 tidyReport 里引号规则的样本被撕成六行）。换行/制表符统一显示为 ⏎ / ⇥。
      assert.ok(!/[\r\n\t]/.test(s.before), `${rule.id} sample.before 里不能有原始换行/制表符`);
      assert.ok(!/[\r\n\t]/.test(s.after), `${rule.id} sample.after 里不能有原始换行/制表符`);
    }
  }
});

test('opts.enabled：缺省 = 开；显式 false 的规则不出现；全关则原样返回', () => {
  const off = tidyText('他说 ，好', only('nope-does-not-exist'));
  assert.equal(off.changes.length, 0, '全部关掉时 changes 应为空');
  assert.equal(off.text, '他说 ，好', '全部关掉时文本必须原样');
  assert.equal(off.changedChars, 0);

  // 只关一条：该条不出现，其它规则照常工作
  const enabled = {};
  for (const id of ALL_IDS) enabled[id] = true;
  enabled.spaceBeforePunct = false;
  const r = tidyText('他说 ，好', { enabled });
  assert.ok(!r.changes.some((c) => c.id === 'spaceBeforePunct'), '关掉的规则不能出现在 changes');
  assert.equal(r.changes.length, 10);
  // 这条同时钉住「标点前的空格只有 spaceBeforePunct 一个负责人」：
  // 关掉它以后，其它 10 条规则都不该去删 `他说 ，好` 里的那个空格（否则就是职责重叠）。
  assert.equal(r.text, '他说 ，好', '标点前的空格只由 spaceBeforePunct 负责');
  // 再确认这两件事确实分属两条规则：默认全开时，半角逗号既要转全角、前面的空格也要删净
  // （只关 spaceBeforePunct 时反而应保留空格 —— 见上面那条断言，所以这里必须用默认全开）
  assert.equal(tidyText('中文 ,标点').text, '中文，标点', '全开时半角逗号必须转全角且不留空格');
});

test('纯函数：不改动入参', () => {
  const src = '他说 ，好。。。';
  const copy = String(src);
  tidyText(src);
  assert.equal(src, copy, 'tidyText 不能改动传入的字符串');
});

// ─────────────────────────────────────────────────────────────
// 幂等（真跑断言）
// ─────────────────────────────────────────────────────────────

test('幂等：混合乱样例跑两遍结果完全一致', () => {
  const once = tidyText(MESSY).text;
  const twice = tidyText(once).text;
  assert.equal(twice, once, `不幂等：\n1st=${JSON.stringify(once)}\n2nd=${JSON.stringify(twice)}`);
});

test('幂等：真样例 slop-xuanhuan.txt 跑两遍结果一致', () => {
  if (!realText) return;
  const once = tidyText(realText).text;
  assert.equal(tidyText(once).text, once);
});

test('幂等：每条规则的命中样例都跑两遍', () => {
  for (const rule of TIDY_RULES) {
    const src = SHOULD_FIRE[rule.id];
    const once = tidyText(src).text;
    const twice = tidyText(once).text;
    assert.equal(twice, once, `${rule.id} 的样例不幂等：${JSON.stringify(once)} → ${JSON.stringify(twice)}`);
  }
});

test('幂等：随机拼 300 段乱文本，全部满足 f(f(x))===f(x)', () => {
  const pieces = [
    '他说\u0022你好\u0022', '。。。', '...', '！！', '２０２４', '3.14', 'example.com', "don't",
    '？！', '  ', '好   吧', '\n\n\n\n', '--', '中文，', '\u2026', '——', 'e.g.', '他说 ，好',
  ];
  let seed = 20241003;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let i = 0; i < 300; i++) {
    let s = '';
    const n = 1 + Math.floor(rnd() * 8);
    for (let k = 0; k < n; k++) s += pieces[Math.floor(rnd() * pieces.length)];
    const once = tidyText(s).text;
    assert.equal(tidyText(once).text, once, `第 ${i} 段不幂等：${JSON.stringify(s)} → ${JSON.stringify(once)}`);
  }
});

// ─────────────────────────────────────────────────────────────
// 每条规则：能命中（单规则跑）+ ≥3 反例不被改坏
// ─────────────────────────────────────────────────────────────

for (const rule of TIDY_RULES) {
  const plain = rule.id === 'quotePairs';

  test(`${rule.id}：能命中（count>0 且文本确实变了）`, () => {
    const src = SHOULD_FIRE[rule.id];
    if (plain) {
      // quotePairs 只报告不改：命中体现在 before（待人工确认的行）里，文本与 count 必须零变化
      const r = tidyText(src, only('quotePairs'));
      assert.ok(r.before.length >= 1, `quotePairs 应报告 ${JSON.stringify(src)} 的引号不配对`);
      assert.equal(r.text, src, 'quotePairs 不许改文本');
      assert.equal(r.changes.find((c) => c.id === 'quotePairs').count, 0);
      return;
    }
    const { text, count } = runOnly(rule.id, src);
    assert.ok(count > 0, `${rule.id} 在 ${JSON.stringify(src)} 上应当命中，实际 count=0`);
    assert.notEqual(text, src, `${rule.id} 报 count=${count} 但文本没变`);
  });

  test(`${rule.id}：≥3 个反例不被改坏`, () => {
    const list = COUNTER_EXAMPLES[rule.id];
    assert.ok(list.length >= 3, `${rule.id} 的反例不足 3 个`);
    for (const s of list) {
      const { text, count } = runOnly(rule.id, s);
      assert.equal(count, 0, `${rule.id} 不该改 ${JSON.stringify(s)}（实际 count=${count}）`);
      assert.equal(text, s, `${rule.id} 把 ${JSON.stringify(s)} 改成了 ${JSON.stringify(text)}`);
    }
  });
}

test('反例保护：全流水线也不许破坏 3.14 / 2024.10.03 / example.com / don\'t / ？！', () => {
  for (const s of ['3.14', '2024.10.03', 'example.com', "don't", '？！']) {
    assert.equal(tidyText(s).text, s, `全流水线把 ${JSON.stringify(s)} 改坏了`);
  }
  // 混在中文句子里同样不许动
  const mixed = '圆周率 3.14，日期 2024.10.03，网址 example.com，don\u0027t 是缩写，真的？！';
  const out = tidyText(mixed).text;
  for (const s of ['3.14', '2024.10.03', 'example.com', "don't", '？！']) {
    assert.ok(out.includes(s), `混排文本里 ${JSON.stringify(s)} 被改坏了：${JSON.stringify(out)}`);
  }
});

// ─────────────────────────────────────────────────────────────
// 重点：Lead 实测出的 4 个缺陷，逐条钉死
// ─────────────────────────────────────────────────────────────

test('缺陷①：quoteStyle 按奇偶交替，首个是开引号', () => {
  assert.equal(tidyText('他说\u0022你好\u0022。').text, '他说“你好”。');
  assert.equal(
    tidyText('他说\u0022你好\u0022然后就走了。她问\u0022谁\u0022?').text,
    '他说“你好”然后就走了。她问“谁”？',
  );
  // 第二处引号对仍然从开引号开始
  assert.equal(tidyText('A说\u0022一\u0022。B说\u0022二\u0022。').text, 'A说“一”。B说“二”。');
  // 单引号同理
  assert.equal(tidyText('他说\u0027好\u0027。').text, '他说‘好’。');
});

test('缺陷②：ellipsis 不被 halfToFull 拆坏', () => {
  const D = '外面下雨了... 她没说话。。。 然后\u2026 又\u2026 停';
  const out = tidyText(D).text;
  // 标点**后**的空格属于原作者停顿，本版一律保留（Lead 把「D 吞掉了 `...` 后面的空格」列为缺陷），
  // 所以这里期望四个 `……` 后面原有的空格都还在，只要求省略号本身正确。
  assert.equal(out, `外面下雨了${E2} 她没说话${E2} 然后${E2} 又${E2} 停`);
  assert.ok(!out.includes('。..'), '不能留下 「。..」残渣');
  assert.ok(!out.includes('。.'), '不能留下 「。.」残渣');
  // 。。。 必须是两个 …，不是三个也不是一个
  assert.equal(tidyText('他说。。。').text, `他说${E2}`);
  assert.equal(tidyText('他说\u2026').text, `他说${E2}`);
  assert.equal(tidyText(`他说${E2}`).text, `他说${E2}`);
  // 三连以上各种混搭
  for (const s of ['...', '。。。', '.。。', '。。.', '....']) {
    assert.equal(tidyText(`他说${s}`).text, `他说${E2}`, `${s} 应归一成 ……`);
  }
});

test('缺陷③：中文语境里行尾/非拉丁右侧的半角问号感叹号要转全角', () => {
  assert.equal(tidyText('她问\u0022谁\u0022?').text, '她问“谁”？');
  assert.equal(tidyText('真的!').text, '真的！');
  assert.equal(tidyText('你好?').text, '你好？');
  assert.equal(tidyText('走吧;').text, '走吧；');
  assert.equal(tidyText('原因:').text, '原因：');
  // 右侧是数字/字母时不转
  assert.equal(tidyText('3.14').text, '3.14');
  assert.equal(tidyText('2024.10.03').text, '2024.10.03');
  assert.equal(tidyText('example.com').text, 'example.com');
  // 行尾、换行前、全角标点前都要转
  assert.equal(tidyText('真的!\n下一行').text, '真的！\n下一行');
  assert.equal(tidyText('「好」?').text, '「好」？');
});

test('缺陷④：每条规则的 count 是自己实际改的处数（改对了不能报 0）', () => {
  const A = '他说, 我来了. 你好吗? 真的! 好吧: 就这样; (完)';
  const r = tidyText(A);
  const h = r.changes.find((c) => c.id === 'halfToFull');
  assert.ok(h.count > 0, 'halfToFull 改了文本却报 0');
  assert.equal(
    h.count,
    (A.match(/[,\.\?!:;()]/g) || []).length,
    'halfToFull.count 应当等于它真正替换的半角标点个数',
  );
  assert.equal(r.text, '他说， 我来了。 你好吗？ 真的！ 好吧： 就这样； （完）');
  // 单规则计数与全流水线计数一致（其它规则不该影响它的数字）
  assert.equal(runOnly('halfToFull', A).count, h.count);
  // 每条规则的 count 都不为负
  for (const c of r.changes) assert.ok(c.count >= 0, `${c.id} 的 count 为负`);
});

// ─────────────────────────────────────────────────────────────
// 组合标点 / 重复标点
// ─────────────────────────────────────────────────────────────

test('组合标点 ？！ 保留（不是重复笔误）', () => {
  assert.equal(tidyText('真的？！').text, '真的？！');
  assert.equal(tidyText('真的！？').text, '真的！？');
  assert.equal(runOnly('dupPunct', '真的？！').count, 0);
});

test('重复标点收敛：！！→！、？？→？、。。→。，但 …… 保留', () => {
  assert.equal(runOnly('dupPunct', '真的！！').text, '真的！');
  assert.equal(runOnly('dupPunct', '好吗？？').text, '好吗？');
  assert.equal(runOnly('dupPunct', '他，，').text, '他，');
  assert.equal(runOnly('dupPunct', '他。。').text, '他。');
  // 只有半角逗号重复时，dupPunct 不管（半角标点归 halfToFull，全流水线里才会收敛）
  assert.equal(runOnly('dupPunct', '他，,').text, '他，,');
  assert.equal(tidyText('他，,').text, '他，', '全流水线里 halfToFull + dupPunct 一起收敛');
  assert.equal(runOnly('dupPunct', `他${E2}`).text, `他${E2}`, '…… 不能被 dupPunct 收敛成单 …');
  assert.equal(tidyText('他。。。').text, `他${E2}`, '。。。 属于省略号，交给 ellipsis');
});

// ─────────────────────────────────────────────────────────────
// ellipsis / halfToFull 边界
// ─────────────────────────────────────────────────────────────

test('ellipsis：两点的缩写不是省略号，四点中文连续要收敛', () => {
  assert.equal(runOnly('ellipsis', '等等.. 停').text, '等等.. 停', '两个点不是省略号，不动');
  assert.equal(runOnly('ellipsis', 'e.g. 这样').text, 'e.g. 这样');
  assert.equal(tidyText('他说...').text, `他说${E2}`);
  assert.equal(tidyText('他。。..').text, `他${E2}`, '四点混搭也是省略号');
});

test('全流水线绝不产生 。.. / .。 类残渣', () => {
  for (const s of ['他说...', '他说.。.', '他说。。.', '他说...。', '他说。。..', '他说...哦']) {
    const out = tidyText(s).text;
    assert.ok(!/。\s*\./.test(out), `${JSON.stringify(s)} → ${JSON.stringify(out)} 产生残渣`);
    assert.ok(!/\.\s*。/.test(out), `${JSON.stringify(s)} → ${JSON.stringify(out)} 产生残渣`);
  }
});

test('halfToFull：单点该转就转，连续点一个都不碰', () => {
  assert.equal(runOnly('halfToFull', '他. 走').text, '他。 走');
  assert.equal(runOnly('halfToFull', '等等.. 停').text, '等等.. 停', '连续点是省略号候选，halfToFull 不碰');
  assert.equal(runOnly('halfToFull', '他说 ,好').text, '他说 ，好');
  assert.equal(runOnly('halfToFull', '1..2').text, '1..2');
});

// ─────────────────────────────────────────────────────────────
// 其它规则行为
// ─────────────────────────────────────────────────────────────

test('collapseSpaces：只压缩连续空白，不动汉字间单个空格与标点前后空格', () => {
  // 汉字之间的**单个**空格刻意保留（取舍见 lib/tidy.mjs 里 RE_MULTI_SPACE 的注释）：
  // 删它会伤到中英混排，且「2 空格先压 1 格、下一遍才删」会破坏幂等。
  assert.equal(runOnly('collapseSpaces', '他 说').text, '他 说');
  assert.equal(runOnly('collapseSpaces', '他   说').text, '他 说');
  // 连续空白（中英一视同仁）只压缩成一格，绝不删除
  assert.equal(runOnly('collapseSpaces', 'Hello   world').text, 'Hello world');
  assert.equal(runOnly('collapseSpaces', '他\t\t说').text, '他 说');
  // 标点前后的空格不归它管：spaceBeforePunct 负责「标点前」，标点后属于原作停顿
  assert.equal(runOnly('collapseSpaces', '中文 ，标点').text, '中文 ，标点');
  assert.equal(runOnly('collapseSpaces', '中文， 标点').text, '中文， 标点');
});

test('trailingSpace：删行尾空格并把 CRLF 归一为 LF', () => {
  assert.equal(runOnly('trailingSpace', '第一行   \n第二行').text, '第一行\n第二行');
  assert.equal(runOnly('trailingSpace', 'a\r\nb').text, 'a\nb');
  assert.equal(runOnly('trailingSpace', 'a\t\nb').text, 'a\nb');
});

test('blankLines：3 个以上连续换行压成一个空行（即 2 个 \\n）', () => {
  assert.equal(runOnly('blankLines', '上\n\n\n\n下').text, '上\n\n下');
  assert.equal(runOnly('blankLines', '上\n\n\n下').text, '上\n\n下');
  assert.equal(runOnly('blankLines', '上\n\n下').text, '上\n\n下', '正常空行不动');
});

test('spaceBeforePunct：删标点前空格', () => {
  assert.equal(runOnly('spaceBeforePunct', '他说 ，走吧').text, '他说，走吧');
  assert.equal(runOnly('spaceBeforePunct', '他说 。').text, '他说。');
  assert.equal(tidyText('他说 ，走吧').text, '他说，走吧', '全流水线里也不能被 collapseSpaces 抢先吃掉');
  assert.ok(tidyText('他说 ，走吧').changes.find((c) => c.id === 'spaceBeforePunct').count > 0);
});

test('fullToHalfDigits：全角数字字母转半角', () => {
  assert.equal(runOnly('fullToHalfDigits', '２０２４年').text, '2024年');
  assert.equal(runOnly('fullToHalfDigits', 'ＡＢＣ').text, 'ABC');
  assert.equal(runOnly('fullToHalfDigits', 'ａｂｃ').text, 'abc');
  assert.equal(runOnly('fullToHalfDigits', 'abc').text, 'abc');
});

test('dash：-- 与单个 — 都归一成 ——，已成对的不动', () => {
  assert.equal(runOnly('dash', '他停顿--然后走了').text, '他停顿——然后走了');
  assert.equal(runOnly('dash', '他停顿—然后').text, '他停顿——然后');
  assert.equal(runOnly('dash', '他说——好').text, '他说——好', '已成对的不动');
  assert.equal(runOnly('dash', '2024-10-03').text, '2024-10-03');
  assert.equal(runOnly('dash', '--flag').text, '--flag');
});

// ─────────────────────────────────────────────────────────────
// quotePairs：只报告、绝不改文本
// ─────────────────────────────────────────────────────────────

test('quotePairs：永远 count 0、绝不改文本，但能报告不配对', () => {
  const bad = '他说“你好。';
  const r = tidyText(bad, only('quotePairs'));
  const q = r.changes.find((c) => c.id === 'quotePairs');
  assert.equal(q.count, 0, 'quotePairs 不许改文本');
  assert.equal(q.reportOnly, true);
  // count 恒 0 无法区分「一处没发现」与「改不了」，故另给 found（发现几行待确认）
  assert.equal(q.found, 1, 'quotePairs 必须报告发现 1 行待人工确认');
  assert.equal(r.text, bad, 'quotePairs 不许改文本');
  assert.equal(r.before.length, 1, '应当报告 1 行引号不配对');
  assert.equal(r.before[0].line, 1);
  // 报告里要能体现
  const rep = tidyReport(bad);
  assert.ok(/引号/.test(rep), '报告里应有引号相关行');
  assert.ok(/人工确认|未发现不配对/.test(rep));
  // 成对的不该被报告为问题
  const good = tidyText('他说“你好”。', only('quotePairs'));
  assert.equal(good.before.length, 0);
  assert.equal(good.changes.find((c) => c.id === 'quotePairs').found, 0, '没问题时 found 必须是 0');
  assert.ok(/未发现不配对/.test(tidyReport('他说“你好”。')));
  // 可改的规则不该带 found，界面据此区分两种展示
  const other = tidyText(MESSY).changes.find((c) => c.id === 'ellipsis');
  assert.equal(other.found, undefined, '普通规则不该有 found 字段');
});

// ─────────────────────────────────────────────────────────────
// tidyReport
// ─────────────────────────────────────────────────────────────

test('tidyReport：每条规则一行 + 总计 + careful 规则进「人工再看一眼」', () => {
  const rep = tidyReport(MESSY);
  for (const rule of TIDY_RULES) {
    assert.ok(rep.includes(rule.name), `报告里应有 ${rule.name}`);
  }
  assert.ok(/本次共修正\s*\d+\s*处/.test(rep), '报告里应有总计行');
  assert.ok(rep.includes('人工再看一眼'), '应有「人工再看一眼」区块');
  // 报告里的总数应等于各规则 count 之和
  const total = tidyText(MESSY).changes.reduce((a, c) => a + c.count, 0);
  assert.ok(rep.includes(`本次共修正 ${total} 处`), '总计必须等于各规则 count 之和');
});

test('tidyReport：关掉的规则标「已关闭」；空输入不崩', () => {
  const rep = tidyReport('他说 ，好', { enabled: { spaceBeforePunct: false } });
  assert.ok(rep.includes('已关闭'), '关掉的规则应标注已关闭');
  assert.equal(typeof tidyReport(''), 'string');
  assert.ok(tidyReport('').length > 0);
});

// ─────────────────────────────────────────────────────────────
// 真样例：排版规矩 → 0 命中；0 命中不等于死代码
// ─────────────────────────────────────────────────────────────

test('真样例 slop-xuanhuan.txt：排版规矩，命中 0 属正常（不代表死代码）', () => {
  if (!realText) {
    console.log('  （真样例不在本机路径，跳过）');
    return;
  }
  const r = tidyText(realText);
  const hits = r.changes.filter((c) => c.count > 0);
  console.log(`  真样例 ${realText.length} 字，命中规则 ${hits.length}/11：`
    + (hits.length ? hits.map((c) => `${c.id}=${c.count}`).join(', ') : '（全 0）'));
  assert.equal(tidyText(r.text).text, r.text, '真样例必须幂等');
  // 真样例本来就规矩：改动必须极少（这里是「0 命中」也确实成立了）
  assert.ok(hits.length <= 1, `真样例不该被大改，实际命中了 ${hits.length} 条：${hits.map((c) => c.id).join(',')}`);
  assert.ok(!r.text.includes('。..'), '真样例不能被改坏');
  assert.ok(!/。\s*\./.test(r.text));
});
