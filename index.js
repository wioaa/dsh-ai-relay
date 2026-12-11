/**
 * dsh-ai-relay —— 把上游 AI 服务的 OpenAI 兼容接口转发到本机 DSH。
 *
 * 设计要点：
 * - 只在 DSH 的 web server（127.0.0.1）上注册路由，不额外监听端口。
 * - 上游真 Key 只从环境变量 / 密钥文件读取，绝不出现在请求或日志里。
 * - 调用方必须带访问令牌；令牌可新建、吊销，并按 QPS / 每日用量 / 累计用量限额。
 * - 抗滥用：全局与单令牌双重 QPS、并发上限、请求体上限、上游连续失败熔断、最近调用审计。
 * - 所有设置与用量都能在 DSH 设置页的插件面板直接改，无需手改配置文件。
 * - 状态写在本机 ~/.dsh/ai-relay.json，Key 写在本机 ~/.dsh/ai-relay.key。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'dsh-ai-relay'

/**
 * 对外暴露的兼容端点：实际挂载路径 = settings.routePrefix + suffix。
 * prefix 可改，避免默认占用 /v1 这类公认端点。
 */
const ENDPOINTS = [
  { suffix: '/chat/completions', upstream: '/v1/chat/completions' },
  { suffix: '/completions', upstream: '/v1/completions' },
  { suffix: '/embeddings', upstream: '/v1/embeddings' },
  { suffix: '/models', upstream: '/v1/models' },
]

const API = '/dsh-ai-relay'
const HEALTH_PATH = `${API}/health`
const STATE_PATH = `${API}/state`
const SETTINGS_PATH = `${API}/settings`
const MODELS_PATH = `${API}/models`
const TEST_PATH = `${API}/test`
const TOKENS_PATH = `${API}/tokens`
const TOKEN_REVOKE_PATH = `${API}/tokens/revoke`
const USAGE_RESET_PATH = `${API}/usage/reset`

const LOOPBACK_ADDRESSES = new Set([
  '127.0.0.1',
  '::1',
  '::ffff:127.0.0.1',
  '0:0:0:0:0:0:0:1',
])

const DSH_MODELS_PATH = `${API}/dsh-models`

const DEFAULTS = {
  upstreamMode: 'custom',
  upstreamBaseUrl: 'https://api.deepseek.com',
  model: '',
  dshProvider: '',
  dshModel: '',
  routePrefix: '/v1',
  timeoutMs: 180000,
  maxBodyBytes: 8 * 1024 * 1024,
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
  apiKeyFile: '',
}

const STORE_FILE = join(homedir(), '.dsh', 'ai-relay.json')
const KEY_FILE = join(homedir(), '.dsh', 'ai-relay.key')
const SETTINGS_NS = 'dsh-ai-relay'
const RECENT_LIMIT = 30

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function today() {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

function hashToken(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

function safeEqual(a, b) {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function isLoopback(request) {
  return LOOPBACK_ADDRESSES.has(request.socket?.remoteAddress ?? '')
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

function loopbackAuthority(authority) {
  try {
    const parsed = new URL(`http://${authority}`)
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null
    return `loopback:${parsed.port === '' ? '80' : parsed.port}`
  } catch {
    return null
  }
}

/** POST 只接受本机页面来源：挡掉浏览器 CSRF；本机原生客户端不带 Origin，放行。 */
function isSameOrigin(request) {
  const host = request.headers.host
  const hostKey = host === undefined ? null : loopbackAuthority(host)
  if (hostKey === null) return false
  const origin = request.headers.origin
  if (origin === undefined || origin === '') return true
  try {
    const url = new URL(origin)
    if (url.protocol === 'dsh-app:') return true
    return loopbackAuthority(url.host) === hostKey
  } catch {
    return false
  }
}

function sendJson(response, status, value) {
  const payload = JSON.stringify(value)
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  response.end(payload)
}

function apiError(response, status, message, type = 'relay_error') {
  sendJson(response, status, { error: { message, type } })
}

async function readJsonBody(request, limit = 256 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) {
      const error = new Error('request body too large')
      error.code = 'BODY_TOO_LARGE'
      throw error
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text === '' ? {} : JSON.parse(text)
}

async function readBody(request, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) {
      const error = new Error('request body too large')
      error.code = 'BODY_TOO_LARGE'
      throw error
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function expandHome(file) {
  if (file === '~') return homedir()
  if (file.startsWith('~/') || file.startsWith('~\\')) return join(homedir(), file.slice(2))
  return file
}

// ---------------------------------------------------------------------------
// 内存状态与持久化
// ---------------------------------------------------------------------------

const DEFAULT_TOKEN_LABEL = '默认令牌'

const store = {
  settings: { ...DEFAULTS },
  tokens: [],
  daily: { date: today(), requests: 0, tokens: 0 },
  total: { requests: 0, tokens: 0, since: Date.now() },
  models: { at: 0, ids: [] },
}

/** 运行时护栏，不落盘。 */
const guard = {
  inflight: 0,
  failures: 0,
  openUntil: 0,
  recent: [],
}

let saveTimer = null

/** 兼容路由重挂载钩子（改根路径时用），apply 时注入。 */
let remountForward = null

/** DSH 自身的模型服务（ctx.llm）；「直接调用 DSH 端点」模式用它，不碰任何 Key。 */
let llmService = null

/** DSH 模型目录缓存（provider/model 列表只在面板与 /v1/models 里用）。 */
const dshCatalog = { at: 0, providers: [], models: [], error: null }

/** 把用户填的兼容根路径规范化：空表示挂在根（/chat/completions），否则形如 /v1、/relay/v1。 */
function normalizePrefix(value) {
  let prefix = String(value ?? '').trim()
  if (prefix === '') return ''
  if (!prefix.startsWith('/')) prefix = `/${prefix}`
  prefix = prefix.replace(/\/+$/, '')
  if (prefix === '') return ''
  if (!/^\/[A-Za-z0-9/_-]+$/.test(prefix)) return DEFAULTS.routePrefix
  if (prefix === API || prefix.startsWith(`${API}/`)) return DEFAULTS.routePrefix
  return prefix
}

function normalizeSettings(raw) {
  const merged = { ...DEFAULTS, ...(raw ?? {}) }
  const number = (value, fallback, min = 0) => {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed >= min ? parsed : fallback
  }
  return {
    upstreamMode: merged.upstreamMode === 'dsh' ? 'dsh' : 'custom',
    upstreamBaseUrl: String(merged.upstreamBaseUrl ?? '').trim(),
    model: String(merged.model ?? '').trim(),
    dshProvider: String(merged.dshProvider ?? '').trim(),
    dshModel: String(merged.dshModel ?? '').trim(),
    routePrefix: normalizePrefix(merged.routePrefix),
    timeoutMs: number(merged.timeoutMs, DEFAULTS.timeoutMs, 1000),
    maxBodyBytes: number(merged.maxBodyBytes, DEFAULTS.maxBodyBytes, 1024),
    qps: number(merged.qps, 0, 0),
    qpsGlobal: number(merged.qpsGlobal, 0, 0),
    dailyRequests: number(merged.dailyRequests, 0, 0),
    dailyTokens: number(merged.dailyTokens, 0, 0),
    totalRequests: number(merged.totalRequests, 0, 0),
    totalTokens: number(merged.totalTokens, 0, 0),
    globalDailyRequests: number(merged.globalDailyRequests, 0, 0),
    globalDailyTokens: number(merged.globalDailyTokens, 0, 0),
    globalTotalRequests: number(merged.globalTotalRequests, 0, 0),
    globalTotalTokens: number(merged.globalTotalTokens, 0, 0),
    maxConcurrent: number(merged.maxConcurrent, DEFAULTS.maxConcurrent, 0),
    breakerThreshold: number(merged.breakerThreshold, DEFAULTS.breakerThreshold, 0),
    breakerCooldownMs: number(merged.breakerCooldownMs, DEFAULTS.breakerCooldownMs, 1000),
    apiKeyFile: String(merged.apiKeyFile ?? '').trim(),
  }
}

function readStateFile() {
  try {
    const raw = JSON.parse(readFileSync(STORE_FILE, 'utf8'))
    return raw !== null && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}

function saveState(immediate = false) {
  if (saveTimer !== null) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  const write = () => {
    try {
      mkdirSync(dirname(STORE_FILE), { recursive: true })
      const payload = JSON.stringify(
        { version: 2, settings: store.settings, tokens: store.tokens, daily: store.daily, total: store.total },
        null,
        2,
      )
      const temp = `${STORE_FILE}.tmp`
      writeFileSync(temp, payload, 'utf8')
      renameSync(temp, STORE_FILE)
    } catch (error) {
      console.warn(`[ai-relay] 保存状态失败：${error?.message ?? String(error)}`)
    }
  }
  if (immediate) write()
  else saveTimer = setTimeout(write, 1200)
}

function newTokenRecord(label, plaintext) {
  return {
    id: `tok_${randomBytes(6).toString('hex')}`,
    label: String(label || '令牌').slice(0, 60),
    hash: hashToken(plaintext),
    createdAt: Date.now(),
    lastUsedAt: 0,
    revoked: false,
    usage: { date: today(), requests: 0, tokens: 0 },
    total: { requests: 0, tokens: 0 },
  }
}

function rollDaily() {
  const date = today()
  if (store.daily.date !== date) store.daily = { date, requests: 0, tokens: 0 }
  for (const token of store.tokens) {
    if (token.usage === undefined || token.usage.date !== date) token.usage = { date, requests: 0, tokens: 0 }
    if (token.total === undefined) token.total = { requests: 0, tokens: 0 }
  }
}

/** 载入状态；首次运行时把 config 里的 clientToken 迁移成可管理的令牌记录。 */
function loadState(config) {
  store.settings = normalizeSettings(config)
  const existed = existsSync(STORE_FILE)
  const existing = readStateFile()
  if (existing !== null) {
    if (existing.settings !== undefined) store.settings = normalizeSettings({ ...store.settings, ...existing.settings })
    if (Array.isArray(existing.tokens)) store.tokens = existing.tokens
    if (existing.daily !== undefined) store.daily = { date: today(), requests: 0, tokens: 0, ...existing.daily }
    if (existing.total !== undefined) store.total = { requests: 0, tokens: 0, since: Date.now(), ...existing.total }
  }

  const legacyToken = String(config?.clientToken ?? '').trim()
  if (store.tokens.length === 0 && !existed) {
    const plaintext = legacyToken !== '' ? legacyToken : `relay_${randomBytes(16).toString('hex')}`
    store.tokens = [newTokenRecord(DEFAULT_TOKEN_LABEL, plaintext)]
    if (legacyToken === '') console.log('[ai-relay] 已生成默认访问令牌（可在设置页查看/重建）')
    saveState(true)
  }

  if (store.settings.apiKeyFile === '') store.settings.apiKeyFile = KEY_FILE
  rollDaily()
}

// ---------------------------------------------------------------------------
// Key 解析
// ---------------------------------------------------------------------------

function resolveApiKey() {
  const fromEnv = (process.env.DSH_RELAY_API_KEY ?? '').trim()
  if (fromEnv !== '') return fromEnv
  const file = store.settings.apiKeyFile !== '' ? expandHome(store.settings.apiKeyFile) : KEY_FILE
  try {
    const value = readFileSync(file, 'utf8').trim()
    if (value !== '') return value
  } catch {
    // 未配置
  }
  return ''
}

function hasApiKey() {
  return resolveApiKey() !== ''
}

// ---------------------------------------------------------------------------
// 限流 / 限额 / 熔断
// ---------------------------------------------------------------------------

const tokenBuckets = new Map()
const globalBucket = { stamps: [] }

function slideHit(bucket, limit, now) {
  for (let index = bucket.stamps.length - 1; index >= 0; index -= 1) {
    if (now - bucket.stamps[index] >= 1000) bucket.stamps.splice(index, 1)
  }
  if (limit > 0 && bucket.stamps.length >= limit) return false
  bucket.stamps.push(now)
  return true
}

function enforceQps(token) {
  const now = Date.now()
  const { qpsGlobal } = store.settings
  if (qpsGlobal > 0 && !slideHit(globalBucket, qpsGlobal, now)) {
    return `全局请求过于频繁：上限 ${qpsGlobal} 次/秒`
  }
  const limit = store.settings.qps
  if (limit <= 0) return null
  const bucket = tokenBuckets.get(token.id) ?? { stamps: [] }
  tokenBuckets.set(token.id, bucket)
  if (!slideHit(bucket, limit, now)) return `请求过于频繁：上限 ${limit} 次/秒`
  return null
}

function limitMessage(label, used, limit, unit = '') {
  return `${label}已达上限（${limit}${unit}），已用 ${used}`
}

function enforceQuota(token) {
  const settings = store.settings
  const daily = token.usage ?? { requests: 0, tokens: 0 }
  const total = token.total ?? { requests: 0, tokens: 0 }

  if (settings.dailyRequests > 0 && daily.requests >= settings.dailyRequests) {
    return limitMessage('该令牌今日请求数', daily.requests, settings.dailyRequests, ' 次')
  }
  if (settings.dailyTokens > 0 && daily.tokens >= settings.dailyTokens) {
    return limitMessage('该令牌今日 Token', daily.tokens, settings.dailyTokens)
  }
  if (settings.totalRequests > 0 && total.requests >= settings.totalRequests) {
    return limitMessage('该令牌累计请求数', total.requests, settings.totalRequests, ' 次')
  }
  if (settings.totalTokens > 0 && total.tokens >= settings.totalTokens) {
    return limitMessage('该令牌累计 Token', total.tokens, settings.totalTokens)
  }
  if (settings.globalDailyRequests > 0 && store.daily.requests >= settings.globalDailyRequests) {
    return limitMessage('全站今日请求数', store.daily.requests, settings.globalDailyRequests, ' 次')
  }
  if (settings.globalDailyTokens > 0 && store.daily.tokens >= settings.globalDailyTokens) {
    return limitMessage('全站今日 Token', store.daily.tokens, settings.globalDailyTokens)
  }
  if (settings.globalTotalRequests > 0 && store.total.requests >= settings.globalTotalRequests) {
    return limitMessage('全站累计请求数', store.total.requests, settings.globalTotalRequests, ' 次')
  }
  if (settings.globalTotalTokens > 0 && store.total.tokens >= settings.globalTotalTokens) {
    return limitMessage('全站累计 Token', store.total.tokens, settings.globalTotalTokens)
  }
  return null
}

function breakerMessage() {
  const waitMs = guard.openUntil - Date.now()
  if (waitMs <= 0) return null
  return `上游连续失败已熔断，${Math.ceil(waitMs / 1000)} 秒后重试`
}

function noteUpstreamResult(ok) {
  const { breakerThreshold, breakerCooldownMs } = store.settings
  if (ok) {
    guard.failures = 0
    return
  }
  guard.failures += 1
  if (breakerThreshold > 0 && guard.failures >= breakerThreshold) {
    guard.openUntil = Date.now() + breakerCooldownMs
    guard.failures = 0
    console.warn(`[ai-relay] 上游连续失败 ${breakerThreshold} 次，熔断 ${breakerCooldownMs}ms`)
  }
}

function recordUsage(token, tokens) {
  rollDaily()
  token.lastUsedAt = Date.now()
  token.usage.requests += 1
  token.usage.tokens += tokens
  token.total.requests += 1
  token.total.tokens += tokens
  store.daily.requests += 1
  store.daily.tokens += tokens
  store.total.requests += 1
  store.total.tokens += tokens
  saveState()
}

function pushRecent(entry) {
  guard.recent.unshift(entry)
  if (guard.recent.length > RECENT_LIMIT) guard.recent.length = RECENT_LIMIT
}

// ---------------------------------------------------------------------------
// 鉴权
// ---------------------------------------------------------------------------

function bearerOf(request) {
  const header = request.headers.authorization
  if (typeof header === 'string' && header.startsWith('Bearer ')) return header.slice(7).trim()
  const key = request.headers['x-api-key']
  return typeof key === 'string' ? key.trim() : ''
}

function authenticate(request) {
  rollDaily()
  const plaintext = bearerOf(request)
  if (plaintext === '') return { ok: false, status: 401, message: '缺少访问令牌' }
  const digest = hashToken(plaintext)
  const token = store.tokens.find((item) => item.hash !== undefined && safeEqual(item.hash, digest))
  if (token === undefined) return { ok: false, status: 401, message: '访问令牌无效' }
  if (token.revoked === true) return { ok: false, status: 403, message: '访问令牌已吊销' }
  return { ok: true, token }
}

// ---------------------------------------------------------------------------
// 转发
// ---------------------------------------------------------------------------

function upstreamUrl(base, path) {
  const trimmed = base.replace(/\/+$/, '')
  const wantsV1 = path.startsWith('/v1/')
  if (/\/v1$/i.test(trimmed)) return trimmed + (wantsV1 ? path.slice(3) : path)
  return trimmed + path
}

async function fetchUpstreamModels(timeoutMs = 8000) {
  const base = store.settings.upstreamBaseUrl
  if (base === '' || !hasApiKey()) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(upstreamUrl(base, '/v1/models'), {
      method: 'GET',
      headers: { authorization: `Bearer ${resolveApiKey()}`, 'user-agent': 'dsh-ai-relay/0.2' },
      signal: controller.signal,
    })
    if (!response.ok) return null
    const payload = await response.json()
    return Array.isArray(payload?.data)
      ? payload.data.map((item) => (typeof item?.id === 'string' ? item.id : '')).filter(Boolean)
      : []
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function cachedModelIds(refresh) {
  const fresh = Date.now() - store.models.at < 60_000
  if (!refresh && fresh && store.models.ids.length > 0) return store.models.ids
  const ids = await fetchUpstreamModels()
  if (ids !== null) store.models = { at: Date.now(), ids }
  return store.models.ids
}

function isStreamRequest(raw) {
  if (raw.length === 0) return false
  try {
    return JSON.parse(raw.toString('utf8'))?.stream === true
  } catch {
    return false
  }
}

function estimateTokens(payload) {
  const usage = payload?.usage
  if (usage !== undefined && usage !== null) {
    const prompt = Number(usage.prompt_tokens) || 0
    const completion = Number(usage.completion_tokens) || 0
    if (prompt + completion > 0) return prompt + completion
  }
  return 0
}

async function handleModelsRequest(request, response) {
  const auth = authenticate(request)
  if (!auth.ok) return apiError(response, auth.status, `dsh-ai-relay: ${auth.message}`, 'invalid_api_key')
  const blocked = enforceQuota(auth.token) ?? enforceQps(auth.token)
  if (blocked !== null) return apiError(response, 429, `dsh-ai-relay: ${blocked}`, 'quota_exceeded')
  if (store.settings.upstreamMode === 'dsh') {
    const catalog = await currentDshCatalog(false)
    const ids = catalog.models.map((item) => item.id)
    sendJson(response, 200, {
      object: 'list',
      data: ids.map((id) => ({ id, object: 'model', created: 0, owned_by: 'dsh' })),
    })
    return
  }
  const ids = await cachedModelIds(false)
  const list = ids.length > 0 ? ids : [store.settings.model !== '' ? store.settings.model : 'default']
  sendJson(response, 200, {
    object: 'list',
    data: list.map((id) => ({ id, object: 'model', created: 0, owned_by: 'dsh-ai-relay' })),
  })
}

// ---------------------------------------------------------------------------
// DSH 内置上游（ctx.llm，不碰 Key）
// ---------------------------------------------------------------------------

async function refreshDshCatalog() {
  if (llmService === null) {
    return { providers: [], models: [], error: 'DSH 模型服务尚未就绪（DSH 还在启动）' }
  }
  let providers
  try {
    providers = llmService.listProviders()
  } catch (error) {
    return { providers: [], models: [], error: String(error?.message ?? error) }
  }
  const models = []
  const failures = []
  for (const provider of providers) {
    try {
      const list = await llmService.listModels(provider.id)
      for (const model of list) {
        models.push({ provider: provider.id, providerName: provider.name, id: model.id, name: model.name })
      }
    } catch (error) {
      failures.push(`${provider.id}: ${error?.message ?? String(error)}`)
    }
  }
  return {
    providers: providers.map((provider) => ({ id: provider.id, name: provider.name })),
    models,
    error: failures.length > 0 ? failures.join('; ') : null,
  }
}

async function currentDshCatalog(refresh) {
  if (!refresh && Date.now() - dshCatalog.at < 30_000 && dshCatalog.models.length > 0) return dshCatalog
  Object.assign(dshCatalog, await refreshDshCatalog(), { at: Date.now() })
  return dshCatalog
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part === null || typeof part !== 'object') return ''
        if (typeof part.text === 'string') return part.text
        if (part.type === 'image_url') return '[image omitted by dsh-ai-relay]'
        return ''
      })
      .join('')
  }
  if (content === null || content === undefined) return ''
  return String(content)
}

/** OpenAI 的 messages → DSH 的 {system, messages}；只保留文本，工具调用压成可读文本。 */
function toDshRequest(body) {
  const systemParts = []
  const messages = []
  const source = Array.isArray(body?.messages) ? body.messages : []
  for (const message of source) {
    const role = message?.role
    const text = textOfContent(message?.content)
    if (role === 'system' || role === 'developer') {
      if (text !== '') systemParts.push(text)
      continue
    }
    if (role === 'assistant') {
      const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : []
      const extra = calls
        .map((call) => `[tool_call ${call?.function?.name ?? ''}(${call?.function?.arguments ?? ''})]`)
        .join('')
      const joined = `${text}${extra}`
      if (joined !== '') messages.push({ role: 'assistant', content: [{ type: 'text', text: joined }] })
      continue
    }
    const prefix = role === 'tool' || role === 'function' ? '[tool result] ' : ''
    if (text !== '' || prefix !== '') {
      messages.push({ role: 'user', content: [{ type: 'text', text: `${prefix}${text}` }] })
    }
  }
  return { system: systemParts.length > 0 ? systemParts.join('\n\n') : undefined, messages }
}

function openAiFinishReason(reason) {
  const kind = reason?.kind
  if (kind === 'max-tokens') return 'length'
  if (kind === 'tool-calls') return 'tool_calls'
  return 'stop'
}

function tokenUsagePayload(usage) {
  if (usage === null || usage === undefined) return null
  const prompt =
    (Number(usage.inputTokens) || 0) + (Number(usage.cacheReadTokens) || 0) + (Number(usage.cacheWriteTokens) || 0)
  const completion = Number(usage.outputTokens) || 0
  const total = Number(usage.totalTokens) || prompt + completion
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total }
}

function writeSse(response, payload) {
  if (response.writableEnded) return
  response.write(`data: ${JSON.stringify(payload)}\n\n`)
}

async function forwardViaDsh({ response, path, raw, token, startedAt }) {
  const settings = store.settings
  const wantStream = isStreamRequest(raw)

  let body = {}
  if (raw.length > 0) {
    try {
      body = JSON.parse(raw.toString('utf8'))
    } catch {
      return apiError(response, 400, 'dsh-ai-relay: 请求体不是合法 JSON')
    }
  }

  if (llmService === null) {
    pushRecent({ at: Date.now(), path, status: 503, ms: 0, token: token.label, outcome: 'DSH 模型服务未就绪' })
    return apiError(response, 503, 'dsh-ai-relay: DSH 模型服务尚未就绪，稍后重试', 'llm_unavailable')
  }
  const catalog = await currentDshCatalog(false)
  if (catalog.models.length === 0) {
    pushRecent({ at: Date.now(), path, status: 503, ms: 0, token: token.label, outcome: 'DSH 无可用模型' })
    return apiError(
      response,
      503,
      `dsh-ai-relay: DSH 没有可用模型${catalog.error === null ? '' : `（${catalog.error}）`}`,
      'no_model',
    )
  }

  const wanted = typeof body.model === 'string' ? body.model.trim() : ''
  let entry = null
  if (wanted !== '') {
    entry =
      catalog.models.find((item) => item.id === wanted) ??
      catalog.models.find((item) => `${item.provider}/${item.id}` === wanted) ??
      null
  }
  if (entry === null && settings.dshProvider !== '' && settings.dshModel !== '') {
    entry = catalog.models.find((item) => item.provider === settings.dshProvider && item.id === settings.dshModel) ?? null
  }
  if (entry === null && settings.dshProvider !== '') {
    entry = catalog.models.find((item) => item.provider === settings.dshProvider) ?? null
  }
  if (entry === null) entry = catalog.models[0]

  const request = toDshRequest(body)
  if (request.messages.length === 0) {
    return apiError(response, 400, 'dsh-ai-relay: messages 不能为空', 'invalid_request')
  }

  const options = {
    provider: entry.provider,
    model: entry.id,
    messages: request.messages,
  }
  if (request.system !== undefined) options.system = request.system
  if (typeof body.temperature === 'number') options.temperature = body.temperature
  if (typeof body.max_tokens === 'number') options.maxTokens = body.max_tokens
  if (typeof body.stop === 'string') options.stop = [body.stop]
  else if (Array.isArray(body.stop) && body.stop.length > 0) options.stop = body.stop.map(String)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('dsh upstream timeout')), settings.timeoutMs)
  options.signal = controller.signal

  const id = `chatcmpl-${randomBytes(8).toString('hex')}`
  const created = Math.floor(Date.now() / 1000)
  const modelName = wanted !== '' ? wanted : entry.id
  let text = ''
  let usagePayload = null
  let finish = null
  let failure = null
  let headersSent = false

  try {
    const stream = llmService.stream(options)
    if (wantStream) {
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      headersSent = true
      writeSse(response, {
        id,
        object: 'chat.completion.chunk',
        created,
        model: modelName,
        choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
      })
    }
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') {
        text += chunk.text
        if (wantStream) {
          writeSse(response, {
            id,
            object: 'chat.completion.chunk',
            created,
            model: modelName,
            choices: [{ index: 0, delta: { content: chunk.text }, finish_reason: null }],
          })
        }
      } else if (chunk.type === 'usage') {
        usagePayload = tokenUsagePayload(chunk.usage)
      } else if (chunk.type === 'finish') {
        finish = chunk.reason
        if (finish?.kind === 'error' || finish?.kind === 'aborted') {
          failure = finish.failure ?? { code: 'error', message: 'DSH 模型调用失败' }
        }
      }
    }
  } catch (error) {
    failure = { code: 'error', message: error?.message ?? String(error) }
  } finally {
    clearTimeout(timer)
  }

  const usedTokens = usagePayload === null ? 0 : usagePayload.total_tokens
  const ms = Date.now() - startedAt

  if (failure !== null) {
    noteUpstreamResult(false)
    recordUsage(token, usedTokens)
    const status = failure.code === 'aborted' ? 499 : 502
    pushRecent({ at: Date.now(), path, status, ms, token: token.label, outcome: `DSH ${failure.code}` })
    if (!headersSent) {
      return apiError(
        response,
        status === 499 ? 502 : status,
        `dsh-ai-relay: DSH 模型调用失败：${failure.code} ${failure.message}`,
        'upstream_error',
      )
    }
    writeSse(response, {
      id,
      object: 'chat.completion.chunk',
      created,
      model: modelName,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      error: { type: 'upstream_error', code: failure.code, message: failure.message },
    })
    response.end('data: [DONE]\n\n')
    return
  }

  noteUpstreamResult(true)
  recordUsage(token, usedTokens)
  pushRecent({
    at: Date.now(),
    path,
    status: 200,
    ms,
    token: token.label,
    outcome: `dsh ${wantStream ? 'stream' : 'json'} ${usedTokens} tok`,
  })

  if (wantStream) {
    writeSse(response, {
      id,
      object: 'chat.completion.chunk',
      created,
      model: modelName,
      choices: [{ index: 0, delta: {}, finish_reason: openAiFinishReason(finish) }],
      ...(usagePayload === null ? {} : { usage: usagePayload }),
    })
    response.end('data: [DONE]\n\n')
  } else {
    sendJson(response, 200, {
      id,
      object: 'chat.completion',
      created,
      model: modelName,
      choices: [
        { index: 0, message: { role: 'assistant', content: text }, finish_reason: openAiFinishReason(finish) },
      ],
      usage: usagePayload ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })
  }
  console.log(`[ai-relay] POST ${path} -> 200 dsh:${entry.provider}/${entry.id} ${ms}ms tokens=${usedTokens}`)
}

async function handleDshModels(request, response) {
  const refresh = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('refresh') === '1'
  const catalog = await currentDshCatalog(refresh)
  sendJson(response, 200, {
    providers: catalog.providers,
    models: catalog.models,
    error: catalog.error,
    active: { provider: store.settings.dshProvider, model: store.settings.dshModel },
  })
}

async function handleForward(request, response, path) {
  const auth = authenticate(request)
  if (!auth.ok) {
    pushRecent({ at: Date.now(), path, status: auth.status, ms: 0, token: '-', outcome: auth.message })
    return apiError(response, auth.status, `dsh-ai-relay: ${auth.message}`, 'invalid_api_key')
  }
  const token = auth.token

  const blockedByBreaker = breakerMessage()
  if (blockedByBreaker !== null) {
    pushRecent({ at: Date.now(), path, status: 503, ms: 0, token: token.label, outcome: '熔断' })
    return apiError(response, 503, `dsh-ai-relay: ${blockedByBreaker}`, 'breaker_open')
  }

  const blocked = enforceQuota(token) ?? enforceQps(token)
  if (blocked !== null) {
    pushRecent({ at: Date.now(), path, status: 429, ms: 0, token: token.label, outcome: blocked })
    return apiError(response, 429, `dsh-ai-relay: ${blocked}`, 'quota_exceeded')
  }

  const settings = store.settings
  if (settings.maxConcurrent > 0 && guard.inflight >= settings.maxConcurrent) {
    pushRecent({ at: Date.now(), path, status: 429, ms: 0, token: token.label, outcome: '并发超限' })
    return apiError(response, 429, `dsh-ai-relay: 并发请求已达上限（${settings.maxConcurrent}）`, 'concurrency_limit')
  }

  // 先占坑再进入耗时流程，避免并发检查与自增之间的竞态。
  guard.inflight += 1
  try {
    if (settings.upstreamMode === 'dsh') {
      let rawBody
      try {
        rawBody = await readBody(request, settings.maxBodyBytes)
      } catch (error) {
        if (error.code === 'BODY_TOO_LARGE') return apiError(response, 413, 'dsh-ai-relay: 请求体超过上限')
        throw error
      }
      return await forwardViaDsh({ response, path, raw: rawBody, token, startedAt: Date.now() })
    }

    if (settings.upstreamBaseUrl === '') return apiError(response, 500, 'dsh-ai-relay: 上游地址未配置')
  const apiKey = resolveApiKey()
  if (apiKey === '') return apiError(response, 500, 'dsh-ai-relay: 上游 API Key 未配置（环境变量 DSH_RELAY_API_KEY 或密钥文件）')

  let raw
  try {
    raw = await readBody(request, settings.maxBodyBytes)
  } catch (error) {
    if (error.code === 'BODY_TOO_LARGE') return apiError(response, 413, 'dsh-ai-relay: 请求体超过上限')
    throw error
  }

  let body = raw
  if (raw.length > 0) {
    try {
      const parsed = JSON.parse(raw.toString('utf8'))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (settings.model !== '' && (parsed.model === undefined || parsed.model === '')) {
          parsed.model = settings.model
          body = Buffer.from(JSON.stringify(parsed), 'utf8')
        }
      }
    } catch {
      // 非 JSON 请求体原样转发
    }
  }

  const startedAt = Date.now()
  const wantStream = isStreamRequest(raw)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), settings.timeoutMs)

  let upstreamResponse
  try {
    upstreamResponse = await fetch(upstreamUrl(settings.upstreamBaseUrl, path), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': request.headers['content-type'] ?? 'application/json',
        accept: request.headers.accept ?? 'application/json',
        'user-agent': 'dsh-ai-relay/0.2',
      },
      body,
      signal: controller.signal,
    })
  } catch (error) {
    clearTimeout(timer)
    const timedOut = controller.signal.aborted
    noteUpstreamResult(false)
    pushRecent({
      at: Date.now(),
      path,
      status: timedOut ? 504 : 502,
      ms: Date.now() - startedAt,
      token: token.label,
      outcome: timedOut ? '上游超时' : '上游不可达',
    })
    recordUsage(token, 0)
    return apiError(
      response,
      timedOut ? 504 : 502,
      `dsh-ai-relay: 上游请求失败：${error?.message ?? String(error)}`,
      timedOut ? 'upstream_timeout' : 'upstream_unreachable',
    )
  } finally {
    clearTimeout(timer)
  }

  const contentType = upstreamResponse.headers.get('content-type') ?? 'application/json'
  const isSse = contentType.includes('text/event-stream') || wantStream
  const headers = {
    'cache-control': 'no-store',
    'content-type': contentType,
    'x-dsh-relay-upstream-status': String(upstreamResponse.status),
  }
  if (isSse) {
    headers.connection = 'keep-alive'
    headers['x-accel-buffering'] = 'no'
  }
  response.writeHead(upstreamResponse.status, headers)
  noteUpstreamResult(upstreamResponse.status < 500)

  if (upstreamResponse.body === null) {
    response.end()
    recordUsage(token, 0)
    pushRecent({ at: Date.now(), path, status: upstreamResponse.status, ms: Date.now() - startedAt, token: token.label, outcome: '空响应' })
    return
  }

  let usedTokens = 0
  const chunks = []
  try {
    for await (const chunk of upstreamResponse.body) {
      if (response.writableEnded) break
      response.write(chunk)
      if (!isSse) chunks.push(chunk)
    }
  } catch (error) {
    console.warn(`[ai-relay] ${path} stream aborted after ${Date.now() - startedAt}ms: ${error?.message ?? String(error)}`)
  } finally {
    response.end()
    if (!isSse) {
      try {
        usedTokens = estimateTokens(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        usedTokens = 0
      }
    }
    recordUsage(token, usedTokens)
    pushRecent({
      at: Date.now(),
      path,
      status: upstreamResponse.status,
      ms: Date.now() - startedAt,
      token: token.label,
      outcome: `${isSse ? 'stream' : 'json'} ${usedTokens} tok`,
    })
    console.log(
      `[ai-relay] POST ${path} -> ${upstreamResponse.status}${isSse ? ' (stream)' : ''} ${Date.now() - startedAt}ms tokens=${usedTokens}`,
    )
  }
  } finally {
    guard.inflight = Math.max(0, guard.inflight - 1)
  }
}

// ---------------------------------------------------------------------------
// 管理接口（设置页用）
// ---------------------------------------------------------------------------

function publicToken(token) {
  return {
    id: token.id,
    label: token.label,
    createdAt: token.createdAt,
    lastUsedAt: token.lastUsedAt ?? 0,
    revoked: token.revoked === true,
    usage: token.usage ?? { date: today(), requests: 0, tokens: 0 },
    total: token.total ?? { requests: 0, tokens: 0 },
  }
}

function statePayload() {
  const settings = store.settings
  return {
    settings: {
      upstreamMode: settings.upstreamMode,
      upstreamBaseUrl: settings.upstreamBaseUrl,
      model: settings.model,
      dshProvider: settings.dshProvider,
      dshModel: settings.dshModel,
      routePrefix: settings.routePrefix,
      timeoutMs: settings.timeoutMs,
      qps: settings.qps,
      qpsGlobal: settings.qpsGlobal,
      dailyRequests: settings.dailyRequests,
      dailyTokens: settings.dailyTokens,
      totalRequests: settings.totalRequests,
      totalTokens: settings.totalTokens,
      globalDailyRequests: settings.globalDailyRequests,
      globalDailyTokens: settings.globalDailyTokens,
      globalTotalRequests: settings.globalTotalRequests,
      globalTotalTokens: settings.globalTotalTokens,
      maxConcurrent: settings.maxConcurrent,
      breakerThreshold: settings.breakerThreshold,
      breakerCooldownMs: settings.breakerCooldownMs,
      keyFile: settings.apiKeyFile,
    },
    hasKey: hasApiKey(),
    models: store.models.ids,
    dsh: {
      ready: llmService !== null,
      providers: dshCatalog.providers,
      models: dshCatalog.models,
      error: dshCatalog.error,
    },
    tokens: store.tokens.map(publicToken),
    daily: store.daily,
    total: store.total,
    breaker: { open: guard.openUntil > Date.now(), failures: guard.failures, openUntil: guard.openUntil },
    inflight: guard.inflight,
    recent: guard.recent,
    stateFile: STORE_FILE,
  }
}

function handleState(response) {
  sendJson(response, 200, statePayload())
}

function normalizeLimit(value) {
  return Math.max(0, Math.floor(Number(value) || 0))
}

async function handleSettings(request, response) {
  let body
  try {
    body = await readJsonBody(request)
  } catch {
    return sendJson(response, 400, { error: '请求体不是合法 JSON' })
  }

  const source = body !== null && typeof body === 'object' ? body : {}
  const next = { ...store.settings }

  if (source.upstreamMode !== undefined) {
    const mode = String(source.upstreamMode).trim()
    if (mode !== 'dsh' && mode !== 'custom') return sendJson(response, 400, { error: '上游方式只能是 dsh 或 custom' })
    next.upstreamMode = mode
  }
  if (source.dshProvider !== undefined) next.dshProvider = String(source.dshProvider).trim().slice(0, 120)
  if (source.dshModel !== undefined) next.dshModel = String(source.dshModel).trim().slice(0, 160)
  if (source.upstreamBaseUrl !== undefined) {
    const value = String(source.upstreamBaseUrl).trim()
    if (value !== '' && !/^https?:\/\//i.test(value)) {
      return sendJson(response, 400, { error: '上游地址必须以 http:// 或 https:// 开头' })
    }
    next.upstreamBaseUrl = value
  }
  if (source.model !== undefined) next.model = String(source.model).trim().slice(0, 120)
  if (source.routePrefix !== undefined) {
    const normalized = normalizePrefix(source.routePrefix)
    const raw = String(source.routePrefix).trim()
    if (raw !== '' && normalized !== raw.replace(/\/+$/, '')) {
      return sendJson(response, 400, { error: '兼容根路径只能包含字母、数字、/、_、-，且不能占用 /dsh-ai-relay' })
    }
    next.routePrefix = normalized
  }
  if (source.timeoutMs !== undefined) next.timeoutMs = Math.max(1000, Number(source.timeoutMs) || DEFAULTS.timeoutMs)
  if (source.maxBodyBytes !== undefined) next.maxBodyBytes = Math.max(1024, Number(source.maxBodyBytes) || DEFAULTS.maxBodyBytes)
  for (const field of [
    'qps',
    'qpsGlobal',
    'dailyRequests',
    'dailyTokens',
    'totalRequests',
    'totalTokens',
    'globalDailyRequests',
    'globalDailyTokens',
    'globalTotalRequests',
    'globalTotalTokens',
    'maxConcurrent',
    'breakerThreshold',
  ]) {
    if (source[field] !== undefined) next[field] = normalizeLimit(source[field])
  }
  if (source.breakerCooldownMs !== undefined) {
    next.breakerCooldownMs = Math.max(1000, Number(source.breakerCooldownMs) || DEFAULTS.breakerCooldownMs)
  }

  let apiKeyChanged = false
  if (typeof source.apiKey === 'string' && source.apiKey.trim() !== '') {
    const file = next.apiKeyFile !== '' ? expandHome(next.apiKeyFile) : KEY_FILE
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `${source.apiKey.trim()}\n`, { encoding: 'utf8', mode: 0o600 })
      apiKeyChanged = true
    } catch (error) {
      return sendJson(response, 500, { error: `写入密钥文件失败：${error?.message ?? String(error)}` })
    }
  }
  if (source.clearApiKey === true) {
    const file = next.apiKeyFile !== '' ? expandHome(next.apiKeyFile) : KEY_FILE
    try {
      writeFileSync(file, '', 'utf8')
      apiKeyChanged = true
    } catch (error) {
      return sendJson(response, 500, { error: `清空密钥失败：${error?.message ?? String(error)}` })
    }
  }

  const previousPrefix = store.settings.routePrefix
  store.settings = normalizeSettings(next)
  if (store.settings.routePrefix !== previousPrefix && remountForward !== null) {
    try {
      remountForward()
    } catch (error) {
      console.warn(`[ai-relay] 重新挂载兼容路由失败：${error?.message ?? String(error)}`)
    }
  }
  if (source.resetBreaker === true) {
    guard.openUntil = 0
    guard.failures = 0
  }
  saveState(true)
  sendJson(response, 200, { ok: true, apiKeyChanged, ...statePayload() })
}

async function handleModels(request, response) {
  const refresh = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('refresh') === '1'
  if (store.settings.upstreamMode === 'dsh') {
    const catalog = await currentDshCatalog(refresh)
    sendJson(response, 200, {
      models: catalog.models.map((item) => item.id),
      error: catalog.models.length === 0 ? (catalog.error ?? 'DSH 没有可用模型') : null,
    })
    return
  }
  const ids = await cachedModelIds(refresh)
  sendJson(response, 200, { models: ids, error: ids.length === 0 ? '未能从上游取到模型列表（检查上游地址与 Key）' : null })
}

async function handleTest(response) {
  const startedAt = Date.now()
  if (store.settings.upstreamMode === 'dsh') {
    const catalog = await currentDshCatalog(true)
    const ids = catalog.models.map((item) => item.id)
    sendJson(response, 200, {
      ok: catalog.models.length > 0,
      mode: 'dsh',
      ready: llmService !== null,
      latencyMs: Date.now() - startedAt,
      models: ids,
      providers: catalog.providers,
      hasKey: false,
      message:
        catalog.models.length > 0
          ? `DSH 就绪，共 ${catalog.providers.length} 个提供方、${ids.length} 个模型`
          : `DSH 没有可用模型${catalog.error === null ? '' : `：${catalog.error}`}`,
    })
    return
  }
  const ids = await cachedModelIds(true)
  sendJson(response, 200, {
    ok: ids.length > 0,
    latencyMs: Date.now() - startedAt,
    models: ids,
    hasKey: hasApiKey(),
    message: ids.length > 0 ? `连接成功，上游返回 ${ids.length} 个模型` : '连接失败：检查上游地址、Key 与网络',
  })
}

async function handleTokens(request, response) {
  let body
  try {
    body = await readJsonBody(request)
  } catch {
    return sendJson(response, 400, { error: '请求体不是合法 JSON' })
  }
  const label = typeof body?.label === 'string' && body.label.trim() !== '' ? body.label.trim() : '新令牌'
  const plaintext = `relay_${randomBytes(16).toString('hex')}`
  const record = newTokenRecord(label, plaintext)
  store.tokens.push(record)
  saveState(true)
  sendJson(response, 200, { ok: true, token: plaintext, record: publicToken(record) })
}

async function handleRevoke(request, response) {
  let body
  try {
    body = await readJsonBody(request)
  } catch {
    return sendJson(response, 400, { error: '请求体不是合法 JSON' })
  }
  const id = typeof body?.id === 'string' ? body.id : ''
  const token = store.tokens.find((item) => item.id === id)
  if (token === undefined) return sendJson(response, 404, { error: '令牌不存在' })
  token.revoked = true
  saveState(true)
  sendJson(response, 200, { ok: true, tokens: store.tokens.map(publicToken) })
}

async function handleUsageReset(request, response) {
  let body = {}
  try {
    body = await readJsonBody(request)
  } catch {
    body = {}
  }
  const scope = typeof body?.scope === 'string' ? body.scope : 'total'
  if (scope === 'total' || scope === 'all') {
    store.total = { requests: 0, tokens: 0, since: Date.now() }
    for (const token of store.tokens) token.total = { requests: 0, tokens: 0 }
  }
  if (scope === 'daily' || scope === 'all') {
    store.daily = { date: today(), requests: 0, tokens: 0 }
    for (const token of store.tokens) token.usage = { date: today(), requests: 0, tokens: 0 }
  }
  guard.openUntil = 0
  guard.failures = 0
  saveState(true)
  sendJson(response, 200, { ok: true, ...statePayload() })
}

// ---------------------------------------------------------------------------
// 中间件
// ---------------------------------------------------------------------------

function requireLocal(request, response) {
  if (!isLoopback(request)) {
    apiError(response, 403, 'dsh-ai-relay: 仅接受本机回环请求')
    return false
  }
  return true
}

function requireLocalPost(request, response) {
  if (!requireLocal(request, response)) return false
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST' }).end()
    return false
  }
  if (!isSameOrigin(request)) {
    apiError(response, 403, 'dsh-ai-relay: 来源不可信')
    return false
  }
  return true
}

export function apply(ctx, config = {}) {
  loadState(config)

  ctx.inject(['llm'], (host) => {
    llmService = host.llm
    host.effect(() => () => {
      llmService = null
      dshCatalog.at = 0
      dshCatalog.providers = []
      dshCatalog.models = []
    })
    console.log('[ai-relay] 已接入 DSH 模型服务（可直接转发 DSH 自己的端点）')
  })

  ctx.inject(['webServer'], (host) => {
    host.effect(() => {
      const disposers = []
      let forwardDisposers = []

      const mountForwardRoutes = () => {
        for (const dispose of forwardDisposers) dispose()
        forwardDisposers = []
        const prefix = store.settings.routePrefix
        for (const endpoint of ENDPOINTS) {
          forwardDisposers.push(
            host.webServer.register({
              kind: 'exact',
              path: `${prefix}${endpoint.suffix}`,
              async handler(request, response) {
                if (!requireLocal(request, response)) return
                if (endpoint.upstream === '/v1/models') {
                  if (request.method !== 'GET') {
                    response.writeHead(405, { allow: 'GET' }).end()
                    return
                  }
                  return handleModelsRequest(request, response)
                }
                if (request.method !== 'POST') {
                  response.writeHead(405, { allow: 'POST' }).end()
                  return
                }
                await handleForward(request, response, endpoint.upstream)
              },
            }),
          )
        }
        console.log(`[ai-relay] 兼容端点：${ENDPOINTS.map((item) => `${prefix}${item.suffix}`).join(', ')}`)
      }

      mountForwardRoutes()
      remountForward = mountForwardRoutes

      disposers.push(
        host.webServer.register({
          kind: 'exact',
          path: HEALTH_PATH,
          handler(request, response) {
            if (!requireLocal(request, response)) return
            sendJson(response, 200, {
              ok: store.settings.upstreamMode === 'dsh' ? llmService !== null : store.settings.upstreamBaseUrl !== '',
              mode: store.settings.upstreamMode,
              upstream: store.settings.upstreamMode === 'dsh' ? 'dsh:internal' : store.settings.upstreamBaseUrl,
              model: store.settings.upstreamMode === 'dsh' ? store.settings.dshModel : store.settings.model,
              dshReady: llmService !== null,
              dshProviders: dshCatalog.providers.map((item) => item.id),
              endpoints: ENDPOINTS.map((item) => `${store.settings.routePrefix}${item.suffix}`),
              hasKey: hasApiKey(),
              tokens: store.tokens.filter((token) => token.revoked !== true).length,
              daily: store.daily,
              total: store.total,
              breakerOpen: guard.openUntil > Date.now(),
              inflight: guard.inflight,
            })
          },
        }),
      )

      disposers.push(
        host.webServer.register({
          kind: 'exact',
          path: STATE_PATH,
          handler(request, response) {
            if (!requireLocal(request, response)) return
            handleState(response)
          },
        }),
      )

      disposers.push(
        host.webServer.register({
          kind: 'exact',
          path: SETTINGS_PATH,
          handler: async (request, response) => {
            if (!requireLocalPost(request, response)) return
            await handleSettings(request, response)
          },
        }),
      )

      disposers.push(
        host.webServer.register({
          kind: 'exact',
          path: MODELS_PATH,
          handler: async (request, response) => {
            if (!requireLocal(request, response)) return
            await handleModels(request, response)
          },
        }),
      )

      disposers.push(
        host.webServer.register({
          kind: 'exact',
          path: DSH_MODELS_PATH,
          handler: async (request, response) => {
            if (!requireLocal(request, response)) return
            await handleDshModels(request, response)
          },
        }),
      )

      disposers.push(
        host.webServer.register({
          kind: 'exact',
          path: TEST_PATH,
          handler: async (request, response) => {
            if (!requireLocalPost(request, response)) return
            await handleTest(response)
          },
        }),
      )

      disposers.push(
        host.webServer.register({
          kind: 'exact',
          path: TOKENS_PATH,
          handler: async (request, response) => {
            if (!requireLocalPost(request, response)) return
            await handleTokens(request, response)
          },
        }),
      )

      disposers.push(
        host.webServer.register({
          kind: 'exact',
          path: TOKEN_REVOKE_PATH,
          handler: async (request, response) => {
            if (!requireLocalPost(request, response)) return
            await handleRevoke(request, response)
          },
        }),
      )

      disposers.push(
        host.webServer.register({
          kind: 'exact',
          path: USAGE_RESET_PATH,
          handler: async (request, response) => {
            if (!requireLocalPost(request, response)) return
            await handleUsageReset(request, response)
          },
        }),
      )

      console.log(
        `[ai-relay] mounted (${SETTINGS_NS}): admin API + upstream=${store.settings.upstreamBaseUrl || 'unset'}`,
      )
      return () => {
        remountForward = null
        for (const dispose of forwardDisposers) dispose()
        for (const dispose of disposers) dispose()
      }
    }, 'dsh-ai-relay: openai-compatible routes')
  })
}
