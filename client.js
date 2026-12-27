window.__ModuleLoader__.load({
  id: 'dsh-ai-relay',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const TOOLBOX_REGISTRY_KEY = "__dshWioaaToolboxV1";
    function toolPanelRegistry() {
      let existing = globalThis[TOOLBOX_REGISTRY_KEY]
      if (existing) return existing
      const tools = new Map()
      const hubs = new Set()
      const listeners = new Set()
      let snapshot = []
      let registrations = 0

      const notify = () => {
        snapshot = Array.from(tools.values()).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id))
        for (const listener of Array.from(listeners)) {
          try {
            listener()
          } catch (error) {
            console.error('[wioaa-toolbox] panel listener failed', error)
          }
        }
      }

      const unmountStandalone = (entry) => {
        if (!entry.standaloneDispose) return
        const dispose = entry.standaloneDispose
        entry.standaloneDispose = null
        dispose()
      }

      const sync = (entry) => {
        if (!tools.has(entry.id)) return
        try {
          if (hubs.size > 0) {
            unmountStandalone(entry)
          } else if (!entry.standaloneDispose) {
            const dispose = entry.mountStandalone()
            entry.standaloneDispose = typeof dispose === 'function' ? dispose : () => {}
          }
        } catch (error) {
          console.error('[wioaa-toolbox] panel registration failed', entry.id, error)
        }
      }

      const created = {
        version: 1,
        subscribe(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        getSnapshot() {
          return snapshot
        },
        hasHub() {
          return hubs.size > 0
        },
        registerTool(entry) {
          if (!entry || typeof entry.id !== 'string' || typeof entry.render !== 'function' || typeof entry.mountStandalone !== 'function') {
            throw new TypeError('Invalid tool panel entry')
          }
          if (tools.has(entry.id)) throw new Error('Duplicate tool panel: ' + entry.id)
          const registered = { ...entry, registrationId: ++registrations, standaloneDispose: null }
          tools.set(entry.id, registered)
          sync(registered)
          notify()
          let active = true
          return () => {
            if (!active) return
            active = false
            if (tools.get(entry.id) === registered) tools.delete(entry.id)
            try {
              unmountStandalone(registered)
            } catch (error) {
              console.error('[wioaa-toolbox] standalone cleanup failed', entry.id, error)
            } finally {
              notify()
            }
          }
        },
        registerHub(id) {
          if (typeof id !== 'string' || id === '') throw new TypeError('Hub id is required')
          if (hubs.has(id)) throw new Error('Duplicate tool hub: ' + id)
          hubs.add(id)
          for (const entry of tools.values()) sync(entry)
          notify()
          let active = true
          return () => {
            if (!active) return
            active = false
            hubs.delete(id)
            if (hubs.size === 0) {
              for (const entry of tools.values()) sync(entry)
            }
            notify()
          }
        },
      }
      Object.defineProperty(globalThis, TOOLBOX_REGISTRY_KEY, { value: created, configurable: true, enumerable: false, writable: false })
      return created
    }

    const API = '/dsh-ai-relay'

    const zh = {
      nav: 'AI 接口转发',
      title: '把上游 AI 服务转发给本机程序',
      subtitle: '程序拿到的只是这里签发的访问令牌；真 Key 只留在本机密钥文件里，所有调用都经 DSH 转出。',
      connection: '上游连接',
      mode: '上游方式',
      modeDsh: '直接用 DSH（推荐）',
      modeCustom: '自定义转发器',
      dshHint: '走 DSH 自己配置好的模型服务，不填地址也不碰 Key；中继只调用 DSH 的模型接口，不伪造任何上游请求头——opencode2dsh 这类适配器的线上协议由插件自己负责。',
      dshProvider: 'DSH 提供方',
      dshModel: 'DSH 模型',
      dshAuto: '自动（第一个可用模型）',
      dshNotReady: 'DSH 模型服务还没就绪，保存后重试一次',
      dshNoModel: 'DSH 没有可用模型（先在 设置 → 模型 里配置）',
      forceModelHint: '模型由面板决定：调用方写什么模型名都当占位符，一律用上面选的提供方与模型（适合只发固定模型名的第三方工具）',
      opencodeSessionHint: '上游是 OpenCode Go 时勾选：按会话派生并发送 x-opencode-session（官方要求客户端带稳定会话 ID，缺了会回 MissingSessionID）；模型要填 Go 计划里的 id，例如 longcat-2.5',
      refreshDsh: '刷新 DSH 模型',
      upstream: '上游地址',
      upstreamHint: 'OpenAI 兼容服务的根地址，例如 https://api.deepseek.com',
      apiKey: '上游 API Key',
      apiKeySaved: '已保存（留空则不修改）',
      apiKeyEmpty: '尚未配置，粘贴后保存',
      routePrefix: '兼容根路径',
      routePrefixHint: '本机端点形如',
      save: '保存',
      saving: '保存中…',
      saved: '已保存',
      test: '测试连接',
      testing: '测试中…',
      model: '默认模型',
      modelAuto: '不指定（沿用请求里的 model）',
      refresh: '刷新模型列表',
      modelHint: '请求里没写 model 时用它；此列表来自上游 /v1/models。',
      guardTitle: '防滥用',
      qps: '单令牌 QPS',
      qpsGlobal: '全站 QPS',
      maxConcurrent: '并发上限',
      breakerThreshold: '熔断阈值（连败次数）',
      breakerCooldown: '熔断冷却（毫秒）',
      breakerOpen: '熔断中',
      breakerClosed: '正常',
      unlimited: '0 = 不限',
      guardToggle: '启用防滥用（QPS / 并发 / 熔断）',
      fixedPortLabel: '固定端口（0 = 跟随 DSH 端口）',
      fixedPortOff: '未启用：外部程序要填 DSH 当前端口，DSH 每次启动可能不同',
      fixedPortOn: '已监听',
      fixedPortFail: '未监听',
      pinModelHint: '固定上面选的模型：清单刷新、上游改名都不影响，调用方传的模型名也不再校验',
      pinProviderLabel: '固定提供方',
      pinProviderHint: '所有请求只走上面选中的提供方，不再按模型名切池（避免订阅池与按余额计费的池混用，费用可预测）',
      modelElsewhereHint: '模型在下方「模型」卡片里选择，这里只决定用哪个提供方',
      autoSave: '自动保存',
      autoSaveOn: '改完约 0.8 秒自动保存',
      autoSaveOff: '关闭后需手动点「保存」',
      autoSavePending: '待保存…',
      savedTag: '（已保存）',
      lastModel: '上次实际使用：',
      quotaTitle: '用量上限',
      quotaToggle: '启用用量限制',
      perToken: '单个令牌',
      global: '全站',
      daily: '每日',
      total: '累计',
      requests: '请求数',
      tokens: 'Token 数',
      tokensLabel: '访问令牌',
      tokenHint: '给调用方（翻译工具等）填它的 Key 位置。明文只在创建时显示一次。',
      tokenLabel: '用途备注，如「翻译工具」',
      create: '创建',
      revoke: '吊销',
      revoked: '已吊销',
      active: '可用',
      today: '今日',
      requestsUnit: '次',
      tokensUnit: 'token',
      copy: '复制',
      copied: '已复制',
      quickTitle: '快速接入（给第三方程序）',
      quickHint: '把接口地址与模型名填进第三方工具的 OpenAI 兼容设置；令牌用下面「令牌」卡片里的本地令牌。',
      quickBase: '接口地址',
      quickModel: '模型名',
      stateFile: '状态文件',
      keyFile: '密钥文件',
      usage: '全站今日',
      allTime: '全站累计',
      needKey: '未配置上游 Key，转发会返回 500。',
      ready: '就绪',
      refreshFailed: '加载失败',
      noModels: '上游没有返回模型列表',
      createdPrefix: '新令牌（只显示这一次）',
      empty: '还没有令牌',
      requestFailed: '请求失败',
      recent: '最近调用',
      recentEmpty: '暂无调用记录',
      resetTotal: '重置累计用量',
      resetDaily: '重置今日用量',
      resetBreaker: '解除熔断',
      resetDone: '已重置',
    numberEmpty: '这些数字项不能留空',
    clipboardUnavailable: '浏览器不允许读剪贴板，请手动复制',
    revokeConfirm: '吊销后该令牌立即失效且不可恢复，确定继续？',
    timeoutField: '超时（毫秒）',
      inflight: '进行中',
      diagTitle: '自检与错误报告',
      restartRelay: '重启转发',
      restarting: '重启中…',
      restartDone: '已重启转发（缓存与熔断已重置）',
      genReport: '生成错误报告',
      generating: '生成中…',
      reportDone: '错误报告已生成',
      reportFailed: '错误报告生成失败',
      reportPath: '报告文件',
      lastError: '最近错误',
      noError: '没有记录到错误',
      retry: '重试',
      errorsCount: '错误次数',
      restartsCount: '自愈重启',
      autoRetryHint: '加载失败会自动重试 3 次；连续报错会自动重启转发并生成报告。',
    }

    const en = {
      nav: 'AI relay',
      title: 'Relay an upstream AI service to local tools',
      subtitle: 'Your tool only gets an access token issued here; the real key stays in a local key file.',
      connection: 'Upstream',
      mode: 'Upstream mode',
      modeDsh: 'Use DSH directly (recommended)',
      modeCustom: 'Custom relay endpoint',
      dshHint: 'Streams through the models DSH already configured — no base URL, no key. The relay only calls DSH\'s model API and never forges upstream headers; adapters such as opencode2dsh own their own wire protocol.',
      dshProvider: 'DSH provider',
      dshModel: 'DSH model',
      dshAuto: 'Auto (first available model)',
      dshNotReady: 'DSH model service is not ready yet; save and retry',
      dshNoModel: 'DSH exposes no models — configure one under Settings → Models',
      forceModelHint: 'Model is chosen here: whatever model name the caller sends is a placeholder, the provider/model above is always used (handy for third-party tools with a fixed model name)',
      opencodeSessionHint: 'Tick when the upstream is OpenCode Go: derive and send x-opencode-session per conversation (Go requires a stable session ID and answers MissingSessionID without it). Use a Go plan model id, e.g. longcat-2.5.',
      refreshDsh: 'Refresh DSH models',
      upstream: 'Base URL',
      upstreamHint: 'OpenAI-compatible root, e.g. https://api.deepseek.com',
      apiKey: 'Upstream API key',
      apiKeySaved: 'Saved (blank = keep)',
      apiKeyEmpty: 'Not configured — paste and save',
      routePrefix: 'Compat base path',
      routePrefixHint: 'Local endpoints look like',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      test: 'Test',
      testing: 'Testing…',
      model: 'Default model',
      modelAuto: 'Unset (keep request model)',
      refresh: 'Refresh models',
      modelHint: 'Used when the request omits a model; list comes from the upstream /v1/models.',
      guardTitle: 'Abuse protection',
      qps: 'QPS per token',
      qpsGlobal: 'Global QPS',
      maxConcurrent: 'Max concurrency',
      breakerThreshold: 'Breaker threshold',
      breakerCooldown: 'Breaker cooldown (ms)',
      breakerOpen: 'Tripped',
      breakerClosed: 'Closed',
      unlimited: '0 = unlimited',
      guardToggle: 'Enable rate limiting (QPS / concurrency / breaker)',
      fixedPortLabel: 'Fixed port (0 = follow DSH port)',
      fixedPortOff: 'Off: callers must use the current DSH port, which may change each start',
      fixedPortOn: 'Listening on',
      fixedPortFail: 'Not listening',
      pinModelHint: 'Pin the selected model: survives catalog refreshes and upstream renames; caller model names are not validated',
      pinProviderLabel: 'Pinned provider',
      pinProviderHint: 'Every request goes only to the provider selected above; never switch pools by model name (keeps subscription vs. pay-per-use predictable)',
      modelElsewhereHint: 'Pick the model in the Model card below; this row only chooses the provider',
      autoSave: 'Auto-save',
      autoSaveOn: 'Saves about 0.8 s after your last change',
      autoSaveOff: 'Off: use the Save button',
      autoSavePending: 'Unsaved…',
      savedTag: ' (saved)',
      lastModel: 'Last used:',
      quotaTitle: 'Usage limits',
      quotaToggle: 'Enable usage limits',
      perToken: 'Per token',
      global: 'Global',
      daily: 'Daily',
      total: 'Lifetime',
      requests: 'Requests',
      tokens: 'Tokens',
      tokensLabel: 'Access tokens',
      tokenHint: 'Put one where your tool expects an API key. The plaintext is shown once.',
      tokenLabel: 'Label, e.g. "translator"',
      create: 'Create',
      revoke: 'Revoke',
      revoked: 'Revoked',
      active: 'Active',
      today: 'Today',
      requestsUnit: 'req',
      tokensUnit: 'tokens',
      copy: 'Copy',
      copied: 'Copied',
      quickTitle: 'Quick connect (for third-party apps)',
      quickHint: 'Paste the base URL and model into your app’s OpenAI-compatible settings; use the local token from the Tokens card below.',
      quickBase: 'Base URL',
      quickModel: 'Model',
      stateFile: 'State file',
      keyFile: 'Key file',
      usage: 'Global today',
      allTime: 'Global lifetime',
      needKey: 'No upstream key — relay returns 500.',
      ready: 'Ready',
      refreshFailed: 'Load failed',
      noModels: 'Upstream returned no models',
      createdPrefix: 'New token (shown once)',
      empty: 'No tokens yet',
      requestFailed: 'Request failed',
      recent: 'Recent calls',
      recentEmpty: 'No calls yet',
      resetTotal: 'Reset lifetime usage',
      resetDaily: 'Reset today',
      resetBreaker: 'Clear breaker',
      resetDone: 'Reset',
    numberEmpty: 'Numeric fields cannot be empty',
    clipboardUnavailable: 'Clipboard is not available, copy it manually',
    revokeConfirm: 'Revoking is irreversible and takes effect immediately. Continue?',
    timeoutField: 'Timeout (ms)',
      inflight: 'in flight',
      diagTitle: 'Self-check & error reports',
      restartRelay: 'Restart relay',
      restarting: 'Restarting…',
      restartDone: 'Relay restarted (caches and breaker reset)',
      genReport: 'Generate error report',
      generating: 'Generating…',
      reportDone: 'Error report generated',
      reportFailed: 'Failed to generate error report',
      reportPath: 'Report file',
      lastError: 'Last error',
      noError: 'No errors recorded',
      retry: 'Retry',
      errorsCount: 'Errors',
      restartsCount: 'Self-heals',
      autoRetryHint: 'Loading auto-retries 3 times; repeated errors restart the relay and write a report.',
    }

    const originBase = (fromSnapshot) => {
      try {
        if (typeof fromSnapshot === 'string' && /^https?:\/\//i.test(fromSnapshot)) {
          return fromSnapshot.replace(/\/+$/, '')
        }
      } catch {
        // 忽略
      }
      try {
        const origin = String(window.location.origin ?? '')
        if (/^https?:\/\//i.test(origin)) return origin.replace(/\/+$/, '')
      } catch {
        // 非浏览器环境
      }
      return 'http://127.0.0.1:<DSH 端口>'
    }

    const pageColorScheme = () => {
      try {
        // DSH 的主题开关是 body[data-ds-dark-theme]；原生 <select> 下拉依赖它决定配色。
        if (document.body?.hasAttribute?.('data-ds-dark-theme')) return 'dark'
        const scheme = window.getComputedStyle(document.body).colorScheme
        if (scheme === 'dark' || scheme === 'light') return scheme
        return 'light'
      } catch {
        return 'light'
      }
    }
    const s = {
      card: {
        border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.3))',
        borderRadius: '10px',
        padding: '14px 16px',
        marginBottom: '12px',
        background: 'var(--dsw-alias-bg-layer-1, transparent)',
      },
      label: { display: 'block', fontSize: '12px', opacity: 0.75, marginBottom: '4px' },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        fontSize: '13px',
        color: 'var(--dsw-alias-label-primary, inherit)',
        background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
        border: '1px solid var(--dsw-alias-input-border, rgba(127,127,127,.35))',
        borderRadius: '6px',
      },
      button: {
        padding: '6px 12px',
        fontSize: '13px',
        color: 'var(--dsw-alias-label-primary, inherit)',
        background: 'transparent',
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.45))',
        borderRadius: '6px',
        cursor: 'pointer',
      },
      primary: {
        padding: '6px 12px',
        fontSize: '13px',
        color: 'var(--dsw-alias-label-primary-foreground, var(--dsw-alias-label-primary, #fff))',
        background: 'var(--dsw-alias-button-primary-fill, #1f2328)',
        border: '1px solid transparent',
        borderRadius: '6px',
        cursor: 'pointer',
      },
      h3: { margin: '0 0 10px', fontSize: '14px', fontWeight: 600 },
      muted: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.9 },
      select: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        fontSize: '13px',
        color: 'var(--dsw-alias-label-primary, inherit)',
        background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
        border: '1px solid var(--dsw-alias-input-border, rgba(127,127,127,.35))',
        borderRadius: '6px',
        colorScheme: pageColorScheme(),
      },
      row: { display: 'flex', gap: '8px', alignItems: 'flex-end', flexWrap: 'wrap', marginBottom: '10px' },
      grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '10px', marginBottom: '10px' },
      mono: { fontFamily: 'monospace', fontSize: '12px', wordBreak: 'break-all' },
      cellLabel: { fontSize: '11px', opacity: 0.6, marginBottom: '2px' },
    }

    const NUMERIC_FIELDS = [
      'qps',
      'qpsGlobal',
      'maxConcurrent',
      'breakerThreshold',
      'breakerCooldownMs',
      'dailyRequests',
      'dailyTokens',
      'totalRequests',
      'totalTokens',
      'globalDailyRequests',
      'globalDailyTokens',
      'globalTotalRequests',
      'globalTotalTokens',
      'timeoutMs',
    ]

    async function call(path, options) {
      const response = await fetch(`${API}${path}`, options)
      const text = await response.text()
      let payload = null
      try {
        payload = text === '' ? null : JSON.parse(text)
      } catch {
        payload = null
      }
      if (!response.ok) {
        const message = payload?.error?.message ?? payload?.error ?? `HTTP ${response.status}`
        throw new Error(typeof message === 'string' ? message : JSON.stringify(message))
      }
      return payload
    }

    function post(path, body) {
      return call(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
    }

    const AUTO_SAVE_KEY = 'dsh-ai-relay.auto-save'
    function readAutoSave() {
      try {
        const raw = window.localStorage.getItem(AUTO_SAVE_KEY)
        return raw === null ? true : raw === '1'
      } catch {
        return true
      }
    }
    function writeAutoSave(value) {
      try {
        window.localStorage.setItem(AUTO_SAVE_KEY, value ? '1' : '0')
      } catch {
        // 隐私模式等拿不到 localStorage 时只影响本次会话的记忆
      }
    }

    function formOf(data) {
      const form = {
        upstreamMode: data.settings.upstreamMode ?? 'custom',
        upstreamBaseUrl: data.settings.upstreamBaseUrl ?? '',
        model: data.settings.model ?? '',
        dshProvider: data.settings.dshProvider ?? '',
        dshModel: data.settings.dshModel ?? '',
        forceModel: data.settings.forceModel === true,
        opencodeSession: data.settings.opencodeSession === true,
        rateLimitEnabled: data.settings.rateLimitEnabled !== false,
        usageLimitEnabled: data.settings.usageLimitEnabled !== false,
        fixedPort: data.settings.fixedPort ?? 0,
        pinModel: data.settings.pinModel === true,
        pinProvider: data.settings.pinProvider === true,
        lastModel: data.settings.lastModel ?? '',
        lastModelMode: data.settings.lastModelMode ?? '',
        lastModelAt: data.settings.lastModelAt ?? 0,
        routePrefix: data.settings.routePrefix ?? '/v1',
        apiKey: '',
      }
      for (const field of NUMERIC_FIELDS) form[field] = String(data.settings[field] ?? 0)
      return form
    }

    function Panel({ t }) {
      const [snapshot, setSnapshot] = React.useState(null)
      const [form, setForm] = React.useState(() => formOf({ settings: {} }))
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [tokenLabel, setTokenLabel] = React.useState('')
      const [created, setCreated] = React.useState('')
      const [reportPath, setReportPath] = React.useState('')
      // 自动保存是面板本地偏好（不改服务端设置），默认开启；关闭后只能用「保存」按钮。
      const [autoSave, setAutoSave] = React.useState(readAutoSave)
      const [dirty, setDirty] = React.useState(0)
      const dirtyRef = React.useRef(0)
      // 面板本地编辑按字段打序号：服务端快照回填时，只覆盖未被用户改过的字段。
      const editsRef = React.useRef({})
      const editSeqRef = React.useRef(0)
      const savedSeqRef = React.useRef(0)

      const applySnapshot = (data, keepForm = false, sinceSeq = 0) => {
        if (!data || typeof data !== 'object' || !data.settings || typeof data.settings !== 'object') return
        setSnapshot(data)
        if (!keepForm) {
          editsRef.current = {}
          savedSeqRef.current = editSeqRef.current
          setForm(formOf(data))
          return
        }
        if (sinceSeq > savedSeqRef.current) savedSeqRef.current = sinceSeq
        const serverForm = formOf(data)
        const editedAt = { ...editsRef.current }
        setForm((prev) => {
          const next = { ...serverForm }
          for (const key of Object.keys(serverForm)) {
            if ((editedAt[key] ?? 0) > sinceSeq) next[key] = prev[key]
          }
          return next
        })
      }

      const load = React.useCallback(async (keepForm = false) => {
        let lastCause = null
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            applySnapshot(await call('/state'), keepForm === true, savedSeqRef.current)
            setError('')
            return true
          } catch (cause) {
            lastCause = cause
            if (attempt < 2) await new Promise((resolve) => window.setTimeout(resolve, 400 * (attempt + 1)))
          }
        }
        setError(`${t('refreshFailed')}: ${lastCause?.message ?? ''}`)
        return false
      }, [t])

      React.useEffect(() => {
        load()
      }, [load])

      const flash = (text) => {
        setNotice(text)
        window.setTimeout(() => setNotice(''), 2500)
      }

      const run = async (key, action, successText, options = {}) => {
        setBusy(key)
        try {
          const result = await action()
          if (result !== undefined && result !== null) {
            applySnapshot(result, options.keepForm === true, options.sinceSeq ?? savedSeqRef.current)
          } else await load(options.keepForm === true)
          if (successText !== undefined) flash(successText)
          setError('')
        } catch (cause) {
          setError(`${t('requestFailed')}: ${cause.message}`)
        } finally {
          setBusy('')
        }
      }

      const payload = () => {
        const body = {
          upstreamMode: form.upstreamMode,
          upstreamBaseUrl: form.upstreamBaseUrl,
          model: form.model,
          dshProvider: form.dshProvider,
          dshModel: form.dshModel,
          forceModel: form.forceModel === true,
          opencodeSession: form.opencodeSession === true,
          rateLimitEnabled: form.rateLimitEnabled !== false,
          usageLimitEnabled: form.usageLimitEnabled !== false,
          fixedPort: Number(form.fixedPort) || 0,
          pinModel: form.pinModel === true,
          pinProvider: form.pinProvider === true,
          routePrefix: form.routePrefix,
        }
        if (form.apiKey !== '') body.apiKey = form.apiKey
        for (const field of NUMERIC_FIELDS) {
          const raw = String(form[field] ?? '').trim()
          if (raw === '' || Number.isNaN(Number(raw))) throw new Error(`${t('numberEmpty')}: ${field}`)
          body[field] = Number(raw)
        }
        return body
      }

      const save = async () => {
        const target = dirtyRef.current
        const sinceSeq = editSeqRef.current
        await run('save', () => post('/settings', payload()), t('saved'), { keepForm: true, sinceSeq })
        // 保存完成（成败都算）后清空脏标记，避免自动保存重试同一个坏值。
        if (dirtyRef.current === target) {
          dirtyRef.current = 0
          setDirty(0)
        }
      }
      // 自动保存：改动停止 800ms 后落盘；关闭开关就只认「保存」按钮。
      React.useEffect(() => {
        if (!autoSave || dirty === 0 || busy !== '') return undefined
        const timer = window.setTimeout(() => {
          if (dirtyRef.current !== dirty) return
          save()
        }, 800)
        return () => window.clearTimeout(timer)
      }, [autoSave, dirty, busy])
      const test = () =>
        run(
          'test',
          async () => {
            const result = await post('/test')
            flash(`${result.message}（${result.latencyMs}ms）`)
            return null
          },
          undefined,
          { keepForm: true },
        )
      const refreshModels = () =>
        run(
          'models',
          async () => {
            const data = await call('/models?refresh=1')
            if (data?.error) throw new Error(data.error)
            return call('/state')
          },
          t('ready'),
          { keepForm: true },
        )
      const refreshDsh = () =>
        run(
          'dshmodels',
          async () => {
            const data = await call('/dsh-models?refresh=1')
            if (data?.error) throw new Error(data.error)
            return call('/state')
          },
          t('ready'),
          { keepForm: true },
        )
      const restartRelay = () =>
        run(
          'restart',
          async () => {
            await post('/restart')
            flash(t('restartDone'))
            return call('/state')
          },
          undefined,
          { keepForm: true },
        )
      const generateReport = () =>
        run(
          'report',
          async () => {
            const result = await post('/error-report')
            if (result?.ok !== true) throw new Error(t('reportFailed'))
            setReportPath(result.path ?? '')
            flash(t('reportDone'))
            return null
          },
          undefined,
          { keepForm: true },
        )
      const createToken = () =>
        run(
          'token',
          async () => {
            const result = await post('/tokens', { label: tokenLabel })
            setCreated(result.token)
            setTokenLabel('')
            return call('/state')
          },
          undefined,
          { keepForm: true },
        )
      const revoke = (id) => {
        if (window.confirm(t('revokeConfirm')) !== true) return
        run(
          'revoke',
          async () => {
            await post('/tokens/revoke', { id })
            return call('/state')
          },
          undefined,
          { keepForm: true },
        )
      }
      const reset = (scope) =>
        run(
          `reset-${scope}`,
          async () => {
            await post('/usage/reset', { scope })
            return call('/state')
          },
          t('resetDone'),
          { keepForm: true },
        )
      const copy = async (text) => {
        try {
          await navigator.clipboard.writeText(text)
          flash(t('copied'))
        } catch {
          setError(t('clipboardUnavailable'))
        }
      }

      if (snapshot === null) {
        return h('div', { style: { padding: '16px', fontSize: '13px' } }, error !== '' ? error : '…')
      }

      const markDirty = () => {
        dirtyRef.current += 1
        setDirty(dirtyRef.current)
      }
      const markEdited = (key) => {
        editSeqRef.current += 1
        editsRef.current[key] = editSeqRef.current
        markDirty()
      }
      const set = (key) => (event) => {
        const value = event.target.value
        setForm((prev) => ({ ...prev, [key]: value }))
        markEdited(key)
      }
      const setCheck = (key) => (event) => {
        const checked = event.target.checked
        setForm((prev) => ({ ...prev, [key]: checked }))
        markEdited(key)
      }
      const modelOptions = Array.from(new Set([...snapshot.models, snapshot.settings.model].filter(Boolean)))
      const num = (field, label, enabled = true) =>
        h(
          'div',
          { key: field },
          h('div', { style: enabled ? s.cellLabel : { ...s.cellLabel, opacity: 0.5 } }, label),
          h('input', { style: enabled ? s.input : { ...s.input, opacity: 0.5 }, type: 'number', min: '0', value: form[field], disabled: !enabled, onChange: set(field) }),
        )
      // 分组开关：关掉整块功能（后端不再拦截），界面上把该组输入一起置灰。
      const groupToggle = (key, onText) =>
        h(
          'label',
          { key: `${key}-toggle`, style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '13px' } },
          h('input', { type: 'checkbox', checked: form[key] !== false, disabled: busy !== '', onChange: setCheck(key) }),
          h('span', { style: s.muted }, onText),
        )

      const savedMode = snapshot.settings.upstreamMode === 'dsh' ? 'dsh' : 'custom'
      const dshReady = snapshot.dsh?.ready === true && (snapshot.dsh?.models?.length ?? 0) > 0
      const upstreamReady = savedMode === 'dsh' ? dshReady : snapshot.hasKey
      const statusBadge = h(
        'span',
        { style: { fontSize: '12px' } },
        upstreamReady
          ? h(
              'span',
              { style: { color: 'var(--dsw-alias-state-success-primary, #16a34a)' } },
              `● ${t('ready')}（${savedMode === 'dsh' ? t('modeDsh') : t('modeCustom')}）`,
            )
          : h(
              'span',
              { style: { color: 'var(--dsw-alias-state-warning-primary, #b45309)' } },
              `● ${savedMode === 'dsh' ? (snapshot.dsh?.ready === true ? t('dshNoModel') : t('dshNotReady')) : t('needKey')}`,
            ),
        h('span', { style: { ...s.muted, marginLeft: '10px' } }, `${t('inflight')}: ${snapshot.inflight}`),
        snapshot.breaker.open
          ? h('span', { style: { color: 'var(--dsw-alias-state-danger-primary, #d1242f)', marginLeft: '10px' } }, `● ${t('breakerOpen')}`)
          : h('span', { style: { ...s.muted, marginLeft: '10px' } }, t('breakerClosed')),
      )

      const modeButton = (value, label) =>
        h(
          'button',
          {
            key: value,
            style: form.upstreamMode === value ? s.primary : s.button,
            disabled: busy !== '',
            onClick: () => {
              setForm((prev) => ({ ...prev, upstreamMode: value }))
              markEdited('upstreamMode')
            },
          },
          label,
        )

      const dshModels = snapshot.dsh?.models ?? []
      const dshProviders = snapshot.dsh?.providers ?? []
      const dshModelsOfProvider = dshModels.filter((item) => form.dshProvider === '' || item.provider === form.dshProvider)
      const shownReport = reportPath !== '' ? reportPath : (snapshot.runtime?.lastReportPath ?? '')

      const effectiveModel =
        (form.upstreamMode === 'dsh'
          ? form.dshModel ||
            dshModels.find((item) => item.provider === form.dshProvider)?.id ||
            dshModels[0]?.id ||
            ''
          : form.model || snapshot.models[0] || '') || ''
      // 固定端口生效时，对外的地址就是这个固定地址；否则跟随 DSH 自己的随机端口。
      const fixedPort = Number(form.fixedPort) || 0
      const fixedListen = Number(snapshot.runtime?.fixedPort) || 0
      const fixedActive = fixedPort > 0 && fixedListen === fixedPort
      const endpointOrigin = fixedActive ? `http://127.0.0.1:${fixedPort}` : originBase(snapshot.origin)
      const fixedHint =
        fixedPort === 0
          ? t('fixedPortOff')
          : fixedActive
            ? `${t('fixedPortOn')} http://127.0.0.1:${fixedPort}`
            : `${t('fixedPortFail')}${snapshot.runtime?.fixedPortError ? `：${snapshot.runtime.fixedPortError}` : ''}`
      const endpointBase = `${endpointOrigin}${form.routePrefix}`
      const quickRow = (key, label, value) =>
        h(
          'div',
          { key, style: { ...s.row, alignItems: 'center', marginBottom: '6px' } },
          h(
            'div',
            { style: { flex: '1 1 320px', minWidth: '220px' } },
            h('div', { style: s.cellLabel }, label),
            h('div', { style: s.mono }, value === '' ? '—' : value),
          ),
          h(
            'button',
            { style: s.button, disabled: value === '', onClick: () => copy(value) },
            t('copy'),
          ),
        )

      return h(
        'div',
        { style: { padding: '4px 4px 24px' } },

        h(
          'div',
          { style: { marginBottom: '14px' } },
          h('h2', { style: { margin: '0 0 4px', fontSize: '16px', fontWeight: 600 } }, t('title')),
          h('div', { style: s.muted }, t('subtitle')),
          h('div', { style: { marginTop: '6px' } }, statusBadge),
        ),

        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '12px', fontSize: '12px' } },
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: autoSave,
              onChange: (event) => {
                const next = event.target.checked
                setAutoSave(next)
                writeAutoSave(next)
              },
            }),
            h('span', null, t('autoSave')),
          ),
          h('span', { style: s.muted }, autoSave ? t('autoSaveOn') : t('autoSaveOff')),
          autoSave && dirty > 0 ? h('span', { style: s.muted }, t('autoSavePending')) : null,
        ),

        notice !== '' ? h('div', { style: { ...s.muted, marginBottom: '10px' } }, notice) : null,
        error !== ''
          ? h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-state-danger-primary, #d1242f)', marginBottom: '10px' } }, error)
          : null,

        h(
          'section',
          { style: s.card },
          h('h3', { style: s.h3 }, t('quickTitle')),
          h('div', { style: { ...s.muted, marginBottom: '8px' } }, t('quickHint')),
          quickRow('quick-base', t('quickBase'), endpointBase),
          quickRow('quick-model', t('quickModel'), effectiveModel),
          form.pinProvider === true && form.dshProvider !== ''
            ? quickRow('quick-provider', t('pinProviderLabel'), form.dshProvider)
            : null,
        ),

        h(
          'section',
          { style: s.card },
          h('h3', { style: s.h3 }, t('connection')),
          h(
            'div',
            { style: s.row },
            h('div', { style: { flex: '1 1 100%', fontSize: '12px', opacity: 0.75, marginBottom: '4px' } }, t('mode')),
            modeButton('dsh', t('modeDsh')),
            modeButton('custom', t('modeCustom')),
          ),
          form.upstreamMode === 'dsh'
            ? h(
                'div',
                null,
                h('div', { style: { ...s.muted, marginBottom: '10px' } }, t('dshHint')),
                h(
                  'div',
                  { style: s.row },
                  h(
                    'div',
                    { style: { flex: '1 1 100%' } },
                    h('label', { style: s.label }, t('dshProvider')),
                    h(
                      'select',
                      { style: s.select, value: form.dshProvider, onChange: set('dshProvider') },
                      h('option', { value: '' }, t('dshAuto')),
                      form.dshProvider !== '' && !dshProviders.some((item) => item.id === form.dshProvider)
                        ? h('option', { key: 'saved-provider', value: form.dshProvider }, `${form.dshProvider}${t('savedTag')}`)
                        : null,
                      dshProviders.map((item) => h('option', { key: item.id, value: item.id }, `${item.name}（${item.id}）`)),
                    ),
                  ),
                ),
                h('div', { style: { ...s.muted, marginTop: '-4px', marginBottom: '10px' } }, t('modelElsewhereHint')),
                h(
                  'label',
                  { key: 'pin-provider', style: { display: 'flex', alignItems: 'flex-start', gap: 8, marginTop: 10, cursor: 'pointer' } },
                  h('input', { type: 'checkbox', checked: form.pinProvider === true, onChange: setCheck('pinProvider') }),
                  h('span', { style: s.muted }, t('pinProviderHint')),
                ),
                h(
                  'div',
                  { style: s.row },
                  h('button', { style: s.primary, disabled: busy !== '', onClick: save }, busy === 'save' ? t('saving') : t('save')),
                  h('button', { style: s.button, disabled: busy !== '', onClick: test }, busy === 'test' ? t('testing') : t('test')),
                ),
                snapshot.dsh?.error
                  ? h(
                      'div',
                      { style: { ...s.row, alignItems: 'center', marginTop: '2px' } },
                      h('div', { style: { flex: '1 1 260px', fontSize: '12px', color: 'var(--dsw-alias-state-danger-primary, #d1242f)' } }, snapshot.dsh.error),
                      h('button', { style: s.button, disabled: busy !== '', onClick: refreshDsh }, busy === 'dshmodels' ? t('generating') : t('retry')),
                      h('button', { style: s.button, disabled: busy !== '', onClick: generateReport }, busy === 'report' ? t('generating') : t('genReport')),
                    )
                  : null,
              )
            : h(
                'div',
                null,
                h(
                  'div',
                  { style: s.row },
                  h(
                    'div',
                    { style: { flex: '1 1 260px' } },
                    h('label', { style: s.label }, t('upstream')),
                    h('input', { style: s.input, value: form.upstreamBaseUrl, onChange: set('upstreamBaseUrl'), placeholder: 'https://api.deepseek.com' }),
                  ),
                ),
                h('div', { style: { ...s.muted, marginTop: '-6px', marginBottom: '10px' } }, t('upstreamHint')),
                h(
                  'div',
                  { style: s.row },
                  h(
                    'div',
                    { style: { flex: '0 1 200px' } },
                    h('label', { style: s.label }, t('routePrefix')),
                    h('input', { style: s.input, value: form.routePrefix, onChange: set('routePrefix'), placeholder: '/v1' }),
                  ),
                  h(
                    'div',
                    { style: { ...s.muted, flex: '1 1 240px', paddingBottom: '6px' } },
                    `${t('routePrefixHint')} ${endpointOrigin}${form.routePrefix}/chat/completions`,
                  ),
                ),
                h(
                  'div',
                  { style: s.row },
                  h(
                    'div',
                    { style: { flex: '1 1 260px' } },
                    h('label', { style: s.label }, t('apiKey')),
                    h('input', {
                      style: s.input,
                      type: 'password',
                      value: form.apiKey,
                      onChange: set('apiKey'),
                      placeholder: snapshot.hasKey ? t('apiKeySaved') : t('apiKeyEmpty'),
                      autoComplete: 'off',
                    }),
                  ),
                  h('button', { style: s.primary, disabled: busy !== '', onClick: save }, busy === 'save' ? t('saving') : t('save')),
                  h('button', { style: s.button, disabled: busy !== '', onClick: test }, busy === 'test' ? t('testing') : t('test')),
                ),
                h('div', { style: { ...s.muted, ...s.mono, marginTop: '4px' } }, `${t('keyFile')}: ${snapshot.settings.keyFile}`),
              ),
          h(
            'div',
            { style: { ...s.row, marginTop: '10px' } },
            h(
              'div',
              { style: { flex: '0 1 200px' } },
              h('label', { style: s.label }, t('fixedPortLabel')),
              h('input', { style: s.input, type: 'number', min: '0', max: '65535', value: form.fixedPort, onChange: set('fixedPort') }),
            ),
            h('div', { style: { ...s.muted, flex: '1 1 240px', paddingBottom: '6px' } }, fixedHint),
          ),
        ),

        h(
          'section',
          { style: s.card },
          h('h3', { style: s.h3 }, t('model')),
          form.upstreamMode === 'dsh'
            ? [
                h(
                  'div',
                  { key: 'dsh-model-row', style: s.row },
                  h(
                    'div',
                    { style: { flex: '1 1 240px' } },
                    h('label', { style: s.label }, t('dshModel')),
                    h(
                      'select',
                      { style: s.select, value: form.dshModel, onChange: set('dshModel') },
                      h('option', { value: '' }, t('dshAuto')),
                      dshModelsOfProvider.map((item) => h('option', { key: `${item.provider}/${item.id}`, value: item.id }, item.name ?? item.id)),
                    ),
                  ),
                  h('button', { style: s.button, disabled: busy !== '', onClick: refreshDsh }, t('refreshDsh')),
                ),
                h('div', { key: 'dsh-model-hint', style: s.muted }, dshModels.length === 0 ? t('dshNoModel') : t('dshHint')),
                h(
                  'label',
                  { key: 'force-model', style: { display: 'flex', alignItems: 'flex-start', gap: 8, marginTop: 10, cursor: 'pointer' } },
                  h('input', { type: 'checkbox', checked: form.forceModel === true, onChange: setCheck('forceModel') }),
                  h('span', { style: s.muted }, t('forceModelHint')),
                ),
              ]
            : [
                h(
                  'div',
                  { key: 'model-row', style: s.row },
                  h(
                    'div',
                    { style: { flex: '1 1 240px' } },
                    h('select', { style: s.select, value: form.model, onChange: set('model') }, [
                      h('option', { key: '__auto', value: '' }, t('modelAuto')),
                      form.model !== '' && !modelOptions.includes(form.model)
                        ? h('option', { key: 'saved-model', value: form.model }, `${form.model}${t('savedTag')}`)
                        : null,
                      ...modelOptions.map((id) => h('option', { key: id, value: id }, id)),
                    ]),
                  ),
                  h('button', { style: s.button, disabled: busy !== '', onClick: refreshModels }, t('refresh')),
                ),
                h('div', { key: 'model-hint', style: s.muted }, snapshot.models.length === 0 ? t('noModels') : t('modelHint')),
                h(
                  'label',
                  { key: 'opencode-session', style: { display: 'flex', alignItems: 'flex-start', gap: 8, marginTop: 10, cursor: 'pointer' } },
                  h('input', { type: 'checkbox', checked: form.opencodeSession === true, onChange: setCheck('opencodeSession') }),
                  h('span', { style: s.muted }, t('opencodeSessionHint')),
                ),
              ],
          h(
            'label',
            { key: 'pin-model', style: { display: 'flex', alignItems: 'flex-start', gap: 8, marginTop: 10, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: form.pinModel === true, onChange: setCheck('pinModel') }),
            h('span', { style: s.muted }, t('pinModelHint')),
          ),
          form.lastModel !== ''
            ? h(
                'div',
                { key: 'last-model', style: { ...s.muted, marginTop: '6px' } },
                `${t('lastModel')} ${form.lastModel}${form.lastModelMode === 'dsh' ? ' · DSH' : ''}`,
              )
            : null,
        ),

        h(
          'section',
          { style: s.card },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } },
            h('h3', { style: s.h3 }, `${t('guardTitle')}`),
            groupToggle('rateLimitEnabled', t('guardToggle')),
          ),
          h(
            'div',
            { style: s.grid },
            num('qps', t('qps'), form.rateLimitEnabled !== false),
            num('qpsGlobal', t('qpsGlobal'), form.rateLimitEnabled !== false),
            num('maxConcurrent', t('maxConcurrent'), form.rateLimitEnabled !== false),
            num('breakerThreshold', t('breakerThreshold'), form.rateLimitEnabled !== false),
            num('breakerCooldownMs', t('breakerCooldown'), form.rateLimitEnabled !== false),
            num('timeoutMs', t('timeoutField')),
          ),
          h('div', { style: s.muted }, `${t('unlimited')}`),
        ),

        h(
          'section',
          { style: s.card },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } },
            h('h3', { style: s.h3 }, t('quotaTitle')),
            groupToggle('usageLimitEnabled', t('quotaToggle')),
          ),
          h(
            'div',
            { style: s.grid },
            num('dailyRequests', `${t('perToken')} · ${t('daily')} ${t('requests')}`, form.usageLimitEnabled !== false),
            num('dailyTokens', `${t('perToken')} · ${t('daily')} ${t('tokens')}`, form.usageLimitEnabled !== false),
            num('totalRequests', `${t('perToken')} · ${t('total')} ${t('requests')}`, form.usageLimitEnabled !== false),
            num('totalTokens', `${t('perToken')} · ${t('total')} ${t('tokens')}`, form.usageLimitEnabled !== false),
            num('globalDailyRequests', `${t('global')} · ${t('daily')} ${t('requests')}`, form.usageLimitEnabled !== false),
            num('globalDailyTokens', `${t('global')} · ${t('daily')} ${t('tokens')}`, form.usageLimitEnabled !== false),
            num('globalTotalRequests', `${t('global')} · ${t('total')} ${t('requests')}`, form.usageLimitEnabled !== false),
            num('globalTotalTokens', `${t('global')} · ${t('total')} ${t('tokens')}`, form.usageLimitEnabled !== false),
          ),
          h(
            'div',
            { style: s.row },
            h('button', { style: s.primary, disabled: busy !== '', onClick: save }, busy === 'save' ? t('saving') : t('save')),
            h('button', { style: s.button, disabled: busy !== '', onClick: () => reset('daily') }, t('resetDaily')),
            h('button', { style: s.button, disabled: busy !== '', onClick: () => reset('total') }, t('resetTotal')),
            h('button', { style: s.button, disabled: busy !== '', onClick: () => reset('breaker') }, t('resetBreaker')),
          ),
          h(
            'div',
            { style: { ...s.muted, marginTop: '2px' } },
            `${t('usage')}: ${snapshot.daily.requests} ${t('requestsUnit')} / ${snapshot.daily.tokens} ${t('tokensUnit')} · ${t('allTime')}: ${snapshot.total.requests} ${t('requestsUnit')} / ${snapshot.total.tokens} ${t('tokensUnit')}`,
          ),
        ),

        h(
          'section',
          { style: s.card },
          h('h3', { style: s.h3 }, t('tokensLabel')),
          h('div', { style: s.muted }, t('tokenHint')),
          h(
            'div',
            { style: { ...s.row, marginTop: '10px' } },
            h(
              'div',
              { style: { flex: '1 1 220px' } },
              h('input', { style: s.input, value: tokenLabel, onChange: (event) => setTokenLabel(event.target.value), placeholder: t('tokenLabel') }),
            ),
            h('button', { style: s.primary, disabled: busy !== '', onClick: createToken }, t('create')),
          ),
          created !== ''
            ? h(
                'div',
                { style: { border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4))', borderRadius: '8px', padding: '10px', marginTop: '10px' } },
                h('div', { style: s.muted }, t('createdPrefix')),
                h('div', { style: { ...s.mono, margin: '6px 0' } }, created),
                h('button', { style: s.button, onClick: () => copy(created) }, t('copy')),
              )
            : null,
          h(
            'div',
            { style: { marginTop: '12px' } },
            snapshot.tokens.length === 0
              ? h('div', { style: s.muted }, t('empty'))
              : snapshot.tokens.map((token) =>
                  h(
                    'div',
                    { key: token.id, style: { ...s.row, justifyContent: 'space-between', marginBottom: '0', padding: '8px 0', borderTop: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.2))' } },
                    h(
                      'div',
                      { style: { flex: '1 1 260px' } },
                      h('div', { style: { fontSize: '13px' } }, token.label),
                      h(
                        'div',
                        { style: { ...s.muted, ...s.mono } },
                        `${token.id} · ${token.revoked ? t('revoked') : t('active')} · ${t('today')} ${token.usage.requests} ${t('requestsUnit')} / ${token.usage.tokens} ${t('tokensUnit')} · ${t('total')} ${token.total.requests} / ${token.total.tokens}`,
                      ),
                    ),
                    token.revoked ? null : h('button', { style: s.button, disabled: busy !== '', onClick: () => revoke(token.id) }, t('revoke')),
                  ),
                ),
          ),
        ),

        h(
          'section',
          { style: s.card },
          h('h3', { style: s.h3 }, t('recent')),
          snapshot.recent.length === 0
            ? h('div', { style: s.muted }, t('recentEmpty'))
            : snapshot.recent.slice(0, 10).map((entry, index) =>
                h(
                  'div',
                  { key: index, style: { ...s.mono, opacity: 0.8, padding: '2px 0' } },
                  `${new Date(entry.at).toLocaleTimeString()} ${String(entry.status).padEnd(3)} ${String(entry.ms).padStart(5)}ms ${entry.token} ${entry.path} ${entry.outcome}`,
                ),
              ),
          h('div', { style: { ...s.muted, ...s.mono, marginTop: '8px' } }, `${t('stateFile')}: ${snapshot.stateFile}`),
        ),

        h(
          'section',
          { style: s.card },
          h('h3', { style: s.h3 }, t('diagTitle')),
          h('div', { style: s.muted }, t('autoRetryHint')),
          h(
            'div',
            { style: { ...s.muted, marginTop: '6px' } },
            `${t('errorsCount')}: ${snapshot.runtime?.errors ?? 0} · ${t('restartsCount')}: ${snapshot.runtime?.restarts ?? 0}`,
          ),
          h(
            'div',
            { style: { ...s.mono, fontSize: '12px', marginTop: '4px', wordBreak: 'break-all' } },
            `${t('lastError')}: ${snapshot.runtime?.lastError ? `${snapshot.runtime.lastError.kind} — ${snapshot.runtime.lastError.message}` : t('noError')}`,
          ),
          shownReport !== ''
            ? h(
                'div',
                { style: { ...s.row, alignItems: 'center', marginTop: '8px' } },
                h('div', { style: { flex: '1 1 280px', ...s.mono, fontSize: '12px', wordBreak: 'break-all' } }, `${t('reportPath')}: ${shownReport}`),
                h('button', { style: s.button, onClick: () => copy(shownReport) }, t('copy')),
              )
            : null,
          h(
            'div',
            { style: { ...s.row, marginTop: '8px' } },
            h('button', { style: s.button, disabled: busy !== '', onClick: () => load(true) }, t('retry')),
            h('button', { style: s.button, disabled: busy !== '', onClick: restartRelay }, busy === 'restart' ? t('restarting') : t('restartRelay')),
            h('button', { style: s.button, disabled: busy !== '', onClick: generateReport }, busy === 'report' ? t('generating') : t('genReport')),
          ),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('dsh-ai-relay', { zh, en }), 'ai-relay: dictionaries')
        const t = ctx.locale.bind('dsh-ai-relay')

        ctx.effect(
          () =>
            toolPanelRegistry().registerTool({
              id: 'ai-relay',
              order: 62,
              label: () => t('nav'),
              description: () => t('title'),
              render: () => h(Panel, { t }),
              mountStandalone: () =>
                ctx.slots.inject('settings.section', () =>
                  ctx.slots.register(
                    {
                      name: 'settings.section',
                      id: 'ai-relay',
                      order: 62,
                      label: () => t('nav'),
                      locale: 'dsh-ai-relay',
                      inject: () => ({ t }),
                    },
                    Panel,
                  ),
                ),
            }),
          'ai-relay: toolbox panel',
        )
      },
    }
  },
})
