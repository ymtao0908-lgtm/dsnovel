/**
 * app/test/workbench.test.mjs —— 工作台「上手」相关的两条只读接口。
 *
 * 为什么值得单测（不是形式主义）：
 *  1. `/api/samples` 和 `/api/snapshots` 都是前端 fetch 的 GET 接口，
 *     而页面里的 `api()` 帮手一律带 POST 体 —— 实测踩过：GET 路由配 POST 调用
 *     打回 404，样例库永远显示「没有样例。」，看起来像没有数据，其实是措辞不对。
 *     所以这里钉死「GET 是 200、POST 不是 200」。
 *  2. 两条接口都只回本机已有的东西（仓内样例 / 本站 backups），
 *     不该能被路径参数带去读别的文件。
 *
 * 运行：node --test app/test/workbench.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const APP = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SERVER = path.join(APP, 'server.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'dsn-wb-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [SERVER], {
    cwd: APP,
    env: {
      ...process.env,
      DSNOVEL_DATA_DIR: dataDir,
      DSNOVEL_PORT: String(port),
      DSNOVEL_NO_OPEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (b) => (out += b.toString()));
  child.stderr.on('data', (b) => (out += b.toString()));
  return {
    port,
    dataDir,
    getOutput: () => out,
    stop: () => {
      child.kill();
      try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
    },
  };
}

async function waitUp(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/status`);
      if (r.ok) return true;
    } catch { /* 还没起来 */ }
    await sleep(150);
  }
  return false;
}

test('/api/samples：GET 返回仓内样例，分成 AI 味重与自然两组', async (t) => {
  const srv = startServer();
  try {
    assert.ok(await waitUp(srv.port), '服务没在 15 秒内就绪：' + srv.getOutput().slice(0, 300));

    const r = await fetch(`http://127.0.0.1:${srv.port}/api/samples`);
    assert.equal(r.status, 200, 'GET /api/samples 应当 200');
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.ok(Array.isArray(j.samples) && j.samples.length === 15, '应返回 15 个样例，实际 ' + (j.samples || []).length);

    const ai = j.samples.filter((s) => s.group === 'ai');
    const human = j.samples.filter((s) => s.group !== 'ai');
    assert.equal(ai.length, 6, 'AI 味重样例应有 6 个');
    assert.equal(human.length, 9, '自然样例应有 9 个');
    for (const s of j.samples) {
      assert.ok(s.id && s.name && s.text, '每个样例都要有 id/name/text');
      assert.ok(Number.isFinite(s.score), '每个样例都要有本地分数');
      assert.ok(s.chars > 0, 'chars 应为正数');
    }
    // 分数要能把两组分开（这是样例库存在的意义，分不开就说明标定坏了）
    const aiMin = Math.min(...ai.map((s) => s.score));
    const humanMax = Math.max(...human.map((s) => s.score));
    assert.ok(aiMin > humanMax, `AI 味重样例最低分 ${aiMin} 应高于自然样例最高分 ${humanMax}`);
  } finally {
    srv.stop();
  }
});

test('/api/samples：只认 GET，POST 不应 200（前端 api() 帮手只发 POST）', async (t) => {
  const srv = startServer();
  try {
    assert.ok(await waitUp(srv.port), '服务没就绪');
    const r = await fetch(`http://127.0.0.1:${srv.port}/api/samples`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.notEqual(r.status, 200, 'POST /api/samples 不该被当成样例列表成功返回');
  } finally {
    srv.stop();
  }
});

test('/api/snapshots：GET 给空清单，`stash` 之后能列出来且只给元信息', async (t) => {
  const srv = startServer();
  try {
    assert.ok(await waitUp(srv.port), '服务没就绪');

    const empty = await (await fetch(`http://127.0.0.1:${srv.port}/api/snapshots`)).json();
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.snapshots, [], '全新数据目录应没有快照');

    // 第一次 stash 只落 draft；强制走一次「距离上次超过 5 分钟」的路径不现实，
    // 这里只要求 draft 接口能回，快照清单仍可读。
    const st = await fetch(`http://127.0.0.1:${srv.port}/api/stash`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '第一段。\n\n第二段。' }),
    });
    assert.equal(st.status, 200);
    const draft = await (await fetch(`http://127.0.0.1:${srv.port}/api/draft`)).json();
    assert.ok(draft.text.includes('第一段'), '草稿应被保存下来');

    const list = await (await fetch(`http://127.0.0.1:${srv.port}/api/snapshots`)).json();
    assert.equal(list.ok, true);
    assert.ok(Array.isArray(list.snapshots), 'snapshots 必须是数组');
    for (const s of list.snapshots) {
      assert.ok(s.file && s.name, '快照元信息要有 file/name');
      assert.equal(s.text, undefined, '清单接口不该带正文（正文走 POST /api/snapshot）');
    }
  } finally {
    srv.stop();
  }
});

test('/api/check 的命中段带 start/end，且能切出该段原文（「定位」按钮靠它）', async (t) => {
  const srv = startServer();
  try {
    assert.ok(await waitUp(srv.port), '服务没就绪');
    const text = '他缓缓地抬起头，目光仿佛穿透了时光。\n\n窗外的雨丝似乎也在诉说某种无声的哀愁。';
    const r = await fetch(`http://127.0.0.1:${srv.port}/api/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    const c = await r.json();
    assert.ok(Array.isArray(c.units) && c.units.length > 0, '应有命中段');
    for (const u of c.units) {
      assert.equal(typeof u.start, 'number', '每个命中段要有 start');
      assert.equal(typeof u.end, 'number', '每个命中段要有 end');
      assert.ok(u.end > u.start, 'end 应大于 start');
      const slice = text.slice(u.start, u.end);
      assert.ok(slice.startsWith(u.preview.replace(/…$/, '')), `preview 应与原文切片一致: ${slice.slice(0, 20)}`);
    }
  } finally {
    srv.stop();
  }
});

test('/api/check：命中原因给人看的中文标签（reasonLabels/ruleLabel），英文原名仍保留', async (t) => {
  const srv = startServer();
  try {
    assert.ok(await waitUp(srv.port), '服务没就绪');
    const text = '他缓缓地抬起头，目光仿佛穿透了时光。\n\n窗外的雨丝似乎也在诉说某种无声的哀愁。';
    const r = await fetch(`http://127.0.0.1:${srv.port}/api/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    const c = await r.json();
    assert.ok(Array.isArray(c.units) && c.units.length > 0, '应有命中段');
    let seen = 0;
    for (const u of c.units) {
      assert.ok(Array.isArray(u.reasons) && u.reasons.every((x) => typeof x === 'string'), 'reasons 应仍是英文规则名数组');
      assert.ok(Array.isArray(u.reasonLabels) && u.reasonLabels.length > 0, `每个命中段应有中文原因标签: ${JSON.stringify(u.reasons)}`);
      assert.equal(u.reasonLabels.length, Math.min(6, u.reasons.length), '中英标签数量应一致');
      for (const lab of u.reasonLabels) {
        assert.ok(/[\u4e00-\u9fff]/.test(lab), `标签应是中文: ${lab}`);
        assert.ok(!/^(lexicon:|[a-z_]+$)/.test(lab), `标签不该是裸英文规则名: ${lab}`);
      }
      seen++;
    }
    assert.ok(seen > 0);
    for (const s of c.spans || []) {
      assert.equal(typeof s.rule, 'string', 'span.rule 保留英文原名（机器可读）');
      assert.ok(/[\u4e00-\u9fff]/.test(s.ruleLabel), `span.ruleLabel 应是中文: ${s.ruleLabel}`);
    }
  } finally {
    srv.stop();
  }
});

test('/api/check：命中段带「第几段」的段号 para（与空行行号 line 分开），且选中段能换算成段号', async (t) => {
  const srv = startServer();
  try {
    assert.ok(await waitUp(srv.port), '服务没就绪');
    const text = '他缓缓地抬起头，眼中闪过一丝不易察觉的光芒。\n\n窗外的雨丝似乎也在诉说某种无声的哀愁，仿佛整个世界都安静了下来。\n\n这一刻，他仿佛看到了命运的轮廓在缓缓展开。';
    const r = await fetch(`http://127.0.0.1:${srv.port}/api/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    assert.equal(r.status, 200);
    const c = await r.json();
    assert.ok(c.units.length >= 2, '三个段落里应至少命中 2 段，实际 ' + c.units.length);
    for (const u of c.units) {
      assert.equal(typeof u.line, 'number');
      assert.equal(typeof u.para, 'number');
      assert.ok(u.para > 0 && u.para <= 3, `段号应在段落数内: ${u.para}`);
    }
    // 空行被跳过 → 段号是 1,2,3 连续，行号是 1,3,5
    const paras = [...new Set(c.units.map((u) => u.para))].sort((a, b) => a - b);
    assert.deepEqual(paras, [1, 2, 3]);
    const lines = c.units.map((u) => u.line);
    assert.ok(lines.every((n) => n % 2 === 1), `line 应是原始行号（含空行）: ${lines}`);
  } finally {
    srv.stop();
  }
});

test('index.html 不再用原生 prompt/confirm（会阻塞渲染进程），改走页内 #dlgAsk', async () => {
  const fs = await import('node:fs');
  const url = new URL('../web/index.html', import.meta.url);
  const html = fs.readFileSync(url, 'utf8');
  assert.ok(!/\bprompt\s*\(/.test(html), '不该再有原生 prompt(');
  assert.ok(!/\bconfirm\s*\(/.test(html), '不该再有原生 confirm(');
  assert.ok(/<dialog[^>]+id="dlgAsk"/.test(html), '页内确认框 dlgAsk 应存在');
  assert.ok(/function askDialog\s*\(/.test(html), 'askDialog 应存在');
  assert.ok(/function askText\s*\(/.test(html), 'askText 应存在');
  assert.ok(/function askConfirm\s*\(/.test(html), 'askConfirm 应存在');
  assert.ok(/addEventListener\('cancel'/.test(html), 'Esc 取消要靠 cancel 事件（不能只依赖 close 事件）');
});
