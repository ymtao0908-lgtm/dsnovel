# dsnovel —— 中文小说「去 AI 味」工具链

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20.11-brightgreen.svg)](https://nodejs.org)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue.svg)](package.json)
[![Tests](https://img.shields.io/badge/tests-192%20passing-brightgreen.svg)](#测试)

**[▶ 在线试试](https://ymtao0908-lgtm.github.io/dsnovel/)** —— 不用装任何东西，打开就能贴正文看分数。

![30 秒演示：贴入示例 → 检测 → 高亮与分项（动图为网页版真实操作）](docs/demo.gif)

<sub>动图：网页版真实操作三步（贴入 → 检测 → 高亮与分项；样例 1252 字 / 12 段 / 81 处命中）。</sub>

<img src="docs/screenshot.png" width="900" alt="dsnovel 界面：左边正文被标出 AI 味片段，右边是分数与诊断">

<sub>上图为真实运行截图（同一段文字：97 分 / 重度）。</sub>

本地打分，只把 AI 味最重的几段发给模型改写，其余原文逐字不动。

**English** — Chinese web-fiction runs through a local detector before it ever costs a token: it scores "AI flavour" 0–100 from stock-phrase density and structural patterns (uniform sentence length, every paragraph closing on a lyrical line, triple parallelism, emotion stated instead of shown) and pinpoints the offending passages. Only those passages go to a model — long chapters send out about **17%** of their text, the rest is copied back verbatim. Zero dependencies, needs Node and nothing else. **[Try it in the browser — no install, no upload](https://ymtao0908-lgtm.github.io/dsnovel/).**

零依赖，只要有 Node。不用 key 也能先看「哪儿像 AI 写的」。

```bash
git clone https://github.com/ymtao0908-lgtm/dsnovel.git && cd dsnovel
node cli.mjs check  稿子.txt          # 只打分、不改，不花 token
node cli.mjs deslop 稿子.txt --dry-run # 看会改哪几段、省多少 token
node cli.mjs deslop 稿子.txt          # 真改，回填后原文其余部分不动
node cli.mjs deslop 稿子.txt --rounds 3 # 最多迭代 3 轮（分数不再下降会自动提前停）
```

**不想装任何东西？** 直接打开 [`web/dsnovel-web.html`](web/dsnovel-web.html) —— 单文件网页版，双击就能用，打分完全在你的浏览器里跑，文字不上传。

也带一个**功能完整的本地网页工作台**（`app/`）：粘正文、看高亮、生成提示词、回填、改完看分数。
也可以一次点选「2 轮 / 3 轮」连续改写——每轮基于上一轮成稿重新分析，分数不再下降会自动提前停。

---

## 它解决什么问题

网文的「AI 味」不是错别字，而是**统计特征**：某些词出现频率过高、句式长度过于整齐、
每段都以抒情句收尾、排比三连、情绪直给、人物人人金句。人眼读着「假」，但很难指出具体哪一句。

| 步骤 | 做什么 | 花不花 token |
|---|---|---|
| ① 检测 | 按词库密度 + 结构模式算出 0~100 的 **AI 味分数**，定位到具体片段 | 不花，纯本地 |
| ② 选段 | 只挑分数最高的若干段（受 `--max` 段数 / `--budget` 字数限制） | 不花 |
| ③ 改写 | 把**选中的段**（+ 少量上下文）发给模型，取回改好的段落回填原文 | 花，只花在刀刃上 |

关键点：**原文其余部分逐字不动**。模型无权重写整章，因此不会出现「改完人物名字变了 /
剧情细节漂了」这类事故。实测长章节只送出约 **17%** 的文字。

## 安装

```bash
node --version    # 建议 >= 20.11（用到 import.meta.dirname）
git clone https://github.com/ymtao0908-lgtm/dsnovel.git && cd dsnovel
```

零 npm 依赖。要改写的功能需要一个模型的 key（DeepSeek / OpenAI / Gemini / Claude，
或任意 OpenAI 兼容端点），填进 `config.json` 或用环境变量。

## 命令行

```
node cli.mjs check  <文件...>                     # 只看不改：打分 + 列出该改的片段
node cli.mjs deslop <文件...>                     # 去 AI 味
node cli.mjs expand <文件...>                     # 扩写：把太薄的段落扩到 1.6~2.2 倍
node cli.mjs hook   <文件...>                     # 加钩子：给章末/段尾补悬念
node cli.mjs diff   <原文> <改后>                  # 对比两稿的分数变化
node cli.mjs providers                            # 看支持哪些 provider
node cli.mjs cost --provider deepseek --in 4000 --out 1000   # 事前算钱
node cli.mjs --help
```

常用开关：`--dry-run`（只算不改）、`--max N`（最多改几段）、`--budget N`（送出字数上限）、
`--provider`、`--model`、`--temperature`、`--json`。

## 网页演示（零安装，推荐先试）

```bash
open web/dsnovel-web.html      # macOS
start web\dsnovel-web.html     # Windows
```

单文件、无外部依赖、纯前端。可以用鼠标把 `.txt` 拖进去，也可以点页面上的
「试一段 AI 味重的」和「试一段自然的」直接对比效果（实测同一套引擎：
AI 味样例 97 分，自然样例 5 分）。

**它还能直接帮你改，不用填 key**：点「复制改写提示词」，会生成一段只包含
「AI 味最重的几段 + 少量上下文」的指令，复制后粘到任意 AI 对话框（DeepSeek / 豆包 /
Claude / ChatGPT）里发出去，模型按契约返回 JSON，再贴回来就是改好的稿。长稿只送出
一小部分正文，其余段落只给骨架，模型改不到你没让它动的地方。

它和 CLI 用的是**同一份打分代码**——`web/dsnovel-web.html` 由
`node tools/build-web.mjs` 从 `lib/` 直接拼接生成，`test/web-parity.test.mjs`
会用全部样例对拍，差一分就报错。所以网页版和命令行的分数永远一致。

> 网页版只做**检测**（打分 + 高亮 + 建议）。真正「只把命中段落发给模型改写」
> 那一步需要模型 key，在 CLI 或 `app/` 里做。

## 网页工作台（可选）

```bash
cd app && node server.mjs      # 打开 http://127.0.0.1:8788
```

Windows 上直接双击 `app/启动.cmd`。界面里能做：实时高亮、勾选要改的段、生成提示词、
回填、费用明细、一键文字体检（纯本地修标点/空格/引号，不花 token）、白天/夜间配色。
没有稿子的话，空编辑器上直接点「试一段 AI 味重的 / 试一段自然的 / 全部样例…」，
15 条真实语料（6 条 AI 味重 + 9 条自然）载入即出分；`Ctrl+K` 打开命令面板，
打字就能找到所有操作（检测、样例、快照、拆章、替换、夜间……）；命中段点「定位」直接滚到正文那一行并整段选中；段号按「第几段」（空行不算）显示，与字数统计的段落数一致；
参数与模式刷新后仍记得；所有确认框/输入框都是页内弹窗，不再用浏览器原生 `prompt/confirm`
（原生弹窗会卡住整个渲染进程，嵌入壳和自动化里尤其明显）。
工作台的详细说明见 [`app/说明.md`](app/说明.md)。

## 测试

```bash
node --test test/detect.test.mjs test/patch.test.mjs test/roundtrip.test.mjs
node test/mock-llm.selftest.mjs          # 本地 mock 模型自检，不联网不花钱
node tools/calib.mjs                     # 全部样例分数表（校准证据）
node tools/build-web.mjs                 # 重新生成单文件网页版
node tools/make-shot.mjs                 # 重截 README 那张图（需本机有 Edge/Chrome）
node --test test/web-parity.test.mjs     # 网页版与 CLI 分数一致性对拍
node --test test/e2e-cli.test.mjs        # deslop 全链路（本地假模型，不联网不花钱）
node tools/test-all.mjs                  # 一次跑完引擎 + 工作台全部 192 项
node --test test/perf.test.mjs           # 50 万字性能 + 打分基线
node --test test/short-text.test.mjs     # 短文本不该被判中度（样本量门槛）
node --test test/wording.test.mjs        # 面向人的文案必须是中文、干净档不能说「优先删改」
```

`roundtrip.test.mjs` 钉住一条不变量：`analyze(改后).score <= analyze(原文).score` ——
即「重写必须降分，且不能把干净文改脏」。

## 目录结构

```
dsnovel/
├─ cli.mjs                 命令行入口（check/deslop/expand/hook/diff/providers/cost）
├─ lib/
│  ├─ providers.mjs        多 provider 适配 + 重试 + 记账（零依赖 fetch）
│  ├─ lexicon.data.mjs     词库数据（分类，每条带 weight）
│  └─ core/
│     ├─ segment.mjs       分段/分句/对白提取/字数统计
│     ├─ rules.mjs         打分规则：词库密度 + 结构模式 → penalty → score
│     ├─ analyze.mjs       analyze(text, opts) 对外唯一入口
│     └─ patch.mjs         选段、构造 prompt、解析返回、倒序回填
├─ app/                    本地网页工作台（零依赖，功能完整）
├─ web/dsnovel-web.html    单文件网页演示（零安装，只做检测）
├─ test/                   127 个用例（另有工作台 65 个） + mock LLM + 15 篇样例
└─ tools/                  校准与调试小工具
```

## 可选：让模型判「规则判不准」的那三项

规则层能数词、能量句长、能抓模板连发，但有三件事它做不准：

| 项 | 为什么规则不行 |
|---|---|
| **说明文腔** | 「这个世界分为三层…」在讲设定，「雷云翻涌如沸」是画面。两者都没有动作词，正则分不开。 |
| **注水** | 同样一段写景，有的是氛围，有的是凑字数。 |
| **直说（tell）** | 「她很悲伤」和「她删了聊天记录」的区别，规则看不出来。 |

这三项试过用正则做，调了三版全失败（会把正常描写误判成设定说明，或者反过来），
所以做成**可选**的一步：

```bash
node cli.mjs check  稿子.txt --deep   # 只诊断
node cli.mjs deslop 稿子.txt --deep   # 诊断 + 把模型发现的段落直接纳入改写
```

**`deslop --deep` 是「诊断」到「治疗」的那一步**：纯设定说明这类段落，
规则给的分很低（实测每段 1.0，而 `--min-score` 默认 1.5），
所以不加 `--deep` 时一段都选不中、什么也不改；加了之后模型把它们顶进候选，
真的会被改写。对比：

| | 选改段落 | 结果 |
|---|---|---|
| 不加 `--deep` | 0 段 | 什么都没改 |
| 加 `--deep` | 1 段 | 采纳 1 段 |

有 API key 才会跑。它只送**规则层已经标出的可疑段落**（最多 12 段、每段最多 400 字），
一次调用判完三项，只打分和给理由，**一个字都不改你的正文**。

没有 key、模型超时、回复格式不对 —— 任一情况都自动跳过，
本地规则结果照常给。这一层是**加法**，不是依赖。

示例输出：

```
语义判断（模型看的，规则看不出来的那类）：
  * 说明文腔偏重（8/10）：这段在讲设定，不是在写事。把设定拆进人物的观察或对话里
    ｜例：「这个世界分为三层。第一层是普通人的世界。……」（在讲设定）
  （最高分：说明文腔 8/10 ｜ 注水 1/10 ｜ 直说 0/10；模型 ...）
```

## 已知边界（务必知道）

- **它不是 AIGC 检测规避器**。分数低 ≠ 任何检测平台判定通过。目标是**让读者读着不像 AI 写的**。
- **不要用同义词替换器那一套**。只换词不改句式，骗得过词频统计，骗不过人眼。
- **`--temperature` 别调低**（建议 0.9~1.0）。低温让输出更「整齐」，正好跟目标相反。
- **短篇（< 800 字）省不了 token**。系统提示是固定成本，CLI 会如实打印「多 X%」。
- **模型可能不守契约**（返回 markdown 包裹、加解释）。`parsePatches()` 尽力抠 JSON，
  抠不出来就在报告里写明并**保持原文不动**，不会写坏文件。
- 词库是中文网文向的，**换语种需要重做词库**。
- 分数阈值是在仓库自带 15 篇样例上校出来的经验值；题材偏门时用 `tools/calib.mjs` 重新校准。

## 人工自查清单（工具之外，改稿时盯这 7 条）

1. **高频词刷屏** — 仿佛/似乎/缓缓/微微/轻轻/淡淡/不禁/一抹/一丝/眸子/眼底/嘴角勾起/氤氲/涟漪/宛如/深邃/五味杂陈/难以言喻/这一刻/命运的齿轮
2. **句式过于工整** — 每段都是 3~4 句、长短一致 → 插一句 3 字短句，或写一段 6 行长段
3. **排比三连** — 「是信念，是执念，是宿命」→ 留一句，删两句
4. **段尾拔高** — 每段都用抒情/哲理句收尾 → 让段落停在动作或对白上
5. **情绪直给** — 「他感到一阵恐惧」→ 改成身体反应、手上的动作、对白
6. **信息平均分配** — 没有闲笔，每句都在推剧情 → 加一句没用的细节（茶凉了、鞋上有泥）
7. **人人金句** — 每个角色都会讲哲理 → 让人物说错话、说废话、说半句

## License

MIT。词库与样例为原创，可自由修改。