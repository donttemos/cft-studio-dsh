import crypto from 'node:crypto'
import fs from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { homedir } from 'node:os'
import path, { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  APP_ID,
  APP_VERSION,
  CLOUDFLARE_API_BASE,
  DEFAULT_DATA_DIR,
  SERVICE_SCHEMES,
} from './constants.js'
import { CloudflareClient, decodeTunnelToken, mergeRemoteIngress } from './cloudflare-api.js'
import { StateStore } from './store.js'
import { SecretStore } from './secrets.js'
import { BinaryManager } from './binary.js'
import { TunnelSupervisor, buildQuickServiceUrl } from './supervisor.js'
import {
  ValidationError,
  buildServiceUrl,
  isValidHostname,
  mappingIngressRule,
  mergeExtraIngressWithMappings,
  mergeIngressRulesUnified,
  normalizeAndValidateMapping,
  normalizeCustomIngress,
  normalizeHostname,
  normalizeTargetHost,
  publicUrlForMapping,
  validateEdgeIpVersion,
  validateLogLevel,
  validateProtocol,
} from './validation.js'
import { parseCloudflaredConfig, renderCloudflaredConfig } from './yaml-config.js'
import {
  inspectOriginCert,
  parseLocalCredentialText,
  readLocalCredentialSafe,
  validateCertPemContent,
  resolveCloudflaredDir,
  scanLocalCloudflared,
} from './autodetect.js'
import { DEFAULT_UPDATE_REPO, downloadReleaseAsset, fetchGitHubLatestRelease, normalizeRepo } from './updater.js'
import {
  canonicalJson,
  deepClone,
  execFileAsync,
  makeId,
  nowIso,
  readJsonFileSync,
  scrubSecrets,
  sha256Hex,
  sleep,
  withFileLock,
  writeFileAtomicSync,
  writeJsonAtomicSync,
  clearReadOnlyFileSync,
} from './utils.js'
import {
  autostartFilePath,
  discoverLocalPorts as sysDiscoverPorts,
  getAutostartStatus,
  isPortListening,
  openInBrowser,
  secureFilePermissions,
  setAutostart as sysSetAutostart,
} from './system.js'

function sanitizeCloudflareTunnelName(value) {
  const clean = String(value || 'cf-tunnel-studio')
    .toLowerCase()
    .replace(/[^a-z0-9-_.]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return clean || `cfts-${Date.now().toString(36)}`
}

function UUID_LIKE(v) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''))
}

function safeUrlParse(service) {
  try {
    const u = new URL(service)
    return { scheme: u.protocol.replace(':$', '').replace(':', ''), host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || 0) }
  } catch {
    return null
  }
}

export class TunnelEngine {
  constructor({
    dataDir = DEFAULT_DATA_DIR,
    cloudflaredDir = '',
    credentialAdapter = null,
    fetchImpl = null,
    surface = 'standalone',
    autostartAppId = APP_ID,
    autostartStartupPath = '',
    autostartLaunch = {},
  } = {}) {
    this.dataDir = resolve(String(dataDir || DEFAULT_DATA_DIR))
    this.cloudflaredDir = cloudflaredDir ? resolve(String(cloudflaredDir)) : ''
    this.surface = surface
    this.fetchImpl = fetchImpl || globalThis.fetch
    this.autostartAppId = autostartAppId
    this.autostartStartupPath = autostartStartupPath
    this.autostartLaunch = { ...autostartLaunch }
    fs.mkdirSync(this.dataDir, { recursive: true })

    this.store = new StateStore({ dataDir: this.dataDir })
    this.secrets = new SecretStore({ dataDir: this.dataDir, credentialAdapter })
    this.binary = new BinaryManager({ dataDir: this.dataDir, fetchImpl: this.fetchImpl })
    this.supervisor = new TunnelSupervisor({
      dataDir: this.dataDir,
      onProcessExit: (key, code, signal, meta) => {
        // Watchdog handles restarts on its periodic tick; nothing blocking here.
        void key; void code; void signal; void meta
      },
    })

    this.jobs = new Map()
    this._loginChildren = new Set()
    this._updateCheckCache = new Map()
    this.opLocks = new Map() // per-key in-process async serialization
    this.zonesCache = { at: 0, accountId: '', list: [] }
    this.binaryCache = { at: 0, key: '', info: null }
    this.targetProbeCache = new Map()
    this.initialized = false
    this.autoStartTimer = null
    this.hostCapabilities = {}
  }

  async init({ autoStart = true, startWatchdog = true } = {}) {
    if (this.initialized) return
    this.initialized = true
    if (startWatchdog) {
      this.supervisor.startWatchdog({
        intervalMs: 15000,
        getCandidates: () => {
          const state = this.store.getState()
          const observedAtMs = Date.now()
          return state.tunnels.map(profile => ({
            key: profile.id,
            kind: 'tunnels',
            desiredRunning: Boolean(profile.desiredRunning) && !profile.deleting,
            autoRestart: profile.autoRestart !== false && state.settings.autoRestart !== false && !profile.deleting,
            marker: this.markerFor(profile),
            startFn: () => this.startTunnel({ id: profile.id, fromWatchdog: true, candidateAtMs: observedAtMs }),
          }))
        },
      })
    }
    if (autoStart) {
      this.autoStartTimer = setTimeout(() => {
        void this._autoStartProfiles().catch(() => {})
      }, 2000)
      this.autoStartTimer.unref?.()
    }
  }

  async _autoStartProfiles() {
    const state = this.store.getState()
    for (const profile of state.tunnels) {
      if (!profile.autoStart || profile.deleting) continue
      try {
        await this.startTunnel({ id: profile.id })
      } catch (error) {
        // Leave error visible in logs/status without breaking other profiles.
        void error
      }
    }
  }

  async dispose({ keepTunnels = true } = {}) {
    clearTimeout(this.autoStartTimer)
    this.supervisor.stopWatchdog()
    for (const child of this._loginChildren) {
      try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') } catch {}
    }
    this._loginChildren.clear()
    if (!keepTunnels) {
      await this.stopAll().catch(() => {})
    }
    await this.supervisor.dispose({ keepRunning: keepTunnels })
  }

  // ---------- Async per-resource serialization ----------
  runExclusive(key, fn) {
    const prev = this.opLocks.get(key) || Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    this.opLocks.set(key, next.catch(() => {}))
    return next
  }

  lifecycleLockDir(profileId) {
    return join(this.dataDir, 'locks', `lifecycle-${this.supervisor.assertKey(profileId)}.lock`)
  }

  /**
   * Single serialization domain for ALL lifecycle mutations of one profile
   * (start, stop, restart, apply restart segment, delete, watchdog restarts).
   * Lock order: lifecycle -> supervisor run-lock / state.lock (never inverted).
   * Public wrappers acquire this lock; _Inner methods assume it is already held.
   */
  runLifecycle(profileId, fn) {
    const safeId = this.supervisor.assertKey(profileId)
    return this.runExclusive(`life:${safeId}`, () => withFileLock(this.lifecycleLockDir(safeId), fn, {
      staleMs: 240_000,
      timeoutMs: 240_000,
    }))
  }

  // ---------- Path helpers (strictly confined to dataDir) ----------
  runtimeDirForProfile(profileId) {
    return this.supervisor.runtimeDirFor(this.supervisor.assertKey(profileId))
  }

  localConfigPath(profileId) {
    return join(this.runtimeDirForProfile(profileId), 'config.yml')
  }

  tokenFilePath(profileId) {
    return join(this.runtimeDirForProfile(profileId), 'token.txt')
  }

  credentialsFileFor(profile) {
    return profile.credentialsFile || join(this.runtimeDirForProfile(profile.id), 'credentials.json')
  }

  logFileFor(profileId) {
    return join(this.runtimeDirForProfile(profileId), 'cloudflared.log')
  }

  markerFor(profile) {
    return profile.mode === 'token' ? this.tokenFilePath(profile.id) : this.localConfigPath(profile.id)
  }

  resolveProfile(idOrParams) {
    const params = typeof idOrParams === 'object' && idOrParams !== null ? idOrParams : { id: idOrParams }
    const wanted = String(params.profileId || params.id || params.tunnelId || '').trim()
    if (!wanted) throw new ValidationError('缺少隧道标识（profileId）', 'profileId')
    const tunnels = this.store.getState().tunnels
    const exact = tunnels.find(t => t.id === wanted)
    if (exact) return exact
    const byCfId = tunnels.find(t => t.tunnelId === wanted)
    if (byCfId) return byCfId
    throw new Error(`未找到隧道配置（${wanted}）`)
  }

  // ---------- Credentials & Cloudflare API ----------
  async resolveApiToken({ override = '' } = {}) {
    if (String(override || '').trim()) return { token: String(override).trim(), source: 'provided' }
    const stored = await this.secrets.get('cf-api-token')
    if (stored) return { token: stored, source: 'stored' }
    const envToken = String(process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || '').trim()
    if (envToken) return { token: envToken, source: 'env' }
    return { token: '', source: '' }
  }

  async getAuthSummary() {
    const { token, source } = await this.resolveApiToken()
    const hasSaved = this.secrets.hasOnDisk('cf-api-token')
    return {
      configured: Boolean(token),
      source,
      hasSavedToken: hasSaved,
      mask: token ? (token.length > 10 ? `${token.slice(0, 4)}…${token.slice(-4)}` : '••••••') : '',
    }
  }

  async getCfClient({ apiToken = '', accountId = '', apiBase = '' } = {}) {
    const resolved = await this.resolveApiToken({ override: apiToken })
    if (!resolved.token) {
      throw new Error('尚未配置 Cloudflare API Token。请在「Cloudflare 授权」卡片填写 API Token 并保存，或直接使用「临时快速隧道」。')
    }
    const settings = this.store.getSettings()
    return new CloudflareClient({
      apiToken: resolved.token,
      accountId: String(accountId || settings.accountId || '').trim(),
      apiBase: String(apiBase || settings.apiBase || CLOUDFLARE_API_BASE).trim(),
      fetchImpl: this.fetchImpl,
      timeoutMs: 20000,
    })
  }

  async getCachedZones(client, accountId = '', force = false) {
    const resolvedAccount = await client.resolveAccountId(accountId)
    if (!force && this.zonesCache.list.length && this.zonesCache.accountId === resolvedAccount && Date.now() - this.zonesCache.at < 60_000) {
      return this.zonesCache.list
    }
    const zones = await client.listZones(resolvedAccount)
    this.zonesCache = { at: Date.now(), accountId: resolvedAccount, list: zones }
    return zones
  }

  // ---------- Settings & Auth actions ----------
  async saveSettings(patch = {}) {
    if (!patch || typeof patch !== 'object') throw new ValidationError('设置参数格式不正确')
    await this.store.mutate(draft => {
      const s = draft.settings
      if (patch.accountId !== undefined) s.accountId = String(patch.accountId || '').trim()
      if (patch.apiBase !== undefined) {
        const base = String(patch.apiBase || '').trim().replace(/\/+$/, '')
        if (base) {
          let parsedUrl = null
          try { parsedUrl = new URL(base) } catch { throw new ValidationError('API 地址格式不正确', 'apiBase') }
          const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsedUrl.hostname.toLowerCase())
          if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && loopback)) {
            throw new ValidationError('API 地址必须使用 HTTPS（仅允许 127.0.0.1/localhost 回环地址本地测试使用 HTTP），以防明文泄露 API Token', 'apiBase')
          }
        }
        s.apiBase = base || CLOUDFLARE_API_BASE
      }
      if (patch.cloudflaredPath !== undefined) s.cloudflaredPath = String(patch.cloudflaredPath || '').trim()
      if (patch.downloadMirror !== undefined) s.downloadMirror = String(patch.downloadMirror || '').trim()
      if (patch.protocol !== undefined) s.protocol = validateProtocol(patch.protocol, s.protocol)
      if (patch.autoRestart !== undefined) s.autoRestart = Boolean(patch.autoRestart)
      if (patch.keepRunningOnUnload !== undefined) s.keepRunningOnUnload = Boolean(patch.keepRunningOnUnload)
      return { ...s }
    })
    this.binaryCache.at = 0
    this.zonesCache.at = 0
    return { settings: this.store.getSettings() }
  }

  async setApiToken(apiToken) {
    const text = String(apiToken ?? '').trim()
    if (!text) throw new ValidationError('API Token 不能为空；如需移除请点击「清除已存 Token」')
    await this.secrets.set('cf-api-token', text)
    return { saved: true, auth: await this.getAuthSummary() }
  }

  async clearApiToken() {
    await this.secrets.delete('cf-api-token')
    this.zonesCache = { at: 0, accountId: '', list: [] }
    return { cleared: true, auth: await this.getAuthSummary() }
  }

  async testCloudflare(params = {}) {
    const tokenInput = String(params.apiToken || '').trim()
    const client = await this.getCfClient({ apiToken: tokenInput, accountId: params.accountId || '' })
    const verify = await client.verifyToken()
    const accountId = await client.resolveAccountId(params.accountId || '')
    let accountName = ''
    let zonesCount = 0
    let zonesError = ''
    const warnings = []
    try {
      const accounts = await client.listAccounts()
      accountName = accounts.find(a => a.id === accountId)?.name || ''
    } catch (error) {
      warnings.push(`账户列表读取受限（不影响已指定 Account ID）：${scrubSecrets(error.message)}`)
    }
    try {
      const zones = await client.listZones(accountId)
      zonesCount = zones.length
    } catch (error) {
      zonesError = scrubSecrets(error.message)
    }
    if (!params.accountId && !this.store.getSettings().accountId && params.persistAccountId !== false) {
      await this.saveSettings({ accountId }).catch(() => {})
    }
    return {
      valid: Boolean(verify.valid),
      via: verify.via || '',
      accountId,
      accountName,
      zonesCount,
      zonesError,
      warnings,
    }
  }

  async listCloudflareAccounts(params = {}) {
    const client = await this.getCfClient({ apiToken: params.apiToken || '' })
    return { accounts: await client.listAccounts() }
  }

  async listCloudflareTunnels(params = {}) {
    const client = await this.getCfClient({ accountId: params.accountId || '' })
    const accountId = await client.resolveAccountId(params.accountId || '')
    const tunnels = await client.listTunnels(accountId)
    const local = this.store.getState().tunnels
    return {
      accountId,
      tunnels: tunnels.map(t => ({
        id: t.id,
        name: t.name,
        status: t.status || '',
        config_src: t.config_src || '',
        remote_config: Boolean(t.remote_config || t.config_src === 'cloudflare'),
        connectionsCount: Array.isArray(t.connections) ? t.connections.filter(c => !c?.is_pending_reconnect).length : 0,
        createdAt: t.created_at || '',
        addedLocally: local.some(item => item.tunnelId === t.id),
      })),
    }
  }

  async listCloudflareZones(params = {}) {
    const client = await this.getCfClient({ accountId: params.accountId || '' })
    const accountId = await client.resolveAccountId(params.accountId || '')
    const zones = await this.getCachedZones(client, accountId, Boolean(params.force))
    return { zones: zones.map(z => ({ id: z.id, name: z.name, status: z.status })) }
  }

  async listAccessInfo(params = {}) {
    const mapping = this.store.getState().mappings.find(m => m.id === params.mappingId)
    const hostname = normalizeHostname(params.hostname || mapping?.hostname || '')
    if (!hostname) throw new ValidationError('缺少域名 hostname')
    const client = await this.getCfClient({})
    const result = await client.listAccessApps(hostname)
    return {
      supported: result.supported,
      hostname,
      protectedByAccess: result.apps.length > 0,
      apps: result.apps.map(app => ({ id: app.id, name: app.name, domain: app.domain, type: app.type })),
    }
  }

  // ---------- Tunnel profile management ----------
  async writeCredentialsFile(profileId, { accountId, tunnelId, tunnelName, secretB64 }) {
    const dir = this.runtimeDirForProfile(profileId)
    fs.mkdirSync(dir, { recursive: true })
    const file = join(dir, 'credentials.json')
    // cloudflared itself marks credentials.json as Windows ReadOnly when creating tunnels; clear before overwrite.
    if (fs.existsSync(file)) clearReadOnlyFileSync(file)
    writeJsonAtomicSync(file, {
      AccountTag: accountId,
      TunnelID: tunnelId,
      TunnelName: tunnelName || tunnelId,
      TunnelSecret: secretB64,
    })
    await secureFilePermissions(file)
    // Ensure ReadOnly attribute stays off so future atomic rewrites never hit EPERM (icacls ACL still restricts access).
    clearReadOnlyFileSync(file)
    return file
  }

  async saveTunnelTokenSecret(profileId, tokenText) {
    await this.secrets.set(`tunnel-token:${profileId}`, tokenText)
  }

  // ---------- Local auto-detection & existing local credentials (no built-in AI) ----------
  _cloudflaredDir(override = '') {
    return resolveCloudflaredDir(override || this.cloudflaredDir || '')
  }

  resolveOriginCertPath(profile = null, override = '') {
    const explicit = String(override || profile?.originCertPath || '').trim()
    const candidates = [
      explicit,
      this.managedLoginCertPath(),
      process.env.TUNNEL_ORIGIN_CERT || '',
      join(this._cloudflaredDir(), 'cert.pem'),
    ].filter(Boolean)
    for (const c of candidates) {
      try { if (fs.existsSync(c) && fs.statSync(c).isFile()) return c } catch {}
    }
    return ''
  }

  /**
   * Read-only scan of local cloudflared binary, cert.pem certificate, ~/.cloudflared/*.json
   * tunnel credentials, ~/.cloudflared/config.yml rules and local listening ports.
   * Never returns TunnelSecret / private keys / token values.
   */
  async detectLocalEnvironment(params = {}) {
    const state = this.store.getState()
    const dir = this._cloudflaredDir(params.cloudflaredDir)
    const localScan = scanLocalCloudflared(dir, { ourTunnels: state.tunnels })
    const auth = await this.getAuthSummary()
    const bin = this.getBinaryInfo()
    const managedCert = this.managedLoginCertPath()
    const certInfo = inspectOriginCert(dir, fs.existsSync(managedCert) ? managedCert : '')
    localScan.certPem = certInfo
    const certUsable = Boolean(certInfo.found && !certInfo.expired)
    const canCreateViaCert = certUsable && Boolean(bin.found)
    let ports = []
    try { ports = (await this.discoverPorts()).ports.slice(0, 40) } catch {}
    const preferredSource = auth.configured ? 'api' : (canCreateViaCert ? 'cert' : (localScan.credentialFiles.length ? 'local-credential' : 'none'))
    const hint = auth.configured
      ? `已配置 Cloudflare API Token（来源 ${auth.source}），可一键创建隧道与同步 DNS。`
      : canCreateViaCert
        ? `检测到本地 cert.pem 证书（${localScan.certPem.path}），无需 API Token 即可通过 cloudflared 新建隧道并配置 DNS（仅对证书授权时选择的 Zone 生效）。`
        : localScan.credentialFiles.length
          ? `未检测到 API Token 或 cert.pem，但发现 ${localScan.credentialFiles.length} 个本地隧道凭据文件，可导入后直接运行本地隧道（DNS 需手动或补 Token）。`
          : '未检测到本地 API Token、cert.pem 或隧道凭据；可导入 Tunnel Token、配置 API Token，或使用免登录临时快速隧道。'
    return {
      binary: bin,
      cloudflaredDir: dir,
      exists: localScan.exists,
      certPem: { ...localScan.certPem, usable: certUsable },
      credentialFiles: localScan.credentialFiles,
      skippedInvalid: localScan.skippedInvalid,
      configFile: localScan.configFile,
      envTokens: {
        cloudflareApiToken: Boolean(String(process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || '').trim()),
        tunnelToken: Boolean(String(process.env.TUNNEL_TOKEN || '').trim()),
      },
      auth,
      localTunnels: state.tunnels.map(t => ({
        id: t.id, name: t.name, tunnelId: t.tunnelId, mode: t.mode, cloudflareName: t.cloudflareName,
      })),
      ports,
      capabilities: {
        canCreateViaApiToken: Boolean(auth.configured),
        canCreateViaCertPem: canCreateViaCert,
        canImportLocalCredential: localScan.credentialFiles.some(c => !c.alreadyImported),
        hasUnimportedCredentials: localScan.credentialFiles.some(c => !c.alreadyImported),
      },
      originCertPath: process.env.TUNNEL_ORIGIN_CERT || '',
      managedLoginCertPath: this.managedLoginCertPath(),
      hasManagedLoginCert: fs.existsSync(managedCert),
      preferredNewTunnelSource: preferredSource,
      hint,
    }
  }

  managedLoginCertPath() {
    return join(this.dataDir, 'cloudflare-login', 'cert.pem')
  }

  extractCfLoginUrl(text) {
    const clean = String(text || '').replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '')
    const m = /https:\/\/dash\.cloudflare\.com\/[a-zA-Z0-9?&=._/%~:+@,-]+/i.exec(clean)
    if (!m) return ''
    try {
      const u = new URL(m[0])
      if (u.protocol === 'https:' && u.hostname === 'dash.cloudflare.com') return u.toString()
    } catch {}
    return ''
  }

  /**
   * One-click browser login to Cloudflare (`cloudflared tunnel login`).
   * Triple isolation so the user's own ~/.cloudflared/cert.pem is NEVER overwritten:
   *  1. tunnel flag --origincert <dataDir>/cloudflare-login/cert.pem
   *  2. child env TUNNEL_ORIGIN_CERT -> same path
   *  3. child env USERPROFILE / HOME -> isolated directory
   */
  async startCloudflareLogin(params = {}) {
    for (const j of this.jobs.values()) {
      if (j.type === 'cf-web-login' && !j.done) {
        const active = this.getJob({ jobId: j.id }).job
        return { jobId: j.id, job: active, loginUrl: active.loginUrl || '', reused: true }
      }
    }
    const bin = this.getBinaryInfo()
    if (!bin.found) throw new Error('未找到可用的 cloudflared 可执行文件，请先点击「一键安装 cloudflared」。')

    const loginDir = join(this.dataDir, 'cloudflare-login')
    const isolatedHome = join(loginDir, 'home')
    fs.mkdirSync(join(isolatedHome, '.cloudflared'), { recursive: true })
    fs.mkdirSync(loginDir, { recursive: true })
    const targetCert = this.managedLoginCertPath()
    const prevCert = `${targetCert}.prev`
    try { if (fs.existsSync(prevCert)) fs.rmSync(prevCert, { force: true }) } catch {}
    if (fs.existsSync(targetCert)) {
      try { clearReadOnlyFileSync(prevCert); if (fs.existsSync(prevCert)) fs.rmSync(prevCert, { force: true }) } catch {}
      try { fs.renameSync(targetCert, prevCert) } catch {}
    }

    const autoOpen = params.autoOpenBrowser !== false
    const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || 300_000, 30_000), 900_000)
    const restorePrevCert = () => {
      try {
        // On ANY failed/cancelled login, restore last-known-good cert over any partial/bad output.
        if (fs.existsSync(prevCert)) {
          try { clearReadOnlyFileSync(targetCert); fs.rmSync(targetCert, { force: true }) } catch {}
          fs.renameSync(prevCert, targetCert)
          clearReadOnlyFileSync(targetCert)
        }
      } catch {}
    }

    const { jobId, job } = this.startJob('cf-web-login', 'Cloudflare 网页一键登录', (progress, jobRef) => {
      jobRef.loginUrl = ''
      jobRef._userCancelled = false
      return new Promise((resolve, reject) => {
        let child = null
        let outputTail = ''
        let settled = false
        let opened = false
        let timedOut = false

        const killChild = () => {
          try {
            if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          } catch {}
        }

        const timer = setTimeout(() => {
          if (settled) return
          timedOut = true
          killChild()
        }, timeoutMs)

        const finishReject = msg => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (child) this._loginChildren.delete(child)
          restorePrevCert()
          reject(new Error(scrubSecrets(String(msg)).slice(0, 1200)))
        }

        try {
          child = spawn(bin.path, ['tunnel', '--origincert', targetCert, '--no-autoupdate', 'login'], {
            env: {
              ...process.env,
              TUNNEL_ORIGIN_CERT: targetCert,
              USERPROFILE: isolatedHome,
              HOME: isolatedHome,
            },
            cwd: loginDir,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        } catch (err) {
          finishReject(`启动 cloudflared tunnel login 失败：${err.message}`)
          return
        }

        jobRef._child = child
        this._loginChildren.add(child)

        const onData = chunk => {
          if (settled) return
          outputTail = (outputTail + String(chunk || '')).slice(-64000)
          if (!jobRef.loginUrl) {
            const url = this.extractCfLoginUrl(outputTail)
            if (url) {
              jobRef.loginUrl = url
              progress({ percent: 20, step: 'waiting-browser', loginUrl: url, message: '登录链接已生成，请在浏览器中登录并选择授权域名…' })
              if (autoOpen && !opened) {
                opened = true
                void openInBrowser(url)
              }
            }
          }
        }
        child.stdout?.on('data', onData)
        child.stderr?.on('data', onData)

        child.on('error', error => {
          if (jobRef._userCancelled) return
          finishReject(`cloudflared 进程异常：${error?.message || error}`)
        })

        child.on('exit', async code => {
          if (jobRef._userCancelled) {
            if (!settled) {
              settled = true
              clearTimeout(timer)
              this._loginChildren.delete(child)
              restorePrevCert()
              resolve({ cancelled: true })
            }
            return
          }
          if (settled) return
          settled = true
          clearTimeout(timer)
          this._loginChildren.delete(child)

          let certPath = fs.existsSync(targetCert) ? targetCert : join(isolatedHome, '.cloudflared', 'cert.pem')
          if (!fs.existsSync(certPath) && fs.existsSync(targetCert)) certPath = targetCert
          if (code === 0 && fs.existsSync(certPath)) {
            try {
              // Validate real Cloudflare login cert format (ARGO TUNNEL TOKEN PEM or X.509 PEM) without logging body/keys.
              const text = fs.readFileSync(certPath, 'utf8')
              const certCheck = validateCertPemContent(text)
              if (!certCheck.ok) {
                throw new Error(`下载的证书格式校验未通过（${certCheck.reason || '格式不匹配'}）`)
              }
              if (certPath !== targetCert) { clearReadOnlyFileSync(targetCert); fs.copyFileSync(certPath, targetCert) }
              clearReadOnlyFileSync(targetCert)
              await secureFilePermissions(targetCert)
              try { if (fs.existsSync(prevCert)) fs.rmSync(prevCert, { force: true }) } catch {}
              progress({ percent: 100, step: 'done', message: '已完成网页登录' })
              resolve({
                certPath: targetCert,
                loginUrl: jobRef.loginUrl || '',
                certFormat: certCheck.format,
                message: '已通过网页登录 Cloudflare 并签发本地证书（cert.pem，已保存在本软件隔离目录）。现在可直接用本地证书一键建隧道并配 DNS，无需 API Token！',
              })
              return
            } catch (error) {
              restorePrevCert()
              reject(new Error(`证书校验失败：${scrubSecrets(error.message)}`))
              return
            }
          }

          if (timedOut) {
            restorePrevCert()
            reject(new Error('网页登录超时（长时间未在浏览器完成授权），已自动结束本次登录进程，可点击重试'))
            return
          }
          restorePrevCert()
          const cleanTail = outputTail.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '').trim().slice(-600)
          reject(new Error(`网页登录未完成（cloudflared 退出码 ${code}）。${cleanTail || '请确认网络可访问 dash.cloudflare.com，或改用 API Token。'}`))
        })
      })
    })

    // Wait briefly (up to 5s) for login URL to be emitted so UI can show it immediately.
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const fresh = this.jobs.get(jobId)
      if (!fresh || fresh.done || fresh.loginUrl) break
      await sleep(80)
    }
    return { jobId, job: this.getJob({ jobId }).job, loginUrl: this.jobs.get(jobId)?.loginUrl || '', reused: false }
  }

  cancelCloudflareLogin(params = {}) {
    const jobId = String(params.jobId || params.id || '').trim()
    const job = this.jobs.get(jobId)
    if (!job || job.type !== 'cf-web-login') throw new Error('未找到对应的网页登录任务')
    if (job.done) return { cancelled: false, alreadyFinished: true, job: this.getJob({ jobId }).job }
    job._userCancelled = true
    job.done = true
    job.percent = 0
    job.error = ''
    job.message = '已取消网页登录'
    job.finishedAt = nowIso()
    try { job._child?.kill('SIGKILL') } catch {}
    this._loginChildren.delete(job._child)
    return { cancelled: true, job: this.getJob({ jobId }).job }
  }

  _writeBootstrapConfig(profileId) {
    const dir = this.runtimeDirForProfile(profileId)
    fs.mkdirSync(dir, { recursive: true })
    const p = join(dir, 'bootstrap-command.yml')
    // Real cloudflared requires an explicitly passed --config path to EXIST as a valid YAML file.
    writeFileAtomicSync(p, '# cf-tunnel-studio isolated command config (keeps user config.yml untouched)\nloglevel: info\n', 'utf8')
    return p
  }

  async _createLocalCertTunnel(params = {}) {
    const settings = this.store.getSettings()
    const protocol = validateProtocol(params.protocol, settings.protocol || 'http2')
    const logLevel = validateLogLevel(params.logLevel, 'info')
    const edgeIpVersion = validateEdgeIpVersion(params.edgeIpVersion, 'auto')
    const autoStart = params.autoStart !== undefined ? Boolean(params.autoStart) : true
    const autoRestart = params.autoRestart !== undefined ? Boolean(params.autoRestart) : settings.autoRestart !== false

    const certInfo = inspectOriginCert(this._cloudflaredDir(), params.originCertPath || (fs.existsSync(this.managedLoginCertPath()) ? this.managedLoginCertPath() : ''))
    if (!certInfo.found) throw new Error('未找到本地 cert.pem 证书。请先运行 cloudflared tunnel login 完成本地登录，或在「Cloudflare 授权」配置 API Token。')
    if (certInfo.expired) throw new Error(`本地 cert.pem 证书已于 ${certInfo.validTo} 过期，请重新运行 cloudflared tunnel login，或改用 API Token。`)
    const bin = this.getBinaryInfo()
    if (!bin.found) throw new Error('未找到可用的 cloudflared 可执行文件，请先点击「一键安装 cloudflared」。')

    const cloudflareName = sanitizeCloudflareTunnelName(params.cloudflareName || params.name || `cfts-local-${Date.now().toString(36)}`)
    const profileId = makeId('tun')
    const runtimeDir = this.runtimeDirForProfile(profileId)
    fs.mkdirSync(runtimeDir, { recursive: true })
    const targetCredFile = join(runtimeDir, 'credentials.json')
    const isolatedConfigForCmd = this._writeBootstrapConfig(profileId)
    const args = [
      'tunnel', '--origincert', certInfo.path, '--config', isolatedConfigForCmd, '--no-autoupdate',
      'create', '--credentials-file', targetCredFile, '--output', 'json', cloudflareName,
    ]
    let res
    try {
      res = await execFileAsync(bin.path, args, { timeoutMs: 60000, allowNonZero: true, maxOutput: 2 * 1024 * 1024 })
    } catch (error) {
      throw new Error(`执行 cloudflared tunnel create 异常：${scrubSecrets(error?.message || error)}`)
    }
    const combinedOut = `${res.stdout || ''}\n${res.stderr || ''}`.trim()
    if (res.code !== 0) {
      const friendly = /login|cert\.pem|certificate/i.test(combinedOut)
        ? `${combinedOut}\n提示：本地证书鉴权失败，可重新运行 cloudflared tunnel login 或改用 API Token。`
        : combinedOut || `cloudflared tunnel create 退出码 ${res.code}`
      throw new Error(scrubSecrets(friendly).slice(0, 1200))
    }

    // Read credentials JSON written by cloudflared (preferring --credentials-file, falling back to default ~/.cloudflared/<id>.json read-only).
    let parsed = null
    if (fs.existsSync(targetCredFile)) {
      try { parsed = parseLocalCredentialText(fs.readFileSync(targetCredFile, 'utf8')) } catch {}
    }
    const jsonMatch = /\{[\s\S]*\}/.exec(combinedOut)
    const idFromText = (jsonMatch ? (() => { try { return String(JSON.parse(jsonMatch[0]).id || '') } catch { return '' } })() : '') || (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(combinedOut)?.[0] || '')
    if (!parsed && idFromText) {
      const fallbackDefaultFile = join(this._cloudflaredDir(), `${idFromText}.json`)
      if (fs.existsSync(fallbackDefaultFile)) {
        try { parsed = parseLocalCredentialText(fs.readFileSync(fallbackDefaultFile, 'utf8')) } catch {}
      }
    }
    if (!parsed || !UUID_LIKE(parsed.tunnelId)) {
      throw new Error(`cloudflared 返回成功但未在 ${targetCredFile} 生成有效凭据 JSON：${scrubSecrets(combinedOut).slice(0, 400)}`)
    }

    const credentialsFile = await this.writeCredentialsFile(profileId, {
      accountId: parsed.accountId || params.accountId || '',
      tunnelId: parsed.tunnelId,
      tunnelName: cloudflareName,
      secretB64: parsed.secretB64,
    })
    const profile = {
      id: profileId,
      name: String(params.name || cloudflareName).trim() || cloudflareName,
      mode: 'local',
      configSrc: 'local',
      dnsMethod: 'cert',
      authSource: 'cert-pem',
      accountId: parsed.accountId || '',
      tunnelId: parsed.tunnelId,
      cloudflareName,
      credentialsFile,
      originCertPath: certInfo.path,
      protocol,
      logLevel,
      edgeIpVersion,
      metricsPort: 0,
      autoStart,
      autoRestart,
      cloudflaredPath: '',
      customIngress: normalizeCustomIngress(params.customIngress || []),
      appliedHostnames: [],
      desiredRunning: false,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }
    try {
      await this.store.mutate(draft => {
        if (draft.tunnels.some(t => t.tunnelId === profile.tunnelId)) throw new Error('该 Cloudflare 隧道已在本地列表中')
        draft.tunnels.push(profile)
        return true
      })
    } catch (error) {
      try { fs.rmSync(runtimeDir, { recursive: true, force: true }) } catch {}
      throw error
    }

    let mappingResult = null
    const initialDomain = params.hostname || params.domain
    const initialPort = params.targetPort || params.port
    if (initialDomain && initialPort) {
      try {
        mappingResult = await this.upsertMapping({
          tunnelId: profileId,
          hostname: initialDomain,
          targetPort: Number(initialPort),
          targetHost: params.targetHost || '127.0.0.1',
          scheme: params.scheme || 'http',
          label: params.label || '',
          path: params.path || '',
          noTLSVerify: Boolean(params.noTLSVerify),
        }, { overwriteDns: Boolean(params.overwriteDns), apply: false })
      } catch (error) {
        await this.store.mutate(draft => { draft.tunnels = draft.tunnels.filter(t => t.id !== profileId); return true })
        try { fs.rmSync(runtimeDir, { recursive: true, force: true }) } catch {}
        throw error
      }
    }

    let applyResult = null
    let applyError = ''
    if (mappingResult || params.apply === true) {
      try { applyResult = await this.applyTunnelProfile(profileId, { overwriteDns: Boolean(params.overwriteDns) }) } catch (error) { applyError = scrubSecrets(error.message) }
    }

    let startResult = null
    let startError = ''
    if (params.start !== false && (mappingResult || params.autoStartOnCreate)) {
      try { startResult = await this.startTunnel({ id: profileId }) } catch (error) { startError = scrubSecrets(error.message) }
    }
    return {
      profile: this.getSafeProfile(profileId),
      mapping: mappingResult?.mapping || null,
      apply: applyResult,
      applyError,
      start: startResult,
      startError,
      authMethod: 'cert-pem',
      warnings: ['已通过本地 cert.pem 证书创建隧道并配置 DNS（未修改 ~/.cloudflared/config.yml）。'],
    }
  }

  /**
   * Import an existing local ~/.cloudflared/<TunnelID>.json credential file into our isolated data dir.
   * Never modifies or deletes the source file. Idempotent when tunnelId already exists locally.
   * Defaults to apply=false, start=false so importing is non-disruptive.
   */
  async importLocalCredential(params = {}, context = {}) {
    const dir = this._cloudflaredDir(params.cloudflaredDir)
    const { file, parsed } = readLocalCredentialSafe(dir, params.credentialFile || params.file || params.candidateFile)
    void context
    const existing = this.store.getState().tunnels.find(t => t.tunnelId === parsed.tunnelId)
    if (existing) {
      return {
        alreadyImported: true,
        profile: this.publicProfile(existing),
        importedMappings: [],
        importedCount: 0,
        warnings: [`该隧道（${parsed.tunnelId}）已在本软件列表中：「${existing.name}」，未重复导入`],
      }
    }

    const settings = this.store.getSettings()
    const protocol = validateProtocol(params.protocol, settings.protocol || 'http2')
    const profileId = makeId('tun')
    const runtimeDir = this.runtimeDirForProfile(profileId)
    const credentialsFile = await this.writeCredentialsFile(profileId, {
      accountId: parsed.accountId || '',
      tunnelId: parsed.tunnelId,
      tunnelName: params.name || parsed.tunnelName || `local-${parsed.tunnelId.slice(0, 8)}`,
      secretB64: parsed.secretB64,
    })

    const warnings = []
    let importedCustom = []
    let candidateMappings = []
    if (params.withConfig !== false) {
      try {
        const cfgPath = join(dir, 'config.yml')
        if (fs.existsSync(cfgPath)) {
          const cfg = parseCloudflaredConfig(fs.readFileSync(cfgPath, 'utf8'))
          const ref = String(cfg.tunnel || '').trim()
          if (!ref || ref === parsed.tunnelId || (parsed.tunnelName && ref === parsed.tunnelName)) {
            for (const r of Array.isArray(cfg.ingress) ? cfg.ingress : []) {
              if (!r || typeof r !== 'object' || !r.service || String(r.service).startsWith('http_status:')) continue
              if (!r.hostname) {
                importedCustom.push({ service: r.service, originRequest: r.originRequest || undefined })
                continue
              }
              let parsedUrl = null
              try { parsedUrl = new URL(String(r.service)) } catch { warnings.push(`跳过无法解析的本地源站规则：${r.hostname}`); continue }
              const scheme = String(parsedUrl.protocol || '').replace(':', '').toLowerCase()
              const port = Number(parsedUrl.port || (scheme === 'https' ? 443 : 80))
              if (!['http', 'https', 'tcp', 'ssh', 'rdp', 'smb'].includes(scheme) || !port) {
                importedCustom.push({ hostname: r.hostname, ...(r.path ? { path: r.path } : {}), service: String(r.service) })
                continue
              }
              candidateMappings.push({
                tunnelId: profileId,
                hostname: String(r.hostname),
                path: r.path ? String(r.path) : '',
                scheme,
                targetHost: parsedUrl.hostname || '127.0.0.1',
                targetPort: port,
                noTLSVerify: Boolean(r.noTLSVerify),
                enabled: true,
                label: '从本机 config.yml 导入',
              })
            }
          }
        }
      } catch (error) {
        warnings.push(`读取本机 config.yml 导入规则失败（凭据已正常导入）：${scrubSecrets(error.message)}`)
      }
    }

    const profile = {
      id: profileId,
      name: String(params.name || parsed.tunnelName || `local-${parsed.tunnelId.slice(0, 8)}`).trim().slice(0, 80),
      mode: 'local',
      configSrc: 'local',
      dnsMethod: params.dnsMethod === 'cert' ? 'cert' : '',
      authSource: 'local-credential-file',
      accountId: parsed.accountId || '',
      tunnelId: parsed.tunnelId,
      cloudflareName: parsed.tunnelName || `tunnel-${parsed.tunnelId.slice(0, 8)}`,
      credentialsFile,
      protocol,
      logLevel: validateLogLevel(params.logLevel, 'info'),
      edgeIpVersion: validateEdgeIpVersion(params.edgeIpVersion, 'auto'),
      metricsPort: 0,
      autoStart: params.autoStart !== undefined ? Boolean(params.autoStart) : false,
      autoRestart: settings.autoRestart !== false,
      cloudflaredPath: '',
      customIngress: normalizeCustomIngress(importedCustom),
      appliedHostnames: [],
      desiredRunning: false,
      importedFrom: file,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }

    const importedMappings = []
    try {
      await this.store.mutate(draft => {
        if (draft.tunnels.some(t => t.tunnelId === parsed.tunnelId)) throw new Error('该 Cloudflare 隧道已在本地列表中')
        draft.tunnels.push(profile)
        for (const cand of candidateMappings) {
          try {
            const norm = normalizeAndValidateMapping(cand, { existing: draft.mappings })
            const m = { ...norm, id: makeId('map'), tunnelId: profile.id, createdAt: nowIso(), updatedAt: nowIso() }
            draft.mappings.push(m)
            importedMappings.push(m)
          } catch (e) {
            warnings.push(`映射 ${cand.hostname} 未导入：${scrubSecrets(e.message)}`)
          }
        }
        return true
      })
    } catch (error) {
      try { fs.rmSync(runtimeDir, { recursive: true, force: true }) } catch {}
      throw error
    }

    let applyResult = null
    let startResult = null
    if (params.apply === true) {
      applyResult = await this.applyTunnelProfile(profile.id, { overwriteDns: false, startIfStopped: Boolean(params.start) })
    } else if (params.start === true) {
      startResult = await this.startTunnel({ id: profile.id })
    }
    return {
      alreadyImported: false,
      profile: this.getSafeProfile(profile.id),
      importedMappings: importedMappings.map(m => ({ id: m.id, hostname: m.hostname, service: m.service })),
      importedCount: importedMappings.length,
      apply: applyResult,
      start: startResult,
      warnings,
    }
  }

  async createTunnel(params = {}) {
    const source = String(params.source || params.mode || 'new').trim().toLowerCase()
    const settings = this.store.getSettings()
    const protocol = validateProtocol(params.protocol, settings.protocol || 'http2')
    const logLevel = validateLogLevel(params.logLevel, 'info')
    const edgeIpVersion = validateEdgeIpVersion(params.edgeIpVersion, 'auto')
    const autoStart = params.autoStart !== undefined ? Boolean(params.autoStart) : true
    const autoRestart = params.autoRestart !== undefined ? Boolean(params.autoRestart) : settings.autoRestart !== false

    if (source === 'auto') {
      const { token } = await this.resolveApiToken({ override: params.apiToken || '' })
      if (token) return this.createTunnel({ ...params, source: 'new' })
      if (this.resolveOriginCertPath(null, params.originCertPath || '')) return this._createLocalCertTunnel({ ...params })
      throw new Error('未配置 Cloudflare API Token，也未检测到本地 cert.pem 证书。请在「Cloudflare 授权」保存 API Token、执行 cloudflared tunnel login，或改用导入 Tunnel Token / 本地凭据文件 / 临时快速隧道。')
    }

    if (source === 'cert' || source === 'local-cert') {
      return this._createLocalCertTunnel({ ...params })
    }

    if (source === 'new') {
      const client = await this.getCfClient({ apiToken: params.apiToken || '' })
      const accountId = await client.resolveAccountId(params.accountId || '')
      const tunnelName = sanitizeCloudflareTunnelName(params.cloudflareName || params.name || `cfts-${Date.now().toString(36)}`)
      const secretB64 = crypto.randomBytes(32).toString('base64')
      let created
      try {
        created = await client.createLocalTunnel(accountId, tunnelName, secretB64)
      } catch (error) {
        if (/name|already|exist/i.test(String(error.message))) {
          throw new Error(`${error.message}\n提示：同名隧道可能已存在，可改用「接管已有 Cloudflare 隧道」直接接入。`)
        }
        throw error
      }
      const tunnelId = String(created?.id || '')
      if (!tunnelId) throw new Error('Cloudflare API 创建隧道成功但未返回隧道 ID')
      if (settings.accountId !== accountId) await this.saveSettings({ accountId })

      const profileId = makeId('tun')
      const credentialsFile = await this.writeCredentialsFile(profileId, { accountId, tunnelId, tunnelName, secretB64 })
      const profile = {
        id: profileId,
        name: String(params.name || tunnelName).trim() || tunnelName,
        mode: 'local',
        configSrc: 'local',
        accountId,
        tunnelId,
        cloudflareName: tunnelName,
        credentialsFile,
        protocol,
        logLevel,
        edgeIpVersion,
        metricsPort: 0,
        autoStart,
        autoRestart,
        cloudflaredPath: '',
        customIngress: normalizeCustomIngress(params.customIngress || []),
        appliedHostnames: [],
        desiredRunning: false,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      }
      await this.store.mutate(draft => {
        if (draft.tunnels.some(t => t.tunnelId === tunnelId)) throw new Error('该 Cloudflare 隧道已在本地列表中')
        draft.tunnels.push(profile)
        return true
      })

      let mappingResult = null
      const initialDomain = params.hostname || params.domain
      const initialPort = params.targetPort || params.port
      if (initialDomain && initialPort) {
        try {
          mappingResult = await this.upsertMapping({
            tunnelId: profileId,
            hostname: initialDomain,
            targetPort: Number(initialPort),
            targetHost: params.targetHost || '127.0.0.1',
            scheme: params.scheme || 'http',
            label: params.label || '',
            path: params.path || '',
            noTLSVerify: Boolean(params.noTLSVerify),
          }, { overwriteDns: Boolean(params.overwriteDns), apply: false })
        } catch (error) {
          await this.store.mutate(draft => { draft.tunnels = draft.tunnels.filter(t => t.id !== profileId); return true })
          throw error
        }
      }

      let applyResult = null
      let applyError = ''
      if (mappingResult || params.apply === true) {
        try {
          applyResult = await this.applyTunnelProfile(profileId, { overwriteDns: Boolean(params.overwriteDns) })
        } catch (error) {
          applyError = scrubSecrets(error.message)
        }
      }

      let startResult = null
      let startError = ''
      if (params.start !== false && (mappingResult || params.autoStartOnCreate)) {
        try {
          startResult = await this.startTunnel({ id: profileId })
        } catch (error) {
          startError = scrubSecrets(error.message)
        }
      }
      return { profile: this.getSafeProfile(profileId), mapping: mappingResult?.mapping || null, apply: applyResult, applyError, start: startResult, startError }
    }

    if (source === 'adopt') {
      const cfTunnelId = String(params.tunnelId || params.existingTunnelId || '').trim()
      if (!cfTunnelId) throw new ValidationError('请选择或填写要接管的 Cloudflare 隧道 ID（tunnelId）', 'tunnelId')
      const state = this.store.getState()
      const already = state.tunnels.find(t => t.tunnelId === cfTunnelId)
      if (already) throw new Error(`该 Cloudflare 隧道已添加到列表：「${already.name}」，请直接编辑或添加域名映射`)

      const client = await this.getCfClient({ apiToken: params.apiToken || '', accountId: params.accountId || '' })
      const accountId = await client.resolveAccountId(params.accountId || '')
      const info = await client.getTunnel(accountId, cfTunnelId)
      if (!info?.id) throw new Error('未从 Cloudflare 获取到该隧道详情，请检查隧道 ID 与 API Token 权限')
      const token = await client.getTunnelToken(accountId, cfTunnelId)
      const configSrc = String(info.config_src || (info.remote_config ? 'cloudflare' : 'local'))
      const profileId = makeId('tun')
      const tunnelName = info.name || params.name || cfTunnelId

      let mode = configSrc === 'cloudflare' ? 'token' : 'local'
      if (params.preferMode === 'token') mode = 'token'
      let credentialsFile = ''
      if (mode === 'token') {
        await this.saveTunnelTokenSecret(profileId, token)
      } else {
        const decoded = decodeTunnelToken(token)
        credentialsFile = await this.writeCredentialsFile(profileId, {
          accountId: decoded.accountId || accountId,
          tunnelId: decoded.tunnelId || cfTunnelId,
          tunnelName,
          secretB64: decoded.secret,
        })
      }

      // Preserve existing rules without touching the user's own config files.
      const customIngress = []
      if (params.importExisting !== false) {
        try {
          const remoteCfg = await client.getTunnelConfig(accountId, cfTunnelId)
          for (const rule of remoteCfg.ingress || []) {
            if (rule?.hostname && rule?.service && typeof rule.service === 'string' && !rule.service.startsWith('http_status:')) {
              customIngress.push(rule)
            }
          }
        } catch {}
      }

      const warnings = []
      // Warn if default ~/.cloudflared/config.yml also references this tunnel.
      try {
        const defaultCfg = parseCloudflaredConfig(fs.readFileSync(join(process.env.USERPROFILE || process.env.HOME || '', '.cloudflared', 'config.yml'), 'utf8'))
        if (String(defaultCfg.tunnel || '') === cfTunnelId) {
          warnings.push('检测到本机 ~/.cloudflared/config.yml 也配置了该隧道。为避免两条本地配置不同步，建议在本软件中使用该隧道的唯一入口，并先点击「导入已有 ingress」。')
          if (!customIngress.length && Array.isArray(defaultCfg.ingress)) {
            for (const r of defaultCfg.ingress) if (r?.hostname && r?.service && !String(r.service).startsWith('http_status:')) customIngress.push(r)
          }
        }
      } catch {}

      const profile = {
        id: profileId,
        name: String(params.name || tunnelName).trim() || tunnelName,
        mode,
        configSrc,
        accountId,
        tunnelId: cfTunnelId,
        cloudflareName: tunnelName,
        credentialsFile,
        protocol,
        logLevel,
        edgeIpVersion,
        metricsPort: 0,
        autoStart,
        autoRestart,
        cloudflaredPath: '',
        customIngress: normalizeCustomIngress(customIngress),
        appliedHostnames: [],
        desiredRunning: false,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      }
      await this.store.mutate(draft => { draft.tunnels.push(profile); return true })
      return { profile: this.getSafeProfile(profileId), warnings }
    }

    if (source === 'token') {
      const tokenText = String(params.tunnelToken || params.token || '').trim()
      const decoded = decodeTunnelToken(tokenText)
      const state = this.store.getState()
      const already = state.tunnels.find(t => t.tunnelId === decoded.tunnelId)
      if (already) throw new Error(`该 Tunnel Token 对应的隧道（${decoded.tunnelId}）已在列表中：「${already.name}」`)
      const profileId = makeId('tun')
      await this.saveTunnelTokenSecret(profileId, tokenText)

      let mode = params.preferMode === 'local' ? 'local' : 'token'
      let accountId = params.accountId || decoded.accountId
      let tunnelName = params.name || `tunnel-${decoded.tunnelId.slice(0, 8)}`
      let configSrc = mode === 'token' ? 'cloudflare' : 'local'

      if (mode === 'token' && params.preferMode !== 'token') {
        // Auto-detect config_src when API token is available.
        try {
          const client = await this.getCfClient({})
          const info = await client.getTunnel(accountId, decoded.tunnelId)
          if (info) {
            accountId = info.account_tag || accountId
            tunnelName = params.name || info.name || tunnelName
            configSrc = String(info.config_src || (info.remote_config ? 'cloudflare' : 'local'))
            if (configSrc === 'local') mode = 'local'
          }
        } catch {}
      }

      let credentialsFile = ''
      if (mode === 'local') {
        credentialsFile = await this.writeCredentialsFile(profileId, {
          accountId: decoded.accountId || accountId,
          tunnelId: decoded.tunnelId,
          tunnelName,
          secretB64: decoded.secret,
        })
        configSrc = 'local'
      }

      const profile = {
        id: profileId,
        name: tunnelName,
        mode,
        configSrc,
        accountId,
        tunnelId: decoded.tunnelId,
        cloudflareName: tunnelName,
        credentialsFile,
        protocol,
        logLevel,
        edgeIpVersion,
        metricsPort: 0,
        autoStart,
        autoRestart,
        cloudflaredPath: '',
        customIngress: normalizeCustomIngress(params.customIngress || []),
        appliedHostnames: [],
        desiredRunning: false,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      }
      await this.store.mutate(draft => { draft.tunnels.push(profile); return true })
      const warnings = []
      if (mode === 'token' && !(await this.resolveApiToken()).token) {
        warnings.push('当前为纯 Tunnel Token 模式：可以直接启动隧道并沿用 Dashboard 远端配置；若要自动同步域名 ingress 和 DNS，请再补充 Cloudflare API Token，或在 Dashboard 手动添加 Public Hostname。')
      }
      return { profile: this.getSafeProfile(profileId), warnings }
    }

    throw new ValidationError(`未知的隧道添加方式 source=${source}（支持 new / adopt / token）`, 'source')
  }

  getSafeProfile(profileId) {
    const p = this.store.getState().tunnels.find(t => t.id === profileId)
    return p ? this.publicProfile(p) : null
  }

  publicProfile(profile) {
    const clone = { ...deepClone(profile) }
    // Explicitly ensure no secret fields ever leak through snapshots.
    delete clone.token
    delete clone.tunnelToken
    delete clone.secret
    delete clone.tunnelSecret
    clone.runtimeDir = this.runtimeDirForProfile(profile.id)
    return clone
  }

  async updateTunnel(params = {}) {
    const profile = this.resolveProfile(params)
    await this.store.mutate(draft => {
      const target = draft.tunnels.find(t => t.id === profile.id)
      if (!target) throw new Error('隧道不存在')
      if (params.name !== undefined) {
        const name = String(params.name || '').trim()
        if (!name) throw new ValidationError('隧道显示名称不能为空')
        target.name = name.slice(0, 80)
      }
      if (params.protocol !== undefined) target.protocol = validateProtocol(params.protocol, target.protocol)
      if (params.logLevel !== undefined) target.logLevel = validateLogLevel(params.logLevel, target.logLevel)
      if (params.edgeIpVersion !== undefined) target.edgeIpVersion = validateEdgeIpVersion(params.edgeIpVersion, target.edgeIpVersion)
      if (params.autoStart !== undefined) target.autoStart = Boolean(params.autoStart)
      if (params.autoRestart !== undefined) target.autoRestart = Boolean(params.autoRestart)
      if (params.cloudflaredPath !== undefined) target.cloudflaredPath = String(params.cloudflaredPath || '').trim()
      if (params.metricsPort !== undefined) {
        const mp = Number(params.metricsPort)
        if (!Number.isInteger(mp) || mp < 0 || mp > 65535) throw new ValidationError('监控端口不合法（0 为自动）')
        target.metricsPort = mp
      }
      if (params.customIngress !== undefined) target.customIngress = normalizeCustomIngress(params.customIngress)
      target.updatedAt = nowIso()
      return true
    })
    if (params.restart === true) {
      const status = await this.supervisor.getProfileStatus(this.resolveProfile(profile.id))
      if (status.running) await this.restartTunnel({ id: profile.id })
    }
    return { profile: this.getSafeProfile(profile.id) }
  }

  async deleteTunnel(params = {}, context = {}) {
    const profile = this.resolveProfile(params)
    if (params.deleteRemote) {
      if (!context.allowDestructive || params.confirmTunnelId !== profile.tunnelId) {
        throw new Error('删除 Cloudflare 远端隧道属于高危操作，仅允许在界面由 owner 手动输入完整隧道 ID 确认')
      }
    }
    if (context.source === 'tool') {
      throw new Error('Agent 工具不允许删除隧道（包括仅本地移除与停止）；请在管理面板由用户操作')
    }
    return this.runLifecycle(profile.id, async () => {
      // Mark deleting FIRST inside the lifecycle lock so no watchdog/other instance can start it mid-delete.
      await this.store.mutate(draft => {
        const t = draft.tunnels.find(x => x.id === profile.id)
        if (!t) throw new Error('隧道已被移除')
        t.deleting = true
        t.desiredRunning = false
        return true
      })

      const warnings = []
      try {
        await this._stopTunnelInner({ id: profile.id, forceAfterMs: params.forceAfterMs })

        if (params.removeDns) {
          const token = await this.resolveApiToken()
          if (token.token) {
            try {
              const client = await this.getCfClient({})
              const hosts = [...new Set(this.store.getState().mappings.filter(m => m.tunnelId === profile.id).map(m => m.hostname))]
              for (const host of hosts) {
                try {
                  const zone = await client.findZoneForHostname(host, profile.accountId || '')
                  if (zone) await client.removeDnsCnameIfOwned(zone.id, host, profile.tunnelId)
                } catch (error) { warnings.push(`DNS ${host} 清理失败：${scrubSecrets(error.message)}`) }
              }
            } catch (error) { warnings.push(scrubSecrets(error.message)) }
          } else {
            warnings.push('未配置 API Token，跳过 DNS CNAME 清理')
          }
        }

        // Remove only hostnames this profile managed from remote ingress (token mode).
        if (params.cleanRemoteIngress !== false && profile.mode === 'token' && (profile.appliedHostnames || []).length) {
          try {
            const client = await this.getCfClient({})
            const remote = await client.getTunnelConfig(profile.accountId, profile.tunnelId)
            const merged = mergeRemoteIngress(remote.config, { replaceHostnames: profile.appliedHostnames, rules: [] })
            if (canonicalJson(merged) !== canonicalJson(remote.config)) {
              await client.putTunnelConfig(profile.accountId, profile.tunnelId, merged)
            }
          } catch (error) {
            warnings.push(`远端 ingress 清理未完成：${scrubSecrets(error.message)}`)
          }
        }

        if (params.deleteRemote) {
          const client = await this.getCfClient({})
          // Cloudflare edge may retain tunnel connection registrations for a few seconds after exit (error 1022).
          let lastErr = null
          for (let attempt = 0; attempt < 4; attempt++) {
            try {
              await client.deleteTunnel(profile.accountId, profile.tunnelId)
              lastErr = null
              break
            } catch (error) {
              lastErr = error
              if (/1022|active connections/i.test(String(error?.message))) {
                await new Promise(r => setTimeout(r, 4000))
                continue
              }
              throw error
            }
          }
          if (lastErr) throw new Error(`${lastErr.message}（隧道进程已停止；Cloudflare 边缘仍残留旧连接登记，可稍后在列表点击重试删除远端）`)
        }

        const dir = this.runtimeDirForProfile(profile.id)
        await this.store.mutate(draft => {
          draft.tunnels = draft.tunnels.filter(t => t.id !== profile.id)
          draft.mappings = draft.mappings.filter(m => m.tunnelId !== profile.id)
          return true
        })
        await this.secrets.delete(`tunnel-token:${profile.id}`)
        try {
          const rootTunnels = resolve(join(this.dataDir, 'tunnels'))
          const targetDir = resolve(dir)
          if (targetDir.startsWith(rootTunnels) && targetDir !== rootTunnels) fs.rmSync(targetDir, { recursive: true, force: true })
        } catch {}

        return { deleted: true, profileId: profile.id, warnings }
      } catch (error) {
        // Restore usability flag if remote deletion failed mid-way and local profile was kept.
        const stillLocal = this.store.getState().tunnels.some(t => t.id === profile.id)
        if (stillLocal) {
          await this.store.mutate(draft => {
            const t = draft.tunnels.find(x => x.id === profile.id)
            if (t) { t.deleting = false; t.desiredRunning = false }
            return true
          }).catch(() => {})
        }
        throw error
      }
    })
  }

  // ---------- Mappings ----------
  async upsertMapping(input = {}, options = {}) {
    const profile = this.resolveProfile(input.tunnelId || input.profileId)
    const existing = this.store.getState().mappings
    const normalized = normalizeAndValidateMapping({ ...input, tunnelId: profile.id }, { existing })
    const isEdit = Boolean(input.id)
    const old = isEdit ? existing.find(m => m.id === input.id) : null
    if (isEdit && !old) throw new Error(`要编辑的映射不存在（${input.id}）`)
    if (old && old.tunnelId !== profile.id) throw new ValidationError('不支持直接修改映射所属隧道，请先删除后在新隧道下新增')

    const saved = await this.store.mutate(draft => {
      const list = draft.mappings
      if (old) {
        const idx = list.findIndex(m => m.id === old.id)
        const next = { ...old, ...normalized, id: old.id, tunnelId: profile.id, updatedAt: nowIso() }
        list[idx] = next
        return next
      }
      const next = {
        ...normalized,
        id: makeId('map'),
        tunnelId: profile.id,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      }
      list.push(next)
      return next
    })

    let apply = null
    let applyError = ''
    let dnsCleanup = null
    if (options.apply !== false && input.apply !== false) {
      try {
        apply = await this.applyTunnelProfile(profile.id, {
          overwriteDns: Boolean(options.overwriteDns),
          startIfStopped: Boolean(options.startIfStopped),
        })
      } catch (error) {
        applyError = scrubSecrets(error.message)
      }
    }

    // If editing renamed the hostname (A -> B), clean up orphaned owned CNAME for A when no longer referenced.
    const renamedFrom = old && normalizeHostname(old.hostname) !== saved.hostname ? normalizeHostname(old.hostname) : ''
    if (renamedFrom && options.cleanupOldDns !== false && !applyError) {
      try {
        const latest = this.store.getState()
        const stillMapped = latest.mappings.some(m => normalizeHostname(m.hostname) === renamedFrom)
        const profNow = latest.tunnels.find(t => t.id === profile.id)
        const inCustom = (profNow?.customIngress || []).some(r => normalizeHostname(r.hostname || '') === renamedFrom)
        if (!stillMapped && !inCustom) {
          const token = await this.resolveApiToken()
          if (token.token) {
            const client = await this.getCfClient({})
            const zone = await client.findZoneForHostname(renamedFrom, profile.accountId || '')
            if (zone) {
              const res = await client.removeDnsCnameIfOwned(zone.id, renamedFrom, profile.tunnelId)
              dnsCleanup = { oldHostname: renamedFrom, removed: res.removed }
            }
          }
        }
      } catch (error) {
        dnsCleanup = { oldHostname: renamedFrom, removed: 0, warning: scrubSecrets(error.message) }
      }
    }

    const mapping = this.store.getState().mappings.find(m => m.id === saved.id) || saved
    return {
      mapping: this.decorateMapping(mapping, this.store.getState().tunnels.find(t => t.id === profile.id)),
      apply,
      applyError,
      ...(dnsCleanup ? { dnsCleanup } : {}),
    }
  }

  async deleteMapping(params = {}, context = {}) {
    const id = String(params.id || params.mappingId || '').trim()
    if (params.removeDns === true && !(context.isOwner || context.allowDestructive || context.allowDnsOverwrite)) {
      throw new Error('删除 DNS 记录属于破坏性操作，仅允许由 owner 在管理面板确认执行')
    }
    const state = this.store.getState()
    const target = state.mappings.find(m => m.id === id)
    if (!target) throw new Error(`映射不存在（${id}）`)
    const profile = state.tunnels.find(t => t.id === target.tunnelId)
    const warnings = []

    const stillUsed = await this.store.mutate(draft => {
      draft.mappings = draft.mappings.filter(m => m.id !== target.id)
      // Computed on the latest locked draft so concurrent additions are never missed.
      return draft.mappings.some(m => m.hostname === target.hostname)
    })

    let dnsRemoved = 0
    if (params.removeDns === true) {
      if (stillUsed) {
        warnings.push(`域名 ${target.hostname} 仍被其它映射使用，已保留其 DNS 记录`)
      } else if (profile) {
        try {
          const client = await this.getCfClient({})
          const zone = await client.findZoneForHostname(target.hostname, profile.accountId || '')
          if (zone) dnsRemoved = (await client.removeDnsCnameIfOwned(zone.id, target.hostname, profile.tunnelId)).removed
        } catch (error) {
          warnings.push(`DNS 清理失败：${scrubSecrets(error.message)}`)
        }
      }
    }

    let apply = null
    if (params.sync !== false && profile) {
      try {
        apply = await this.applyTunnelProfile(profile.id, { overwriteDns: false })
      } catch (error) {
        apply = { error: scrubSecrets(error.message) }
      }
    }
    return { deleted: true, id, dnsRemoved, apply, warnings }
  }

  decorateMapping(m, profile) {
    const cnameTarget = profile ? `${profile.tunnelId}.cfargotunnel.com` : ''
    return {
      ...deepClone(m),
      service: buildServiceUrl(m),
      publicUrl: publicUrlForMapping(m),
      cnameTarget,
      tunnelName: profile?.name || '未知隧道',
      tunnelProfileId: profile?.id || m.tunnelId,
      publicClientHint: m.scheme === 'http' || m.scheme === 'https' ? '' : `${m.scheme.toUpperCase()} 协议需客户端配合 cloudflared / WARP`,
    }
  }

  async importExistingIngress(params = {}) {
    const profile = this.resolveProfile(params)
    let rules = []
    const warnings = []
    if (params.configFile && String(params.configFile).trim()) {
      const explicitPath = String(params.configFile).trim()
      const parsed = parseCloudflaredConfig(fs.readFileSync(explicitPath, 'utf8'))
      rules = Array.isArray(parsed.ingress) ? parsed.ingress : []
      warnings.push('已从指定的本地 config.yml 文件只读导入')
    } else if (profile.mode === 'local' && fs.existsSync(this.localConfigPath(profile.id))) {
      const parsed = parseCloudflaredConfig(fs.readFileSync(this.localConfigPath(profile.id), 'utf8'))
      rules = Array.isArray(parsed.ingress) ? parsed.ingress : []
    } else {
      try {
        const client = await this.getCfClient({})
        const cfg = await client.getTunnelConfig(profile.accountId, profile.tunnelId)
        rules = cfg.ingress || []
      } catch (error) {
        if (profile.mode === 'local' && params.configFile) {
          const parsed = parseCloudflaredConfig(fs.readFileSync(String(params.configFile), 'utf8'))
          rules = Array.isArray(parsed.ingress) ? parsed.ingress : []
          warnings.push('已通过本地 config.yml 文件读取导入')
        } else {
          throw error
        }
      }
    }

    const defaultPorts = { http: 80, https: 443, tcp: 0, ssh: 22, rdp: 3389, smb: 445 }
    let importedMappings = 0
    let importedCustom = 0
    let skipped = 0
    const newMappings = []
    const newCustom = [...(profile.customIngress || [])]

    for (const rule of rules) {
      const service = String(rule?.service || '').trim()
      const host = normalizeHostname(rule?.hostname || '')
      if (!host || !service || service.startsWith('http_status:')) { skipped++; continue }
      const parsed = safeUrlParse(service)
      const scheme = parsed?.scheme || ''
      const port = parsed?.port || defaultPorts[scheme] || 0
      if (SERVICE_SCHEMES.includes(scheme) && port > 0 && parsed?.host) {
        const pathRule = String(rule.path || '').trim()
        const dup = [...this.store.getState().mappings, ...newMappings].some(m =>
          m.tunnelId === profile.id && m.hostname === host && String(m.path || '') === pathRule)
        if (!dup) {
          try {
            const candidate = normalizeAndValidateMapping({
              tunnelId: profile.id,
              hostname: host,
              path: pathRule,
              targetHost: parsed.host,
              targetPort: port,
              scheme,
              label: '',
              noTLSVerify: Boolean(rule.originRequest?.noTLSVerify),
              httpHostHeader: rule.originRequest?.httpHostHeader || '',
              originServerName: rule.originRequest?.originServerName || '',
            }, { existing: [...this.store.getState().mappings, ...newMappings] })
            newMappings.push({ ...candidate, id: makeId('map'), tunnelId: profile.id, createdAt: nowIso(), updatedAt: nowIso() })
            importedMappings++
            continue
          } catch {
            // fall through to customIngress verbatim
          }
        } else {
          skipped++
          continue
        }
      }
      // Preserve rule verbatim in customIngress if not already present.
      if (!newCustom.some(c => canonicalJson(c) === canonicalJson(rule))) {
        try {
          newCustom.push(...normalizeCustomIngress([rule]))
          importedCustom++
        } catch { skipped++ }
      } else skipped++
    }

    await this.store.mutate(draft => {
      const p = draft.tunnels.find(t => t.id === profile.id)
      if (p) p.customIngress = newCustom
      draft.mappings.push(...newMappings)
      return true
    })
    return { importedMappings, importedCustomRules: importedCustom, skipped, warnings }
  }

  async previewConfig(params = {}) {
    const profile = this.resolveProfile(params)
    const state = this.store.getState()
    const mappings = state.mappings.filter(m => m.tunnelId === profile.id)
    const enabled = mappings.filter(m => m.enabled !== false)
    const ingress = mergeExtraIngressWithMappings(profile.customIngress, enabled)
    const yaml = renderCloudflaredConfig({
      tunnelId: profile.tunnelId,
      credentialsFile: this.credentialsFileFor(profile),
      protocol: profile.protocol,
      edgeIpVersion: profile.edgeIpVersion,
      logLevel: profile.logLevel,
      ingress,
    })
    return {
      profileId: profile.id,
      mode: profile.mode,
      yaml,
      ingressRules: ingress,
      cnameTarget: `${profile.tunnelId}.cfargotunnel.com`,
      commandPreview: this.buildCommandPreview(profile),
    }
  }

  buildCommandPreview(profile) {
    const metrics = '127.0.0.1:<metricsPort>'
    const logFile = this.logFileFor(profile.id)
    if (profile.mode === 'token') {
      return ['cloudflared', 'tunnel', '--no-autoupdate', '--metrics', metrics, '--loglevel', profile.logLevel || 'info', 'run', '--token-file', '<token-file>']
    }
    return ['cloudflared', 'tunnel', '--config', this.localConfigPath(profile.id), '--no-autoupdate', '--metrics', metrics, '--loglevel', profile.logLevel || 'info', 'run', profile.tunnelId]
  }

  // ---------- Apply: Cloudflare ingress + DNS + local config ----------
  async applyTunnelProfile(profileIdInput, options = {}) {
    const profile = this.resolveProfile(profileIdInput)
    return this.runLifecycle(profile.id, async () => {
      const fresh = this.resolveProfile(profile.id)
      const state = this.store.getFreshOrThrow()
      const profileMappings = state.mappings.filter(m => m.tunnelId === fresh.id)
      // Re-validate to catch any external state edits cleanly.
      for (const m of profileMappings) {
        normalizeAndValidateMapping(m, { existing: state.mappings })
      }
      const enabled = profileMappings.filter(m => m.enabled !== false)
      const customRules = normalizeCustomIngress(fresh.customIngress || [])
      // One unified desired rule list for BOTH local config.yml and remote Dashboard ingress:
      // exact (hostname, path) conflict resolution preserves same-hostname different-path custom rules.
      const localRules = mergeIngressRulesUnified(customRules, enabled)
      const remoteRules = localRules.filter(r => r.hostname)

      const warnings = []
      const dnsResults = []
      const tokenInfo = await this.resolveApiToken()
      const cnameTarget = `${fresh.tunnelId}.cfargotunnel.com`
      let client = null
      let zones = []
      if (tokenInfo.token) {
        try {
          client = await this.getCfClient({ accountId: fresh.accountId })
        } catch (error) {
          warnings.push(`API 客户端初始化失败：${scrubSecrets(error.message)}`)
        }
      }

      // 1. DNS CNAME provisioning for enabled mappings.
      if (client) {
        try {
          zones = await this.getCachedZones(client, fresh.accountId || '')
        } catch (error) {
          warnings.push(`读取 Zone 列表失败：${scrubSecrets(error.message)}（若只有 DNS 权限，部分域名仍可能正常，请查看各域名结果）`)
        }
        for (const m of enabled) {
          try {
            const zone = zones.length
              ? findZoneFromList(zones, m.hostname)
              : await client.findZoneForHostname(m.hostname, fresh.accountId || '')
            if (!zone) {
              dnsResults.push({ mappingId: m.id, hostname: m.hostname, status: 'error', message: `未找到匹配的 Cloudflare Zone（确认域名已在你的 Cloudflare 账户中）`, cnameTarget })
              continue
            }
            const res = await client.ensureDnsCname(zone.id, m.hostname, fresh.tunnelId, {
              overwrite: Boolean(options.overwriteDns),
              proxied: true,
            })
            const item = { mappingId: m.id, hostname: m.hostname, status: res.status, target: res.target }
            if (res.warning) {
              item.warning = res.warning
              warnings.push(`${m.hostname}：${res.warning}`)
            }
            if (res.status === 'conflict') {
              item.conflicts = (res.conflicts || []).map(r => ({ id: r.id, type: r.type, name: r.name, content: r.content }))
              item.message = `DNS 记录已被占用（${item.conflicts.map(c => `${c.type}->${c.content}`).join(', ')}），未覆盖；确认无误后可勾选「覆盖冲突 DNS」重试`
              warnings.push(`${m.hostname}：${item.message}`)
            }
            dnsResults.push(item)
          } catch (error) {
            dnsResults.push({ mappingId: m.id, hostname: m.hostname, status: 'error', message: scrubSecrets(error.message) })
            warnings.push(`${m.hostname} DNS 配置失败：${scrubSecrets(error.message)}`)
          }
        }
      } else {
        // No Cloudflare API Token: fall back to local cloudflared login cert.pem via
        // `cloudflared tunnel route dns` (--overwrite-dns only when explicitly confirmed, so existing DNS is never clobbered).
        const certPath = this.resolveOriginCertPath(fresh)
        const binInfo = this.getBinaryInfo(fresh)
        const canUseCertDns = Boolean(certPath && binInfo.found && fresh.mode === 'local' && (fresh.dnsMethod !== 'off'))
        if (canUseCertDns && enabled.length) {
          const bootstrapCfg = this._writeBootstrapConfig(fresh.id)
          const routeHosts = [...new Set(enabled.map(m => normalizeHostname(m.hostname)).filter(Boolean))]
          const resultByHost = new Map()
          for (const hostname of routeHosts) {
            const args = [
              'tunnel', '--origincert', certPath, '--config', bootstrapCfg, '--no-autoupdate',
              'route', 'dns', ...(options.overwriteDns ? ['--overwrite-dns'] : []), fresh.tunnelId, hostname,
            ]
            try {
              const r = await execFileAsync(binInfo.path, args, { timeoutMs: 30000, allowNonZero: true })
              const text = `${r.stdout || ''}\n${r.stderr || ''}`
              if (r.code === 0) {
                resultByHost.set(hostname, { status: 'created', method: 'cert-pem', target: cnameTarget, message: `已通过本地 cert.pem 配置 CNAME：${hostname} → ${cnameTarget}` })
              } else if (/already exists|conflict|record with that host name|duplicate/i.test(text)) {
                resultByHost.set(hostname, {
                  status: 'conflict',
                  method: 'cert-pem',
                  cnameTarget,
                  message: `DNS 已有记录被占用，未覆盖（cloudflared route dns 默认拒绝覆盖）。如需覆盖请确认后重试，或手动将 ${hostname} 的 CNAME 指向 ${cnameTarget}`,
                })
              } else {
                resultByHost.set(hostname, {
                  status: 'error',
                  method: 'cert-pem',
                  cnameTarget,
                  message: `本地 cert.pem 配 DNS 未成功：${scrubSecrets((r.stderr || r.stdout || '').trim()).slice(0, 260)}。请确认该域名属于 cloudflared login 授权时选择的 Zone；也可手动添加 CNAME：${hostname} → ${cnameTarget}（开启橙色云代理）`,
                })
              }
            } catch (error) {
              resultByHost.set(hostname, { status: 'error', method: 'cert-pem', cnameTarget, message: `cert.pem 路由异常：${scrubSecrets(error.message)}` })
            }
          }
          for (const m of enabled) {
            const h = normalizeHostname(m.hostname)
            const item = resultByHost.get(h) || { status: 'manual', message: `手动添加 CNAME：${m.hostname} → ${cnameTarget}` }
            dnsResults.push({ mappingId: m.id, hostname: m.hostname, ...item })
            if (item.status === 'conflict' || item.status === 'error') warnings.push(`${m.hostname}：${item.message}`)
          }
        } else {
          for (const m of enabled) {
            dnsResults.push({ mappingId: m.id, hostname: m.hostname, status: 'manual', message: `手动添加 CNAME：${m.hostname} → ${cnameTarget}（已开启代理/橙色云）`, cnameTarget })
          }
          if (profileMappings.length) warnings.push('未配置 API Token：已跳过自动 DNS 创建，请按提示手动添加 CNAME（或补充 API Token 后一键同步）')
        }
      }

      // 2. Local config file (local mode) or remote Dashboard ingress (token mode).
      const dir = this.runtimeDirForProfile(fresh.id)
      fs.mkdirSync(dir, { recursive: true })
      let localChanged = false
      let remoteChanged = false
      let remoteSkipped = false

      if (fresh.mode === 'local') {
        const credFile = this.credentialsFileFor(fresh)
        if (!fs.existsSync(credFile)) {
          throw new Error(`隧道凭据文件不存在：${credFile}（请通过 API 新建/接管隧道，或重新导入含凭据的 Tunnel Token）`)
        }
        const yaml = renderCloudflaredConfig({
          tunnelId: fresh.tunnelId,
          credentialsFile: credFile,
          protocol: fresh.protocol,
          edgeIpVersion: fresh.edgeIpVersion,
          logLevel: fresh.logLevel,
          ingress: localRules,
        })
        const cfgPath = this.localConfigPath(fresh.id)
        const previous = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : ''
        localChanged = previous !== yaml

        // Validate with cloudflared before writing final config (write candidate temp file).
        const bin = this.getBinaryInfo(fresh)
        if (bin.found) {
          const candidate = join(dir, `.candidate-${process.pid}.yml`)
          try {
            writeFileAtomicSync(candidate, yaml, 'utf8')
            const check = await this.binary.validateIngressConfig(bin.path, candidate)
            if (!check.ok) throw new Error(`cloudflared ingress validate 校验未通过：${check.output.slice(-600)}`)
          } finally {
            try { fs.rmSync(candidate, { force: true }) } catch {}
          }
        }
        if (localChanged) {
          if (previous) {
            const bakDir = join(dir, 'backups')
            fs.mkdirSync(bakDir, { recursive: true })
            writeFileAtomicSync(join(bakDir, `config-${Date.now()}.yml`), previous, 'utf8')
          }
          writeFileAtomicSync(cfgPath, yaml, 'utf8')
          this.pruneBackups(dir)
        }
      } else {
        // token mode: push remote Dashboard config only when user manages mappings/custom rules
        const hasManagedContent = profileMappings.length > 0 || customRules.length > 0 || (fresh.appliedHostnames || []).length > 0
        if (!hasManagedContent) {
          remoteSkipped = true
        } else if (!client) {
          warnings.push('纯 Tunnel Token 模式且未配置 API Token：无法自动修改 Dashboard 远端 ingress。隧道将沿用现有远端配置运行；请补充 API Token 或到 Dashboard 手动添加 Public Hostname。')
        } else {
          const replaceHostnames = [...new Set([
            ...(fresh.appliedHostnames || []),
            ...profileMappings.map(m => normalizeHostname(m.hostname)),
            ...customRules.map(r => normalizeHostname(r.hostname)).filter(Boolean),
          ])]
          const remote = await client.getTunnelConfig(fresh.accountId, fresh.tunnelId)
          const merged = mergeRemoteIngress(remote.config, { replaceHostnames, rules: remoteRules })
          if (canonicalJson(merged) !== canonicalJson(remote.config)) {
            // Only commit appliedHostnames + remoteChanged AFTER a confirmed successful PUT.
            // On failure throw out (appliedHostnames ledger stays at last confirmed state so retry can still remove stale hostnames).
            try {
              await client.putTunnelConfig(fresh.accountId, fresh.tunnelId, merged)
            } catch (putErr) {
              throw new Error(`远端 ingress 同步失败（未写入账本、不触发重启，可直接重试）：${scrubSecrets(putErr?.message || putErr)}`)
            }
            remoteChanged = true
          }
        }
      }

      const currentManagedHosts = [...new Set(remoteRules.filter(r => r.hostname).map(r => normalizeHostname(r.hostname)))]
      const summary = { localChanged, remoteChanged, remoteSkipped, dnsResults, warnings, appliedAt: nowIso() }
      await this.store.mutate(draft => {
        const p = draft.tunnels.find(t => t.id === fresh.id)
        if (p) {
          p.appliedHostnames = currentManagedHosts
          p.lastAppliedAt = summary.appliedAt
          p.lastApplySummary = {
            localChanged,
            remoteChanged,
            dnsStatuses: dnsResults.map(d => ({ hostname: d.hostname, status: d.status })),
            warningCount: warnings.length,
          }
          p.updatedAt = nowIso()
        }
        return true
      })

      // 3. Restart running tunnel when its config changed; start if requested.
      const refreshed = this.resolveProfile(fresh.id)
      const marker = this.markerFor(refreshed)
      const proc = await this.supervisor.getRunningProcess(refreshed.id, { kind: 'tunnels', marker })
      let restarted = false
      let started = false
      if (proc.alive && (localChanged || remoteChanged)) {
        await this._stopTunnelInner({ id: refreshed.id, keepDesired: true })
        await this._startTunnelInner({ id: refreshed.id })
        restarted = true
      } else if (!proc.alive && options.startIfStopped) {
        await this._startTunnelInner({ id: refreshed.id })
        started = true
      }

      return {
        profileId: refreshed.id,
        mode: refreshed.mode,
        localChanged,
        remoteChanged,
        remoteSkipped,
        cnameTarget,
        dnsResults,
        warnings,
        restarted,
        started,
        summary,
      }
    })
  }

  pruneBackups(dir) {
    try {
      const bakDir = join(dir, 'backups')
      const files = fs.readdirSync(bakDir).filter(f => f.endsWith('.yml')).sort()
      while (files.length > 5) {
        const f = files.shift()
        fs.rmSync(join(bakDir, f), { force: true })
      }
    } catch {}
  }

  // ---------- Runtime start / stop / restart ----------
  getBinaryInfo(profile) {
    const settings = this.store.getSettings()
    return this.binary.find([profile?.cloudflaredPath, settings.cloudflaredPath].filter(Boolean))
  }

  async startTunnel(params = {}) {
    const p = typeof params === 'string' ? { id: params } : params
    const profile = this.resolveProfile(p)
    return this.runLifecycle(profile.id, () => this._startTunnelInner(p))
  }

  async _startTunnelInner(p = {}) {
    const fresh = this.resolveProfile({ id: p.id || p.profileId || p.tunnelId })
    if (fresh.deleting) throw new Error(`隧道「${fresh.name}」正在删除中，已拒绝启动`)

    // Watchdog restarts must re-read the LATEST persisted intent inside the lifecycle lock.
    if (p.fromWatchdog) {
      const latest = this.store.getFreshOrThrow().tunnels.find(t => t.id === fresh.id)
      if (!latest || latest.deleting || !latest.desiredRunning) {
        return { skipped: true, reason: 'desired-stopped' }
      }
      const candAt = Number(p.candidateAtMs || 0)
      if (candAt && latest.stopRequestedAtMs && Number(latest.stopRequestedAtMs) >= candAt) {
        return { skipped: true, reason: 'stopped-after-candidate' }
      }
    }

    const bin = this.getBinaryInfo(fresh)
    if (!bin.found) throw new Error('未找到可用的 cloudflared 程序。请点击「安装 cloudflared」一键下载，或在设置中填写已有 cloudflared 路径。')

    const dir = this.runtimeDirForProfile(fresh.id)
    fs.mkdirSync(dir, { recursive: true })
    const logFile = this.logFileFor(fresh.id)
    void logFile
    const settings = this.store.getSettings()
    const state = this.store.getFreshOrThrow()
    const enabled = state.mappings.filter(m => m.tunnelId === fresh.id && m.enabled !== false)
    const localRules = mergeIngressRulesUnified(fresh.customIngress || [], enabled)

    let marker = ''
    let configHash = ''
    const env = {}

    if (fresh.mode === 'local') {
      const credFile = this.credentialsFileFor(fresh)
      if (!fs.existsSync(credFile)) {
        const savedToken = await this.secrets.get(`tunnel-token:${fresh.id}`)
        if (savedToken) {
          const decoded = decodeTunnelToken(savedToken)
          await this.writeCredentialsFile(fresh.id, {
            accountId: decoded.accountId,
            tunnelId: decoded.tunnelId,
            tunnelName: fresh.cloudflareName || fresh.name,
            secretB64: decoded.secret,
          })
        } else {
          throw new Error(`缺少隧道凭据文件（${credFile}）。请使用「新建/接管隧道」自动写入凭据，或导入 Tunnel Token。`)
        }
      }
      await secureFilePermissions(credFile)
      const yaml = renderCloudflaredConfig({
        tunnelId: fresh.tunnelId,
        credentialsFile: credFile,
        protocol: fresh.protocol,
        edgeIpVersion: fresh.edgeIpVersion,
        logLevel: fresh.logLevel,
        ingress: localRules,
      })
      const cfgPath = this.localConfigPath(fresh.id)
      const prev = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : ''
      if (prev !== yaml) writeFileAtomicSync(cfgPath, yaml, 'utf8')
      const check = await this.binary.validateIngressConfig(bin.path, cfgPath)
      if (!check.ok) throw new Error(`本地 config.yml 校验未通过：${check.output.slice(-500)}`)
      marker = cfgPath
      configHash = sha256Hex(yaml)
      if (fresh.protocol === 'http2' || fresh.protocol === 'quic') env.TUNNEL_TRANSPORT_PROTOCOL = fresh.protocol
    } else {
      const token = await this.secrets.get(`tunnel-token:${fresh.id}`)
      if (!token) throw new Error('未找到该隧道的 Tunnel Token（密钥加密存储在本机用户目录中）。请重新导入 Tunnel Token。')
      const tokenPath = this.tokenFilePath(fresh.id)
      const prevToken = fs.existsSync(tokenPath) ? fs.readFileSync(tokenPath, 'utf8').trim() : ''
      if (prevToken !== token.trim()) writeFileAtomicSync(tokenPath, `${token.trim()}\n`, 'utf8')
      await secureFilePermissions(tokenPath)
      marker = tokenPath
      configHash = sha256Hex(`${token.trim()}|${fresh.protocol}|${fresh.edgeIpVersion}`)
      if (fresh.protocol === 'http2' || fresh.protocol === 'quic') env.TUNNEL_TRANSPORT_PROTOCOL = fresh.protocol
    }
    if (fresh.edgeIpVersion === '4' || fresh.edgeIpVersion === '6') env.TUNNEL_EDGE_IP_VERSION = fresh.edgeIpVersion

    // Spawn configuration is ready. Commit desiredRunning=true inside lifecycle lock (serialized with stop).
    await this.store.mutate(draft => {
      const t = draft.tunnels.find(x => x.id === fresh.id)
      if (!t || t.deleting) throw new Error('隧道已被删除，取消启动')
      t.desiredRunning = true
      t.updatedAt = nowIso()
      return true
    })

    this.supervisor.resetAutoRestartState(fresh.id)
    const result = await this.supervisor.start({
      key: fresh.id,
      kind: 'tunnels',
      binaryPath: bin.path,
      argsBeforeEnv: metricsPort => fresh.mode === 'token'
        ? ['tunnel', '--no-autoupdate', '--metrics', `127.0.0.1:${metricsPort}`, '--loglevel', fresh.logLevel || 'info', 'run', '--token-file', this.tokenFilePath(fresh.id)]
        : ['tunnel', '--config', this.localConfigPath(fresh.id), '--no-autoupdate', '--metrics', `127.0.0.1:${metricsPort}`, '--loglevel', fresh.logLevel || 'info', 'run', fresh.tunnelId],
      env,
      marker,
      configHash,
      preferredMetricsPort: fresh.metricsPort || 0,
      timeoutMs: Number(p.timeoutMs) || 25000,
    }, {
      onMetricsPort: port => {
        void this.store.mutate(draft => {
          const t = draft.tunnels.find(x => x.id === fresh.id)
          if (t && t.metricsPort !== port) t.metricsPort = port
          return true
        }).catch(() => {})
      },
    })
    return { ...result, status: await this.supervisor.getProfileStatus(this.resolveProfile(fresh.id), { detail: true }) }
  }

  async stopTunnel(params = {}) {
    const p = typeof params === 'string' ? { id: params } : params
    const profile = this.resolveProfile(p)
    return this.runLifecycle(profile.id, () => this._stopTunnelInner(p))
  }

  async _stopTunnelInner(p = {}) {
    const fresh = this.resolveProfile({ id: p.id || p.profileId || p.tunnelId })
    if (p.keepDesired !== true) {
      await this.store.mutate(draft => {
        const t = draft.tunnels.find(x => x.id === fresh.id)
        if (t) { t.desiredRunning = false; t.stopRequestedAtMs = Date.now(); t.updatedAt = nowIso() }
        return true
      })
    }
    const res = await this.supervisor.stop(fresh.id, { kind: 'tunnels', marker: this.markerFor(fresh), forceAfterMs: p.forceAfterMs || 4500 })
    return { ...res, profileId: fresh.id }
  }

  async restartTunnel(params = {}) {
    const profile = this.resolveProfile(params)
    return this.runLifecycle(profile.id, async () => {
      await this._stopTunnelInner({ id: profile.id, forceAfterMs: params.forceAfterMs })
      return this._startTunnelInner({ id: profile.id, timeoutMs: params.timeoutMs })
    })
  }

  async startAll() {
    const tunnels = this.store.getState().tunnels
    const results = []
    for (const t of tunnels) {
      try { results.push({ id: t.id, ok: true, result: await this.startTunnel({ id: t.id }) }) }
      catch (error) { results.push({ id: t.id, ok: false, error: scrubSecrets(error.message) }) }
    }
    return { results }
  }

  async stopAll() {
    const state = this.store.getState()
    const results = []
    for (const t of state.tunnels) {
      try { results.push({ id: t.id, ok: true, result: await this.stopTunnel({ id: t.id }) }) }
      catch (error) { results.push({ id: t.id, ok: false, error: scrubSecrets(error.message) }) }
    }
    for (const q of state.quickTunnels || []) {
      try { results.push({ id: q.id, quick: true, ok: true, result: await this.stopQuickTunnel({ id: q.id }) }) }
      catch (error) { results.push({ id: q.id, quick: true, ok: false, error: scrubSecrets(error.message) }) }
    }
    return { results }
  }

  // ---------- Quick tunnels (*.trycloudflare.com, zero login) ----------
  async startQuickTunnel(params = {}) {
    const settings = this.store.getSettings()
    const scheme = String(params.scheme || 'http').toLowerCase() === 'https' ? 'https' : 'http'
    const targetHost = normalizeTargetHost(params.targetHost || '127.0.0.1')
    const targetPort = Number(params.targetPort || params.port)
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) throw new ValidationError('本地端口必须是 1–65535 的整数')
    const bin = this.getBinaryInfo(null)
    if (!bin.found) throw new Error('未找到 cloudflared，请先点击「安装 cloudflared」')

    let quickId = String(params.id || params.quickId || '').trim()
    if (quickId) {
      const found = this.store.getState().quickTunnels.find(q => q.id === quickId)
      if (!found) throw new Error('临时快速隧道记录不存在')
      // Keep stored target in sync with spawned arguments so status/stop markers always match.
      await this.store.mutate(draft => {
        const q = draft.quickTunnels.find(x => x.id === quickId)
        if (q) {
          q.targetHost = targetHost
          q.targetPort = targetPort
          q.scheme = scheme
          if (params.protocol) q.protocol = validateProtocol(params.protocol, q.protocol || 'http2')
        }
        return true
      })
    } else {
      quickId = makeId('qt')
      await this.store.mutate(draft => {
        draft.quickTunnels.push({
          id: quickId,
          name: String(params.name || `端口 ${targetPort}`).slice(0, 60),
          targetHost,
          targetPort,
          scheme,
          protocol: validateProtocol(params.protocol, settings.protocol || 'http2'),
          metricsPort: 0,
          createdAt: nowIso(),
        })
        return true
      })
    }

    const key = `quick-${quickId}`
    const dir = this.supervisor.runtimeDirFor(key, 'quick')
    fs.mkdirSync(dir, { recursive: true })
    const logFile = join(dir, 'cloudflared.log')
    const quickRec = this.store.getState().quickTunnels.find(q => q.id === quickId)
    const serviceUrl = buildQuickServiceUrl(quickRec)
    const protocol = quickRec.protocol || 'http2'
    const env = {}
    if (protocol === 'http2' || protocol === 'quic') env.TUNNEL_TRANSPORT_PROTOCOL = protocol

    const localTargetListening = await isPortListening(targetHost, targetPort, 700)
    const result = await this.supervisor.start({
      key,
      kind: 'quick',
      binaryPath: bin.path,
      argsBeforeEnv: metricsPort => ['tunnel', '--no-autoupdate', '--metrics', `127.0.0.1:${metricsPort}`, '--loglevel', 'info', '--url', serviceUrl],
      env,
      marker: serviceUrl,
      configHash: sha256Hex(serviceUrl),
      preferredMetricsPort: quickRec.metricsPort || 0,
      timeoutMs: Number(params.timeoutMs) || 30000,
    }, {
      onMetricsPort: port => {
        void this.store.mutate(draft => {
          const q = draft.quickTunnels.find(x => x.id === quickId)
          if (q && q.metricsPort !== port) q.metricsPort = port
          return true
        }).catch(() => {})
      },
    })
    const status = await this.supervisor.getQuickStatus(quickRec, { detail: true })
    return { ...result, localTargetListening, warning: localTargetListening ? '' : `本机 ${targetHost}:${targetPort} 当前未监听端口，公网访问前请先启动该本地服务`, status }
  }

  async stopQuickTunnel(params = {}) {
    const id = String(params.id || params.quickId || '').trim()
    const quick = this.store.getState().quickTunnels.find(q => q.id === id)
    if (!quick) throw new Error('临时快速隧道不存在')
    const serviceUrl = buildQuickServiceUrl(quick)
    return this.supervisor.stop(`quick-${quick.id}`, { kind: 'quick', marker: serviceUrl, forceAfterMs: params.forceAfterMs || 4500 })
  }

  async deleteQuickTunnel(params = {}) {
    await this.stopQuickTunnel(params)
    const id = String(params.id || params.quickId || '').trim()
    await this.store.mutate(draft => {
      draft.quickTunnels = draft.quickTunnels.filter(q => q.id !== id)
      return true
    })
    return { deleted: true, id }
  }

  // ---------- Observability & diagnostics ----------
  async probeTargetCached(host, port) {
    const key = `${host}:${port}`
    const cached = this.targetProbeCache.get(key)
    if (cached && Date.now() - cached.at < 8000) return cached.value
    const value = await isPortListening(host, port, 700)
    this.targetProbeCache.set(key, { at: Date.now(), value })
    return value
  }

  async getSnapshot({ detail = false } = {}) {
    const state = this.store.getState()
    const settings = state.settings
    const bin = this.getBinaryInfo(null)
    const auth = await this.getAuthSummary()

    const profiles = await Promise.all(state.tunnels.map(async p => ({
      ...this.publicProfile(p),
      runtime: await this.supervisor.getProfileStatus(p, { detail }),
    })))

    const profilesById = new Map(state.tunnels.map(t => [t.id, t]))
    const mappings = await Promise.all(state.mappings.map(async m => {
      const decorated = this.decorateMapping(m, profilesById.get(m.tunnelId))
      decorated.targetListening = await this.probeTargetCached(m.targetHost, m.targetPort)
      return decorated
    }))

    const quickTunnels = await Promise.all(state.quickTunnels.map(async q => ({
      ...deepClone(q),
      runtime: await this.supervisor.getQuickStatus(q, { detail }),
    })))

    const activeJobs = [...this.jobs.values()]
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
      .slice(0, 12)
      .map(j => ({ id: j.id, type: j.type, label: j.label, step: j.step, percent: j.percent, message: j.message, done: j.done, error: j.error, startedAt: j.startedAt, finishedAt: j.finishedAt || '' }))

    return {
      version: APP_VERSION,
      surface: this.surface,
      dataDir: this.dataDir,
      settings: deepClone(settings),
      binary: bin,
      auth,
      profiles,
      mappings,
      quickTunnels,
      jobs: activeJobs,
      hostCapabilities: { ...this.hostCapabilities },
      serverTime: nowIso(),
    }
  }

  async discoverPorts() {
    const state = this.store.getState()
    const exclude = state.tunnels.map(t => t.metricsPort).filter(Boolean)
    return { ports: await sysDiscoverPorts({ excludePorts: exclude }) }
  }

  async checkTarget(params = {}) {
    const host = normalizeTargetHost(params.host || params.targetHost || '127.0.0.1')
    const port = Number(params.port || params.targetPort)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ValidationError('端口必须是 1–65535')
    const listening = await isPortListening(host, port, Number(params.timeoutMs) || 1000)
    return { host, port, listening }
  }

  async testPublicUrl(params = {}, context = {}) {
    let url = String(params.url || '').trim()
    const hostname = normalizeHostname(params.hostname || '')
    if (!url && hostname) {
      const state = this.store.getState()
      const m = state.mappings.find(x => normalizeHostname(x.hostname) === hostname)
      if (m && !['http', 'https'].includes(m.scheme)) {
        return {
          url: publicUrlForMapping(m),
          protocolMode: m.scheme,
          hint: `${m.scheme.toUpperCase()} 不是浏览器直接打开的 HTTP 服务。客户端可使用：cloudflared access tcp --url ${publicUrlForMapping(m)} --listener localhost:<本地端口>（SSH/RDP 可用 cloudflared access 对应子命令），或将本机加入 Cloudflare WARP。`,
        }
      }
      url = `https://${hostname}/`
    }
    if (!/^https?:\/\/[^\s/]+/i.test(url)) throw new ValidationError('仅支持测试 http:// 或 https:// 公网地址')
    if (context.restrictPublicProbeToManaged) {
      const targetHost = normalizeHostname(new URL(url).hostname)
      const managed = this.store.getState().mappings.some(m => normalizeHostname(m.hostname) === targetHost)
      if (!managed) throw new Error('安全限制：Agent 工具只能测试已在映射列表中的域名')
    }
    const started = Date.now()
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(Number(params.timeoutMs) || 10000),
        headers: { 'User-Agent': 'cf-tunnel-studio-probe/1.0' },
      })
      // Drain small body without downloading huge pages.
      try { await res.body?.cancel?.() } catch {}
      const latencyMs = Date.now() - started
      const status = res.status
      let hint = ''
      if (status >= 200 && status < 400) hint = '公网域名可达，Cloudflare 隧道到源站链路工作正常'
      else if (status === 401 || status === 403) hint = '返回 401/403：可能受到 Cloudflare Access 策略或源站自身鉴权保护（属正常现象，需在浏览器按策略登录）'
      else if (status === 530 || status === 503) hint = '返回 530/503：通常表示 Tunnel 未连接边缘或本地源站未监听对应端口，请检查隧道进程与本地端口'
      else if (status === 404) hint = '返回 404：Cloudflare 边缘已响应。若符合兜底规则预期则隧道在线；若期望源站响应请检查 hostname/path 是否命中 ingress'
      else hint = `源站或边缘返回 HTTP ${status}，请结合源站状态判断`
      return {
        url,
        status,
        latencyMs,
        cfRay: res.headers.get('cf-ray') || '',
        server: res.headers.get('server') || '',
        hint,
        ok: status >= 200 && status < 400,
      }
    } catch (error) {
      return { url, status: 0, latencyMs: Date.now() - started, ok: false, hint: `请求失败：${scrubSecrets(error.message)}（请检查本机网络/DNS 或隧道是否已连接）` }
    }
  }

  async getLogs(params = {}) {
    if (params.quickId || params.kind === 'quick') {
      const id = String(params.quickId || params.id || '').trim()
      const quick = this.store.getState().quickTunnels.find(q => q.id === id)
      if (!quick) throw new Error('临时快速隧道不存在')
      const key = `quick-${quick.id}`
      const logFile = this.supervisor.getLogFile(key, 'quick')
      return { lines: this.supervisor.getLastLines(key, logFile, Math.min(300, Number(params.lines) || 80)) }
    }
    const profile = this.resolveProfile(params.profileId || params.id)
    const lines = this.supervisor.getLastLines(profile.id, this.logFileFor(profile.id), Math.min(300, Number(params.lines) || 80))
    return { profileId: profile.id, lines }
  }

  // ---------- Background jobs & cloudflared install ----------
  startJob(type, label, worker) {
    const job = { id: makeId('job'), type, label, step: '', percent: 0, message: '准备中…', done: false, error: '', result: null, startedAt: nowIso(), finishedAt: '', loginUrl: '' }
    this.jobs.set(job.id, job)
    // Prune old completed jobs
    const completed = [...this.jobs.values()].filter(j => j.done).sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
    for (const old of completed.slice(20)) this.jobs.delete(old.id)

    Promise.resolve()
      .then(() => worker(progress => {
        if (progress?.percent !== undefined) job.percent = Math.max(0, Math.min(100, Number(progress.percent) || 0))
        if (progress?.step !== undefined) job.step = String(progress.step)
        if (progress?.message !== undefined) job.message = String(progress.message).slice(0, 300)
        if (progress?.loginUrl !== undefined) job.loginUrl = String(progress.loginUrl)
      }, job))
      .then(result => {
        if (job._userCancelled) return
        job.done = true
        job.percent = 100
        job.finishedAt = nowIso()
        job.result = result && typeof result === 'object'
          ? Object.fromEntries(Object.entries({
              found: result.found, version: result.version, path: result.path, certPath: result.certPath, loginUrl: result.loginUrl,
              filePath: result.filePath, sizeBytes: result.sizeBytes, sha256Verified: result.sha256Verified, extractedDir: result.extractedDir,
              assetName: result.assetName, releaseUrl: result.releaseUrl, sha256: result.sha256, checksumWarning: result.checksumWarning,
            }).filter(([, v]) => v !== undefined))
          : result ?? true
        job.message = result?.message ? String(result.message).slice(0, 400) : (result?.version ? `cloudflared ${result.version} 已就绪` : '完成')
      })
      .catch(error => {
        if (job._userCancelled) return
        job.done = true
        job.error = scrubSecrets(error?.message || String(error))
        job.message = job.error
        job.finishedAt = nowIso()
      })
    return { jobId: job.id, job: { ...job } }
  }

  async installBinary(params = {}) {
    const settings = this.store.getSettings()
    return this.startJob('install-cloudflared', '安装 cloudflared', progress => this.binary.install({
      mirror: params.mirror !== undefined ? String(params.mirror || '') : settings.downloadMirror,
      force: Boolean(params.force),
      onProgress: progress,
    }))
  }

  getJob(params = {}) {
    const id = String(params.jobId || params.id || '').trim()
    if (!id) throw new ValidationError('缺少 jobId')
    const job = this.jobs.get(id)
    if (!job) return { found: false, job: null }
    return { found: true, job: { id: job.id, type: job.type, label: job.label, step: job.step, percent: job.percent, message: job.message, done: job.done, error: job.error, result: job.result, loginUrl: job.loginUrl || '', startedAt: job.startedAt, finishedAt: job.finishedAt } }
  }

  // ---------- GitHub update check & package download (with SHA-256 verification) ----------
  _updatesRootDir() {
    return join(this.dataDir, 'updates')
  }

  async checkUpdate(params = {}) {
    const repo = normalizeRepo(params.repo || process.env.CFT_UPDATE_REPO || DEFAULT_UPDATE_REPO)
    const apiBase = String(params.apiBase || process.env.CFT_GITHUB_API_BASE || 'https://api.github.com').trim()
    const cacheKey = `${repo}|${apiBase}`
    const cached = this._updateCheckCache.get(cacheKey)
    if (!params.force && cached && Date.now() - cached.at < 5 * 60_000) {
      return { ...cached.data, cached: true }
    }
    const rel = await fetchGitHubLatestRelease({
      repo,
      apiBase,
      currentVersion: APP_VERSION,
      fetchImpl: this.fetchImpl,
    })
    const recommendedAssetName = rel.recommendedAssetName && (rel.assets || []).some(a => a.name === rel.recommendedAssetName && (this.surface !== 'dsh' || a.kind === 'plugin-tgz'))
      ? rel.recommendedAssetName
      : (this.surface === 'dsh'
        ? (rel.assets.find(a => a.kind === 'plugin-tgz') || rel.assets.find(a => a.kind !== 'checksums') || {}).name || ''
        : rel.recommendedAssetName)
    const data = {
      ...rel,
      recommendedAssetName,
      surface: this.surface,
      updatesRootDir: this._updatesRootDir(),
      message: rel.updateAvailable
        ? `发现新版本 v${rel.latestVersion}（当前 v${rel.currentVersion}）`
        : `当前版本 v${rel.currentVersion} 已是最新（GitHub 最新 v${rel.latestVersion}）`,
    }
    this._updateCheckCache.set(cacheKey, { at: Date.now(), data })
    return data
  }

  downloadUpdate(params = {}) {
    const extractParam = params.extract
    const repo = normalizeRepo(params.repo || process.env.CFT_UPDATE_REPO || DEFAULT_UPDATE_REPO)
    const assetName = String(params.assetName || '').trim()
    return this.startJob('download-update', '下载 GitHub 更新包', async (progress) => {
      const release = await this.checkUpdate({ repo, apiBase: params.apiBase, force: params.force === true })
      progress({ percent: 2, step: 'manifest', message: `已获取 GitHub 版本清单：${release.tagName}` })
      const meta = await downloadReleaseAsset({
        release,
        assetName,
        fetchImpl: this.fetchImpl,
        updatesRoot: this._updatesRootDir(),
        surface: this.surface,
        extract: params.verifyOnly ? false : extractParam,
        verifyOnly: Boolean(params.verifyOnly),
        onProgress: progress,
      })
      return {
        ...meta,
        version: meta.version,
        path: meta.filePath,
        message: meta.sha256Verified
          ? (params.verifyOnly ? `已重新校验 ${meta.assetName}：SHA-256 通过` : `已下载 ${meta.assetName} 并通过 SHA-256 校验${meta.extractedDir ? '（已解压到隔离目录）' : ''}`)
          : `已下载 ${meta.assetName}（SHA-256 尚未确认：${meta.checksumWarning || '未匹配到清单'}，可点击重新校验）`,
      }
    })
  }

  listUpdateDownloads() {
    const rootDir = this._updatesRootDir()
    const out = []
    try {
      if (!fs.existsSync(rootDir)) return []
      for (const sub of fs.readdirSync(rootDir)) {
        const subDir = join(rootDir, sub)
        try { if (!fs.statSync(subDir).isDirectory()) continue } catch { continue }
        for (const f of fs.readdirSync(subDir)) {
          if (!f.endsWith('.meta.json')) continue
          const meta = readJsonFileSync(join(subDir, f), null)
          if (!meta || !meta.filePath) continue
          out.push({
            assetName: meta.assetName || '',
            version: meta.version || '',
            filePath: meta.filePath,
            sizeBytes: Number(meta.sizeBytes || 0),
            sha256Verified: Boolean(meta.sha256Verified),
            extractedDir: meta.extractedDir || '',
            exists: fs.existsSync(meta.filePath),
            downloadedAt: meta.downloadedAt || '',
            releaseUrl: meta.releaseUrl || '',
          })
        }
      }
    } catch {}
    return out.sort((a, b) => String(b.downloadedAt).localeCompare(String(a.downloadedAt))).slice(0, 20)
  }

  async openUpdateFolder(params = {}) {
    const rootDir = resolve(this._updatesRootDir())
    const target = resolve(String(params.dir || params.filePath || '').trim() || rootDir)
    const rel = target === rootDir ? '' : target.slice(rootDir.length + 1)
    if (target !== rootDir && (!rel || rel.startsWith('..') || path.isAbsolute(rel))) {
      throw new Error('只能打开本软件更新下载目录内的文件夹')
    }
    if (!fs.existsSync(target)) throw new Error(`路径不存在：${target}`)
    const isWin = process.platform === 'win32'
    const cmd = isWin ? 'explorer.exe' : (process.platform === 'darwin' ? 'open' : 'xdg-open')
    await new Promise(resolve => {
      try {
        execFile(cmd, [target], { windowsHide: true, timeout: 10000 }, () => resolve())
      } catch { resolve() }
    })
    return { opened: true, dir: target }
  }

  // ---------- Autostart ----------
  async getAutostart() {
    const startupFilePath = this.autostartStartupPath || undefined
    return getAutostartStatus({ appId: this.autostartAppId, startupFilePath })
  }

  async setAutostart(params = {}) {
    const enabled = Boolean(params.enabled)
    const options = {
      appId: this.autostartAppId,
      startupFilePath: this.autostartStartupPath || undefined,
      dataDir: this.dataDir,
      ...this.autostartLaunch,
    }
    if (params.exePath) options.exePath = String(params.exePath)
    if (params.nodePath) options.nodePath = String(params.nodePath)
    if (params.serverScript) options.serverScript = String(params.serverScript)
    return sysSetAutostart(enabled, options)
  }

  // ---------- Export / Import / Diagnostics ----------
  async exportConfig() {
    const state = this.store.getState()
    const clean = {
      app: 'cf-tunnel-studio',
      version: APP_VERSION,
      exportedAt: nowIso(),
      settings: {
        accountId: state.settings.accountId,
        protocol: state.settings.protocol,
        autoRestart: state.settings.autoRestart,
      },
      tunnels: state.tunnels.map(t => ({
        name: t.name,
        mode: t.mode,
        accountId: t.accountId,
        tunnelId: t.tunnelId,
        cloudflareName: t.cloudflareName || '',
        protocol: t.protocol,
        logLevel: t.logLevel,
        edgeIpVersion: t.edgeIpVersion,
        autoStart: t.autoStart,
        autoRestart: t.autoRestart,
        customIngress: deepClone(t.customIngress || []),
      })),
      mappings: state.mappings.map(m => ({
        profileTunnelId: m.tunnelId,
        tunnelCloudflareId: state.tunnels.find(t => t.id === m.tunnelId)?.tunnelId || '',
        hostname: m.hostname,
        path: m.path || '',
        targetHost: m.targetHost,
        targetPort: m.targetPort,
        scheme: m.scheme,
        enabled: m.enabled,
        label: m.label || '',
        noTLSVerify: m.noTLSVerify,
        httpHostHeader: m.httpHostHeader || '',
        originServerName: m.originServerName || '',
        connectTimeout: m.connectTimeout || 0,
      })),
      quickTunnels: state.quickTunnels.map(q => ({ name: q.name, targetHost: q.targetHost, targetPort: q.targetPort, scheme: q.scheme, protocol: q.protocol })),
      note: '备份不包含 API Token、Tunnel Token 与 TunnelSecret 等密钥；导入后如需新隧道请补充相应凭据。',
    }
    return { config: clean }
  }

  async importConfig(params = {}) {
    const incoming = params.config && typeof params.config === 'object' ? params.config : params
    if (!incoming || !Array.isArray(incoming.tunnels)) throw new ValidationError('备份文件格式不正确（缺少 tunnels 数组）')
    let importedTunnels = 0, importedMappings = 0, skippedTunnels = 0, skippedMappings = 0
    const warnings = []
    const idMap = new Map() // oldTunnelProfileId or cfTunnelId -> local profileId
    const stateNow = this.store.getState()

    for (const t of incoming.tunnels) {
      if (!t?.tunnelId) { skippedTunnels++; continue }
      const existing = this.store.getState().tunnels.find(x => x.tunnelId === t.tunnelId)
      if (existing) {
        idMap.set(t.tunnelId, existing.id)
        skippedTunnels++
        continue
      }
      const profileId = makeId('tun')
      const mode = t.mode === 'token' ? 'token' : 'local'
      const credFile = mode === 'local' ? join(this.runtimeDirForProfile(profileId), 'credentials.json') : ''
      const profile = {
        id: profileId,
        name: String(t.name || t.tunnelId.slice(0, 8)).slice(0, 80),
        mode,
        configSrc: mode === 'local' ? 'local' : 'cloudflare',
        accountId: t.accountId || '',
        tunnelId: String(t.tunnelId),
        cloudflareName: t.cloudflareName || '',
        credentialsFile: credFile,
        protocol: validateProtocol(t.protocol, 'http2'),
        logLevel: validateLogLevel(t.logLevel, 'info'),
        edgeIpVersion: validateEdgeIpVersion(t.edgeIpVersion, 'auto'),
        metricsPort: 0,
        autoStart: Boolean(t.autoStart),
        autoRestart: t.autoRestart !== false,
        cloudflaredPath: '',
        customIngress: normalizeCustomIngress(t.customIngress || []),
        appliedHostnames: [],
        desiredRunning: false,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      }
      await this.store.mutate(draft => { draft.tunnels.push(profile); return true })
      idMap.set(t.tunnelId, profileId)
      importedTunnels++
      if (mode === 'local') warnings.push(`隧道「${profile.name}」为本地凭据模式，备份不含密钥，请重新导入 Tunnel Token 或写入凭据文件后才能启动`)
    }

    for (const m of Array.isArray(incoming.mappings) ? incoming.mappings : []) {
      const localTunnelId = idMap.get(m.tunnelCloudflareId) || this.store.getState().tunnels.find(t => t.tunnelId === m.tunnelCloudflareId)?.id
      if (!localTunnelId) { skippedMappings++; continue }
      try {
        await this.upsertMapping({ ...m, tunnelId: localTunnelId, id: undefined }, { apply: false })
        importedMappings++
      } catch {
        skippedMappings++
      }
    }
    void stateNow
    return { importedTunnels, importedMappings, skippedTunnels, skippedMappings, warnings }
  }

  async exportDiagnostics() {
    const snap = await this.getSnapshot({ detail: true })
    return {
      exportedAt: nowIso(),
      version: APP_VERSION,
      surface: this.surface,
      platform: `${process.platform} ${process.arch}`,
      nodeVersion: process.version,
      dataDir: snap.dataDir,
      settings: {
        protocol: snap.settings.protocol,
        autoRestart: snap.settings.autoRestart,
        apiBase: snap.settings.apiBase,
        accountId: snap.settings.accountId,
      },
      binary: { found: snap.binary.found, version: snap.binary.version, path: snap.binary.path },
      auth: snap.auth,
      profiles: snap.profiles.map(p => ({
        id: p.id,
        name: p.name,
        mode: p.mode,
        protocol: p.protocol,
        tunnelId: p.tunnelId,
        runtime: p.runtime,
        lastApplySummary: p.lastApplySummary || null,
      })),
      mappings: snap.mappings.map(m => ({ hostname: m.hostname, service: m.service, enabled: m.enabled, targetListening: m.targetListening })),
      scrubbed: true,
    }
  }
}

function findZoneFromList(zones, hostname) {
  const host = normalizeHostname(hostname)
  let best = null
  for (const z of zones || []) {
    const zn = normalizeHostname(z.name || '')
    if (!zn) continue
    if (host === zn || host.endsWith(`.${zn}`)) {
      if (!best || zn.length > best.name.length) best = z
    }
  }
  return best
}

export { pathToFileURL, autostartFilePath, isValidHostname }
