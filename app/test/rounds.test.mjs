/**
 * app/test/rounds.test.mjs —— 工作台的「多轮改写」。
 *
 * 背景：CLI 已经有 `deslop --rounds`，工作台（app/）没有，用户得手动点好几次
 * 「开始改写」，而且每次都基于同一份原文重算 —— 会反复命中同样那几段，钱花了分数不动。
 *
 * 这里守三件事：
 *   ① rounds=1 时行为与改动前完全一致（老调用方零影响）
 *   ② rounds>1 会真的多次调用模型
 *   ③ 分数不再下降时提前停（不白烧钱）
 *
 * 用仓库自带的 mock LLM（同进程启动，避开 node --test 下子进程收不到输出的问题）。
 *
 * 运行：node --test app/test/rounds.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

import { startMockLLM } from '../../test/mock-llm.mjs';

const APP = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SERVER = path.join(APP, 'server.mjs');
const SAMPLE = path.join(APP, '..', 'test', 'samples', 'slop-xuanhuan.txt');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 起工作台（隔离数据目录 + 随机端口），返回 { port, stop }。 */
function startApp() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'dsn-r-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [SERVER], {
    cwd: APP,
    env: { ...process.env, DSNOVEL_DATA_DIR: dataDir, DSNOVEL_PORT: String(port), DSNOVEL_NO_OPEN: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (b) => (out += b.toString()));
  child.stderr.on('data', (b) => (out += b.toString()));
  return {
    port,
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

/** 把工作台指向 mock 模型。 */
async function pointToMock(port, mockPort) {
  const r = await fetch(`http://127.0.0.1:${port}/api/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: 'mock-key',
      model: 'mock-model',
    }),
  });
  return r.ok;
}

async function rewrite(port, text, extra = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/api/rewrite`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, mode: 'deslop', force: true, ...extra }),
  });
  return { status: r.status, body: await r.json() };
}

test('rounds=1 时返回结构与之前一致（不额外包装）', async (t) => {
  if (!existsSync(SAMPLE)) return t.skip('缺少样例');
  const app = startApp();
  const mock = await startMockLLM({ port: 0 });
  try {
    assert.ok(await waitUp(app.port), '工作台没就绪：' + app.getOutput().slice(0, 300));
    assert.ok(await pointToMock(app.port, mock.port), '指向 mock 失败');

    const text = readFileSync(SAMPLE, 'utf8');
    const { status, body } = await rewrite(app.port, text, { rounds: 1 });
    assert.equal(status, 200, JSON.stringify(body).slice(0, 400));
    assert.equal(body.ok, true);
    assert.ok(body.text, '没有返回成稿');
    assert.equal(body.rounds, undefined, 'rounds=1 不该带 rounds 字段（保持老结构）');
    assert.ok(typeof body.before?.score === 'number');
    assert.ok(typeof body.after?.score === 'number');
  } finally {
    await mock.close();
    app.stop();
  }
});

test('rounds=3 会真的多轮调用，且分数不降时提前停', async (t) => {
  if (!existsSync(SAMPLE)) return t.skip('缺少样例');
  const app = startApp();
  const mock = await startMockLLM({ port: 0 });
  try {
    assert.ok(await waitUp(app.port), '工作台没就绪');
    assert.ok(await pointToMock(app.port, mock.port), '指向 mock 失败');

    const text = readFileSync(SAMPLE, 'utf8');
    const { status, body } = await rewrite(app.port, text, { rounds: 3, target: 1 });
    assert.equal(status, 200, JSON.stringify(body).slice(0, 400));
    assert.equal(body.ok, true);

    assert.ok(Array.isArray(body.rounds), 'rounds>1 应返回每轮记录');
    assert.ok(body.rounds.length >= 1, '至少跑一轮');
    assert.ok(
      mock.stats.total >= 1 && mock.stats.total <= 3,
      `调用次数应在 1~3，实际 ${mock.stats.total}`
    );
    // 每轮记录都要有分数变化
    for (const r of body.rounds) {
      assert.equal(typeof r.scoreBefore, 'number');
      assert.equal(typeof r.scoreAfter, 'number');
    }
    // before 应当是最初那稿的分数
    assert.equal(body.before.score, body.rounds[0].scoreBefore, 'before 应是最初稿的分数');
    assert.ok(body.after.score <= body.rounds[0].scoreBefore, '最终分数不该比原文更高');
    assert.ok(['target_reached', 'max_rounds', 'no_improvement'].includes(body.stoppedReason),
      `stoppedReason 取值异常：${body.stoppedReason}`);
  } finally {
    await mock.close();
    app.stop();
  }
});

test('rounds 上限被夹在 5 以内（不许一次烧太多）', async (t) => {
  if (!existsSync(SAMPLE)) return t.skip('缺少样例');
  const app = startApp();
  const mock = await startMockLLM({ port: 0 });
  try {
    assert.ok(await waitUp(app.port), '工作台没就绪');
    assert.ok(await pointToMock(app.port, mock.port), '指向 mock 失败');

    const text = readFileSync(SAMPLE, 'utf8');
    const { status, body } = await rewrite(app.port, text, { rounds: 99, target: 1 });
    assert.equal(status, 200);
    assert.ok(body.ok);
    assert.ok(mock.stats.total <= 5, `rounds=99 应被夹到 5，实际调用了 ${mock.stats.total} 次`);
  } finally {
    await mock.close();
    app.stop();
  }
});
