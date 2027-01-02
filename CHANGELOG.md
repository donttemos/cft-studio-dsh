# 更新日志 / Changelog

[中文（默认）](#中文更新日志) | [English](#english-changelog)

---

## 中文更新日志

### v1.1.3（2027-01-02，热修复）

- **修复覆盖只读 `credentials.json` 时 `fs.renameSync` 报 `EPERM`**（用户提供精确根因定位：真实 `cloudflared` 写凭据时设置了 Windows `ReadOnly` 属性，ACL 权限正常但 Windows 禁止 `renameSync` 覆盖只读目标文件，报错临时文件名形如 `credentials.json.<pid>.<hex>.tmp`）。
  - 修复前在本机 Windows 用 `chmodSync(0o444)` 精确复现了同样的 `EPERM`。
  - `utils.js` `writeFileAtomicSync`：改名前先调用 `clearReadOnlyFileSync`（`chmodSync(0o666)`）清除目标只读属性；遇 `EPERM`/`EACCES`/`EBUSY` 最多重试 5 次（递增退避，重试时强制清只读并移除旧文件再改名）；`finally` 确保清理 `.tmp` 临时文件不残留。
  - `engine.js` `writeCredentialsFile`：写入前与 `secureFilePermissions`（icacls ACL 限权）后均清除只读属性，确保后续重命名/写入不会 EPERM；网页登录证书的备份、回滚与复制路径同样清除只读属性（含复制时继承只读属性的场景）。
  - 测试假 `cloudflared` 的 `create` 现在也真实设置 `FileAttributes.ReadOnly`，贴近官方行为；新增 2 组 Windows 只读文件原子覆盖测试（含 `attrib` 属性列含 `R` 的前置核验、无 `.tmp` 残留断言）。全量 **93 / 93 通过**。

---

### v1.1.2（2027-01-01，热修复）

- **修复任务栏托盘图标点「退出」后应用不退出**：
  - 根因：`OnExitKeepTunnelsClick` / `OnExitStopTunnelsClick` 先设置 `exiting = true` 再调用 `ExitApplicationCleanly` → `RunOnUiThread`；而 `RunOnUiThread` 开头为 `if (exiting || ...) return;`，直接短路导致 `ExitThread()`/`Application.Exit()` 永远未执行。同时 `ShutdownBackend` 在 UI 线程同步执行（HTTP 6s + 等待 8s + Kill 3s），退出时界面假死。
  - 修复：抽取统一 `BeginExit(keepTunnels, updateMenuUi)`，原子防重入标志（`exitStarted`）、立即停止看门狗与定时器、后台工作线程执行 `ShutdownBackend`（5s HTTP + 5s 等待有界两轮）、UI 线程立即响应；`ExitApplicationCleanly` 直接调用线程安全的 `Application.Exit()` + `ExitThread` 派发 + 3s `Environment.Exit(0)` 兜底 + 15s 绝对超时硬退出保护，确保进程退出并释放单实例 Mutex；`Main` 正常结束也调用 `Environment.Exit(0)` 双保险；并发启动中的后端若在 `exiting` 后拉起会立即自行结束。
  - 外部 `--stop` 改为通过命名 `EventWaitHandle`（按 dataDir 哈希命名）通知托盘宿主执行同一 `BeginExit` 路径，并等待单实例 Mutex 释放（证明完全退出）；无托盘实例时回退 HTTP `shutdownServer`。新增 `--stop`（保留隧道退出）与 `--stop-tunnels`（停止全部隧道退出）命令行参数。
  - 端到端测试 `scripts/verify-tray.mjs` 新增 4 项真实断言（托盘 EXE exit=0 退出、后端 node 消失、数据目录 0 残留进程、退出后重新启动新实例成功）全部通过，托盘验证断言总数达 **20 / 20 通过**。
- **修复本地证书一键建隧道报 `open <dataDir>\tunnels\<id>\bootstrap-command.yml: The system cannot find the file specified`**：`_createLocalCertTunnel` 为防止 `cloudflared` 读取用户 `~/.cloudflared/config.yml`，将 `--config` 设为隔离路径 `bootstrap-command.yml` 但未先创建该文件；真实 `cloudflared` 对显式 `--config` 强制要求文件存在而退出报错。
- **修复方式**：新增 `_writeBootstrapConfig` 先原子写入有效的最小 YAML（`loglevel: info`）再调用 `cloudflared`；`route dns` 同样显式指定该已落盘的隔离 `--config`（连 `route dns` 也彻底不读取用户默认 `config.yml`）。
- **回归防线**：测试假 `cloudflared` 增加「显式 `--config` 文件不存在即返回非零并打印系统找不到文件错误」的真实行为，并断言 `create`/`route dns` 传入的 `--config` 位于本软件数据目录且真实存在。全量 `npm test` **91 / 91 通过**。

---

### v1.1.1（2027-01-01，热修复）

- **修复网页一键登录报「证书校验失败：下载的文件不是有效的 X509 证书」**：Cloudflare 官方 `cloudflared tunnel login` 签发的 `cert.pem` 真实格式为 `-----BEGIN ARGO TUNNEL TOKEN-----` 封装的 base64 令牌（非 X.509 `BEGIN CERTIFICATE`）。原代码硬编码检查 X.509 头与 `length < 200` 误判了真实证书。现统一由 `validateCertPemContent` 校验：支持 `ARGO TUNNEL TOKEN` / Cloudflare PEM 块、X.509 `BEGIN CERTIFICATE` PEM 块、JSON/base64 令牌包（检查 base64 解码长度≥32 字节），同时仍能拦截 HTML 错误页等损坏响应。
- **旧证书还原加固**：`restorePrevCert` 改为在任意失败/取消/校验异常时强制还原 `cert.pem.prev` 覆盖目标文件，避免坏文件残留覆盖好证书。
- 测试假 `cloudflared` 的 `login` 模拟改为输出真实 `ARGO TUNNEL TOKEN` PEM 格式，新增「HTML 损坏内容被拒绝且还原旧证书」与「格式校验器单测」2 组测试（全量 **91 / 91 通过**）。

---

### v1.1.0（2027-01-01）

`v1.1.0` 是一次重要功能扩展，新增本地凭证自动检测与复用、网页一键登录 CF、内置标准 MCP Server、GitHub 检测更新与下载校验，并修复了插件设置页被槽位系统淘汰隐藏的关键问题。

#### ✨ 新增功能

1. **通过 GitHub 检测更新并下载更新包**
   - 默认检测 `https://github.com/donttemos/cft-studio-dsh` 的 GitHub Releases（支持自定义 `owner/repo`），语义化版本（semver）比较当前版本与最新 `tag_name`，5 分钟结果缓存避免触发匿名 API 限额，限流或网络失败时保留一键打开 Release 页兜底。
   - 下载更新包使用后台 job 实时汇报百分比与 MB 进度；自动获取 Release 的 `SHA256SUMS.txt` 校验 SHA-256，**哈希不匹配立即删除下载文件**（不留 `.part` 残留）。
   - 针对 GitHub 偶发 TCP 握手超时增加自动重试与流下载重连；提供 `verifyOnly`（界面「重新校验 SHA-256」按钮）可对本地已下载文件重算校验而无需重下大包。
   - 独立版 ZIP 自动安全解压到 `<数据目录>/updates/v<版本>/extracted`（ZipArchive 逐条目解压 + Zip Slip 越界防护），**绝不自动执行或覆盖正在运行的程序文件**。
   - 下载只按 `assetName` 从 Release 资产清单中选取（拒绝任意 URL，下载域名限制为 `github.com`）。
   - 接口覆盖：界面「GitHub 版本更新检测与下载」卡片、CLI `update-check` / `update-download`、MCP `check_update` / `download_update`、DSH Agent 工具 `check_update` / `download_update`。

2. **网页一键登录 Cloudflare（免 API Token）**
   - 基于官方 `cloudflared tunnel login` 后台任务，自动在系统默认浏览器打开官方授权页，授权完成后自动下载签发 `cert.pem`。
   - 三重隔离（`--origincert` 参数、`TUNNEL_ORIGIN_CERT` 环境变量、子进程 `USERPROFILE`/`HOME` 重定向），**绝不覆盖你原有的 `~/.cloudflared/cert.pem`**。
   - 只接受 `https://dash.cloudflare.com/` 官方链接（剥离 ANSI 颜色码解析，防钓鱼 URL）；支持「取消登录」、5 分钟超时清理、失败自动恢复旧证书备份、退出时清理子进程。
   - 接口覆盖：界面「Cloudflare 授权」顶部卡片与本地检测卡片快捷按钮、CLI `login-web [--no-open] [--json]`、MCP 工具 `cf_web_login`、DSH Agent 工具 `cf_web_login`。

3. **本地自动检测与本地已有凭证复用**
   - 只读扫描 `cloudflared` 路径/版本、`cert.pem`（仅校验有效期元数据不读私钥）、`~/.cloudflared/<UUID>.json` 本地隧道凭据元数据、`config.yml` 域名规则摘要、环境变量 Token 存在性。
   - **本地 `cert.pem` 模式**：未配置 API Token 时可使用 `cloudflared tunnel --origincert ... create --credentials-file <隔离目录>` 建隧道，并通过 `route dns` 自动配 DNS（默认绝不传 `--overwrite-dns`）。内置自动兼容 UTF-8 BOM 凭据 JSON。
   - **本地凭据导入**：严格限定为 `~/.cloudflared` 直接子目录下 UUID 命名 `.json` 文件（防路径穿越），复制到隔离目录（绝不修改/删除原文件、绝不回显 `TunnelSecret`），可选导入 `config.yml` 规则，默认不 `apply` 不启动，幂等。

4. **内置标准 MCP Server（不内置 AI）与多通道 CLI / Agent 接入**
   - 新增标准 MCP stdio 服务 `src/mcp-server.mjs`（npm 包根目录 `mcp-server.mjs` / 子路径导出 `cft-studio-dsh/mcp`，独立软件 `app/src/mcp-server.mjs` 与 `cf-tunnel-mcp.cmd`），使用 JSON-RPC 2.0 按行分隔协议，stdout 只输出协议帧。
   - 提供 **19 个零密钥安全工具**（禁止参数传 Token、禁止覆盖冲突 DNS、禁止安装二进制/改自启/删远端隧道/关闭宿主）。
   - CLI 新增 `detect`、`import-local`、`agent-info`、`login-web`、`update-check`、`update-download` 子命令；`add` 不传 `--tunnel` 时自动复用或新建隧道；所有 `--json` 模式出错在 stderr 输出 JSON 错误对象。
   - DSH Agent 工具 `cf_tunnel_studio` 新增 `detect_local`、`import_local`、`cf_web_login`、`check_update`、`download_update` 动作，`create_tunnel` 支持 `source: auto | api | cert`。
   - 面板「设置与诊断」新增「各家 Agent / CLI 一键操作配置」卡片，一键复制 Claude Code 命令、`mcpServers` JSON、Codex `config.toml`（DSH Electron 环境自动带 `ELECTRON_RUN_AS_NODE=1`）。

5. **关联插件快捷导航与双语文档**
   - 面板内新增「关联插件与快捷导航」卡片，可通过 DSH 原生 `settingsNavigation.open({ section: 'tunnel-console' })` 一键直达配套 DSH 内网穿透插件 **DSH Tunnel Console**（npm: `dsh-tunnel-console`）设置页。
   - `README.md` 改为中文主文档，新增完整英文版 `README.en.md`，插件包内 README 同步双语化。

#### 🐛 修复与稳定性
- **修复设置页不显示问题**：原代码在组件渲染时直接读取未在 `inject` 声明的 `ctx.locale` / `ctx.layout`，触发 Cordis `cannot get property "..." without inject` 异常并被槽位系统永久 `abdicate` 淘汰；现统一通过 `ctx.get()` 安全读取服务，所有槽位视图外加本地 `SlotErrorBoundary`（带重试按钮），构建改为原子写入避免 HMR 读取半文件，并移除 `dsh.client.inject` 自包名依赖。
- 插件 npm 包名统一为 **`cft-studio-dsh`**（对应槽位与设置页 id `cf-tunnel-studio` 保持不变）。

#### ✅ 验证
- 单元/集成/专项测试 **89 / 89 全部通过**；真实无头浏览器与 Host/Client 全链路验证 `UI_BROWSER_VERIFICATION=PASS`；托盘 EXE 端到端 `TRAY_VERIFICATION=PASS`。
- 真实 GitHub Release 端到端下载与 `SHA256SUMS.txt` 校验实测通过（哈希与本地构建一致）。

---

### v1.0.0（2027-01-01，首个发布版）

- 首次发布 CF Tunnel Studio，包含 **DSH 插件** 与 **Windows 独立软件** 两种形态，共用同一核心引擎与界面。
- 域名映射到指定本地或局域网端口（HTTP/HTTPS/TCP/SSH/RDP/SMB）、三种隧道来源（API 新建本地托管 / 接管已有 / Tunnel Token）、DNS 冲突保护、远端 ingress 增量合并、进程归属多重核验与看门狗自愈、`~/.cf-tunnel-studio` 双形态共享数据目录。

---

## English Changelog

### v1.1.3 (2027-01-02, hotfix)

- **Fixed `EPERM` on `fs.renameSync` overwriting a ReadOnly `credentials.json`** (temp name `credentials.json.<pid>.<hex>.tmp`): `cloudflared` marks credentials files with Windows `ReadOnly`, which blocks overwrite-rename regardless of Full Control ACL.
- `writeFileAtomicSync` now clears ReadOnly on the target before renaming, retries `EPERM`/`EACCES`/`EBUSY` up to 5 times with backoff (forcibly removing the read-only target on retry), and cleans up `.tmp` files. `writeCredentialsFile` and cert backup/rollback/copy paths also clear ReadOnly (ACL restrictions still applied). Fake `cloudflared` `create` now marks credentials ReadOnly like real cloudflared; 2 new Windows ReadOnly overwrite regression tests added (93/93 pass).

---

### v1.1.2 (2027-01-01, hotfix)

- **Fixed tray icon Exit not terminating the app**: `OnExit*` handlers set `exiting = true` before `ExitApplicationCleanly()` -> `RunOnUiThread`, whose guard `if (exiting) return;` skipped `ExitThread()`/`Application.Exit()` entirely. Introduced a unified, non-blocking `BeginExit` path (shared by tray menu items and the new `--stop` / `--stop-tunnels` CLI commands via a named `EventWaitHandle`) with `Application.Exit()` plus hard-exit `Environment.Exit(0)` fallbacks and guaranteed mutex release. Verified end-to-end with real EXE tests (tray exit=0, backend node gone, zero leftover processes, clean restart afterwards; 20/20 tray assertions pass).
- **Fixed `open ...\bootstrap-command.yml: The system cannot find the file specified` on local-cert tunnel creation**: `--config` was pointed at an isolated path without creating the file first; real `cloudflared` requires explicit `--config` files to exist. Now `_writeBootstrapConfig` atomically writes a minimal valid YAML config before `tunnel create` and `route dns` (still isolated from the user's own `config.yml`), and the test fake enforces explicit `--config` existence. All 91/91 unit tests pass.

---

### v1.1.1 (2027-01-01, hotfix)

- **Fixed “not a valid X509 certificate” false rejection on one-click web login**: Cloudflare's real `cloudflared tunnel login` writes `cert.pem` as a `-----BEGIN ARGO TUNNEL TOKEN-----` base64-wrapped token block, not X.509 PEM. Validation now accepts ARGO TUNNEL TOKEN / Cloudflare PEM, X.509 PEM and JSON/base64 token bundles, while still rejecting corrupt HTML responses.
- **Safer rollback**: any failed or cancelled login forcibly restores a previous valid certificate if one existed.
- Tests updated to use the real `ARGO TUNNEL TOKEN` PEM fixture with new corrupt-payload and rollback coverage; 91/91 tests pass.

---

### v1.1.0 (2027-01-01)

- **GitHub update check & package download**: semver comparison with 5-minute cache and rate-limit friendly fallback; background downloads with live progress and automatic SHA-256 verification against `SHA256SUMS.txt` (mismatched files are deleted). Includes retry logic for transient GitHub TCP connect timeouts and `verifyOnly` local re-verification without re-downloading. Standalone ZIPs are extracted with Zip Slip protection into an isolated updates directory and **never auto-executed or overwrite running files**. Only asset names from the release manifest are accepted (no arbitrary URLs). Available in UI, CLI (`update-check`/`update-download`), MCP (`check_update`/`download_update`), and DSH agent tool.
- **One-click Cloudflare web login (no API Token)**: runs `cloudflared tunnel login` in a managed background job with triple isolation (`--origincert`, `TUNNEL_ORIGIN_CERT`, child `HOME`/`USERPROFILE`) so your `~/.cloudflared/cert.pem` is never overwritten. Strict `dash.cloudflare.com` URL allowlist, cancel support, timeout cleanup, and rollback of previous certs on failure. Exposed via UI, CLI `login-web`, and `cf_web_login` tools.
- **Local auto-detection & credential reuse**: read-only scan of `cloudflared`, `cert.pem`, local credential JSONs and `config.yml`; create tunnels & route DNS via local `cert.pem` without API Token (never overwrites DNS by default); safe, idempotent import of local credentials restricted to UUID-named `.json` files inside `~/.cloudflared`.
- **Built-in MCP stdio server (no built-in LLM)**: 19 zero-secret tools, new CLI `--json` commands, extended DSH `cf_tunnel_studio` tool actions, and a UI card with one-click copyable MCP configs for Claude Code, Codex and Cursor.
- **Companion plugin quick navigation** to DSH Tunnel Console (`dsh-tunnel-console`) and Chinese-first docs with full English `README.en.md`.
- **Fixes**: fixed permanent slot abdication of `settings.section` caused by non-injected `ctx.locale` access (now uses `ctx.get()` plus a local ErrorBoundary and atomic client bundle writes). Plugin npm package unified to **`cft-studio-dsh`**.
- **Verification**: 89/89 unit/integration tests pass; browser and tray end-to-end suites pass; real GitHub download + SHA-256 E2E verified.

### v1.0.0 (initial release)

- Initial release of CF Tunnel Studio in both DSH plugin and Windows standalone forms, with domain-to-port mapping, three tunnel sources, DNS conflict protection, incremental remote ingress merge, strict process ownership checks, and shared `~/.cf-tunnel-studio` state.
