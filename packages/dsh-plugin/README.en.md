# CF Tunnel Studio (DSH Plugin · npm `cft-studio-dsh`)

[中文（默认）](./README.md) | [English](./README.en.md)

Map **public domains** to **specific local ports or LAN device ports** through Cloudflare Tunnel inside DeepSeek Harness. Shares the same engine and data directory (`~/.cf-tunnel-studio` by default) as the Windows standalone app.

- **npm package**: [`cft-studio-dsh`](https://www.npmjs.com/package/cft-studio-dsh)
- **GitHub repository**: <https://github.com/donttemos/cft-studio-dsh>
- **Full documentation**: [README.md (中文)](https://github.com/donttemos/cft-studio-dsh#readme) · [README.en.md](https://github.com/donttemos/cft-studio-dsh/blob/main/README.en.md)

## Install

Install npm package **`cft-studio-dsh`** from DSH **Plugins → Add plugin → from npm**, or in your profile directory:

```bash
pnpm add cft-studio-dsh
```

## Where to open it

- Sidebar icon **CF 穿透 / CF Tunnel** (full main panel)
- **Settings → CF Tunnel Studio（端口穿透）**
- Bundle detail page **Settings** section
- Slash command `/cf-tunnel-studio` (`status`, `list`, `add app.example.com 8080`, `quick 3000`, …)
- Least-privilege agent tool `cf_tunnel_studio` — includes `detect_local`, `import_local`, `cf_web_login`, `check_update` and `download_update` (GitHub update check & SHA-256-verified package download), plus `create_tunnel` `source: auto | api | cert` (secrets never enter model context).
- **Built-in MCP stdio server**: `mcp-server.mjs` in the package root (also exported as `cft-studio-dsh/mcp`). External Agents (Claude Code, Codex, Cursor, etc.) use their own models to configure tunnels via MCP or CLI `--json` — no built-in LLM calls. Copy ready-made configs from **Settings → CF Tunnel Studio → 设置与诊断**.
- **One-click Cloudflare web login (no API Token)**: on **Cloudflare 授权** click **「一键打开网页登录 Cloudflare」** — opens Cloudflare's official page in your browser and downloads `cert.pem` into the plugin's isolated directory (triple isolation, never overwrites your `~/.cloudflared/cert.pem`). Also available via CLI `login-web` and MCP/Agent `cf_web_login`.

## Companion plugin & quick navigation (DSH Tunnel Console)

By the same author, **DSH Tunnel Console** (npm `dsh-tunnel-console`) exposes the **DSH Web UI itself** via Cloudflare Tunnel / ZeroNews with short access codes, temporary links, and device pairing. CF Tunnel Studio focuses on mapping arbitrary ports and domains; **they complement each other without rewriting each other's tunnel config**.

- **One-click in-app jump**: **Settings → CF Tunnel Studio → 设置与诊断 (Settings & Diagnostics)** → **Related plugin & quick navigation** card → click **「一键打开 DSH 内网穿透控制台设置」** (uses DSH's native `settingsNavigation.open({ section: 'tunnel-console' })`).
- GitHub: <https://github.com/donttemos/dsh-tunnel-console>
- npm: <https://www.npmjs.com/package/dsh-tunnel-console>

## Quick start

1. **cloudflared**: click **Install cloudflared** if missing (isolated data directory, official GitHub Release by default, Authenticode signature verified on Windows, no admin rights required).
2. **Authorize**: open **Cloudflare 授权 (Cloudflare Auth)** and verify an API Token with:
   - Account → Cloudflare Tunnel → Edit
   - Zone → DNS → Edit
   - Zone → Zone → Read
3. **Map**: on **域名端口映射 (Mappings)**, enter a public domain and local port and click **Create & go live**. Existing A/AAAA/CNAME records are never overwritten without explicit confirmation.

## Safety

- Never touches `~/.cloudflared/config.yml` by default; remote Dashboard ingress is merged incrementally, preserving other hostnames and `originRequest`.
- Secrets encrypted with Windows DPAPI (mirrored to `ctx.credentials`) or AES-256-GCM; tunnels keep running by default on plugin reload.

## License

[MIT](./LICENSE)
