// dsnovel/lib/core/style.mjs
// 统计层（rhythm）：不依赖词库的「像不像机器写的」判据。
//
// 为什么要有这一层：
//   词库（lexicon）只能抓「它写过的那些词」。把词换掉（改写、同义替换、换个模型）
//   命中的 span 就归零 —— 实测把 6 篇 slop 的词库命中整段换掉之后，旧引擎分数从
//   67~83 掉到 29~45，6 篇一条都判不回 slop。
//   这层看的是**结构统计量**：句长起伏（相邻句差）、段落长短散度、句首多样性、
//   虚词比例、n-gram 重复率 —— 换几个词之后这些量仍在，因为人写东西的节奏
//   不是换词就能变成机器那种整齐的。
//
// 参考系（公开的 AIGC 检测原理，不是照抄某个实现）：
//   困惑度（perplexity）— AI 文本可预测性高，人写更「意外」；
//   突发性（burstiness）— AI 句长/句式变化小，人写长短交错。
//   纯本地能算的是它们的代理：n-gram 重复率、相邻句长差、句首多样性。
//
// 约束：样本量不足时一律不计分（短文本不该被统计量判刑，test/short-text 守着）。

import { sentences, paragraphs, countWords } from './segment.mjs';

const CJK_RE = /[\u4e00-\u9fff]/;
const PARTICLE_RE = /[了呢吧啊嘛哦呀呗哈吗]/g;

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** 只留汉字（统计 n-gram / 虚词用，标点与英数不参与）。 */
function cjkOnly(text) {
  let s = '';
  for (const ch of text) if (CJK_RE.test(ch)) s += ch;
  return s;
}

/**
 * 节奏统计：全部确定性纯函数，零依赖、零随机、不查外部语料。
 */
export function rhythmStats(text) {
  const sents = sentences(text);
  const paras = paragraphs(text);
  const cjk = cjkOnly(text);
  const n = cjk.length;

  // ---- 句长序列（按「实字数」，与 stats() 同口径）
  const lens = [];
  const heads = [];
  for (const s of sents) {
    const L = countWords(s.text);
    if (L <= 0) continue;
    lens.push(L);
    const c = cjkOnly(s.text);
    heads.push(c.slice(0, 2));
  }

  const meanLen = lens.length ? lens.reduce((a, b) => a + b, 0) / lens.length : 0;
  let adjSum = 0;
  for (let i = 1; i < lens.length; i += 1) adjSum += Math.abs(lens[i] - lens[i - 1]);
  const adj = lens.length > 1 ? adjSum / (lens.length - 1) : 0;
  // 相邻句长差 / 平均句长：与文章长短、题材无关的「节奏起伏」度量。
  // 机器写的文相邻句长度几乎一样（≈0.4 上下），人写会忽长忽短（≥0.65）。
  const adjRatio = meanLen ? adj / meanLen : 0;

  // ---- 段落长度散度（段落太少不判）
  const pLens = [];
  for (const p of paras) {
    const L = countWords(p.text);
    if (L > 0) pLens.push(L);
  }
  const pMean = pLens.length ? pLens.reduce((a, b) => a + b, 0) / pLens.length : 0;
  let pVar = 0;
  for (const L of pLens) pVar += (L - pMean) ** 2;
  pVar = pLens.length ? pVar / pLens.length : 0;
  const paraCv = pMean ? Math.sqrt(pVar) / pMean : 0;

  // ---- 相邻段落长短差（段落层面也有 burstiness）。
  // 实测：机器写的小说每段字数几乎一样（相邻段差只有平均段长的 5%~10%），
  // 人写会忽长忽短（87%~110%，口语对照 172%）。换词不影响这个量。
  let pAdjSum = 0;
  for (let i = 1; i < pLens.length; i += 1) pAdjSum += Math.abs(pLens[i] - pLens[i - 1]);
  const pAdj = pLens.length > 1 ? pAdjSum / (pLens.length - 1) : 0;
  const paraAdjRatio = pMean ? pAdj / pMean : 0;

  // ---- 句首多样性：机器爱用同一批开头（他/夜色/空气/仿佛…）
  const openerDiv = lens.length ? new Set(heads.filter(Boolean)).size / lens.length : 0;

  // ---- 虚词比例：AI 爱堆「的」而不爱用「了/呢/吧」这类带口气的字
  const de = (cjk.match(/的/g) || []).length;
  const le = (cjk.match(/了/g) || []).length;
  const particleCount = (cjk.match(PARTICLE_RE) || []).length;
  const leRatio = de > 0 ? le / de : 0;

  // ---- 4-gram 重复率（AI 爱复用套话；人写重复率低）
  let rep4 = 0;
  if (n >= 200) {
    const seen = new Set();
    for (let i = 0; i + 4 <= n; i += 1) seen.add(cjk.slice(i, i + 4));
    rep4 = 1 - seen.size / (n - 3);
  }

  // ---- 句长种类多样性：机器写文句式少，句长反复落在同几档（实测 0.33~0.40），
  // 人写 0.47~0.86。与 cv 不同，它不区分「长短差多少」而区分「有几种句长」。
  const uniqLenRatio = lens.length ? new Set(lens).size / lens.length : 0;

  return {
    sentences: lens.length,
    paragraphs: pLens.length,
    chars: n,
    meanSentence: +meanLen.toFixed(2),
    adjRatio: +adjRatio.toFixed(3),
    paraCv: +paraCv.toFixed(3),
    paraAdjRatio: +paraAdjRatio.toFixed(3),
    uniqLenRatio: +uniqLenRatio.toFixed(3),
    openerDiv: +openerDiv.toFixed(3),
    leRatio: +leRatio.toFixed(3),
    dePer1k: +((de / Math.max(1, n)) * 1000).toFixed(1),
    lePer1k: +((le / Math.max(1, n)) * 1000).toFixed(1),
    particlePer1k: +((particleCount / Math.max(1, n)) * 1000).toFixed(1),
    rep4: +rep4.toFixed(3),
  };
}

/**
 * 统计层罚分（0~30），与词库完全无关。
 * 样本量不够（<12 句 / <4 段 / <300 实字）时返回 0 —— 短文本行为不变。
 */
export function rhythmPenalty(text) {
  const f = rhythmStats(text);
  const enough = f.sentences >= 12 && f.paragraphs >= 4 && f.chars >= 300;

  const sAdj = clamp01((0.62 - f.adjRatio) / 0.16); // 相邻句长几乎不变（burstiness 低）
  const sPara = clamp01((0.30 - f.paraCv) / 0.22); // 段落长短几乎一样
  const sJitter = clamp01((0.60 - f.paraAdjRatio) / 0.45); // 相邻段长度几乎一样（最干净的信号）
  const sOpen = clamp01((0.60 - f.openerDiv) / 0.18); // 句首反复用同一批词
  const sFunc = clamp01((0.26 - f.leRatio) / 0.15); // 「的」多、「了」少
  const sUniq = clamp01((0.55 - f.uniqLenRatio) / 0.20); // 句长反复落在同几档
  const sRep = clamp01((f.rep4 - 0.03) / 0.015); // 4-gram 重复偏高

  const CAP = 40;
  const r =
    0.18 * sAdj +
    0.16 * sPara +
    0.26 * sJitter +
    0.10 * sOpen +
    0.10 * sFunc +
    0.12 * sUniq +
    0.08 * sRep;
  const total = enough ? CAP * r : 0;

  return {
    total,
    features: f,
    enough,
    parts: {
      adjacent: 0.18 * sAdj * CAP,
      paragraph: 0.16 * sPara * CAP,
      paraJitter: 0.26 * sJitter * CAP,
      opener: 0.10 * sOpen * CAP,
      functionWord: 0.10 * sFunc * CAP,
      lenUniq: 0.12 * sUniq * CAP,
      repetition: 0.08 * sRep * CAP,
    },
  };
}
