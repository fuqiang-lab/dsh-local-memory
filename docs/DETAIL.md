# Local project memory

把项目记忆保存为 `<project>/.agents/memory/` 下的普通 Markdown。0.3.0 包含崩溃安全的轮次 journal、可选的模型合并、`project.md` 日折叠、有界读取工具，以及管理记忆文件 / 用户画像 / 模型的设置页。

## 功能

- **轮次 journal**：每个 `turn/end`（包括 aborted/error）把有界记录追加到 `.pending.jsonl`；append-only、`fsync`、按 id 幂等；锁忙写 `.pending.emergency`，不丢轮次。
- **显式记忆**：以“记住/请记住/remember…”开头的用户消息立即入 journal，即使该轮被取消；与同一轮文本按 message id 去重。
- **项目布局**：`agent/created` 创建 `.agents/README.md`、`memory/`、`.history/`、`memory/.gitignore`，并把会话开始日/段标题/项目根 pin 进 `.state.json`。
- **合并**：空闲或达到 `maxTurns` 后，用所选模型把 pending 轮次改写成该会话的当前段；只接受白名单标题、有界、非空输出；不合规重问一次；人工编辑冲突时不覆盖。
- **折叠**：只把已完成的日文件折入 `project.md`；frontmatter `as_of` 表示摘要折到哪一天；哈希账本发现被编辑过的旧日文件；冷启动用当天段建 provisional 摘要（`as_of=昨天`），有旧日文件却缺摘要时报告 `needs-rebuild`。
- **读取**：系统提示一行指针指向 `memory/project.md`；`memory_read` 读摘要或指定日文件，`memory_status` 报告 pending、as_of、上次合并/折叠、模型与 egress 状态。
- **设置页**：Settings 中的“项目记忆”入口提供三个标签——查看项目记忆文件（点击条目弹出查看，支持 A−/A+ 字号）、编辑共享 `user.md` 用户画像、选择 DSH 已有模型或自定义 OpenAI 兼容接口（可刷新 `/models` 列表）。模型配置通过 `configEditor` 写回 bundle 行，保存后插件重启。
- **安全写**：段替换只改目标段字节；覆盖前快照；原子替换；项目锁；重复段标题报错；围栏里的 `#` 不算标题。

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
4. 模型可用 `memory_status` 确认归档状态，用 `memory_read` 读取摘要或某天细节。
5. 打开 `.agents/README.md`，它告诉下一个 Agent 先读什么、哪些文件可以删。

## 用户画像

`user.md` 默认在 `$DSH_HOME/memory/user.md`（可用 `userProfilePath` 覆盖），由用户在设置页维护，插件只读取、不自动改写。首次打开显示模板，保存时原子替换，上限 20000 字符。

## 已知限制

- `merge/rebuild/doctor/export/purge` CLI 尚未提供；`needs-rebuild` 需要后续显式重建命令。
- 日文件超过 `maxDayChars` 时合并报 `day-full`，保留 pending。
- 模型输出超过 `maxSegmentChars` 会被拒绝；摘要超过 `maxProjectChars` 同样拒绝。
- 日文件折叠的单段超长会截断并标记；不静默丢整段。
- 默认不脱敏；归档按 0600/0700 写入（Windows 尽力而为）。`gitMode=export` 时 `memory/` 不进入 git。
- 子 Agent 默认跳过；可通过配置关闭。
- Windows 文件锁使用锁文件与过期时间，不依赖 `flock`。
- 安装/升级后需要重载或重启 Host 才会加载新的模块代际。

## 文件

- `project.md`：当前真相；frontmatter 的 `as_of` 表示摘要折到哪一天。
- `YYYY-MM-DD.md`：按会话开始日归档，每个 `# <sessionId>` 是一段。
- `.pending.jsonl` / `.pending.lock` / `.pending.emergency` / `.state.json` / `.history/` / `.lock`：机器状态，删掉只丢增量与撤销。
