# woolgathering — OpenAI 兼容网关 API 契约（`GATEWAY_API.md`）

> 本文件锁定阶段 3 网关的所有对外 HTTP 契约，阶段 3 实现与自动化单测均严格按本契约对齐。

---

## 一、网络绑定与鉴权

- **监听地址**：默认且强制仅监听回环地址 `127.0.0.1:3399`（读自 `settings.json` 的 `server.bindHost` / `server.port`；非显式允许禁止绑定 `0.0.0.0`）。
- **鉴权方式**：`/v1/*` 全部要求请求头 `Authorization: Bearer <api_key>`，底层通过 SHA-256 + `crypto.timingSafeEqual` 校验 `settings.json` 中启用的 API Key。
  - 缺失或无效 Key → `HTTP 401`（OpenAI 标准错误体）。
- **每 Key 限流**：若该 Key 配置了 `rateLimitRpm`（整数 ≥ 1），采用 60 秒滑动窗口计数；超限返回 `HTTP 429` 并附带 `Retry-After` 响应头。
- **扩展挂载点**：`createGatewayServer` 预留 `extraHandler` 钩子，供阶段 4 在同一端口挂载 `/admin/api/*` 与原生静态 Web UI。

---

## 二、端点契约

### 1. `GET /health`（无需鉴权）

返回网关存活状态与不含凭据的额度池分组摘要：

```json
{
  "status": "ok",
  "service": "woolgathering",
  "time": "2026-12-07T04:00:00.000Z",
  "uptimeSec": 12.3,
  "pool": {
    "updatedAt": 1765080000000,
    "autoSwitch": true,
    "groups": {
      "workbuddy-cn/credits": {
        "platform": "workbuddy-cn",
        "unit": "credits",
        "total": 11800,
        "readyCount": 4,
        "accountCount": 4
      }
    }
  }
}
```

---

### 2. `GET /v1/models`（需 API Key）

从所有已启用且已登录账号并行拉取模型目录（单号异常隔离），**默认按裸模型名严格去重**，保证绝不返回重复 `id`：

- 默认：`GET /v1/models` → 仅返回去重后的裸名（如 `glm-5.3`）。
- 可选：`GET /v1/models?include_prefixed=1` → 额外附带显式平台前缀别名（如 `workbuddy-cn/glm-5.3`），同样去重。
- 可选：`GET /v1/models?refresh=1` → 跳过目录缓存强制重拉。

响应体（OpenAI 标准 `list` 结构）：

```json
{
  "object": "list",
  "data": [
    {
      "id": "glm-5.3",
      "object": "model",
      "created": 1765080000,
      "owned_by": "workbuddy-cn",
      "platforms": ["workbuddy-cn", "workbuddy-intl"]
    }
  ]
}
```

---

### 3. `POST /v1/chat/completions`（需 API Key）

#### 请求体（标准 OpenAI Chat Completions 子集）

```json
{
  "model": "glm-5.3",
  "messages": [
    { "role": "system", "content": "You are a helpful assistant." },
    { "role": "user", "content": "你好" }
  ],
  "stream": false,
  "stream_options": { "include_usage": true },
  "temperature": 0.7,
  "max_tokens": 1024,
  "stop": ["\n\n"],
  "reasoning_effort": "high",
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "Get weather",
        "parameters": { "type": "object", "properties": {} }
      }
    }
  ]
}
```

- `model`：必填非空字符串；支持裸名（默认主路径）与已注册平台前缀（`workbuddy-cn/glm-5.3`）。
- `messages`：必填非空数组；直通标准 OpenAI 格式（含多模态 `image_url`、`tool_calls`、`role: "tool"`、`developer`）。
- `stream`：布尔值，缺省 `false`（对齐 OpenAI 官方规范）。

#### 采样参数与工具透传行为

`openai-input.js` 仅负责 `messages` / `system` 规范化；采样参数与工具定义由 `openai-wire.js` 校验、`router.js` 透传给 `platform.chat()`，并由 `WorkBuddyAdapter.buildBody()` 写入上游 `/v2/chat/completions` 请求体：

- `temperature`：仅在调用方显式传入有限数值时透传给上游（不注入默认值）。
- `stop`：仅在调用方显式传入非空字符串或非空数组时透传给上游。
- `max_tokens`：显式传入正整数时优先透传给上游；未传时回落至模型目录中的 `entry.maxTokens`（若目录有声明）。
- `reasoning_effort`：与当前模型支持的 `efforts` 档位匹配后透传给上游；若未传或超出模型支持档位，按 `defaultEffort → high → 首个支持档位` 回落；不支持推理档位的模型不下发该字段。
- `tools`：规范化为标准 `type: "function"` 定义后透传给上游。
- `top_p` 等未列出的可选采样字段当前不透传给上游。

#### 响应不变量：`id` 与 `created` 每请求严格一致

每次 `POST /v1/chat/completions` 请求开始时生成**唯一一份**元数据：
- `id`: `chatcmpl-<24位hex>`
- `created`: `Math.floor(Date.now() / 1000)`（Unix 秒）
- `model`: 回显请求中的 `model`

**流式响应（`stream: true`）发出的每一个 SSE chunk 必须携带完全相同的 `id` 与 `created`**，避免客户端拼包失败。

#### 非流式响应（`stream: false`，`HTTP 200 application/json`）

```json
{
  "id": "chatcmpl-0123456789abcdef01234567",
  "object": "chat.completion",
  "created": 1765080000,
  "model": "glm-5.3",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "你好",
        "reasoning_content": "...",
        "tool_calls": [
          {
            "id": "call_1",
            "type": "function",
            "function": { "name": "get_weather", "arguments": "{\"city\":\"Shanghai\"}" }
          }
        ]
      },
      "finish_reason": "stop"
    }
  ],
  "usage": {
    "prompt_tokens": 25,
    "completion_tokens": 2,
    "total_tokens": 27
  }
}
```

- `reasoning_content` 仅在模型返回思考内容时出现；`tool_calls` 仅在模型产生完整工具调用时出现（且此时 `content` 若为空为 `null`）；`finish_reason` 映射：`stop` → `"stop"`、`max-tokens` → `"length"`、`tool-calls` → `"tool_calls"`。

#### 流式响应（`stream: true`，`HTTP 200 text/event-stream; charset=utf-8`）

- 响应头在**收到首个可交付 chunk 时才正式刷出**，因此首 chunk 之前的 `QUOTA`/`6004`/`401`/`404` 失败均可透明换号或返回标准非 2xx OpenAI JSON 错误体，绝不返回破损的 `200 SSE`。
- 首帧携带 `delta: { role: "assistant", ... }`，后续内容帧携带 `delta: { content }` / `delta: { reasoning_content }` / `delta: { tool_calls: [...] }`，结束帧携带 `delta: {}` 与 `finish_reason`，可选 `usage` 帧（`choices: []`）在 `stream_options.include_usage === true` 时输出，最后严格以 `data: [DONE]\n\n` 收尾。

---

## 三、标准 OpenAI 错误体与状态码映射

**严禁直接透传上游 WorkBuddy `{ code: 14018, msg: "..." }` 格式。** 所有失败统一翻译为标准 OpenAI 错误体：

```json
{
  "error": {
    "message": "人类可读错误说明（已脱敏，不含任何 token）",
    "type": "insufficient_quota",
    "param": null,
    "code": "insufficient_quota"
  }
}
```

| 场景 / 内部错误码 | HTTP 状态码 | `error.type` | `error.code` | 网关调度动作（首 chunk 前） |
|---|---|---|---|---|
| 缺失/无效 API Key | `401` | `authentication_error` | `invalid_api_key` | 直接拒绝 |
| API Key 触发 RPM 限流 | `429` | `rate_limit_error` | `rate_limit_exceeded` | 直接拒绝 + `Retry-After` |
| 非法 JSON / 缺字段 / 路由错 | `400` / `404` / `405` | `invalid_request_error` | `invalid_request_error` | 直接拒绝 |
| `QUOTA`（`14018`） | `429` | `insufficient_quota` | `insufficient_quota` | 标耗尽 → 同组立即换号；全耗尽则返回 429 |
| `RATE_WINDOW_EXCEEDED`（`6004`） | `429` | `rate_limit_error` | `rate_limit_exceeded` | 设冷却（至 `resetAt`，封顶 24h）→ 同组立即换号；全冷却则返回 429 |
| `MODEL_DENIED`（`11158` / 权限型 `11102`） | `403` | `permission_error` | `model_not_permitted` | 标账号无权限 → 同组立即换号；全无权限则返回 403 |
| `MODEL_NOT_FOUND`（纯 `11102`） | `404` | `invalid_request_error` | `model_not_found` | 触发后台目录刷新 → **绝不换号**，直接返回 404 |
| `RATE_LIMIT`（`6020` / 模型繁忙） | `429` | `rate_limit_error` | `rate_limit_exceeded` | 同账号退避重试（默认最多 2 次）→ 仍失败返回 429 |
| `TRANSPORT`（断流/网络错误） | `502` | `server_error` | `upstream_transport_error` | 首 chunk 前退避重试（默认最多 2 次）→ 仍失败返回 502 |
| `CONTEXT_WINDOW_EXCEEDED` | `400` | `invalid_request_error` | `context_length_exceeded` | 不重试、不换号 |
| `INVALID_REQUEST`（含 `refusal`） | `400` | `invalid_request_error` | `invalid_request_error` | 不重试、不换号 |
| 无可用已登录账号 / `MISSING_CREDENTIAL` | `503` | `service_unavailable_error` | `no_available_account` | 直接返回 503 |
| `AUTH` / `SERVER` / `EMPTY_RESPONSE` / 其他 | `502` | `server_error` | `upstream_error` | 不换号，返回 502 |

> **红线 4（流式不可逆）**：一旦向客户端刷出任意一个内容 chunk，禁止任何重试或换号。
