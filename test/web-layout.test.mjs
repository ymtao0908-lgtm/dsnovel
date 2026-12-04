/**
 * test/web-layout.test.mjs —— 网页版在窄屏下不能横向溢出。
 *
 * 为什么需要：工具常常是手机上打开的（作者在路上看一眼稿子）。
 *   一旦有横向滚动，内容就会「跑出屏幕」，用户以为页面坏了。
 *
 * 这条测试做的是**客观测量**，不是看截图：
 *   把页面塞进一个强制宽度的容器，逐个量每个元素的 getBoundingClientRect().right，
 *   超过容器宽度就算溢出。
 *
 * 之所以要这么小心，是因为踩过一次坑：headless Chrome 的 --window-size
 * 在 --headless=new 下不一定生效（实测设 390，window.innerWidth 却是 492），
 * 截出来的图会把 492 宽的内容裁成 390 —— 看起来像「内容被切」，
 * 其实是截图裁切，页面本身没有溢出。用 DOM 测量才靠得住。
 *
 * 依赖本机有 Edge/Chrome；没有就跳过（不 fail）。
 * 运行：node --test test/web-layout.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync, unlinkSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HTML = path.join(HERE, '..', 'web', 'dsnovel-web.html');

const CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

const browser = CANDIDATES.find((p) => existsSync(p));

/** 在指定宽度下测量溢出元素。返回 { body, overflowing } */
function measureAt(width) {
  const probe = `<style>body{width:${width}px!important;max-width:${width}px!important}</style>
<script>window.addEventListener("load",function(){setTimeout(function(){
  var rows=[];
  document.querySelectorAll('body *').forEach(function(el){
    var b=el.getBoundingClientRect();
    if(b.width>0 && b.right>${width}+1){
      rows.push((el.id||el.tagName+"."+String(el.className).slice(0,16))+" right="+Math.round(b.right));
    }
  });
  var d=document.createElement("pre");d.id="__p";
  d.textContent=JSON.stringify({body:Math.round(document.body.getBoundingClientRect().width),over:rows.slice(0,15)});
  document.body.appendChild(d);
},900);});</script>`;

  const tmp = path.join(HERE, '..', 'web', `_layout_${width}.html`);
  writeFileSync(tmp, readFileSync(HTML, 'utf8').replace('</body>', probe + '</body>'), 'utf8');
  try {
    const r = spawnSync(browser, [
      '--headless=new', '--disable-gpu', '--virtual-time-budget=7000', '--dump-dom',
      'file:///' + tmp.replace(/\\/g, '/'),
    ], { encoding: 'utf8', timeout: 90000 });
    const m = (r.stdout || '').match(/<pre id="__p">(.*?)<\/pre>/s);
    assert.ok(m, '没拿到测量结果（浏览器可能没跑起来）');
    return JSON.parse(m[1].replace(/&quot;/g, '"'));
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

for (const w of [375, 320]) {
  test(`${w}px 窄屏下没有元素横向溢出`, (t) => {
    if (!browser) return t.skip('本机没有 Edge/Chrome');
    const r = measureAt(w);
    assert.equal(r.body, w, `容器宽度应为 ${w}，实际 ${r.body}`);
    assert.deepEqual(r.over, [], `${w}px 下这些元素溢出了：\n` + r.over.join('\n'));
  });
}
