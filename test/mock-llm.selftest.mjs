/**
 * mock-llm 自测：零依赖，node:test + node:assert。
 * 直接 import createMockLLM（进程内起服务，用完即关），不走子进程。
 *
 * 运行：node --test test/mock-llm.selftest.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockLLM, startMockLLM, deAiText, buildMockContent, estimateTokens } from './mock-llm.mjs';

const SEG_PROMPT = [
  '你是中文小说润色器。请只输出改写后的片段，不要解释。',
  '<SEG>他仿佛看见了什么，缓缓抬起头，嘴角缓缓勾起一抹弧度，微微一笑道：“你来了。”</SEG>',
  '<SEG>雨微微下着，时间仿佛静止，他静静地站着，心中涌起一股难以言喻的情绪。</SEG>',
].join('\n');

async function withServer(options, fn) {
  const mock = await startMockLLM({ port: 0, quiet: true, ...options });
  try {
    return await fn(mock);
  } finally {
    await mock.close();
  }
}

test('GET /health 返回 ok', async () => {
  await withServer({}, async (mock) => {
    const res = await fetch(`${mock.url}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-mock-llm'), 'dsnovel-mock/1.0');
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.service, 'dsnovel-mock-llm');
  });
});

test('OpenAI /v1/chat/completions：无 SEG 时返回 {"ok":true,"echo":原文}，usage 齐全', async () => {
  await withServer({}, async (mock) => {
    const userText = '请把这段话改得不像 AI 写的：他缓缓地抬起头。';
    const res = await fetch(`${mock.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-gpt-1',
        messages: [
          { role: 'system', content: 'you are a polisher' },
          { role: 'user', content: userText },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(res.headers.get('x-mock-mode'), 'echo-json');
    const body = await res.json();
    assert.equal(body.object, 'chat.completion');
    assert.equal(body.model, 'mock-gpt-1');
    assert.match(body.id, /^chatcmpl-/);
    assert.equal(body.choices[0].message.role, 'assistant');
    assert.equal(body.choices[0].finish_reason, 'stop');
    assert.deepEqual(JSON.parse(body.choices[0].message.content), { ok: true, echo: userText });
    assert.ok(Number.isInteger(body.usage.prompt_tokens) && body.usage.prompt_tokens > 0);
    assert.ok(Number.isInteger(body.usage.completion_tokens) && body.usage.completion_tokens > 0);
    assert.equal(body.usage.total_tokens, body.usage.prompt_tokens + body.usage.completion_tokens);
  });
});

test('OpenAI：SEG 段做确定性「去 AI 味」替换，去掉了 仿佛/缓缓/微微', async () => {
  await withServer({}, async (mock) => {
    const res = await fetch(`${mock.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: SEG_PROMPT }] }),
    });
    const body = await res.json();
    assert.equal(res.headers.get('x-mock-mode'), 'segments');
    assert.equal(res.headers.get('x-mock-segments'), '2');
    const out = body.choices[0].message.content;
    for (const w of ['仿佛', '缓缓', '微微', '静静地', '难以言喻']) {
      assert.ok(!out.includes(w), `输出不应包含 AI 味词「${w}」，实际：${out}`);
    }
    assert.ok(out.includes('你来了'), '应当保留原意');
    assert.ok(out.split('\n').length === 2, '两个 SEG 段应输出两行');
  });
});

test('OpenAI：确定性（同输入两次响应完全一致）', async () => {
  await withServer({}, async (mock) => {
    const call = async () => {
      const res = await fetch(`${mock.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: SEG_PROMPT }] }),
      });
      const b = await res.json();
      return b.choices[0].message.content;
    };
    const a = await call();
    const b = await call();
    assert.equal(a, b);
    assert.equal(mock.stats.total, 2);
    assert.equal(mock.stats.modeCounts.segments, 2);
  });
});

test('OpenAI：messages content 为 parts 数组时也能取到文本', async () => {
  await withServer({}, async (mock) => {
    const res = await fetch(`${mock.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: [
          { role: 'user', content: [{ type: 'text', text: '前半段' }, { type: 'text', text: '后半段' }] },
        ],
      }),
    });
    const body = await res.json();
    assert.deepEqual(JSON.parse(body.choices[0].message.content), { ok: true, echo: '前半段后半段' });
  });
});

test('OpenAI：stream:true 返回 SSE，含 [DONE] 与最后一块 usage', async () => {
  await withServer({}, async (mock) => {
    const res = await fetch(`${mock.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: '你好世界' }] }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    const text = await res.text();
    const lines = text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
    assert.equal(lines.at(-1), '[DONE]');
    const chunks = lines.slice(0, -1).map((l) => JSON.parse(l));
    assert.equal(chunks[0].object, 'chat.completion.chunk');
    assert.equal(chunks[0].choices[0].delta.role, 'assistant');
    const joined = chunks.map((c) => c.choices[0].delta.content || '').join('');
    assert.deepEqual(JSON.parse(joined), { ok: true, echo: '你好世界' });
    const last = chunks.at(-1);
    assert.equal(last.choices[0].finish_reason, 'stop');
    assert.ok(last.usage.prompt_tokens > 0 && last.usage.completion_tokens > 0);
  });
});

test('Anthropic /v1/messages：返回体格式与真实 API 一致', async () => {
  await withServer({}, async (mock) => {
    const res = await fetch(`${mock.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-mock-1',
        max_tokens: 256,
        system: '你是编辑器',
        messages: [{ role: 'user', content: SEG_PROMPT }],
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.type, 'message');
    assert.equal(body.role, 'assistant');
    assert.match(body.id, /^msg_/);
    assert.equal(body.stop_reason, 'end_turn');
    assert.equal(body.stop_sequence, null);
    assert.equal(body.content[0].type, 'text');
    assert.ok(!body.content[0].text.includes('仿佛'));
    assert.ok(Number.isInteger(body.usage.input_tokens) && body.usage.input_tokens > 0);
    assert.ok(Number.isInteger(body.usage.output_tokens) && body.usage.output_tokens > 0);
    assert.equal(body.usage.output_tokens, estimateTokens(body.content[0].text));
  });
});

test('Anthropic：stream:true 返回标准事件序列', async () => {
  await withServer({}, async (mock) => {
    const res = await fetch(`${mock.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-mock-1', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'abc中文' }] }),
    });
    const text = await res.text();
    const events = text
      .split('\n\n')
      .filter(Boolean)
      .map((block) => {
        const evLine = block.split('\n').find((l) => l.startsWith('event: '));
        const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
        return { event: evLine?.slice(7), data: dataLine ? JSON.parse(dataLine.slice(6)) : null };
      });
    const names = events.map((e) => e.event);
    assert.equal(names[0], 'message_start');
    assert.equal(names[1], 'content_block_start');
    assert.ok(names.filter((n) => n === 'content_block_delta').length >= 1);
    assert.deepEqual(names.slice(-3), ['content_block_stop', 'message_delta', 'message_stop']);
    const joined = events
      .filter((e) => e.event === 'content_block_delta')
      .map((e) => e.data.delta.text)
      .join('');
    assert.deepEqual(JSON.parse(joined), { ok: true, echo: 'abc中文' });
    const start = events.find((e) => e.event === 'message_start').data;
    assert.ok(start.message.usage.input_tokens > 0);
    const delta = events.find((e) => e.event === 'message_delta').data;
    assert.equal(delta.delta.stop_reason, 'end_turn');
    assert.ok(delta.usage.output_tokens > 0);
  });
});

test('Gemini /v1beta/models/:model:generateContent：返回 candidates + usageMetadata', async () => {
  await withServer({}, async (mock) => {
    const res = await fetch(`${mock.url}/v1beta/models/gemini-2.0-flash:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: SEG_PROMPT }] }],
        systemInstruction: { parts: [{ text: 'polish this' }] },
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.modelVersion, 'gemini-2.0-flash');
    assert.equal(body.candidates[0].content.role, 'model');
    assert.equal(body.candidates[0].finishReason, 'STOP');
    assert.equal(body.candidates[0].index, 0);
    assert.equal(body.candidates[0].content.parts[0].text.split('\n').length, 2);
    assert.ok(!body.candidates[0].content.parts[0].text.includes('仿佛'));
    assert.ok(body.usageMetadata.promptTokenCount > 0);
    assert.ok(body.usageMetadata.candidatesTokenCount > 0);
    assert.equal(
      body.usageMetadata.totalTokenCount,
      body.usageMetadata.promptTokenCount + body.usageMetadata.candidatesTokenCount,
    );
  });
});

test('Gemini streamGenerateContent：SSE 块逐段返回', async () => {
  await withServer({}, async (mock) => {
    const res = await fetch(`${mock.url}/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: '一二三四五六七八九十' }] }] }),
    });
    const text = await res.text();
    const chunks = text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    assert.ok(chunks.length >= 2);
    const joined = chunks.map((c) => c.candidates[0].content.parts[0].text).join('');
    assert.deepEqual(JSON.parse(joined), { ok: true, echo: '一二三四五六七八九十' });
    assert.equal(chunks.at(-1).candidates[0].finishReason, 'STOP');
    assert.ok(chunks.at(-1).usageMetadata.promptTokenCount > 0);
  });
});

test('--fail 429：第一次限流、第二次成功，且错误体符合各自 API 风格', async () => {
  await withServer({ failStatus: 429, failTimes: 1 }, async (mock) => {
    const post = (path, body) =>
      fetch(`${mock.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const first = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(first.status, 429);
    assert.equal(first.headers.get('retry-after'), '0');
    const errBody = await first.json();
    assert.equal(errBody.error.type, 'rate_limit_error');
    assert.equal(errBody.error.code, 'rate_limit_exceeded');

    const second = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(second.status, 200);

    // Anthropic 风格 429 —— 用新服务验证（fail 只吃一次）
    const mock2 = await startMockLLM({ port: 0, quiet: true, failStatus: 429, failTimes: 1 });
    try {
      const r = await fetch(`${mock2.url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'c', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(r.status, 429);
      const b = await r.json();
      assert.equal(b.type, 'error');
      assert.equal(b.error.type, 'rate_limit_error');

      const r2 = await fetch(`${mock2.url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'c', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(r2.status, 200);
      assert.equal(mock2.stats.rateLimited, 1);
      assert.equal(mock2.stats.total, 2);
    } finally {
      await mock2.close();
    }

    assert.equal(mock.stats.total, 2);
    assert.equal(mock.stats.rateLimited, 1);
    assert.equal(mock.stats.byStatus['429'], 1);
    assert.equal(mock.stats.byStatus['200'], 1);
  });
});

test('Gemini 风格 429 错误体使用 RESOURCE_EXHAUSTED', async () => {
  await withServer({ failStatus: 429, failTimes: 1 }, async (mock) => {
    const res = await fetch(`${mock.url}/v1beta/models/gemini-2.0-flash:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    assert.equal(res.status, 429);
    const body = await res.json();
    assert.equal(body.error.code, 429);
    assert.equal(body.error.status, 'RESOURCE_EXHAUSTED');
  });
});

test('--fail 503 --fail-times 2：连续两次 5xx 后才成功（重试退避测试用）', async () => {
  await withServer({ failStatus: 503, failTimes: 2 }, async (mock) => {
    const call = () =>
      fetch(`${mock.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }),
      });
    assert.equal((await call()).status, 503);
    assert.equal((await call()).status, 503);
    assert.equal((await call()).status, 200);
    assert.equal(mock.stats.total, 3);
  });
});

test('请求头 x-mock-fail 可以单次强制状态码，不消耗 fail 次数', async () => {
  await withServer({}, async (mock) => {
    const r1 = await fetch(`${mock.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mock-fail': '500' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(r1.status, 500);
    const r2 = await fetch(`${mock.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(r2.status, 200);
  });
});

test('未知路径返回 404 JSON；坏 JSON 返回 400', async () => {
  await withServer({}, async (mock) => {
    const r404 = await fetch(`${mock.url}/v1/nope`, { method: 'POST', body: '{}' });
    assert.equal(r404.status, 404);
    assert.ok((await r404.json()).error.message);

    const r400 = await fetch(`${mock.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(r400.status, 400);
  });
});

test('/__stats 与 /__reset 可用于断言重试次数', async () => {
  await withServer({}, async (mock) => {
    await fetch(`${mock.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'a' }] }),
    });
    const s = await (await fetch(`${mock.url}/__stats`)).json();
    assert.equal(s.total, 1);
    assert.equal(s.requests.length, 1);
    assert.equal(s.requests[0].path, '/v1/chat/completions');
    await fetch(`${mock.url}/__reset`, { method: 'POST' });
    const s2 = await (await fetch(`${mock.url}/__stats`)).json();
    assert.equal(s2.total, 0);
  });
});

test('deAiText / buildMockContent 纯函数行为', () => {
  const out = deAiText('他仿佛看见了什么，缓缓抬起头，嘴角缓缓勾起一抹弧度，微微一笑道：“你来了。”');
  assert.ok(!out.includes('仿佛'));
  assert.ok(!out.includes('缓缓'));
  assert.ok(!out.includes('微微'));
  assert.ok(!out.includes('一笑道'), `残句「一笑道」应被修补，实际：${out}`);
  assert.ok(out.includes('你来了'));
  assert.ok(!out.includes('，，'));
  const out2 = deAiText('心中涌起一股难以言喻的情绪');
  assert.ok(!out2.includes('的的'), `不应出现「的的」，实际：${out2}`);
  assert.ok(!out2.includes('难以言喻'));
  assert.equal(deAiText(''), '');
  assert.equal(buildMockContent('没有任何标签').mode, 'echo-json');
  assert.equal(buildMockContent('<SEG>a缓缓b</SEG>').content, 'ab');
  assert.equal(buildMockContent('<SEG>a</SEG><SEG>b</SEG>').segments, 2);
});

test('createMockLLM 未 listen 时也能安全 close', async () => {
  const mock = createMockLLM({ port: 0 });
  assert.equal(mock.stats.total, 0);
  await mock.close();
});
