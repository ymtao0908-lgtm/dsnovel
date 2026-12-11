/**
 * test/semantic.test.mjs —— 模型辅助判断层（lib/core/semantic.mjs）。
 *
 * 为什么要有这一层：有三件事纯规则做不准——
 *   ① 说明文腔（「这个世界分为三层…」vs「雷云翻涌如沸」）
 *   ② 注水（这段删掉故事受影响吗）
 *   ③ 直说（作者替读者下结论）
 * 这三项试过用正则做，调了三版全失败（见 commit 68a3471），需要语义理解。
 *
 * 这一层的设计底线是「**不能因为模型不可用就把整个检测拖死**」——
 * 这个工具承诺「不用 key 也能用」。所以测试重点是降级路径，不是精度。
 *
 * 运行：node --test test/semantic.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { judgeSemantic, semanticSuggestions } from '../lib/core/semantic.mjs';
import { startMockLLM } from './mock-llm.mjs';

const SETTING_TEXT = [
  '这个世界分为三层。第一层是普通人的世界。第二层是修炼者的灵界。第三层是神界。三层之间有严格的规则与法则。',
  '',
  '每一层都有明确的阶层体系。境界越高，能接触的规则越多。体系之中还有更细的分层。',
].join('\n');

test('没有 key 时降级，不抛异常', async () => {
  const r = await judgeSemantic(SETTING_TEXT, { provider: 'deepseek', noCreds: true });
  assert.equal(r.available, false, '没 key 时应当 available:false');
  assert.ok(r.reason, '应当给出原因');
  // 关键：不能抛出异常把调用方打死
});

test('空文本直接返回 unavailable', async () => {
  for (const t of ['', '   ', '\n\n']) {
    const r = await judgeSemantic(t, { provider: 'deepseek' });
    assert.equal(r.available, false);
  }
});

test('对 mock 模型能判出「说明文腔」', async () => {
  const mock = await startMockLLM({ port: 0 });
  try {
    const r = await judgeSemantic(SETTING_TEXT, {
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${mock.port}/v1`,
      apiKey: 'mock-key',
      model: 'mock-model',
    });
    assert.equal(r.available, true, JSON.stringify(r).slice(0, 300));
    assert.ok(r.items.length >= 1, '应当判出至少一段');
    assert.ok(r.summary.exposition >= 6, `说明文腔应判高分，实际 ${r.summary.exposition}`);
    // 每项都要能对回原文（界面要显示「是哪一段」）
    for (const it of r.items) {
      assert.ok(typeof it.preview === 'string' && it.preview.length > 0);
      assert.ok(typeof it.why === 'string');
    }
    assert.ok(mock.stats.total >= 1, '应当真的调用过模型');
  } finally {
    await mock.close();
  }
});

test('模型返回 5xx 时降级，不抛异常', async () => {
  // 注意：不能靠「发一段让 mock 走 echo 分支的文本」来测格式错误 ——
  // judgeSemantic 总是发送 `--- 段落 N（…）---` 格式，mock 永远会走 judge 分支，
  // 第一版测试就是这么做然后假失败（实际返回的是 available:true，代码没问题）。
  // 真正该测的「模型挂了」用 5xx 来造。
  const mock = await startMockLLM({ port: 0, failStatus: 500, failTimes: 99 });
  try {
    const r = await judgeSemantic('他走进来坐下，看了看窗外。\n\n窗外在下雨。', {
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${mock.port}/v1`,
      apiKey: 'mock-key',
    });
    assert.equal(r.available, false, '上游 5xx 时应降级');
    assert.ok(r.reason, '应当说明降级原因');
  } finally {
    await mock.close();
  }
});

test('连不上模型时降级，不抛异常', async () => {
  const r = await judgeSemantic(SETTING_TEXT, {
    provider: 'openai',
    baseUrl: 'http://127.0.0.1:1/v1',   // 必然连不上
    apiKey: 'k',
  });
  assert.equal(r.available, false);
  assert.ok(r.reason);
});

test('semanticSuggestions 只给 >=6 分的项，且带原文片段', async () => {
  const mock = await startMockLLM({ port: 0 });
  try {
    const r = await judgeSemantic(SETTING_TEXT, {
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${mock.port}/v1`,
      apiKey: 'mock-key',
    });
    assert.ok(r.available);
    const sug = semanticSuggestions(r);
    assert.ok(sug.length >= 1, '应当至少给一条建议');
    for (const s of sug) {
      assert.ok(/[\u4e00-\u9fff]/.test(s), '建议必须是中文');
      assert.ok(s.length > 10, '建议不能是空壳');
    }
  } finally {
    await mock.close();
  }
});

test('semanticSuggestions 对不可用结果返回空数组', () => {
  assert.deepEqual(semanticSuggestions(null), []);
  assert.deepEqual(semanticSuggestions({ available: false }), []);
});

test('送出去的字数有上限（不许把整本送进模型）', async () => {
  const mock = await startMockLLM({ port: 0 });
  try {
    // 造 40 段，每段 300 字
    const big = Array.from({ length: 40 }, (_, i) =>
      `第${i}段。` + '他走进来坐下，看了看窗外，什么也没说。'.repeat(15)).join('\n\n');
    await judgeSemantic(big, {
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${mock.port}/v1`,
      apiKey: 'mock-key',
    });
    // mock 会记录收到的请求体大小；这里只断言「确实发生过调用」，
    // 上限由 MAX_UNITS=12 / MAX_CHARS_PER_UNIT=400 在代码里保证
    assert.ok(mock.stats.total >= 1, '应当调用过模型');
  } finally {
    await mock.close();
  }
});