import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const CLIENT_SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const AUTO_SAVE_KEY = 'dsh-ai-relay.auto-save'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const TOOLBOX_REGISTRY_KEY = '__dshWioaaToolboxV1'

// Another bundle (the aggregate Settings hub) inlines the same registry protocol in the same realm.
const REGISTRY_SOURCE = (() => {
  const start = CLIENT_SOURCE.indexOf('    const TOOLBOX_REGISTRY_KEY')
  const end = CLIENT_SOURCE.indexOf("    const API = '/dsh-ai-relay'", start)
  assert.ok(start !== -1 && end > start, 'client should inline the shared toolbox registry')
  return CLIENT_SOURCE.slice(start, end)
})()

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

function createPanelHarness({ fetchImpl, autoSave = false, beforeApply } = {}) {
  let definition = null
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
  const sandbox = {
    window: fakeWindow,
    document: { body: { hasAttribute() { return false } } },
    navigator: { clipboard: { async writeText() {} } },
    fetch: fetchImpl,
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
  }
  const context = vm.createContext(sandbox)
  vm.runInContext(CLIENT_SOURCE, context)
  assert.ok(definition, 'client module should register with __ModuleLoader__')
  const hubRegistry = vm.runInContext(`(() => {\n${REGISTRY_SOURCE}\nreturn toolPanelRegistry;\n})()`, context)

  let hooks = []
  let hookIndex = 0
  let pendingEffects = []
  let rendering = false
  let tree = null
  let view = null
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

  function cleanupHooks() {
    for (const slot of hooks) {
      if (typeof slot?.cleanup === 'function') {
        try {
          slot.cleanup()
        } catch {
          // 测试清理错误不影响断言
        }
        slot.cleanup = undefined
      }
    }
  }

  function renderNow() {
    if (rendering || view === null) return
    rendering = true
    hookIndex = 0
    pendingEffects = []
    try {
      tree = view.component(view.props)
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

  function mount(component, props, registration = null) {
    if (view !== null) cleanupHooks()
    hooks = []
    hookIndex = 0
    pendingEffects = []
    rendering = false
    tree = null
    view = { component, props, registration }
    renderNow()
  }

  function unmount(registration) {
    if (view === null || view.registration !== registration) return
    cleanupHooks()
    hooks = []
    view = null
    tree = null
  }

  const slotState = { injectCalls: 0, registrations: [] }
  const activeRegistrations = () => slotState.registrations.filter((registration) => registration.active)
  const effectDisposers = []
  const plugin = definition.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  if (typeof beforeApply === 'function') beforeApply({ context, hubRegistry })
  plugin.apply({
    effect(fn) {
      const disposeEffect = fn()
      if (typeof disposeEffect === 'function') effectDisposers.push(disposeEffect)
      return disposeEffect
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
        assert.equal(name, 'settings.section')
        slotState.injectCalls += 1
        return factory()
      },
      register(meta, component) {
        const registration = { meta, component, active: true, disposeCalls: 0 }
        slotState.registrations.push(registration)
        return () => {
          if (!registration.active) return
          registration.active = false
          registration.disposeCalls += 1
          unmount(registration)
        }
      },
    },
  })
  assert.ok(activeRegistrations().length <= 1, 'at most one standalone registration should be active')
  if (activeRegistrations().length === 1) {
    const registration = activeRegistrations()[0]
    mount(registration.component, { t: translate }, registration)
  } else if (beforeApply === undefined) {
    assert.fail('client plugin should register the settings Panel when no hub is active')
  }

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
  const getRegistry = () => vm.runInContext(`globalThis[${JSON.stringify(TOOLBOX_REGISTRY_KEY)}]`, context)
  const registerHub = (id) => {
    const registry = getRegistry()
    assert.ok(registry, 'client should have installed the shared toolbox registry')
    return registry.registerHub(id)
  }
  const renderElement = (element) => {
    assert.ok(element && typeof element.type === 'function', 'expected a React element from the tool entry')
    mount(element.type, element.props)
  }
  const renderEntry = (entry) => renderElement(entry.render())
  const renderStandalone = () => {
    const active = activeRegistrations()
    assert.equal(active.length, 1, 'expected exactly one active standalone registration')
    mount(active[0].component, { t: translate }, active[0])
  }
  let pluginDisposed = false
  const disposePlugin = () => {
    if (pluginDisposed) return
    pluginDisposed = true
    for (const disposeEffect of effectDisposers.splice(0).reverse()) disposeEffect()
  }
  const dispose = () => {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    disposePlugin()
    cleanupHooks()
    hooks = []
    view = null
    tree = null
  }
  return {
    getInput,
    setInput,
    findButton,
    clickButton,
    waitForInput,
    dispose,
    disposePlugin,
    registerHub,
    renderElement,
    renderEntry,
    renderStandalone,
    get tree() { return tree },
    get registry() { return getRegistry() },
    get activeRegistrations() { return activeRegistrations() },
    get slotState() { return slotState },
  }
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

function relayEntry(registry) {
  assert.ok(registry, 'shared toolbox registry should exist')
  const entries = registry.getSnapshot()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].id, 'ai-relay')
  return entries[0]
}

test('toolbox: no hub keeps the existing standalone settings.section registration', async () => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url}`)
    if (url === '/dsh-ai-relay/state') return jsonResponse(stateOf())
    throw new Error(`unexpected request: ${init.method ?? 'GET'} ${url}`)
  }
  const h = createPanelHarness({ fetchImpl })
  try {
    const registry = h.registry
    assert.ok(registry)
    assert.equal(registry.version, 1)
    assert.equal(registry.hasHub(), false)

    const entry = relayEntry(registry)
    assert.equal(entry.order, 62)
    assert.equal(entry.label(), 'nav')
    assert.equal(entry.description(), 'title')
    assert.equal(typeof entry.render, 'function')
    assert.equal(typeof entry.mountStandalone, 'function')
    assert.equal(typeof entry.standaloneDispose, 'function')

    assert.equal(h.slotState.injectCalls, 1)
    const registrations = h.slotState.registrations
    assert.equal(registrations.length, 1)
    const standalone = registrations[0]
    assert.equal(standalone.active, true)
    assert.equal(standalone.meta.name, 'settings.section')
    assert.equal(standalone.meta.id, 'ai-relay')
    assert.equal(standalone.meta.order, 62)
    assert.equal(standalone.meta.locale, 'dsh-ai-relay')
    assert.equal(standalone.meta.inject().t('nav'), 'nav')

    await h.waitForInput('https://api.deepseek.com')
    assert.equal(h.getInput('https://api.deepseek.com').props.value, 'https://initial.example')
    assert.equal(h.getInput('/v1').props.value, '/v1')
    assert.ok(calls.includes('GET /dsh-ai-relay/state'))

    h.disposePlugin()
    assert.equal(standalone.active, false)
    assert.equal(standalone.disposeCalls, 1)
    assert.equal(h.activeRegistrations.length, 0)
    assert.equal(entry.standaloneDispose, null)
    assert.equal(registry.getSnapshot().length, 0)
  } finally {
    h.dispose()
  }
})

test('toolbox: a hub active before the tool loads suppresses standalone registration', async () => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url}`)
    if (url === '/dsh-ai-relay/state') return jsonResponse(stateOf())
    throw new Error(`unexpected request: ${init.method ?? 'GET'} ${url}`)
  }
  let disposeHub = null
  const h = createPanelHarness({
    fetchImpl,
    beforeApply({ hubRegistry }) {
      const registry = hubRegistry()
      assert.equal(registry.hasHub(), false)
      disposeHub = registry.registerHub('settings-hub')
      assert.equal(registry.hasHub(), true)
    },
  })
  try {
    assert.equal(typeof disposeHub, 'function')
    const registry = h.registry
    assert.ok(registry, 'relay bundle should reuse the registry created by the hub')
    assert.equal(registry.hasHub(), true)

    const entry = relayEntry(registry)
    assert.equal(entry.standaloneDispose, null)
    assert.equal(h.slotState.injectCalls, 0)
    assert.equal(h.slotState.registrations.length, 0)
    assert.equal(h.activeRegistrations.length, 0)
    assert.equal(h.tree, null)

    const rendered = entry.render()
    assert.equal(typeof rendered.type, 'function')
    assert.equal(rendered.props.t('nav'), 'nav')
    h.renderElement(rendered)
    await h.waitForInput('https://api.deepseek.com')
    assert.equal(h.getInput('https://api.deepseek.com').props.value, 'https://initial.example')
    assert.equal(h.getInput('/v1').props.value, '/v1')
    assert.ok(calls.includes('GET /dsh-ai-relay/state'))
    assert.equal(h.slotState.injectCalls, 0)

    h.disposePlugin()
    assert.equal(registry.getSnapshot().length, 0)
    assert.equal(entry.standaloneDispose, null)
    disposeHub()
    assert.equal(registry.hasHub(), false)
    assert.equal(h.slotState.injectCalls, 0, 'hub removal after tool disposal must not mount standalone')
    assert.equal(h.slotState.registrations.length, 0)
  } finally {
    h.dispose()
  }
})

test('toolbox: a hub registered after the tool removes standalone and renders the same Panel', async () => {
  const calls = []
  const settingsBodies = []
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url}`)
    if (url === '/dsh-ai-relay/state') return jsonResponse(stateOf())
    if (url === '/dsh-ai-relay/settings') {
      const body = JSON.parse(init.body)
      settingsBodies.push(body)
      return jsonResponse({
        ok: true,
        ...stateOf({ upstreamBaseUrl: body.upstreamBaseUrl, routePrefix: body.routePrefix }),
      })
    }
    throw new Error(`unexpected request: ${init.method ?? 'GET'} ${url}`)
  }
  const h = createPanelHarness({ fetchImpl })
  try {
    const registry = h.registry
    const entry = relayEntry(registry)
    const registrations = h.slotState.registrations
    assert.equal(registrations.length, 1)
    const standalone = registrations[0]
    assert.equal(standalone.active, true)
    await h.waitForInput('https://api.deepseek.com')
    assert.equal(h.getInput('https://api.deepseek.com').props.value, 'https://initial.example')
    assert.equal(calls.filter((entryCall) => entryCall === 'GET /dsh-ai-relay/state').length, 1)

    let notifications = 0
    const unsubscribe = registry.subscribe(() => {
      notifications += 1
    })
    const disposeHub = registry.registerHub('settings-hub')
    assert.ok(notifications > 0)
    assert.equal(registry.hasHub(), true)
    assert.equal(standalone.active, false)
    assert.equal(standalone.disposeCalls, 1)
    assert.equal(h.activeRegistrations.length, 0)
    assert.equal(h.tree, null, 'old standalone view should be unmounted')
    assert.equal(h.slotState.injectCalls, 1)
    assert.equal(h.slotState.registrations.length, 1)
    assert.equal(entry.standaloneDispose, null)

    const rendered = entry.render()
    assert.equal(rendered.type, standalone.component, 'hub should render the same existing Panel component')
    h.renderElement(rendered)
    await h.waitForInput('https://api.deepseek.com')
    assert.equal(h.getInput('https://api.deepseek.com').props.value, 'https://initial.example')
    assert.equal(h.getInput('/v1').props.value, '/v1')
    assert.equal(calls.filter((entryCall) => entryCall === 'GET /dsh-ai-relay/state').length, 2)
    assert.equal(h.activeRegistrations.length, 0)
    assert.equal(h.slotState.injectCalls, 1)

    h.setInput('https://api.deepseek.com', 'https://via-hub.example')
    h.setInput('/v1', '/via-hub')
    await h.clickButton('save')
    assert.equal(settingsBodies.length, 1)
    assert.equal(settingsBodies[0].upstreamBaseUrl, 'https://via-hub.example')
    assert.equal(settingsBodies[0].routePrefix, '/via-hub')
    assert.ok(calls.includes('POST /dsh-ai-relay/settings'))
    assert.equal(h.getInput('https://api.deepseek.com').props.value, 'https://via-hub.example')
    assert.equal(h.getInput('/v1').props.value, '/via-hub')
    unsubscribe()
  } finally {
    h.dispose()
  }
})

test('toolbox: removing the last hub restores standalone exactly once and tool disposal leaves none', async () => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url}`)
    if (url === '/dsh-ai-relay/state') return jsonResponse(stateOf())
    throw new Error(`unexpected request: ${init.method ?? 'GET'} ${url}`)
  }
  const h = createPanelHarness({ fetchImpl })
  try {
    const registry = h.registry
    const entry = relayEntry(registry)
    assert.equal(h.slotState.injectCalls, 1)
    const registrations = h.slotState.registrations
    assert.equal(registrations.length, 1)
    const first = registrations[0]
    assert.equal(first.active, true)

    const disposeHubA = registry.registerHub('settings-hub-a')
    const disposeHubB = registry.registerHub('settings-hub-b')
    assert.equal(registry.hasHub(), true)
    assert.equal(first.active, false)
    assert.equal(first.disposeCalls, 1)
    assert.equal(h.activeRegistrations.length, 0)
    assert.equal(h.slotState.injectCalls, 1)
    assert.equal(entry.standaloneDispose, null)

    disposeHubA()
    assert.equal(registry.hasHub(), true)
    assert.equal(h.slotState.injectCalls, 1, 'standalone must stay hidden while another hub remains')
    assert.equal(registrations.length, 1)
    assert.equal(h.activeRegistrations.length, 0)
    disposeHubA()
    assert.equal(registry.hasHub(), true, 'a stale hub disposer must not remove another hub')

    disposeHubB()
    assert.equal(registry.hasHub(), false)
    assert.equal(h.slotState.injectCalls, 2, 'standalone should be injected once when the last hub leaves')
    assert.equal(registrations.length, 2)
    const restored = registrations[1]
    assert.notEqual(restored, first)
    assert.equal(restored.active, true)
    assert.equal(restored.disposeCalls, 0)
    assert.equal(restored.meta.name, 'settings.section')
    assert.equal(restored.meta.id, 'ai-relay')
    assert.equal(restored.meta.order, 62)
    assert.equal(restored.meta.locale, 'dsh-ai-relay')
    assert.equal(typeof entry.standaloneDispose, 'function')
    assert.equal(h.activeRegistrations.length, 1)

    disposeHubB()
    disposeHubA()
    assert.equal(h.slotState.injectCalls, 2, 'repeated hub disposal must not mount duplicate sections')
    assert.equal(registrations.length, 2)
    assert.equal(h.activeRegistrations.length, 1)

    h.renderStandalone()
    await h.waitForInput('https://api.deepseek.com')
    assert.equal(h.getInput('https://api.deepseek.com').props.value, 'https://initial.example')
    assert.equal(h.getInput('/v1').props.value, '/v1')
    assert.ok(calls.includes('GET /dsh-ai-relay/state'))

    const disposeHubC = registry.registerHub('settings-hub-c')
    assert.equal(restored.active, false)
    assert.equal(restored.disposeCalls, 1)
    assert.equal(h.activeRegistrations.length, 0)
    assert.equal(entry.standaloneDispose, null)

    h.disposePlugin()
    assert.equal(registry.hasHub(), true)
    assert.equal(registry.getSnapshot().length, 0)
    assert.equal(entry.standaloneDispose, null)
    assert.equal(h.slotState.injectCalls, 2)

    disposeHubC()
    assert.equal(registry.hasHub(), false)
    assert.equal(h.slotState.injectCalls, 2, 'unregistered tools must not be revived by hub removal')
    assert.equal(registrations.length, 2)
    assert.equal(h.activeRegistrations.length, 0)
    assert.equal(registrations.every((registration) => registration.active === false), true)
  } finally {
    h.dispose()
  }
})
