# woolgathering 架构说明

## 1. 单包强分层与依赖方向

```text
src/main.js / src/cli.js
        │
        ├──► src/web/        (管理 API + 原生静态 UI)
        ├──► src/gateway/    (OpenAI 兼容 API + Retry/Failover + 鉴权/限流)
        │        │
        │        ▼
        ├──► src/core/       (HTTP、脱敏 Logger、存储、分组额度池、选号与亲和)
        └──► src/platforms/  (PlatformContract + workbuddy-cn + workbuddy-intl)
```

**硬性依赖边界**：
- `src/core/` **绝不** `import` 任何 `src/platforms/*`、`src/gateway/*` 或 `src/web/*`。
- `src/platforms/workbuddy/cn.js` 与 `intl.js` 为两个独立平台定义，共用 `src/platforms/workbuddy/shared/` 底层协议，不互相依赖。
- 零第三方 npm 依赖，纯 Node.js（>= 20.11 / 推荐 24）内置模块 + 原生 ESM。

## 2. 六条工程红线

1. **凭据与账号隐私安全**：`credentials.json` 与 `accounts.json` 分离；目录及凭据文件设为当前用户独占（POSIX `0600` + Windows `icacls`）；日志器内置 Bearer/JWT 自动脱敏；API 永不返回 token；**文档与提交记录中不保留个人账号精确余额、连续签到天数、uid 等可画像事实**（实测记录仅保留结构与模糊量级 `≈`）。
2. **仅监听回环与 CSRF 防护**：单端口默认监听 `127.0.0.1:3399`；`/v1/*` 使用 API Key 鉴权，`/admin/api/*` 校验 `Host`、`Origin` 与进程内随机 Admin Token。
3. **跨平台/单位绝不相加**：额度池严格按 `${platform}/${unit}` 分组（如 `workbuddy-cn/credits`、`workbuddy-intl/credits`），切号默认仅在同组且有该模型权限的账号间进行。
4. **首 chunk 发出后绝不切号**：`emittedAnyChunk === true` 后任何错误均直接中止或报错，避免重复吐字。
5. **国内版与国际版严格区分**：
   - `workbuddy-cn`：`www.workbuddy.cn` + `copilot.tencent.com`，`checkin: true`（使用 `checkin-activity-status`），`freeProbe: true`（`messages: []`），`hasBusy: true`。
   - `workbuddy-intl`：`www.workbuddy.ai`，`checkin: false`，`freeProbe: false`（`messages: [{ role: 'system', content: '' }], max_tokens: 1`），`hasBusy: false`。
6. **保留 `requestFailure()` 的 429 判定顺序与双保活解耦**：
   - 顺序固定：`6020 queue` → `模型繁忙` → `14018 QUOTA` → `6004 RATE_WINDOW_EXCEEDED` → 通用。
   - 余额轮询（60s）与 Token 保活续期（10 分钟或 401 触发）解耦，避免每小时高频刷续期接口。
