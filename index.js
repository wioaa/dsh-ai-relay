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
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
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
const DIAGNOSTICS_PATH = `${API}/diagnostics`
const ERROR_REPORT_PATH = `${API}/error-report`
const RESTART_PATH = `${API}/restart`

/** 版本号以 package.json 为准，避免常量与发布版本漂移。 */
const VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : 'unknown'
  } catch {
    return 'unknown'
  }
})()

/** 错误报告目录：只写本机，报告里不含任何 Key / 令牌明文。 */
const LOG_DIR = join(homedir(), '.dsh', 'ai-relay-logs')
const MAX_REPORT_FILES = 30

const DEFAULTS = {
  upstreamMode: 'custom',
  upstreamBaseUrl: 'https://api.deepseek.com',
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
  apiKeyFile: '',
}

const STORE_FILE = join(homedir(), '.dsh', 'ai-relay.json')
const KEY_FILE = join(homedir(), '.dsh', 'ai-relay.key')
const SETTINGS_NS = 'dsh-ai-relay'
const RECENT_LIMIT = 30
/** 旧版 bundle 内置的公开默认令牌：启动时视同不存在，并移除对应的历史令牌记录。 */
const LEGACY_DEFAULT_TOKEN = 'local-relay-token'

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

function sendJson(response, status, value, extraHeaders = {}) {
  const payload = JSON.stringify(value)
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  })
  response.end(payload)
}

function apiError(response, status, message, type = 'relay_error') {
  sendJson(response, status, { error: { message, type } }, { 'x-ai-relay-reason': type })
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

/** 固定端口服务（可选）：让外部程序用不变的本机地址访问，不跟 DSH 端口的随机变化走。 */
const fixedServer = {
  server: null,
  port: 0,
  error: null,
}

/** DSH 自身的模型服务（ctx.llm）；「直接调用 DSH 端点」模式用它，不碰任何 Key。 */
let llmService = null

/** DSH 模型目录缓存（provider/model 列表只在面板与 /v1/models 里用）。 */
const dshCatalog = {
  at: 0,
  providers: [],
  models: [],
  error: null,
  errorAt: 0,
  attempts: 0,
  lastRefreshAt: 0,
}

/** 自愈 / 错误报告用的运行时状态，不落盘。 */
const runtime = {
  startedAt: Date.now(),
  lastError: null,
  errors: 0,
  restarts: 0,
  lastRestartAt: 0,
  lastReportPath: null,
  healUntil: 0,
  watchdog: null,
  shuttingDown: false,
  /** safe() 兜底出来的未预期路由异常（只用于自愈触发，不与会处理的上游 5xx 混在一起）。 */
  routeFailures: [],
}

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
    forceModel: merged.forceModel === true,
    opencodeSession: merged.opencodeSession === true,
    routePrefix: normalizePrefix(merged.routePrefix),
    timeoutMs: number(merged.timeoutMs, DEFAULTS.timeoutMs, 1000),
    maxBodyBytes: number(merged.maxBodyBytes, DEFAULTS.maxBodyBytes, 1024),
    rateLimitEnabled: merged.rateLimitEnabled !== false,
    usageLimitEnabled: merged.usageLimitEnabled !== false,
    fixedPort: Math.min(65535, Math.max(0, Math.floor(Number(merged.fixedPort) || 0))),
    pinModel: merged.pinModel === true,
    pinProvider: merged.pinProvider === true,
    lastModel: String(merged.lastModel ?? '').slice(0, 200),
    lastModelMode: String(merged.lastModelMode ?? '').slice(0, 20),
    lastModelAt: Math.max(0, Number(merged.lastModelAt) || 0),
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
    apiKey: String(merged.apiKey ?? '').trim(),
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
        { version: 2, settings: { ...store.settings, apiKey: '' }, tokens: store.tokens, daily: store.daily, total: store.total },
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
  const explicit = {}
  for (const key of Object.keys(config ?? {})) {
    if (key === 'clientToken') continue
    explicit[key] = config[key]
  }
  store.settings = normalizeSettings(config)
  const existed = existsSync(STORE_FILE)
  const existing = readStateFile()
  if (existing !== null) {
    if (existing.settings !== undefined) {
      // 面板保存的设置优先于 DEFAULTS；只有用户自己 profile patch / CLI 真正显式写的键
      // （explicit）才覆盖状态文件。bundle 的 cordis.patch.yml 不写默认键（否则每次启动
      // 都会把面板设置当成显式覆盖压回默认值）。
      store.settings = normalizeSettings({ ...DEFAULTS, ...existing.settings, ...explicit })
    }
    if (Array.isArray(existing.tokens)) store.tokens = existing.tokens
    if (existing.daily !== undefined) store.daily = { date: today(), requests: 0, tokens: 0, ...existing.daily }
    if (existing.total !== undefined) store.total = { requests: 0, tokens: 0, since: Date.now(), ...existing.total }
  }

  // 旧版内置的 'local-relay-token' 是公开字面量：升级后一律移除对应记录，不再接受它。
  const legacyHash = hashToken(LEGACY_DEFAULT_TOKEN)
  const kept = store.tokens.filter((token) => token?.hash !== legacyHash)
  let stateChanged = kept.length !== store.tokens.length
  if (stateChanged) {
    store.tokens = kept
    console.warn('[ai-relay] 已移除旧版公开默认令牌 local-relay-token；请到设置页「访问令牌」里新建随机令牌')
  }

  // clientToken 只在首次启动（还没有状态文件）时作为迁移来源；公开占位符不算配置。
  const rawLegacy = String(config?.clientToken ?? '').trim()
  const legacyToken = rawLegacy === LEGACY_DEFAULT_TOKEN ? '' : rawLegacy
  if (store.tokens.length === 0 && !existed && legacyToken !== '') {
    store.tokens = [newTokenRecord(DEFAULT_TOKEN_LABEL, legacyToken)]
    stateChanged = true
  }
  // 不再自动生成无人知晓、也无法在面板查看的随机默认令牌：首次使用请在面板新建令牌。
  if (stateChanged) saveState(true)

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
  return (store.settings.apiKey ?? '').trim()
}

function hasApiKey() {
  return resolveApiKey() !== ''
}

// ---------------------------------------------------------------------------
// 限流 / 限额 / 熔断
// ---------------------------------------------------------------------------

const tokenBuckets = new Map()
const globalBucket = { stamps: [] }

function slidePrune(bucket, now) {
  for (let index = bucket.stamps.length - 1; index >= 0; index -= 1) {
    if (now - bucket.stamps[index] >= 1000) bucket.stamps.splice(index, 1)
  }
}

function slideAllows(bucket, limit, now) {
  slidePrune(bucket, now)
  return limit <= 0 || bucket.stamps.length < limit
}

function enforceQps(token) {
  if (!store.settings.rateLimitEnabled) return null
  const now = Date.now()
  const { qpsGlobal, qps } = store.settings
  const bucket = tokenBuckets.get(token.id) ?? { stamps: [] }
  // 先只检查、全部通过后再记账：被拒绝的请求不能消耗另一维度的配额。
  if (qpsGlobal > 0 && !slideAllows(globalBucket, qpsGlobal, now)) {
    return `全局请求过于频繁：上限 ${qpsGlobal} 次/秒`
  }
  if (qps > 0 && !slideAllows(bucket, qps, now)) {
    return `请求过于频繁：上限 ${qps} 次/秒`
  }
  if (qpsGlobal > 0) globalBucket.stamps.push(now)
  if (qps > 0) {
    tokenBuckets.set(token.id, bucket)
    bucket.stamps.push(now)
  }
  return null
}

function limitMessage(label, used, limit, unit = '') {
  return `${label}已达上限（${limit}${unit}），已用 ${used}`
}

function enforceQuota(token) {
  if (!store.settings.usageLimitEnabled) return null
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
  if (!store.settings.rateLimitEnabled) return null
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

/** 记住上一次真正跑成功的模型，面板里可一键「固定」成常用设置。 */
function noteLastModel(label, mode) {
  const value = String(label ?? '').slice(0, 200)
  if (value === '') return
  store.settings.lastModel = value
  store.settings.lastModelMode = mode === 'dsh' ? 'dsh' : 'custom'
  store.settings.lastModelAt = Date.now()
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

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

/**
 * OpenCode Go 的 chat 端点要求 `x-opencode-session`（官方文档「Where can I use it」：客户端应带稳定会话 ID），
 * 缺了会回 400 MissingSessionID。这里按会话首个 user 消息派生稳定 ID，格式 `ses_<12hex><14base62>`。
 */
function opencodeSessionId(raw) {
  let seed = ''
  try {
    const parsed = JSON.parse(raw.toString('utf8'))
    const messages = Array.isArray(parsed?.messages) ? parsed.messages : []
    const first = messages.find((item) => item?.role === 'user')
    seed = first === undefined ? '' : JSON.stringify([first.role, first.content])
  } catch {
    seed = ''
  }
  if (seed === '') seed = 'dsh-ai-relay'
  const digest = createHash('sha256').update(seed).digest()
  const hex = digest.toString('hex').slice(0, 12)
  let tail = ''
  for (let index = 0; index < 14; index += 1) tail += BASE62[digest[index + 6] % 62]
  return `ses_${hex}${tail}`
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

async function refreshDshCatalogOnce() {
  if (llmService === null) {
    return {
      providers: [],
      models: [],
      error: 'DSH 模型服务尚未就绪（DSH 还在启动或未加载 llm 服务）；稍后点「刷新 DSH 模型」，或确认 设置 → 模型 里已配置提供方。',
    }
  }
  let providers
  try {
    providers = llmService.listProviders()
  } catch (error) {
    return { providers: [], models: [], error: `listProviders 失败：${error?.message ?? error}` }
  }
  if (!Array.isArray(providers) || providers.length === 0) {
    return {
      providers: [],
      models: [],
      error: 'DSH 当前没有任何模型提供方；请先在 设置 → 模型 里配置一个提供方与模型。',
    }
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
    error: failures.length > 0 ? `部分提供方取模型失败：${failures.join('; ')}` : null,
  }
}

/**
 * 拉取 DSH 模型目录。首次失败会短暂退避重试（总计 attempts 次），
 * 全失败时把错误与时间记进 dshCatalog，供面板与 /diagnostics 显示。
 */
async function refreshDshCatalog({ attempts = 2, backoffMs = 300 } = {}) {
  let result = await refreshDshCatalogOnce()
  let tried = 1
  while (result.error !== null && tried < attempts) {
    await new Promise((resolve) => setTimeout(resolve, backoffMs * tried))
    result = await refreshDshCatalogOnce()
    tried += 1
  }
  dshCatalog.attempts = tried
  if (result.error !== null) dshCatalog.errorAt = Date.now()
  return result
}

async function currentDshCatalog(refresh) {
  if (!refresh && Date.now() - dshCatalog.at < 30_000 && dshCatalog.models.length > 0) return dshCatalog
  Object.assign(dshCatalog, await refreshDshCatalog(), { at: Date.now(), lastRefreshAt: Date.now() })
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
  if (response.writableEnded || response.destroyed) return
  try {
    response.write(`data: ${JSON.stringify(payload)}\n\n`)
  } catch {
    // 客户端已断开
  }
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
  const wanted = typeof body.model === 'string' ? body.model.trim() : ''
  const requestedId = wanted.includes('/') ? wanted.slice(wanted.indexOf('/') + 1) : wanted

  // 固定模型：面板里选定的 provider/model 直接当准，不再依赖目录刷新（上游清单改动也不影响）。
  const pinnedPair =
    settings.pinModel && settings.dshProvider !== '' && settings.dshModel !== ''
      ? { provider: settings.dshProvider, id: settings.dshModel, name: settings.dshModel }
      : null
  // 固定提供方：所有请求只走面板选定的那一个池，绝不因调用方的模型名漂到别的池
  //（订阅池与按余额计费的池混用，费用/可用性会不可预测）。
  const pinnedProvider = settings.pinProvider && settings.dshProvider !== '' ? settings.dshProvider : ''
  const pinned = pinnedPair !== null || pinnedProvider !== ''
  const catalog = pinned ? dshCatalog : await currentDshCatalog(false)
  if (catalog.models.length === 0 && !pinned) {
    pushRecent({ at: Date.now(), path, status: 503, ms: 0, token: token.label, outcome: 'DSH 无可用模型' })
    return apiError(
      response,
      503,
      `dsh-ai-relay: DSH 没有可用模型${catalog.error === null ? '' : `（${catalog.error}）`}`,
      'no_model',
    )
  }

  let entry = pinnedPair
  if (entry === null && pinnedProvider !== '') {
    const id =
      settings.dshModel !== ''
        ? settings.dshModel
        : requestedId !== ''
          ? requestedId
          : (catalog.models.find((item) => item.provider === pinnedProvider)?.id ?? '')
    if (id === '') {
      pushRecent({ at: Date.now(), path, status: 400, ms: 0, token: token.label, outcome: `固定提供方 ${pinnedProvider} 无模型` })
      return apiError(
        response,
        400,
        `dsh-ai-relay: 已固定提供方 ${pinnedProvider}，但没有可用的模型名：请在面板里选一个模型，或让调用方传 model`,
        'model_not_found',
      )
    }
    entry = { provider: pinnedProvider, id, name: id }
  }
  // forceModel：模型选择完全由本面板决定，调用方给的 model 只当占位名（原样回显）。
  if (entry === null && settings.forceModel) {
    if (settings.dshProvider !== '' && settings.dshModel !== '') {
      entry = catalog.models.find((item) => item.provider === settings.dshProvider && item.id === settings.dshModel) ?? null
    }
    if (entry === null && settings.dshProvider !== '') {
      entry = catalog.models.find((item) => item.provider === settings.dshProvider) ?? null
    }
    if (entry === null && settings.dshModel !== '') {
      entry = catalog.models.find((item) => item.id === settings.dshModel) ?? null
    }
  }
  if (entry === null && wanted !== '') {
    entry =
      catalog.models.find((item) => item.id === wanted) ??
      catalog.models.find((item) => `${item.provider}/${item.id}` === wanted) ??
      null
    if (entry === null && !settings.forceModel) {
      pushRecent({ at: Date.now(), path, status: 400, ms: 0, token: token.label, outcome: `模型不存在：${wanted}` })
      return apiError(response, 400, `dsh-ai-relay: DSH 里没有模型 ${wanted}`, 'model_not_found')
    }
  }
  if (entry === null && settings.dshProvider !== '' && settings.dshModel !== '') {
    entry = catalog.models.find((item) => item.provider === settings.dshProvider && item.id === settings.dshModel) ?? null
  }
  if (entry === null && settings.dshProvider !== '') {
    entry = catalog.models.find((item) => item.provider === settings.dshProvider) ?? null
  }
  if (entry === null) entry = catalog.models[0]

  // 用户有两条池：opencode2dsh（免费匿名通道）与 opencode-go（付费订阅）。
  // 不做「同 id 自动改池」，避免把付费订阅的请求悄悄挪到免费池；
  // 只有在调用方没写 provider/model、且面板已选提供方时，才按面板选择走。
  if (!settings.forceModel && !wanted.includes('/') && settings.dshProvider !== '' && entry !== null && entry.provider !== settings.dshProvider) {
    const preferred = catalog.models.find((item) => item.provider === settings.dshProvider && item.id === entry.id)
    if (preferred !== undefined) entry = preferred
  }

  const request = toDshRequest(body)
  if (request.messages.length === 0) {
    return apiError(response, 400, 'dsh-ai-relay: messages 不能为空', 'invalid_request')
  }

  const options = {
    provider: entry.provider,
    model: entry.id,
    messages: request.messages,
  }
  // 同一对话派生稳定会话标识：DSH 的 opencode-go 适配器据此补发 x-opencode-session
  //（没有它就回 MissingSessionID），其它适配器拿它做 prompt cache 亲和。
  options.sessionId = opencodeSessionId(raw)
  if (request.system !== undefined) options.system = request.system
  if (typeof body.temperature === 'number') options.temperature = body.temperature
  if (typeof body.max_tokens === 'number') options.maxTokens = body.max_tokens
  if (typeof body.stop === 'string') options.stop = [body.stop]
  else if (Array.isArray(body.stop) && body.stop.length > 0) options.stop = body.stop.map(String)

  const controller = new AbortController()
  let timedOut = false
  let clientGone = false
  const armIdleTimer = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('dsh upstream idle timeout'))
    }, settings.timeoutMs)
  }
  let timer = null
  armIdleTimer()
  options.signal = controller.signal

  // 客户端断开时立刻中止上游生成（与自定义转发路径一致），避免继续消耗令牌并占着并发槽。
  const cancelIfGone = () => {
    if (response.writableEnded) return
    clientGone = true
    controller.abort(new Error('client disconnected'))
  }
  if (response.destroyed && !response.writableEnded) cancelIfGone()
  else response.on('close', cancelIfGone)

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
      if (clientGone) throw new Error('client disconnected')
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
      if (clientGone) break
      armIdleTimer()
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

  if (clientGone || (response.destroyed && !response.writableEnded)) {
    // 客户端主动取消：不算上游失败（不熔断、不记错误报告），也不记调用次数/用量。
    pushRecent({ at: Date.now(), path, status: 499, ms: Date.now() - startedAt, token: token.label, outcome: '客户端断开，已取消上游生成' })
    if (!response.writableEnded && !response.destroyed) {
      try {
        response.end()
      } catch {
        // 连接已断开
      }
    }
    return
  }
  if (timedOut) failure = { code: 'timeout', message: failure?.message ?? 'DSH 上游空闲超时' }

  const usedTokens = usagePayload === null ? 0 : usagePayload.total_tokens
  const ms = Date.now() - startedAt

  if (failure !== null) {
    const isTimeout = failure.code === 'timeout'
    const isDshAborted = failure.code === 'aborted'
    // 本地空闲超时与 DSH 自身的 aborted 不算「上游连续失败」，避免误熔断。
    if (!isTimeout && !isDshAborted) noteUpstreamResult(false)
    recordUsage(token, usedTokens)
    const status = isTimeout ? 504 : isDshAborted ? 499 : 502
    if (!isDshAborted) {
      recordError(isTimeout ? 'upstream:dsh:timeout' : 'upstream:dsh', new Error(`DSH 模型调用失败：${failure.code} ${failure.message}`))
    }
    pushRecent({
      at: Date.now(),
      path,
      status,
      ms,
      token: token.label,
      outcome: isTimeout ? 'DSH 上游空闲超时' : `DSH ${failure.code}`,
    })
    const message = String(failure.message ?? '')
    const compatHint = isTimeout
      ? ''
      : /MissingSessionID|x-opencode-session/i.test(message)
        ? '。该提供方要求稳定的会话头：本插件已把派生的 sessionId 随请求交给 DSH，若仍报此错，说明当前 DSH 版本的该适配器不发送 x-opencode-session——改用「上游连接 → 自定义转发」直连该端点'
        : /isn't included|not included in OpenCode Go|model_not_found/i.test(message)
          ? '。该模型不在当前订阅的计划里：在面板里换一个计划内的模型 id（见上游 /v1/models 清单）'
          : ''
    const fullMessage = `dsh-ai-relay: DSH 模型调用失败：${failure.code} ${failure.message}${compatHint}`
    if (!headersSent) {
      return apiError(
        response,
        status === 499 ? 502 : status,
        fullMessage,
        isTimeout ? 'upstream_timeout' : 'upstream_error',
      )
    }
    // 已发 SSE 头：用独立的 error 事件显式报错，不再伪造 finish_reason 'stop' 让客户端误判成功。
    const frame = JSON.stringify({
      error: {
        type: isTimeout ? 'upstream_timeout' : 'upstream_error',
        code: failure.code,
        message: fullMessage,
      },
    })
    try {
      if (!response.writableEnded && !response.destroyed) {
        response.end(`event: error\ndata: ${frame}\n\ndata: [DONE]\n\n`)
      }
    } catch {
      // 连接已断开
    }
    return
  }

  noteUpstreamResult(true)
  noteLastModel(`${entry.provider}/${entry.id}`, 'dsh')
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
    if (!response.writableEnded && !response.destroyed) {
      try {
        response.end('data: [DONE]\n\n')
      } catch {
        // 连接已断开
      }
    }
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
    errorAt: catalog.errorAt,
    attempts: catalog.attempts,
    retryable: true,
    dshReady: llmService !== null,
    reportPath: runtime.lastReportPath,
    active: { provider: store.settings.dshProvider, model: store.settings.dshModel, force: store.settings.forceModel },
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
  if (settings.rateLimitEnabled && settings.maxConcurrent > 0 && guard.inflight >= settings.maxConcurrent) {
    pushRecent({ at: Date.now(), path, status: 429, ms: 0, token: token.label, outcome: '并发超限' })
    return apiError(response, 429, `dsh-ai-relay: 并发请求已达上限（${settings.maxConcurrent}）`, 'concurrency_limit')
  }

  // 先占坑再进入耗时流程，避免并发检查与自增之间的竞态。
  guard.inflight += 1
  try {
    if (settings.upstreamMode === 'dsh') {
      if (!path.endsWith('/chat/completions')) {
        return apiError(
          response,
          501,
          `dsh-ai-relay: DSH 模式只支持 /chat/completions；${path} 请切到「自定义中转器」后使用`,
          'not_supported_in_dsh_mode',
        )
      }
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
  let timer = setTimeout(() => controller.abort(new Error('upstream timeout')), settings.timeoutMs)
  const bumpIdle = () => {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(new Error('upstream idle timeout')), settings.timeoutMs)
  }

  const upstreamHeaders = {
    authorization: `Bearer ${apiKey}`,
    'content-type': request.headers['content-type'] ?? 'application/json',
    accept: request.headers.accept ?? 'application/json',
    'user-agent': 'dsh-ai-relay/0.2',
  }
  if (settings.opencodeSession) upstreamHeaders['x-opencode-session'] = opencodeSessionId(raw)

  let upstreamResponse
  try {
    upstreamResponse = await fetch(upstreamUrl(settings.upstreamBaseUrl, path), {
      method: 'POST',
      headers: upstreamHeaders,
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
  noteUpstreamResult(!(upstreamResponse.status >= 500 || upstreamResponse.status === 429))

  if (upstreamResponse.body === null) {
    response.end()
    recordUsage(token, 0)
    pushRecent({ at: Date.now(), path, status: upstreamResponse.status, ms: Date.now() - startedAt, token: token.label, outcome: '空响应' })
    return
  }

  if (!response.writableEnded) {
    response.on('close', () => {
      if (!response.writableEnded) controller.abort()
    })
  }

  let usedTokens = 0
  const chunks = []
  let sseBuffer = ''
  let sseUsage = null
  let streamFailure = null
  try {
    for await (const chunk of upstreamResponse.body) {
      if (response.writableEnded) break
      bumpIdle()
      if (isSse) {
        response.write(chunk)
        sseBuffer += chunk.toString('utf8')
        let newline = sseBuffer.indexOf('\n')
        while (newline !== -1) {
          const line = sseBuffer.slice(0, newline).trim()
          sseBuffer = sseBuffer.slice(newline + 1)
          newline = sseBuffer.indexOf('\n')
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (payload === '' || payload === '[DONE]') continue
          try {
            const frame = JSON.parse(payload)
            if (frame && typeof frame.usage === 'object' && frame.usage !== null) sseUsage = frame.usage
          } catch {
            // 非 JSON 帧忽略
          }
        }
      } else {
        chunks.push(chunk)
      }
    }
  } catch (error) {
    streamFailure = error?.message ?? String(error)
    console.warn(`[ai-relay] ${path} stream aborted after ${Date.now() - startedAt}ms: ${streamFailure}`)
  } finally {
    clearTimeout(timer)
    if (isSse) {
      if (streamFailure !== null && !response.writableEnded) {
        const frame = JSON.stringify({ error: { message: `dsh-ai-relay: 上游流中断：${streamFailure}`, type: 'relay_upstream_error' } })
        try {
          response.write(`event: error\ndata: ${frame}\n\ndata: [DONE]\n\n`)
        } catch {
          // 客户端已断开
        }
      }
      if (!response.writableEnded) response.end()
      if (sseUsage !== null) usedTokens = Number(sseUsage.total_tokens ?? 0) || Number(sseUsage.prompt_tokens ?? 0) + Number(sseUsage.completion_tokens ?? 0)
    } else {
      const body = Buffer.concat(chunks)
      if (!response.writableEnded) {
        response.write(body)
        response.end()
      }
      try {
        usedTokens = estimateTokens(JSON.parse(body.toString('utf8')))
      } catch {
        usedTokens = 0
      }
    }
    noteLastModel(settings.model === '' ? '(调用方指定)' : settings.model, 'custom')
    recordUsage(token, usedTokens)
    pushRecent({
      at: Date.now(),
      path,
      status: upstreamResponse.status,
      ms: Date.now() - startedAt,
      token: token.label,
      outcome: `${isSse ? 'stream' : 'json'} ${usedTokens} tok${streamFailure === null ? '' : ' 中断'}`,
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

function statePayload(request) {
  const settings = store.settings
  return {
    settings: {
      upstreamMode: settings.upstreamMode,
      upstreamBaseUrl: settings.upstreamBaseUrl,
      model: settings.model,
      dshProvider: settings.dshProvider,
      dshModel: settings.dshModel,
      forceModel: settings.forceModel,
      opencodeSession: settings.opencodeSession,
      routePrefix: settings.routePrefix,
      timeoutMs: settings.timeoutMs,
      rateLimitEnabled: settings.rateLimitEnabled,
      usageLimitEnabled: settings.usageLimitEnabled,
      fixedPort: settings.fixedPort,
      pinModel: settings.pinModel,
      pinProvider: settings.pinProvider,
      lastModel: settings.lastModel,
      lastModelMode: settings.lastModelMode,
      lastModelAt: settings.lastModelAt,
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
      errorAt: dshCatalog.errorAt,
      attempts: dshCatalog.attempts,
      lastRefreshAt: dshCatalog.lastRefreshAt,
    },
    runtime: {
      version: VERSION,
      errors: runtime.errors,
      lastError: runtime.lastError,
      restarts: runtime.restarts,
      lastReportPath: runtime.lastReportPath,
      reportDir: LOG_DIR,
      fixedPort: fixedServer.port,
      fixedPortActive: fixedServer.server !== null,
      fixedPortError: fixedServer.error,
    },
    tokens: store.tokens.map(publicToken),
    daily: store.daily,
    total: store.total,
    breaker: { open: guard.openUntil > Date.now(), failures: guard.failures, openUntil: guard.openUntil },
    inflight: guard.inflight,
    recent: guard.recent,
    stateFile: STORE_FILE,
    origin: webOrigin(request),
  }
}

/** DSH 自己的 Web 地址；优先环境变量，其次用请求里的 Host 头（都是回环地址）。 */
function webOrigin(request) {
  try {
    const raw = process.env.DSH_WEB_URL
    if (raw) {
      const url = new URL(raw)
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin
    }
  } catch {
    // 环境变量缺失或格式不对
  }
  try {
    const host = String(request?.headers?.host ?? '')
    if (/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) return `http://${host}`
  } catch {
    // 请求对象不可用
  }
  return ''
}

function handleState(request, response) {
  sendJson(response, 200, statePayload(request))
}

/** 健康检查（DSH 路由与固定端口共用同一份实现）。 */
function handleHealth(request, response) {
  sendJson(response, 200, {
    ok: store.settings.upstreamMode === 'dsh' ? llmService !== null : store.settings.upstreamBaseUrl !== '',
    version: VERSION,
    mode: store.settings.upstreamMode,
    upstream: store.settings.upstreamMode === 'dsh' ? 'dsh:internal' : store.settings.upstreamBaseUrl,
    model: store.settings.upstreamMode === 'dsh' ? store.settings.dshModel : store.settings.model,
    dshReady: llmService !== null,
    dshProviders: dshCatalog.providers.map((item) => item.id),
    dshCatalogError: dshCatalog.error,
    origin: webOrigin(request),
    endpoints: ENDPOINTS.map((item) => `${store.settings.routePrefix}${item.suffix}`),
    fixedPort: fixedServer.port,
    fixedPortActive: fixedServer.server !== null,
    fixedPortError: fixedServer.error,
    pinnedProvider: store.settings.pinProvider ? store.settings.dshProvider : '',
    hasKey: hasApiKey(),
    tokens: store.tokens.filter((token) => token.revoked !== true).length,
    daily: store.daily,
    total: store.total,
    breakerOpen: guard.openUntil > Date.now(),
    inflight: guard.inflight,
    errors: runtime.errors,
    lastError: runtime.lastError,
    restarts: runtime.restarts,
    lastReportPath: runtime.lastReportPath,
  })
}

// ---------------------------------------------------------------------------
// 固定端口（可选）：外部程序用不变的本机地址访问，不跟 DSH 随机端口漂移
// ---------------------------------------------------------------------------

/**
 * 按路径找一个处理函数；转发端点的前缀是动态的（面板可改），所以每次请求现算。
 * 与 DSH 路由注册的是同一批函数，行为完全一致。
 */
function fixedRouteFor(pathname) {
  const prefix = store.settings.routePrefix
  for (const endpoint of ENDPOINTS) {
    if (pathname === `${prefix}${endpoint.suffix}`) {
      return (request, response) => handleForwardEndpoint(request, response, endpoint.upstream)
    }
  }
  switch (pathname) {
    case HEALTH_PATH:
      return (request, response) => handleHealth(request, response)
    case STATE_PATH:
      return (request, response) => handleState(request, response)
    case SETTINGS_PATH:
      return (request, response) => handleSettings(request, response)
    case MODELS_PATH:
      return (request, response) => handleModels(request, response)
    case DSH_MODELS_PATH:
      return (request, response) => handleDshModels(request, response)
    case TEST_PATH:
      return (request, response) => handleTest(request, response)
    case TOKENS_PATH:
      return (request, response) => handleTokens(request, response)
    case TOKEN_REVOKE_PATH:
      return (request, response) => handleRevoke(request, response)
    case USAGE_RESET_PATH:
      return (request, response) => handleUsageReset(request, response)
    case DIAGNOSTICS_PATH:
      return (request, response) => sendJson(response, 200, diagnosticsPayload(request))
    case ERROR_REPORT_PATH:
      return (request, response) => handleErrorReport(request, response)
    case RESTART_PATH:
      return (request, response) => handleRestart(request, response)
    default:
      return null
  }
}

async function fixedDispatch(request, response) {
  let pathname = '/'
  try {
    pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
  } catch {
    pathname = request.url ?? '/'
  }
  const route = fixedRouteFor(pathname)
  if (route === null) {
    sendJson(response, 404, { error: `未知路径：${pathname}` })
    return
  }
  // 管理类写入与面板走同一道关：POST 且路径在 /dsh-ai-relay 下 → 方法 + 同源校验。
  if (request.method === 'POST' && pathname.startsWith(`${API}/`)) {
    if (!requireLocalPost(request, response)) return
  } else if (!requireLocal(request, response)) {
    return
  }
  try {
    await route(request, response)
  } catch (error) {
    if (!response.writableEnded) {
      sendJson(response, 500, { error: `dsh-ai-relay: ${error?.message ?? String(error)}` })
    }
  }
}

let fixedServerQueue = Promise.resolve()

/** 串行执行固定端口的起停，避免「启动中途又被改成另一个端口/关闭」互相覆盖。 */
function queueFixedServer(task) {
  const next = fixedServerQueue.then(task, task)
  fixedServerQueue = next.catch(() => {})
  return next
}

function stopFixedServer() {
  const server = fixedServer.server
  fixedServer.server = null
  fixedServer.error = null
  fixedServer.port = 0
  if (server === null) return Promise.resolve()
  return new Promise((resolve) => {
    try {
      server.close(() => resolve())
    } catch {
      resolve()
    }
  })
}

/** 按当前设置起停固定端口服务；端口被占用时只记错误，不影响 DSH 路由。 */
function refreshFixedServer() {
  return queueFixedServer(async () => {
    if (runtime.shuttingDown) {
      await stopFixedServer()
      return
    }
    const desired = Math.min(65535, Math.max(0, Math.floor(Number(store.settings.fixedPort) || 0)))
    if (desired === 0) {
      await stopFixedServer()
      return
    }
    if (fixedServer.server !== null && fixedServer.port === desired) return
    await stopFixedServer()
    const server = createServer((request, response) => {
      void fixedDispatch(request, response)
    })
    await new Promise((resolve) => {
      server.once('error', (error) => {
        fixedServer.error = error?.code === 'EADDRINUSE' ? `端口 ${desired} 已被其它程序占用` : String(error?.message ?? error)
        console.warn(`[ai-relay] 固定端口 ${desired} 启动失败：${fixedServer.error}`)
        resolve()
      })
      server.listen(desired, '127.0.0.1', () => {
        fixedServer.server = server
        fixedServer.port = desired
        fixedServer.error = null
        console.log(`[ai-relay] 固定端口已监听 http://127.0.0.1:${desired}`)
        resolve()
      })
    })
  })
}

function handleErrorReport(request, response) {
  const path = writeErrorReport(
    'manual',
    new Error(`面板手动生成：${store.settings.upstreamMode === 'dsh' ? dshCatalog.error ?? 'DSH 目录正常' : '自定义上游'}`),
    { via: 'panel' },
  )
  sendJson(response, path === null ? 500 : 200, {
    ok: path !== null,
    path,
    reportDir: LOG_DIR,
    lastError: runtime.lastError,
    dshCatalogError: dshCatalog.error,
  })
}

function handleRestart(request, response) {
  const restarted = restartRelay('manual', undefined, { clearBreaker: true })
  sendJson(response, 200, {
    ok: true,
    restarted,
    restarts: runtime.restarts,
    dshCatalogError: dshCatalog.error,
    lastReportPath: runtime.lastReportPath,
  })
}

/** 兼容转发端点（/chat/completions 等）：DSH 路由与固定端口共用。 */
async function handleForwardEndpoint(request, response, upstream) {
  if (upstream === '/v1/models') {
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
  await handleForward(request, response, upstream)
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
  if (source.forceModel !== undefined) next.forceModel = source.forceModel === true
  if (source.opencodeSession !== undefined) next.opencodeSession = source.opencodeSession === true
  if (source.rateLimitEnabled !== undefined) next.rateLimitEnabled = source.rateLimitEnabled === true
  if (source.usageLimitEnabled !== undefined) next.usageLimitEnabled = source.usageLimitEnabled === true
  if (source.fixedPort !== undefined) {
    const port = Math.floor(Number(source.fixedPort) || 0)
    if (port < 0 || port > 65535) return sendJson(response, 400, { error: '固定端口必须是 0–65535（0 = 关闭）' })
    next.fixedPort = port
  }
  if (source.pinModel !== undefined) next.pinModel = source.pinModel === true
  if (source.pinProvider !== undefined) next.pinProvider = source.pinProvider === true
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
  if (source.apiKeyFile !== undefined) next.apiKeyFile = String(source.apiKeyFile).trim().slice(0, 500)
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
      writeFileSync(file, '', { encoding: 'utf8', mode: 0o600 })
      try {
        chmodSync(file, 0o600)
      } catch {
        // 已有文件尽量收紧权限，失败不阻塞
      }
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
  // 固定端口或路由前缀变了就把独立监听同步一遍（失败只记录，不影响 DSH 路由）。
  void refreshFixedServer()
  sendJson(response, 200, { ok: true, apiKeyChanged, ...statePayload(request) })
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
  if (scope === 'breaker' || scope === 'all') {
    guard.openUntil = 0
    guard.failures = 0
    guard.recent = []
  }
  saveState(true)
  sendJson(response, 200, { ok: true, ...statePayload(request) })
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

// ---------------------------------------------------------------------------
// 错误报告与自愈（刷新失败提示、自动重启、可导出的诊断报告）
// ---------------------------------------------------------------------------

/** 抹掉可能出现在错误消息 / 堆栈里的敏感串；报告只写本机。 */
function redactText(value) {
  return String(value ?? '')
    .replace(/(sk-[A-Za-z0-9_-]{8,})/g, 'sk-***')
    .replace(/(relay_[A-Za-z0-9]{8,})/g, 'relay_***')
    .replace(/(gho_[A-Za-z0-9]{8,})/g, 'gho_***')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1***')
    .replace(/(apiKey\s*[:=]\s*")[^"]{8,}(")/gi, '$1***$2')
}

function settingsSummary() {
  const settings = store.settings
  return {
    upstreamMode: settings.upstreamMode,
    upstreamBaseUrl: settings.upstreamMode === 'dsh' ? 'dsh:internal' : settings.upstreamBaseUrl,
    model: settings.model,
    dshProvider: settings.dshProvider,
    dshModel: settings.dshModel,
    forceModel: settings.forceModel,
    opencodeSession: settings.opencodeSession,
    routePrefix: settings.routePrefix,
    timeoutMs: settings.timeoutMs,
    maxBodyBytes: settings.maxBodyBytes,
    rateLimitEnabled: settings.rateLimitEnabled,
    usageLimitEnabled: settings.usageLimitEnabled,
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
    hasKey: hasApiKey(),
    apiKeyFile: settings.apiKeyFile === '' ? '' : settings.apiKeyFile,
  }
}

/** 不带任何 Key / 令牌明文的自检快照（面板与 /diagnostics 用）。 */
function diagnosticsPayload(request) {
  return {
    ok:
      runtime.lastError === null &&
      dshCatalog.error === null &&
      (store.settings.upstreamMode !== 'dsh' || llmService !== null),
    version: VERSION,
    at: new Date().toISOString(),
    uptimeMs: Date.now() - runtime.startedAt,
    mode: store.settings.upstreamMode,
    dshReady: llmService !== null,
    dshCatalog: {
      at: dshCatalog.at === 0 ? 0 : new Date(dshCatalog.at).toISOString(),
      providers: dshCatalog.providers.map((item) => item.id),
      models: dshCatalog.models.length,
      error: dshCatalog.error === null ? null : redactText(dshCatalog.error),
      errorAt: dshCatalog.errorAt === 0 ? 0 : new Date(dshCatalog.errorAt).toISOString(),
      attempts: dshCatalog.attempts,
    },
    settings: settingsSummary(),
    guard: {
      inflight: guard.inflight,
      failures: guard.failures,
      breakerOpen: guard.openUntil > Date.now(),
      breakerCooldownMsLeft: Math.max(0, guard.openUntil - Date.now()),
    },
    runtime: {
      errors: runtime.errors,
      lastError: runtime.lastError,
      restarts: runtime.restarts,
      lastRestartAt: runtime.lastRestartAt === 0 ? 0 : new Date(runtime.lastRestartAt).toISOString(),
      lastReportPath: runtime.lastReportPath,
    },
    recent: guard.recent.slice(0, 20),
    reportDir: LOG_DIR,
    origin: webOrigin(request),
  }
}

function pruneReports() {
  try {
    const names = readdirSync(LOG_DIR)
      .filter((name) => name.startsWith('relay-error-'))
      .sort()
    for (const name of names.slice(0, Math.max(0, names.length - MAX_REPORT_FILES))) {
      rmSync(join(LOG_DIR, name), { force: true })
    }
  } catch {
    // 清理失败不影响主流程
  }
}

/** 把一次异常落成 JSON 报告，返回文件路径（失败返回 null）。 */
function writeErrorReport(kind, error, extra = {}) {
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const path = join(LOG_DIR, `relay-error-${stamp}.json`)
    const report = {
      kind,
      at: new Date().toISOString(),
      version: VERSION,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      message: redactText(error?.message ?? error ?? ''),
      stack: redactText(error?.stack ?? ''),
      diagnostics: diagnosticsPayload(null),
      extra,
    }
    writeFileSync(path, `${JSON.stringify(JSON.parse(redactText(JSON.stringify(report))), null, 2)}\n`, 'utf8')
    runtime.lastReportPath = path
    pruneReports()
    return path
  } catch (failure) {
    console.warn(`[ai-relay] 写错误报告失败：${failure?.message ?? failure}`)
    return null
  }
}

const reportCooldown = new Map()

function recordError(kind, error) {
  const message = redactText(error?.message ?? String(error))
  runtime.errors += 1
  runtime.lastError = { kind, message, at: Date.now() }
  const last = reportCooldown.get(kind) ?? 0
  if (!runtime.shuttingDown && Date.now() - last > 30_000) {
    reportCooldown.set(kind, Date.now())
    writeErrorReport(kind, error)
  }
}

/**
 * 自愈重启：清空模型目录缓存、合上熔断、占用为 0 时重挂兼容路由。
 * 只影响本插件的缓存与路由注册，不中断进行中的请求。
 */
function restartRelay(reason, error, options = {}) {
  const now = Date.now()
  if (now < runtime.healUntil) return false
  runtime.healUntil = now + 5000
  runtime.restarts += 1
  runtime.lastRestartAt = now
  dshCatalog.at = 0
  dshCatalog.error = null
  dshCatalog.errorAt = 0
  dshCatalog.attempts = 0
  store.models.at = 0
  // 只有面板「重启转发」这种人工操作才解除熔断；自动自愈不清，
  // 否则连续 5xx 会陷入「重启→清熔断→再次 5xx」的循环。
  if (options.clearBreaker === true) {
    guard.failures = 0
    guard.openUntil = 0
    guard.recent = []
  }
  if (guard.inflight === 0 && remountForward !== null) {
    try {
      remountForward()
    } catch (failure) {
      console.warn(`[ai-relay] 重挂路由失败：${failure?.message ?? failure}`)
    }
  }
  if (error !== undefined) writeErrorReport(`restart:${reason}`, error, { reason })
  console.warn(`[ai-relay] 自愈重启 #${runtime.restarts}（${reason}）`)
  return true
}

/** 所有路由的统一兜底：未预期异常转成 JSON 错误，并触发错误报告 / 自愈。 */
function safe(label, handler) {
  return async (request, response) => {
    try {
      await handler(request, response)
    } catch (error) {
      recordError(`route:${label}`, error)
      // 只统计 safe() 兜底出来的未预期路由异常；业务层已处理的上游 5xx / 超时不参与自愈计数。
      const now = Date.now()
      runtime.routeFailures.push({ at: now, path: label })
      runtime.routeFailures = runtime.routeFailures.filter((item) => now - item.at < 10_000)
      const recentFailures = runtime.routeFailures.length
      if (recentFailures >= 3) {
        if (restartRelay(`10 秒内 ${recentFailures} 次未预期异常：${label}`, error)) {
          runtime.routeFailures = []
        }
      }
      if (response.headersSent) {
        try {
          response.end()
        } catch {
          // 客户端已断开
        }
        return
      }
      try {
        apiError(response, 500, `dsh-ai-relay: 内部错误：${error?.message ?? error}`, 'internal_error')
      } catch {
        // 连接已断开
      }
    }
  }
}

/** 每 60 秒一次的小自检：DSH 目录过期/出错时自动重试，熔断冷却结束后自动合上。 */
function startWatchdog() {
  // 插件停用再启用时 effect 会重新执行，这里复位停用标记，避免巡检永久失效。
  runtime.shuttingDown = false
  if (runtime.watchdog !== null) return
  runtime.watchdog = setInterval(() => {
    if (runtime.shuttingDown) return
    const now = Date.now()
    if (guard.openUntil !== 0 && guard.openUntil <= now) {
      guard.openUntil = 0
      guard.failures = 0
      console.log('[ai-relay] 熔断冷却结束，自动恢复')
    }
    const stale = store.settings.upstreamMode === 'dsh' && (dshCatalog.error !== null || dshCatalog.at === 0)
    if (stale && llmService !== null) {
      currentDshCatalog(true).catch((error) => {
        dshCatalog.error = redactText(error?.message ?? error)
      })
    }
  }, 60_000)
  runtime.watchdog.unref?.()
}

function stopWatchdog() {
  if (runtime.watchdog === null) return
  clearInterval(runtime.watchdog)
  runtime.watchdog = null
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

      /** 统一注册入口：每个路由都套上 safe() 兜底，异常走错误报告 + 自愈。 */
      const register = (route) => {
        if (typeof route.handler !== 'function') return host.webServer.register(route)
        return host.webServer.register({ ...route, handler: safe(route.path, route.handler) })
      }

      const mountForwardRoutes = () => {
        for (const dispose of forwardDisposers) dispose()
        forwardDisposers = []
        const prefix = store.settings.routePrefix
        for (const endpoint of ENDPOINTS) {
          forwardDisposers.push(
            register({
              kind: 'exact',
              path: `${prefix}${endpoint.suffix}`,
              async handler(request, response) {
                if (!requireLocal(request, response)) return
                await handleForwardEndpoint(request, response, endpoint.upstream)
              },
            }),
          )
        }
        console.log(`[ai-relay] 兼容端点：${ENDPOINTS.map((item) => `${prefix}${item.suffix}`).join(', ')}`)
      }

      mountForwardRoutes()
      remountForward = mountForwardRoutes

      disposers.push(
        register({
          kind: 'exact',
          path: HEALTH_PATH,
          handler(request, response) {
            if (!requireLocal(request, response)) return
            handleHealth(request, response)
          },
        }),
      )

      disposers.push(
        register({
          kind: 'exact',
          path: STATE_PATH,
          handler(request, response) {
            if (!requireLocal(request, response)) return
            handleState(request, response)
          },
        }),
      )

      disposers.push(
        register({
          kind: 'exact',
          path: SETTINGS_PATH,
          handler: async (request, response) => {
            if (!requireLocalPost(request, response)) return
            await handleSettings(request, response)
          },
        }),
      )

      disposers.push(
        register({
          kind: 'exact',
          path: MODELS_PATH,
          handler: async (request, response) => {
            if (!requireLocal(request, response)) return
            await handleModels(request, response)
          },
        }),
      )

      disposers.push(
        register({
          kind: 'exact',
          path: DSH_MODELS_PATH,
          handler: async (request, response) => {
            if (!requireLocal(request, response)) return
            await handleDshModels(request, response)
          },
        }),
      )

      disposers.push(
        register({
          kind: 'exact',
          path: TEST_PATH,
          handler: async (request, response) => {
            if (!requireLocalPost(request, response)) return
            await handleTest(response)
          },
        }),
      )

      disposers.push(
        register({
          kind: 'exact',
          path: TOKENS_PATH,
          handler: async (request, response) => {
            if (!requireLocalPost(request, response)) return
            await handleTokens(request, response)
          },
        }),
      )

      disposers.push(
        register({
          kind: 'exact',
          path: TOKEN_REVOKE_PATH,
          handler: async (request, response) => {
            if (!requireLocalPost(request, response)) return
            await handleRevoke(request, response)
          },
        }),
      )

      disposers.push(
        register({
          kind: 'exact',
          path: USAGE_RESET_PATH,
          handler: async (request, response) => {
            if (!requireLocalPost(request, response)) return
            await handleUsageReset(request, response)
          },
        }),
      )

      disposers.push(
        register({
          kind: 'exact',
          path: DIAGNOSTICS_PATH,
          handler(request, response) {
            if (!requireLocal(request, response)) return
            sendJson(response, 200, diagnosticsPayload(request))
          },
        }),
      )

      disposers.push(
        register({
          kind: 'exact',
          path: ERROR_REPORT_PATH,
          handler(request, response) {
            if (!requireLocalPost(request, response)) return
            handleErrorReport(request, response)
          },
        }),
      )

      disposers.push(
        register({
          kind: 'exact',
          path: RESTART_PATH,
          handler(request, response) {
            if (!requireLocalPost(request, response)) return
            handleRestart(request, response)
          },
        }),
      )

      void refreshFixedServer()
      startWatchdog()

      console.log(
        `[ai-relay] mounted (${SETTINGS_NS}): admin API + upstream=${store.settings.upstreamBaseUrl || 'unset'}`,
      )
      return () => {
        runtime.shuttingDown = true
        stopWatchdog()
        void queueFixedServer(() => stopFixedServer())
        remountForward = null
        for (const dispose of forwardDisposers) dispose()
        for (const dispose of disposers) dispose()
      }
    }, 'dsh-ai-relay: openai-compatible routes')
  })
}
