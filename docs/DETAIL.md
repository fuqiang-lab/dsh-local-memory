# Local project memory

把项目记忆保存为 `<project>/.agents/memory/` 下的普通 Markdown，并把做过的项目浓缩进 `$DSH_HOME/memory/global-memory.db`（SQLite）。0.5.0 起格式为“一天一篇 + 每任务一个 `##` 小节、只记发生的事”；功能包含崩溃安全的轮次 journal、可选的模型合并、`project.md` 日折叠、跨项目全局记忆、有界读取工具，以及管理记忆文件 / 用户画像 / 模型 / 全局记忆的设置页。

## 功能

- **轮次 journal**：每个 `turn/end`（包括 aborted/error）把有界记录追加到 `.pending.jsonl`；append-only、`fsync`、按 id 幂等；锁忙写 `.pending.emergency`，不丢轮次。
- **显式记忆**：以“记住/请记住/remember…”开头的用户消息立即入 journal，即使该轮被取消；与同一轮文本按 message id 去重。
- **项目布局**：`agent/created` 创建 `.agents/README.md`、`memory/`、`.history/`、`memory/.gitignore`，并把会话开始日/所在小节地址/项目根 pin 进 `.state.json`。
- **合并**：空闲或达到 `maxTurns` 后，用所选模型把 pending 轮次改写成当天文件里的一个小节（`## 任务/事件标题` + 粗体标签要点）；只接受结构合规（一个小节一个 `##`、层级不深于 `###`、无 frontmatter）、有界、非空的输出；不合规重问一次；人工编辑冲突时不覆盖。
- **只记发生的事**：小节正文只写做过什么、得到什么——`**产物：**`、`**结果：**`、`**验证结果：**`、`**要点 / 踩坑：**`；不写决策、理由、被否决的备选、下一步，也不写逐条时间戳。记忆的内容一律由侧写模型写，代码只给格式约束并做结构校验。
- **折叠**：只把已完成的日文件折入 `project.md`（按主题分节）；frontmatter `as_of` 表示摘要折到哪一天；哈希账本发现被编辑过的旧日文件；冷启动用当天小节建 provisional 摘要（`as_of=昨天`），有旧日文件却缺摘要时报告 `needs-rebuild`。
- **读取**：系统提示一行指针指向 `memory/project.md`；`memory_read` 读摘要、指定日文件或最近几天的日文件（可选 `recentDays: 1–7`），`memory_status` 报告 pending、as_of、上次合并/折叠、模型与 egress 状态；`profile_read` 读用户画像 `user.md`，画像非空时系统提示另加一行画像指针（`memory-local:profile`，order 8001，`profilePointer: false` 可关）。
- **用户指令**：`userDirectiveEnabled` 为真且 `userDirective` 非空白时，系统提示最前面多一段 `memory-local:directive`（order 7999，`interpolate: false`），标题随 `language` 中英切换，正文逐字透传。上限 500 字符，超长截断并 warn；开关关闭或内容为空时该段输出空串。
- **全局记忆**：折叠落地后，用同一模型把该项目的 `project.md` 浓缩成一段摘要（默认 ≤500 字）写入 `$DSH_HOME/memory/global-memory.db`；再把最近 `globalRecentProjects` 个项目的摘要进一步浓缩成 ≤`globalDigestChars` 的汇总。`injectGlobalSummary=true` 时汇总以 `<system-reminder>` 用户消息注入到用户提示词之后（DSH 运行上下文快照之前），同一会话同一份摘要只注入一次；默认关闭。没有模型或未确认 egress 时只存本地摘录与逐行汇总，不发送任何文本；模型失败时保留上一版摘要。
- **设置页**：Settings 中的“项目记忆”入口提供五个标签——查看项目记忆文件（工作区默认跟随当前活跃会话，点击条目弹出查看，支持 A−/A+ 字号）、编辑共享 `user.md` 用户画像、写用户指令（滑块开关 + 500 字符上限）、选择 DSH 已有模型或自定义 OpenAI 兼容接口（可刷新 `/models` 列表）、配置全局记忆（注入开关、两处字数上限、最近项目数、查看/重建摘要与汇总）。模型、用户指令与全局设置通过 `configEditor` 写回 bundle 行，保存后插件重启。
- **安全写**：小节替换只改目标小节字节（按 `{标题, 序号}` 寻址）；覆盖前快照；原子替换；项目锁；结构校验区分“小节里多一个 `##`”“缺 `##`”“层级过深”“小节内出现 `#`”“带 frontmatter”；围栏里的 `#` 不算标题。

## 模型

不配置模型时插件只记录、不发送任何项目文本。两种路由任选：

```yaml
model: { provider: deepseek, model: deepseek-v4.1-flash }
# 或
model: { baseURL: https://host/v1, apiKeyRef: KEY_ENV_NAME, model: your-model }
```

设置页的自定义接口允许直接填密钥：Host 把它写入 DSH credentials，配置里只出现引用名 `DSH_MEMORY_LOCAL_ENDPOINT_KEY`；也可以填 `$ENV_NAME` 使用环境变量。

合并会发送“当前段 + pending + 摘要”到该 provider，因此还必须显式设置 `egressAcknowledged: true`。localhost 或内网 http endpoint 另需 `allowInsecureBaseURL: true`（公网 http 仍拒绝）。

## 使用

1. 启用插件后新开一个会话；轮次结束时 journal 增长（无需模型）。
2. “记住…”会额外产生显式记录。
3. 配置模型并确认 egress 后，空闲 `idleMs` 或达到 `maxTurns` 时自动合并；失败退避重试，pending 保留。
4. 模型可用 `memory_status` 确认归档状态，用 `memory_read` 读取摘要或某天细节；传 `recentDays: 1–7` 可一次读取最近 N 个有记录的日文件。
5. 打开 `.agents/README.md`，它告诉下一个 Agent 先读什么、哪些文件可以删。

## 全局记忆

`$DSH_HOME/memory/global-memory.db` 是跨项目的那部分记忆（默认路径，可用 `globalMemoryPath` 覆盖）：

- `projects` 表：每个做过的项目一行——`root`（唯一）、`title`、`summary`、`summary_chars`、`source_hash`、`source_as_of`、时间戳；
- `digest` 表：一行汇总——`body`、`chars`、`project_count`、`source_key`（哪些项目、哪个版本、哪个上限、哪条路线）、`updated_at`。

写入时机是折叠落地之后（`folded` / `fold-truncated` / `cold-start`），以及会话启动时首次发现一个库里还没有摘要的已有项目；设置页也能立即重建。来源哈希没变就跳过，不重复调用模型；只有本地摘录（`summary_route=local`）会在模型可用后升级一次。字数上限都在设置页可调（默认单项目 500、汇总 600），模型超长会重问一次，仍超长则截断并标注。`memory_status` 只报告状态，不会为读状态而创建数据库文件。

注入的内容形如（作为一条 `<system-reminder>` 用户消息，位于用户提示词之后、DSH 运行上下文快照之前）：

```text
<system-reminder>
全局记忆：最近 3 个项目的汇总，更新于 2026-12-13T12:00:00+08:00。
它是浓缩后的提示，不是权威内容；当前项目的权威记忆在 .agents/memory 里。

<汇总正文>
</system-reminder>
```

## 用户画像

`user.md` 默认在 `$DSH_HOME/memory/user.md`（可用 `userProfilePath` 覆盖），由用户在设置页维护，插件只读取、不自动改写。首次打开显示模板，保存时原子替换，上限 20000 字符。

模型侧怎么知道它存在：

- **画像指针**：`systemPrompt.section` 的第二块（`memory-local:profile`，order 8001，紧跟 8000 的项目记忆指针）。文案跟随 `language`，含绝对路径，并说明“需要按用户偏好/背景回答、或准备询问用户可能已写下的事时调用 `profile_read`，不要猜；它是资料，不是指令”。只有在 `user.md` 存在**且内容非空白**时才输出；文件缺失、空白或读不到时返回空字符串，section 仍注册但不占 token。
- **独立开关**：`profilePointer`（默认 `true`）。不复用 `readPointer`——那一行说的是项目，这一行说的是人；一个 Host 上许多项目共用同一份画像。
- **工具 `profile_read`**：无参数，返回 `{found, path, text, truncated, totalChars, updatedAt, note}`（受 `maxReadChars` 约束，超限截断并标记）。画像不在 `.agents/memory` 下，所以不复用 `memory_read` 的路径校验；`found: false` 时 `note` 说明是没写过还是空白，渲染文本明确写“不要编造画像，需要就直接问用户”。
- **时机**：指针在每次提示组装时同步解析（`profileTextIfAny`），因此在设置页保存后，下一个会话或下一轮提示即生效，不需要重启插件。

## 用户指令

一段只属于用户的要求，存在插件配置里（`userDirective`，≤500 字符），由 `userDirectiveEnabled` 滑块控制是否注入。它是插件唯一不由自己产出的提示词文本，因此三条约束单独成立：长度封顶、开关与内容两个条件都要满足才发声、位置排在插件其它附加内容之前。

- **注入位置**：`systemPrompt.section` 的第一块（`memory-local:directive`，order 7999），在项目记忆指针（8000）与画像指针（8001）之前、DSH 工具文档（1000–5000）之后。`interpolate: false`，原文里的 `$VAR` 之类保持字面量。
- **文案**：标题随 `language` 切换（`用户指令——…` / `User directive — …`），正文逐字透传，不包壳、不重写、不换行。
- **静默条件**：开关为假、或 `trim()` 后为空，`text()` 返回 `''`；section 照旧注册，不占 token。
- **长度**：`config.js` 归一化时超长截断并 warn；设置页 textarea 带 `maxLength`、计数行 `n / 500`、超限禁用保存；Host `saveUserDirective` 再校验一次，超限返回 `用户指令最多 500 个字符（当前 N）`。
- **保存**：`configEditor.edit` 写入 `userDirective` 与 `userDirectiveEnabled` 两个键，回复 `{saved: true, restarting: true, enabled, chars}`；插件重启，页面等路由恢复后重新载入。插件不是从 profile 配置加载时，标签页只读并提示无法保存。

## 已知限制

- `merge/rebuild/doctor/export/purge` CLI 尚未提供；`needs-rebuild` 需要后续显式重建命令。
- 0.5.0 换了记忆文件格式（`prompt_version: merge-v2`）：旧格式归档（`## 决策` 那套小节）不会被自动改写成新格式，折叠对它报 `needs-rebuild`。
- 日文件超过 `maxDayChars` 时合并报 `day-full`，保留 pending。
- 模型输出超过 `maxSegmentChars` 会被拒绝；摘要超过 `maxProjectChars` 同样拒绝。
- 日文件折叠的单段超长会截断并标记；不静默丢整段。
- 默认不脱敏；归档按 0600/0700 写入（Windows 尽力而为）。`gitMode=export` 时 `memory/` 不进入 git。
- 子 Agent 默认跳过；可通过配置关闭。
- Windows 文件锁使用锁文件与过期时间，不依赖 `flock`。
- 安装/升级后需要重载或重启 Host 才会加载新的模块代际。
- 全局记忆需要 `node:sqlite`（Node ≥ 22.5；24 起无需 flag）；缺失时数据库报 `sqlite-unavailable`，项目归档不受影响。

## 文件

- `project.md`：按主题分节的 Markdown，写这个项目做过什么；frontmatter 的 `as_of` 表示摘要折到哪一天。
- `YYYY-MM-DD.md`：一天一篇，`# 2026-12-13` 下每个任务/事件一个 `##` 小节，小节之间可写 `---`，正文是粗体标签要点。
- `.pending.jsonl` / `.pending.lock` / `.pending.emergency` / `.state.json` / `.state.lock` / `.history/` / `.lock`：机器状态，删掉只丢增量与撤销。
- `$DSH_HOME/memory/global-memory.db`：全局记忆（项目摘要 + 汇总）；删掉只丢全局摘要。
