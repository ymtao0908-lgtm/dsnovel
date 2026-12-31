// dsnovel/lib/core/rules.mjs
// 本地「AI 味」检测规则层：**不调用任何模型**，纯正则/统计。
// 价值在于：这篇稿子哪里像 AI 写的，由本地规则免费给出 → 只把命中的片段送模型改写，
// 其余原文原样回填，从而大幅省 token。

import { paragraphs, sentences, countWords, countChars } from './segment.mjs';
import { flattenLexicon } from '../lexicon.data.mjs';
import { rhythmPenalty } from './style.mjs';

/* ------------------------------------------------------------------ *
 * 0. 词库（来自 lexicon.data.mjs，长词优先）
 * ------------------------------------------------------------------ */
let _words = null;
function words() {
  if (_words) return _words;
  try {
    const list = flattenLexicon();
    _words = Array.isArray(list) && list.length ? list : [];
  } catch {
    _words = [];
  }
  return _words;
}

export const CATEGORY_WEIGHT = {
  abstract: 1.0,
  adverbs: 1.15, // 缓缓/微微/轻轻 是最高频的机器味来源
  body: 1.2, // 眸中/嘴角勾起/眼底
  weather: 1.05,
  emotion: 1.0,
  connective: 0.9, // 然而/于是/与此同时 单独出现不算重罪
  cliché: 1.25,
  modern: 1.3, // 古风里出现"能量层次/情绪价值"最刺眼
  // 极端词单独出现一次很正常（人也会写「彻底」），它的危害在于"连着用"。
  // 所以基础权重压到 0.55：单次几乎不影响分数，密集出现才靠密度曲线顶上去。
  extreme: 0.55,
  unknown: 1.0,
};

export const SEVERITY = {
  info: 0.25,
  low: 0.45,
  mid: 0.7,
  high: 1.0,
};

/** 规则名的中文名（同上：只影响文案，span.reasons[].rule 仍是英文原名）。 */
export const RULE_CN = {
  long_sentence: '超长句',
  repeated_opener: '段落开头重复',
  consecutive_structure: '同一句式连发（那是…那是…）',
  negation_then: '「不是…而是…」句式',
  parallel_triple: '排比三连',
  golden_ending: '段尾拔高',
  direct_emotion: '情绪直说',
  stiff_dialogue: '对白太完整',
  translationese: '翻译腔',
  dash_flood: '破折号刷屏',
  ellipsis_flood: '省略号刷屏',
  word_repeat: '同一个词反复用',
  metaphor_run: '比喻连用（像…似…宛如…）',
  reading_friction: '连续长段（读着累，中间没对话透气）',
};

/** 词库类名的中文名（只用于面向人的文案，不改变任何判定逻辑）。 */
export const CATEGORY_CN = {
  abstract: '抽象装腔（仿佛/宛如/某种）',
  adverbs: '副词堆砌（缓缓/微微/轻轻）',
  body: '身体部位（眸子/眼底/嘴角勾起）',
  weather: '天气环境套话（夜色渐浓/晚风轻拂）',
  emotion: '情绪直给',
  connective: '连接词（然而/于是/与此同时）',
  'cliché': '陈词滥调',
  cliche: '陈词滥调',
  modern: '现代词误入（能量/维度/情绪价值）',
  extreme: '极端强化词（极度/刹那/铺天盖地）',
  unknown: '未分类',
};

/**
 * 降权表：这些词在正常中文里也到处都是，命中不算「AI 味」，只当弱信号。
 * 与 lexicon.data.mjs 的 cliché/connective 类配合使用；
 * 「不是……而是……」的成对句式由 ruleNegationPattern 专门负责（权重高）。
 */
export const LEXICON_DEMOTE = {
  不是: 0.06,
  而是: 0.06,
  '不是……而是……': 0.06,
  其实: 0.2,
  只是: 0.2,
  本来: 0.25,
  于是: 0.3,
  然而: 0.3,
  而且: 0.2,
  与此同时: 0.5,
  在这一刻: 0.6,
  那一刻: 0.4,
  // 下面这些在正常中文里频率本来就高，单独出现不能算「AI 味」，降为弱信号
  忽然: 0.35,
  猛地: 0.4,
  陡然: 0.5,
  骤然: 0.5,
  霍然: 0.5,
  倏地: 0.5,
  慢慢: 0.5,
  深深: 0.45,
  狠狠: 0.5,
  极度: 0.4,
  格外: 0.45,
  分外: 0.4,
  尤为: 0.5,
};

/* ------------------------------------------------------------------ *
 * 1. 结构类规则（函数式，输入整篇 text，直接产出 span）
 * ------------------------------------------------------------------ */
function reSpan(m, rule, weight, severity, extraText) {
  return {
    start: m.index,
    end: m.index + m[0].length,
    text: extraText ?? m[0],
    severity,
    reasons: [{ rule, weight }],
  };
}

/** 规则：句子太长（一口气 5 个逗号以上）——机器爱写长复句。 */
export function ruleLongSentence(text) {
  const spans = [];
  for (const s of sentences(text)) {
    const commas = (s.text.match(/[，、；]/g) || []).length;
    const w = countWords(s.text);
    if (commas >= 5 && w >= 45) {
      spans.push({
        start: s.start,
        end: s.end,
        text: s.text,
        severity: SEVERITY.mid,
        reasons: [
          { rule: 'long_sentence', weight: Math.min(1.2, 0.4 + commas * 0.12) },
        ],
      });
    }
  }
  return spans;
}

/** 规则：句式复读——多句以同样的 2~3 字开头（"她缓缓…她微微…她轻轻…"）。 */
export function ruleRepeatedOpener(text) {
  const spans = [];
  const byOpener = new Map();
  const all = sentences(text);
  if (all.length < 5) return spans; // 短段落本来就没几个开头，不判
  for (const s of all) {
    const head = s.text.replace(/^[“「"'\s]+/, '').slice(0, 3);
    if (head.length < 2 || !/^[\u4e00-\u9fff]{2,3}$/.test(head)) continue;
    if (countWords(s.text) < 8) continue; // 太短的句子不算"句式"
    const key = head.slice(0, 2);
    if (!byOpener.has(key)) byOpener.set(key, []);
    byOpener.get(key).push(s);
  }
  for (const [key, list] of byOpener) {
    if (list.length < 4) continue; // 至少 4 次才算复读
    for (const s of list.slice(3)) {
      spans.push({
        start: s.start,
        end: s.end,
        text: s.text,
        severity: SEVERITY.low,
        reasons: [{ rule: 'repeated_opener', weight: 0.55, word: key }],
      });
    }
  }
  return spans;
}

/**
 * 规则：连续同句式（「句长波动」之外最毁气氛的一项）。
 *
 * 参考同类项目的量化口径：「连续 ≥3 句同一结构（尤其『主语+动作』）」是 AI 味里
 * 权重最高的一类问题，而 ruleRepeatedOpener 只抓「句首两字重复」，抓不到它。
 *
 * 判法（保守，避免误伤正常写人）：
 *   只看「中长句」（>= 10 字），太短的碎句本来就像人写的，不该算；
 *   取每句去掉标点后的前两个汉字当「句式指纹」（主语/动作开头的粗粒度近似）；
 *   连续 3 句以上同指纹 → 从第 3 句起标 low，连续越长权重越高。
 */
export function ruleConsecutiveStructure(text) {
  const spans = [];
  const all = sentences(text);
  if (all.length < 6) return spans;

  /**
   * 句式指纹：只取「句子的起手式」，也就是能体现「同一模板反复套」的那部分。
   *
   * 这条规则改过三版，每一版都是被真实样例教出来的：
   *  v1 取「前两个字」→ AI 味样例里的「他推/他看/他停」被当成三种句式，一条都抓不到。
   *  v2 把「他/她」统一成 subj+act → 抓到了，但误伤议论句
   *      （「这大概就是这份工作最浪漫的地方」×3 连着议论），因为「这」也被算成了主语。
   *  v3 只认人称主语 → 误伤没了，可说白了也把 AI 味样例里的
   *      「那是…那是…那是…」「这是…这是…」全放过了，因为它们的起手是「那/这」。
   *
   * 现在这一版：**认的是「起手式」本身**，包括两个汉字，但把「同一主语+不同动作」
   * 和「同一指代+同一判断」都算一类 —— 它们本质上都是「同一模板连发」。
   * 判定标准只有一条：连续 3 句以上，起手两字完全相同，且都是中长句。
   * 这样既抓到「那是…那是…」「他推…他看…」，又不会把正常叙事里的主语变化算进去。
   */
  const fp = (sRaw) => {
    const t = sRaw.replace(/^[“「"'\s]+/, '').replace(/[\s\u3000]+/g, '');
    const m = t.match(/^[\u4e00-\u9fff]{2,}/);
    return m ? m[0].slice(0, 2) : null;
  };

  let run = [];
  const flush = () => {
    if (run.length >= 3) {
      // 前两句算「立住模板」，从第 3 句起才算复读；连得越长越重
      for (let i = 2; i < run.length; i += 1) {
        const s = run[i];
        const weight = Math.min(0.9, 0.5 + 0.1 * (run.length - 3));
        spans.push({
          start: s.start,
          end: s.end,
          text: s.text,
          severity: run.length >= 4 ? SEVERITY.mid : SEVERITY.low,
          reasons: [{ rule: 'consecutive_structure', weight, word: fp(s.text) || '' }],
        });
      }
    }
    run = [];
  };

  for (const s of all) {
    if (countWords(s.text) < 10) { flush(); continue; } // 碎句打断连发，不参与判定
    const key = fp(s.text);
    if (!key) { flush(); continue; }
    if (run.length && fp(run[0].text) !== key) flush();
    run.push(s);
  }
  flush();
  return spans;
}

/**
 * 规则：比喻连用（像 / 似 / 宛如 / 犹如 / 仿佛…）成串出现。
 *
 * 参考同类项目的量化口径：「比喻密度 ≤ 3 次/千字，且不连用；
 * 连续 2–3 句都带比喻（『他像猎豹。眼神似利刃。声音宛如寒风。』）= 比喻污染」。
 *
 * 只判**连用**，不判总量：单个比喻本身是好东西，成串才是机器味。
 * 判法：相邻两句都含比喻标记词 → 第二句起标 low；连续三句以上升到 mid。
 */
export function ruleMetaphorRun(text) {
  const spans = [];
  const all = sentences(text);
  if (all.length < 2) return spans;

  const MARK = isMetaphor(all.map((s) => s.text));
  let run = 0;
  for (let i = 0; i < all.length; i += 1) {
    if (!MARK[i]) { run = 0; continue; }
    run += 1;
    // 阈值定在 3 句，不是 2 句。
    // 实测：一篇正常小说里有「上线前夜是最像战场的一夜。曲线像一条随时会翻脸的河。」
    // 连续两句都带比喻 —— 那是作者有文采，不是 AI 味。
    // 参考口径说的「连续 2–3 句」里，只有连续 3 句才算真正的堆叠。
    if (run < 3) continue;
    const s = all[i];
    spans.push({
      start: s.start,
      end: s.end,
      text: s.text,
      severity: run >= 4 ? SEVERITY.high : SEVERITY.mid,
      reasons: [{ rule: 'metaphor_run', weight: run >= 4 ? 0.85 : 0.7, word: '比喻连用' }],
    });
  }
  return spans;
}

/**
 * 判断每句是不是比喻句。
 *
 * 分成两步，比拼一个巨型正则清楚得多（上一版把逻辑塞进一条正则，结果
 * 收紧后连真比喻都排掉了）：
 *   ① 先看有没有比喻标记词；
 *   ② 再排除「揣测/否定」语境 —— 「好像有人来过」「他似乎明白了」这类是猜测不是比喻。
 *
 * 不收录「仿佛」「似乎」这两个词：它们在 AI 味文本里高频，但正常中文里
 * 也常用于揣测，判进比喻会大面积误伤。它们已经由词库层单独计分。
 */
function isMetaphor(texts) {
  const HAS = /(?:像|似|宛如|犹如|恍若|如同|好比)/;
  // 揣测/否定/程度：出现这些就把该句从比喻里剔除
  const NOT_METAPHOR = /好像|似乎|相似的|类似的|不像|倒像|差不像|好似的/;
  return texts.map((raw) => {
    const t = raw.replace(/^[“「"'\s]+/, '');
    if (!HAS.test(t)) return false;
    // 「好像」整体出现 → 视为揣测，不算比喻；但要先把它剥掉再判断有没有别的比喻词
    const cleaned = t.replace(/好像/g, '');
    if (!HAS.test(cleaned)) return false;
    if (NOT_METAPHOR.test(cleaned)) return false;
    return true;
  });
}

/**
 * 规则：阅读摩擦（连续重负载段落）。
 *
 * 参考口径：「连续出现长段、纯环境、回忆插叙、解释设定，叠在一起没有对话/动作透气
 * = 手机阅读劝退」。健康写法是长短段交错，每隔几段有对话/动作换气。
 *
 * 判法（保守）：只看**连续 3 段以上**、每段都 ≥120 字、且整段没有对话引号的段落。
 * 只标第 3 段往后 —— 前两段是铺垫，第三段还这么长才算「没有呼吸」。
 */
export function ruleReadingFriction(text) {
  const spans = [];
  const paras = paragraphs(text);
  // 门槛是 3 段：判据本身就是「连续 3 段重负载」，只有 3 段时第 3 段就该报。
  // 之前写成 < 4 直接返回，等于把「刚好踩线」的全部放过了（实测 3 段连续长段返回 0）。
  if (paras.length < 3) return spans;

  const HEAVY_MIN = 120;                        // 少于这个字数不算「重负载」
  const hasQuote = (t) => /[“「"]/.test(t);
  const isHeavy = (p) => countWords(p.text) >= HEAVY_MIN && !hasQuote(p.text);

  let run = 0;
  for (const p of paras) {
    if (!isHeavy(p)) { run = 0; continue; }
    run += 1;
    if (run < 3) continue;
    spans.push({
      start: p.start,
      end: p.end,
      text: p.text,
      severity: run >= 4 ? SEVERITY.mid : SEVERITY.low,
      reasons: [{ rule: 'reading_friction', weight: run >= 4 ? 0.6 : 0.4, word: '连续长段' }],
    });
  }
  return spans;
}

/** 规则：否定转折句式「不是……而是……」泛滥。 */
export function ruleNegationPattern(text) {
  const spans = [];
  const re = /不是[^，。！？\n]{1,20}[，,]\s*(?:而是|就是)[^。！？\n]{1,30}/g;
  let m;
  while ((m = re.exec(text))) {
    spans.push(reSpan(m, 'negation_then', 1.0, SEVERITY.high));
  }
  return spans;
}

/** 规则：Em dash / 破折号刷屏。 */
export function ruleDashes(text) {
  const spans = [];
  const re = /——|—{1,2}|--/g;
  let m;
  let count = 0;
  while ((m = re.exec(text))) {
    count++;
    if (count > 6) spans.push(reSpan(m, 'dash_flood', 0.6, SEVERITY.low));
  }
  return spans;
}

/** 规则：省略号刷屏（每 1000 字超过 4 处就标）。 */
export function ruleEllipsis(text) {
  const spans = [];
  const re = /…{2,}|。{3,}|\.{3,}/g;
  let m;
  const hits = [];
  while ((m = re.exec(text))) hits.push(m);
  const per1k = (hits.length / Math.max(1, countWords(text))) * 1000;
  if (per1k > 4) {
    for (const h of hits.slice(4)) {
      spans.push(reSpan(h, 'ellipsis_flood', 0.5, SEVERITY.low));
    }
  }
  return spans;
}

/** 规则：排比三连（连续 3 个以上结构相近的短句）。 */
export function ruleParallelTriple(text) {
  const spans = [];
  const paras = paragraphs(text);
  for (const p of paras) {
    const parts = p.text.split(/[。！？]/).map((x) => x.trim()).filter(Boolean);
    for (let i = 0; i + 2 < parts.length; i++) {
      const a = parts[i];
      const b = parts[i + 1];
      const c = parts[i + 2];
      if (a.length < 4 || a.length > 16) continue;
      if (Math.abs(a.length - b.length) <= 2 && Math.abs(b.length - c.length) <= 2) {
        const idx = text.indexOf(c, p.start);
        if (idx >= 0) {
          spans.push({
            start: idx,
            end: idx + c.length,
            text: c,
            severity: SEVERITY.mid,
            reasons: [{ rule: 'parallel_triple', weight: 0.85 }],
          });
        }
      }
    }
  }
  return spans;
}

/** 规则：段落结尾金句病（段末短句 + 抽象名词收尾）。 */
export function ruleGoldenEnding(text) {
  const spans = [];
  const KEY = /(命运|人心|时间|世界|孤独|沉默|答案|真相|选择|代价|救赎|意义|尘埃|深渊|光|黑暗|远方|岁月|青春|自由|梦想)/;
  for (const p of paragraphs(text)) {
    const ss = sentences(p.text);
    if (ss.length < 2) continue;
    const last = ss[ss.length - 1];
    const w = countWords(last.text);
    if (w <= 16 && KEY.test(last.text) && /[。！？]$/.test(last.text.trim())) {
      spans.push({
        start: p.start + (last.start - p.start),
        end: last.end,
        text: last.text,
        severity: SEVERITY.mid,
        reasons: [{ rule: 'golden_ending', weight: 0.75 }],
      });
    }
  }
  return spans;
}

/** 规则：情绪直给（直接说情绪词而不写动作/生理反应）。 */
export function ruleDirectEmotion(text) {
  const spans = [];
  const re =
    /(他|她|我|众人|所有人|两人)?(心中|内心|心底|心头|心里)(不禁|顿时|瞬间|猛地|猛地一)?(升起|涌起|泛起|掠过|一凛|一沉|一震|一紧|一暖|五味杂陈|翻涌|波澜)|(感到|觉得|显得|透出|流露出一?(股|丝|种))[^。！？\n]{0,6}(悲伤|愤怒|恐惧|喜悦|痛苦|绝望|温柔|冷漠|杀意|惊讶|震惊|不安|紧张)/g;
  let m;
  while ((m = re.exec(text))) spans.push(reSpan(m, 'direct_emotion', 0.8, SEVERITY.mid));
  return spans;
}

/** 规则：对话太工整——整段对话里每个人都在说金句/解释设定。 */
export function ruleStiffDialogue(text) {
  const spans = [];
  const re = /[“「]([^”」\n]{12,})[”」]/g;
  let m;
  while ((m = re.exec(text))) {
    const inner = m[1];
    const looksExpository =
      /(因为|所以|如果|只要|唯有|唯有|这世上|真正的|所谓|其实|从来|命运|规则|代价|值得|意义|答案|世界)/.test(
        inner,
      ) && !/[？?！!]/.test(inner);
    if (looksExpository && inner.length >= 18) {
      spans.push(reSpan(m, 'stiff_dialogue', 0.8, SEVERITY.mid));
    }
  }
  return spans;
}

/** 规则：翻译腔/书面语混入（可用于古风/口语稿）：进行了一次、的的、了了。 */
export function ruleTranslationese(text) {
  const spans = [];
  const PATTERNS = [
    /进行(了)?(一次|一番|着)/g,
    /([的了]){2,}/g,
    /(非常|十分|相当)地/g,
    /作为一(个|名|位)[^，。\n]{0,12}(来说|而言)/g,
    /在很大程度上/g,
    /(与|和)此同时/g,
    /不仅仅是[^。\n]{1,20}更是/g,
  ];
  for (const re of PATTERNS) {
    let m;
    while ((m = re.exec(text))) spans.push(reSpan(m, 'translationese', 0.6, SEVERITY.low));
  }
  return spans;
}

/* ------------------------------------------------------------------ *
 * 2. 词库扫描
 * ------------------------------------------------------------------ */
export function ruleLexicon(text) {
  const list = words();
  if (!list.length) return [];
  const raw = [];
  for (const { word, category } of list) {
    if (!word) continue;
    const re = new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    let m;
    while ((m = re.exec(text))) {
      const cw = CATEGORY_WEIGHT[category] ?? CATEGORY_WEIGHT.unknown;
      raw.push({
        start: m.index,
        end: m.index + m[0].length,
        text: m[0],
        category,
        word,
        weight: (LEXICON_DEMOTE[word] ?? cw),
        rawWeight: cw,
      });
    }
  }
  // 长词优先；重叠时保留更具体（更长）的那个，避免「如潮水般」+「如潮水般涌来」被算两次。
  //
  // 性能说明：原实现是 `kept.some(...)` —— 每来一个命中就扫一遍已保留的全部命中，
  // 复杂度 O(n²)。51 万字的稿子会命中 8000+ 处，实测那段要 2.6 秒。
  // 改成「已保留项按 start 有序 + 二分定位」后是 O(n log n)：
  //   一个候选 h 只可能与「start 落在 h.start 之前、且 end 越过 h.start」的项重叠，
  //   所以只需回看最后一个 start <= h.start 的项，以及它前一个（可能更长的）项。
  raw.sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start);
  const kept = []; // 始终按 start 升序

  /** 二分：返回第一个 start > x 的下标。 */
  const upperBound = (x) => {
    let lo = 0;
    let hi = kept.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (kept[mid].start <= x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  for (const h of raw) {
    // 只需检查「start <= h.start 的最后一个」和它前一个（前一个更长，可能跨过来）。
    // 排序保证更长的优先处理，所以更长的那个一定已经在 kept 里。
    const pos = upperBound(h.start);
    let clash = false;
    for (let i = Math.max(0, pos - 2); i < pos; i += 1) {
      const k = kept[i];
      if (h.start < k.end && k.start < h.end) { clash = true; break; }
    }
    if (clash) continue;
    kept.splice(pos, 0, h);
  }

  const hits = new Map();
  const spans = kept.map((h) => {
    hits.set(h.word, (hits.get(h.word) || 0) + 1);
    return {
      start: h.start,
      end: h.end,
      text: h.text,
      severity: h.weight >= 0.9 ? SEVERITY.mid : h.weight >= 0.4 ? SEVERITY.low : SEVERITY.info,
      reasons: [{ rule: 'lexicon:' + h.category, weight: h.weight, word: h.word }],
    };
  });
  // 同一个词第 4 次以上出现，加重（重复本身才是"机器味"的核心特征）
  const seen = new Map();
  for (const s of spans) {
    const w = s.reasons[0].word;
    const n = (seen.get(w) || 0) + 1;
    seen.set(w, n);
    if (n >= 4) {
      s.reasons[0].weight *= 1 + Math.min(2, (n - 3) * 0.35);
      s.severity = SEVERITY.high;
      s.reasons.push({ rule: 'word_repeat', weight: 0.5, word: w });
    }
  }
  return spans;
}

/* ------------------------------------------------------------------ *
 * 3. 统计指标（不产生 span，但决定总分与报告里的建议）
 * ------------------------------------------------------------------ */
export function stats(text) {
  const paras = paragraphs(text);
  const ss = sentences(text);
  const totalWords = Math.max(1, countWords(text));
  const per1k = (n) => (n / totalWords) * 1000;

  const lens = ss.map((s) => countWords(s.text)).filter((n) => n > 0);
  const mean = lens.length ? lens.reduce((a, b) => a + b, 0) / lens.length : 0;
  const variance = lens.length
    ? lens.reduce((a, b) => a + (b - mean) ** 2, 0) / lens.length
    : 0;
  const cv = mean ? Math.sqrt(variance) / mean : 0; // 变异系数：越低越"匀"

  const paraLens = paras.map((p) => countWords(p.text));
  const pMean = paraLens.length
    ? paraLens.reduce((a, b) => a + b, 0) / paraLens.length
    : 0;
  const pVar = paraLens.length
    ? paraLens.reduce((a, b) => a + (b - pMean) ** 2, 0) / paraLens.length
    : 0;
  const pCv = pMean ? Math.sqrt(pVar) / pMean : 0;
  const uniformParas = paraLens.filter((n) => Math.abs(n - pMean) <= pMean * 0.15).length;

  const dialogueChars = (text.match(/[“「][^”」]*[”」]/g) || []).join('').length;
  const dialogueRatio = dialogueChars / Math.max(1, countChars(text));

  const commonCharRatio = (() => {
    const freq = new Map();
    for (const ch of text) {
      if (/[\u4e00-\u9fff]/.test(ch)) freq.set(ch, (freq.get(ch) || 0) + 1);
    }
    if (!freq.size) return 0;
    const top = [...freq.values()].sort((a, b) => b - a).slice(0, 10);
    return top.reduce((a, b) => a + b, 0) / [...freq.values()].reduce((a, b) => a + b, 0);
  })();

  const qMarks = (text.match(/[！!]/g) || []).length;
  const eMarks = (text.match(/[？?]/g) || []).length;

  return {
    words: totalWords,
    chars: countChars(text),
    paragraphs: paras.length,
    sentences: ss.length,
    meanSentence: +mean.toFixed(2),
    sentenceCv: +cv.toFixed(3),
    maxSentence: lens.length ? Math.max(...lens) : 0,
    minSentence: lens.length ? Math.min(...lens) : 0,
    meanParagraph: +pMean.toFixed(1),
    paragraphCv: +pCv.toFixed(3),
    uniformParagraphRatio: +(uniformParas / Math.max(1, paraLens.length)).toFixed(3),
    dialogueRatio: +dialogueRatio.toFixed(3),
    top10CharShare: +commonCharRatio.toFixed(3),
    exclPer1k: +per1k(qMarks).toFixed(2),
    quesPer1k: +per1k(eMarks).toFixed(2),
    per1k,
  };
}

/* ------------------------------------------------------------------ *
 * 4. 汇总：总评分 + span 标注 + 建议
 * ------------------------------------------------------------------ */
export const DEFAULT_WEIGHTS = {
  lexicon: 1.0, // 词库密度
  structure: 1.0, // 结构类规则
  uniformity: 1.0, // 句式/段落过于均匀
  punctuation: 0.6, // 标点习惯
  dialogue: 0.7, // 对话像解说
  rhythm: 1.0, // 节奏统计（不依赖词库，换词也躲不掉）
};

/** 把重叠的 span 合并，避免同一句话被标 5 次。 */
export function mergeSpans(spans, text) {
  if (!spans.length) return [];
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end) {
      last.end = Math.max(last.end, s.end);
      last.reasons.push(...s.reasons);
      last.severity = Math.max(last.severity, s.severity);
    } else {
      out.push({ ...s, reasons: [...s.reasons] });
    }
  }
  return out.map((s) => ({ ...s, text: text.slice(s.start, s.end) }));
}

/** 一个 span 的严重度数值 = 各 reason 权重之和（用于排序取 top）。 */
export function spanScore(span) {
  return span.reasons.reduce((a, r) => a + (r.weight || 0), 0);
}

/**
 * 主入口：分析一段文本。
 * @returns {{score:number, level:string, stats:object, spans:Array, suggestions:string[], counts:object}}
 */
export function analyze(text, opts = {}) {
  const w = { ...DEFAULT_WEIGHTS, ...(opts.weights || {}) };
  const src = text ?? '';
  if (!src.trim()) {
    return {
      score: 0,
      level: 'clean',
      stats: stats(''),
      spans: [],
      suggestions: [],
      counts: { lexiconHits: 0, structureHits: 0 },
    };
  }

  const lexiconSpans = ruleLexicon(src);
  const structureSpans = [
    ...ruleLongSentence(src),
    ...ruleRepeatedOpener(src),
    ...ruleConsecutiveStructure(src),
    ...ruleNegationPattern(src),
    ...ruleDashes(src),
    ...ruleEllipsis(src),
    ...ruleParallelTriple(src),
    ...ruleGoldenEnding(src),
    ...ruleDirectEmotion(src),
    ...ruleStiffDialogue(src),
    ...ruleMetaphorRun(src),
    ...ruleReadingFriction(src),
    ...ruleTranslationese(src),
  ];

  const st = stats(src);

  // ---- 分项得分（0~100 未截断，最后再加权）
  const wordCount = Math.max(1, st.words);
  // 区分「强信号」（仿佛/缓缓/嘴角勾起…权重≥0.8）与「弱信号」（然而/其实/忽然…）：
  // 少数弱信号不足以判定为 AI 味，只作提示、不重罚。
  const strongHits = lexiconSpans.filter((s) => s.reasons[0].weight >= 0.9);
  const weakHits = lexiconSpans.filter((s) => s.reasons[0].weight < 0.9);
  const per1kWeight = lexiconSpans.reduce((a, s) => a + s.reasons[0].weight, 0);
  const strongPer1k = (strongHits.length / wordCount) * 1000;
  const weakPer1k = (weakHits.length / wordCount) * 1000;
  const lexiconDensity = (per1kWeight / wordCount) * 1000; // 加权命中数（报告用）

  const structureWeight = structureSpans.reduce((a, s) => a + spanScore(s), 0);
  const structureDensity = (structureWeight / wordCount) * 1000;

  // 句长变异系数：自然口语一般 > 0.55；AI 收敛在 0.25~0.45
  //
  // 但「变异系数」是统计量，样本太少时没有意义：只有 1 句话时 cv 恒为 0，
  // 会被判成「极其均匀」并吃满 22 分。实测输入「他」一个字：
  //   score=31（中度），spans=0 —— 零命中却判中度，用户会觉得这工具在瞎说。
  // 所以给每一项都设样本量门槛：句子数、段落数不够就跳过该项，不扣分。
  const MIN_SENTENCES = 8;   // 少于 8 句，句长分布无法判断
  const MIN_PARAS = 4;       // 少于 4 段，段落长短分布无法判断
  const uniformity =
    (st.sentences >= MIN_SENTENCES && st.sentenceCv < 0.52
      ? (0.52 - st.sentenceCv) * 70
      : 0) +
    (st.paragraphs >= MIN_PARAS && st.paragraphCv < 0.6
      ? (0.6 - st.paragraphCv) * 30
      : 0) +
    (st.paragraphs >= MIN_PARAS && st.uniformParagraphRatio > 0.5
      ? (st.uniformParagraphRatio - 0.5) * 45
      : 0);

  // 同理：字数太少时「最高频 10 个字占比」必然接近 100%（就那么几个字），
  // 「每千字问号数」也会因为分母太小而爆表。都加门槛。
  const MIN_WORDS_FOR_PUNCT = 200;
  const punctuation =
    (st.words >= MIN_WORDS_FOR_PUNCT && st.quesPer1k > 8 ? (st.quesPer1k - 8) * 1.0 : 0) +
    (st.words >= MIN_WORDS_FOR_PUNCT && st.exclPer1k > 8 ? (st.exclPer1k - 8) * 1.0 : 0) +
    (st.words >= MIN_WORDS_FOR_PUNCT && st.top10CharShare > 0.46
      ? (st.top10CharShare - 0.46) * 100
      : 0);

  const dialogue = st.dialogueRatio < 0.05 && st.words > 600 ? 16 : 0; // 长文完全没对话 → 说明文腔
  const stiffDialogueHits = structureSpans.filter((s) =>
    s.reasons.some((r) => r.rule === 'stiff_dialogue'),
  ).length;
  const dialogueScore = dialogue + stiffDialogueHits * 3;

  // 节奏统计层：不看词库，只看句长起伏 / 段落散度 / 句首多样性 / 虚词比例 / 4-gram 重复。
  // 证据在 style.mjs 顶部注释：词库命中被整段换掉后旧分数会从 67~83 掉到 29~45。
  const rhythm = rhythmPenalty(src);

  // 短文本噪声大：样本不足时给结构类指标打折
  const conf = st.sentences < 25 ? 0.5 : st.sentences < 60 ? 0.8 : 1;

  // ---- 打分：0~100，越高越像 AI 生成（0 = 干净的自然文，100 = 满屏 AI 腔）
  // 每条指标都先算「每千字密度」，再用饱和曲线映射到各自的封顶分，避免一两个词就把分数打满。
  const sat = (density, threshold, cap, rate) =>
    density <= threshold ? 0 : cap * (1 - Math.exp((-rate * (density - threshold)) / cap));
  // 浏览器里没有 process：用可选链兜底，Node 下行为不变。
  if (globalThis.process?.env?.DSNOVEL_TRACE) {
    console.error('[trace]', JSON.stringify({ words: wordCount, strongN: strongHits.length, weakN: weakHits.length, strongPer1k, weakPer1k, structureDensity, uniformity, conf }));
  }
  const penalty = {
    // 强信号（仿佛/缓缓/微微/眸子/嘴角勾起…）：每千字 0.8 起扣，封顶 80
    strong: sat(strongPer1k, 0.8, 80, 0.8),
    // 弱信号（然而/其实/忽然…）：每千字 3 起扣，封顶 25
    weak: sat(weakPer1k, 3, 25, 0.6),
    // 结构（长句/复读开头/排比/破折号刷屏…）：每千字 3 起扣，封顶 55
    structure: sat(structureDensity, 3, 55, 0.55),
    uniformity: Math.min(22, uniformity),
    punctuation: Math.min(15, punctuation),
    dialogue: Math.min(18, dialogueScore),
    rhythm: rhythm.total,
  };
  const penaltyTotal =
    (penalty.strong + penalty.weak) * w.lexicon +
    penalty.structure * w.structure +
    penalty.uniformity * w.uniformity +
    penalty.punctuation * w.punctuation +
    penalty.dialogue * w.dialogue +
    penalty.rhythm * w.rhythm;

  // ---- 顶部软压缩：旧版把 raw>100 一律截成 100，六篇强 AI 样本全挤在满分附近、彼此分不开
  //      （raw 95.5~120.4 → 全 100）。这里在 70 分以上做渐近压缩（70 以下原样不动），
  //      既保留「越高越像 AI」的单调性，又能区分「一般 AI 味」和「重到离谱」。
  const SOFT_BASE = 70;
  const SOFT_SPAN = 30;
  const SOFT_K = 22;
  const score =
    penaltyTotal <= SOFT_BASE
      ? Math.round(Math.max(0, penaltyTotal))
      : Math.round(SOFT_BASE + SOFT_SPAN * (1 - Math.exp(-(penaltyTotal - SOFT_BASE) / SOFT_K)));
  const level = score >= 70 ? 'heavy' : score >= 45 ? 'medium' : score >= 20 ? 'light' : 'clean';

  const spans = mergeSpans([...lexiconSpans, ...structureSpans], src).sort(
    (a, b) => spanScore(b) - spanScore(a) || a.start - b.start,
  );

  // ---- 建议
  const suggestions = [];
  const catCount = {};
  for (const s of lexiconSpans) {
    const cat = s.reasons[0].rule.split(':')[1];
    catCount[cat] = (catCount[cat] || 0) + 1;
  }
  const topCats = Object.entries(catCount).sort((a, b) => b[1] - a[1]).slice(0, 3);
  for (const [cat, n] of topCats) {
    // 类名翻成中文再给人看。实测问题：CLI 输出「「modern」类词命中 1 次，优先删改」，
    // 新手不知道 modern 是什么。只在这里（面向人的文案）翻译，
    // span.reasons[].rule 仍保留英文原名，程序判断不受影响。
    // 措辞跟着分数档走：干净档说「优先删改」会让人以为必须动刀，
    // 而那恰恰是这工具要避免的误伤（实测一篇 5 分好文被这么提示过）。
    suggestions.push(
      `「${CATEGORY_CN[cat] || cat}」类词命中 ${n} 次，${score < 20 ? '可留意' : '优先删改'}（每千字此类词应 ≤ 2 次）`,
    );
  }
  if (st.sentenceCv < 0.45) {
    suggestions.push(
      `句长变异系数仅 ${st.sentenceCv}（自然口语通常 ≥0.55）：长短句要打散，允许出现 3~5 字的短句和 40 字以上的长句`,
    );
  }
  if (st.uniformParagraphRatio > 0.55) {
    suggestions.push(
      `${Math.round(st.uniformParagraphRatio * 100)}% 的段落长度几乎一样（均值 ${st.meanParagraph} 字）：插入一两句独立成段的短句，或写一段 6 行的长段落`,
    );
  }
  if (st.dialogueRatio < 0.08 && st.words > 400) {
    suggestions.push('对话占比不足 8%：加入一段带废话、打断、答非所问的对话');
  }
  if (st.top10CharShare > 0.42) {
    suggestions.push(
      `最高频的 10 个字占了全部汉字的 ${Math.round(st.top10CharShare * 100)}%：用词面太窄，换具体名词/动词`,
    );
  }
  const structRules = [...new Set(structureSpans.flatMap((s) => s.reasons.map((r) => r.rule)))];
  if (structRules.length) {
    suggestions.push('结构问题：' + structRules.map((r) => RULE_CN[r] || r).join('、'));
  }

  return {
    score,
    level,
    stats: st,
    spans,
    suggestions,
    counts: {
      lexiconHits: lexiconSpans.length,
      structureHits: structureSpans.length,
      breaks: { lexiconDensity, structureDensity, uniformity, punctuation, dialogueScore, rhythm: rhythm.total },
      penalty,
      rhythmParts: rhythm.parts,
      confidence: conf,
    },
  };
}

export default analyze;
