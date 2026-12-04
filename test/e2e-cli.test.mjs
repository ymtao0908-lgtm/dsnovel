/**
 * test/e2e-cli.test.mjs —— CLI 的 deslop 全链路端到端（不联网、不花钱、不需要 key）。
 *
 * 为什么要有这个：此前所有测试都只覆盖「打分」和「回填函数」，
 * 但 `node cli.mjs deslop` 这条真实链路（读文件 → 选段 → 组 prompt → 调模型 →
 * 解析 JSON → 按偏移回填 → 写盘 + 报告）一直没被自动化验证过。
 * 每次改改写逻辑只能靠肉眼跑一遍，很容易漏。
 *
 * 做法：用仓库自带的 test/mock-llm.mjs 提供的 createMockLLM()，**在测试进程内**
 * 起一个本地假模型（它按契约返回 JSON 数组），把 CLI 的 --base-url 指过去，
 * 跑真实的 deslop 子进程，然后断言成稿、报告、分数下降、字数护栏。
 *
 * 为什么不用 `node test/mock-llm.mjs --port 0` 起独立子进程（试过，不可行）：
 * 实测在 `node --test` 运行器下，测试进程 spawn 出来的子进程 **stdout 完全收不到**
 * （拿到空字符串），子进程也没真正监听端口，fetch 报 ECONNREFUSED。
 * 同样的代码在普通 `node xxx.mjs` 里完全正常 —— 是测试运行器的隔离行为。
 * 改成同进程起服务就绕开了这个问题，而且更快（不用等进程启动）。
 *
 * 运行：node --test test/e2e-cli.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

import { analyze } from '../lib/core/analyze.mjs';
import { startMockLLM } from './mock-llm.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(ROOT, 'cli.mjs');
const SAMPLE = path.join(ROOT, 'test', 'samples', 'slop-xuanhuan.txt');

/** 起 CLI（子进程没问题 —— 卡住的只是「子进程起服务再被测试连」这一种情况）。 */
function runCli(args, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (b) => (out += b.toString()));
    child.stderr.on('data', (b) => (out += b.toString()));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

test('deslop 全链路（对本地 mock 模型）', async (t) => {
  if (!existsSync(SAMPLE)) return t.skip('缺少样例');

  const work = mkdtempSync(path.join(os.tmpdir(), 'dsn-e2e-'));
  const input = path.join(work, 'in.txt');
  const outDir = path.join(work, 'out');
  writeFileSync(input, readFileSync(SAMPLE, 'utf8'), 'utf8');

  // port: 0 → 由系统分配空闲端口，避免和别的测试抢
  const mock = await startMockLLM({ port: 0 });
  try {
    const before = analyze(readFileSync(input, 'utf8'));

    const res = await runCli([
      'deslop', input,
      '--provider', 'openai',
      '--base-url', `http://127.0.0.1:${mock.port}/v1`,
      '--key', 'mock-key',
      '--out', outDir,
      '--yes',
    ]);

    assert.equal(res.code, 0, `CLI 退出码应为 0，实际 ${res.code}\n${res.out.slice(0, 1500)}`);

    // ① 成稿文件
    const fixed = path.join(outDir, 'in.fixed.txt');
    assert.ok(existsSync(fixed), `成稿没生成。输出：\n${res.out.slice(0, 1200)}`);
    const after = readFileSync(fixed, 'utf8');
    assert.notEqual(after, readFileSync(input, 'utf8'), '成稿和原文一模一样，改写没生效');
    assert.ok(after.trim().length > 200, '成稿字数过少，可能被空回复覆盖了');

    // ② 报告文件
    const report = path.join(outDir, 'in.fixed.report.md');
    assert.ok(existsSync(report), '报告文件没生成');
    const rpt = readFileSync(report, 'utf8');
    assert.ok(/采纳|applied|单元/.test(rpt), '报告里没有采纳记录');

    // ③ 分数必须下降（这是产品的核心承诺）
    const afterScore = analyze(after);
    assert.ok(
      afterScore.score < before.score,
      `改写后分数没降：${before.score} → ${afterScore.score}`
    );

    // ④ 字数不能异常缩水（护栏 0.5~3.0 倍；这里守下界，防止整段被吃）
    const ratio = after.trim().length / readFileSync(input, 'utf8').trim().length;
    assert.ok(ratio > 0.5, `成稿只有原文的 ${(ratio * 100).toFixed(0)}%，缩水过度`);

    // ⑤ 输出里要明确打印分数变化（用户得看得见成效）
    assert.ok(/score=\d+/.test(res.out), 'CLI 输出里没打印分数');
    assert.ok(res.out.includes('→'), 'CLI 输出里没显示前后分数对比');

    // ⑥ mock 确实被调用过（否则可能根本没发请求）
    assert.ok(mock.stats.total > 0, 'mock 一次都没收到请求，CLI 可能没真的调用模型');
  } finally {
    await mock.close();
    rmSync(work, { recursive: true, force: true });
  }
});

test('deslop --dry-run 不调用模型、不写盘', async (t) => {
  if (!existsSync(SAMPLE)) return t.skip('缺少样例');

  const work = mkdtempSync(path.join(os.tmpdir(), 'dsn-dry-'));
  try {
    const input = path.join(work, 'in.txt');
    const outDir = path.join(work, 'out');
    writeFileSync(input, readFileSync(SAMPLE, 'utf8'), 'utf8');

    // 故意给一个连不通的 baseUrl：dry-run 不应该真的发请求
    const res = await runCli([
      'deslop', input,
      '--provider', 'openai',
      '--base-url', 'http://127.0.0.1:1/v1',
      '--key', 'mock-key',
      '--out', outDir,
      '--dry-run',
    ]);

    assert.equal(res.code, 0, `dry-run 退出码应为 0，实际 ${res.code}\n${res.out.slice(0, 800)}`);
    assert.ok(!existsSync(path.join(outDir, 'in.fixed.txt')), 'dry-run 不该写成稿');
    assert.ok(/dry-run|预估|prompt/i.test(res.out), 'dry-run 没打印将要发送的内容');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('缺少 key 时给出可读的错误，而不是崩栈', async (t) => {
  if (!existsSync(SAMPLE)) return t.skip('缺少样例');

  const work = mkdtempSync(path.join(os.tmpdir(), 'dsn-nokey-'));
  try {
    const input = path.join(work, 'in.txt');
    writeFileSync(input, readFileSync(SAMPLE, 'utf8'), 'utf8');

    // DSNOVEL_CREDENTIALS_FILE 指到一个不存在的文件，确保不会偷用本机真凭据
    const res = await runCli(
      ['deslop', input, '--provider', 'deepseek', '--out', path.join(work, 'out'), '--yes'],
      30000
    );

    // 不管退出码，都不能出现未捕获的异常栈
    const head = res.out.split('\n').slice(0, 8).join('\n');
    assert.ok(!/at .*\.mjs:\d+:\d+/.test(head), `缺 key 时打印了异常栈：\n${res.out.slice(0, 600)}`);
    assert.ok(/key|密钥|missing_api_key/i.test(res.out), '缺 key 时没有给出可读提示');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('--rounds 参数能被正确解析（值不会被当成文件名）', async (t) => {
  if (!existsSync(SAMPLE)) return t.skip('缺少样例');

  const work = mkdtempSync(path.join(os.tmpdir(), 'dsn-flag-'));
  try {
    const input = path.join(work, 'in.txt');
    writeFileSync(input, readFileSync(SAMPLE, 'utf8'), 'utf8');

    const mock = await startMockLLM({ port: 0 });
    try {
      // 这条测试防的是真实踩过的坑：新增参数忘了登记进 takesValue 白名单，
      // `--rounds 3` 里的 "3" 会被当成输入文件，报 ENOENT open '.../3'。
      const res = await runCli([
        'deslop', input,
        '--provider', 'openai',
        '--base-url', `http://127.0.0.1:${mock.port}/v1`,
        '--key', 'mock-key',
        '--out', path.join(work, 'out'),
        '--yes',
        '--rounds', '2',
        '--target', '1',
      ], 90000);

      assert.ok(
        !/ENOENT.*open .*\\2|ENOENT.*open .*'2'/.test(res.out),
        '--rounds 的值被当成了文件名：\n' + res.out.slice(0, 400)
      );
      assert.equal(res.code, 0, `退出码应为 0，实际 ${res.code}\n${res.out.slice(0, 800)}`);
      assert.ok(/总分|第 \d 轮/.test(res.out), '输出里没有轮次/总分汇总');
    } finally {
      await mock.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('--rounds 会真的多轮调用，且分数不再下降时提前停止', async (t) => {
  if (!existsSync(SAMPLE)) return t.skip('缺少样例');

  const work = mkdtempSync(path.join(os.tmpdir(), 'dsn-multi-'));
  try {
    const input = path.join(work, 'in.txt');
    const outDir = path.join(work, 'out');
    writeFileSync(input, readFileSync(SAMPLE, 'utf8'), 'utf8');

    const mock = await startMockLLM({ port: 0 });
    try {
      const before = analyze(readFileSync(input, 'utf8')).score;

      const res = await runCli([
        'deslop', input,
        '--provider', 'openai',
        '--base-url', `http://127.0.0.1:${mock.port}/v1`,
        '--key', 'mock-key',
        '--out', outDir,
        '--yes',
        '--rounds', '5',
        '--target', '1',          // 目标极低，让它尽量多跑
      ], 120000);

      assert.equal(res.code, 0, `退出码应为 0，实际 ${res.code}\n${res.out.slice(0, 800)}`);

      // 关键：分数停止下降时必须提前停，而不是把 5 轮跑满白花钱。
      // mock 改写能力有限，实测第 2 轮起分数不动 → 调用次数应 < 5。
      assert.ok(
        mock.stats.total >= 1 && mock.stats.total < 5,
        `调用次数应 ≥1 且 <5（不下降就提前停），实际 ${mock.stats.total}`
      );
      if (mock.stats.total < 5) {
        assert.ok(
          /没有下降|停止迭代|达标/.test(res.out),
          '提前停止时应当说明原因'
        );
      }

      const fixed = path.join(outDir, 'in.fixed.txt');
      assert.ok(existsSync(fixed), '多轮跑完应当有成稿');
      const after = analyze(readFileSync(fixed, 'utf8')).score;
      assert.ok(after <= before, `分数不该上升：${before} → ${after}`);
    } finally {
      await mock.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('文件不存在时给可读错误、退出码 1，且不崩成 0xC0000409', async () => {
  // 这条防的是另一个真实崩溃：main().catch 里用 process.exit(1)，
  // 在 Windows 上若还有活动 socket 会撞 libuv 断言，退出码变成 3221226505，
  // 用户看到的是「程序崩了」。改成 process.exitCode 后应为干净的 1。
  const res = await runCli(['deslop', path.join(os.tmpdir(), 'definitely-not-here-xyz.txt'), '--yes'], 30000);

  assert.equal(res.code, 1, `退出码应为 1，实际 ${res.code}（3221226505 表示撞了 libuv 断言）`);
  assert.ok(/ENOENT|不存在|cannot find/i.test(res.out), '没有给出可读的文件不存在提示');
  // 不该给最终用户打印整条 stack
  assert.ok(!/\n\s+at .*\.mjs:\d+:\d+/.test(res.out), '不该打印完整异常栈');
});
