#!/usr/bin/env node
// dsnovel/cli.mjs —— 小说去 AI 味 / 扩写 / 钩子 工具链命令行入口（零依赖）
//
// 用法：
//   node cli.mjs check  <file...> [--json] [--out report.md] [--min-score N]
//   node cli.mjs deslop <file...> [--out dir] [--provider deepseek] [--model m] [--budget N] [--max N]
//                                 [--dry-run] [--note "额外要求"] [--no-context] [--yes]
//   node cli.mjs expand <file...> [...同上] [--ratio 2]
//   node cli.mjs hook   <file...> [...同上]
//   node cli.mjs diff   <before> <after>
//   node cli.mjs providers [--key sk-xxx]
//   node cli.mjs cost   --in N --out N [--provider p] [--model m]
//
// 关键设计：只有被本地规则标出来的问题段落会送模型（默认 --max 40 段，--budget 控制总字数），
// 其余原文原样保留 —— 这是省 token 的核心。

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { analyze } from './lib/core/analyze.mjs';
import { judgeSemantic, semanticSuggestions } from './lib/core/semantic.mjs';
import { countWords, paragraphs, lineOf } from './lib/core/segment.mjs';
import { buildUnits, buildMessages, parsePatches, matchPatches, applyPatches, savings } from './lib/core/patch.mjs';
import {
  callLLM,
  resolveProvider,
  UsageMeter,
  estimateCost,
  PROVIDERS,
  PRICE_TABLE,
  LLMError,
} from './lib/providers.mjs';

// ------------------------------------------------------------------ 参数解析

function parseArgs(argv) {
  const flags = { _: [] };
  const takesValue = new Set([
    'out', 'provider', 'model', 'budget', 'max', 'note', 'base-url', 'key', 'temperature',
    'max-tokens', 'timeout', 'format', 'in', 'out-tokens', 'ratio', 'min-score', 'name',
    // 新增：多轮迭代。漏登记会导致 `--rounds 3` 里的 3 被当成文件名，
    // 报 `ENOENT ... open '...\3'`（实测踩过）。
    'rounds', 'target',
    // 注意：--deep / --json / --yes 这类是**布尔开关**，不能放进 takesValue，
    // 否则 `--deep file.txt` 会把 file.txt 当成它的值吃掉。
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (takesValue.has(key)) {
        flags[key] = argv[i + 1];
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      flags._.push(a);
    }
  }
  return flags;
}

const HELP = `dsnovel —— 中文小说「去 AI 味 / 扩写 / 钩子」本地工具链（零依赖）

用法：
  node cli.mjs check  <file...>                只做本地检测，不调用任何 API
  node cli.mjs deslop <file...>                去 AI 味（只重写问题段落）
  node cli.mjs expand <file...>                扩写（问题段落扩到 1.6~2.2 倍）
  node cli.mjs hook   <file...>                强化钩子（段落节奏与信息顺序）
  node cli.mjs diff   <before> <after>         对比两版文本
  node cli.mjs providers                       列出 provider / 默认模型 / 环境变量
  node cli.mjs cost --in N --out N             估算费用

通用参数：
  --out <path>        输出文件或目录（deslop 默认写到 <file>.fixed.txt）
  --provider <name>   deepseek | gemini | claude | openai（默认 deepseek，或 DSNOVEL_PROVIDER）
  --model <name>      覆盖模型名
  --base-url <url>    OpenAI 兼容端点地址
  --key <key>         API key（更推荐环境变量，如 DEEPSEEK_API_KEY）
  --budget <字数>     本次最多送多少字给模型（默认 6000）
  --max <段数>        本次最多改多少段（默认 40）
  --min-score <n>     只改单段分值 ≥ n 的段落（默认 1.5）
  --note "..."        附加给模型的额外要求
  --compact           强制用「整篇混排」模式（命中段落多时更省 token）
  --no-compact        强制用「单元编号」模式（模型更容易精确回填）
  --no-context        不附带全文背景（更省 token，但衔接可能变差）
  --dry-run           只打印将要发送的内容与预估 token，不真的调用 API
  --json              报告以 JSON 输出
  --yes               不询问，直接调用 API
  --deep              用模型再判一遍「规则做不准」的三项（说明文腔 / 注水 / 直说）
                      需要 API key；判不出来会自动跳过，不影响本地结果
  --rounds <n>        最多迭代几轮改写（默认 1；每轮基于上一轮成稿重算并重新选段）
  --target <n>        分数降到 n 以下就停止迭代（默认 25）

环境变量：DEEPSEEK_API_KEY / GEMINI_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY
          DSNOVEL_PROVIDER / DSNOVEL_MODEL / DSNOVEL_BASE_URL
凭证文件：~/.dsh/.credentials.yaml 里的 providers.<name>.apiKey 也会被读取。
`;

// ------------------------------------------------------------------ 小工具

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
};
const noColor = process.env.NO_COLOR || !process.stdout.isTTY;
const paint = (fn) => (s) => (noColor ? s : fn(s));

function readText(file) {
  const buf = fs.readFileSync(file);
  let s = buf.toString('utf8');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1); // 去 BOM
  return s;
}

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function levelTag(level) {
  const map = { heavy: paint(c.red)('重度AI味'), medium: paint(c.yellow)('中度'), light: paint(c.yellow)('轻度'), clean: paint(c.green)('干净') };
  return map[level] || level;
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;]*m/g, '');
}

// ------------------------------------------------------------------ check

async function cmdCheck(files, flags) {
  if (!files.length) {
    console.error('用法：node cli.mjs check <file...>');
    process.exit(2);
  }
  const rows = [];
  for (const f of files) {
    const text = readText(f);
    const r = analyze(text);
    rows.push({ file: f, ...r, _text: text });
  }

  /**
   * --deep：用模型再判一遍「规则做不准」的三项（说明文腔 / 注水 / 直说）。
   *
   * 刻意做成**可选且可失败**：
   *   · 没 key → 打一行提示就跳过，本地结果照常给；
   *   · 模型超时/回错格式 → 同样跳过，不污染检测；
   *   · 只有真的判出来了才追加到建议里。
   * 绝不让「语义层不可用」把整个 check 拖死 —— 这个工具的核心承诺是
   * 「不用 key 也能用」。
   */
  if (flags.deep) {
    for (const r of rows) {
      const res = await judgeSemantic(r._text, {
        provider: flags.provider,
        model: flags.model,
        baseUrl: flags['base-url'],
        apiKey: flags.key,
      });
      if (!res.available) {
        r.deepNote = res.reason === 'missing_api_key'
          ? '没有 API key，跳过语义判断（本地规则结果不受影响）'
          : `语义判断没成功（${res.reason}），已跳过`;
      } else {
        r.deep = res;
        r.deepSuggestions = semanticSuggestions(res);
      }
    }
  }
  for (const r of rows) delete r._text;
  if (flags.json) {
    const out = rows.map((r) => ({
      file: r.file,
      score: r.score,
      level: r.level,
      words: r.stats.words,
      chars: r.stats.chars,
      sentences: r.stats.sentences,
      sentenceCv: r.stats.sentenceCv,
      paraphraseCv: r.stats.paragraphCv,
      lexiconHits: r.counts.lexiconHits,
      structureHits: r.counts.structureHits,
      penalty: r.counts.penalty,
      topSpans: r.spans.slice(0, 12).map((s) => ({ text: s.text, reasons: s.reasons.map((x) => x.rule) })),
      suggestions: r.suggestions,
    }));
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  console.log(paint(c.bold)('dsnovel check —— AI 味检测报告\n'));
  console.log(
    'file'.padEnd(34) + 'score'.padStart(6) + '  level' + ' '.repeat(8) + 'words'.padStart(8) +
      'sent'.padStart(6) + 'cv'.padStart(7) + 'lex'.padStart(6) + 'struct'.padStart(8),
  );
  for (const r of rows.sort((a, b) => b.score - a.score)) {
    const lv = levelTag(r.level);
    const pad = Math.max(0, 12 - stripAnsi(lv).length);
    console.log(
      r.file.padEnd(34) +
        String(r.score).padStart(6) +
        '  ' + lv + ' '.repeat(pad) +
        String(r.stats.words).padStart(7) +
        String(r.stats.sentences).padStart(6) +
        String(r.stats.sentenceCv).padStart(7) +
        String(r.counts.lexiconHits).padStart(6) +
        String(r.counts.structureHits).padStart(8),
    );
  }
  for (const r of rows) {
    console.log(`\n${paint(c.bold)(r.file)}  score=${r.score} ${levelTag(r.level)}`);
    // 干净档（<20 分）不给「优先删改」这类指令性建议。
    // 实测问题：一篇 5 分的自然口语，却输出「优先删改」「结构问题：long_sentence」，
    // 新手会以为要动刀 —— 这恰恰是这个工具想避免的误伤。
    const clean = r.score < 20;
    if (clean) {
      console.log(paint(c.green)('  这篇已经很干净了，不需要改。'));
      if (r.suggestions.length) {
        console.log(paint(c.dim)('  仅当你还想再打磨时的可选方向：'));
        for (const s of r.suggestions) console.log('    · ' + s.replace('优先删改', '可留意'));
      }
    } else if (r.suggestions.length) {
      console.log(paint(c.dim)('诊断建议：'));
      for (const s of r.suggestions) console.log('  - ' + s);
    }
    // --deep 的结果单独一段显示，和「本地规则」明确分开 ——
    // 两者依据不同（规则是数出来的，语义是模型判的），混在一起会让人分不清哪个可信。
    if (r.deepNote) {
      console.log(paint(c.yellow)('语义判断：' + r.deepNote));
    } else if (r.deep && r.deepSuggestions && r.deepSuggestions.length) {
      console.log(paint(c.dim)('语义判断（模型看的，规则看不出来的那类）：'));
      for (const s2 of r.deepSuggestions) console.log('  * ' + s2);
      const sm = r.deep.summary;
      console.log(paint(c.dim)(
        `  （最高分：说明文腔 ${sm.exposition}/10 ｜ 注水 ${sm.filler}/10 ｜ 直说 ${sm.tell}/10；` +
        `模型 ${r.deep.model || '未知'}）`,
      ));
    } else if (r.deep && r.deep.available) {
      console.log(paint(c.green)('语义判断：这几项都没明显问题。'));
    }

    const top = r.spans.slice(0, 8);
    if (top.length) {
      console.log(paint(c.dim)('最该改的片段：'));
      for (const s of top) {
        const reasons = [...new Set(s.reasons.map((x) => cnRule(x.rule)))].join('、');
        // 带上片段长度：整句 139 字和单个词 2 字并列时，读者得能一眼分开量级
        const len = countWords(s.text);
        const shown = s.text.length > 30 ? s.text.slice(0, 30) + '…' : s.text;
        console.log(`  · [${reasons}]${paint(c.dim)(` (${len} 字)`)} ${JSON.stringify(shown)}`);
      }
    }
  }
}

// ------------------------------------------------------------------ 改写主编排

function selectUnits(units, flags) {
  const minScore = Number(flags['min-score'] ?? 1.5);
  const maxUnits = Number(flags.max ?? 40);
  const budget = Number(flags.budget ?? 6000);
  const pool = units.filter((u) => u.score >= minScore);
  // 先按分值从高到低挑，直到段数/字数上限，再按原文顺序排回去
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

async function cmdRewrite(mode, files, flags) {
  if (!files.length) {
    console.error(`用法：node cli.mjs ${mode} <file...>`);
    process.exit(2);
  }
  const providerCfg = {
    provider: flags.provider,
    model: flags.model,
    baseUrl: flags['base-url'],
    apiKey: flags.key,
  };
  const resolved = resolveProvider(providerCfg);
  const meter = new UsageMeter();
  const dryRun = !!flags['dry-run'];
  const results = [];

  for (const file of files) {
    const text = readText(file);
    const before = analyze(text);
    let units = buildUnits(text, { spans: before.spans });

    console.log(paint(c.bold)(`\n=== ${file}`));
    console.log(`  原文 ${fmtNum(before.stats.words)} 字（${before.stats.sentences} 句）｜AI 味 score=${before.score} ${levelTag(before.level)}`);

    /**
     * --deep：先让模型判一遍「规则看不出来」的段落，把判出问题的并入候选池。
     *
     * 这一步的价值在于**从诊断走到治疗**：
     * 规则只认词频和句式，像「注水段落」「作者直接下结论」这类段落，
     * 规则一分不给，于是 deslop 根本不会去改它们 —— 用户看到报告说「有注水」，
     * 但改写时那段被跳过了，等于诊断和治疗不接。
     *
     * 做法：把模型判出问题的段落**补进 units**（分数按其严重度给），
     * 这样后续 selectUnits / buildMessages / applyPatches 全都不用改，
     * 天然纳入候选 —— 不另开一条并行路径，避免两套逻辑慢慢分叉。
     */
    let deepInfo = null;
    if (flags.deep && !dryRun) {
      const judged = await judgeSemantic(text, providerCfg);
      if (!judged.available) {
        console.log(paint(c.yellow)('  语义判断：' + (judged.reason === 'missing_api_key'
          ? '没有 API key，跳过（只用规则选段）'
          : `没成功（${judged.reason}），只用规则选段`)));
      } else {
        deepInfo = judged;
        const byIdx = new Map();
        const paras = text.split(/\n\s*\n/).filter((x) => x.trim());
        for (const it of judged.items) {
          const para = paras[it.i];
          if (!para) continue;
          // 三项里取最高分；>=6 才算「模型认为有问题」
          const sev = Math.max(it.exposition || 0, it.filler || 0, it.tell || 0);
          if (sev < 6) continue;
          const at = text.indexOf(para);
          if (at < 0) continue;
          byIdx.set(it.i, { sev, why: it.why, at, para });
        }
        // 把模型判出问题的段落补成候选。
        //
        // 关键：已经存在的段落要**升级分数**，不是跳过。
        // 实测踩过的坑：纯设定文里规则给每段 1.0 分（几乎没命中），
        // 而 --min-score 默认 1.5，于是 selectUnits 一段都选不中，
        // deslop 什么也不改 —— 模型判了 8/10 也没用。
        // 所以：已有段落取「规则分」和「模型分」的较大值，并在理由里标注来源。
        let added = 0;
        let lifted = 0;
        for (const [, d] of byIdx) {
          const exists = units.find((u) => u.start === d.at);
          if (exists) {
            if (d.sev > exists.score) {
              exists.score = d.sev;
              exists.reasons = [
                ...(exists.reasons || []),
                { rule: 'semantic:' + (d.why || '模型判断'), weight: d.sev / 10, word: d.why || '模型判断' },
              ];
              exists.semanticLifted = true;
              lifted += 1;
            }
            continue;
          }
          const claim = { start: d.at, end: d.at + d.para.trim().length, text: d.para.trim() };
          const idx = paras.indexOf(d.para);
          units.push({
            id: idx,
            start: claim.start,
            end: claim.end,
            text: claim.text,
            line: lineOf(text, claim.start),
            hits: 1,
            // 用模型的严重度换算成 unit 分（6~10 → 6~10 分），
            // 保证它至少和规则命中的段落同等优先，但不至于压过重度命中
            score: d.sev,
            words: countWords(claim.text),
            reasons: [{ rule: 'semantic:' + (d.why || '模型判断'), weight: d.sev / 10, word: d.why || '模型判断' }],
            semanticOnly: true,
          });
          added += 1;
        }
        units = units.sort((a, b) => a.start - b.start);
        const parts2 = [];
        if (added) parts2.push(`补进 ${added} 段规则没发现的候选`);
        if (lifted) parts2.push(`把 ${lifted} 段规则低估的提到模型分`);
        console.log(paint(c.dim)(
          `  语义判断：模型看了 ${judged.items.length} 段` +
          (parts2.length ? '，' + parts2.join('、') : '，没有改动候选') +
          `（说明文腔 ${judged.summary.exposition}/10 ｜ 注水 ${judged.summary.filler}/10 ｜ 直说 ${judged.summary.tell}/10）`,
        ));
      }
    }

    const selected = selectUnits(units, flags);
    const sv = savings(text, units, selected);
    console.log(`  命中段落 ${units.length} 段，本次选改 ${selected.length} 段｜${sv.note}`);

    if (!selected.length) {
      console.log(paint(c.green)('  没有需要改的段落（可以调低 --min-score 或换更长的稿子）。'));
      continue;
    }

    // 命中面大时「整篇混排」反而更省：骨架+单元编号的固定开销会超过省下来的正文
    const modeOpts = {
      mode,
      withContext: flags['no-context'] ? false : true,
      extra: flags.note,
      selected,
    };
    let compact = !!flags.compact;
    let built = buildMessages(text, units, { ...modeOpts, compact: false });
    if (!flags['no-compact']) {
      const alt = buildMessages(text, units, { ...modeOpts, compact: true });
      const size = (m) => m.messages.reduce((a, x) => a + x.content.length, 0);
      if (flags.compact || size(alt) < size(built)) {
        built = alt;
        compact = true;
      }
    }
    const { messages, wordsSent } = built;
    const promptChars = messages.reduce((a, m) => a + m.content.length, 0);
    // 中文按「≈1 token / 1.15 字符」粗估：实测 mock 1878 字符 → 2247 tokens（含消息封装开销），
    // 用 1.6 会明显低估，导致预算判断偏乐观。
    const estIn = Math.ceil(promptChars / 1.15);
    const estOut = mode === 'expand' ? Math.ceil(wordsSent * 2.2 * 1.1) : Math.ceil(wordsSent * 1.2 * 1.1);
    // 「整篇原样丢给模型」的基线：只有全文（没有骨架、没有规则）的情况下要付的输入 token
    const baselineChars = text.length;
    const baselineIn = Math.ceil(baselineChars / 1.15);
    console.log(
      `  prompt ${fmtNum(promptChars)} 字符 ≈ 输入 ${fmtNum(estIn)} tokens，预估输出 ≤ ${fmtNum(estOut)} tokens`,
    );
    console.log(
      paint(c.dim)(
        `  对比「整篇原样丢给模型」基线 ${fmtNum(baselineIn)} tokens：${estIn <= baselineIn ? `省 ${(((baselineIn - estIn) / baselineIn) * 100).toFixed(1)}%` : `多 ${(((estIn - baselineIn) / baselineIn) * 100).toFixed(1)}%（短稿时系统提示占比高，属正常）`}`,
      ),
    );

    if (dryRun) {
      const dump = flags.out || path.join(path.dirname(file), path.basename(file, path.extname(file)) + `.${mode}.prompt.txt`);
      writeText(dump, messages.map((m) => `### ${m.role}\n${m.content}`).join('\n\n'));
      console.log(paint(c.dim)(`  [dry-run] prompt 已写入 ${dump}`));
      results.push({ file, score: before.score, units: units.length, selected: selected.length, dryRun: true });
      continue;
    }

    // ---- 迭代改写 ----
    // 默认 rounds=1（行为与之前完全一致）；给 --rounds 就多跑几轮，
    // 每轮基于上一轮成稿重新分析、重新选段 —— 模型一次常常改不干净，
    // 手动反复跑同一份原文又会被同样的段落反复命中。
    const rounds = Math.max(1, Number(flags.rounds) || 1);
    const target = Number(flags.target) || 25;
    let curText = text;
    let curScore = before.score;
    let totalApplied = 0;
    let totalRejected = 0;
    let lastParsed = { patches: [], error: null };
    let lastOut = '';
    let lastApplied = { applied: [], rejected: [], text: '' };
    let lastCompact = compact;
    let roundLog = [];

    for (let round = 1; round <= rounds; round += 1) {
      const curScoreAtRoundStart = analyze(curText).score;
      let roundText = curText;
      let roundUnits = units;
      let roundSelected = selected;
      let roundBuilt = built;
      let roundCompact = compact;

      if (round > 1) {
        // 后续轮：基于上一轮成稿重新分析、重新选段、重新组 prompt
        const re = analyze(curText);
        if (re.score < target) break;               // 已经达标，不用再花一次钱
        roundUnits = buildUnits(curText, { spans: re.spans });
        roundSelected = selectUnits(roundUnits, flags);
        if (!roundSelected.length) break;           // 没有可改的段落了
        roundBuilt = buildMessages(curText, roundUnits, { ...modeOpts, selected: roundSelected, compact: false });
        if (!flags['no-compact']) {
          const alt2 = buildMessages(curText, roundUnits, { ...modeOpts, selected: roundSelected, compact: true });
          const sz = (m) => m.messages.reduce((a, x) => a + x.content.length, 0);
          if (flags.compact || sz(alt2) < sz(roundBuilt)) {
            roundBuilt = alt2;
            roundCompact = true;
          }
        }
        roundText = curText;
        console.log(
          paint(c.dim)(`  [第 ${round} 轮] 当前 ${re.score} 分，选中 ${roundSelected.length} 段继续改`),
        );
      }

      let out;
      try {
        out = await callLLM(roundBuilt.messages, {
          ...providerCfg,
          json: false,
          temperature: flags.temperature !== undefined ? Number(flags.temperature) : undefined,
          maxTokens: flags['max-tokens'] !== undefined ? Number(flags['max-tokens']) : undefined,
          timeoutMs: flags.timeout !== undefined ? Number(flags.timeout) : undefined,
          usageMeter: meter,
        });
      } catch (err) {
        const msg = err instanceof LLMError ? `${err.code}: ${err.message}` : err.message;
        console.error(paint(c.red)(`  调用失败：${msg}`));
        if (err.code === 'missing_api_key') {
          console.error(paint(c.dim)(`  提示：设置环境变量 ${(PROVIDERS[resolved.name] || {}).envKeys?.join(' / ') || '对应 key'}，或用 --key 传入。`));
        }
        results.push({ file, error: msg });
        lastOut = null;
        break;
      }
      meter.add(out.usage || {});

      const parsed = parsePatches(out.content);
      let patches = parsed.patches;
      let unmatched = [];
      if (roundCompact || patches.some((p) => !Number.isFinite(p.i))) {
        // compact 模式模型回的是「改写后的段落文本」数组，按相似度对回原段落
        const texts = patches.map((p) => p.t);
        const m = matchPatches(roundSelected, texts);
        patches = m.patches;
        unmatched = m.unmatched;
      }
      const applied = applyPatches(roundText, roundSelected, patches, {
        minRatio: mode === 'expand' ? 1.2 : 0.5,
        maxRatio: mode === 'expand' ? 3.5 : 2.0,
      });

      curText = applied.text;
      const re = analyze(curText);
      const line =
        `  [第 ${round} 轮] 模式 ${roundCompact ? '整篇混排' : '单元编号'}｜` +
        `采纳 ${paint(c.green)(applied.applied.length)} 段，拒绝 ${paint(c.yellow)(applied.rejected.length)} 段` +
        (unmatched.length ? paint(c.yellow)(`，未对上 ${unmatched.length} 段`) : '') +
        (parsed.error ? paint(c.yellow)(`（解析告警：${parsed.error}）`) : '') +
        ` → ${re.score} 分`;
      console.log(rounds > 1 ? line : line.replace(`  [第 ${round} 轮] `, '  '));
      roundLog.push({ round: round, score: re.score, applied: applied.applied.length, rejected: applied.rejected.length });

      totalApplied += applied.applied.length;
      totalRejected += applied.rejected.length;
      lastParsed = parsed;
      lastOut = out;
      lastApplied = applied;
      lastCompact = roundCompact;
      curScore = re.score;

      if (lastOut === null) break;
      if (re.score < target) break;                  // 达标
      if (!applied.applied.length) break;            // 一轮下来一段都没落地，再跑也没意义
      // 分数没再下降 → 再跑也是白花钱。
      // 实测：mock 第 2、3 轮都「采纳 12 段」但分数停在 76，因为改动幅度太小、
      // 密度没变。这种时候应当停，而不是把 --rounds 跑满。
      if (round > 1 && re.score >= curScoreAtRoundStart) {
        console.log(paint(c.yellow)(`  第 ${round} 轮分数没有下降，停止迭代（继续跑只是白花钱）。`));
        break;
      }
      if (round === rounds) break;
    }

    if (!lastOut) continue;                          // 调用失败，已记录

    const outFile = resolveOutPath(flags.out, file, mode);
    writeText(outFile, curText);
    const after = { ...analyze(curText) };

    console.log(
      `  总分：${before.score} → ${paint(c.bold)(after.score)}` +
        (rounds > 1 ? paint(c.dim)(`（${rounds} 轮内）`) : '') +
        `｜字数 ${fmtNum(before.stats.words)} → ${fmtNum(after.stats.words)}`,
    );
    if (after.score < target) {
      console.log(paint(c.green)(`  已达到目标（<${target}）。`));
    } else if (rounds > 1) {
      console.log(paint(c.yellow)(`  未达标（目标 <${target}），可加 --rounds 再跑几轮。`));
    }
    console.log(`  成稿：${outFile}`);

    const reportFile = outFile.replace(/\.[^.]+$/, '') + '.report.md';
    writeText(
      reportFile,
      renderReport({ file, mode, before, after, applied: lastApplied, parsed: lastParsed, sv, out: lastOut, compact: lastCompact, unmatched: [], rounds: roundLog }),
    );

    results.push({
      file,
      outFile,
      reportFile,
      scoreBefore: before.score,
      scoreAfter: after.score,
      units: units.length,
      selected: selected.length,
      applied: totalApplied,
      rejected: totalRejected,
      wordsBefore: before.stats.words,
      wordsAfter: after.stats.words,
      usage: lastOut.usage,
      rounds: roundLog,
    });
  }

  console.log(paint(c.bold)('\n=== 本次账单 ==='));
  console.log('  ' + meter.format());
  if (flags.json) console.log('\n' + JSON.stringify({ results, usage: meter.toJSON() }, null, 2));
}

/**
 * 把内部规则名翻成中文，给终端输出用。
 *
 * 实测问题：新手看到 `[lexicon:adverbs] 最该改的片段` 完全不知道那是什么。
 * 只影响显示，不影响引擎返回的字符串（机器可读的地方保持原样）。
 */
const RULE_CN = {
  'lexicon:adverbs': '副词堆砌（缓缓/微微/轻轻）',
  'lexicon:body': '身体部位描写（眸子/眼底/嘴角勾起）',
  'lexicon:abstract': '抽象装腔词（仿佛/宛如/某种）',
  'lexicon:connective': '连接词（然而/于是/与此同时）',
  'lexicon:weather': '天气环境套话（夜色渐浓/晚风轻拂）',
  'lexicon:emotion': '情绪直给（心中涌起一阵…）',
  'lexicon:cliché': '陈词滥调',
  'lexicon:modern': '现代词误入（能量/维度/情绪价值）',
  'lexicon:extreme': '极端强化词（极度/刹那/铺天盖地）',
  repeated_opener: '段落开头重复',
  consecutive_structure: '同一句式连发（那是…那是…）',
  negation_then: '「不是…而是…」句式',
  parallel_triple: '排比三连',
  golden_ending: '段尾拔高',
  direct_emotion: '情绪直说',
  stiff_dialogue: '对白太完整',
  translationese: '翻译腔',
  long_sentence: '超长句',
  dash_flood: '破折号刷屏',
  ellipsis_flood: '省略号刷屏',
  word_repeat: '同一个词反复用',
};
function cnRule(rule) {
  return RULE_CN[rule] || rule;
}

function resolveOutPath(outFlag, file, mode) {
  const dir = path.dirname(file);
  const base = path.basename(file, path.extname(file));
  const defaultName = `${base}.${mode === 'deslop' ? 'fixed' : mode}.txt`;
  if (!outFlag) return path.join(dir, defaultName);

  const st = fs.existsSync(outFlag) ? fs.statSync(outFlag) : null;
  // 已存在的目录：把成稿按默认名放进去
  if (st && st.isDirectory()) return path.join(outFlag, defaultName);

  // 结尾带斜杠 = 明确指定目录（即使用户还没建）：自动建出来再放进去。
  // 这条是实测补的：原来 `--out some/new/dir` 会被当成文件名，
  // 结果成稿写到了「new/dir.txt」，用户以为输出目录里有文件，找不到。
  if (/[\\/]$/.test(outFlag)) {
    fs.mkdirSync(outFlag, { recursive: true });
    return path.join(outFlag, defaultName);
  }

  // 没有扩展名：当成目录。批量处理多个文件时这是最常用的写法，
  // 而「输出到一个没有后缀的文件」几乎没人会这么用。
  if (!path.extname(outFlag)) {
    fs.mkdirSync(outFlag, { recursive: true });
    return path.join(outFlag, defaultName);
  }

  // 有扩展名 = 明确的输出文件
  return outFlag;
}

function renderReport({ file, mode, before, after, applied, parsed, sv, out, compact, unmatched }) {
  const L = [];
  L.push(`# dsnovel 改写报告`);
  L.push('');
  L.push(`- 原文：\`${file}\``);
  L.push(`- 模式：${mode}${compact ? '（整篇混排）' : '（单元编号）'}`);
  L.push(`- 本地检测：score ${before.score}（${before.level}）→ ${after.score}（${after.level}）`);
  L.push(`- 字数：${before.stats.words} → ${after.stats.words}`);
  L.push(`- 省 token：${sv.note}`);
  L.push(`- 采纳 ${applied.applied.length} 段 / 拒绝 ${applied.rejected.length} 段${parsed.error ? `（解析告警：${parsed.error}）` : ''}`);
  if (unmatched && unmatched.length) L.push(`- 未对上原文的返回段：${unmatched.length} 段（相似度不足，已丢弃）`);
  if (out && out.usage) L.push(`- tokens：输入 ${out.usage.input ?? '-'} / 输出 ${out.usage.output ?? '-'}`);
  L.push('');
  if (before.suggestions.length) {
    L.push('## 本地诊断建议');
    for (const s of before.suggestions) L.push(`- ${s}`);
    L.push('');
  }
  L.push('## 逐段改动');
  for (const a of applied.applied) {
    L.push(`### 第 ${a.line} 行（长度比 ${a.ratio}）`);
    L.push('**原**：');
    L.push('');
    L.push(a.before);
    L.push('');
    L.push('**改**：');
    L.push('');
    L.push(a.after);
    L.push('');
  }
  if (applied.rejected.length) {
    L.push('## 未采纳');
    for (const r of applied.rejected) L.push(`- 单元 ${r.i ?? '-'}：${r.why}`);
    L.push('');
  }
  return L.join('\n');
}

// ------------------------------------------------------------------ diff

function cmdDiff(files) {
  const [a, b] = files;
  if (!a || !b) {
    console.error('用法：node cli.mjs diff <before> <after>');
    process.exit(2);
  }
  const ra = analyze(readText(a));
  const rb = analyze(readText(b));
  console.log(paint(c.bold)('dsnovel diff'));
  console.log(`  ${a}: score=${ra.score} ${levelTag(ra.level)} words=${ra.stats.words}`);
  console.log(`  ${b}: score=${rb.score} ${levelTag(rb.level)} words=${rb.stats.words}`);
  const d = ra.score - rb.score;
  console.log(`  AI 味 ${d > 0 ? paint(c.green)(`下降 ${d}`) : d < 0 ? paint(c.red)(`上升 ${-d}`) : '不变'}`);
  const fa = new Set(ra.spans.map((s) => s.text));
  const gone = [...fa].filter((t) => !rb.spans.some((s) => s.text === t));
  if (gone.length) {
    console.log(paint(c.dim)('  已消失的高危片段：'));
    for (const t of gone.slice(0, 10)) console.log('    - ' + JSON.stringify(t.slice(0, 30)));
  }
}

// ------------------------------------------------------------------ 其它

function cmdProviders(flags) {
  console.log(paint(c.bold)('provider'.padEnd(12) + '默认模型'.padEnd(26) + '环境变量'));
  for (const [name, def] of Object.entries(PROVIDERS)) {
    console.log(name.padEnd(12) + String(def.model || '-').padEnd(26) + (def.envKeys || []).join(' / '));
  }
  const r = resolveProvider({ apiKey: flags.key, provider: flags.provider });
  console.log('');
  console.log(`当前解析结果：provider=${r.name} model=${r.model} baseUrl=${r.baseUrl || '(缺)'} key=${r.key ? '已找到' : '未找到'}`);
  if (!r.key) {
    console.log(paint(c.dim)('未找到 key 时也可以先用 check / dry-run 跑通流程，不消耗任何 token。'));
  }
}

function cmdCost(flags) {
  const input = Number(flags.in || 0);
  const output = Number(flags['out-tokens'] || flags.out || 0);
  const r = resolveProvider({ provider: flags.provider, model: flags.model });
  const est = estimateCost({ input, output, provider: r.name, model: r.model });
  console.log(`provider=${r.name} model=${r.model}`);
  console.log(`输入 ${fmtNum(input)} tokens + 输出 ${fmtNum(output)} tokens`);
  console.log(est.known ? `估算 ${est.currency} ${est.cost.toFixed(4)}` : '该模型没有内置价目表，无法估算');
  // 说清楚是按模型名精确命中的，还是退回 provider 家族价估的（自己填 baseUrl 的中转端点常见）
  if (est.known && est.priceBy === 'provider') {
    console.log(paint(c.dim)(`注：模型名不在价目表里，金额是按「${est.priceKey}」家族的价估的，可能不准`));
  } else if (est.known) {
    console.log(paint(c.dim)(`单价来源：模型「${est.priceKey}」`));
  }
  if (!est.known) console.log(paint(c.dim)('内置价目表覆盖：' + Object.keys(PRICE_TABLE).slice(0, 12).join(', ') + ' ...'));
}

// ------------------------------------------------------------------ main

async function main() {
  const argv = process.argv.slice(2);
  const isHelpWord = (s) => s === 'help' || s === '-h' || s === '--help';
  let cmd = argv[0];
  let rest = argv.slice(1);
  // 允许 `dsnovel help`、`dsnovel --help`、`dsnovel <cmd> --help` 三种写法
  if (cmd !== undefined && isHelpWord(cmd)) {
    cmd = 'help';
    rest = [];
  }
  const flags = parseArgs(rest);
  const files = flags._;

  if (!cmd || cmd === 'help' || flags.help || flags.h) {
    console.log(HELP);
    return;
  }
  switch (cmd) {
    case 'check':
      return cmdCheck(files, flags);
    case 'deslop':
    case 'expand':
    case 'hook':
      return cmdRewrite(cmd, files, flags);
    case 'diff':
      return cmdDiff(files);
    case 'providers':
      return cmdProviders(flags);
    case 'cost':
      return cmdCost(flags);
    default:
      console.error(`未知命令：${cmd}\n`);
      console.log(HELP);
      process.exit(2);
  }
}

main().catch((err) => {
  // 只打消息，不打整条 stack（对最终用户没用，还会让人以为程序崩了）。
  // 要完整栈就设 DSNOVEL_DEBUG=1。
  if (process.env.DSNOVEL_DEBUG) {
    console.error(paint(c.red)(`dsnovel 执行失败：${err && err.stack ? err.stack : err}`));
  } else {
    console.error(paint(c.red)(`dsnovel 执行失败：${err && err.message ? err.message : err}`));
  }
  // 关键：不要用 process.exit(1)。
  // 实测在 Windows 上，若还有未关闭的活动句柄（比如 fetch 的 keep-alive socket），
  // process.exit 会撞 libuv 断言 `!(handle->flags & UV_HANDLE_CLOSING)`
  // → 退出码变成 3221226505 (0xC0000409)，用户看到的是「程序崩了」而不是「参数错了」。
  // 改成设置 exitCode 并让事件循环自然结束。
  process.exitCode = 1;
});
