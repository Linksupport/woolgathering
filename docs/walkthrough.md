# woolgathering — 阶段交付与验收记录（Walkthrough）

## 阶段 0：骨架搭建 + 核心底座 + 独立推理验证

### 一、完成了什么

在 `E:\1\woolgathering\` 落地了阶段 0 全部交付物（零第三方依赖、全 UTF-8 无 BOM + LF）：

- **项目骨架与文档**：
  - `package.json`：原生 ESM，配置 `#core/*`、`#platforms/*`、`#gateway/*`、`#web/*` 路径别名与测试/验证脚本。
  - `.gitignore`：默认忽略 `credentials.json`、`accounts.json`、`settings.json`、日志与临时文件。
  - `README.md`、`docs/ARCHITECTURE.md`、`docs/PROTOCOL.md`（从 `dsh-workbuddy-dev` 搬运并归一 LF，1057 行）、`docs/implementation_plan.md`、`docs/walkthrough.md`。
- **核心底座（`src/core/`）**：
  - `src/core/http/client.js`：从 `dsh-workbuddy-dev/custom/src/core/http.js` 原样搬运，零 DSH 耦合。
  - `src/core/logger.js`：兼容 DSH `ctx.logger`（`info/warn/error`），内置 `Bearer` / JWT / `sk-*` / JSON 凭据字段及显式 `registerSecret()` 自动脱敏防线。
- **验证脚本与原生单测**：
  - `scripts/verify-adapter.mjs`：同时支持 `--mock`（离线模拟 SSE）和默认 live 模式（真实独立推理），路径默认相对定位 `../../dsh-workbuddy-dev/custom/src` 并支持 `DSH_WORKBUDDY_SRC` / `DSH_CREDS_PATH` / `WB_TEST_SLOT` / `WB_TEST_MODEL` 环境变量覆写。
  - `test/core.test.mjs`：基于 Node 24 原生 `node:test`，覆盖 `#core/http/client`、`#core/logger` 多类脱敏，以及「`src/core/` 禁止导入任何上层平台/网关/UI 模块」的自动化架构断言。

---

### 二、关键设计说明（回应评审关注点）

#### 1. 为什么在阶段 0 加了 `src/core/logger.js`（不在原实施说明阶段 0 里）
- 原协议层（`adapter.js` / `auth.js` / `credits.js`）共有 31 处调用 `ctx.logger.{info,warn,error}`。与其在验证脚本里拼一个一次性 `console.log` 假对象、阶段 1 再返工重写，不如直接在阶段 0 落正式的 `#core/logger`。
- 实施说明红线 1 明确要求「永远不要在日志里打印 token」。把 `Bearer` / JWT / `sk-*` / JSON 凭据字段 / `registerSecret()` 脱敏直接做进底座并用单测钉死，后续所有阶段自动受保护，不靠人工记忆。

#### 2. 为什么测试脚本用临时 `DSH_HOME`
- `dsh-workbuddy-dev` 的 `auth.js` 中 `freshToken()` 一旦发现 `updatedAt` 超过 2 分钟，就会调用 `/v2/plugin/auth/token/refresh` **轮换上游 `refreshToken`** 并写回 `credentials.json`。
- 如果验证脚本直接指向真实 `~/.dsh`，会直接改写正在运行的 DSH 凭据，甚至引发双端 refreshToken 互踢下线。
- 因此 `verify-adapter.mjs` 采用**严格只读**策略：从真实凭据文件读取某个已登录槽位的 `accessToken`，仅将其与 `updatedAt: Date.now()`（**剥离 `refreshToken`**）写入 `mkdtempSync` 创建的临时 `DSH_HOME`，测试结束后在 `finally` 中彻底删除，确保 **0 副作用、绝不污染 DSH**。

#### 3. 相对原 `woolgathering-实施说明.md` 的全部偏离清单（均已获用户确认采纳）
1. **单包强分层替代 6 个 npm workspaces**：原说明规划 `packages/{core,platform-sdk,platform-workbuddy-cn,platform-workbuddy-intl,gateway,web}` + `apps/standalone`。为避免 Windows symlink 摩擦、消除 `intl` 依赖 `cn` 的别扭结构、并降低后续打包复杂度，改为单包 ESM + `package.json` `"imports"` 别名，且用 `test/core.test.mjs` 的正则断言强制守卫 `src/core` 零反向依赖。
2. **阶段 0 提前沉淀 `logger.js` 与 `node:test` 单测**：原说明阶段 0 仅搬运 `http.js` 与验证脚本；提前建立脱敏日志与自动化单测基线，降低后续阶段回归成本。
3. **后续阶段架构增强**（详见 `docs/implementation_plan.md`）：
   - Gateway 与 Web UI 合并单端口 `127.0.0.1:3399` + 管理接口 Host/Origin/Admin Token 防护；
   - 输入侧直通标准 OpenAI 格式并同步支持 `stream: false` 与 `tool_calls` 转发；
   - 补齐脱离 DSH 后缺失的 `6020`/繁忙/断流退避重试、会话级亲和（保 `prompt_cache_key`）、账号级模型权限过滤，以及 10 分钟保活续期与 60s 余额轮询解耦；
   - Windows 凭据目录补充 `icacls` ACL 收紧。
4. **测试执行方式**：Windows PowerShell 默认执行策略禁止运行 `npm.ps1`，因此文档与验证均优先使用 `node --test`（或 `npm.cmd test`）。

---

### 三、怎么验证（可复现命令与结果）

环境：Windows + Node `v24.22.0`，在 `E:\1\woolgathering` 下执行：

```powershell
# 1. 原生单元测试（4/4 通过，含核心边界断言与脱敏断言）
node --test test/core.test.mjs

# 2. 离线模拟验证（通过，13ms，6 chunks，文本 "你好"）
node scripts/verify-adapter.mjs --mock

# 3. 真实只读推理验证（通过，1176ms，5 chunks，glm-5.3 返回 "你好"）
node scripts/verify-adapter.mjs
```

### 四、阶段 0 验收核对

- [x] 目录骨架与核心底座（`src/core/http/client.js`、`src/core/logger.js`）就绪，全 LF、零第三方依赖
- [x] `node --test test/core.test.mjs` 全绿（4/4）
- [x] `node scripts/verify-adapter.mjs --mock` 通过
- [x] `node scripts/verify-adapter.mjs` 实测收到真实回复（`glm-5.3`，1176ms，5 chunks，`"你好"`）
- [x] 全部日志与输出零 token 明文，且 `~/.dsh/dsh-workbuddy/credentials.json` 原样未改动
- [x] 交付文档 `docs/implementation_plan.md` 与 `docs/walkthrough.md` 已落盘进仓库

---

## 阶段 1a：存储底座、平台抽象与无状态协议/目录搬运

### 一、完成了什么

在 `E:\1\woolgathering\` 完成了阶段 1a 全部交付物（纯 Node.js 24 原生 ESM、零第三方依赖、全量 UTF-8 无 BOM + LF）：

- **R1 — 文档勘误与阶段边界**：
  - 修正 `docs/implementation_plan.md` 与 `docs/walkthrough.md` 中 `docs/PROTOCOL.md` 的行数记录（`1058 行` → `1057 行`）。
  - 严格停留在阶段 1a 边界内，未提前实现阶段 1b+ 模块（`auth.js`、`credits.js`、`adapter.js`、`cn.js`、`intl.js`、`cli.js`、`main.js`、`pool/*`、`gateway/*`、`web/*`）。
- **R2 — 本地存储底座 `#core/storage/*`（`src/core/storage/`）**：
  - `src/core/storage/paths.js`：动态解析 `$WOOLGATHERING_HOME`（默认 `~/.woolgathering`），禁止路径穿越，提供 `platformDataDir()`、`readJsonFile()`、`writeJsonAtomic()`，以及基于当前进程 SID（`whoami /user`）的 Windows `icacls` 与 POSIX `0600`/`0700` 目录与文件权限收紧。
  - `src/core/storage/accounts.js`：`accounts.json` 账号元数据管理（`readAccountsState`/`listAccounts`/`getAccount`/`addAccount`/`updateAccount`/`removeAccount`），按需增删，单调不复用 `seq` 与读取时 `nextSeq` clamp，递归拒绝任何敏感凭据字段。
  - `src/core/storage/credentials.js`：`credentials.json` 凭据隔离存储（`hasCredential`/`getCredentialSummary`/`listCredentialSummaries`/`setCredential`/`updateCredential`/`deleteCredential`/`readCredentialSecret`），每次写入强制收紧宿主目录与文件 ACL，对外摘要与列表 API 绝不返回明文 `accessToken`/`refreshToken`。
  - `src/core/storage/settings.js`：`settings.json` 应用配置与 API Key 管理（默认 `127.0.0.1:3399`、`failover.autoSwitch: true`、`balanceIntervalMs: 60_000`、`tokenKeepaliveIntervalMs: 600_000`），SHA-256 哈希落盘与 `crypto.timingSafeEqual` 校验，区分宽容读取归一与严格写入校验。
- **R3 — 平台抽象层（`src/platforms/`）**：
  - `src/platforms/contract.js`：定义 `PlatformContract` 基类、`CAPABILITY_KEYS`、`REQUIRED_CONTRACT_METHODS`、带调用时机注释的契约方法、`validatePlatformContract()` 与 `assertPlatformContract()`（含 `capabilities.checkin === true` 时强制校验 `checkin()` 方法）。
  - `src/platforms/registry.js`：提供 `createPlatformRegistry()` 与默认共享注册表操作（`register`/`get`/`has`/`list`/`listInfos`/`unregister`），注册时自动校验契约并支持显式 `{ replace: true }`。
- **R4 — WorkBuddy 无状态协议与目录搬运（`src/platforms/workbuddy/shared/`）**：
  - `src/platforms/workbuddy/shared/sse/{sse,endings,recovery}.js`：从 `dsh-workbuddy-dev/custom/src/llm/` 无耦合搬运 SSE 帧解析、8 步 `classifyEnding()` 终止分类与 `RECOVERY_ROUNDS=1` 断流续写工具。
  - `src/platforms/workbuddy/shared/sse/openai-input.js`：全新实现标准 OpenAI `messages` 规范化入口（未搬运或改造 DSH 专用的 `wire.js`）。
  - `src/platforms/workbuddy/shared/catalog/{catalog,availability,busy,catalog-cache,model-prefs,official-list}.js`：从 `dsh-workbuddy-dev/custom/src/catalog/` 搬运并解耦改造，全部切换至 `#core/storage/paths` 与 `#core/http/client`，彻底消除 `$DSH_HOME`/`~/.dsh` 读取。
- **R5 — 自动化单测套件（`test/*.test.mjs`）**：
  - `test/core.test.mjs`（6 条）：原阶段 0 工具与脱敏单测 + `src/core/` 静态/动态反向导入边界守卫 + UTF-8 无 BOM/LF 编码守卫 + 零第三方依赖/无 `wire.js`/无 `$DSH_HOME` 守卫。
  - `test/storage.test.mjs`（5 条）：`paths`、`accounts`、`credentials`（含 `__proto__` 原型键安全回归）、`settings` 全功能与真机 Windows SID `icacls` + PowerShell `Get-Acl` SDDL 校验。
  - `test/platforms.test.mjs`（2 条）：`PlatformContract` 契约校验与 `registry` CRUD/替换/顺序校验。
  - `test/workbuddy-sse.test.mjs`（4 条）：`sse`、`endings`、`recovery` 与 `openai-input` 全路径校验。
  - `test/workbuddy-catalog.test.mjs`（7 条）：`catalog`、`catalog-cache`、`availability`、`busy`、`model-prefs`、`official-list` 与零 DSH 引用静态检查。

---

### 二、关键设计说明

#### 1. 为什么用 `openai-input.js` 替代 DSH 专用 `wire.js`
- `wire.js` 绑定 DSH 内部 message part 模型与工具编排格式；`woolgathering` 网关直接面向标准 OpenAI Chat Completions，因此新建独立的 `openai-input.js`，保持 `src/` 中不存在 `wire.js`。
- `sanitizeSystem()` 精确保留 WorkBuddy CN 网关防 `11128` 的两项指纹替换（`DeepSeek Harness` → `this harness` 与工作区相对路径说明换行），并在遇到空 `system`/`developer` 消息或缺失首条 `system` 消息时自动剥除空项并注入 `NEUTRAL_SYSTEM_PROMPT`（`'You are a helpful assistant.'`）。
- 对非数组或非对象元素直接抛出 `TypeError`，不修改调用方入参，同时安全折叠文本分片（杜绝 `String(null)` 产生 `'null'`）、透传 `image_url` 多模态分片、保留 `tool_calls`（`content: null`）与 `tool` 角色消息，并仅在 `reasoning_content` 非空时保留该字段。

#### 2. Windows `whoami /user` SID + `icacls` + SDDL 权限收紧与存储安全
- 在提权或域环境下 `%USERNAME%` 可能失真，因此 `currentWindowsSid()` 通过 `whoami /user /fo csv /nh` 解析当前进程用户 SID（`*S-1-5-...`），并对目标路径先做 `path.resolve()` 规整以规避末尾反斜杠触发 `icacls` 解析异常。
- `writeJsonAtomic()` 在写入凭据时采用「先锁目录 ACL → 同目录创建临时文件并立即收紧临时文件 ACL → 原子 `renameSync` → 落盘后再次校验 ACL」流程，消除重命名前后的权限敞口；单测同时验证 `icacls` 显式授权（`(OI)(CI)(F)` / `(F)`、无 `(I)` 继承项）及 `Get-Acl` SDDL 受保护 DACL（`D:P` 含当前用户 SID、无 `ID` 继承 ACE）。
- `accounts.js` 通过 `readAccountsState()` 对 `nextSeq` 做 `Math.max(storedNextSeq, maxExistingSeq + 1, 1)` 钳位，保证删除甚至清空账号后序号永不回退复用，并递归扫描任意层级拒绝 `accessToken`/`refreshToken`/`token`/`secret`/`password`/`apiKey`/`authorization`/`x-refresh-token` 等敏感字段；`settings.js` 使用 `crypto.timingSafeEqual` 验证 SHA-256 哈希后的 API Key。

#### 3. `catalog/*` DI 解耦与多账号 v2 台账
- 阶段 1a 尚未引入阶段 1b 的 `auth.js` 与 `cn.js`/`intl.js`，因此 `catalog.js`、`availability.js` 与 `busy.js` 通过依赖注入参数（`freshToken`/`token`/`accountIdOf`/`chatRoutes`）解耦上游认证与区域路由，且 `fetchModelEntries()` 在并发请求 `/console/enterprises/personal/models` 与 `/v3/config` 前仅调用一次 `freshToken`。
- 为支撑后续多账号额度池，将 `availability-${regionId}.json` 与 `official-${regionId}.json` 升级为按 `account` 键隔离的 **v2 台账**，并在读写路径中透明迁移旧版 v1 单账号文件且绝不覆盖其他账号数据；同时完整透传 `options.dir` 以便测试与多实例隔离。
- `classifyProbe()` 保留全部错误码判别不变量：精确区分 `11102 service info not found`（`dead`，模型不存在）与 `11102 authorized users` / `11158`（`denied`，账号级无权限），以及 CN（`messages: []`）与 INTL（`[{ role: 'system', content: '' }], max_tokens: 1`）的探测体差异。

#### 4. 严格 `src/core/` 架构边界与工程红线
- `test/core.test.mjs` 通过递归扫描 `src/core/` 下全部 `.js`/`.mjs` 文件，同时拦截静态 `import/from` 与动态 `import(...)` 对 `#platforms/*`、`#gateway/*`、`#web/*` 或相对路径的跨层引用。
- 仓库保持零第三方依赖、`package.json` 原生 ESM、全量 UTF-8 无 BOM + LF 换行，以及 `src/core/storage/` 与 `src/platforms/workbuddy/shared/catalog/` 零 `$DSH_HOME` / `dsh-workbuddy` 引用。

---

### 三、怎么验证（可复现命令与结果）

环境：Windows + Node `v24.22.0`，在 `E:\1\woolgathering` 下执行：

```powershell
# 全量原生单元测试（5 个测试文件，24/24 通过）
node --test test/*.test.mjs
```

分文件覆盖与结果：
- `test/core.test.mjs`：**6/6 通过**（HTTP 信封/JWT 工具、请求异常、日志脱敏、`src/core/` 动静态边界、UTF-8 无 BOM+LF 编码、零依赖/无 `wire.js`/无 `$DSH_HOME`）
- `test/storage.test.mjs`：**5/5 通过**（`$WOOLGATHERING_HOME` 原子写与 Windows SID `icacls`+SDDL 实测、账号单调 `seq` 与递归防泄露、凭据摘要隔离与 `__proto__` 原型键安全、设置校验与 `timingSafeEqual` API Key）
- `test/platforms.test.mjs`：**2/2 通过**（`PlatformContract` 契约/条件 `checkin` 校验、注册表 CRUD 与 `replace` 语义）
- `test/workbuddy-sse.test.mjs`：**4/4 通过**（`readSse` 帧解析与 reader 释放、8 步 `classifyEnding`、`recovery` 工具、`openai-input` 规范化与无 `wire.js`）
- `test/workbuddy-catalog.test.mjs`：**7/7 通过**（`catalog` 单次 `freshToken` 并发拉取/合并、`catalog-cache` 易变字段剥离与 7 天 TTL、`availability` CN/INTL 探测与 v2 隔离/v1 迁移、`busy` 50s 缓存与容错、`model-prefs`、`official-list` v2 隔离/v1 迁移、零 DSH 引用检查）

---

### 四、阶段 1a 验收核对

- [x] `docs/PROTOCOL.md` 行数勘误已同步更新至 `docs/implementation_plan.md` 与 `docs/walkthrough.md`（`1057` 行）
- [x] `#core/storage/*`（`paths`、`accounts`、`credentials`、`settings`）就绪，Windows 实测 `icacls` + `Get-Acl` SDDL 仅授权当前进程 SID
- [x] `src/platforms/contract.js` 与 `src/platforms/registry.js` 就绪，能力声明与契约校验完整
- [x] `src/platforms/workbuddy/shared/sse/{sse,endings,recovery,openai-input}.js` 就绪，无 `wire.js`
- [x] `src/platforms/workbuddy/shared/catalog/{catalog,availability,busy,catalog-cache,model-prefs,official-list}.js` 就绪，全部切换至 `#core/storage/*`、完成 DI 解耦与 v2 多账号隔离
- [x] `node --test test/*.test.mjs` 全绿（24/24），零第三方依赖，全量 UTF-8 无 BOM + LF，`src/core/` 架构边界与零 `$DSH_HOME` 守卫通过
- [x] 已在阶段 1a 收口并等待验收，未跨越进入阶段 1b（`auth`/`credits`/`adapter`/`cn.js`/`intl.js`/`cli.js` 等均未提前实施）

---

## 阶段 1b：WorkBuddy 有状态协议层、独立双平台、CLI 与外部引用清理

### 一、完成了什么

在 `E:\1\woolgathering\` 完成了阶段 1b 全部交付物（纯 Node.js 24 原生 ESM、零第三方依赖、全量 UTF-8 无 BOM + LF，严格停在阶段 2 边界前）：

- **R1 — 阶段 1a 评审建议落盘与全仓静态守卫**：
  - 修改 `src/core/http/client.js` 第 4 行注释，移除 `dsh-workbuddy-dev` 字样，改为 `* Ported from the WorkBuddy DSH plugin's HTTP helpers (zero harness coupling).`。
  - 扩充 `test/core.test.mjs`，对全部 `src/` 与 `scripts/` 执行零 `DSH_HOME` / `dsh-workbuddy` / `.dsh` 检查，新增零外部绝对路径守卫（精确避开 `https://` 与 `\n`/`\t`/`\r` 转义误报），并校验 Phase 2 目录（`src/core/pool`、`src/gateway`、`src/web`、`src/main.js`）未提前创建。
- **R2 — WorkBuddy 认证与解耦保活（`src/platforms/workbuddy/shared/auth.js`）**：
  - 集成 `#core/http/client`、`#core/logger`、`#core/storage/accounts`、`#core/storage/credentials`、`#core/storage/paths`（`woolgatheringHome`）、`#core/storage/settings` 与 `model-prefs`。
  - 实现 10 分钟软异步 / 18 分钟硬同步保活、`refreshInFlight` 单飞去重、`authGeneration` / `bumpAuthGeneration` 与 `$WOOLGATHERING_HOME` 漂移防串写、11217 登录轮询、`pendingRefreshCount()` / `awaitPendingRefreshes()` 刷新同步，以及 Windows `cmd /c start "" "<url>"`（`windowsVerbatimArguments: true`）浏览器拉起。
- **R3 — WorkBuddy 额度与签到（`src/platforms/workbuddy/shared/credits.js`）**：
  - 集成 `#core/http/client`、`#core/logger`、`#core/storage/*` 与解耦 `freshToken()`，实现 `fetchCredits`、`fetchCheckinStatus`（固定 `/v2/billing/meter/checkin-activity-status`）、`claimDailyCheckin`（`10001`/`1001`、`1002`/`1003` 与 HTTP 401 强制续期单次重试）。
- **R4 — WorkBuddy LLM 适配器（`src/platforms/workbuddy/shared/adapter.js`）**：
  - 直接复用阶段 1a 的 `#platforms/workbuddy/shared/sse/{sse,endings,recovery,openai-input}` 与 `#platforms/workbuddy/shared/catalog/*`，完整移除 `wire.js`、`ctx.get('attachments')` 与临时文件落盘耦合。
  - 保留全部必需语义头、`chatRoutes()` 主备回退、`11128` 本地会话轮换、`401/403` 强制续期（跳过 `11158`/`11102`/`11128`）、`RECOVERY_ROUNDS = 1` 自动续写、严格 429 判定顺序与 `6004` `resetAt` 毫秒时间戳解析，以及 `11102` 纯下架与权限拒绝分流。
- **R5 — 平台抽象封装、独立双平台、内置注册、CLI 与验证脚本清理**：
  - `src/platforms/workbuddy/shared/platform.js`：实现 `WorkBuddyPlatform extends PlatformContract` 与 `createWorkBuddyPlatform(config)`，按 `(accountId, dataDir)` 隔离 `WorkBuddyAdapter` 实例，支持 `chat({ stream: true | false })`（含 `toolCalls` 聚合与失败抛 `LlmError`）、`resolveModel` 顶层字段映射、`classifyError`（保留 `MODEL_DENIED`）、`probeModel`、`logout`、`status` 与 `getBusyLevels`。
  - `src/platforms/workbuddy/cn.js` & `src/platforms/workbuddy/intl.js`：拆分为完全独立的国内版（`workbuddy-cn`）与国际版（`workbuddy-intl`），互不导入，各自独立通过 `assertPlatformContract()`。
  - `src/platforms/index.js`：导出 `BUILTIN_PLATFORMS` 与 `registerBuiltinPlatforms()`，导入即向默认注册表注册 `workbuddy-cn` 与 `workbuddy-intl`。
  - `src/cli.js`：实现 `parseCliArgs()`、`runCli()` 及 Windows 兼容的 `pathToFileURL(resolve(process.argv[1])).href` 入口守卫，支持 `platforms`、`account list|add|login|logout|remove|refresh`、`credits [id]`、`checkin <id>` 与 `models <id> [--refresh]`，全程经 `redactSecrets()` 脱敏并在退出前等待 `awaitPendingRefreshes()`。
  - `scripts/verify-adapter.mjs`：彻底移除 `DSH_HOME`、`DSH_WORKBUDDY_SRC`、`DSH_CREDS_PATH` 与 `.dsh` 引用，改为导入 `#platforms/index`、`getPlatform`、`WorkBuddyAdapter`、`#core/storage/*` 与 `#core/logger`，支持 `--mock`（隔离临时 `$WOOLGATHERING_HOME`）与本地 `$WOOLGATHERING_HOME` live 模式，并保留 `assertNoTokenLeak()` 自检。
- **新增自动化单元测试（4 个测试文件 + `core.test.mjs` 扩充）**：
  - `test/workbuddy-auth-credits.test.mjs`（6 条，含 `refreshInFlight` `generation` + `$WOOLGATHERING_HOME` 隔离回归测试）
  - `test/workbuddy-adapter.test.mjs`（3 条）
  - `test/workbuddy-platforms.test.mjs`（3 条）
  - `test/cli.test.mjs`（4 条）

---

### 二、关键设计说明

#### 1. 解耦保活（10 分钟软异步 / 18 分钟硬同步）与并发防串写
- `credentials.json` 中的 `updatedAt` 严格语义化为**最近一次令牌签发或续期时间戳**，读取与余额轮询不再改写 `updatedAt`。
- `freshToken()` 按 `age = now - secret.updatedAt` 分三段处理：
  - `< 10m`（可由 `options.softKeepaliveMs` / `settings.refresh.tokenKeepaliveIntervalMs` 覆盖）：零网络请求直接返回当前 `accessToken`；
  - `10m–18m`（软过期）：立即返回当前 `accessToken`（零首字延迟阻塞），并异步触发一次单飞 `refreshAccount(..., { rotate: true })`，进程退出前可通过 `awaitPendingRefreshes()` 安全刷盘；
  - `> 18m`、`jwtExpired` 或缺失 `updatedAt`（硬过期）：同步等待单飞 `refreshAccount` 完成后返回新令牌。
- `refreshInFlight` 按 `${expectedHome}\0${accountId}\0${generation}` 分键单飞，既将同目录同代际并发续期合并为一次上游请求，又在退出重登或切换 `$WOOLGATHERING_HOME` 时与旧的在途续期彻底隔离；同时 `authGeneration` 与 `woolgatheringHome()` 漂移校验确保旧的在途续期或登录轮询结果绝不写回。

#### 2. 额度精确优先级与国际版签到隔离
- `credits.js` 使用 `optionalPreciseNumber()` 实现 `CycleCapacityRemain`（含 `*Precise`）优先于 `CapacityRemain`：显式 `0` 或 `'0'` 保留为 `0`，绝不回落至 `CapacityRemain`。
- 签到状态固定请求 `/v2/billing/meter/checkin-activity-status`（`CHECKIN_STATUS_PATH`），`fetchCredits`/`fetchCheckinStatus`/`claimDailyCheckin` 均内置单次 HTTP 401 强制续期重试；签到成功/已签/未激活仅在 `accounts.json` 记录 `lastCheckinDay` 与 `meta.lastCheckin`，绝不改写 `credentials.json`。
- `checkinSupported(config)` 严格依据 `config?.capabilities?.checkin === true`，因此 `workbuddy-intl` 在 `fetchCheckinStatus` 与 `claimDailyCheckin` 时零网络请求直接返回 `{ supported: false }`。

#### 3. 适配器 429 判定顺序、`6004` `resetAt`、`11102` 分流与每会话 `sessionId`
- `requestFailure()` 严格保持 429 检查顺序：`6020` 排队（`RATE_LIMIT`）→ `模型繁忙`（`RATE_LIMIT`）→ `14018`（`QUOTA`）→ `6004` / 频率超限（`RATE_WINDOW_EXCEEDED`）→ 通用回落。对 `6004` 额外通过 `parseResetAt()` 解析 `UTC+8`/`GMT+08:00`/ISO 8601 重置时间并挂载 `error.resetAt` 与 `error.failure.resetAt`，同时完整保留原错误文案与 `code`。
- `httpErrorCode()` 与 `rememberUnusable()` 先识别 `11158` 与含 `authorized users` / `unauthorized` 的权限型 `11102`（映射为 `MODEL_DENIED` 并写入当前账号 `denied` 台账），再识别纯 `11102 service info not found`（映射为 `MODEL_NOT_FOUND` 并写入 `dead` 台账）；同时 `403` 若命中 `11158`/`11102`/`11128` 则跳过强制续期，避免无效刷新。
- `stream(options)` 优先采用调用方传入的 `options.sessionId`，驱动 `prompt_cache_key`、`X-Session-ID`、`X-Conversation-ID` 与确定性 `X-Conversation-Message-ID`/`X-Request-ID`；发生 `11128` 渠道拒绝时仅在局部变量旋转 `roundSessionId`，绝不污染适配器默认 `this.sessionId` 或其他并发会话。

#### 4. 双平台独立拆分、统一抽象封装与 CLI 安全防线
- `workbuddy-cn`（`.cn` + `copilot.tencent.com`、`loginPlatform: 'workbuddy'`、`checkin: true`、`freeProbe: true`、`hasBusy: true`）与 `workbuddy-intl`（`.ai`、无独立 `chatEndpoint`、`loginPlatform: 'workbuddy-ai'`、`User-Agent: WorkBuddy/5.5.2 WorkBuddy AI/5.5.2 CLI/5.5.2`、`checkin: false`、`freeProbe: false`、`hasBusy: false`）各自独立组装 `WorkBuddyPlatform`，无任何交叉导入。
- `WorkBuddyPlatform` 为每个 `(accountId, dataDir)` 维护独立 `WorkBuddyAdapter`；`classifyError()` 归一化 `LlmError`、`{ status, body }` 与通用网络错误，保留 `MODEL_DENIED`（`switchAccount: true, retryable: false`）。
- `src/cli.js` 在 `account remove` 强制要求 `--yes` 且先调用 `bumpAuthGeneration` 再清凭据与账号；`credits` 在省略 `[id]` 时实行单号错误隔离并严格按 `${platform}/${creditUnit}` 分组汇总（绝不跨平台/跨单位相加）；全部标准输出、错误输出与日志均经 `redactSecrets()` 清洗，绝不输出明文 token。

---

### 三、怎么验证（可复现命令与离线 + 真实线上实测结果）

> 说明：阶段 1b 除 40/40 离线单测与 `--mock` 验证外，已在**独立隔离的临时 `$WOOLGATHERING_HOME`** 中（只读借用本地 `accessToken` 并剥离 `refreshToken`，绝不触发轮换或修改 DSH 凭据）完成了全链路**真实线上实测**。

环境：Windows + Node `v24.22.0`，在 `E:\1\woolgathering` 下执行：

```powershell
# 1. 全量原生单元测试（9 个测试文件，40/40 通过）
node --test test/*.test.mjs

# 2. 清理后的独立适配器离线模拟验证（通过，13ms，6 chunks，零 token 泄露）
node scripts/verify-adapter.mjs --mock
```

分文件测试结果（共 40 条全部通过）：
- `test/core.test.mjs`：**6/6 通过**（核心工具、脱敏、`src/core/` 动静态边界、UTF-8 无 BOM+LF 编码、零依赖/无 `wire.js`/Phase 2 停线、全仓 `src/` + `scripts/` 零 DSH 引用与零外部绝对路径守卫）
- `test/storage.test.mjs`：**5/5 通过**（`$WOOLGATHERING_HOME` 原子写与 Windows SID `icacls`+SDDL 校验、账号单调 `seq`、凭据隔离与原型键安全、配置与 `timingSafeEqual` API Key）
- `test/platforms.test.mjs`：**2/2 通过**（`PlatformContract` 与平台注册表 CRUD）
- `test/workbuddy-sse.test.mjs`：**4/4 通过**（SSE 帧解析、`classifyEnding`、`recovery` 与 `openai-input`）
- `test/workbuddy-catalog.test.mjs`：**7/7 通过**（目录拉取合并、缓存、可用性 v2 台账、繁忙度、模型开关、官方清单 v2 与零 DSH 静态检查）
- `test/workbuddy-auth-credits.test.mjs`：**6/6 通过**（10m/18m 解耦保活、单飞、`logout` 代际与 `$WOOLGATHERING_HOME` 漂移撤销、`refreshInFlight` `generation` + `$WOOLGATHERING_HOME` 隔离回归测试、`11217` 登录轮询、`CycleCapacityRemain` 优先级、401 单次重试与 `workbuddy-intl` 签到门控）
- `test/workbuddy-adapter.test.mjs`：**3/3 通过**（严格 429 顺序与 `6004` `resetAt`、`11102`/`11158` 分流、语义头与 `sanitizeSystem` 复用、并发 `options.sessionId` 隔离、`11128` 路由回退、`403`/`401` 续期分流与 `RECOVERY_ROUNDS`）
- `test/workbuddy-platforms.test.mjs`：**3/3 通过**（`workbuddyCn`/`workbuddyIntl` 独立契约与不互导、默认注册表注册、`resolveModel`、`chat` 流式/非流式 `toolCalls` 聚合与抛错、`classifyError` 含 `MODEL_DENIED` 与按账号适配器隔离）
- `test/cli.test.mjs`：**4/4 通过**（`parseCliArgs`、`platforms`、`account list|add|login|logout|remove|refresh`、`credits` 故障隔离与跨平台/跨单位分组、`checkin` CN vs INTL、`models --refresh`、Windows/POSIX 子进程入口与零 token 泄露）

真实线上链路实测结果（独立临时 `$WOOLGATHERING_HOME`，只读借用 `accessToken`，零凭据泄露，测试后自动清理）：
- `node src/cli.js platforms`：准确列出 `workbuddy-cn`（`checkin=on, freeProbe=on, hasBusy=on`）与 `workbuddy-intl`（`checkin=off, freeProbe=off, hasBusy=off`）。
- `node src/cli.js account add --platform workbuddy-cn --label live-verify --no-login`：生成账号 `workbuddy-cn-1`，`account list` 摘要零明文 token。
- `node src/cli.js credits`（真实 `/v2/billing/meter/get-user-resource`）：解析成功（`remaining≈1450, daily≈720`，精确到 2 位小数），按 `workbuddy-cn/credits` 分组汇总（验证重写后的 `credits.js` 与 `optionalPreciseNumber` 精确小数及 `CycleCapacityRemain` 优先级）。
- `workbuddy-cn.getCheckinStatus()`（真实 `/v2/billing/meter/checkin-activity-status`）：返回 `{ supported: true, ok: true, active: true, todayCheckedIn: true, streakDays: <N>, dailyCredit: 100, todayCredit: 100, activityName: "Buddy应用" }`。
- `node src/cli.js models workbuddy-cn-1`（真实 `/console/enterprises/personal/models` + `/v3/config`）：成功拉回 **26 个真实模型**（含实时倍率、上下文窗口与模态，如 `hy4std`、`deepseek-v4.1-flash`、`glm-5.4`、`glm-5.3`、`kimi-k3.1-pro` 等）。
- `node scripts/verify-adapter.mjs`（真实流式推理，`glm-5.3`）：用时 `1116ms`，收到 `5` 个 chunk，`usage: { inputTokens: 25, outputTokens: 3, reasoningTokens: 2 }`，文本 `"你好"`，零 token 明文泄露。
- `workbuddy-cn.chat({ stream: false, sessionId: 'sess-e2cf695ce3674cab', model: 'glm-5.3' })`（真实非流式 + 自定义每会话 `sessionId`）：成功返回 `responseId: "1583c209d2c678849e12e69051453970"`，`content: "OK"`，`stopKind: "stop"`，`usage: { inputTokens: 25, outputTokens: 2 }`。
- `node src/cli.js account remove workbuddy-cn-1 --yes`：干净删除账号及凭据。

---

### 四、阶段 1b 验收核对

- [x] `src/core/http/client.js` 注释已清理，全仓 `src/` 与 `scripts/` 通过零 `DSH_HOME`、`dsh-workbuddy`、`.dsh` 与零外部绝对路径静态守卫
- [x] `src/platforms/workbuddy/shared/{auth,credits,adapter,platform}.js` 就绪，10m 软异步 / 18m 硬同步保活、`CycleCapacityRemain` 优先级、`checkin-activity-status`、429 判定顺序 + `resetAt`、`11102` 分流与每会话 `sessionId` 全部验证通过
- [x] `src/platforms/workbuddy/cn.js` 与 `intl.js` 完全独立拆出且通过 `assertPlatformContract()`，并通过 `src/platforms/index.js` 统一注册
- [x] `src/cli.js` 完成全部账号/额度/签到/模型 CLI 命令，零明文 token 泄露
- [x] `scripts/verify-adapter.mjs` 完成去 DSH 清理并通过 `--mock` 与真实线上推理双自检
- [x] 阶段 1b 全链路真实线上验证通过（`cli.js credits` / `models` / `getCheckinStatus` / 流式与非流式自定义 `sessionId` 推理 / `account remove`）
- [x] `node --test test/*.test.mjs` 全绿（**40/40**），全量 UTF-8 无 BOM + LF，零第三方依赖
- [x] 已在阶段 1b 收口并停在阶段 2 边界前等待验收（`src/core/pool/`、`src/gateway/`、`src/web/`、`src/main.js` 均未创建）


---

## 阶段 2：按单位分组的额度池、自动签到联动、选优冷却与会话亲和

### 一、完成了什么

在 `E:\1\woolgathering\` 严格遵守 `src/core/` 零反向依赖原则（绝不导入 `#platforms/*`，平台通过 `getPlatform` 依赖注入）落地了阶段 2 全部交付物，并严格停在阶段 3 边界前（`src/gateway/`、`src/web/`、`src/main.js` 均未创建）：

- **`src/core/pool/affinity.js`（会话级亲和 30 分钟 LRU）**：
  - `computeAffinityKey({ apiKeyId, model, system, messages })`：按 `(apiKeyId, model, sha256(system + '\0' + firstUserMessage))` 生成确定性会话键。
  - `SessionAffinityStore`（默认 30 分钟 TTL、上限 1000 条 LRU）：同账号续绑保留原 `sessionId`（吃满服务端 `prompt_cache_key`）；切到新账号时自动生成全新 `sessionId` 防止跨账号串会话；支持 `invalidateAccount()` 与过期清理。
- **`src/core/pool/failover.js`（选优、冷却与模型权限过滤策略）**：
  - `clampCooldownUntil(resetAtMs, now)`：将 `6004` 重置时间安全封顶在 `(now, now + 24h]`，缺省或无效时间兜底 `10 分钟`。
  - `parseModelTarget(rawModel, knownPlatforms)`：裸名为默认主路径，仅当前缀命中已注册平台 ID 时解析为 `{ platformId, modelId }`。
  - `selectAccount(candidates, options)`：排除未启用/未登录/已尝试/已耗尽/冷却中/已知零余额（`ok && remaining <= 0`）/模型无权限账号；按 **粘性优先（含冷却过期后自动切回）→ 第一梯队余额降序 → 第二梯队余额未知降级兜底** 排序，并严格尊重 `autoSwitch: false`。
- **`src/core/pool/credit-pool.js` & `src/core/pool/index.js`（分组额度池与自动签到联动）**：
  - `CreditPool` / `createCreditPool({ getPlatform, ... })`：
    - 严格按 `${platform}/${unit}` 分组统计，不同平台或单位绝不混加；检测单账号多单位包裹时置 `mixedUnits: true` 并打告警日志。
    - `refresh({ force, accountId })`：默认 60s TTL（读自 `settings.refresh.balanceIntervalMs`）、单飞 `inFlight` 去重、每账号独立 `try/catch` 故障隔离；未登录或停用账号零网络请求；余额恢复 `remaining > 0` 时自动解除 `exhausted` 标记。
    - `runAutoCheckin(reason)` / `claimCheckin(accountId, reason)`：跳过不支持签到的平台（如 `workbuddy-intl`，返回 `{ supported: false }`），记录 `lastClaimAt` / `lastClaimResult` / `lastClaimReason`，**签到完成后立即强制刷新额度池**。
    - `start()` / `stop()`：启动 60s 周期刷新、启动延迟签到与本地午夜定时签到（全部 `.unref?.()` 不阻塞进程退出）。
    - 提供 `markExhausted`、`setCooldown`、`clearAccountState`、`markModelDenied`、`recordActive`、`recordSwitch`（保留最近 20 条 `history`）及 `pickAccount` / `pickForFailover`。
- **`src/cli.js`（阶段 2 CLI 扩展）**：
  - 新增 `pool [--json]`（展示按 `${platform}/${unit}` 分组的汇总、各账号余额/状态与支持平台的签到情况，国际版自动隐藏签到字段）。
  - 扩展 `checkin <id|--all>`（支持 `--all`/`all` 批量签到并在签完后立即输出刷新后的分组汇总）。
- **测试与边界守卫更新**：
  - 新增 `test/pool.test.mjs`（5 条综合单测，覆盖 `affinity`、`failover`、`credit-pool` 分组/隔离/单飞/TTL/单位混杂告警、自动签到联动刷新与耗尽恢复，以及 CLI `pool` / `pool --json` / `checkin --all`）。
  - 更新 `test/core.test.mjs` 停线守卫至阶段 3（校验 `src/gateway`、`src/web`、`src/main.js` 均未创建）。

---

### 二、怎么验证（离线单测 + 4 账号真实线上聚合实测）

环境：Windows + Node `v24.22.0`，在 `E:\1\woolgathering` 下执行：

```powershell
# 1. 全量原生单元测试（10 个测试文件，45/45 全部通过）
node --test test/*.test.mjs
```

**真实多账号线上聚合实测**（隔离临时 `$WOOLGATHERING_HOME`，只读借用本地 4 个国内槽位 `accessToken` 并剥离 `refreshToken`，另挂 1 个未登录 `workbuddy-intl` 账号，零凭据泄露，测试后自动清理；以下精确余额与连续天数已做量级脱敏）：
```text
[workbuddy-cn/credits] 总计≈11800 credits (daily≈9500) | 就绪 4/4
  - workbuddy-cn-1 (国内槽位1) | status=ready | ≈1450 credits | 签到=已签到
  - workbuddy-cn-2 (国内槽位2) | status=ready | ≈3600 credits | 签到=已签到
  - workbuddy-cn-3 (国内槽位3) | status=ready | ≈3500 credits | 签到=已签到
  - workbuddy-cn-4 (国内槽位4) | status=ready | ≈3300 credits | 签到=已签到
[workbuddy-intl/credits] 总计=0 credits (daily=0) | 就绪 0/1
  - workbuddy-intl-5 (海外占位(未登录)) | status=logged_out | — (未登录)
```

---

### 三、阶段 2 验收核对

- [x] `src/core/pool/{affinity,failover,credit-pool,index}.js` 就绪，且通过 `src/core/` 零反向依赖守卫
- [x] CLI `pool` / `pool --json` 能按 `${platform}/${unit}` 打印所有账号余额与各分组总额（实测 4 个真实国内账号聚合 `≈11800 credits`），且 `pool --json` 具有固定 schema 契约单测
- [x] 单账号多单位混杂时（`mixedUnits: true`）不污染 `group.total`，单列进 `group.mixedAccounts` 并打告警日志
- [x] 单账号 API 故障或未登录时，其余账号仍正常聚合显示（失败隔离）
- [x] 启动/午夜/手动签到后立即强制刷新池子并自动清除已恢复账号的 `exhausted` 标记，失败原因记录进 `lastClaimReason`
- [x] 国际版（`capabilities.checkin === false`）不发签到请求且面板/CLI 不显示签到状态
- [x] 不同平台或不同单位的额度严格分组、绝不相加
- [x] `node --test test/*.test.mjs` 全绿（**45/45**），全量 UTF-8 无 BOM + LF，零第三方依赖，严格停在阶段 3 边界前


---

## 阶段 3：OpenAI 兼容网关（原生 HTTP、鉴权限流、Retry + Failover）

### 一、完成了什么

严格遵循先写契约再编码的节奏，在 `E:\1\woolgathering\` 完成了阶段 3 全部交付物（纯 Node.js 原生 `node:http`、零第三方依赖、全 UTF-8 无 BOM + LF，并严格停在阶段 4 边界前：`src/web/` 尚未创建）：

- **`docs/GATEWAY_API.md`（对外契约锁定）**：
  - 完整定义 `GET /health`、`GET /v1/models`（默认裸名严格去重，可选 `?include_prefixed=1`）、`POST /v1/chat/completions`（流式 SSE、非流式、`reasoning_content`、`tool_calls`、每请求固定唯一 `id` 与 `created`），以及全量内部错误码 → 标准 OpenAI `{"error":{"message","type","param","code"}}` 映射表。
- **`src/gateway/`（5 个模块）**：
  - `openai-wire.js`：`createCompletionMeta`（每请求唯一 `chatcmpl-*` `id` 与 `created`）、`validateChatRequest`、`formatSseChunk`、`formatNonStreamCompletion`、`formatOpenAiUsage`、`mapFinishReason`、`openAiError` 与 `mapClassifiedErrorToOpenAi`（脱敏且绝不泄露上游 WorkBuddy `{ code, msg }` 格式）。
  - `auth.js`：Bearer API Key 鉴权（SHA-256 + `crypto.timingSafeEqual`）与每 Key 60 秒滑动窗口 RPM 限流（超限返回 `429` + `Retry-After`）。
  - `router.js`：
    - `executeChatStream`：接入 `CreditPool`、`SessionAffinityStore` 与 `parseModelTarget`，严守 **红线 4（`emittedAnyChunk` 后绝不重试/切号）**：
      - `QUOTA`（`14018`）/ `RATE_WINDOW_EXCEEDED`（`6004`）/ `MODEL_DENIED`（`11158` 及权限型 `11102`）→ 首 chunk 前同 `${platform}/${unit}` 组立即换号（0 延迟）；
      - 纯 `MODEL_NOT_FOUND`（`11102 service info not found`）→ 触发后台目录刷新并**直接返回 404，绝不换号**；
      - `RATE_LIMIT`（`6020` / 模型繁忙）与 `TRANSPORT` → 首 chunk 前可中止退避重试（补齐脱离 DSH 后缺失的 `dsh-llm-retry`）。
    - `listMergedModels`：跨平台多账号并行拉取（单号异常隔离），默认按裸名严格去重不返回重复 ID。
  - `server.js`：纯 `node:http` 服务端，强制回环绑定（`127.0.0.1` / `localhost` / `::1`，默认拒绝 `0.0.0.0`），延迟刷出 SSE 响应头确保首 chunk 前异常仍返回干净的非 2xx OpenAI JSON 错误体，并预留 `extraHandler` 供阶段 4 共用单端口挂载 Web UI 与管理接口。
  - `index.js`：网关模块统一导出。
- **`src/main.js` & `src/cli.js`（启动入口与 CLI API Key 管理）**：
  - `src/main.js`：导出 `startStandaloneApp()` 并在直接运行时优雅启动/收尾 `CreditPool` 与 `GatewayServer`。
  - `src/cli.js`：新增 `key list`、`key create --name <name> [--rpm <n>]`（明文仅展示一次）、`key revoke <id> --yes`，同步在 `package.json` 补全 `start` / `cli` 脚本。
- **测试与边界守卫**：
  - 新增 `test/gateway.test.mjs`（5 组综合集成测试），并将 `test/core.test.mjs` 停线守卫推进至阶段 4（确认 `src/web` 不存在）。

---

### 二、怎么验证（50/50 离线单测 + 真实 HTTP 端到端实测）

```powershell
# 全量原生单元测试（11 个测试文件，50/50 全部通过）
node --test test/*.test.mjs
```

**真实线上 HTTP 网关端到端实测**（隔离临时 `$WOOLGATHERING_HOME`，只读借用 2 个国内槽位 `accessToken` 并剥离 `refreshToken`，拉起真实 `startStandaloneApp` 监听 `127.0.0.1` 临时端口，零凭据泄露，测试后优雅关闭并清理）：
- `GET /health` → `HTTP 200`（`status: "ok"`，`ready: 2/2`）
- 无效 API Key 请求 `GET /v1/models` → `HTTP 401`（OpenAI `authentication_error / invalid_api_key`）
- 有效 API Key 请求 `GET /v1/models` → `HTTP 200`（返回 26 个去重模型，零重复 ID）
- `POST /v1/chat/completions`（`stream: false`，`glm-5.3`）→ `HTTP 200` 标准 `chat.completion` JSON（回复 `"你好"`，`finish_reason: "stop"`，`usage` 齐全）
- `POST /v1/chat/completions`（`stream: true`，`stream_options.include_usage: true`）→ `HTTP 200 text/event-stream`，所有 SSE 帧共享完全一致的 `id` 与 `created`，以 `data: [DONE]` 收尾，回复 `"OK"`
- 真实跨号切换演练：将当前活跃账号标为耗尽后发起请求 → 自动无感切换到另一真实账号并返回 `HTTP 200`（回复 `"OK"`）

---

### 三、阶段 3 验收核对

- [x] `docs/GATEWAY_API.md` 契约锁定，所有接口严格按 OpenAI 格式实现
- [x] `127.0.0.1` 回环强制守卫（拒绝 `0.0.0.0`）
- [x] API Key 鉴权（`401`）与每 Key 滑动窗口 RPM 限流（`429` + `Retry-After`）
- [x] `GET /v1/models` 跨平台严格去重，支持可选 `?include_prefixed=1`
- [x] `POST /v1/chat/completions` 同时支持非流式、流式 SSE（同请求每帧 `id`/`created` 严格一致）与 `tool_calls`
- [x] `14018` / `6004` / `11158` 首 chunk 前无感切号；纯 `11102` 绝不换号；`6020`/断流自动退避重试；首 chunk 后严格锁死绝不换号（红线 4）
- [x] `node --test test/*.test.mjs` 全绿（**50/50**），真实线上 HTTP 端到端通过，全量 UTF-8 无 BOM + LF，零第三方依赖，严格停在阶段 4 边界前


---

## 阶段 4：单端口原生 Web UI 与本地管理 API（含阶段 3 采样参数文档补齐）

### 一、完成了什么

1. **阶段 3 评审补充闭环**：
   - 核对确认 `openai-wire.js` → `router.js` → `WorkBuddyAdapter.buildBody()` 已完整将 `temperature`、`stop`、`max_tokens`、`reasoning_effort` 与 `tools` 透传给上游 `/v2/chat/completions`（其中 `temperature`/`stop` 仅显式传入时下发，`max_tokens` 未传回落目录声明，`reasoning_effort` 按模型支持档位回落，`top_p` 暂不透传），并在 `docs/GATEWAY_API.md` 补全了「采样参数与工具透传行为」说明。
2. **契约与多层本地安全防线（红线 2）**：
   - `docs/ADMIN_API.md`：锁定 `/admin/api/*` 全部管理端点、错误格式与静态路由安全契约。
   - `src/web/security.js`：
     - 严格 `Host` 回环校验（防 DNS Rebinding，拒绝非 `127.0.0.1`/`localhost`/`[::1]`）；
     - 每次启动生成 256-bit 进程内随机 Admin Token（永不落盘），访问 `GET /` 自动下发 `HttpOnly; SameSite=Strict` Cookie，同时支持 `X-Admin-Token` 头 + `crypto.timingSafeEqual` 校验；
     - 校验 `Origin`（禁止 `null`、跨站与跨端口）与 `Sec-Fetch-Site`，且 Cookie 写操作额外要求同源 `Origin` 或 `X-Requested-With: woolgathering-ui`；
     - 静态页面强制下发严格 CSP（`script-src 'self'`，零内联脚本）、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff` 与 `Referrer-Policy: no-referrer`。
3. **本地管理接口（`src/web/admin-api.js`）**：
   - 平台与额度池：`GET /admin/api/platforms`、`GET /admin/api/pool`（支持 `?refresh=1`）、`POST /admin/api/pool/refresh`、`POST /admin/api/pool/clear-state`、`POST /admin/api/checkin`。
   - 账号全生命周期：`GET /admin/api/accounts`、`POST /admin/api/accounts`（新增并默认启动登录轮询，登录成功后自动刷新池子）、`PATCH /admin/api/accounts/:id`、`POST /admin/api/accounts/:id/login`、`POST /admin/api/accounts/:id/logout`、`DELETE /admin/api/accounts/:id`（取消登录、清除 `credentials.json` 凭据、从 `accounts.json` 移除并清理池与亲和缓存）、`POST /admin/api/accounts/:id/checkin`（国内版签到并即时刷新；国际版返回 `supported: false` 不发网络请求）。
   - API Key 管理：`GET /admin/api/keys`（隐藏 `keyHash`）、`POST /admin/api/keys`（一次性返回明文）、`PATCH /admin/api/keys/:id`（启停）、`DELETE /admin/api/keys/:id`（撤销）。
   - 设置管理：`GET /admin/api/settings`、`PATCH /admin/api/settings`（拒绝非回环 `server.bindHost`，变更端口/地址时返回 `restartRequired: true`）。
   - **全端点零凭据泄露**：绝不返回 `accessToken`、`refreshToken` 或 `keyHash`。
4. **原生零框架 Web UI 与单端口集成**：
   - `src/web/static.js` & `src/web/index.js`：显式静态文件白名单（防路径穿越），通过 `extraHandler` 接入 `src/main.js`，与 OpenAI 网关共用 `127.0.0.1:3399` 单端口。
   - `src/web/public/{index.html,styles.css,app.js}`：纯原生 HTML/CSS/ESM（零外部 CDN/依赖、零动态 `innerHTML` 防 XSS），覆盖四大面板：
     - **额度池概览**：严格按 `${platform}/${unit}` 分组展示聚合总额/每日包/占比条、混单位隔离警示、最近 20 条切换日志及一键刷新/全签到/清冷却。
     - **账号管理**：可滚动账号列表、添加并展示登录链接（每 2.5 秒自动轮询登录完成状态）、启用/停用、退出/删除（带二次确认框），**国际版自动隐藏签到状态与签到按钮**。
     - **API Key**：创建密钥（一次性明文 + 一键复制 + `curl` 接入示例）、启用/禁用与撤销确认。
     - **系统设置**：回环地址白名单选择、端口、自动切号开关、轮询与保活间隔设置。
5. **测试与静态守卫更新**：
   - 新增 `test/web.test.mjs`（覆盖安全防线、静态 CSP/防穿越、管理 API 全 CRUD、CN/INTL 签到差异、删号清凭据、同端口建 Key 调网关与零 token 泄露）。
   - 更新 `test/core.test.mjs`：移除阶段 4 停线守卫，并将 UTF-8 无 BOM + LF 守卫扩展覆盖至 `src/web/public/*.{html,css}`。

---

### 二、怎么验证（53/53 离线单测 + 真实单端口全链路实测）

```powershell
# 1. 前端脚本语法校验
node --check src/web/public/app.js

# 2. 全量原生单元测试（12 个测试文件，53/53 全部通过）
node --test test/*.test.mjs
```

**真实单端口端到端实测**（隔离临时 `$WOOLGATHERING_HOME`，只读借用 1 个国内槽位 `accessToken` 并剥离 `refreshToken`，拉起真实 `startStandaloneApp` 监听本地临时回环端口，零凭据泄露，测完优雅关闭并清理）：
- 静态 UI：`GET /`、`GET /styles.css`、`GET /app.js` 均 `HTTP 200`，首页下发 `HttpOnly; SameSite=Strict` Cookie 与严格 CSP。
- 安全负向对照：非回环 `Host` → `403`；跨站 `Origin` → `403`；无 Token 访问 `/admin/api/pool` → `401`。
- 真实额度池：`POST /admin/api/pool/refresh` → `HTTP 200`（`readyCount: 1`，聚合余额 > 0，响应体零 token 泄露）。
- 国际版账号周期：`POST /admin/api/accounts`（`workbuddy-intl`）→ `201`；`POST .../checkin` → `supported: false`；`DELETE` → `removed: true`。
- 同端口建 Key 调真实网关：`POST /admin/api/keys` → `201` → 使用新明文 Key 调用同端口 `POST /v1/chat/completions`（`glm-5.3`，带 `temperature: 0.2` 与 `max_tokens: 32`）→ 真实返回 `HTTP 200`（`"OK"`，`finish_reason: "stop"`）→ `DELETE /admin/api/keys/:id` → `revoked: true`。

---

### 三、阶段 4 验收核对

- [x] `docs/GATEWAY_API.md` 补全采样参数与工具透传行为说明
- [x] `docs/ADMIN_API.md` 契约锁定，`src/web/security.js` 落实 Host / Origin / Sec-Fetch-Site / Admin Token / Cookie CSRF 多层防护
- [x] `src/web/admin-api.js` 与 `src/web/static.js` 单端口挂载进 `src/main.js`（默认 `127.0.0.1:3399`）
- [x] 原生零框架 Web UI 完成额度池分组展示、账号增删登录退出、国内/国际签到差异隐藏、API Key 一次性展示与系统设置
- [x] 删除账号彻底清除 `credentials.json` 凭据与 `accounts.json` 记录并同步清理池状态
- [x] `node --test test/*.test.mjs` 全绿（**53/53**），真实单端口端到端实测通过，全量 UTF-8 无 BOM + LF，零第三方依赖


---

## 阶段 5：零依赖 Windows 桌面化（系统托盘、独立应用窗口、单实例锁、自启与轮转日志）

### 一、完成了什么

在保持主仓**零第三方依赖、零 `node_modules`**的前提下，落地了完整的 Windows 桌面应用形态：

- **`docs/DESKTOP.md`**：锁定桌面化架构、单实例与优雅退出契约及安装命令。
- **`src/core/runtime/`（平台无关运行态底座，严守 `src/core/` 零反向依赖）**：
  - `instance-lock.js`：`$WOOLGATHERING_HOME/runtime/instance.json` 原子 `O_CREAT | O_EXCL` 单实例锁、僵尸 PID 自动回收、仅允许持有 PID 更新/释放，绝不写入凭据或 Admin Token。
  - `log-sink.js`：`$WOOLGATHERING_HOME/logs/woolgathering.log` 双重脱敏文件日志 Sink（默认 5 MB 自动轮转至 `.log.1`）。
- **`src/desktop/`（`#desktop/*` 桌面启动与系统集成层）**：
  - `browser-app.js`：通过 `ProgramFiles` / `ProgramFiles(x86)` / `LOCALAPPDATA` 动态探测本机 Edge / Chrome / Brave（零硬编码盘符路径），以独立隔离 profile + `--app=<url>` 打开无地址栏桌面应用窗口（未检测到时优雅回落系统默认浏览器）。
  - `autostart.js`：通过 `reg.exe` 参数数组安全读写当前用户开机静默自启项（`HKCU\Software\Microsoft\Windows\CurrentVersion\Run` → `woolgathering`）。
  - `launcher.js` & `index.js`：桌面统一入口；二次启动自动识别已有存活实例并唤起其应用窗口后退出 0；启动时向 Logger 注册 `adminToken` 防止任何日志泄露；支持 `--tray-managed` 在托盘关闭 `stdin` 时触发 `app.stop()` 并释放 `instance.json`。
- **`desktop/`（零黑框 Windows 原生托盘宿主）**：
  - `desktop/tray.ps1`：基于 Windows 内置 .NET WinForms `NotifyIcon` + `Local\woolgathering_desktop_tray` 单实例互斥量，代码内程序化绘制 32x32 `WG` 渐变托盘图标，采用纯 ASCII + 运行时 Unicode 解码兼顾 PowerShell 5.1 多代码页中文菜单与全仓 UTF-8 无 BOM + LF 约束；支持双击唤窗、右键菜单（打开控制台 / 复制网关地址 / 查看日志 / 开机静默自启开关 / 重启后台服务 / 优雅退出）。
  - `desktop/woolgathering.vbs`：通过 `wscript.exe` 隐藏拉起 `tray.ps1`（支持 `-Silent` 参数用于开机静默托盘驻留），双击快捷方式零黑框闪现。
- **`scripts/install-desktop.mjs` & `package.json`**：
  - 纯 JS 生成标准 32x32 32-bit RGBA `woolgathering.ico`；支持 `--install`（创建桌面与开始菜单快捷方式）、`--autostart on|off`、`--uninstall`（清理快捷方式与自启但保留账号凭据）与 `--status`；同步在 `package.json` 新增 `desktop` / `desktop:install` / `desktop:uninstall` / `desktop:status` 脚本。
- **测试与静态守卫扩展**：
  - 新增 `test/desktop.test.mjs`（6 组测试覆盖单实例锁/僵尸回收、脱敏与 5MB 轮转日志、浏览器探测与回落、自启注册表交互、真实 `--tray-managed` 子进程防双开与 EOF 优雅停服、以及临时目录真实 Windows `.lnk` 生成与卸载）。
  - 扩展 `test/core.test.mjs`：`src/core/` 禁止导入 `#desktop/*`；将 UTF-8 无 BOM + LF 及零 DSH/外部绝对路径守卫扩展覆盖至 `desktop/*.{ps1,vbs}`。

---

### 二、怎么验证

```powershell
# 1. PowerShell 5.1 AST 语法校验 tray.ps1（0 语法错误）
# 2. WinForms 32x32 托盘图标绘制 + 6 项中文菜单项解码实测通过
# 3. 桌面集成状态自检（实测识别本机 Microsoft Edge）
node scripts/install-desktop.mjs --status

# 4. 全量原生单元测试（13 个测试文件，59/59 全部通过）
node --test test/*.test.mjs
```

---

### 三、阶段 5 验收核对

- [x] `src/core/runtime/{instance-lock,log-sink}.js` 就绪并通过 `src/core/` 零反向依赖守卫
- [x] `src/desktop/{browser-app,autostart,launcher,index}.js` 就绪，单实例防双开、日志双重脱敏轮转与 `--tray-managed` EOF 优雅退出全部实测通过
- [x] `desktop/tray.ps1` 与 `desktop/woolgathering.vbs` 就绪，通过 PowerShell 5.1 AST 校验、WinForms 图标/中文菜单解码实测及 UTF-8 无 BOM + LF 守卫
- [x] `scripts/install-desktop.mjs` 能生成有效 `.ico` 并在隔离目录真实创建与卸载 Windows `.lnk` 快捷方式（未擅自修改用户真实桌面或注册表）
- [x] `node --test test/*.test.mjs` 全绿（**59/59**），全仓零第三方依赖、零 `node_modules`、零外部硬编码路径


---

## 阶段 5 扩展：账号行内模型状态/零积分探测 + 无头云端模式（面向 Muse + OpenCode）

### 一、完成了什么
- **账号行内模型管理与三色信号灯**：
  - 扩展 `catalog.js` / `adapter.js` / `platform.js` 补齐 `badge:*`（如 `夜间折扣`）解析与 `getModelAvailability` / `sweepModels` / `getModelPrefs` / `setModelsEnabled`。
  - 在 `admin-api.js` 新增 `GET /admin/api/accounts/:id/models`、`POST /admin/api/accounts/:id/models/probe`、`PATCH /admin/api/accounts/:id/models/prefs`；在 `router.js` 自动从 `/v1/models` 剔除已测出的 `dead` / `denied` 模型并尊重模型开关配置。
  - 在「账号管理」每个已登录账号行内集成可下拉展开的 **「模型 ▾」** 抽屉（🟢 可用 · 🟡 繁忙/临时限额 · 🔴 不可用 · ⚪ 未检测，首次展开自动零积分探测，支持搜索、批量启停与单模型详情展开）。
- **云端 Linux VM 无头模式（面向 Muse + OpenCode）**：
  - `src/main.js` 新增 `parseMainArgs()`，支持 `--no-web`（彻底关闭 Web UI 与 `/admin/api/*`）、`--log-file`（5MB 自动轮转脱敏日志）、`--single-instance`（跨平台单实例锁）、`--port` / `--host`，并在 `package.json` 增加 `start:headless` 脚本。
  - `src/cli.js` 新增 `probe <id> [--json]` 零积分模型探测命令，便于无 Web UI 的 Linux VM 一键屏蔽不可用模型。
  - 新增 [HEADLESS_DEPLOY.md](HEADLESS_DEPLOY.md)，提供面向 Muse 云端 VM 的预检命令、无头扫码登录、后台常驻、`opencode.json`（`@ai-sdk/openai-compatible`）配置与 `opencode run` 派活范例（附 `dsh` 备选参数）。

### 二、验证结果
- `node --test test/*.test.mjs`：**62/62 全部通过**（覆盖绿/黄/红三色信号灯、不可用过滤、无头 `--no-web` 关停 Web UI/Admin API、`--single-instance` 防双开、以及 `cli.js probe <id> [--json]`）。
- 本机实测 `node src/main.js --no-web --log-file --single-instance --port 0` 与线上 `workbuddy-cn-1` 零积分探测（识别出真实可用与 8 个已下架 `11102` 模型）均通过。
