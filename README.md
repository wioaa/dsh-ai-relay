# dsh-ai-relay

**English:** A local, OpenAI-compatible relay for DeepSeek Harness. It exposes loopback-only endpoints for chat completions, legacy completions, embeddings and models, forwarding either through your existing DSH providers or to a custom upstream. Per-client revocable tokens, rate and usage limits, a circuit breaker and an in-app settings panel are included. Upstream credentials stay in an environment variable, key file or local DSH configuration. See [Install](#安装) below.

把 AI 服务的 OpenAI 兼容接口转发到本机运行的 DSH。第三方工具只配置
`http://127.0.0.1:<DSH Web 端口>`（端口跟随 DSH Web GUI，本机可见的实际端口以启动时的地址为准，
常见默认是 4749）和本地令牌。

不想让第三方工具跟着 DSH 的随机端口漂移时，在「上游连接」里填一个**固定端口**
（如 `4571`）：插件会额外在 `http://127.0.0.1:4571` 上独立监听同一套端点，
第三方程序那边从此不用改地址（端口被占用只报错，不影响 DSH 自己的路由）。

上游有两种方式（设置页「上游连接」里两个按钮切换）：

- **直接用 DSH**：走 DSH 自己配置好的模型服务（`ctx.llm`），不用填地址、不用碰 Key；
  面板里直接列出 DSH 的提供方和模型，选哪个调用方就用哪个。
- **自定义转发器**：填一个 OpenAI 兼容的根地址与 Key，真 Key 只留在本机 DSH
  （环境变量或密钥文件），绝不交给第三方程序。

面板顶部有「快速接入」卡片，直接显示第三方工具要填的**接口地址**（本机 DSH 的真实端口，取自 `DSH_WEB_URL` 或请求的 Host 头）与**模型名**，各带一键复制。

## 安装

需要能加载 `dsh.bundle` 的 DeepSeek Harness。插件没有构建步骤、原生依赖或运行时 npm 依赖。

- **通过 GitHub 源安装**：在支持 GitHub 源的 DSH 插件管理器中添加 `https://github.com/wioaa/dsh-ai-relay`，启用后打开 **设置 → AI 接口转发**。
- **离线包**：从 [Releases](https://github.com/wioaa/dsh-ai-relay/releases) 下载 `dsh-ai-relay-0.4.3.tgz`，在 DSH 中按本地插件包安装。
- **首次使用**：确认上游方式，保存配置，再到「访问令牌」新建随机令牌。不要使用旧版的公开默认令牌，它已被拒绝。

已在 DSH Desktop `0.3.0-rc.4` 与 `0.4.0-rc.1` 上验证（`0.4.0-rc.1` 下由 Wioaa Toolbox 嵌入的完整面板已实机渲染，`0.4.3` 的 15 项客户端/宿主回归全部通过）。安装包名是 `dsh-ai-relay`。

安装并启用 **Wioaa Toolbox** 时，完整的原设置面板会收进 **设置 → 插件工具栏 → AI 接口转发**，不再单独占用设置栏；停用工具箱后自动恢复 **设置 → AI 接口转发**。接口、令牌管理和配置存储不变。

## 模型路由

DSH 模式只做一件事：把调用方的 OpenAI 请求翻译成 DSH 的
`ctx.llm.stream({ provider, model, messages })`，由 DSH 分发给对应提供方的适配器。

DSH 里可能同时配置了多个提供方，中继不会在它们之间静默改道：

- 调用方写 `provider/model`、或模型名在清单里唯一时，按名字走；
- 同名模型同时出现在多个提供方时，按面板「上游连接 → 直接用 DSH」里选定的提供方走；
- 想彻底避免「模型名把请求带到另一个池」：勾选「固定提供方」后所有请求只走选定的那个
  提供方（订阅池与按余额计费的池不会混用），模型名按面板选定的模型或调用方传入的名字原样使用；
- 想完全由面板决定走哪条池（第三方工具只发一个固定模型名时最省事），勾选
  「模型由面板决定」：调用方的模型名只当占位符、原样回显，实际一律用面板选的提供方与模型。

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

所有请求必须带 `Authorization: Bearer <访问令牌>`，校验始终开启。插件不再内置任何默认令牌，
也不会自动生成无人知晓的令牌：首次使用请在设置页「访问令牌」里新建一个随机令牌（明文只显示一次）。
旧版公开的 `local-relay-token` 会被拒绝，并在启动时从状态文件里移除；吊销全部令牌后没有可用令牌，调用一律 403。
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
| `forceModel` | `false` | 忽略调用方模型名，一律用面板选定的提供方与模型（原样回显调用方的模型名） |
| `upstreamBaseUrl` | `https://api.deepseek.com` | 上游 OpenAI 兼容根地址；以 `/v1` 结尾也不会重复拼接 |
| `opencodeSession` | `false` | 自定义模式下随请求发送稳定的 `x-opencode-session` 头（按同一对话首条用户消息派生；上游要求该头时启用）。DSH 模式始终把同一派生的 `sessionId` 交给 DSH，由适配器决定是否落到该头上 |
| `routePrefix` | `/v1` | **本插件对外暴露的兼容根路径**，可改成 `/relay/v1` 或留空挂到根；不允许占用 `/dsh-ai-relay` |
| `model` | 空 | 调用方未传 `model` 时补上的默认模型 |
| `clientToken` | 空 | 旧版迁移字段：仅在尚无状态文件的首次启动时，把非占位值迁移为一条令牌记录；不再内置公开默认令牌，推荐在面板「访问令牌」新建随机令牌 |
| `apiKeyFile` | 空 | 密钥文件路径，支持 `~/` |
| `apiKey` | 空 | 兜底；不推荐写在配置里 |
| `timeoutMs` | 180000 | 上游响应空闲超时（两种模式都在每收到一段数据时重新计时，长时间无数据才中断）：<br>· DSH 模式：本地超时不计入熔断；未发响应头时返回 504 `upstream_timeout`，已开始的 SSE 以 `event: error`（`upstream_timeout`）+ `data: [DONE]` 结束。<br>· 自定义模式：连接/响应头阶段超时返回 504 `upstream_timeout` 并计入一次上游失败；流中断以 `event: error`（`relay_upstream_error`）+ `data: [DONE]` 结束 |
| `maxBodyBytes` | 8388608 | 请求体上限 |
| `rateLimitEnabled` / `usageLimitEnabled` | true / true | 防滥用（QPS / 并发 / 熔断）与用量限制的总开关；关掉后对应规则完全不生效 |
| `fixedPort` | 0 | 额外在 `127.0.0.1:<端口>` 独立监听同一套端点；0 = 关闭，只跟随 DSH Web 端口 |
| `pinModel` | false | 固定 DSH 模式选定的 `dshProvider` / `dshModel`：不依赖模型清单刷新，调用方传的模型名不再校验 |
| `pinProvider` | false | 固定 DSH 模式的提供方：所有请求只走 `dshProvider`，不再按调用方的模型名切池（订阅池与按余额计费的池不会混用） |
| `qps` / `qpsGlobal` | 0 | 单令牌 / 全站每秒请求数；0 不限 |
| `maxConcurrent` | 8 | 同时转发中的请求数上限，超出返回 429 |
| `breakerThreshold` / `breakerCooldownMs` | 5 / 60000 | 上游连续失败几次后熔断（503）及熔断时长；0 关闭 |
| `dailyRequests` / `dailyTokens` | 0 | 单令牌每日请求 / token 限额 |
| `totalRequests` / `totalTokens` | 0 | 单令牌累计限额 |
| `globalDailyRequests` / `globalDailyTokens` | 0 | 全站每日限额 |
| `globalTotalRequests` / `globalTotalTokens` | 0 | 全站累计限额 |

面板保存的设置写入 `~/.dsh/ai-relay.json`，DSH 重启后继续生效；只有在用户自己的 profile patch / CLI 里
真正显式写出的配置键才会覆盖已保存值。仓库自带的 `cordis.patch.yml` 不再携带默认键，默认值统一来自 `index.js` 的 `DEFAULTS`。

面板里「自动保存」是本地偏好（存 `localStorage` 的 `dsh-ai-relay.auto-save`，默认开启）：
改动停止约 0.8 秒后自动提交保存；关掉后只能用每张卡片里的「保存」按钮手动提交。
「测试连接」「生成错误报告」等操作不会丢弃未保存的草稿；保存请求在途时继续修改的字段也不会被响应覆盖。
模型选择只在「模型」卡片里做，「上游连接」卡片只负责上游方式与提供方，不再重复出现模型下拉。

限额全部为 0 表示不限制；超过限额返回 `429`（带 `x-ai-relay-reason` 与中文说明），熔断返回 `503`。

## 多个调用方

`POST /dsh-ai-relay/tokens` 可签发独立令牌（每个令牌单独记账、单独限额），
`POST /dsh-ai-relay/tokens/revoke` 可随时吊销。令牌明文只在创建时显示一次、服务端只保存哈希；
`clientToken` 只在尚无状态文件的首次启动时作为迁移来源，之后统一在面板管理令牌。

管理接口只接受同源请求（浏览器面板），跨源 `Origin` 一律 403。

## 刷新失败、自愈与错误报告

- **刷新失败**：`/dsh-ai-relay/dsh-models?refresh=1` 会先自动重试一次（共 2 次），仍失败时返回 `200` + `error`、`errorAt`、`attempts`；
  面板会在连接卡片里显示具体错误，并提供「重试」「生成错误报告」两个按钮。
- **加载失败**：面板加载状态会自动重试 3 次（400ms / 800ms 退避），仍失败才显示错误，此时仍可点「重试」与「生成错误报告」。
- **自动重启**：任一路由抛未预期异常会被兜底成 `500`（不再让请求悬挂）；只有这类由兜底产生的未预期路由异常
  才计入 10 秒窗口，业务层已处理的 502/504 等上游失败不参与计数；10 秒内累计 3 次会触发一次自愈重启
  （清模型目录缓存、占用为 0 时重挂兼容路由；**不解除熔断**，避免「重启→清熔断→再失败」循环）。
  面板「重启转发」是人工操作，会同时解除熔断。熔断冷却结束后也会在 60 秒巡检里自动合上。
- **错误报告**：写到 `~/.dsh/ai-relay-logs/relay-error-<时间>.json`，保留最近 30 份；内容含版本、模式、限额、
  熔断、最近 20 次调用（最新在前）、错误堆栈，**不含 Key 与令牌明文**（`sk-*` / `relay_*` / `gho_*` / `Bearer *` 会被打码）。
  面板「自检与错误报告」卡片可直接生成并复制报告路径。

## 验证

```powershell
curl.exe http://127.0.0.1:4749/dsh-ai-relay/health

curl.exe http://127.0.0.1:4749/v1/chat/completions `
  -H "Authorization: Bearer <在面板生成的访问令牌>" `
  -H "Content-Type: application/json" `
  -d '{\"model\":\"deepseek-chat\",\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}]}'
```

项目内回归测试（不需要 DSH 运行、Key 或外部网络；测试使用临时 HOME、本机回环桩端口）：

```powershell
npm test
# 等价于：node --test tests/index.test.mjs tests/client.test.mjs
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

## 许可证

[MIT](LICENSE) © 2026 wioaa
