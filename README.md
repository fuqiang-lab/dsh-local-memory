<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="dsh-local-memory：每天的 Agent 工作写成一个 Markdown 日文件 .agents/memory/2026-12-17.md，每个任务一个 ## 小节，只记发生了什么，全部留在本地。">
</p>

**dsh-local-memory 给 DSH 加一个本地的项目记忆目录。** 每个任务写成一天一篇 Markdown 里的一个 `##` 小节，Agent 用自己的工具读回去；文件在你自己仓库的 `.agents/memory/` 里，零依赖，没有常驻进程。

---

## 先看输出

下面是仓库里 `memory_status` 渲染器的真实输出（`src/tools.js`）；日期和数字是示例值：

```text
Project memory
archive: exists
project.md: as_of 2026-12-17, 111 body chars, modified 2026-12-17T08:40:00+08:00
daily files: 2026-12-17 (1210 chars), 2026-12-16 (30039 chars), 2026-12-15 (4924 chars)
pending: 26 turn(s) from 4 session/day group(s), 95031 chars, oldest 2026-12-17T09:10:00+08:00, newest 2026-12-17T11:02:00+08:00
last journal: 2026-12-17T11:02:00+08:00 · 3 record(s) · appended
last merge: 2026-12-16T10:15:00+08:00 · merged · 1 call(s)
last fold: 2026-12-16T10:15:00+08:00 · folded · as_of 2026-12-17
model: configured · ready · egress acknowledged
global memory: 2 project(s) · inject off · digest 480 chars from 2 project(s), updated 2026-12-17T01:15:00Z
```

`memory_read` 读一份文件（`project.md` 还不存在时，会自动换成最新的一天，并说明原因）：

```text
Project memory · 2026-12-17.md
(1210 characters)
project.md does not exist yet; showing the newest daily file
# 2026-12-17
... 这一天的 ## 小节
```

`memory_read` 读最近几天（0.7.0）。一份预算放不下就会截断、再往后就省略：

```text
Project memory · recent daily files
Latest 3 requested · 2 returned · 1 omitted

--- 2026-12-17.md · 1210 characters ---
# 2026-12-17
...

--- 2026-12-16.md · 30039 characters, truncated to fit the read limit ---
# 2026-12-16
...

Omitted because the read limit was reached: 2026-12-15.
```

---

## 它是什么

一个 DSH 插件。它在会话里注册三个工具，并维护一个随你仓库走的 Markdown 归档：

| 工具 | 作用 |
| --- | --- |
| `memory_read` | 读 `project.md`、某个日文件，或最近 N 天（`recentDays` 1–7） |
| `memory_status` | 查看归档、pending、上次 merge / fold、模型和全局记忆的状态 |
| `profile_read` | 读你自己写的用户画像（`user.md`，默认 `$DSH_HOME/memory/user.md`） |

三个工具都声明 `timeoutMs: 30000`。装上就能用，不需要你先做任何事。

## 为什么不一样

- **一天一篇 Markdown。** 文件名就是日期，`YYYY-MM-DD.md`。任务结束时小节就地并进当天文件，旧内容不重写。
- **只记发生的事。** 0.5.0 起的段落格式是 `**产物：**`、`**结果：**`、`**验证结果：**`、`**要点 / 踩坑：**`，不写决策、理由、下一步。
- **人工编辑优先。** 合并时发现你手改过，报 `conflict` 而不是覆盖你。
- **崩溃安全。** 每一轮先写 journal（`.pending.jsonl`，`O_APPEND` + `fsync`），断电或进程被杀也不丢。
- **默认不出网。** 需要显式 `egressAcknowledged: true` 才发第一次模型调用；没有遥测。

## 它怎么工作

<p align="center">
  <img src="./assets/readme/pipeline.svg" width="100%" alt="四步流程：每一轮写入 .pending.jsonl；空闲或满 8 轮后合并进当天的 2026-12-17.md，每个任务一个 ## 小节；只折已完成的日期，写进带 as_of 的 project.md；可选的全局记忆写入 global-memory.db，默认关闭。图中内容为示例。">
</p>

1. **记。** 每一轮结束，一条记录 append 进 `.pending.jsonl`（`O_APPEND` + `fsync`，按 id 幂等，短锁；锁忙时落 `.pending.emergency`，断尾自动分行）。
2. **并。** 空闲 300 秒或满 8 轮后 merge，把这批轮次并成 `YYYY-MM-DD.md` 里的 `##` 小节。
3. **折。** 只折已经结束的日期，汇总进 `project.md`，前面带 `as_of`。
4. **跨项目（可选，默认关）。** `$DSH_HOME/memory/global-memory.db`，SQLite WAL，存 `projects` 和 `digest`。

图中下沿那两行是容错的事实：merge 失败、超时或被取消时，这一轮仍留在 journal 里，下次运行接着处理；状态行的取值是 `appended · merged · conflict · day-full · needs-rebuild · stalled`。

## 第一次用

### 装上

在 DSH 里 **Plugins > Add plugin > 选择本目录**；或者在一个 DSH 会话里让 Agent 用 `plugin_manager` 装本目录。安装或升级之后要重载 / 重启 Host；新开的会话才开始捕获 `turn/end`。

### 打开设置页

设置页 id 是 `local-memory`，五个标签：**记忆文件 / 用户画像 / 用户指令 / 模型 / 全局记忆**。Host 侧方法是 `globalMemory`、`saveGlobalMemory`、`refreshGlobalMemory`、`removeGlobalProject`。页面只走同源 loopback 路由，每个请求都校验 loopback 的 Host / Origin。保存会走 `configEditor.edit`，所以改完要重启插件（页面最多等 30 秒重新发现）。

### 配置模型（可选）

- 走 DSH 自己的 `llm`：给 `{ provider, model }`。
- 直连 OpenAI 兼容端点：给 `{ baseURL, apiKeyRef, model }`，key 从 `ctx.credentials` 引用（`DSH_MEMORY_LOCAL_ENDPOINT_KEY`）或环境变量 `$ENV_NAME`。

不配模型不报错，只是**本地摘录**（`summary_route=local`）：照样写文件，不经过模型。`allowInsecureBaseURL` 只放行 loopback / 私有 LAN 的 http；`dailyCallBudget` 默认 50 次一天。失败退避 1m / 5m / 15m / 1h，4 次后 `stalled`。

### 读取范围

<p align="center">
  <img src="./assets/readme/read-shapes.svg" width="100%" alt="memory_read({ recentDays: 3 }) 共用一份 60000 字符预算：先整份返回 2026-12-17.md，2026-12-16.md 被截断，2026-12-15 因预算用尽被省略。图中日期和字符数为示例。">
</p>

`recentDays` 取最近 N 个**存在**的日文件，新到旧，从不含 `project.md`。所有文件共用 `maxReadChars`（默认 60000）这一份预算：放不下的那份标 `truncated`，再往后的进 `omittedDays`。`path` 和 `recentDays` 不能同时给（给两个会得到 `pass either path or recentDays, not both`）；给错参数只会得到一句固定的 `INVALID_ARGS`，并且不回显你传的输入。

## 限制

这些是已知限制，也写在 `docs/DETAIL.md` 里：

- **没有 CLI。** 没有 `merge` / `rebuild` / `doctor` / `export` / `purge` 子命令，只能通过插件、设置页或测试来触发。
- **默认不脱敏。** 记忆里可能含路径、内网地址、凭据原文。文件 0600、目录 0700（POSIX；Windows 尽量），`gitMode=export` 默认在 `memory/.gitignore` 写 `*` + `!.gitignore`；要提交得显式 `acceptSecretsInGit: true`。
- **需要重建的情况。** 旧格式归档不自动改写，折叠报 `needs-rebuild`；模型输出超 `maxSegmentChars` 被拒，日文件超 `maxDayChars` 报 `day-full` 并保留 pending。
- **全局记忆要 `node:sqlite`。** 缺这个模块报 `sqlite-unavailable`；`memory_status` 只读、不建库（`created: false`）。
- **子 Agent 默认跳过。** 另有 `agent/turn-stopping` 提前 journal、脱敏的 `warn/block`、`.history purge` 尚未实现。

## 配置

常用的是这几个，全部默认值见下面的 `<details>`：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `mergeEnabled` | `'auto'` | `auto` 空闲 5 分钟或 8 轮后合并；`false` 只记不并 |
| `idleMs` / `maxTurns` | `300000` / `8` | merge 的两个触发条件 |
| `model` | `null` | `{ provider, model }` 或 `{ baseURL, apiKeyRef, model }` |
| `egressAcknowledged` | `false` | 没打开之前零出口 |
| `gitMode` | `'export'` | 默认不提交归档 |

<details>
<summary>全部配置项与默认值（<code>src/config.js</code>）</summary>

```text
enabled: true
journalEnabled: true
mergeEnabled: 'auto'
model: null
egressAcknowledged: false
allowInsecureBaseURL: false
idleMs: 300000
maxTurns: 8
maxTokens: 16000
timeoutMs: 180000
language: 'zh'
skipSubagents: true
catchUpLimit: 3
historyKeep: 10
historyMaxFiles: 2000
gitMode: 'export'
acceptSecretsInGit: false
readPointer: true
profilePointer: true
userDirectiveEnabled: false
userDirective: ''
globalMemoryEnabled: true
globalSummaryChars: 500
globalDigestChars: 600
globalRecentProjects: 5
injectGlobalSummary: false
dailyCallBudget: 50
maxSegmentChars: 6000
maxProjectChars: 6000
maxPromptChars: 24000
maxTurnChars: 4000
maxDayChars: 262144
maxTurnParts: 8
maxMessageChars: 1200
maxToolSummaryChars: 400
pendingLockMs: 200
projectLockMs: 30000
lockStaleMs: 600000
maxReadChars: 60000
```

</details>

## 隐私与版本库

- 记录只写在本机；日志只写 session、日期、条数、状态和错误码。
- 工具返回的 DTO 是白名单字段，不带路径、session id、原始错误；`memory_status` 渲染时也会剥掉宿主路径和密钥（测试固化 `statusText.includes(ROOT) === false`、`includes(SECRET) === false`）。
- 归档默认不进版本库；想提交得自己显式打开 `acceptSecretsInGit`。

## 测试

```bash
node --test "test/*.test.mjs"
```

201 个测试，约 33 秒，Node 24。几条能说明它到底保证什么：

- `30 days: three sessions a day, a midnight crossing, a human edit, a failure and a restart keep the archive consistent`
- `a torn tail from a crash does not swallow the next record`
- `a busy journal lock sends the record to .pending.emergency`
- `recentDays reads only the latest existing daily files, newest first`
- `a manual edit during the model call is a conflict, not an overwrite`
- `the reminder lands after the user message and above the context snapshot`
- `without a ready model the summary and digest are local, marked excerpts`
- `the tab opens during a plugin restart instead of failing`
- `a symlinked archive file is refused instead of reading through it`

## 许可与更多

MIT。细节见 [DESIGN-v2.md](./DESIGN-v2.md) 和 [docs/DETAIL.md](./docs/DETAIL.md)；npm 上也有 `@fqiang/dsh-local-memory`（0.7.0），但主路径仍是从本目录安装。