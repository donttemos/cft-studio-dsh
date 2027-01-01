#!/usr/bin/env node
import { TunnelEngine } from './core/engine.js'
import { startStandaloneServer } from './server/standalone-server.js'
import { buildAgentIntegrationBundle } from './api/integration-info.js'

function parseArgs(argv) {
  const pos = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 2) flags[a.slice(2, eq)] = a.slice(eq + 1)
      else {
        const key = a.slice(2)
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('--')) { flags[key] = next; i++ }
        else flags[key] = true
      }
    } else pos.push(a)
  }
  return { pos, flags }
}

function usage() {
  return `CF Tunnel Studio CLI

用法：node cli.mjs <命令> [选项]

命令：
  status [--json]                                  查看隧道、映射、cloudflared 与授权状态
  list [--json]                                    列出全部 域名→端口 映射
  detect [--json]                                  本地自动检测（cloudflared、cert.pem、本地隧道凭据、端口等，只读不改）
  import-local --file <TunnelID>.json [--name 名称] [--apply] [--start] [--json]
                                                   导入 ~/.cloudflared 下已有隧道凭据到隔离目录（可选导入 config.yml 规则）
  agent-info [--json]                              输出给各家 Agent / CLI 的一键接入配置（MCP / Claude Code / Codex / 命令行示例）
  add --domain app.example.com --port 8080 [选项]    新增/更新域名到本地端口的映射并自动同步 CF
       [--tunnel <隧道ID或名称标识>] [--host 127.0.0.1] [--scheme http|https|tcp|ssh|rdp|smb]
       [--new-tunnel <隧道名>] [--source auto|api|cert] [--path ^/api] [--no-tls-verify] [--overwrite-dns] [--no-start]
       不传 --tunnel / --new-tunnel 时自动复用已有隧道；没有已有隧道时按 source 自动用已存 API Token 或本地 cert.pem 新建。
  remove --domain app.example.com [--tunnel <id>] [--remove-dns]
  apply <隧道profileId> [--overwrite-dns]           同步隧道 ingress 与 DNS
  start <隧道profileId> | stop <隧道profileId> | restart <隧道profileId>
  start-all | stop-all
  quick --port 3000 [--host 127.0.0.1] [--scheme http] [--stop <quickId>]
  login-web [--no-open] [--json]                   网页一键登录 Cloudflare（自动打开官方授权网页签发本地 cert.pem，无需 API Token）
  update-check [--repo owner/repo] [--force] [--json]  通过 GitHub Releases 检测是否有新版本及可用更新包
  update-download [--asset <文件名>] [--repo owner/repo] [--no-extract] [--json]  下载 GitHub 更新包并校验 SHA-256（ZIP 默认自动解压）
  login --token <Cloudflare_API_Token> [--account-id <ID>]  验证并保存 API Token
  logout                                           清除已存 API Token
  install-cloudflared [--force]                    下载/安装 cloudflared 到数据目录
  serve [--port 17890] [--data-dir <目录>] [--no-open]  启动本地网页管理台
通用选项：
  --data-dir <目录>   指定数据目录（默认 ~/.cf-tunnel-studio，与 DSH 插件共享）
  --json              以机器可读 JSON 输出结果（出错时 stderr 也输出 JSON 错误对象并以非零码退出，方便 Agent 解析）
  --cloudflared-dir <目录>  指定本地 .cloudflared 目录（默认 ~/.cloudflared，用于自定义凭证位置）
`
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2))
  const cmd = pos[0] || 'help'
  if (cmd === 'help' || flags.help) {
    process.stdout.write(usage())
    return
  }

  if (cmd === 'serve') {
    const srv = await startStandaloneServer({
      dataDir: flags['data-dir'] || '',
      port: flags.port ? Number(flags.port) : undefined,
      headless: Boolean(flags['no-open']),
      open: !flags['no-open'],
      checkExisting: true,
    })
    process.stdout.write(`管理台地址：${srv.url}/?key=${srv.key}\n`)
    return // keep event loop alive via http server
  }

  const engine = new TunnelEngine({ dataDir: flags['data-dir'] || undefined, cloudflaredDir: flags['cloudflared-dir'] || undefined, surface: 'cli' })
  await engine.init({ autoStart: false, startWatchdog: false })
  let exitCode = 0
  try {
    let result
    switch (cmd) {
      case 'status': {
        const snap = await engine.getSnapshot({ detail: false })
        if (flags.json) result = snap
        else {
          const lines = [
            `cloudflared: ${snap.binary.found ? `${snap.binary.version} (${snap.binary.path})` : '未安装'}`,
            `Cloudflare API Token: ${snap.auth.configured ? `已配置 (${snap.auth.source}, ${snap.auth.mask})` : '未配置'}`,
            `隧道数: ${snap.profiles.length}，映射数: ${snap.mappings.length}`,
            ...snap.profiles.map(p => `  [${p.runtime.state}] ${p.name} (${p.mode}, CF tunnel ${p.tunnelId}) 活跃连接=${p.runtime.activeConnections} PID=${p.runtime.pid || '-'}`),
            ...snap.mappings.map(m => `  映射: https://${m.hostname} -> ${m.service} [${m.enabled ? '启用' : '停用'} / 本地端口${m.targetListening ? '可达' : '未监听'}]`),
          ]
          result = lines.join('\n')
        }
        break
      }
      case 'list':
        result = (await engine.getSnapshot()).mappings.map(m => `${m.hostname}${m.path || ''} -> ${m.service} (${m.scheme}, ${m.enabled ? 'on' : 'off'}, local:${m.targetListening ? 'up' : 'down'}) [${m.tunnelName}]`)
        if (!flags.json) result = result.join('\n') || '暂无映射'
        break
      case 'detect': {
        const d = await engine.detectLocalEnvironment()
        if (flags.json) result = d
        else {
          result = [
            `cloudflared: ${d.binary.found ? `${d.binary.version} (${d.binary.path})` : '未找到'}`,
            `本地目录: ${d.cloudflaredDir}`,
            `本地 cert.pem: ${d.certPem.found ? `${d.certPem.path}${d.certPem.expired ? '（已过期）' : '（可用于免 API Token 建隧道与配 DNS）'}` : '未找到'}`,
            `已有隧道凭据 JSON: ${d.credentialFiles.length} 个（未导入 ${d.credentialFiles.filter(c => !c.alreadyImported).length} 个）`,
            ...d.credentialFiles.map(c => `  ${c.file} -> tunnelId=${c.tunnelId}${c.configRuleCount ? `，config.yml 规则 ${c.configRuleCount} 条` : ''}${c.alreadyImported ? ' [已导入]' : ''}`),
            `config.yml: ${d.configFile.found ? `${d.configFile.ruleCount} 条域名规则（只读，不修改）` : '无'}`,
            `环境变量 Token: CLOUDFLARE_API_TOKEN=${d.envTokens.cloudflareApiToken ? '已设置' : '未设置'}，TUNNEL_TOKEN=${d.envTokens.tunnelToken ? '已设置' : '未设置'}`,
            `推荐路径: ${d.hint}`,
          ].join('\n')
        }
        break
      }
      case 'import-local': {
        const file = flags.file || pos[1]
        if (!file) throw new Error('用法：import-local --file <TunnelID>.json [--name <名称>] [--with-config=false] [--apply] [--start] [--json]')
        result = await engine.importLocalCredential({
          credentialFile: file,
          name: flags.name || '',
          withConfig: flags['with-config'] !== 'false' && flags['no-config'] !== true,
          apply: Boolean(flags.apply),
          start: Boolean(flags.start),
        })
        if (!flags.json) {
          const p = result.profile
          result = [
            result.alreadyImported ? `该隧道已在本软件中：「${p.name}」（未重复导入）` : `已导入隧道「${p.name}」（${p.tunnelId}）`,
            `导入映射数：${result.importedCount || 0}（仅复制凭据到本软件数据目录，未改动 ~/.cloudflared）`,
            ...(result.warnings || []).map(w => `提示：${w}`),
          ].join('\n')
        }
        break
      }
      case 'agent-info': {
        result = buildAgentIntegrationBundle({ dataDir: engine.dataDir })
        if (!flags.json) result = `MCP 配置（通用 mcpServers JSON）：\n${result.mcp.genericJson}\n\nClaude Code 一键添加：\n${result.mcp.claudeAddCmd}\n\nCodex config.toml：\n${result.mcp.codexToml}\n\nCLI 示例（加 --json 给 Agent 解析）：\n${result.cli.examples.join('\n')}\n`
        break
      }
      case 'add': {
        const domain = flags.domain || pos[1]
        const port = Number(flags.port || pos[2])
        if (!domain || !port) throw new Error('用法：add --domain <域名> --port <端口> [--tunnel <id>] [--new-tunnel <名称>]')
        let tunnelRef = flags.tunnel || ''
        let autoCreated = null
        if (!tunnelRef && flags['new-tunnel']) {
          const created = await engine.createTunnel({ source: flags.token ? 'token' : (flags.source || 'auto'), name: flags['new-tunnel'], tunnelToken: flags.token || '', start: false, apply: false })
          tunnelRef = created.profile.id
          autoCreated = { id: created.profile.id, name: created.profile.name, tunnelId: created.profile.tunnelId, authMethod: created.authMethod || 'api' }
        }
        if (!tunnelRef) {
          const profiles = engine.store.getState().tunnels.filter(t => !t.deleting)
          if (profiles.length >= 1) tunnelRef = (profiles.find(p => p.desiredRunning) || profiles[0]).id
          else {
            const autoName = `${String(domain).split('.')[0].replace(/[^a-z0-9-]/gi, '-')}-tunnel`
            const created = await engine.createTunnel({ source: flags.source || 'auto', name: autoName, start: false, apply: false })
            tunnelRef = created.profile.id
            autoCreated = { id: created.profile.id, name: created.profile.name, tunnelId: created.profile.tunnelId, authMethod: created.authMethod || 'api' }
          }
        }
        result = await engine.upsertMapping({
          tunnelId: tunnelRef,
          hostname: domain,
          targetPort: port,
          targetHost: flags.host || '127.0.0.1',
          scheme: flags.scheme || 'http',
          path: flags.path || '',
          noTLSVerify: Boolean(flags['no-tls-verify']),
        }, { overwriteDns: Boolean(flags['overwrite-dns']), apply: true, startIfStopped: !flags['no-start'] })
        if (autoCreated && result && typeof result === 'object') result = { ...result, autoCreatedTunnel: autoCreated }
        break
      }
      case 'remove': {
        const domain = flags.domain || pos[1]
        const state = engine.store.getState()
        const candidates = state.mappings.filter(m => (!domain || m.hostname === domain) && (!flags.tunnel || m.tunnelId === flags.tunnel || state.tunnels.find(t => t.id === m.tunnelId)?.tunnelId === flags.tunnel))
        if (!candidates.length) throw new Error('未找到匹配映射')
        const out = []
        for (const m of candidates) out.push(await engine.deleteMapping({ id: m.id, removeDns: Boolean(flags['remove-dns']), sync: true }))
        result = out
        break
      }
      case 'apply':
        result = await engine.applyTunnelProfile(flags.tunnel || pos[1], { overwriteDns: Boolean(flags['overwrite-dns']) })
        break
      case 'start':
      case 'stop':
      case 'restart':
        result = await engine[`${cmd}Tunnel`]({ id: flags.tunnel || pos[1] })
        break
      case 'start-all':
        result = await engine.startAll()
        break
      case 'stop-all':
        result = await engine.stopAll()
        break
      case 'quick': {
        if (flags.stop) {
          result = await engine.stopQuickTunnel({ id: String(flags.stop) })
        } else {
          result = await engine.startQuickTunnel({ port: Number(flags.port || pos[1]), host: flags.host, scheme: flags.scheme || 'http' })
          if (!flags.json && result.status?.publicUrl) {
            result = `快速隧道已启动：${result.status.publicUrl}\n转发目标：${result.status.targetUrl}\n${result.warning || ''}\n停止命令：cf-tunnel quick --stop ${result.status.id}\n`
          }
        }
        break
      }
      case 'update-check': {
        const r = await engine.checkUpdate({ repo: flags.repo || '', force: Boolean(flags.force) })
        if (flags.json) result = r
        else {
          result = [
            `当前版本：v${r.currentVersion}，GitHub 最新：${r.tagName} → ${r.updateAvailable ? '有可用更新！' : '已是最新'}`,
            `Release 页面：${r.releaseUrl}`,
            `可下载更新包：`,
            ...r.assets.map(a => `  - ${a.name}（${(a.size / 1024 / 1024).toFixed(2)} MB，${a.kind}）`),
            `推荐下载：cf-tunnel update-download${r.recommendedAssetName ? ` --asset ${r.recommendedAssetName}` : ''}`,
          ].join('\n')
        }
        break
      }
      case 'update-download': {
        const start = await engine.downloadUpdate({
          repo: flags.repo || '',
          assetName: flags.asset || '',
          extract: flags['no-extract'] ? false : undefined,
          verifyOnly: Boolean(flags['verify-only']),
        })
        const jobId = start.jobId
        let lastPct = -1
        while (true) {
          await new Promise(r => setTimeout(r, 500))
          const j = engine.getJob({ jobId }).job
          if (!j) throw new Error('下载任务状态丢失')
          if (!flags.json && (j.percent !== lastPct || j.done)) {
            process.stderr.write(`\r${String(j.percent).padStart(3)}% ${j.message}            `)
            lastPct = j.percent
          }
          if (j.done) {
            if (!flags.json) process.stderr.write('\n')
            if (j.error) throw new Error(j.error)
            result = j.result
            break
          }
        }
        if (!flags.json) {
          result = [
            `更新包已下载：${result.filePath}`,
            result.sha256Verified ? 'SHA-256 校验：通过 ✓' : 'SHA-256 校验：未匹配到清单项（请手动核对）',
            result.extractedDir ? `解压目录：${result.extractedDir}` : '说明：.tgz 插件包可在 DSH 插件管理器中选择本地 .tgz 安装，或运行 npm pack / 解压安装。',
          ].join('\n')
        }
        break
      }
      case 'login-web': {
        const start = await engine.startCloudflareLogin({ autoOpenBrowser: !flags['no-open'] })
        const jobId = start.jobId
        const startedAt = Date.now()
        const maxMs = 10 * 60 * 1000
        let lastJob = null
        let lastMsg = ''
        while (Date.now() - startedAt < maxMs) {
          const g = engine.getJob({ jobId })
          const j = g.job
          if (!j) throw new Error('登录任务状态丢失')
          lastJob = j
          if (j.message !== lastMsg && !flags.json) {
            process.stderr.write(`${j.message}\n`)
            if (j.loginUrl) process.stderr.write(`登录链接：${j.loginUrl}\n`)
            lastMsg = j.message
          }
          if (j.done) {
            if (j.error) throw new Error(j.error)
            result = { ok: true, message: j.message, loginUrl: j.loginUrl || start.loginUrl, result: j.result, nextStep: '现在可直接运行：cf-tunnel add --domain <你的域名> --port <本地端口>（自动使用本地证书建隧道）' }
            break
          }
          await new Promise(r => setTimeout(r, 1000))
        }
        if (!result) {
          try { await engine.cancelCloudflareLogin({ jobId }) } catch {}
          throw new Error(`网页登录超时：${lastJob?.message || '等待超时'}`)
        }
        break
      }
      case 'login': {
        const token = String(flags.token || '').trim()
        const test = await engine.testCloudflare({ apiToken: token, accountId: flags['account-id'] || '' })
        await engine.setApiToken(token)
        if (flags['account-id']) await engine.saveSettings({ accountId: flags['account-id'] })
        result = test
        break
      }
      case 'logout':
        result = await engine.clearApiToken()
        break
      case 'install-cloudflared':
        result = await engine.binary.install({ force: Boolean(flags.force), onProgress: p => { if (!flags.json) process.stderr.write(`\r${p.message}        `) } })
        if (!flags.json) process.stderr.write('\n')
        break
      default:
        throw new Error(`未知命令：${cmd}\n\n${usage()}`)
    }
    const text = flags.json || typeof result !== 'string' ? JSON.stringify(result, null, 2) + '\n' : result + '\n'
    process.stdout.write(text)
  } catch (error) {
    exitCode = 1
    if (flags.json) process.stderr.write(`${JSON.stringify({ ok: false, error: String(error?.message || error) })}\n`)
    else process.stderr.write(`错误：${error?.message || String(error)}\n`)
  } finally {
    await engine.dispose({ keepTunnels: true })
  }
  process.exit(exitCode)
}

main().catch(error => {
  process.stderr.write(`致命错误：${error?.message || error}\n`)
  process.exit(1)
})
