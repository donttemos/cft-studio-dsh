import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { secureFilePermissions } from './system.js'
import { readJsonFileSync, withFileLock, writeJsonAtomicSync, writeFileAtomicSync } from './utils.js'

const DPAPI_ENTROPY = 'cf-tunnel-studio-v1'
const PROTECT_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Security',
  `$entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
  '$raw = [Console]::In.ReadToEnd().Trim()',
  '$plain = [Convert]::FromBase64String($raw)',
  '$enc = [Security.Cryptography.ProtectedData]::Protect($plain, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($enc))',
].join('; ')

const UNPROTECT_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Security',
  `$entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
  '$raw = [Console]::In.ReadToEnd().Trim()',
  '$enc = [Convert]::FromBase64String($raw)',
  '$plain = [Security.Cryptography.ProtectedData]::Unprotect($enc, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($plain))',
].join('; ')

function runPowerShellStdin(script, inputText, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        try { child.kill() } catch {}
        reject(new Error('DPAPI 调用超时'))
      }
    }, timeoutMs)
    timer.unref?.()
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0 && stdout.trim()) resolve(stdout.trim())
      else reject(new Error(stderr.trim() || `DPAPI PowerShell 退出码 ${code}`))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(String(inputText))
  })
}

async function dpapiProtect(plain) {
  return runPowerShellStdin(PROTECT_SCRIPT, Buffer.from(plain, 'utf8').toString('base64'))
}

async function dpapiUnprotect(encoded) {
  const b64 = await runPowerShellStdin(UNPROTECT_SCRIPT, encoded)
  return Buffer.from(b64, 'base64').toString('utf8')
}

/**
 * Secret store shared by the standalone app and DSH plugin.
 * - Windows: current-user DPAPI encrypted blob per secret on disk.
 * - Fallback (non-Windows or DPAPI unavailable): AES-256-GCM with a 0600 key file.
 * - Optional DSH credentialAdapter mirrors reads/writes to ctx.credentials.
 * Values are cached in memory after first read so status polls never spawn PowerShell.
 */
export class SecretStore {
  constructor({ dataDir, credentialAdapter = null }) {
    if (!dataDir) throw new Error('SecretStore 需要 dataDir')
    this.dataDir = dataDir
    this.dir = join(dataDir, 'secrets')
    this.keyFile = join(this.dir, '.aes-key')
    this.credentialAdapter = credentialAdapter
    this.cache = new Map()
    fs.mkdirSync(this.dir, { recursive: true })
  }

  fileFor(key) {
    return join(this.dir, `${crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 40)}.sec`)
  }

  async aesKey() {
    return withFileLock(join(this.dir, 'aes-key.lock'), async () => {
      const existing = readJsonFileSync(this.keyFile, null)
      if (existing?.key) return Buffer.from(existing.key, 'base64')
      const key = crypto.randomBytes(32)
      writeJsonAtomicSync(this.keyFile, { key: key.toString('base64'), createdAt: new Date().toISOString() })
      await secureFilePermissions(this.keyFile)
      return key
    }, { staleMs: 30000, timeoutMs: 15000 })
  }

  async encryptToDisk(value) {
    // Try DPAPI on Windows on every write (never permanently disable on a transient error);
    // fall back to AES-GCM for this blob only. decryptFromDisk detects format by prefix.
    if (process.platform === 'win32') {
      try {
        const blob = await dpapiProtect(value)
        return `dpapi:v1:${blob}`
      } catch {}
    }
    const key = await this.aesKey()
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
    const enc = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return `aes:v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`
  }

  async decryptFromDisk(payload) {
    const text = String(payload || '').trim()
    if (text.startsWith('dpapi:v1:')) {
      return dpapiUnprotect(text.slice('dpapi:v1:'.length))
    }
    if (text.startsWith('aes:v1:')) {
      const [, , ivB64, tagB64, dataB64] = text.split(':')
      const key = await this.aesKey()
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'))
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
      const dec = Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()])
      return dec.toString('utf8')
    }
    throw new Error('无法识别的密钥存储格式')
  }

  async get(key) {
    const name = String(key)
    const file = this.fileFor(name)
    let mtimeMs = null
    try {
      mtimeMs = fs.statSync(file).mtimeMs
    } catch {
      mtimeMs = null // file absent
    }
    const cached = this.cache.get(name)
    // Cache is valid only while the backing file exists and mtime is unchanged.
    if (cached && mtimeMs !== null && cached.mtimeMs === mtimeMs) return cached.value
    this.cache.delete(name)

    if (mtimeMs !== null) {
      try {
        const raw = fs.readFileSync(file, 'utf8').trim()
        const value = await this.decryptFromDisk(raw)
        if (value) {
          this.cache.set(name, { value, mtimeMs })
          return value
        }
      } catch {
        // Concurrent write or format mismatch: fall through to adapter / empty.
      }
    }
    if (this.credentialAdapter?.get) {
      try {
        const value = await this.credentialAdapter.get(name)
        if (value) {
          this.cache.set(name, { value, mtimeMs: -1 })
          return value
        }
      } catch {}
    }
    return ''
  }

  async set(key, value) {
    const name = String(key)
    const text = String(value ?? '').trim()
    if (!text) throw new Error('密钥值不能为空（如需删除请调用 clear）')
    const encrypted = await this.encryptToDisk(text)
    writeFileAtomicSync(this.fileFor(name), `${encrypted}\n`, 'utf8')
    await secureFilePermissions(this.fileFor(name))
    let mtimeMs = null
    try { mtimeMs = fs.statSync(this.fileFor(name)).mtimeMs } catch {}
    this.cache.set(name, { value: text, mtimeMs })
    if (this.credentialAdapter?.set) {
      try { await this.credentialAdapter.set(name, text) } catch {}
    }
    return { saved: true }
  }

  async delete(key) {
    const name = String(key)
    this.cache.delete(name)
    try { fs.rmSync(this.fileFor(name), { force: true }) } catch {}
    if (this.credentialAdapter?.delete) {
      try { await this.credentialAdapter.delete(name) } catch {}
    }
    return { deleted: true }
  }

  hasOnDisk(key) {
    return fs.existsSync(this.fileFor(key))
  }
}
