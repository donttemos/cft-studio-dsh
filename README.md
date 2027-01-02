# CF Tunnel Studio

[中文（默认）](./README.md) | [English](./README.en.md)

> 以 **Cloudflare Tunnel** 为通道，把**公网域名**灵活映射到**指定本地端口（或局域网设备端口）**的内网穿透管理工具。
> 同一套核心引擎，两种交付形态：**DSH 插件（npm 包名 `cft-studio-dsh`）** 与 **Windows 独立软件（托盘常驻 + 浏览器管理台 + CLI，内置 Node 运行时免配置）**。
>
> 当前版本：**v1.1.3**（完整更新历史见 [CHANGELOG.md](./CHANGELOG.md)）

[![npm version](https://img.shields.io/npm/v/cft-studio-dsh?label=npm%3A%20cft-studio-dsh)](https://www.npmjs.com/package/cft-studio-dsh)
[![GitHub release](https://img.shields.io/github/v/release/donttemos/cft-studio-dsh)](https://github.com/donttemos/cft-studio-dsh/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![DSH](https://img.shields.io/badge/DSH-%5E0.4.0--rc.2-5b7cfa)](https://github.com/donttemos/cft-studio-dsh)

- **GitHub 仓库**：<https://github.com/donttemos/cft-studio-dsh>
- **npm 插件包**：<https://www.npmjs.com/package/cft-studio-dsh>
- **独立软件下载**：<https://github.com/donttemos/cft-studio-dsh/releases/latest>

![CF Tunnel Studio 管理台](./docs/screenshots/standalone-mappings-light.png)

---

## 🔗 关联插件与快捷导航

本仓库与同作者的 **DSH 内网穿透插件（DSH Tunnel Console）** 互为配套、可独立使用也可同时安装：

| 插件 | 定位与适合场景 | 安装 / 直达链接 |
| --- | --- | --- |
| **CF Tunnel Studio**（本项目，npm: `cft-studio-dsh`） | 面向**任意业务端口与任意公网域名**的映射（NAS、Web 服务、内网服务器等，支持 HTTP/HTTPS/TCP/SSH/RDP/SMB），多隧道与多映射管理；**不修改 `~/.cloudflared/config.yml`**，不打断 DSH 自身的穿透隧道。 | - npm：<https://www.npmjs.com/package/cft-studio-dsh><br>- GitHub：<https://github.com/donttemos/cft-studio-dsh><br>- DSH 内入口：左侧「CF 穿透」图标 / 设置 → CF Tunnel Studio（端口穿透） |
| **DSH Tunnel Console**（DSH 内网穿透插件，npm: `dsh-tunnel-console`） | 专注把 **DSH 自身的 Web 管理界面**通过 Cloudflare Tunnel / ZeroNews 一键穿透到公网，并提供固定反向代理、限时短码登录、临时分享链接、设备配对与登录设备管理。 | - npm：<https://www.npmjs.com/package/dsh-tunnel-console><br>- GitHub：<https://github.com/donttemos/dsh-tunnel-console><br>- DSH 内快捷跳转：安装 CF Tunnel Studio 后，在 **设置 → CF Tunnel Studio（端口穿透）→ 设置与诊断 →「关联插件与快捷导航」** 点击「**一键打开 DSH 内网穿透控制台设置**」即可直达（底层使用 DSH 原生 `settingsNavigation.open({ section: 'tunnel-console' })`） |

> **共存安全**：两者互不覆盖对方的隧道配置。DSH Tunnel Console 管理 `~/.cloudflared/config.yml` 与固定代理端口；CF Tunnel Studio 的全部配置、凭据、日志都放在独立数据目录（默认 `~/.cf-tunnel-studio`），并通过进程归属多重核验避免误操作其它 `cloudflared` 进程。

---

## 一、两种形态怎么选

| 形态 | 适合场景 | 运行方式与入口 | 获取方式 |
| --- | --- | --- | --- |
| **DSH 插件**（npm：`cft-studio-dsh`） | 日常使用 DSH，希望直接在 DSH 内管理穿透、让 Agent 用工具查询/增删映射 | 左侧导航「**CF 穿透**」图标（一级完整面板）、**设置 → CF Tunnel Studio（端口穿透）**、插件详情页管理区块、`/cf-tunnel-studio` 聊天命令、Agent 工具 `cf_tunnel_studio` | npm 包名 **`cft-studio-dsh`**（`packages/dsh-plugin/` 即对应源码目录） |
| **独立软件**（Windows 便携版） | 不开 DSH 也想穿透、想让穿透随 Windows 登录常驻后台、需要纯命令行批量操作 | 解压 ZIP → 双击 `CfTunnelStudio.exe` → 右下角托盘图标 →「打开管理控制台」（浏览器打开 `127.0.0.1` 随机回环端口）或运行 `cf-tunnel.cmd` | [GitHub Releases 下载](https://github.com/donttemos/cft-studio-dsh/releases/latest)（`cf-tunnel-studio-standalone-v1.1.3-win-x64.zip`，内置 `node.exe`） |

**两种形态共享同一套核心与数据：**
- 默认共用数据目录 `~/.cf-tunnel-studio`（Windows 即 `%USERPROFILE%\.cf-tunnel-studio`）。在 DSH 插件里配的域名映射，打开独立软件就能看到并继续操作，反之亦然。
- **跨进程安全锁与进程归属核验**：两边同时操作同一隧道时不会重复拉起第二个 `cloudflared`；停止前会精确核对命令行参数、数据目录归属与进程 `CreationDate`（防 PID 复用），不误杀其它进程。
- **生命周期隔离**：默认开启「关闭控制台 / 重载 DSH 插件时保持隧道后台运行」，界面只是查看与控制面板。

## 二、核心功能

1. **域名 ↔ 端口映射（主功能）**
   - 目标地址支持 `127.0.0.1`（默认）或局域网 IP（如 `192.168.1.50` 的 NAS、路由器或另一台主机）。
   - 源站协议：`HTTP`、`HTTPS`（可跳过自签名 TLS 验证）、`TCP`、`SSH`、`RDP`、`SMB`。
   - 支持 ingress **路径正则**（同一域名下 `^/v1` → `3001`、`^/v2` → `3002`，路径规则优先于泛域名规则）；支持 `httpHostHeader`、`originServerName`（SNI）、`connectTimeout` 等高级参数。
   - 每条映射实时显示本地端口监听状态、隧道健康、一键测试公网可达性（HTTP 状态码 + Ray ID）与查询 **Cloudflare Access** 保护状态。
2. **三种隧道来源**
   - **新建本地托管隧道（推荐）**：Cloudflare API 创建 `config_src=local` 隧道，自动生成本地 `credentials.json` 与独立 `config.yml`（写前用 `cloudflared tunnel ingress validate` 预检并自动备份），**无需 `cert.pem`**。
   - **接管已有隧道**：自动识别 Dashboard 托管（远端 ingress 通过 API **增量合并**，保留其它规则与 `warp-routing`/`originRequest`，托管精确域名优先于泛域名，兜底规则沉底）与本地托管隧道。
   - **导入 Tunnel Token**：Token 写入限权文件用 `--token-file` 读取（不出现在命令行参数里）；纯 Token 模式无 API Token 时如实提示并沿用 Dashboard 已配置的 Public Hostname。
3. **DNS 自动配置与严格冲突保护**：按最长后缀匹配 Zone 自动创建 `CNAME → <tunnelId>.cfargotunnel.com`（开启橙云代理）；默认**绝不覆盖**同名已有 A/AAAA/其它 CNAME，冲突需用户显式确认；域名改名 A→B 时自动清理不再被引用的旧 CNAME。
4. **临时快速隧道**：免登录一键启动 `*.trycloudflare.com` 临时公网地址（Cloudflare 匿名服务可能对部分共享出口 IP 返回 `429`，界面有明确提示）。
5. **进程健康、自愈与安全安装**
   - 区分「进程存活」与「边缘连接在线」：结合 metrics `/ready`、`cloudflared_tunnel_ha_connections` 与日志连接事件判断真实连接数与 colo。
   - 看门狗退避重启与熔断保护；`HTTP/2` / `QUIC` / `auto` 协议切换与 IPv4/IPv6 偏好设置。
   - `cloudflared` 一键安装默认只走 **GitHub 官方 Release**（除非用户显式配置镜像前缀），Windows 上**强制校验 Cloudflare Authenticode 代码签名**通过后才允许执行与落盘。

## 三、快速安装与使用

### A. DSH 插件（npm 包名：`cft-studio-dsh`）

**方式 1：从 npm 安装（推荐）**

在 DSH 的「插件 → 添加插件 / 从 npm 安装」中输入包名：

```text
cft-studio-dsh
```

或在本 profile 目录（例如 `~/.dsh/profiles/desktop`）执行：

```bash
pnpm add cft-studio-dsh
```

安装并启用 `cft-studio-dsh` 后，左侧导航栏会出现 **CF 穿透** 图标。

**方式 2：从 GitHub Release 或本地源码安装**

- 下载 Release 中的 `cft-studio-dsh-1.1.3.tgz`（或本仓库打包生成的同名 `.tgz`），通过插件管理器安装；
- 或在「插件 → 添加插件 → 本地目录」选择 `packages/dsh-plugin` 目录。

**首次配置**

1. 若系统未安装 `cloudflared`，点击面板顶部「一键安装 cloudflared」（安装到本软件数据目录，无需管理员权限）。
2. **授权二选一**：
   - **方式 A：网页一键登录（推荐，免 API Token）** —— 打开「**Cloudflare 授权**」顶部的「**网页一键登录 Cloudflare（免 API Token）**」卡片，点击「**一键打开网页登录 Cloudflare**」，浏览器会自动打开官方授权页 → 登录后点击你域名旁的「**Authorize（授权）**」→ 软件自动把签发的 `cert.pem` 下载到**本软件自己的数据目录**（三重隔离保护，**绝不覆盖你原有的 `~/.cloudflared/cert.pem`**），登录成功后即可直接用本地证书一键建隧道并自动配 DNS。
   - **方式 B：API Token** —— 在同一标签页下方填入 API Token（Account ID 可留空自动识别）→「验证并保存」。所需权限：
   - 账户（Account）→ **Cloudflare Tunnel → 编辑**
   - 区域（Zone）→ **DNS → 编辑**
   - 区域（Zone）→ **区域（Zone）→ 读取**
3. 回到「**域名端口映射**」，输入公网域名（如 `nas.example.com`）与本地端口（如 `5000`），点击「创建映射并上线」。

**DSH 聊天命令与 Agent 工具**

```text
/cf-tunnel-studio status
/cf-tunnel-studio add nas.example.com 5000
/cf-tunnel-studio list
/cf-tunnel-studio quick 3000
```

Agent 工具名为 `cf_tunnel_studio`，支持查询状态、增删/启停映射与隧道；**API Token、Tunnel Token 等密钥不经模型上下文传递**，也不能让模型执行覆盖冲突 DNS、删除远端隧道或安装二进制等高危操作。

### B. Windows 独立软件

1. 从 [GitHub Releases](https://github.com/donttemos/cft-studio-dsh/releases/latest) 下载 `cf-tunnel-studio-standalone-v1.1.3-win-x64.zip`，解压到普通目录（例如 `D:\Tools\cf-tunnel-studio`，避免 `C:\Program Files` 写权限限制）。
2. 双击 `CfTunnelStudio.exe`（或 `启动CF-Tunnel-Studio.cmd`），右下角出现蓝色云朵托盘图标。
3. 双击托盘图标或右键「打开管理控制台」即可在浏览器打开管理台（自动附带会话密钥；若手动访问，密钥位于 `%USERPROFILE%\.cf-tunnel-studio\runtime.json` 的 `key` 字段）。
4. 托盘菜单支持：启动/停止全部隧道、开关开机自动启动、「退出（隧道保持后台运行）」、「退出并停止全部隧道」（点击退出后托盘与后端均会彻底关闭并释放互斥锁，不会残留小图标）。
   - 命令行也可干净退出托盘：`CfTunnelStudio.exe --stop`（退出托盘与后端、隧道保持运行）或 `CfTunnelStudio.exe --stop-tunnels`（同时停止全部隧道）。
5. 可选运行 `安装桌面快捷方式.ps1` 在桌面创建快捷方式；也可用内置运行时直接跑 `cf-tunnel.cmd`。

### C. 命令行（CLI）

```bash
# 查看状态与映射
cf-tunnel status
cf-tunnel list

# 添加域名到本地端口映射并自动上线
cf-tunnel add --domain nas.example.com --port 5000 --tunnel <隧道profileId>
cf-tunnel add --domain app.example.com --port 3000 --new-tunnel my-tunnel
cf-tunnel add --domain router.example.com --port 80 --host 192.168.1.1 --scheme http

# 启停与移除
cf-tunnel start <隧道profileId>
cf-tunnel stop <隧道profileId>
cf-tunnel remove --domain app.example.com

# 免登录临时快速隧道
cf-tunnel quick --port 3000
```

独立版目录下的 `cf-tunnel.cmd` 已自动使用内置 `runtime\node.exe`，无需系统安装 Node；源码目录也可直接 `node src/cli.mjs`。

## 四、本地自动检测、已有凭证复用与 Agent / CLI 一键配置（不内置 AI）

### 1. 本地自动检测 + 直接使用本地已有凭证

面板「**Cloudflare 授权**」（未配置 API Token 时自动显示）与「**设置与诊断**」顶部均有「**本地自动检测与已有凭证**」卡片，点击「立即检测」即可只读扫描：

- **网页一键登录流程的安全细节**：
  - 仅把解析自 `https://dash.cloudflare.com/` 的登录链接用于自动打开浏览器（严格域名白名单，防止伪造链接钓鱼），登录卡片内同时显示可手动点击的「打开登录链接」和「取消登录」按钮。
  - 后台任务轮询进度、5 分钟超时自动清理；**若你原先已有一张本软件生成的证书，本次登录失败会自动恢复旧证书**，绝不留下空档。
  - 子进程随本软件关闭/插件卸载自动清理，绝不会留下孤立的登录进程。

- **`cloudflared` 可执行文件**：路径、版本与来源（系统安装或本软件托管目录）。
- **本地 `cert.pem` 登录证书**（执行过 `cloudflared login` 产生，检查有效期，**不读取私钥内容**）：
  - 没有 API Token 也能一键新建隧道：`cloudflared tunnel --origincert <cert.pem> create --credentials-file <隔离目录>/credentials.json`，凭据直接生成在本软件数据目录，不改动 `~/.cloudflared/config.yml`。
  - 自动配置 DNS CNAME：调用 `cloudflared tunnel --origincert <cert.pem> route dns`。**默认绝不传 `--overwrite-dns`**（cloudflared 自身会拒绝覆盖已有 DNS 记录），只有用户在界面明确确认覆盖时才加上。
  - 提示：Cloudflare 登录签发的 `cert.pem` 通常只授权登录时选择的那个域名后缀（Zone），超出该 Zone 的域名会给出清晰提示并附手动 CNAME 目标。
- **本机已有隧道凭据 JSON**（`~/.cloudflared/<TunnelID>.json`）：一键**导入到本软件隔离目录**（自动复制 `credentials.json` 并设限权），可选自动把 `config.yml` 里对应隧道的规则导入为映射。
  - **安全边界**：严格只允许导入 `~/.cloudflared` 目录下 UUID 命名的 `.json` 凭据文件（拒绝路径穿越读取任意文件），**绝不删除或修改原文件、绝不回显 `TunnelSecret` 明文**；导入默认**不立即 apply、不自动启动**（避免与原进程重复运行），且幂等（已导入不重复创建）。
- **环境变量已有 Token**：自动识别 `CLOUDFLARE_API_TOKEN` / `CF_API_TOKEN` 与 `TUNNEL_TOKEN` 是否已设置（仅报告存在性，不输出值）。

### 2. 让各家 Agent / CLI 一键操作配置（外部 Agent 用自己的模型）

本软件**不内置 AI / 大模型调用**。Claude Code、Codex、Cursor、Gemini CLI、OpenCode 等外部 Agent 或自动化脚本，可以通过以下标准接口直接一键操作配置。

#### 方式 A：标准 MCP Server（stdio，推荐）

包内与独立软件均已内置标准 MCP stdio 服务 `mcp-server.mjs`（npm 插件包根目录 `mcp-server.mjs`；独立软件 `app/src/mcp-server.mjs`，也可直接双击运行目录下的 `cf-tunnel-mcp.cmd`）。

- **一键获取可复制的配置片段**：打开面板「**设置与诊断 → 各家 Agent / CLI 一键操作配置**」，即可一键复制下面三种格式（在 DSH Electron 内会自动带上 `env: { ELECTRON_RUN_AS_NODE: "1" }`，避免拉起第二个 GUI 窗口）。
- **Claude Code 一行添加**（也可直接运行 `cf-tunnel agent-info` 查看）：
  ```bash
  claude mcp add cf-tunnel-studio -- node "<项目或安装目录>/mcp-server.mjs" --data-dir "<数据目录>"
  ```
- **通用 `mcpServers` JSON**（Claude Desktop / Cursor 等）：
  ```json
  {
    "mcpServers": {
      "cf-tunnel-studio": {
        "command": "node",
        "args": ["C:/path/to/mcp-server.mjs", "--data-dir", "C:/Users/you/.cf-tunnel-studio"]
      }
    }
  }
  ```
- **Codex `config.toml`**：
  ```toml
  [mcp_servers.cf-tunnel-studio]
  command = "node"
  args = ["C:/path/to/mcp-server.mjs", "--data-dir", "C:/Users/you/.cf-tunnel-studio"]
  ```
- **提供的 19 个 MCP 安全工具**：`status`、`detect_local`、`list_mappings`、`one_click_map`（参数给域名+端口即一键选/建隧道、写 DNS、启动并返回公网地址）、`create_tunnel`（`auto`/`cert` 本地凭证模式）、`cf_web_login`（Agent 发起网页登录拿到 `loginUrl` 交给用户授权，再轮询状态）、`import_local`（导入本地凭据）、`check_update` / `download_update`（GitHub 检测更新、按资产名下载并 SHA-256 校验）、`apply`、`start`、`stop`、`restart`、`quick_tunnel`、`stop_quick_tunnel`、`check_target`、`test_public_url`、`delete_mapping`、`get_logs`。
- **MCP 权限与密钥边界**：
  - 工具参数**不含** `apiToken` / `tunnelToken` 等密钥字段，也不会返回 `TunnelSecret` 或私钥；
  - 绝不覆盖冲突 DNS（`allowDnsOverwrite: false`）；`import_local` 只能读 `.cloudflared` 目录下的凭据 `.json`；
  - 不能通过 MCP 安装二进制、修改系统自启、删除远端 Cloudflare 隧道或关闭宿主服务；
  - MCP stdio 严格只输出 JSON-RPC 帧到 stdout，退出时保持后台隧道继续运行。

#### 方式 B：CLI 一键命令（全部支持 `--json`）

独立版解压目录下的 `cf-tunnel.cmd`（源码下为 `node src/cli.mjs`）：

```bash
# 网页一键登录 Cloudflare（自动打开官方网页签发本地证书；远程/无界面环境用 --no-open 只输出链接）
cf-tunnel login-web --json
cf-tunnel login-web --no-open --json

# 本地自动检测（只读）
cf-tunnel detect --json

# 导入本地已有隧道凭据（可选 --apply --start）
cf-tunnel import-local --file <TunnelID>.json --json

# 一键把域名映射到端口：不传 --tunnel 时自动选已有隧道；没有隧道时按 API Token / 本地 cert.pem 自动新建
cf-tunnel add --domain nas.example.com --port 5000 --json

# 获取 MCP / Claude Code / Codex 接入配置（机器可读 JSON）
cf-tunnel agent-info --json
```

所有命令加 `--json` 时输出机器可读 JSON，出错时以非零退出码退出并在 stderr 输出 `{"ok":false,"error":"..."}`，方便任何脚本或 CLI Agent 解析。

#### 方式 C：通过 GitHub 检测更新并下载更新包

面板「**设置与诊断 → GitHub 版本更新检测与下载**」卡片提供可视化版本管理与下载（独立软件和 DSH 插件通用）：

- **版本检测**：调用 GitHub Releases API（默认仓库 `donttemos/cft-studio-dsh`，可用 `--repo owner/name` 或自定义仓库参数指定 Fork），按语义化版本（semver）比较当前版本与最新 tag（支持 `v1.2.3`、预发布号比较）。内置 **5 分钟结果缓存**避免触发 GitHub 匿名 API 60 次/小时限额；「检测更新」按钮可强制刷新；遇到限流或网络异常时给出清晰提示并保留「GitHub Release 页」一键跳转兜底。
- **按 Release 资产清单下载更新包**：展示 `standalone-*.zip`（独立版）、`cft-studio-dsh-*.tgz`（插件）、`source-*.zip` 等资产大小供选择（DSH 模式默认推荐插件 `.tgz`，桌面模式默认推荐独立 ZIP）。后台任务实时显示下载百分比、MB 进度与 SHA 校验进度。
- **SHA-256 完整性校验（默认强制核验）**：自动拉取同一 Release 中的 `SHA256SUMS.txt` 计算并比对 SHA-256（内置针对 GitHub 偶发 TCP 握手超时的自动重试与下载重连机制）；**哈希不匹配立即删除已下载文件并报错**，绝不保留可疑文件；若因网络波动暂未拿到校验清单，卡片会显示「重新校验 SHA-256」按钮，**无需重下大包即可对本地已下载文件重算校验**。校验结果与路径同时写入 `.meta.json` 回执，重开面板可在「最近已下载的更新包」列表查看。
- **安全解压与不自动覆盖运行文件**：
  - 下载接口**只接受 Release 清单中列出的资产名（`assetName`），不接受任意 URL**，防止提示词注入诱导下载外部恶意链接；下载链接域名限制为 `github.com`。
  - 独立版 ZIP 下载校验后自动解压到 `<数据目录>/updates/v<版本>/extracted`（Windows 使用逐条目 `ZipArchive` 解压并做 **Zip Slip 路径越界防护**）。
  - **不会自动执行下载的程序，也不会在软件运行中强行覆盖自身 EXE**（避免文件占用或损坏）。你可以直接到「解压目录」运行新版 `CfTunnelStudio.exe`（配置与 `~/.cf-tunnel-studio` 数据目录共享），或确认后手动复制覆盖；插件 `.tgz` 可在 DSH 插件管理器选择本地安装或到插件页更新。
- **Agent / CLI 一键检测与下载**：
  ```bash
  # 检测是否有新版本
  cf-tunnel update-check --json

  # 下载推荐更新包（自动 SHA-256 校验与解压）
  cf-tunnel update-download --json

  # 下载指定 Release 中的资产（先用 update-check 查看文件名）
  cf-tunnel update-download --asset cft-studio-dsh-1.1.3.tgz --json
  ```
  MCP 工具提供 **`check_update`** 和 **`download_update`**（同步等待下载与校验完成并返回本地路径），DSH 的 `cf_tunnel_studio` 工具同样新增了这两个动作。所有下载操作都不会自动执行更新文件。

#### 方式 D：DSH 内置 Agent 工具与本地 HTTP API

- DSH 内置 Agent 工具 **`cf_tunnel_studio`** 已新增 `detect_local` 与 `import_local` 动作，`create_tunnel` 支持 `source: auto | api | cert`。
- 独立管理台运行期间，外部 Agent 也可读取数据目录 `runtime.json` 中的 `url` 和 `key`，调用 `POST <url>/api/action`（Header `Authorization: Bearer <key>`，Body `{"action":"detectLocalEnvironment","params":{}}` 等）。

---

## 五、协议与安全注意事项

1. **HTTP(S) 与裸 TCP 类协议区别**：`HTTP`/`HTTPS` 映射可直接通过浏览器访问 `https://域名`；`TCP`/`SSH`/`RDP`/`SMB` ingress 规则会正确下发，但 Cloudflare 公网客户端需配合 `cloudflared access` 或 **Cloudflare WARP** 连接（界面内有对应提示）。
2. **公网暴露建议加 Cloudflare Access**：NAS、后台管理等敏感服务暴露到公网后，建议在 Cloudflare Zero Trust 配置 **Access** 策略；卡片上的「Access」按钮可查询域名是否已被 Access 覆盖。
3. **本机管理台与接口安全**：
   - 独立软件仅监听 `127.0.0.1`，校验 `Host`/`Origin`（防 DNS 重绑定），`HttpOnly; SameSite=Strict` Cookie + 自定义 CSRF 头。
   - DSH 插件所有管理 HTTP 路由要求登录（`auth: 'required'`）并二次校验 `owner` peer（非 owner 返回 403）。
4. **密钥存储**：Windows 使用当前用户 **DPAPI** 加密落盘（插件内同时镜像至 `ctx.credentials`），非 Windows 使用 AES-256-GCM + `0600` 权限文件；导出备份与诊断包默认脱敏不含密钥。

## 六、数据目录结构

默认数据目录 `~/.cf-tunnel-studio`：

```text
~/.cf-tunnel-studio/
├── state.json                  # 非密钥配置：设置、隧道与映射（原子写入）
├── secrets/                    # DPAPI / AES-GCM 加密密钥文件（仅限当前用户权限）
├── tunnels/<profileId>/        # 每个隧道独立隔离目录
│   ├── config.yml              # 本软件生成的配置（不写入 ~/.cloudflared/config.yml）
│   ├── credentials.json        # local 模式凭据（限权）
│   ├── token.txt               # token 模式令牌文件（供 --token-file 使用）
│   ├── cloudflared.log         # 运行日志（上次日志在 .prev）
│   ├── backups/                # 最近 5 份配置备份
│   └── supervisor.pid.json     # PID 与归属核验记录
├── runtime.json                # 独立软件后端端口/会话密钥（仅限当前用户）
└── locks/                      # 跨进程文件锁（心跳续期 + 原子破锁）
```

## 七、开发与构建

环境要求：Node.js ≥ 20.11（推荐 22），Windows 下编译托盘 EXE 使用系统自带 `.NET Framework` 的 `csc.exe`（无需 Visual Studio）。核心运行时**零第三方 npm 依赖**。

```bash
npm test                      # 93 项单元/集成/回归测试（假 cloudflared + 本地模拟 CF API，绝不触碰真实进程）
npm run build                 # 同步核心、生成 client.js（原子写入）、编译托盘 EXE、组装独立目录
npm run verify:ui             # 无头 Edge 真实浏览器 + DSH Host/Client 全链路验证
npm run verify:tray           # 独立托盘 EXE 端到端验证（单实例、看门狗自愈等）
npm run package               # 生成 release/ 下 ZIP / tgz / 源码包与 SHA256SUMS.txt
```

目录结构：

```text
cft-studio-dsh/
├── src/                        # 唯一源码事实来源（core / api / server / ui / dsh / cli.mjs）
├── packages/dsh-plugin/        # 自包含 DSH bundle（npm 包名 cft-studio-dsh）
├── standalone/TrayHost.cs      # Windows 托盘宿主（C# 5 / .NET Framework 兼容）
├── scripts/                    # 构建、测试验证、打包脚本
├── tests/                      # node:test 测试与隔离测试辅助
├── docs/                       # 架构说明、验证报告与 README 截图
└── LICENSE
```

更详细的架构与验证记录见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) 与 [docs/VERIFICATION.md](./docs/VERIFICATION.md)。

## 八、更新日志（Changelog）

完整版本历史见 [CHANGELOG.md](./CHANGELOG.md)。

### v1.1.3（当前版本 · 热修复）

- **修复覆盖带 Windows 只读属性的 `credentials.json` 报 `EPERM: operation not permitted, rename ...credentials.json.<pid>.<hex>.tmp`**：真实 `cloudflared tunnel create` 写出凭据文件后会设置 Windows **只读（ReadOnly）属性**，而 Windows 上 `fs.renameSync` 不允许直接覆盖只读目标文件。
  - `writeFileAtomicSync` 现在在 `renameSync` 前主动清除目标文件的只读属性，并对 `EPERM`/`EACCES`/`EBUSY` 内置最多 5 次退避重试（重试时配合强制清除只读后移除旧文件再原子改名）；`finally` 中彻底清理残留 `.tmp` 文件。
  - `writeCredentialsFile` 在写入前后都会清除只读属性（ACL 权限收紧不变，文件仍可后续正常更新）；登录时的 `cert.pem` 备份/回滚与复制路径同样清理只读属性，防止后续覆盖再遇 `EPERM`。

### v1.1.2（热修复）

- **修复本地证书建隧道报 `open ...\bootstrap-command.yml: The system cannot find the file specified`**：之前为了防止 cloudflared 读取用户默认 `~/.cloudflared/config.yml`，把 `--config` 指到了一个未先落盘的隔离文件路径，而真实 `cloudflared` 只要显式指定 `--config` 就强制要求文件存在。现在运行 `tunnel create` 与 `route dns` 前都会先原子写入有效的最小 YAML 引导配置文件（保持隔离不碰用户配置），测试假程序也同步补齐了 `--config` 不存在即报错的真实行为。
- **修复任务栏托盘小图标点「退出」后应用不退出**：原 `ExitApplicationCleanly` 先设置了 `exiting = true` 再调用 `RunOnUiThread`，而 `RunOnUiThread` 第一行因 `exiting` 为 true 直接返回，导致 `ExitThread()`/`Application.Exit()` 根本没执行，托盘和后端后端停止后宿主进程变「幽灵图标」常驻。
  - 现在菜单点击与 `--stop` 命令共用统一的 `BeginExit` 退出路径：UI 线程立即响应不再假死，后台线程完成后端关闭，`Application.Exit()` + `ExitThread()` + 超时兜底 `Environment.Exit(0)` 多重保障进程必定退出并释放互斥锁。
  - 同时新增命令行干净退出方式：`CfTunnelStudio.exe --stop`（退出托盘与后端，隧道保持后台）和 `CfTunnelStudio.exe --stop-tunnels`（退出并停止全部隧道）。

### v1.1.1（热修复）

- **修复「证书校验失败：下载的文件不是有效的 X509 证书」**：Cloudflare 官方 `cloudflared login` 实际签发的 `cert.pem` 是 `-----BEGIN ARGO TUNNEL TOKEN-----` 令牌型 PEM 封装（而非 X.509 `BEGIN CERTIFICATE` 头），原严格 X.509 头校验误拒了真实证书。现统一兼容 ARGO TUNNEL TOKEN、X.509 PEM 及令牌包格式（同时仍会拦截 HTML 错误页等损坏文件）。
- **登录失败强制回滚旧证书**：任何原因导致的登录失败或取消，只要此前已有有效证书，都会强制覆盖还原旧证书，不留半成品文件。
- 如果你在 `v1.1.0` 上遇到过该报错，证书文件很可能已经完整下载在 `<数据目录>/cloudflare-login/cert.pem` 中：升级到 `v1.1.1` 后打开「本地自动检测」即可直接被识别为可用证书，无需重新登录（本地检测不做错误的 X.509 头判断）。

### v1.1.0

相较 `v1.0.0` 的主要新增与修复：

- **🆕 GitHub 检测更新与下载更新包**：内置 Release 版本检测（semver 比较、5 分钟缓存、限流降级提示）与更新包后台下载（实时百分比进度、自动比对 `SHA256SUMS.txt`、哈希不符立即删文件、网络重试与「重新校验 SHA-256」免重下重验、Zip Slip 防护隔离解压，绝不自动执行或覆盖运行中程序）。支持界面卡片、CLI `update-check` / `update-download`、MCP `check_update` / `download_update` 与 DSH 工具。
- **🆕 网页一键登录 Cloudflare（免 API Token）**：一键打开官方网页授权签发本地 `cert.pem` 到本软件隔离目录（三重隔离不覆盖用户原有 `~/.cloudflared/cert.pem`，防钓鱼链接白名单、可取消、失败保留旧证书）。支持 CLI `login-web` 与工具 `cf_web_login`。
- **🆕 本地自动检测与已有凭证复用**：只读扫描 `cloudflared`、本地 `cert.pem`、已有隧道凭据 JSON、`config.yml` 规则与环境变量 Token；无 API Token 可用 `cert.pem` 建隧道与配 DNS（默认不覆盖冲突 DNS），或一键导入本地凭据（路径穿越防护、默认不启动、幂等）。
- **🆕 内置标准 MCP stdio Server（不内置 AI）**：`mcp-server.mjs` 提供 **19 个零密钥安全工具**；CLI 新增 `--json` 机器可读子命令；DSH 工具 `cf_tunnel_studio` 扩展 5 个动作；面板新增「各家 Agent / CLI 一键操作配置」卡片可一键复制接入配置。
- **关联插件快捷导航**：内置一键跳转配套 DSH 内网穿透插件 [DSH Tunnel Console](https://github.com/donttemos/dsh-tunnel-console)（npm `dsh-tunnel-console`）设置页；中英文 README 以中文为主并附英文完整版。
- **关键修复**：修复渲染期访问未声明 `inject` 的 `ctx.locale` 导致设置页槽位被永久淘汰（`abdicate`）的问题；统一用 `ctx.get()` 读取服务并加入本地 ErrorBoundary 防淘汰；构建产物原子写入。

### v1.0.0（首个发布版）

- 首版双形态交付（DSH 插件 + Windows 独立软件）：域名↔本地/局域网端口映射、新建/接管/Token 三种隧道来源、DNS 冲突保护、远端 ingress 增量合并、进程归属多重核验与看门狗自愈、共享数据目录双形态协同。

## License

[MIT](./LICENSE)
