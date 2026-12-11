/**
 * test/web-demo.test.mjs —— 网页演示版的「示例文本」与「词频榜」必须自洽。
 *
 * 发现的两个真问题（都是看截图才发现的）：
 *   ① 页面里的示例文本是手抄节选（351 字 / 65 分），而 test/samples 里的样例是
 *      1252 字 / 83 分。README 却写「85 分」—— 三个数字互相对不上。
 *      修法：build-web 直接读样例文件，不再手抄。
 *   ② 「高频 AI 味词」把整句塞进了词条榜（「。那是少年不能认输的宿命。 ×2」）。
 *      根因是 `r.word || sp.text`：结构规则没有 word 字段，整段正文被当成一个词。
 *      修法：只收 lexicon:* 类且有 word、且长度 ≤12 的条目。
 *
 * 运行：node --test test/web-demo.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

import { analyze } from '../lib/core/analyze.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(HERE, '..', 'web', 'dsnovel-web.html');
const SAMPLE = path.join(HERE, 'samples', 'slop-xuanhuan.txt');

/** 取出网页脚本里写死的 DEMO_HIGH 文本。 */
function readDemoHigh() {
  assert.ok(existsSync(WEB), '缺少 web/dsnovel-web.html，先跑 node tools/build-web.mjs');
  const html = readFileSync(WEB, 'utf8');
  const m = html.match(/const DEMO_HIGH = ("[\s\S]*?");/);
  assert.ok(m, '页面里没找到 DEMO_HIGH');
  return JSON.parse(m[1]);
}

test('页面示例文本与 test/samples 的样例一致（分数必须对得上）', () => {
  if (!existsSync(SAMPLE)) return;
  const demo = readDemoHigh();
  const sample = readFileSync(SAMPLE, 'utf8').replace(/\r\n/g, '\n').trim();

  assert.equal(demo, sample, '页面示例应与样例文件逐字一致（构建时从文件读取，不该手抄）');

  const a = analyze(demo).score;
  const b = analyze(sample).score;
  assert.equal(a, b, `页面示例 ${a} 分 ≠ 样例 ${b} 分`);
});

test('页面示例的分数不是低分（demo 要能展示「重度 AI 味」）', () => {
  if (!existsSync(SAMPLE)) return;
  const s = analyze(readDemoHigh()).score;
  assert.ok(s >= 70, `示例文本只有 ${s} 分，展示不出「重度」；应 ≥70`);
});

test('README 里写的分数与页面示例一致', () => {
  const readme = readFileSync(path.join(HERE, '..', 'README.md'), 'utf8');
  const demoScore = analyze(readDemoHigh()).score;
  const m = readme.match(/(\d+)\s*分\s*\/\s*重度/);
  if (!m) return;                                   // README 没写具体分数就不校验
  assert.equal(Number(m[1]), demoScore,
    `README 说 ${m[1]} 分，页面示例实际 ${demoScore} 分`);
});

test('词频榜不含整句（结构规则不该进「高频词」）', () => {
  if (!existsSync(SAMPLE)) return;
  const html = readFileSync(WEB, 'utf8');
  const src = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const at = src.lastIndexOf('})();');
  const fakeEl = () => ({ value: '', textContent: '', innerHTML: '', style: {}, className: '',
    addEventListener() {}, focus() {}, scrollTop: 0, scrollLeft: 0 });
  const sandbox = {
    document: { getElementById: fakeEl, querySelector: fakeEl, querySelectorAll: () => [],
      documentElement: { setAttribute() {}, getAttribute: () => 'light' }, addEventListener() {},
      body: { appendChild() {} } },
    localStorage: { getItem: () => null, setItem() {} },
    console: { error() {}, log() {}, warn() {} },
    setTimeout() {}, clearTimeout() {},
    Math, JSON, Number, String, Array, Object, RegExp, Date, Error, isNaN, parseInt, parseFloat,
    URLSearchParams, location: { search: '' },
  };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(0, at) + 'globalThis.__x = analyze;\n' + src.slice(at), sandbox);

  const c = sandbox.__x(readFileSync(SAMPLE, 'utf8'));
  const words = [];
  for (const sp of c.spans) {
    for (const r of sp.reasons || []) {
      if (!String(r.rule || '').startsWith('lexicon:')) continue;
      if (r.word && r.word.length <= 12) words.push(r.word);
    }
  }
  const junk = words.filter((w) => /[。！？，；]/.test(w) || w.length > 8);
  assert.deepEqual(junk, [], '词频榜里混进了句子/过长片段：' + junk.join(' / '));
});
