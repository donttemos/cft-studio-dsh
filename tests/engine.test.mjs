import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TunnelEngine } from '../src/core/engine.js'
import { createDispatcher } from '../src/api/dispatch.js'
import { parseCloudflaredConfig } from '../src/core/yaml-config.js'
import { isPidAlive } from '../src/core/system.js'
import { ensureFakeCloudflared } from './helpers/fake-bin.mjs'
import { spawnForeignFakeCloudflared } from './helpers/dummy-proc.mjs'
import { startMockCloudflare } from './helpers/mock-cf-server.mjs'

let fakeBin
let mock

test.before(async () => {
  fakeBin = await ensureFakeCloudflared()
  mock = await startMockCloudflare()
})

test.after(async () => {
  await mock.close()
  assert.equal(isPidAlive(process.pid), true, '测试进程自身在测试后正常存活')
})

async function makeEngine(dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-eng-'))) {
  const engine = new TunnelEngine({ dataDir, surface: 'test' })
  await engine.init({ autoStart: false, startWatchdog: false })
  await engine.saveSettings({
    apiBase: mock.baseUrl,
    accountId: mock.state.account.id,
    cloudflaredPath: fakeBin,
    protocol: 'http2',
  })
  await engine.setApiToken('mock-api-token-secret-1234567890')
  return engine
}

test('local tunnel creation, mapping validation, path priority, DNS & config isolation', async t => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-e1-'))
  const engine = await makeEngine(dataDir)
  t.after(async () => { await engine.dispose({ keepTunnels: false }); fs.rmSync(dataDir, { recursive: true, force: true }) })

  const created = await engine.createTunnel({ source: 'new', name: 'My Home Tunnel', start: false, apply: false })
  assert.equal(created.profile.mode, 'local')
  assert.ok(created.profile.tunnelId)
  const cred = JSON.parse(fs.readFileSync(created.profile.credentialsFile, 'utf8'))
  assert.equal(cred.TunnelID, created.profile.tunnelId)
  assert.ok(cred.TunnelSecret)
  // Snapshot never leaks TunnelSecret or API token
  const snap = await engine.getSnapshot()
  assert.ok(!JSON.stringify(snap).includes(cred.TunnelSecret))
  assert.ok(!JSON.stringify(snap).includes('mock-api-token-secret-1234567890'))

  const pid = created.profile.id
  // Add host-only rule first and path rule second: path rule MUST sort before host-only in config.yml
  await engine.upsertMapping({ tunnelId: pid, hostname: 'app.example.com', targetPort: 8080, scheme: 'http' }, { apply: false })
  const r2 = await engine.upsertMapping({ tunnelId: pid, hostname: 'app.example.com', targetPort: 9090, path: '^/api', scheme: 'http' }, { apply: true })

  assert.equal(r2.applyError, '')
  assert.equal(r2.apply.dnsResults[0].status, 'created')
  const cfg = parseCloudflaredConfig(fs.readFileSync(engine.localConfigPath(pid), 'utf8'))
  assert.equal(cfg.tunnel, created.profile.tunnelId)
  assert.equal(cfg.ingress.length, 3)
  assert.equal(cfg.ingress[0].path, '^/api')
  assert.equal(cfg.ingress[0].service, 'http://127.0.0.1:9090')
  assert.equal(cfg.ingress[1].hostname, 'app.example.com')
  assert.equal(cfg.ingress[2].service, 'http_status:404')

  const cnames = mock.dnsRecords('zone-example').filter(r => r.type === 'CNAME')
  assert.equal(cnames.length, 1, 'same hostname shares one CNAME, dedup by name')
  assert.equal(cnames[0].content.toLowerCase(), `${created.profile.tunnelId}.cfargotunnel.com`.toLowerCase())

  // Validation failures
  await assert.rejects(() => engine.upsertMapping({ tunnelId: pid, hostname: 'app.example.com', targetPort: 9090, path: '^/api' }, { apply: false }), /已存在映射/)
  await assert.rejects(() => engine.upsertMapping({ tunnelId: pid, hostname: 'bad domain', targetPort: 80 }, { apply: false }), /域名格式/)
  await assert.rejects(() => engine.upsertMapping({ tunnelId: pid, hostname: 'x.example.com', targetPort: 70000 }, { apply: false }), /端口/)
})

test('DNS conflict protection blocks overwrite unless explicitly confirmed', async t => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-dns-'))
  const engine = await makeEngine(dataDir)
  t.after(async () => { await engine.dispose({ keepTunnels: false }); fs.rmSync(dataDir, { recursive: true, force: true }) })

  const conflictA = mock.seedDns('zone-example', { type: 'A', name: 'taken.example.com', content: '203.0.113.50' })
  const created = await engine.createTunnel({ source: 'new', name: 'dns-test', start: false, apply: false })
  const pid = created.profile.id

  const first = await engine.upsertMapping({ tunnelId: pid, hostname: 'taken.example.com', targetPort: 3000 }, { apply: true, overwriteDns: false })
  assert.equal(first.apply.dnsResults[0].status, 'conflict')
  const stillA = mock.dnsRecords('zone-example').filter(r => r.name === 'taken.example.com')
  assert.equal(stillA.length, 1)
  assert.equal(stillA[0].id, conflictA.id)
  assert.equal(stillA[0].type, 'A', '冲突记录绝不在未授权时修改')

  const forced = await engine.applyTunnelProfile(pid, { overwriteDns: true })
  assert.ok(forced.dnsResults.some(d => d.status === 'created'))
  const after = mock.dnsRecords('zone-example').filter(r => r.name === 'taken.example.com')
  assert.equal(after.length, 1)
  assert.equal(after[0].type, 'CNAME')
  assert.ok(after[0].content.includes(created.profile.tunnelId))
})

test('token mode remote ingress merge preserves non-managed rules and removes deleted/disabled mappings', async t => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-token-'))
  const engine = await makeEngine(dataDir)
  t.after(async () => { await engine.dispose({ keepTunnels: false }); fs.rmSync(dataDir, { recursive: true, force: true }) })

  const keepRuleService = 'http://127.0.0.1:7777'
  // Token-only import (source token): auto-detects remote cloudflare config_src via API
  const seeded = [...mock.state.tunnels.values()].find(t => t.id === mockSeedKeepId())
  assert.ok(seeded)
  const imported = await engine.createTunnel({
    source: 'token',
    tunnelToken: seeded._token,
    name: 'adopted-dashboard',
  })
  const pid = imported.profile.id
  assert.equal(imported.profile.mode, 'token')

  const up1 = await engine.upsertMapping({ tunnelId: pid, hostname: 'nas.example.com', targetPort: 5000, scheme: 'https', noTLSVerify: true }, { apply: true })
  assert.equal(up1.apply.remoteChanged, true)

  let remoteCfg = (await mock.state.tunnels.get(imported.profile.tunnelId)._config)
  let hosts = remoteCfg.ingress.filter(r => r.hostname).map(r => r.hostname)
  assert.ok(hosts.includes('keep.example.com'), '远端非本插件托管的域名规则必须原样保留')
  assert.ok(hosts.includes('nas.example.com'))
  const keepRule = remoteCfg.ingress.find(r => r.hostname === 'keep.example.com')
  assert.equal(keepRule.service, keepRuleService)
  assert.equal(keepRule.originRequest.noTLSVerify, true)
  assert.equal(remoteCfg['warp-routing'].enabled, false, '顶层非 ingress 配置保留')
  assert.equal(remoteCfg.ingress.at(-1).service, 'http_status:404')

  // Disable mapping -> rule removed from remote ingress while keep.example.com stays
  const m = up1.mapping
  await engine.upsertMapping({ ...m, enabled: false }, { apply: true })
  remoteCfg = mock.state.tunnels.get(imported.profile.tunnelId)._config
  assert.ok(!remoteCfg.ingress.some(r => r.hostname === 'nas.example.com'), '停用映射应从远端 ingress 移除')
  assert.ok(remoteCfg.ingress.some(r => r.hostname === 'keep.example.com'))

  // Re-enable then delete mapping -> rule removed from remote
  await engine.upsertMapping({ ...m, enabled: true }, { apply: true })
  assert.ok(mock.state.tunnels.get(imported.profile.tunnelId)._config.ingress.some(r => r.hostname === 'nas.example.com'))
  await engine.deleteMapping({ id: m.id, sync: true })
  remoteCfg = mock.state.tunnels.get(imported.profile.tunnelId)._config
  assert.ok(!remoteCfg.ingress.some(r => r.hostname === 'nas.example.com'))
  assert.ok(remoteCfg.ingress.some(r => r.hostname === 'keep.example.com'))
  void mockSeedKeepId
})

let savedSeedId = ''
function mockSeedKeepId() {
  if (!savedSeedId) {
    const found = [...mock.state.tunnels.values()].find(t => t.name === 'existing-dashboard')
    savedSeedId = found.id
  }
  return savedSeedId
}

test('process supervision with fake cloudflared: readiness, cross-instance adoption, no duplicate spawn, verified stop', async t => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-proc-'))
  const engine1 = await makeEngine(dataDir)
  const engine2 = await makeEngine(dataDir) // same dataDir simulating standalone + DSH plugin sharing
  t.after(async () => {
    await engine1.stopAll().catch(() => {})
    await engine1.dispose({ keepTunnels: false })
    await engine2.dispose({ keepTunnels: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  const created = await engine1.createTunnel({ source: 'new', name: 'proc-test', start: false, apply: false })
  const pid = created.profile.id
  await engine1.upsertMapping({ tunnelId: pid, hostname: 'svc.example.com', targetPort: 4321 }, { apply: true })

  const started = await engine1.startTunnel({ id: pid, timeoutMs: 15000 })
  assert.equal(started.status.state, 'running')
  assert.equal(started.status.ready, true)
  assert.ok(started.status.activeConnections >= 1)
  const realPid = started.status.pid
  assert.ok(isPidAlive(realPid))
  assert.ok(!String(fs.readFileSync(engine1.localConfigPath(pid), 'utf8')).includes('INVALID'))

  // Second instance sees running process via PID record & command-line verification, does NOT spawn duplicate.
  const snap2 = await engine2.getSnapshot()
  const p2 = snap2.profiles.find(x => x.id === pid)
  assert.equal(p2.runtime.state, 'running')
  assert.equal(p2.runtime.pid, realPid)
  assert.equal(p2.runtime.ownedByUs, false)

  const startAgain = await engine2.startTunnel({ id: pid })
  assert.equal(startAgain.alreadyRunning, true)
  assert.equal(startAgain.pid, realPid, '同一隧道不应重复拉起第二个 cloudflared 实例')

  // Unrelated process safety: use an isolated foreign fake cloudflared process as target (never touch user's real tunnel).
  const pidFile = engine2.supervisor.pidFileFor(pid, 'tunnels')
  const originalPidFileText = fs.readFileSync(pidFile, 'utf8')
  const foreign = await spawnForeignFakeCloudflared(fakeBin)
  try {
    fs.writeFileSync(pidFile, JSON.stringify({ pid: foreign.pid, marker: engine2.localConfigPath(pid), startedAt: new Date().toISOString(), binaryPath: foreign.exe }))
    await engine2.stopTunnel({ id: pid, forceAfterMs: 1000 })
    assert.equal(isPidAlive(foreign.pid), true, '绝不杀死命令行配置不属于本隧道的其它 cloudflared 进程（自有假进程靶子验证）')
  } finally {
    foreign.stop()
  }

  // Restore exact original pid record and stop the real supervised process from engine1.
  fs.writeFileSync(pidFile, originalPidFileText)
  await engine1.stopTunnel({ id: pid, forceAfterMs: 1200 })
  await new Promise(r => setTimeout(r, 300))
  assert.equal(isPidAlive(realPid), false, '验证归属后应能正常停止本软件启动的进程')
})

test('quick tunnel start extracts URL from log and stops cleanly', async t => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-qt-'))
  const engine = await makeEngine(dataDir)
  t.after(async () => { await engine.stopAll(); await engine.dispose({ keepTunnels: false }); fs.rmSync(dataDir, { recursive: true, force: true }) })

  const r = await engine.startQuickTunnel({ targetPort: 3000, timeoutMs: 10000 })
  assert.ok(r.status.publicUrl.endsWith('.trycloudflare.com'), `应解析出快速隧道地址，实际：${JSON.stringify(r.status)}`)
  assert.equal(r.status.running, true)
  await engine.stopQuickTunnel({ id: r.status.id, forceAfterMs: 1200 })
  const snap = await engine.getSnapshot()
  assert.equal(snap.quickTunnels[0].runtime.running, false)
})

test('dispatcher enforces authority boundaries for agent tools (zero side effects on forbidden calls)', async t => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-auth-'))
  const engine = await makeEngine(dataDir)
  t.after(async () => { await engine.stopAll().catch(() => {}); await engine.dispose({ keepTunnels: false }); fs.rmSync(dataDir, { recursive: true, force: true }) })

  const created = await engine.createTunnel({ source: 'new', name: 'auth-test', start: false, apply: false })
  const pid = created.profile.id
  await engine.upsertMapping({ tunnelId: pid, hostname: 'ok.example.com', targetPort: 1234 }, { apply: false })
  await engine.startTunnel({ id: pid, timeoutMs: 10000 })
  const runningPid = (await engine.getSnapshot()).profiles[0].runtime.pid

  const toolDispatch = createDispatcher(engine, { allowShutdown: false })
  const toolCtx = { isOwner: false, source: 'tool', allowDnsOverwrite: false, allowDestructive: false, restrictPublicProbeToManaged: true }

  // 1. Tool tries to force DNS overwrite -> context denies it, conflict preserved
  mock.seedDns('zone-example', { type: 'A', name: 'nooverwrite.example.com', content: '198.51.100.9' })
  const r1 = await toolDispatch('upsertMapping', {
    mapping: { tunnelId: pid, hostname: 'nooverwrite.example.com', targetPort: 5678 },
    overwriteDns: true,
    apply: true,
  }, toolCtx)
  assert.equal(r1.ok, true)
  assert.equal(r1.result.apply.dnsResults.at(-1).status, 'conflict')
  assert.ok(mock.dnsRecords('zone-example').some(r => r.name === 'nooverwrite.example.com' && r.type === 'A'))

  // 2. Tool tries to delete remote tunnel (with matching confirmTunnelId!) -> forbidden AND tunnel must NOT be stopped
  // (r1 above intentionally changed config and restarted the process, so read current PID freshly.)
  const pidBeforeForbidden = (await engine.getSnapshot()).profiles.find(p => p.id === pid).runtime.pid
  assert.ok(isPidAlive(pidBeforeForbidden))
  void runningPid
  const r2 = await toolDispatch('deleteTunnel', { id: pid, deleteRemote: true, confirmTunnelId: created.profile.tunnelId }, toolCtx)
  assert.equal(r2.ok, false)
  assert.equal(isPidAlive(pidBeforeForbidden), true, '被拒绝的删除操作绝不能在失败前停止隧道进程')
  assert.equal(mock.state.tunnels.get(created.profile.tunnelId).deleted_at, null, '远端隧道不能被工具删除')

  // 3. Tool forbidden from installBinary / setAutostart / shutdownServer / arbitrary action
  assert.equal((await toolDispatch('installBinary', {}, toolCtx)).ok, false)
  assert.equal((await toolDispatch('setAutostart', { enabled: true }, toolCtx)).ok, false)
  assert.equal((await toolDispatch('shutdownServer', {}, toolCtx)).ok, false)
  assert.equal((await toolDispatch('__proto__', {}, toolCtx)).ok, false)
  assert.equal((await toolDispatch('constructor', {}, toolCtx)).ok, false)

  // 4. Tool public URL probe restricted to managed domains
  const probeOther = await toolDispatch('testPublicUrl', { url: 'http://127.0.0.1:1/' }, toolCtx)
  assert.equal(probeOther.ok, false)
  const probeManaged = await toolDispatch('testPublicUrl', { hostname: 'ok.example.com' }, toolCtx)
  assert.equal(probeManaged.ok, true) // returns probe result object with hint even if HTTP fails

  // Cleanup process started in this test
  await engine.stopTunnel({ id: pid, forceAfterMs: 1200 })
})
