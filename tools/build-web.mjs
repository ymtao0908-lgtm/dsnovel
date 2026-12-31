#!/usr/bin/env node
/**
 * tools/build-web.mjs —— 把打分子引擎打成一个自包含的单文件 HTML。
 *
 * 为什么要有这个：GitHub 上没人会为了「试一下」去 clone + 装 Node + 跑命令。
 * 一个双击就能开的 HTML，打开就能贴文字看分数，转化门槛 ≈ 0，而且能直接托管到
 * GitHub Pages。
 *
 * 做法：把 lib/core/{segment,rules}.mjs 和 lib/lexicon.data.mjs 原样读进来，
 * 去掉 import/export 关键字，塞进一个 IIFE。**不重写任何逻辑**——引擎只有一份，
 * 单文件版只是它的浏览器包装，所以两边永远不会算出不同的分。
 *
 * 用法：node tools/build-web.mjs [--out 路径]
 * 默认输出 web/dsnovel-web.html
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);

const OUT = (() => {
  const i = process.argv.indexOf('--out');
  if (i !== -1 && process.argv[i + 1]) return path.resolve(process.argv[i + 1]);
  return path.join(ROOT, 'web', 'dsnovel-web.html');
})();

/** 读源码并抹掉 ES module 的 import/export 外壳，保留全部实现。 */
function strip(src) {
  return src
    // 去掉相对 import（打进同一个 IIFE 里了，直接引用同作用域的符号）
    .replace(/^import\s+[^;]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    // export function / export const / export async function
    .replace(/^export\s+(async\s+)?function\s+/gm, '$1function ')
    .replace(/^export\s+const\s+/gm, 'const ')
    .replace(/^export\s+let\s+/gm, 'let ')
    .replace(/^export\s+class\s+/gm, 'class ')
    .replace(/^export\s+default\s+[^;]+;?\s*$/gm, '')
    .replace(/^export\s*\{[^}]*\};?\s*$/gm, '');
}

function read(rel) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) throw new Error('缺少源文件：' + rel);
  return fs.readFileSync(p, 'utf8');
}

const files = [
  ['lib/core/segment.mjs', 'S'],
  ['lib/lexicon.data.mjs', 'L'],
  ['lib/core/style.mjs', 'Y'], // rhythmPenalty：rules.mjs 依赖它，必须排在 rules 之前
  ['lib/core/rules.mjs', 'R'],
  ['lib/core/patch.mjs', 'P'], // buildUnits 在这里：网页版也要「命中段落」列表
];

let engine = '';
for (const [rel] of files) {
  // 每个模块包一层：同名符号（如 countWords）只在各自作用域里定义一次，
  // 但 rules.mjs 要用 segment.mjs 的东西，所以顺序拼接 + 共享作用域。
  engine += `\n/* ==================== ${rel} ==================== */\n`;
  engine += strip(read(rel));
}

// analyze 只是 rules 的再导出，单文件版里直接用规则层的 analyze。
/**
 * demo 文本从样例文件读，不在模板里手抄。
 *
 * 踩过的坑：DEMO_HIGH 原是手抄节选（351 字 / 3 段 / 65 分），而 test/samples
 * 里的样例是 1252 字 / 12 段 / 83 分 —— 分数差 18。README 写「85 分」，
 * 页面实际显示 65，三个数字互相对不上。
 * 改成直接读文件，页面显示的就是 README 说的那一份。
 */
function readDemo(name) {
  const fp = path.join(ROOT, 'test', 'samples', name);
  if (!fs.existsSync(fp)) return '';
  return fs.readFileSync(fp, 'utf8').replace(/\r\n/g, '\n').trim();
}

// JSON.stringify 会正确转义引号/反斜杠/换行，比自己拼字符串安全
const DEMO_HIGH_JS =
  'const DEMO_HIGH = ' + JSON.stringify(readDemo('slop-xuanhuan.txt') || '夜色渐浓。') + ';\n' +
  'const DEMO_CLEAN = ' + JSON.stringify(readDemo('CONTROL-natural-kouyu.txt') || '他走进来，坐下。') + ';';

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>dsnovel · 中文小说去 AI 味检测（网页版，无需安装）</title>
<meta name="description" content="贴一段中文小说，本地算 AI 味分数并高亮该改的地方。纯前端、零安装、不上传任何文字。" />
<style>
  :root{
    --bg:#ffffff; --bg2:#f6f8fa; --bg3:#eef1f4; --fg:#1f2328; --fg2:#57606a; --fg3:#8c959f;
    --line:#d8dee4; --line2:#d0d7de; --acc:#0969da; --ok:#1a7f37; --warn:#9a6700; --bad:#cf222e;
    --sel:rgba(9,105,218,.08); --shadow:0 12px 40px rgba(15,23,42,.12);
    --font:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
    --mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
  }
  html[data-theme="dark"]{
    --bg:#0d1117; --bg2:#161b22; --bg3:#21262d; --fg:#e6edf3; --fg2:#8b949e; --fg3:#6e7681;
    --line:#30363d; --line2:#3d444d; --acc:#58a6ff; --ok:#3fb950; --warn:#d29922; --bad:#f85149;
    --sel:rgba(88,166,255,.10); --shadow:0 12px 40px rgba(0,0,0,.5);
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--fg);font-family:var(--font);font-size:14px;line-height:1.6}
  header{display:flex;align-items:center;gap:12px;padding:12px 18px;border-bottom:1px solid var(--line);
    background:var(--bg2);position:sticky;top:0;z-index:10;flex-wrap:wrap}
  header h1{margin:0;font-size:15px;font-weight:650}
  header h1 small{color:var(--fg3);font-weight:400;font-size:12px;margin-left:6px}
  .grow{flex:1}
  .tag{font-size:11px;padding:2px 8px;border-radius:99px;border:1px solid var(--line2);color:var(--fg2)}
  button{font-family:inherit;font-size:13px;padding:6px 12px;border-radius:6px;border:1px solid var(--line2);
    background:var(--bg3);color:var(--fg);cursor:pointer}
  button:hover{border-color:var(--acc);color:var(--acc)}
  button.primary{background:var(--acc);border-color:var(--acc);color:#fff}
  button.primary:hover{opacity:.88;color:#fff}
  main{display:flex;min-height:calc(100vh - 52px)}
  #left{flex:1;min-width:0;display:flex;flex-direction:column;border-right:1px solid var(--line)}
  #bar{display:flex;gap:8px;align-items:center;padding:8px 12px;background:var(--bg2);
    border-bottom:1px solid var(--line);flex-wrap:wrap}
  #editor{position:relative;flex:1;min-height:420px;overflow:hidden}
  #hl,#ta{position:absolute;inset:0;margin:0;padding:16px 18px;font-family:var(--font);font-size:15px;
    line-height:1.9;white-space:pre-wrap;word-wrap:break-word;word-break:break-word;
    overflow-wrap:break-word;border:0;letter-spacing:0}
  #hl{color:var(--fg);overflow:auto;pointer-events:none;z-index:1}
  #ta{background:transparent;color:transparent;caret-color:var(--acc);resize:none;outline:none;
    z-index:2;overflow:auto}
  #ta::selection{background:rgba(9,105,218,.25)}
  #hl mark{background:transparent;border-radius:3px;padding:1px 0}
  #hl mark.high{background:rgba(248,81,73,.22);box-shadow:inset 0 -2px 0 rgba(248,81,73,.85)}
  #hl mark.mid{background:rgba(210,153,34,.22);box-shadow:inset 0 -2px 0 rgba(210,153,34,.85)}
  #hl mark.low{background:rgba(88,166,255,.16);box-shadow:inset 0 -2px 0 rgba(88,166,255,.75)}
  #hl mark.info{background:rgba(124,92,255,.14);box-shadow:inset 0 -2px 0 rgba(124,92,255,.6)}
  aside{width:380px;flex:0 0 380px;display:flex;flex-direction:column;background:var(--bg2);min-height:0}
  #score{padding:16px 18px;border-bottom:1px solid var(--line)}
  .big{display:flex;align-items:baseline;gap:10px}
  .big .n{font-family:var(--mono);font-size:38px;font-weight:700;line-height:1}
  .lv{font-size:12px;padding:2px 9px;border-radius:99px;border:1px solid}
  .lv.clean{color:var(--ok);border-color:var(--ok)} .lv.light{color:var(--acc);border-color:var(--acc)}
  .lv.medium{color:var(--warn);border-color:var(--warn)} .lv.heavy{color:var(--bad);border-color:var(--bad)}
  .track{height:7px;border-radius:99px;margin-top:12px;
    background:linear-gradient(90deg,var(--ok),var(--acc),var(--warn),var(--bad));position:relative;opacity:.32}
  .track i{position:absolute;top:-3px;width:3px;height:13px;background:var(--fg);border-radius:2px}
  /* 用 flex + wrap：窄屏时 5 个刻度放不下会溢出到屏幕外（实测 390px 视口下 "100" 被切掉）。
     min-width:0 + 允许换行是必需的。 */
  .ticks{display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 6px;font-size:10.5px;
    color:var(--fg3);margin-top:3px;font-family:var(--mono);min-width:0}
  .ticks span{white-space:nowrap}
  .hint{color:var(--fg3);font-size:12px}
  .warnhint{color:var(--warn);font-weight:600}
  .breaks{display:grid;grid-template-columns:1fr 1fr;gap:5px 10px;margin-top:12px;font-size:12px;color:var(--fg2)}
  .breaks div{display:flex;justify-content:space-between}
  .breaks b{font-family:var(--mono);color:var(--fg);font-weight:600}
  .panel{flex:1;overflow:auto;min-height:0}
  .sect{padding:12px 18px;border-bottom:1px solid var(--line)}
  .sect h3{margin:0 0 8px;font-size:12px;color:var(--fg3);font-weight:600;letter-spacing:.4px}
  .chips{display:flex;flex-wrap:wrap;gap:6px}
  .chip{font-size:12px;padding:2px 8px;border-radius:6px;background:var(--bg3);border:1px solid var(--line);
    color:var(--fg2);cursor:pointer}
  .chip:hover{border-color:var(--acc);color:var(--fg)}
  .chip b{color:var(--bad);font-family:var(--mono)}
  ul.sug{margin:0;padding-left:18px;color:var(--fg2);font-size:12.5px;line-height:1.7}
  .unit{display:flex;gap:8px;padding:6px 8px;border-radius:6px;font-size:12px;color:var(--fg2)}
  .unit:hover{background:var(--bg3)}
  .unit .sc{font-family:var(--mono);font-weight:700;color:var(--warn);min-width:26px}
  .unit{min-width:0}
  .unit .l2{display:block;color:var(--fg3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
    flex:1 1 auto;min-width:0;max-width:100%}
  #ta-note{padding:6px 12px;border-top:1px solid var(--line);background:var(--bg2);
    color:var(--fg3);font-size:12px;display:flex;gap:14px;flex-wrap:wrap}
  footer{padding:14px 18px;border-top:1px solid var(--line);color:var(--fg3);font-size:12px;
    text-align:center;line-height:1.8}
  footer a{color:var(--acc);text-decoration:none}
  .demo{display:flex;gap:6px;flex-wrap:wrap}
  dialog{border:1px solid var(--line2);border-radius:12px;background:var(--bg);color:var(--fg);
    padding:18px 20px;max-width:min(760px,92vw);box-shadow:var(--shadow)}
  dialog::backdrop{background:rgba(15,23,42,.42)}
  .dh{font-size:15px;font-weight:650}
  .psum{font-size:12px;color:var(--fg2);background:var(--bg3);border:1px solid var(--line);
    border-radius:6px;padding:8px 10px;margin-bottom:10px;line-height:1.7}
  #promptBox{width:100%;height:min(46vh,340px);font-family:var(--mono);font-size:12px;line-height:1.65;
    white-space:pre;overflow:auto;background:var(--bg2);border:1px solid var(--line2);
    border-radius:6px;padding:10px;color:var(--fg);resize:vertical}
  .dfoot{display:flex;gap:8px;justify-content:flex-end;margin-top:12px;align-items:center}
  .backfill{margin-top:16px;padding-top:14px;border-top:1px dashed var(--line2)}
  #backfillBox{width:100%;height:110px;font-family:var(--mono);font-size:12px;line-height:1.6;
    background:var(--bg2);border:1px solid var(--line2);border-radius:6px;padding:8px;color:var(--fg);
    resize:vertical}
  #backfillMsg.ok{color:var(--ok)} #backfillMsg.bad{color:var(--bad)}
  .legend{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:var(--fg3);white-space:nowrap}
  .legend i{width:14px;height:9px;border-radius:2px;display:inline-block}
  .lg-high{background:rgba(248,81,73,.25);box-shadow:inset 0 -2px 0 rgba(248,81,73,.9)}
  .lg-mid{background:rgba(210,153,34,.25);box-shadow:inset 0 -2px 0 rgba(210,153,34,.9)}
  .lg-low{background:rgba(88,166,255,.2);box-shadow:inset 0 -2px 0 rgba(88,166,255,.8)}
  @media (max-width:860px){
    main{flex-direction:column}
    /* 手机上打字时看不到分数是最大的体验问题：正文区很高，分数面板在下面，
       输入完要往下滚好几屏。把 aside 提到前面（order:-1），输入框仍在下方，
       用户一进来先看到空态分数，打完字分数就在同一屏上方更新。 */
    aside{width:auto;flex:0 0 auto;order:-1;border-bottom:1px solid var(--line);border-top:0}
    #left{order:0}
    #left{border-right:0}
    #editor{min-height:200px}
    header{gap:8px;padding:10px 12px}
    header h1{font-size:14px}
    /* 手机上顶栏按钮过多，把次要按钮缩成小号，避免乱换行 */
    header button{padding:5px 9px;font-size:12px}
    .demo button{padding:5px 9px;font-size:12px}
    #score{padding:12px 14px}
    .big .n{font-size:30px}
    .sect{padding:10px 14px}
    dialog{padding:14px;max-width:94vw}
    #promptBox{height:38vh}
  }
  @media (max-width:520px){
    /* 窄屏：刻度 5 个太挤，只留「0 干净 / 70 重度 / 100」三个关键点 */
    .ticks span:nth-child(2), .ticks span:nth-child(3){display:none}
    /* 建议列表右侧留出呼吸空间，否则文字顶到屏幕边缘（实测贴边） */
    .sect{padding:10px 12px}
    ul.sug{padding-right:4px}
    .sug li{margin-right:2px}
    /* 窄屏：顶栏两行内解决，示例按钮折行也不挤 */
    header h1 small{display:none}
    .demo{order:3;width:100%;justify-content:flex-start}
    #editor{min-height:160px}
    .legend{display:none} /* 图例在手机上省掉，颜色含义在说明里 */
  }
</style>
</head>
<body>
<header>
  <h1>dsnovel <small>中文小说去 AI 味</small></h1>
  <span class="tag" id="engine" title="所有计算都在你的浏览器里完成，文字不会上传到任何服务器">纯本地 · 不上传</span>
  <div class="grow"></div>
  <div class="demo">
    <button id="btnDemoHigh">试一段 AI 味重的</button>
    <button id="btnDemoClean">试一段自然的</button>
  </div>
  <button class="primary" id="btnPrompt" title="生成一段可直接粘进任意 AI 对话框的改写指令，不需要填 key">复制改写提示词</button>
  <button id="btnUndoBackfill" style="display:none" title="把正文还原到回填之前">↶ 撤销回填</button>
  <button id="btnTheme">🌙 夜间</button>
  <button id="btnCheck" title="手动检测一次（长文时自动检测会暂停）">检测</button>
  <button id="btnClear" title="清空正文">清空</button>
</header>

<main>
  <section id="left">
    <div id="bar">
      <span class="hint" id="barHint">把正文贴进来，分数和高亮实时出现</span>
      <span class="grow"></span>
      <span class="legend"><i class="lg-high"></i>高频 AI 味词</span>
      <span class="legend"><i class="lg-mid"></i>中等</span>
      <span class="legend"><i class="lg-low"></i>句式/结构</span>
    </div>
    <div id="editor">
      <div id="hl"></div>
      <textarea id="ta" spellcheck="false" placeholder="把小说正文贴到这里……

例如：
夜色渐浓，青云宗的山门被晚风轻拂，薄雾在石阶之间缓缓氤氲开来。少年立在断魂崖边，微微抬起眼眸，仿佛要把整片星河都收进眼底。"></textarea>
    </div>
    <div id="ta-note">
      <span id="statChars">0 字</span>
      <span id="statPara">0 段</span>
      <span id="statSpan">0 处命中</span>
    </div>
  </section>

  <aside>
    <div id="score">
      <div class="big">
        <span class="n" id="sNum" aria-live="polite" aria-label="AI 味分数">–</span>
        <span class="lv" id="sLv" style="display:none">–</span>
      </div>
      <div class="hint" style="margin-top:6px">AI 味分数：<b>0~100，越高越像 AI 写的</b>（0=干净，70+ 重度）</div>
      <div class="track" role="img" aria-label="分数条：左端干净，右端 AI 味重"><i id="sMark" style="left:0"></i></div>
      <div class="ticks"><span>0 干净</span><span>20</span><span>45</span><span>70 重度</span><span>100</span></div>
      <div class="breaks" id="sBreaks"></div>
    </div>
    <div class="panel">
      <div class="sect">
        <h3>高频 AI 味词</h3>
        <div class="chips" id="topWords"><span class="hint">先贴一段文字</span></div>
      </div>
      <div class="sect">
        <h3>命中段落 <span id="unitCount" style="color:var(--fg3);font-weight:400"></span></h3>
        <div id="units"><p class="hint">还没有结果。</p></div>
      </div>
      <div class="sect">
        <h3>改法建议</h3>
        <ul class="sug" id="sugs"><li class="hint">—</li></ul>
      </div>
    </div>
  </aside>
</main>

<dialog id="dlgPrompt">
  <div class="dh">改写提示词 <span class="hint" style="font-weight:400">免 Key · 复制后粘到任意 AI 对话框（DeepSeek / 豆包 / Claude / ChatGPT 都行）</span></div>
  <p class="hint" style="margin:6px 0 10px">
    它只把「AI 味最重的几段」连同前后一点上下文送出去，其余段落只给一个骨架 ——
    所以比把整章丢给模型省一大截，模型也没机会乱改你没让它动的部分。
  </p>
  <div class="psum" id="promptStat"></div>
  <textarea id="promptBox" spellcheck="false" readonly></textarea>
  <div class="dfoot">
    <button class="primary" id="btnCopyPrompt">复制到剪贴板</button>
    <button id="btnClosePrompt">关闭</button>
  </div>

  <div class="backfill">
    <div class="dh" style="font-size:13px;margin-bottom:6px">改好了？把模型的回复贴回来</div>
    <p class="hint" style="margin:0 0 8px">
      模型会回一段 JSON（形如 <code>[{"i":0,"t":"改好的第1段"}]</code>）。整段粘进下面，点「回填」，
      本地按段号写回原文，其余段落一个字都不动。长度离谱或段号对不上的会被自动拒收。
    </p>
    <textarea id="backfillBox" spellcheck="false"
      placeholder='把模型回的那段 JSON 整个粘进来，例如：[{"i":0,"t":"夜色压下来，..."},{"i":1,"t":"..."}]'></textarea>
    <div class="dfoot" style="margin-top:8px">
      <span id="backfillMsg" class="hint" style="margin-right:auto"></span>
      <button class="primary" id="btnBackfill">回填到正文</button>
    </div>
  </div>
</dialog>

<footer>
  这是 <a href="https://github.com/ymtao0908-lgtm/dsnovel" target="_blank" rel="noopener">dsnovel</a> 的<b>网页演示版</b>：同一个打分引擎，跑在你的浏览器里。<br />
  完整版还能「只把命中段落发给模型改写、其余原文一字不动」——那是省 token 的核心，需要 <code>node cli.mjs deslop</code>。<br />
  分数是相对指标，不是 AIGC 检测通过率。目标是<b>让读者读着不像 AI 写的</b>。
</footer>

<script>
/* ============================================================
   引擎：以下代码由 tools/build-web.mjs 从 lib/ 自动生成，请勿手改。
   改引擎请改 lib/core/*.mjs，然后跑 node tools/build-web.mjs
   ============================================================ */
(function(){
${engine}

/* ============================================================
   演示页交互（这一段是手写的，不属于引擎）
   ============================================================ */
const $ = (id) => document.getElementById(id);
const ta = $('ta'), hl = $('hl');

// 极简撤销栈：只记录「回填」造成的整体替换（演示页不做通用编辑器历史，那成本太高）。
// 回填前把旧正文压栈，按钮可一键还原——因为 ta.value 是被程序改的，浏览器原生 Ctrl+Z 不认。
const undoStack = [];

${DEMO_HIGH_JS}

function esc(s){
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// 建议里的英文术语对普通中文作者不友好，显示时译成中文。
// 只改「怎么显示」，引擎返回的字符串本身不动（CLI 用户可能反而想要原始规则名）。
const TERM_CN = {
  adverbs:'副词堆砌（缓缓/微微/轻轻）', body:'身体部位描写（眸子/眼底/嘴角勾起）',
  abstract:'抽象装腔词（仿佛/宛如/某种）', connective:'连接词（然而/于是/与此同时）',
  weather:'天气环境套话（夜色渐浓/晚风轻拂）', emotion:'情绪直给（心中涌起一阵…）',
  'cliché':'陈词滥调', cliche:'陈词滥调',
  repeated_opener:'段落开头重复', negation_then:'「不是…而是…」句式', parallel_triple:'排比三连',
  golden_ending:'段尾拔高', direct_emotion:'情绪直说', stiff_dialogue:'对白太完整',
  translationese:'翻译腔', long_sentence:'超长句', dash_flood:'破折号刷屏', ellipsis_flood:'省略号刷屏',
  consecutive_structure:'同一句式连发（那是…那是…／他做…他做…）',
  extreme:'极端强化词（极度/刹那/铺天盖地/令人窒息）',
};
const TERM_ORDER = Object.keys(TERM_CN).sort((a, b) => b.length - a.length);
function cnTerm(text){
  let out = String(text);
  // 长 key 先换（direct_emotion 必须早于 emotion），否则短词会把长词截断成
  // 「direct_情绪直给」这种半截结果。
  for (const en of TERM_ORDER){
    out = out.split('「' + en + '」').join('「' + TERM_CN[en] + '」')
             .split(en).join(TERM_CN[en]);
  }
  return out;
}

function paintMarks(text, spans){
  if (!spans || !spans.length){ hl.innerHTML = esc(text) + '\\n'; return; }
  const sorted = [...spans].sort((a,b)=>a.start-b.start);
  let out = '', pos = 0;
  for (const s of sorted){
    if (s.start < pos) continue;
    out += esc(text.slice(pos, s.start));
    const sv = Number(s.severity) || 0;
    const cls = sv >= 0.9 ? 'high' : sv >= 0.6 ? 'mid' : sv >= 0.35 ? 'low' : 'info';
    out += '<mark class="' + cls + '" title="' + esc(s.rule) + '">' + esc(text.slice(s.start, s.end)) + '</mark>';
    pos = s.end;
  }
  out += esc(text.slice(pos));
  hl.innerHTML = out + '\\n';
}

function renderEmpty(){
  $('sNum').textContent = '–'; $('sLv').style.display = 'none';
  $('sMark').style.left = '0%'; $('sBreaks').innerHTML = '';
  $('topWords').innerHTML = '<span class="hint">先贴一段文字</span>';
  $('units').innerHTML = '<p class="hint">还没有结果。</p>';
  $('sugs').innerHTML = '<li class="hint">—</li>';
  $('unitCount').textContent = '';
  $('statChars').textContent = '0 字'; $('statPara').textContent = '0 段';
  $('statSpan').textContent = '0 处命中';
}

function run(){
  const text = ta.value;
  const bh = $('barHint');
  if (bh) bh.style.display = text.trim() ? 'none' : '';
  if (!text.trim()){ paintMarks('', []); renderEmpty(); return; }

  let c, units, top;
  try {
    c = analyze(text);
    // 和服务端 runCheck() 同样的整理：analyze() 只给 spans/stats，
    // 「逐段视图」和「高频词」要在上面再算一层，否则右侧两个面板永远是空的。
    units = buildUnits(text, { spans: c.spans });
    // 一个 span 可能命中多个词（「缓缓氤氲」里含「缓缓」，合并后也可能塞多个 reason）。
    // 早期版本只看 reasons[0].word，导致「微微」出现 2 次却只计 1 次。现在按每个 span 里
    // 所有出现的词库词分别计一次，词频才跟原文对得上。
    // 「高频 AI 味词」只统计**真正的词条**。
    // 原来的写法是 r.word || sp.text：结构类规则（long_sentence / dash_flood…）
    // 没有 word 字段，于是整段正文被当成一个「词」塞进榜里 ——
    // 实测出现过「。那是少年不能认输的宿命。 ×2」这种条目，明显不对。
    // 现在只收 lexicon:* 类规则，且词条长度不超过 12 字（正常词库条目都远小于此）。
    const m = new Map();
    for (const sp of c.spans) {
      for (const r of (sp.reasons || [])) {
        const rule = String(r.rule || '');
        if (!rule.startsWith('lexicon:')) continue;      // 结构规则不是「词」
        const w = r.word;
        if (!w || w.length > 12) continue;               // 防脏数据：词条不该是一句话
        const cur = m.get(w);
        if (cur) cur.n++;
        else m.set(w, { word: w, n: 1, weight: r.weight || 0 });
      }
    }
    top = [...m.values()].sort((a, b) => b.n * b.weight - a.n * a.weight).slice(0, 12);
  }
  catch (err){ console.error(err); $('engine').textContent = '引擎异常'; return; }

  paintMarks(text, c.spans);

  $('sNum').textContent = c.score;
  const LV = {clean:'干净 · 很像人写的', light:'轻度', medium:'中度', heavy:'重度 AI 味'};
  const lv = $('sLv');
  lv.textContent = LV[c.level] || c.level;
  lv.className = 'lv ' + c.level;
  lv.style.display = '';
  $('sNum').style.color =
    ({clean:'var(--ok)', light:'var(--acc)', medium:'var(--warn)', heavy:'var(--bad)'})[c.level] || 'var(--fg)';
  $('sMark').style.left = Math.min(99, Math.max(0, c.score)) + '%';

  const st = c.stats || {};
  const br = (c.counts && c.counts.breaks) || {};
  $('sBreaks').innerHTML = [
    ['词库密度', (br.lexiconDensity ?? 0).toFixed(1), '每千字命中 AI 味词库的次数，越高越像 AI'],
    ['句式均匀', (br.uniformity ?? 0).toFixed(1), '段落/句长越整齐分越高（0~22），越整齐越像机器'],
    ['结构规则', (br.structureDensity ?? 0).toFixed(1), '排比、复读开头、段尾拔高等结构问题的密度'],
    ['字数', st.words ?? 0, '正文实字数（不含标点空格）'],
  ].map(([k,v,tip]) => '<div title="' + tip + '"><span>' + k + '</span><b>' + v + '</b></div>').join('');

  const words = (top || []).slice(0, 18);
  $('topWords').innerHTML = words.length
    ? words.map(w => '<span class="chip">' + esc(w.word) + ' <b>×' + w.n + '</b></span>').join('')
    : '<span class="hint">没有命中词库条目，结构问题见下方建议。</span>';

  $('unitCount').textContent = '（命中 ' + (units || []).length + ' 段）';
  $('units').innerHTML = (units && units.length)
    ? units.slice(0, 40).map(u => {
        const prev = u.text.length > 60 ? u.text.slice(0, 60) + '…' : u.text;
        // u.line 是「源文本行号」，不是段落序号：段落间有空行时行号会是 1/3/5，
        // 跟「共 3 段」自相矛盾。段落序号用 u.id（0 基的段落索引）+1。
        return '<div class="unit"><span class="sc">' + (+u.score).toFixed(1) + '</span>'
          + '<span class="l2">第 ' + (u.id + 1) + ' 段 · ' + u.words + ' 字 · ' + esc(prev) + '</span></div>';
      }).join('')
    : '<p class="hint">没有需要改的段落。</p>';

  $('sugs').innerHTML = (c.suggestions && c.suggestions.length)
    ? c.suggestions.map(s => '<li>' + esc(cnTerm(s)) + '</li>').join('')
    : '<li class="hint">—</li>';

  const paras = (text.match(/\\n\\s*\\n/) ? text.split(/\\n\\s*\\n/).length : 1);
  $('statChars').textContent = (st.words ?? 0) + ' 字';
  $('statPara').textContent = paras + ' 段';
  $('statSpan').textContent = (c.spans || []).length + ' 处命中';
}

let timer = null;
/**
 * 实时检测的调度。
 *
 * 分级策略（按字数）：
 *   ≤ 2 万字   220ms 防抖，实时算 —— 这是绝大多数单章/几章的规模
 *   ≤ 10 万字  800ms 防抖，仍然自动算，但只在停手后算
 *   > 10 万字  不自动算，等用户点「开始检测」——否则每次输入都要 400ms+，
 *              打字会明显卡顿（实测 51 万字一次 analyze 约 400ms，
 *              网页版还要额外渲染 8000+ 个高亮 span）
 *
 * 这是实测补的：原版只有一个 220ms 防抖，长文下输入会持续积压。
 */
const BIG_TEXT = 100000;   // 超过这个字数就不自动算
const MID_TEXT = 20000;

function schedule(){
  clearTimeout(timer);
  const n = ta.value.length;
  if (n > BIG_TEXT){
    showBigTextHint(n);
    return;                       // 不自动算，等用户手动点
  }
  timer = setTimeout(run, n > MID_TEXT ? 800 : 220);
}

function showBigTextHint(n){
  const el = $('barHint');
  if (!el) return;
  el.style.display = '';
  el.textContent = '正文 ' + (n / 10000).toFixed(1) + ' 万字，已暂停实时检测（太长会卡）。点「检测」手动算一次。';
  el.classList.add('warnhint');
}

ta.addEventListener('input', schedule);

// 键盘快捷键：Ctrl/Cmd+Enter 手动检测，Ctrl/Cmd+D 生成提示词。
// 长文用户（>10 万字已暂停自动检测）几乎全靠快捷键。
document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (!mod) return;
  if (e.key === 'Enter') { e.preventDefault(); run(); }
  else if (e.key.toLowerCase() === 'd') { e.preventDefault(); $('btnPrompt').click(); }
});
ta.addEventListener('scroll', () => { hl.scrollTop = ta.scrollTop; hl.scrollLeft = ta.scrollLeft; });

$('btnPrompt').addEventListener('click', () => {
  const text = ta.value;
  if (!text.trim()){ alert('先把一段正文贴进来。'); ta.focus(); return; }
  let c;
  try { c = analyze(text); } catch(e){ alert('检测失败：' + e.message); return; }

  const all = buildUnits(text, { spans: c.spans });
  const picked = all.filter(u => u.score >= 1)
                     .sort((a,b) => b.score - a.score)
                     .slice(0, 40);

  if (!picked.length){
    $('promptStat').textContent = '这篇的 AI 味已经很低（没有分值 ≥ 1 的段落），大概不需要改。';
    $('promptBox').value = '（没有需要改写的段落）';
    $('dlgPrompt').showModal();
    return;
  }

  let built;
  try {
    built = buildMessages(text, all, { mode: 'deslop', selected: picked, withContext: true });
  } catch(e){ alert('生成提示词失败：' + e.message); return; }

  const sys = built.messages.find(m => m.role === 'system');
  const usr = built.messages.find(m => m.role === 'user');
  const SEP = '【系统指令】' + '\\n';
  const MID = '\\n\\n' + '【正文】' + '\\n';
  const full = SEP + sys.content + MID + usr.content;

  const totalWords = (c.stats && c.stats.words) || 0;
  const sent = picked.reduce((a,u) => a + u.words, 0);
  const pct = totalWords ? (sent / totalWords * 100).toFixed(1) : '0';
  // 短稿（<800字）几乎整篇都要改，省不了 token —— 如实说明，别让「只送出 100%」看起来像 bug。
  const pctNum = Number(pct);
  const saveNote = (totalWords < 800)
    ? '（短稿省不了 token：总共才 ' + totalWords + ' 字，系统提示本身就占一大块。稿子越长省得越多。）'
    : (pctNum < 100 ? '，其余段落只给骨架，模型改不到' : '');
  $('promptStat').innerHTML =
    '选中 <b>' + picked.length + '</b> 段要改 · 这些段共 <b>' + sent + '</b> 字'
    + ' · 全文 ' + totalWords + ' 字，送出约 <b>' + pct + '%</b>' + saveNote + '。<br>'
    + '提示词约 ' + full.length + ' 字符。模型的回复按里面的 JSON 契约原样贴回去就能回填。';

  $('promptBox').value = full;
  // 记住这一刻的原文快照和段落表：回填时要用同一份，否则用户在正文里改了字，
  // 段号就对不上了。回填完成后会清零，避免拿旧快照改新正文。
  window.__dsnLast = { text: text, units: all, picked: picked.map(u => u.id) };
  $('backfillBox').value = '';
  $('backfillMsg').textContent = '';
  $('backfillMsg').className = 'hint';
  $('dlgPrompt').showModal();
});

$('btnCopyPrompt').addEventListener('click', async () => {
  const box = $('promptBox');
  try {
    await navigator.clipboard.writeText(box.value);
    $('btnCopyPrompt').textContent = '已复制 ✓';
    setTimeout(() => { $('btnCopyPrompt').textContent = '复制到剪贴板'; }, 1600);
  } catch(e){
    box.focus(); box.select();
    try { document.execCommand('copy'); $('btnCopyPrompt').textContent = '已复制 ✓'; }
    catch(_){ $('btnCopyPrompt').textContent = '请手动全选复制'; }
    setTimeout(() => { $('btnCopyPrompt').textContent = '复制到剪贴板'; }, 1600);
  }
});

$('btnBackfill').addEventListener('click', () => {
  const msg = $('backfillMsg');
  const setMsg = (t, cls) => { msg.textContent = t; msg.className = cls || 'hint'; };
  const snap = window.__dsnLast;
  if (!snap || !snap.units){ setMsg('先点上面的「复制改写提示词」生成一轮，再来回填。', 'bad'); return; }
  if (ta.value !== snap.text){
    setMsg('正文在生成提示词之后改过了，段号可能对不上。请重新生成提示词再回填。', 'bad'); return;
  }
  const raw = $('backfillBox').value;
  if (!raw.trim()){ setMsg('还没粘模型回复。', 'bad'); return; }

  const parsed = parsePatches(raw);
  if (parsed.error){
    setMsg('没解析出 JSON 数组：' + parsed.error + '。确认模型回的是 [{“i”:0,“t”:“…”}] 这种格式。', 'bad');
    return;
  }
  if (!parsed.patches.length){ setMsg('解析到了 JSON，但里面没有可用的 {i,t} 条目。', 'bad'); return; }

  const resolved = resolvePatches(snap.units, parsed.patches);
  if (!resolved.patches.length){
    setMsg('有 ' + parsed.patches.length + ' 条，但一条都对不上要改的段落（段号或相似度不够）。', 'bad');
    return;
  }

  const applied = applyPatches(snap.text, snap.units, resolved.patches);
  const okN = applied.applied.length;
  const rejN = applied.rejected.length;

  if (!okN){
    const reasons = {};
    for (const r of applied.rejected) (reasons[r.why] = (reasons[r.why] || 0) + 1);
    setMsg('一条都没落地：' + JSON.stringify(reasons) + '（长度比超出 0.5~3.0 或段号不认识会被拒）。', 'bad');
    return;
  }

  // 写回编辑器并重算。压一份旧的到撤销栈，供顶部「撤销回填」按钮还原。
  undoStack.push(ta.value);
  if (undoStack.length > 20) undoStack.shift();
  $('btnUndoBackfill').style.display = '';
  ta.value = applied.text;
  window.__dsnLast = null;      // 快照用掉了，清掉防误用
  run();
  const delta = '';
  setMsg('已回填 ' + okN + ' 段' + (rejN ? '，拒收 ' + rejN + ' 段（' + JSON.stringify(
    applied.rejected.reduce((a,r)=>{a[r.why]=(a[r.why]||0)+1;return a;},{})) + '）' : '') +
    '。正文分数已重算，不满意点顶部「↶ 撤销回填」。', 'ok');
  $('backfillBox').value = '';
  setTimeout(() => { $('dlgPrompt').close(); }, 1200);
});

$('btnUndoBackfill').addEventListener('click', () => {
  if (!undoStack.length) return;
  ta.value = undoStack.pop();
  if (!undoStack.length) $('btnUndoBackfill').style.display = 'none';
  run();
});

$('btnClosePrompt').addEventListener('click', () => $('dlgPrompt').close());

$('btnCheck').addEventListener('click', () => { run(); });

$('btnClear').addEventListener('click', () => { ta.value = ''; run(); ta.focus(); });
$('btnDemoHigh').addEventListener('click', () => { ta.value = DEMO_HIGH; run(); });
$('btnDemoClean').addEventListener('click', () => { ta.value = DEMO_CLEAN; run(); });

$('btnTheme').addEventListener('click', () => {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  document.documentElement.setAttribute('data-theme', dark ? 'light' : 'dark');
  try { localStorage.setItem('dsnovel-web-theme', dark ? 'light' : 'dark'); } catch(e){}
  $('btnTheme').textContent = dark ? '🌙 夜间' : '☀️ 白天';
});
try {
  if (localStorage.getItem('dsnovel-web-theme') === 'dark'){
    document.documentElement.setAttribute('data-theme','dark');
    $('btnTheme').textContent = '☀️ 白天';
  }
} catch(e){}

$('engine').textContent = '引擎就绪 · 纯本地';
renderEmpty();

// ?demo=high / ?demo=clean：打开就自动载入示例。
// 主要是给 tools/make-shot.mjs 用 —— headless 截图没法"先点一下再截"，
// 靠这个参数让页面自己把示例填好。对普通访问者无副作用（不带参数就不触发）。
try {
  const d = new URLSearchParams(location.search).get('demo');
  if (d === 'high'){ ta.value = DEMO_HIGH; run(); }
  else if (d === 'clean'){ ta.value = DEMO_CLEAN; run(); }
} catch(e){ /* 老浏览器不支持 URLSearchParams 就算了 */ }
})();
</script>
</body>
</html>
`;

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, html, 'utf8');

// GitHub Pages 从 /docs 目录发布，同一份 HTML 也写一份到 docs/index.html，
// 这样 https://<user>.github.io/dsnovel/ 打开就是它。两处必须字节一致。
const PAGES = path.join(ROOT, 'docs', 'index.html');
fs.mkdirSync(path.dirname(PAGES), { recursive: true });
fs.writeFileSync(PAGES, html, 'utf8');

const kb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
console.log('已生成：' + OUT);
console.log('已同步：' + PAGES + '（GitHub Pages 入口）');
console.log('体积：' + kb + ' KB（单文件，无外部依赖，可直接双击打开）');