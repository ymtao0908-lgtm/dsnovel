/**
 * lib/tidy.mjs —— 文字体检引擎（纯本地、零依赖、纯函数）
 *
 * 设计原则：
 * 1. 零依赖：不 import 任何模块（node: 内置也用不到），不读写文件、不联网。
 * 2. 纯函数：绝不修改入参 text，所有规则都在副本上做，返回全新对象。
 * 3. 不破坏正文语义：每条规则都只处理「中文语境」里的排版毛病，
 *    凡是数字、英文、网址、代码这类「半角是正确写法」的场景一律绕开。
 * 4. 幂等：tidyText(tidyText(t).text).text === tidyText(t).text
 *    做法是每条规则自身收敛（改完再改不变），且规则顺序不会互相「回退」。
 *    特别地：漏配对的标点不补、不删（补全反而会越跑越长，破坏幂等）。
 * 5. 每条规则的 count 由该规则自己「边改边数」得出（见 makeCounter / perChar），
 *    不做任何脱离上下文的二次探测——否则会出现「文本改了但 count=0」。
 */

// ─────────────────────────────────────────────────────────────
// 一、字符判定
// ─────────────────────────────────────────────────────────────

/**
 * 「中文语境」字符：CJK 汉字、扩展区、假名、谚文。
 * 为什么用它当锚点：所有排版类修正（半角→全角、去空格、连接号）都只应
 * 发生在这类字符旁边；一旦锚点在中文上，就不会误伤纯英文段落。
 */
const CJK = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;

/**
 * 全角标点：出现这些字符说明该处已经是中文排版语境。
 * 注意 `\u2018-\u201F` 这一段（`‘’“”` 等弯引号）必须算进来 —— 它们不在
 * U+3000..303F / U+FF01..FF20 里，漏掉会导致「紧跟在 `”` 后面的半角 `?`」
 * 因为左邻不被视为中文语境而漏转（Lead 实测 `她问"谁"?` 就是这个原因）。
 */
const FULLWIDTH = /[\u2018-\u201F\u3000-\u303F\uFF01-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]/;

/**
 * 判断单个字符是否为中文排版锚点（汉字 or 全角标点）。
 *
 * 为什么把半角直引号 `"` `'` 也算进来：执行顺序里 quoteStyle 在 halfToFull **之后**
 * 才把 `"` 换成 `“”`，所以 halfToFull 看到的左邻仍是半角引号。若不当锚点，
 * `她问"谁"?` 这种「引号收尾后紧跟半角问号」就会漏转（Lead 实测到的缺陷）。
 * 单独一个引号不构成英文语境，计入锚点是安全的：`x = "abc";` 里的 `"` 左邻是空格、
 * 右邻是字母，仍然两条守卫都不满足。
 */
function isCjkLike(ch) {
  if (ch === undefined || ch === '') return false;
  if (ch === '"' || ch === "'") return true;
  return CJK.test(ch) || FULLWIDTH.test(ch);
}

/** 判断单个字符是否为 CJK 汉字/假名（不含全角标点）。 */
function isCjk(ch) {
  return ch !== undefined && ch !== '' && CJK.test(ch);
}

/** 判断单个字符是否为半角数字（「小数点/日期不能动」的守卫）。 */
const isHalfDigit = (ch) => ch !== undefined && ch >= '0' && ch <= '9';

/** 判断单个字符是否为半角拉丁字母（「英文句子/网址不能动」的守卫）。 */
function isLatin(ch) {
  return ch !== undefined && ch !== '' && /[A-Za-z]/.test(ch);
}

/**
 * 判断单个字符是否为「不该跟标点粘在一起」的字符。
 * 用于 halfToFull：`3.14`、`example.com`、`v1.2.3` 里的 `.` 右侧是数字或字母，
 * 一律不转，三条保护规则用同一个守卫就能全部兜住。
 */
function isAsciiAlnum(ch) {
  return ch !== undefined && ch !== '' && /[0-9A-Za-z]/.test(ch);
}

const isSpace = (ch) => ch === ' ' || ch === '\t';

// ─────────────────────────────────────────────────────────────
// 二、替换表
// ─────────────────────────────────────────────────────────────

/** 全角数字/字母 → 半角（U+FF10..FF19、U+FF21..FF3A、U+FF41..FF5A）。 */
const FULL_TO_HALF_MAP = (() => {
  const m = new Map();
  const ranges = [
    [0xff10, 0xff19, 0x30], // ０-９ → 0-9
    [0xff21, 0xff3a, 0x41], // Ａ-Ｚ → A-Z
    [0xff41, 0xff5a, 0x61], // ａ-ｚ → a-z
  ];
  for (const [from, to, base] of ranges) {
    for (let cp = from; cp <= to; cp++) m.set(String.fromCodePoint(cp), String.fromCodePoint(base + (cp - from)));
  }
  return m;
})();

/** 半角标点 → 全角标点（只在中文语境里用，见 halfToFull 的守门条件）。 */
const HALF_TO_FULL_PUNCT = {
  ',': '，', '.': '。', '?': '？', '!': '！', ':': '：', ';': '；',
  '(': '（', ')': '）',
};

// ─────────────────────────────────────────────────────────────
// 三、通用工具
// ─────────────────────────────────────────────────────────────

/**
 * 截断到 n 个字符（接口要求 sample 前后各不超过 40 字符）。
 *
 * 两个细节（都是实测被排版搞坏后才补的）：
 *  ① **换行/制表符要先变成单字符记号**：报告与界面的 sample 都是一行一格，
 *     窗口里带 `\n` 会把两列排版整个撑破（实测报告里引号规则的样本被撕成六行）。
 *     替换成一个可见记号，长度不膨胀，也还能看出「这里原本是换行」。
 *  ② **不能切断代理对**：`slice` 按 UTF-16 码元切，正好卡在 emoji/生僻字中间会产出半个字符，
 *     所以切完发现最后是高位代理、下一位是低位代理时多取一个码元。
 */
function clip(s, n = 40) {
  const str = String(s == null ? '' : s)
    .replace(/\r\n|\r|\n/g, '\u23ce') // ⏎
    .replace(/\t/g, '\u21e5'); // ⇥
  if (str.length <= n) return str;
  let end = n;
  const hi = str.charCodeAt(end - 1);
  if (hi >= 0xd800 && hi <= 0xdbff && end < str.length) end += 1;
  return str.slice(0, end);
}

/**
 * 计数器：提供「还没改的余量文本」和「实际替换次数」。
 * 为什么要有它：count 必须等于本规则真实替换掉的处数。
 * 做法是扫描时消耗 cur（余量），每替换一次 n++ —— 数和改同源，不可能对不上。
 */
function makeCounter(src) {
  return { cur: String(src), n: 0 };
}

/** 正则替换并计数：只有「确实改变了文本」的命中才计入。 */
function subCount(counter, pattern, to) {
  counter.cur = counter.cur.replace(pattern, (...args) => {
    const m = args[0];
    let out = to;
    if (/^\$\d$/.test(to)) out = args[Number(to.slice(1))] ?? '';
    else if (typeof to === 'function') out = to(m);
    if (out !== m) counter.n++;
    return out;
  });
  return counter.cur;
}

/** 逐字符替换并计数：fn(ch, i, chars) 返回新写法（可与原字符相同表示不改）。 */
function perChar(text, fn) {
  const chars = Array.from(String(text));
  let out = '';
  let n = 0;
  for (let i = 0; i < chars.length; i++) {
    const next = fn(chars[i], i, chars);
    if (next !== chars[i]) n++;
    out += next;
  }
  return { text: out, count: n };
}

/** 首个命中样本 {before, after}，没有命中返回 null。 */
function firstSample(text, pattern, transform) {
  pattern.lastIndex = 0;
  const m = pattern.exec(String(text));
  if (!m) return null;
  const before = m[0];
  let after = transform ? transform(before) : before;
  if (typeof after !== 'string') after = before;
  return { before: clip(before), after: clip(after) };
}

/**
 * 首个「替换后确实会变」的命中样本，跳过匹配到但内容不变的段。
 * 为什么需要它：省略号的正则是「一整段点号/`…`」，其中 `等..` 属命中但不该改，
 * 若直接用 firstSample，样本会显示一条「`等..` → `等..`」的假改动。
 */
function firstChangedSample(text, pattern, transform) {
  const src = String(text);
  pattern.lastIndex = 0;
  let m;
  while ((m = pattern.exec(src)) !== null) {
    const before = m[0];
    // transform 拿到 (整段, 段在原文里的下标, 原文)，这样省略号能看整段前后的字符做「缩写守卫」
    let after = transform ? transform(before, m.index, src) : before;
    if (typeof after !== 'string') after = before;
    if (after !== before) return { before: clip(before), after: clip(after) };
    if (m.index === pattern.lastIndex) pattern.lastIndex++; // 防空匹配死循环
  }
  return null;
}

/**
 * 前后对比样本：只在「改了东西」的地方提取，最多 limit 条，前后各留 20 字上下文。
 * 为什么不做字符级 diff：规则改的是排版瑕疵，行内留窗足够定位，纯 diff 在长文本上又慢又难读。
 */
function collectSamples(beforeText, afterText, limit = 3) {
  const out = [];
  if (beforeText === afterText) return out;
  const before = String(beforeText);
  const after = String(afterText);
  const W = 20;
  let i = 0;
  while (i <= before.length && out.length < limit) {
    if (before[i] === after[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < before.length && j < after.length && before[j] !== after[j]) j++;
    const s = Math.max(0, i - W);
    out.push({
      before: clip(before.slice(s, Math.min(before.length, j + W))),
      after: clip(after.slice(s, Math.min(after.length, j + W))),
    });
    i = j > i ? j : i + 1;
  }
  return out;
}

/** 优先用精确样本，不足 limit 条再用前后 diff 补。 */
function samplesFor(beforeText, afterText, exact, limit = 3) {
  const out = [];
  const seen = new Set();
  const push = (s) => {
    const key = `${s.before}\u0000${s.after}`;
    if (seen.has(key)) return false;
    seen.add(key);
    out.push({ before: clip(s.before), after: clip(s.after) });
    return out.length >= limit;
  };
  for (const s of [...(exact || [])].filter(Boolean)) if (push(s)) return out;
  for (const s of collectSamples(beforeText, afterText, limit)) if (push(s)) break;
  return out;
}

// ─────────────────────────────────────────────────────────────
// 四、各规则的正则
// ─────────────────────────────────────────────────────────────

/**
 * 「连续空格」：**唯一**由本规则负责的空格问题 —— 2 个以上 ASCII 空格/制表符压成一格（只压不删）。
 *
 * 为什么只做这一件事（是有意的收窄，三条理由）：
 *  ① 「标点**前**的空格」交给 spaceBeforePunct，职责单一、各规则计数互不干扰；
 *  ② 「标点**后**的空格」**刻意不删**：Lead 实测的 A / D 两例里，`他说， 我来了。` 与
 *     `外面下雨了…… 她没说话` 这种「标点 + 空格 + 文字」是原作者有意的停顿，删掉属于误伤
 *     （Lead 明确把「D 吞掉了 `...` 后面的空格」列为缺陷）。这与 spaceBeforePunct 正好互补。
 *  ③ 「汉字之间的单个空格」也不删：`你 好` 在小说正文里极罕见，误删却会伤到中英混排
 *     （`Hello   world` 压成一格可以，删成 `Helloworld` 不行）。更关键的是**幂等**：
 *     若「2 个空格」先被压成 1 格、下一遍才被删，就是两段式收敛、必然不幂等；
 *     要一次删净就得连英文排版一起删。两害相权，选择不删。
 * 只做「压缩」的好处是每一步都一次收敛，幂等性能直接推理，不靠「跑两遍试试」。
 */
const RE_MULTI_SPACE = /[ \t]{2,}/g;
/** 行尾空格（含 CRLF 前的空格）。 */
const RE_TRAILING_STRIP = /[ \t]+(?=\r?$)/gm;
const RE_TRAILING_DETECT = /[ \t]+\r?$/m;
const RE_BLANK_RUN = /\n{3,}/g;
/** 标点左侧多余空格：全角标点 + 半角引号（`他说 "好"` 也要能收敛）。 */
const RE_SPACE_BEFORE_PUNCT = /[ \t]+(?=[，。！？：；、）】》」』”’…—]|["'])/g;
/**
 * 省略号：把 ASCII 点与中文句号当成同一种「省略号点」一起看，命中就换成 `……`。
 *
 * 三个必须成立的性质（都被实测教训过）：
 *  ① **混着匹配**：`halfToFull` 可能已把 `...` 的首点转成 `。`（`。..`），只认 `\.{3,}`
 *     会留下残渣（Lead 实测缺陷②）。所以字符类是 `[.。…]`。
 *  ② **必须整段匹配**：`…。。。`（一个 `…` 接三个 `。`）若被拆成两次替换，会得到四个 `…`，
 *     下一遍再被收敛 —— 两段式、不幂等（随机样例实测到）。所以正则贪婪切出**一整段**，
 *     由 ellipsisReplacement 一次性给出规范形式 `……`。
 *  ③ **判定规则**：段长 ≥3（`...`、`。。。`）或段里含 `…`（`…`、`……`、`…。。。`）才算省略号；
 *     只有 2 个 ASCII 点（`等..`、`1..2`）不算，原样保留。
 *  ④ **缩写守卫写在「整段」判定里，不能写在正则的环视里**：早期版本用
 *     `(?<![A-Za-z])[.。…]+(?![A-Za-z])`，在 `don't……` 这种「整段紧邻拉丁字母」的位置上，
 *     正则会退回**段中间**重新起一次匹配（第二个 `…` 前面不是字母），把已经正确的 `……`
 *     又替换一次、变成三个 `…` —— 不幂等（随机样例实测抓到）。
 *     现在正则只负责**贪婪切出整段** `[.。…]+`，上下文与长度判定全交给 ellipsisReplacement。
 * 注意：单个 ASCII 点自身属于 halfToFull 的职责（中文后接 `他.` → `他。`），不在这里管。
 */
const RE_ELLIPSIS_RUN = /[.。…]+/g;

/**
 * 一整段「省略号字符」是否算省略号：
 *  - 段长 ≥3（`...`、`。。。`、`。..`）→ 算；
 *  - 段里含 `…`（`…`、`……`、`…。。。`）→ 算，单个 `…` 也要补成 `……`；
 *  - 只有 2 个 ASCII 点（`等..`、`1..2`）→ 不算，原样保留。
 * 用长度而不是 `{3,}` 直接写在正则里，是为了让 `…。。。` 这种混合段被**整段**识别，
 * 一次替换到位；拆成两次替换会得到四个 `…`，下一遍再收敛，就不幂等了。
 */
function isEllipsisRun(run) {
  return run.length >= 3 || run.includes('…');
}

/**
 * 决定一整段点号该变成什么：返回 `'……'` 表示收敛成省略号，返回原串表示不动。
 * `text`/`offset` 用来取整段前后的字符 —— 紧邻拉丁字母时（`e.g.`、`i.e.`、代码里）整段不碰。
 * 判定放在函数里而不是正则环视里，是因为环视会在段中间重新起匹配（见 RE_ELLIPSIS_RUN 注释）。
 */
function ellipsisReplacement(run, text, offset) {
  const src = String(text);
  const before = offset > 0 ? src.charAt(offset - 1) : '';
  const after = offset + run.length < src.length ? src.charAt(offset + run.length) : '';
  if (/[A-Za-z]/.test(before) || /[A-Za-z]/.test(after)) return run;
  return isEllipsisRun(run) ? '……' : run;
}
/** 连接号检测（用于生成展示样本；负向前瞻排除已成对的 `——`）。 */
const RE_DASH_DETECT = /--|—(?!—)/;
/** 重复标点：`！！`→`！`、`？？`→`？`、`，，`→`，`、`。。`→`。`、`；；`、`：：`、`、、`。
 * 为什么字符类里**不放** `…`：`……` 本身就是省略号的标准写法（两个 U+2026），
 * 把它当「重复标点」收敛成单个 `…` 会把 ellipsis 规则的正确结果改坏（Lead 实测到过）。
 * 为什么保留 `？！`：中文里 `？！`/`！？` 是「疑问 + 惊叹」的组合语气，不是重复笔误，拆开反而改语义。
 */
const RE_DUP_PUNCT = /([！？，。；：、])\1+/g;
const RE_QUOTE_PAIRS = /[“”‘’]/g;
const RE_ANY_QUOTE = /["']/g;

// ─────────────────────────────────────────────────────────────
// 五、各规则实现（每个 run 返回 {text, count}，count 由本规则自己数出来）
// ─────────────────────────────────────────────────────────────

/**
 * collapseSpaces：合并多余空格 —— 只把「连续 2 个以上空白」压成一格。
 *
 * 为什么不在这里顺手删「标点近旁的空格」（虽然看起来更「干净」）：
 *  - 标点**前**的空格已由 spaceBeforePunct 负责，重复实现会让两条规则互相掩盖对方的命中数；
 *  - 标点**后**的空格是原作者有意的停顿（见 RE_MULTI_SPACE 注释里的 A/D 实测），删了就是误伤。
 * 本规则因此只做一次「压缩」，天然幂等（压缩是幂等运算，且不会产生新的连续空白）。
 */
export function collapseSpaces(text) {
  const c = makeCounter(text);
  subCount(c, RE_MULTI_SPACE, ' ');
  return { text: c.cur, count: c.n };
}

/** trailingSpace：删每行行尾的空格/制表符，并把 CRLF 归一成 LF。 */
export function trailingSpace(text) {
  const c = makeCounter(text);
  subCount(c, RE_TRAILING_STRIP, '');
  subCount(c, /\r\n/g, '\n');
  return { text: c.cur, count: c.n };
}

/** blankLines：连续 3 个以上空行（含只有空白的行）压成 2 个空行。 */
export function blankLines(text) {
  const c = makeCounter(text);
  // 只有空白的行先归一成真正的空行，否则「空行 + 空格行 + 空行」会漏掉。
  c.cur = c.cur
    .split('\n')
    .map((l) => (/^[ \t]*$/.test(l) ? '' : l))
    .join('\n');
  subCount(c, RE_BLANK_RUN, '\n\n');
  return { text: c.cur, count: c.n };
}

/** spaceBeforePunct：删掉全角标点（及半角引号）左侧多打的空格。 */
export function spaceBeforePunct(text) {
  const c = makeCounter(text);
  subCount(c, RE_SPACE_BEFORE_PUNCT, '');
  return { text: c.cur, count: c.n };
}

/**
 * halfToFull：中文语境里的半角标点转全角。
 *
 * 守门条件（「不误伤」的全部秘密）：
 *  - `, . ? ! : ;`：左侧必须是中文语境（汉字或全角标点），且右侧**不能**是数字或拉丁字母。
 *    → `3.14` / `2024.10.03` / `v1.2.3`（右侧数字）不动；
 *      `example.com` / `hello, world`（左侧拉丁字母）不动；
 *      `https://a.b/c?q=1` 不动；
 *      `中文.NET`（右侧拉丁字母）不动；
 *      而 `她问"谁"?` 的 `?` 右侧是行尾（不是数字/字母）→ 转成 `？`。
 *  - `(` `)`：两侧任一侧是中文语境就转，这样 `(中文)` 与 `（ABC）` 都能收敛，`(3.14)` 不受影响。
 */
export function halfToFull(text) {
  return perChar(text, (ch, i, chars) => {
    // 紧邻判定必须**跳过空格**：`他说 ,好` / `她说 "好"` 里标点左边是空格，
    // 若直接看 chars[i-1] 就会得到「左邻是空格、不是中文」，整条规则失效（单测实测抓到）。
    let l = i - 1;
    while (l >= 0 && isSpace(chars[l])) l--;
    let r = i + 1;
    while (r < chars.length && isSpace(chars[r])) r++;
    const left = chars[l];
    const right = chars[r];

    if (ch === '(' || ch === ')') {
      // 括号看紧邻字符：`（` 左邻中文、`）` 右邻中文，所以用「或」。
      return isCjkLike(left) || isCjkLike(right) ? HALF_TO_FULL_PUNCT[ch] : ch;
    }
    if (!Object.prototype.hasOwnProperty.call(HALF_TO_FULL_PUNCT, ch)) return ch;
    // 点号连续段（`..`、`.。`、`...`）整体交给 ellipsis，本规则一个都不碰。
    // 为什么：`等.. 停` 里只转首点会得到 `。.`，既不是省略号也不是句号，再跑一遍不再变化 —— 破坏幂等。
    // 阈值 ≥2 精确覆盖省略号（ellipsis 早于本规则执行，真省略号到不了这里；到这里的说明本身不是省略号，只能不动）。
    if (ch === '.' && (chars[i - 1] === '.' || chars[i + 1] === '.')) return ch;
    // `3.14` / `example.com` / `v1.2.3`：右侧是数字或拉丁字母 → 是小数点或域名点，绝不转。
    return isCjkLike(left) && !isAsciiAlnum(right) ? HALF_TO_FULL_PUNCT[ch] : ch;
  });
}

/**
 * quoteStyle：英文直引号 → 中文弯引号。
 *
 * 判定分两层（这是 Lead 实测出缺陷后重写的地方）：
 *  ① **是否属于中文语境**：引号左右紧邻（跳过空格）至少一侧是汉字/全角标点。
 *     这样 `x = "abc";` 这种纯英文代码里的引号不会被改成弯引号。
 *  ② **开还是闭**：按出现次序**交替**（第 1、3、5…次是开引号 `“`，第 2、4、6…次是闭引号 `”`），
 *     状态的切换点在「换行 + 右侧是中文」处复位 —— 这样 `他说"你好"。她问"谁"？`
 *     这种一行多组引号能正确配对。绝不能用「右邻是不是字母」来猜，
 *     因为 `"你好` 的右邻是汉字，那样会全部判成右引号（原实现的老 bug）。
 *  ③ 单引号额外加拉丁撇号守卫：`'` 两侧都是拉丁字母 → 是撇号（don't / it's / rock 'n' roll），不碰也不参与配对计数。
 *  ④ 反引号 ` 完全不处理（更可能是代码语法而不是排版问题）。
 */
export function quoteStyle(text) {
  const chars = Array.from(String(text));
  let out = '';
  let n = 0;
  let openDouble = false;
  let openSingle = false;

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '\n') {
      openDouble = false;
      openSingle = false;
      out += ch;
      continue;
    }
    if (ch !== '"' && ch !== "'") {
      out += ch;
      continue;
    }

    const prev = chars[i - 1];
    const next = chars[i + 1];
    // 撇号守卫：两侧都是拉丁字母的直单引号是英文撇号，原样保留。
    if (ch === "'" && isLatin(prev) && isLatin(next)) {
      out += ch;
      continue;
    }

    // 跳过紧邻空格向两侧看，判断是否处于中文语境（`他说 "好"` 这种空格写法也要认）。
    let l = i - 1;
    while (l >= 0 && isSpace(chars[l])) l--;
    let r = i + 1;
    while (r < chars.length && isSpace(chars[r])) r++;
    const cjkContext = isCjkLike(chars[l]) || isCjkLike(chars[r]);
    if (!cjkContext) {
      out += ch; // 纯英文/代码里的引号不动
      continue;
    }

    if (ch === '"') {
      out += openDouble ? '”' : '“';
      openDouble = !openDouble;
    } else {
      out += openSingle ? '’' : '‘';
      openSingle = !openSingle;
    }
    n++;
  }
  return { text: out, count: n };
}

/**
 * ellipsis：省略号统一成 `……`（两个 U+2026，中文排版标准写法）。
 * 一整段「省略号字符」（`...`、`。。。`、`。..`、`…`、`…。。。`）都收敛成**一个** `……`。
 * 判定交给 isEllipsisRun：段长 ≥3 或段里含 `…` 才算省略号，
 * 于是 `e.g.`、`等..`、`1..2` 这类非省略号写法原样保留。
 */
export function ellipsis(text) {
  const src = String(text);
  RE_ELLIPSIS_RUN.lastIndex = 0;
  let out = '';
  let n = 0;
  let last = 0;
  let m;
  while ((m = RE_ELLIPSIS_RUN.exec(src)) !== null) {
    const rep = ellipsisReplacement(m[0], src, m.index);
    if (rep !== m[0]) n++; // 只数真正改掉的段：`等..` 这类命中但不改的不计入
    out += src.slice(last, m.index) + rep;
    last = m.index + m[0].length;
  }
  return { text: out + src.slice(last), count: n };
}

/**
 * dash：中文语境的连接号统一成 `——`（两个 U+2014）。
 *
 * 为什么只认「中文语境」：`--flag`、`a--b`、Markdown 分隔线是代码/英文语法，
 * 无脑替换会破坏正文。只有紧邻中文（允许夹一个空格）时，`--` 或单个 `—` 才是排版笔误。
 *
 * 本规则**只负责造出 `——`**，不负责清空格：右侧原有的空格保留（那是原作停顿），
 * 左侧若有空格，由紧随其后的 spaceBeforePunct 统一清掉（EXEC_ORDER 里 dash 排在它前面）。
 * 早期版本在这里自己补一个前导空格，结果每跑一遍都会多/少一个空格、永远不幂等（随机样例实测抓到）。
 */
export function dash(text) {
  const chars = Array.from(String(text));
  let out = '';
  let n = 0; // 边改边数：只有真正改成 —— 的位置才计入
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    const isDoubleAscii = ch === '-' && chars[i + 1] === '-';
    // 负向后顾的等价写法：已成对的 `——` 的**第二个** `—` 不能算「单个 —」，
    // 否则 `——` 会被再补成 `———`，直接破坏幂等（幂等测试实测抓到）。
    // 只取对的第一个位置处理，`——` 因而原样保留。
    const isSingleEm = ch === '—' && chars[i + 1] !== '—' && chars[i - 1] !== '—';
    if (!isDoubleAscii && !isSingleEm) {
      out += ch;
      i++;
      continue;
    }
    const len = isDoubleAscii ? 2 : 1;
    const prevRaw = chars[i - 1];
    const prev = isSpace(prevRaw) ? chars[i - 2] : prevRaw;
    const nextRaw = chars[i + len];
    const next = isSpace(nextRaw) ? chars[i + len + 1] : nextRaw;
    if (isCjkLike(prev) || isCjkLike(next)) {
      out += '——';
      n++;
    } else {
      out += isDoubleAscii ? '--' : '—';
    }
    i += len;
  }
  return { text: out, count: n };
}

/**
 * dupPunct：重复标点收敛。
 * `！！`→`！`、`？？`→`？`、`，，`→`，`、`。。`→`。`、`；；`、`：：`、`、、`。
 * 为什么保留 `？！`：中文里 `？！`/`！？` 是「疑问 + 惊叹」的组合语气，不是重复笔误，拆开反而改语义。
 * 与 halfToFull 的顺序：先转全角再收敛，否则 `!!` 会先生成 `！！` 留下漏网。
 */
export function dupPunct(text) {
  const c = makeCounter(text);
  subCount(c, RE_DUP_PUNCT, '$1');
  return { text: c.cur, count: c.n };
}

/** fullToHalfDigits：全角数字/字母 → 半角。 */
export function fullToHalfDigits(text) {
  return perChar(text, (ch) => FULL_TO_HALF_MAP.get(ch) || ch);
}

/**
 * quotePairs：成对性检查，只报告不改。
 *
 * 为什么坚决不「补」不「删」：补一个引号会让下一次运行又变，直接破坏幂等，
 * 而且正文里到底该在哪补，机器猜不准——这类判断必须交给人。
 */
export function quotePairs(text) {
  const findings = [];
  String(text)
    .split('\n')
    .forEach((line, idx) => {
      const hits = line.match(RE_QUOTE_PAIRS);
      if (hits && hits.length % 2 !== 0) {
        findings.push({ id: 'quotePairs', line: idx + 1, before: clip(line, 80), after: '请人工确认该行引号是否漏配' });
      }
    });
  return findings;
}

// ─────────────────────────────────────────────────────────────
// 六、规则表（顺序即建议执行顺序，Lead 的界面按此顺序展示）
// ─────────────────────────────────────────────────────────────

/**
 * 规则表：**数组顺序 = 界面展示顺序**，固定为任务规定的 11 条顺序。
 * 注意它和执行顺序（EXEC_ORDER）是两件事：展示要照顾人眼读起来顺，
 * 执行要照顾规则之间的依赖（见 EXEC_ORDER 注释），两者故意分开。
 */
export const TIDY_RULES = [
  { id: 'collapseSpaces', name: '合并多余空格', desc: '中文之间多打的空格、段落内连续空白压缩成一格', risk: 'safe' },
  { id: 'trailingSpace', name: '去行尾空格', desc: '每行末尾多打的空格与制表符', risk: 'safe' },
  { id: 'blankLines', name: '压缩空行', desc: '连续 3 个以上空行压成 2 个', risk: 'safe' },
  { id: 'halfToFull', name: '半角标点转全角', desc: '中文语境里误用的半角 , . ? ! : ; ( )', risk: 'careful' },
  { id: 'quoteStyle', name: '引号统一', desc: '英文直引号转为中文弯引号', risk: 'careful' },
  { id: 'ellipsis', name: '省略号统一', desc: '... 或 。。。 统一成 ……', risk: 'safe' },
  { id: 'dash', name: '连接号统一', desc: '中文语境里的 -- 与单个 — 统一成 ——', risk: 'safe' },
  { id: 'spaceBeforePunct', name: '去标点前空格', desc: '「你好 ，」这类标点左侧多余空格', risk: 'safe' },
  { id: 'fullToHalfDigits', name: '全角数字字母转半角', desc: '１２３ → 123、ＡＢＣ → ABC', risk: 'safe' },
  { id: 'dupPunct', name: '重复标点收敛', desc: '！！ → ！、？？ → ？、，， → ，（？！ 组合与 …… 保留）', risk: 'safe' },
  { id: 'quotePairs', name: '引号成对检查', desc: '只报告不改：列出引号不配对的行，请人工确认', risk: 'careful' },
];

/**
 * 每条规则的实现与「预览」逻辑。为什么集中在一张表里：界面要按 id 开关，表驱动最省心。
 * 注意：run 返回 {text, count}，count 必须由该规则自己数出来（自证要求 4）。
 */
const IMPL = {
  collapseSpaces: { run: collapseSpaces },
  trailingSpace: { run: trailingSpace },
  blankLines: { run: blankLines },
  spaceBeforePunct: { run: spaceBeforePunct },
  fullToHalfDigits: { run: fullToHalfDigits },
  ellipsis: { run: ellipsis },
  dash: { run: dash },
  halfToFull: { run: halfToFull },
  dupPunct: { run: dupPunct },
  quoteStyle: { run: quoteStyle },
  quotePairs: { run: null, reportOnly: true },
};

/**
 * 实际执行顺序（与展示顺序无关，展示顺序见 TIDY_RULES）。
 *
 * 排序的原则只有一条：**凡是会「新造出全角标点」的规则，必须排在 spaceBeforePunct 之前**；
 * 否则新造出来的标点左边的空格要等到下一遍才被清掉，直接破坏幂等（Lead 实测到的 `中文 ，标点`）。
 * 由此得到四条硬约束：
 *  - **ellipsis 最前**：`...` 必须先变成 `……`，否则 halfToFull 会把首点判成中文句号，留下 `。..` 残渣。
 *  - **halfToFull 早于 spaceBeforePunct**：`中文 ,标点` 先转成 `中文 ，标点`，
 *    紧接着 spaceBeforePunct 才能一次删掉标点前的空格（旧顺序里它俩顺序颠倒，空格被留了下来）。
 *  - **dupPunct 紧随 halfToFull**：`!!` → `！！` → `！`，半角重复标点一遍清干净；
 *    它也可能造出新的 `！`，所以同样要在 spaceBeforePunct 之前。
 *  - **dash 也要早于 spaceBeforePunct**：`他 --说` 变成 `他——说` 后，左边那个空格要同遍清掉，
 *    否则第一遍留、第二遍删，直接不幂等（随机样例实测抓到）。
 *  - **collapseSpaces 只做压缩**（见其注释），放在前面任意位置都幂等，这里紧跟 ellipsis，
 *    让 `他  ...  说` 先压成一格再接省略号，样本更好看。
 * quoteStyle 放在最后（除 quotePairs）：此时 `他说 "好"` 里的空格已被 spaceBeforePunct 清掉，
 * 引号的「看紧邻字符」判定更准；而且引号自己不是「标点前空格」的成因，不影响收敛。
 */
const EXEC_ORDER = [
  'ellipsis',
  'collapseSpaces',
  'halfToFull',
  'dupPunct',
  'dash',
  'spaceBeforePunct',
  'trailingSpace',
  'blankLines',
  'fullToHalfDigits',
  'quoteStyle',
  'quotePairs',
];

/** 规则元数据按 id 索引。 */
const RULE_BY_ID = new Map(TIDY_RULES.map((r) => [r.id, r]));

// ─────────────────────────────────────────────────────────────
// 七、展示用样本（只在有改动时生成，纯装饰，不影响文本与 count）
// ─────────────────────────────────────────────────────────────

const SAMPLES = {
  collapseSpaces(text, after) {
    return samplesFor(text, after, [firstSample(text, RE_MULTI_SPACE, () => ' ')]);
  },
  trailingSpace: (text, after) => samplesFor(text, after, [firstSample(text, RE_TRAILING_DETECT, () => '')]),
  blankLines: (text, after) => samplesFor(text, after, [firstSample(text, RE_BLANK_RUN, () => '\n\n')]),
  spaceBeforePunct: (text, after) => samplesFor(text, after, [firstSample(text, RE_SPACE_BEFORE_PUNCT, (m) => m.trim())]),
  fullToHalfDigits: (text, after) =>
    samplesFor(text, after, [
      firstSample(text, /[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]+/g, (m) => Array.from(m, (c) => FULL_TO_HALF_MAP.get(c) || c).join('')),
    ]),
  ellipsis: (text, after) =>
    samplesFor(text, after, [firstChangedSample(text, RE_ELLIPSIS_RUN, ellipsisReplacement)]),
  dash: (text, after) => samplesFor(text, after, [firstSample(text, RE_DASH_DETECT, () => '——')]),
  halfToFull(text, after) {
    const found = [];
    const re = /[,.?!:;()]/g;
    let m;
    const chars = Array.from(String(text));
    while ((m = re.exec(String(text))) && found.length < 3) {
      // 用同样的判定函数验证这个位置会不会被改，命中就取上下文窗口做样本。
      const i = m.index;
      const probe = halfToFull(chars[i - 1] + m[0] + (chars[i + 1] ?? '')).text;
      if (probe[1] === m[0]) continue;
      const s = Math.max(0, i - 8);
      const end = Math.min(String(text).length, i + 9);
      found.push({ before: clip(String(text).slice(s, end)), after: clip(halfToFull(String(text).slice(s, end)).text) });
    }
    return samplesFor(text, after, found);
  },
  dupPunct: (text, after) => samplesFor(text, after, [firstSample(text, RE_DUP_PUNCT, (m) => m[0])]),
  quoteStyle: (text, after) => samplesFor(text, after, [firstSample(text, RE_ANY_QUOTE, (m) => (m === '"' ? '“”' : '‘’'))]),
  quotePairs: () => [],
};

// ─────────────────────────────────────────────────────────────
// 八、对外接口
// ─────────────────────────────────────────────────────────────

/** 归一化 opts.enabled：未提供 → 全开；提供了 → 缺省项视为「开」。 */
function enabledMap(opts) {
  const enabled = (opts && opts.enabled) || null;
  return new Map(TIDY_RULES.map((r) => [r.id, enabled ? enabled[r.id] !== false : true]));
}

/**
 * tidyText(text, opts) —— 体检 + 清理。
 * @param {string} text 正文
 * @param {{enabled?: Record<string, boolean>}} [opts] enabled 是 {规则id: 布尔}，缺省全开；显式 false 关闭
 * @returns {{text:string, changes:Array, changedChars:number, before:Array, after:Array}}
 */
export function tidyText(text, opts = {}) {
  const input = typeof text === 'string' ? text : String(text == null ? '' : text); // 纯函数：不改入参
  const enabled = enabledMap(opts);

  let cur = input;
  const changes = [];
  const before = [];
  const after = [];

  for (const id of EXEC_ORDER) {
    const rule = RULE_BY_ID.get(id);
    const impl = IMPL[id];
    if (enabled.get(id) !== true) continue; // 被关掉的规则不计入 changes

    if (impl.reportOnly) {
      // 只报告：把「引号不配对」的行放进 before 提示里，文本与 count 都零变化。
      const findings = quotePairs(cur);
      for (const f of findings) before.push({ id: f.id, line: f.line, before: f.before, after: f.after });
      // count 恒 0 是规格要求，但它和「一处没发现」在数据上无法区分。
      // 故另给 found（实际发现的行数）与 samples（行号 + 该行预览），界面照它显示「发现 N 行待确认 / 没发现问题」。
      changes.push({
        id, name: rule.name, count: 0, reportOnly: true, found: findings.length,
        samples: findings.map((f) => ({ before: `第 ${f.line} 行：${f.before}`, after: f.after })),
      });
      continue;
    }

    const ruleBefore = cur;
    const { text: next, count } = impl.run(cur);
    if (next !== ruleBefore) cur = next;
    changes.push({
      id,
      name: rule.name,
      count, // 本规则自己数出来的实际替换处数
      samples: count > 0 && SAMPLES[id] ? SAMPLES[id](ruleBefore, cur) : [],
    });
  }

  return {
    text: cur,
    changes,
    changedChars: input.length - cur.length,
    before,
    after,
  };
}

/**
 * tidyReport(text, opts) —— 生成纯文本体检报告（给界面展示/复制）。
 * 每条规则一行「✓/– 名称：改了 N 处」+ 总分，外加 risk:'careful' 的人工复核提示。
 */
export function tidyReport(text, opts = {}) {
  const res = tidyText(text, opts);
  const enabled = enabledMap(opts);

  const lines = ['【文字体检报告】', ''];
  let total = 0;
  const carefulHits = [];

  for (const r of TIDY_RULES) {
    if (enabled.get(r.id) !== true) {
      lines.push(`– ${r.name}：（已关闭）`);
      continue;
    }
    const c = res.changes.find((x) => x.id === r.id) || { count: 0, samples: [] };
    if (r.id === 'quotePairs') {
      const n = res.before.length;
      lines.push(`? ${r.name}：${n ? `发现 ${n} 行引号可能不配对（未改动，请人工确认）` : '未发现不配对的行（未改动）'}`);
      if (n) {
        carefulHits.push({
          rule: r,
          count: n,
          samples: res.before.map((b) => ({ before: `第${b.line}行：${b.before}`, after: b.after })),
        });
      }
      continue;
    }
    lines.push(`${c.count > 0 ? '✓' : '–'} ${r.name}：改了 ${c.count} 处`);
    total += c.count;
    if (c.count > 0 && r.risk === 'careful') carefulHits.push({ rule: r, count: c.count, samples: c.samples });
  }

  lines.push('', `本次共修正 ${total} 处（另有 ${res.before.length} 行引号需人工确认）。`, '');

  if (carefulHits.length) {
    lines.push('【人工再看一眼】', '下面这些规则改动风险较高，建议逐条确认：');
    for (const h of carefulHits) {
      lines.push(`· ${h.rule.name}（${h.count} 处）：${h.rule.desc}`);
      for (const s of h.samples.slice(0, 3)) lines.push(`    ${s.before}  →  ${s.after}`);
    }
  } else {
    lines.push('【人工再看一眼】', '本次没有高风险改动，通读一遍确认即可。');
  }

  return lines.join('\n');
}

export default { TIDY_RULES, tidyText, tidyReport };
