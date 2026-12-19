import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const INDEX_URL = new URL('../index.js', import.meta.url).href
const API = '/dsh-ai-relay'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let moduleSeq = 0

async function waitFor(check, { timeout = 5000, interval = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    last = await check()
    if (last) return last
    await delay(interval)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = () => {
      cleanup()
      reject(new Error('aborted'))
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function createHarness({ llm = null, config = {}, env = {}, home = null } = {}) {
  const ownsHome = home === null
  const dir = home ?? mkdtempSync(join(tmpdir(), 'dsh-ai-relay-test-'))
  const savedEnv = {}
  for (const key of ['HOME', 'USERPROFILE', 'DSH_RELAY_API_KEY', 'DSH_WEB_URL']) savedEnv[key] = process.env[key]
  process.env.HOME = dir
  process.env.USERPROFILE = dir
  delete process.env.DSH_RELAY_API_KEY
  delete process.env.DSH_WEB_URL
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  const mod = await import(`${INDEX_URL}?case=${++moduleSeq}`)
  const routes = new Map()
  const cleanups = []
  const ctx = {
    inject(deps, callback) {
      if (deps.includes('llm')) {
        callback({
          llm,
          effect(fn) {
            const cleanup = fn()
            if (typeof cleanup === 'function') cleanups.push(cleanup)
          },
        })
      } else if (deps.includes('webServer')) {
        callback({
          webServer: {
            register(route) {
              routes.set(route.path, route)
              return () => {
                if (routes.get(route.path) === route) routes.delete(route.path)
              }
            },
          },
          effect(fn) {
            const cleanup = fn()
            if (typeof cleanup === 'function') cleanups.push(cleanup)
          },
        })
      }
    },
  }
  mod.apply(ctx, config)

  const server = createServer((request, response) => {
    void (async () => {
      let pathname
      try {
        pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
      } catch {
        pathname = request.url
      }
      const route = routes.get(pathname)
      if (route === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'not found' }))
        return
      }
      try {
        await route.handler(request, response)
      } catch {
        if (!response.headersSent) response.writeHead(500)
        response.end()
      }
    })()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const post = (path, body, headers = {}) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body ?? {}),
    })
  const state = async () => {
    const response = await fetch(`${base}${API}/state`)
    return response.json()
  }
  const settings = async (patch) => {
    const response = await post(`${API}/settings`, patch)
    return { status: response.status, body: await response.json() }
  }
  const createToken = async (label = 'test') => {
    const response = await post(`${API}/tokens`, { label })
    assert.equal(response.status, 200)
    return (await response.json()).token
  }
  let disposed = false
  const cleanup = async ({ keepHome = false } = {}) => {
    if (disposed) return dir
    disposed = true
    for (const fn of cleanups.reverse()) {
      try {
        await fn()
      } catch {
        // 测试清理尽量继续
      }
    }
    await delay(40)
    const closed = new Promise((resolve) => server.close(resolve))
    server.closeAllConnections?.()
    await closed
    if (!keepHome && ownsHome) rmSync(dir, { recursive: true, force: true })
    for (const key of Object.keys(savedEnv)) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    return dir
  }
  return { home: dir, base, mod, routes, state, settings, post, createToken, cleanup }
}

function dshForward(h, token, body, { stream = false, signal } = {}) {
  return fetch(`${h.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm1', stream, messages: [{ role: 'user', content: 'hi' }], ...body }),
    signal,
  })
}

test('P1: panel settings persist across restart while explicit user config still wins', async () => {
  const first = await createHarness()
  let home = first.home
  try {
    const saved = await first.settings({
      upstreamBaseUrl: 'http://127.0.0.1:9',
      model: 'persisted-model',
      routePrefix: '/persisted',
      timeoutMs: 12345,
      maxBodyBytes: 2048,
      qps: 3,
      qpsGlobal: 2,
      dailyRequests: 7,
      breakerThreshold: 9,
      breakerCooldownMs: 4321,
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.settings.upstreamBaseUrl, 'http://127.0.0.1:9')
    assert.equal(saved.body.settings.qps, 3)
    assert.ok(first.routes.has('/persisted/chat/completions'))
  } finally {
    await first.cleanup({ keepHome: true })
  }

  const second = await createHarness({ home })
  try {
    const current = await second.state()
    assert.equal(current.settings.upstreamBaseUrl, 'http://127.0.0.1:9')
    assert.equal(current.settings.model, 'persisted-model')
    assert.equal(current.settings.routePrefix, '/persisted')
    assert.equal(current.settings.timeoutMs, 12345)
    assert.equal(current.settings.qps, 3)
    assert.equal(current.settings.qpsGlobal, 2)
    assert.equal(current.settings.dailyRequests, 7)
    assert.equal(current.settings.breakerThreshold, 9)
    assert.equal(current.settings.breakerCooldownMs, 4321)
    const persistedFile = JSON.parse(readFileSync(join(home, '.dsh', 'ai-relay.json'), 'utf8'))
    assert.equal(persistedFile.settings.maxBodyBytes, 2048)
    assert.ok(second.routes.has('/persisted/chat/completions'))
  } finally {
    await second.cleanup({ keepHome: true })
  }

  const third = await createHarness({ home, config: { qps: 9, upstreamBaseUrl: 'https://override.example' } })
  try {
    const current = await third.state()
    assert.equal(current.settings.qps, 9)
    assert.equal(current.settings.upstreamBaseUrl, 'https://override.example')
    assert.equal(current.settings.model, 'persisted-model')
  } finally {
    await third.cleanup()
  }
  rmSync(home, { recursive: true, force: true })
})

test('P2: shipped bundle no longer seeds the public legacy token and old records are removed', async () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const activeLines = patch.split(/\r?\n/).filter((line) => !line.trimStart().startsWith('#'))
  assert.equal(
    activeLines.some((line) => /^\s*(clientToken|upstreamBaseUrl|qps|qpsGlobal|timeoutMs|breakerThreshold|apiKeyFile)\s*:/.test(line)),
    false,
  )

  const first = await createHarness({ config: { clientToken: 'local-relay-token' } })
  let home = first.home
  let validToken
  try {
    const current = await first.state()
    assert.equal(current.tokens.length, 0)
    const rejected = await fetch(`${first.base}/v1/models`, { headers: { authorization: 'Bearer local-relay-token' } })
    assert.equal(rejected.status, 401)
    validToken = await first.createToken('valid')
  } finally {
    await first.cleanup({ keepHome: true })
  }

  // 模拟旧版本已把公开字面量哈希后写进状态文件，再升级启动。
  const stateFile = join(home, '.dsh', 'ai-relay.json')
  const disk = JSON.parse(readFileSync(stateFile, 'utf8'))
  disk.tokens.push({
    id: 'legacy-token',
    label: '默认令牌',
    hash: createHash('sha256').update('local-relay-token', 'utf8').digest('hex'),
    createdAt: Date.now(),
    revoked: false,
    usage: { date: new Date().toISOString().slice(0, 10), requests: 0, tokens: 0 },
    total: { requests: 0, tokens: 0 },
  })
  writeFileSync(stateFile, JSON.stringify(disk, null, 2), 'utf8')

  const second = await createHarness({ home })
  try {
    const current = await second.state()
    assert.equal(current.tokens.length, 1)
    assert.equal(current.tokens.some((token) => token.id === 'legacy-token'), false)
    const rejected = await fetch(`${second.base}/v1/models`, { headers: { authorization: 'Bearer local-relay-token' } })
    assert.equal(rejected.status, 401)
    const accepted = await fetch(`${second.base}/v1/models`, { headers: { authorization: `Bearer ${validToken}` } })
    assert.notEqual(accepted.status, 401)
  } finally {
    await second.cleanup()
  }
  rmSync(home, { recursive: true, force: true })
})

test('P2: DSH-mode timeout is an idle timer and timeout becomes an explicit error event without opening the breaker', async () => {
  let abortedLong = false
  const longStreamLlm = {
    stream(options) {
      return (async function* () {
        options.signal.addEventListener('abort', () => {
          abortedLong = true
        }, { once: true })
        for (let index = 0; index < 6; index += 1) {
          if (index > 0) await abortableSleep(230, options.signal)
          if (options.signal.aborted) return
          yield { type: 'text-delta', text: `c${index}` }
        }
        if (!options.signal.aborted) yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const first = await createHarness({ llm: longStreamLlm })
  try {
    const saved = await first.settings({
      upstreamMode: 'dsh',
      pinModel: true,
      dshProvider: 'test',
      dshModel: 'm1',
      timeoutMs: 1000,
      breakerThreshold: 2,
    })
    assert.equal(saved.status, 200)
    const token = await first.createToken('stream')
    const started = Date.now()
    const response = await dshForward(first, token, {}, { stream: true })
    const body = await response.text()
    const elapsed = Date.now() - started
    assert.equal(response.status, 200)
    assert.ok(elapsed >= 1000, `stream should outlive timeoutMs once (elapsed=${elapsed})`)
    assert.equal(abortedLong, false)
    for (let index = 0; index < 6; index += 1) assert.ok(body.includes(`c${index}`), `missing chunk c${index}`)
    assert.equal(body.includes('event: error'), false)
    assert.ok(body.includes('"finish_reason":"stop"'))
    assert.ok(body.includes('data: [DONE]'))
    const current = await first.state()
    assert.equal(current.inflight, 0)
    assert.equal(current.breaker.failures, 0)
    assert.equal(current.breaker.open, false)
  } finally {
    await first.cleanup()
  }

  let abortedIdle = false
  const idleLlm = {
    stream(options) {
      return (async function* () {
        options.signal.addEventListener('abort', () => {
          abortedIdle = true
        }, { once: true })
        yield { type: 'text-delta', text: 'first' }
        await abortableSleep(5000, options.signal)
        if (!options.signal.aborted) yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const second = await createHarness({ llm: idleLlm })
  try {
    await second.settings({
      upstreamMode: 'dsh',
      pinModel: true,
      dshProvider: 'test',
      dshModel: 'm1',
      timeoutMs: 1000,
      breakerThreshold: 2,
    })
    const token = await second.createToken('idle')
    const started = Date.now()
    const response = await dshForward(second, token, {}, { stream: true })
    const body = await response.text()
    const elapsed = Date.now() - started
    assert.equal(response.status, 200)
    assert.equal(abortedIdle, true)
    assert.ok(elapsed >= 900 && elapsed < 4000, `idle timeout took ${elapsed}ms`)
    assert.ok(body.includes('event: error'))
    assert.ok(body.includes('"type":"upstream_timeout"'))
    assert.equal(body.includes('"finish_reason":"stop"'), false)
    const current = await second.state()
    assert.equal(current.inflight, 0)
    assert.equal(current.breaker.failures, 0)
    assert.equal(current.breaker.open, false)
  } finally {
    await second.cleanup()
  }
})

test('P2: DSH-mode client disconnect aborts upstream promptly, frees inflight, and records no usage or breaker failure', async () => {
  let aborted = false
  let abortResolve
  const abortedPromise = new Promise((resolve) => {
    abortResolve = resolve
  })
  const llm = {
    stream(options) {
      return (async function* () {
        options.signal.addEventListener('abort', () => {
          aborted = true
          abortResolve()
        }, { once: true })
        for (let index = 0; index < 500; index += 1) {
          if (options.signal.aborted) throw new Error('aborted')
          yield { type: 'text-delta', text: `x${index}` }
          await abortableSleep(40, options.signal)
        }
      })()
    },
  }
  const h = await createHarness({ llm })
  try {
    await h.settings({
      upstreamMode: 'dsh',
      pinModel: true,
      dshProvider: 'test',
      dshModel: 'm1',
      timeoutMs: 30000,
      breakerThreshold: 2,
    })
    const token = await h.createToken('cancel')
    const client = new AbortController()
    const response = await dshForward(h, token, {}, { stream: true, signal: client.signal })
    assert.equal(response.status, 200)
    const reader = response.body.getReader()
    const firstChunk = await reader.read()
    assert.equal(firstChunk.done, false)
    const firstText = new TextDecoder().decode(firstChunk.value)
    assert.ok(firstText.includes('x0'))
    client.abort()
    await reader.cancel().catch(() => {})
    await Promise.race([
      abortedPromise,
      delay(1500).then(() => {
        throw new Error('upstream signal was not aborted after client disconnect')
      }),
    ])
    assert.equal(aborted, true)
    const current = await waitFor(async () => {
      const snapshot = await h.state()
      return snapshot.inflight === 0 ? snapshot : null
    }, { label: 'inflight to return to 0' })
    assert.equal(current.total.requests, 0)
    assert.equal(current.tokens.find((item) => item.label === 'cancel').total.requests, 0)
    assert.equal(current.breaker.failures, 0)
    assert.equal(current.breaker.open, false)
    assert.equal(current.recent[0].status, 499)
  } finally {
    await h.cleanup()
  }
})

test('P3: diagnostics and error reports keep the newest 20 calls in newest-first order', async () => {
  const llm = {
    stream() {
      return (async function* () {
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const h = await createHarness({ llm })
  try {
    await h.settings({ upstreamMode: 'dsh', pinModel: true, dshProvider: 'test', dshModel: 'm1', rateLimitEnabled: false })
    for (let index = 0; index < 25; index += 1) {
      const token = await h.createToken(`t${index}`)
      const response = await dshForward(h, token, {}, { stream: false })
      assert.equal(response.status, 200)
      await response.json()
    }
    const diagnostics = await (await fetch(`${h.base}${API}/diagnostics`)).json()
    assert.equal(diagnostics.recent.length, 20)
    assert.equal(diagnostics.recent[0].token, 't24')
    assert.equal(diagnostics.recent[19].token, 't5')
    assert.equal(diagnostics.recent.some((entry) => /^t[0-4]$/.test(entry.token)), false)

    const reportRes = await h.post(`${API}/error-report`, {})
    assert.equal(reportRes.status, 200)
    const reportMeta = await reportRes.json()
    assert.equal(reportMeta.ok, true)
    const report = JSON.parse(readFileSync(reportMeta.path, 'utf8'))
    assert.equal(report.diagnostics.recent.length, 20)
    assert.equal(report.diagnostics.recent[0].token, 't24')
    assert.equal(report.diagnostics.recent[19].token, 't5')
  } finally {
    await h.cleanup()
  }
})

test('P3: self-heal counts only unhandled route exceptions, not handled upstream 5xx responses', async () => {
  const upstream = createServer((request, response) => {
    response.writeHead(502, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: { message: 'simulated upstream down' } }))
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`
  const h = await createHarness({ env: { DSH_RELAY_API_KEY: 'test-key-not-a-secret' } })
  try {
    await h.settings({ upstreamMode: 'custom', upstreamBaseUrl: upstreamUrl, breakerThreshold: 20, rateLimitEnabled: false })
    const token = await h.createToken('heal')
    for (let index = 0; index < 3; index += 1) {
      const response = await dshForward(h, token, {}, { stream: false })
      assert.equal(response.status, 502)
      await response.json()
    }
    const before = await h.state()
    assert.equal(before.recent.filter((entry) => entry.status === 502).length, 3)
    assert.equal(before.runtime.restarts, 0)

    const route = h.routes.get(`${API}/state`)
    assert.ok(route)
    const triggerUnhandledRouteFailure = async () => {
      const request = new Proxy({}, {
        get() {
          throw new Error('simulated unhandled route failure')
        },
      })
      const response = {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        status: 0,
        body: '',
        writeHead(status) {
          this.status = status
          this.headersSent = true
        },
        end(chunk) {
          if (chunk !== undefined) this.body += String(chunk)
          this.writableEnded = true
        },
      }
      await route.handler(request, response)
      assert.equal(response.status, 500)
    }

    await triggerUnhandledRouteFailure()
    const afterHandled5xxPlusOneException = await h.state()
    assert.equal(afterHandled5xxPlusOneException.runtime.restarts, 0)
    await triggerUnhandledRouteFailure()
    await triggerUnhandledRouteFailure()
    const afterThreeExceptions = await h.state()
    assert.equal(afterThreeExceptions.runtime.restarts, 1)
    assert.equal(afterThreeExceptions.recent.filter((entry) => entry.status === 502).length >= 3, true)
  } finally {
    await h.cleanup()
    upstream.closeAllConnections?.()
    await new Promise((resolve) => upstream.close(resolve))
  }
})

test('QPS: rejected per-token request does not consume the global QPS slot', async () => {
  const llm = {
    stream() {
      return (async function* () {
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const h = await createHarness({ llm })
  try {
    await h.settings({
      upstreamMode: 'dsh',
      pinModel: true,
      dshProvider: 'test',
      dshModel: 'm1',
      qps: 1,
      qpsGlobal: 2,
      rateLimitEnabled: true,
      usageLimitEnabled: false,
    })
    const tokenA = await h.createToken('A')
    const tokenB = await h.createToken('B')
    const firstA = await dshForward(h, tokenA, {}, { stream: false })
    assert.equal(firstA.status, 200)
    await firstA.json()
    const secondA = await dshForward(h, tokenA, {}, { stream: false })
    assert.equal(secondA.status, 429)
    assert.equal(secondA.headers.get('x-ai-relay-reason'), 'quota_exceeded')
    await secondA.json()
    const firstB = await dshForward(h, tokenB, {}, { stream: false })
    assert.equal(firstB.status, 200)
    await firstB.json()
  } finally {
    await h.cleanup()
  }
})

test('fixed-port refresh serializes rapid port changes and stops the previous listener', async () => {
  const freePort = async () => {
    const probe = createServer()
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const port = probe.address().port
    await new Promise((resolve) => probe.close(resolve))
    return port
  }
  let portA = await freePort()
  let portB = await freePort()
  while (portB === portA) portB = await freePort()
  const h = await createHarness()
  try {
    const first = await h.settings({ fixedPort: portA })
    const second = await h.settings({ fixedPort: portB })
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    const current = await waitFor(async () => {
      const snapshot = await h.state()
      return snapshot.runtime.fixedPortActive && snapshot.runtime.fixedPort === snapshot.settings.fixedPort ? snapshot : null
    }, { label: 'final fixed port to listen' })
    const activePort = current.settings.fixedPort
    const otherPort = activePort === portA ? portB : portA
    const health = await fetch(`http://127.0.0.1:${activePort}${API}/health`)
    assert.equal(health.status, 200)
    await assert.rejects(fetch(`http://127.0.0.1:${otherPort}${API}/health`))

    const off = await h.settings({ fixedPort: 0 })
    assert.equal(off.status, 200)
    await waitFor(async () => {
      const snapshot = await h.state()
      return snapshot.runtime.fixedPortActive === false && snapshot.runtime.fixedPort === 0
    }, { label: 'fixed port to stop' })
    await assert.rejects(fetch(`http://127.0.0.1:${activePort}${API}/health`))
  } finally {
    await h.cleanup()
  }
})
