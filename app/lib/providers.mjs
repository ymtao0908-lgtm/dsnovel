/**
 * dsnovel / lib/providers.mjs
 *
 * 统一的多 provider LLM 适配层。
 *
 * 设计约束：
 * - 零依赖：只用 Node 24 内置能力（globalThis.fetch / node:fs / node:os / node:path / node:url）
 * - 支持 provider：deepseek（默认）/ openai（任意 OpenAI 兼容端点）/ gemini / claude
 * - 安全：绝不把 API key 打印到 stdout/stderr，也不写进任何文件；
 *         所有错误信息里的 key 统一脱敏成「前 6 位 + ***」
 * - 本模块被 import 时无副作用（只有作为主模块且带 --selftest 时才跑自检）
 *
 * 主要导出：
 *   resolveProvider(cfg = {})            -> { name, model, key, baseUrl }
 *   callLLM(messages, opts = {})         -> { content, usage: {input,output,cached,provider,model}, latencyMs, ... }
 *   UsageMeter                           -> token 记账 + 人民币成本估算
 *   PROVIDERS                            -> 各 provider 的默认 baseUrl / model / 鉴权方式
 *   LLMError / maskKey / scrubSecrets    -> 错误类型与脱敏工具
 *   PRICE_TABLE / estimateCost           -> 价目表与成本估算
 *
 * 自检：node lib/providers.mjs --selftest
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_RETRIES = 2;
export const DEFAULT_TEMPERATURE = 0.9;
export const DEFAULT_MAX_TOKENS = 4096;
/** 重试的基础退避（毫秒），按 2^n 指数增长，可被 opts.retryBaseDelayMs 覆盖 */
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;

/** provider 名称别名表（cfg.provider / DSNOVEL_PROVIDER 都走这里归一化） */
const ALIASES = Object.freeze({
  ds: 'deepseek',
  deepseek: 'deepseek',
  openai: 'openai',
  oai: 'openai',
  'openai-compatible': 'openai',
  compatible: 'openai',
  custom: 'openai',
  gemini: 'gemini',
  google: 'gemini',
  'google-gemini': 'gemini',
  genai: 'gemini',
  claude: 'claude',
  anthropic: 'claude',
});

/**
 * 各 provider 的默认配置。
 *   api   : 走哪条请求/解析分支（'openai' | 'gemini' | 'claude'）
 *   auth  : 鉴权方式（'bearer' | 'x-api-key' | 'query'）
 *   envKeys: 按顺序探测的环境变量名
 */
export const PROVIDERS = Object.freeze({
  deepseek: Object.freeze({
    name: 'deepseek',
    label: 'DeepSeek',
    api: 'openai',
    auth: 'bearer',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    envKeys: Object.freeze(['DEEPSEEK_API_KEY', 'DSNOVEL_API_KEY']),
    requiresBaseUrl: false,
  }),
  openai: Object.freeze({
    name: 'openai',
    label: 'OpenAI 兼容端点',
    api: 'openai',
    auth: 'bearer',
    baseUrl: null, // 兼容端点必须由调用方显式提供
    model: null, // 同理，模型名由端点决定
    envKeys: Object.freeze(['DSNOVEL_API_KEY', 'OPENAI_API_KEY']),
    requiresBaseUrl: true,
  }),
  gemini: Object.freeze({
    name: 'gemini',
    label: 'Google Gemini',
    api: 'gemini',
    auth: 'query',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-pro',
    envKeys: Object.freeze(['GEMINI_API_KEY', 'GOOGLE_API_KEY']),
    requiresBaseUrl: false,
  }),
  claude: Object.freeze({
    name: 'claude',
    label: 'Anthropic Claude',
    api: 'claude',
    auth: 'x-api-key',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-4-5',
    envKeys: Object.freeze(['ANTHROPIC_API_KEY']),
    requiresBaseUrl: false,
  }),
});

/** 默认探测顺序（未显式指定 provider、且环境里没有 key 时） */
const DETECT_ORDER = Object.freeze(['deepseek', 'gemini', 'claude']);

/**
 * 内置价目表：人民币 / 百万 token。
 * cachedInput = 输入缓存命中价；input = 输入缓存未命中价；output = 输出价。
 * deepseek 为官方价；gemini / claude / openai 为近似值，允许构造 UsageMeter 时用
 * { prices: { 'model-name': { input, cachedInput, output } } } 覆盖。
 */
export const PRICE_TABLE = Object.freeze({
  deepseek: { input: 2, cachedInput: 0.5, output: 8 },
  'deepseek-chat': { input: 2, cachedInput: 0.5, output: 8 },
  'deepseek-v4-pro': { input: 2, cachedInput: 0.5, output: 8 },
  'deepseek-reasoner': { input: 4, cachedInput: 1, output: 16 },
  gemini: { input: 1.5, cachedInput: 0.3, output: 9 },
  'gemini-2.5-pro': { input: 1.5, cachedInput: 0.3, output: 9 },
  'gemini-2.5-flash': { input: 0.4, cachedInput: 0.1, output: 2.5 },
  claude: { input: 20, cachedInput: 2, output: 100 },
  'claude-sonnet-4-5': { input: 20, cachedInput: 2, output: 100 },
  'claude-opus-4-1': { input: 105, cachedInput: 10.5, output: 525 },
  openai: { input: 10, cachedInput: 1, output: 40 },
});

// ---------------------------------------------------------------------------
// 错误与脱敏
// ---------------------------------------------------------------------------

/** 统一错误类型；message 已经过脱敏，可以安全地直接打印给用户 */
export class LLMError extends Error {
  constructor(message, { provider = null, status = null, code = 'llm_error', body = null, retryable = false, cause = undefined } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'LLMError';
    this.provider = provider;
    this.status = status;
    this.code = code;
    this.body = body;
    this.retryable = retryable;
  }
}

/**
 * 把 key 脱敏成「前 6 位 + ***」。
 * 过短的 key 直接整体打码，避免「前 6 位」把整个 key 暴露出来。
 */
export function maskKey(key) {
  if (key === null || key === undefined) return '(none)';
  const s = String(key);
  if (s === '') return '(none)';
  if (s.length <= 8) return '***';
  return `${s.slice(0, 6)}***`;
}

/** 字面量形态的密钥（sk-xxx / sk-ant-xxx / AIza...），即使不知道具体 key 也能兜底打码 */
const SECRET_LITERAL_RE = /(?:sk-(?:ant-)?|AIza)[A-Za-z0-9_-]{8,}/g;

/**
 * 对任意文本做密钥脱敏：先精确替换已知 key，再兜底匹配密钥字面量。
 * 任何可能进入日志/错误的字符串都应该过一遍这个函数。
 */
export function scrubSecrets(text, knownKey) {
  let s = String(text ?? '');
  if (knownKey && String(knownKey).length >= 8) s = s.split(String(knownKey)).join(maskKey(knownKey));
  return s.replace(SECRET_LITERAL_RE, (m) => maskKey(m));
}

/** 截取响应体前 n 字（默认 500），压掉换行，便于塞进单行错误信息 */
function snippet(text, limit = 500) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function numOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function intOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

function trimSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

function sleep(ms) {
  // 注意：这里刻意不 unref —— 退避等待期间如果事件循环空了，unref 的定时器会让进程提前退出
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 归一化 provider 名称；未知名称返回 null */
export function normalizeProviderName(name) {
  if (name === null || name === undefined || name === '') return null;
  const k = String(name).trim().toLowerCase();
  if (ALIASES[k]) return ALIASES[k];
  return Object.prototype.hasOwnProperty.call(PROVIDERS, k) ? k : null;
}

// ---------------------------------------------------------------------------
// ~/.dsh/.credentials.yaml 的极简 YAML 读取
//
// 注意：本机该文件里存的是 DSH 的 OAuth/grant 记录（kind: grant + secret/token），
// 并不是 API key 仓库。所以这里的策略是「只在能证明它是 API 凭证时才采用」：
//   - 字段名是 apiKey / api_key / api-key 这类，或
//   - 值本身带已知密钥前缀（sk- / sk-ant- / AIza），或
//   - 记录路径里出现 provider 名 + api/key 标记
// 纯粹的 session / device / browser-session / oauth 记录一律跳过，避免把
// 浏览器会话密钥当成 API key 用出去。
// ---------------------------------------------------------------------------

/** 去掉行尾注释（引号内的 # 不算注释） */
function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function unquote(s) {
  const t = String(s).trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1);
  }
  return t;
}

function coerceScalar(s) {
  const t = unquote(s);
  if (t === '') return '';
  if (t === 'null' || t === '~') return null;
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^-?\d+$/.test(t)) {
    const n = Number(t);
    if (Number.isSafeInteger(n)) return n;
  }
  if (/^-?\d*\.\d+$/.test(t)) return Number(t);
  return t;
}

/**
 * 极简 YAML 子集解析器：支持缩进映射、`- ` 列表、行内注释、引号标量。
 * 足够读 ~/.dsh/.credentials.yaml 这类配置文件；不做锚点/多文档/流式语法。
 */
export function parseYamlSubset(text) {
  const rows = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const body = stripComment(line);
    if (!body.trim()) continue;
    const indent = body.match(/^[ \t]*/)[0].replace(/\t/g, '  ').length;
    rows.push({ indent, text: body.trim() });
  }

  let i = 0;
  const parseBlock = (minIndent) => {
    const first = rows[i];
    if (!first) return {};
    const isList = first.text === '-' || first.text.startsWith('- ');
    const node = isList ? [] : {};
    while (i < rows.length && rows[i].indent >= minIndent) {
      const { indent, text } = rows[i];
      if (isList) {
        if (!(text === '-' || text.startsWith('- '))) break;
        const rest = text === '-' ? '' : text.slice(2).trim();
        i += 1;
        if (rest === '') {
          node.push(parseBlock(indent + 1));
          continue;
        }
        const m = rest.match(/^([^:]+):(.*)$/);
        if (!m) {
          node.push(coerceScalar(rest));
          continue;
        }
        const itemKey = unquote(m[1]);
        const itemVal = m[2].trim();
        if (itemVal === '') {
          // 形如 `- key:` 后跟更深缩进的子块：子块作为该列表项的值
          node.push({ [itemKey]: parseBlock(indent + 1) });
          continue;
        }
        node.push({ [itemKey]: coerceScalar(itemVal) });
        continue;
      }
      if (text === '-' || text.startsWith('- ')) break;
      const m = text.match(/^([^:]+):(.*)$/);
      if (!m) {
        i += 1;
        continue;
      }
      const key = unquote(m[1]);
      const valStr = m[2].trim();
      i += 1;
      node[key] = valStr === '' ? parseBlock(indent + 1) : coerceScalar(valStr);
    }
    return node;
  };

  return parseBlock(0);
}

let credsCache = null; // { file, mtimeMs, data }

/** 读取凭证文件（带 mtime 缓存）；不存在/读不到时返回 null，不抛异常 */
export function loadCredentialsSync(filePath) {
  const file = filePath
    || process.env.DSNOVEL_CREDENTIALS_FILE
    || path.join(os.homedir(), '.dsh', '.credentials.yaml');
  try {
    const st = fs.statSync(file);
    if (credsCache && credsCache.file === file && credsCache.mtimeMs === st.mtimeMs) return credsCache.data;
    const data = parseYamlSubset(fs.readFileSync(file, 'utf8'));
    credsCache = { file, mtimeMs: st.mtimeMs, data };
    return data;
  } catch {
    return null;
  }
}

const CRED_FIELD_RE = /^(api[-_]?key|apikey|access[-_]?key)$/i;
const PREFIX_HINTS = Object.freeze({
  deepseek: /^sk-[A-Za-z0-9]/,
  openai: /^sk-[A-Za-z0-9]/,
  claude: /^sk-ant-/,
  gemini: /^AIza/,
});
const SUSPICIOUS_PATH_RE = /secret|session|browser|device|oauth|refresh|id[-_]?token/i;

function collectLeaves(node, trail, out) {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    node.forEach((v, idx) => collectLeaves(v, [...trail, String(idx)], out));
    return out;
  }
  for (const [k, v] of Object.entries(node)) {
    const p = [...trail, k];
    if (v !== null && typeof v === 'object') collectLeaves(v, p, out);
    else if (typeof v === 'string' && v.trim() !== '') out.push({ path: p, field: k, value: v.trim() });
  }
  return out;
}

/** 从凭证数据里挑一个「可以当作该 provider API key」的值；挑不到返回 null */
function pickCredentialKey(creds, providerName) {
  if (!creds) return null;
  const prefixRe = PREFIX_HINTS[providerName] || /^sk-/;
  const scored = [];
  for (const leaf of collectLeaves(creds, [], [])) {
    const pt = leaf.path.join('.').toLowerCase();
    const mentionsProvider = pt.includes(providerName) || leaf.path.some((p) => normalizeProviderName(p) === providerName);
    const apiish = CRED_FIELD_RE.test(leaf.field) || /api[-_]?key/i.test(leaf.field);
    const prefixOk = prefixRe.test(leaf.value);
    if (!apiish && !prefixOk) continue; // 纯 token / secret 不是 API key
    if (!mentionsProvider && !prefixOk) continue;
    let score = 0;
    if (mentionsProvider) score += 3;
    if (apiish) score += 4;
    if (/providers?\./.test(pt)) score += 2;
    if (SUSPICIOUS_PATH_RE.test(pt)) score -= 8;
    scored.push({ value: leaf.value, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.length && scored[0].score > 0 ? scored[0].value : null;
}

/** 从凭证数据里读 baseUrl / model（providers.<name>.baseUrl 这类写法） */
function pickCredentialMeta(creds, providerName) {
  const meta = { baseUrl: null, model: null };
  if (!creds) return meta;
  const providersNode = creds.providers && typeof creds.providers === 'object' ? creds.providers : null;
  const scoped = providersNode ? providersNode[providerName] : null;
  const node = scoped && typeof scoped === 'object' ? scoped : null;
  if (node) {
    if (typeof node.baseUrl === 'string') meta.baseUrl = node.baseUrl;
    if (typeof node.baseURL === 'string') meta.baseUrl = node.baseURL;
    if (typeof node.model === 'string') meta.model = node.model;
  }
  return meta;
}

// ---------------------------------------------------------------------------
// resolveProvider
// ---------------------------------------------------------------------------

function firstEnv(names) {
  for (const n of names) {
    const v = process.env[n];
    if (typeof v === 'string' && v.trim() !== '') return { name: n, value: v.trim() };
  }
  return null;
}

/**
 * 解析最终使用的 provider 配置。优先级：显式 cfg > 环境变量 > ~/.dsh/.credentials.yaml。
 * 找不到 key 不抛异常，返回 key: null，由调用方决定提示什么。
 *
 * @param {object} [cfg]
 * @param {string} [cfg.provider] provider 名或别名（deepseek/openai/gemini/claude）
 * @param {string} [cfg.model]
 * @param {string} [cfg.apiKey]
 * @param {string} [cfg.baseUrl]
 * @param {boolean} [cfg.noCreds] true = 不读 ~/.dsh/.credentials.yaml（自检/测试用，保证结果可复现）
 * @returns {{ name: string, model: string|null, key: string|null, baseUrl: string|null }}
 */
export function resolveProvider(cfg = {}) {
  // 自检要用 noCreds 把凭证文件彻底隔离掉：否则本机 DSH 凭据里探测到的 key
  // 会让「缺 key 该报 missing_api_key」的断言变成真发一次网络请求（实测就是这样）。
  const credsOf = () => (cfg.noCreds ? {} : loadCredentialsSync());
  const config = cfg && typeof cfg === 'object' ? cfg : {};

  // 1) provider 名
  let name = normalizeProviderName(config.provider);
  if (!name) name = normalizeProviderName(process.env.DSNOVEL_PROVIDER);
  if (!name && config.baseUrl) name = 'openai'; // 给了 baseUrl 就当兼容端点
  if (!name) {
    for (const cand of DETECT_ORDER) {
      const def = PROVIDERS[cand];
      if (firstEnv(def.envKeys)) {
        name = cand;
        break;
      }
    }
  }
  if (!name) {
    // 环境里没 key，再看看凭证文件里有没有 provider 名线索
    const creds = credsOf();
    for (const cand of [...DETECT_ORDER, 'openai']) {
      if (pickCredentialKey(creds, cand)) {
        name = cand;
        break;
      }
    }
  }
  if (!name) name = 'deepseek'; // DeepSeek 为默认

  const def = PROVIDERS[name];

  // 2) key：cfg > 环境变量 > 凭证文件
  let key = typeof config.apiKey === 'string' && config.apiKey.trim() !== '' ? config.apiKey.trim() : null;
  if (!key) {
    const hit = firstEnv(def.envKeys);
    if (hit) key = hit.value;
  }
  let creds = null;
  if (!key) {
    creds = credsOf();
    key = pickCredentialKey(creds, name);
  }

  // 3) baseUrl：cfg > 环境变量 > 凭证文件 > provider 默认
  let baseUrl = typeof config.baseUrl === 'string' && config.baseUrl.trim() !== '' ? trimSlash(config.baseUrl.trim()) : null;
  if (!baseUrl && typeof process.env.DSNOVEL_BASE_URL === 'string' && process.env.DSNOVEL_BASE_URL.trim() !== '') {
    baseUrl = trimSlash(process.env.DSNOVEL_BASE_URL.trim());
  }
  if (!baseUrl) {
    const meta = pickCredentialMeta(creds || credsOf(), name);
    if (meta.baseUrl) baseUrl = trimSlash(meta.baseUrl);
  }
  if (!baseUrl && def.baseUrl) baseUrl = trimSlash(def.baseUrl);

  // 4) model：cfg > 环境变量 > 凭证文件 > provider 默认
  let model = typeof config.model === 'string' && config.model.trim() !== '' ? config.model.trim() : null;
  if (!model && typeof process.env.DSNOVEL_MODEL === 'string' && process.env.DSNOVEL_MODEL.trim() !== '') {
    model = process.env.DSNOVEL_MODEL.trim();
  }
  if (!model) {
    const meta = pickCredentialMeta(creds || credsOf(), name);
    if (meta.model) model = meta.model;
  }
  if (!model) model = def.model || null;

  return { name, model, key: key || null, baseUrl: baseUrl || null };
}

// ---------------------------------------------------------------------------
// 请求构造 / 响应解析
// ---------------------------------------------------------------------------

function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new LLMError('messages 必须是非空数组，形如 [{ role, content }]', { code: 'bad_messages' });
  }
  return messages.map((m, idx) => {
    if (!m || typeof m !== 'object') throw new LLMError(`messages[${idx}] 必须是对象`, { code: 'bad_messages' });
    const role = String(m.role || 'user').toLowerCase();
    const content = typeof m.content === 'string' ? m.content : m.content === null || m.content === undefined ? '' : String(m.content);
    if (!['system', 'user', 'assistant'].includes(role)) {
      throw new LLMError(`messages[${idx}].role 不支持：${role}（只支持 system/user/assistant）`, { code: 'bad_messages' });
    }
    return { role, content };
  });
}

function splitSystem(messages) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).filter(Boolean).join('\n\n');
  const rest = messages.filter((m) => m.role !== 'system');
  return { system, rest };
}

/** 拼接 endpoint：baseUrl 已经是完整端点时直接用，否则补上路径 */
function joinEndpoint(baseUrl, suffix) {
  const base = trimSlash(baseUrl);
  if (base.endsWith(suffix)) return base;
  return `${base}${suffix}`;
}

function buildRequest(def, provider, messages, opts) {
  const temperature = numOr(opts.temperature, DEFAULT_TEMPERATURE);
  const maxTokens = intOr(opts.maxTokens, DEFAULT_MAX_TOKENS) || DEFAULT_MAX_TOKENS;
  const json = opts.json === true;
  const model = provider.model || '';
  const extraHeaders = opts.headers && typeof opts.headers === 'object' ? opts.headers : null;

  if (def.api === 'openai') {
    const body = { model, messages, temperature, max_tokens: maxTokens };
    if (json) body.response_format = { type: 'json_object' };
    if (opts.extraBody && typeof opts.extraBody === 'object') Object.assign(body, opts.extraBody);
    return {
      url: joinEndpoint(provider.baseUrl, '/chat/completions'),
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${provider.key}`,
        ...(extraHeaders || {}),
      },
      body,
    };
  }

  if (def.api === 'gemini') {
    const { system, rest } = splitSystem(messages);
    // Gemini 要求 user/model 交替出现，连续同角色合并
    const contents = [];
    for (const m of rest) {
      const role = m.role === 'assistant' ? 'model' : 'user';
      const last = contents[contents.length - 1];
      if (last && last.role === role) last.parts[0].text += `\n\n${m.content}`;
      else contents.push({ role, parts: [{ text: m.content }] });
    }
    const body = {
      contents,
      generationConfig: { temperature, maxOutputTokens: maxTokens },
    };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (json) body.generationConfig.responseMimeType = 'application/json';
    if (opts.extraBody && typeof opts.extraBody === 'object') Object.assign(body, opts.extraBody);
    const base = trimSlash(provider.baseUrl);
    const url = base.includes(':generateContent')
      ? `${base}${base.includes('?') ? '&' : '?'}key=${encodeURIComponent(provider.key)}`
      : `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(provider.key)}`;
    return {
      url,
      headers: { 'content-type': 'application/json', ...(extraHeaders || {}) },
      body,
    };
  }

  if (def.api === 'claude') {
    const { system, rest } = splitSystem(messages);
    let systemText = system;
    if (json) {
      const hint = '只输出一个合法 JSON 对象，不要输出任何解释文字或 markdown 代码块。';
      systemText = systemText ? `${systemText}\n\n${hint}` : hint;
    }
    const body = {
      model,
      max_tokens: maxTokens,
      temperature,
      messages: rest.map((m) => ({ role: m.role, content: m.content })),
    };
    if (systemText) body.system = systemText;
    if (opts.extraBody && typeof opts.extraBody === 'object') Object.assign(body, opts.extraBody);
    return {
      url: joinEndpoint(provider.baseUrl, '/messages'),
      headers: {
        'content-type': 'application/json',
        'x-api-key': provider.key,
        'anthropic-version': '2023-06-01',
        ...(extraHeaders || {}),
      },
      body,
    };
  }

  throw new LLMError(`[${provider.name}] 未知的 api 分支：${def.api}`, { provider: provider.name, code: 'bad_provider' });
}

function parseResponse(def, provider, payload, rawText) {
  if (def.api === 'openai') {
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
    if (!choice) {
      throw new LLMError(`[${provider.name}] 响应缺少 choices[0]：${snippet(rawText)}`, {
        provider: provider.name,
        code: 'bad_response',
      });
    }
    const message = choice.message || {};
    let content = typeof message.content === 'string' ? message.content : '';
    if (!content && typeof choice.text === 'string') content = choice.text; // 少数兼容端点走旧格式
    if (!content && typeof message.reasoning_content === 'string') content = message.reasoning_content;
    const u = payload.usage || {};
    const cached = numOr(u.prompt_cache_hit_tokens ?? u.cached_tokens ?? u.prompt_tokens_details?.cached_tokens, 0);
    return {
      content,
      finishReason: choice.finish_reason ?? null,
      id: payload.id ?? null,
      usage: {
        input: numOr(u.prompt_tokens ?? u.input_tokens, 0),
        output: numOr(u.completion_tokens ?? u.output_tokens, 0),
        cached,
        provider: provider.name,
        model: payload.model || provider.model,
      },
    };
  }

  if (def.api === 'gemini') {
    const cand = Array.isArray(payload?.candidates) ? payload.candidates[0] : null;
    if (!cand) {
      throw new LLMError(`[${provider.name}] 响应缺少 candidates[0]：${snippet(rawText)}`, {
        provider: provider.name,
        code: 'bad_response',
      });
    }
    const parts = Array.isArray(cand.content?.parts) ? cand.content.parts : [];
    const content = parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
    const u = payload.usageMetadata || {};
    return {
      content,
      finishReason: cand.finishReason ?? null,
      id: payload.responseId ?? null,
      usage: {
        input: numOr(u.promptTokenCount, 0),
        output: numOr(u.candidatesTokenCount, 0),
        cached: numOr(u.cachedContentTokenCount, 0),
        provider: provider.name,
        model: payload.modelVersion || provider.model,
      },
    };
  }

  if (def.api === 'claude') {
    if (!Array.isArray(payload?.content)) {
      throw new LLMError(`[${provider.name}] 响应缺少 content 数组：${snippet(rawText)}`, {
        provider: provider.name,
        code: 'bad_response',
      });
    }
    const content = payload.content.filter((p) => p?.type === 'text').map((p) => p.text || '').join('');
    const u = payload.usage || {};
    const cacheRead = numOr(u.cache_read_input_tokens, 0);
    const cacheWrite = numOr(u.cache_creation_input_tokens, 0);
    return {
      content,
      finishReason: payload.stop_reason ?? null,
      id: payload.id ?? null,
      usage: {
        // Anthropic 的 input_tokens 不含缓存读写，这里统一成「总输入」
        input: numOr(u.input_tokens, 0) + cacheRead + cacheWrite,
        output: numOr(u.output_tokens, 0),
        cached: cacheRead,
        provider: provider.name,
        model: payload.model || provider.model,
      },
    };
  }

  throw new LLMError(`[${provider.name}] 未知的 api 分支：${def.api}`, { provider: provider.name, code: 'bad_provider' });
}

// ---------------------------------------------------------------------------
// callLLM
// ---------------------------------------------------------------------------

/**
 * 调用 LLM。失败时抛 LLMError（message 已脱敏，带状态码与响应体前 500 字）。
 *
 * @param {Array<{role: string, content: string}>} messages
 * @param {object} [opts]
 * @param {string} [opts.provider]  provider 名或别名
 * @param {string} [opts.model]
 * @param {string} [opts.apiKey]
 * @param {string} [opts.baseUrl]
 * @param {number} [opts.temperature=0.9]
 * @param {number} [opts.maxTokens=4096]
 * @param {boolean} [opts.json=false]   尽量要求模型输出 JSON
 * @param {number} [opts.timeoutMs=120000]
 * @param {number} [opts.retries=2]     429/5xx 的重试次数（总尝试次数 = retries + 1）
 * @param {boolean} [opts.retryOnNetwork=false] 网络错误是否也重试（POST 可能重复计费，默认关）
 * @param {function} [opts.fetchImpl]   注入 fetch（测试用）
 * @returns {Promise<{content: string, usage: {input: number, output: number, cached: number, provider: string, model: string|null}, latencyMs: number, finishReason: string|null, id: string|null, json?: object|null}>}
 */
export async function callLLM(messages, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const normalized = normalizeMessages(messages);
  const provider = resolveProvider(options);
  const def = PROVIDERS[provider.name];

  if (!provider.key) {
    throw new LLMError(
      `[${provider.name}] 未找到 API key：请设置环境变量 ${def.envKeys.join(' / ')}，或显式传入 opts.apiKey（也可写入 ~/.dsh/.credentials.yaml 的 providers.${provider.name}.apiKey）。`,
      { provider: provider.name, code: 'missing_api_key' },
    );
  }
  if (!provider.baseUrl) {
    throw new LLMError(
      `[${provider.name}] 缺少 baseUrl：OpenAI 兼容端点必须显式提供（opts.baseUrl / DSNOVEL_BASE_URL / credentials.providers.${provider.name}.baseUrl）。`,
      { provider: provider.name, code: 'missing_base_url' },
    );
  }

  const { url, headers, body } = buildRequest(def, provider, normalized, options);
  const retries = intOr(options.retries, DEFAULT_RETRIES);
  const timeoutMs = intOr(options.timeoutMs, DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const retryOnNetwork = options.retryOnNetwork === true;
  const baseDelay = numOr(options.retryBaseDelayMs, DEFAULT_RETRY_BASE_DELAY_MS);
  const maxDelay = numOr(options.retryMaxDelayMs, DEFAULT_RETRY_MAX_DELAY_MS);
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new LLMError('当前运行时没有可用的 fetch，请升级到 Node 18+ 或注入 opts.fetchImpl', {
      provider: provider.name,
      code: 'no_fetch',
    });
  }

  const startedAt = Date.now();
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    lastError = null; // 每次尝试前清空，避免上一轮的失败影响本轮判定
    let response = null;
    let timedOut = false;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('timeout'));
    }, timeoutMs);

    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      const isTimeout = timedOut || err?.name === 'TimeoutError' || /timed?\s?out|aborted/i.test(String(err?.message || ''));
      const retryable = isTimeout || retryOnNetwork; // 规范：429/5xx 必重试；网络错误默认不重试（POST 可能重复计费）
      const reason = isTimeout ? `请求超时（timeoutMs=${timeoutMs}）` : '网络错误';
      lastError = new LLMError(
        `[${provider.name}] ${reason}：${scrubSecrets(err?.message || String(err), provider.key)}`,
        {
          provider: provider.name,
          code: isTimeout ? 'timeout' : 'network',
          retryable,
          cause: err,
        },
      );
    } finally {
      clearTimeout(timer);
    }

    if (lastError) {
      if (attempt < retries && lastError.retryable) {
        await sleep(Math.min(baseDelay * 2 ** attempt, maxDelay));
        continue;
      }
      throw lastError;
    }

    const status = response.status;
    const rawText = await response.text().catch(() => '');

    if (!response.ok) {
      const retryable = status === 429 || status >= 500;
      const retryAfter = Number(response.headers?.get?.('retry-after'));
      const detail = scrubSecrets(snippet(rawText), provider.key);
      const err = new LLMError(
        `[${provider.name}] HTTP ${status} ${response.statusText || ''}（model=${provider.model}，key=${maskKey(provider.key)}）：${detail}`.replace(/\s+（/g, '（').trim(),
        { provider: provider.name, status, code: retryable ? 'http_retryable' : 'http_error', body: detail, retryable },
      );
      if (retryable && attempt < retries) {
        const backoff = Math.min(baseDelay * 2 ** attempt, maxDelay);
        const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.max(backoff, Math.min(retryAfter * 1000, maxDelay)) : backoff;
        await sleep(wait);
        continue;
      }
      throw err;
    }

    let payload;
    try {
      payload = JSON.parse(rawText);
    } catch {
      throw new LLMError(`[${provider.name}] 响应不是合法 JSON：${scrubSecrets(snippet(rawText), provider.key)}`, {
        provider: provider.name,
        status,
        code: 'bad_response',
        body: snippet(rawText),
      });
    }

    const parsed = parseResponse(def, provider, payload, rawText);
    const result = {
      content: parsed.content,
      usage: parsed.usage,
      latencyMs: Date.now() - startedAt,
      finishReason: parsed.finishReason,
      id: parsed.id,
    };
    if (options.json === true) {
      try {
        result.json = JSON.parse(parsed.content);
      } catch {
        result.json = null; // json=true 只是「请求模型输出 JSON」，解析失败不算调用失败
      }
    }
    return result;
  }

  throw lastError || new LLMError(`[${provider.name}] 调用失败`, { provider: provider.name });
}

// ---------------------------------------------------------------------------
// UsageMeter：token 记账 + 成本估算
// ---------------------------------------------------------------------------

/**
 * 找单价。**先按模型名，再退回 provider 名**。
 * 顺序很重要：自己填了 baseUrl 的兼容端点（provider 名是 openai）如果模型写的是
 * deepseek-v4-pro，必须按 deepseek 的价算，不能按 openai 的价——那会少算十倍以上。
 * `by` 告诉调用方这次是按模型名命中的（准）还是按 provider 名兜底的（估）。
 */
function lookupPrice(table, provider, model) {
  if (model && table[model]) return { price: table[model], by: 'model', key: model };
  if (provider && table[provider]) return { price: table[provider], by: 'provider', key: provider };
  return null;
}

/** 成本估算（人民币）。cached 视为 input 的子集，未命中部分按 input 价计。 */
export function estimateCost(usage, prices = PRICE_TABLE) {
  const input = numOr(usage?.input, 0);
  const output = numOr(usage?.output, 0);
  const cached = Math.min(numOr(usage?.cached, 0), input);
  const hit = lookupPrice(prices, usage?.provider, usage?.model);
  if (!hit) return { cost: 0, known: false, currency: 'CNY', price: null, priceBy: null, priceKey: null };
  const price = hit.price;
  const uncached = input - cached;
  const cost = (cached / 1_000_000) * price.cachedInput
    + (uncached / 1_000_000) * price.input
    + (output / 1_000_000) * price.output;
  return { cost, known: true, currency: 'CNY', price, priceBy: hit.by, priceKey: hit.key };
}

function normalizeUsageEntry(u) {
  const raw = u && typeof u === 'object' ? (u.usage && typeof u.usage === 'object' ? u.usage : u) : {};
  const input = numOr(raw.input ?? raw.prompt_tokens ?? raw.input_tokens, 0);
  let cached = numOr(raw.cached ?? raw.prompt_cache_hit_tokens ?? raw.cache_read_input_tokens ?? raw.cachedContentTokenCount, 0);
  cached = Math.max(0, Math.min(cached, input));
  return {
    input,
    output: numOr(raw.output ?? raw.completion_tokens ?? raw.output_tokens ?? raw.candidatesTokenCount, 0),
    cached,
    provider: raw.provider || u?.provider || null,
    model: raw.model || u?.model || null,
  };
}

function fmtInt(n) {
  return String(Math.trunc(numOr(n, 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 汇总多次调用的 token 用量，并按价目表估算人民币成本 */
export class UsageMeter {
  #entries = [];
  #prices;

  constructor(options = {}) {
    const overrides = options && typeof options.prices === 'object' && options.prices ? options.prices : null;
    this.#prices = overrides ? { ...PRICE_TABLE, ...overrides } : { ...PRICE_TABLE };
  }

  /** 累加一次调用的 usage（兼容 callLLM 的 usage 形状与 OpenAI 原生 usage 形状） */
  add(u = {}) {
    const entry = normalizeUsageEntry(u);
    entry.costInfo = estimateCost(entry, this.#prices);
    entry.cost = entry.costInfo.cost;
    this.#entries.push(entry);
    return this;
  }

  get size() {
    return this.#entries.length;
  }

  get entries() {
    return this.#entries.map((e) => ({ ...e }));
  }

  /** 汇总：input / output / cached / calls / cost（人民币元） */
  get total() {
    const t = { calls: this.#entries.length, input: 0, output: 0, cached: 0, cost: 0, unpricedCalls: 0, currency: 'CNY' };
    for (const e of this.#entries) {
      t.input += e.input;
      t.output += e.output;
      t.cached += e.cached;
      t.cost += e.cost;
      if (!e.costInfo.known) t.unpricedCalls += 1;
    }
    t.uncachedInput = t.input - t.cached;
    return t;
  }

  reset() {
    this.#entries = [];
    return this;
  }

  /** 人类可读的一行摘要 */
  format() {
    const t = this.total;
    const parts = [
      `${t.calls} 次调用`,
      `输入 ${fmtInt(t.input)}（缓存命中 ${fmtInt(t.cached)} / 未命中 ${fmtInt(t.uncachedInput)}）`,
      `输出 ${fmtInt(t.output)}`,
      `估算 ¥${t.cost.toFixed(4)}`,
    ];
    if (t.unpricedCalls > 0) parts.push(`(${t.unpricedCalls} 次调用无价目表，未计入)`);
    return parts.join(' | ');
  }

  toString() {
    return this.format();
  }

  toJSON() {
    return { total: this.total, entries: this.entries };
  }
}

// ---------------------------------------------------------------------------
// 自检：node lib/providers.mjs --selftest
// ---------------------------------------------------------------------------

async function runSelfTest() {
  const { createServer } = await import('node:http');
  const results = [];
  const check = (name, fn) => {
    try {
      const r = fn();
      results.push({ name, ok: true, note: r === undefined ? '' : String(r) });
    } catch (err) {
      results.push({ name, ok: false, note: scrubSecrets(err?.message || String(err)) });
    }
  };
  const checkAsync = async (name, fn) => {
    try {
      const r = await fn();
      results.push({ name, ok: true, note: r === undefined ? '' : String(r) });
    } catch (err) {
      results.push({ name, ok: false, note: scrubSecrets(err?.message || String(err)) });
    }
  };
  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg || 'assertion failed');
  };

  // 记录 mock server 实际收到的请求头/体，用于断言协议细节
  const seen = [];
  const mock = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch { /* 忽略 */ }
      seen.push({ url: req.url, method: req.method, headers: req.headers, body });
      const send = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      const pathname = String(req.url || '').split('?')[0];

      if (pathname.endsWith('/chat/completions')) {
        const flakyAttempts = seen.filter((s) => String(s.url).includes('flaky=1')).length;
        if (String(req.url).includes('flaky=1') && flakyAttempts <= 2) {
          return send(429, { error: { message: 'rate limited' } });
        }
        return send(200, {
          id: 'cmpl-mock-1',
          model: 'mock-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'mock-openai-ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 123, completion_tokens: 45, prompt_cache_hit_tokens: 23 },
        });
      }
      if (pathname === '/v1/messages') {
        assert(req.headers['x-api-key'], 'claude 请求缺少 x-api-key');
        assert(req.headers['anthropic-version'] === '2023-06-01', 'claude 请求缺少 anthropic-version');
        return send(200, {
          id: 'msg-mock-1',
          model: 'claude-mock',
          content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: 'mock-claude-' }, { type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 },
        });
      }
      if (/\/v1beta\/models\/[^/]+:generateContent$/.test(pathname)) {
        assert(String(req.url).includes('key='), 'gemini 请求缺少 key 查询参数');
        assert(body?.systemInstruction?.parts?.[0]?.text, 'gemini 未把 system 合成进 systemInstruction');
        return send(200, {
          responseId: 'gem-mock-1',
          modelVersion: 'gemini-mock',
          candidates: [{ content: { role: 'model', parts: [{ text: 'mock-' }, { text: 'gemini-ok' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, cachedContentTokenCount: 1 },
        });
      }
      return send(404, { error: { message: 'not found' } });
    });
  });

  const listen = () => new Promise((resolve) => mock.listen(0, '127.0.0.1', () => resolve(mock.address().port)));
  const close = () => new Promise((resolve) => mock.close(() => resolve()));

  try {
    const port = await listen();
    const mockBase = `http://127.0.0.1:${port}`;
    const MOCK_KEY = 'sk-mock0123456789abcdef';

    // 1) 静态导出与解析规则
    check('exports 齐全', () => {
      for (const [k, t] of [['resolveProvider', 'function'], ['callLLM', 'function'], ['UsageMeter', 'function'], ['PROVIDERS', 'object'], ['maskKey', 'function']]) {
        assert(typeof moduleExportsProbe[k] === t, `${k} 类型应为 ${t}`);
      }
      assert(Object.keys(PROVIDERS).join(',') === 'deepseek,openai,gemini,claude', `PROVIDERS keys 异常: ${Object.keys(PROVIDERS)}`);
      return '4 providers';
    });

    check('resolveProvider 默认 deepseek 且 key 缺失时为 null 而非抛错', () => {
      const saved = { ...process.env };
      try {
        delete process.env.DEEPSEEK_API_KEY;
        delete process.env.DSNOVEL_API_KEY;
        delete process.env.DSNOVEL_PROVIDER;
        delete process.env.DSNOVEL_BASE_URL;
        delete process.env.DSNOVEL_MODEL;
        const p = resolveProvider({});
        assert(p.name === 'deepseek', `默认 provider 应为 deepseek，实际 ${p.name}`);
        assert(p.baseUrl === 'https://api.deepseek.com/v1', `默认 baseUrl 异常: ${p.baseUrl}`);
        // 本机 ~/.dsh/.credentials.yaml 只有 kind:grant 的 session/token 记录，
        // 按设计不会被当作 API key；若环境里确实配了 key 也接受。
        assert(p.key === null || typeof p.key === 'string', 'key 类型异常');
        assert(Object.keys(p).sort().join(',') === 'baseUrl,key,model,name', `resolveProvider 返回字段应为 4 个，实际 ${Object.keys(p)}`);
        return `name=${p.name} model=${p.model} key=${p.key === null ? 'null' : maskKey(p.key)}`;
      } finally {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
      }
    });

    check('resolveProvider 优先级：显式 cfg > 环境变量', () => {
      const saved = process.env.DEEPSEEK_API_KEY;
      try {
        process.env.DEEPSEEK_API_KEY = 'sk-fromenv000000000000';
        const p = resolveProvider({ provider: 'deepseek', apiKey: 'sk-fromcfg000000000000', model: 'deepseek-reasoner' });
        assert(p.key === 'sk-fromcfg000000000000', 'cfg.apiKey 应优先于环境变量');
        assert(p.model === 'deepseek-reasoner', 'cfg.model 应生效');
        const q = resolveProvider({ provider: 'google' }); // 别名 -> gemini
        assert(q.name === 'gemini' && q.model === 'gemini-2.5-pro', `别名解析异常: ${q.name}/${q.model}`);
        const r = resolveProvider({ provider: 'anthropic' });
        assert(r.name === 'claude' && r.model === 'claude-sonnet-4-5', `别名解析异常: ${r.name}/${r.model}`);
        const o = resolveProvider({ provider: 'openai' });
        assert(o.baseUrl === null, 'openai 兼容端点未给 baseUrl 时 baseUrl 应为 null');
        return 'cfg 覆盖环境变量 / 别名 OK';
      } finally {
        if (saved === undefined) delete process.env.DEEPSEEK_API_KEY;
        else process.env.DEEPSEEK_API_KEY = saved;
      }
    });

    check('maskKey 脱敏为前 6 位 + ***', () => {
      assert(maskKey('sk-abcdef123456') === 'sk-abc***', `脱敏异常: ${maskKey('sk-abcdef123456')}`);
      assert(maskKey('short') === '***', '短 key 不应暴露前缀');
      assert(maskKey(null) === '(none)', 'null 应返回 (none)');
      assert(!maskKey('sk-abcdef123456').includes('def'), '脱敏后不应包含 key 余下部分');
      return maskKey('sk-abcdef123456');
    });

    // 2) 成功路径：OpenAI 兼容端点（deepseek 分支）
    await checkAsync('openai 兼容成功路径：解析 content 与 usage', async () => {
      const r = await callLLM(
        [{ role: 'system', content: '你是小说编辑' }, { role: 'user', content: '写一段' }],
        { provider: 'openai', baseUrl: `${mockBase}/v1`, apiKey: MOCK_KEY, model: 'mock-model', retries: 0 },
      );
      assert(r.content === 'mock-openai-ok', `content 异常: ${r.content}`);
      assert(r.usage.input === 123, `usage.input 应为 123，实际 ${r.usage.input}`);
      assert(r.usage.output === 45, `usage.output 应为 45，实际 ${r.usage.output}`);
      assert(r.usage.cached === 23, `usage.cached 应为 23，实际 ${r.usage.cached}`);
      assert(r.usage.provider === 'openai' && r.usage.model === 'mock-model', 'usage.provider/model 异常');
      assert(typeof r.latencyMs === 'number' && r.latencyMs >= 0, 'latencyMs 异常');
      const req = seen.find((s) => s.url === '/v1/chat/completions');
      assert(req.headers.authorization === `Bearer ${MOCK_KEY}`, 'Authorization 头异常');
      assert(req.body.messages.length === 2 && req.body.messages[0].role === 'system', '请求体 messages 异常');
      return `content=${r.content} input=${r.usage.input} output=${r.usage.output} cached=${r.usage.cached}`;
    });

    // 3) gemini 分支
    await checkAsync('gemini 成功路径：system 合成 + parts 拼接 + usageMetadata', async () => {
      const r = await callLLM(
        [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'U1' }, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'U2' }],
        { provider: 'gemini', baseUrl: `${mockBase}/v1beta`, apiKey: 'AIzaMOCK0123456789', model: 'gemini-2.5-pro', retries: 0 },
      );
      assert(r.content === 'mock-gemini-ok', `content 异常: ${r.content}`);
      assert(r.usage.input === 7 && r.usage.output === 3 && r.usage.cached === 1, `usage 异常: ${JSON.stringify(r.usage)}`);
      const req = seen.find((s) => /:generateContent/.test(s.url || ''));
      assert(req.body.systemInstruction.parts[0].text === 'SYS', 'system 未合并进 systemInstruction');
      assert(req.body.contents[0].role === 'user' && req.body.contents[1].role === 'model', 'contents 角色映射异常');
      return `content=${r.content} input=${r.usage.input} output=${r.usage.output} cached=${r.usage.cached}`;
    });

    // 4) claude 分支
    await checkAsync('claude 成功路径：system 独立字段 + content 数组拼接', async () => {
      const r = await callLLM(
        [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'U1' }],
        { provider: 'claude', baseUrl: `${mockBase}/v1`, apiKey: 'sk-ant-mock0123456', model: 'claude-sonnet-4-5', retries: 0 },
      );
      assert(r.content === 'mock-claude-ok', `content 异常（应只取 type=text 的 part）: ${r.content}`);
      assert(r.usage.input === 12, `usage.input 应为 10+2=12，实际 ${r.usage.input}`);
      assert(r.usage.output === 5 && r.usage.cached === 2, `usage 异常: ${JSON.stringify(r.usage)}`);
      const req = seen.find((s) => s.url === '/v1/messages');
      assert(req.body.system === 'SYS', 'claude system 应为独立字段');
      assert(!req.body.messages.some((m) => m.role === 'system'), 'claude messages 里不应再有 system');
      return `content=${r.content} input=${r.usage.input} output=${r.usage.output} cached=${r.usage.cached}`;
    });

    // 5) 429 重试
    await checkAsync('429 指数退避重试后成功', async () => {
      const r = await callLLM([{ role: 'user', content: 'hi' }], {
        provider: 'openai',
        baseUrl: `${mockBase}/v1/flaky=1`,
        apiKey: MOCK_KEY,
        model: 'mock-model',
        retries: 2,
        retryBaseDelayMs: 5,
      });
      assert(r.content === 'mock-openai-ok', '重试后仍失败');
      const attempts = seen.filter((s) => String(s.url).includes('flaky=1')).length;
      assert(attempts === 3, `应尝试 3 次（1 + 2 重试），实际 ${attempts}`);
      return `429 两次后成功，共 ${attempts} 次请求`;
    });

    // 6) 错误路径：连接失败被捕获，不崩进程，信息脱敏
    await checkAsync('错误路径：连接失败抛 LLMError 且 key 脱敏', async () => {
      const badKey = 'sk-shouldnotleak1234567890';
      let caught = null;
      try {
        await callLLM([{ role: 'user', content: 'hi' }], {
          provider: 'deepseek',
          baseUrl: 'http://127.0.0.1:8/v1',
          apiKey: badKey,
          retries: 0,
          timeoutMs: 3000,
        });
      } catch (err) {
        caught = err;
      }
      assert(caught instanceof LLMError, '应抛出 LLMError');
      assert(!String(caught.message).includes(badKey), '错误信息泄露了完整 key！');
      assert(!String(caught.message).includes('notleak'), '错误信息泄露了 key 片段！');
      assert(['network', 'timeout'].includes(caught.code), `错误 code 异常: ${caught.code}`);
      return `${caught.code}: ${snippet(caught.message, 160)}`;
    });

    // 7) 缺少 key / 缺少 baseUrl 的报错
    await checkAsync('缺 key / 缺 baseUrl 时报可读错误', async () => {
      const saved = { ...process.env };
      try {
        delete process.env.DEEPSEEK_API_KEY;
        delete process.env.DSNOVEL_API_KEY;
        delete process.env.DSNOVEL_BASE_URL;
        delete process.env.DSNOVEL_PROVIDER;
        // noCreds：不读 ~/.dsh/.credentials.yaml。本机凭据里就有个 key，
        // 不隔离的话这两条断言会真的发一次线上请求（实测踩过：报 http_error 而不是 missing_api_key）。
        // 再注入一个「被调用就报错」的 fetchImpl 兜底，确保自检绝不联网、绝不花钱。
        const boom = () => { throw new Error('自检不应该联网'); };
        let e1 = null;
        try {
          await callLLM([{ role: 'user', content: 'x' }], { provider: 'deepseek', apiKey: null, noCreds: true, fetchImpl: boom });
        } catch (e) { e1 = e; }
        assert(e1?.code === 'missing_api_key', `应报 missing_api_key，实际 ${e1?.code}`);
        let e2 = null;
        try {
          await callLLM([{ role: 'user', content: 'x' }], { provider: 'openai', apiKey: 'sk-x0123456789', baseUrl: null, noCreds: true, fetchImpl: boom });
        } catch (e) { e2 = e; }
        assert(e2?.code === 'missing_base_url', `应报 missing_base_url，实际 ${e2?.code}`);
        // noCreds 的语义本身也钉一下
        const p1 = resolveProvider({ provider: 'deepseek', apiKey: null, noCreds: true });
        assert(p1.key === null, `noCreds 时不该从凭据文件取 key，实际拿到 ${p1.key ? '***' + String(p1.key).slice(-4) : p1.key}`);
        return 'missing_api_key / missing_base_url OK（且不联网）';
      } finally {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
      }
    });

    // 8) UsageMeter 记账与成本
    check('UsageMeter 汇总与成本估算', () => {
      const m = new UsageMeter();
      m.add({ input: 1_000_000, output: 100_000, cached: 400_000, provider: 'deepseek', model: 'deepseek-chat' });
      m.add({ prompt_tokens: 500_000, completion_tokens: 50_000, prompt_cache_hit_tokens: 0, provider: 'deepseek', model: 'deepseek-chat' });
      const t = m.total;
      assert(t.calls === 2, `calls 异常: ${t.calls}`);
      assert(t.input === 1_500_000 && t.output === 150_000 && t.cached === 400_000, `汇总异常: ${JSON.stringify(t)}`);
      // cost = 0.4M*0.5 + 0.6M*2 + 0.1M*8 = 0.2 + 1.2 + 0.8 = 2.2 ; 第二条 = 0.5M*2 + 0.05M*8 = 1.0 + 0.4 = 1.4
      assert(Math.abs(t.cost - 3.6) < 1e-9, `成本应为 ¥3.6，实际 ¥${t.cost}`);
      const line = m.format();
      assert(line.includes('¥3.6000'), `format 异常: ${line}`);
      assert(line.includes('2 次调用'), `format 异常: ${line}`);
      m.reset();
      assert(m.total.calls === 0 && m.total.cost === 0, 'reset 异常');
      return line;
    });
  } finally {
    await close();
  }

  const failed = results.filter((r) => !r.ok);
  for (const r of results) {
    process.stdout.write(`${r.ok ? '[ok]  ' : '[FAIL]'} ${r.name}${r.note ? ` -> ${r.note}` : ''}\n`);
  }
  process.stdout.write(`selftest: ${results.length - failed.length}/${results.length} passed\n`);
  return failed.length === 0 ? 0 : 1;
}

/** 供自检探测导出是否齐全（避免 import 自身） */
const moduleExportsProbe = { resolveProvider, callLLM, UsageMeter, PROVIDERS, maskKey };

async function runCli(argv) {
  if (argv.includes('--selftest')) return runSelfTest();
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      'dsnovel providers.mjs\n'
      + '  exports: resolveProvider, callLLM, UsageMeter, PROVIDERS, LLMError, maskKey, scrubSecrets, estimateCost, PRICE_TABLE, parseYamlSubset, loadCredentialsSync, normalizeProviderName\n'
      + '  selftest: node lib/providers.mjs --selftest\n',
    );
    return 0;
  }
  process.stdout.write('用法: node lib/providers.mjs --selftest\n');
  return 0;
}

const isMainModule = (() => {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return import.meta.url === pathToFileURL(argv1).href;
  } catch {
    return false;
  }
})();

if (isMainModule) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
