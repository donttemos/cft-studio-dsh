import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { platform } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  nowIso,
  readJsonFileSync,
  readTailLinesSync,
  scrubSecrets,
  withFileLock,
  writeJsonAtomicSync,
} from './utils.js'
import { findFreePort, inspectPid, isPidAlive, terminatePidTree } from './system.js'

const SAFE_KEY = /^[a-zA-Z0-9_-]{1,80}$/
const IS_WIN_PROCESS_CHECK = platform() === 'win32'

function normComparePath(p) {
  const r = resolve(String(p || ''))
  return platform() === 'win32' ? r.replace(/\//g, '\\').toLowerCase() : r
}

export function buildQuickServiceUrl({ scheme = 'http', targetHost = '127.0.0.1', targetPort }) {
  const host = String(targetHost).includes(':') ? `[${String(targetHost).replace(/^\[|\]$/g, '')}]` : String(targetHost)
  return `${scheme === 'https' ? 'https' : 'http'}://${host}:${targetPort}`
}

/** Parse a Windows command line into argv tokens using CommandLineToArgvW rules. */
export function splitCommandLineArgs(commandLine) {
  const text = String(commandLine || '')
  const args = []
  let i = 0
  const n = text.length
  while (i < n) {
    while (i < n && /\s/.test(text[i])) i++
    if (i >= n) break
    let arg = ''
    let inQuotes = false
    while (i < n && (inQuotes || !/\s/.test(text[i]))) {
      if (text[i] === '\\') {
        let slashes = 0
        while (i < n && text[i] === '\\') { slashes++; i++ }
        if (i < n && text[i] === '"') {
          for (let k = 0; k < Math.floor(slashes / 2); k++) arg += '\\'
          if (slashes % 2 === 0) { inQuotes = !inQuotes; i++ } else { arg += '"'; i++ }
        } else {
          for (let k = 0; k < slashes; k++) arg += '\\'
        }
      } else if (text[i] === '"') {
        inQuotes = !inQuotes
        i++
      } else {
        arg += text[i++]
      }
    }
    args.push(arg)
  }
  return args
}

function getFlagValue(argv, flag) {
  let value
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]
    if (token === flag && i + 1 < argv.length) { value = argv[i + 1]; i++ }
    else if (token.startsWith(`${flag}=`)) value = token.slice(flag.length + 1)
  }
  return value
}

function httpGetStatus(url, timeoutMs = 1200, maxBytes = 0) {
  return new Promise(resolve => {
    const req = http.get(url, { timeout: timeoutMs, headers: { Connection: 'close' } }, res => {
      const code = res.statusCode || 0
      if (!maxBytes) {
        res.resume()
        res.on('end', () => resolve({ ok: true, status: code, text: '' }))
        return
      }
      let size = 0
      const chunks = []
      res.on('data', chunk => {
        size += chunk.length
        if (size <= maxBytes) chunks.push(chunk)
        else res.destroy()
      })
      res.on('end', () => resolve({ ok: true, status: code, text: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', () => resolve({ ok: false, status: code, text: '' }))
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', () => resolve({ ok: false, status: 0, text: '' }))
  })
}

export class TunnelSupervisor {
  constructor({ dataDir, onProcessExit = null }) {
    this.dataDir = dataDir
    this.onProcessExit = onProcessExit
    this.children = new Map() // key -> child
    this.childMeta = new Map() // key -> { pid, startedAt, marker, configHash }
    this.logs = new Map() // key -> string[] ring buffer
    this.runtime = new Map() // key -> { lastError, lastExitCode, lastExitAt, lastStartAttemptAt, publicUrl, autoRestartPaused, restartTimes }
    this.metricsCache = new Map() // metricsPort -> { at, ready, haConnections, reachable }
    this.logSummaryCache = new Map() // key -> { at, summary }
    this.queues = new Map()
    this.explicitStop = new Set()
    this.watchdogTimer = null
    this.ticking = false
    this.disposed = false
  }

  assertKey(key) {
    if (!SAFE_KEY.test(String(key))) throw new Error(`非法的运行标识：${key}`)
    return String(key)
  }

  runtimeDirFor(key, kind = 'tunnels') {
    const safe = this.assertKey(key)
    return join(this.dataDir, kind === 'quick' ? 'quick' : 'tunnels', safe)
  }

  pidFileFor(key, kind = 'tunnels') {
    return join(this.runtimeDirFor(key, kind), 'supervisor.pid.json')
  }

  lockDirFor(key) {
    return join(this.dataDir, 'locks', `run-${this.assertKey(key)}.lock`)
  }

  pushLog(key, line) {
    const clean = scrubSecrets(String(line).replace(/[\r\n]+/g, ' ')).slice(0, 1500)
    if (!clean.trim()) return
    let arr = this.logs.get(key)
    if (!arr) { arr = []; this.logs.set(key, arr) }
    arr.push(clean)
    if (arr.length > 300) arr.splice(0, arr.length - 300)
  }

  readStateRecord(key, kind = 'tunnels') {
    return readJsonFileSync(this.pidFileFor(key, kind), null)
  }

  isMarkerInOwnedRuntime(marker, key, kind = 'tunnels') {
    if (!marker) return false
    const dirNorm = normComparePath(this.runtimeDirFor(key, kind))
    const markerNorm = normComparePath(marker)
    return markerNorm.startsWith(dirNorm + (platform() === 'win32' ? '\\' : '/'))
  }

  isMarkerMatch(commandLine, marker, expectedMetricsPort = 0, kind = 'tunnels') {
    if (!commandLine || !marker) return false
    const argv = splitCommandLineArgs(commandLine)
    const binBase = basename(argv[0] || '').toLowerCase()
    if (!/^cloudflared(\.exe)?$/.test(binBase)) return false

    const isQuick = kind === 'quick' || /^https?:\/\//i.test(marker)
    if (isQuick) {
      const urlArg = getFlagValue(argv, '--url')
      if (!urlArg || urlArg !== marker) return false
      if (expectedMetricsPort > 0) {
        const metricsArg = getFlagValue(argv, '--metrics')
        if (String(metricsArg || '').toLowerCase() !== `127.0.0.1:${expectedMetricsPort}`) return false
      }
      return true
    }

    const isConfigMarker = /config\.yml$/i.test(String(marker))
    const flagValue = getFlagValue(argv, isConfigMarker ? '--config' : '--token-file')
    if (!flagValue) return false
    return normComparePath(flagValue) === normComparePath(marker)
  }

  async getRunningProcess(key, { kind = 'tunnels', marker = '' } = {}) {
    const child = this.children.get(key)
    if (child && child.exitCode === null && child.signalCode === null && isPidAlive(child.pid)) {
      const meta = this.childMeta.get(key) || {}
      return { alive: true, pid: child.pid, ownedByUs: true, verified: true, startedAt: meta.startedAt || '', metricsPort: meta.metricsPort }
    }
    const rec = this.readStateRecord(key, kind)
    const pid = Number(rec?.pid || 0)
    if (!Number.isInteger(pid) || pid <= 0) return { alive: false, pid: 0, ownedByUs: false, verified: false }
    const info = await inspectPid(pid)
    if (!info.alive) return { alive: false, pid: 0, ownedByUs: false, verified: true }
    if (!info.probeOk) {
      return { alive: true, pid, ownedByUs: false, verified: false, startedAt: rec?.startedAt || '', metricsPort: rec?.metricsPort }
    }
    // Creation time check rejects reused PIDs belonging to a different process incarnation.
    const recStartedMs = Date.parse(rec?.startedAt || '')
    if (Number.isFinite(recStartedMs) && info.creationDateMs && Math.abs(info.creationDateMs - recStartedMs) > 45_000) {
      return { alive: false, pid: 0, ownedByUs: false, verified: true, stalePidRecord: true }
    }
    if (rec?.binaryPath && info.executablePath && normComparePath(info.executablePath) !== normComparePath(rec.binaryPath)) {
      return { alive: false, pid: 0, ownedByUs: false, verified: true, stalePidRecord: true }
    }
    // Require both record timestamp and OS process creation timestamp on Windows (fail-closed when unknown).
    if (IS_WIN_PROCESS_CHECK && (!Number.isFinite(recStartedMs) || !Number.isFinite(info.creationDateMs) || info.creationDateMs <= 0 || Math.abs(info.creationDateMs - recStartedMs) > 45_000)) {
      return { alive: false, pid: 0, ownedByUs: false, verified: true, stalePidRecord: true }
    }
    // Marker must belong to this profile's own runtime directory (for named tunnels) — never an arbitrary path.
    let effectiveMarker = (rec?.marker && this.isMarkerInOwnedRuntime(rec.marker, key, kind)) ? rec.marker : marker
    if (kind === 'tunnels' && !this.isMarkerInOwnedRuntime(effectiveMarker, key, kind)) {
      return { alive: false, pid: 0, ownedByUs: false, verified: true, stalePidRecord: true }
    }
    if (!this.isMarkerMatch(info.commandLine, effectiveMarker, Number(rec?.metricsPort || 0), kind)) {
      // Stale PID file pointing to an unrelated/reused process — never touch it.
      return { alive: false, pid: 0, ownedByUs: false, verified: true, stalePidRecord: true }
    }
    return { alive: true, pid, ownedByUs: false, verified: true, startedAt: rec?.startedAt || '', metricsPort: rec?.metricsPort }
  }

  async probeMetrics(metricsPort, { force = false } = {}) {
    const port = Number(metricsPort || 0)
    if (!port) return { ready: false, haConnections: 0, reachable: false }
    const cached = this.metricsCache.get(port)
    if (!force && cached && Date.now() - cached.at < 4000) return cached
    const readyRes = await httpGetStatus(`http://127.0.0.1:${port}/ready`, 1200)
    let haConnections = 0
    let reachable = readyRes.ok
    if (reachable) {
      const m = await httpGetStatus(`http://127.0.0.1:${port}/metrics`, 1500, 1024 * 1024)
      if (m.ok && m.text) {
        const match = /^cloudflared_tunnel_ha_connections\s+([0-9]+(?:\.[0-9]+)?)\s*$/m.exec(m.text)
        if (match) haConnections = Math.round(Number(match[1]))
      }
    }
    const result = { ready: readyRes.ok && readyRes.status === 200, haConnections, reachable }
    this.metricsCache.set(port, { ...result, at: Date.now() })
    return result
  }

  logSummary(key, logFile, { force = false } = {}) {
    const cached = this.logSummaryCache.get(key)
    if (!force && cached && Date.now() - cached.at < 8000) return cached
    const diskLines = readTailLinesSync(logFile, { maxBytes: 131072, maxLines: 400 })
    const memLines = this.logs.get(key) || []
    const lines = diskLines.length ? diskLines : memLines
    const recent = lines.slice(-120)
    const conns = new Map()
    let protocolObserved = ''
    for (const line of recent) {
      let rec = null
      if (line.includes('{')) {
        try { rec = JSON.parse(line) } catch {}
      }
      const isRegistered = rec ? rec.message === 'Registered tunnel connection' || String(rec.message || '').includes('Registered tunnel connection') : line.includes('Registered tunnel connection')
      if (isRegistered) {
        const connIdx = rec?.connIndex !== undefined ? String(rec.connIndex) : (/connIndex[=:\s]+"?(\d+)/i.exec(line)?.[1] ?? line)
        const colo = rec?.location || (/location=([^\s,]+)/i.exec(line)?.[1]) || ''
        const proto = rec?.protocol || (/protocol=([^\s,]+)/i.exec(line)?.[1]) || ''
        conns.set(String(connIdx), { colo, protocol: proto })
        if (proto) protocolObserved = proto
      }
    }
    const errorLines = recent.filter(l => {
      if (l.includes('{')) {
        try { const j = JSON.parse(l); const lv = String(j.level || '').toLowerCase(); return lv === 'error' || lv === 'fatal' || /failed|error/i.test(String(j.message || '')) } catch {}
      }
      return /\b(ERR|FATAL|error)\b/i.test(l) || l.includes('failed to')
    })
    const summary = {
      activeConnections: conns.size,
      colos: [...new Set([...conns.values()].map(c => c.colo).filter(Boolean))],
      protocolObserved,
      lastErrorLine: errorLines.length ? scrubSecrets(errorLines[errorLines.length - 1]).slice(0, 400) : '',
    }
    this.logSummaryCache.set(key, { ...summary, at: Date.now() })
    return summary
  }

  getLastLines(key, logFile, count = 40) {
    const disk = readTailLinesSync(logFile, { maxBytes: 131072, maxLines: count })
    const mem = (this.logs.get(key) || []).slice(-count)
    const source = disk.length ? disk : mem
    return source.slice(-count).map(l => scrubSecrets(l).slice(0, 500))
  }

  getLogFile(key, kind = 'tunnels') {
    return join(this.runtimeDirFor(key, kind), 'cloudflared.log')
  }

  async getProfileStatus(profile, { detail = false } = {}) {
    const key = this.assertKey(profile.id)
    const kind = 'tunnels'
    const configPath = join(this.runtimeDirFor(key), 'config.yml')
    const tokenPath = join(this.runtimeDirFor(key), 'token.txt')
    const marker = profile.mode === 'token' ? tokenPath : configPath
    const rt = this.runtime.get(key) || {}
    const proc = await this.getRunningProcess(key, { kind, marker })
    const logFile = this.getLogFile(key, kind)
    const summary = this.logSummary(key, logFile)
    let state = 'stopped'
    let metrics = { ready: false, haConnections: 0, reachable: false }
    let message = ''

    if (proc.alive && !proc.verified) {
      state = 'unknown'
      message = '检测到进程存活但无法核实命令行，为避免重复实例暂不自动拉起'
    } else if (proc.alive) {
      const startedMs = Date.parse(proc.startedAt || '') || Date.now()
      const uptimeMs = Date.now() - startedMs
      metrics = await this.probeMetrics(proc.metricsPort || profile.metricsPort, { force: false })
      const active = Math.max(metrics.haConnections, summary.activeConnections)
      if (metrics.ready || active > 0) {
        state = 'running'
      } else if (uptimeMs < 45000) {
        state = 'starting'
        message = '隧道进程运行中，正在等待边缘连接注册…'
      } else {
        state = 'degraded'
        message = '隧道进程在运行，但尚未建立边缘连接（请查看日志或切换 http2/quic 协议）'
      }
    } else {
      if (rt.lastExitCode !== undefined && rt.lastExitCode !== null && rt.lastExitCode !== 0 && !this.explicitStop.has(key)) {
        state = 'error'
      } else if (profile.desiredRunning && profile.autoRestart !== false) {
        state = 'stopped'
      } else {
        state = 'stopped'
      }
      if (!message) message = rt.lastError || (state === 'error' ? summary.lastErrorLine : '')
    }

    const status = {
      state,
      running: Boolean(proc.alive),
      ready: state === 'running',
      pid: proc.alive ? proc.pid : 0,
      ownedByUs: Boolean(proc.ownedByUs),
      verified: Boolean(proc.verified),
      startedAt: proc.alive ? proc.startedAt || '' : '',
      uptimeSeconds: proc.alive && proc.startedAt ? Math.max(0, Math.round((Date.now() - Date.parse(proc.startedAt)) / 1000)) : 0,
      metricsPort: proc.metricsPort || profile.metricsPort || 0,
      readyEndpoint: Boolean(metrics.ready),
      activeConnections: proc.alive ? Math.max(metrics.haConnections, summary.activeConnections) : 0,
      colos: proc.alive ? summary.colos : [],
      protocolObserved: proc.alive ? summary.protocolObserved : '',
      message,
      lastExitCode: rt.lastExitCode ?? null,
      lastError: state === 'error' || state === 'degraded' ? (rt.lastError || summary.lastErrorLine || '') : (rt.lastError && !proc.alive ? rt.lastError : ''),
      autoRestartPaused: Boolean(rt.autoRestartPaused),
      configPath,
      configExists: fs.existsSync(configPath),
    }
    if (detail) status.logTail = this.getLastLines(key, logFile, 40)
    else status.logTail = this.getLastLines(key, logFile, 6)
    return status
  }

  async getQuickStatus(quick, { detail = false } = {}) {
    const key = `quick-${this.assertKey(quick.id)}`
    const kind = 'quick'
    const dir = this.runtimeDirFor(key, kind)
    const stateFile = join(dir, 'quick-state.json')
    const persisted = readJsonFileSync(stateFile, {}) || {}
    const rt = this.runtime.get(key) || {}
    const serviceUrl = buildQuickServiceUrl(quick)
    const marker = serviceUrl
    const proc = await this.getRunningProcess(key, { kind, marker })
    let verifiedAlive = false
    if (proc.alive && proc.verified && !proc.ownedByUs) {
      const info = await inspectPid(proc.pid)
      verifiedAlive = info.probeOk && this.isMarkerMatch(info.commandLine, serviceUrl, Number(proc.metricsPort || quick.metricsPort || 0), 'quick')
    } else {
      verifiedAlive = proc.alive
    }

    const logFile = this.getLogFile(key, kind)
    let publicUrl = rt.publicUrl || persisted.publicUrl || ''
    if (verifiedAlive && !publicUrl) {
      const logText = readTailLinesSync(logFile, { maxBytes: 131072, maxLines: 250 }).join('\n')
      const found = /https:\/\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\.trycloudflare\.com/i.exec(logText)
      if (found) {
        publicUrl = found[0]
        writeJsonAtomicSync(stateFile, { publicUrl, updatedAt: nowIso() })
      }
    }
    const metrics = verifiedAlive ? await this.probeMetrics(proc.metricsPort || quick.metricsPort, {}) : { ready: false, haConnections: 0 }
    const state = verifiedAlive ? (metrics.ready || publicUrl ? (metrics.ready ? 'running' : 'starting') : 'starting') : (rt.lastExitCode ? 'error' : 'stopped')
    const out = {
      id: quick.id,
      state,
      running: Boolean(verifiedAlive),
      ready: Boolean(verifiedAlive && metrics.ready),
      pid: verifiedAlive ? proc.pid : 0,
      ownedByUs: Boolean(proc.ownedByUs),
      publicUrl: verifiedAlive ? publicUrl : (publicUrl || ''),
      activeConnections: verifiedAlive ? metrics.haConnections : 0,
      message: verifiedAlive ? (metrics.ready ? '' : '快速隧道正在连接 Cloudflare 边缘…') : (rt.lastError || ''),
      targetUrl: serviceUrl,
      metricsPort: proc.metricsPort || quick.metricsPort || 0,
    }
    if (detail) out.logTail = this.getLastLines(key, logFile, 40)
    return out
  }

  runQueued(key, fn) {
    const prev = this.queues.get(key) || Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    this.queues.set(key, next.catch(() => {}))
    return next
  }

  async prepareMetricsPort(preferred, exclude = []) {
    return findFreePort({ host: '127.0.0.1', preferred: Number(preferred) || 0, span: 80, exclude })
  }

  async start(spec, { onMetricsPort = null } = {}) {
    const {
      key,
      kind = 'tunnels',
      binaryPath,
      argsBeforeEnv,
      env = {},
      marker,
      configHash = '',
      preferredMetricsPort = 0,
      timeoutMs = 25000,
      onQuickUrl = null,
    } = spec
    this.assertKey(key)
    if (!binaryPath || !fs.existsSync(binaryPath)) throw new Error('未找到 cloudflared 可执行文件，请先点击「安装 cloudflared」')
    this.explicitStop.delete(key)
    const rtKey = key

    return this.runQueued(rtKey, () => withFileLock(this.lockDirFor(rtKey), async () => {
      if (this.disposed) throw new Error('服务正在关闭')
      const rt = this.runtime.get(rtKey) || {}
      rt.lastStartAttemptAt = Date.now()
      rt.autoRestartPaused = false
      this.runtime.set(rtKey, rt)

      const running = await this.getRunningProcess(rtKey, { kind, marker })
      if (running.alive && running.verified) {
        const prevRec = this.readStateRecord(rtKey, kind)
        if (!configHash || prevRec?.configHash === configHash) {
          return { alreadyRunning: true, pid: running.pid }
        }
        // Config/protocol changed: stop the old verified process inside this lock BEFORE spawning another.
        await terminatePidTree(running.pid, { forceAfterMs: 4500 })
        if (isPidAlive(running.pid)) throw new Error(`旧隧道进程（PID ${running.pid}）未能停止，已中止新实例启动以避免双实例并行`)
        try { fs.rmSync(this.pidFileFor(rtKey, kind), { force: true }) } catch {}
      }
      if (running.alive && !running.verified) {
        throw new Error('检测到相关进程正在运行但暂时无法核实身份，为避免重复实例已中止启动，请稍后重试')
      }

      const metricsPort = await this.prepareMetricsPort(preferredMetricsPort)
      const finalArgs = argsBeforeEnv(metricsPort)
      const dir = this.runtimeDirFor(rtKey, kind)
      fs.mkdirSync(dir, { recursive: true })
      const logFile = this.getLogFile(rtKey, kind)
      // Rotate previous log per run so early-startup error detection never reads stale errors,
      // and bound log size growth cleanly.
      try {
        if (fs.existsSync(logFile)) {
          fs.rmSync(`${logFile}.prev`, { force: true })
          fs.renameSync(logFile, `${logFile}.prev`)
        }
      } catch {}
      try { fs.writeFileSync(logFile, '', 'utf8') } catch {}

      const spawnEnv = { ...process.env, ...env }
      // Append directly to the log file via inherited file descriptors:
      // - survives parent exit (no pipe EPIPE/SIGPIPE on keepRunning)
      // - captures direct CLI stderr messages (e.g. provisioning 429) too
      const logFd = fs.openSync(logFile, 'a')
      let child
      try {
        child = spawn(binaryPath, finalArgs, {
          cwd: dir,
          env: spawnEnv,
          windowsHide: true,
          detached: platform() !== 'win32',
          stdio: ['ignore', logFd, logFd],
        })
      } finally {
        try { fs.closeSync(logFd) } catch {}
      }
      const startedAt = nowIso()
      this.children.set(rtKey, child)
      this.childMeta.set(rtKey, { pid: child.pid, startedAt, marker, configHash, metricsPort })

      const saveQuickState = (url) => {
        if (kind !== 'quick') return
        writeJsonAtomicSync(join(dir, 'quick-state.json'), { publicUrl: url, updatedAt: nowIso() })
      }
      let quickUrlFound = ''
      child.on('error', err => {
        rt.lastError = scrubSecrets(err.message)
        this.pushLog(rtKey, `spawn error: ${err.message}`)
      })
      child.on('exit', (code, signal) => {
        if (this.children.get(rtKey) !== child) return // superseded by a newer child: do not touch its state
        this.children.delete(rtKey)
        this.childMeta.delete(rtKey)
        // Clean PID file only if it still belongs to this child PID.
        const curPidRec = this.readStateRecord(rtKey, kind)
        if (curPidRec && Number(curPidRec.pid) === child.pid) {
          try { fs.rmSync(this.pidFileFor(rtKey, kind), { force: true }) } catch {}
        }
        const cur = this.runtime.get(rtKey) || {}
        cur.lastExitCode = code ?? (signal ? -1 : 0)
        cur.lastExitAt = Date.now()
        const tail = readTailLinesSync(logFile, { maxBytes: 65536, maxLines: 80 })
        if (!this.explicitStop.has(rtKey) && (code ?? 0) !== 0) {
          cur.lastError = tail.filter(l => /err|fail|error|invalid/i.test(l)).slice(-3).map(l => scrubSecrets(l)).join(' | ') || cur.lastError || `cloudflared 退出（code=${code}）`
        }
        if (kind === 'quick') {
          try { fs.rmSync(join(dir, 'quick-state.json'), { force: true }) } catch {}
          cur.publicUrl = ''
        }
        this.metricsCache.delete(metricsPort)
        this.onProcessExit?.(rtKey, code, signal, { explicitStop: this.explicitStop.has(rtKey) })
      })

      const pidRecord = {
        pid: child.pid,
        profileKey: rtKey,
        binaryPath,
        marker,
        configHash,
        metricsPort,
        startedAt,
      }
      writeJsonAtomicSync(this.pidFileFor(rtKey, kind), pidRecord)
      if (onMetricsPort) onMetricsPort(metricsPort)

      // Poll readiness and early exit.
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (kind === 'quick' && !quickUrlFound) {
          const tailText = readTailLinesSync(logFile, { maxBytes: 65536, maxLines: 120 }).join('\n')
          const m = /https:\/\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\.trycloudflare\.com/i.exec(tailText)
          if (m) {
            quickUrlFound = m[0]
            rt.publicUrl = m[0]
            saveQuickState(m[0])
            onQuickUrl?.(m[0])
          }
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          const rawTail = readTailLinesSync(logFile, { maxBytes: 65536, maxLines: 60 }).map(l => scrubSecrets(l))
          const errLines = rawTail.filter(l => /ERR|FATAL|failed|error|invalid|denied|429|unauthorized/i.test(l))
          const lines = (errLines.length ? errLines : rawTail).slice(-8)
          const detailText = lines.join('\n').slice(0, 1200)
          rt.lastExitCode = child.exitCode ?? -1
          rt.lastError = detailText || `cloudflared 启动后立即退出（exit=${child.exitCode}）`
          throw new Error(`cloudflared 启动失败：\n${scrubSecrets(rt.lastError)}`)
        }
        if (kind === 'quick' && quickUrlFound) {
          // URL allocated; briefly wait for edge readiness (up to 8s more) for immediate usability.
          const readyDeadline = Math.min(deadline, Date.now() + 8000)
          while (Date.now() < readyDeadline) {
            if (child.exitCode !== null) break
            const m = await this.probeMetrics(metricsPort, { force: true })
            if (m.ready) return { started: true, pid: child.pid, publicUrl: quickUrlFound, metricsPort, ready: true }
            await new Promise(r => setTimeout(r, 600))
          }
          return { started: true, pid: child.pid, publicUrl: quickUrlFound, metricsPort, ready: false }
        }
        if (kind !== 'quick') {
          const m = await this.probeMetrics(metricsPort, { force: true })
          if (m.ready || m.haConnections > 0) {
            rt.lastError = ''
            return { started: true, pid: child.pid, metricsPort, ready: true }
          }
        }
        await new Promise(r => setTimeout(r, 600))
      }

      return {
        started: true,
        pid: child.pid,
        metricsPort,
        publicUrl: quickUrlFound || '',
        ready: false,
        message: kind === 'quick' ? '快速隧道已启动，正在获取公网地址…' : '进程已启动，正在等待 Cloudflare 边缘连接注册（稍后自动刷新状态）',
      }
    }, { staleMs: 120000, timeoutMs: 90000 }))
  }

  async stop(key, { kind = 'tunnels', marker = '', forceAfterMs = 4500 } = {}) {
    this.assertKey(key)
    this.explicitStop.add(key)
    return this.runQueued(key, () => withFileLock(this.lockDirFor(key), async () => {
      const rt = this.runtime.get(key) || {}
      const dir = this.runtimeDirFor(key, kind)
      const running = await this.getRunningProcess(key, { kind, marker })
      if (!running.alive) {
        try { fs.rmSync(this.pidFileFor(key, kind), { force: true }) } catch {}
        if (kind === 'quick') try { fs.rmSync(join(dir, 'quick-state.json'), { force: true }) } catch {}
        rt.lastError = ''
        rt.lastExitCode = 0
        rt.publicUrl = ''
        this.runtime.set(key, rt)
        return { stopped: true, alreadyStopped: true }
      }
      if (!running.verified) {
        return { stopped: false, warning: '检测到存活进程但无法核实其命令行身份，为安全起见未强制终止，请在任务管理器中确认后操作' }
      }
      await terminatePidTree(running.pid, { forceAfterMs })
      const stillAlive = isPidAlive(running.pid)
      if (!stillAlive) {
        try { fs.rmSync(this.pidFileFor(key, kind), { force: true }) } catch {}
        if (kind === 'quick') try { fs.rmSync(join(dir, 'quick-state.json'), { force: true }) } catch {}
        rt.lastError = ''
        rt.lastExitCode = 0
        rt.publicUrl = ''
      }
      this.runtime.set(key, rt)
      return { stopped: !stillAlive, pid: running.pid, alreadyStopped: false }
    }, { staleMs: 90000, timeoutMs: 90000 }))
  }

  resetAutoRestartState(key) {
    this.explicitStop.delete(key)
    const rt = this.runtime.get(key) || {}
    rt.autoRestartPaused = false
    rt.restartTimes = []
    this.runtime.set(key, rt)
  }

  startWatchdog({ intervalMs = 15000, getCandidates }) {
    this.stopWatchdog()
    this.watchdogTimer = setInterval(() => {
      if (this.ticking || this.disposed) return
      this.ticking = true
      void this.runWatchdogTick(getCandidates)
        .catch(() => {})
        .finally(() => { this.ticking = false })
    }, Math.max(10000, Number(intervalMs) || 15000))
    this.watchdogTimer.unref?.()
  }

  async runWatchdogTick(getCandidates) {
    const list = getCandidates ? await getCandidates() : []
    for (const item of list || []) {
      const { key, kind = 'tunnels', desiredRunning, autoRestart = true, marker = '', startFn } = item
      if (!desiredRunning || autoRestart === false || this.explicitStop.has(key)) continue
      const rt = this.runtime.get(key) || {}
      if (rt.autoRestartPaused) continue
      if (Date.now() - (rt.lastStartAttemptAt || 0) < 45000) continue
      if (rt.lastExitAt && Date.now() - rt.lastExitAt < 6000) continue
      const running = await this.getRunningProcess(key, { kind, marker })
      if (running.alive) continue
      const now = Date.now()
      const windowStart = now - 10 * 60 * 1000
      rt.restartTimes = (rt.restartTimes || []).filter(t => t > windowStart)
      if (rt.restartTimes.length >= 6) {
        rt.autoRestartPaused = true
        rt.lastError = '自愈重启次数过多（10 分钟内 6 次），已暂停自动重启，请检查日志后手动启动'
        this.runtime.set(key, rt)
        continue
      }
      rt.restartTimes.push(now)
      this.runtime.set(key, rt)
      try {
        if (startFn) await startFn()
      } catch (error) {
        rt.lastError = scrubSecrets(error?.message || String(error))
        this.runtime.set(key, rt)
      }
    }
  }

  stopWatchdog() {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer)
    this.watchdogTimer = null
  }

  async dispose({ keepRunning = true } = {}) {
    this.disposed = true
    this.stopWatchdog()
    const entries = [...this.children.entries()]
    for (const [key, child] of entries) {
      if (keepRunning) {
        this.children.delete(key)
        try { child.unref() } catch {}
      }
    }
    if (!keepRunning) {
      // Stop only processes tracked as children of this process (or verified managed via stop calls in engine).
      await Promise.allSettled(entries.map(async ([key, child]) => {
        if (child.exitCode === null) await terminatePidTree(child.pid, { forceAfterMs: 3500 })
      }))
    }
  }
}
