# woolgathering — 本地管理 API 与 Web UI 契约（`ADMIN_API.md`）

> 本文件锁定阶段 4 的单端口 Web UI（`/`）与本地管理接口（`/admin/api/*`）安全防线及全部 HTTP 契约。

---

## 一、单端口挂载与安全红线（红线 2）

Web UI、`/admin/api/*` 与 OpenAI 网关共用同一本地 HTTP 服务（默认 `127.0.0.1:3399`），通过 `createGatewayServer({ extraHandler })` 挂载。

### 多重本地防线（`src/web/security.js`）

1. **回环监听强制守卫**：网关与设置页均拒绝任何非回环 `bindHost`（仅允许 `127.0.0.1`、`localhost`、`::1`）。
2. **`Host` 头严格校验（防 DNS Rebinding）**：所有 Web UI 与 `/admin/api/*` 请求必须携带回环 `Host`（`127.0.0.1[:port]`、`localhost[:port]`、`[::1][:port]`），否则直接返回 `HTTP 403`。
3. **进程内随机 Admin Token**：每次启动由 `crypto.randomBytes(32).toString('hex')` 生成，仅驻留内存，绝不落盘。
   - 访问 `GET /`（且通过 `Host` 校验）时自动下发 `Set-Cookie: wg_admin_token=<token>; Path=/; HttpOnly; SameSite=Strict`。
   - 调用 `/admin/api/*` 时接受 `X-Admin-Token: <token>` 请求头或 `wg_admin_token` Cookie，使用 `crypto.timingSafeEqual` 常量时间比对；缺失或错误返回 `HTTP 401`。
4. **CSRF 校验（`Origin` / `Sec-Fetch-Site` / 自定义头）**：
   - 若请求携带 `Origin` 头，必须为同端口回环源（如 `http://127.0.0.1:3399`），拒绝 `Origin: null` 与任何跨站/跨端口源（`HTTP 403`）。
   - 若请求携带 `Sec-Fetch-Site` 头，仅允许 `same-origin` 或 `none`，拒绝 `cross-site` / `same-site`（`HTTP 403`）。
   - 对于写操作（`POST` / `PATCH` / `DELETE`），若使用 Cookie 鉴权（未显式携带 `X-Admin-Token`），额外要求携带有效同源 `Origin` 或自定义头 `X-Requested-With: woolgathering-ui`，阻断简单表单 CSRF。
5. **响应安全头与零凭据泄露**：
   - 静态页面强制下发严格 CSP（`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`）、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`。
   - `/admin/api/*` 强制 `Cache-Control: no-store`，且**绝不返回 `accessToken`、`refreshToken`、`keyHash` 等任何凭据字段**（仅 `POST /admin/api/keys` 创建瞬间返回一次 `plaintextKey`）。

---

## 二、统一错误格式

所有 `/admin/api/*` 失败均返回标准脱敏 JSON：

```json
{
  "error": {
    "code": "forbidden",
    "message": "可读中文/英文错误说明（已脱敏）"
  }
}
```

---

## 三、端点契约

### 1. 平台与额度池

| 方法与路径 | 说明 |
|---|---|
| `GET /admin/api/platforms` | 返回所有已注册平台 `{ platforms: [{ id, displayName, creditUnit, capabilities }] }` |
| `GET /admin/api/pool` | 返回当前 `pool.snapshot()`（按 `${platform}/${unit}` 严格分组，不含 token）；支持 `?refresh=1` 强制刷新 |
| `POST /admin/api/pool/refresh` | 触发 `pool.refresh({ force: true })` 并返回最新快照 |
| `POST /admin/api/pool/clear-state` | 清除冷却与耗尽状态，请求体 `{ "accountId": "all" \| "<id>" }`，返回最新快照 |
| `POST /admin/api/checkin` | 批量触发所有支持签到的账号执行签到（`pool.runAutoCheckin('手动批量')`），返回 `{ results, pool }` |

### 2. 账号管理

| 方法与路径 | 说明 |
|---|---|
| `GET /admin/api/accounts` | 返回全部账号元数据 + 运行态余额/状态/签到状态 + `pendingLogin` 信息（零 token） |
| `POST /admin/api/accounts` | 新增账号并默认启动登录流。请求体 `{ platform, label?, startLogin?: boolean, openBrowser?: boolean }`（默认 `startLogin: true, openBrowser: false`）。返回 `201 { account, login?: { started, pending, url } }` |
| `PATCH /admin/api/accounts/:id` | 更新账号 `label` 与/或 `enabled`，返回 `{ account }` |
| `POST /admin/api/accounts/:id/login` | 启动或复用该账号的登录轮询流（请求体 `{ openBrowser?: boolean }`，默认 `false`），登录完成后后台自动刷新额度池。返回 `{ accountId, started, pending, url }` |
| `POST /admin/api/accounts/:id/logout` | 退出登录并清除该账号凭据，刷新池状态，返回 `{ ok: true, accountId }` |
| `DELETE /admin/api/accounts/:id` | 取消进行中登录、彻底清除 `credentials.json` 凭据并从 `accounts.json` 移除账号，刷新池状态，返回 `{ removed: true, accountId }` |
| `POST /admin/api/accounts/:id/checkin` | 手动触发单账号签到（支持平台立即刷新额度；不支持平台如 `workbuddy-intl` 返回 `supported: false` 不发网络请求），返回 `{ outcome, pool }` |
| `GET /admin/api/accounts/:id/models` | 返回该账号的模型目录、实时倍率/促销徽标（如 `夜间折扣`）、实时繁忙度（`POST /v2/chat/busy`）、按账号持久化的可用性探测结果与启用开关状态；支持 `?refresh=1` 强制刷新 |
| `POST /admin/api/accounts/:id/models/probe` | 对该账号下所有（或指定 `modelIds`）模型执行零积分消耗最小探测并持久化至 `availability-<region>.json`，返回最新分组结果 |
| `PATCH /admin/api/accounts/:id/models/prefs` | 批量更新该平台模型的启用/停用状态（请求体 `{ ids, enabled, allIds? }`），启用配置生效后 `/v1/models` 仅暴露已启用的模型 |

### 3. API Key 管理

| 方法与路径 | 说明 |
|---|---|
| `GET /admin/api/keys` | 列出所有 API Key 元数据（`id`, `name`, `prefix`, `enabled`, `createdAt`, `rateLimitRpm`，**不含 `keyHash`**） |
| `POST /admin/api/keys` | 创建新 Key，请求体 `{ name, rateLimitRpm? }`，返回 `201 { key, plaintextKey }`（`plaintextKey` 仅此一次展示） |
| `PATCH /admin/api/keys/:id` | 启用或禁用 Key，请求体 `{ enabled: boolean }`，返回 `{ key }` |
| `DELETE /admin/api/keys/:id` | 永久撤销并删除 Key，返回 `{ revoked: true, id }` |

### 4. 系统设置

| 方法与路径 | 说明 |
|---|---|
| `GET /admin/api/settings` | 返回 `{ settings: { server, failover, refresh }, gatewayUrl }`（不含 `apiKeys`） |
| `PATCH /admin/api/settings` | 校验并保存部分设置更新（拒绝非回环 `server.bindHost`），返回 `{ settings, restartRequired }` |

---

## 四、静态页面路由（`src/web/static.js`）

- `GET /` → 返回 `src/web/public/index.html`（并下发 `HttpOnly; SameSite=Strict` Admin Token Cookie）
- `GET /styles.css` → 返回 `src/web/public/styles.css`
- `GET /app.js` → 返回 `src/web/public/app.js`
- 严禁路径穿越，仅允许显式白名单内的静态资产文件。
