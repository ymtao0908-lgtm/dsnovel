/**
 * app/test/security.test.mjs —— 本地工作台的访问控制（DNS rebinding / 跨站请求）。
 *
 * 为什么必须有这条：网页工作台是个在 127.0.0.1 上跑的 HTTP 服务，
 * 它持有用户正在写的稿子和模型配置。如果任何来源都能读写它，
 * 一个恶意网页就能把域名解析到 127.0.0.1（DNS rebinding），然后从浏览器里
 * 读走 /api/draft、或改掉 /api/config。
 *
 * 实测过修复前的行为：
 *   curl -H "Host: evil.example.com" http://127.0.0.1:8788/api/status  →  200
 * 也就是**没有任何防护**。修完后同一请求应返回 403。
 *
 * 运行：node --test app/test/security.test.mjs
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

/** 起一个隔离数据目录的 server（端口随机，避免互相干扰）。 */
function startServer() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'dsn-sec-'));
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

/**
 * 用 node:http 而不是 fetch 发请求。
 *
 * 原因：Node 的 fetch（undici）会把 Host 当作「禁止修改的头」静默忽略，
 * 于是 `fetch(url, {headers:{Host:'evil'}})` 实际发出去的仍是 127.0.0.1，
 * 测试就会误判「防护没生效」。node:http 允许真正覆盖 Host。
 */
import http from 'node:http';

const rawGet = (port, headers = {}) =>
  new Promise((resolve, reject) => {
    // setHost:false 才能覆盖 Host；但此时不会自动补 Host 头，
    // 所以调用方没给 Host 时要自己补一个本机值，否则服务端看到空 Host 会报 400。
    const h = { Host: `127.0.0.1:${port}`, ...headers };
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/status', method: 'GET', headers: h, setHost: false },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      }
    );
    req.on('error', reject);
    req.end();
  });

test('拒绝非本机 Host（DNS rebinding 防护）', async (t) => {
  const srv = startServer();
  try {
    assert.ok(await waitUp(srv.port), '服务没在 15 秒内就绪：' + srv.getOutput().slice(0, 300));

    // 正常的本机访问必须通
    assert.equal(await rawGet(srv.port, { Host: `127.0.0.1:${srv.port}` }), 200, '本机 Host 应放行');
    assert.equal(await rawGet(srv.port, { Host: `localhost:${srv.port}` }), 200, 'localhost 应放行');

    // 伪造 Host 必须被拒
    for (const bad of ['evil.example.com', 'attacker.test', '192.168.1.5']) {
      assert.equal(
        await rawGet(srv.port, { Host: bad }),
        403,
        `Host: ${bad} 应被拒绝（DNS rebinding 防护）`
      );
    }
  } finally {
    srv.stop();
  }
});

test('拒绝跨站 Origin（CSRF 防护）', async (t) => {
  const srv = startServer();
  try {
    assert.ok(await waitUp(srv.port), '服务没就绪');

    // 同源 Origin 放行
    assert.equal(
      await rawGet(srv.port, { Origin: `http://127.0.0.1:${srv.port}` }),
      200,
      '同源 Origin 应放行'
    );
    // 外站 Origin 拒绝
    for (const bad of ['https://evil.example.com', 'http://attacker.test']) {
      assert.equal(
        await rawGet(srv.port, { Origin: bad }),
        403,
        `Origin: ${bad} 应被拒绝（防跨站读稿）`
      );
    }
    // 没有 Origin（curl / 直接打开文件）放行
    assert.equal(await rawGet(srv.port), 200, '无 Origin 的请求应放行');
  } finally {
    srv.stop();
  }
});

test('拒绝跨站的写操作（不能从外站改配置）', async (t) => {
  const srv = startServer();
  try {
    assert.ok(await waitUp(srv.port), '服务没就绪');

    const r = await fetch(`http://127.0.0.1:${srv.port}/api/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ provider: 'openai', baseUrl: 'https://evil.example.com/v1' }),
    });
    assert.equal(r.status, 403, `跨站改配置应被拒绝，实际 ${r.status}`);
  } finally {
    srv.stop();
  }
});

test('路径穿越读不到任意文件', async (t) => {
  const srv = startServer();
  try {
    assert.ok(await waitUp(srv.port), '服务没就绪');

    // /api/snapshot 是「留快照」接口，会读用户给的文件路径 —— 必须限制在工作目录内
    for (const bad of ['/etc/passwd', 'C:\\Windows\\win.ini', '../../../../etc/passwd']) {
      const r = await fetch(`http://127.0.0.1:${srv.port}/api/snapshot`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ file: bad }),
      });
      const body = await r.text();
      assert.ok(
        r.status !== 200 || !/root:|\[fonts\]|daemon/.test(body),
        `路径 ${bad} 被读到了：${body.slice(0, 200)}`
      );
    }
  } finally {
    srv.stop();
  }
});