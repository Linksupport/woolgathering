# Croli 协议与摸底参考（阶段 0）

本文件记录 `woolgathering` 接入 Croli 平台前的阶段 0 协议调研结论，作为本机最小探测脚本（`scripts/verify-croli.mjs`）与后续正式适配器（如进入阶段 1）的唯一协议依据。

**来源标记**

| 标记 | 含义 |
| --- | --- |
| 📖 | 只读审计公开源码所得（`MYCF711/magpie-croli`、`qaz139688/magpie-croli`、`quinn929/magpie-croli-free`） |
| ⏳ | 待本机实测确认（使用 `scripts/verify-croli.mjs` 实测后更新为 ✅） |

---

## 1. 安全边界与红线

1. **允许域名白名单（严格同源守卫）**：所有外部 HTTPS 请求仅允许发往 `*.croli.net`：
   - `https://clerk.croli.net`（OAuth 授权、换码、续期、用户信息）
   - `https://api.croli.net`（设备注册挑战、设备注册、Relay 检索）
   - `https://ds.croli.net`（OpenAI 兼容网关、积分余额、每日签到、每日首聊）
2. **明确排除项**：绝不引入 `tempmail-client`、`rotation-captcha`、`local-browser` 及 `desktop-import`。
3. **绝不触碰官方客户端状态**：绝不读取、修改或覆盖官方客户端的 `auth.json` 或系统凭据管理器（Windows Credential Manager / macOS Keychain / Linux Secret Service）；独立走 Clerk OAuth PKCE 登录并自行生成每账号独立的 ECDSA P-256 设备密钥，仅保存在 `WOOLGATHERING_HOME`（`0600` + Windows SID ACL）内。
4. **脱敏红线**：`csk_...`、Clerk JWT、`refresh_token`、ECDSA 私钥均禁止回显到标准输出、日志或错误消息。

---

## 2. 相对审查简报的 4 项源码核对修正

只读核对三份公开仓库源码后，确认以下 4 处细节（已修正）：

1. **Clerk `client_id` 实际三仓一致** 📖：`MYCF711`、`qaz139688`、`quinn929` 当前源码均为 `znV4SkcUsY1AektQ`。刷新令牌时优先取 JWT payload 内的 `client_id`，缺失时回退此默认值。
2. **设备签名请求头精确名称** 📖：实际 4 个头是 `x-croli-device-id`、`x-croli-timestamp`、`x-croli-nonce`、`x-croli-signature`（而非 `x-croli-device-timestamp` / `x-croli-device-nonce`）。
3. **自行注册设备协议来自 `quinn929/magpie-croli-free`** 📖：`MYCF711` 与 `qaz139688` 均只读系统凭据管理器里官方客户端注册好的密钥；`quinn929`（已做全量出站 URL 审计，仅访问 `*.croli.net` 与 loopback，无闲置风控/验证码模块）提供了完整的两步设备挑战注册协议（见 §4）。
4. **每日首聊上报字段** 📖：先读 `GET /credits/v1/ops/home` 取 `key === "daily-first-chat"` 任务的 `eventKey`（默认 `agent_turn_completed`）与 `periodKey`，再发 `POST /credits/v1/ops/events`（body `{ eventKey, eventId, metadata }`），若状态变为 `claimable` 再调 `POST /credits/v1/ops/tasks/<taskId>/claim`。

---

## 3. Clerk OAuth 2.0 + PKCE 登录与续期 📖⏳

| 用途 | 方法与地址 |
| --- | --- |
| 授权页 | `GET https://clerk.croli.net/oauth/authorize` |
| 换码 / 续期 | `POST https://clerk.croli.net/oauth/token`（`application/x-www-form-urlencoded`） |
| 账户资料 | `GET https://clerk.croli.net/oauth/userinfo`（`Authorization: Bearer <jwt>`） |

- `client_id`：`znV4SkcUsY1AektQ`
- `scope`：`profile email offline_access`
- `code_challenge_method`：`S256`
- 回调地址：`http://127.0.0.1:<ephemeral-port>/callback`
  - 仅绑定 `127.0.0.1`，严格校验 `Host === 127.0.0.1:<port>` 与一次性随机 `state`。
  - 无头 Linux 环境下提供「手动粘贴完整回调 URL 或 `code`」兜底，不强依赖浏览器与进程同机。
- 续期请求体：
  ```
  grant_type=refresh_token&client_id=<clientId>&refresh_token=<refreshToken>
  ```
  注意：`refresh_token` 为一次性轮换，必须先原子落盘新会话，再进行后续换 Key 操作；绝不与官方客户端共用同一账号。

---

## 4. 独立设备密钥生成、自注册与请求签名 📖⏳

### 4.1 密钥与标识（每账号独立一把）

- 曲线：ECDSA P-256（`prime256v1`），私钥保存为 PKCS#8 PEM（文件权限 `0600`）。
- 未压缩公钥点：`point = 0x04 || x(32B) || y(32B)`（共 65 字节）。
  - `publicKey`：`point.toString('base64url')`
  - `deviceId`：`sha256(point).hex()`（64 位小写 hex）
- `machineHash`：`sha256("woolgathering|<hostname>|<publicKey>").hex()`（每账号唯一，避免命中 `device_account_limit`）。

### 4.2 两步设备自注册（Bearer Clerk JWT）

1. **取挑战**：
   ```
   POST https://api.croli.net/relay/api/device/challenge
   Authorization: Bearer <clerk_jwt>
   Content-Type: application/json
   Body: {}
   ```
   响应：`{ "challenge": "<string>" }`

2. **计算注册签名**：
   ```
   canonical = "croli-device-register\n" + challenge + "\n" + machineHash
   signature = base64url(ECDSA-P256-SHA256-DER(canonical))
   ```

3. **提交注册**：
   ```
   POST https://api.croli.net/relay/api/device/register
   Authorization: Bearer <clerk_jwt>
   Content-Type: application/json
   Body:
   {
     "deviceId": "<deviceId>",
     "publicKey": "<publicKey>",
     "challenge": "<challenge>",
     "signature": "<signature>",
     "keyStorage": "keychain",
     "machineHash": "<machineHash>",
     "deviceName": "<hostname> · woolgathering",
     "deviceModel": "woolgathering (<os.type> <os.release>; <os.arch>)"
   }
   ```
   - 成功：`HTTP 200` 且 `data.success === true`
   - 已知限额错误码：
     - `account_device_limit`：该账号已绑满 3 台设备，需在官方设置中移除旧设备。
     - `device_account_limit`：单设备绑定账号数超限。

### 4.3 网关请求签名（`ds.croli.net/v1/*` 必填）

每次调用 `GET /v1/models`、`POST /v1/chat/completions` 除 `Authorization: Bearer csk_...` 外，必须附带 4 个头：

| 请求头 | 值 |
| --- | --- |
| `x-croli-device-id` | `<deviceId>` |
| `x-croli-timestamp` | Unix 秒级时间戳字符串 |
| `x-croli-nonce` | 16 字节随机 hex（32 字符） |
| `x-croli-signature` | `base64url(ECDSA-P256-SHA256-DER(canonical))` |

签名原文（6 行，`\n` 连接，末尾无换行）：

```text
<METHOD 大写>
<URL pathname，不含 query，例如 /v1/models 或 /v1/chat/completions>
<timestamp>
<nonce>
<sha256hex(原始请求体字节；GET 为空 Buffer)>
<sha256hex(csk_ 网关 Key 字符串)>
```

失败响应特征：`HTTP 403` + 响应头 `x-croli-device-auth`（如 `missing_signature`、`bad_signature` 等）。

---

## 5. Relay 检索与 OpenAI 网关接口 📖⏳

### 5.1 换取网关 Key（`csk_...`）

```
GET https://api.croli.net/relay/api/relay/search
Authorization: Bearer <clerk_jwt>
```

从响应 `resources`（或 `data`）数组中筛选 `url`/`endpoint` 为 `https://ds.croli.net/v1` 且带有效 `sk`（通常 `csk_...`）的记录。若未注册设备前拿不到 `sk`，需先执行 §4.2 自注册后再查一次 `relay/search`。

### 5.2 模型目录与对话

- 模型列表：`GET https://ds.croli.net/v1/models`（需 `Bearer csk_...` + 4 个设备签名头）
- 对话：`POST https://ds.croli.net/v1/chat/completions`（需 `Bearer csk_...` + 4 个设备签名头；OpenAI 兼容 JSON / SSE）
- 提示：上游模型名为网关侧别名（如 `DeepSeek-V4.1-Flash`、`claude-opus-5.5`、`claude-sonnet-5`、`gpt-6.1-sol` 等），底层真实模型未经核实，一律以上游 `/v1/models` 实返列表为准，不虚标官网型号。

---

## 6. 积分余额、每日签到与每日首聊 📖⏳

所有积分接口均使用 **Clerk JWT**（`Authorization: Bearer <clerk_jwt>`，不是 `csk_...`），位于 `https://ds.croli.net/credits`：

| 能力 | 方法与路径 | 说明 |
| --- | --- | --- |
| 查询余额 | `GET /credits/v1/account/balance` | 返回 `{ balance, trial?: { active, dailyLimitCredits, usedCredits, remainingCredits, nextResetAt, endsAt } }` |
| 任务面板 | `GET /credits/v1/ops/home` | 从 `programs[].tasks[]` 查 `daily-checkin` 与 `daily-first-chat` |
| 每日签到 | `POST /credits/v1/ops/checkin` | Body: `{ "taskId": task.id }`；返回 `{ creditsAwarded, alreadyCheckedIn, streak }`（幂等，409 视为已签并回读确认） |
| 首聊上报 | `POST /credits/v1/ops/events` | Body: `{ "eventKey": task.eventKey || "agent_turn_completed", "eventId": "<幂等键>", "metadata": { ... } }` |
| 领取奖励 | `POST /credits/v1/ops/tasks/<taskId>/claim` | 若上报后状态为 `claimable`，Body: `{ "milestoneIndex": 0, "periodKey": task.periodKey }` |

---

## 7. User-Agent 约定 📖

上游会拦截 `<pkg>/<ver>` 形态的第三方客户端 UA。阶段 0 探测脚本默认复刻 Croli 桌面端 Electron UA（支持通过环境变量 `CROLI_USER_AGENT` 覆盖）：

```text
Mozilla/5.0 (<platform>) AppleWebKit/537.36 (KHTML, like Gecko) Croli/0.0.21 Chrome/152.0.7977.54 Electron/44.0.0 Safari/537.36
```

---

## 8. 阶段 0 本机实测门禁清单

使用 `node scripts/verify-croli.mjs`（独立测试号，不触碰现有 `woolgathering` 主代码）按顺序验证：

1. Clerk OAuth PKCE 登录成功，拿到 JWT + `refresh_token` + `uid`。
2. 独立生成 P-256 密钥并调用 `/relay/api/device/challenge` + `/relay/api/device/register` 成功。
3. `GET /relay/api/relay/search` 成功换取 `csk_...` 网关 Key。
4. 带 4 个设备签名头调 `GET https://ds.croli.net/v1/models` 返回 `HTTP 200` 及在线模型列表（**核心生死门**）。
5. 查积分余额 `GET /credits/v1/account/balance` 正常。
6. 执行一次非流式对话 + 一次流式对话（低频、极短 prompt），验证返回正常且积分余额扣减可观测。
7. 触发两次 `checkin` 验证首次成功或已签且严格幂等。
