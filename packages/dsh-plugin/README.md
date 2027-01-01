# CF Tunnel Studio（DSH 插件 · npm 包 `cft-studio-dsh`）

[中文（默认）](./README.md) | [English](./README.en.md)

> 以 Cloudflare Tunnel 为通道，把**指定公网域名**映射到**指定本地端口或局域网设备端口**的 DSH 原生插件。与 Windows 独立软件共用同一核心引擎，双形态共享 `~/.cf-tunnel-studio` 配置与后台隧道进程。

- **npm 包名**：[`cft-studio-dsh`](https://www.npmjs.com/package/cft-studio-dsh)
- **GitHub 仓库**：<https://github.com/donttemos/cft-studio-dsh>
- **完整中文说明 / English README**：见仓库 [README.md](https://github.com/donttemos/cft-studio-dsh#readme) / [README.en.md](https://github.com/donttemos/cft-studio-dsh/blob/main/README.en.md)

## 安装

在 DSH「插件 → 添加插件 → 从 npm 安装」中输入包名 **`cft-studio-dsh`**，或在 profile 目录执行：

```bash
pnpm add cft-studio-dsh
```

启用后即可使用；也可安装 GitHub Release 中的 `cft-studio-dsh-1.0.0.tgz` 或本地目录。

## 面板入口

- 左侧导航栏「**CF 穿透**」图标（完整一级面板）
- **设置 → CF Tunnel Studio（端口穿透）**
- 插件详情页「设置」区块
- 聊天命令 `/cf-tunnel-studio`（如 `status`、`list`、`add app.example.com 8080`、`quick 3000`）
- Agent 工具 `cf_tunnel_studio`（含 `detect_local`、`import_local` 本地凭证、`cf_web_login` 网页登录、`check_update`/`download_update` GitHub 更新检测与下载校验、以及 `create_tunnel` `source=auto|api|cert`；密钥不经模型传递，高危操作受限）
- 内置 **MCP stdio Server**（本包根目录 `mcp-server.mjs`，导出子路径 `cft-studio-dsh/mcp`）：Claude Code / Codex / Cursor 等外部 Agent 可直接通过 MCP 或 CLI `--json` 一键操作配置（不内置 AI，外部 Agent 使用自己的模型）。详见「设置与诊断 → 各家 Agent / CLI 一键操作配置」一键复制 MCP 配置。
- **网页一键登录 CF（免 API Token）**：「Cloudflare 授权」顶部点「一键打开网页登录 Cloudflare」自动打开官方授权页，登录并授权域名后自动把 `cert.pem` 下载到本插件隔离目录（三重隔离，绝不覆盖你原有的 `~/.cloudflared/cert.pem`），随后即可一键用本地证书建隧道配 DNS。也支持 CLI `login-web` 与 MCP/Agent 工具 `cf_web_login`。

## 关联插件快捷导航（DSH 内网穿透控制台 `dsh-tunnel-console`）

同一作者的另一款插件 **DSH Tunnel Console** 专注把 **DSH 自身的 Web 管理界面**通过 Cloudflare Tunnel / ZeroNews 一键穿透到公网（含限时短码登录、临时分享链接、设备配对）；本插件 `cft-studio-dsh` 则面向任意业务端口与任意公网域名的映射，**两者互补且互不改写对方的隧道配置**。

- **面板内一键直达**：打开 **设置 → CF Tunnel Studio（端口穿透）→ 设置与诊断**，在底部「**关联插件与快捷导航**」卡片点击「**一键打开 DSH 内网穿透控制台设置**」（调用 DSH 原生 `settingsNavigation.open({ section: 'tunnel-console' })`）。
- **GitHub**：<https://github.com/donttemos/dsh-tunnel-console>
- **npm**：<https://www.npmjs.com/package/dsh-tunnel-console>

## 快速开始

1. **准备 `cloudflared`**：若未安装，点击顶部「一键下载安装 cloudflared」（安装到本软件数据目录，默认官方 GitHub Release 并强制校验 Cloudflare 代码签名，无需管理员权限）。
2. **授权（推荐）**：打开「Cloudflare 授权」，填入 API Token 并验证保存。所需权限：
   - 账户 → Cloudflare Tunnel → 编辑
   - 区域 → DNS → 编辑
   - 区域 → 区域 → 读取
3. **一键穿透**：回到「域名端口映射」，输入公网域名与本地端口（或局域网 IP 端口），点击「创建映射并上线」。自动完成建隧道/复用隧道、CNAME 写入（默认不覆盖冲突记录）、ingress 校验与启动并等待边缘连接就绪。

也可在「隧道管理」接管已有隧道或导入 Tunnel Token，或在「临时快速隧道」一键体验免登录 `*.trycloudflare.com` 地址。

## 共存与安全

- 所有配置与密钥保存在独立目录 `~/.cf-tunnel-studio`，**绝不默认读写或覆盖 `~/.cloudflared/config.yml`**，不影响 DSH Tunnel Console 管理的 DSH 自身公网隧道。
- 远端（Dashboard）托管隧道采用增量合并 ingress：只增删本插件托管的域名规则，保留其它所有规则与 `originRequest`。
- Windows 下密钥使用 DPAPI 加密并镜像至 `ctx.credentials`；默认插件重载时后台隧道保持运行。

## License

[MIT](./LICENSE)
