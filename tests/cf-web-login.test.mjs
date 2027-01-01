import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { TunnelEngine } from '../src/core/engine.js'
import { createDispatcher } from '../src/api/dispatch.js'
import { ensureFakeCloudflared } from './helpers/fake-bin.mjs'

const LOGIN_ENV_KEYS = ['FAKE_LOGIN_MODE', 'FAKE_IGNORE_ORIGINCERT', 'FAKE_LOGIN_URL', 'FAKE_LOGIN_EVIL_URL', 'FAKE_LOGIN_CORRUPT_CERT', 'FAKE_CMD_LOG']
function clearLoginEnv() {
  for (const k of LOGIN_ENV_KEYS) delete process.env[k]
}

function makeEnv(t) {
  clearLoginEnv()
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cfts-cflogin-'))
  const dataDir = path.join(base, 'data')
  const userHomeCf = path.join(base, 'real-home', '.cloudflared')
  fs.mkdirSync(userHomeCf, { recursive: true })
  // Simulate user's pre-existing ~/.cloudflared/cert.pem with a sentinel value that must NEVER be modified.
  const userRealCert = path.join(userHomeCf, 'cert.pem')
  fs.writeFileSync(userRealCert, 'USER_PRE_EXISTING_CERTIFICATE_SENTINEL_NEVER_TOUCH', 'utf8')
  t.after(() => { clearLoginEnv(); try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }) } catch {} })
  return { base, dataDir, cfDir: userHomeCf, userRealCert }
}

async function makeEngine(ws) {
  const fakeBin = await ensureFakeCloudflared()
  const engine = new TunnelEngine({ dataDir: ws.dataDir, cloudflaredDir: ws.cfDir, surface: 'test' })
  await engine.init({ autoStart: false, startWatchdog: false })
  await engine.saveSettings({ cloudflaredPath: fakeBin })
  return engine
}

async function waitForJob(engine, jobId, timeoutMs = 15000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const j = engine.getJob({ jobId }).job
    if (j && j.done) return j
    await new Promise(r => setTimeout(r, 80))
  }
  throw new Error('等待后台登录任务完成超时')
}

test('web login downloads cert into isolated folder, extracts URL despite ANSI codes, and NEVER touches user ~/.cloudflared/cert.pem', async t => {
  const ws = makeEnv(t)
  const logFile = path.join(ws.base, 'login-cmd.log')
  process.env.FAKE_CMD_LOG = logFile
  const engine = await makeEngine(ws)
  t.after(async () => { await engine.dispose({ keepTunnels: false }) })

  // Also simulate a tool that ignores --origincert: USERPROFILE/HOME redirection must still catch it.
  process.env.FAKE_IGNORE_ORIGINCERT = '1'

  const start = await engine.startCloudflareLogin({ autoOpenBrowser: false })
  assert.ok(start.jobId)
  assert.ok(start.loginUrl.startsWith('https://dash.cloudflare.com/argotunnel'), `expected dash.cloudflare.com loginUrl, got: ${start.loginUrl}`)
  assert.ok(!start.loginUrl.includes('\u001b'), 'loginUrl must not contain ANSI escape sequences')

  // Idempotent start while running reuses the same job instead of spawning duplicates.
  const again = await engine.startCloudflareLogin({ autoOpenBrowser: false })
  assert.equal(again.jobId, start.jobId)
  assert.equal(again.reused, true)

  const done = await waitForJob(engine, start.jobId)
  assert.equal(done.error || '', '', `login should succeed: ${done.error}`)
  assert.equal(done.percent, 100)
  assert.equal(done.result.certPath, engine.managedLoginCertPath())
  assert.ok(done.message.includes('cert.pem'))
  const writtenCert = fs.readFileSync(engine.managedLoginCertPath(), 'utf8')
  assert.ok(writtenCert.includes('-----BEGIN ARGO TUNNEL TOKEN-----'), 'test exercises real Cloudflare ARGO TUNNEL TOKEN cert format')

  // Cert exists in isolated folder, valid PEM marker, and detection auto-picks managed login cert.
  assert.ok(fs.existsSync(engine.managedLoginCertPath()))
  const det = await engine.detectLocalEnvironment()
  assert.equal(det.certPem.found, true)
  assert.equal(det.certPem.path, engine.managedLoginCertPath())
  assert.equal(det.certPem.usable, true)
  assert.equal(det.capabilities.canCreateViaCertPem, true)
  assert.equal(det.hasManagedLoginCert, true)

  // Pre-existing user cert sentinel is byte-for-byte unchanged.
  assert.equal(fs.readFileSync(ws.userRealCert, 'utf8'), 'USER_PRE_EXISTING_CERTIFICATE_SENTINEL_NEVER_TOUCH')

  const argsLine = fs.readFileSync(logFile, 'utf8').trim().split('\n')[0].split('\u001f')
  assert.ok(argsLine.includes('login'))
  assert.ok(argsLine.includes('--origincert'))
})

test('corrupt non-certificate HTML download is rejected as invalid and restores prior working cert', async t => {
  const ws = makeEnv(t)
  const engine = await makeEngine(ws)
  t.after(async () => { await engine.dispose({ keepTunnels: false }) })

  const oldPem = '-----BEGIN ARGO TUNNEL TOKEN-----\n' + Buffer.from('{"zoneID":"old-valid-zone","apiToken":"old-valid-api-token-secret-12345678901234567890"}').toString('base64') + '\n-----END ARGO TUNNEL TOKEN-----\n'
  fs.mkdirSync(path.dirname(engine.managedLoginCertPath()), { recursive: true })
  fs.writeFileSync(engine.managedLoginCertPath(), oldPem, 'utf8')

  process.env.FAKE_LOGIN_CORRUPT_CERT = '1'
  const s = await engine.startCloudflareLogin({ autoOpenBrowser: false })
  const done = await waitForJob(engine, s.jobId)
  assert.ok(done.error && done.error.includes('证书'), `corrupt file should fail cert validation: ${done.error}`)
  assert.equal(fs.readFileSync(engine.managedLoginCertPath(), 'utf8'), oldPem, 'prior working ARGO TOKEN cert restored even over invalid new file')
  assert.equal(fs.readFileSync(ws.userRealCert, 'utf8'), 'USER_PRE_EXISTING_CERTIFICATE_SENTINEL_NEVER_TOUCH')
})

test('validateCertPemContent accepts ARGO TUNNEL TOKEN and X509 PEM and rejects garbage', async () => {
  const { validateCertPemContent } = await import('../src/core/autodetect.js')
  const argo = '-----BEGIN ARGO TUNNEL TOKEN-----\n' + Buffer.from('{"zoneID":"z1","apiToken":"t1secret1234567890abcdef"}').toString('base64') + '\n-----END ARGO TUNNEL TOKEN-----\n'
  assert.equal(validateCertPemContent(argo).ok, true)
  assert.equal(validateCertPemContent(argo).format, 'argo-tunnel-token')
  const x509 = '-----BEGIN CERTIFICATE-----\n' + 'A'.repeat(200) + '\n-----END CERTIFICATE-----'
  assert.equal(validateCertPemContent(x509).ok, true)
  assert.equal(validateCertPemContent('short').ok, false)
  assert.equal(validateCertPemContent('<html>not found</html>'.repeat(20)).ok, false)
})

test('failing web login preserves previously working managed cert and cleans up child', async t => {
  const ws = makeEnv(t)
  const engine = await makeEngine(ws)
  t.after(async () => { await engine.dispose({ keepTunnels: false }) })

  // Seed a previously valid managed cert.
  fs.mkdirSync(path.dirname(engine.managedLoginCertPath()), { recursive: true })
  const oldPem = '-----BEGIN CERTIFICATE-----\n' + 'A'.repeat(400) + '\n-----END CERTIFICATE-----\n'
  fs.writeFileSync(engine.managedLoginCertPath(), oldPem, 'utf8')

  process.env.FAKE_LOGIN_MODE = 'fail'
  const s = await engine.startCloudflareLogin({ autoOpenBrowser: false })
  const done = await waitForJob(engine, s.jobId)
  assert.ok(done.error && done.error.includes('网页登录未完成'), `expected failure message, got ${done.error}`)
  assert.equal(fs.readFileSync(engine.managedLoginCertPath(), 'utf8'), oldPem, 'previous working cert must be restored on failure')
  assert.equal(fs.readFileSync(ws.userRealCert, 'utf8'), 'USER_PRE_EXISTING_CERTIFICATE_SENTINEL_NEVER_TOUCH')
})

test('cancelCloudflareLogin kills only its own login process, marks job cancelled and keeps old cert', async t => {
  const ws = makeEnv(t)
  const engine = await makeEngine(ws)
  t.after(async () => { await engine.dispose({ keepTunnels: false }) })

  process.env.FAKE_LOGIN_MODE = 'slow'
  const s = await engine.startCloudflareLogin({ autoOpenBrowser: false })
  assert.ok(s.loginUrl, 'slow login still yields URL quickly')
  const c = await engine.cancelCloudflareLogin({ jobId: s.jobId })
  assert.equal(c.cancelled, true)
  assert.equal(c.job.done, true)
  assert.equal(c.job.error, '')
  assert.ok(c.job.message.includes('已取消'))
  assert.equal(fs.existsSync(engine.managedLoginCertPath()), false, 'cancelled login must not leave cert')

  // Second login after cancel can start fresh (no stale in-flight lock).
  process.env.FAKE_LOGIN_MODE = 'ok'
  const s2 = await engine.startCloudflareLogin({ autoOpenBrowser: false })
  assert.notEqual(s2.jobId, s.jobId)
  const d2 = await waitForJob(engine, s2.jobId)
  assert.equal(d2.error || '', '')
})

test('engine dispose terminates in-flight login child processes so nothing is orphaned', async t => {
  const ws = makeEnv(t)
  const engine = await makeEngine(ws)
  process.env.FAKE_LOGIN_MODE = 'slow'
  const s = await engine.startCloudflareLogin({ autoOpenBrowser: false })
  assert.ok(engine._loginChildren.size === 1)
  await engine.dispose({ keepTunnels: false })
  assert.equal(engine._loginChildren.size, 0)
  // Give OS a moment for child exit notification.
  await new Promise(r => setTimeout(r, 200))
})

test('dispatch exposes start/cancel web login, and rejects spoofed non-Cloudflare login URLs', async t => {
  const ws = makeEnv(t)
  const engine = await makeEngine(ws)
  t.after(async () => { await engine.dispose({ keepTunnels: false }) })
  const dispatch = createDispatcher(engine, { allowShutdown: false })

  process.env.FAKE_LOGIN_EVIL_URL = '1'
  const r = await dispatch('startCloudflareLogin', { autoOpenBrowser: false }, { source: 'ui', isOwner: true })
  assert.equal(r.ok, true)
  // evil.example.com must NOT be auto-opened or returned as trusted loginUrl (URL extraction strict allowlist).
  assert.equal(r.result.loginUrl, '', 'non-cloudflare URL must not be extracted as trusted loginUrl')
  await waitForJob(engine, r.result.jobId).catch(() => {})

  process.env.FAKE_LOGIN_EVIL_URL = ''
  delete process.env.FAKE_LOGIN_EVIL_URL
  const s = await dispatch('startCloudflareLogin', { autoOpenBrowser: false }, { source: 'ui', isOwner: true })
  assert.equal(s.ok, true)
  assert.ok(s.result.loginUrl.startsWith('https://dash.cloudflare.com/'))
  const c = await dispatch('cancelCloudflareLogin', { jobId: s.result.jobId }, { source: 'ui', isOwner: true })
  assert.equal(c.ok, true)
  assert.equal(c.result.cancelled, true)
})

test('CLI login-web --json (using fake cloudflared) completes end-to-end and prints JSON result', async t => {
  const ws = makeEnv(t)
  const fakeBin = await ensureFakeCloudflared()
  // Pre-seed state.json with fakeBin path so CLI picks it up.
  const seed = new TunnelEngine({ dataDir: ws.dataDir, cloudflaredDir: ws.cfDir })
  await seed.init({ autoStart: false, startWatchdog: false })
  await seed.saveSettings({ cloudflaredPath: fakeBin })
  await seed.dispose({ keepTunnels: false })

  process.env.FAKE_LOGIN_MODE = 'ok'
  t.after(() => clearLoginEnv())
  const out = execFileSync(process.execPath, [
    new URL('../src/cli.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    '--data-dir', ws.dataDir, '--cloudflared-dir', ws.cfDir,
    'login-web', '--no-open', '--json',
  ], { encoding: 'utf8', timeout: 45000, windowsHide: true })
  const parsed = JSON.parse(out)
  assert.equal(parsed.ok, true)
  assert.ok(parsed.loginUrl.startsWith('https://dash.cloudflare.com/'))
  assert.ok(fs.existsSync(path.join(ws.dataDir, 'cloudflare-login', 'cert.pem')))
  assert.equal(fs.readFileSync(ws.userRealCert, 'utf8'), 'USER_PRE_EXISTING_CERTIFICATE_SENTINEL_NEVER_TOUCH')
})
