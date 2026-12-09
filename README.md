# woolgathering

不依赖 DeepSeek Harness（DSH）的独立多账号 AI 额度池、自动切换 OpenAI 兼容路由网关与本地可视化管理应用。

## 核心目标

- **多平台多账号按需管理**：第一期接入 WorkBuddy 国内版（`workbuddy-cn`）与国际版（`workbuddy-intl`）两个独立平台，后续扩展新厂商仅需新增 `src/platforms/<name>/`。
- **按单位分组的额度池与自动签到**：不同平台/单位绝不混加，单账号故障隔离，启动与午夜自动签到并即时刷新池子。
- **高可用 OpenAI 兼容网关**：单端口仅监听 `127.0.0.1:3399`，支持流式 / 非流式 / `tool_calls`、会话级亲和（保 `prompt_cache_key`）、首 chunk 前 `14018`/`6004`/`11158` 自动切号与 `6020`/断流自动退避重试。
- **零框架本地 Web UI**：与网关共用单端口，带 Host/Origin/Admin Token 防护。

## 架构分层

采用 **单包强分层 ESM**（零第三方依赖），通过 `package.json` `"imports"` 约束模块边界：

- `#core/*` (`src/core/`)：平台无关底座（HTTP、脱敏 Logger、存储、额度池、选号/亲和），**严禁导入 `#platforms/*`**。
- `#platforms/*` (`src/platforms/`)：平台契约与各平台实现（`workbuddy/shared`、`workbuddy/cn`、`workbuddy/intl`）。
- `#gateway/*` (`src/gateway/`)：OpenAI 兼容 HTTP 路由、鉴权、限流、协议转换与 Retry/Failover 调度。
- `#web/*` (`src/web/`)：本地管理接口与原生静态前端。
- `#desktop/*` (`src/desktop/`) + `desktop/`：零依赖 Windows 桌面化启动器、系统托盘宿主与快捷方式/开机自启安装。

详见：
- 架构与红线：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- OpenAI 兼容网关契约：[docs/GATEWAY_API.md](docs/GATEWAY_API.md)
- 本地管理 API 与 Web UI 契约：[docs/ADMIN_API.md](docs/ADMIN_API.md)
- 零依赖 Windows 桌面化说明：[docs/DESKTOP.md](docs/DESKTOP.md)
- 云端 Linux VM 无头部署与 OpenCode 接入：[docs/HEADLESS_DEPLOY.md](docs/HEADLESS_DEPLOY.md)
- 分阶段实施计划：[docs/implementation_plan.md](docs/implementation_plan.md)
- 阶段交付与验收记录：[docs/walkthrough.md](docs/walkthrough.md)
- WorkBuddy 协议参考：[docs/PROTOCOL.md](docs/PROTOCOL.md)

## 启动与快速验证

```powershell
cd E:\1\woolgathering
node --test test/*.test.mjs              # 运行全量 Node 原生单测（Windows 可用 npm.cmd test）
node src/cli.js key create --name local  # 创建网关 API Key（明文仅展示一次）
node src/main.js                         # 启动单端口服务（Web UI: http://127.0.0.1:3399/，网关: /v1）
node src/main.js --no-web --log-file --single-instance  # 无头云端/Linux 模式（仅开 /v1 与 /health）
node src/cli.js probe <account-id>       # 执行零积分模型探测并自动屏蔽不可用模型
node src/desktop/launcher.js             # 以独立应用窗口模式启动（带单实例锁与日志落盘）
node scripts/install-desktop.mjs --install      # 安装桌面与开始菜单快捷方式（零黑框托盘常驻）
node scripts/install-desktop.mjs --autostart on # 开启开机静默托盘自启（off 可关闭）
```

## 安全红线

1. 凭据文件（`credentials.json`）独立保存，Unix 0600 + Windows ACL 仅当前用户可读写，严禁提交到 git。
2. 任何日志、报错、API 响应严禁输出 token 明文。
3. HTTP 服务默认且仅监听 `127.0.0.1`，管理接口校验 Host / Origin / Admin Token。
4. 流式输出一旦发出首个 chunk，绝不换号重发。
