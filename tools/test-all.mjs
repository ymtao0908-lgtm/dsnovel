#!/usr/bin/env node
/**
 * tools/test-all.mjs —— 跑完两个目录的全部测试，跨平台可靠。
 *
 * 为什么不用 npm 脚本里的 `&&`：
 * 实测在 Windows 上 `npm run test:all`（内容为 A && B）会直接返回 126（权限/执行失败），
 * 一个测试都没跑。改用 Node 自己串行 spawn，行为一致且能汇总结果。
 *
 * 用法：node tools/test-all.mjs
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdirSync } from 'node:fs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const SUITES = [
  { name: '引擎 / CLI', dir: 'test' },
  { name: '网页工作台', dir: path.join('app', 'test') },
];

let failed = 0;
const summary = [];

for (const s of SUITES) {
  const dir = path.join(ROOT, s.dir);
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).map((f) => path.join(dir, f)); }
  catch { summary.push(`${s.name}: 目录不存在，跳过`); continue; }
  if (!files.length) { summary.push(`${s.name}: 没有测试文件，跳过`); continue; }

  console.log(`\n===== ${s.name}（${files.length} 个文件）=====`);
  const r = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit', timeout: 600000 });
  if (r.status !== 0) { failed += 1; summary.push(`${s.name}: 失败（退出码 ${r.status}）`); }
  else summary.push(`${s.name}: 通过`);
}

console.log('\n===== 汇总 =====');
for (const line of summary) console.log('  ' + line);
process.exitCode = failed ? 1 : 0;
