import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
export function resolveMcpServerPath() {
  // Packaged standalone: app/src/api/agent-tools.js -> app/src/mcp-server.mjs
  // DSH plugin: packages/dsh-plugin/api/agent-tools.js -> (no mcp-server.mjs in plugin by default)
  // Source tree: src/api/agent-tools.js -> src/mcp-server.mjs
  const candidates = [
    path.resolve(__dirname, '../mcp-server.mjs'),
    path.resolve(__dirname, '../../mcp-server.mjs'),
  ]
  for (const c of candidates) if (fs.existsSync(c)) return c
  return candidates[0]
}

export function getMcpToolDefinitions() {
  const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
  return [
    {
      name: 'status',
      description: '获取 CF Tunnel Studio 当前状态摘要（cloudflared 版本、API Token 是否已配置、隧道运行状态、映射列表与健康信息，不含任何密钥）。',
      inputSchema: obj({}),
      action: 'status',
    },
    {
      name: 'detect_local',
      description: '本地自动检测：检测 cloudflared 可执行文件、~/.cloudflared/cert.pem 登录证书、本地已有隧道凭据文件（仅元数据，绝不返回密钥明文）、环境变量中是否已有 Cloudflare Token、本地 config.yml 映射规则摘要与本机监听端口。',
      inputSchema: obj({}),
      action: 'detect_local',
    },
    {
      name: 'list_mappings',
      description: '列出全部 公网域名→本地端口 映射（含公网 URL、本地端口可达性、所属隧道）。',
      inputSchema: obj({}),
      action: 'list_mappings',
    },
    {
      name: 'one_click_map',
      description: '一键穿透：把指定公网域名映射到本地或局域网 IP 的端口并启动。未指定 tunnelId 时自动选择已有隧道；无可用隧道且配置了 API Token 或本地存在 cert.pem 时自动新建隧道（无需传任何 Token 密钥）。遇到已有冲突 DNS 绝不覆盖，会返回 conflict 详情供用户决定。',
      inputSchema: obj({
        hostname: { type: 'string', description: '公网域名，例如 nas.example.com' },
        domain: { type: 'string', description: '公网域名（hostname 的别名）' },
        targetPort: { type: 'integer', description: '本地或局域网服务端口 1-65535' },
        port: { type: 'integer', description: 'targetPort 的别名' },
        targetHost: { type: 'string', description: '本地目标 IP，默认 127.0.0.1，也可填内网 IP 如 192.168.1.50' },
        scheme: { type: 'string', enum: ['http', 'https', 'tcp', 'ssh', 'rdp', 'smb'], description: '源站协议，默认 http' },
        tunnelId: { type: 'string', description: '可选：指定本软件隧道 profileId 或 Cloudflare Tunnel ID；省略时自动选择或新建' },
        tunnelName: { type: 'string', description: '可选：新建隧道时使用的名称（不提供时自动按域名生成）' },
        path: { type: 'string', description: '可选 ingress 路径正则，例如 ^/api' },
        noTLSVerify: { type: 'boolean', description: '源站为自签名 HTTPS 时跳过证书验证' },
      }),
      action: 'one_click_map',
    },
    {
      name: 'create_tunnel',
      description: '新建本地托管隧道（自动优先使用已保存的 API Token；没有 API Token 但本机有 cert.pem 时用本地 cert.pem 创建）。绝不接收 Token 密钥参数。',
      inputSchema: obj({
        name: { type: 'string', description: '隧道名称（不含特殊字符）' },
        source: { type: 'string', enum: ['auto', 'api', 'cert'], description: 'auto=优先 API Token 其次本地 cert.pem；api=仅用已存 API Token；cert=仅用本地 cert.pem' },
        protocol: { type: 'string', enum: ['http2', 'quic', 'auto'] },
      }),
      action: 'create_tunnel',
    },
    {
      name: 'check_update',
      description: '通过 GitHub Releases 检测当前软件是否有新版本（默认仓库 donttemos/cft-studio-dsh，只读检测），返回最新版本号、Release 页面链接、更新说明与可下载更新包列表。',
      inputSchema: obj({
        repo: { type: 'string', description: '可选：GitHub 仓库 owner/repo，默认 donttemos/cft-studio-dsh' },
        force: { type: 'boolean', description: '是否绕过 5 分钟缓存强制查询 GitHub（默认 false）' },
      }),
      action: 'check_update',
    },
    {
      name: 'download_update',
      description: '从 GitHub Release 下载指定的更新包（只接收 Release 清单中列出的资产名，拒绝任意 URL），自动比对 Release 的 SHA256SUMS.txt 校验文件完整性；独立版 ZIP 可自动解压到数据目录下的隔离更新目录。绝不自动运行下载的程序。',
      inputSchema: obj({
        assetName: { type: 'string', description: 'Release 资产文件名（来自 check_update 返回的 assets.name），省略时自动选择推荐包（DSH 模式选插件 tgz，桌面模式选独立 ZIP）' },
        repo: { type: 'string', description: '可选 GitHub 仓库 owner/repo' },
        extract: { type: 'boolean', description: '对 ZIP 资产是否下载后解压（默认独立版 ZIP 解压、插件 tgz 不解压）' },
      }),
      action: 'download_update',
    },
    {
      name: 'cf_web_login',
      description: '通过 Cloudflare 官方网页登录签发本地 cert.pem 证书（无需 API Token）。action=start 启动后台登录并返回登录链接 loginUrl（autoOpen=true 时自动在系统默认浏览器打开），把链接发给用户完成浏览器授权后，用 action=status 传 jobId 轮询进度直至 done=true。action=cancel 取消登录。',
      inputSchema: obj({
        action: { type: 'string', enum: ['start', 'status', 'cancel'], description: 'start 启动 / status 查询 / cancel 取消' },
        jobId: { type: 'string', description: 'status 或 cancel 时传入的任务 ID' },
        autoOpen: { type: 'boolean', description: 'start 时是否自动打开系统默认浏览器（默认 true；若由 Agent 把链接转给用户可设为 false）' },
      }),
      action: 'cf_web_login',
    },
    {
      name: 'import_local',
      description: '导入本机 ~/.cloudflared/<TunnelID>.json 已有隧道凭据到本软件隔离目录（只复制不删除原文件，绝不返回 TunnelSecret 明文），可选一并导入本机 config.yml 中该隧道的映射规则。仅限 ~/.cloudflared 目录下的凭据文件。',
      inputSchema: obj({
        credentialFile: { type: 'string', description: '本地凭据文件名（如 12345678-1234-1234-1234-123456789abc.json），必须先通过 detect_local 确认存在' },
        name: { type: 'string', description: '在本软件中的显示名称' },
        withConfig: { type: 'boolean', description: '是否同时导入本机 config.yml 中对应隧道的规则（默认 true）' },
        apply: { type: 'boolean', description: '导入后是否立即同步本地 ingress 配置（默认 false，避免非预期改动）' },
        start: { type: 'boolean', description: '导入后是否立即启动隧道（默认 false，避免与原隧道进程重复运行）' },
      }),
      action: 'import_local',
    },
    {
      name: 'apply',
      description: '同步指定隧道的本地 ingress 配置与 DNS（绝不覆盖冲突 DNS）。',
      inputSchema: obj({ profileId: { type: 'string', description: '隧道 profileId 或 Cloudflare Tunnel ID' } }, ['profileId']),
      action: 'apply',
    },
    { name: 'start', description: '启动指定隧道。', inputSchema: obj({ profileId: { type: 'string' } }, ['profileId']), action: 'start' },
    { name: 'stop', description: '停止本软件管理的指定隧道进程（绝不影响其它进程）。', inputSchema: obj({ profileId: { type: 'string' } }, ['profileId']), action: 'stop' },
    { name: 'restart', description: '重启指定隧道。', inputSchema: obj({ profileId: { type: 'string' } }, ['profileId']), action: 'restart' },
    {
      name: 'quick_tunnel',
      description: '启动免登录临时快速隧道（*.trycloudflare.com），适合临时演示。受 Cloudflare 匿名服务限流策略影响可能返回 429。',
      inputSchema: obj({
        targetPort: { type: 'integer', description: '本地端口 1-65535' },
        targetHost: { type: 'string', description: '默认 127.0.0.1' },
        scheme: { type: 'string', enum: ['http', 'https'] },
      }, ['targetPort']),
      action: 'quick_tunnel',
    },
    { name: 'stop_quick_tunnel', description: '停止指定的临时快速隧道。', inputSchema: obj({ profileId: { type: 'string', description: 'quickId' } }, ['profileId']), action: 'stop_quick_tunnel' },
    { name: 'check_target', description: '检测本地或局域网 IP:端口 是否在监听。', inputSchema: obj({ targetPort: { type: 'integer' }, host: { type: 'string' } }, ['targetPort']), action: 'check_target' },
    { name: 'test_public_url', description: '测试公网域名 HTTPS 可达性与 Cloudflare Ray 信息。', inputSchema: obj({ hostname: { type: 'string' } }, ['hostname']), action: 'test_public_url' },
    { name: 'delete_mapping', description: '删除本软件中的一条映射（只删本地映射，不删除 Cloudflare DNS 记录）。', inputSchema: obj({ mappingId: { type: 'string' } }, ['mappingId']), action: 'delete_mapping' },
    { name: 'get_logs', description: '获取指定隧道最近的运行日志（自动脱敏）。', inputSchema: obj({ profileId: { type: 'string' }, lines: { type: 'integer' } }, ['profileId']), action: 'get_logs' },
  ]
}


/** Build ready-to-copy Agent / CLI integration snippets for the UI and `agent-info` CLI. */
export function buildAgentIntegrationBundle({ dataDir }) {
  const mcpScript = resolveMcpServerPath()
  const nodeExe = process.execPath
  const isElectron = Boolean(process.versions.electron)
  const command = nodeExe
  const baseArgs = [mcpScript, '--data-dir', dataDir]
  const mcpServerEntry = { command, args: baseArgs, ...(isElectron ? { env: { ELECTRON_RUN_AS_NODE: '1' } } : {}) }
  const genericJson = JSON.stringify({ mcpServers: { 'cf-tunnel-studio': mcpServerEntry } }, null, 2)
  const tomlStr = s => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  const codexToml = [
    '[mcp_servers.cf-tunnel-studio]',
    `command = ${tomlStr(command)}`,
    `args = [${baseArgs.map(tomlStr).join(', ')}]`,
    ...(isElectron ? ['env = { ELECTRON_RUN_AS_NODE = "1" }'] : []),
  ].join('\n')
  const quoteCmd = s => (/[\s"]/.test(s) ? `"${String(s).replace(/"/g, '\\"')}"` : s)
  const claudeAddCmd = `claude mcp add cf-tunnel-studio${isElectron ? ' -e ELECTRON_RUN_AS_NODE=1' : ''} -- ${quoteCmd(command)} ${baseArgs.map(quoteCmd).join(' ')}`
  const runtimeJsonPath = path.join(dataDir, 'runtime.json')
  return {
    mcp: {
      serverName: 'cf-tunnel-studio',
      command,
      args: baseArgs,
      serverScript: mcpScript,
      genericJson,
      codexToml,
      claudeAddCmd,
      tools: getMcpToolDefinitions(),
    },
    cli: {
      runtimeJsonPath,
      examples: [
        'cf-tunnel update-check --json',
        'cf-tunnel update-download --json',
        'cf-tunnel login-web --json',
        'cf-tunnel detect --json',
        'cf-tunnel import-local --file <TunnelID>.json --json',
        'cf-tunnel add --domain app.example.com --port 8080 --json',
        'cf-tunnel quick --port 3000 --json',
      ],
    },
    httpApi: {
      note: '独立管理台运行期间（数据目录下存在 runtime.json），外部 Agent 可读取其 url 与 key，调用 POST <url>/api/action（Header: Authorization: Bearer <key>，Body: {"action":"...","params":{...}}）或直接通过上方 MCP stdio 接入。',
      runtimeJsonPath,
    },
  }
}
