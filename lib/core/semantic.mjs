/**
 * lib/core/semantic.mjs —— 用模型判断「纯规则做不准」的那几项。
 *
 * 为什么需要这一层：
 * 规则层能数词、能量句长、能抓「那是…那是…」这种模板连发，但有三件事它做不准：
 *   1. **说明文腔**——「这个世界分为三层…」是在讲设定，而「雷云翻涌如沸」是画面。
 *      两者都没有动作词，正则分不开（试过三版都失败，见 commit 68a3471）。
 *   2. **环境是否推进剧情**——同样一段写景，有的是氛围，有的是注水。
 *   3. **show / tell 比例**——「他很悲伤」和「她删了聊天记录」的区别，规则看不出来。
 *
 * 这些东西需要理解语义。所以做成**可选**的一步：用户有 key 才跑，没有就跳过，
 * 绝不让纯本地能力因此退化。
 *
 * 设计约束（都是被真实教训逼出来的）：
 *   · **一次调用判全部**：不要每项调一次模型，那是拿钱换精度的笨办法。
 *   · **只判问题段落**：先让规则层挑出可疑段落，模型只看这些，省钱且聚焦。
 *   · **失败必须降级**：模型超时/报错/回不出 JSON → 返回 available:false，
 *     调用方当这一层不存在，继续用规则结果。绝不让整次检测失败。
 *   · **不许模型改原文**：它只打分和给理由，一个字的正文都不许改。
 */

import { callLLM, LLMError } from '../providers.mjs';
import { analyze } from './analyze.mjs';
import { sentences, countWords } from './segment.mjs';

/** 送给模型判的段落上限。再多就是烧钱，而且长文也没必要逐段看。 */
const MAX_UNITS = 12;
/** 每段最多送多少字（够判断语气，不必整段）。 */
const MAX_CHARS_PER_UNIT = 400;

/**
 * 组装判定用的提示词。
 *
 * 刻意把三项拆成明确的定义 + 反例，因为「AI 味」这个词太虚，
 * 不给锚点模型会瞎答。
 */
function buildJudgeMessages(units) {
  const system = [
    '你是一个严格的中文小说编辑。你的任务不是改稿，是**只做判断**。',
    '',
    '你会收到若干段小说正文。对每一段，判断下面三项，各给 0~10 分（越高问题越严重）：',
    '',
    '1. exposition（说明文腔）：这段是不是在「讲设定/讲道理」，而不是在「写事/写画面」。',
    '   高分示例：「这个世界分为三层，第一层是…第二层是…第三层是…」',
    '   低分示例：「九天之上，雷云翻涌如沸，像一只手把苍穹揉成墨色」——虽然有解释性词汇，但有明确画面。',
    '',
    '2. filler（注水）：这段删掉，故事会不会受影响？',
    '   高分示例：连着写「天很蓝、风很轻、阳光很好」，但没有人物、没有冲突、没有信息。',
    '   低分示例：写景里带着人物情绪或推动情节。',
    '',
    '3. tell（直说）：作者是不是直接告诉读者情绪/结论，而不是让读者看出来。',
    '   高分示例：「她非常悲伤」「他终于意识到一切都不同了」「命运开始转动」',
    '   低分示例：「她删了聊天记录，又恢复了一遍，删了第二遍」',
    '',
    '严格按 JSON 返回，不要任何解释文字，不要 markdown 代码块：',
    '{"items":[{"i":0,"exposition":0-10,"filler":0-10,"tell":0-10,"why":"一句话理由（20字内）"}]}',
    '',
    'i 对应输入里的段落编号。每一段都要有一项，不许漏。',
  ].join('\n');

  const parts = [];
  for (const u of units) {
    const body = u.text.length > MAX_CHARS_PER_UNIT
      ? u.text.slice(0, MAX_CHARS_PER_UNIT) + '…'
      : u.text;
    parts.push(`--- 段落 ${u.i}（${countWords(u.text)} 字）---`);
    parts.push(body);
  }

  return [
    { role: 'system', content: system },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

/** 从模型回复里抠 JSON；容忍 markdown 包裹和前后废话。 */
function parseJudge(raw) {
  const s = String(raw || '').trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1] : s;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end <= start) return { error: 'no_json_object' };
  let obj;
  try { obj = JSON.parse(body.slice(start, end + 1)); }
  catch (e) { return { error: 'json_parse_failed: ' + e.message }; }
  if (!obj || !Array.isArray(obj.items)) return { error: 'missing_items' };

  const items = [];
  for (const it of obj.items) {
    const i = Number(it && it.i);
    if (!Number.isFinite(i)) continue;
    const clamp = (v) => Math.max(0, Math.min(10, Number(v) || 0));
    items.push({
      i,
      exposition: clamp(it.exposition),
      filler: clamp(it.filler),
      tell: clamp(it.tell),
      why: typeof it.why === 'string' ? it.why.slice(0, 60) : '',
    });
  }
  if (!items.length) return { error: 'no_valid_items' };
  return { items };
}

/**
 * 挑「最值得让模型看」的段落。
 *
 * 不送全文：只送规则层已经标出来的段落（它们本来就可疑），
 * 再按分值排序取前 MAX_UNITS 段。这样长文也不会烧钱。
 */
function pickUnits(text, maxUnits = MAX_UNITS) {
  const r = analyze(text);
  const paras = text.split(/\n\s*\n/).filter((x) => x.trim());
  if (!paras.length) return [];

  // 用规则结果给出每段的「可疑度」，挑最高的一批
  const scored = paras.map((p, idx) => {
    const pStart = text.indexOf(p);
    const hits = r.spans.filter((s) => s.start >= pStart && s.start < pStart + p.length).length;
    return { i: idx, text: p.trim(), hits, words: countWords(p) };
  });
  scored.sort((a, b) => b.hits - a.hits || b.words - a.words);
  return scored.slice(0, maxUnits).sort((a, b) => a.i - b.i);
}

/**
 * 跑一次语义判断。
 *
 * @param {string} text 正文
 * @param {object} cfg  provider 配置（provider/model/baseUrl/apiKey）
 * @param {object} [opts] { maxUnits, timeoutMs }
 * @returns {Promise<{
 *   available: boolean, reason?: string,
 *   items?: Array<{i,exposition,filler,tell,why,text}>,
 *   summary?: {exposition:number,filler:number,tell:number},
 *   usage?: object
 * }>}
 */
export async function judgeSemantic(text, cfg = {}, opts = {}) {
  if (!text || !text.trim()) return { available: false, reason: 'empty_text' };

  const units = pickUnits(text, opts.maxUnits || MAX_UNITS);
  if (!units.length) return { available: false, reason: 'no_units' };

  const messages = buildJudgeMessages(units);

  let out;
  try {
    out = await callLLM(messages, {
      ...cfg,
      json: false,           // 自己解析，不依赖 provider 的 json 模式
      temperature: 0.1,      // 判断任务要稳定，不要创造性
      maxTokens: 1200,
      timeoutMs: opts.timeoutMs || 45000,
    });
  } catch (err) {
    // **失败必须降级，不能把整次检测拖死**
    const code = err instanceof LLMError ? err.code : 'llm_error';
    return { available: false, reason: code, message: String(err && err.message || err).slice(0, 200) };
  }

  const parsed = parseJudge(out && out.content);
  if (parsed.error) {
    return {
      available: false,
      reason: parsed.error,
      replyPreview: String(out && out.content || '').slice(0, 200),
    };
  }

  // 把每项对回段落原文，界面要能显示「是哪一段」
  const byI = new Map(units.map((u) => [u.i, u]));
  const items = parsed.items
    .filter((it) => byI.has(it.i))
    .map((it) => {
      const u = byI.get(it.i);
      return {
        ...it,
        text: u.text,
        preview: u.text.length > 60 ? u.text.slice(0, 60) + '…' : u.text,
      };
    });

  if (!items.length) return { available: false, reason: 'no_matched_items' };

  // 汇总：取各项的**最高分**（不取均值——均值会被大量正常段落稀释，
  // 而用户关心的是「最严重的那处」）
  const summary = {
    exposition: Math.max(...items.map((x) => x.exposition)),
    filler: Math.max(...items.map((x) => x.filler)),
    tell: Math.max(...items.map((x) => x.tell)),
  };

  return {
    available: true,
    items,
    summary,
    usage: out.usage || null,
    model: out.usage?.model || cfg.model || null,
  };
}

/**
 * 把语义判断的结论翻成中文建议（只给 0~10 分里 >= 6 的项，避免刷屏）。
 */
export function semanticSuggestions(result) {
  if (!result || !result.available) return [];
  const out = [];
  const LABEL = {
    exposition: ['说明文腔：这段在讲设定，不是在写事。把设定拆进人物的观察或对话里',
                 '说明文腔偏重'],
    filler: ['注水：这段删掉故事不受影响。合成一段，或让它带上人物情绪/冲突',
             '有注水段落'],
    tell: ['直说：作者替读者下结论了。改成动作或具体细节',
           '存在直说'],
  };
  for (const [key, [tip, short]] of Object.entries(LABEL)) {
    const top = result.items
      .filter((it) => it[key] >= 6)
      .sort((a, b) => b[key] - a[key]);
    if (!top.length) continue;
    const first = top[0];
    out.push(`${short}（${first[key]}/10）：${tip}｜例：「${first.preview}」${first.why ? '（' + first.why + '）' : ''}`);
  }
  return out;
}