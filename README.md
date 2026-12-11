# dsh-ai-relay

把 AI 服务的 OpenAI 兼容接口转发到本机 running 的 DSH。第三方工具只配置
`http://127.0.0.1:<DSH Web 端口>`（端口跟随 DSH Web GUI，本机可见的实际端口以启动时的地址为准，
常见默认是 4749）和本地令牌。

上游有两种方式（设置页「上游连接」里两个按钮切换）：

- **直接用 DSH**：走 DSH 自己配置好的模型服务（`ctx.llm`），不用填地址、不用碰 Key；
  面板里直接列出 DSH 的提供方和模型，选哪个调用方就用哪个。
- **自定义转发器**：填一个 OpenAI 兼容的根地址与 Key，真 Key 只留在本机 DSH
  （环境变量或密钥文件），绝不交给第三方程序。

面板顶部有「快速接入」卡片，直接显示第三方工具要填的**接口地址**（本机 DSH 的真实端口，取自 `DSH_WEB_URL` 或请求的 Host 头）与**模型名**，各带一键复制。

## 与 opencode2dsh 等适配器插件的关系

DSH 模式只做一件事：把调用方的 OpenAI 请求翻译成 DSH 的
`ctx.llm.stream({ provider, model, messages })`，由 DSH 分发给对应提供方的适配器。
**中继不伪造 CLI 身份、也不冒充其它客户端**；唯一的例外是「自定义转发」里可选勾选的
OpenCode Go 会话头（按官方对第三方客户端的要求派生，见下）——
像 [opencode2dsh](https://github.com/FishBottle7/opencode2dsh) 这种「与 CLI 同形」的协议，
完全由该插件注册的适配器实现，中继只是它的一个普通调用方（provider 名 `opencode2dsh`）。
所以：

- 想用 OpenCode Zen 的免费模型，先把 opencode2dsh 装进 DSH，它会把模型列进 DSH 的提供方列表；
- 在「上游连接 → 直接用 DSH」里选 `opencode2dsh` 分组下的模型即可，中继不需要任何上游地址或 Key；
- 是否采用厂商的「伪装」形式，是那个插件与上游之间的约定，与本中继无关：中继不复制、不代替它发请求。

DSH 里可以有不止一条池：`opencode2dsh`（免费匿名通道）与你自己的 `opencode-go` 订阅
（或其它带 Key 的提供方）。中继**不会**在两条池之间静默改道：

- 调用方写 `provider/model`、或模型名在清单里唯一时，按名字走；
- 同名模型同时出现在两条池里时，按面板「上游连接 → 直接用 DSH」里选定的提供方走；
- 想完全由面板决定走哪条池（第三方工具只发一个固定模型名时最省事），勾选
  「模型由面板决定」：调用方的模型名只当占位符、原样回显，实际一律用面板选的提供方与模型；
- `opencode-go` 通道缺 CLI 会话头时上游会回 `MissingSessionID`——那是该通道的协议限制。
  想用自己的 Go 订阅，走「自定义转发」：地址填 `https://opencode.ai/inference/go/v1`、
  模型填 Go 计划里的 id（如 `longcat-2.5`）、填 Go 的 API Key，并勾选「OpenCode Go 会话头」。
  中继会按「同一对话的第一条用户消息」派生一个稳定的 `x-opencode-session` 发出去——
  这是 [OpenCode 文档](https://opencode.ai/docs/console/go/#where-can-i-use-it) 对第三方客户端的要求
  （缺了该头，Go 的推理端点会直接回 400 `MissingSessionID`，实测如此），不是伪造 CLI 身份：
  中继不发 CLI 的 User-Agent，也不冒充其它客户端。

- 另注意 Go 的免费/受限模型 id 与 Zen 不同：`longcat-2.5-preview-free` 不在 Go 计划内，
  应填 `longcat-2.5`；完整清单可用 `GET https://opencode.ai/inference/go/v1/models` 查。

## 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/v1/chat/completions` | 对话补全，支持 `stream: true` 的 SSE 透传 |
| POST | `/v1/completions` | 旧版补全（仅自定义模式；DSH 模式返回 501） |
| POST | `/v1/embeddings` | 向量（仅自定义模式；DSH 模式返回 501） |
| GET | `/v1/models` | DSH 模式列出 DSH 模型，自定义模式列出上游模型 |
| GET | `/dsh-ai-relay/health` | 诊断：上游方式、地址/模型、是否已配置 Key、是否要求令牌 |
| GET | `/dsh-ai-relay/dsh-models` | DSH 模式下列出可用的 DSH 提供方与模型（`?refresh=1` 跳过缓存；失败时带 `error` / `errorAt` / `attempts`） |
| GET | `/dsh-ai-relay/diagnostics` | 自检快照：版本、模式、DSH 目录状态、限额、熔断、错误计数、最近错误、报告目录（不含 Key/令牌） |
| POST | `/dsh-ai-relay/error-report` | 立即生成一份错误报告，返回文件路径 |
| POST | `/dsh-ai-relay/restart` | 自愈重启：清缓存、合上熔断、重挂兼容路由 |

所有请求必须带 `Authorization: Bearer <clientToken>`，校验始终开启：`clientToken` 留空时
插件会在首次启动生成一个随机令牌（面板里可查看/重建）；吊销全部令牌后没有可用令牌，调用一律 403。
只接受回环地址来源。

## Key 的读取顺序

1. 环境变量 `DSH_RELAY_API_KEY`
2. 插件配置 `apiKeyFile` 指向的文件（内容就是 Key 本身，读取时 trim）
3. 插件配置 `apiKey`

推荐用环境变量或密钥文件，避免 Key 写进 profile 的 YAML。

## 配置项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `upstreamMode` | `custom` | `dsh` = 直接用 DSH 的模型服务；`custom` = 用下面的地址与 Key |
| `dshProvider` / `dshModel` | 空 | DSH 模式下选中的提供方与模型；留空 = 自动取第一个可用模型 |
| `upstreamBaseUrl` | `https://api.deepseek.com` | 上游 OpenAI 兼容根地址；以 `/v1` 结尾也不会重复拼接 |
| `routePrefix` | `/v1` | **本插件对外暴露的兼容根路径**，可改成 `/relay/v1` 或留空挂到根；不允许占用 `/dsh-ai-relay` |
| `model` | 空 | 调用方未传 `model` 时补上的默认模型 |
| `clientToken` | `local-relay-token` | 本地令牌，调用方放在 `Authorization: Bearer` 里 |
| `apiKeyFile` | 空 | 密钥文件路径，支持 `~/` |
| `apiKey` | 空 | 兜底；不推荐写在配置里 |
| `timeoutMs` | 180000 | 上游响应空闲超时：每收到一段数据就重新计时，长时间无数据则中断 |
| `maxBodyBytes` | 8388608 | 请求体上限 |
| `qps` / `qpsGlobal` | 0 | 单令牌 / 全站每秒请求数；0 不限 |
| `maxConcurrent` | 8 | 同时转发中的请求数上限，超出返回 429 |
| `breakerThreshold` / `breakerCooldownMs` | 5 / 60000 | 上游连续失败几次后熔断（503）及熔断时长；0 关闭 |
| `dailyRequests` / `dailyTokens` | 0 | 单令牌每日请求 / token 限额 |
| `totalRequests` / `totalTokens` | 0 | 单令牌累计限额 |
| `globalDailyRequests` / `globalDailyTokens` | 0 | 全站每日限额 |
| `globalTotalRequests` / `globalTotalTokens` | 0 | 全站累计限额 |

限额全部为 0 表示不限制；超过限额返回 `429`（带 `x-ai-relay-reason` 与中文说明），熔断返回 `503`。

## 多个调用方

`POST /dsh-ai-relay/tokens` 可签发独立令牌（每个令牌单独记账、单独限额），
`POST /dsh-ai-relay/tokens/revoke` 可随时吊销；`clientToken` 只作为首次启动的默认令牌。

管理接口只接受同源请求（浏览器面板），跨源 `Origin` 一律 403。

## 刷新失败、自愈与错误报告

- **刷新失败**：`/dsh-ai-relay/dsh-models?refresh=1` 会先自动重试一次（共 2 次），仍失败时返回 `200` + `error`、`errorAt`、`attempts`；
  面板会在连接卡片里显示具体错误，并提供「重试」「生成错误报告」两个按钮。
- **加载失败**：面板加载状态会自动重试 3 次（400ms / 800ms 退避），仍失败才显示错误，此时仍可点「重试」与「生成错误报告」。
- **自动重启**：任一路由抛未预期异常会被兜底成 `500`（不再让请求悬挂）；10 秒内累计 3 次会触发一次自愈重启
  （清模型目录缓存、占用为 0 时重挂兼容路由；**不解除熔断**，避免「重启→清熔断→再失败」循环）。
  面板「重启转发」是人工操作，会同时解除熔断。熔断冷却结束后也会在 60 秒巡检里自动合上。
- **错误报告**：写到 `~/.dsh/ai-relay-logs/relay-error-<时间>.json`，保留最近 30 份；内容含版本、模式、限额、
  熔断、最近 20 次调用、错误堆栈，**不含 Key 与令牌明文**（`sk-*` / `relay_*` / `gho_*` / `Bearer *` 会被打码）。
  面板「自检与错误报告」卡片可直接生成并复制报告路径。

## 验证

```powershell
curl.exe http://127.0.0.1:4749/dsh-ai-relay/health

curl.exe http://127.0.0.1:4749/v1/chat/completions `
  -H "Authorization: Bearer local-relay-token" `
  -H "Content-Type: application/json" `
  -d '{\"model\":\"deepseek-chat\",\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}]}'
```

## 已知限制

- 端点跟着 DSH 进程走：DSH 未运行时翻译工具会连接失败。
- 只有回环地址：局域网其他机器访问不到。
- 只覆盖上面的 OpenAI 兼容路径；厂商私有签名接口（如某些翻译 SDK）不适用。
- DSH 模式受 DSH 自己的模型配置约束：DSH 里没配提供方/模型时报 503；
  且只转发文本——工具调用与图片会被压成文本标记，不会透传。
- **管理接口的信任域是「同源即管理员」**：能访问 DSH Web 页面的同源脚本（例如本机已安装插件的前端代码）
  可以调用 `/dsh-ai-relay/tokens` 签发令牌、改 `upstreamBaseUrl`。这道防线防的是「第三方程序拿到真 Key」，
  不防「本机已被同源脚本攻陷」；真要更强隔离，请只在本机可信环境使用，或把 DSH 换成隔离账户运行。
- 限额是「检查后记账」：并发极高时可能少量超发；`/v1/models` 也会计入 QPS 与请求配额。
- 自定义模式的流式转发会解析 `usage` 记账；上游不返回 `usage` 时该次请求按 0 token 计。
- 本机其他进程仍能读到令牌和密钥文件——这层解决的是“不把真 Key 交给第三方程序”，
  不是“本机不可信”。
