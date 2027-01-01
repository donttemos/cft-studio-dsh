# CF Tunnel Studio 架构说明

## 1. 总览

```text
                    ┌──────────────────────────────────────────┐
                    │            src/core (唯一核心)            │
                    │  engine.js ── orchestrates all operations│
                    │  ├── store.js        (state.json + lock) │
                    │  ├── secrets.js      (DPAPI / AES-GCM)   │
                    │  ├── cloudflare-api.js (CF REST v4)      │
                    │  ├── binary.js       (find/install CLI)  │
                    │  ├── yaml-config.js  (config.yml gen)    │
                    │  ├── validation.js   (mapping & ingress) │
                    │  └── supervisor.js   (cloudflared proc)  │
                    └────────────────────┬─────────────────────┘
                                         │
                              src/api/dispatch.js
                         (显式动作白名单 + 权限上下文)
                                         │
          ┌──────────────────────────────┴──────────────────────────────┐
          │                                                             │
┌─────────▼───────────────────────┐                 ┌───────────────────▼───────────────┐
│ 独立软件 (Windows 托盘软件)       │                 │ DSH 插件 (cft-studio-dsh)          │
│ TrayHost.cs (.NET WinForms)     │                 │ index.js (Host apply):            │
│  └─ runtime\node.exe 子进程      │                 │  ├─ ctx.webServer owner 路由       │
│     standalone-server.js        │                 │  │   /__cf-tunnel-studio/*        │
│     ├─ 静态 SPA (public/)       │                 │  ├─ /cf-tunnel-studio 命令        │
│     ├─ POST /api/action         │                 │  └─ cf_tunnel_studio 工具         │
│     └─ 会话 Cookie/Bearer 鉴权   │                 │                                  │
│ 浏览器共享 React-less UI         │                 │ client.js (宿主 React UI):        │
│ mini-dom + view-kit/shared-view │                 │ 同一套 view-kit + shared-view      │
└─────────────────────────────────┘                 │ 5 个槽位挂载（不重复）            │
                                                    └──────────────────────────────────┘
```

## 2. 设计原则

### 单一核心，双端复用
- 所有业务逻辑只在 `src/core/` 实现一次。DSH 插件打包时将 `src/core` 与 `src/api` 原样复制到 `packages/dsh-plugin/core` 与 `packages/dsh-plugin/api`，保证 bundle 自包含（不引用包外相对路径）。
- UI 同理：`src/ui/view-kit.js` 与 `src/ui/shared-view.js` 是纯浏览器脚本（顶层 `var`），在独立软件里通过 `<script>` 加载挂在 `window`；在 DSH 里构建脚本把它们拼接进 `window.__ModuleLoader__.load({ factory(require) { ... } })` 函数体内部，局部变量不污染全局。
- `shared-view` 规定**只有根组件 `StudioApp` 调用 hooks，其余区域全部是普通纯函数返回宿主标签 vnode**。因此在 DSH 中直接映射到宿主 `React.createElement` 与 React hooks（组件引用恒定，输入框不重建、焦点不丢失），在独立软件中映射到 `mini-dom`（同一组 hooks 顺序的轻量渲染器）。
- 输入事件差异封装在 `view-kit.textInput`：React 环境绑定 `onChange`（兼容中文输入法组合输入），mini-dom 环境绑定 `onInput`（每次按键触发），并统一使用函数式 `setState(prev => ...)` 防止同批更新闭包覆盖。

### 数据目录与隔离
- 默认 `dataDir = ~/.cf-tunnel-studio`，可通过 DSH 行配置 `config.dataDir` 或环境变量 `CFTUNNEL_DATA_DIR` / CLI `--data-dir` 指定。
- 所有配置、凭据、日志、PID 都在该目录下，绝不写入 `~/.cloudflared/config.yml`。
- `state.json` 使用原子写入（临时文件 + `renameSync`）与目录型跨进程文件锁 `locks/state.lock`（含 owner PID 与 token，防陈旧锁误删新锁）。`mutate` 内每次先从磁盘重读最新 state 再合并，避免双进程互相覆盖配置。

### 隧道模式精确区分
Cloudflare 隧道有两种配置来源，混用会导致本地 `config.yml` 被忽略或推送 API 报 400：
- `config_src: 'local'` → 本插件 `mode: 'local'`：
  - 本地写 `<tunnelId>.json` 凭据与独立 `config.yml`（`tunnel` + `credentials-file` + `protocol` + `ingress`）。
  - 启动命令：`cloudflared tunnel --config <cfg> --no-autoupdate --metrics 127.0.0.1:<port> --logfile <log> --output default --loglevel info run <tunnelId>`（按 UUID 运行不需要 `cert.pem`）。
  - 启动前必跑 `cloudflared tunnel --config <cfg> ingress validate` 预检，失败即阻止启动。
- `config_src: 'cloudflare'`（Dashboard 托管）→ 本插件 `mode: 'token'`：
  - 隧道令牌写入 `<runtime>/token.txt`（限权），通过 `--token-file` 传给 `cloudflared tunnel ... run --token-file <file>`（避免令牌出现在进程命令行或环境变量块）。
  - ingress 通过 CF API `GET/PUT .../configurations` 更新，使用 `mergeRemoteIngress` 合并保留非本插件托管规则与 `warp-routing` 等顶层字段。无映射/无自定义规则时不主动改动远端配置。

### 进程生命周期与跨进程去重
- **日志句柄继承**：子进程 `stdio: ['ignore', logFd, logFd]` 直接继承文件句柄写日志（父进程打开后关闭自己的 fd 副本，子进程持有内核句柄）。父进程退出不会关闭子进程管道（避免 EPIPE/SIGPIPE 杀死后台隧道），每次启动旧日志轮转为 `cloudflared.log.prev`。
- **就绪与健康**：
  - 优先通过 metrics HTTP `http://127.0.0.1:<port>/ready` 与 `/metrics`（解析 `cloudflared_tunnel_ha_connections`）判断边缘就绪与活跃连接数。
  - 日志解析 `Registered tunnel connection` 兼容 JSON 与默认文本两种格式。
- **跨进程归属与防重复拉起**：
  - `supervisor.pid.json` 记录 `{ pid, marker, metricsPort, configHash }`。归属标记对 local 是本软件目录下的 `config.yml` 路径，对 token 是 `token.txt` 路径，对快速隧道是 `--url` 的目标服务 URL。
  - 进程存活时用 `inspectPid`（WMI CIM 按 PID 过滤查询，带 8 秒超时）核对命令行包含 `cloudflared` 与该 marker 才认领/停止；若探测超时无法核实（`probeOk: false`）则标记 `unknown` 状态并**拒绝重复拉起、拒绝强杀**，安全优先。
- **双实例不互相干扰**：在 `~/.cf-tunnel-studio/locks/run-<key>.lock` 上加跨进程锁，进入锁后先探测该隧道是否已由另一实例拉起——是则返回 `alreadyRunning`，绝不启动第二份。跨进程停止同理按 PID 记录与归属核验执行。

### 权限分层
- **UI / CLI**（用户在界面登录 owner 或本地持有 runtime.json key）：可执行全部动作，包括显式确认的 DNS 覆盖与删除远端隧道（删除远端隧道必须额外传入完整 `confirmTunnelId` 且确认权限上下文允许）。
- **DSH 人类命令** `/cf-tunnel-studio`：允许 owner 配置映射、DNS 同步与启停，禁止删除 Cloudflare 远端隧道。
- **DSH Agent 工具** `cf_tunnel_studio`：
  - 工具参数 schema 不含 `apiToken` / `tunnelToken` 字段，密钥绝不进入模型上下文。
  - 上下文 `allowDnsOverwrite=false`：即使模型传入 `overwriteDns: true` 也不会覆盖冲突 DNS。
  - 上下文 `allowDestructive=false`：禁止删除远端隧道（且在权限校验失败前零副作用）。
  - 禁止安装二进制（下载执行外部可执行文件需用户在界面点击）、禁止改系统开机自启、禁止关闭服务、禁止批量导入配置；`test_public_url` 只允许测试已在映射列表中的域名。

## 3. 槽位策略（DSH 0.4.0-rc.2）
- `main`（key `cf-tunnel-studio`）+ `sidebar.panellist`（id `cf-tunnel-studio`，order 25）：左侧一级导航图标与完整中心面板，返回按钮通过 `ctx.layout.selectPanel(null)` 回到对话。
- `settings.section`（id `cf-tunnel-studio`）+ `settings.section.icon`：设置页独立标签。
- `plugins.bundle.config`（key `cft-studio-dsh`，即 npm 包名）：bundle 详情页专属区块；在 `view === 'summary'` 时渲染单行摘要提示，在 `view === 'page'` 时渲染完整管理台。
- 不再同时注册 `plugins.detail.section`，避免同一详情页出现两份管理台。
