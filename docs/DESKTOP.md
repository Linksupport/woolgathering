# woolgathering — 阶段 5：零依赖 Windows 桌面化架构（`DESKTOP.md`）

> 本文件锁定阶段 5 桌面化封装的设计契约：保持主仓**零第三方依赖、零 `node_modules`**，复用系统自带 Edge / Chrome 独立无地址栏应用窗口与 Windows 原生系统托盘，提供开箱即用的桌面应用体验。

---

## 一、设计目标与原则

1. **零 `node_modules`、零数百 MB 冗余运行时**：不引入 Electron，不强依赖 Rust/Cargo，直接基于本机 Node 24 + Windows 原生 .NET WinForms 托盘 + 系统自带 Edge / Chrome `--app` 独立应用窗口。
2. **完整继承六条工程红线**：
   - 日志落盘双重脱敏（Logger 脱敏 + 文件 Sink 二次脱敏），绝不写入 `accessToken` / `refreshToken` / `sk-wg-*` / `adminToken`；
   - 仅监听回环地址 `127.0.0.1:3399`；
   - 运行态锁文件（`instance.json`）仅存 `{ pid, host, port, url, startedAt }`，不含任何凭据或 Admin Token。
3. **跨机器可移植**：零硬编码绝对路径，所有路径在运行时按 `import.meta.url` / `$WOOLGATHERING_HOME` 动态解析。

---

## 二、模块划分

| 模块 | 职责 |
|---|---|
| `src/core/runtime/instance-lock.js` | 跨平台单实例锁（`$WOOLGATHERING_HOME/runtime/instance.json`），`O_CREAT \| O_EXCL` 原子占位 + 僵尸 PID 检测自动回收 |
| `src/core/runtime/log-sink.js` | 脱敏文件日志 Sink（`$WOOLGATHERING_HOME/logs/woolgathering.log`），默认单文件 5 MB 自动轮转至 `.log.1` |
| `src/desktop/browser-app.js` | 自动探测本机 Edge / Chrome / Brave，以独立隔离 profile + `--app=<url>` 拉起无地址栏原生桌面窗口（找不到时优雅回落系统默认浏览器） |
| `src/desktop/autostart.js` | Windows 当前用户开机静默自启管理（`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`，值名 `woolgathering`） |
| `src/desktop/launcher.js` | 桌面主启动器：单实例检测（已运行则直接唤起窗口并退出 0）、接入轮转日志、拉起 `startStandaloneApp()`、支持 `--tray-managed` 监听 `stdin` EOF 优雅停服 |
| `desktop/tray.ps1` | Windows 原生系统托盘宿主（`System.Windows.Forms.NotifyIcon` + `Local\woolgathering_desktop_tray` 单实例互斥量），提供双击唤窗、复制网关地址、打开日志、开机自启开关、重启服务与优雅退出 |
| `desktop/woolgathering.vbs` | 零黑框启动包装器（通过 `wscript.exe` 隐藏调用 `tray.ps1`，支持 `-Silent` 参数用于开机静默托盘驻留） |
| `scripts/install-desktop.mjs` | 一键安装/卸载桌面快捷方式、开始菜单入口、程序图标（`.ico`）及开机自启配置 |

---

## 三、生命周期与优雅退出

1. **首次启动（双击桌面快捷方式或运行 `node src/desktop/launcher.js`）**：
   - `woolgathering.vbs` 无黑框拉起 `desktop/tray.ps1`；
   - `tray.ps1` 抢占命名互斥量 `Local\woolgathering_desktop_tray`，创建托盘图标并以后台隐藏子进程方式启动 `node src/desktop/launcher.js --no-window --tray-managed`；
   - `launcher.js` 获取 `instance.json` 单实例锁、挂载轮转日志、启动单端口服务 `http://127.0.0.1:3399`；
   - `tray.ps1` 探测 `/health` 就绪后自动以 Edge/Chrome `--app=http://127.0.0.1:3399/` 弹出独立窗口（若带 `-Silent` 则静默驻留托盘）。
2. **重复启动防双开**：
   - 若托盘互斥量或 `instance.json` 显示已有存活实例，不重复起服，直接打开/唤起现有实例的 `--app` 窗口后退出 `0`。
3. **优雅关闭（零端口残留、零令牌中断）**：
   - 用户在托盘右键点「退出 woolgathering」→ `tray.ps1` 关闭子进程 `stdin` 管道 → `launcher.js` 捕获 `stdin end` → 调用 `app.stop()`（停止定时轮询、关闭 HTTP 服务、等待进行中的 Token 刷新完成）→ 释放 `instance.json` → 进程干净退出（超时 3 秒才强制结束）。

---

## 四、常用命令

```powershell
cd E:\1\woolgathering
node src/desktop/launcher.js               # 直接以桌面应用窗口模式启动（带单实例锁与日志落盘）
node scripts/install-desktop.mjs --status  # 查看桌面快捷方式、自启与浏览器探测状态
node scripts/install-desktop.mjs --install # 创建桌面与开始菜单快捷方式（含自定义图标）
node scripts/install-desktop.mjs --autostart on   # 开启开机静默托盘自启
node scripts/install-desktop.mjs --autostart off  # 关闭开机自启
node scripts/install-desktop.mjs --uninstall      # 卸载快捷方式与开机自启（不删账号和凭据）
```
