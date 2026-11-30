/**
 * 本地工作台的接口冒烟测试（不联网调模型，只测「生成提示词 → 贴回 JSON → 回填」链路）
 * 用法：node smoke.mjs [port]    ← port 必须是临时实例，不能是 8788
 */
const PORT = Number(process.argv[2] || 8788);   // 必须是数字：写成字符串的 "8788" 会让下面的守卫静默失效
const BASE = `http://127.0.0.1:${PORT}`;
// 拒绝打在「正在用的实例」上：本脚本会 POST /api/stash（下面的「暂存当前正文」），
// 那会把测试正文写进那个实例的 draft.txt —— 用户写在编辑器里的正文就被覆盖了（2026-10-04 真发生过）。
// 怎么算「正在用」：/api/status 回的 isolated —— 实例的数据目录就是程序目录、草稿是用户那份，就算。
// 想测就起临时实例（DSNOVEL_DATA_DIR 指到临时目录）：见 说明.md 的自检章节。
if (process.env.DSNOVEL_ALLOW_LIVE_TEST !== '1') {
  let st = null;
  try { st = await (await fetch(BASE + '/api/status')).json(); } catch {}
  // 连不上就只在「8788 这个默认端口」上按正在用处理（那是最可能是用户实例的情况）；
  // 别的端口连不上说明实例没起来，让后面的请求自己报错，别拿守卫掩盖真正的问题。
  if ((st && st.isolated !== true) || (!st && PORT === 8788)) {
    console.error(`❌ 拒绝在 ${PORT} 上跑冒烟测试：这个实例用的是真实数据目录${st ? `（${st.dataDir}）` : '（端口 8788 按正在用处理）'}，`);
    console.error('   本脚本的 /api/stash 会把测试正文写进它的 draft.txt，覆盖你正在写的草稿。');
    console.error('   正确用法：$env:DSNOVEL_DATA_DIR="$PWD\\out\\tmpdata"; $env:DSNOVEL_PORT=8800; node server.mjs');
    console.error('             然后：node smoke.mjs 8800');
    console.error('   或者一条命令全跑：node e2e.mjs（临时端口 + 临时数据目录，不碰你的文件）');
    console.error('   （确实要在真实实例上跑：设环境变量 DSNOVEL_ALLOW_LIVE_TEST=1）');
    process.exit(2);
  }
}
const fs = await import('node:fs');

const post = async (p, body) => {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
};
const get = async (p) => (await fetch(BASE + p)).json();
const line = (s) => console.log(s);
let fail = 0;
const ok = (cond, msg) => { line((cond ? '  ✅ ' : '  ❌ ') + msg); if (!cond) fail++; };

// ---------- 1. 检测接口 ----------
line('\n[1] /api/check 检测');
const NATURAL = `我把烟摁灭在窗台上，外头雨还没停。
“你真打算去？”老周把伞往我这边偏了偏。
我没吭声。去不去，其实由不得我。`;
const AI = `他缓缓地抬起头，目光仿佛穿透了时光，嘴角勾起一抹意味不明的弧度。
窗外的雨丝似乎也在诉说某种无声的哀愁，他的心中不禁涌起一股复杂的情绪。
这一刻，他仿佛看到了命运的轮廓在眼前缓缓展开，一切都似乎变得格外清晰。`;
const cN = await post('/api/check', { text: NATURAL });
const cA = await post('/api/check', { text: AI });
ok(typeof cN.score === 'number' && typeof cA.score === 'number', `自然文 score=${cN.score}（${cN.level}） AI 腔 score=${cA.score}（${cA.level}）`);
ok(cA.score > cN.score, 'AI 腔分数应高于自然文');
ok(Array.isArray(cA.spans) && cA.spans.length > 0, `高亮 span ${cA.spans.length} 个，例：${(cA.spans[0]||{}).text}`);
ok(Array.isArray(cA.units) && cA.units.length > 0, `命中段落 ${cA.units.length} 段`);

// ---------- 2. 空文本 ----------
const cEmpty = await post('/api/check', { text: '   ' });
ok(cEmpty.score === 0 && cEmpty.level === 'clean', '空文本返回 score=0 / clean');

// ---------- 3. 生成提示词 ----------
line('\n[2] /api/prompt 生成免 Key 提示词');
const samplePath = process.argv[3];
const text = samplePath && fs.existsSync(samplePath) ? fs.readFileSync(samplePath, 'utf8').replace(/^\uFEFF/, '') : AI + '\n' + AI + '\n' + AI;
const pr = await post('/api/prompt', { text, mode: 'deslop', minScore: 1.5, max: 40 });
ok(pr.ok === true, `ok=${pr.ok} 模式=${pr.mode} 选改 ${pr.selectedLines.length} 段`);
ok(pr.prompt && pr.prompt.text && pr.prompt.text.length > 100, `提示词 ${pr.prompt.chars} 字符，含系统提示=${pr.prompt.text.includes('【系统提示】')}`);
ok(pr.prompt.estIn > 0 && pr.prompt.baselineIn > 0, `估算输入 ${pr.prompt.estIn} tokens，整篇基线 ${pr.prompt.baselineIn} tokens，省 ${pr.prompt.savedPct}%`);
ok(pr.savings.sentWords > 0 && pr.savings.sentWords <= pr.savings.totalWords, `只送 ${pr.savings.sentWords}/${pr.savings.totalWords} 字`);
ok(typeof pr.prompt.text === 'string' && pr.prompt.text.includes('JSON'), '提示词里带输出契约（要求回 JSON）');

/* ------------------------------------------------------------------ *
 * 4. 贴回假 JSON → 回填
 * 契约：两种模式都回 [{"i":段落编号,"t":"改写后的整段"}]
 * ------------------------------------------------------------------ */
line('\n[3] /api/apply 贴回 JSON 并回填（用假回复）');
const analyze = (await import('./lib/core/analyze.mjs')).analyze;
const buildUnits = (await import('./lib/core/patch.mjs')).buildUnits;
const units = buildUnits(text, { spans: analyze(text).spans });
const byLine = new Map(units.map((u) => [u.line, u]));

// 模拟模型：删掉 AI 味词、拆短句，让词密度掉下来
function humanize(t) {
  return t
    .replace(/(缓缓地?|微微地?|轻轻地?|逐渐|早已|顿时|瞬间|顷刻)/g, '')
    .replace(/仿佛/g, '像')
    .replace(/似乎/g, '')
    .replace(/不禁/g, '')
    .replace(/宛如/g, '像')
    .replace(/格外|分外|尤为/g, '很')
    .replace(/无法言喻|难以言喻|莫可名状/g, '说不上来')
    .replace(/涌起一阵/g, '有点')
    .replace(/[，。]?(那是|这是)([^。，]{2,10})(。|，)/g, '$2。')
    .replace(/意味不明的弧度/g, '')
    .replace(/氤氲/g, '飘')
    .replace(/眸子/g, '眼睛')
    .replace(/\s+/g, ' ')
    .trim();
}

let reply;
const fakes = pr.selectedLines.map((ln) => {
  const u = byLine.get(ln);
  const t = humanize(u ? u.text : '') || '他抬起头，看了我一眼。';
  return { ln, t };
});
reply = JSON.stringify(fakes.map((f) => ({ i: f.ln, t: f.t })));
ok(Array.isArray(pr.pairs) && pr.pairs.length === pr.selectedLines.length, `骨架给了 ${pr.pairs?.length} 个段号（供「贴回来」填 t）`);
const ap = await post('/api/apply', { text, reply, mode: 'deslop', minScore: 1.5, max: 40 });
ok(ap.ok === true, `回填 ok=${ap.ok}` + (ap.ok ? '' : ` code=${ap.code} msg=${ap.message}`));
if (ap.ok) {
  ok(ap.applied.length > 0, `采纳 ${ap.applied.length} 段，拒绝 ${ap.rejected.length} 段（${ap.rejected.map(r=>r.why).join(',') || '无'}）`);
  ok(ap.after.score <= ap.before.score, `AI 味 ${ap.before.score} → ${ap.after.score}（必须不升高）`);
  ok(ap.text !== text && ap.text.length > 10, `回填后文本 ${ap.text.length} 字符（原 ${text.length}）`);
  ok(ap.afterDetail && Array.isArray(ap.afterDetail.spans), `回填结果带新的高亮数据（${ap.afterDetail.spans.length} 个 span）`);
}

// ---------- 5. 非 compact 契约（单元编号）也要能回填 ----------
line('\n[3b] 单元编号契约回填');
const pr2 = await post('/api/prompt', { text, mode: 'deslop', minScore: 1.5, max: 3, noCompact: true });
if (pr2.ok && !pr2.compact) {
  const f2 = pr2.selectedLines.map((ln) => ({ i: ln, t: humanize(byLine.get(ln).text) }));
  const ap2 = await post('/api/apply', { text, reply: JSON.stringify(f2), mode: 'deslop', minScore: 1.5, max: 3 });
  const unknown = (ap2.rejected || []).filter((r) => r.why === 'unknown_unit');
  ok(ap2.ok === true && unknown.length === 0 && ap2.applied.length > 0,
    `单元编号契约：选改 ${pr2.selectedLines.length} 段 → 采纳 ${ap2.applied?.length}，拒绝 ${ap2.rejected?.length}（${ap2.rejected?.map(r=>r.why).join(',')||'无'}，无 unknown_unit）`);
  ok(ap2.after.score <= ap2.before.score, `单元编号回填后 AI 味 ${ap2.before.score} → ${ap2.after.score}`);
} else {
  ok(true, `（本样例下 compact 更省，跳过单元编号契约：compact=${pr2.compact}）`);
}

// ---------- 5b. 长度护栏：太短/太长应被拒 ----------
line('\n[3c] 长度护栏');
const u0 = units.find((u) => u.line === pr.selectedLines[0]);
const tooShort = u0.text.slice(0, 2);
const apShort = await post('/api/apply', { text, reply: JSON.stringify([{ i: u0.line, t: tooShort }]), mode: 'deslop', minScore: 1.5, max: 40 });
ok(apShort.rejected.some((r) => String(r.why).startsWith('too_short')) || apShort.unmatched > 0,
  `过短改写被拒：${apShort.rejected.map(r=>r.why).join(',') || '（相似度配对没对上）'}`);
const apLong = await post('/api/apply', { text, reply: JSON.stringify([{ i: u0.line, t: u0.text.repeat(6) }]), mode: 'deslop', minScore: 1.5, max: 40 });
ok(apLong.ok === true && apLong.rejected.some((r) => String(r.why).startsWith('too_long')), `过长改写被拒：${apLong.rejected.map(r=>r.why).join(',')}`);

// ---------- 5c. 纯字符串数组（别的模型可能不守编号契约）也要能回填 ----------
line('\n[3d] 纯字符串数组回退到相似度配对');
const apStr = await post('/api/apply', { text, reply: JSON.stringify(fakes.slice(0, 3).map((f) => f.t)), mode: 'deslop', minScore: 1.5, max: 40 });
ok(apStr.ok === true && apStr.applied.length > 0, `字符串数组回填：采纳 ${apStr.applied?.length} 段，未对上 ${apStr.unmatched}`);
ok(apStr.after.score <= apStr.before.score, `字符串数组回填后 AI 味 ${apStr.before.score} → ${apStr.after.score}`);

// ---------- 5. 容错 ----------
line('\n[4] 容错');
const bad = await post('/api/apply', { text, reply: '我改好了，你看看！', mode: 'deslop' });
ok(bad.ok === false && bad.code, `非 JSON 回复被拒：code=${bad.code}`);
const markdown = await post('/api/apply', { text, reply: '```json\n' + JSON.stringify(fakes.slice(0, 2).map((f) => (pr.compact ? f.t : { i: f.ln, t: f.t }))) + '\n```', mode: 'deslop', minScore: 1.5, max: 40 });
ok(markdown.ok === true, '```json 包裹的回复能解析');
const missing = await post('/api/save', {});
ok(missing.ok === true, 'save 无参数时写默认 result.txt');

// ---------- 6. 自动暂存 / 快照 ----------
line('\n[4b] 暂存与历史快照');
ok((await post('/api/stash', { text })).ok === true, '暂存当前正文');
const d1 = await get('/api/draft');
ok(d1.text === text, `读回暂存内容（${d1.text.length} 字符）`);
ok(Array.isArray(d1.snapshots), `快照清单可读（${(d1.snapshots || []).length} 份）`);
const snaps = d1.snapshots || [];
if (snaps.length) {
  const one = await post('/api/snapshot', { file: snaps[0].file });
  ok(one.ok === true && typeof one.text === 'string', `能读回快照 ${snaps[0].name}`);
} else {
  ok(true, '暂无快照（5 分钟节流，符合预期）');
}
const outside = await post('/api/snapshot', { file: 'C:\\Windows\\win.ini' });
ok(outside.ok !== true, '拒绝读 backups/ 之外的任意文件');

// ---------- 7. 费用明细 ----------
line('\n[5] 费用明细账本');
const us = await get('/api/usage');
ok(us.ok === true, '读得到费用明细');
ok(us.all && typeof us.all.calls === 'number' && typeof us.all.cost === 'number',
  `累计：${us.all?.calls} 次调用 / 输入 ${us.all?.input} tokens / ${(us.all?.cost ?? 0).toFixed(4)} 元`);
ok(us.session && typeof us.session.calls === 'number', `本次运行：${us.session?.calls} 次调用`);
ok(Array.isArray(us.entries) && Array.isArray(us.days) && Array.isArray(us.modes), '明细/按天/按动作三个清单都在');
ok(typeof us.ledgerCount === 'number' && typeof us.file === 'string', `流水文件 ${us.file}`);
// 白花钱统计：界面靠这两个数决定要不要显示「其中 N 次改写一个字都没落地」。
// 计次口径 = 流水里「applied=0 且记了 why」的行数（旧流水没有 why，不算白花钱）。
const wantWasted = us.entries.filter((e) => e.kind === 'rewrite' && !e.applied && e.why).length;
ok(typeof us.all.wastedCalls === 'number' && typeof us.all.wastedCost === 'number',
  `白花钱：${us.all.wastedCalls} 次 / ${(us.all.wastedCost ?? 0).toFixed(4)} 元`);
if (us.entries.length === us.ledgerCount) {
  ok(us.all.wastedCalls === wantWasted, `白花钱计次与流水一致（${wantWasted} 条没落地的流水）`);
} else {
  ok(true, `流水 ${us.ledgerCount} 条、只回了 ${us.entries.length} 条，跳过计次一致性核对`);
}
ok(us.price === null || (us.price.price && (us.price.by === 'model' || us.price.by === 'provider')),
  us.price ? `单价来源：${us.price.by} → ${us.price.key}` : '当前模型不在价目表（返回 null，界面会提示）');
// 账本条目字段齐全（界面表格靠这些列）
const last = us.entries[0];
if (last) {
  ok(['t', 'kind', 'input', 'output', 'cached', 'cost', 'priced'].every((k) => k in last),
    `最近一条明细字段齐全（${last.kind} ${last.model || '?'} 输入 ${last.input} 输出 ${last.output}）`);
} else {
  ok(true, '还没有调用过模型，账本为空（符合预期）');
}
// 清空「本次运行」而不动流水：浏览器回归紧接着要读这张账本，别在这里清掉别人的记录
const rs = await post('/api/usage/reset', { scope: 'session' });
ok(rs.ok === true && rs.session.calls === 0, '清空本次运行计数成功（流水保留）');
ok((await get('/api/usage')).all.calls === us.all.calls, '清 session 不影响累计流水');

line(fail ? `\n❌ ${fail} 项失败` : '\n✅ 全部通过');
process.exit(fail ? 1 : 0);
