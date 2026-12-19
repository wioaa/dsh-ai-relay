import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const CLIENT_SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const AUTO_SAVE_KEY = 'dsh-ai-relay.auto-save'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function jsonResponse(payload, status = 200) {
  const body = JSON.stringify(payload)
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return body
    },
  }
}

function stateOf(overrides = {}, top = {}) {
  const settings = {
    upstreamMode: 'custom',
    upstreamBaseUrl: 'https://initial.example',
    model: '',
    dshProvider: '',
    dshModel: '',
    forceModel: false,
    opencodeSession: false,
    routePrefix: '/v1',
    timeoutMs: 180000,
    maxBodyBytes: 8 * 1024 * 1024,
    rateLimitEnabled: true,
    usageLimitEnabled: true,
    fixedPort: 0,
    pinModel: false,
    pinProvider: false,
    lastModel: '',
    lastModelMode: '',
    lastModelAt: 0,
    qps: 0,
    qpsGlobal: 0,
    dailyRequests: 0,
    dailyTokens: 0,
    totalRequests: 0,
    totalTokens: 0,
    globalDailyRequests: 0,
    globalDailyTokens: 0,
    globalTotalRequests: 0,
    globalTotalTokens: 0,
    maxConcurrent: 8,
    breakerThreshold: 5,
    breakerCooldownMs: 60000,
    keyFile: 'C:/fake/ai-relay.key',
    ...overrides,
  }
  return {
    settings,
    hasKey: true,
    models: ['m1'],
    dsh: { ready: true, providers: [], models: [], error: null, errorAt: 0, attempts: 0, lastRefreshAt: 0 },
    runtime: {
      version: '0.4.2',
      errors: 0,
      lastError: null,
      restarts: 0,
      lastReportPath: '',
      reportDir: 'C:/fake/logs',
      fixedPort: 0,
      fixedPortActive: false,
      fixedPortError: null,
    },
    tokens: [],
    daily: { date: '2026-12-15', requests: 0, tokens: 0 },
    total: { requests: 0, tokens: 0, since: 0 },
    breaker: { open: false, failures: 0, openUntil: 0 },
    inflight: 0,
    recent: [],
    stateFile: 'C:/fake/ai-relay.json',
    origin: 'http://127.0.0.1:4316',
    ...top,
  }
}

function depsEqual(left, right) {
  if (left === undefined || right === undefined) return false
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (!Object.is(left[index], right[index])) return false
  }
  return true
}

function visit(node, callback) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (Array.isArray(node)) {
    for (const child of node) visit(child, callback)
    return
  }
  if (typeof node !== 'object') return
  callback(node)
  visit(node.props?.children, callback)
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.props?.children)
  return ''
}

function createPanelHarness({ fetchImpl, autoSave = false }) {
  let definition = null
  let Panel = null
  const storage = new Map()
  if (!autoSave) storage.set(AUTO_SAVE_KEY, '0')
  const timers = new Set()
  const fakeWindow = {
    __ModuleLoader__: {
      load(value) {
        definition = value
      },
    },
    localStorage: {
      getItem(key) {
        return storage.has(key) ? storage.get(key) : null
      },
      setItem(key, value) {
        storage.set(key, String(value))
      },
    },
    location: { origin: 'http://127.0.0.1:4316' },
    getComputedStyle() {
      return { colorScheme: 'light' }
    },
    setTimeout(fn, ms) {
      const timer = setTimeout(() => {
        timers.delete(timer)
        fn()
      }, ms)
      timers.add(timer)
      timer.unref?.()
      return timer
    },
    clearTimeout(timer) {
      timers.delete(timer)
      clearTimeout(timer)
    },
    confirm() {
      return true
    },
  }
  vm.runInNewContext(CLIENT_SOURCE, {
    window: fakeWindow,
    document: { body: { hasAttribute() { return false } } },
    navigator: { clipboard: { async writeText() {} } },
    fetch: fetchImpl,
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
  })
  assert.ok(definition, 'client module should register with __ModuleLoader__')

  let hooks = []
  let hookIndex = 0
  let pendingEffects = []
  let rendering = false
  let tree = null
  const React = {
    createElement(type, props, ...children) {
      return { type, props: { ...(props ?? {}), children } }
    },
    useState(initial) {
      const index = hookIndex++
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
      const setState = (next) => {
        const value = typeof next === 'function' ? next(hooks[index]) : next
        if (Object.is(value, hooks[index])) return
        hooks[index] = value
        renderNow()
      }
      return [hooks[index], setState]
    },
    useRef(initial) {
      const index = hookIndex++
      if (!(index in hooks)) hooks[index] = { current: initial }
      return hooks[index]
    },
    useCallback(fn, deps) {
      const index = hookIndex++
      const slot = hooks[index]
      if (slot !== undefined && depsEqual(slot.deps, deps)) return slot.value
      hooks[index] = { deps, value: fn }
      return fn
    },
    useEffect(fn, deps) {
      const index = hookIndex++
      const slot = hooks[index]
      if (slot !== undefined && depsEqual(slot.deps, deps)) return
      hooks[index] = { deps, cleanup: slot?.cleanup }
      pendingEffects.push({ index, fn })
    },
  }

  const translate = (key) => key

  function renderNow() {
    if (rendering || Panel === null) return
    rendering = true
    hookIndex = 0
    pendingEffects = []
    try {
      tree = Panel({ t: translate })
    } finally {
      rendering = false
    }
    const effects = pendingEffects
    pendingEffects = []
    for (const { index, fn } of effects) {
      const slot = hooks[index]
      if (typeof slot?.cleanup === 'function') {
        try {
          slot.cleanup()
        } catch {
          // 测试清理错误不影响断言
        }
        slot.cleanup = undefined
      }
      const cleanup = fn()
      if (typeof cleanup === 'function') slot.cleanup = cleanup
    }
  }

  const plugin = definition.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  plugin.apply({
    effect(fn) {
      return fn()
    },
    locale: {
      register() {
        return () => {}
      },
      bind() {
        return (key) => key
      },
    },
    slots: {
      inject(name, factory) {
        return factory()
      },
      register(meta, component) {
        Panel = component
        return () => {}
      },
    },
  })
  assert.ok(Panel, 'client plugin should register the settings Panel')
  renderNow()

  const getInput = (placeholder) => {
    const found = []
    visit(tree, (node) => {
      if (node.type === 'input' && node.props?.placeholder === placeholder) found.push(node)
    })
    assert.ok(found.length > 0, `input with placeholder ${placeholder} not rendered`)
    return found[0]
  }
  const setInput = (placeholder, value) => {
    const input = getInput(placeholder)
    assert.equal(typeof input.props.onChange, 'function')
    input.props.onChange({ target: { value } })
  }
  const findButton = (label) => {
    const buttons = []
    visit(tree, (node) => {
      if (node.type === 'button' && textOf(node).trim() === label) buttons.push(node)
    })
    return buttons.find((button) => button.props.disabled !== true) ?? null
  }
  const clickButton = async (label) => {
    const button = findButton(label)
    assert.ok(button, `enabled button ${label} not rendered`)
    // React 调用事件处理器时会传入 SyntheticEvent 作为第一个参数；harness 同样传入，
    // 避免 `onClick: load` 这类把事件对象当作业务参数的回调在测试里被误放行。
    const result = button.props.onClick({ type: 'click', target: button, currentTarget: button })
    if (result !== null && result !== undefined && typeof result.then === 'function') await result
  }
  const waitForInput = async (placeholder, timeout = 1500) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      try {
        return getInput(placeholder)
      } catch {
        await delay(10)
      }
    }
    throw new Error(`timed out waiting for input ${placeholder}`)
  }
  const dispose = () => {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    for (const slot of hooks) {
      if (typeof slot?.cleanup === 'function') slot.cleanup()
    }
  }
  return { getInput, setInput, findButton, clickButton, waitForInput, dispose, get tree() { return tree } }
}

test('P2: Test connection and Generate error report keep unsaved panel edits (auto-save off)', async () => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url}`)
    if (url === '/dsh-ai-relay/state') return jsonResponse(stateOf())
    if (url === '/dsh-ai-relay/test') return jsonResponse({ ok: true, message: '连接成功', latencyMs: 12 })
    if (url === '/dsh-ai-relay/error-report') return jsonResponse({ ok: true, path: 'C:/fake/report.json' })
    throw new Error(`unexpected request: ${init.method ?? 'GET'} ${url}`)
  }
  const h = createPanelHarness({ fetchImpl })
  try {
    await h.waitForInput('https://api.deepseek.com')
    h.setInput('https://api.deepseek.com', 'https://draft.example')
    h.setInput('/v1', '/draft-prefix')
    assert.equal(h.getInput('https://api.deepseek.com').props.value, 'https://draft.example')
    assert.equal(h.getInput('/v1').props.value, '/draft-prefix')

    await h.clickButton('test')
    assert.equal(h.getInput('https://api.deepseek.com').props.value, 'https://draft.example')
    assert.equal(h.getInput('/v1').props.value, '/draft-prefix')

    await h.clickButton('genReport')
    assert.equal(h.getInput('https://api.deepseek.com').props.value, 'https://draft.example')
    assert.equal(h.getInput('/v1').props.value, '/draft-prefix')
    assert.ok(calls.includes('POST /dsh-ai-relay/test'))
    assert.ok(calls.includes('POST /dsh-ai-relay/error-report'))
  } finally {
    h.dispose()
  }
})

test('P2: diagnostics-card retry keeps unsaved panel edits (React click event is not keepForm)', async () => {
  const calls = []
  let stateCalls = 0
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url}`)
    if (url === '/dsh-ai-relay/state') {
      stateCalls += 1
      return jsonResponse(stateOf())
    }
    throw new Error(`unexpected request: ${init.method ?? 'GET'} ${url}`)
  }
  const h = createPanelHarness({ fetchImpl })
  try {
    await h.waitForInput('https://api.deepseek.com')
    assert.equal(stateCalls, 1)
    h.setInput('https://api.deepseek.com', 'https://draft.example')
    h.setInput('/v1', '/draft-prefix')
    assert.equal(h.getInput('https://api.deepseek.com').props.value, 'https://draft.example')
    assert.equal(h.getInput('/v1').props.value, '/draft-prefix')

    await h.clickButton('retry')

    // retry 必须真的重新拉取 /state，而不是只保留本地草稿不刷新。
    assert.equal(stateCalls, 2)
    assert.ok(calls.filter((entry) => entry === 'GET /dsh-ai-relay/state').length === 2)
    assert.equal(h.getInput('https://api.deepseek.com').props.value, 'https://draft.example')
    assert.equal(h.getInput('/v1').props.value, '/draft-prefix')
  } finally {
    h.dispose()
  }
})

test('P2: a save response does not overwrite fields edited while the save was in flight', async () => {
  let releaseSave = null
  const settingsBodies = []
  const fetchImpl = async (url, init = {}) => {
    if (url === '/dsh-ai-relay/state') return jsonResponse(stateOf())
    if (url === '/dsh-ai-relay/settings') {
      const body = JSON.parse(init.body)
      settingsBodies.push(body)
      return await new Promise((resolve) => {
        releaseSave = () => {
          resolve(jsonResponse({
            ok: true,
            ...stateOf({
              upstreamBaseUrl: body.upstreamBaseUrl,
              routePrefix: body.routePrefix,
              model: body.model ?? '',
            }),
          }))
        }
      })
    }
    throw new Error(`unexpected request: ${init.method ?? 'GET'} ${url}`)
  }
  const h = createPanelHarness({ fetchImpl })
  try {
    await h.waitForInput('https://api.deepseek.com')
    h.setInput('https://api.deepseek.com', 'https://saved.example')
    const saving = h.clickButton('save')
    const waitRelease = Date.now() + 1000
    while (releaseSave === null && Date.now() < waitRelease) await delay(5)
    assert.ok(releaseSave, 'save request should be pending')

    // 保存请求在途时继续编辑另一个字段。
    h.setInput('/v1', '/typed-during-save')
    assert.equal(h.getInput('/v1').props.value, '/typed-during-save')
    releaseSave()
    await saving
    assert.equal(h.getInput('https://api.deepseek.com').props.value, 'https://saved.example')
    assert.equal(h.getInput('/v1').props.value, '/typed-during-save')
    assert.equal(settingsBodies.length, 1)
    assert.equal(settingsBodies[0].upstreamBaseUrl, 'https://saved.example')
    assert.equal(settingsBodies[0].routePrefix, '/v1')
  } finally {
    h.dispose()
  }
})
