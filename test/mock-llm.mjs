#!/usr/bin/env node
/**
 * mock-llm.mjs —— dsnovel 测试用的零依赖本地 mock LLM 服务。
 *
 * 只用 Node 内置模块（node:http / node:url / node:path）。禁止 npm install。
 *
 * 启动：
 *   node test/mock-llm.mjs --port 8123
 *   node test/mock-llm.mjs --port 8123 --fail 429          # 第一次请求返回 429，之后正常
 *   node test/mock-llm.mjs --port 8123 --fail 503 --fail-times 2
 *   node test/mock-llm.mjs --port 0                        # 随机端口（脚本内自测用）
 *
 * 端点：
 *   GET  /                            端点索引
 *   GET  /health                      {ok:true,...}
 *   GET  /__stats                     {requests,byPath,rateLimited,failed,...}（测试断言重试用）
 *   POST /__reset                     清空计数与已消耗的 fail 次数
 *   POST /v1/chat/completions         OpenAI 风格（支持 stream:true → SSE）
 *   POST /v1/completions              OpenAI legacy completions
 *   POST /v1/messages                 Anthropic 风格（支持 stream:true → SSE）
 *   POST /v1beta/models/:model:generateContent         Gemini 风格
 *   POST /v1beta/models/:model:streamGenerateContent   Gemini 风格 SSE
 *
 * 响应模式（确定性，永不随机）：
 *   - 若输入含 <SEG>...</SEG>：把每个 SEG 段做「去 AI 味」确定性替换后拼接输出。
 *   - 否则：把最后一条 user 文本包成 {"ok":true,"echo":"<原文>"} 输出。
 *
 * 额外调试开关（请求头，单次生效）：
 *   x-mock-fail: 500        这一次请求直接返回该状态码
 *   x-mock-delay: 120       人为延迟 120ms
 */

import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------- 去 AI 味规则

/** 多字套话先改写（顺序敏感：长短语必须在拆词删除之前）。 */
const PHRASE_RULES = [
  ['嘴角缓缓勾起一抹弧度', '笑了一下'],
  ['嘴角勾起一抹弧度', '笑了一下'],
  ['嘴角微微上扬', '笑了一下'],
  ['微微一笑道', '笑道'],
  ['微微一笑，', '笑了笑，'],
  ['微微一笑', '笑了笑'],
  ['微微一愣', '愣了一下'],
  ['微微点头', '点头'],
  ['微微摇头', '摇头'],
  ['缓缓开口', '开口'],
  ['缓缓说道', '说道'],
  ['轻轻说道', '说道'],
  ['心中涌起一股难以言喻的', '心里有点说不上来的'],
  ['心中涌起一股', '心里有点'],
  ['难以言喻的', '说不清的'],
  ['不由自主地', ''],
  ['下意识地', ''],
  ['这一刻，时间仿佛静止', '他停了一下'],
  ['时间仿佛静止', '他停了一下'],
  ['仿佛永远也不会停', '一直在下'],
  ['宛如一场倒流的雪', '像雪一样'],
  ['不可置信', '不敢相信'],
];

/** 副词/虚词删除。 */
const WORD_RULES = [
  '仿佛', '似乎', '犹如', '宛若', '缓缓地', '缓缓', '微微地', '微微',
  '轻轻地', '轻轻', '深深地', '深深', '淡淡地', '淡淡', '默默地', '默默',
  '静静地', '静静', '不禁', '忍不住', '瞬间', '刹那间',
];

/** 删除后常见的残句修补（顺序在 WORD_RULES 之后；规则自上而下依次生效，先后不可调换）。 */
const REPAIR_RULES = [
  [/的的/g, '的'],
  [/一笑道/g, '笑道'],
  [/一笑着/g, '笑着'],
  // 「嘴角勾起一抹弧度」被改写成「笑了一下」后，后文若还跟着「笑道」，会出现「笑了一下，笑道」叠字残句。
  // 必须排在 `一笑道 → 笑道` 之后，否则 `笑了一下，一笑道` 这一步匹配不到。
  [/笑了一下[，,]\s*笑道/g, '笑了一下，说'],
  [/笑了一下[，,]\s*笑着/g, '笑了一下，说'],
  [/地([，。！？])/g, '$1'],
];

const PUNCT_FIXES = [
  [/，{2,}/g, '，'],
  [/。{2,}/g, '。'],
  [/！{2,}/g, '！'],
  [/？{2,}/g, '？'],
  [/^[，、。；：\s]+/g, ''],
  [/[，、]\s*([。！？；：])/g, '$1'],
  [/[ \t]{2,}/g, ' '],
];

export function deAiText(input) {
  let out = String(input ?? '');
  for (const [from, to] of PHRASE_RULES) out = out.split(from).join(to);
  for (const w of WORD_RULES) out = out.split(w).join('');
  for (const [re, to] of REPAIR_RULES) out = out.replace(re, to);
  for (const [re, to] of PUNCT_FIXES) out = out.replace(re, to);
  out = out.trim();
  return out;
}

// ---------------------------------------------------------------- 小工具

export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  const cjk = (s.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/g) || []).length;
  const rest = s.length - cjk;
  return Math.max(1, cjk + Math.ceil(rest / 4));
}

function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : (p?.text ?? p?.content ?? p?.data ?? '')))
      .join('');
  }
  return String(content);
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function randId(prefix) {
  return prefix + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

const SEG_RE = /<SEG(?:\s[^>]*)?>([\s\S]*?)<\/SEG>/g;

/**
 * 决定本次响应正文（确定性）。
 * @returns {{content:string, mode:'segments'|'patches-json'|'compact-json'|'echo-json', segments:number}}
 */
export function buildMockContent(lastUserText) {
  const text = String(lastUserText ?? '');
  SEG_RE.lastIndex = 0;
  const segs = [];
  let m;
  while ((m = SEG_RE.exec(text)) !== null) segs.push(m[1]);
  if (segs.length > 0) {
    const repaired = segs.map((s) => deAiText(s));
    return { content: repaired.join('\n'), mode: 'segments', segments: segs.length };
  }
  // dsnovel patch 契约：user 里出现「单元 <n>」标记时，返回 [{i,t}] 的 JSON 数组，
  // 让 cli.mjs 的 parsePatches/applyPatches 闭环能被真实地端到端跑通。
  if (/单元\s*\d+/.test(text)) {
    const unitRe = /---\s*单元\s*(\d+)[^\n]*\n([\s\S]*?)(?=\n(?:（[上下]一段)|---\s*单元\s*\d+|\n请按契约返回|$)/g;
    const patches = [];
    let um;
    while ((um = unitRe.exec(text)) !== null) {
      const body = um[2].trim();
      if (!body) continue;
      patches.push({ i: Number(um[1]), t: deAiText(body) });
    }
    return { content: JSON.stringify(patches), mode: 'patches-json', segments: patches.length };
  }
  // semantic.mjs 的判定契约：user 里出现「段落 <n>（…）」标记时，
  // 返回 {items:[{i,exposition,filler,tell,why}]}，让 --deep 全链路能被端到端测。
  //
  // 分数按段落内容给个**可预期的**值（不是随机）：含「分为/境界/规则」这类
  // 设定词的判高分，其余给低分 —— 这样测试可以断言「模型判出说明文腔」。
  if (/段落\s*\d+\s*（/.test(text)) {
    const re = /---\s*段落\s*(\d+)（[^)]*）?---\n([\s\S]*?)(?=\n---\s*段落\s*\d+|$)/g;
    const items = [];
    let dm;
    while ((dm = re.exec(text)) !== null) {
      const i = Number(dm[1]);
      const body = dm[2].trim();
      const setting = /分为|境界|层次|规则|法则|体系|阶层|意味着|代表的/.test(body);
      const vivid = /[色光影声风雨云雷雪雾火]|仿佛|如同/.test(body);
      const tell = /(?:非常|十分|极度)(?:悲伤|愤怒|恐惧|开心)|意识到|明白了|命运/.test(body);
      items.push({
        i,
        exposition: setting && !vivid ? 8 : 1,
        filler: body.length < 30 ? 7 : 1,
        tell: tell ? 8 : 0,
        why: setting ? '在讲设定' : tell ? '直接下结论' : '尚可',
      });
    }
    if (items.length) {
      return { content: JSON.stringify({ items }), mode: 'judge-json', segments: items.length };
    }
  }
  // dsnovel compact 契约：整篇混排，模型回「改写后的段落文本」数组
  if (/要改的段落\s*\d+/.test(text)) {
    const re = /---\s*要改的段落\s*(\d+)[^\n]*\n([\s\S]*?)(?=\n---\s*要改的段落\s*\d+|\n（不要改）|\n请按契约返回|$)/g;
    const outTexts = [];
    let cm;
    while ((cm = re.exec(text)) !== null) {
      const body = cm[2].trim();
      if (body) outTexts.push(deAiText(body));
    }
    return { content: JSON.stringify(outTexts), mode: 'compact-json', segments: outTexts.length };
  }
  return { content: JSON.stringify({ ok: true, echo: text }), mode: 'echo-json', segments: 0 };
}

function chunkText(text, size = 8) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out.length ? out : [''];
}

// ---------------------------------------------------------------- 请求解析

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function oaiMessages(body) {
  if (Array.isArray(body?.messages)) return body.messages;
  if (typeof body?.prompt === 'string') return [{ role: 'user', content: body.prompt }];
  if (Array.isArray(body?.prompt)) return [{ role: 'user', content: body.prompt.join('\n') }];
  return [];
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') return textOf(messages[i].content);
  }
  if (messages.length) return textOf(messages[messages.length - 1]?.content);
  return '';
}

function geminiLastUserText(body) {
  const contents = Array.isArray(body?.contents) ? body.contents : [];
  for (let i = contents.length - 1; i >= 0; i -= 1) {
    const role = contents[i]?.role;
    if (role === 'user' || role == null) {
      const parts = Array.isArray(contents[i]?.parts) ? contents[i].parts : [];
      return parts.map((p) => textOf(p?.text)).join('');
    }
  }
  return '';
}

function anthropicLastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') return textOf(messages[i].content);
  }
  return '';
}

// ---------------------------------------------------------------- 错误体

function errorBody(kind, status) {
  if (kind === 'anthropic') {
    const type = status === 429 ? 'rate_limit_error' : status >= 500 ? 'api_error' : 'invalid_request_error';
    return { type: 'error', error: { type, message: messageFor(status) } };
  }
  if (kind === 'gemini') {
    return {
      error: {
        code: status,
        message: messageFor(status),
        status: status === 429 ? 'RESOURCE_EXHAUSTED' : status >= 500 ? 'INTERNAL' : 'INVALID_ARGUMENT',
      },
    };
  }
  return {
    error: {
      message: messageFor(status),
      type: status === 429 ? 'rate_limit_error' : status >= 500 ? 'server_error' : 'invalid_request_error',
      param: null,
      code: status === 429 ? 'rate_limit_exceeded' : status >= 500 ? 'internal_error' : 'bad_request',
    },
  };
}

function messageFor(status) {
  if (status === 429) return 'Rate limit reached for mock model. Please retry after a short delay.';
  if (status >= 500) return 'The server had an error while processing your request (mock failure).';
  if (status === 404) return 'Unknown endpoint on mock-llm.';
  return 'Invalid request to mock-llm.';
}

// ---------------------------------------------------------------- server

export function createMockLLM(options = {}) {
  const opts = {
    host: '127.0.0.1',
    port: 8123,
    failStatus: 0,
    failTimes: 1,
    delayMs: 0,
    chunkSize: 8,
    quiet: true,
    ...options,
  };

  const stats = {
    startedAt: new Date().toISOString(),
    total: 0, // 只统计真正打到 LLM 端点的请求（/health 这类管理端点不计入）
    management: 0,
    byPath: Object.create(null),
    byStatus: Object.create(null),
    rateLimited: 0,
    errors: 0,
    modeCounts: Object.create(null),
    requests: [],
  };
  let failRemaining = opts.failStatus ? (opts.failTimes === 0 ? Infinity : opts.failTimes) : 0;

  function reset() {
    stats.total = 0;
    stats.management = 0;
    stats.byPath = Object.create(null);
    stats.byStatus = Object.create(null);
    stats.rateLimited = 0;
    stats.errors = 0;
    stats.modeCounts = Object.create(null);
    stats.requests = [];
    failRemaining = opts.failStatus ? (opts.failTimes === 0 ? Infinity : opts.failTimes) : 0;
  }

  function record(entry) {
    stats.total += 1;
    stats.byPath[entry.path] = (stats.byPath[entry.path] || 0) + 1;
    stats.byStatus[String(entry.status)] = (stats.byStatus[String(entry.status)] || 0) + 1;
    if (entry.status === 429) stats.rateLimited += 1;
    if (entry.status >= 400) stats.errors += 1;
    if (entry.mode) stats.modeCounts[entry.mode] = (stats.modeCounts[entry.mode] || 0) + 1;
    stats.requests.push(entry);
    if (stats.requests.length > 500) stats.requests.shift();
  }

  /** 管理端点单独计数，避免污染「LLM 调用次数」断言。 */
  function recordManagement(p) {
    stats.management += 1;
    stats.byPath[p] = (stats.byPath[p] || 0) + 1;
  }

  function sendJSON(res, status, obj, extra = {}) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.length),
      ...extra,
    });
    res.end(body);
  }

  function sendError(res, status, kind, extra = {}) {
    sendJSON(res, status, errorBody(kind, status), { 'retry-after': '0', ...extra });
  }

  function sseHead(res, extra = {}) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      ...extra,
    });
  }

  /** 解析本次该用哪种 API 风格 + 输入文本。 */
  function classify(req, url) {
    const p = url.pathname;
    if (p === '/v1/chat/completions' || p === '/v1/completions') return 'openai';
    if (p === '/v1/messages') return 'anthropic';
    if (/^\/v1beta\/models\/[^:]+:(stream)?[Gg]enerateContent$/.test(p)) return 'gemini';
    return null;
  }

  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const p = url.pathname;
    const method = req.method || 'GET';
    const requestIndex = stats.total + 1;

    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', '*');
    res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
    res.setHeader('x-mock-llm', 'dsnovel-mock/1.0');
    res.setHeader('x-mock-request-index', String(requestIndex));

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // ---- 无副作用的管理端点
    if (p === '/health' || p === '/') {
      const body = {
        ok: true,
        service: 'dsnovel-mock-llm',
        version: '1.0.0',
        endpoints: [
          'POST /v1/chat/completions',
          'POST /v1/completions',
          'POST /v1/messages',
          'POST /v1beta/models/:model:generateContent',
          'POST /v1beta/models/:model:streamGenerateContent',
          'GET /health',
          'GET /__stats',
          'POST /__reset',
        ],
        failStatus: opts.failStatus || null,
        failRemaining: failRemaining === Infinity ? 'infinite' : failRemaining,
      };
      recordManagement(p);
      if (p === '/') {
        sendJSON(res, 200, body);
      } else {
        sendJSON(res, 200, { ok: true, service: body.service, version: body.version });
      }
      return;
    }

    if (p === '/__stats') {
      sendJSON(res, 200, { ...stats, failRemaining: failRemaining === Infinity ? 'infinite' : failRemaining });
      return;
    }

    if (p === '/__reset' && method === 'POST') {
      reset();
      sendJSON(res, 200, { ok: true, reset: true });
      return;
    }

    const kind = classify(req, url);
    if (!kind) {
      record({ path: p, method, status: 404, mode: null, at: new Date().toISOString() });
      sendError(res, 404, 'openai');
      return;
    }

    // ---- 限流 / 强制失败开关
    async function consumeFailure() {
      const forcedHeader = Number(req.headers['x-mock-fail'] || 0);
      if (Number.isFinite(forcedHeader) && forcedHeader >= 400) {
        record({ path: p, method, status: forcedHeader, mode: 'forced-header', at: new Date().toISOString() });
        if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
        sendError(res, forcedHeader, kind);
        return true;
      }
      if (failRemaining > 0) {
        if (failRemaining !== Infinity) failRemaining -= 1;
        const status = opts.failStatus || 429;
        record({ path: p, method, status, mode: 'fail-switch', at: new Date().toISOString() });
        if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
        sendError(res, status, kind);
        return true;
      }
      return false;
    }

    let body;
    let bodyError = null;
    try {
      body = await readBody(req);
    } catch (err) {
      body = {};
      bodyError = err;
    }

    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    // 限流开关先于请求体校验生效（真实网关也是先限流再解析）
    if (await consumeFailure()) return;

    if (bodyError) {
      record({ path: p, method, status: bodyError.statusCode || 400, mode: null, at: new Date().toISOString() });
      sendError(res, bodyError.statusCode || 400, kind);
      return;
    }

    const headerDelay = Number(req.headers['x-mock-delay'] || 0);
    if (Number.isFinite(headerDelay) && headerDelay > 0) {
      await new Promise((r) => setTimeout(r, headerDelay));
    }

    if (kind === 'openai') {
      return handleOpenAI(req, res, url, body, p, method);
    }
    if (kind === 'anthropic') {
      return handleAnthropic(req, res, url, body, p, method);
    }
    return handleGemini(req, res, url, body, p, method);
  }

  function handleOpenAI(req, res, url, body, p, method) {
    const messages = oaiMessages(body);
    const input = lastUserText(messages);
    const systemText = messages.filter((m) => m?.role === 'system').map((m) => textOf(m.content)).join('\n');
    const { content, mode, segments } = buildMockContent(input);
    const model = body?.model || 'mock-gpt-1';
    const id = randId('chatcmpl-');
    const created = nowSec();
    const promptTokens = estimateTokens(systemText + '\n' + messages.map((m) => textOf(m.content)).join('\n'));
    const completionTokens = estimateTokens(content);
    const extra = { 'x-mock-mode': mode, 'x-mock-segments': String(segments) };

    if (body?.stream === true) {
      record({ path: p, method, status: 200, mode: mode + '+stream', at: new Date().toISOString() });
      sseHead(res, extra);
      const w = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      w({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
      for (const piece of chunkText(content, opts.chunkSize)) {
        w({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
      }
      w({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens } });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    record({ path: p, method, status: 200, mode, at: new Date().toISOString() });
    if (p === '/v1/completions') {
      sendJSON(res, 200, {
        id: randId('cmpl-'),
        object: 'text_completion',
        created,
        model,
        choices: [{ text: content, index: 0, logprobs: null, finish_reason: 'stop' }],
        usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
      }, extra);
      return;
    }
    sendJSON(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content, refusal: null }, logprobs: null, finish_reason: 'stop' }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
      system_fingerprint: 'fp_mock_dsnovel',
    }, extra);
  }

  function handleAnthropic(req, res, url, body, p, method) {
    const input = anthropicLastUserText(body);
    const { content, mode, segments } = buildMockContent(input);
    const model = body?.model || 'claude-mock-1';
    const id = randId('msg_');
    const systemText = textOf(body?.system);
    const allMessages = (body?.messages || []).map((m) => textOf(m.content)).join('\n');
    const inputTokens = estimateTokens(systemText + '\n' + allMessages);
    const outputTokens = estimateTokens(content);
    const extra = { 'x-mock-mode': mode, 'x-mock-segments': String(segments) };

    if (body?.stream === true) {
      record({ path: p, method, status: 200, mode: mode + '+stream', at: new Date().toISOString() });
      sseHead(res, extra);
      const ev = (event, obj) => res.write(`event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`);
      ev('message_start', {
        type: 'message_start',
        message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 0 } },
      });
      ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      for (const piece of chunkText(content, opts.chunkSize)) {
        ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } });
      }
      ev('content_block_stop', { type: 'content_block_stop', index: 0 });
      ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: outputTokens } });
      ev('message_stop', { type: 'message_stop' });
      res.end();
      return;
    }

    record({ path: p, method, status: 200, mode, at: new Date().toISOString() });
    sendJSON(res, 200, {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text: content }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    }, extra);
  }

  function handleGemini(req, res, url, body, p, method) {
    const modelPart = p.match(/^\/v1beta\/models\/([^:]+):/)?.[1] || 'mock-gemini-1';
    const model = modelPart.replace(/^models\//, '');
    const input = geminiLastUserText(body);
    const { content, mode, segments } = buildMockContent(input);
    const sysText = (body?.systemInstruction?.parts || []).map((x) => textOf(x?.text)).join('');
    const allText = sysText + '\n' + (body?.contents || []).map((c) => (c?.parts || []).map((x) => textOf(x?.text)).join('')).join('\n');
    const promptTokens = estimateTokens(allText);
    const candidateTokens = estimateTokens(content);
    const extra = { 'x-mock-mode': mode, 'x-mock-segments': String(segments) };
    const payload = {
      candidates: [
        {
          content: { parts: [{ text: content }], role: 'model' },
          finishReason: 'STOP',
          index: 0,
          safetyRatings: [
            { category: 'HARM_CATEGORY_HARASSMENT', probability: 'NEGLIGIBLE' },
            { category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'NEGLIGIBLE' },
          ],
        },
      ],
      usageMetadata: {
        promptTokenCount: promptTokens,
        candidatesTokenCount: candidateTokens,
        totalTokenCount: promptTokens + candidateTokens,
      },
      modelVersion: model,
    };

    if (/:streamGenerateContent$/.test(p)) {
      record({ path: p, method, status: 200, mode: mode + '+stream', at: new Date().toISOString() });
      sseHead(res, extra);
      for (const piece of chunkText(content, opts.chunkSize)) {
        res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: piece }], role: 'model' }, index: 0 }], modelVersion: model })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '' }], role: 'model' }, finishReason: 'STOP', index: 0 }], usageMetadata: payload.usageMetadata, modelVersion: model })}\n\n`);
      res.end();
      return;
    }

    record({ path: p, method, status: 200, mode, at: new Date().toISOString() });
    sendJSON(res, 200, payload, extra);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      try {
        sendError(res, 500, 'openai');
      } catch {
        /* 连接可能已断开 */
      }
      if (!opts.quiet) console.error('[mock-llm] handler error:', err);
    });
  });

  return {
    server,
    stats,
    options: opts,
    reset,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(opts.port, opts.host, () => {
          const addr = server.address();
          resolve({
            port: addr.port,
            host: opts.host,
            url: `http://${opts.host}:${addr.port}`,
          });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    },
  };
}

/** 便捷入口：创建并监听。 */
export async function startMockLLM(options = {}) {
  const mock = createMockLLM(options);
  const info = await mock.listen();
  return { ...mock, ...info };
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const out = { host: '127.0.0.1', port: 8123, failStatus: 0, failTimes: 1, delayMs: 0, quiet: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.indexOf('=');
    const key = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    const next = () => (inline !== undefined ? inline : argv[++i]);
    if (key === '--port' || key === '-p') out.port = Number(next());
    else if (key === '--host') out.host = next();
    else if (key === '--fail') out.failStatus = Number(next()) || 429;
    else if (key === '--fail-times') out.failTimes = Number(next());
    else if (key === '--delay') out.delayMs = Number(next());
    else if (key === '--quiet' || key === '-q') out.quiet = true;
    else if (key === '--help' || key === '-h') out.help = true;
    else throw new Error(`unknown argument: ${raw}`);
  }
  return out;
}

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/**
 * `node --test` 会把 test/ 目录下的模块也当成测试文件跑；那种情况下绝不能自动起服务，
 * 否则测试进程会挂住不退出。Node 的测试子进程里带有 NODE_TEST_CONTEXT。
 */
function isTestRunnerChild() {
  return Boolean(process.env.NODE_TEST_CONTEXT) || process.env.NODE_ENV === 'test';
}

if (isMain() && !isTestRunnerChild()) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`dsnovel mock LLM

  node test/mock-llm.mjs [--port 8123] [--host 127.0.0.1]
                         [--fail 429] [--fail-times 1] [--delay 0] [--quiet]

端点：
  POST /v1/chat/completions     OpenAI（stream:true 走 SSE）
  POST /v1/completions          OpenAI legacy
  POST /v1/messages             Anthropic（stream:true 走 SSE）
  POST /v1beta/models/:m:generateContent        Gemini
  POST /v1beta/models/:m:streamGenerateContent  Gemini SSE
  GET  /health | GET /__stats | POST /__reset
`);
    process.exit(0);
  }
  const mock = await startMockLLM(opts);
  const url = mock.url;
  console.log(`[mock-llm] listening on ${url} (host=${opts.host}, port=${mock.port})`);
  console.log(`[mock-llm] fail switch: ${opts.failStatus || 'off'} (times=${opts.failTimes === 0 ? 'infinite' : opts.failTimes})`);
  console.log('[mock-llm] endpoints: /v1/chat/completions /v1/completions /v1/messages /v1beta/models/<model>:generateContent');
  const shutdown = async (sig) => {
    console.log(`[mock-llm] ${sig} received, closing...`);
    await mock.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
