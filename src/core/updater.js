import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { platform } from 'node:os'
import { execFileAsync, sha256Hex, writeJsonAtomicSync } from './utils.js'
import { APP_VERSION } from './constants.js'

export const DEFAULT_UPDATE_REPO = 'donttemos/cft-studio-dsh'

export function normalizeRepo(repo) {
  const raw = String(repo || '').trim() || DEFAULT_UPDATE_REPO
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw) || raw.includes('..')) {
    throw new Error('GitHub 仓库名格式不正确，应为 owner/repo（例如 donttemos/cft-studio-dsh）')
  }
  return raw
}

function parseSemverParts(v) {
  const clean = String(v || '').trim().replace(/^v/i, '').split('+')[0]
  const [core, pre] = clean.split('-')
  const nums = core.split('.').map(n => Number.parseInt(n, 10) || 0)
  return { nums: [nums[0] || 0, nums[1] || 0, nums[2] || 0], pre: pre ? pre.split('.') : null }
}

/** Compare two semver-ish strings: <0, 0, >0. A prerelease is older than its release. */
export function compareSemver(a, b) {
  const pa = parseSemverParts(a)
  const pb = parseSemverParts(b)
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i]
  }
  if (!pa.pre && !pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i++) {
    if (i >= pa.pre.length) return -1
    if (i >= pb.pre.length) return 1
    const sa = pa.pre[i]
    const sb = pb.pre[i]
    const na = /^\d+$/.test(sa)
    const nb = /^\d+$/.test(sb)
    if (na && nb) { if (Number(sa) !== Number(sb)) return Number(sa) - Number(sb); continue }
    if (na !== nb) return na ? -1 : 1
    if (sa !== sb) return sa < sb ? -1 : 1
  }
  return 0
}

export function classifyAsset(name) {
  const n = String(name || '')
  if (/SHA256SUMS\.txt$/i.test(n)) return 'checksums'
  if (/\.tgz$/i.test(n)) return 'plugin-tgz'
  if (/source.*\.zip$/i.test(n)) return 'source-zip'
  if (/standalone.*\.zip$/i.test(n) || /\.zip$/i.test(n)) return 'standalone-zip'
  return 'other'
}

export function chooseRecommendedAsset(assets, surface = 'standalone') {
  const list = (assets || []).filter(a => a.kind !== 'checksums' && a.kind !== 'other')
  const prefer = surface === 'dsh' ? 'plugin-tgz' : (platform() === 'win32' ? 'standalone-zip' : 'plugin-tgz')
  return (list.find(a => a.kind === prefer) || list[0] || null)?.name || ''
}

function isAllowedAssetUrl(u, apiBase) {
  try {
    const url = new URL(String(u || ''))
    if (url.protocol === 'https:' && (url.hostname === 'github.com' || url.hostname === 'api.github.com')) return true
    // Only allow loopback HTTP asset URLs in tests when apiBase itself points to loopback HTTP.
    const base = new URL(apiBase)
    if (base.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(base.hostname) && url.origin === base.origin) return true
  } catch {}
  return false
}

export function validateApiBase(apiBase) {
  const base = String(apiBase || 'https://api.github.com').trim().replace(/\/+$/, '')
  const u = new URL(base)
  const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) {
    throw new Error('GitHub API 地址必须使用 HTTPS（仅本地测试允许回环 HTTP）')
  }
  return base
}

export async function fetchGitHubLatestRelease({ repo = DEFAULT_UPDATE_REPO, apiBase = 'https://api.github.com', currentVersion = APP_VERSION, fetchImpl = globalThis.fetch } = {}) {
  const safeRepo = normalizeRepo(repo)
  const base = validateApiBase(apiBase)
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'cf-tunnel-studio-updater', 'X-GitHub-Api-Version': '2022-11-28' }

  const getJson = async url => {
    const r = await fetchImpl(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(20_000) })
    const remaining = r.headers?.get?.('x-ratelimit-remaining')
    const text = await r.text()
    if (!r.ok) {
      const rateHint = r.status === 403 && remaining === '0' ? '（GitHub API 匿名请求已达 60 次/小时限额，请稍后再试或直接打开浏览器访问 Release 页面）' : ''
      return { ok: false, status: r.status, rateRemaining: remaining, error: `GitHub 接口返回 HTTP ${r.status}${rateHint}` }
    }
    try { return { ok: true, data: JSON.parse(text) } } catch { return { ok: false, status: 502, error: 'GitHub 返回了非 JSON 内容' } }
  }

  let rel = null
  const latestRes = await getJson(`${base}/repos/${safeRepo}/releases/latest`)
  if (latestRes.ok) {
    rel = latestRes.data
  } else if (latestRes.status === 404) {
    const listRes = await getJson(`${base}/repos/${safeRepo}/releases?per_page=10`)
    if (!listRes.ok) {
      if (listRes.status === 404) throw new Error(`GitHub 仓库 ${safeRepo} 不存在，或尚未创建任何 Release 版本（可点击「浏览器打开 Release 页」手动查看）`)
      throw new Error(listRes.error)
    }
    const candidates = Array.isArray(listRes.data) ? listRes.data.filter(r => r && !r.draft) : []
    if (!candidates.length) throw new Error(`GitHub 仓库 ${safeRepo} 暂未发布任何 Release 版本`)
    // Prefer a stable non-prerelease from list if available, otherwise newest entry.
    rel = candidates.find(r => !r.prerelease) || candidates[0]
  } else {
    throw new Error(latestRes.error || '查询 GitHub Release 失败')
  }

  if (!rel || !rel.tag_name) throw new Error('未从 GitHub Release 响应中解析到版本号（tag_name）')
  const tagName = String(rel.tag_name)
  const versionOnly = tagName.replace(/^v/i, '')
  const releaseUrl = /^https:\/\/github\.com\//i.test(String(rel.html_url || ''))
    ? String(rel.html_url)
    : `https://github.com/${safeRepo}/releases/tag/${encodeURIComponent(tagName)}`

  const assets = (Array.isArray(rel.assets) ? rel.assets : [])
    .map(a => ({
      name: String(a.name || ''),
      size: Number(a.size || 0),
      kind: classifyAsset(a.name),
      browserDownloadUrl: String(a.browser_download_url || ''),
    }))
    .filter(a => a.name && isAllowedAssetUrl(a.browserDownloadUrl, base))

  return {
    repo: safeRepo,
    apiBase: base,
    currentVersion: String(currentVersion || '').replace(/^v/i, ''),
    latestVersion: versionOnly,
    tagName,
    updateAvailable: compareSemver(versionOnly, currentVersion) > 0,
    isPrerelease: Boolean(rel.prerelease),
    releaseName: String(rel.name || tagName),
    releaseUrl,
    publishedAt: String(rel.published_at || ''),
    notes: String(rel.body || '').slice(0, 2000),
    assets,
    recommendedAssetName: chooseRecommendedAsset(assets, ''),
    fetchedAtMs: Date.now(),
  }
}

export function parseSha256Sums(text) {
  const map = new Map()
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line)
    if (m) map.set(path.basename(m[2].trim()), m[1].toLowerCase())
  }
  return map
}

function hashFileStream(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    const s = fs.createReadStream(filePath)
    s.on('data', d => h.update(d))
    s.on('error', reject)
    s.on('end', () => resolve(h.digest('hex')))
  })
}

async function extractZipArchive(zipPath, destDir) {
  fs.rmSync(destDir, { recursive: true, force: true })
  fs.mkdirSync(destDir, { recursive: true })
  if (platform() === 'win32') {
    // Use ZipArchive entry-by-entry extraction with Zip Slip protection: avoids the
    // Windows PowerShell 5.1 Expand-Archive 3-arg overload bug on .NET Framework 4.8.
    const q = s => `'${String(s).replace(/'/g, "''")}'`
    const ps = [
      `$ErrorActionPreference = 'Stop'`,
      `Add-Type -AssemblyName System.IO.Compression.FileSystem`,
      `$destFull = [System.IO.Path]::GetFullPath(${q(destDir)}).TrimEnd([System.IO.Path]::DirectorySeparatorChar)`,
      `$zip = [System.IO.Compression.ZipFile]::OpenRead(${q(zipPath)})`,
      `try {`,
      `  foreach ($entry in $zip.Entries) {`,
      `    $rel = $entry.FullName.Replace('/', [System.IO.Path]::DirectorySeparatorChar)`,
      `    $target = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($destFull, $rel))`,
      `    if (-not $target.StartsWith($destFull + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) { throw "Zip entry escapes target dir: $($entry.FullName)" }`,
      `    if ([string]::IsNullOrEmpty($entry.Name)) { [void][System.IO.Directory]::CreateDirectory($target) }`,
      `    else { [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($target)); [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true) }`,
      `  }`,
      `} finally { $zip.Dispose() }`,
    ].join('\n')
    const encoded = Buffer.from(ps, 'utf16le').toString('base64')
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { timeoutMs: 120_000, allowNonZero: false })
  } else {
    // bsdtar / GNU tar also extracts .zip; run with --no-same-owner where supported via simple extraction.
    await execFileAsync('tar', ['-xf', zipPath, '-C', destDir], { timeoutMs: 120_000, allowNonZero: false })
  }
  return destDir
}

/**
 * Fetch with bounded retries + linear backoff. Node's built-in undici fetch has a hardcoded
 * ~10s TCP connect timeout; on slow/unstable routes to github.com a single attempt can fail
 * during handshake while the next fresh connection succeeds quickly.
 */
async function fetchWithRetry(fetchImpl, url, options = {}, { retries = 3, onRetry } = {}) {
  let lastErr = null
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const r = await fetchImpl(url, options)
      if (r.status >= 500 && attempt < retries) {
        lastErr = new Error(`HTTP ${r.status}`)
        onRetry && onRetry(attempt, lastErr.message)
        await new Promise(res => setTimeout(res, 1200 * attempt))
        continue
      }
      return r
    } catch (err) {
      lastErr = err
      if (attempt < retries) {
        const msg = String(err?.message || err)
        onRetry && onRetry(attempt, msg)
        await new Promise(res => setTimeout(res, 1400 * attempt))
        continue
      }
    }
  }
  throw lastErr || new Error('网络请求失败')
}

/**
 * Download one asset selected BY NAME from a verified GitHub release manifest.
 * - Verifies SHA-256 against the release's SHA256SUMS.txt when available (deletes file on mismatch).
 * - Writes a non-secret `.meta.json` receipt next to the file.
 * - Extracts standalone .zip into a versioned isolated folder only when `extract` is enabled (default for standalone zip).
 * - verifyOnly=true re-verifies an already downloaded local file against SHA256SUMS without re-downloading it.
 */
export async function downloadReleaseAsset({ release, assetName = '', fetchImpl = globalThis.fetch, updatesRoot, surface = 'standalone', extract = undefined, verifyOnly = false, onProgress = () => {} }) {
  if (!release || !Array.isArray(release.assets)) throw new Error('缺少有效的 GitHub Release 清单')
  const cleanName = String(assetName || release.recommendedAssetName || chooseRecommendedAsset(release.assets, surface) || '').trim()
  const asset = release.assets.find(a => a.name === cleanName)
  if (!asset) throw new Error(`该更新资产不存在于 GitHub Release ${release.tagName} 中：${cleanName || '(空)'}。可选资产：${release.assets.map(a => a.name).join(', ')}`)
  if (asset.kind === 'checksums') throw new Error('请下载具体的更新包（ZIP 或 TGZ），而不是仅下载校验清单')
  if (!isAllowedAssetUrl(asset.browserDownloadUrl, release.apiBase)) throw new Error('更新包下载链接不在允许的域名白名单内，已拒绝下载')

  const versionDirName = `v${String(release.versionOnly || release.latestVersion || release.tagName).replace(/^v/i, '')}`.replace(/[^A-Za-z0-9._-]/g, '_')
  const targetDir = path.resolve(updatesRoot, versionDirName)
  const relCheck = path.relative(path.resolve(updatesRoot), targetDir)
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw new Error('更新目录路径越界')
  fs.mkdirSync(targetDir, { recursive: true })

  onProgress({ percent: 3, step: 'checksums', message: '正在获取 Release 的 SHA256SUMS 校验清单…' })
  const sumsAsset = release.assets.find(a => a.kind === 'checksums')
  let sumsMap = new Map()
  let sumsFetched = false
  let sumsError = ''
  if (sumsAsset) {
    try {
      const r = await fetchWithRetry(fetchImpl, sumsAsset.browserDownloadUrl, { headers: { 'User-Agent': 'cf-tunnel-studio-updater' }, redirect: 'follow', signal: AbortSignal.timeout(45_000) }, {
        retries: 3,
        onRetry: (attempt) => onProgress({ percent: 3 + attempt, message: `SHA256 校验清单连接超时，自动重试（第 ${attempt}/2 次）…` }),
      })
      if (r.ok) {
        sumsMap = parseSha256Sums(await r.text())
        sumsFetched = true
      } else {
        sumsError = `HTTP ${r.status}`
      }
    } catch (err) {
      sumsError = String(err?.message || err)
    }
  }
  const expectedHash = sumsMap.get(asset.name) || ''

  const destFile = path.join(targetDir, path.basename(asset.name))

  if (verifyOnly) {
    if (!fs.existsSync(destFile)) throw new Error('本地尚未下载该更新包文件，请先点击「下载更新包」')
    onProgress({ percent: 85, step: 'verify', message: '正在重新计算本地已下载文件的 SHA-256…' })
    const localHash = await hashFileStream(destFile)
    const ok = Boolean(expectedHash && expectedHash === localHash.toLowerCase())
    if (expectedHash && !ok) {
      try { fs.rmSync(destFile, { force: true }) } catch {}
      throw new Error(`本地文件 SHA-256 校验失败（期望 ${expectedHash.slice(0, 16)}…，实际 ${localHash.slice(0, 16)}…），已删除不匹配文件，请重新下载`)
    }
    const warning = ok ? '' : (sumsFetched ? 'SHA256SUMS 中未列出该文件，未做哈希比对' : `获取 SHA256SUMS 校验清单失败（${sumsError || '网络异常'}），暂未确认哈希`)
    let prevMeta = null
    try { prevMeta = JSON.parse(fs.readFileSync(`${destFile}.meta.json`, 'utf8')) } catch {}
    const meta = {
      version: release.latestVersion,
      tagName: release.tagName,
      repo: release.repo,
      assetName: asset.name,
      filePath: destFile,
      sizeBytes: fs.statSync(destFile).size,
      sha256: localHash,
      sha256Verified: ok,
      checksumWarning: warning,
      extractedDir: prevMeta?.extractedDir && fs.existsSync(prevMeta.extractedDir) ? prevMeta.extractedDir : '',
      releaseUrl: release.releaseUrl,
      downloadedAt: prevMeta?.downloadedAt || new Date().toISOString(),
      verifiedAt: new Date().toISOString(),
    }
    try { writeJsonAtomicSync(`${destFile}.meta.json`, meta) } catch {}
    onProgress({ percent: 100, step: 'done', message: ok ? 'SHA-256 重新校验通过' : warning })
    return meta
  }

  let received = 0
  for (let downloadAttempt = 1; downloadAttempt <= 2; downloadAttempt++) {
    onProgress({ percent: 8, step: 'download', message: downloadAttempt === 1 ? `开始下载 ${asset.name}（${(asset.size / 1024 / 1024).toFixed(2)} MB）…` : `下载连接失败，正在第 2 次尝试下载 ${asset.name}…` })
    const partTmp = `${destFile}.${process.pid}.${downloadAttempt}.part`
    try {
      const response = await fetchWithRetry(fetchImpl, asset.browserDownloadUrl, {
        headers: { 'User-Agent': 'cf-tunnel-studio-updater' },
        redirect: 'follow',
        signal: AbortSignal.timeout(300_000),
      }, { retries: 3, onRetry: (attempt) => onProgress({ percent: 8, message: `GitHub 下载连接超时，自动重试连接（第 ${attempt}/2 次）…` }) })
      if (!response.ok || !response.body) throw new Error(`下载更新包失败：HTTP ${response.status}`)
      const total = Number(response.headers?.get?.('content-length') || asset.size || 0)
      const out = fs.createWriteStream(partTmp, { flags: 'w' })
      received = 0
      try {
        const reader = response.body.getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          received += value.byteLength
          if (!out.write(Buffer.from(value))) await new Promise(r => out.once('drain', r))
          const pct = total ? Math.min(88, 8 + Math.round((received / total) * 80)) : 50
          onProgress({ percent: pct, step: 'download', message: `正在下载 ${asset.name}：${(received / 1024 / 1024).toFixed(1)} MB / ${total ? (total / 1024 / 1024).toFixed(1) + ' MB' : '未知大小'}（${pct}%）` })
        }
        await new Promise((resolve, reject) => out.end(err => (err ? reject(err) : resolve())))
      } catch (error) {
        out.destroy()
        throw error
      }
      fs.renameSync(partTmp, destFile)
      break
    } catch (error) {
      try { if (fs.existsSync(partTmp)) fs.rmSync(partTmp, { force: true }) } catch {}
      if (downloadAttempt === 2 || /HTTP 40[134]/.test(String(error?.message || error))) {
        throw new Error(`下载更新包中断：${String(error?.message || error)}`)
      }
    }
  }

  onProgress({ percent: 91, step: 'verify', message: '正在计算下载包的 SHA-256 哈希进行校验…' })
  const actualHash = await hashFileStream(destFile)
  const sha256Verified = Boolean(expectedHash && expectedHash === actualHash.toLowerCase())
  if (expectedHash && !sha256Verified) {
    try { fs.rmSync(destFile, { force: true }) } catch {}
    throw new Error(`SHA-256 校验失败！期望 ${expectedHash.slice(0, 16)}…，实际 ${actualHash.slice(0, 16)}…。已删除下载文件，未写入安装目录。`)
  }

  let extractedDir = ''
  const shouldExtract = extract !== undefined ? Boolean(extract) : asset.kind === 'standalone-zip'
  if (shouldExtract && asset.kind !== 'plugin-tgz' && /\.zip$/i.test(asset.name)) {
    onProgress({ percent: 95, step: 'extract', message: '校验通过，正在解压独立版更新包到隔离目录…' })
    const extDir = path.join(targetDir, 'extracted')
    await extractZipArchive(destFile, extDir)
    extractedDir = extDir
  }

  const meta = {
    version: release.latestVersion,
    tagName: release.tagName,
    repo: release.repo,
    assetName: asset.name,
    filePath: destFile,
    sizeBytes: received,
    sha256: actualHash,
    sha256Verified,
    checksumWarning: sha256Verified ? '' : (sumsFetched ? 'SHA256SUMS 中未列出该资产文件，未做哈希比对' : `未能获取 Release 的 SHA256SUMS 校验清单（${sumsError || '网络超时'}），未做哈希比对；可点击「重新校验 SHA-256」重试`),
    extractedDir,
    releaseUrl: release.releaseUrl,
    downloadedAt: new Date().toISOString(),
  }
  try { writeJsonAtomicSync(`${destFile}.meta.json`, meta) } catch {}

  onProgress({ percent: 100, step: 'done', message: sha256Verified ? '更新包下载完成并通过 SHA-256 校验' : '更新包下载完成（SHA-256 尚未确认，可点击重新校验）' })
  return meta
}
