// chunk.mjs —— 把整本小说切成「一次能塞进 GUI 输入框 / 一次能喂给模型」的小块。
//
// 为什么需要它：一本 10 万字的稿子 ≈ 约 87000 tokens（中文按 1 token ≈ 1.15 字符估），
// 既塞不进一次对话，也没必要——那是纯烧钱。正确做法是按章（或按字数）切开，一块一块发。
//
// 用法：
//   node tools/chunk.mjs <文件>                        # 按「第N章」自动切章，写到 out/chunks/
//   node tools/chunk.mjs <文件> --max 8000             # 按字数切（不按章节标题）
//   node tools/chunk.mjs <文件> --max 8000 --by chapter# 优先按章，超长章再按字数二次切
//   node tools/chunk.mjs <文件> --dry-run              # 只看会切成几块、每块多少字，不写文件
//   node tools/chunk.mjs <文件> --out D:\my-chunks     # 指定输出目录
//
// 输出：
//   <out>/0001-<标题>.txt ...   每块一个文件，UTF-8 无 BOM
//   <out>/index.md              块清单（文件名 / 字数 / 起止行），方便按顺序发
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { countWords } from '../lib/core/segment.mjs';

const TOKENS_PER_CHAR = 1.15; // 实测：中文 1 token ≈ 1.15 字符（含消息封装开销）

/** 在 base 文本里找到 needle 的起始偏移，找不到返回 -1。用于二次切片后还原行号。 */
function offsetIn(base, needle, from = 0) {
  const i = base.indexOf(needle, from);
  return i;
}

// 章节标题：中文「第N章/节/回/卷」+ 英文 Chapter N，行首、行长 ≤ 40 字
const CHAPTER_RE = /^[ \t　]*(第\s*[0-9零一二三四五六七八九十百千万两]+\s*[章节節回卷篇]|Chapter\s+\d+|CHAPTER\s+\d+)[^\n]{0,38}$/;

export function detectChapters(text) {
  const lines = text.split('\n');
  const marks = [];
  let pos = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (CHAPTER_RE.test(line)) marks.push({ line: i, offset: pos, title: line.trim() });
    pos += line.length + 1;
  }
  return marks;
}

/** 按空行/行边界把一段文本切到 <= max 字符，尽量不切碎句子。 */
export function splitBySize(text, max) {
  const out = [];
  let buf = '';
  const flush = () => {
    if (buf.trim()) out.push(buf.replace(/\n+$/, ''));
    buf = '';
  };
  for (const para of text.split(/\n/)) {
    // 单行本身就超长：按标点硬切
    if (para.length > max) {
      flush();
      let rest = para;
      while (rest.length > max) {
        // 在 max 附近往回找标点，找不到就硬切
        let cut = -1;
        for (let i = max; i > max * 0.6; i--) {
          if ('。！？…，；、,;'.includes(rest[i - 1])) { cut = i; break; }
        }
        if (cut < 0) cut = max;
        out.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      buf = rest;
      continue;
    }
    if (buf.length + para.length + 1 > max) flush();
    buf += (buf ? '\n' : '') + para;
  }
  flush();
  return out;
}

/** 主切分：返回 [{ title, text, startLine, endLine }] */
export function chunkText(text, { max = 8000, by = 'chapter', label = '全文' } = {}) {
  const src = text.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  const marks = by === 'size' ? [] : detectChapters(src);
  const totalLines = src.split('\n').length;
  const lineOfOffset = (off) => (off <= 0 ? 1 : src.slice(0, off).split('\n').length);
  let cursor = 0; // 在 src 里的扫描位置，用来给二次切片还原真实行号

  // 单块：没有章节标记，或整篇本来就不超限
  if (!marks.length) {
    const parts = splitBySize(src, max);
    const n = parts.length;
    return parts.map((t, i) => {
      const at = src.indexOf(t, cursor);
      const start = at >= 0 ? at : cursor;
      cursor = start + t.length;
      return {
        // 多块时用「全文 1/4」这种明确编号，单块直接叫「全文」
        title: n === 1 ? label : `${label} ${i + 1}/${n}`,
        text: t,
        startLine: lineOfOffset(start),
        endLine: lineOfOffset(start + t.length),
      };
    });
  }

  // 按章节边界先分组，直到累计超过 max 就收一块
  const bounds = marks.map((m, i) => ({
    title: m.title,
    start: m.offset,
    end: i + 1 < marks.length ? marks[i + 1].offset : src.length,
    startLine: m.line + 1,
    endLine: i + 1 < marks.length ? marks[i + 1].line : totalLines,
  }));

  const chunks = [];
  let cur = null;
  const pushCur = () => {
    if (!cur) return;
    const body = src.slice(cur.start, cur.end);
    // 超长章再按字数二次切，标题带 (1/3) 序号，避免「一块超限」
    if (body.length > max * 1.5) {
      const subs = splitBySize(body, max);
      let inner = 0; // body 内的累计偏移，用来算每块的真实行号
      subs.forEach((t, k) => {
        const at = body.indexOf(t, inner);
        const rel = at >= 0 ? at : inner;
        inner = rel + t.length;
        chunks.push({
          title: `${cur.title}（${k + 1}/${subs.length}）`,
          text: t,
          startLine: lineOfOffset(cur.start + rel),
          endLine: lineOfOffset(cur.start + rel + t.length),
        });
      });
    } else {
      chunks.push({ title: cur.title, text: body.replace(/\n+$/, ''), startLine: cur.startLine, endLine: cur.endLine });
    }
    cur = null;
  };

  for (const b of bounds) {
    if (!cur) { cur = { ...b }; continue; }
    const grew = b.end - cur.start;
    // 章节之间衔接：合并后不超 max 就并入同一块（小章节会攒在一起，避免碎成几百块）
    if (grew <= max) {
      cur.end = b.end;
      cur.endLine = totalLines === b.endLine && b.end === src.length ? b.endLine : b.endLine;
    } else {
      pushCur();
      cur = { ...b };
    }
  }
  pushCur();
  return chunks;
}

function pad(n, w = 4) { return String(n).padStart(w, '0'); }

// 布尔开关不收值，其余 --key 都吃掉下一个参数（否则 `--max 1500` 的值会被当成文件名）
const BOOL_FLAGS = new Set(['dry-run', 'help', 'h']);
function parseArgs(argv) {
  const flags = {};
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { files.push(a); continue; }
    const body = a.slice(2);
    const eq = body.indexOf('=');
    if (eq >= 0) { flags[body.slice(0, eq)] = body.slice(eq + 1); continue; }
    if (BOOL_FLAGS.has(body)) { flags[body] = true; continue; }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { flags[body] = next; i++; }
    else flags[body] = true;
  }
  return { flags, files };
}

function main() {
  const { flags, files } = parseArgs(process.argv.slice(2));
  const max = Number(flags.max ?? 8000) || 8000;
  const by = flags.by ?? 'chapter';
  const dry = !!flags['dry-run'];
  const outDir = String(flags.out ?? path.resolve(import.meta.dirname, '..', 'out', 'chunks'));

  if (flags.help || flags.h || !files.length) {
    console.log(`用法：node tools/chunk.mjs <文件...> [--max 8000] [--by chapter|size] [--out 目录] [--dry-run]

  --max N       每块最多多少字符（默认 8000 ≈ 6900 tokens）。GUI 粘贴建议 3000~8000。
  --by chapter  按「第N章/Chapter N」切（默认）；--by size 纯按字数切。
  --out 目录    输出目录，默认 dsnovel/out/chunks
  --dry-run     只打印会切成几块，不写文件
`);
    process.exit(files.length ? 0 : 2);
  }

  for (const f of files) {
    if (!fs.existsSync(f)) { console.error(`跳过（不存在）：${f}`); continue; }
    const raw = fs.readFileSync(f, 'utf8');
    const text = raw.replace(/^\uFEFF/, '');
    const chunks = chunkText(text, { max, by });
    const totalWords = countWords(text);
    const totalChars = text.length;
    console.log(`\n=== ${f}`);
    console.log(`  ${totalWords} 字 / ${totalChars} 字符 ≈ ${Math.round(totalChars / TOKENS_PER_CHAR)} tokens`);
    console.log(`  切成 ${chunks.length} 块（--max ${max}${by === 'size' ? '，按字数' : '，按章节'}）`);

    if (dry) {
      for (const [i, c] of chunks.entries()) {
        console.log(`    ${pad(i + 1)}  ${String(c.text.length).padStart(6)} 字符  行 ${c.startLine}-${c.endLine}  ${c.title}`);
      }
      console.log(`  [dry-run] 未写文件`);
      continue;
    }

    const base = path.basename(f, path.extname(f));
    const dir = chunks.length === 1 ? outDir : path.join(outDir, base);
    fs.mkdirSync(dir, { recursive: true });

    const index = ['| # | 文件 | 字符 | 行 | 标题 |', '|---|---|---|---|---|'];
    chunks.forEach((c, i) => {
      const safe = (c.title || `第${i + 1}块`).replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
      const name = `${pad(i + 1)}-${safe}.txt`;
      // 写 UTF-8 无 BOM：显式编码 buffer，避免被当成第一段正文
      fs.writeFileSync(path.join(dir, name), Buffer.from(c.text + '\n', 'utf8'));
      index.push(`| ${i + 1} | ${name} | ${c.text.length} | ${c.startLine}-${c.endLine} | ${c.title} |`);
      console.log(`    → ${name}  ${c.text.length} 字符`);
    });
    if (chunks.length > 1) {
      index.push('', `> 用 @ 依次引用这些文件，或把内容粘贴进对话。单块 ≈ ${Math.round(max / TOKENS_PER_CHAR)} tokens。`);
      fs.writeFileSync(path.join(dir, 'index.md'), index.join('\n') + '\n', 'utf8');
      console.log(`  index.md 已写入（块清单）`);
    }
    console.log(`  输出目录：${dir}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
