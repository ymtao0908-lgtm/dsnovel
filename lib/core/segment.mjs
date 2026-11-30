// dsnovel/lib/core/segment.mjs
// 文本切分：段落 / 句子 / 对话，全部保留在原文中的绝对偏移（start/end），
// 这样后续 span 级改写可以精确定位、原样回填，不需要整篇重写（省 token 的关键）。

/** 判断是否是汉字。 */
export function isCJK(ch) {
  const c = ch.codePointAt(0);
  return (
    (c >= 0x4e00 && c <= 0x9fff) || // 基本区
    (c >= 0x3400 && c <= 0x4dbf) || // 扩展A
    (c >= 0xf900 && c <= 0xfaff) || // 兼容
    (c >= 0x20000 && c <= 0x2ffff) // 扩展B+
  );
}

/** 核心字数：剔除空白、标点、英文数字之外的符号后剩下的字数（更接近"实字数"）。 */
export function countWords(text) {
  if (!text) return 0;
  let n = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    if (isCJK(ch)) n += 1;
    else if (/[A-Za-z]/.test(ch)) n += 1;
    // 数字、标点不计
  }
  return n;
}

/** 原始字符数（含标点，用于显示）。 */
export function countChars(text) {
  return text ? [...text].length : 0;
}

/**
 * 按换行切段落。返回 { index, start, end, text }，end 不含换行符。
 * 空行会被跳过（但偏移依然连续）。
 */
export function paragraphs(text) {
  const out = [];
  if (!text) return out;
  // 归一化：统一换行，并去掉文件头部 BOM（否则会被当成第一段正文的一部分，
  // 跟着进 prompt / 骨架 / 成稿）。只去头部一个，正文中间出现的零宽字符不动。
  let src = text.replace(/\r\n?/g, '\n');
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  let pos = 0;
  let idx = 0;
  for (const line of src.split('\n')) {
    const start = pos;
    const end = start + line.length;
    pos = end + 1;
    if (line.trim()) {
      out.push({ index: idx++, start, end, text: line });
    }
  }
  return out;
}

const ENDERS = '。！？!?…';
const SOFT = '，；：、,;:';

/**
 * 段内按中文标点切句。省略号「……」整体视为一个边界而不是两个「。」。
 * 返回 { index, paraIndex, start, end, text, hasDialogue }
 */
export function sentences(text) {
  const out = [];
  if (!text) return out;
  const paras = paragraphs(text);
  for (const p of paras) {
    const s = p.text;
    let segStart = 0;
    let i = 0;
    let idx = 0;
    const push = (from, to) => {
      const raw = s.slice(from, to);
      if (!raw.trim()) return;
      out.push({
        index: idx++,
        paraIndex: p.index,
        start: p.start + from,
        end: p.start + to,
        text: raw,
        hasDialogue: /[“”"「」]/.test(raw),
      });
    };
    while (i < s.length) {
      const ch = s[i];
      if (ch === '…') {
        // 吃掉连续的 … 或 ．。。
        let j = i;
        while (j < s.length && (s[j] === '…' || s[j] === '．' || s[j] === '.')) j++;
        const run = j - i;
        if (run >= 2) {
          push(segStart, j);
          segStart = j;
          i = j;
          continue;
        }
        i = j;
        continue;
      }
      if (ENDERS.includes(ch)) {
        let j = i + 1;
        // 把紧随其后的收尾引号/括号一起吃掉
        while (j < s.length && /[”"’」』）)]/.test(s[j])) j++;
        push(segStart, j);
        segStart = j;
        i = j;
        continue;
      }
      i++;
    }
    if (segStart < s.length) push(segStart, s.length);
  }
  return out;
}

/** 段落内的对话片段（含引号）。 */
export function dialogues(text) {
  const out = [];
  if (!text) return out;
  const re = /[“「]([^”」]{0,400})[”」]/g;
  let m;
  while ((m = re.exec(text))) {
    out.push({ start: m.index, end: m.index + m[0].length, text: m[0], inner: m[1] });
  }
  return out;
}

/** 句长列表（核心字数）。 */
export function sentenceLengths(text) {
  return sentences(text).map((s) => countWords(s.text));
}

/**
 * 分块：把长文本按「目标字符数」切成若干块，块边界只落在段落边界上。
 * 用于分批送模型，避免一次塞爆上下文。
 */
export function chunkByParagraphs(text, maxChars = 4000) {
  const paras = paragraphs(text);
  const chunks = [];
  let cur = null;
  for (const p of paras) {
    if (!cur) {
      cur = { start: p.start, end: p.end, paras: [p] };
    } else if (p.end - cur.start > maxChars) {
      chunks.push(cur);
      cur = { start: p.start, end: p.end, paras: [p] };
    } else {
      cur.end = p.end;
      cur.paras.push(p);
    }
  }
  if (cur) chunks.push(cur);
  return chunks.map((c) => ({ ...c, text: text.slice(c.start, c.end) }));
}

/** 偏移 → 行号（1 基），用于报告里定位。 */
export function lineOf(text, offset) {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i++) if (text[i] === '\n') line++;
  return line;
}
