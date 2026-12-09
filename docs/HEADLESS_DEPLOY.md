# woolgathering — 云端 Linux VM 无头部署与 OpenCode 接入指南（`HEADLESS_DEPLOY.md`）

> 本手册适用于在 **Meta Muse 云端 Linux VM**（或任意无桌面 Linux 服务器）中部署无头版 `woolgathering`，并作为 **OpenCode**（以及可选 DeepSeek Harness CLI）的本地 OpenAI 兼容模型网关（`http://127.0.0.1:3399/v1`）。
>
> **安全与防互踢红线**：
> - 云端 VM **必须使用独立的 WorkBuddy 账号槽位**，严禁与你本机 Windows 共用同一账号的 `refreshToken`（一次性轮转令牌会互相踢下线）。
> - 开启 `--no-web` 后彻底关闭 Web UI 与 `/admin/api/*`，仅在 `127.0.0.1:3399` 暴露 `/health` 与受 `sk-wg-...` 保护的 `/v1/*`，绝不对外网暴露端口。

---

## 一、VM 环境预检（请先执行）

```bash
# 1. 确认 Node.js >= 20.11（woolgathering 零第三方依赖，无需 npm install）
node -v

# 2. 确认出站 HTTPS 连通性（按准备登录的账号版本测试）
curl -I -m 5 https://www.workbuddy.cn
curl -I -m 5 https://www.workbuddy.ai
```

确认一个**跨 VM 休眠/重启不会清空的持久化目录**（例如 `$HOME/workspace`），固定设置环境变量 `WOOLGATHERING_HOME`（建议写入 `~/.bashrc` 或 `~/.profile`）：

```bash
export WOOLGATHERING_HOME="$HOME/workspace/.woolgathering"
mkdir -p "$WOOLGATHERING_HOME"
chmod 700 "$WOOLGATHERING_HOME"
```

---

## 二、初始化账号、探测模型与生成 API Key

进入 `woolgathering` 仓库目录后，按顺序执行（全程无需桌面浏览器）：

```bash
cd /path/to/woolgathering

# 1. 添加独立的云端账号并无头登录（国内版 workbuddy-cn / 国际版 workbuddy-intl）
#    命令会打印 OAuth 授权链接并在前台轮询，把链接复制到手机或电脑浏览器完成扫码登录即可
node src/cli.js account add --platform workbuddy-cn --label cloud-1 --no-open

# （如需多账号故障自动切换，可重复添加 cloud-2 / cloud-3）
# node src/cli.js account add --platform workbuddy-cn --label cloud-2 --no-open

# 2. 核对额度池与自动签到状态
node src/cli.js pool

# 3. 执行零积分可用性探测，自动过滤已下架(11102)/无权限(11158)模型
node src/cli.js probe workbuddy-cn-1

# 4. 创建供 OpenCode 使用的网关 API Key（明文 sk-wg-... 仅展示一次，请立即记录）
node src/cli.js key create --name opencode
```

将刚生成的密钥保存进持久化环境（不要提交到 git）：

```bash
export WOOLGATHERING_API_KEY="sk-wg-替换为你的密钥"
```

---

## 三、启动无头网关服务（单端口 `127.0.0.1:3399`，关闭 Web UI）

```bash
# 后台常驻启动（无 Web UI + 5MB 自动轮转脱敏日志 + 单实例防重复启动）
nohup node src/main.js --no-web --log-file --single-instance >/dev/null 2>&1 &

# 等待 1~2 秒后校验健康状态与模型列表
curl -s http://127.0.0.1:3399/health
curl -s http://127.0.0.1:3399/v1/models \
  -H "Authorization: Bearer $WOOLGATHERING_API_KEY"
```

### 日常运维常用命令

```bash
# 查看脱敏轮转日志
tail -n 50 "$WOOLGATHERING_HOME/logs/woolgathering.log"

# 查看当前运行实例 PID 与端口
cat "$WOOLGATHERING_HOME/runtime/instance.json"

# 优雅停止（会等待进行中的 Token 续期完成并自动清理 instance.json）
kill -TERM "$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.env.WOOLGATHERING_HOME + '/runtime/instance.json','utf8')).pid)")"
```

---

## 四、配置 OpenCode 对接 `woolgathering`（主推给 Muse 驱动）

### 1. 安装 OpenCode

```bash
# 官方安装脚本或 npm 全局安装（按 VM 权限二选一）
curl -fsSL https://opencode.ai/install | bash
# 或: npm i -g opencode-ai
```

### 2. 写入 `opencode.json`

在目标项目根目录或 `~/.config/opencode/opencode.json` 创建配置（使用 `@ai-sdk/openai-compatible` 适配器并通过 `{env:WOOLGATHERING_API_KEY}` 引用密钥，不写死明文）：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "woolgathering": {
      "name": "Woolgathering",
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "http://127.0.0.1:3399/v1",
        "apiKey": "{env:WOOLGATHERING_API_KEY}"
      },
      "models": {
        "glm-5.3": {
          "name": "GLM-5.3",
          "limit": { "context": 200000, "output": 16384 }
        },
        "glm-5.3-flash": {
          "name": "GLM-5.3-Flash",
          "limit": { "context": 200000, "output": 16384 }
        },
        "deepseek-v4.1-flash": {
          "name": "DeepSeek-V4.1-Flash",
          "limit": { "context": 128000, "output": 16384 }
        },
        "deepseek-v4-pro": {
          "name": "DeepSeek-V4-Pro",
          "limit": { "context": 128000, "output": 16384 }
        }
      }
    }
  }
}
```

> 可按 `node src/cli.js models workbuddy-cn-1` 与 `probe` 的实际可用结果增删 `models` 条目。

### 3. Muse 非交互派活示例（单条命令即跑即退）

```bash
# 冒烟测试
opencode run -m woolgathering/deepseek-v4.1-flash "只回复 OK"

# 让 OpenCode 在当前仓库执行具体编码/排错任务（可加 --format json 便于 Muse 解析）
opencode run -m woolgathering/glm-5.3 "检查 src/ 里的单元测试失败原因并修复"
```

---

## 五、备选：DeepSeek Harness CLI (`dsh`) 接入参数

如果仍希望在同一台 VM 上使用 `dsh`，在自定义模型提供商配置中填写：
- **API 协议**：`OpenAI Chat Completions`（不要选 `OpenAI Responses`）
- **API 地址**：`http://127.0.0.1:3399/v1`
- **API 密钥**：同一个 `sk-wg-...`
- **模型目录**：直接通过 `/v1/models` 获取即可（已自动剔除 `probe` 标记为不可用的模型）
