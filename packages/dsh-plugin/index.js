import { homedir } from 'node:os'
import { join } from 'node:path'
import { TunnelEngine } from './core/engine.js'
import { createDispatcher } from './api/dispatch.js'

export const name = 'cft-studio-dsh'
export const inject = ['webServer', 'commands']

const SCOPE_CRED = 'cf-tunnel-studio'

function credentialKeyFor(secretName) {
  const clean = String(secretName).replace(/^tunnel-token:/, 'token-').replace(/[^a-zA-Z0-9_/-]/g, '-')
  return `${SCOPE_CRED}/${clean}`
}

function isOwnerPeer(peer) {
  return Boolean(peer && peer.principal && peer.principal.kind === 'owner')
}

function tokenize(input) {
  const out = []
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(String(input || '')))) {
    out.push(m[1] !== undefined ? m[1].replace(/\\"/g, '"') : m[2] !== undefined ? m[2] : m[3])
  }
  return out
}

function parseFlags(parts) {
  const pos = []
  const flags = {}
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (p.startsWith('--')) {
      const body = p.slice(2)
      const eq = body.indexOf('=')
      if (eq > 0) flags[body.slice(0, eq)] = body.slice(eq + 1)
      else if (parts[i + 1] !== undefined && !parts[i + 1].startsWith('--') && ['scheme', 'host', 'tunnel', 'path', 'label'].includes(body)) {
        flags[body] = parts[++i]
      } else flags[body] = true
    } else pos.push(p)
  }
  return { pos, flags }
}

function formatSnapshotBrief(snap) {
  const lines = [
    `cloudflared: ${snap.binary?.found ? `v${snap.binary.version}` : '未安装'}  |  API Token: ${snap.auth?.configured ? '已配置' : '未配置'}  |  隧道 ${snap.profiles?.length || 0} 条，映射 ${snap.mappings?.length || 0} 个`,
  ]
  for (const p of snap.profiles || []) {
    const r = p.runtime || {}
    lines.push(`- 隧道 [${r.state}] ${p.name} (${p.mode}) id=${p.id} 连接=${r.activeConnections ?? 0} 连接数目标=${r.pid || '-'}`)
  }
  for (const m of (snap.mappings || []).slice(0, 40)) {
    lines.push(`  映射 ${m.hostname} → ${m.service} [${m.enabled ? '启用' : '停用'} / 本地端口${m.targetListening ? '可达' : '未监听'}] (tunnel=${m.tunnelProfileId}, id=${m.id})`)
  }
  if ((snap.mappings || []).length > 40) lines.push(`  …其余 ${(snap.mappings.length - 40)} 条映射已省略`)
  return lines.join('\n')
}

export async function apply(ctx, config = {}) {
  const dataDir = String(config?.dataDir || '').trim() || join(homedir(), '.cf-tunnel-studio')
  const cred = ctx.get('credentials')

  const credentialAdapter = cred ? {
    async get(nameKey) {
      try {
        const rec = await cred.readRecord(credentialKeyFor(nameKey))
        return rec?.key || rec?.payload?.token || ''
      } catch { return '' }
    },
    async set(nameKey, value) {
      await cred.modifyRecord(credentialKeyFor(nameKey), async () => ({ kind: 'api-key', key: value }))
    },
    async delete(nameKey) {
      await cred.deleteRecord(credentialKeyFor(nameKey))
    },
  } : null

  const engine = new TunnelEngine({ dataDir, credentialAdapter, surface: 'dsh' })
  await engine.init({ autoStart: true, startWatchdog: true })

  const dispatch = createDispatcher(engine, { allowShutdown: false })
  const uiContext = { isOwner: true, allowDnsOverwrite: true, allowDestructive: true, restrictPublicProbeToManaged: false, source: 'ui' }
  engine.hostCapabilities = { routes: true, command: true, tool: false, toolError: '' }

  // 1. Authenticated owner HTTP routes for native Client React panel.
  const disposeStatus = ctx.webServer.register({
    kind: 'exact',
    path: '/__cf-tunnel-studio/status',
    auth: 'required',
    handler: async (req, res, peer) => {
      if (!isOwnerPeer(peer)) {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: '仅 owner 会话可访问穿透管理接口' }))
        return
      }
      try {
        const snap = await engine.getSnapshot({ detail: false })
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: true, result: snap }))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: error?.message || String(error) }))
      }
    },
  })
  ctx.effect(() => disposeStatus, 'cf-tunnel-studio: status route')

  const disposeAction = ctx.webServer.register({
    kind: 'exact',
    path: '/__cf-tunnel-studio/action',
    auth: 'required',
    handler: async (req, res, peer) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'cache-control': 'no-store' })
        res.end()
        return
      }
      if (!isOwnerPeer(peer)) {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: '仅 owner 会话可执行穿透管理操作' }))
        return
      }
      let raw = ''
      for await (const chunk of req) {
        raw += chunk
        if (raw.length > 524288) {
          res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: '请求体过大' }))
          return
        }
      }
      let body
      try { body = JSON.parse(raw || '{}') } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'JSON 格式不正确' }))
        return
      }
      const result = await dispatch(body.action, body.params || {}, uiContext)
      res.writeHead(result.ok ? 200 : 400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(result))
    },
  })
  ctx.effect(() => disposeAction, 'cf-tunnel-studio: action route')

  // 2. Human slash command /cf-tunnel-studio
  const ownerCmdContext = { isOwner: true, allowDnsOverwrite: true, allowDestructive: false, restrictPublicProbeToManaged: false, source: 'command' }
  const okCmd = text => ({ kind: 'success', text })
  const errCmd = text => ({ kind: 'error', text })

  const helpText = [
    'CF Tunnel Studio 命令用法（也可点左侧导航栏「CF 穿透」图标打开图形控制台）：',
    '/cf-tunnel-studio status                        查看隧道与映射状态',
    '/cf-tunnel-studio list                          列出所有域名→端口映射',
    '/cf-tunnel-studio add <域名> <端口> [隧道ID] [--scheme=http] [--host=127.0.0.1] [--path=^/api] [--overwrite-dns]',
    '/cf-tunnel-studio remove <映射id或域名>',
    '/cf-tunnel-studio start|stop|restart|apply <隧道id>',
    '/cf-tunnel-studio quick <端口> [--host=127.0.0.1]   启动免登录临时快速隧道',
    '/cf-tunnel-studio quick-stop <quickId>          停止临时快速隧道',
  ].join('\n')

  const disposeCmd = ctx.commands.register({
    name: 'cf-tunnel-studio',
    description: 'Cloudflare 域名到端口内网穿透管理（CF Tunnel Studio）',
    input: { hint: '<status|list|add <域名> <端口>|remove|start|stop|restart|apply|quick> [参数]' },
    handler: async ({ rawInput }) => {
      try {
        // DSH passes rawInput as the text AFTER the slash command name (may include leading spaces).
        let tokens = tokenize(String(rawInput || ''))
        if (tokens.length && String(tokens[0]).startsWith('/') && String(tokens[0]).replace(/^\/+/, '') === 'cf-tunnel-studio') {
          tokens = tokens.slice(1)
        }
        const { pos, flags } = parseFlags(tokens)
        const sub = String(pos[0] || 'status').toLowerCase()
        if (sub === 'help' || sub === '-h' || sub === '--help') return okCmd(helpText)

        if (sub === 'status') {
          const r = await dispatch('status', { detail: false }, ownerCmdContext)
          return r.ok ? okCmd(formatSnapshotBrief(r.result)) : errCmd(r.error)
        }
        if (sub === 'list') {
          const r = await dispatch('status', { detail: false }, ownerCmdContext)
          if (!r.ok) return errCmd(r.error)
          const items = r.result.mappings || []
          if (!items.length) return okCmd('暂无域名端口映射。可使用：/cf-tunnel-studio add <域名> <端口>')
          return okCmd(items.map(m => `${m.hostname}${m.path || ''} → ${m.service} [${m.enabled ? '启用' : '停用'}] id=${m.id} 隧道=${m.tunnelName}`).join('\n'))
        }
        if (sub === 'add') {
          const domain = pos[1]
          const port = Number(pos[2])
          if (!domain || !port) return errCmd('用法：/cf-tunnel-studio add <域名> <端口> [隧道ID] [--scheme=http] [--host=127.0.0.1]')
          let profileRef = flags.tunnel || pos[3] || ''
          if (!profileRef) {
            const snap = engine.store.getState().tunnels
            if (snap.length === 1) profileRef = snap[0].id
            else return errCmd(`请指定隧道 ID（当前有 ${snap.length} 条隧道）：${snap.map(t => `${t.name}=${t.id}`).join('，') || '暂无隧道，请先点界面「新建隧道」'}`)
          }
          const r = await dispatch('upsertMapping', {
            mapping: {
              tunnelId: profileRef,
              hostname: domain,
              targetPort: port,
              targetHost: flags.host || '127.0.0.1',
              scheme: flags.scheme || 'http',
              path: flags.path || '',
              label: flags.label || '',
            },
            overwriteDns: Boolean(flags['overwrite-dns']),
            apply: true,
            startIfStopped: true,
          }, ownerCmdContext)
          if (!r.ok) return errCmd(r.error)
          const lines = [`映射已保存：${r.result.mapping.publicUrl || r.result.mapping.hostname} → ${r.result.mapping.service}`]
          if (r.result.applyError) lines.push(`同步告警：${r.result.applyError}`)
          for (const d of r.result.apply?.dnsResults || []) lines.push(`DNS ${d.hostname}: ${d.status}${d.message ? '（' + d.message + '）' : ''}`)
          for (const w of r.result.apply?.warnings || []) lines.push(`注意：${w}`)
          return r.result.applyError ? okCmd(lines.join('\n')) : okCmd(lines.join('\n'))
        }
        if (sub === 'remove') {
          const key = String(pos[1] || '').trim()
          if (!key) return errCmd('请提供映射 id 或域名')
          const all = engine.store.getState().mappings
          const target = all.find(m => m.id === key) || all.find(m => m.hostname === key)
          if (!target) return errCmd(`未找到匹配映射：${key}`)
          const r = await dispatch('deleteMapping', { id: target.id, removeDns: false, sync: true }, ownerCmdContext)
          return r.ok ? okCmd(`已删除映射 ${target.hostname}（保留 DNS 记录）`) : errCmd(r.error)
        }
        if (['start', 'stop', 'restart', 'apply'].includes(sub)) {
          const ref = pos[1]
          if (!ref) return errCmd(`用法：/cf-tunnel-studio ${sub} <隧道id>`)
          const actionMap = { start: 'startTunnel', stop: 'stopTunnel', restart: 'restartTunnel', apply: 'applyTunnel' }
          const r = await dispatch(actionMap[sub], { id: ref, profileId: ref }, ownerCmdContext)
          return r.ok ? okCmd(`${sub} 操作完成。`) : errCmd(r.error)
        }
        if (sub === 'quick') {
          const port = Number(pos[1] || flags.port)
          if (!port) return errCmd('用法：/cf-tunnel-studio quick <端口> [--host=127.0.0.1]')
          const r = await dispatch('startQuickTunnel', { targetPort: port, targetHost: flags.host || '127.0.0.1' }, ownerCmdContext)
          if (!r.ok) return errCmd(r.error)
          const st = r.result.status || {}
          return okCmd(`快速隧道已启动：${st.publicUrl || '地址分配中（稍后用 status 查看）'}\n目标：${st.targetUrl || ''}\n停止：/cf-tunnel-studio quick-stop ${st.id}\n${r.result.warning || ''}`)
        }
        if (sub === 'quick-stop') {
          const id = pos[1]
          if (!id) return errCmd('用法：/cf-tunnel-studio quick-stop <quickId>')
          const r = await dispatch('stopQuickTunnel', { id }, ownerCmdContext)
          return r.ok ? okCmd('快速隧道已停止') : errCmd(r.error)
        }
        return errCmd(`未知子命令：${sub}\n\n${helpText}`)
      } catch (error) {
        return errCmd(error?.message || String(error))
      }
    },
  })
  ctx.effect(() => disposeCmd, 'cf-tunnel-studio: slash command')

  // 3. Agent tool (shared operation logic via dispatch; secrets never enter tool arguments).
  const tools = ctx.get('tools')
  if (tools) {
    const toolActions = [
      'status', 'list_mappings', 'upsert_mapping', 'delete_mapping', 'apply',
      'start', 'stop', 'restart', 'create_tunnel', 'quick_tunnel', 'stop_quick_tunnel',
      'check_target', 'test_public_url', 'get_logs', 'export_diagnostics',
      'detect_local', 'import_local', 'cf_web_login', 'check_update', 'download_update',
    ]

    const compactForModel = (action, res) => {
      const clean = JSON.parse(JSON.stringify(res === undefined ? null : res))
      if (!clean) return clean
      if (action === 'status' || action === 'list_mappings') {
        const snap = clean
        if (!snap || !Array.isArray(snap.mappings)) return clean
        const base = {
          binary: { found: snap.binary?.found, version: snap.binary?.version },
          apiTokenConfigured: Boolean(snap.auth?.configured),
          tunnels: (snap.profiles || []).map(p => ({
            id: p.id, name: p.name, mode: p.mode, protocol: p.protocol, autoStart: p.autoStart,
            state: p.runtime?.state, running: p.runtime?.running, activeConnections: p.runtime?.activeConnections,
            message: p.runtime?.message || undefined,
          })),
          mappings: (snap.mappings || []).map(m => ({
            id: m.id, tunnelProfileId: m.tunnelProfileId, tunnelName: m.tunnelName,
            hostname: m.hostname, path: m.path, scheme: m.scheme, target: m.service,
            publicUrl: m.publicUrl, enabled: m.enabled, targetListening: m.targetListening,
          })),
        }
        return action === 'list_mappings' ? { mappings: base.mappings } : base
      }
      if (action === 'get_logs' && clean.lines) {
        return { profileId: clean.profileId, lines: clean.lines.slice(-60) }
      }
      if (action === 'detect_local' && clean) {
        return {
          binary: clean.binary ? { found: clean.binary.found, path: clean.binary.path, version: clean.binary.version } : null,
          certPem: clean.certPem,
          credentialFiles: (clean.credentialFiles || []).map(c => ({
            file: c.file, tunnelId: c.tunnelId, tunnelName: c.tunnelName,
            alreadyImported: c.alreadyImported, configRuleCount: c.configRuleCount,
          })),
          envTokens: clean.envTokens,
          auth: { configured: Boolean(clean.auth?.configured), source: clean.auth?.source || '' },
          capabilities: clean.capabilities,
          preferredNewTunnelSource: clean.preferredNewTunnelSource,
          hint: clean.hint,
        }
      }
      if (action === 'cf_web_login' && clean) {
        const j = clean.job || clean
        return {
          jobId: j.id || clean.jobId || '',
          done: Boolean(j.done),
          percent: j.percent || 0,
          message: j.message || '',
          error: j.error || '',
          loginUrl: clean.loginUrl || j.loginUrl || '',
          result: j.result || null,
          hint: j.done && !j.error ? '网页登录已完成，可使用 create_tunnel(source=cert) 或 upsert_mapping 继续操作' : (j.loginUrl ? '请将 loginUrl 发给用户在浏览器中完成 Cloudflare 授权，然后用 loginStep=status（profileId 传 jobId）轮询' : '正在生成登录链接，请用 loginStep=status 稍后查询'),
        }
      }
      if (action === 'check_update' && clean) {
        return {
          currentVersion: clean.currentVersion, latestVersion: clean.latestVersion, updateAvailable: clean.updateAvailable,
          releaseName: clean.releaseName, releaseUrl: clean.releaseUrl, message: clean.message,
          assets: (clean.assets || []).map(a => ({ name: a.name, size: a.size, kind: a.kind })),
          recommendedAssetName: clean.recommendedAssetName,
          hint: '若需下载更新包，请用 download_update 传入 assets 里的 name（支持自动 SHA-256 校验，不会自动执行安装）；插件也可在 DSH 插件管理器中输入包名更新。',
        }
      }
      if (action === 'import_local' && clean) {
        return {
          alreadyImported: Boolean(clean.alreadyImported),
          profile: clean.profile ? { id: clean.profile.id, name: clean.profile.name, tunnelId: clean.profile.tunnelId, mode: clean.profile.mode } : null,
          importedCount: clean.importedCount || 0,
          importedMappings: clean.importedMappings || [],
          warnings: clean.warnings || [],
        }
      }
      return clean
    }

    const toolDef = {
      name: 'cf_tunnel_studio',
      description: [
        '管理 CF Tunnel Studio 的 Cloudflare 内网穿透（指定公网域名映射到本地指定 IP/端口）。',
        '读操作：status / list_mappings / check_target / test_public_url / get_logs。',
        '本地凭证：detect_local（检测 cloudflared、本地 cert.pem、~/.cloudflared 下已有隧道凭据，绝不返回密钥明文）、import_local（导入本地凭据 JSON 到隔离目录，可选导入本机 config.yml 规则）、create_tunnel（source=auto 自动用已存 API Token 或本地 cert.pem 建隧道）。',
        '写操作：upsert_mapping（保存映射并自动同步 CF ingress 与 DNS CNAME）、apply、start/stop/restart、quick_tunnel（免账号临时隧道）/stop_quick_tunnel。',
        '更新与登录：check_update（GitHub 检测新版本）、download_update（按 Release 资产名下载更新包并校验 SHA-256，不自动执行）、cf_web_login（网页一键登录）。',
        '边界：本工具绝不接收或读取 API Token / Tunnel Token 明文（密钥只能由用户在界面输入）；不能覆盖冲突的既有 DNS 记录（遇到 DNS conflict 时请引导用户在管理面板确认覆盖）；不能删除 Cloudflare 远端隧道、安装二进制或修改系统自启。',
        '提示：HTTP/HTTPS 映射浏览器直接通过 https://域名 访问；TCP/SSH/RDP/SMB 映射需客户端配合 cloudflared access 或 WARP。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: toolActions, description: '要执行的操作' },
          profileId: { type: 'string', description: '本软件内的隧道 profile ID（或 Cloudflare Tunnel ID），用于 upsert_mapping/apply/start/stop/restart/create_tunnel 关联' },
          mappingId: { type: 'string', description: '映射 ID（delete_mapping 时必填）' },
          hostname: { type: 'string', description: '公网域名，例如 nas.example.com' },
          targetPort: { type: 'integer', description: '本地服务端口 1-65535（startQuickTunnel 时也填它）' },
          targetHost: { type: 'string', description: '本地目标 IP 或主机名，默认 127.0.0.1，也可以是内网设备 IP' },
          scheme: { type: 'string', enum: ['http', 'https', 'tcp', 'ssh', 'rdp', 'smb'], description: '源站服务协议，默认 http' },
          path: { type: 'string', description: '可选 ingress 路径正则，例如 ^/api' },
          label: { type: 'string', description: '映射备注名' },
          noTLSVerify: { type: 'boolean', description: 'HTTPS 源站跳过证书验证（自签名证书用）' },
          enabled: { type: 'boolean', description: 'upsert_mapping 时是否启用（默认 true）' },
          apply: { type: 'boolean', description: 'upsert_mapping 后是否立即同步 Cloudflare 配置（默认 true）' },
          startIfStopped: { type: 'boolean', description: '映射保存后若隧道未运行是否启动（默认 false）' },
          name: { type: 'string', description: 'create_tunnel 时的隧道名称' },
          source: { type: 'string', enum: ['auto', 'api', 'cert'], description: 'create_tunnel 隧道创建来源：auto=优先已存 API Token、其次本地 cert.pem；cert=仅用本地 cert.pem' },
          credentialFile: { type: 'string', description: 'import_local 时的本地凭据文件名（~/.cloudflared 下的 <TunnelID>.json，先通过 detect_local 获取）' },
          loginStep: { type: 'string', enum: ['start', 'status', 'cancel'], description: 'cf_web_login 子操作：start 启动网页登录并返回 loginUrl，status 用 profileId 传 jobId 查进度，cancel 取消' },
          assetName: { type: 'string', description: 'download_update 时要下载的 Release 资产文件名（先调用 check_update 获取）' },
          repo: { type: 'string', description: 'GitHub 仓库 owner/repo（默认 donttemos/cft-studio-dsh）' },
          force: { type: 'boolean', description: 'check_update 是否绕过缓存强制查询' },
          extract: { type: 'boolean', description: 'download_update 对 ZIP 是否自动解压' },
          withConfig: { type: 'boolean', description: 'import_local 是否同时导入本机 config.yml 对应规则（默认 true）' },
          protocol: { type: 'string', enum: ['http2', 'quic', 'auto'], description: '隧道传输协议，默认 http2' },
          host: { type: 'string', description: 'check_target 的目标 IP（配合 targetPort）' },
          lines: { type: 'integer', description: 'get_logs 返回的最大日志行数（默认 60）' },
        },
        required: ['action'],
      },
      output: {
        schema: {},
        render: (_args, value) => {
          const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
          const bounded = text.length > 12000 ? `${text.slice(0, 12000)}\n…(结果过长已截断)` : text
          return [{ type: 'text', text: bounded }]
        },
      },
      timeoutMs: 120000,
      isConcurrencySafe: args => ['status', 'list_mappings', 'detect_local', 'check_target', 'test_public_url', 'get_logs', 'check_update'].includes(args?.action) || (args?.action === 'cf_web_login' && args?.loginStep === 'status'),
      async execute(args, exec) {
        void exec
        const a = String(args?.action || '').trim()
        let action = ''
        let params = {}
        const ctxTool = { isOwner: false, source: 'tool', allowDnsOverwrite: false, allowDestructive: false, restrictPublicProbeToManaged: true }

        switch (a) {
          case 'status':
            action = 'status'; params = { detail: false }; break
          case 'list_mappings':
            action = 'status'; params = { detail: false }; break
          case 'upsert_mapping':
            if (!args.profileId || !args.hostname || !args.targetPort) throw new Error('upsert_mapping 需要 profileId、hostname、targetPort')
            action = 'upsertMapping'
            params = {
              mapping: {
                tunnelId: args.profileId,
                hostname: args.hostname,
                targetPort: args.targetPort,
                targetHost: args.targetHost || '127.0.0.1',
                scheme: args.scheme || 'http',
                path: args.path || '',
                label: args.label || '',
                noTLSVerify: Boolean(args.noTLSVerify),
                enabled: args.enabled !== false,
              },
              apply: args.apply !== false,
              startIfStopped: Boolean(args.startIfStopped),
            }
            break
          case 'delete_mapping':
            action = 'deleteMapping'; params = { id: args.mappingId || '', removeDns: false }; break
          case 'apply':
            action = 'applyTunnel'; params = { profileId: args.profileId }; break
          case 'start': action = 'startTunnel'; params = { id: args.profileId }; break
          case 'stop': action = 'stopTunnel'; params = { id: args.profileId }; break
          case 'restart': action = 'restartTunnel'; params = { id: args.profileId }; break
          case 'create_tunnel':
            action = 'createTunnel'
            params = { source: args.source === 'cert' ? 'cert' : args.source === 'api' ? 'new' : 'auto', name: args.name || undefined, protocol: args.protocol || 'http2', autoStart: false, start: false, apply: false }
            break
          case 'detect_local':
            action = 'detectLocalEnvironment'; params = {}; break
          case 'import_local':
            if (!args.credentialFile) throw new Error('import_local 需要 credentialFile（先调用 detect_local 获取文件名）')
            action = 'importLocalCredential'
            params = { credentialFile: args.credentialFile, name: args.name || '', withConfig: args.withConfig !== false, apply: args.apply !== false, start: Boolean(args.startIfStopped) }
            break
          case 'cf_web_login': {
            const step = String(args.loginStep || 'start').toLowerCase()
            if (step === 'status') { action = 'getJob'; params = { jobId: args.profileId || args.name || '' } }
            else if (step === 'cancel') { action = 'cancelCloudflareLogin'; params = { jobId: args.profileId || args.name || '' } }
            else { action = 'startCloudflareLogin'; params = { autoOpenBrowser: false } }
            break
          }
          case 'check_update':
            action = 'checkUpdate'
            params = { repo: args.repo || undefined, force: Boolean(args.force) }
            break
          case 'download_update': {
            const s = await dispatch('downloadUpdate', { repo: args.repo || undefined, assetName: args.assetName || '', extract: args.extract }, ctxTool)
            if (!s.ok) throw new Error(s.error || '启动下载失败')
            const jobId = s.result.jobId
            const deadline = Date.now() + 330_000
            let lastJob = null
            while (Date.now() < deadline) {
              await new Promise(r => setTimeout(r, 1000))
              lastJob = engine.getJob({ jobId }).job
              if (lastJob && lastJob.done) {
                if (lastJob.error) throw new Error(lastJob.error)
                return lastJob.result
              }
            }
            throw new Error(`下载更新包超时：${lastJob?.message || ''}`)
          }
          case 'quick_tunnel':
            action = 'startQuickTunnel'; params = { targetPort: args.targetPort, targetHost: args.targetHost || '127.0.0.1', scheme: args.scheme === 'https' ? 'https' : 'http' }; break
          case 'stop_quick_tunnel':
            action = 'stopQuickTunnel'; params = { id: args.profileId || args.mappingId }; break
          case 'check_target':
            action = 'checkTarget'; params = { host: args.host || args.targetHost || '127.0.0.1', port: args.targetPort }; break
          case 'test_public_url':
            action = 'testPublicUrl'; params = { hostname: args.hostname }; break
          case 'get_logs':
            action = 'getLogs'; params = { profileId: args.profileId, lines: args.lines || 60 }; break
          case 'export_diagnostics':
            action = 'exportDiagnostics'; params = {}; break
          default:
            throw new Error(`不支持的工具 action：${a}（可用：${toolActions.join(', ')}）`)
        }

        const res = await dispatch(action, params, ctxTool)
        if (!res.ok) throw new Error(res.error || '操作失败')
        return compactForModel(a, res.result)
      },
    }

    try {
      const disposeTool = tools.register(toolDef)
      ctx.effect(() => disposeTool, 'cf-tunnel-studio: register agent tool')
      engine.hostCapabilities.tool = true
      engine.hostCapabilities.toolError = ''
    } catch (error) {
      // Never fail the whole Host plugin if tool composition already has a name collision.
      engine.hostCapabilities.tool = false
      engine.hostCapabilities.toolError = error?.message || String(error)
      console.error('[cf-tunnel-studio] agent tool registration skipped:', engine.hostCapabilities.toolError)
    }
  }

  ctx.effect(() => () => {
    const keep = engine.store.getSettings().keepRunningOnUnload !== false
    void engine.dispose({ keepTunnels: keep })
  }, 'cf-tunnel-studio: dispose engine')
}
