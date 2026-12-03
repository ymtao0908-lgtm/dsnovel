/**
 * test/web-parity.test.mjs —— 单文件网页版与 Node 引擎必须算出同一个分。
 *
 * 为什么单独一条：web/dsnovel-web.html 是 tools/build-web.mjs 把 lib/ 里同一份
 * 代码拼接出来的。拼接过程要是漏了什么（比如某个规则函数没带上、strip 正则误伤），
 * 网页版就会和 CLI 悄悄算出不同的分 —— 而用户会以为「网页版说 40，CLI 说 81，
 * 到底信哪个」。所以每次生成完都拿全部样例对拍一遍，差一分就红。
 *
 * 运行：node --test test/web-parity.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

import { analyze } from '../lib/core/analyze.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(HERE, '..', 'web', 'dsnovel-web.html');
const SAMPLES = path.join(HERE, 'samples');

/** 从单文件 HTML 里抠出 script，在一个沙箱里跑起来，返回它的 analyze。 */
function loadWebAnalyze() {
  assert.ok(existsSync(WEB), '缺少 web/dsnovel-web.html，先跑 node tools/build-web.mjs');
  const html = readFileSync(WEB, 'utf8');
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'HTML 里没找到 <script>');

  // 网页版脚本会碰 DOM。给它一个最小桩，只为拿到 analyze。
  const noop = () => {};
  const fakeEl = () => ({
    value: '', textContent: '', innerHTML: '', style: {}, className: '',
    addEventListener: noop, focus: noop,
    scrollTop: 0, scrollLeft: 0,
  });
  const doc = {
    getElementById: () => fakeEl(),
    querySelector: () => fakeEl(),
    documentElement: { setAttribute: noop, getAttribute: () => 'light' },
    addEventListener: noop,
  };
  const sandbox = {
    document: doc,
    localStorage: { getItem: () => null, setItem: noop },
    console: { error: noop, log: noop, warn: noop },
    setTimeout: noop,
    clearTimeout: noop,
    Math, JSON, Number, String, Array, Object, RegExp, Date, Error, isNaN, parseInt, parseFloat,
    __captured: null,
  };

  // 把 analyze 挂到全局，便于取出。
  // 这里踩过坑：早期版本靠替换「脚本尾巴的 renderEmpty();})();」来注入，
  // 后来网页版尾部加了 ?demo= 处理，那条正则以 $ 锚定，匹配不上 → 替换静默失效，
  // __captured 永远是 null，测试报「typeof 不是 function」。
  // 现在改成在 IIFE 收尾的 })(); 之前插入，跟尾部内容解耦。
  const src = m[1];
  const TAIL = '})();';
  const at = src.lastIndexOf(TAIL);
  assert.ok(at !== -1, '脚本里找不到 IIFE 收尾 })();');
  const js = src.slice(0, at) + 'globalThis.__captured = analyze;\n' + src.slice(at);
  vm.createContext(sandbox);
  vm.runInContext(js, sandbox, { timeout: 15000 });
  assert.equal(typeof sandbox.__captured, 'function', '沙箱里没拿到 analyze');
  return sandbox.__captured;
}

const webAnalyze = loadWebAnalyze();

function samples() {
  if (!existsSync(SAMPLES)) return [];
  return readdirSync(SAMPLES)
    .filter((f) => f.endsWith('.txt'))
    .map((f) => ({ name: f, text: readFileSync(path.join(SAMPLES, f), 'utf8') }));
}

test('网页版 analyze 与 Node 版同分（全部样例）', () => {
  const list = samples();
  assert.ok(list.length >= 10, '样例不足，至少要有 10 篇才能真正对拍');
  const diffs = [];
  for (const { name, text } of list) {
    const a = analyze(text);
    const b = webAnalyze(text);
    if (a.score !== b.score) diffs.push(`${name}: node=${a.score} web=${b.score}`);
    assert.equal(b.level, a.level, `${name}: level 不一致`);
    assert.equal(b.spans.length, a.spans.length, `${name}: 命中 span 数不一致`);
  }
  assert.deepEqual(diffs, [], '分数不一致：\n' + diffs.join('\n'));
});

test('网页版对空文本与纯空白不崩', () => {
  for (const t of ['', '   ', '\n\n\n']) {
    const r = webAnalyze(t);
    assert.equal(r.score, 0);
    // 跨 vm 上下文拿回来的数组原型不同，用长度比较而不是 deepEqual
    assert.equal(r.spans.length, 0, '空文本不该有命中 span');
  }
});

test('网页版对超长文本（20 万字）能在合理时间内算完', () => {
  const base = samples()[0].text;
  const big = base.repeat(Math.ceil(200000 / base.length));
  const t0 = Date.now();
  const r = webAnalyze(big);
  const ms = Date.now() - t0;
  assert.ok(r.score >= 0 && r.score <= 100, '分数越界');
  assert.ok(ms < 8000, `20 万字耗时 ${ms}ms，太慢`);
});