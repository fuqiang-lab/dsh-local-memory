/**
 * Project memory settings page — the Client half of dsh-local-memory.
 *
 * Four tabs:
 *   1. 记忆文件  — list and read project.md / daily files for a workspace.
 *                   The workspace picker opens on the active Session's
 *                   workspace, falling back to the first project.
 *   2. 用户画像  — edit the shared user.md file.
 *   3. 模型      — pick a DSH model or a custom OpenAI-compatible endpoint.
 *   4. 全局记忆  — cross-project summaries: injection switch, caps, rebuild.
 *
 * The page reaches its Host half over the loopback route the Host registers;
 * the route path is discovered per activation because saving a setting restarts
 * the plugin and therefore mints a new path.
 */

window.__ModuleLoader__.load({
  // Must equal the package name: client-modules keys the boot graph, and the
  // module table, by the manifest `name` of the row's package.
  id: '@fqiang/dsh-local-memory',
  factory(require) {
    const React = require('react')
    const { jsx, jsxs } = require('react/jsx-runtime')

    const NS = 'dsh-local-memory'
    const localeRun = new Map()
    let ctxLocale

    // -----------------------------------------------------------------------
    // Copy
    // -----------------------------------------------------------------------
    const zh = {
      nav: '项目记忆',
      title: '项目记忆',
      intro: '查看本项目的记忆文件、维护用户画像、选择合并模型、配置跨项目的全局记忆，并写下一段只属于你的用户指令。',
      tabs: { files: '记忆文件', profile: '用户画像', model: '模型', global: '全局记忆', directive: '用户指令' },
      loading: '正在读取…',
      retry: '重试',
      refresh: '刷新',
      save: '保存',
      saved: '已保存。',
      error: { network: '无法连接到记忆插件，请确认插件仍在运行。', problem: '操作失败' },
      files: {
        project: '项目',
        projectPath: '归档目录',
        choose: '工作区',
        title: '文件',
        empty: '这个项目还没有归档文件。先在会话中产生轮次，或配置模型等待合并。',
        noProject: '当前没有可查看的工作区。',
        asOf: 'as_of',
        none: '未生成 project.md',
        pending: '待合并轮次',
        badLines: '坏行',
        segments: '节',
        modified: '修改于',
        chars: '字符',
        select: '选择左侧文件查看内容。',
        openHint: '点击文件，在弹出窗口中查看内容。',
        close: '关闭',
        loadingFile: '正在读取文件…',
        fontSize: '字号',
        fontSmaller: '缩小字号',
        fontLarger: '放大字号',
        fontReset: '恢复默认字号',
        lastMerge: '上次合并',
        lastFold: '上次折叠',
      },
      profile: {
        intro: '这个文件只由你维护，插件只读取。它保存在 DSH 的用户目录，不进入项目归档。',
        path: '文件位置',
        missing: '还没有 user.md；下面的内容是模板，保存后即创建。',
        exists: '已保存',
        updated: '更新于',
        chars: '字符',
        limit: '上限',
        save: '保存画像',
        reload: '重新读取',
        discard: '放弃修改',
        saved: '用户画像已保存。',
        unsaved: '有未保存的修改。',
      },
      model: {
        intro: '合并会把“当前段 + 待合并轮次 + 摘要”发送给所选模型。未确认数据出口时插件只记录、不合并。',
        route: '模型来源',
        dsh: '使用 DSH 已有模型',
        custom: '自定义接口',
        none: '不配置（只记录）',
        provider: 'Provider',
        providerHint: '来自当前 DSH 组合已注册的 provider。',
        model: '模型',
        modelHint: '点“刷新模型列表”读取可用模型后可从建议中选择，也可直接填写模型 id。',
        refreshModels: '刷新模型列表',
        loadingModels: '正在读取模型…',
        noModels: '这个 provider 没有返回模型；可以直接填写模型 id。',
        baseURL: '接口地址',
        baseURLHint: 'OpenAI 兼容接口，例如 https://host/v1；localhost 或内网地址的 http 需要允许本地/内网 http。',
        apiKeyRef: 'API Key',
        apiKeyHint: '直接填密钥会保存到 DSH 凭据；填 $ENV_NAME 使用环境变量。密钥本身不写入插件配置。留空表示保持当前密钥。',
        apiKeyStored: '已保存在 DSH 凭据；留空保持不变',
        apiKeyEnv: '环境变量已配置；留空保持不变，或填 $ENV_NAME',
        apiKeyEmpty: '直接填密钥，或填 $ENV_NAME；留空表示无鉴权',
        allowInsecure: '允许本地/内网 http 接口',
        egress: '我确认合并会把项目文本发送给该模型',
        egressWarning: '这是数据出口确认；勾选并保存后，空闲或达到轮次上限时会自动调用模型。',
        current: '当前',
        ready: '可以合并',
        blocked: '不会合并',
        egressMissing: '未确认数据出口',
        notConfigured: '未配置模型',
        save: '保存模型设置',
        saved: '模型设置已保存，插件正在重启以应用新配置。',
        clear: '清除模型',
        refreshCustom: '刷新模型列表',
        customModels: '接口返回的模型',
        noCustomModels: '还没有刷新模型列表；点“刷新模型列表”读取接口返回的模型。',
        writable: '配置文件不可写',
        writableHint: '这个插件不是从 profile 配置加载的，设置页无法保存模型配置。',
      },
      global: {
        intro: '全局记忆把做过的项目浓缩成一小段，跨项目共享。数据库是 DSH 用户目录下的 global-memory.db（SQLite），不属于任何项目。默认不进入系统提示词。',
        path: '数据库',
        projectsCount: '已存摘要的项目',
        unavailable: '数据库不可用',
        unavailableHint: '当前 Node 运行时没有 node:sqlite，或数据库文件无法打开；项目归档不受影响。',
        disabledHint: '配置里已关闭 globalMemoryEnabled',
        inject: '把全局记忆摘要作为 <system-reminder> 注入对话',
        injectHint: '开启后，会话里第一次请求会把“最近几个项目的汇总”作为 <system-reminder> 放在用户消息之后、运行上下文快照之前；摘要变化时才重新注入。保存后插件会重启以应用设置。',
        summaryChars: '单个项目摘要字数上限',
        digestChars: '注入的汇总字数上限',
        recentProjects: '参与汇总的最近项目数',
        charsHint: '字数上限（含），超出时要求模型重写一次，仍超出则截断并标注：',
        projectsHint: '只有最近这么多个项目进入汇总（含）：',
        save: '保存全局设置',
        saved: '已保存，插件正在重启以应用新设置。',
        restartSlow: '设置已保存；插件重启时间较长，稍后点“刷新”查看。',
        digest: '注入的汇总摘要',
        digestEmpty: '还没有汇总摘要。等一次合并/折叠完成，或点“立即重建汇总”。',
        projectCount: '项目数',
        rebuildDigest: '立即重建汇总',
        rebuilt: '汇总已重建。',
        summaries: '已保存的项目摘要',
        summariesEmpty: '还没有项目摘要。合并/折叠完成后会自动生成。',
        resummarize: '重新摘要',
        updatedOne: '项目摘要已更新。',
        remove: '移除',
        removed: '已移除该项目摘要。',
        updated: '更新于',
        chars: '字',
        localBadge: '本地摘录',
        model: '摘要模型',
        modelLocal: '未配置模型：保存原文摘录，不发送任何数据',
        notWritableHint: '这个插件不是从 profile 配置加载的，设置页无法保存全局记忆设置。',
      },
      directive: {
        intro: '写下你希望每次对话都遵守的要求。它作为系统提示词的一段，排在插件提供的记忆指针与用户画像之前，从下一次请求开始生效。',
        enable: '把用户指令注入系统提示词',
        enableHint: '关闭后文字仍然保存，只是不再注入。默认关闭。',
        label: '指令内容',
        placeholder: '例如：回答用中文，先给结论；不要替我执行破坏性命令。',
        charsHint: '字数上限（含），计数：',
        overLimit: '超过上限',
        save: '保存用户指令',
        saved: '已保存，插件正在重启以应用新设置。',
        restartSlow: '设置已保存；插件重启时间较长，稍后点“刷新”查看。',
        empty: '指令为空。开关开着也不会注入任何内容。',
        position: '注入位置：系统提示词，位于工具说明之后、记忆指针之前。',
        notWritableHint: '这个插件不是从 profile 配置加载的，设置页无法保存用户指令。',
      },
    }
    const en = {
      nav: 'Project memory',
      title: 'Project memory',
      intro: 'Inspect this project’s memory files, maintain your user profile, choose the model used for merges, configure cross-project global memory, and write a directive of your own.',
      tabs: { files: 'Files', profile: 'Profile', model: 'Model', global: 'Global', directive: 'Directive' },
      loading: 'Loading…',
      retry: 'Retry',
      refresh: 'Refresh',
      save: 'Save',
      saved: 'Saved.',
      error: { network: 'Cannot reach the memory plugin. Check that it is still running.', problem: 'The operation failed' },
      files: {
        project: 'Project',
        projectPath: 'Archive',
        choose: 'Workspace',
        title: 'Files',
        empty: 'No archive files yet. Produce a turn in a session, or configure a model and wait for a merge.',
        noProject: 'No workspace is available to inspect.',
        asOf: 'as_of',
        none: 'project.md not generated',
        pending: 'Pending turns',
        badLines: 'Bad lines',
        segments: 'segments',
        modified: 'Modified',
        chars: 'chars',
        select: 'Select a file on the left.',
        openHint: 'Click a file to open it in a dialog.',
        close: 'Close',
        loadingFile: 'Reading file…',
        fontSize: 'Text size',
        fontSmaller: 'Decrease text size',
        fontLarger: 'Increase text size',
        fontReset: 'Reset text size',
        lastMerge: 'Last merge',
        lastFold: 'Last fold',
      },
      profile: {
        intro: 'You own this file; the plugin only reads it. It lives in the DSH user directory, not in a project archive.',
        path: 'Location',
        missing: 'No user.md yet; the text below is a template and is created when you save.',
        exists: 'Saved',
        updated: 'Updated',
        chars: 'chars',
        limit: 'limit',
        save: 'Save profile',
        reload: 'Reload',
        discard: 'Discard changes',
        saved: 'User profile saved.',
        unsaved: 'Unsaved changes.',
      },
      model: {
        intro: 'A merge sends the current segment, pending turns, and the digest to the selected model. Without egress acknowledgement the plugin only journals.',
        route: 'Model source',
        dsh: 'Use an existing DSH model',
        custom: 'Custom endpoint',
        none: 'None (journal only)',
        provider: 'Provider',
        providerHint: 'Registered in the current DSH composition.',
        model: 'Model',
        modelHint: 'Click "Refresh models" to load suggestions, or type the model id directly.',
        refreshModels: 'Refresh models',
        loadingModels: 'Loading models…',
        noModels: 'This provider returned no models; type the model id instead.',
        baseURL: 'Endpoint',
        baseURLHint: 'OpenAI-compatible endpoint, e.g. https://host/v1; localhost or LAN http needs the local/LAN-http switch.',
        apiKeyRef: 'API key',
        apiKeyHint: 'A literal key is stored in DSH credentials; $ENV_NAME uses an environment variable. The key never enters the plugin config. Leave blank to keep the current key.',
        apiKeyStored: 'Stored in DSH credentials; leave blank to keep it',
        apiKeyEnv: 'An environment variable is configured; leave blank to keep it, or enter $ENV_NAME',
        apiKeyEmpty: 'Enter a key, or $ENV_NAME; leave blank for no authentication',
        allowInsecure: 'Allow local/LAN http endpoint',
        egress: 'I acknowledge that merges send project text to this model',
        egressWarning: 'This is the egress consent. After saving, idle or max-turn merges call the model automatically.',
        current: 'Current',
        ready: 'merging enabled',
        blocked: 'merging disabled',
        egressMissing: 'egress not acknowledged',
        notConfigured: 'No model configured',
        save: 'Save model settings',
        saved: 'Model settings saved; the plugin is restarting to apply them.',
        clear: 'Clear model',
        refreshCustom: 'Refresh models',
        customModels: 'Models returned by the endpoint',
        noCustomModels: 'No model list has been fetched yet; click "Refresh models" to load the endpoint\'s models.',
        writable: 'Config not writable',
        writableHint: 'This plugin was not loaded from the profile, so model settings cannot be saved here.',
      },
      global: {
        intro: 'Global memory condenses the projects you worked on into one short block shared across projects. The database is a SQLite file (global-memory.db) in the DSH user directory, outside every project. It is not injected by default.',
        path: 'Database',
        projectsCount: 'Projects with a summary',
        unavailable: 'Database unavailable',
        unavailableHint: 'This Node runtime has no node:sqlite, or the file cannot be opened. The project archive is unaffected.',
        disabledHint: 'globalMemoryEnabled is off in the config',
        inject: 'Inject the global memory digest as a <system-reminder>',
        injectHint: 'When on, the first request of a session carries a digest of the most recent projects as a <system-reminder> placed after your message and before the runtime-context snapshot; it is sent again only when the digest changes. Saving restarts the plugin to apply it.',
        summaryChars: 'Character limit per project summary',
        digestChars: 'Character limit of the injected digest',
        recentProjects: 'Projects folded into the digest',
        charsHint: 'Inclusive limit; the model is asked once more when it overshoots, then the answer is cut and marked: ',
        projectsHint: 'Only this many of the most recent projects enter the digest: ',
        save: 'Save global settings',
        saved: 'Saved; the plugin is restarting to apply the new settings.',
        restartSlow: 'Saved; the plugin is taking long to restart. Press Refresh in a moment.',
        digest: 'Injected digest',
        digestEmpty: 'No digest yet. Wait for a merge/fold, or press “Rebuild digest”.',
        projectCount: 'Projects',
        rebuildDigest: 'Rebuild digest',
        rebuilt: 'The digest was rebuilt.',
        summaries: 'Stored project summaries',
        summariesEmpty: 'No project summary yet; one is written after a merge/fold.',
        resummarize: 'Re-summarize',
        updatedOne: 'The project summary was updated.',
        remove: 'Remove',
        removed: 'The project summary was removed.',
        updated: 'Updated',
        chars: 'chars',
        localBadge: 'local excerpt',
        model: 'Summary model',
        modelLocal: 'No model configured: a marked excerpt is stored, nothing is sent',
        notWritableHint: 'This plugin was not loaded from the profile, so global memory settings cannot be saved here.',
      },
      directive: {
        intro: 'Write the requirements every conversation should follow. It becomes one section of the system prompt, ahead of the memory pointer and the user profile this plugin adds, and applies from the next request on.',
        enable: 'Inject the user directive into the system prompt',
        enableHint: 'When off, the text is kept but not injected. Off by default.',
        label: 'Directive',
        placeholder: 'For example: answer in Chinese, lead with the conclusion; never run a destructive command for me.',
        charsHint: 'Inclusive limit, counted so far: ',
        overLimit: 'over the limit',
        save: 'Save directive',
        saved: 'Saved; the plugin is restarting to apply the new settings.',
        restartSlow: 'Saved; the plugin is taking long to restart. Press Refresh in a moment.',
        empty: 'The directive is empty; an on switch injects nothing.',
        position: 'Injected as a system prompt section, after the tool documentation and before the memory pointer.',
        notWritableHint: 'This plugin was not loaded from the profile, so the directive cannot be saved here.',
      },
    }

    function readLocaleId(bound) {
      const fromProp = bound?.getLocale?.()?.active
      if (typeof fromProp === 'string') return fromProp
      try {
        const direct = ctxLocale?.getSnapshot?.()?.active
        if (typeof direct === 'string') return direct
      } catch {
        /* teardown */
      }
      return undefined
    }

    function pickCopy(bound) {
      const id = readLocaleId(bound)
      return typeof id === 'string' && /^en/i.test(id) ? en : zh
    }

    // -----------------------------------------------------------------------
    // Host transport
    // -----------------------------------------------------------------------
    const DISCOVERY_PATH = '/plugin/dsh-local-memory/endpoint'
    let endpointPromise

    function endpoint() {
      if (endpointPromise === undefined) {
        endpointPromise = callRaw(DISCOVERY_PATH, { method: 'GET' })
          .then(payload => {
            if (typeof payload?.path === 'string' && payload.path !== '') return payload.path
            throw new Error('the memory plugin did not return a route')
          })
          .catch(error => {
            endpointPromise = undefined
            throw error
          })
      }
      return endpointPromise
    }

    function forgetEndpoint() {
      endpointPromise = undefined
    }

    const RESTART_BACKOFF_MS = [0, 80, 160, 320, 640, 1000]

    function isRestartingChannel(error) {
      const message = String(error?.message ?? '')
      return message === 'HTTP 404'
        || message === 'HTTP 403'
        || message === 'the memory plugin did not return a route'
        || error instanceof TypeError
    }

    function sleep(ms) {
      return new Promise(resolve => {
        setTimeout(resolve, ms)
      })
    }

    function callRaw(path, init) {
      return fetch(path, { ...init, cache: 'no-store', credentials: 'same-origin' }).then(async response => {
        const text = await response.text()
        let payload
        try {
          payload = text === '' ? {} : JSON.parse(text)
        } catch {
          payload = { problem: text.slice(0, 400) }
        }
        if (!response.ok) {
          const json = (response.headers.get('content-type') ?? '').includes('application/json')
          const detail = json && typeof payload?.problem === 'string' ? payload.problem : `HTTP ${response.status}`
          throw new Error(detail)
        }
        return payload
      })
    }

    async function callOnce(method, args) {
      const path = await endpoint()
      const payload = await callRaw(`${path}?method=${encodeURIComponent(method)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(args ?? {}),
      })
      if (typeof payload?.problem === 'string') throw new Error(payload.problem)
      return payload
    }

    async function call(method, args) {
      let failure
      for (const delay of RESTART_BACKOFF_MS) {
        if (delay > 0) await sleep(delay)
        try {
          return await callOnce(method, args)
        } catch (error) {
          if (!isRestartingChannel(error)) throw error
          failure = error
          forgetEndpoint()
        }
      }
      throw failure
    }

    const RESTART_WAIT_MS = 30_000
    const RESTART_POLL_MS = 250

    /**
     * Wait until the plugin's route exists again.
     *
     * Saving a setting restarts the plugin fiber, which disposes the old
     * per-activation route and mints a new path. Discovery is the honest
     * signal: it answers exactly when the new activation registered its
     * routes, so polling it is what tells "still restarting" from "gone".
     */
    async function waitForRoute({ timeoutMs = RESTART_WAIT_MS, intervalMs = RESTART_POLL_MS } = {}) {
      const started = Date.now()
      for (;;) {
        forgetEndpoint()
        try {
          await endpoint()
          return true
        } catch {
          if (Date.now() - started >= timeoutMs) return false
          await sleep(intervalMs)
        }
      }
    }

    /** Run a call; when the failure looks like a restart, wait for the route and retry once. */
    async function callThroughRestart(run) {
      try {
        return await run()
      } catch (error) {
        if (!isRestartingChannel(error)) throw error
        if (!(await waitForRoute())) throw error
        return await run()
      }
    }

    // -----------------------------------------------------------------------
    // Small controls
    // -----------------------------------------------------------------------
    const CSS = `
.dlm-section{display:flex;flex-direction:column;gap:14px;min-width:0;color:var(--dsw-alias-label-primary);font-family:inherit}
.dlm-title{margin:0;font-size:18px;line-height:26px;font-weight:600}
.dlm-intro{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;max-width:720px}
.dlm-tabs{display:flex;gap:2px;border-bottom:.5px solid var(--dsw-alias-border-l1);margin-top:2px}
.dlm-tab{font:inherit;font-size:13px;line-height:20px;padding:7px 12px;color:var(--dsw-alias-label-secondary);background:transparent;border:none;border-bottom:2px solid transparent;cursor:pointer}
.dlm-tab:hover{color:var(--dsw-alias-label-primary)}
.dlm-tab[data-active=true]{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600}
.dlm-panel{display:flex;flex-direction:column;gap:12px;min-width:0}
.dlm-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dlm-label{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.dlm-hint{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;max-width:680px}
.dlm-chip{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.dlm-chip[data-tone=ok]{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-success-primary)}
.dlm-chip[data-tone=warn]{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-warn-primary)}
.dlm-chip[data-tone=bad]{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary)}
.dlm-button{font:inherit;font-size:13px;line-height:20px;cursor:pointer;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border:.5px solid var(--dsw-alias-border-l2);border-radius:6px;padding:5px 12px}
.dlm-button:hover:not(:disabled){background:var(--dsw-alias-bg-overlay)}
.dlm-button:disabled{cursor:default;opacity:.55}
.dlm-button[data-variant=primary]{background:var(--dsw-alias-brand-primary);border-color:transparent;color:var(--dsw-alias-label-inverse,#fff)}
.dlm-button[data-variant=danger]{color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-primary))}
.dlm-input,.dlm-select,.dlm-textarea{font:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l2);border-radius:6px;padding:5px 8px;box-sizing:border-box}
.dlm-input,.dlm-select{min-width:180px;max-width:420px}
.dlm-input:focus-visible,.dlm-select:focus-visible,.dlm-textarea:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dlm-textarea{width:100%;min-height:320px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:18px}
.dlm-field{display:flex;flex-direction:column;gap:4px;max-width:680px}
.dlm-layout{display:grid;grid-template-columns:240px minmax(0,1fr);gap:12px;align-items:start}
.dlm-list{display:flex;flex-direction:column;gap:2px;max-height:420px;overflow:auto;border:.5px solid var(--dsw-alias-border-l1);border-radius:8px;padding:4px}
.dlm-file{font:inherit;text-align:left;background:transparent;border:none;border-radius:6px;padding:8px 10px;cursor:pointer;color:var(--dsw-alias-label-secondary);display:flex;flex-direction:row;align-items:center;justify-content:space-between;gap:14px}
.dlm-file:hover{background:var(--dsw-alias-bg-layer-2)}
.dlm-file:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.dlm-file[data-active=true]{background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary)}
.dlm-file-name{font-size:calc(var(--dlm-read-font-size,14px) - 1px);line-height:1.45;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dlm-file-meta{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);text-align:right;white-space:nowrap}
.dlm-pre{margin:0;padding:12px 14px;background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l1);border-radius:8px;max-height:440px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:var(--dlm-read-font-size,14px);line-height:1.6;color:var(--dsw-alias-label-primary)}
.dlm-font-controls{display:inline-flex;align-items:center;gap:2px;padding:1px;border:.5px solid var(--dsw-alias-border-l1);border-radius:7px;background:var(--dsw-alias-bg-layer-1)}
.dlm-font-button{font:inherit;font-size:12px;line-height:18px;cursor:pointer;color:var(--dsw-alias-label-secondary);background:transparent;border:none;border-radius:5px;padding:2px 8px}
.dlm-font-button:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.dlm-font-button:disabled{cursor:default;opacity:.45}
.dlm-font-button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.dlm-font-value{min-width:36px;text-align:center;font-size:11px;line-height:18px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dlm-dialog{width:min(920px,92vw);max-height:86vh;margin:auto;padding:0;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background-color:var(--dsw-alias-bg-base,Canvas);background-image:linear-gradient(var(--dsw-alias-bg-overlay,transparent),var(--dsw-alias-bg-overlay,transparent));color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;box-shadow:0 18px 60px rgba(0,0,0,.28)}
.dlm-dialog:not([open]){display:none}
.dlm-dialog::backdrop{background:rgba(0,0,0,.45)}
.dlm-dialog-head{display:flex;align-items:flex-start;gap:12px;padding:14px 16px;border-bottom:.5px solid var(--dsw-alias-border-l1)}
.dlm-dialog-heading{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}
.dlm-dialog-title{margin:0;font-size:calc(var(--dlm-read-font-size,14px) + 1px);line-height:1.45;font-weight:600;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dlm-dialog-meta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dlm-dialog-body{overflow:auto;padding:14px 16px;display:flex;flex-direction:column;gap:10px;min-height:0}
.dlm-dialog-body .dlm-pre{max-height:none;border:none;padding:0;background:transparent}
.dlm-dialog-foot{display:flex;justify-content:flex-end;gap:8px;padding:10px 16px;border-top:.5px solid var(--dsw-alias-border-l1)}
.dlm-empty{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}
.dlm-error{margin:0;color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-primary));font-size:13px;line-height:20px}
.dlm-ok{margin:0;color:var(--dsw-alias-state-success-primary,var(--dsw-alias-label-secondary));font-size:12px;line-height:18px}
.dlm-card{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
.dlm-check{display:flex;align-items:flex-start;gap:8px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}
.dlm-check input{margin-top:3px}
.dlm-switch{display:flex;align-items:center;gap:10px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);cursor:pointer;max-width:680px}
.dlm-switch input{appearance:none;-webkit-appearance:none;flex:0 0 auto;position:relative;width:36px;height:20px;margin:0;border-radius:10px;background:var(--dsw-alias-bg-layer-2);border:.5px solid var(--dsw-alias-border-l2);cursor:pointer;transition:background-color .12s ease,border-color .12s ease}
.dlm-switch input::after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:transform .12s ease,background-color .12s ease}
.dlm-switch input:checked{background:var(--dsw-alias-brand-primary);border-color:transparent}
.dlm-switch input:checked::after{transform:translateX(16px);background:var(--dsw-alias-label-inverse,#fff)}
.dlm-switch input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dlm-switch input:disabled{cursor:default;opacity:.55}
.dlm-switch input:disabled+.dlm-switch-text{cursor:default;opacity:.55}
.dlm-switch-text{min-width:0}
.dlm-textarea-short{width:100%;min-height:132px}
.dlm-divider{height:.5px;background:var(--dsw-alias-border-l1);margin:2px 0}
`

    function useAsync(run, deps, { patient = false } = {}) {
      const [state, setState] = React.useState({ status: 'loading', data: undefined, error: undefined })
      const [nonce, setNonce] = React.useState(0)
      React.useEffect(() => {
        let live = true
        setState({ status: 'loading', data: undefined, error: undefined })
        const load = patient ? () => callThroughRestart(run) : run
        load()
          .then(data => {
            if (live) setState({ status: 'ready', data, error: undefined })
          })
          .catch(error => {
            if (live) setState({ status: 'failed', data: undefined, error: String(error?.message ?? error) })
          })
        return () => {
          live = false
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [...deps, nonce])
      return [state, () => setNonce(n => n + 1)]
    }

    function Loading({ t }) {
      return jsx('p', { className: 'dlm-empty', children: t.loading })
    }

    function Failure({ t, error, onRetry }) {
      return jsxs('div', {
        className: 'dlm-panel',
        children: [
          jsx('p', { className: 'dlm-error', children: t.error.network }),
          jsx('p', { className: 'dlm-hint', children: error }),
          jsx('button', { type: 'button', className: 'dlm-button', onClick: onRetry, children: t.retry }),
        ],
      })
    }

    function Chips({ rows }) {
      return jsx('div', {
        className: 'dlm-row',
        children: rows.filter(Boolean).map((row, index) => jsx('span', {
          className: 'dlm-chip',
          'data-tone': row.tone,
          children: row.text,
        }, `${row.text}-${index}`)),
      })
    }

    // -----------------------------------------------------------------------
    // Files tab
    // -----------------------------------------------------------------------
    const FONT_KEY = 'dsh-local-memory:read-font-size'
    const FONT_DEFAULT = 14
    const FONT_MIN = 10
    const FONT_MAX = 24

    function readStoredFontSize() {
      try {
        const value = Number(window.localStorage?.getItem(FONT_KEY))
        if (Number.isFinite(value) && value >= FONT_MIN && value <= FONT_MAX) return Math.round(value)
      } catch {
        // Private contexts can refuse localStorage; the effect just loses persistence.
      }
      return FONT_DEFAULT
    }

    function FontControls({ size, onChange, t }) {
      const set = next => onChange(Math.min(FONT_MAX, Math.max(FONT_MIN, next)))
      return jsxs('div', {
        className: 'dlm-font-controls',
        role: 'group',
        'aria-label': t.files.fontSize,
        children: [
          jsx('button', {
            type: 'button',
            className: 'dlm-font-button',
            disabled: size <= FONT_MIN,
            title: t.files.fontSmaller,
            'aria-label': t.files.fontSmaller,
            onClick: () => set(size - 1),
            children: 'A−',
          }),
          jsx('span', { className: 'dlm-font-value', children: `${size}px` }),
          jsx('button', {
            type: 'button',
            className: 'dlm-font-button',
            disabled: size >= FONT_MAX,
            title: t.files.fontLarger,
            'aria-label': t.files.fontLarger,
            onClick: () => set(size + 1),
            children: 'A+',
          }),
          jsx('button', {
            type: 'button',
            className: 'dlm-font-button',
            disabled: size === FONT_DEFAULT,
            title: t.files.fontReset,
            'aria-label': t.files.fontReset,
            onClick: () => set(FONT_DEFAULT),
            children: '↺',
          }),
        ],
      })
    }

    const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/

    /**
     * Path identity for matching a Session working directory against a listed
     * project: Host paths come back resolved, but Windows spellings differ in
     * case and separator, and a trailing separator is not a difference.
     */
    function workspaceKey(value) {
      if (typeof value !== 'string') return ''
      const text = value.trim()
      if (text === '') return ''
      return WINDOWS_PATH.test(text)
        ? text.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
        : text.replace(/\/+$/, '')
    }

    /** The Session your main view shows — the one reference source a page may read as "current". */
    function mainViewCwd(state) {
      for (const session of Object.values(state?.byId ?? {})) {
        if ((session?.retainedBy?.mainView ?? 0) > 0) return session.cwd
      }
      return undefined
    }

    /** Stands in when this composition provides no Session list: no current Session to follow. */
    function useNoSessions() {}

    /**
     * The project the workspace picker opens on: the active Session's working
     * directory when the catalog lists it, otherwise the first project.
     */
    function defaultRoot(projects, activeCwd) {
      const key = workspaceKey(activeCwd)
      const active = key === '' ? undefined : projects.find(project => workspaceKey(project.path) === key)
      return active?.path ?? projects[0]?.path
    }

    function FilesTab({ t, useSessions }) {
      const [overview, reloadOverview] = useAsync(() => call('overview', {}), [], { patient: true })
      const [selectedRoot, setSelectedRoot] = React.useState(undefined)
      // `useSessions` and the Session phase arrive as root standard props; a
      // composition without them simply keeps the first-project default.
      const useSessionList = typeof useSessions === 'function' ? useSessions : useNoSessions
      const sessionsPhase = useSessionList(state => state?.phase)
      const activeCwd = useSessionList(mainViewCwd)
      const [dialog, setDialog] = React.useState(undefined)
      const [fontSize, setFontSize] = React.useState(readStoredFontSize)
      const dialogRef = React.useRef(null)

      const changeFontSize = next => {
        const value = Math.min(FONT_MAX, Math.max(FONT_MIN, next))
        setFontSize(value)
        try {
          window.localStorage?.setItem(FONT_KEY, String(value))
        } catch {
          // Persistence is a convenience; the current view still changes.
        }
      }

      React.useEffect(() => {
        if (selectedRoot !== undefined || overview.status !== 'ready') return
        const projects = overview.data?.projects ?? []
        if (projects.length === 0) return
        // A loading catalog has not named a current Session yet; wait for it
        // rather than defaulting to the first project and switching underfoot.
        if (sessionsPhase === 'pending') return
        const first = defaultRoot(projects, activeCwd)
        if (first !== undefined) setSelectedRoot(first)
      }, [overview, selectedRoot, sessionsPhase, activeCwd])

      const [listing, reloadListing] = useAsync(
        () => (selectedRoot === undefined ? Promise.resolve(undefined) : call('files', { projectRoot: selectedRoot })),
        [selectedRoot],
        { patient: true },
      )

      React.useEffect(() => {
        if (dialog === undefined) return undefined
        const element = dialogRef.current
        if (element !== null && !element.open) element.showModal()
        return () => {
          if (element !== null && element.open) element.close()
        }
      }, [dialog?.name])

      function openFile(name) {
        setDialog({ name, status: 'loading' })
        call('file', { projectRoot: selectedRoot, name })
          .then(data => {
            setDialog(current => (current?.name === name ? { name, status: 'ready', data } : current))
          })
          .catch(error => {
            setDialog(current => (current?.name === name
              ? { name, status: 'failed', error: String(error?.message ?? error) }
              : current))
          })
      }

      if (overview.status === 'loading') return jsx(Loading, { t })
      if (overview.status === 'failed') return jsx(Failure, { t, error: overview.error, onRetry: reloadOverview })
      const projects = overview.data?.projects ?? []
      if (projects.length === 0) return jsx('p', { className: 'dlm-empty', children: t.files.noProject })

      const data = listing.data
      const dialogData = dialog?.status === 'ready' ? dialog.data : undefined

      const fileDialog = dialog === undefined ? null : jsxs('dialog', {
        ref: dialogRef,
        className: 'dlm-dialog',
        style: { '--dlm-read-font-size': `${fontSize}px` },
        'aria-label': dialog.name,
        onClose: () => setDialog(undefined),
        onClick: event => {
          if (event.target === event.currentTarget) dialogRef.current?.close()
        },
        children: [
          jsxs('div', {
            className: 'dlm-dialog-head',
            children: [
              jsxs('div', {
                className: 'dlm-dialog-heading',
                children: [
                  jsx('h3', { className: 'dlm-dialog-title', children: dialog.name }),
                  jsx('span', {
                    className: 'dlm-dialog-meta',
                    children: dialogData === undefined
                      ? t.files.loadingFile
                      : `${dialogData.chars ?? 0} ${t.files.chars}`
                        + (dialogData.modified ? ` · ${t.files.modified} ${dialogData.modified}` : ''),
                  }),
                ],
              }),
              jsx(FontControls, { size: fontSize, onChange: changeFontSize, t }),
              jsx('button', {
                type: 'button',
                className: 'dlm-button',
                onClick: () => dialogRef.current?.close(),
                children: t.files.close,
              }),
            ],
          }),
          jsx('div', {
            className: 'dlm-dialog-body',
            children: dialog.status === 'loading'
              ? jsx('p', { className: 'dlm-empty', children: t.files.loadingFile })
              : dialog.status === 'failed'
                ? jsx('p', { className: 'dlm-error', children: dialog.error })
                : jsx('pre', { className: 'dlm-pre', children: dialogData?.text ?? '' }),
          }),
          jsx('div', {
            className: 'dlm-dialog-foot',
            children: jsx('button', {
              type: 'button',
              className: 'dlm-button',
              onClick: () => dialogRef.current?.close(),
              children: t.files.close,
            }),
          }),
        ],
      })

      return jsxs('div', {
        className: 'dlm-panel',
        style: { '--dlm-read-font-size': `${fontSize}px` },
        children: [
          jsxs('div', {
            className: 'dlm-row',
            children: [
              jsx('label', { className: 'dlm-label', children: t.files.choose }),
              jsx('select', {
                className: 'dlm-select',
                value: selectedRoot ?? '',
                onChange: event => {
                  setSelectedRoot(event.currentTarget.value)
                  setDialog(undefined)
                },
                children: projects.map(project => jsx('option', {
                  value: project.path,
                  children: `${project.title} · ${project.path}`,
                }, project.path)),
              }),
              jsx('button', {
                type: 'button',
                className: 'dlm-button',
                onClick: () => {
                  reloadOverview()
                  reloadListing()
                },
                children: t.refresh,
              }),
              jsx(FontControls, { size: fontSize, onChange: changeFontSize, t }),
            ],
          }),
          listing.status === 'loading' ? jsx(Loading, { t }) : null,
          listing.status === 'failed' ? jsx(Failure, { t, error: listing.error, onRetry: reloadListing }) : null,
          data === undefined ? null : jsxs('div', {
            className: 'dlm-panel',
            children: [
              jsx('p', { className: 'dlm-hint', children: `${t.files.projectPath}: ${data.archive}` }),
              jsx('p', { className: 'dlm-hint', children: t.files.openHint }),
              jsx(Chips, {
                rows: [
                  { text: data.project.exists ? `${t.files.asOf} ${data.project.asOf ?? '?'}` : t.files.none, tone: data.project.exists ? 'ok' : 'warn' },
                  { text: `${t.files.pending}: ${data.pending.total}` },
                  data.pending.badLines > 0 ? { text: `${t.files.badLines}: ${data.pending.badLines}`, tone: 'bad' } : null,
                  data.lastMerge ? { text: `${t.files.lastMerge}: ${data.lastMerge.status}` } : null,
                  data.lastFold ? { text: `${t.files.lastFold}: ${data.lastFold.status}` } : null,
                ],
              }),
              (data.files ?? []).length === 0
                ? jsx('p', { className: 'dlm-empty', children: t.files.empty })
                : jsx('div', {
                    className: 'dlm-list',
                    children: data.files.map(row => jsx('button', {
                      type: 'button',
                      className: 'dlm-file',
                      'data-active': row.name === dialog?.name,
                      onClick: () => openFile(row.name),
                      children: [
                        jsx('span', { className: 'dlm-file-name', children: row.name }),
                        jsx('span', {
                          className: 'dlm-file-meta',
                          children: `${row.chars ?? 0} ${t.files.chars}`
                            + (row.kind === 'day' && row.segments !== undefined ? ` · ${row.segments} ${t.files.segments}` : '')
                            + (row.modified ? ` · ${row.modified}` : ''),
                        }),
                      ],
                    }, row.name)),
                  }),
            ],
          }),
          fileDialog,
        ],
      })
    }

    // -----------------------------------------------------------------------
    // Profile tab
    // -----------------------------------------------------------------------
    function ProfileTab({ t }) {
      const [state, reload] = useAsync(() => call('profile', {}), [], { patient: true })
      const [text, setText] = React.useState(undefined)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(undefined)
      const [problem, setProblem] = React.useState(undefined)
      // A reload must adopt the file's new text; an ordinary re-render must not
      // discard what the user is typing. The flag is what tells them apart.
      const adoptReload = React.useRef(true)

      React.useEffect(() => {
        if (state.status !== 'ready') return
        const data = state.data ?? {}
        if (text === undefined || adoptReload.current === true) {
          adoptReload.current = false
          setText(data.exists ? data.text : data.template ?? '')
        }
      }, [state, text])

      const reread = () => {
        adoptReload.current = true
        setProblem(undefined)
        setNotice(undefined)
        reload()
      }

      if (state.status === 'loading') return jsx(Loading, { t })
      if (state.status === 'failed') return jsx(Failure, { t, error: state.error, onRetry: reload })
      const data = state.data ?? {}
      if (text === undefined) return jsx(Loading, { t })
      const dirty = text !== (data.exists ? data.text : data.template ?? '')
      const maxChars = data.maxChars ?? 20000

      async function save() {
        setBusy(true)
        setProblem(undefined)
        setNotice(undefined)
        try {
          const saved = await call('saveProfile', { text })
          setNotice(t.profile.saved)
          setText(saved.text ?? text)
          reload()
        } catch (error) {
          setProblem(String(error?.message ?? error))
        } finally {
          setBusy(false)
        }
      }

      return jsxs('div', {
        className: 'dlm-panel',
        children: [
          jsx('p', { className: 'dlm-hint', children: t.profile.intro }),
          jsx(Chips, {
            rows: [
              { text: `${t.profile.path}: ${data.path}` },
              { text: data.exists ? t.profile.exists : t.profile.missing, tone: data.exists ? 'ok' : 'warn' },
              data.updatedAt ? { text: `${t.profile.updated}: ${data.updatedAt}` } : null,
            ],
          }),
          jsx('textarea', {
            className: 'dlm-textarea',
            value: text,
            spellCheck: false,
            maxLength: maxChars,
            onChange: event => {
              setText(event.currentTarget.value)
              setNotice(undefined)
            },
          }),
          jsx('p', {
            className: 'dlm-hint',
            children: `${text.length} / ${maxChars} ${t.profile.chars}`
              + (dirty ? ` · ${t.profile.unsaved}` : ''),
          }),
          problem === undefined ? null : jsx('p', { className: 'dlm-error', children: problem }),
          notice === undefined ? null : jsx('p', { className: 'dlm-ok', children: notice }),
          jsxs('div', {
            className: 'dlm-row',
            children: [
              jsx('button', {
                type: 'button',
                className: 'dlm-button',
                'data-variant': 'primary',
                disabled: busy,
                onClick: save,
                children: t.profile.save,
              }),
              jsx('button', {
                type: 'button',
                className: 'dlm-button',
                disabled: busy,
                onClick: () => {
                  setText(data.exists ? data.text : data.template ?? '')
                  setProblem(undefined)
                  setNotice(undefined)
                },
                children: t.profile.discard,
              }),
              jsx('button', {
                type: 'button',
                className: 'dlm-button',
                disabled: busy,
                onClick: reread,
                children: t.profile.reload,
              }),
            ],
          }),
        ],
      })
    }

    // -----------------------------------------------------------------------
    // Model tab
    // -----------------------------------------------------------------------
    function ModelTab({ t }) {
      const [state, reload] = useAsync(() => call('settings', {}), [], { patient: true })
      const [providersState] = useAsync(() => call('providers', {}), [], { patient: true })
      const [form, setForm] = React.useState(undefined)
      const [models, setModels] = React.useState({ status: 'idle', rows: [], error: undefined })
      const [customModels, setCustomModels] = React.useState({ status: 'idle', rows: [], error: undefined })
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(undefined)
      const [problem, setProblem] = React.useState(undefined)

      React.useEffect(() => {
        if (state.status !== 'ready' || form !== undefined) return
        const model = state.data?.model ?? {}
        setForm({
          route: model.route === 'provider' || model.route === 'endpoint' ? model.route : 'none',
          provider: model.provider ?? '',
          model: model.model ?? '',
          baseURL: model.baseURL ?? '',
          apiKey: '',
          apiKeyKind: model.apiKeyKind ?? 'none',
          allowInsecureBaseURL: Boolean(model.allowInsecureBaseURL),
          egressAcknowledged: Boolean(model.egressAcknowledged),
        })
      }, [state, form])

      const providers = providersState.data?.providers ?? []

      async function loadModels(provider) {
        if (provider === '') {
          setModels({ status: 'idle', rows: [], error: undefined })
          return
        }
        setModels({ status: 'loading', rows: [], error: undefined })
        try {
          const data = await call('models', { provider })
          setModels({ status: 'ready', rows: data.models ?? [], error: undefined })
        } catch (error) {
          setModels({ status: 'failed', rows: [], error: String(error?.message ?? error) })
        }
      }

      React.useEffect(() => {
        if (form?.route !== 'provider' || form.provider === '') return
        void loadModels(form.provider)
      }, [form?.route, form?.provider])

      if (state.status === 'loading') return jsx(Loading, { t })
      if (state.status === 'failed') return jsx(Failure, { t, error: state.error, onRetry: reload })
      if (form === undefined) return jsx(Loading, { t })

      const data = state.data ?? {}
      const writable = data.writable !== false
      const current = data.model ?? {}

      function update(patch) {
        setForm({ ...form, ...patch })
        setNotice(undefined)
        setProblem(undefined)
      }

      async function refreshCustom() {
        setCustomModels({ status: 'loading', rows: [], error: undefined })
        try {
          const data = await call('customModels', {
            baseURL: form.baseURL,
            apiKey: form.apiKey,
            allowInsecureBaseURL: form.allowInsecureBaseURL,
          })
          setCustomModels({ status: 'ready', rows: data.models ?? [], error: undefined })
        } catch (error) {
          setCustomModels({ status: 'failed', rows: [], error: String(error?.message ?? error) })
        }
      }

      async function save() {
        setBusy(true)
        setProblem(undefined)
        setNotice(undefined)
        try {
          await call('saveModel', {
            route: form.route,
            provider: form.provider,
            model: form.model,
            baseURL: form.baseURL,
            apiKey: form.apiKey,
            allowInsecureBaseURL: form.allowInsecureBaseURL,
            egressAcknowledged: form.egressAcknowledged,
          })
          setNotice(t.model.saved)
          // The plugin restarts to apply the new config; read again only once
          // its route is back, or the page would show a false failure.
          if (await waitForRoute()) reload()
        } catch (error) {
          setProblem(String(error?.message ?? error))
        } finally {
          setBusy(false)
        }
      }

      // One input edits the model id; the last refresh only feeds its
      // suggestions. A separate <select> could not show a saved id that is not
      // in the freshly fetched list, and showed its placeholder ("—") on every
      // mount because the fetched list lives only in this component's state.
      const modelOptions = form.route === 'provider' ? models.rows : customModels.rows

      return jsxs('div', {
        className: 'dlm-panel',
        children: [
          jsx('p', { className: 'dlm-hint', children: t.model.intro }),
          jsx(Chips, {
            rows: [
              { text: `${t.model.current}: ${current.label ?? t.model.notConfigured}` },
              { text: current.ready ? t.model.ready : t.model.blocked, tone: current.ready ? 'ok' : 'warn' },
              current.egressAcknowledged ? null : { text: t.model.egressMissing, tone: 'warn' },
            ],
          }),
          !writable ? jsxs('div', {
            className: 'dlm-card',
            children: [
              jsx('p', { className: 'dlm-error', children: t.model.writable }),
              jsx('p', { className: 'dlm-hint', children: t.model.writableHint }),
            ],
          }) : null,
          jsxs('div', {
            className: 'dlm-field',
            children: [
              jsx('label', { className: 'dlm-label', children: t.model.route }),
              jsx('select', {
                className: 'dlm-select',
                value: form.route,
                disabled: !writable || busy,
                onChange: event => update({ route: event.currentTarget.value }),
                children: [
                  jsx('option', { value: 'provider', children: t.model.dsh }),
                  jsx('option', { value: 'endpoint', children: t.model.custom }),
                  jsx('option', { value: 'none', children: t.model.none }),
                ],
              }),
            ],
          }),
          form.route === 'provider' ? jsxs('div', {
            className: 'dlm-card',
            children: [
              jsxs('div', {
                className: 'dlm-field',
                children: [
                  jsx('label', { className: 'dlm-label', children: t.model.provider }),
                  jsx('select', {
                    className: 'dlm-select',
                    value: form.provider,
                    disabled: busy,
                    onChange: event => update({ provider: event.currentTarget.value, model: '' }),
                    children: [
                      jsx('option', { value: '', children: '—' }),
                      providers.map(row => jsx('option', { value: row.id, children: `${row.name} (${row.id})` }, row.id)),
                    ],
                  }),
                  jsx('p', { className: 'dlm-hint', children: providersState.data?.problem ?? t.model.providerHint }),
                ],
              }),
              jsxs('div', {
                className: 'dlm-field',
                children: [
                  jsx('label', { className: 'dlm-label', htmlFor: 'dlm-model-id', children: t.model.model }),
                  jsxs('div', {
                    className: 'dlm-row',
                    children: [
                      jsx('input', {
                        id: 'dlm-model-id',
                        className: 'dlm-input',
                        type: 'text',
                        autoComplete: 'off',
                        list: 'dlm-model-suggestions',
                        value: form.model,
                        disabled: busy,
                        placeholder: t.model.modelHint,
                        onChange: event => update({ model: event.currentTarget.value }),
                      }),
                      jsx('button', {
                        type: 'button',
                        className: 'dlm-button',
                        disabled: busy || form.provider === '',
                        onClick: () => loadModels(form.provider),
                        children: t.model.refreshModels,
                      }),
                      jsx('datalist', {
                        id: 'dlm-model-suggestions',
                        children: modelOptions.map(row => jsx('option', {
                          value: row.id,
                          children: row.name !== row.id ? `${row.name} (${row.id})` : row.id,
                        }, row.id)),
                      }),
                    ],
                  }),
                  models.status === 'loading' ? jsx('p', { className: 'dlm-hint', children: t.model.loadingModels }) : null,
                  models.status === 'failed' ? jsx('p', { className: 'dlm-error', children: models.error }) : null,
                  models.status === 'ready' && models.rows.length === 0 ? jsx('p', { className: 'dlm-hint', children: t.model.noModels }) : null,
                ],
              }),
            ],
          }) : null,
          form.route === 'endpoint' ? jsxs('div', {
            className: 'dlm-card',
            children: [
              jsxs('div', {
                className: 'dlm-field',
                children: [
                  jsx('label', { className: 'dlm-label', children: t.model.baseURL }),
                  jsx('input', {
                    className: 'dlm-input',
                    type: 'url',
                    value: form.baseURL,
                    disabled: busy,
                    placeholder: 'https://host/v1',
                    onChange: event => update({ baseURL: event.currentTarget.value }),
                  }),
                  jsx('p', { className: 'dlm-hint', children: t.model.baseURLHint }),
                ],
              }),
              jsxs('div', {
                className: 'dlm-field',
                children: [
                  jsx('label', { className: 'dlm-label', children: t.model.apiKeyRef }),
                  jsx('input', {
                    className: 'dlm-input',
                    type: 'text',
                    value: form.apiKey,
                    disabled: busy,
                    autoComplete: 'off',
                    placeholder: form.apiKeyKind === 'stored'
                      ? t.model.apiKeyStored
                      : form.apiKeyKind === 'env'
                        ? t.model.apiKeyEnv
                        : t.model.apiKeyEmpty,
                    onChange: event => update({ apiKey: event.currentTarget.value }),
                  }),
                  jsx('p', { className: 'dlm-hint', children: t.model.apiKeyHint }),
                ],
              }),
              jsx('label', {
                className: 'dlm-check',
                children: [
                  jsx('input', {
                    type: 'checkbox',
                    checked: form.allowInsecureBaseURL,
                    disabled: busy,
                    onChange: event => update({ allowInsecureBaseURL: event.currentTarget.checked }),
                  }),
                  jsx('span', { children: t.model.allowInsecure }),
                ],
              }),
              jsxs('div', {
                className: 'dlm-field',
                children: [
                  jsx('label', { className: 'dlm-label', htmlFor: 'dlm-model-id', children: t.model.model }),
                  jsxs('div', {
                    className: 'dlm-row',
                    children: [
                      jsx('input', {
                        id: 'dlm-model-id',
                        className: 'dlm-input',
                        type: 'text',
                        autoComplete: 'off',
                        list: 'dlm-model-suggestions',
                        value: form.model,
                        disabled: busy,
                        placeholder: t.model.modelHint,
                        onChange: event => update({ model: event.currentTarget.value }),
                      }),
                      jsx('button', {
                        type: 'button',
                        className: 'dlm-button',
                        disabled: busy,
                        onClick: refreshCustom,
                        children: t.model.refreshCustom,
                      }),
                      jsx('datalist', {
                        id: 'dlm-model-suggestions',
                        children: modelOptions.map(row => jsx('option', {
                          value: row.id,
                          children: row.name !== row.id ? `${row.name} (${row.id})` : row.id,
                        }, row.id)),
                      }),
                    ],
                  }),
                  customModels.status === 'loading' ? jsx('p', { className: 'dlm-hint', children: t.model.loadingModels }) : null,
                  customModels.status === 'failed' ? jsx('p', { className: 'dlm-error', children: customModels.error }) : null,
                  customModels.status === 'ready' && customModels.rows.length === 0
                    ? jsx('p', { className: 'dlm-hint', children: t.model.noModels })
                    : null,
                ],
              }),
            ],
          }) : null,
          jsx('div', { className: 'dlm-divider' }),
          jsx('label', {
            className: 'dlm-check',
            children: [
              jsx('input', {
                type: 'checkbox',
                checked: form.egressAcknowledged,
                disabled: !writable || busy || form.route === 'none',
                onChange: event => update({ egressAcknowledged: event.currentTarget.checked }),
              }),
              jsx('span', { children: t.model.egress }),
            ],
          }),
          jsx('p', { className: 'dlm-hint', children: t.model.egressWarning }),
          problem === undefined ? null : jsx('p', { className: 'dlm-error', children: problem }),
          notice === undefined ? null : jsx('p', { className: 'dlm-ok', children: notice }),
          jsxs('div', {
            className: 'dlm-row',
            children: [
              jsx('button', {
                type: 'button',
                className: 'dlm-button',
                'data-variant': 'primary',
                disabled: !writable || busy,
                onClick: save,
                children: t.model.save,
              }),
              jsx('button', {
                type: 'button',
                className: 'dlm-button',
                disabled: !writable || busy,
                onClick: () => {
                  update({ route: 'none', egressAcknowledged: false })
                  setNotice(undefined)
                },
                children: t.model.clear,
              }),
            ],
          }),
          modelOptions.length === 0 && form.route === 'endpoint' && customModels.status === 'idle'
            ? jsx('p', { className: 'dlm-hint', children: t.model.noCustomModels })
            : null,
        ],
      })
    }

    // -----------------------------------------------------------------------
    // Global memory tab
    // -----------------------------------------------------------------------
    function GlobalTab({ t }) {
      const [state, reload] = useAsync(() => call('globalMemory', {}), [], { patient: true })
      const [form, setForm] = React.useState(undefined)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(undefined)
      const [problem, setProblem] = React.useState(undefined)

      React.useEffect(() => {
        if (state.status !== 'ready' || form !== undefined) return
        const data = state.data ?? {}
        setForm({
          inject: data.inject === true,
          summaryChars: String(data.summaryChars ?? 500),
          digestChars: String(data.digestChars ?? 600),
          recentProjects: String(data.recentProjects ?? 5),
        })
      }, [state, form])

      if (state.status === 'loading') return jsx(Loading, { t })
      if (state.status === 'failed') return jsx(Failure, { t, error: state.error, onRetry: reload })
      const data = state.data ?? {}
      if (form === undefined) return jsx(Loading, { t })

      const limits = data.limits ?? {
        summaryChars: { min: 50, max: 4000 },
        digestChars: { min: 100, max: 6000 },
        recentProjects: { min: 1, max: 50 },
      }
      const writable = data.writable === true
      const projects = data.projects ?? []
      const digest = data.digest

      const set = (key, value) => {
        setForm(current => ({ ...current, [key]: value }))
        setNotice(undefined)
      }

      const run = async (work, done) => {
        setBusy(true)
        setProblem(undefined)
        setNotice(undefined)
        try {
          const result = await work()
          setNotice(done)
          if (result?.restarting === true) {
            // Saving settings restarts the plugin fiber. Reading again right
            // away races that restart and would show a false "cannot reach"
            // screen, so the buttons are re-enabled and the new route is
            // awaited before reading.
            setBusy(false)
            if (await waitForRoute()) {
              reload()
            } else {
              setProblem(t.global.restartSlow)
            }
          } else {
            reload()
          }
        } catch (error) {
          setProblem(String(error?.message ?? error))
        } finally {
          setBusy(false)
        }
      }

      const numberField = (label, key, range, hint) => jsxs('div', {
        className: 'dlm-field',
        children: [
          jsx('span', { className: 'dlm-label', children: label }),
          jsx('input', {
            className: 'dlm-input',
            type: 'number',
            min: range.min,
            max: range.max,
            step: 1,
            value: form[key],
            disabled: busy,
            onChange: event => set(key, event.currentTarget.value),
          }),
          jsx('p', { className: 'dlm-hint', children: `${hint ?? ''}${range.min}–${range.max}` }),
        ],
      }, key)

      return jsxs('div', {
        className: 'dlm-panel',
        children: [
          jsx('p', { className: 'dlm-hint', children: t.global.intro }),
          jsx(Chips, {
            rows: [
              { text: `${t.global.path}: ${data.path}` },
              data.available
                ? { text: `${t.global.projectsCount}: ${projects.length}`, tone: 'ok' }
                : { text: data.problem ?? t.global.unavailable, tone: 'bad' },
              data.enabled === false ? { text: t.global.disabledHint, tone: 'warn' } : null,
              { text: data.model.ready ? `${t.global.model}: ${data.model.label}` : t.global.modelLocal },
            ],
          }),
          data.available ? null : jsx('p', { className: 'dlm-hint', children: t.global.unavailableHint }),
          writable ? null : jsx('p', { className: 'dlm-hint', children: t.global.notWritableHint }),

          jsx('div', { className: 'dlm-divider' }),
          jsxs('label', {
            className: 'dlm-check',
            children: [
              jsx('input', {
                type: 'checkbox',
                checked: form.inject,
                disabled: busy || !writable,
                onChange: event => set('inject', event.currentTarget.checked),
              }),
              jsx('span', { children: t.global.inject }),
            ],
          }),
          jsx('p', { className: 'dlm-hint', children: t.global.injectHint }),
          numberField(t.global.summaryChars, 'summaryChars', limits.summaryChars, t.global.charsHint),
          numberField(t.global.digestChars, 'digestChars', limits.digestChars, t.global.charsHint),
          numberField(t.global.recentProjects, 'recentProjects', limits.recentProjects, t.global.projectsHint),

          problem === undefined ? null : jsx('p', { className: 'dlm-error', children: problem }),
          notice === undefined ? null : jsx('p', { className: 'dlm-ok', children: notice }),
          jsxs('div', {
            className: 'dlm-row',
            children: [
              jsx('button', {
                type: 'button',
                className: 'dlm-button',
                'data-variant': 'primary',
                disabled: busy || !writable,
                onClick: () => run(
                  () => call('saveGlobalMemory', {
                    inject: form.inject,
                    summaryChars: Number(form.summaryChars),
                    digestChars: Number(form.digestChars),
                    recentProjects: Number(form.recentProjects),
                  }),
                  t.global.saved,
                ),
                children: t.global.save,
              }),
              jsx('button', {
                type: 'button',
                className: 'dlm-button',
                disabled: busy || !data.available,
                onClick: () => run(() => call('refreshGlobalMemory', { digestOnly: true }), t.global.rebuilt),
                children: t.global.rebuildDigest,
              }),
              jsx('button', {
                type: 'button',
                className: 'dlm-button',
                disabled: busy,
                onClick: reload,
                children: t.refresh,
              }),
            ],
          }),

          jsx('div', { className: 'dlm-divider' }),
          jsx('span', { className: 'dlm-label', children: t.global.digest }),
          digest === null || digest === undefined
            ? jsx('p', { className: 'dlm-empty', children: t.global.digestEmpty })
            : jsxs('div', {
              className: 'dlm-card',
              children: [
                jsx(Chips, {
                  rows: [
                    { text: `${t.global.projectCount}: ${digest.projectCount}` },
                    { text: `${digest.chars} ${t.global.chars}` },
                    { text: `${t.global.updated}: ${digest.updatedAt}` },
                  ],
                }),
                jsx('pre', { className: 'dlm-pre', children: digest.body }),
              ],
            }),

          jsx('div', { className: 'dlm-divider' }),
          jsx('span', { className: 'dlm-label', children: t.global.summaries }),
          projects.length === 0
            ? jsx('p', { className: 'dlm-empty', children: t.global.summariesEmpty })
            : jsx('div', {
              className: 'dlm-list',
              children: projects.map(row => jsxs('div', {
                className: 'dlm-card',
                children: [
                  jsx('div', {
                    className: 'dlm-row',
                    children: [
                      jsx('strong', { children: row.title }),
                      jsx('span', { className: 'dlm-label', children: row.root }),
                      jsx('span', { className: 'dlm-chip', children: `${row.chars} ${t.global.chars}` }),
                      row.route === 'local' ? jsx('span', { className: 'dlm-chip', 'data-tone': 'warn', children: t.global.localBadge }) : null,
                      row.sourceAsOf === null ? null : jsx('span', { className: 'dlm-chip', children: `as_of ${row.sourceAsOf}` }),
                    ],
                  }),
                  jsx('pre', { className: 'dlm-pre', children: row.summary }),
                  jsxs('div', {
                    className: 'dlm-row',
                    children: [
                      jsx('button', {
                        type: 'button',
                        className: 'dlm-button',
                        disabled: busy,
                        onClick: () => run(() => call('refreshGlobalMemory', { projectRoot: row.root }), t.global.updatedOne),
                        children: t.global.resummarize,
                      }),
                      jsx('button', {
                        type: 'button',
                        className: 'dlm-button',
                        'data-variant': 'danger',
                        disabled: busy,
                        onClick: () => run(() => call('removeGlobalProject', { projectRoot: row.root }), t.global.removed),
                        children: t.global.remove,
                      }),
                    ],
                  }),
                ],
              }, row.root)),
            }),
        ],
      })
    }

    // -----------------------------------------------------------------------
    // Directive tab
    // -----------------------------------------------------------------------
    // The user's own instruction: one switch and one short text box. Unlike the
    // profile tab this text lives in the config row, not in a file, so saving
    // restarts the plugin — the same save/wait/reload cycle the global tab uses.
    function DirectiveTab({ t }) {
      const [state, reload] = useAsync(() => call('userDirective', {}), [], { patient: true })
      const [text, setText] = React.useState(undefined)
      const [enabled, setEnabled] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(undefined)
      const [problem, setProblem] = React.useState(undefined)
      // A reload adopts the stored text; a re-render must not overwrite what
      // the user is typing. The flag is what separates the two.
      const adoptReload = React.useRef(true)

      React.useEffect(() => {
        if (state.status !== 'ready') return
        const data = state.data ?? {}
        if (text === undefined || adoptReload.current === true) {
          adoptReload.current = false
          setText(typeof data.text === 'string' ? data.text : '')
          setEnabled(data.enabled === true)
        }
      }, [state, text])

      const edit = change => {
        adoptReload.current = true
        setProblem(undefined)
        setNotice(undefined)
        change()
      }

      if (state.status === 'loading') return jsx(Loading, { t })
      if (state.status === 'failed') return jsx(Failure, { t, error: state.error, onRetry: reload })
      const data = state.data ?? {}
      if (text === undefined) return jsx(Loading, { t })

      const maxChars = data.maxChars ?? 500
      const writable = data.writable === true
      const over = text.length > maxChars
      const blank = text.trim() === ''

      async function save() {
        setBusy(true)
        setProblem(undefined)
        setNotice(undefined)
        try {
          const result = await call('saveUserDirective', { text, enabled })
          setNotice(t.directive.saved)
          if (result?.restarting === true) {
            // The reply lands before the plugin fiber has restarted; reading
            // right away would show a false "cannot reach" screen.
            setBusy(false)
            if (await waitForRoute()) {
              adoptReload.current = true
              reload()
            } else {
              setProblem(t.directive.restartSlow)
            }
          }
        } catch (error) {
          setProblem(String(error?.message ?? error))
        } finally {
          setBusy(false)
        }
      }

      return jsxs('div', {
        className: 'dlm-panel',
        children: [
          jsx('p', { className: 'dlm-hint', children: t.directive.intro }),
          jsx('p', { className: 'dlm-hint', children: t.directive.position }),
          writable ? null : jsx('p', { className: 'dlm-hint', children: t.directive.notWritableHint }),

          jsx('div', { className: 'dlm-divider' }),
          jsxs('label', {
            className: 'dlm-switch',
            children: [
              jsx('input', {
                type: 'checkbox',
                role: 'switch',
                'aria-checked': enabled,
                'aria-label': t.directive.enable,
                checked: enabled,
                disabled: busy || !writable,
                onChange: event => {
                  setEnabled(event.currentTarget.checked)
                  setNotice(undefined)
                  setProblem(undefined)
                },
              }),
              jsx('span', { className: 'dlm-switch-text', children: t.directive.enable }),
            ],
          }),
          jsx('p', { className: 'dlm-hint', children: t.directive.enableHint }),

          jsxs('div', {
            className: 'dlm-field',
            children: [
              jsx('span', { className: 'dlm-label', children: t.directive.label }),
              jsx('textarea', {
                className: 'dlm-textarea dlm-textarea-short',
                value: text,
                spellCheck: false,
                maxLength: maxChars,
                placeholder: t.directive.placeholder,
                disabled: busy || !writable,
                onChange: event => {
                  setText(event.currentTarget.value)
                  setNotice(undefined)
                  setProblem(undefined)
                },
              }),
              jsx('p', {
                className: over ? 'dlm-error' : 'dlm-hint',
                children: `${t.directive.charsHint}${text.length} / ${maxChars}`
                  + (over ? ` · ${t.directive.overLimit}` : ''),
              }),
              enabled && blank ? jsx('p', { className: 'dlm-hint', children: t.directive.empty }) : null,
            ],
          }),

          problem === undefined ? null : jsx('p', { className: 'dlm-error', children: problem }),
          notice === undefined ? null : jsx('p', { className: 'dlm-ok', children: notice }),
          jsxs('div', {
            className: 'dlm-row',
            children: [
              jsx('button', {
                type: 'button',
                className: 'dlm-button',
                'data-variant': 'primary',
                disabled: busy || !writable || over,
                onClick: save,
                children: t.directive.save,
              }),
              jsx('button', {
                type: 'button',
                className: 'dlm-button',
                disabled: busy,
                onClick: () => edit(() => {
                  setText(typeof data.text === 'string' ? data.text : '')
                  setEnabled(data.enabled === true)
                }),
                children: t.profile.discard,
              }),
              jsx('button', {
                type: 'button',
                className: 'dlm-button',
                disabled: busy,
                onClick: reload,
                children: t.refresh,
              }),
            ],
          }),
        ],
      })
    }

    // -----------------------------------------------------------------------
    // Section shell
    // -----------------------------------------------------------------------
    function SettingsSection({ locale: bound, useSessions }) {
      const [tab, setTab] = React.useState('files')
      const [, bumpLocale] = React.useState(0)

      React.useEffect(() => {
        if (typeof ctxLocale?.subscribe !== 'function') return undefined
        try {
          return ctxLocale.subscribe(() => bumpLocale(n => n + 1))
        } catch {
          return undefined
        }
      }, [])

      const t = pickCopy(bound)
      const tabs = [
        ['files', t.tabs.files, FilesTab],
        ['profile', t.tabs.profile, ProfileTab],
        ['model', t.tabs.model, ModelTab],
        ['global', t.tabs.global, GlobalTab],
        ['directive', t.tabs.directive, DirectiveTab],
      ]
      const Active = tabs.find(row => row[0] === tab)?.[2] ?? FilesTab

      return jsxs('section', {
        className: 'dlm-section',
        children: [
          jsx('style', { children: CSS }),
          jsx('h2', { className: 'dlm-title', children: t.title }),
          jsx('p', { className: 'dlm-intro', children: t.intro }),
          jsx('div', {
            className: 'dlm-tabs',
            role: 'tablist',
            children: tabs.map(row => jsx('button', {
              type: 'button',
              role: 'tab',
              className: 'dlm-tab',
              'data-active': row[0] === tab,
              'aria-selected': row[0] === tab,
              onClick: () => setTab(row[0]),
              children: row[1],
            }, row[0])),
          }),
          jsx(Active, { t, useSessions }),
        ],
      })
    }

    function MemoryIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      return jsxs('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
        children: [
          jsx('path', {
            d: 'M4 2.5h6l2 2v9H4z',
            stroke: 'currentColor',
            strokeWidth: 1.2,
            strokeLinejoin: 'round',
          }),
          jsx('path', { d: 'M6 6.5h4M6 9h4M6 11.5h2.5', stroke: 'currentColor', strokeWidth: 1.1, strokeLinecap: 'round' }),
        ],
      })
    }

    const plugin = {
      inject: ['locale', 'slots'],
      apply(ctx) {
        const previous = localeRun.get(NS)
        if (previous !== undefined) {
          localeRun.delete(NS)
          try {
            previous()
          } catch {
            /* torn down already */
          }
        }
        const disposeLocale = ctx.locale.register(NS, { zh, en })
        localeRun.set(NS, disposeLocale)
        ctx.effect(() => () => {
          disposeLocale()
          if (localeRun.get(NS) === disposeLocale) localeRun.delete(NS)
        }, 'dsh-local-memory: locale')

        ctxLocale = ctx.locale
        const translate = ctx.locale.bind(NS)

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'local-memory',
          order: 30,
          label: () => translate('nav'),
        }, SettingsSection))

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'local-memory',
          order: 30,
        }, MemoryIcon))
      },
    }

    return plugin
  },
})
