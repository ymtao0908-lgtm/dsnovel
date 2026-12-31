#!/usr/bin/env node
/**
 * 小说去 AI 味 · 本地工作台（零依赖）
 *
 * 启动：双击「启动.cmd」，或 node server.mjs
 * 原理：本地检测引擎 + 只把「命中段落」送模型改写，自动省 token。
 *
 * 所有内容只在本机处理；只有点「开始改写」时才联网调用你自己配置的模型。
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { analyze } from './lib/core/analyze.mjs';
import { RULE_CN, CATEGORY_CN } from './lib/core/rules.mjs';
import { buildUnits, buildMessages, parsePatches, matchPatches, resolvePatches, applyPatches, savings } from './lib/core/patch.mjs';
import { callLLM, resolveProvider, UsageMeter, PROVIDERS, PRICE_TABLE } from './lib/providers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(HERE, 'web');
/* 用户数据（配置、正文草稿、流水、快照、端口记录）放哪。
 * 默认就是程序自己所在的目录；设了 DSNOVEL_DATA_DIR 就整包搬过去——
 * 测试脚本靠这一条把「测试实例」和「你在用的实例」彻底隔开。
 * 为什么要这样（2026-10-04 真踩过）：e2e/guitest 会开一个真实页面，
 * 页面的自动暂存（/api/stash，每 2 秒一次）把测试正文写进了 draft.txt……
 * 于是用户写了半天的正文被测试文本覆盖，配置也被留在 mock 端点上。
 * 隔离之后，测试实例只在自己的临时目录里折腾，就算中途被杀也碰不到你的文件。 */
const DATA_DIR = process.env.DSNOVEL_DATA_DIR ? path.resolve(process.env.DSNOVEL_DATA_DIR) : HERE;
if (DATA_DIR !== HERE) { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch { /* 建不出来就用默认行为兜底 */ } }
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const DRAFT_FILE = path.join(DATA_DIR, 'draft.txt');
const RESULT_FILE = path.join(DATA_DIR, 'result.txt');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const PORT_FILE = path.join(DATA_DIR, 'port.txt');
const COST_FILE = path.join(DATA_DIR, 'cost-log.json'); // 费用流水（跨重启保留）
const LOCK_FILE = path.join(DATA_DIR, '.lock');        // 一人一份数据：同一目录只允许一个实例在跑
const STARTED_AT = Date.now();

/* ------------------------------------------------------------------ *
 * 费用记账
 *   - SESSION_METER：本次进程内（= 工作台这一轮运行）的 token 与花费
 *   - LEDGER：跨重启保留的流水账（cost-log.json），界面「费用明细」读它
 *   为什么要自己记账：providers.mjs 的 UsageMeter 只累加、不记「哪次调用、什么模式、
 *   花了多少」，界面上就看不到明细。所以每成功调一次模型就往 LEDGER 追加一条。
 * ------------------------------------------------------------------ */
const SESSION_METER = new UsageMeter();
const LEDGER_MAX = 500; // 流水最多留 500 条，防文件无限膨胀（够看很久了）
let LEDGER = loadCostLog();

function loadCostLog() {
  try {
    if (!fs.existsSync(COST_FILE)) return [];
    const raw = JSON.parse(fs.readFileSync(COST_FILE, 'utf8'));
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : [];
    return list.filter((e) => e && typeof e === 'object').slice(-LEDGER_MAX);
  } catch {
    return []; // 流水坏了不影响用，重新开始记
  }
}

function saveCostLog() {
  try {
    fs.writeFileSync(COST_FILE, JSON.stringify({ version: 1, savedAt: new Date().toISOString(), entries: LEDGER }, null, 1), 'utf8');
  } catch {
    /* 写不进去也不该让改写失败 */
  }
}

/** 记一条流水。detail 里的数字全部来自 providers.mjs 的真实 usage，不估算。 */
function recordCost(detail = {}) {
  const entry = {
    t: new Date().toISOString(),
    kind: detail.kind || 'rewrite',
    mode: detail.mode || null,
    layout: detail.layout || null,
    provider: detail.provider || null,
    model: detail.model || null,
    input: Number(detail.input) || 0,
    output: Number(detail.output) || 0,
    cached: Number(detail.cached) || 0,
    cost: Number(detail.cost) || 0,
    priced: detail.priced !== false,
    priceBy: detail.priceBy || null,
    priceKey: detail.priceKey || null,
    latencyMs: Number(detail.latencyMs) || 0,
    sentWords: Number(detail.sentWords) || 0,
    totalWords: Number(detail.totalWords) || 0,
    // 注意：callLLM 那边传进来的 applied 是「落地段落数组」，不是数字。
    // 以前写成 Number(detail.applied) || 0 —— Number([{...}]) 是 NaN、Number([]) 是 0，
    // 结果**每一笔成功改写的流水都被记成 applied:0**，看起来像「钱花了正文没动」，
    // 实际正文改了（9 条历史流水全是这个假象）。这里按数组长度记，数字就直接用数字。
    applied: Array.isArray(detail.applied) ? detail.applied.length : Number(detail.applied) || 0,
    // 「送出多少段」和「为什么一段都没落地」——applied=0 的账必须留下原因，
    // 否则钱花了、稿子没变，事后完全查不出来（见 runRewrite 里的 diag）。
    units: Number(detail.units) || 0,
    why: detail.why ? String(detail.why).slice(0, 60) : null,
    diag: detail.diag || null,
  };
  LEDGER.push(entry);
  if (LEDGER.length > LEDGER_MAX) LEDGER = LEDGER.slice(LEDGER.length - LEDGER_MAX);
  saveCostLog();
  return entry;
}

/** 取「本地日期」YYYY-MM-DD。不传参就是现在。
 *  流水里的 t 存的是 UTC ISO 串，直接 slice(0,10) 会拿到 UTC 日期——
 *  北京时间下午 4 点之后写进去的账，日期会变成第二天，「今天」永远是 0。 */
function localDay(t) {
  const d = t ? new Date(t) : new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 把流水聚合成界面要的形状（按天分组 + 总计 + 按模式分布） */
function summarizeCost(entries) {
  const sum = (list) => list.reduce(
    (a, e) => {
      a.calls += 1;
      a.input += e.input;
      a.output += e.output;
      a.cached += e.cached;
      a.cost += e.cost;
      if (e.priced === false) a.unpricedCalls += 1;
      if (e.priceBy === 'provider') a.estimatedCalls += 1;
      // 钱花了但一段都没采纳的改写：单独累计，界面要能一眼看出白花了多少。
      // 判据用「记了 why」：runRewrite 只要一段都没落地就一定会写 why（四种情况全覆盖），
      // 而旧流水的 applied 恒为 0 却没有 why（那是 Number(数组) 记错的假象，见 recordCost），
      // 拿 why 当判据就不会把成功的调用冤枉成白花钱。
      if (e.kind === 'rewrite' && !e.applied && e.why) { a.wastedCalls += 1; a.wastedCost += e.cost; }
      return a;
    },
    { calls: 0, input: 0, output: 0, cached: 0, uncachedInput: 0, cost: 0, unpricedCalls: 0, estimatedCalls: 0, wastedCalls: 0, wastedCost: 0, currency: 'CNY' },
  );
  const finish = (a) => { a.uncachedInput = a.input - a.cached; return a; };

  // 按「本地日期」分组：早先用 toISOString() 取 UTC 日期，北京时间的下午/晚上
  // 会被算成第二天，「今天花了多少」直接显示成 0（实测踩过）。
  const today = localDay();
  const all = finish(sum(entries));
  const todayList = entries.filter((e) => localDay(e.t) === today);
  const byDay = new Map();
  for (const e of entries) {
    const d = localDay(e.t);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(e);
  }
  const byMode = new Map();
  for (const e of entries) {
    const k = e.kind === 'probe' ? '测试连接' : (e.mode === 'expand' ? '扩写' : e.mode === 'hook' ? '加钩子' : '去AI味');
    if (!byMode.has(k)) byMode.set(k, []);
    byMode.get(k).push(e);
  }
  return {
    all,
    today: finish(sum(todayList)),
    days: [...byDay.entries()]
      .sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .map(([date, list]) => ({ date, ...finish(sum(list)) })),
    modes: [...byMode.entries()].map(([name, list]) => ({ name, ...finish(sum(list)) })),
    entries,
  };
}

/** 价目表用得上的那一份（界面里好告诉用户「这一条按什么价算的」）
 *  先按模型名找，找不到再退回 provider 名——与 providers.mjs 的 estimateCost 同一套顺序。
 *  `priced` 只在模型名精确命中时为 true；退回 provider 名算的是「估」（自定义端点常见）。 */
function priceTableFor(provider, model) {
  try {
    const p = resolveProvider({ provider, model });
    const byModel = p?.model && PRICE_TABLE[p.model] ? p.model : null;
    if (byModel) return { price: PRICE_TABLE[byModel], by: 'model', key: byModel, priced: true };
    const byProvider = p?.name && PRICE_TABLE[p.name] ? p.name : null;
    if (byProvider) return { price: PRICE_TABLE[byProvider], by: 'provider', key: byProvider, priced: false };
    return null;
  } catch {
    return null;
  }
}
/** true = 本次是启动脚本调起来的（只有这时才允许「端口被占就顺手开浏览器」）。 */
const LAUNCHER_MODE = process.argv.includes('--open');
const SNAPSHOT_MS = 5 * 60 * 1000;
let lastSnapshotAt = 0;

const MAX_TEXT = 200_000; // 200k 字符上限，防手滑把整本百万字书拖进来

/* ------------------------------------------------------------------ *
 * 配置
 * ------------------------------------------------------------------ */
const DEFAULT_CONFIG = {
  provider: 'deepseek',
  model: '',
  baseUrl: '',
  apiKey: '',
  budget: 6000, // 单次改写送出的字数上限
  max: 40, // 单次改写最多改几段
  minScore: 1.5, // 段落分值门槛
  temperature: 0.95,
};
const PROVIDER_KEYS = ['DSNOVEL_API_KEY', 'DEEPSEEK_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'];

/* ---------------- 「该不该洗」的判据 ----------------
 * 用户反馈（2026-10-04）：「感觉这个 ai 味改写不太对」。查下来是这段：他拿自己写的一章（分析分只有 7/100，clean 级）
 * 点「去 AI 味」，本地检测出 13 个副词/9 个连接词，于是 7 个段落被送去改写 —— 模型老老实实把这 7 段全改了，
 * 其中两段是纸上写的话（『他……是不是，又骗我了？』，8 字和 16 字）。结果是作者故意写的口语、碎句被改坏。
 * 结论：**脏不脏要看整篇分数；单词命中只说明「有词」，不代表「要重写」。** 于是加两道闸：
 *   ① 整篇 < CLEAN_GATE 且是「去 AI 味」→ 先不花钱，让用户决定（要改就点「AI 味低也照改」）；
 *   ② 短到只剩对白/纸条的段（≤30 字且七成以上在引号里）默认不送 —— 改这种段收益极低、破坏性极高。
 * 手动勾选段落时两道闸都不生效：用户说改哪就改哪。 */
const CLEAN_GATE = 20; // 与 rules.mjs 的 light 级边界一致：<20 就是 clean
const LEVEL_CN = { clean: '干净', light: '轻微', medium: '中等', heavy: '偏重' };

function isShortQuoteUnit(u) {
  const t = String(u && u.text ? u.text : '').replace(/\s/g, '');
  if (!t || t.length > 30) return false;
  const quoted = (t.match(/[「『“"][^」』”"]*[」』”"]/g) || []).join('').length;
  return quoted >= t.length * 0.7;
}

function loadConfig() {
  let cfg = { ...DEFAULT_CONFIG };
  try {
    if (fs.existsSync(CONFIG_FILE)) cfg = { ...cfg, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
  } catch {
    /* 配置坏了就用默认值，不要让界面起不来 */
  }
  // 环境变量兜底：任何一条存在就让 provider 层自己去挑
  for (const k of PROVIDER_KEYS) {
    if (process.env[k] && !cfg.apiKey) {
      cfg.apiKey = process.env[k];
      break;
    }
  }
  return cfg;
}

function saveConfig(patch) {
  const cur = loadConfig();
  const next = { ...cur, ...patch };
  if (typeof next.apiKey === 'string') next.apiKey = next.apiKey.trim();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

/** 401/403 且信息里提到 key 的，都算「key 不对」，不要重试、不要报成网络故障。 */
function isAuthError(err) {
  const s = String((err && (err.message || err.code)) || '');
  if (/authentication fails|invalid[_ ]api[_ ]key|invalid.*key|unauthor/i.test(s)) return true;
  return /\b(401|403)\b/.test(s) && /key|auth/i.test(s);
}

function providerStatus(cfg) {
  let resolved = null;
  let error = null;
  try {
    resolved = resolveProvider({ provider: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl, apiKey: cfg.apiKey });
  } catch (err) {
    error = err.message;
  }
  const envHit = PROVIDER_KEYS.find((k) => process.env[k]);
  // key 的三个来源要分开显示，别让用户以为自己在哪填过
  let keyFrom = null;
  if (cfg.apiKey) keyFrom = 'config';
  else if (envHit) keyFrom = 'env:' + envHit;
  else if (resolved && resolved.key) keyFrom = 'dsh';
  return {
    provider: cfg.provider,
    model: (resolved && resolved.model) || cfg.model || null,
    baseUrl: (resolved && resolved.baseUrl) || cfg.baseUrl || null,
    hasKey: Boolean(resolved && resolved.key),
    keyFrom,
    keyTail: resolved && resolved.key ? resolved.key.slice(-4) : '',
    error,
    providers: Object.values(PROVIDERS).map((p) => ({
      name: p.name,
      label: p.label,
      model: p.model,
      baseUrl: p.baseUrl,
      envKeys: p.envKeys,
      requiresBaseUrl: !!p.requiresBaseUrl,
    })),
  };
}

/* ------------------------------------------------------------------ *
 * 检测 / 改写
 * ------------------------------------------------------------------ */
/** 机器规则名 → 中文名。span.reasons[].rule 仍是英文（引擎/测试要靠它），只有给人看的文案走这里。 */
function ruleLabel(rule) {
  if (!rule) return '';
  const s = String(rule);
  if (s.startsWith('lexicon:')) {
    const cat = s.slice(8);
    return '词库·' + (CATEGORY_CN[cat] || cat);
  }
  return RULE_CN[s] || s;
}

/** 把 analyze() 的结果整理成界面好用的形状，顺便给出「逐段」视图。 */
function runCheck(text) {
  const r = analyze(text);
  const units = buildUnits(text, { spans: r.spans });
  const byLine = new Map(units.map((u) => [u.line, u]));
  const stats = r.stats || {};
  const top = (() => {
    const m = new Map();
    for (const s of r.spans) {
      const w = s.reasons?.[0]?.word || s.text;
      const cur = m.get(w);
      if (cur) cur.n++;
      else m.set(w, { word: w, n: 1, weight: s.reasons?.[0]?.weight ?? 0, severity: s.severity });
    }
    return [...m.values()].sort((a, b) => b.n * b.weight - a.n * a.weight).slice(0, 12);
  })();
  return {
    score: r.score,
    level: r.level,
    suggestions: r.suggestions,
    breaks: r.counts?.breaks || {},
    rhythmParts: r.counts?.rhythmParts || null,
    penalty: r.counts?.penalty || {},
    confidence: r.counts?.confidence ?? 1,
    lexiconHits: r.counts?.lexiconHits ?? 0,
    structureHits: r.counts?.structureHits ?? 0,
    topWords: top,
    units: units.map((u) => ({
      id: u.id,
      para: u.id + 1,
      line: u.line,
      start: u.start,
      end: u.end,
      words: u.words,
      score: +u.score.toFixed(2),
      hits: u.hits,
      reasons: [...new Set((u.reasons || []).map((x) => x.rule || x))].slice(0, 6),
      reasonLabels: [...new Set((u.reasons || []).map((x) => ruleLabel(x.rule || x)).filter(Boolean))].slice(0, 6),
      preview: u.text.length > 60 ? u.text.slice(0, 60) + '…' : u.text,
    })),
    stats: {
      words: stats.words ?? 0,
      chars: stats.chars ?? 0,
      paragraphs: stats.paragraphs ?? 0,
      sentences: stats.sentences ?? 0,
      meanSentence: stats.meanSentence ?? 0,
      maxSentence: stats.maxSentence ?? 0,
      sentenceCv: stats.sentenceCv ?? 0,
      paragraphCv: stats.paragraphCv ?? 0,
      dialogueRatio: stats.dialogueRatio ?? 0,
      top10CharShare: stats.top10CharShare ?? 0,
      quesPer1k: stats.quesPer1k ?? 0,
      exclPer1k: stats.exclPer1k ?? 0,
    },
    spans: r.spans.map((s) => ({
      start: s.start,
      end: s.end,
      text: s.text,
      severity: s.severity,
      rule: s.reasons?.[0]?.rule || '',
      ruleLabel: ruleLabel(s.reasons?.[0]?.rule || ''),
    })),
  };
}

function selectUnits(units, cfg, override = {}) {
  const minScore = Number(override.minScore ?? cfg.minScore ?? 1.5);
  const maxUnits = Number(override.max ?? cfg.max ?? 40);
  const budget = Number(override.budget ?? cfg.budget ?? 6000);
  if (override.lines && override.lines.length) {
    // 手动勾选 = 用户明确说「就改这几段」，这时不做任何过滤
    const want = new Set(override.lines.map(Number));
    return units.filter((u) => want.has(u.line)).sort((a, b) => a.start - b.start);
  }
  const pool = units.filter((u) => u.score >= minScore && !isShortQuoteUnit(u));
  const ranked = [...pool].sort((a, b) => b.score - a.score || a.start - b.start);
  const picked = [];
  let words = 0;
  for (const u of ranked) {
    if (picked.length >= maxUnits) break;
    if (words + u.words > budget && picked.length > 0) continue;
    picked.push(u);
    words += u.words;
    if (words >= budget) break;
  }
  return picked.sort((a, b) => a.start - b.start);
}

/** 被上面那条短对白规则挡掉的段数（只用于告诉用户「我跳过了几段」）。 */
function shortQuoteSkipped(units, cfg, opts = {}) {
  if (opts.lines && opts.lines.length) return 0;
  const minScore = Number(opts.minScore ?? cfg.minScore ?? 1.5);
  return units.filter((u) => u.score >= minScore && isShortQuoteUnit(u)).length;
}

/** 单轮改写。多轮由下面的 runRewrite 包一层循环。 */
async function runRewriteOnce(text, cfg, opts = {}) {
  const mode = opts.mode || 'deslop';
  const built0 = buildPrompt(text, cfg, opts);
  if (!built0.ok) return { ok: false, ...built0, before: built0.before || runCheck(text) };
  const { messages } = built0.prompt;
  const promptInfo = {
    chars: built0.prompt.chars,
    estIn: built0.prompt.estIn,
    estOut: built0.prompt.estOut,
    baselineIn: built0.prompt.baselineIn,
    savedPct: built0.prompt.savedPct,
    mode: built0.mode,
    messages,
  };
  const before = analyze(text);
  const units = buildUnits(text, { spans: before.spans });
  const selected = selectUnits(units, cfg, opts);

  // 闸门①：整篇本来就不像 AI 写的，别急着花钱（见文件上方 CLEAN_GATE 的注释）
  const userPicked = Array.isArray(opts.lines) && opts.lines.length > 0;
  if (mode === 'deslop' && !userPicked && opts.force !== true && before.score < CLEAN_GATE) {
    return {
      ok: false,
      code: 'already_clean',
      needForce: true,
      score: before.score,
      level: before.level,
      hitUnits: units.length,
      selectedUnits: selected.length,
      message: `这篇稿子的 AI 味只有 ${before.score}/100（${LEVEL_CN[before.level] || before.level}），本来就不像 AI 写的 —— 硬洗只会把你自己的口语和短句改坏。`,
      hint: `检测到 ${selected.length} 段「有高频词」，但那只是词频，不等于整篇有 AI 味。` +
        `只想动某几段：在右侧「命中段落」里勾选它们，再点「开始改写」（勾选后我绝不自作主张）。` +
        `确实想整篇过一遍：点下面的「AI 味低也照改」。`,
      before: runCheck(text),
      savings: built0.savings,
      prompt: promptInfo,
    };
  }

  const status = providerStatus(cfg);
  if (!status.hasKey) {
    return {
      ok: false,
      code: 'missing_api_key',
      message: '还没有可用的模型 API Key。点右上角「设置」填一个；没有 Key 也能用「复制提示词」模式，把提示词丢进 DSH 聊天窗口里跑。',
      savings: built0.savings,
      prompt: promptInfo,
      selectedLines: built0.selectedLines, selectedParas: built0.selectedParas,
      before: built0.before,
    };
  }

  const meter = new UsageMeter();
  let out;
  try {
    out = await callLLM(messages, {
      provider: cfg.provider,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      json: false,
      temperature: Number(opts.temperature ?? cfg.temperature ?? 0.95),
      usageMeter: meter,
    });
  } catch (err) {
    const raw = String(err && err.message ? err.message : err);
    const auth = isAuthError(err);
    return {
      ok: false,
      code: auth ? 'auth_failed' : (err.code || 'llm_error'),
      auth,
      message: raw,
      hint: auth
        ? `这个 Key 被 ${cfg.provider} 拒了（401）。它不是你自己填的，而是工具从 DSH 登录凭据里探测到的——只能用于 DSH 自己的通道，拿来调开放平台 API 不管用。`
        : null,
      // 让界面直接把「免 Key 模式」摆到用户面前，而不是让他对着英文报错发呆
      altRoute: auth ? 'prompt' : null,
      route: status.keyFrom,
      keyTail: status.keyTail,
      savings: built0.savings,
      selectedLines: built0.selectedLines, selectedParas: built0.selectedParas,
      before: built0.before,
    };
  }
  meter.add(out.usage || {});
  SESSION_METER.add(out.usage || {});

  const parsed = parsePatches(out.content);
  const solved = resolvePatches(selected, parsed.patches);
  const patches = solved.patches;
  const unmatched = solved.unmatched;
  const applied = applyPatches(text, selected, patches, {
    minRatio: mode === 'expand' ? 1.2 : 0.5,
    maxRatio: mode === 'expand' ? 3.5 : 2.0,
  });
  const after = analyze(applied.text);

  // 「这段凭什么被改？」——用户看到自己的稿子被改动，有权知道触发点。
  // 把每段的命中词/结构原因一起带回去，界面上逐段显示，而不是让人猜。
  const unitByLine = new Map(selected.map((u) => [u.line, u]));
  const flagged = applied.applied
    .map((a) => {
      const u = unitByLine.get(a.line);
      if (!u) return null;
      return {
        line: a.line,
        para: u.id + 1,
        score: +u.score.toFixed(2),
        hits: u.hits,
        reasonWords: [...new Set((u.reasons || []).map((x) => x.word).filter(Boolean))].slice(0, 6),
        reasonRules: [...new Set((u.reasons || []).map((x) => x.rule).filter(Boolean))].slice(0, 4),
        reasonLabels: [...new Set((u.reasons || []).map((x) => ruleLabel(x.rule)).filter(Boolean))].slice(0, 4),
      };
    })
    .filter(Boolean);

  // 「花了钱但一个字都没改」是最该被看见的情况：以前这种情况只显示
  // 「采纳 0 段」，既不知道是模型没按格式回、还是回复被长度规则拒了，
  // 用户只能一次次重试继续花钱（实测流水里有 9 条 applied=0 的真实调用）。
  // 所以这里把失败原因和一小段原始回复一起记下来。
  const nothingDone = applied.applied.length === 0;
  const why = !nothingDone
    ? null
    : parsed.error
      ? `模型回复没能解析成 JSON：${parsed.error}`
      : !parsed.patches.length
        ? '模型回复里没有可用的改写内容'
        : applied.rejected.length
          ? `改出来的段落全被拒：${applied.rejected.map((r) => r.why).join('、')}`
          : '编号没对上原文段落（相似度也没匹配上）';
  const diag = nothingDone
    ? {
        why,
        parseError: parsed.error || null,
        how: solved.how,
        replyChars: String(out.content || '').length,
        replyPreview: String(out.content || '').slice(0, 300),
        unmatched: unmatched.length,
        rejected: applied.rejected.slice(0, 6).map((r) => r.why),
        finishReason: out.finishReason || null,
      }
    : null;

  // 真实用量入账（失败那条不会走到这里，所以流水里只有真正花掉的钱）
  const lastEntry = meter.entries[meter.entries.length - 1] || {};
  recordCost({
    kind: 'rewrite',
    // 这里要记「动作」（deslop/expand/hook），不能记 built0.mode——
    // 后者是提示词的排版名（单元编号/整篇混排），三种动作都会是同一个值，
    // 结果 expense 面板的「按动作」永远只剩「去AI味」一类（summarizeCost 与
    // 界面都按 deslop/expand/hook 去映射）。排版名另存 layout 备查。
    mode,
    layout: built0.mode,
    provider: out.usage?.provider || cfg.provider,
    model: out.usage?.model || cfg.model || null,
    input: out.usage?.input,
    output: out.usage?.output,
    cached: out.usage?.cached,
    cost: lastEntry.cost,
    priced: lastEntry.costInfo ? lastEntry.costInfo.known !== false : true,
    priceBy: lastEntry.costInfo?.priceBy || null,
    priceKey: lastEntry.costInfo?.priceKey || null,
    latencyMs: out.latencyMs,
    sentWords: built0.savings?.sentWords,
    totalWords: built0.savings?.totalWords,
    applied: applied.applied,
    units: selected.length,
    why: why ? String(why).slice(0, 60) : null,
    diag,
  });

  return {
    ok: true,
    text: applied.text,
    applied: applied.applied,
    rejected: applied.rejected,
    unmatched: unmatched.length,
    changedWords: applied.changedWords,
    flagged,
    why,
    diag,
    mode: built0.mode,   // 提示词排版名（单元编号 / 整篇混排），给「免 Key」那套提示词显示用
    action: mode,        // 用户选的动作：deslop / expand / hook
    savings: built0.savings,
    selectedLines: built0.selectedLines, selectedParas: built0.selectedParas,
    skippedShort: shortQuoteSkipped(units, cfg, opts),
    prompt: {
      chars: promptInfo.chars,
      estIn: promptInfo.estIn,
      estOut: promptInfo.estOut,
      baselineIn: promptInfo.baselineIn,
      savedPct: promptInfo.savedPct,
    },
    usage: out.usage,
    cost: meter.total,
    sessionCost: SESSION_METER.total,
    latencyMs: out.latencyMs,
    raw: out.content,
    before: { score: before.score, level: before.level, words: before.stats.words },
    after: { score: after.score, level: after.level, words: after.stats.words },
    afterDetail: runCheck(applied.text),
  };
}

/**
 * 多轮迭代改写。
 *
 * 默认 rounds=1，行为与改动前**完全一致**（直接透传单轮结果，不做任何包装），
 * 所以老调用方零影响。给了 rounds>1 才循环：
 *   · 每轮基于上一轮的成稿重新分析、重新选段 —— 手动反复跑同一份原文，
 *     会被同样那几段反复命中，钱花了分数不动；
 *   · 分数达标（< target）就停；
 *   · **分数不再下降也停** —— 实测 mock 第 2、3 轮都「采纳 12 段」但分数停在 76
 *     （改动幅度太小，密度没变），继续跑只是白花钱。
 *
 * 和 CLI 的 `deslop --rounds` 是同一套语义，两边保持一致。
 */
async function runRewrite(text, cfg, opts = {}) {
  const rounds = Math.max(1, Math.min(5, Number(opts.rounds) || 1));
  if (rounds === 1) return runRewriteOnce(text, cfg, opts);

  const target = Number(opts.target) || 25;
  const log = [];
  let cur = text;
  let last = null;
  let prevScore = null;

  for (let round = 1; round <= rounds; round += 1) {
    const scored = analyze(cur);
    if (round > 1 && scored.score < target) break;   // 已达到目标

    const r = await runRewriteOnce(cur, cfg, opts);
    // 单轮的失败（无 key / 已经够干净 / 调用出错）直接返回，不要吞掉原因
    if (!r.ok) return round === 1 ? r : { ...r, rounds: log };

    const gained = r.after.score < r.before.score;
    log.push({
      round,
      scoreBefore: r.before.score,
      scoreAfter: r.after.score,
      applied: r.applied.length,
      rejected: r.rejected.length,
    });

    cur = r.text;
    last = r;

    if (r.after.score < target) break;               // 达标
    if (!gained) break;                              // 分数没降，再跑也是白花钱
    const now = r.after.score;
    if (prevScore !== null && now >= prevScore) break;
    prevScore = now;
  }

  if (!last) return runRewriteOnce(text, cfg, opts);
  return {
    ...last,
    rounds: log,
    roundCount: log.length,
    stoppedReason:
      last.after.score < target
        ? 'target_reached'
        : log.length >= rounds
          ? 'max_rounds'
          : 'no_improvement',
    // before 始终是**最初**那稿的分数，否则用户看不出总变化
    before: { ...last.before, score: log[0].scoreBefore },
    originalScore: log[0] ? log[0].scoreBefore : last.before.score,
  };
}

/**
 * 「副驾驶」模式：不调模型，只把省 token 的 prompt 导出来，用户拿去 DSH / 任意聊天窗口里跑，
 * 再把模型回的 JSON 贴回来。步骤 2（applyReply）负责回填。
 */
function buildPrompt(text, cfg, opts = {}) {
  const mode = opts.mode || 'deslop';
  const before = analyze(text);
  const units = buildUnits(text, { spans: before.spans });
  const selected = selectUnits(units, cfg, opts);
  if (!selected.length) {
    return { ok: false, code: 'nothing_selected', message: '没有命中段落，没什么要改的。', before: runCheck(text) };
  }
  const sv = savings(text, units, selected);
  const modeOpts = { mode, withContext: opts.withContext !== false, extra: opts.extra, selected };
  const size = (m) => m.messages.reduce((a, x) => a + x.content.length, 0);
  let built = buildMessages(text, units, { ...modeOpts, compact: false });
  let compact = false;
  const alt = buildMessages(text, units, { ...modeOpts, compact: true });
  if (size(alt) < size(built)) {
    built = alt;
    compact = true;
  }
  const { messages, wordsSent } = built;
  const promptChars = messages.reduce((a, m) => a + m.content.length, 0);
  const estIn = Math.ceil(promptChars / 1.15);
  const estOut = mode === 'expand' ? Math.ceil(wordsSent * 2.2 * 1.1) : Math.ceil(wordsSent * 1.2 * 1.1);
  const baselineIn = Math.ceil(text.length / 1.15);
  const plain = messages.map((m) => (m.role === 'system' ? `【系统提示】\n${m.content}` : `【要发给模型的内容】\n${m.content}`)).join('\n\n');
  // 给「贴回来」这一步的兜底骨架：把模型回的 t 按 i 填进来就行，省得手抖写错编号
  const pairs = selected.map((u) => ({ i: u.id, t: '' }));
  return {
    ok: true,
    mode: compact ? '整篇混排' : '单元编号',
    action: mode,
    compact,
    // 「都导出提示词了，还要不要拦？」→ 不拦，但必须让界面能提示：整篇本来就干净。
    cleanGate: mode === 'deslop' && before.score < CLEAN_GATE && !(Array.isArray(opts.lines) && opts.lines.length),
    score: before.score,
    level: before.level,
    skippedShort: shortQuoteSkipped(units, cfg, opts),
    selectedLines: selected.map((u) => u.line), selectedParas: selected.map((u) => u.id + 1),
    pairs,
    savings: sv,
    prompt: {
      chars: promptChars,
      estIn,
      estOut,
      baselineIn,
      savedPct: +(((baselineIn - estIn) / baselineIn) * 100).toFixed(1),
      text: plain,
      messages,
    },
    before: runCheck(text),
  };
}

/** 把模型回的 JSON 贴回来，本地回填 + 复检。 */
function applyReply(text, cfg, opts = {}) {
  const mode = opts.mode || 'deslop';
  const reply = String(opts.reply || '');
  if (!reply.trim()) return { ok: false, code: 'empty_reply', message: '还没贴模型返回的内容。' };
  const bounds = Array.isArray(opts.lines) && opts.lines.length
    ? { lines: opts.lines }
    : { onlyWholeText: true };
  const before = analyze(text);
  const units = buildUnits(text, { spans: before.spans });
  const selected = bounds.onlyWholeText ? selectUnits(units, cfg, opts) : selectUnits(units, cfg, bounds);
  if (!selected.length) return { ok: false, code: 'nothing_selected', message: '按当前设置没有要改的段落。' };
  const parsed = parsePatches(reply);
  if (!parsed.patches.length) {
    return { ok: false, code: parsed.error || 'no_patch', message: '没从回复里认出 JSON。要求模型只回一个 JSON 数组，形如 [{"i":3,"t":"改写后的整段"}]。' };
  }
  const solved = resolvePatches(selected, parsed.patches);
  const { patches, unmatched } = solved;
  const applied = applyPatches(text, selected, patches, {
    minRatio: mode === 'expand' ? 1.2 : 0.5,
    maxRatio: mode === 'expand' ? 3.5 : 2.0,
  });
  const after = analyze(applied.text);
  return {
    ok: true,
    text: applied.text,
    applied: applied.applied,
    rejected: applied.rejected,
    unmatched: unmatched.length,
    changedWords: applied.changedWords,
    selectedLines: selected.map((u) => u.line), selectedParas: selected.map((u) => u.id + 1),
    before: { score: before.score, level: before.level, words: before.stats.words },
    after: { score: after.score, level: after.level, words: after.stats.words },
    afterDetail: runCheck(applied.text),
  };
}

/* ------------------------------------------------------------------ *
 * HTTP
 * ------------------------------------------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function send(res, code, body, type = 'application/json; charset=utf-8') {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
  res.end(buf);
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function route(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;

  // ---- 静态文件
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    const html = await fsp.readFile(path.join(WEB_DIR, 'index.html'));
    return send(res, 200, html, MIME['.html']);
  }
  // 让界面能 import 本地模块（一键文字体检用的 lib/tidy.mjs 就走这里）。
  // 只允许 lib/ 下面、且扩展名是 .mjs/.js 的文件——挡掉 ../ 越权和读配置。
  if (req.method === 'GET' && (p.startsWith('/lib/') || p === '/lib')){
    const rel = p.replace(/^\/+/, '').replace(/\\/g, '/');
    const abs = path.resolve(HERE, rel);
    const libRoot = path.resolve(HERE, 'lib') + path.sep;
    if (!abs.startsWith(libRoot) || !/\.(mjs|js)$/i.test(abs))
      return send(res, 400, { ok: false, message: '只能取 lib/ 下的 .mjs/.js' });
    const buf = await fsp.readFile(abs).catch(() => null);
    if (!buf) return send(res, 404, { ok: false, message: 'not found: ' + rel });
    return send(res, 200, buf, MIME['.js']);
  }
  if (req.method === 'GET' && p === '/api/config') {
    const cfg = loadConfig();
    const { apiKey, ...rest } = cfg;
    return send(res, 200, { ...rest, apiKeyTail: apiKey ? apiKey.slice(-4) : '', status: providerStatus(cfg) });
  }
  if (req.method === 'POST' && p === '/api/config') {
    const patch = JSON.parse((await readBody(req)) || '{}');
    const next = saveConfig(patch);
    const { apiKey, ...rest } = next;
    return send(res, 200, { ...rest, apiKeyTail: apiKey ? apiKey.slice(-4) : '', status: providerStatus(next) });
  }
  if (req.method === 'POST' && p === '/api/check') {
    const { text = '' } = JSON.parse((await readBody(req)) || '{}');
    if (text.length > MAX_TEXT) return send(res, 200, { error: `文本太长（${text.length} 字符），上限 ${MAX_TEXT}` });
    const t0 = Date.now();
    const r = runCheck(text);
    r.ms = Date.now() - t0;
    return send(res, 200, r);
  }
  if (req.method === 'POST' && p === '/api/probe') {
    // 花几十 token 真调一次，确认 key 能用、模型名对不对
    const cfg = loadConfig();
    const st = providerStatus(cfg);
    if (!st.hasKey) return send(res, 200, { ok: false, message: '没有可用的 API Key' });
    const meter = new UsageMeter();
    try {
      const out = await callLLM(
        [
          { role: 'system', content: '你是一个测试探针，只回一个汉字。' },
          { role: 'user', content: '回一个“好”字就行。' },
        ],
        { provider: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, maxTokens: 16, temperature: 0, timeoutMs: 30000, usageMeter: meter },
      );
      meter.add(out.usage || {});
      SESSION_METER.add(out.usage || {});
      const probeEntry = meter.entries[meter.entries.length - 1] || {};
      recordCost({
        kind: 'probe',
        provider: out.usage?.provider || cfg.provider,
        model: out.usage?.model || cfg.model || null,
        input: out.usage?.input,
        output: out.usage?.output,
        cached: out.usage?.cached,
        cost: probeEntry.cost,
        priced: probeEntry.costInfo ? probeEntry.costInfo.known !== false : true,
        priceBy: probeEntry.costInfo?.priceBy || null,
        priceKey: probeEntry.costInfo?.priceKey || null,
        latencyMs: out.latencyMs,
      });
      return send(res, 200, {
        ok: true,
        message: `连接正常，模型回：「${String(out.content || '').trim().slice(0, 20)}」`,
        model: st.model,
        usage: out.usage,
        cost: meter.total,
        sessionCost: SESSION_METER.total,
        latencyMs: out.latencyMs,
      });
    } catch (err) {
      return send(res, 200, { ok: false, message: `${err.code || 'error'}: ${err.message}` });
    }
  }
  if (req.method === 'POST' && p === '/api/prompt') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const text = body.text || '';
    if (!text.trim()) return send(res, 400, { ok: false, message: '没有正文' });
    if (text.length > MAX_TEXT) return send(res, 400, { ok: false, message: `文本太长（${text.length} 字符）` });
    const cfg = loadConfig();
    return send(res, 200, buildPrompt(text, cfg, body));
  }
  if (req.method === 'POST' && p === '/api/apply') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const text = body.text || '';
    if (!text.trim()) return send(res, 400, { ok: false, message: '没有正文' });
    const cfg = loadConfig();
    return send(res, 200, applyReply(text, cfg, body));
  }
  if (req.method === 'POST' && p === '/api/rewrite') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const text = body.text || '';
    if (!text.trim()) return send(res, 400, { ok: false, message: '没有正文' });
    if (text.length > MAX_TEXT) return send(res, 400, { ok: false, message: `文本太长（${text.length} 字符）` });
    const cfg = loadConfig();
    const r = await runRewrite(text, cfg, body);
    return send(res, 200, r);
  }
  if (req.method === 'GET' && p === '/api/usage') {
    // 费用明细：跨重启的流水 + 本次运行 + 今天 + 按天/按模式分布
    const cfg = loadConfig();
    const st = providerStatus(cfg);
    const allTime = summarizeCost(LEDGER);
    // 只回最近 60 条明细，界面够看，也别把包撑大
    allTime.entries = LEDGER.slice(-60).reverse();
    return send(res, 200, {
      ok: true,
      currency: 'CNY',
      all: allTime.all,
      today: allTime.today,
      days: allTime.days.slice(0, 14),
      modes: allTime.modes,
      entries: allTime.entries,
      ledgerCount: LEDGER.length,
      session: SESSION_METER.total,
      provider: st.provider,
      model: st.model,
      price: priceTableFor(cfg.provider, cfg.model),
      priceNote: '单价按每 100 万 tokens 计（人民币），缓存命中价更低。deepseek 为官方价，gemini / claude / openai 为近似值，可在 lib/providers.mjs 的 PRICE_TABLE 里改。',
      file: COST_FILE,
    });
  }
  if (req.method === 'POST' && p === '/api/usage/reset') {
    const { scope = 'ledger' } = JSON.parse((await readBody(req)) || '{}');
    if (scope === 'ledger' || scope === 'all') {
      LEDGER = [];
      saveCostLog();
    }
    if (scope === 'session' || scope === 'all') SESSION_METER.reset();
    return send(res, 200, { ok: true, scope, ledgerCount: LEDGER.length, session: SESSION_METER.total });
  }
  // 内置样例（空态引导用）：样例本来就在 test/samples 里当回归语料用，
  // 直接复用同一份文件 —— 免得维护两份；只暴露固定白名单里的 .txt。
  if (req.method === 'GET' && p === '/api/samples') {
    const dir = path.join(HERE, 'test', 'samples');
    const names = {
      'slop-dushi': ['AI 味重 · 都市', 'ai'],
      'slop-kehuan': ['AI 味重 · 科幻', 'ai'],
      'slop-wuxianxian': ['AI 味重 · 无限流', 'ai'],
      'slop-xianxia': ['AI 味重 · 仙侠', 'ai'],
      'slop-xuanhuan': ['AI 味重 · 玄幻', 'ai'],
      'slop-yanqing': ['AI 味重 · 言情', 'ai'],
      'CONTROL-natural-kouyu': ['自然口语（对照组）', 'human'],
      'dushi-lingchendian': ['自然 · 都市', 'human'],
      'dushi-zhichang-shangxian': ['自然 · 都市职场', 'human'],
      'kehuan-moshi-diri': ['自然 · 科幻末日', 'human'],
      'wuxianxian-lunhui': ['自然 · 无限流', 'human'],
      'xianxia-wendao': ['自然 · 仙侠', 'human'],
      'xuanhuan-fentian': ['自然 · 玄幻', 'human'],
      'xuanyi-disanbayaoshi': ['自然 · 悬疑', 'human'],
      'yanqing-xiayu': ['自然 · 言情', 'human'],
    };
    const samples = [];
    for (const id of Object.keys(names)) {
      const f = path.join(dir, id + '.txt');
      let text = '';
      try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
      let score = null, level = '';
      try { const a = analyze(text); score = a.score; level = a.level; } catch { /* 样例坏了也别 500 */ }
      samples.push({ id, name: names[id][0], group: names[id][1], chars: text.length, score, level, text });
    }
    samples.sort((a, b) => (b.score || 0) - (a.score || 0));
    return send(res, 200, { ok: true, samples });
  }
  if (req.method === 'GET' && p === '/api/status') {
    // 启动脚本靠它判断「是不是已经有一个工作台在跑了」，免得重复起一个实例。
    // dataDir/isolated 是给自检脚本看的：isolated=false 说明这个实例用的是用户自己的草稿/配置/流水，
    // smoke.mjs / guitest.mjs 会拒绝在它身上跑（它们会写 draft.txt）。
    return send(res, 200, {
      ok: true, app: 'dsnovel-app', version: 1, pid: process.pid,
      port: PORT, startedAt: STARTED_AT, uptimeMs: Date.now() - STARTED_AT,
      dataDir: DATA_DIR, isolated: DATA_DIR !== HERE,
      lock: LOCK_HELD ? { pid: process.pid, file: LOCK_FILE } : null,
    });
  }
  if (req.method === 'POST' && p === '/api/shutdown') {
    // 关掉工作台（界面上那个「退出」按钮）。先回包再退出，浏览器才收得到。
    send(res, 200, { ok: true, message: '工作台正在关闭。要再用就双击桌面的「小说去AI味」。' });
    setTimeout(() => {
      releaseLock();
      try { if (fs.existsSync(PORT_FILE)) fs.unlinkSync(PORT_FILE); } catch {}
      process.exit(0);
    }, 300);
    return;
  }
  if (req.method === 'POST' && p === '/api/open') {
    const { file, text } = JSON.parse((await readBody(req)) || '{}');
    if (typeof text === 'string') {
      fs.writeFileSync(DRAFT_FILE, text, 'utf8');
      return send(res, 200, { ok: true, text, file: DRAFT_FILE });
    }
    const abs = path.resolve(file || '');
    const st = await fsp.stat(abs).catch(() => null);
    if (!st || !st.isFile()) return send(res, 400, { ok: false, message: `读不到这个文件：${abs}` });
    if (st.size > 8 * 1024 * 1024) return send(res, 400, { ok: false, message: '文件超过 8MB，先切一下再进来' });
    let t = await fsp.readFile(abs, 'utf8');
    if (t.charCodeAt(0) === 0xfeff) t = t.slice(1);
    fs.writeFileSync(DRAFT_FILE, t, 'utf8');
    return send(res, 200, { ok: true, text: t, file: abs, bytes: st.size });
  }
  if (req.method === 'POST' && p === '/api/save') {
    const { file, text } = JSON.parse((await readBody(req)) || '{}');
    const target = file ? path.resolve(file) : RESULT_FILE;
    await fsp.mkdir(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text ?? '', 'utf8');
    return send(res, 200, { ok: true, file: target });
  }
  // 自动暂存：界面每 2 秒把当前正文写进来，浏览器崩了也不丢
  if (req.method === 'POST' && p === '/api/stash') {
    const { text = '' } = JSON.parse((await readBody(req)) || '{}');
    if (text.length > MAX_TEXT * 2) return send(res, 200, { ok: true, skipped: 'too_long' });
    const prev = fs.existsSync(DRAFT_FILE) ? fs.readFileSync(DRAFT_FILE, 'utf8') : null;
    fs.writeFileSync(DRAFT_FILE, text, 'utf8');
    // 每 5 分钟留一个带时间戳的快照，改坏了能一直往回翻
    let snapshot = null;
    if (text.trim() && text !== prev && Date.now() - lastSnapshotAt > SNAPSHOT_MS) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const f = path.join(BACKUP_DIR, `${stamp}.txt`);
      try {
        await fsp.mkdir(BACKUP_DIR, { recursive: true });
        // 只在内容真的不同时落盘，避免长时间挂着刷出一堆同样的文件
        const newest = listSnapshots()[0];
        if (!newest || fs.readFileSync(newest.file, 'utf8') !== text) {
          fs.writeFileSync(f, text, 'utf8');
          snapshot = f;
        }
        lastSnapshotAt = Date.now();
      } catch { /* 快照失败不影响编辑 */ }
    }
    return send(res, 200, { ok: true, snapshot });
  }
  if (req.method === 'GET' && p === '/api/draft') {
    const text = fs.existsSync(DRAFT_FILE) ? fs.readFileSync(DRAFT_FILE, 'utf8') : '';
    return send(res, 200, { text, snapshots: listSnapshots().slice(0, 10) });
  }
  // 全部快照清单（快照对话框用）：只给元信息，正文要 POST /api/snapshot 单独取
  if (req.method === 'GET' && p === '/api/snapshots') {
    return send(res, 200, { ok: true, snapshots: listSnapshots() });
  }
  // 读回某个快照
  if (req.method === 'POST' && p === '/api/snapshot') {
    const { file } = JSON.parse((await readBody(req)) || '{}');
    const safe = path.resolve(String(file || ''));
    if (!safe.startsWith(BACKUP_DIR + path.sep)) return send(res, 400, { ok: false, message: '只能读本站自己的快照。' });
    if (!fs.existsSync(safe)) return send(res, 404, { ok: false, message: '快照不存在。' });
    return send(res, 200, { ok: true, file: safe, text: fs.readFileSync(safe, 'utf8') });
  }
  return send(res, 404, { error: 'not found' });
}

/** backups/ 下按时间倒序的快照清单（只认我们自己写的 .txt）。 */
function listSnapshots() {
  try {
    return fs.readdirSync(BACKUP_DIR)
      .filter((f) => /^\d{4}-\d{2}-\d{2}T[\d-]+\.txt$/.test(f))
      .sort()
      .reverse()
      .map((f) => {
        const full = path.join(BACKUP_DIR, f);
        const st = fs.statSync(full);
        return { file: full, name: f, bytes: st.size, mtime: st.mtimeMs };
      });
  } catch { return []; }
}

const PORT = Number(process.env.DSNOVEL_PORT || 8788);
const BASE_URL = `http://127.0.0.1:${PORT}`;

/**
 * 一人一份数据：同一个 DATA_DIR 只允许一个工作台实例在跑。
 *
 * 为什么要这个：配置、正文草稿、费用流水这些文件，都是一个实例在内存里拿一份、
 * 然后整个文件重写回去（LEDGER 只在启动时读一次，之后 recordCost 每次整体覆盖）。
 * 一旦有两个实例指向同一份数据，谁最后写谁赢，另一个人的编辑就凭空消失——
 * 账本也会丢条目、串起来。
 *
 * 所以启动时在数据目录里放一个 .lock：
 *   - 里面记下自己的 PID、端口、启动时间
 *   - 开服前先问一句「那个 PID 还活着吗」
 *       · 活着   → 拒绝启动，并给出老实例的地址和「怎么办」的几种选择
 *       · 已死了 → 这是崩过一次留下的残留锁，直接抢过来（新实例接管）
 *   - 正常退出（界面上的「退出」按钮 / Ctrl+C）时把锁删掉
 * 加锁的范围只有「真的起服务」这一条路：--status / --open 只是问一句/开浏览器，
 * 问话本身不该被锁挡住，所以它们不加锁。
 */
function readLock() {
  try { return JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')); } catch { return null; }
}

/** 判断一个进程还活着。EPERM 也算活着（进程存在，只是没权限去探测它）。 */
function isAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err && err.code === 'EPERM'; }
}

/** 用 /api/status 认门：这个端口上活着的是不是我们自家的实例。 */
async function probeStatus(port, timeoutMs = 900) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: ac.signal });
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.app === 'dsnovel-app' ? j : null;
  } catch { return null; } finally { clearTimeout(t); }
}

async function acquireLock() {
  const prev = readLock();
  if (prev && isAlive(Number(prev.pid)) && Number(prev.pid) !== process.pid) {
    const p = Number(prev.port) || PORT;
    // PID 还在，但这个端口上认不出工作台（换过人？）——别急着放行，按老 PID 再确认一次
    const st = await probeStatus(p);
    if (st || prev.port === undefined) {
      if (st) SESSION_CONFLICT = { pid: Number(prev.pid), port: p, since: prev.startedAt, status: st };
      return false;
    }
  }
  // 没有锁、或者锁的主人已经死了（上次崩了没清干净）→ 接管
  try {
    fs.writeFileSync(LOCK_FILE, JSON.stringify({
      pid: process.pid, port: PORT, startedAt: new Date().toISOString(),
      tookOverFrom: prev && prev.pid !== process.pid ? prev.pid : undefined,
    }, null, 2), 'utf8');
    return true;
  } catch { return true; } // 写不了锁（只读目录之类）也不该拦着人用
}

function releaseLock() {
  try {
    const cur = readLock();
    if (cur && Number(cur.pid) === process.pid && fs.existsSync(LOCK_FILE)) fs.unlinkSync(LOCK_FILE);
  } catch { /* 删不掉就算了，下次启动会当成残留锁抢过来 */ }
}

/** 被别的实例占着时，启动就停在这里，把话说清楚。 */
function printConflict() {
  const c = SESSION_CONFLICT || {};
  const url = `http://127.0.0.1:${c.port || PORT}/`;
  console.log('');
  console.log('  已经有一个工作台在跑，共用同一份正文和账本了，所以这个先不启动。');
  console.log(`  正在跑的那个：${url}（PID ${c.pid || '?'}${c.since ? '，' + String(c.since).slice(0, 19).replace('T', ' ') + ' 起' : ''}）`);
  console.log('  直接用上面那个就行；真要开新的，选一种：');
  console.log('    · 关掉老的：界面右上角「退出」，或任务管理器结束那个 node.exe');
  console.log(`    · 换个端口，数据自己一份：set DSNOVEL_PORT=8790 再启动`);
  console.log(`    · 只想干净重来：删掉 ${LOCK_FILE} 后重开（老实例还在的话，它会继续用内存那份）`);
  console.log('');
}

let SESSION_CONFLICT = null;
let LOCK_HELD = false;

/** 启一个后台进程去开浏览器（失败也不影响服务本身）。
 *  故意用 spawnSync：spawn() 是异步的，紧接着 process.exit() 会在 Windows 上
 *  撞 libuv 的 "Assertion failed: ... UV_HANDLE_CLOSING" 直接崩掉。 */
function openBrowser(url) {
  try {
    spawnSync('cmd', ['/c', 'start', '', url], { stdio: 'ignore', windowsHide: true });
  } catch {}
}

/** 某个端口上是不是已经有工作台在跑。
 *  先用 /api/status 认门；老版本没这个接口（404）时退回「根路径能回 HTML 就算」。 */
async function probeWorkbench(port, timeoutMs = 900) {
  const get = async (p) => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { signal: ac.signal });
      return r;
    } finally { clearTimeout(t); }
  };
  try {
    const r = await get('/api/status');
    if (r.ok) {
      const j = await r.json();
      if (j && j.app === 'dsnovel-app') return j;
    }
  } catch { return null; } // 连不上 = 没人在跑
  // 端口有响应但不是新接口：可能是旧版本实例，照样别重复起
  try {
    const r2 = await get('/');
    if (r2.ok) return { app: 'dsnovel-app', legacy: true, pid: null, port };
  } catch {}
  return null;
}

/** 读一个 flag 后面的数字（`--open 8790`），没有就退回 DSNOVEL_PORT / 8788。 */
function flagPort(name) {
  const i = process.argv.indexOf(name);
  const digits = i >= 0 ? (/\d+/.exec(process.argv[i + 1] || '') || [])[0] : undefined;
  return Number(digits || 0) || PORT;
}

/**
 * 启动前的三种模式，都在这里收口，**必须 return true 表示「别再往下起服务了」**：
 *   node server.mjs --status [端口]   问一句：这端口上有工作台吗（退出码 0=有 / 3=没有）
 *   node server.mjs --open   [端口]   开工作台：已经在跑就开浏览器并退出 0；没在跑退出 3（启动脚本据此决定要不要起服务）
 *   node server.mjs                    没带 flag = 真的起服务
 * 注意：**这一句 return 不能省**——少了它，flag 模式跑完还会继续往下 listen，
 * 于是「检查一下」也会顺手起一个服务，还会打出莫名其妙的端口冲突提示。
 */
async function main() {
  if (process.argv.includes('--status')) {
    const port = flagPort('--status');
    const info = await probeWorkbench(port);
    console.log(JSON.stringify({ running: !!info, port, pid: info && info.pid ? info.pid : null }));
    process.exitCode = info ? 0 : 3;
    return;
  }

  if (process.argv.includes('--open')) {
    const port = flagPort('--open');
    const info = await probeWorkbench(port);
    if (info) {
      console.log(`  工作台已经在跑（端口 ${port}${info.pid ? '，PID ' + info.pid : ''}），这就帮你打开浏览器。`);
      openBrowser(`http://127.0.0.1:${port}/`);
      process.exitCode = 0;
    } else {
      console.log('  还没有工作台在跑，正在启动……');
      process.exitCode = 3; // 启动脚本按 3 来决定「该起服务了」
      startServer(port);
    }
    return;
  }

  // 真的起服务之前先拿锁：同一份数据只允许一个实例在写。
  // 注意 --status / --open 不加锁（它们只是问一句、开个浏览器，被锁挡住反而没法用）。
  if (!(await acquireLock())) {
    printConflict();
    process.exitCode = 4; // 4 = 数据被别的实例占着（0=已在跑 3=没在跑，见上面的约定）
    return;
  }
  LOCK_HELD = true;
  process.on('exit', releaseLock);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { releaseLock(); process.exit(0); });
  }

  startServer();
}

function startServer(port = PORT) {
  const server = http.createServer((req, res) => {
    // ---- DNS rebinding 防护 ----
    // 实测问题：不校验 Host 头时，`curl -H "Host: evil.example.com" http://127.0.0.1:8788/api/status`
    // 也返回 200。这意味着一个恶意网页可以把域名解析到 127.0.0.1，
    // 然后从浏览器里读走用户正在写的稿子（/api/draft）或配置。
    // 只接受本机名字，其它一律 403。
    const host = String(req.headers.host || '').toLowerCase();
    const hostname = host.replace(/:\d+$/, '');
    const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
    if (hostname && !ALLOWED_HOSTS.has(hostname)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, message: '只接受本机访问（Host: ' + hostname + ' 被拒绝）' }));
      return;
    }

    // ---- 跨站请求防护 ----
    // 即便 Host 对，也要看 Origin：浏览器发跨站请求时会带 Origin 头。
    // 只允许同源（本机）或没有 Origin（curl / 直接打开文件）。
    const origin = req.headers.origin;
    if (origin) {
      let ok = false;
      try {
        const u = new URL(origin);
        ok = ALLOWED_HOSTS.has(u.hostname) || ALLOWED_HOSTS.has('[' + u.hostname + ']');
      } catch { ok = false; }
      if (!ok) {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, message: '拒绝跨站请求（Origin: ' + origin + '）' }));
        return;
      }
    }

    route(req, res).catch((err) => {
      send(res, 500, { ok: false, message: String(err && err.message ? err.message : err) });
    });
  });

  // 端口已被占用 = 已经开着一个工作台，直接开浏览器就行，不用报错吓人
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      const url = `http://127.0.0.1:${port}/`;
      console.log(`  端口 ${port} 上已经有工作台在跑了：${url}`);
      if (LAUNCHER_MODE) {
        console.log('  直接帮你开浏览器。');
        openBrowser(url);
      }
      releaseLock();
      setTimeout(() => process.exit(0), LAUNCHER_MODE ? 1200 : 300);
      return;
    }
    console.error('  启动失败：' + err.message);
    releaseLock();
    process.exit(1);
  });

  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}/`;
    process.exitCode = 0; // 起好了就是成功（--open 模式下之前先设的 3 要撤回）
    // 记下自己用的端口，启动脚本/别的工具靠它找到正在跑的这个实例
    try { fs.writeFileSync(PORT_FILE, String(port) + '\n'); } catch {}
    console.log('');
    console.log('  小说去 AI 味 · 本地工作台已启动');
    console.log('  ' + url);
    console.log('  （关掉这个黑窗口就是退出；正文只在本机处理，只有点「开始改写」才联网）');
    console.log('');
    if (process.env.DSNOVEL_NO_OPEN !== '1') openBrowser(url);
  });
}

await main();
