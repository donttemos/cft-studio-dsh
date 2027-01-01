import { createDispatcher } from './dispatch.js'

export { getMcpToolDefinitions, resolveMcpServerPath, buildAgentIntegrationBundle } from './integration-info.js'
const CONTEXT_TOOL = { isOwner: false, source: 'tool', allowDnsOverwrite: false, allowDestructive: false, restrictPublicProbeToManaged: true }

function compactSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return snap
  return {
    binary: { found: Boolean(snap.binary?.found), version: snap.binary?.version || '', path: snap.binary?.path || '' },
    apiTokenConfigured: Boolean(snap.auth?.configured),
    tunnels: (snap.profiles || []).map(p => ({
      id: p.id, name: p.name, mode: p.mode, protocol: p.protocol,
      state: p.runtime?.state, running: p.runtime?.running,
      activeConnections: p.runtime?.activeConnections, message: p.runtime?.message || undefined,
    })),
    mappings: (snap.mappings || []).map(m => ({
      id: m.id, tunnelProfileId: m.tunnelProfileId, tunnelName: m.tunnelName,
      hostname: m.hostname, path: m.path || '', scheme: m.scheme, target: m.service,
      publicUrl: m.publicUrl, enabled: m.enabled !== false, targetListening: Boolean(m.targetListening),
    })),
  }
}

export function compactMcpResult(action, result) {
  if (result === undefined || result === null) return result
  const clean = JSON.parse(JSON.stringify(result))
  if (action === 'status' || action === 'list_mappings') {
    const base = compactSnapshot(clean)
    return action === 'list_mappings' ? { mappings: base.mappings } : base
  }
  if (action === 'detect_local' && clean) {
    return {
      binary: clean.binary ? { found: clean.binary.found, path: clean.binary.path, version: clean.binary.version } : null,
      certPem: clean.certPem,
      credentialFiles: (clean.credentialFiles || []).map(c => ({
        file: c.file, tunnelId: c.tunnelId, tunnelName: c.tunnelName, modifiedAt: c.modifiedAt,
        alreadyImported: c.alreadyImported, configRuleCount: c.configRuleCount,
      })),
      envTokens: clean.envTokens,
      auth: { configured: Boolean(clean.auth?.configured), source: clean.auth?.source || '' },
      capabilities: clean.capabilities,
      preferredNewTunnelSource: clean.preferredNewTunnelSource,
      hint: clean.hint,
      listeningPorts: (clean.ports || []).slice(0, 25).map(p => ({ port: p.port, address: p.address || p.host || undefined })),
    }
  }
  if (action === 'get_logs' && clean.lines) return { profileId: clean.profileId, lines: clean.lines.slice(-60) }
  return clean
}

/**
 * Create a safe tool executor for external MCP clients. It NEVER accepts or returns secrets,
 * never overwrites conflicting DNS and never runs privileged system mutations.
 */
export function createToolExecutor(engine) {
  const dispatch = createDispatcher(engine, { allowShutdown: false })
  const call = async (action, params = {}) => {
    const res = await dispatch(action, params, CONTEXT_TOOL)
    if (!res.ok) {
      const err = new Error(res.error || '操作失败')
      err.code = res.code || 'ERROR'
      throw err
    }
    return res.result
  }

  return async function executeTool(name, rawArgs = {}) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
    switch (name) {
      case 'status': return compactMcpResult('status', await call('status', { detail: false }))
      case 'list_mappings': return compactMcpResult('list_mappings', await call('status', { detail: false }))
      case 'detect_local': return compactMcpResult('detect_local', await call('detectLocalEnvironment', {}))
      case 'one_click_map': {
        const hostname = String(args.hostname || args.domain || '').trim()
        const targetPort = Number(args.targetPort || args.port || 0)
        if (!hostname || !targetPort) throw new Error('one_click_map 需要 hostname（或 domain）与 targetPort（或 port）')
        let tunnelId = String(args.tunnelId || '').trim()
        let createdTunnel = null
        if (!tunnelId) {
          const state = engine.store.getState()
          const usable = state.tunnels.filter(t => !t.deleting)
          if (usable.length > 0) {
            const running = usable.find(t => t.desiredRunning)
            tunnelId = (running || usable[0]).id
          } else {
            const autoName = String(args.tunnelName || `${hostname.split('.')[0]}-tunnel`).replace(/[^a-zA-Z0-9-_.]/g, '-').slice(0, 50)
            createdTunnel = await call('createTunnel', { source: 'auto', name: autoName, autoStart: false, start: false, apply: false })
            tunnelId = createdTunnel.profile.id
          }
        }
        const up = await call('upsertMapping', {
          mapping: {
            tunnelId,
            hostname,
            targetPort,
            targetHost: args.targetHost || '127.0.0.1',
            scheme: args.scheme || 'http',
            path: args.path || '',
            noTLSVerify: Boolean(args.noTLSVerify),
            enabled: true,
          },
          apply: true,
          startIfStopped: true,
        })
        const m = up.mapping
        const dnsResults = up.apply?.dnsResults || []
        const dnsFailed = dnsResults.some(d => d.status !== 'created' && d.status !== 'skipped')
        return {
          ok: true,
          publicUrl: m?.publicUrl || `https://${hostname}${args.path ? '' : ''}`,
          mapping: m ? { id: m.id, hostname: m.hostname, service: m.service, publicUrl: m.publicUrl } : null,
          tunnelProfileId: tunnelId,
          createdTunnel: createdTunnel ? { id: createdTunnel.profile.id, name: createdTunnel.profile.name, tunnelId: createdTunnel.profile.tunnelId, authMethod: createdTunnel.authMethod || createdTunnel.profile.authSource || 'api' } : null,
          started: Boolean(up.apply?.started || up.apply?.restarted),
          dnsStatus: dnsFailed ? dnsResults.map(d => ({ hostname: d.hostname, status: d.status, message: d.message || '' })) : 'configured',
          warnings: up.apply?.warnings || [],
          applyError: up.applyError || '',
          hint: dnsFailed
            ? '隧道已启动，但存在未自动配置的 DNS（见 dnsStatus）。请到 Cloudflare DNS 将该域名 CNAME 指向对应隧道（开启代理），或确认无冲突后再处理；切勿盲目覆盖其他业务记录。'
            : `配置已下发并启动，可通过 ${m?.publicUrl || 'https://' + hostname} 访问。`,
        }
      }
      case 'create_tunnel': {
        const src = args.source === 'cert' ? 'cert' : args.source === 'api' ? 'new' : 'auto'
        const r = await call('createTunnel', { source: src, name: args.name || undefined, protocol: args.protocol || undefined, autoStart: false, start: false, apply: false })
        return { profile: r.profile, authMethod: r.authMethod || r.profile?.authSource || 'api', warnings: r.warnings || [] }
      }
      case 'check_update': {
        const r = await call('checkUpdate', { repo: args.repo || undefined, force: Boolean(args.force) })
        return {
          currentVersion: r.currentVersion, latestVersion: r.latestVersion, updateAvailable: r.updateAvailable,
          releaseName: r.releaseName, releaseUrl: r.releaseUrl, publishedAt: r.publishedAt, message: r.message,
          notes: String(r.notes || '').slice(0, 800),
          assets: (r.assets || []).map(a => ({ name: a.name, size: a.size, kind: a.kind })),
          recommendedAssetName: r.recommendedAssetName,
          hint: '下载请用 download_update（传 assets.name 中的文件名），下载后会校验 SHA-256 并返回本地文件路径，不会自动执行更新。',
        }
      }
      case 'download_update': {
        const start = await call('downloadUpdate', {
          repo: args.repo || undefined,
          assetName: args.assetName || '',
          extract: args.extract,
        })
        const jobId = start.jobId
        const deadline = Date.now() + 330_000
        while (Date.now() < deadline) {
          const j = engine.getJob({ jobId }).job
          if (j && j.done) {
            if (j.error) throw new Error(j.error)
            return j.result || { ok: true }
          }
          await new Promise(r => setTimeout(r, 1000))
        }
        throw new Error('下载更新包超时（超过 5.5 分钟未完成）')
      }
      case 'cf_web_login': {
        const sub = String(args.action || 'start').trim().toLowerCase()
        if (sub === 'status') {
          if (!args.jobId) throw new Error('cf_web_login status 需要 jobId')
          return call('getJob', { jobId: args.jobId })
        }
        if (sub === 'cancel') {
          if (!args.jobId) throw new Error('cf_web_login cancel 需要 jobId')
          return call('cancelCloudflareLogin', { jobId: args.jobId })
        }
        return call('startCloudflareLogin', { autoOpenBrowser: args.autoOpen !== false })
      }
      case 'import_local': {
        if (!args.credentialFile) throw new Error('import_local 需要 credentialFile（来自 detect_local 结果中的 file 字段）')
        const r = await call('importLocalCredential', {
          credentialFile: args.credentialFile,
          name: args.name || '',
          withConfig: args.withConfig !== false,
          apply: args.apply === true,
          start: args.start === true,
        })
        return {
          alreadyImported: Boolean(r.alreadyImported),
          profile: r.profile ? { id: r.profile.id, name: r.profile.name, tunnelId: r.profile.tunnelId, mode: r.profile.mode } : null,
          importedCount: r.importedCount || 0,
          importedMappings: r.importedMappings || [],
          warnings: r.warnings || [],

        }
      }
      case 'apply': return call('applyTunnel', { profileId: args.profileId })
      case 'start': return call('startTunnel', { id: args.profileId })
      case 'stop': return call('stopTunnel', { id: args.profileId })
      case 'restart': return call('restartTunnel', { id: args.profileId })
      case 'quick_tunnel': return call('startQuickTunnel', { targetPort: args.targetPort, targetHost: args.targetHost || '127.0.0.1', scheme: args.scheme === 'https' ? 'https' : 'http' })
      case 'stop_quick_tunnel': return call('stopQuickTunnel', { id: args.profileId })
      case 'check_target': return call('checkTarget', { host: args.host || args.targetHost || '127.0.0.1', port: args.targetPort })
      case 'test_public_url': return call('testPublicUrl', { hostname: args.hostname })
      case 'delete_mapping': return call('deleteMapping', { id: args.mappingId, removeDns: false })
      case 'get_logs': return compactMcpResult('get_logs', await call('getLogs', { profileId: args.profileId, lines: Math.min(Math.max(Number(args.lines) || 60, 10), 200) }))
      default: throw new Error(`未知工具：${name}`)
    }
  }
}

