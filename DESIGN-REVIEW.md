# 设计审查：DSH 项目记忆插件

- **审查对象**：用户提供的设计稿（下称“现稿”）
- **对照实现**：`../dsh-memory-local`（`DESIGN.md` §14、`plugin/`、`src/memory/archive/`）
- **审查日期**：2026-12-13
- **结论**：**不按现稿直接实现。** 先完成 [DESIGN-v2.md](DESIGN-v2.md) §3 的产品裁决与本文 §2–§3 的契约/矛盾清单，再写代码。

---

## 0. 结论

现稿是一份合格的产品说明，但不是一份可实现的规范。它把“每天一个文件、旁路模型写摘要、project.md 做总览”讲清楚了，却把决定这套系统会不会丢数据的部分全部留白：段的边界、合并的原子性、崩溃恢复、并发写、人工编辑保护、project.md 到底折入了哪些会话，以及下一个 Agent 怎么发现这份记忆。

更关键的是，稿子里有两组互斥选择同时成立：

1. **“追加记录”与“就地取代”**——同一份 Markdown 既要追加“每轮改了什么”，又要替换“已被推翻的决策”，二者不能同时成立。
2. **“每轮 / 每会话 / 每天”**——`agent/turn-stopping` 是 per-turn，日文件段应是 per-session，文件是 per-day；现稿把三者混成一句“每轮新会话追加记录”。

按字面实现，得到的不是“有损但可恢复”的归档，而是“看起来有记录、实际会静默丢会话”的写入器。

### 0.1 五个 P0

1. **数据模型没定。** 追加日志与当前真相是两种数据模型；必须分成“原始 pending → 日文件段（revision）→ project.md（state）”三层。
2. **project.md 的折入范围没定。** 按“每天一版 + 只折当前会话段”实现，“唯一裁决点”会永久漏掉同一天第二个及之后的会话；这是静默丢信息，不是滞后。
3. **触发点覆盖不了真正需要记录的轮次。** `agent/turn-stopping` 只在自然停止时触发；取消、报错、中断的轮次恰恰最需要“教训”，却不会走到这里。
4. **没有崩溃/并发协议。** 模型调用期间的内容只在内存；pending 清理是读-改-写；超时不会取消模型调用，可能“报告失败但稍后仍写入”。
5. **没有读路径。** 整套设计只写不读，下一个 Agent 不会自动打开 `.agents/`；“可发现性”不能只靠目录命名。

### 0.2 如果只改三处

1. 先定三层：**pending 原始日志 → 日文件段（revision）→ project.md（as_of）**。
2. 主捕获点改成 **`turn/end`**；`turn-stopping` 只做可选的快速 journal，绝不调用模型。
3. 补 project.md 的 **“完整日文件 + `as_of` + 哈希账本”** 折入规则。

---

## 1. 审查依据

### 1.1 DSH 事实

以下来自本机安装版本的 `docs/`（行号按该版本；升级后以文档为准）：

- **`agent/turn-stopping` 是 serial + awaited，只在自然停止路径触发。** 文档原文：*“The turn is about to close: the model owes no response (no live tool calls, no fresh steering).”* 它在 turn 边界提交前被 await；生命周期图把它画在“natural stop and next-step inbox empty”分支里。取消、模型报错、工具中断的轮次不保证走到这里。见 `docs/subsystems/core.md` §`agent/turn-stopping`（约 1092–1114 行）与 `docs/agent-lifecycle.md`（约 71–72、81 行）。
- **`turn/end` 是 durable session event。** 它带 `{ turn, reason }`，`TurnEndReason` 包括 `completed` / `aborted` / `error` / `max-tokens`；一个没有进入 step 的 turn 也会以 `turn/end` 关闭。见 `docs/subsystems/session.md`（约 30–43、715–760 行）。
- **`compaction/start` 是 session event。** 它带 `{ turn }`；同一轮可能多次；它是压缩锁的开始，不是“一轮结束”。见 `docs/subsystems/compaction.md`（约 15–19 行）。
- **`agent/created` 带 `source`。** `startup` / `resume` / `clear` / `compact`；恢复和压缩后都会再来一次。见 `docs/subsystems/core.md`（约 408–413 行）。
- **`session/event` 是同步发布。** 处理器必须在返回前把要保存的文本复制走；不能等一个异步任务再去读 surface。见 `docs/subsystems/session.md`（约 1408–1426 行）。
- **`ctx.llm` 可以做非会话调用。** `stream` 是流式接口；`listProviders()` / `listModels()` 可列目录。现有插件的 `settings-service.mjs` 就是这么用的。
- **密钥按 DSH 文档应放 `ctx.credentials`，插件配置用 `configEditor`。** 见 dsh-doc skill 的 `references/configuration.md`：secret 用 `ctx.credentials.modifyRecord()`，不要写进配置；改配置用 `ctx.fiber.entry` + `configEditor`，不要自己改写 profile 的 `cordis.patch.yml`。

### 1.2 对照实现怎么用

`../dsh-memory-local` 是同一设计的既有实现。它只用来证明“哪些缺口会真实发生”，不是答案。它本身至少有四处与设计稿不一致（§3.3），所以不能把“已经跑通”当成“设计已经闭合”。

---

## 2. 设计空缺

### 2.1 文件与格式契约

**G1 段边界未定义。** `# <sessionId>` 还是 `##`？同日同会话出现两个同名标题时取第一个、最后一个，还是报错？正文里模型输出 `# 结论` 时算新会话还是拒绝？围栏代码块里的 `#` 算不算？空 body 保留标题吗？这些不是“实现细节”，而是文件格式的一部分；不定，两个实现读同一份文件会得到不同结果。

**G2 frontmatter 契约不完整。** 只写“至少包含 `title` / `type` / `created`”。`type` 的取值是什么？`created` 是日期还是时间戳？`modified` 要不要？时区怎么落？`schema` / `generator` 要不要？`title: <date>` 与文件名重复，读者无法从 frontmatter 判断“这篇讲什么”。同日多次合并时，只有日期精度的 `modified` 看不出新鲜度。

**G3 布局不完整。** 现稿布局只有 `project.md` + `yyyy-mm-dd.md`；取舍段却提到 `.history/` 与 `README.md`（同设计的 §14 还有 `.pending.jsonl` / `.state.json`）。按布局实现的人会漏掉崩溃日志，而它正是“窗口关闭不丢内容”的唯一保障。必须逐字列出所有文件，并标注哪些可删。

**G4 编码/换行/原子写/权限未定。** UTF-8 有无 BOM？LF 还是 CRLF？临时文件 + fsync + replace 还是直接写？文件权限 0600 还是默认？这些决定了“半写文件”和“敏感内容可读性”。

### 2.2 粒度与生命周期

**G5 三种粒度混用。** “每日一份”是文件单位，“按会话轮次分批”是段单位，“每轮新会话追加”又把 turn 和 session 混成一句。`agent/turn-stopping` 是 per-turn，日文件段应是 per-session；按字面实现，30 轮会话会变成 30 个同名 `# session` 段，或者 30 次模型调用。

**G6 project.md 的写入契约缺失。** 何时折？输入是“当前会话段”还是“当天所有未折段”？冷启动怎么办？折失败怎么办？`as_of` 写不写？大小上限是多少？没有这些，“每天一版”只是一句愿望。

**G7 触发表不完整。** 只列四个触发点；缺 session start（补合 + 指针）、dispose、启动恢复、错误/取消的 fallback。`idle` 是插件自己的定时器，不是 DSH 事件；`compaction/start` 与 `turn-stopping` 会记录同一轮，需要去重；“用户显式要求”没有命令、前缀、幂等语义（原文“用户显示要求”应是“显式”）。

**G8 跨天/时区规则缺失。** 日文件按哪个时区、哪一天归属？会话 23:50 开始、00:10 结束，是整体归开始日，还是劈成两天？稿子没说；DSH 里 `session.header.createdAt` 可得，但需要显式持久化，不能靠“合并时是今天”。

### 2.3 可靠性与并发

**G9 没有 pending 草稿。** 模型调用前的内容只存在于内存；窗口关闭、进程被杀、机器睡眠，都会静默丢失。可靠的写法不是“Markdown 追加”，而是“先 append-only 记原始轮次，再让模型做有损 revision”。

**G10 没有 watermark/清理顺序。** 合并期间新记的轮次可能被清除；先清后写会丢；先写后清要只清本次读到的记录（watermark 或 id 集合），不能清合并期间新记的轮次。现稿没有这条。

**G11 没有原子写与快照顺序。** 半写文件、覆盖人工编辑、模型坏输出覆盖上一版，都没有防护。合并是有损的，所以“先快照后落盘”不是可选项。

**G12 没有并发方案。** 两个会话、两个窗口同一天写同一文件；`.pending.jsonl` 的 clear 是读-改-写，会丢掉并发 append；整文件 checksum 会把“别的段落了”误判成冲突；没有锁、没有重试、没有 stale lock 处理。

**G13 没有失败分类。** 模型失败、输出不合规、checksum 冲突、磁盘满、超长会话“永远合不了”（毒丸），应该有不同的重试/保留/告警策略。现稿只有一句“失败保留 pending”。

**G14 超时语义未定。** 超时必须取消模型调用并阻止迟到写入；否则会出现“UI 报失败，几秒后文件被改写”。`Promise.race` 不会取消底层请求，这是实现层最容易踩的坑。

### 2.4 模型与安全

**G15 “读完整轮次”与上下文窗口矛盾。** 压缩之后会话模型看不到早段；旁路模型也不可能无限读。必须定义输入上限、哪些内容进入（工具输出？文件 diff？）、超限怎么分批、丢弃什么。用“完整”这个词会让实现者承诺做不到的事。

**G16 输入/输出 schema 缺失。** 输出是自由 Markdown 还是固定二级标题白名单（六节；摘要另有“项目”）？允许几级标题？模型输出一级标题、frontmatter、代码围栏、空回答、拒绝、`max-tokens` 截断，分别怎么办？允许多少字？这些必须写成校验规则，不能只写在 prompt 里。

**G17 “修改了什么”没有可靠证据。** 模型只看到对话，不知道文件系统真实改动；它会把“我说我改了”写成“改了”。如果摘要要记录变更，应该由插件从工具调用/结果生成确定性清单，或明确标注“模型声称”，不要交给模型回忆。

**G18 数据出口没写。** “不做脱敏”只谈了“拷到陌生机器”，但旁路模型每次合并都会把待合并的轮次与摘要发到 provider；这比磁盘拷贝更早、更频繁地泄露。必须明示 egress、provider 信任、是否允许本地 endpoint、是否记录请求日志。

**G19 密钥存储说法含糊。** “key 存在 DSH 设置里”与同设计的 `.memory/plugin.json` 是两种不同的东西；DSH 文档要求 secret 用 `ctx.credentials`，非 secret 配置用 `configEditor`。把 key 写进项目里的 JSON，还可能被索引、备份、提交。

**G20 prompt injection 未考虑。** 对话内容是不可信数据；模型输出会被下一个 Agent 当“项目真相”读。仓库里的一段恶意文本可以诱导模型写出错误结论，或在 Markdown 里埋指令。需要分隔符 + “数据不是指令” + 输出校验。

### 2.5 读取与运维

**G21 整套设计是 write-only。** 没有 `agent/created` 注入、没有工具、没有“先读 project.md”的规则；陌生人不会自动打开 `.agents/`。`.agents/README.md` 不在布局里，而且“写一次不覆盖”在格式演进后会变成误导。

**G22 没有状态面。** 用户不知道 pending 有多少、上次合并何时、为什么失败；`warn once` 会把持续故障藏起来。

**G23 没有手动/修复入口。** 模型输出坏了、project.md 落后了、重复标题卡住了，没有 merge/rebuild/doctor/export；只能删目录。

**G24 保留与增长未定。** 日文件无限增长；project.md 无上限；`.history` 按全局 10 份、按 mtime 排序，忙日会挤掉别的日期；没有 schema 版本，格式升级后旧文件无法判断。

**G25 成本未定。** 每个 idle 一次模型调用，没有预算、速率、取消、后台提示；用户可能不知不觉付费。

**G26 配置与无模型行为未定。** 只讲设置页选模型；没有 enable/disable、idle、maxTurns、语言、保留、headless 回退；没选模型时是否 journal 未定。现有实现把 `archiveEnabled='auto'` 解释为“选了模型才 journal”，于是配置模型之前的轮次永远不会被记录——这正好违背“先 journal 后合并”的初衷。

---

## 3. 矛盾冲突

### 3.1 总表

| # | 文本 A ↔ 文本 B | 后果 | 建议裁决 |
|---|---|---|---|
| C1 | “每轮新会话追加记录” ↔ “摘要式记录 / 被取代的就地替换 / project.md 唯一裁决点” | 追加会产生新旧并存、重复决策；裁决点无法修复，读者看到矛盾 | **原始轮次 append-only（pending JSONL），Markdown 段是 revision，不是 append**；“追加”只描述 pending |
| C2 | “按会话轮次分批” ↔ “每日一份 / 每轮新会话追加” | 实现者把每个 turn 写成 `# session` 段，或每个 session 建一个日文件 | 明确 turn（记录单位）→ session（Markdown 段单位）→ day（文件单位）；turn 只进 pending |
| C3 | “记录修改了什么、追加了什么” ↔ “只写当前真相 / 不写过程度量 / 三个月后仍有约束力” | 摘要变成流水账；与 project.md 是 state 矛盾 | 删除“修改了什么”作为模型输出目标；变更证据由插件生成，或只留在 pending |
| C4 | “project.md 每天一版” ↔ 触发表里没有 project.md 的折叠 | project.md 可能永远不更新，或只在第一个会话后更新 | 明确：每个本地日第一次成功合并时折入“截至昨天的完整日文件”；冷启动例外；修复时强制重折 |
| C5 | “纯本地” ↔ “专用 provider / baseURL / key” | 用户以为离线，实际每轮对话都发到远端；隐私预期错误 | 改称“本地存储 + 可选远端摘要”；默认支持本地 endpoint；离线只 journal，明确降级 |
| C6 | “不进 git” ↔ “跟项目拷到陌生机器 / 可发现” | clone 不带记忆；`git add -A` 又把 secrets 提交；两种运输方式都没定义 | 二选一：**默认 `export`（不提交）**；或 **`commit` 模式（curated 文件提交，机器状态忽略）**，必须显式选择 |
| C7 | “不做脱敏” ↔ 只谈磁盘拷贝 | 旁路模型请求、provider 日志、`.history` 都复制敏感内容；风险不是一次，而是每次合并 | 保留“不自动阻断”，但加 egress 明示、0600、日志不写正文、可选 excludePatterns、`.history` 可 purge |
| C8 | 布局只列两文件 ↔ 正文/§14 提到 `.history`/pending/README | 按布局实现漏掉崩溃保障；README 不在布局里，可发现性无从谈起 | 布局逐字包含所有文件（含点文件），并标注哪些可删 |
| C9 | 跨午夜“整体归开始日” ↔ 实现按记录日/按今天合并 | 同一会话被拆到两天；pending 没按 day 过滤，昨天的轮次可能折进今天 | 第一次 journal 时把 `session_start_day` 写进 pending；所有读取/合并按该 day 过滤 |
| C10 | 密钥“在 DSH 设置” ↔ 同设计的 `.memory/plugin.json` | 实现者把 key 写进项目里的 JSON，或被索引/备份/提交 | secret 用 `ctx.credentials`；非 secret 的 provider/model/baseURL 用插件 config；页面只回 `has_key` + 末四位 |
| C11 | “旁路模型读完整轮次” ↔ 压缩/上下文窗口/有界捕获 | 承诺做不到；模型调用超限；丢早段 | 改“读我们捕获的、有界轮次”，写明每轮/总字符上限、超限分批、丢弃什么 |
| C12 | “project.md 是唯一裁决点” ↔ 日文件分片且摘要滞后 | 读者看到两天冲突却不知道谁优先；“不是缺陷”只是接受，不是缓解 | project.md frontmatter `as_of`；README 写“先读 project.md，再读 as_of 之后的日文件”；冲突时 project.md 优先，日文件是证据 |
| C13 | “撤销深度 1” ↔ “没有版本控制”/“保留 10 份” | 论证前提不成立（项目通常在 git）；10 份按 mtime 会挤掉别的日期；用户以为能撤销更多 | 如实写“每个 (session, day) 只保留上一版；全局最多 10 个文件；project.md 每天一版”；如果项目有 git，明确 git 是另一层撤销 |
| C14 | “README 写一次不覆盖” ↔ 格式/schema 演进 | 旧 README 解释旧格式，新读者被误导 | README 带 `schema` / `generated_by`；不兼容时由 doctor 提示，或允许显式 `--update-readme` |

### 3.2 四个会静默丢数据的场景

#### 场景 A：project.md 漏掉同一天第二个会话

12 月 7 日，会话 A 先合并，`project_due=true`，project.md 只折入 A，`project_merged_on=12-07`；会话 B 在 15:00 合并，`project_due=false`，B 不会自动进入 project.md；12 月 8 日折叠时只拿 12 月 8 日的会话段，不会回读 12 月 7 日的 B。

结果：B 的决策（可能正是推翻 A 的那条）在默认路径上不会出现在“唯一裁决点”里。现有实现的 [`buildProjectPrompt` 调用](../dsh-memory-local/plugin/merge.mjs#L240-L274)只接收当前 `section`，[`is_due`](../dsh-memory-local/src/memory/archive/project.py#L39-L44)按天去重，就是这个缺口。

#### 场景 B：跨午夜会话被拆散

会话 23:50 开始，23:55 记一轮（day=12-07），00:05 记一轮（day=12-08）；00:10 合并时 `day` 默认今天=12-08，[`archive-context`](../dsh-memory-local/plugin/bridge.py#L980-L1011)只按 session 过滤、不按 day 过滤，于是两轮都被写进 12-08，12-07 没有段。

设计/README 说“整体归开始日”，实现按记录日拆开；两种行为都没有在现稿里被明确选择。跨午夜不是边缘情况，而是“每天一个文件”的必然边界。

#### 场景 C：超时后迟到写入

Host 用 `Promise.race` 包住合并；180 秒到点后报告失败，但底层模型调用没有 AbortSignal，仍在继续；模型返回后 `archiveMerge` 照常写盘。此时另一个合并可能已经写过同一段，迟到写入会覆盖较新的内容。

现有实现的 [`withTimeout`](../dsh-memory-local/plugin/index.js#L57-L66)只 race、不取消；[`completeViaProvider`](../dsh-memory-local/plugin/model.mjs#L157-L182)虽然接受 `signal`，但 `complete()` 没有把它传下去。更糟的是 scheduler 在 flush 前把 `turns` 清零，失败后不重排，pending 可能一直等到下次会话。

#### 场景 D：pending 清理丢并发轮次

合并读到 `[t1]`；模型思考期间 `t2` 追加；[`pending.clear`](../dsh-memory-local/src/memory/archive/pending.py#L148-L179)先读文件、再原子替换；如果 `t2` 在 `clear` 的读之后、替换之前落下，它会被整文件替换丢掉。没有锁，这个窗口真实存在。

### 3.3 现有实现与设计稿的不一致（证据，不是答案）

1. **日期归属**：[`PendingTurn.record`](../dsh-memory-local/src/memory/archive/pending.py#L41-L53)用记录时的本地日期；`archive-append` 的 `day` 实际没从 session 开始日传入；README/DESIGN 却写“整体归开始日”。
2. **project.md 折入范围**：只折当前会话段，`project_merged_on` 按天去重；同一天后续会话和次日都不补折。
3. **超时取消**：Host 的 `withTimeout` 只 race、不取消；provider 调用也没拿到 signal，迟到写入可能发生。
4. **pending 清理**：[`clear`](../dsh-memory-local/src/memory/archive/pending.py#L148-L179)是读-改-写，且没有锁；并发 append 会被覆盖。

---

## 4. 不合理的地方

- **把 append-only 当可靠性来源。** 可靠的是“原始 journal + 有损 revision + 快照”，不是“在 Markdown 末尾追加”。追加只解决“不覆盖”，不解决“去重、取代、可读”。
- **用 turn 粒度做 session 段。** 一轮一写会让日文件变成聊天流水，且每轮一次模型调用；用户说的“轮次”更接近“会话回合”，不是 DSH 的 turn。
- **把“修改了什么”当摘要目标。** 这是 log，不是 memory。三个月后没人需要“本轮改了 3 个文件”，需要的是“现在架构是什么、为什么不是另一个”。
- **`title: <date>`。** 日期不是标题；标题应该帮读者判断“这篇讲什么”。至少写成 `2026-12-07 会话归档`，或加一行 `summary`。
- **“project.md 落后不是缺陷”。** 接受滞后可以；接受“读者看到冲突却不知道谁优先”不可以。`as_of` + 读取顺序几乎零成本。
- **“撤销深度 1 因为没有版本控制”。** 项目本身通常就在 git 里；真实理由是不想把机器状态塞进 git、不想做 VCS 集成。应如实写，别用一个不成立的前提。
- **“旁路模型读完整轮次”。** “完整”是营销词。应写“有界捕获 + 明确丢弃”，否则实现者会在大对话上撞上下文窗口。
- **触发表把事件、定时器、同步钩子并列。** 三者的失败语义、超时、幂等完全不同；一张表列在一起，实现者会把模型调用塞进 `turn-stopping`，把关轮次时间拉到模型超时。
- **只写不读。** 没有读路径的“记忆”只是日志；要么明确 write-only + 指针，要么加读。现在的稿子两者都没说。
- **不脱敏只谈磁盘。** 漏掉模型 egress，这是更大的泄露面；而且 `.history` 会让敏感内容活得更久。
- **没有成本上限。** 后台模型调用必须有预算、状态、暂停；否则“自动记忆”会变成“自动账单”。

---

## 5. 严重度与优先级

| 优先级 | 条目 | 为什么 |
|---|---|---|
| **P0** | C1 数据模型；C2 粒度；C3 日志 vs 真相；C4 project.md 折入；C8 布局；C9 日期；G9 pending；G10 watermark；G12 并发；G14 超时 | 不定就会丢数据或互相覆盖 |
| **P1** | G1 段语法；G2 frontmatter；G6 project.md 契约；G7 触发；G11 原子写/快照；G13 失败分类；G15 输入上限；G16 输出校验；G17 变更证据；G19 密钥；G21 读路径；G22 状态；G26 配置/无模型 | 不定实现就会分叉，出问题无法恢复 |
| **P2** | C5 纯本地；C6 git；C7 egress；C10 密钥位置；C11 完整轮次；C12 as_of；C13 撤销深度；C14 README；G18 安全；G20 注入；G23 运维；G24 保留；G25 成本 | 产品化与长期可维护性 |

**建议顺序**：P0 全部落成 v2 的契约与不变量；P1 落成实现与测试；P2 作为设置项/文档，不阻塞第一版。

---

## 6. 建议

1. **把现稿当“产品说明”保留，另写一份 `DESIGN-v2.md` 作为实现规范。** 两份文档职责不同，不要在一份里既讲愿景又讲字节。
2. **先做 [DESIGN-v2.md](DESIGN-v2.md) §3 的七个产品裁决**（数据模型、日期、project.md、运输、读路径、脱敏、模型），再写文件模板。
3. **每个 P0 配一条能在旧代码上变红的测试**；否则“已经实现”只是“已经跑过”。
4. **别再承诺“完整轮次”“永不丢”“自动脱敏”。** 承诺“有界捕获、最多重复一次、人工编辑不覆盖、失败可见”更可靠。

---

## 附录 A：证据索引

| 结论 | 证据 |
|---|---|
| turn-stopping 只在自然停止触发 | DSH `docs/subsystems/core.md` §`agent/turn-stopping`；`docs/agent-lifecycle.md` 第 71–72、81 行 |
| turn/end 带 reason，覆盖 aborted/error | DSH `docs/subsystems/session.md` 第 30–43、715–760 行 |
| compaction/start 是 session event | DSH `docs/subsystems/compaction.md` 第 15–19 行 |
| session/event 同步发布 | DSH `docs/subsystems/session.md` 第 1408–1426 行 |
| secret 用 credentials、配置用 configEditor | dsh-doc skill `references/configuration.md` |
| 现有实现按记录日 | [`pending.py`](../dsh-memory-local/src/memory/archive/pending.py#L41-L53)、[`bridge.py`](../dsh-memory-local/plugin/bridge.py#L922-L926) |
| 现有实现只折当前段 | [`merge.mjs`](../dsh-memory-local/plugin/merge.mjs#L240-L274)、[`project.py`](../dsh-memory-local/src/memory/archive/project.py#L39-L44) |
| 现有实现超时不取消 | [`index.js`](../dsh-memory-local/plugin/index.js#L57-L66)、[`model.mjs`](../dsh-memory-local/plugin/model.mjs#L157-L182) |
| 现有实现 pending 读-改-写 | [`pending.py`](../dsh-memory-local/src/memory/archive/pending.py#L148-L179) |
| 现有实现按 mtime 保留 10 份 | [`paths.py`](../dsh-memory-local/src/memory/archive/paths.py#L21-L23)、[`prune_history`](../dsh-memory-local/src/memory/archive/paths.py#L81-L97) |
| 现有实现 README 写一次 | [`readme.py`](../dsh-memory-local/src/memory/archive/readme.py#L52-L58) |
