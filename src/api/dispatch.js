import { scrubSecrets } from '../core/utils.js'
import { openInBrowser } from '../core/system.js'
import { buildAgentIntegrationBundle } from './integration-info.js'

/**
 * One operation, two callers (plus CLI): every UI button, agent tool, slash
 * command and CLI subcommand goes through this explicit allowlist.
 * Authority-sensitive flags are derived from `context`, never trusted from raw
 * params alone when `context` forbids them.
 */
export function createDispatcher(engine, { allowShutdown = false, onShutdown = null } = {}) {
  const handlers = {
    status: p => engine.getSnapshot({ detail: p.detail !== false }),
    getStatus: p => engine.getSnapshot({ detail: p.detail !== false }),
    getJob: p => engine.getJob(p),
    listJobs: async () => (await engine.getSnapshot({ detail: false })).jobs,
    checkUpdate: p => engine.checkUpdate(p),
    downloadUpdate: p => engine.downloadUpdate(p),
    listUpdateDownloads: () => engine.listUpdateDownloads(),
    openUpdateFolder: (p, ctx) => {
      if (ctx.source === 'tool') throw new Error('请复制下载目录路径后手动在文件管理器中打开（Agent 工具不弹出桌面窗口）。')
      return engine.openUpdateFolder(p)
    },

    saveSettings: p => engine.saveSettings(p.settings || p),
    setApiToken: async p => {
      const token = String(p.apiToken || '').trim()
      if (!token) throw new Error('API Token 不能为空')
      if (p.verify !== false) {
        await engine.testCloudflare({ apiToken: token, accountId: p.accountId || '' })
      }
      const saved = await engine.setApiToken(token)
      if (p.accountId) await engine.saveSettings({ accountId: String(p.accountId).trim() })
      return saved
    },
    clearApiToken: () => engine.clearApiToken(),
    testCloudflare: p => engine.testCloudflare(p),

    listCloudflareAccounts: p => engine.listCloudflareAccounts(p),
    listCloudflareTunnels: p => engine.listCloudflareTunnels(p),
    listCloudflareZones: p => engine.listCloudflareZones(p),
    listAccessInfo: p => engine.listAccessInfo(p),

    createTunnel: (p, ctx) => engine.createTunnel({
      ...p,
      overwriteDns: ctx.allowDnsOverwrite && p.overwriteDns === true,
      autoStart: p.autoStart !== undefined ? p.autoStart : ctx.source === 'tool' ? false : undefined,
    }),
    updateTunnel: p => engine.updateTunnel(p),
    deleteTunnel: (p, ctx) => engine.deleteTunnel(p, ctx),
    importExistingIngress: p => engine.importExistingIngress(p),
    previewConfig: p => engine.previewConfig(p),

    applyTunnel: (p, ctx) => engine.applyTunnelProfile(p.profileId || p.id, {
      overwriteDns: ctx.allowDnsOverwrite && p.overwriteDns === true,
      startIfStopped: Boolean(p.startIfStopped),
    }),

    upsertMapping: (p, ctx) => engine.upsertMapping(p.mapping ? { ...p.mapping } : p, {
      overwriteDns: ctx.allowDnsOverwrite && (p.overwriteDns === true || p.mapping?.overwriteDns === true),
      apply: p.apply !== undefined ? p.apply !== false : p.mapping?.apply !== false,
      startIfStopped: Boolean(p.startIfStopped),
    }),
    deleteMapping: (p, ctx) => engine.deleteMapping(p, ctx),

    startTunnel: p => engine.startTunnel(p),
    stopTunnel: p => engine.stopTunnel(p),
    restartTunnel: p => engine.restartTunnel(p),
    startAll: () => engine.startAll(),
    stopAll: () => engine.stopAll(),

    startQuickTunnel: p => engine.startQuickTunnel(p),
    stopQuickTunnel: p => engine.stopQuickTunnel(p),
    deleteQuickTunnel: p => engine.deleteQuickTunnel(p),

    discoverPorts: () => engine.discoverPorts(),
    checkTarget: p => engine.checkTarget(p),
    testPublicUrl: (p, ctx) => engine.testPublicUrl(p, ctx),
    getLogs: p => engine.getLogs(p),

    detectLocalEnvironment: p => engine.detectLocalEnvironment(p),
    importLocalCredential: (p, ctx) => engine.importLocalCredential(p, ctx),
    getAgentIntegration: () => buildAgentIntegrationBundle({ dataDir: engine.dataDir }),
    startCloudflareLogin: (p, ctx) => engine.startCloudflareLogin(p),
    cancelCloudflareLogin: p => engine.cancelCloudflareLogin(p),

    installBinary: (p, ctx) => {
      if (ctx.source === 'tool') throw new Error('下载并安装可执行文件需要用户本人在界面确认操作，请引导用户在管理面板点击「安装 cloudflared」。')
      return engine.installBinary(p)
    },

    getAutostart: () => engine.getAutostart(),
    setAutostart: (p, ctx) => {
      if (ctx.source === 'tool') throw new Error('修改系统开机自启需要用户本人在界面操作。')
      return engine.setAutostart(p)
    },

    openDashboard: async (p, ctx) => {
      const url = String(p.url || 'https://one.dash.cloudflare.com/')
      if (!/^https:\/\/[a-z0-9.-]+/i.test(url)) throw new Error('只允许打开 HTTPS 链接')
      if (ctx.source === 'tool') return { url }
      const opened = await openInBrowser(url)
      return { url, opened }
    },

    exportConfig: () => engine.exportConfig(),
    importConfig: (p, ctx) => {
      if (ctx.source === 'tool') throw new Error('批量导入配置请由用户在管理面板操作。')
      return engine.importConfig(p)
    },
    exportDiagnostics: () => engine.exportDiagnostics(),
  }

  if (allowShutdown) {
    handlers.shutdownServer = (p, ctx) => {
      if (ctx.source === 'tool') throw new Error('Agent 工具不能关闭宿主服务')
      const keepTunnels = p.keepTunnels !== false
      if (onShutdown) setTimeout(() => void onShutdown(keepTunnels), 350)
      return { shuttingDown: true, keepTunnels }
    }
  }

  return async function dispatch(action, params = {}, context = {}) {
    const name = String(action || '').trim()
    const ctx = {
      isOwner: context.isOwner === true,
      source: context.source || 'ui',
      allowDnsOverwrite: context.allowDnsOverwrite !== undefined ? Boolean(context.allowDnsOverwrite) : context.isOwner === true,
      allowDestructive: context.allowDestructive !== undefined ? Boolean(context.allowDestructive) : false,
      restrictPublicProbeToManaged: context.restrictPublicProbeToManaged !== undefined ? Boolean(context.restrictPublicProbeToManaged) : context.source === 'tool',
    }
    const handler = Object.prototype.hasOwnProperty.call(handlers, name) ? handlers[name] : null
    if (!handler) {
      return { ok: false, error: `不支持的操作：${name || '(空)'}`, code: 'UNKNOWN_ACTION' }
    }
    if (name === 'shutdownServer' && !(allowShutdown && ctx.source !== 'tool')) {
      return { ok: false, error: '当前环境不允许通过接口关闭服务', code: 'FORBIDDEN' }
    }
    try {
      const result = await handler(params && typeof params === 'object' ? params : {}, ctx)
      return { ok: true, result }
    } catch (error) {
      const code = error?.code === 'VALIDATION_ERROR' ? 'VALIDATION_ERROR' : (error?.code && typeof error.code === 'string' ? error.code : 'ERROR')
      return { ok: false, error: scrubSecrets(error?.message || String(error)), code }
    }
  }
}
