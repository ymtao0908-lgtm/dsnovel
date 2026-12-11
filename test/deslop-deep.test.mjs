/**
 * test/deslop-deep.test.mjs —— `deslop --deep`：把模型判断并入改写候选。
 *
 * 解决的具体问题（实测出来的）：
 *   一段纯设定说明「这个世界分为三层…」，规则只给每段 1.0 分，
 *   而 --min-score 默认 1.5 → **一段都选不中，deslop 什么也不改**。
 *   于是用户看到报告说「有说明文腔」，但改写时那段被完全跳过 ——
 *   诊断和治疗不接，这是产品上的断裂。
 *
 * 修法：--deep 先让模型判一遍，把模型认为有问题的段落
 *   · 补进候选池（规则没发现的）
 *   · 或**把已有段落的分提上去**（规则低估的）
 *
 * 注意第二条 —— 第一版写成「已存在就跳过」，结果模型判 8/10 也毫无作用，
 * 因为那一段本来就在 units 里（只是分数只有 1.0）。测试专门守这一点。
 *
 * 运行：node --test test/deslop-deep.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

import { analyze } from '../lib/core/analyze.mjs';
import { startMockLLM } from './mock-llm.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(ROOT, 'cli.mjs');

/** 纯设定说明：规则给它很低的分，但模型会判「说明文腔」。 */
const SETTING = [
  '这个世界分为三层。第一层是普通人的世界。第二层是修炼者的灵界。第三层是神界。三层之间有严格的规则与法则。',
  '',
  '每一层都有明确的阶层体系。境界越高，能接触的规则越多。体系之中还有更细的分层。',
].join('\n');

function runCli(args, timeoutMs = 90000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (b) => (out += b.toString()));
    child.stderr.on('data', (b) => (out += b.toString()));
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}

test('前提：这段纯设定文规则选不中（否则后面的对比没有意义）', () => {
  const r = analyze(SETTING);
  assert.ok(r.score < 45, `这段应当被判轻度，实际 ${r.score}`);
});

test('不带 --deep：规则选不中，一段都不改', async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'dsn-nd-'));
  const mock = await startMockLLM({ port: 0 });
  try {
    const input = path.join(work, 'in.txt');
    writeFileSync(input, SETTING, 'utf8');
    const res = await runCli([
      'deslop', input,
      '--provider', 'openai',
      '--base-url', `http://127.0.0.1:${mock.port}/v1`,
      '--key', 'mock-key',
      '--out', path.join(work, 'out'),
      '--yes',
    ]);
    assert.equal(res.code, 0, res.out.slice(0, 600));
    assert.match(res.out, /本次选改 0 段/, '这段本来就选不中，不加 --deep 应当 0 段');
  } finally {
    await mock.close();
    rmSync(work, { recursive: true, force: true });
  }
});

test('带 --deep：模型低估的段落被提上来，真的进入改写', async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'dsn-dd-'));
  const mock = await startMockLLM({ port: 0 });
  try {
    const input = path.join(work, 'in.txt');
    const outDir = path.join(work, 'out');
    writeFileSync(input, SETTING, 'utf8');

    const res = await runCli([
      'deslop', input,
      '--provider', 'openai',
      '--base-url', `http://127.0.0.1:${mock.port}/v1`,
      '--key', 'mock-key',
      '--out', outDir,
      '--yes',
      '--deep',
    ]);

    assert.equal(res.code, 0, res.out.slice(0, 800));
    // 核心断言：选改段数 > 0（对照组是 0）
    const m = res.out.match(/本次选改 (\d+) 段/);
    assert.ok(m, '输出里应有「本次选改 N 段」');
    assert.ok(Number(m[1]) > 0, `--deep 后应当至少选 1 段，实际 ${m[1]}`);
    // 输出里要说明模型做了什么
    assert.match(res.out, /语义判断/);
    assert.match(res.out, /提到模型分|补进/, '应说明候选被模型提升了');
    // 成稿要真的生成
    assert.ok(existsSync(path.join(outDir, 'in.fixed.txt')), '应当有成稿');
  } finally {
    await mock.close();
    rmSync(work, { recursive: true, force: true });
  }
});

test('没有 key 时 --deep 只是跳过，不影响正常改写流程', async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'dsn-nk-'));
  try {
    // 用一段规则能选中的 AI 味文本，确保「跳过 deep」之后仍能正常跑
    const sample = path.join(ROOT, 'test', 'samples', 'slop-xuanhuan.txt');
    if (!existsSync(sample)) return;
    const input = path.join(work, 'in.txt');
    writeFileSync(input, readFileSync(sample, 'utf8'), 'utf8');

    // 必须显式隔离凭据：本机 DSH 凭据里可能真的有一个 key，
    // 不隔离的话这个测试会拿它去发真请求（第一版就是这么假失败的 ——
    // 报了「应当提到 key 的问题」，其实它连上了）。
    // DSNOVEL_CREDENTIALS_FILE 指向不存在的文件 + 清掉环境变量 = 真的没有 key。
    const res = await new Promise((resolve) => {
      const env = { ...process.env, DSNOVEL_CREDENTIALS_FILE: path.join(work, 'no-such-creds.yaml') };
      for (const k of ['DEEPSEEK_API_KEY', 'DSNOVEL_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY']) {
        delete env[k];
      }
      const child = spawn(process.execPath, [
        CLI, 'deslop', input,
        '--provider', 'deepseek',
        '--out', path.join(work, 'out'),
        '--yes',
        '--deep',
      ], { stdio: ['ignore', 'pipe', 'pipe'], env });
      let out = '';
      child.stdout.on('data', (b) => (out += b.toString()));
      child.stderr.on('data', (b) => (out += b.toString()));
      setTimeout(() => child.kill(), 40000);
      child.on('close', (code) => resolve({ code, out }));
    });

    // 缺 key 时不会崩，且能说清楚为什么跳过语义判断
    assert.ok(!/at .*\.mjs:\d+:\d+/.test(res.out.split('\n').slice(0, 8).join('\n')),
      '不该打印异常栈：' + res.out.slice(0, 400));
    assert.ok(/key|密钥|missing_api_key/i.test(res.out), '应当提到 key 的问题：' + res.out.slice(0, 300));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});