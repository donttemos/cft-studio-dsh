# CF Tunnel Studio

[中文（默认）](./README.md) | [English](./README.en.md)

> A **Cloudflare Tunnel** management tool that maps **public domains** to **specific local ports (or LAN device ports)**.
> One shared core engine, two delivery forms: a **DSH plugin (npm package `cft-studio-dsh`)** and a **Windows standalone tray app (tray host + browser console + CLI with a bundled Node.js runtime — zero environment setup)**.
>
> Current version: **v1.1.3** (full history in [CHANGELOG.md](./CHANGELOG.md))

[![npm version](https://img.shields.io/npm/v/cft-studio-dsh?label=npm%3A%20cft-studio-dsh)](https://www.npmjs.com/package/cft-studio-dsh)
[![GitHub release](https://img.shields.io/github/v/release/donttemos/cft-studio-dsh)](https://github.com/donttemos/cft-studio-dsh/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

- **GitHub**: <https://github.com/donttemos/cft-studio-dsh>
- **npm package**: <https://www.npmjs.com/package/cft-studio-dsh>
- **Standalone download**: <https://github.com/donttemos/cft-studio-dsh/releases/latest>

![CF Tunnel Studio Console](./docs/screenshots/standalone-mappings-light.png)

---

## 🔗 Related Plugin & Quick Navigation

This project is a companion to the author's **DSH intranet tunnel plugin, DSH Tunnel Console**. Each works on its own, and they can also run side by side:

| Plugin | Focus | Links & quick entry |
| --- | --- | --- |
| **CF Tunnel Studio** (this project, npm: `cft-studio-dsh`) | Maps **any public domain to any local/LAN port** (NAS, web services, internal servers; HTTP/HTTPS/TCP/SSH/RDP/SMB) with multi-tunnel and multi-mapping management. **Never edits `~/.cloudflared/config.yml`** and never disrupts DSH's own tunnel. | - npm: <https://www.npmjs.com/package/cft-studio-dsh><br>- GitHub: <https://github.com/donttemos/cft-studio-dsh><br>- In DSH: sidebar **CF 穿透 / CF Tunnel** icon, or **Settings → CF Tunnel Studio** |
| **DSH Tunnel Console** (DSH intranet tunnel plugin, npm: `dsh-tunnel-console`) | Focuses on exposing the **DSH Web UI itself** to the internet via Cloudflare Tunnel or ZeroNews with a fixed reverse proxy, time-limited short access codes, temporary share links, device pairing, and signed-in device management. | - npm: <https://www.npmjs.com/package/dsh-tunnel-console><br>- GitHub: <https://github.com/donttemos/dsh-tunnel-console><br>- One-click jump inside DSH: with CF Tunnel Studio installed, go to **Settings → CF Tunnel Studio → 设置与诊断 (Settings & Diagnostics)** and click **「一键打开 DSH 内网穿透控制台设置」** (uses DSH's native `settingsNavigation.open({ section: 'tunnel-console' })`). |

> **Safe coexistence**: neither plugin overwrites the other's tunnel configuration. DSH Tunnel Console manages `~/.cloudflared/config.yml` and a fixed proxy port, whereas CF Tunnel Studio keeps all configs, credentials, and logs in its own data directory (`~/.cf-tunnel-studio` by default) and verifies process ownership before stopping any process.

---

## 1. Two forms, one engine

| Form | Best for | Entry points | How to get it |
| --- | --- | --- | --- |
| **DSH Plugin** (npm: `cft-studio-dsh`) | Manage tunnels inside DSH and let the agent query or manage mappings with least-privilege tools | Sidebar **CF 穿透 / CF Tunnel** panel icon, **Settings → CF Tunnel Studio**, bundle detail page section, `/cf-tunnel-studio` slash command, `cf_tunnel_studio` agent tool | npm package **`cft-studio-dsh`** (source in `packages/dsh-plugin/`) |
| **Windows Standalone** | Tunnels without DSH running, auto-start at Windows sign-in, pure CLI automation | Unzip → run `CfTunnelStudio.exe` → system tray icon → "Open console" (browser on `127.0.0.1`) or `cf-tunnel.cmd` | [GitHub Releases](https://github.com/donttemos/cft-studio-dsh/releases/latest) (`cf-tunnel-studio-standalone-v1.1.3-win-x64.zip`, bundled `node.exe`) |

Both forms share `~/.cf-tunnel-studio` by default, coordinate through cross-process file locks with heartbeat renewal, and verify process ownership (exact CLI args + data-dir path + Windows `CreationDate` to rule out PID reuse) before touching any `cloudflared` process. Tunnels keep running in the background by default when the UI closes or the plugin reloads.

## 2. Key features

- **Domain ↔ port mappings**: target `127.0.0.1` or any LAN IP (e.g., a NAS at `192.168.1.50`); `HTTP`, `HTTPS` (optional skip TLS verify), `TCP`, `SSH`, `RDP`, `SMB`; path-regex ingress rules (`^/v1` → `3001`), `httpHostHeader`, SNI, timeouts; live local-port probe, public URL probe with Ray ID, and Cloudflare Access coverage check.
- **Three tunnel sources**: create local-managed tunnels via API (no `cert.pem` needed; `cloudflared tunnel ingress validate` before every write with automatic backups); adopt existing tunnels (Dashboard-managed remote ingress is **merged incrementally** preserving unrelated rules and `warp-routing`, exact managed hosts prioritized over wildcards, catch-all last); import Tunnel Tokens stored in a permission-restricted `--token-file` (never on the command line).
- **DNS & conflict safety**: automatic Zone matching and `CNAME → <tunnelId>.cfargotunnel.com` with proxy enabled. Conflicting A/AAAA/CNAME records are **never overwritten by default** — conflicts are listed and require explicit user confirmation. Renaming a mapping cleans up stale CNAMEs only when no other mapping references them.
- **Quick Tunnels**: login-free `*.trycloudflare.com` temporary URLs (Cloudflare may rate-limit shared exit IPs with HTTP 429; the UI explains this clearly).
- **Health, watchdog & verified binary**: metrics `/ready` + HA connection metrics + log events distinguish a running process from real edge connectivity; backoff restart with circuit breaker; HTTP/2 / QUIC / auto selection. `cloudflared` downloads come from official GitHub Releases by default (optional user-configured mirror prefix) and **must pass Cloudflare Authenticode signature verification on Windows** before execution.

## 3. Installation & quick start

### A. DSH Plugin (npm package: `cft-studio-dsh`)

Install from npm via DSH's **Plugins → Add plugin → from npm** using:

```text
cft-studio-dsh
```

Or from your profile directory (e.g. `~/.dsh/profiles/desktop`):

```bash
pnpm add cft-studio-dsh
```

Enable `cft-studio-dsh`, and the **CF 穿透 / CF Tunnel** icon appears in the left sidebar. You can also install from the release `.tgz` (`cft-studio-dsh-1.1.3.tgz`) or directly from the local directory `packages/dsh-plugin`.

**First-time setup**:

1. If `cloudflared` is missing, click **Install cloudflared** in the banner (installs into the plugin's own data directory without admin rights).
2. Open **Cloudflare 授权 (Cloudflare Auth)**, paste an API Token with:
   - Account → **Cloudflare Tunnel → Edit**
   - Zone → **DNS → Edit**
   - Zone → **Zone → Read**
   Click **Verify & save** (Account ID auto-detects if left blank).
3. On **域名端口映射 (Mappings)**, enter a public domain (`nas.example.com`) and local port (`5000`), then click **创建映射并上线 (Create & go live)**.

Slash commands: `/cf-tunnel-studio status`, `/cf-tunnel-studio add nas.example.com 5000`, `/cf-tunnel-studio list`, `/cf-tunnel-studio quick 3000`.
Agent tool: `cf_tunnel_studio` (tokens and secrets are never passed through model context; destructive DNS overwrite, remote tunnel deletion, and binary installation are blocked for the agent).

### B. Windows standalone

1. Download and unzip `cf-tunnel-studio-standalone-v1.1.3-win-x64.zip` from [GitHub Releases](https://github.com/donttemos/cft-studio-dsh/releases/latest) to a normal folder (e.g. `D:\Tools\cf-tunnel-studio`).
2. Run `CfTunnelStudio.exe` and double-click the blue cloud tray icon (or right-click → open console).
3. The tray menu supports start/stop all tunnels, Windows auto-start toggle, and exit with or without keeping tunnels running.

### C. CLI

The standalone bundle includes `cf-tunnel.cmd` using its bundled `runtime\node.exe` (or run `node src/cli.mjs` from source):

```bash
cf-tunnel status
cf-tunnel add --domain app.example.com --port 3000 --new-tunnel my-tunnel
cf-tunnel add --domain router.example.com --port 80 --host 192.168.1.1 --scheme http
cf-tunnel stop <profileId>
cf-tunnel quick --port 3000
```

## 4. Local auto-detection, existing credentials & external Agent / CLI control (no built-in AI)

**This app does NOT call any LLM itself.** Instead, external Agents (Claude Code, Codex, Cursor, Gemini CLI, etc.) bring their own models and drive CF Tunnel Studio through standard MCP stdio, CLI `--json`, DSH's `cf_tunnel_studio` tool, or the local HTTP API.

### One-click web login to Cloudflare (no API Token needed)
At the very top of **Cloudflare 授权 (Cloudflare Auth)** is the **「一键打开网页登录 Cloudflare」** card (also reachable from the **本地自动检测** card via **网页一键登录 CF**):

1. Click it — the app runs `cloudflared tunnel login` in a managed background job and opens Cloudflare's official authorization page (`https://dash.cloudflare.com/argotunnel...`) in your default browser.
2. Sign in on the webpage and click **Authorize** next to your domain.
3. The downloaded `cert.pem` is written into **this app's isolated folder** (`<dataDir>/cloudflare-login/cert.pem`) using **triple isolation** (`--origincert` flag + `TUNNEL_ORIGIN_CERT` env + redirected child `USERPROFILE`/`HOME`), so **your existing `~/.cloudflared/cert.pem` is NEVER overwritten**.
- Only `https://dash.cloudflare.com/` URLs are accepted/opened (anti-phishing allowlist; ANSI color codes stripped when parsing).
- Includes a Cancel button, 5-minute timeout cleanup, rollback of the previous working cert on failure, and automatic child cleanup on exit.
- CLI equivalent: `cf-tunnel login-web --json` (use `--no-open` on headless machines to get the URL in JSON and open it yourself).

### Local auto-detection & existing local credentials
- **Read-only scan** in **Cloudflare 授权** (shown automatically when no API Token is configured) and at the top of **设置与诊断 (Settings & Diagnostics)**:
  - `cloudflared` binary path and version.
  - Local `~/.cloudflared/cert.pem` from `cloudflared login` (checks expiry; **never reads private key bytes**):
    - Create tunnels without an API Token via `cloudflared tunnel --origincert ... create --credentials-file <isolatedDir>/credentials.json` (never edits `~/.cloudflared/config.yml`).
    - Auto-provision DNS CNAMEs via `cloudflared tunnel route dns` — **`--overwrite-dns` is never passed unless explicitly confirmed**, so existing DNS records are not clobbered. Note: `cert.pem` DNS permission is typically scoped to the Zone selected during `cloudflared login`.
  - Existing `~/.cloudflared/<TunnelID>.json` credentials: one-click import copies credentials into our isolated directory and can import matching `config.yml` rules. Strictly restricted to UUID-named `.json` files directly inside `~/.cloudflared` (no path traversal), never deletes/modifies source files, never returns `TunnelSecret`, defaults to `apply=false` and `start=false`, and is idempotent.
  - Environment variables `CLOUDFLARE_API_TOKEN` / `CF_API_TOKEN` / `TUNNEL_TOKEN` presence (values never displayed).

### Check for updates & download packages from GitHub
In **设置与诊断 (Settings & Diagnostics)** open the **「GitHub 版本更新检测与下载」** card:

- **Version check**: queries GitHub Releases (`donttemos/cft-studio-dsh` by default, `--repo owner/repo` or `repo` param supported), compares versions with semver (`v` prefixes and prereleases handled), caches results for 5 minutes to respect GitHub's rate limit, and always offers a direct link to the Releases page.
- **Package download with SHA-256 verification**: pick a `.zip` / `.tgz` asset (auto-recommends plugin `.tgz` in DSH mode or standalone `.zip` on Windows desktop). Downloads show live percent progress and automatically fetch the release's `SHA256SUMS.txt` to verify SHA-256 — **if the hash mismatches, the downloaded file is deleted immediately**.
- **Safe & non-disruptive**: only asset names listed on the GitHub release manifest are accepted (never arbitrary URLs). Standalone ZIPs are extracted into an isolated `<dataDir>/updates/v<version>/extracted` directory (with Zip Slip protection). Downloaded packages are **never auto-executed and never overwrite the running EXE** — run the new `CfTunnelStudio.exe` from the extracted folder (shares `~/.cf-tunnel-studio` config) or copy files manually.
- **CLI & Agents**:
  ```bash
  cf-tunnel update-check --json
  cf-tunnel update-download --json
  cf-tunnel update-download --asset cft-studio-dsh-1.1.3.tgz --json
  ```
  MCP tools `check_update` and `download_update` (waits for verification and returns local paths), as well as DSH tool actions `check_update` and `download_update`, are included.

### A. Standard MCP Server (stdio)
A ready-to-run MCP stdio server ships as `mcp-server.mjs` in the npm package root and as `app/src/mcp-server.mjs` (plus `cf-tunnel-mcp.cmd`) in the standalone app.

Open **设置与诊断 → 各家 Agent / CLI 一键操作配置** to copy ready-made configs, or run `cf-tunnel agent-info`:

- **Claude Code**:
  ```bash
  claude mcp add cf-tunnel-studio -- node "<path>/mcp-server.mjs" --data-dir "<dataDir>"
  ```
- **Generic `mcpServers` JSON** (Claude Desktop / Cursor):
  ```json
  { "mcpServers": { "cf-tunnel-studio": { "command": "node", "args": ["C:/path/to/mcp-server.mjs"] } } }
  ```
- **Codex `config.toml`**:
  ```toml
  [mcp_servers.cf-tunnel-studio]
  command = "node"
  args = ["C:/path/to/mcp-server.mjs"]
  ```
- **19 safe MCP tools**: `status`, `detect_local`, `list_mappings`, `one_click_map` (domain + port → auto pick/create tunnel, DNS, start, returns `publicUrl`), `create_tunnel`, `cf_web_login` (start/status/cancel web login so an Agent can hand `loginUrl` to the user and poll), `import_local`, `check_update` / `download_update` (GitHub version check and SHA-256-verified package download), `apply`, `start`, `stop`, `restart`, `quick_tunnel`, `stop_quick_tunnel`, `check_target`, `test_public_url`, `delete_mapping`, `get_logs`.
- **Security**: no secret fields in any tool schema or response, never overwrites conflicting DNS, cannot install binaries, change autostart, delete remote Cloudflare tunnels, or shut down the host. When run inside DSH's Electron runtime, `agent-info` automatically includes `env: { ELECTRON_RUN_AS_NODE: "1" }`.

### B. CLI (machine-readable `--json`)
```bash
cf-tunnel detect --json
cf-tunnel import-local --file <TunnelID>.json --json
cf-tunnel add --domain nas.example.com --port 5000 --json
cf-tunnel agent-info --json
```
Without `--tunnel`, `add` reuses an existing tunnel or auto-creates one using a saved API Token or local `cert.pem`. On errors, `--json` exits non-zero and writes `{"ok":false,"error":"..."}` JSON to stderr.

### C. DSH tool & local HTTP API
- DSH agent tool `cf_tunnel_studio` now includes `detect_local` and `import_local`, and `create_tunnel` supports `source: auto | api | cert`.
- While the standalone server is running, external agents can read `runtime.json` (`url`, `key`) and call `POST <url>/api/action` with `Authorization: Bearer <key>`.

## 5. Protocol & security notes

- `HTTP`/`HTTPS` mappings are directly accessible in a browser at `https://<domain>`. `TCP`/`SSH`/`RDP`/`SMB` ingress rules are supported, but public clients must connect through `cloudflared access` or **Cloudflare WARP**.
- Protect sensitive public endpoints (NAS, admin panels) with **Cloudflare Access** policies.
- The standalone server binds only to `127.0.0.1`, enforces Host/Origin checks and CSRF headers with `SameSite=Strict` cookies. DSH HTTP routes require authentication and verify `owner` peer (`403` otherwise).
- Secrets are encrypted at rest with Windows DPAPI (mirrored to `ctx.credentials` in DSH) or AES-256-GCM (`0600`) elsewhere, and are redacted from logs and exports.

## 6. Development & build

Requires Node.js ≥ 20.11 (22 recommended). Zero third-party runtime npm dependencies.

```bash
npm test
npm run build
npm run verify:ui
npm run verify:tray
npm run package
```

See `docs/ARCHITECTURE.md` and `docs/VERIFICATION.md` for architecture details and verification reports.

## Changelog

Full history: [CHANGELOG.md](./CHANGELOG.md).

### v1.1.3 (current · hotfix)
- **Fixed `EPERM` during `fs.renameSync` overwriting a Windows ReadOnly `credentials.json`** (temp file `credentials.json.<pid>.<hex>.tmp`): real `cloudflared` sets the Windows **ReadOnly** attribute on credentials files, which blocks `renameSync` overwrite on Windows even with Full Control ACL.
- `writeFileAtomicSync` now clears ReadOnly before renaming, retries `EPERM`/`EACCES`/`EBUSY` up to 5 times with backoff (forcing read-only removal + rename on retry), and always cleans up `.tmp` files. `writeCredentialsFile` and cert backup/rollback paths also clear ReadOnly attributes (ACL restrictions preserved).

### v1.1.2 (hotfix)
- **Fixed tray icon Exit not closing the app** AND **`open ...\bootstrap-command.yml: The system cannot find the file specified` during local-cert tunnel creation**: real `cloudflared` requires explicit `--config` files to exist on disk (now written atomically beforehand). For tray exit, the old code set `exiting = true` before `RunOnUiThread` (which returned early on `exiting`), so the message loop never exited; now both menu items and `CfTunnelStudio.exe --stop` / `--stop-tunnels` share a non-blocking, guaranteed `BeginExit` shutdown path.

### v1.1.1 (hotfix)
- **Fixed “downloaded file is not a valid X509 certificate” on web login**: official `cloudflared tunnel login` writes `cert.pem` wrapped in `-----BEGIN ARGO TUNNEL TOKEN-----` PEM armor, not X.509 `BEGIN CERTIFICATE`. Validation now accepts ARGO TUNNEL TOKEN, X.509 PEM and token bundles (while still rejecting corrupt/HTML payloads).
- **Guaranteed cert rollback on failure**: any failed or cancelled login restores a previous working certificate if present.
- If you hit this error on `v1.1.0`, your downloaded cert is likely already saved at `<dataDir>/cloudflare-login/cert.pem` — after upgrading to `v1.1.1`, the Local Auto-Detect card recognizes it as usable without logging in again.

### v1.1.0
- **GitHub update check & package download**: semver check with 5-min cache, live progress downloads, automatic SHA-256 verification against `SHA256SUMS.txt` (mismatches deleted; network retries; re-verify local file without re-downloading), Zip Slip-safe isolated extraction, never auto-executes or overwrites running files. Available in UI, CLI (`update-check` / `update-download`), MCP (`check_update` / `download_update`) and DSH agent tool.
- **One-click Cloudflare web login** (no API Token) with triple-isolated `cert.pem` storage, `login-web` CLI and `cf_web_login` tool.
- **Local auto-detection & existing credential import**: use local `cert.pem` for tunnel creation & DNS routing, or safely import `~/.cloudflared/<TunnelID>.json` into an isolated directory.
- **Built-in MCP stdio server** (no built-in LLM): 19 zero-secret tools, extended CLI `--json` commands and DSH `cf_tunnel_studio` tool actions, plus copyable MCP configs in the UI.
- **Companion navigation** to DSH Tunnel Console (`dsh-tunnel-console`), Chinese-first docs with full English `README.en.md`.
- **Fix**: resolved permanent slot abdication caused by non-injected `ctx.locale` access (`ctx.get()` + local ErrorBoundary; atomic client bundle writes).

### v1.0.0 (initial release)
- First dual-form release: domain-to-port mappings, three tunnel sources, DNS conflict protection, incremental remote ingress merge, strict process ownership checks and watchdog auto-healing, shared `~/.cf-tunnel-studio` state.

## License

[MIT](./LICENSE)
