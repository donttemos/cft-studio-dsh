#!/usr/bin/env node
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TunnelEngine } from '../core/engine.js'
import { DEFAULT_DATA_DIR } from '../core/constants.js'
import { createDispatcher } from '../api/dispatch.js'
import { findFreePort, inspectPid, openInBrowser, secureFilePermissions } from '../core/system.js'
import { nowIso, scrubSecrets, writeJsonAtomicSync } from '../core/utils.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''))
  const bufB = Buffer.from(String(b || ''))
  if (bufA.length !== bufB.length || bufA.length === 0) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

function parseCookies(header) {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim())
  }
  return out
}

function resolvePublicDir() {
  const candidates = [
    process.env.CFTUNNEL_PUBLIC_DIR ? resolve(process.env.CFTUNNEL_PUBLIC_DIR) : '',
    resolve(__dirname, '../../public'), // packaged app/<src>/server -> app/public
    resolve(__dirname, '../../build/standalone-public'), // source tree build output
    resolve(__dirname, '../../dist/public'),
  ].filter(Boolean)
  for (const dir of candidates) {
    if (fs.existsSync(join(dir, 'index.html'))) return dir
  }
  return candidates[0] || ''
}

function loginPageHtml() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CF Tunnel Studio 登录</title>
<style>body{margin:0;font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:#f5f7fb;color:#0f172a;display:flex;min-height:100vh;align-items:center;justify-content:center}@media(prefers-color-scheme:dark){body{background:#0f172a;color:#e2e8f0}.card{background:#1e293b!important;border-color:#334155!important}input{background:#0f172a!important;color:#e2e8f0!important;border-color:#475569!important}}</style><style>.card{width:min(440px,90vw);background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:28px}h1{margin:0 0 10px;font-size:22px}p{color:#64748b;font-size:13px;line-height:1.65}input{width:100%;box-sizing:border-box;padding:11px 12px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;font-size:14px}button{margin-top:14px;width:100%;padding:11px;border:0;border-radius:8px;background:#f6821f;color:#fff;font-weight:600;font-size:14px;cursor:pointer}.err{color:#dc2626;font-size:13px;min-height:20px;margin-top:8px}code{word-break:break-all}</style></head>
<body><div class="card"><h1>CF Tunnel Studio</h1><p>本机管理台已启动。请输入本机访问密钥（位于 <code>~/.cf-tunnel-studio/runtime.json</code> 的 <code>key</code> 字段，或启动参数指定数据目录下的 <code>runtime.json</code>）。推荐双击系统托盘图标「打开管理控制台」自动进入。</p>
<input id="k" type="password" placeholder="粘贴本机访问密钥" autocomplete="off"><button id="b">进入管理台</button><div id="e" class="err"></div></div>
<script>document.getElementById('b').onclick=async()=>{const k=document.getElementById('k').value.trim();try{const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:k})});const j=await r.json();if(r.ok&&j.ok){location.replace('/');return}document.getElementById('e').textContent=(j&&j.error)||'密钥不正确'}catch(e){document.getElementById('e').textContent=e.message}};document.getElementById('k').addEventListener('keydown',e=>{if(e.key==='Enter')document.getElementById('b').click()});</script>
</body></html>`
}

export function parseServerArgs(argv = process.argv.slice(2)) {
  const out = { headless: false, port: null, host: '127.0.0.1', dataDir: '', open: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--headless' || a === '--no-open') out.headless = true
    else if (a === '--open') { out.open = true; out.headless = false }
    else if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i])
    else if (a.startsWith('--port=')) out.port = Number(a.slice(7))
    else if (a === '--host' && argv[i + 1]) out.host = String(argv[++i])
    else if (a.startsWith('--host=')) out.host = a.slice(7)
    else if (a === '--data-dir' && argv[i + 1]) out.dataDir = argv[++i]
    else if (a.startsWith('--data-dir=')) out.dataDir = a.slice(11)
  }
  return out
}

export async function startStandaloneServer(options = {}) {
  const dataDir = resolve(String(options.dataDir || process.env.CFTUNNEL_DATA_DIR || DEFAULT_DATA_DIR || join(homedir(), '.cf-tunnel-studio')))
  fs.mkdirSync(dataDir, { recursive: true })
  const bindHost = String(options.host || process.env.CFTUNNEL_BIND_HOST || '127.0.0.1')
  const loopbackOnly = bindHost === '127.0.0.1' || bindHost === 'localhost' || bindHost === '::1'
  if (!loopbackOnly && options.allowLanBind !== true && process.env.CFTUNNEL_ALLOW_LAN_BIND !== '1') {
    throw new Error('为保护管理密钥安全，默认仅允许绑定 127.0.0.1 回环地址（非回环 HTTP 明文传输会话密钥有风险，如确需局域网访问请前置 HTTPS 反代）')
  }

  // Single-instance guard per dataDir when run as CLI (not when imported in tests).
  if (options.checkExisting !== false) {
    try {
      const existing = JSON.parse(fs.readFileSync(join(dataDir, 'runtime.json'), 'utf8'))
      if (existing?.pid && Number(existing.pid) !== process.pid) {
        const info = await inspectPid(Number(existing.pid))
        if (info.alive && info.probeOk && info.commandLine.includes('standalone-server.js')) {
          const err = new Error(`另一个 CF Tunnel Studio 实例已在运行（${existing.url || ''}）`)
          err.code = 'ALREADY_RUNNING'
          err.existing = existing
          throw err
        }
      }
    } catch (error) {
      if (error?.code === 'ALREADY_RUNNING') throw error
    }
  }

  const serverScript = __filename
  // Packaged layout: <base>/app/src/server/standalone-server.js -> <base>/CfTunnelStudio.exe (3 levels up).
  const packagedTrayExe = resolve(__dirname, '../../../CfTunnelStudio.exe')
  const startupAppData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  const trayStartupVbs = join(startupAppData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'CfTunnelStudio.vbs')
  const hasTrayExe = fs.existsSync(packagedTrayExe)

  const engine = new TunnelEngine({
    dataDir,
    surface: 'standalone',
    autostartAppId: hasTrayExe ? 'CfTunnelStudio' : 'cf-tunnel-studio',
    autostartStartupPath: hasTrayExe ? trayStartupVbs : '',
    autostartLaunch: hasTrayExe
      ? { exePath: packagedTrayExe }
      : { nodePath: process.execPath, serverScript },
  })
  await engine.init({ autoStart: options.autoStart !== false, startWatchdog: true })

  const sessionKey = crypto.randomBytes(32).toString('hex')
  const sessions = new Map() // sessionId -> expiresAt
  const loginAttempts = new Map() // ip -> { count, resetAt }
  let actualPort = 0
  let server = null
  let closing = false

  const dispatch = createDispatcher(engine, {
    allowShutdown: Boolean(options.allowShutdown !== false),
    onShutdown: async keepTunnels => {
      await shutdown(keepTunnels)
    },
  })

  function sessionValid(req) {
    const auth = String(req.headers.authorization || '')
    if (auth.startsWith('Bearer ') && safeEqual(auth.slice(7).trim(), sessionKey)) return { ok: true, via: 'bearer' }
    const sid = parseCookies(req.headers.cookie).cfts_session
    if (sid && sessions.has(sid)) {
      const exp = sessions.get(sid)
      if (exp > Date.now()) return { ok: true, via: 'cookie' }
      sessions.delete(sid)
    }
    return { ok: false }
  }

  function allowedHosts() {
    const list = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`, `[::1]:${actualPort}`]
    if (!loopbackOnly) list.push(`${bindHost}:${actualPort}`)
    return list.map(x => x.toLowerCase())
  }

  function originAllowed(originHeader) {
    if (!originHeader) return true
    try {
      const u = new URL(originHeader)
      return allowedHosts().includes(u.host.toLowerCase())
    } catch {
      return false
    }
  }

  async function readBody(req, limit = 512 * 1024) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > limit) {
        const err = new Error('请求体过大（上限 512 KB）')
        err.code = 413
        throw err
      }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  function sendJson(res, status, obj, extraHeaders = {}) {
    const body = JSON.stringify(obj)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    })
    res.end(body)
  }

  const publicDir = options.publicDir ? resolve(options.publicDir) : resolvePublicDir()

  server = http.createServer(async (req, res) => {
    try {
      const hostHeader = String(req.headers.host || '').toLowerCase()
      if (hostHeader && !allowedHosts().includes(hostHeader)) {
        sendJson(res, 403, { ok: false, error: 'Host 头校验未通过（已拦截可能的 DNS 重绑定请求）' })
        return
      }
      if (!originAllowed(req.headers.origin)) {
        sendJson(res, 403, { ok: false, error: '跨来源请求被拒绝' })
        return
      }

      const url = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`)
      const keyParam = url.searchParams.get('key')

      // Exchange URL access key for an HttpOnly session cookie, then redirect clean.
      if (keyParam && safeEqual(keyParam, sessionKey)) {
        const sid = crypto.randomBytes(24).toString('hex')
        sessions.set(sid, Date.now() + 7 * 24 * 3600 * 1000)
        const cleanPath = url.pathname === '/' ? '/' : url.pathname
        res.writeHead(302, {
          Location: cleanPath,
          'Set-Cookie': `cfts_session=${sid}; HttpOnly; SameSite=Strict; Path=/`,
          'Cache-Control': 'no-store',
        })
        res.end()
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/login') {
        const ip = req.socket.remoteAddress || 'unknown'
        const now = Date.now()
        let rec = loginAttempts.get(ip) || { count: 0, resetAt: now + 60_000 }
        if (now > rec.resetAt) rec = { count: 0, resetAt: now + 60_000 }
        rec.count++
        loginAttempts.set(ip, rec)
        if (rec.count > 12) {
          sendJson(res, 429, { ok: false, error: '尝试次数过多，请一分钟后再试' })
          return
        }
        let parsed = {}
        try { parsed = JSON.parse(await readBody(req, 4096)) } catch {}
        if (safeEqual(parsed?.key, sessionKey)) {
          const sid = crypto.randomBytes(24).toString('hex')
          sessions.set(sid, Date.now() + 7 * 24 * 3600 * 1000)
          sendJson(res, 200, { ok: true }, { 'Set-Cookie': `cfts_session=${sid}; HttpOnly; SameSite=Strict; Path=/` })
        } else {
          sendJson(res, 401, { ok: false, error: '密钥不正确' })
        }
        return
      }

      if (url.pathname.startsWith('/api/')) {
        const auth = sessionValid(req)
        if (!auth.ok) {
          sendJson(res, 401, { ok: false, error: '未登录或会话已过期' })
          return
        }
        if (url.pathname === '/api/action' && req.method === 'POST') {
          if (auth.via === 'cookie' && String(req.headers['x-cf-tunnel-request'] || '') !== '1') {
            sendJson(res, 403, { ok: false, error: '缺少防 CSRF 请求头' })
            return
          }
          let body = {}
          try {
            body = JSON.parse(await readBody(req))
          } catch (err) {
            sendJson(res, err?.code === 413 ? 413 : 400, { ok: false, error: err?.code === 413 ? err.message : 'JSON 格式不正确' })
            return
          }
          const action = String(body.action || '')
          const result = await dispatch(action, body.params || {}, {
            isOwner: true,
            allowDnsOverwrite: true,
            allowDestructive: true,
            restrictPublicProbeToManaged: false,
            source: 'ui',
          })
          sendJson(res, result.ok ? 200 : 400, result)
          return
        }
        sendJson(res, 404, { ok: false, error: '接口不存在' })
        return
      }

      // Static files or SPA shell.
      const session = sessionValid(req)
      if (!session.ok) {
        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
          res.end(loginPageHtml())
          return
        }
        sendJson(res, 401, { ok: false, error: '未授权' })
        return
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' })
        res.end()
        return
      }

      let rel = decodeURIComponent(url.pathname)
      if (rel === '/' || rel === '') rel = '/index.html'
      rel = normalize(rel).replace(/^[/\\]+/, '')
      const full = resolve(publicDir, rel)
      const rootResolved = resolve(publicDir)
      if (full !== rootResolved && !full.startsWith(rootResolved + sep)) {
        res.writeHead(403)
        res.end('Forbidden')
        return
      }
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Not found')
        return
      }
      const type = MIME_TYPES[extname(full).toLowerCase()] || 'application/octet-stream'
      res.writeHead(200, {
        'Content-Type': type,
        'Cache-Control': extname(full) === '.html' ? 'no-store' : 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
      })
      if (req.method === 'HEAD') res.end()
      else fs.createReadStream(full).pipe(res)
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: scrubSecrets(error?.message || String(error)) })
      else res.end()
    }
  })

  async function shutdown(keepTunnels = true) {
    if (closing) return
    closing = true
    const keep = Boolean(keepTunnels)
    try { server.closeAllConnections?.() } catch {}
    try { server.close() } catch {}
    try { await engine.dispose({ keepTunnels: keep }) } catch {}
    try {
      const rtFile = join(dataDir, 'runtime.json')
      const cur = JSON.parse(fs.readFileSync(rtFile, 'utf8'))
      if (Number(cur.pid) === process.pid) fs.rmSync(rtFile, { force: true })
    } catch {}
    process.exit(0)
  }

  const preferredPort = options.port !== undefined && options.port !== null
    ? Number(options.port)
    : Number(process.env.CFTUNNEL_PORT || 17890)
  const listenPort = preferredPort === 0 ? 0 : await findFreePort({ host: bindHost, preferred: preferredPort, span: 50 })

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(listenPort, bindHost, () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  actualPort = server.address().port
  const urlHost = bindHost.includes(':') && !bindHost.startsWith('[') ? `[${bindHost}]` : bindHost
  const publicUrl = `http://${urlHost}:${actualPort}`
  const runtimeInfo = {
    port: actualPort,
    url: publicUrl,
    key: sessionKey,
    pid: process.pid,
    startedAt: nowIso(),
  }
  const runtimeFile = join(dataDir, 'runtime.json')
  writeJsonAtomicSync(runtimeFile, runtimeInfo)
  await secureFilePermissions(runtimeFile)

  if (options.handleSignals !== false) {
    const onSignal = () => { void shutdown(engine.store.getSettings().keepRunningOnUnload !== false) }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
  }

  if (!options.headless && options.open !== false) {
    await openInBrowser(`${publicUrl}/?key=${encodeURIComponent(sessionKey)}`)
  }
  console.log(`CF_TUNNEL_READY ${publicUrl}`)

  return {
    url: publicUrl,
    port: actualPort,
    key: sessionKey,
    dataDir,
    engine,
    dispatch,
    close: ({ keepTunnels = true } = {}) => shutdown(keepTunnels),
    closeHttpOnly: async () => {
      closing = true
      try { server.closeAllConnections?.() } catch {}
      await engine.dispose({ keepTunnels: true })
      await new Promise(r => server.close(r))
    },
  }
}

const isMain = process.argv[1] && (pathToFileURL(resolve(process.argv[1])).href === import.meta.url || basename(process.argv[1]) === 'standalone-server.js')

if (isMain) {
  const args = parseServerArgs()
  startStandaloneServer({
    dataDir: args.dataDir,
    port: args.port,
    host: args.host,
    headless: args.headless && !args.open,
    open: args.open || (!args.headless && process.env.CFTUNNEL_NO_OPEN !== '1'),
  }).catch(error => {
    console.error(`[cf-tunnel-studio] 启动失败：${error?.message || error}`)
    process.exit(1)
  })
}
