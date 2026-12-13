<!-- dsh-local-memory: schema=1; generated_by=dsh-local-memory/0.1.0 -->

# .agents

这个目录保存项目级的 Agent 记忆。它不依赖任何工具，纯 Markdown，用 `cat` 就能读。

## 先读这一篇

`memory/project.md` —— 项目的当前真相：已定的决策及理由、被否决的备选、约束与坑、
当前状态、下一步。frontmatter 的 `as_of` 表示摘要已经折到哪一天。
如果它还不存在（例如还没配置模型），直接读最近的 `memory/yyyy-mm-dd.md`。

## 再按日期补细节

`memory/yyyy-mm-dd.md` —— 按天的记录，归入**会话开始的那一天**。每个 `# <sessionId>`
是一次会话。日期晚于 `as_of` 的文件是需要补读的细节；更早的文件只在需要证据时读。

记录的是**决策与原因**，不是聊天流水：没有逐条消息、没有工具输出、没有试探过程。
被推翻的决策会就地替换；同一篇里看到冲突，通常意味着文件被手工改过。

## 机器状态

以下文件/目录是机器状态，删掉只丢增量与撤销，不影响上面任何一篇：

- `memory/.pending.jsonl` —— 待合并轮次
- `memory/.pending.lock` —— journal 短锁
- `memory/.pending.emergency` —— 锁忙时的临时落点（通常不存在）
- `memory/.state.json` —— 哈希账本、折入游标、用量
- `memory/.history/` —— 上一版快照
- `memory/.lock` —— 写锁（确认无写者时可删）

## 隐私与版本库

归档可能包含路径、内网地址、凭据原文。默认**不**自动脱敏；不要把
`memory/` 提交到公共仓库，除非你显式开启 `commit` 模式并接受风险。迁移时用插件的
`export`，或手动拷贝整个目录。
