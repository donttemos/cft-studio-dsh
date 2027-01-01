#!/usr/bin/env node
import { TunnelEngine } from './core/engine.js'
import { startStandaloneServer } from './server/standalone-server.js'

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
  add --domain app.example.com --port 8080 [选项]    新增/更新域名到本地端口的映射并自动同步 CF
       [--tunnel <隧道ID或名称标识>] [--host 127.0.0.1] [--scheme http|https|tcp|ssh|rdp|smb]
       [--new-tunnel <隧道名>] [--path ^/api] [--no-tls-verify] [--overwrite-dns] [--no-start]
  remove --domain app.example.com [--tunnel <id>] [--remove-dns]
  apply <隧道profileId> [--overwrite-dns]           同步隧道 ingress 与 DNS
  start <隧道profileId> | stop <隧道profileId> | restart <隧道profileId>
  start-all | stop-all
  quick --port 3000 [--host 127.0.0.1] [--scheme http] [--stop <quickId>]
  login --token <Cloudflare_API_Token> [--account-id <ID>]  验证并保存 API Token
  logout                                           清除已存 API Token
  install-cloudflared [--force]                    下载/安装 cloudflared 到数据目录
  serve [--port 17890] [--data-dir <目录>] [--no-open]  启动本地网页管理台
通用选项：
  --data-dir <目录>   指定数据目录（默认 ~/.cf-tunnel-studio，与 DSH 插件共享）
  --json              以 JSON 输出结果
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

  const engine = new TunnelEngine({ dataDir: flags['data-dir'] || undefined, surface: 'cli' })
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
      case 'add': {
        const domain = flags.domain || pos[1]
        const port = Number(flags.port || pos[2])
        if (!domain || !port) throw new Error('用法：add --domain <域名> --port <端口> [--tunnel <id>] [--new-tunnel <名称>]')
        let tunnelRef = flags.tunnel || ''
        if (!tunnelRef && flags['new-tunnel']) {
          const created = await engine.createTunnel({ source: flags.token ? 'token' : 'new', name: flags['new-tunnel'], tunnelToken: flags.token || '', start: false, apply: false })
          tunnelRef = created.profile.id
        }
        if (!tunnelRef) {
          const profiles = engine.store.getState().tunnels
          if (profiles.length === 1) tunnelRef = profiles[0].id
          else throw new Error('存在多条或未配置隧道，请用 --tunnel <id> 指定或 --new-tunnel <名称> 新建')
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
    process.stderr.write(`错误：${error?.message || String(error)}\n`)
  } finally {
    await engine.dispose({ keepTunnels: true })
  }
  process.exit(exitCode)
}

main().catch(error => {
  process.stderr.write(`致命错误：${error?.message || error}\n`)
  process.exit(1)
})
