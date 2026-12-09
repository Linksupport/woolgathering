# woolgathering — 架构规划与分阶段实施计划

> 本文档为 `woolgathering` 仓库内权威架构与实施计划，整合了 `E:\1\woolgathering-实施说明.md` 与已获确认的架构优化决策。

## 一、核心目标与已确认决策

在 `E:\1\woolgathering\` 构建不依赖 DeepSeek Harness（DSH）的独立多账号 AI 额度池、OpenAI 兼容网关与本地可视化管理应用。

已确认的 5 项架构决策：
1. **单包强分层 + `#imports` 路径别名**：用单个 ESM 包 + `package.json` `"imports"`（`#core/*`、`#platforms/*`、`#gateway/*`、`#web/*`）替代 6 个 npm workspaces，消除 Windows symlink 与打包摩擦，并用 `test/core.test.mjs` 自动化断言钉死 `src/core/` 禁止依赖上层模块。
2. **单端口统一服务 + 本地安全加固**：Gateway（`/v1/*`、`/health`）+ 管理接口（`/admin/api/*`）+ 原生 Web UI（`/`）合并在单一 `http.createServer`，仅监听 `127.0.0.1:3399`；`/admin/api/*` 校验 `Host` / `Origin` + 进程内随机 Admin Token；凭据目录设 POSIX `0600` + Windows `icacls` 基于当前用户 SID（`whoami /user` 取 `*S-1-5-...`，避免 `%USERNAME%` 在提权或域环境下漂移）收紧为当前用户独占。
3. **协议直通 + 完整能力**：保留原 `adapter.js` 全部护城河（`sanitizeSystem` 双指纹、必需语义头、路由回退、`requestFailure` 严格 429 顺序、`classifyEnding`、`RECOVERY_ROUNDS`）；输入侧**新建独立模块 `openai-input.js`** 直接承接标准 OpenAI `messages`（不改造、不混用 DSH 专用的 `wire.js`），输出侧同步支持 `stream: true`、`stream: false` 与 `tool_calls` 转发。
4. **调度与保活增强**：
   - 统一 Retry + Failover 调度器：
     - **换号（0 延迟，仅首 chunk 前）**：`14018`（`QUOTA`）、`6004`（`RATE_WINDOW_EXCEEDED`）、`11158`（`is not allowed for user type`）及**权限型 `11102`**（含 `authorized users` / `unauthorized`，属账号级无权限，记入该账号 `denied` 台账）。
     - **不换号（模型下架）**：**纯 `11102`**（`service info not found`，属部署级模型不存在）→ 写入 `dead` 台账 + 触发目录刷新 + 直接报错，绝不在同平台轮询浪费所有账号。
     - **退避重试（仅首 chunk 前）**：`6020` 排队 / `模型繁忙`（`RATE_LIMIT`）/ `TRANSPORT`（补齐脱离 DSH 后缺失的 `dsh-llm-retry`）。
   - 会话级亲和（`(apiKeyId, model, hash(system + firstUserMessage))` 30 分钟 LRU）→ 独立 `(accountId, sessionId)`，吃满服务端 `prompt_cache_key` 且多并发不串会话。
   - 模型路由以**裸名**（如 `glm-5.3`，自动跨有权限账号路由，联动可用性台账过滤 `dead`/`denied`）为主路径；显式平台前缀（如 `workbuddy-cn/glm-5.3`）仅作可选消歧手段（注：部分 OpenAI SDK/客户端可能对 `/` 做转义或截断）。
   - 余额轮询（60s）与 Token 保活续期（10 分钟或 401 触发）解耦，避免每小时 120 次高频续期。
5. **零第三方依赖 + 原生 `node:test`**：从阶段 0 起持续沉淀自动化回归单测。

---

## 二、目录结构蓝图

```text
E:\1\woolgathering\
├── package.json
├── .gitignore
├── README.md
├── docs/
│   ├── ARCHITECTURE.md            # 分层边界与六条工程红线
│   ├── GATEWAY_API.md             # [阶段 3 ✅] OpenAI 兼容网关 API 契约与采样参数透传说明
│   ├── ADMIN_API.md               # [阶段 4 ✅] 本地管理 API 与 Web UI 安全防线契约
│   ├── DESKTOP.md                 # [阶段 5 ✅] 零依赖 Windows 桌面化架构与托盘/自启契约
│   ├── PROTOCOL.md                # WorkBuddy 协议细节（1057 行）
│   ├── implementation_plan.md     # 本文档：分阶段架构规划
│   └── walkthrough.md             # 各阶段交付、验收与偏离记录
├── desktop/
│   ├── tray.ps1                   # [阶段 5 ✅] Windows 原生 WinForms 系统托盘宿主（单实例互斥量 + 优雅退出）
│   └── woolgathering.vbs          # [阶段 5 ✅] 零黑框启动包装器（支持 -Silent 开机静默驻留）
├── scripts/
│   ├── verify-adapter.mjs         # [阶段 0 ✅ / 1b 清理] 独立推理验证脚本（#platforms/index + $WOOLGATHERING_HOME）
│   └── install-desktop.mjs        # [阶段 5 ✅] 桌面/开始菜单快捷方式、原生 .ico 图标与开机自启安装脚本
├── test/
│   ├── core.test.mjs              # [阶段 0 ✅ / 1a,1b 扩充] 核心工具、脱敏、架构边界、编码/依赖与全仓静态守卫
│   ├── storage.test.mjs           # [阶段 1a ✅] 原子写入、Windows SID ACL、账号单调 seq、凭据隔离与设置/API Key
│   ├── platforms.test.mjs         # [阶段 1a ✅] PlatformContract 与平台注册表校验
│   ├── workbuddy-sse.test.mjs     # [阶段 1a ✅] SSE 解析、ending 分类、断流续写与 openai-input
│   ├── workbuddy-catalog.test.mjs # [阶段 1a ✅] 目录合并、缓存、可用性台账 v2、繁忙度、模型开关与官方清单 v2
│   ├── workbuddy-auth-credits.test.mjs # [阶段 1b ✅] 10m/18m 解耦保活、单飞/代数撤销、额度优先级与签到门控
│   ├── workbuddy-adapter.test.mjs # [阶段 1b ✅] 429 顺序、6004 resetAt、11102/11158 分流与每会话 sessionId
│   ├── workbuddy-platforms.test.mjs # [阶段 1b ✅] WorkBuddyPlatform、cn/intl 独立契约与账号级适配器隔离
│   ├── cli.test.mjs               # [阶段 1b ✅] CLI 离线命令、分组额度汇总、子进程入口与零 token 泄露
│   ├── pool.test.mjs              # [阶段 2 ✅] 分组额度池、失败隔离、单飞/TTL、签到联动、选优冷却与会话亲和
│   ├── gateway.test.mjs           # [阶段 3 ✅] OpenAI 网关鉴权/限流、去重、SSE id/created、tool_calls、Failover/Retry 与红线 4
│   ├── web.test.mjs               # [阶段 4 ✅] Host/Origin/Admin Token CSRF 防护、静态 UI CSP、管理 API 全 CRUD 与单端口联调
│   └── desktop.test.mjs           # [阶段 5 ✅] 单实例锁、脱敏轮转日志、独立应用窗口、自启、--tray-managed 优雅退出与快捷方式安装
└── src/
    ├── core/                      # 平台无关底座（严禁 import #platforms/*）
    │   ├── http/client.js         # [阶段 0 ✅ / 1b 清理] HTTP 信封与 JWT/日期工具
    │   ├── logger.js              # [阶段 0 ✅] 内置凭据脱敏的日志器
    │   ├── storage/               # [阶段 1a ✅] paths/accounts/credentials(0600+Windows SID ACL)/settings
    │   ├── pool/                  # [阶段 2 ✅] credit-pool.js / failover.js / affinity.js / index.js
    │   └── runtime/               # [阶段 5 ✅] instance-lock.js（单实例锁）/ log-sink.js（5MB 轮转脱敏日志）
    ├── platforms/                 # 平台抽象层
    │   ├── contract.js            # [阶段 1a ✅] PlatformContract 接口、能力声明与校验守卫
    │   ├── registry.js            # [阶段 1a ✅] 平台注册表
    │   ├── index.js               # [阶段 1b ✅] 内置平台统一注册入口（BUILTIN_PLATFORMS / registerBuiltinPlatforms）
    │   └── workbuddy/
    │       ├── shared/
    │       │   ├── sse/           # [阶段 1a ✅] sse.js / endings.js / recovery.js / openai-input.js
    │       │   ├── catalog/       # [阶段 1a ✅] catalog / availability(v2) / busy / catalog-cache / model-prefs / official-list(v2)
    │       │   ├── auth.js        # [阶段 1b ✅] 登录轮询、10m 软异步/18m 硬同步保活、单飞与代际防竞态
    │       │   ├── credits.js     # [阶段 1b ✅] 额度解析、checkin-activity-status 与 401 重试
    │       │   ├── adapter.js     # [阶段 1b ✅] 协议直通适配器（429 顺序/resetAt/11102 分流/每会话 sessionId）
    │       │   └── platform.js    # [阶段 1b ✅] WorkBuddyPlatform（PlatformContract 封装与按账号适配器隔离）
    │       ├── cn.js              # [阶段 1b ✅] workbuddy-cn（.cn + copilot.tencent.com, checkin=true, freeProbe=true）
    │       └── intl.js            # [阶段 1b ✅] workbuddy-intl（.ai, checkin=false, freeProbe=false, hasBusy=false）
    ├── gateway/                   # [阶段 3 ✅] openai-wire / auth / router / server / index（单端口回环网关）
    ├── web/                       # [阶段 4 ✅] security / admin-api / static / index + public/{index.html,styles.css,app.js}
    ├── desktop/                   # [阶段 5 ✅] browser-app / autostart / launcher / index（独立应用窗口与桌面运行时）
    ├── cli.js                     # [阶段 1b ✅ / 2 ✅ / 3 ✅] 账号管理、登录、额度池、批量签到、模型与 API Key CLI
    └── main.js                    # [阶段 3 ✅ / 4 ✅] 单端口 127.0.0.1:3399 统一启动入口（Web UI + Admin API + OpenAI 网关）
```

---

## 三、分阶段路线与验收门槛

| 阶段 | 状态 | 核心交付 | 验收标准 |
|---|---|---|---|
| **阶段 0** | ✅ 已完成 | 单包骨架、`#core/http/client`、`#core/logger`、`verify-adapter.mjs`、`test/core.test.mjs` | 单测全绿；`--mock` 与真实推理通过；零 token 泄露；未修改 DSH 凭据 |
| **阶段 1a** | ✅ 已完成 | `#core/storage/*`（`paths`/`accounts`/`credentials`/`settings`，`0600`+Windows SID `icacls`/SDDL ACL）+ `PlatformContract` + `registry.js` + 搬运无状态协议/目录模块（`sse/{sse,endings,recovery}`、`catalog/*` DI 解耦与多账号 v2 台账）+ 新增 `openai-input.js` | `node --test test/*.test.mjs` 24/24 通过（5 个测试文件）；架构边界、UTF-8 无 BOM+LF、零第三方依赖及零 `$DSH_HOME` 守卫全部通过 |
| **阶段 1b** | ✅ 已完成 | 搬运并改造有状态模块（`auth`/`credits`/`adapter`，10m 软异步/18m 硬同步保活解耦 + `6004` `resetAt` + `11102` 分流 + 每会话 `sessionId`）+ `platform.js` + 独立 `cn.js` & `intl.js` + `platforms/index.js` + `cli.js` + 清理阶段 0 外部引用与 `client.js` 注释 | `node --test test/*.test.mjs` 40/40 通过 + 全链路真实线上验证通过（`credits`/`models`/`getCheckinStatus`/流式与非流式自定义 `sessionId` 推理） |
| **阶段 2** | ✅ 已完成 | `src/core/pool/{affinity,failover,credit-pool,index}.js`（按 `${platform}/${unit}` 分组、60s TTL、单飞、单号故障隔离、启动/午夜自动签到联动刷新、10m~24h 冷却封顶、30m 会话亲和 LRU、`mixedAccounts` 隔离）+ `cli.js pool [--json]` & `checkin --all` | `node --test test/*.test.mjs` 45/45 通过（含 `pool --json` schema 契约）+ 4 账号真实线上聚合验证通过 |
| **阶段 3** | ✅ 已完成 | `docs/GATEWAY_API.md` 契约文档 + `src/gateway/{openai-wire,auth,router,server,index}.js` + `src/main.js` + `cli.js key list\|create\|revoke` | `node --test test/*.test.mjs` 50/50 通过（11 个测试文件）；真实 HTTP 网关端到端实测通过；已在阶段 4 顺手补齐 `GATEWAY_API.md` 采样参数透传说明 |
| **阶段 4** | ✅ 已完成 | `docs/ADMIN_API.md` 契约文档 + `src/web/{security,admin-api,static,index}.js` + 零框架原生 `src/web/public/{index.html,styles.css,app.js}` + `src/main.js` 单端口集成 + `test/web.test.mjs` | `node --test test/*.test.mjs` 53/53 通过 + 独立 HTTP 端到端 25/25 验收通过 |
| **阶段 5** | ✅ 已完成（待验收） | 零依赖 Windows 桌面化：`docs/DESKTOP.md` + `src/core/runtime/{instance-lock,log-sink}.js` + `src/desktop/{browser-app,autostart,launcher,index}.js` + `desktop/{tray.ps1,woolgathering.vbs}` + `scripts/install-desktop.mjs` + `test/desktop.test.mjs` | `node --test test/*.test.mjs` 59/59 通过（13 个测试文件）；`tray.ps1` AST 语法与 WinForms 托盘图标/中文菜单实测通过；`--tray-managed` 真实子进程防双开与 EOF 优雅停服通过；临时目录真实 `.lnk` 快捷方式生成与卸载通过；全程零 `node_modules` |

---

## 四、外部引用清理与协议层代码搬运时间表

> 阶段 0 的 `scripts/verify-adapter.mjs` 曾临时通过相对路径与环境变量借用 `dsh-workbuddy-dev/custom/src`。**阶段 1b 已完成全部协议层搬运与彻底清理，仓库内 `src/` 与 `scripts/` 已实现零外部绝对路径、零 `DSH_HOME` 与零 `dsh-workbuddy` 引用。**

| 原位置（`dsh-workbuddy-dev/custom/src`） | 搬运目标（`woolgathering/src`） | 搬运阶段 | 改造说明 |
|---|---|---|---|
| `core/http.js` | `src/core/http/client.js` | **阶段 0 ✅ / 1b 清理** | 原样搬运，零耦合；阶段 1b 已清理注释中的 `dsh-workbuddy-dev` 字样 |
| `llm/{sse,endings,recovery}.js` | `src/platforms/workbuddy/shared/sse/` | **阶段 1a ✅ 已完成** | 零耦合原样搬运；不搬 DSH 专用的 `wire.js`，新增干净的 `openai-input.js` 直通标准 OpenAI 消息并保留双指纹脱敏与中性 `system` 注入 |
| `catalog/{catalog,availability,busy,catalog-cache,model-prefs,official-list}.js` | `src/platforms/workbuddy/shared/catalog/` | **阶段 1a ✅ 已完成** | 存储路径切换至 `#core/storage/*`（零 `$DSH_HOME`）；以 DI 参数解耦 `freshToken`/`accountIdOf`/`chatRoutes`；`availability.js` 与 `official-list.js` 升级为多账号 v2 台账（兼容 v1 迁移） |
| `account/{auth,credits}.js` | `src/platforms/workbuddy/shared/{auth,credits}.js` | **阶段 1b ✅ 已完成** | 接入 `#core/logger` 与 `#core/storage/*`；保活续期与余额查询解耦（10m 软异步 / 18m 硬同步 / 401 强制重试）；严格 `CycleCapacityRemain` 优先级与 `checkin-activity-status` |
| `llm/adapter.js` | `src/platforms/workbuddy/shared/adapter.js` | **阶段 1b ✅ 已完成** | 保留 `sanitizeSystem` 单一来源/语义头/`requestFailure` 429 顺序（含 `6004` `resetAt`）/ `11102` 分流/`classifyEnding`/`RECOVERY_ROUNDS`，接入 `#core/logger`、`openai-input.js` 与每会话 `sessionId` |
| `upstream/src/core/regions.js` | `src/platforms/workbuddy/{cn,intl}.js` | **阶段 1b ✅ 已完成** | 拆为两个独立平台：`cn.js`（`.cn` + `copilot.tencent.com`, `checkin: true`, `freeProbe: true`, `hasBusy: true`）与 `intl.js`（`.ai`, `checkin: false`, `freeProbe: false`, `hasBusy: false`） |
| `scripts/verify-adapter.mjs` 外部路径 | 改引 `#platforms/index` + `getPlatform` + `$WOOLGATHERING_HOME` | **阶段 1b ✅ 已完成** | 彻底移除 `DSH_WORKBUDDY_SRC`、`DSH_CREDS_PATH`、`DSH_HOME` 与 `.dsh` 依赖，并用 `test/core.test.mjs` 断言 `src/` 与 `scripts/` 零外部路径引用 |
