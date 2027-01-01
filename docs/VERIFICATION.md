# CF Tunnel Studio 验证报告

验证日期：2027-01-01（本机 Windows 11，DSH 0.4.0-rc.2，`cloudflared` 2026.12.0，Node v22.23.4）

## 最终结论

- 单元 + 集成 + 评审回归测试（含本地凭证、MCP stdio、网页登录与 GitHub 更新专项）：**91 / 91 全部通过（exit code 0）**。
- 真实无头 Edge 浏览器 + DSH Host/Client 全链路验证：**独立软件 16 项 + 插件 Host/Client 21 项全部通过，0 未捕获 JS 异常**（`UI_BROWSER_VERIFICATION=PASS`）。
- 独立托盘宿主 EXE 真实端到端测试：**20 / 20 断言通过（含退出后托盘与后端彻底消失、互斥锁释放重启测试，`TRAY_VERIFICATION=PASS`）**。
- 真实 Cloudflare 命名隧道 + 域名映射公网 E2E：**PASS**（公网 HTTPS 成功返回本地源站内容）。
- 发行包（`release/` 下 ZIP / TGZ）均经过**实际解压验证**：解压独立包用内置 `runtime/node.exe` 直接执行 `cli.mjs status` 正常输出；解压插件 tgz 后动态 `import` Host 入口确认 `apply` 与 `inject` 导出正常。

## 独立双专家评审与加固记录（交付前完成）

交付前运行了两位独立的只读专家子代理评审（一位 UX/可发现性/主题一致性评审，一位核心并发/进程归属/Cloudflare API 账本与权限边界安全评审）。两位评审找出的必须修复项全部修复并补了针对性测试：

### UX 评审修复项
1. **DNS 冲突确认重试修复**：原先完整表单路径误调 `actions.run`（不存在）会在点击时抛 `TypeError`；一键向导路径重试会重复 `upsertMapping`（撞唯一性校验）或在 `__new__` 闭包下重复创建隧道。现改为对**已保存映射所在的真实 profileId** 原地重试 `applyTunnel`，真实无头浏览器点击按钮验证通过且不新增隧道。
2. **DSH 深色主题对比度**：核查到 DSH 真实 `--dsw-alias-brand-primary` 深色为近白色 `#f9fafb`、浅色为近黑色 `#0f1115`，而前景 token 为 `--dsw-alias-label-primary-foreground`。已将 `--cfts-accent-text` 映射到 `--dsw-alias-label-primary-foreground`、链接色映射到 `--dsw-alias-link`；浏览器验证脚本使用真实深色 token（`#f9fafb` 背景）实测主按钮对比度 **18.08:1**（远超 WCAG 4.5:1 标准）。
3. **未装 `cloudflared` 首次向导闭环**：向导开头预检二进制，缺失时直接给出带「一键安装」按钮的提示且**不创建隧道/映射、保留已填表单**；任何 `applyError` 也附带原地重试按钮。
4. **纯 Token / 无 API Token 如实提示**：修正无 Token 横幅承诺；结果分级为「已上线」（绿色）与「已保存但公网域名尚未配通（需手动 DNS/ingress）」（黄色 + 明确 CNAME 目标 + 去配置 API Token 按钮），并在映射卡片上持久显示「待配 DNS/ingress」徽标。
5. **容器查询 + 嵌入模式**：改用 CSS `@container` 按容器宽度自适应列数（修复 DSH 设置弹窗约 516px 内容区被 4 列挤扁的问题）；`SettingsPage` 与 `BundleConfigSlot` 传 `embedded: true` 消除重复大标题和双内边距。
6. **映射状态与告警色准确**：映射卡同时显示隧道状态徽标与目标端口可达徽标（区分本机与局域网目标措辞），协议徽标改中性色，`error` 用错误红、`probe` 失败用错误色并在加载中禁用按钮；Token 导入默认不静默拉起进程（提供显式「导入后启动」勾选）。
7. **其它**：`busyRef` 同步防重入锁、中文进度标签（不再显示英文内部键名）、安装任务单一进度源、端口发现面板移到向导正下方、日志/配置预览框移到内容顶部立即可见（配置预览支持刷新）、跟随 DSH locale 订阅切换、`summary` 视图输出有信息量的摘要说明。

### 安全与可靠性评审修复项（含 7 组 REG 专项回归测试）
1. **`customIngress` 精确 `(hostname, path)` 粒度合并**（`mergeIngressRulesUnified`）：同域名不同 path 的自定义规则不再被丢弃或在远端 `PUT` 时被删；停用映射不再导致 custom 规则跳变；本地与远端共用同一份规则与排序；远端托管规则优先于既有 `*.example.com` 泛域名规则插入，兜底规则沉底。
2. **远端 `PUT` 账本事务性**：只有 `putTunnelConfig` 成功后才更新 `appliedHostnames` 与 `remoteChanged` 并重启进程；PUT 失败直接抛出（`applyError` 明确返回），保留旧账本以便下次重试把旧域名 A 的 ingress 干净移除（REG2 验证）。
3. **统一跨进程生命周期锁**：start/stop/restart/apply 重启段/delete/watchdog 全部收敛到 `lifecycle-<id>.lock` 文件锁 + 同一进程内队列；`stopRequestedAtMs` 与 `deleting` 标记持久化；看门狗在锁内重读最新 `state.json` 核验意图（显式 Stop 后旧看门狗候选绝不复活隧道，REG4 验证）；删除期间先标 `deleting: true` 全程持锁。`withFileLock` 增加心跳续期与 `rename` 到 tombstone 的原子破锁（慢但存活的锁持有者在超过 `staleMs` 后也不会被误破锁，REG7 验证）。
4. **`supervisor.start` 不再在 `configHash` 不同时并发双开**：同锁内先停旧 verified 进程并确认退出再启新进程（REG4 验证旧 PID 退出、新 PID 唯一运行）；`child.on('exit')` 副作用加 child 身份守卫并清理属于本 PID 的 PID 文件；`children` 命中时也核对 `isPidAlive`。
5. **进程归属多重精确核验与防 PID 复用**：
   - Windows argv 按 `CommandLineToArgvW` 规则解析，精确匹配 `--config` / `--token-file` 完整路径（`.bak` 后缀不匹配）或 `--url` + `--metrics` 端口（IPv6 方括号统一格式化），可执行文件名必须为 `cloudflared(.exe)`。
   - PID 文件记录的 marker 必须位于本软件 `<dataDir>/tunnels/<profileId>/`（或 quick）运行目录内。
   - Windows 强制核对 CIM `CreationDate`（已修正 `Get-CimInstance` 返回 `System.DateTime` 类型时的转换）与记录 `startedAt` 时间窗在 45 秒内，缺失时间戳字段时 fail-closed 不认领；并核对 `ExecutablePath` 与记录 `binaryPath` 一致。杀进程前均经此核验（REG5 用自有隔离假进程靶子验证）。
6. **权限补齐**：工具 `delete_mapping` 移除 `removeDns` 参数并强制 `removeDns:false`；引擎层对无权限上下文的 `removeDns:true` 与工具的 `deleteTunnel` 在**任何副作用之前**原子拒绝（REG6 验证）；`stillUsed` 判断移入 `store.mutate` 锁内最新草稿计算。严格 `isOwnerPeer` 为 `peer.principal.kind === 'owner'`。
7. **密钥与 API Base 安全**：`SecretStore` 缓存按密钥文件 `mtimeMs` 校验（另一进程更新或清除密钥即时生效，REG6 验证），AES 密钥生成加跨进程文件锁，DPAPI 失败不永久禁用；`apiBase` 强制 HTTPS（仅回环地址允许 HTTP 供本地测试）；独立软件拒绝非回环 `--host` 明文绑定（默认只允许 `127.0.0.1`）。
8. **DNS 覆盖安全与改名清理**：`ensureDnsCname` `overwrite:true` 改为优先 **PUT 原地更新首条冲突记录**为 CNAME 再清理多余冲突记录（PUT 失败原 A 记录不被删除；多余记录清理失败只告警不回滚已生效主 CNAME；保留回滚兜底分支），`listDnsRecords` 支持分页。编辑映射 A→B 自动清理不再被引用的本隧道 CNAME（共享使用时保留，REG3 验证）。
9. **二进制供应链加固**：默认只从 GitHub 官方下载（不再未经配置静默回退第三方 `gh-proxy.com`），Windows 下载后在执行 `--version` 前先通过 PowerShell `Get-AuthenticodeSignature` 校验 Cloudflare 签名有效（测试专用 `verifySignature:false` 仅本地测试调用，不暴露给 HTTP/工具）；安装加跨进程文件锁。

### 测试安全事件透明记录与整改
在评审加固的回归测试编写过程中，一个早期负向测试曾把用户真实运行的隧道 PID（30368）写进测试 PID 记录并调用停止。当时暴露出两个缺口（`Get-CimInstance` 的 `CreationDate` 已是 DateTime 类型，旧转换脚本抛异常返回 null 导致跳过了时间窗检查；且未限制记录 marker 必须在数据目录内），导致该测试进程被终止、公网出现短暂 502。
- **立即处置**：确认本地反向代理（63600/63601）均在运行后，立即调用原项目自带的 `start-dsh-tunnel.ps1` 恢复隧道。实测 `https://ssh.donttemo.top/` 恢复到 **HTTP 401（DSH 自身 owner 认证围栏响应，即隧道与后端完全在线）**，`~/.cloudflared/config.yml` 全程未被改动，测试写入的新凭据/临时隧道也早已全部清理。
- **根因整改**：补齐了上述 CreationDate 转换与 fail-closed 校验、数据目录内 marker 限制；**所有测试一律改为通过 `tests/helpers/dummy-proc.mjs` 自行编译/复制启动隔离的假 `cloudflared.exe` 靶进程来做负向测试**，绝不以用户真实运行进程作为测试输入，测试断言也不依赖固定用户 PID。整改后全量测试连续多次运行（包括 68 项并发全量）零副作用通过。

## 发行物清单（`release/`）

- `cf-tunnel-studio-standalone-v1.0.0-win-x64.zip`（约 31.8 MB，含内置 `runtime/node.exe`、托盘 EXE、CLI 与完整前端）
- `cft-studio-dsh-1.0.0.tgz`（约 112 KB，自包含 npm 包，包名 `cft-studio-dsh`）
- `cf-tunnel-studio-source-v1.0.0.zip`（完整源码、测试与文档）
- `screenshots/`（真实浏览器渲染截图）
- `SHA256SUMS.txt` 与 `manifest.json`（SHA-256 与字节大小清单）

## 已声明的边界与未验证项

1. **平台覆盖**：开发与测试环境为 Windows 11。核心包含 macOS/Linux 分支但未做真机运行；独立托盘 EXE 与 VBS 自启仅支持 Windows。
2. **API Token**：真实外部 E2E 使用了本机 `cert.pem` 中 `cloudflared login` 签发的受限 Token；自定义 Token 在界面保存前会走同一验证接口并明确列出所需权限。
3. **匿名临时快速隧道**：Cloudflare 对本机出口 IP 返回 `429` 限流（外部匿名服务配额限制），未完成真实 `trycloudflare.com` 公网拉取；已验证命令、日志 URL 提取与 UI 错误提示与回退建议。
4. **桌面实时交互截图**：当前会话主模型不接受图像输入，且用户桌面窗口被前台其它窗口遮挡，因此未对真实桌面窗口做点击截图；DSH 槽位已通过 `cordis_inspect` 实时确认 active，UI 界面通过无头 Edge 真实 DOM 渲染与截图（文件在 `release/screenshots/`）验证。
5. **非 HTTP 协议的公网端到端**：TCP/SSH/RDP/SMB 的 ingress 生成与校验已测试，公网客户端连接需 `cloudflared access` 或 WARP（未在客户端配置 WARP 实测）。

## 补充：插件设置页不显示问题修复与真机回归（2027-01-01）

用户反馈「插件版本设置页面不显示」后定位到根因并完成修复与线上真机验证：
- **根因**：客户端 `src/dsh/client-body.js` 的 `buildSharedProps` 在组件渲染期直接读取了 `ctx.locale`（`MainPage` 还有 `ctx.layout` 回退），而模块 `inject` 只声明了 `['slots']`。Cordis Context 代理（`@deepseek-ai/cordis/src/reflect.ts` + `locate()`）规定未声明 `inject` 的服务直访会抛出 `cannot get property "locale" without inject`。异常在 React 渲染期触发 DSH 槽位的 `reportEntryError(..., { abdicate: true })`，把 `settings.section` 条目放入 `abdicated` 永久淘汰（`cordis_inspect` 中 `active: false`），从设置左侧导航移除；普通沙箱对象 mock 不模拟 Cordis Proxy 所以此前未暴露。
- **修复**：
  1. 所有服务统一经 `ctx.get(name)` 读取（`reflect.ts` 官方免 `inject` API），`ctx.get` 返回空再安全回退 `ctx.slots`；
  2. 所有槽位视图外包一层工厂作用域单例 `SlotErrorBoundary`（含「重试」按钮），任何意外渲染异常都在本地卡片内恢复，绝不冒泡触发槽位 `abdicate` 隐藏；
  3. 去掉 `package.json` `dsh.client.inject` 中无意义的自包名依赖；`scripts/build.mjs` 改为原子写入（`.tmp` + `renameSync`），避免 Client HMR 读到半写入文件。
- **验证**：
  - 在真实 DSH React 19.3.1 环境下使用模拟 Cordis 严格 `inject` 的 Proxy `ctx`（确认 `ctx.locale` 直访抛 `without inject`）挂载 `main` / `settings.section` / `plugins.bundle.config`：全部正常渲染，0 异常。
  - `verify-ui.mjs` 全链路（独立浏览器 + Host/Client 沙箱）`PASS`；`npm test` 全过。
  - 本机 DSH 对 `include:cf-tunnel-studio` 执行完整停用→启用后，5 个槽位全部 `active: true`；通过 UIA 后台实际打开设置弹窗，左侧导航出现「CF Tunnel Studio（端口穿透）」，点选后完整渲染管理台正文与「宿主集成正常」提示（真实 Host HTTP + owner 鉴权 200），关闭弹窗后复查仍 `active: true`。

## 附：本地自动检测、已有凭证与标准 MCP Server 验证（2027-01-01 追加）

按用户要求新增「本地自动检测 + 复用本地已有凭证 + 供各家外部 Agent/CLI 一键操作配置」能力（**明确不内置 AI / 不调用大模型接口**）：
- **本地自动检测（`src/core/autodetect.js` + `engine.detectLocalEnvironment`）**：只读扫描 `cloudflared` 二进制、`cert.pem`（仅读 X509 有效期元数据，不碰私钥块）、`~/.cloudflared/<UUID>.json` 隧道凭据元数据、`config.yml` 域名规则摘要及环境变量 Token 存在性布尔值。测试断言输出不含 `TunnelSecret`、不含私钥哨兵字符串、不含环境变量 Token 明文，且源目录所有文件 SHA256 前后完全一致。
- **本地凭证模式**：`createTunnel` 支持 `source: 'cert' / 'auto'`（`cloudflared tunnel --origincert ... create --credentials-file <隔离目录>/credentials.json -o json`）；无 API Token 时 `applyTunnelProfile` 自动回退 `route dns` 用 `cert.pem` 配 CNAME（默认绝不传 `--overwrite-dns`）。`importLocalCredential` 仅允许 `~/.cloudflared` 直接子目录下 UUID 命名 `.json` 文件（拦截带分隔符的越界路径与任意 `.json` 文件），默认 `apply=false, start=false`，幂等，兼容 UTF-8 BOM。
- **MCP / CLI / DSH 工具接入**：新增标准 MCP stdio 服务 `src/mcp-server.mjs`（JSON-RPC 2.0 按行分隔，stdout 纯协议帧；16 个零密钥工具），随包打包进插件根目录与独立软件 `app/src/mcp-server.mjs`；新增 CLI `detect` / `import-local` / `agent-info` 与 `add` 自动选/建隧道、`--json` 错误 JSON 输出；DSH 工具新增 `detect_local` / `import_local`。
- **验证结果**：`npm test` 扩展为 **75 / 75 全部通过**（新增 `tests/local-detect-mcp.test.mjs` 7 组测试，含真实 MCP stdio 子进程通信与干净退出、CLI 子进程 `--json` 解析、DNS 冲突负向测试）；`verify-ui.mjs` 全链路新增 DSH `detect_local`/`import_local` 与界面「本地自动检测」「Agent/CLI 一键接入」卡片断言，`UI_BROWSER_VERIFICATION=PASS`、0 未捕获异常；`verify-tray.mjs` 托盘 EXE 回归通过。

## 附：网页一键登录 Cloudflare（cloudflared tunnel login）验证（2027-01-01 追加）

按用户新增需求实现「网页一键登录 CF」（官方 `cloudflared tunnel login` 流程，无需 API Token）：
- **隔离落盘**：证书写入 `<dataDir>/cloudflare-login/cert.pem`，采用三重隔离（`--origincert` 参数 + `TUNNEL_ORIGIN_CERT` 环境变量 + 子进程 `USERPROFILE`/`HOME` 指向隔离 home），用户的 `~/.cloudflared/cert.pem` 绝不被覆盖。测试用 `FAKE_IGNORE_ORIGINCERT=1` 模拟忽略 flag 的工具行为，验证仅靠 home 重定向也完整隔离（预置用户证书哨兵字节级未变）。
- **登录链接解析与白名单**：自动剥离 ANSI 颜色码后从 stdout/stderr 流式解析登录 URL，且严格仅接受 `https://dash.cloudflare.com/` 域名（负向测试伪造 `evil.example.com` URL 被拒绝提取、不触发打开）。
- **生命周期安全**：`startJob` 支持 `loginUrl` 透传与自定义完成消息；取消接口只 kill 该任务自身子进程并标记取消；5 分钟超时自动结束；失败自动恢复此前已签发的有效证书备份；`engine.dispose` 清理所有未完成登录子进程。
- **界面与接口**：「Cloudflare 授权」顶部新增登录卡片（自动打开默认浏览器 + 可手动「打开登录链接」+「取消登录」+ 每秒轮询状态 + 完成后自动刷新本地检测与引导建隧道）；「本地自动检测」卡片在缺少证书时提供「网页一键登录 CF」直达按钮；新增 `dispatch` 动作 `startCloudflareLogin`/`cancelCloudflareLogin`、CLI `login-web [--no-open] [--json]`、MCP 第 17 个工具 `cf_web_login`、DSH Agent 工具 `cf_web_login`。
- **验证结果**：`tests/cf-web-login.test.mjs` 6 组全部通过；全量 `npm test` **81 / 81 通过**；`verify-ui.mjs` 增加网页登录卡片渲染断言并 `UI_BROWSER_VERIFICATION=PASS`（浏览器测试中不点击真实登录以避免弹出浏览器打扰用户）。

## 附：GitHub 检测更新与下载更新包验证（2027-01-01 追加）

新增通过 GitHub Releases 检测更新并下载更新包的能力（不自动执行或覆盖运行中的程序）：
- **版本检测（`src/core/updater.js` + `engine.checkUpdate`）**：查询 `/releases/latest`（404 时回退 `/releases?per_page=10` 排除 draft），semver 版本比较，5 分钟缓存避免 GitHub 匿名限流（403 `x-ratelimit-remaining: 0` 给出明确限流提示并保留 Release 页跳转）。
- **安全下载与 SHA-256 校验**：`downloadUpdate` 后台任务实时汇报下载与校验进度；下载前先获取 `SHA256SUMS.txt`，计算文件 SHA-256 比对——**哈希不符立即删除下载文件（不留 `.part` 残留）**，通过才原子改名落盘并写 `.meta.json` 回执。接口只按 `assetName` 从 Release 资产清单查找，拒绝任意 URL，资产 URL 域名严格限制为 `github.com`。
- **安全解压（修复 Windows PowerShell 5.1 兼容性问题）**：测试中发现 Windows 自带 PowerShell 5.1 `Expand-Archive` 会调用 .NET Framework 4.8 不存在的 3 参重载导致 `MethodCountCouldNotFindBest` 失败；改为 `[System.IO.Compression.ZipFile]::OpenRead` 逐条目 `ExtractToFile` 解压，并使用 Base64 `-EncodedCommand` 传参消除转义问题，同时增加 **Zip Slip 路径越界防护**。
- **全链路接口**：UI 卡片「GitHub 版本更新检测与下载」（资产下拉推荐、百分比进度、SHA256 徽标、打开所在目录仅限 updates 目录内、历史下载回执列表）；CLI `update-check` / `update-download`；MCP 第 18、19 个工具 `check_update` / `download_update`（同步等待完成并返回本地路径）；DSH Agent 工具 `check_update` / `download_update`；`openUpdateFolder` 禁止 Agent 工具调用弹窗且限制目录在 `<dataDir>/updates` 内。
- **验证结果**：`tests/update-github.test.mjs` 8 组测试全部通过（含本地模拟 GitHub API + 真实 ZIP 打包/解压/校验、损坏文件删除测试、模拟前两次 TCP 连接超时的自动重试与 `verifyOnly` 免重下重校验）；`verify-ui.mjs` 卡片断言通过；**真实 GitHub Release 端到端实测**：从真实 GitHub CDN 下载最新 `cft-studio-dsh-1.0.0.tgz`（149,298 字节），自动拉取 Release `SHA256SUMS.txt` 完成 SHA-256 校验通过且与本地构建哈希完全一致（`sha256Verified: true, hashMatchesLocalBuild: true`）；全量 `npm test` **89 / 89 通过**；`verify-tray.mjs` 托盘回归 `PASS`。另针对 Node undici 内置 10 秒 TCP 连接超时限制补充了 3 次连接重试与 2 次流下载重连机制。

## 附：v1.1.2 托盘退出与 `--config` 引导文件修复验证（2027-01-01 追加）

- **托盘退出 bug 根因**：`TrayHost.cs` 的 `OnExitKeepTunnelsClick` 先置 `exiting = true` 再调 `ExitApplicationCleanly` → `RunOnUiThread`，后者开头 `if (exiting) return` 直接返回，导致 WinForms 消息循环永不退出（后端被停掉后托盘 EXE 成为无响应的幽灵进程）。
- **修复与命令行统一**：`BeginExit` 在后台线程执行后端关闭，UI 线程立即退出菜单；`Application.Exit()` + `ExitThread` + 3s/15s 两层 `Environment.Exit(0)` 兜底；`--stop` / `--stop-tunnels` 通过命名 `EventWaitHandle` 触发同一 `BeginExit` 并等待单实例 Mutex 释放。
- **实测结果**：`verify-tray.mjs` 编译运行真实 EXE 新增 4 项退出断言（托盘进程 exit=0 退出、后端 node 退出、数据目录 0 残留进程、重启新实例正常）全部通过，托盘测试 **20/20 `TRAY_VERIFICATION=PASS`**；`--config` 严格存在性假程序测试下 `npm test` **91/91 通过**。

## 附：截图文件（已随发行包收录于 release/screenshots/）
- `standalone-mappings-light.png`：独立软件浅色主题「域名端口映射」主界面
- `standalone-tunnels.png`：隧道管理列表与配置预览
- `standalone-settings-dark.png`：深色主题「设置与诊断」
- `standalone-mobile-390px.png`：390px 窄屏自适应布局
- `dsh-plugin-panel-dark-tokens.png`：应用 DSH 主题变量的插件内嵌面板
