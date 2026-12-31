> 这份是设计说明与实现细节（打分公式、省 token 原理、规则层）。
> 上手请看根目录 [README.md](../README.md)。

# dsnovel —— 零依赖中文小说「去 AI 味」工具链

一句话：**本地跑，不要 Key 也能用；要润色时只把「AI 味最重的那几段」发给模型**，所以比「整章丢给 AI 重写」省掉大半 token，同时不让模型乱动你已经写好的部分。

```
node cli.mjs check  <文件...>                    # 只看不改：给每篇打 AI 味分数 + 列出该改的片段
node cli.mjs deslop <文件...>                    # 去 AI 味：挑命中段落发给模型，回填成稿
node cli.mjs expand <文件...>                    # 扩写：把太薄的段落扩到 1.6~2.2 倍
node cli.mjs hook   <文件...>                    # 加钩子：给章末/段尾补悬念
node cli.mjs diff   <原文> <改后>                 # 对比两稿的分数变化与已消失的高危片段
node cli.mjs providers                           # 看支持哪些 provider、各自默认模型
node cli.mjs cost --provider deepseek --in 4000 --out 1000   # 事前算钱
node cli.mjs --help
```

全程零 npm 依赖，只需要 Node（开发环境 Node v24.19.0；用到 `import.meta.dirname`，**建议 Node ≥ 20.11**）。

---

## 1. 它解决什么问题

网文的「AI 味」不是错别字，而是**统计特征**：某些词出现频率过高、句式长度过于整齐、每段都以抒情句收尾、排比三连、情绪直给、人物人人金句。人眼读着「假」，但很难指出具体哪一句。

本工具做三件事：

| 步骤 | 做什么 | 花不花 token |
|---|---|---|
| ① 检测 | 按词库密度 + 结构模式算出 0~100 的 **AI 味分数**，并定位到具体片段 | 不花，纯本地 |
| ② 选段 | 只挑分数最高的若干段（受 `--max` 段数 / `--budget` 字数限制） | 不花 |
| ③ 改写 | 把**选中的段**（+ 少量上下文）发给模型，取回改好的段落回填原文 | 花，但只花在刀刃上 |

关键点：**原文的其余部分逐字不动**。模型无权重写整章，因此不会出现「改完人物名字变了 / 剧情细节漂了」这类事故。

## 2. 打分是怎么算的

`lib/core/rules.mjs`，纯本地词库 + 正则，无模型参与。

- **分数语义**：`score` 0~100，**越高越像 AI 生成文本**。`0` = 干净，`100` = 满屏 AI 腔。
- **分级**：`>= 70` heavy（重度）｜`>= 45` medium（中度）｜`>= 20` light（轻度）｜`< 20` clean。
- 六个分项加权求和，每项用饱和函数而非线性累加，避免「命中 500 次 = 爆表」：

```js
sat(density, threshold, cap, rate) = density <= threshold ? 0 : cap * (1 - Math.exp(-rate * (density - threshold) / cap))

strong     = sat(strongPer1k, 0.8, 80, 0.8)   // 强信号词（weight ≥ 0.9：仿佛/缓缓/眸子/嘴角勾起…）
weak       = sat(weakPer1k,   3,   25, 0.6)   // 弱信号词（然而/其实/忽然…）
structure  = sat(structureDensity, 3, 55, 0.55)// 结构模式密度
uniformity = min(22, uniformity)              // 段长方差过小 = 句式太工整
punctuation= min(15, punctuation)
dialogue   = min(18, dialogueScore)           // 对白僵硬：全是完整句、没有语气词
rhythm     = rhythmPenalty(text)（≤40，样本量够才算）  // 统计层：词库里没有的词它也能看

// 八项先加权求和，再对 70 分以上做「软压缩」，避免多篇全挤在 100
raw = (strong + weak) * 1.0 + structure * 1.0 + uniformity * 1.0
    + punctuation * 0.6 + dialogue * 0.7 + rhythm * 1.0
score = raw <= 70 ? round(raw)
      : round(70 + 30 * (1 - exp(-(raw - 70) / 22)))
```

- **`rhythm` 统计层（`lib/core/style.mjs`）**：只看结构统计量，不看词表。七个特征——
  相邻句长差（`adjRatio`）、段落长度变异（`paraCv`）、相邻段字数差（`paraAdjRatio`）、
  句首两字多样性（`openerDiv`）、了/的比（`leRatio`）、句长种类占比（`uniqLenRatio`）、
  4-gram 重复率（`rep4`）。样本量门槛是「≥12 句、≥4 段、≥300 字」，不够一律不计分
  （短文本不该被统计量判刑，`test/short-text.test.mjs` 守着）。
  为什么要有这层：把 6 篇 slop 的词库命中整段换成中性填充后，旧引擎从 67~83 掉到
  29~45，**一篇都判不回 slop**；加上统计层后，换词之后仍全部 ≥60（见下「换词规避」）。
  这是「用词」与「节奏」两条独立的证据线，检测平台普遍也是按 困惑度/突发性/词汇丰富度
  这类统计特征看，无模型可跑的本地版本用的是它们的手算代理。

**校准证据**（`node tools/calib.mjs`，本仓库自带样例）：

```
slop-xuanhuan.txt    97 heavy     slop-xianxia.txt     93 medium
slop-kehuan.txt      96 heavy     slop-wuxianxian.txt  93 medium
slop-dushi.txt       93 heavy     slop-yanqing.txt     91 medium
                                 ^ 6 篇刻意写满 AI 味的阳性样例，min = 91（要求 ≥ 60）
CONTROL-natural-kouyu.txt  5 clean  ^ 自然口语对照，max = 5（要求 ≤ 25）
其余 8 篇正常题材样例          13~30  ^ 中性档，判为「文笔偏自然」
```

**词库被换掉之后还认不认得出**（`node ../ab/run-ab.mjs ../ab/engB` 口径）：

| 指标 | 旧版（只有词库+结构） | 现在（+统计层） |
|---|---|---|
| 6 篇 slop 最低分 | 67 | 91 |
| 关掉词库后 slop 最低分 | 33 | 61 |
| 把词库命中整段换成中性填充后仍 ≥60 | **0 / 6** | **6 / 6** |

分数是**相对指标**，不是「AIGC 检测通过率」。用它看趋势（改前 97 → 改后 40 是实打实的改善），不要拿它去跟任何检测平台对赌。

## 3. 省 token 的两个关键设计

### 3.1 只发命中段落，不发全文

`lib/core/patch.mjs` 把原文切成「单元」（**单元 id 就是段落序号**），并构造 prompt：

```
【附近段落骨架（行号|段落开头；… 表示中间省略的段落）】   ← 让模型知道上下文走向
  5| 第2段：他把碗放下，起身走了出去…
…（省略 50 段）
109| 第54段：夜色如墨，缓缓地笼罩了…

【需要改写的段落，共 2 段】
（下一段（第 2 行附近），仅供衔接，不要返回）第1段：……
--- 单元 0（第 1 行，原 23 字）---
第0段：夜色如墨，缓缓地笼罩了整座城……
```

三个省钱细节：

1. **骨架是「窗口」不是整篇**：只显示命中段 ±1~3 段，中间用 `…（省略 N 段）` 折叠。命中段越多，窗口越窄。
2. **同一段不付两遍钱**：已经作为正文块或「上一段/下一段」送过的段落，不再重复出现在骨架里。
3. **契约极简**：强制模型只回 `[{"i": 单元号, "t": "改写后整段"}]`，不给解释、不给 diff、不给 markdown 包裹 —— 输出 token 也砍掉一大截。

实测（`--dry-run` 能自己复现）：4810 字 / 135 段的长章，命中 96 段、选改 18 段，**只送 826 字（17.2%）**，prompt 3730 tokens vs「整篇原样丢给模型」5138 tokens → 省 27.4%。短篇（< 800 字）反而可能更贵，因为系统提示是固定成本 —— CLI 会直接把这句话打出来，不藏着。

### 3.2 `--compact`：整篇混排

命中面很大时（比如 17 段里命中 10 段），骨架 + 单元反而啰嗦。此时用整篇原样贴出、命中段打标记：

```
--- 要改的段落 0（第 1 行）---
夜色如墨，缓缓地笼罩了整座青云城……
（不要改）第 5 行
他把碗放下，起身走了出去……
```

模型只回**改写后整段文本的字符串数组**（不带编号），本地用 `similarity()`（中文 bigram Jaccard）贪心对回原文段落。**默认自动二选一**：两版 prompt 都生成，取字符数更小的那版。用 `--compact` / `--no-compact` 可强制。

### 3.3 预算与上限

| 参数 | 默认 | 说明 |
|---|---|---|
| `--budget` | 6000 | 单次最多送出多少字（原文口径） |
| `--max` | 40 | 单次最多改多少段 |
| `--min-score` | 1.5 | 段落分低于此值不入选 |

选段按 `spanScore` 从高到低取，直到撞上段数或字数上限。

## 4. Provider 接入（`lib/providers.mjs`，零依赖）

支持 `deepseek` / `gemini` / `claude` / `openai`（以及任何 OpenAI 兼容网关，给 `--base-url` 即可）。Key 走两条路，**二选一即可**：

1. 环境变量：`DEEPSEEK_API_KEY` / `GEMINI_API_KEY` / `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`
2. 手填：`--key <key>`（**命令行里带 key 会留在 shell history 里，长用建议走环境变量**）

默认模型：`deepseek-chat`（`https://api.deepseek.com/v1`）｜`gemini-2.5-pro`｜`claude-sonnet-4-5`｜openai 需显式 `--base-url`。

其它：`--temperature`（默认 0.9，改写类任务建议 ≥ 0.9，低温度会让它更「整齐」）、`--max-tokens`、`--timeout`。重试策略内置（默认 2 次，指数退避），`UsageMeter` 会把每次调用的输入/输出/缓存命中/耗时/估算费用记账，命令结束打印账单。

```js
import { callLLM, resolveProvider } from './lib/providers.mjs';

const { content, usage } = await callLLM(
  [{ role: 'user', content: '把这段改得像人写的：……' }],
  { provider: 'deepseek', temperature: 0.95 }
);
console.log(usage); // { input, output, cached, provider, model }
```

**没有 Key 也能完整测试**：仓库自带 mock LLM（`test/mock-llm.mjs`），它认识三种 prompt 契约并做确定性的 `deAiText()` 改写。

```bash
node test/mock-llm.mjs --port 8123 &          # 或另开一个窗口
node cli.mjs deslop test/samples/slop-xuanhuan.txt \
  --provider deepseek --key sk-mock --base-url http://127.0.0.1:8123/v1 --yes
```

## 5. 输出文件

- 成稿：`<原名>.fixed.txt`（`expand`/`hook` 同理 `<原名>.expanded.txt` / `<原名>.hooked.txt`）
- 报告：`<原名>.<模式>.report.md`，含分数变化、采纳/拒绝的段落、被拒原因（`unknown_unit` / `duplicate_unit` / `empty_text` / `too_short` / `too_long`）、token 与费用
- `--dry-run --out x.prompt.txt`：**不调用模型**，把 prompt 落盘，方便先审再发
- `--yes`：跳过交互确认（脚本化时必须给，否则会等输入）

回填是**按 `start` 倒序替换**，所以多段改写不会偏移漂移；每段还校验改写长度比在 `0.5~3.0` 之间，越界直接拒收 —— 宁可少改，不让模型把一段改成一句话。

## 5.5 长篇怎么切

CLI 对单文件没有大小限制，但一次塞十万字进模型既慢又贵。先切块再逐块处理：

```bash
node tools/chunk.mjs 全本.txt                      # 按「第N章」切，输出 out/chunks/<书名>/
node tools/chunk.mjs 全本.txt --max 8000            # 每块最多 8000 字符 ≈ 6900 tokens
node tools/chunk.mjs 全本.txt --max 8000 --dry-run  # 先看切成几块、每块多少字，不写文件
```

输出 `0001-第一章.txt`、`0002-第二章.txt` … 外加一份 `index.md` 块清单。
然后对每个块分别跑 `check` / `deslop`。

### 真·长篇（百万字）的正确姿势

1. **先 `check` 全本**，不花一分钱，拿到每章分数分布；
2. **只对分数高的章做 `deslop`**；
3. 每章改完看 `*.report.md`，不满意就 `diff` 对比再决定留哪版。

## 6. 测试

```bash
cd dsnovel
node --test                                  # 全量：59 tests / 59 pass / 0 fail
node --test test/detect.test.mjs             # 23 个 —— 检测器单测
node --test test/patch.test.mjs              # 12 个 —— prompt 构造 / 解析 / 回填
node --test test/mock-llm.selftest.mjs       # 18 个 —— mock 自身
node --test test/roundtrip.test.mjs          #  5 个 —— 重写→复查→收敛闭环
node tools/calib.mjs                          # 样例分数表 + 目标校验（不达标 exit 1）
```

> ⚠️ Node v24 下 `node --test test/` 会报 `Cannot find module '...\dsnovel\test'`（MODULE_NOT_FOUND）。用具体文件路径，或直接在 `dsnovel/` 根目录跑 `node --test`。

样例按命名分三档，`detect.test.mjs` 里的断言跟命名绑定：

- `slop-*.txt` → **阳性档**，断言 `score >= 60`（现有 6 篇）
- `CONTROL-*.txt` → **阴性档**，断言 `score <= 25`
- 其余 → **中性档**，只断言结构合法、`spans` 能 slice 回原文、分数落在 0~100、结果稳定

`roundtrip.test.mjs` 钉住一条不变量：`analyze(deAiText(text)).score <= analyze(text).score` —— 即「重写必须降分，且不能把干净文改脏」。

## 7. 辅助工具（`tools/`）

| 工具 | 用途 |
|---|---|
| `calib.mjs` | 全部样例的分数表 + 目标校验。`--all` 连 `out/` 一起跑，`--json` 输出机器可读 |
| `debug-score.mjs` | 单篇拆解：各分项 penalty 明细 + top spans，用来回答「为什么是这个分」 |
| `why-hit.mjs` | 打印强/弱信号命中数与每千字密度、具体命中了哪些词 |
| `mkchapter.mjs` | 生成 `out/bench-chapter.txt`（4810 字/135 段，固定 seed），用于基准测试省 token 比例 |
| `chunk.mjs` | 整本小说切片：按章或按字数切成小块 + `index.md` 清单。`--max N`（默认 8000 字符）`--by chapter\|size` `--out 目录` `--dry-run` |
| `scan.mjs` | 目录批量扫描打分 |

调试时设 `DSNOVEL_TRACE=1`，`rules.mjs` 会把 `{words,strongN,weakN,strongPer1k,weakPer1k,structureDensity,uniformity,conf}` 打到 stderr。**分数对不上时先看这个**，比手算快。

## 8. 目录结构

```
dsnovel/
├─ cli.mjs                 命令行入口（check/deslop/expand/hook/diff/providers/cost）
├─ lib/
│  ├─ providers.mjs        多 provider 适配 + 重试 + UsageMeter 记账（零依赖 fetch）
│  ├─ lexicon.data.mjs     词库数据（分 body/adverbs/abstract 等类，每条带 weight）
│  └─ core/
│     ├─ segment.mjs       分段/分句/对白提取/字数统计（统一换行 + 去 BOM）
│     ├─ rules.mjs         打分规则：词库密度 + 结构模式 → penalty → score
│     ├─ analyze.mjs       analyze(text, opts) 对外唯一入口
│     └─ patch.mjs         选段、构造 prompt（骨架/compact 双模式）、解析返回、倒序回填
├─ test/                   59 个用例 + mock LLM + 样例
└─ tools/                  校准与调试小工具
```

## 9. 已知边界（务必知道）

- **它不是 AIGC 检测规避器**。别指望过朱雀之类的平台 —— 分数低 ≠ 平台判定通过，平台模型另有一套特征。这个工具的目标是**让读者读着不像 AI 写的**，不是骗检测器。
- **不要用同义词替换器那一套**。只换词不改句式，骗得过词频统计，骗不过人眼 —— 句式工整、段尾拔高、情绪直给这三个特征一个没治。
- **`--temperature` 别调低**。低温度会让模型输出更「整齐」，正好跟去 AI 味的目标相反。建议 0.9~1.0。
- **短篇（< 800 字）省不了 token**。系统提示是固定成本，命中面一大就接近全文。CLI 会如实打印「多 X%」。
- **模型仍可能不守契约**（返回 markdown 包裹、加解释）。`parsePatches()` 会尽力抠出 JSON 数组，抠不出来就在报告里写 `json_parse_failed` / `no_json_array` 并**保持原文不动**，不会写坏文件。
- 词库是中文网文向的，**换语种需要重做词库**。
- 分数阈值（60/70/45）是在本仓库这 15 篇样例上校出来的经验值，你的题材偏门时用 `calib.mjs` 重新校准。

## 10. AI 味的自查清单（人工版）

工具之外，改稿时盯这 7 条：

1. **高频词刷屏** — 仿佛/似乎/缓缓/微微/轻轻/淡淡/不禁/一抹/一丝/眸子/眼底/嘴角勾起/氤氲/涟漪/宛如/深邃/五味杂陈/难以言喻/这一刻/命运的齿轮
2. **句式过于工整** — 每段都是 3~4 句，长短一致 → 插一句 3 字短句，或写一段 6 行长段
3. **排比三连** — 「是信念，是执念，是宿命」→ 留一句，删两句
4. **段尾拔高** — 每段都用抒情/哲理句收尾 → 让段落停在动作或对白上
5. **情绪直给** — 「他感到一阵恐惧」→ 改成身体反应、手上的动作、对白
6. **信息平均分配** — 没有闲笔，每句都在推剧情 → 加一句没用的细节（茶凉了、鞋上有泥）
7. **人人金句** — 每个角色都会讲哲理 → 让人物说错话、说废话、说半句

---

**零依赖、本地优先、改哪儿由你定。** 真正有效的去 AI 味从来不是「换个词」，而是把句式、节奏和情绪表达方式换掉 —— 这个工具负责找出该动手的地方，把 token 花在那里。
