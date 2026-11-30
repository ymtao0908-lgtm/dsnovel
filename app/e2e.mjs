// 隔离端到端验收（不花用户的钱、不碰用户的文件）：
//   1) 本地 mock LLM（可控回复形状）+ 临时端口 + 临时数据目录（DSNOVEL_DATA_DIR）上的真实 server.mjs
//   2) 验证 applied 记账修复、失败归因（why/diag）、单个对象容错、白花钱统计、「为什么被改」归因
//   3) 顺带跑 smoke.mjs / guitest.mjs（都在这个隔离实例上）
//   4) 结束删掉临时数据目录；用户的 config/draft/流水/port.txt 全程不碰
//      （旧版是「备份+恢复用户文件」，踩过两次：中途被杀 → 用户配置留在 mock 端点上；
//        开真实页面 → 页面自动暂存把 test 正文写进了用户的 draft.txt。见下 DATA_DIR 注释）
// 用法：node e2e.mjs
// （四件套：lint-ui 静态体检 → smoke 接口冒烟 → guitest 浏览器回归 → e2e 账本/容错端到端）
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const APP = path.dirname(fileURLToPath(import.meta.url));
const NODE = process.execPath;
const MOCK_PORT = 8871;
const APP_PORT = 8803;

let mockMode = 'ok';
let calls = 0;

// ---------- 受控 mock LLM ----------
const buildRewrite = (text) =>
  text
    .replace(/仿佛/g, '像是')
    .replace(/缓缓地/g, '慢慢地')
    .replace(/轻轻地/g, '轻轻地')
    .replace(/难以言喻的/g, '说不清的');

function makeReply(userText) {
  // 两种契约都认：单元编号（骨架）与整篇混排（compact）
  const unitRe = /--- 单元 (\d+)（[^）]*）---\n([\s\S]*?)(?=\n--- 单元 \d+（|\n请按契约返回|$)/g;
  const units = [...userText.matchAll(unitRe)].map((m) => ({ i: Number(m[1]), t: m[2].trim() }));
  const compactRe = /--- 要改的段落 (\d+)（[^）]*）---\n([\s\S]*?)(?=\n--- 要改的段落 \d+（|\n请按契约返回|\n（不要改）|$)/g;
  const compact = [...userText.matchAll(compactRe)].map((m) => ({ i: Number(m[1]), t: m[2].trim() }));

  if (mockMode === 'prose') return '我已经帮你把这段改好了，你看看：夜色很安静，风也停了，谁都没有再说话。';
  if (mockMode === 'empty') return '';
  if (units.length) {
    if (mockMode === 'single') return JSON.stringify({ i: units[0].i, t: buildRewrite(units[0].t) });
    return JSON.stringify(units.map((u) => ({ i: u.i, t: buildRewrite(u.t) })));
  }
  if (compact.length) {
    // 整篇混排契约：回「改写后的段落文本」数组，没有编号
    if (mockMode === 'single') return JSON.stringify(buildRewrite(compact[0].t));
    return JSON.stringify(compact.map((u) => buildRewrite(u.t)));
  }
  return JSON.stringify({ ok: true, note: '没找到段落标记' });
}

const mock = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${MOCK_PORT}`);
  if (u.pathname === '/__set') {
    mockMode = u.searchParams.get('mode') || 'ok';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ mockMode, calls }));
    return;
  }
  if (u.pathname === '/__stats') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ mockMode, calls }));
    return;
  }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    calls += 1;
    let parsed = {};
    try { parsed = JSON.parse(body || '{}'); } catch {}
    const msgs = parsed.messages || [];
    const userText = msgs.filter((m) => m.role === 'user').map((m) => String(m.content || '')).join('\n');
    const content = makeReply(userText);
    const inTokens = Math.max(1, Math.round((JSON.stringify(msgs).length + body.length) / 3));
    const outTokens = Math.max(1, Math.round(content.length / 1.5));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-mock', object: 'chat.completion', created: Math.floor(Date.now() / 1000),
      model: parsed.model || 'mock',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: inTokens, completion_tokens: outTokens, total_tokens: inTokens + outTokens, prompt_tokens_details: { cached_tokens: 0 } },
    }));
  });
});

// ---------- 隔离数据目录 ----------
// 配置、草稿、流水、快照、port.txt 全落在临时目录里，测试实例只在自己这摊里折腾。
// 为什么必须隔离（2026-10-04 真被覆盖过）：测试要开一个真实页面，页面每 2 秒自动暂存一次
// （/api/stash），它把测试正文写进了用户的 draft.txt —— 用户写了半天的正文就这么没了；
// 更早一次是脚本被中途杀掉，restore 没跑，用户的 config.json 被留在 mock 端点上。
// 用 DSNOVEL_DATA_DIR 之后，最坏情况也只是临时目录被留脏，碰不到用户的东西。
const DATA_DIR = path.join(APP, 'out', `.e2e-data-${Date.now()}`);
fs.mkdirSync(path.join(DATA_DIR, 'backups'), { recursive: true });
let keepData = false;
function cleanupData() {
  if (keepData) { console.log(`（测试数据留在 ${DATA_DIR}，方便排查）`); return; }
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
}
process.on('exit', () => { try { cleanupData(); } catch {} });

const getJSON = async (url) => (await fetch(url)).json();
const post = async (url, body) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};

const TEXT = [
  '夜色如墨，缓缓地笼罩了整座青云城。空气中仿佛弥漫着一股淡淡的血味，让人不禁打了个寒颤。',
  '',
  '赵冬的眼底泛起一层薄薄的水雾，她轻轻地咬了咬嘴唇，心中五味杂陈，难以言喻的酸涩如潮水般翻涌而来。',
  '',
  '"你昨天去哪儿了？"小满问。',
  '',
  '"没去哪儿。"他说，声音里听不出一丝波澜。',
].join('\n');

const fails = [];
const check = (name, ok, detail) => {
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ' · ' + detail : ''}`);
  if (!ok) fails.push(name);
};

let child = null;
let logFd = null;
try {
  // 1) 起 mock
  await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));
  console.log(`mock LLM 已监听 ${MOCK_PORT}`);

  // 2) 在隔离目录里放一份指向 mock 的配置 + 干净账本
  //    （用 deepseek-chat 这个名字拿真实单价，好验证 wastedCost>0）
  fs.writeFileSync(path.join(DATA_DIR, 'cost-log.json'), JSON.stringify({ version: 1, savedAt: new Date().toISOString(), entries: [] }, null, 1), 'utf8');
  fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify({
    provider: 'openai', model: 'deepseek-chat', baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
    apiKey: 'e2e-test-key', budget: 6000, max: 40, minScore: 1.5, temperature: 0.95,
  }, null, 2), 'utf8');
  check('数据目录已隔离（不碰用户的 config/draft/流水）', DATA_DIR !== APP && fs.existsSync(path.join(DATA_DIR, 'config.json')), DATA_DIR.replace(APP, '…'));

  // 3) 起真实 server.mjs（临时端口、临时数据目录、不弹浏览器）
  logFd = fs.openSync(path.join(APP, 'out', 'e2e-server.log'), 'w');
  child = spawn(NODE, ['server.mjs'], {
    cwd: APP,
    env: { ...process.env, DSNOVEL_NO_OPEN: '1', DSNOVEL_PORT: String(APP_PORT), DSNOVEL_DATA_DIR: DATA_DIR },
    stdio: ['ignore', logFd, logFd], windowsHide: true,
  });
  let up = false;
  for (let i = 0; i < 60 && !up; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    // 注意：HTTP 的 /api/status 返回 {ok,app,port,pid,...}，**没有** running 字段；
// running 只出现在 CLI `node server.mjs --status` 的输出里。
    try { up = (await getJSON(`http://127.0.0.1:${APP_PORT}/api/status`)).port === APP_PORT; } catch {}
  }
  check('server.mjs 在临时端口起来了', up, `port ${APP_PORT}`);
  if (!up) throw new Error('server 未起来');

  const base = `http://127.0.0.1:${APP_PORT}`;

  // 4) 场景 A：正常回复 → applied 必须记成 2（修的就是这条）
  await fetch(`http://127.0.0.1:${MOCK_PORT}/__set?mode=ok`);
  let r = await post(`${base}/api/rewrite`, { text: TEXT, mode: 'deslop' });
  const a = r.json;
  check('A 正常回复：响应 applied>0', Array.isArray(a.applied) && a.applied.length > 0, `applied=${a.applied && a.applied.length} why=${a.why}`);
  check('A 正常回复：why/diag 为空', !a.why && !a.diag);
  // 「这段凭什么被改」：每段都要带命中原因，界面上要逐段显示（用户看到自己稿子被改，有权知道触发点）
  check('A 每段都带上了「为什么被改」', Array.isArray(a.flagged) && a.flagged.length === a.applied.length &&
    a.flagged.every((f) => f && typeof f.line === 'number' && typeof f.score === 'number' && typeof f.hits === 'number'),
    `flagged=${a.flagged && a.flagged.length} 段，首条=${a.flagged && a.flagged[0] ? JSON.stringify({ line: a.flagged[0].line, score: a.flagged[0].score, hits: a.flagged[0].hits, words: a.flagged[0].reasonWords }) : '-'}`);
  let usage = await getJSON(`${base}/api/usage`);
  let e0 = usage.entries[0];
  check('A 流水 applied 记的是落地段数（以前恒为 0）', e0.applied > 0, `流水 applied=${e0.applied} units=${e0.units}`);
  check('A 流水带上了 units', typeof e0.units === 'number');
  check('A 没被算成白花钱', usage.all.wastedCalls === 0, `wastedCalls=${usage.all.wastedCalls}`);

  // 5) 场景 B：模型只回散文（解析不出 JSON）→ 必须归因、必须计入白花钱
  await fetch(`http://127.0.0.1:${MOCK_PORT}/__set?mode=prose`);
  r = await post(`${base}/api/rewrite`, { text: TEXT, mode: 'deslop' });
  const b = r.json;
  check('B 散文回复：applied=0', Array.isArray(b.applied) && b.applied.length === 0, `applied=${b.applied && b.applied.length}`);
  check('B 散文回复：给出 why', !!b.why, `why=${b.why}`);
  check('B 散文回复：why 指出是 JSON 解析问题', /JSON/.test(String(b.why)), b.why);
  check('B 散文回复：diag 带 parseError/回复摘录', !!b.diag && b.diag.parseError === 'no_json_array' && String(b.diag.replyPreview).length > 0,
    `parseError=${b.diag && b.diag.parseError} replyPreview=${b.diag && String(b.diag.replyPreview).slice(0, 24)}…`);
  usage = await getJSON(`${base}/api/usage`);
  e0 = usage.entries[0];
  check('B 流水：applied=0 且记了 why', e0.applied === 0 && !!e0.why, `applied=${e0.applied} why=${e0.why}`);
  check('B 汇总：白花钱统计出来了', usage.all.wastedCalls === 1 && usage.all.wastedCost > 0,
    `wastedCalls=${usage.all.wastedCalls} wastedCost=${usage.all.wastedCost}`);

  // 6) 场景 C：模型只回一个对象（不是数组）→ 新容错必须救回来
  await fetch(`http://127.0.0.1:${MOCK_PORT}/__set?mode=single`);
  r = await post(`${base}/api/rewrite`, { text: TEXT, mode: 'deslop' });
  const c = r.json;
  check('C 单个对象回复：仍然落地至少 1 段', Array.isArray(c.applied) && c.applied.length >= 1, `applied=${c.applied && c.applied.length} why=${c.why}`);

  // 7) 回归：smoke + guitest（都打在 mock 上，不花真钱）
  await fetch(`http://127.0.0.1:${MOCK_PORT}/__set?mode=ok`);
  console.log('\n--- smoke.mjs ---');
  const s1 = spawnSync(NODE, ['smoke.mjs', String(APP_PORT)], { cwd: APP, env: { ...process.env, DSNOVEL_DATA_DIR: DATA_DIR }, stdio: 'inherit' });
  check('smoke.mjs 通过', s1.status === 0, `exit=${s1.status}`);
  console.log('\n--- guitest.mjs ---');
  const s2 = spawnSync(NODE, ['guitest.mjs', String(APP_PORT)], { cwd: APP, env: { ...process.env, DSNOVEL_DATA_DIR: DATA_DIR }, stdio: 'inherit' });
  check('guitest.mjs 通过', s2.status === 0, `exit=${s2.status}`);
} catch (err) {
  check('脚本执行没抛异常', false, err.message);
} finally {
  if (child) { try { await post(`http://127.0.0.1:${APP_PORT}/api/shutdown`, {}); } catch {} child.kill(); }
  try { mock.close(); } catch {}
  if (logFd) fs.closeSync(logFd);
  await new Promise((r) => setTimeout(r, 400));
  keepData = fails.length > 0;
  cleanupData();
  console.log(fails.length ? '有失败项，测试数据保留在上面那个目录里' : '用户文件全程没被碰过（测试数据已清理）');
}

console.log(fails.length ? `\n❌ 未通过 ${fails.length} 项：${fails.join(' | ')}` : '\n✅ 隔离端到端验收全部通过');
process.exitCode = fails.length ? 1 : 0;