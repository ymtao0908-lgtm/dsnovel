// 静态体检：找出「界面上调用了、但根本没定义」的函数。
// 起因：删掉一个重复的 btnRewrite handler 时，把 undo/redo 那一整块（含 pushHist）一起删了，
// 结果点「开始改写」才在运行时报 pushHist is not defined。这种错编译期不报，肉眼也容易漏。
// 用法：node lint-ui.mjs
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('./web/index.html', import.meta.url), 'utf8');
const i = html.indexOf('<script>'), j = html.lastIndexOf('</script>');
if (i < 0 || j < 0) { console.error('❌ 找不到内联 <script>'); process.exit(2); }
const js = html.slice(i + 8, j);

// 1) 收集定义：function 声明、const/let/var 赋值、class、以及解构出来的名字
const defined = new Set();
for (const m of js.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)/g)) defined.add(m[1]);
for (const m of js.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) defined.add(m[1]);
for (const m of js.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)/g)) defined.add(m[1]);
// const {a, b} = ... / const [a, b] = ...
for (const m of js.matchAll(/\b(?:const|let|var)\s*[\{\[]([^\}\]]*)[\}\]]\s*=/g)) {
  for (const name of m[1].split(',').map(s => s.split(':').pop().trim().replace(/=.*$/, '').trim())) {
    if (/^[A-Za-z_$][\w$]*$/.test(name)) defined.add(name);
  }
}
// 函数参数也算定义（回调里常见）
for (const m of js.matchAll(/function\s*[\w$]*\s*\(([^)]*)\)/g)) {
  for (const name of m[1].split(',').map(s => s.trim().split(/[=\s]/)[0])) {
    if (/^[A-Za-z_$][\w$]*$/.test(name)) defined.add(name);
  }
}
// 主要的高阶调用回调参数：把 (…) => / (…) { 里的简单标识符也收进来
for (const m of js.matchAll(/\(([^()]*)\)\s*(?:=>|\{)/g)) {
  for (const name of m[1].split(',').map(s => s.trim().split(/[=\s]/)[0])) {
    if (/^[A-Za-z_$][\w$]*$/.test(name)) defined.add(name);
  }
}

// 2) 收集「裸调用」：不在 . 后面、不是关键字、不是已知全局、且在作用域内被当函数用的标识符
const BUILTIN = new Set([
  'if','for','while','switch','catch','return','typeof','new','delete','void','in','of','do','else','try','finally',
  'function','class','const','let','var','async','await','yield','this','super','import','export','default',
  'JSON','Math','Object','Array','String','Number','Boolean','Date','Set','Map','RegExp','Error','Promise','Symbol','BigInt',
  'fetch','setTimeout','clearTimeout','setInterval','clearInterval','requestAnimationFrame','alert','confirm','prompt',
  'parseInt','parseFloat','isNaN','isFinite','encodeURIComponent','decodeURIComponent','structuredClone','queueMicrotask',
  'console','navigator','document','window','localStorage','sessionStorage','performance','URL','URLSearchParams','FormData','Blob','File','FileReader',
  'Intl','NaN','Infinity','undefined','null','true','false','arguments','eval','Function','Proxy','Reflect','WeakMap','WeakSet','AbortController',
  // 浏览器内置的构造器／事件类型：new Event(...) 之类会出现在代码里，别误报
  'Event','CustomEvent','KeyboardEvent','MouseEvent','InputEvent','DragEvent','DOMParser','TextEncoder','TextDecoder','Notification','Image','Audio','Option','WebSocket','IntersectionObserver','ResizeObserver','MutationObserver','XMLHttpRequest','Headers','Request','Response','FileList','DataTransfer','ClipboardItem',
  // CSS 函数：会出现在模板字符串里，别误报
  'rgba','rgb','hsl','hsla','url','calc','var','min','max','clamp','translate','translateX','translateY','scale','rotate','linear-gradient','radial-gradient','cubic-bezier',
]);
const locals = new Set(['$','esc']);
const called = new Map();   // name -> 首次出现的行号
const lines = js.split('\n');
const CALL_RE = /(?<![.\w$'"`])([A-Za-z_$][\w$]*)\s*\(/g;
lines.forEach((line, idx) => {
  // 跳过注释行
  const trimmed = line.trim();
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
  for (const m of line.matchAll(CALL_RE)) {
    const name = m[1];
    if (BUILTIN.has(name) || locals.has(name) || defined.has(name)) continue;
    if (!called.has(name)) called.set(name, idx + 1);
  }
});

if (called.size) {
  console.log('❌ 这些函数被调用了，但界面里没有定义：');
  for (const [name, line] of called) console.log(`   ${name}  （第 ${line} 行附近）`);
  console.log('\n补上定义，或删掉调用。注意：这类错误只在点按钮时才炸，编译期不报。');
  process.exit(1);
}
console.log(`✅ 界面静态体检通过：${defined.size} 个定义，未发现「调用但未定义」的函数。`);
