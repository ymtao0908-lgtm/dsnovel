#!/usr/bin/env node
/**
 * tools/make-shot.mjs —— 给 README 生成一张真实的界面截图。
 *
 * 为什么要有这个：README 里只有文字和徽章时，读的人不知道这东西长什么样。
 * 一张「85 分 + 满屏高亮」的图，比五百字说明更能让人决定要不要点进来。
 *
 * 做法：用 headless Edge/Chrome 直接打开 web/dsnovel-web.html（file:// 协议），
 * 靠页面自带的 ?demo=high 参数自动载入示例，按固定视口截图。
 * 截的是**真实运行结果**，不是手画示意图；页面改了下一次重跑就同步。
 *
 * 踩过的坑（写在代码里省得重踩）：
 *  ① 一开始用 spawnSync 起一个临时 http 服务再截图 —— 服务在父进程里，
 *    子进程退出时父进程还活着，spawnSync 一直不返回，卡到超时（rc=null）。
 *    改成 file:// 直接打开就没有这个问题，也不需要起服务。
 *  ② --force-device-scale-factor=2 在本机渲染很慢，容易撞上截图超时。
 *    用 1x + 足够的 --virtual-time-budget，图已经够清晰（1280x820）。
 *
 * 用法：node tools/make-shot.mjs [--out docs/screenshot.png]
 *                               [--width 1280] [--height 820]
 *                               [--demo high|clean]
 */

import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const arg = (name, def) => {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
};

const OUT = path.resolve(arg('out', path.join(ROOT, 'docs', 'screenshot.png')));
const W = Number(arg('width', 1280));
const H = Number(arg('height', 820));
const DEMO = arg('demo', 'high');

const CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

const browser = CANDIDATES.find((p) => existsSync(p));
if (!browser) {
  console.error('没找到 Edge/Chrome。装一个，或用别的工具手动截图到 ' + OUT);
  process.exit(1);
}

const html = path.join(ROOT, 'web', 'dsnovel-web.html');
if (!existsSync(html)) {
  console.error('缺少 web/dsnovel-web.html，先跑 node tools/build-web.mjs');
  process.exit(1);
}

// file:// + 查询参数 —— 页面里的 URLSearchParams 会读到 ?demo=
const url = pathToFileURL(html).href + '?demo=' + encodeURIComponent(DEMO);

const args = [
  '--headless=new',
  '--disable-gpu',
  '--hide-scrollbars',
  '--no-first-run',
  '--no-default-browser-check',
  `--window-size=${W},${H}`,
  '--virtual-time-budget=8000',
  `--screenshot=${OUT}`,
  url,
];

console.log('浏览器:', browser);
console.log('页面:', url);
console.log('尺寸:', `${W}x${H}`);

const r = spawnSync(browser, args, { stdio: 'ignore', timeout: 90000 });

if (!existsSync(OUT)) {
  console.error('截图没生成。退出码:', r.status, r.error ? '（' + r.error.message + '）' : '');
  process.exit(1);
}
const kb = (statSync(OUT).size / 1024).toFixed(0);
console.log(`已生成：${OUT}（${kb} KB）`);