import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { TunnelEngine } from '../src/core/engine.js'
import { compareSemver, parseSha256Sums } from '../src/core/updater.js'
import { createMcpMessageHandler } from '../src/mcp-server.mjs'
import { APP_VERSION } from '../src/core/constants.js'

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

/**
 * Start a local mock GitHub HTTP server serving /repos/o/r/releases/latest and asset downloads.
 */
async function startMockGithub(t, opts = {}) {
  const pluginBytes = Buffer.from(`FAKE_PLUGIN_TGZ_PAYLOAD_${opts.payloadTag || '1.1.0'}`)
  const sumsText = `${sha256(pluginBytes)}  cft-studio-dsh-1.1.0.tgz\n${sha256(opts.zipBytes || Buffer.from('zip'))}  cf-tunnel-studio-standalone-v1.1.0-win-x64.zip\n`
  let origin = ''

  const releasePayload = () => ({
    tag_name: opts.tag || 'v9.9.9',
    name: opts.name || 'CF Tunnel Studio v9.9.9',
    html_url: 'https://github.com/donttemos/cft-studio-dsh/releases/tag/' + (opts.tag || 'v9.9.9'),
    body: '## 更新说明\n- 测试更新内容\n- 包含 MCP 更新工具',
    published_at: '2027-01-02T00:00:00Z',
    prerelease: false,
    assets: [
      {
        name: 'cft-studio-dsh-1.1.0.tgz',
        size: pluginBytes.length,
        browser_download_url: `${origin}/dl/cft-studio-dsh-1.1.0.tgz`,
      },
      {
        name: 'cf-tunnel-studio-standalone-v1.1.0-win-x64.zip',
        size: (opts.zipBytes || Buffer.from('zip')).length,
        browser_download_url: `${origin}/dl/cf-tunnel-studio-standalone-v1.1.0-win-x64.zip`,
      },
      {
        name: 'SHA256SUMS.txt',
        size: Buffer.byteLength(sumsText),
        browser_download_url: `${origin}/dl/SHA256SUMS.txt`,
      },
    ],
  })

  let hits = { release: 0, downloads: 0 }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    res.setHeader('Content-Type', 'application/json')
    if (u.pathname === '/repos/donttemos/cft-studio-dsh/releases/latest') {
      hits.release++
      if (opts.failStatus) { res.statusCode = opts.failStatus; if (opts.failStatus === 403) res.setHeader('x-ratelimit-remaining', '0'); res.end(JSON.stringify({ message: 'rate limited' })); return }
      res.end(JSON.stringify(releasePayload()))
      return
    }
    if (u.pathname === '/dl/cft-studio-dsh-1.1.0.tgz') {
      hits.downloads++
      res.setHeader('Content-Type', 'application/octet-stream')
      const body = opts.corruptPlugin ? Buffer.from('CORRUPTED_BYTES_DIFFERENT_FROM_SUM') : pluginBytes
      res.end(body)
      return
    }
    if (u.pathname === '/dl/cf-tunnel-studio-standalone-v1.1.0-win-x64.zip') {
      hits.downloads++
      res.setHeader('Content-Type', 'application/zip')
      res.end(opts.zipBytes || Buffer.from('zip'))
      return
    }
    if (u.pathname === '/dl/SHA256SUMS.txt') {
      res.setHeader('Content-Type', 'text/plain')
      res.end(sumsText)
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  origin = `http://127.0.0.1:${server.address().port}`
  t.after(() => { try { server.closeAllConnections?.() } catch {}; server.close() })
  return { apiBase: origin, origin, hits, sumsText }
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  return dir
}

test('semver comparison handles tags, minor/patch increments and prereleases', () => {
  assert.ok(compareSemver('1.1.0', '1.0.0') > 0)
  assert.ok(compareSemver('v1.0.1', '1.0.0') > 0)
  assert.equal(compareSemver('v1.0.0', '1.0.0'), 0)
  assert.ok(compareSemver('1.0.0', '1.0.1') < 0)
  assert.ok(compareSemver('1.10.0', '1.9.9') > 0)
  assert.ok(compareSemver('1.1.0-beta.1', '1.1.0') < 0)
  assert.ok(compareSemver('1.1.0-beta.2', '1.1.0-beta.1') > 0)
})

test('checkUpdate queries GitHub Releases, caches results, and reports assets and recommendation', async t => {
  const dataDir = makeTempDir(t, 'cfts-upd-data-')
  const mock = await startMockGithub(t)
  const engine = new TunnelEngine({ dataDir, surface: 'standalone', fetchImpl: globalThis.fetch })
  await engine.init({ autoStart: false, startWatchdog: false })
  t.after(() => engine.dispose({ keepTunnels: false }))

  const r1 = await engine.checkUpdate({ apiBase: mock.apiBase })
  assert.equal(r1.currentVersion, APP_VERSION)
  assert.equal(r1.latestVersion, '9.9.9')
  assert.equal(r1.updateAvailable, true)
  assert.equal(r1.recommendedAssetName, 'cf-tunnel-studio-standalone-v1.1.0-win-x64.zip')
  assert.equal(r1.assets.length, 3)
  assert.ok(r1.assets.every(a => a.name && a.browserDownloadUrl))

  const r2 = await engine.checkUpdate({ apiBase: mock.apiBase })
  assert.equal(r2.cached, true)
  assert.equal(mock.hits.release, 1, 'cache avoids redundant GitHub API calls')

  const r3 = await engine.checkUpdate({ apiBase: mock.apiBase, force: true })
  assert.equal(r3.cached, undefined)
  assert.equal(mock.hits.release, 2, 'force=true bypasses cache')
})

test('downloadUpdate downloads asset, verifies SHA-256 against SHA256SUMS.txt, writes receipt and blocks arbitrary URLs/names', async t => {
  const dataDir = makeTempDir(t, 'cfts-upd-dl-')
  const mock = await startMockGithub(t)
  const engine = new TunnelEngine({ dataDir, surface: 'dsh', fetchImpl: globalThis.fetch })
  await engine.init({ autoStart: false, startWatchdog: false })
  t.after(() => engine.dispose({ keepTunnels: false }))

  const check = await engine.checkUpdate({ apiBase: mock.apiBase })
  assert.equal(check.recommendedAssetName, 'cft-studio-dsh-1.1.0.tgz', 'dsh surface recommends plugin tgz')

  const start = await engine.downloadUpdate({ apiBase: mock.apiBase, assetName: 'cft-studio-dsh-1.1.0.tgz' })
  assert.ok(start.jobId)
  let job = null
  for (let i = 0; i < 60; i++) {
    job = engine.getJob({ jobId: start.jobId }).job
    if (job?.done) break
    await new Promise(r => setTimeout(r, 80))
  }
  assert.ok(job?.done && !job.error, `download job succeeded: ${job?.error}`)
  assert.equal(job.result.sha256Verified, true)
  assert.equal(job.result.filePath, path.join(dataDir, 'updates', 'v9.9.9', 'cft-studio-dsh-1.1.0.tgz'))
  assert.ok(fs.existsSync(job.result.filePath))
  assert.ok(fs.existsSync(job.result.filePath + '.meta.json'))
  assert.ok(job.percent === 100)

  // Arbitrary non-listed asset names / URLs are rejected.
  const badStart = await engine.downloadUpdate({ apiBase: mock.apiBase, assetName: 'https://evil.example.com/payload.exe' })
  let badJob = null
  for (let i = 0; i < 60; i++) {
    badJob = engine.getJob({ jobId: badStart.jobId }).job
    if (badJob?.done) break
    await new Promise(r => setTimeout(r, 60))
  }
  assert.ok(badJob.error && badJob.error.includes('该更新资产不存在'), `arbitrary asset URL rejected: ${badJob.error}`)

  const history = engine.listUpdateDownloads()
  assert.equal(history.length, 1)
  assert.equal(history[0].sha256Verified, true)
  assert.equal(history[0].exists, true)
})

test('SHA-256 mismatch deletes the corrupted file and fails job without touching destination', async t => {
  const dataDir = makeTempDir(t, 'cfts-upd-corrupt-')
  const mock = await startMockGithub(t, { corruptPlugin: true })
  const engine = new TunnelEngine({ dataDir, surface: 'dsh', fetchImpl: globalThis.fetch })
  await engine.init({ autoStart: false, startWatchdog: false })
  t.after(() => engine.dispose({ keepTunnels: false }))

  const start = await engine.downloadUpdate({ apiBase: mock.apiBase, assetName: 'cft-studio-dsh-1.1.0.tgz' })
  let job = null
  for (let i = 0; i < 60; i++) {
    job = engine.getJob({ jobId: start.jobId }).job
    if (job?.done) break
    await new Promise(r => setTimeout(r, 80))
  }
  assert.ok(job?.done && job.error.includes('SHA-256'), `expected SHA256 failure: ${job?.error}`)
  const expectedDest = path.join(dataDir, 'updates', 'v9.9.9', 'cft-studio-dsh-1.1.0.tgz')
  assert.equal(fs.existsSync(expectedDest), false, 'corrupted file must NOT remain on disk')
  const partLeftovers = fs.existsSync(path.dirname(expectedDest)) ? fs.readdirSync(path.dirname(expectedDest)).filter(f => f.endsWith('.part')) : []
  assert.equal(partLeftovers.length, 0, 'no leftover .part files')
})

test('standalone ZIP update downloads, verifies SHA-256, and extracts into isolated updates directory', async t => {
  const baseDir = makeTempDir(t, 'cfts-zip-src-')
  const dataDir = makeTempDir(t, 'cfts-upd-zip-')
  // Build a tiny real standalone-like zip using PowerShell Compress-Archive.
  const pkgSrc = path.join(baseDir, 'cf-tunnel-studio')
  fs.mkdirSync(pkgSrc, { recursive: true })
  fs.writeFileSync(path.join(pkgSrc, 'CfTunnelStudio.exe.placeholder'), 'fake-exe-content-for-test', 'utf8')
  fs.writeFileSync(path.join(pkgSrc, 'README-test.txt'), 'version 1.1.0', 'utf8')
  const zipFile = path.join(baseDir, 'standalone.zip')
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ProgressPreference='SilentlyContinue'; Compress-Archive -Path '${pkgSrc}' -DestinationPath '${zipFile}' -Force`], { timeout: 60000, windowsHide: true })
  const zipBytes = fs.readFileSync(zipFile)

  const mock = await startMockGithub(t, { zipBytes })
  const engine = new TunnelEngine({ dataDir, surface: 'standalone', fetchImpl: globalThis.fetch })
  await engine.init({ autoStart: false, startWatchdog: false })
  t.after(() => engine.dispose({ keepTunnels: false }))

  const start = await engine.downloadUpdate({ apiBase: mock.apiBase, assetName: 'cf-tunnel-studio-standalone-v1.1.0-win-x64.zip' })
  let job = null
  for (let i = 0; i < 150; i++) {
    job = engine.getJob({ jobId: start.jobId }).job
    if (job?.done) break
    await new Promise(r => setTimeout(r, 100))
  }
  assert.ok(job?.done && !job.error, `zip extract job error: ${job?.error}`)
  assert.equal(job.result.sha256Verified, true)
  assert.ok(job.result.extractedDir.startsWith(path.join(dataDir, 'updates')))
  const inner = path.join(job.result.extractedDir, 'cf-tunnel-studio')
  assert.ok(fs.existsSync(path.join(inner, 'CfTunnelStudio.exe.placeholder')))
  assert.equal(fs.readFileSync(path.join(inner, 'README-test.txt'), 'utf8'), 'version 1.1.0')

  // Path traversal on openUpdateFolder is blocked.
  await assert.rejects(() => engine.openUpdateFolder({ dir: dataDir }), /目录内/)
})

test('MCP check_update and download_update tools work end-to-end and return verified local path', async t => {
  const dataDir = makeTempDir(t, 'cfts-upd-mcp-')
  const mock = await startMockGithub(t)
  // Seed settings apiBase? MCP tools call dispatch checkUpdate with default apiBase env CFT_GITHUB_API_BASE — pass via env override!
  process.env.CFT_GITHUB_API_BASE = mock.apiBase
  t.after(() => { delete process.env.CFT_GITHUB_API_BASE })

  const engine = new TunnelEngine({ dataDir, surface: 'mcp', fetchImpl: globalThis.fetch })
  await engine.init({ autoStart: false, startWatchdog: false })
  t.after(() => engine.dispose({ keepTunnels: false }))
  const handle = createMcpMessageHandler(engine)

  const c = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'check_update', arguments: {} } })
  assert.equal(c.result.isError, false)
  assert.equal(c.result.structuredContent.updateAvailable, true)

  const d = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'download_update', arguments: { assetName: 'cft-studio-dsh-1.1.0.tgz' } } })
  assert.equal(d.result.isError, false, `MCP download failed: ${JSON.stringify(d.result)}`)
  assert.equal(d.result.structuredContent.sha256Verified, true)
  assert.ok(fs.existsSync(d.result.structuredContent.filePath))
})

test('checksum fetch retries on transient TCP connect timeouts and verifyOnly re-checks local file without re-downloading', async t => {
  const dataDir = makeTempDir(t, 'cfts-upd-retry-')
  const mock = await startMockGithub(t)
  // Wrap fetch to fail first 2 checksum requests with simulated connect timeout, succeed on 3rd.
  let checksumAttempts = 0
  const flakyFetch = async (url, opts) => {
    if (String(url).endsWith('/dl/SHA256SUMS.txt')) {
      checksumAttempts++
      if (checksumAttempts <= 2) throw new TypeError('fetch failed')
    }
    return globalThis.fetch(url, opts)
  }
  const engine = new TunnelEngine({ dataDir, surface: 'dsh', fetchImpl: flakyFetch })
  await engine.init({ autoStart: false, startWatchdog: false })
  t.after(() => engine.dispose({ keepTunnels: false }))

  const start = await engine.downloadUpdate({ apiBase: mock.apiBase, assetName: 'cft-studio-dsh-1.1.0.tgz' })
  let job = null
  for (let i = 0; i < 80; i++) {
    job = engine.getJob({ jobId: start.jobId }).job
    if (job?.done) break
    await new Promise(r => setTimeout(r, 80))
  }
  assert.ok(job?.done && !job.error, `retry download should succeed: ${job?.error}`)
  assert.equal(checksumAttempts, 3, 'first two timeout failures retried and succeeded on third attempt')
  assert.equal(job.result.sha256Verified, true)
  const sizeBytes = job.result.sizeBytes
  assert.ok(job.result.sha256 && job.result.sha256.length === 64, 'sha256 included in job result')

  // Now verifyOnly should NOT re-download the package (download count unchanged) and pass checksum.
  const downloadsBefore = mock.hits.downloads
  const vStart = await engine.downloadUpdate({ apiBase: mock.apiBase, assetName: 'cft-studio-dsh-1.1.0.tgz', verifyOnly: true })
  let vJob = null
  for (let i = 0; i < 80; i++) {
    vJob = engine.getJob({ jobId: vStart.jobId }).job
    if (vJob?.done) break
    await new Promise(r => setTimeout(r, 60))
  }
  assert.ok(vJob?.done && !vJob.error, `verifyOnly failed: ${vJob?.error}`)
  assert.equal(vJob.result.sha256Verified, true)
  assert.equal(vJob.result.sizeBytes, sizeBytes)
  assert.equal(mock.hits.downloads, downloadsBefore, 'verifyOnly does NOT download package bytes again')
})

test('parseSha256Sums handles *filename format from sha256sum', () => {
  const m = parseSha256Sums(`${'a'.repeat(64)}  foo.zip\n${'b'.repeat(64)} *bar.tgz\ninvalid line`)
  assert.equal(m.size, 2)
  assert.equal(m.get('foo.zip'), 'a'.repeat(64))
  assert.equal(m.get('bar.tgz'), 'b'.repeat(64))
})
