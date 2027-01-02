import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { basename, dirname, join } from 'node:path'

export function nowIso() {
  return new Date().toISOString()
}

export function makeId(prefix = 'id') {
  return `${prefix}_${randomBytes(6).toString('hex')}`
}

export function deepClone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function sha256Hex(input) {
  return createHash('sha256').update(String(input)).digest('hex')
}

export function readJsonFileSync(file, fallback = null) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

export function clearReadOnlyFileSync(file) {
  try { fs.chmodSync(file, 0o666) } catch {}
}

/**
 * Synchronous small backoff for atomic-rename retries on Windows.
 * Windows Defender / cloudflared ReadOnly attributes or transient handles can briefly lock a file.
 */
function sleepSyncMs(ms) {
  try {
    const sab = new SharedArrayBuffer(4)
    Atomics.wait(new Int32Array(sab), 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) {}
  }
}

export function writeFileAtomicSync(file, content, options = 'utf8') {
  fs.mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmp, content, options)
    // Windows: files written by cloudflared (e.g. credentials.json) carry the ReadOnly attribute.
    // renameSync over a ReadOnly target throws EPERM on Windows — clear it before renaming.
    if (fs.existsSync(file)) clearReadOnlyFileSync(file)

    let lastErr = null
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        fs.renameSync(tmp, file)
        lastErr = null
        break
      } catch (err) {
        lastErr = err
        const code = err && err.code
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(code) || attempt === 5) throw err
        // Clear read-only bit and remove the locked old file (fs.rmSync force handles ReadOnly in Node/libuv), then retry.
        try {
          if (fs.existsSync(file)) {
            clearReadOnlyFileSync(file)
            fs.rmSync(file, { force: true })
          }
        } catch {}
        sleepSyncMs(60 * attempt)
      }
    }
    if (lastErr) throw lastErr
  } finally {
    try { if (fs.existsSync(tmp)) { clearReadOnlyFileSync(tmp); fs.rmSync(tmp, { force: true }) } } catch {}
  }
}

export function writeJsonAtomicSync(file, data) {
  writeFileAtomicSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

export function readTailTextSync(file, maxBytes = 65536) {
  try {
    const st = fs.statSync(file)
    const size = Math.min(st.size, maxBytes)
    if (size <= 0) return ''
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(size)
      fs.readSync(fd, buf, 0, size, st.size - size)
      return buf.toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

export function readTailLinesSync(file, { maxBytes = 65536, maxLines = 100 } = {}) {
  const text = readTailTextSync(file, maxBytes)
  if (!text) return []
  return text.split(/\r?\n/).filter(Boolean).slice(-maxLines)
}

export function scrubSecrets(text) {
  return String(text ?? '')
    .replace(/([?&](?:token|key|secret|password|api_token)=)[^&\s"'\\]+/gi, '$1[REDACTED]')
    .replace(/((?:TunnelSecret|"token"|"secret"|authorization|bearer)\s*["']?\s*[:=]\s*["']?)([A-Za-z0-9+/_.=-]{8,})/gi, '$1[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9+/=_-]{30,}\b/g, '[REDACTED-TUNNEL-TOKEN]')
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[REDACTED-PEM]')
}

export function execFileAsync(command, args = [], options = {}) {
  const {
    timeoutMs = 10000,
    env,
    cwd,
    maxOutput = 4 * 1024 * 1024,
    allowNonZero = false,
  } = options
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      timeout: timeoutMs,
      windowsHide: true,
      env: env ? { ...process.env, ...env } : process.env,
      cwd,
      maxBuffer: maxOutput,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      const code = error && typeof error.code === 'number' ? error.code : (error ? (typeof error.code === 'string' ? error.code : 1) : 0)
      const result = { code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
      if (error && !allowNonZero) {
        const err = new Error(stderr.trim() || stdout.trim() || error.message || `命令执行失败：${command}`)
        err.code = code
        err.stdout = result.stdout
        err.stderr = result.stderr
        err.cause = error
        reject(err)
      } else {
        resolve(result)
      }
    })
  })
}

function lockOwnerAlive(lockDir) {
  const owner = readJsonFileSync(join(lockDir, 'owner.json'), null)
  if (!owner?.pid) return { alive: true, token: '' }
  if (owner.pid === process.pid) return { alive: true, token: owner.token || '' }
  try {
    process.kill(Number(owner.pid), 0)
    return { alive: true, token: owner.token || '' }
  } catch (err) {
    return { alive: err?.code === 'EPERM', token: owner.token || '' }
  }
}

function heartbeatMtimeMs(lockDir) {
  try { return fs.statSync(join(lockDir, 'heartbeat')).mtimeMs } catch {}
  try { return fs.statSync(join(lockDir, 'owner.json')).mtimeMs } catch {}
  try { return fs.statSync(lockDir).mtimeMs } catch { return 0 }
}

/**
 * Cross-process advisory mutex backed by an atomic directory creation.
 * - Heartbeats a file inside the lock dir while held so slow-but-live work is never broken.
 * - Breaks only when heartbeat is stale or owner process is dead, via atomic rename to tombstone.
 */
export async function withFileLock(lockDir, fn, { staleMs = 60000, timeoutMs = 15000 } = {}) {
  const parentDir = dirname(lockDir)
  fs.mkdirSync(dirname(lockDir), { recursive: true })
  const token = `${process.pid}-${randomBytes(8).toString('hex')}`
  const deadline = Date.now() + timeoutMs
  let acquired = false
  while (!acquired) {
    try {
      fs.mkdirSync(lockDir)
      try {
        writeJsonAtomicSync(join(lockDir, 'owner.json'), { pid: process.pid, token, at: Date.now() })
        fs.writeFileSync(join(lockDir, 'heartbeat'), String(Date.now()), 'utf8')
      } catch {}
      acquired = true
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let mtime = heartbeatMtimeMs(lockDir)
      const owner = lockOwnerAlive(lockDir)
      if (!owner.alive || (mtime > 0 && Date.now() - mtime > staleMs)) {
        // Atomically move the stale lock aside so we never delete another process's fresh lock.
        const tombstone = join(parentDir, `.stale-${basename(lockDir)}-${randomBytes(5).toString('hex')}`)
        try {
          fs.renameSync(lockDir, tombstone)
          try { fs.rmSync(tombstone, { recursive: true, force: true }) } catch {}
        } catch {
          // Another contender already moved it — retry acquisition cleanly.
        }
        continue
      }
      if (Date.now() > deadline) {
        throw new Error('操作正在由另一个进程执行（锁等待超时），请稍后重试')
      }
      await sleep(45 + Math.floor(Math.random() * 40))
    }
  }
  const heartbeatFile = join(lockDir, 'heartbeat')
  const heartbeatTimer = setInterval(() => {
    try {
      if (fs.existsSync(heartbeatFile)) fs.writeFileSync(heartbeatFile, String(Date.now()), 'utf8')
    } catch {}
  }, Math.max(200, Math.min(10000, Math.floor(staleMs / 3))))
  heartbeatTimer.unref?.()

  try {
    return await fn()
  } finally {
    clearInterval(heartbeatTimer)
    try {
      const owner = readJsonFileSync(join(lockDir, 'owner.json'), null)
      if (!owner?.token || owner.token === token) fs.rmSync(lockDir, { recursive: true, force: true })
    } catch {}
  }
}

export function maskSecret(value) {
  const text = String(value ?? '')
  if (!text) return ''
  if (text.length <= 10) return `${text.slice(0, 2)}${'*'.repeat(Math.max(4, text.length - 4))}${text.slice(-2)}`
  return `${text.slice(0, 6)}…${text.slice(-4)}`
}

export function toPosixPath(p) {
  return String(p).replace(/\\/g, '/')
}

export function canonicalJson(value) {
  const normalize = v => {
    if (Array.isArray(v)) return v.map(normalize)
    if (v && typeof v === 'object') {
      const out = {}
      for (const key of Object.keys(v).sort()) {
        if (v[key] !== undefined) out[key] = normalize(v[key])
      }
      return out
    }
    return v
  }
  return JSON.stringify(normalize(value))
}
