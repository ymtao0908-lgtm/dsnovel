// dsnovel/lib/core/patch.mjs
// 「只把命中片段送模型」的核心：把 analyze() 的 spans 归并成一组可替换的改写单元（unit），
// 生成给模型的紧凑 prompt，再把模型返回的文本原样回填到原文偏移上。
//
// 设计目标（省 token）：
//   1. 只送「有问题的段落」，不是整篇文章；上下文按需给极简上一段/下一段。
//   2. 输出格式强制为 JSON 数组 [{i, t}]，不给解释、不给 diff，减少输出 token。
//   3. 单元用原文精确偏移，回填时按倒序替换，避免偏移漂移。

import { paragraphs, sentences, lineOf } from './segment.mjs';
import { analyze } from './analyze.mjs';
import { countWords } from './segment.mjs';

/** 模型必须遵守的输出契约（system prompt 的一部分）。 */
export const OUTPUT_CONTRACT = [
  '只输出一个 JSON 数组，不要 markdown 代码块，不要任何解释文字。',
  '数组每一项形如 {"i": <单元编号>, "t": "<改写后的段落全文>"}。',
  '只返回需要修改的单元；不需要改的单元直接省略。',
  '每个 t 必须是完整段落（保留原文的对白引号与换行结构），不要只返回片段。',
].join('\n');

/** 去 AI 味的改写要求（用户可读 + 送给模型）。 */
export const DESLOP_RULES = [
  '删掉或换掉 AI 高频词：仿佛/似乎/缓缓/微微/轻轻/淡淡/不禁/一抹/一丝/眸子/眼底/嘴角勾起/氤氲/涟漪/宛如/深邃/五味杂陈/难以言喻/这一刻/命运的齿轮。同一个词全篇别重复。',
  '不要排比三连（「是信念，是执念，是宿命」），删掉段尾的抒情总结句。',
  '情绪不许直给（不写「他感到一阵恐惧」），改成动作、身体反应、对白、环境细节。',
  '句子长短打散：允许 3~6 字短句，也允许 40 字以上长句；不要每段都 3~5 句且句长一致。',
  '描写要有取舍：加气味、触感、声音、不体面的细节；允许粗糙。',
  '对白像真人：允许答非所问、打断、口误、废话，不要句句金句。',
  '信息不要平均分配：不重要的过程一句带过。',
  '保持原意、人名、时间线、视角不变；不要新增情节。',
].join('\n');

/**
 * 把 spans 归并成「段落级」改写单元。
 * @param {string} text
 * @param {object} opts
 * @param {Array} opts.spans analyze() 的 spans
 * @param {number} [opts.mergeGap=120] 同一段内两个 span 间隔小于该值就并成一个单元
 * @param {number} [opts.minScore=1] 段内累计 spanScore 低于该值不产出单元
 * @param {number} [opts.padSentences=0] 命中句之外再向外扩几个句子（给模型上下文，但不要求它改）
 * @returns {Array<{id:number, start:number, end:number, text:string, line:number, units:number, score:number, reasons:Array}>}
 */
export function buildUnits(text, opts = {}) {
  const spans = Array.isArray(opts.spans) ? opts.spans : analyze(text).spans;
  const minScore = opts.minScore ?? 1;
  const paras = paragraphs(text);
  const byPara = new Map(); // paraIndex -> spans
  for (const s of spans) {
    const p = paras.find((x) => s.start >= x.start && s.start < x.end);
    if (!p) continue;
    if (!byPara.has(p.index)) byPara.set(p.index, []);
    byPara.get(p.index).push(s);
  }

  const units = [];
  for (const p of paras) {
    const list = byPara.get(p.index);
    if (!list) continue;
    const score = list.reduce((a, s) => a + (s.score ?? 1), 0);
    if (score < minScore) continue;
    units.push({
      id: p.index, // 用段落序号当单元号：稳定，且方便取相邻段做衔接上下文
      start: p.start,
      end: p.end,
      text: p.text,
      line: lineOf(text, p.start),
      hits: list.length,
      score,
      words: countWords(p.text),
      reasons: list.flatMap((s) => s.reasons || []),
      spans: list.map((s) => ({ start: s.start, end: s.end, text: s.text })),
    });
  }
  // 按「问题最严重」排序，便于 --max 截断时先改最烂的
  const ranked = [...units].sort((a, b) => b.score - a.score || a.start - b.start);
  ranked.forEach((u, i) => {
    u.rank = i;
  });
  return ranked.sort((a, b) => a.start - b.start);
}

/**
 * 组装 system prompt。compact=true 时用「整篇混排」契约：把原文按段落连续贴出，
 * 模型返回被改过的段落数组（不写单元编号）。段数少、命中面大时这种写法比骨架+单元更省 token。
 */
function buildSystem(mode, extra, compact = false) {
  let taskRules;
  if (mode === 'expand') {
    taskRules = [
      '任务：在不改变情节走向与人物设定的前提下，把下面每一段都「扩写」到原文的 1.6~2.2 倍长度（中文实字数）。',
      '扩写要加：具体动作、身体感受、五感细节（气味/声音/触感/温度）、人物的小习惯与小动作、环境里不完美的东西。',
      '不要加形容词堆砌，不要加排比，不要加总结抒情句；不要新增人物和情节转折。',
    ].join('\n');
  } else if (mode === 'hook') {
    taskRules = [
      '任务：强化每一段的「钩子」——让读者想继续读下一段。',
      '手法：抛出未解的疑问、制造信息差（人物知道而读者不知道 / 读者知道而人物不知道）、在段尾留一个反常的细节或一句没说完的话。',
      '不要用反问句硬煽情，不要在段尾写「而这，仅仅只是开始」这类。保持原意不变，只调整节奏与信息顺序。',
    ].join('\n');
  } else {
    taskRules = `任务：把下面这段文字的「AI 味」洗掉，改成人写的网文。\n${DESLOP_RULES}`;
  }
  const contract = compact
    ? [
        '只输出一个 JSON 数组，不要 markdown 代码块，不要任何解释文字。',
        '数组每一项形如 {"i": <段落编号>, "t": "<改写后的一整段>"}。',
        '<段落编号>就是原文该段前面标的那个数字（例如「--- 要改的段落 7」就回 7）。',
        '数组顺序不限，编号对得上就行。',
        '只返回你确实改写过的段；没改的段、标着「不要改」的段都不要出现。',
        '每项必须是一整段（保留原文对白引号与换行结构），不要把两段合并、不要丢段。',
      ].join('\n')
    : OUTPUT_CONTRACT;
  return [
    '你是一个中文网文资深编辑，专门把机器腔的稿子改成真人手写的稿子。',
    '你的读者是网文读者：他们讨厌套路化的形容词、工整的句式、说教式对白。',
    taskRules,
    extra ? `本次额外要求：${extra}` : '',
    '硬性约束：',
    '1) 保持原意、人物名、称呼、时间线、视角（第一/第三人称）完全不变；',
    '2) 保留原有对白的内容要点，但可以改得更口语、更短、更不像台词；',
    '3) 不要输出任何解释、点评、前言后语；',
    compact
      ? '4) 上面给的每一段都要按顺序读完；标着「不要改」的段落不要出现在返回值里；'
      : '4) 只改「需要改写」的段落；标着（仅供衔接，不要返回）的段落是上下文参考，不许出现在返回值里；',
    '5) 长度要求：' + (mode === 'expand' ? '扩写（1.6~2.2 倍）' : mode === 'hook' ? '与原文相当（0.9~1.3 倍）' : '与原文相当（0.85~1.15 倍）'),
    contract,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * 生成送模型的 messages。
 * @param {string} text 原文
 * @param {Array} units buildUnits() 的结果
 * @param {object} [opts]
 * @param {string} [opts.mode='deslop'] deslop | expand | hook
 * @param {boolean} [opts.withContext=true] 是否附带上一段/下一段（帮助模型衔接，代价是少量 token）
 * @param {string} [opts.extra] 额外要求（用户 --note 传入）
 * @param {boolean} [opts.compact] 整篇混排模式（段少、命中面大时更省）
 */
export function buildMessages(text, units, opts = {}) {
  const mode = opts.mode || 'deslop';
  const withContext = opts.withContext !== false;
  const paras = paragraphs(text);
  const selected = opts.selected || units;
  const wordsSent = selected.reduce((a, u) => a + u.words, 0);
  const compact = !!opts.compact;
  const system = buildSystem(mode, opts.extra, compact);

  if (compact) {
    const selectedIdxC = new Set(selected.map((u) => u.id));
    const parts = [`【原文（共 ${paras.length} 段，段前标注「不要改」的段落只作参考，不要出现在返回值里）】`];
    for (const p of paras) {
      parts.push(selectedIdxC.has(p.index) ? `--- 要改的段落 ${p.index}（第 ${lineOf(text, p.start)} 行）---` : `（不要改）第 ${lineOf(text, p.start)} 行`);
      parts.push(p.text);
    }
    parts.push('');
    parts.push('请按契约返回 JSON 数组（每项 {"i": 该段的段落编号, "t": 改写后的整段}）。数组顺序不限，编号对得上就行。');
    return {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: parts.join('\n') },
      ],
      wordsSent: countWords(text),
      units: selected.length,
      compact: true,
    };
  }

  const byIndex = new Map(paras.map((p) => [p.index, p]));
  const selectedIdx = new Set(selected.map((u) => u.id));

  // 骨架：默认只给「命中段落 ±outlineWindow 段」的窗口，而不是整篇。
  // 长文里全篇骨架能占掉 2/3 的 prompt，而模型判断一段该怎么改只需要邻近的上下文。
  // 已经被完整送进「需要改写」区、或作为「上一段/下一段」送过的段落不再重复出现，避免同一段付两遍钱。
  const dumpContext = opts.dumpContext !== false;
  const neighborIdx = new Set();
  if (dumpContext) {
    for (const u of selected) {
      for (const k of [u.id - 1, u.id + 1]) if (byIndex.has(k) && !selectedIdx.has(k)) neighborIdx.add(k);
    }
  }
  const win = opts.outlineWindow ?? (selected.length >= 12 ? 1 : selected.length >= 6 ? 2 : 3);
  const skelChars = opts.outlineChars ?? 16;
  let outline = '';
  if (withContext && win > 0) {
    const show = new Set();
    for (const u of selected) {
      for (let k = u.id - win; k <= u.id + win; k += 1) {
        if (byIndex.has(k) && !selectedIdx.has(k) && !neighborIdx.has(k)) show.add(k);
      }
    }
    const ordered = [...show].sort((a, b) => a - b);
    const lines = [];
    let prevShown = ordered.length ? ordered[0] - 1 : -1;
    for (const idx of ordered) {
      if (idx - prevShown > 1) {
        const gap = prevShown >= 0 ? idx - prevShown - 1 : 0;
        if (gap > 0) lines.push(`…（省略 ${gap} 段）`);
      }
      const p = byIndex.get(idx);
      const head = p.text.slice(0, skelChars);
      lines.push(`${String(lineOf(text, p.start)).padStart(3)}| ${head}${p.text.length > skelChars ? '…' : ''}`);
      prevShown = idx;
    }
    if (lines.length) outline = lines.join('\n');
  }
  const parts = [];
  if (outline) {
    parts.push('【附近段落骨架（行号|段落开头；… 表示中间省略的段落，仅供理解走向，不要改写、不要返回）】');
    parts.push(outline);
    parts.push('');
  }
  parts.push(`【需要改写的段落，共 ${selected.length} 段】`);
  for (const u of selected) {
    if (withContext) {
      const prev = byIndex.get(u.id - 1);
      const next = byIndex.get(u.id + 1);
      if (prev && !selectedIdx.has(prev.index)) {
        parts.push(`（上一段（第 ${u.line - 1} 行附近），仅供衔接，不要返回）${prev.text}`);
      }
      if (next && !selectedIdx.has(next.index)) {
        parts.push(`（下一段（第 ${u.line + 1} 行附近），仅供衔接，不要返回）${next.text}`);
      }
    }
    parts.push(`--- 单元 ${u.id}（第 ${u.line} 行，原 ${u.words} 字）---`);
    parts.push(u.text);
  }
  parts.push('');
  parts.push(`请按契约返回 JSON 数组（单元编号只能用：${selected.map((u) => u.id).join(', ')}）。`);

  return {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: parts.join('\n') },
    ],
    wordsSent,
    units: selected.length,
  };
}

/** 把一个条目归一化成 {i,t}（compact 模式下可能是纯字符串）；形状不对返回 null。 */
function pickPatch(item) {
  if (typeof item === 'string') return item.trim() ? { t: item } : null;
  if (!item || typeof item !== 'object') return null;
  const i = Number(item.i ?? item.id ?? item.index);
  const t = typeof item.t === 'string' ? item.t : typeof item.text === 'string' ? item.text : null;
  if (!Number.isFinite(i) || t === null) return null;
  return { i, t };
}

/** 从模型返回的文本里抠出 JSON 数组（容忍 ```json 包裹、前后废话）。 */
export function parsePatches(raw) {
  if (typeof raw !== 'string') return { patches: [], error: 'empty' };
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const start = s.indexOf('[');
  const end = s.lastIndexOf(']');
  if (start === -1 || end === -1 || end < start) {
    // 也许模型只回了一个对象 {"i":6,"t":"…"}，而不是数组——内容一样能用，别白扔这次的钱。
    const o1 = s.indexOf('{');
    const o2 = s.lastIndexOf('}');
    if (o1 !== -1 && o2 > o1) {
      try {
        const one = pickPatch(JSON.parse(s.slice(o1, o2 + 1)));
        if (one) return { patches: [one], error: null };
      } catch {
        /* 不是合法 JSON，落到下面按老方式报错 */
      }
    }
    return { patches: [], error: 'no_json_array', raw: raw.slice(0, 400) };
  }
  let arr;
  try {
    arr = JSON.parse(s.slice(start, end + 1));
  } catch (err) {
    return { patches: [], error: `json_parse_failed: ${err.message}`, raw: raw.slice(0, 400) };
  }
  if (!Array.isArray(arr)) return { patches: [], error: 'not_array' };
  const patches = [];
  for (const item of arr) {
    const p = pickPatch(item);
    if (p) patches.push(p);
  }
  return { patches, error: null };
}

/** 中文按字符 bigram 的 Jaccard 相似度（用于把 compact 模式里没编号的段落对回原文）。 */
export function similarity(a, b) {
  const norm = (s) => String(s || '').replace(/[\s，。！？、；：""''（）…—]/g, '');
  const s1 = norm(a);
  const s2 = norm(b);
  if (!s1 && !s2) return 1;
  if (!s1 || !s2) return 0;
  const grams = (s) => {
    const g = new Set();
    if (s.length === 1) g.add(s);
    for (let i = 0; i < s.length - 1; i += 1) g.add(s.slice(i, i + 2));
    return g;
  };
  const g1 = grams(s1);
  const g2 = grams(s2);
  let inter = 0;
  for (const g of g1) if (g2.has(g)) inter += 1;
  return inter / (g1.size + g2.size - inter);
}

/**
 * 把「没有单元编号」的改写结果（compact 模式）对回原文段落：
 * 贪心地对每个返回段落找相似度最高的、还没被占用的命中段落。
 * @returns {{patches:Array<{i:number,t:string}>, unmatched:Array<string>}}
 */
export function matchPatches(units, texts, opts = {}) {
  const threshold = opts.threshold ?? 0.35;
  const free = new Set(units.map((u) => u.id));
  const patches = [];
  const unmatched = [];
  for (const raw of texts || []) {
    const t = String(raw ?? '').trim();
    if (!t) continue;
    let best = null;
    let bestScore = -1;
    for (const u of units) {
      if (!free.has(u.id)) continue;
      const s = similarity(t, u.text);
      if (s > bestScore) {
        bestScore = s;
        best = u;
      }
    }
    if (best && bestScore >= threshold) {
      free.delete(best.id);
      patches.push({ i: best.id, t });
    } else {
      unmatched.push(t.slice(0, 60));
    }
  }
  return { patches, unmatched };
}

/**
 * 把模型返回的 patches 落到选中的单元上。
 *
 * 两种契约都可能出现，靠内容判断而不是靠调用方传 flag：
 *   - 带编号 [{"i":12,"t":"..."}]：i 是段落编号。必须**全部**落在本次选中的
 *     段落集合里，才敢直接用——否则模型很可能是按「数组第几项」编的号，
 *     直接用会把内容填错段（宁可回退到按文本相似度配对）。
 *   - 纯字符串数组 ["改写后的整段", ...]：按中文 bigram 相似度贪心配回原段。
 *
 * @returns {{patches:Array, unmatched:Array, how:'numbered'|'similarity'}}
 */
export function resolvePatches(units, rawPatches, opts = {}) {
  const list = Array.isArray(rawPatches) ? rawPatches : [];
  const ids = new Set(units.map((u) => u.id));
  const numbered = list.length > 0 && list.every((p) => p && typeof p === 'object' && Number.isFinite(p.i));
  if (numbered && list.every((p) => ids.has(p.i))) {
    return { patches: list.map((p) => ({ i: p.i, t: String(p.t ?? '') })), unmatched: [], how: 'numbered' };
  }
  const m = matchPatches(units, list.map((p) => (p && typeof p === 'object' ? p.t : p)), opts);
  return { patches: m.patches, unmatched: m.unmatched, how: 'similarity' };
}

/**
 * 把 patches 回填到原文。按 start 倒序替换，保证偏移不漂移。
 * @returns {{text:string, applied:Array, rejected:Array, changedWords:number}}
 */
export function applyPatches(text, units, patches, opts = {}) {
  const minRatio = opts.minRatio ?? 0.5;
  const maxRatio = opts.maxRatio ?? 3.0;
  const byId = new Map(units.map((u) => [u.id, u]));
  const chosen = [];
  const rejected = [];
  const seen = new Set();

  for (const p of patches) {
    const u = byId.get(p.i);
    if (!u) {
      rejected.push({ ...p, why: 'unknown_unit' });
      continue;
    }
    if (seen.has(p.i)) {
      rejected.push({ ...p, why: 'duplicate_unit' });
      continue;
    }
    const t = String(p.t).trim();
    if (!t) {
      rejected.push({ ...p, why: 'empty_text' });
      continue;
    }
    const ratio = countWords(t) / Math.max(1, countWords(u.text));
    if (ratio < minRatio) {
      rejected.push({ i: p.i, why: `too_short(${ratio.toFixed(2)})` });
      continue;
    }
    if (ratio > maxRatio) {
      rejected.push({ i: p.i, why: `too_long(${ratio.toFixed(2)})` });
      continue;
    }
    seen.add(p.i);
    chosen.push({ u, t, ratio });
  }

  chosen.sort((a, b) => b.u.start - a.u.start);
  let out = text;
  let changedWords = 0;
  for (const c of chosen) {
    out = out.slice(0, c.u.start) + c.t + out.slice(c.u.end);
    changedWords += Math.abs(countWords(c.t) - countWords(c.u.text));
  }
  const applied = chosen
    .map((c) => ({ id: c.u.id, para: c.u.id + 1, line: c.u.line, ratio: +c.ratio.toFixed(2), before: c.u.text, after: c.t }))
    .sort((a, b) => a.line - b.line);
  return { text: out, applied, rejected, changedWords };
}

/** 生成「只发命中部分」的省钱统计，给报告用。 */
export function savings(text, units, selected) {
  const total = countWords(text);
  const sent = (selected || units).reduce((a, u) => a + u.words, 0);
  const full = total;
  return {
    totalWords: total,
    sentWords: sent,
    ratio: total > 0 ? +(sent / total).toFixed(3) : 0,
    keptWords: Math.max(0, full - sent),
    note: `只送 ${sent}/${total} 字（送出的比例 ${total ? ((sent / total) * 100).toFixed(1) : 0}%，省掉 ${total ? (100 - (sent / total) * 100).toFixed(1) : 0}% 的输入）`,
  };
}

export default { buildUnits, buildMessages, parsePatches, matchPatches, resolvePatches, similarity, applyPatches, savings, DESLOP_RULES, OUTPUT_CONTRACT };
