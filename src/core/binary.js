import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { arch, homedir, platform } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { execFileAsync } from './utils.js'
import { withFileLock } from './utils.js'
import { secureFilePermissions } from './system.js'

export class BinaryManager {
  constructor({ dataDir, fetchImpl = null }) {
    this.dataDir = dataDir
    this.managedDir = join(dataDir, 'bin')
    this.managedPath = join(this.managedDir, platform() === 'win32' ? 'cloudflared.exe' : 'cloudflared')
    this.fetchImpl = fetchImpl || globalThis.fetch
    this.versionCache = new Map() // file -> { mtimeMs, size, version }
  }

  candidatePaths(customPaths = []) {
    const exe = platform() === 'win32' ? 'cloudflared.exe' : 'cloudflared'
    const out = []
    for (const p of customPaths) if (p) out.push(String(p).trim())
    if (process.env.CLOUDFLARED_PATH) out.push(process.env.CLOUDFLARED_PATH)
    out.push(this.managedPath)
    if (platform() === 'win32') {
      out.push(
        'C:\\Program Files\\cloudflared\\cloudflared.exe',
        'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
        join(homedir(), '.cloudflared', 'cloudflared.exe'),
      )
    } else {
      out.push('/usr/local/bin/cloudflared', '/usr/bin/cloudflared', '/opt/homebrew/bin/cloudflared', join(homedir(), '.local', 'bin', 'cloudflared'))
    }
    const envPath = process.env.PATH ?? process.env.Path ?? ''
    const separator = platform() === 'win32' ? ';' : ':'
    const exts = platform() === 'win32'
      ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT').toLowerCase().split(';')
      : ['']
    for (const dir of envPath.split(separator)) {
      if (!dir || dir.includes('"')) continue
      for (const ext of exts) out.push(join(dir, platform() === 'win32' ? `cloudflared${ext}` : exe))
    }
    return [...new Set(out)]
  }

  readVersionSync(binPath) {
    try {
      const st = fs.statSync(binPath)
      const cached = this.versionCache.get(binPath)
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.version
      const out = execFileSync(binPath, ['--version'], { timeout: 6000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      const match = /cloudflared version\s+([^\s]+)/i.exec(String(out)) || /([0-9]{4}\.[0-9]+\.[0-9]+)/.exec(String(out))
      const version = match ? match[1] : String(out).trim().slice(0, 80)
      this.versionCache.set(binPath, { mtimeMs: st.mtimeMs, size: st.size, version })
      return version
    } catch {
      return ''
    }
  }

  find(customPaths = []) {
    const explicit = new Set((customPaths || []).filter(Boolean).map(p => String(p)))
    for (const candidate of this.candidatePaths(customPaths)) {
      try {
        if (!candidate || !fs.existsSync(candidate)) continue
        const st = fs.statSync(candidate)
        if (!st.isFile()) continue
        if (st.size < 1_000_000 && !explicit.has(candidate)) continue
        const version = this.readVersionSync(candidate)
        if (!version) continue
        const source = candidate === this.managedPath ? 'managed' : 'system'
        return { found: true, path: candidate, version, source, sizeBytes: st.size, modifiedAt: st.mtime.toISOString(), managedPath: this.managedPath }
      } catch {}
    }
    return { found: false, path: '', version: '', source: '', managedPath: this.managedPath }
  }

  selectAsset({ platformName = platform(), archName = arch() } = {}) {
    if (platformName === 'win32') {
      const name = archName === 'arm64' ? 'cloudflared-windows-arm64.exe' : archName === 'ia32' ? 'cloudflared-windows-386.exe' : 'cloudflared-windows-amd64.exe'
      return { asset: name, kind: 'exe', outName: 'cloudflared.exe' }
    }
    if (platformName === 'darwin') {
      const name = archName === 'arm64' ? 'cloudflared-darwin-arm64.tgz' : 'cloudflared-darwin-amd64.tgz'
      return { asset: name, kind: 'tgz', outName: 'cloudflared' }
    }
    const name = archName === 'arm64' ? 'cloudflared-linux-arm64' : archName === '386' || archName === 'ia32' ? 'cloudflared-linux-386' : 'cloudflared-linux-amd64'
    return { asset: name, kind: 'bin', outName: 'cloudflared' }
  }

  async downloadToFile(url, destFile, onProgress) {
    const response = await this.fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(180_000),
      headers: { 'User-Agent': 'cf-tunnel-studio/1.0' },
    })
    if (!response.ok || !response.body) {
      throw new Error(`下载失败 HTTP ${response.status}`)
    }
    const total = Number(response.headers.get('content-length') || 0)
    const out = fs.createWriteStream(destFile, { flags: 'w' })
    let received = 0
    try {
      const reader = response.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        received += value.byteLength
        if (!out.write(Buffer.from(value))) {
          await new Promise(resolve => out.once('drain', resolve))
        }
        onProgress({ bytes: received, total, percent: total ? Math.min(99, Math.round((received / total) * 100)) : 0 })
      }
      await new Promise((resolve, reject) => {
        out.end(err => (err ? reject(err) : resolve()))
      })
    } catch (error) {
      out.destroy()
      throw error
    }
    return received
  }

  async install({ mirror = '', force = false, onProgress = () => {}, verifySignature = true } = {}) {
    return withFileLock(join(this.dataDir, 'locks', 'binary-install.lock'), () => this._installInner({ mirror, force, onProgress, verifySignature }), {
      staleMs: 300_000,
      timeoutMs: 300_000,
    })
  }

  async _installInner({ mirror = '', force = false, onProgress = () => {}, verifySignature = true } = {}) {
    if (!force && fs.existsSync(this.managedPath)) {
      const version = this.readVersionSync(this.managedPath)
      if (version) {
        onProgress({ step: 'verify', percent: 100, message: `已安装受管 cloudflared（${version}）` })
        return { installed: false, reused: true, ...this.find() }
      }
    }
    fs.mkdirSync(this.managedDir, { recursive: true })
    const { asset, kind, outName } = this.selectAsset()
    const githubUrl = `https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`
    const urls = []
    const m = String(mirror || '').trim()
    if (m) {
      if (m.includes('{url}')) urls.push(m.replaceAll('{url}', githubUrl))
      else if (m.startsWith('http') && m.includes('cloudflared-')) urls.push(m)
      else urls.push(`${m.replace(/\/+$/, '')}/${githubUrl}`)
    }
    urls.push(githubUrl, `https://gh-proxy.com/${githubUrl}`)
    // Official GitHub is always tried; gh-proxy is ONLY used when the user explicitly configures a mirror.
    const candidatesRaw = m ? [...urls, `https://gh-proxy.com/${githubUrl}`] : [githubUrl]
    const uniqueUrls = [...new Set(candidatesRaw)]

    const finalPath = join(this.managedDir, outName)
    const tmpPath = join(this.managedDir, `.download-${process.pid}-${Date.now()}.${kind === 'tgz' ? 'tgz' : 'bin'}`)
    const errors = []
    for (const url of uniqueUrls) {
      try {
        const hostLabel = new URL(url).host
        onProgress({ step: 'download', percent: 1, message: `正在从 ${hostLabel} 下载 cloudflared…` })
        await this.downloadToFile(url, tmpPath, info => {
          onProgress({
            step: 'download',
            percent: Math.max(1, Math.min(95, info.percent)),
            message: `正在下载 cloudflared：${(info.bytes / 1024 / 1024).toFixed(1)} MB${info.total ? ` / ${(info.total / 1024 / 1024).toFixed(1)} MB` : ''}`,
          })
        })
        const size = fs.statSync(tmpPath).size
        if (size < 4_000_000) throw new Error(`下载文件体积异常（${size} 字节）`)

        onProgress({ step: 'extract', percent: 96, message: '正在校验并安装二进制…' })
        let staged = tmpPath
        if (kind === 'tgz') {
          const extractDir = join(this.managedDir, `.extract-${process.pid}-${Date.now()}`)
          fs.mkdirSync(extractDir, { recursive: true })
          await execFileAsync('tar', ['-xzf', tmpPath, '-C', extractDir], { timeoutMs: 30000 })
          staged = join(extractDir, 'cloudflared')
          if (!fs.existsSync(staged)) throw new Error('压缩包内未找到 cloudflared')
        }
        await secureFilePermissions(staged).catch(() => {})
        try { fs.chmodSync(staged, 0o755) } catch {}

        // Verify Cloudflare Authenticode signature on Windows BEFORE executing the binary.
        if (platform() === 'win32' && verifySignature !== false) {
          onProgress({ step: 'verify-signature', percent: 97, message: '正在验证 Cloudflare 代码签名…' })
          const escaped = staged.replace(/'/g, "''")
          const sigScript = `$s = Get-AuthenticodeSignature -LiteralPath '${escaped}'; if ($s.Status -eq 'Valid' -and $s.SignerCertificate -and $s.SignerCertificate.Subject -match 'Cloudflare') { 'SIG_OK' } else { Write-Error ('Invalid signature status: ' + $s.Status) }`
          try {
            const sigRes = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', sigScript], { timeoutMs: 30000 })
            if (!sigRes.stdout.includes('SIG_OK')) throw new Error('签名验证未返回通过标记')
          } catch (sigErr) {
            throw new Error(`下载的 cloudflared 代码签名验证未通过（已拒绝安装与执行）：${sigErr.message}`)
          }
        }

        if (fs.existsSync(finalPath)) {
          const oldPath = `${finalPath}.old-${Date.now()}`
          fs.renameSync(finalPath, oldPath)
        }
        fs.renameSync(staged, finalPath)
        if (platform() !== 'win32') fs.chmodSync(finalPath, 0o755)
        try { fs.rmSync(tmpPath, { force: true }) } catch {}

        const version = this.readVersionSync(finalPath)
        if (!version) throw new Error('下载后的 cloudflared --version 校验失败')
        onProgress({ step: 'done', percent: 100, message: `cloudflared ${version} 安装完成` })
        const info = this.find()
        return { installed: true, reused: false, path: finalPath, version, ...info }
      } catch (error) {
        errors.push(`${new URL(url).host}: ${error?.message || String(error)}`)
      } finally {
        try { if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true }) } catch {}
      }
    }
    throw new Error(`cloudflared 下载失败（已尝试 ${uniqueUrls.length} 个源）：${errors.join('；')}`)
  }

  async validateIngressConfig(binaryPath, configPath) {
    const res = await execFileAsync(binaryPath, ['tunnel', '--config', configPath, 'ingress', 'validate'], {
      timeoutMs: 15000,
      allowNonZero: true,
    })
    const output = `${res.stdout}\n${res.stderr}`.trim()
    return { ok: res.code === 0, output }
  }
}
