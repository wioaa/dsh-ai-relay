# dsh-ai-relay

把 AI 服务的 OpenAI 兼容接口转发到本机 running 的 DSH。第三方工具只配置
`http://127.0.0.1:4749` 和本地令牌。

上游有两种方式（设置页「上游连接」里两个按钮切换）：

- **直接用 DSH**：走 DSH 自己配置好的模型服务（`ctx.llm`），不用填地址、不用碰 Key；
  面板里直接列出 DSH 的提供方和模型，选哪个调用方就用哪个。
- **自定义转发器**：填一个 OpenAI 兼容的根地址与 Key，真 Key 只留在本机 DSH
  （环境变量或密钥文件），绝不交给第三方程序。

## 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/v1/chat/completions` | 对话补全，支持 `stream: true` 的 SSE 透传 |
| POST | `/v1/completions` | 旧版补全 |
| POST | `/v1/embeddings` | 向量 |
| GET | `/v1/models` | DSH 模式列出 DSH 模型，自定义模式列出上游模型 |
| GET | `/dsh-ai-relay/health` | 诊断：上游方式、地址/模型、是否已配置 Key、是否要求令牌 |
| GET | `/dsh-ai-relay/dsh-models` | DSH 模式下列出可用的 DSH 提供方与模型（`?refresh=1` 跳过缓存） |

所有请求必须带 `Authorization: Bearer <clientToken>`（`clientToken` 留空则关闭校验，
不建议）。只接受回环地址来源。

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
| `timeoutMs` | 180000 | 等待上游响应头的超时 |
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
- 本机其他进程仍能读到令牌和密钥文件——这层解决的是“不把真 Key 交给第三方程序”，
  不是“本机不可信”。
