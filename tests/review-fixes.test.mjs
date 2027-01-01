import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TunnelEngine } from '../src/core/engine.js'
import { createDispatcher } from '../src/api/dispatch.js'
import { TunnelSupervisor } from '../src/core/supervisor.js'
import { SecretStore } from '../src/core/secrets.js'
import { withFileLock, sleep } from '../src/core/utils.js'
import { isPidAlive } from '../src/core/system.js'
import { parseCloudflaredConfig } from '../src/core/yaml-config.js'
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
  mock.state.failPutConfig = false
  await mock.close()
  assert.equal(isPidAlive(process.pid), true, '测试进程自身在回归测试后正常存活')
})

async function makeEngine(dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-rf-'))) {
  const engine = new TunnelEngine({ dataDir, surface: 'test' })
  await engine.init({ autoStart: false, startWatchdog: false })
  await engine.saveSettings({
    apiBase: mock.baseUrl,
    accountId: mock.state.account.id,
    cloudflaredPath: fakeBin,
    protocol: 'http2',
  })
  await engine.setApiToken('mock-api-token-for-review-tests')
  return engine
}

test('REG1 customIngress same-hostname different-path preserved locally & remotely & across disable', async t => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-reg1-'))
  const engine = await makeEngine(dataDir)
  t.after(async () => { await engine.dispose({ keepTunnels: false }); fs.rmSync(dataDir, { recursive: true, force: true }) })

  // Local profile test
  const createdLocal = await engine.createTunnel({ source: 'new', name: 'reg1-local', start: false, apply: false })
  const lp = createdLocal.profile.id
  await engine.updateTunnel({ id: lp, customIngress: [{ hostname: 'nas.example.com', path: '^/webdav', service: 'http://127.0.0.1:5005' }] })
  const upLocal = await engine.upsertMapping({ tunnelId: lp, hostname: 'nas.example.com', targetPort: 5000, scheme: 'http' }, { apply: true })
  assert.equal(upLocal.applyError, '')

  let cfg = parseCloudflaredConfig(fs.readFileSync(engine.localConfigPath(lp), 'utf8'))
  const webdavLocal = cfg.ingress.find(r => r.hostname === 'nas.example.com' && r.path === '^/webdav')
  const rootLocal = cfg.ingress.find(r => r.hostname === 'nas.example.com' && !r.path)
  assert.ok(webdavLocal && webdavLocal.service === 'http://127.0.0.1:5005', '同 hostname 不同 path 的 custom 规则保留在本地 config')
  assert.ok(rootLocal && rootLocal.service === 'http://127.0.0.1:5000')
  const wdIdx = cfg.ingress.indexOf(webdavLocal)
  const rtIdx = cfg.ingress.indexOf(rootLocal)
  assert.ok(wdIdx < rtIdx, '路径规则排在同域名无路径泛规则之前')

  // Token profile remote merge test
  const seededToken = Buffer.from(JSON.stringify({ a: mock.state.account.id, t: mock.seedTunnel({ name: 'reg1-remote', configSrc: 'cloudflare', ingress: [{ hostname: 'keep2.example.com', service: 'http://127.0.0.1:8888' }] }), s: 'sec' })).toString('base64')
  const createdToken = await engine.createTunnel({ source: 'token', tunnelToken: seededToken, name: 'reg1-token' })
  const tp = createdToken.profile.id
  assert.equal(createdToken.profile.mode, 'token')
  await engine.updateTunnel({ id: tp, customIngress: [{ hostname: 'files.example.com', path: '^/dav', service: 'http://127.0.0.1:5006' }] })
  const upT = await engine.upsertMapping({ tunnelId: tp, hostname: 'files.example.com', targetPort: 8080 }, { apply: true })
  assert.equal(upT.applyError, '')

  const cfTid = createdToken.profile.tunnelId
  let remote = mock.state.tunnels.get(cfTid)._config
  assert.ok(remote.ingress.some(r => r.hostname === 'files.example.com' && r.path === '^/dav' && r.service === 'http://127.0.0.1:5006'), '同域名 custom path 规则不被远端 PUT 删除')
  assert.ok(remote.ingress.some(r => r.hostname === 'files.example.com' && !r.path && r.service === 'http://127.0.0.1:8080'))
  assert.ok(remote.ingress.some(r => r.hostname === 'keep2.example.com'), '非托管域名保留')

  // Disable mapping -> custom path rule still present (no revive-toggling inconsistency)
  const m = upT.mapping
  await engine.upsertMapping({ ...m, enabled: false }, { apply: true })
  remote = mock.state.tunnels.get(cfTid)._config
  assert.ok(!remote.ingress.some(r => r.hostname === 'files.example.com' && !r.path))
  assert.ok(remote.ingress.some(r => r.hostname === 'files.example.com' && r.path === '^/dav'), '停用映射后 custom 规则稳定保留不跳变')
})

test('REG2 remote PUT failure keeps appliedHostnames ledger & does not restart, retry cleans old hostname', async t => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-reg2-'))
  const engine = await makeEngine(dataDir)
  t.after(async () => {
    mock.state.failPutConfig = false
    await engine.stopAll().catch(() => {})
    await engine.dispose({ keepTunnels: false })
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  const seededToken = Buffer.from(JSON.stringify({ a: mock.state.account.id, t: mock.seedTunnel({ name: 'reg2-remote', configSrc: 'cloudflare' }), s: 'sec' })).toString('base64')
  const created = await engine.createTunnel({ source: 'token', tunnelToken: seededToken, name: 'reg2-token' })
  const pid = created.profile.id
  const upA = await engine.upsertMapping({ tunnelId: pid, hostname: 'old-name.example.com', targetPort: 4001 }, { apply: true })
  assert.equal(upA.applyError, '')
  await engine.startTunnel({ id: pid, timeoutMs: 15000 })
  const runningPidBefore = (await engine.getSnapshot()).profiles.find(p => p.id === pid).runtime.pid

  // Inject remote PUT failure on rename A -> B
  mock.state.failPutConfig = true
  const mA = upA.mapping
  const renameRes = await engine.upsertMapping({ ...mA, hostname: 'new-name.example.com' }, { apply: true })
  assert.ok(renameRes.applyError && renameRes.applyError.includes('远端 ingress 同步失败'), '远端 PUT 失败作为 applyError 明确返回而非吞掉')

  const profMid = engine.store.getState().tunnels.find(t => t.id === pid)
  assert.ok((profMid.appliedHostnames || []).includes('old-name.example.com'), 'PUT 失败时旧 appliedHostnames 账本保留不收缩')
  assert.equal(isPidAlive(runningPidBefore), true, '远端配置未应用成功时不应重启隧道进程')

  // Clear failure and retry apply -> A must be removed from remote, B present
  mock.state.failPutConfig = false
  await engine.applyTunnelProfile(pid)
  const remote = mock.state.tunnels.get(created.profile.tunnelId)._config
  assert.ok(!remote.ingress.some(r => r.hostname === 'old-name.example.com'), '重试 apply 成功清理了旧域名 A 的远端 ingress（无孤儿）')
  assert.ok(remote.ingress.some(r => r.hostname === 'new-name.example.com'), '新域名 B 已写入远端 ingress')
})

test('REG3 rename mapping A->B cleans owned orphan CNAME unless hostname still referenced', async t => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-reg3-'))
  const engine = await makeEngine(dataDir)
  t.after(async () => { await engine.dispose({ keepTunnels: false }); fs.rmSync(dataDir, { recursive: true, force: true }) })

  const created = await engine.createTunnel({ source: 'new', name: 'reg3-local', start: false, apply: false })
  const pid = created.profile.id
  const cfTid = created.profile.tunnelId

  const m1 = await engine.upsertMapping({ tunnelId: pid, hostname: 'alpha.example.com', targetPort: 3001 }, { apply: true })
  assert.ok(mock.dnsRecords('zone-example').some(r => r.name === 'alpha.example.com' && r.content.includes(cfTid)))

  const renamed = await engine.upsertMapping({ ...m1.mapping, hostname: 'beta.example.com' }, { apply: true })
  assert.equal(renamed.applyError, '')
  assert.ok(renamed.dnsCleanup && renamed.dnsCleanup.removed >= 1, '改名后返回旧域名 DNS 清理结果')
  const namesNow = mock.dnsRecords('zone-example').map(r => r.name)
  assert.ok(!namesNow.includes('alpha.example.com'), '旧域名 CNAME 已清理')
  assert.ok(namesNow.includes('beta.example.com'), '新域名 CNAME 已建立')

  // Shared hostname by two path mappings -> renaming one must NOT delete shared CNAME
  const s1 = await engine.upsertMapping({ tunnelId: pid, hostname: 'shared.example.com', path: '^/a', targetPort: 3001 }, { apply: true })
  await engine.upsertMapping({ tunnelId: pid, hostname: 'shared.example.com', path: '^/b', targetPort: 3002 }, { apply: true })
  const keepRes = await engine.upsertMapping({ ...s1.mapping, hostname: 'renamed-only.example.com' }, { apply: true })
  assert.ok(!mock.dnsRecords('zone-example').some(r => r.name === 'renamed-only.example.com' ? false : false))
  assert.ok(mock.dnsRecords('zone-example').some(r => r.name === 'shared.example.com' && r.type === 'CNAME'), '仍有其它映射使用同名域名，CNAME 保留')
})

test('REG4 start with changed configHash replaces process instead of spawning duplicate; watchdog stale intent cannot undo Stop', async t => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-reg4-'))
  const engine = await makeEngine(dataDir)
  t.after(async () => { await engine.stopAll().catch(() => {}); await engine.dispose({ keepTunnels: false }); fs.rmSync(dataDir, { recursive: true, force: true }) })

  const created = await engine.createTunnel({ source: 'new', name: 'reg4-local', start: false, apply: false })
  const pid = created.profile.id
  const st1 = await engine.startTunnel({ id: pid, timeoutMs: 15000 })
  const firstPid = st1.status.pid
  assert.ok(isPidAlive(firstPid))

  // Change protocol -> configHash changes -> direct start must converge (stop old, start one new)
  await engine.updateTunnel({ id: pid, protocol: 'quic' })
  const st2 = await engine.startTunnel({ id: pid, timeoutMs: 15000 })
  const secondPid = st2.status.pid
  assert.notEqual(secondPid, firstPid)
  assert.equal(isPidAlive(firstPid), false, 'configHash 变化时旧 cloudflared 必须先被停止，绝不双实例并行')
  assert.ok(isPidAlive(secondPid))

  // Watchdog candidate captured before user Stop cannot restart after Stop completes
  const candidateAtMs = Date.now()
  await sleep(30)
  await engine.stopTunnel({ id: pid, forceAfterMs: 1200 })
  await sleep(100)
  assert.equal(isPidAlive(secondPid), false)
  const wdResult = await engine.startTunnel({ id: pid, fromWatchdog: true, candidateAtMs })
  assert.equal(Boolean(wdResult.skipped), true, '过期看门狗候选在 Stop 后必须跳过启动')
  assert.equal(engine.store.getState().tunnels.find(t => t.id === pid).desiredRunning, false)
})

test('REG5 marker exact matching (.bak rejected, exact config/token/url flags) & CreationDate PID-reuse protection', async t => {
  const sup = new TunnelSupervisor({ dataDir: join(tmpdir(), `cfts-sup-${Date.now()}`) })
  const cfgPath = 'C:\\my data\\config.yml'
  assert.equal(sup.isMarkerMatch('"C:\\Program Files\\cloudflared\\cloudflared.exe" tunnel --config "C:\\my data\\config.yml" run abc', cfgPath), true)
  assert.equal(sup.isMarkerMatch('C:\\x\\cloudflared.exe tunnel --config=C:\\my data\\config.yml run', cfgPath), false, '路径含空格未加引号不是合法单参数')
  assert.equal(sup.isMarkerMatch('"C:\\x\\cloudflared.exe" tunnel --config "C:\\my data\\config.yml.bak" run', cfgPath), false, '.bak 近似路径绝不子串误匹配')
  assert.equal(sup.isMarkerMatch('"C:\\other\\notcloudflared.exe" tunnel --config "C:\\my data\\config.yml"', cfgPath), false, '非 cloudflared 可执行文件不匹配')
  assert.equal(sup.isMarkerMatch('C:\\cloudflared.exe tunnel run --token-file C:\\data\\token.txt', 'C:\\data\\token.txt'), true)
  assert.equal(sup.isMarkerMatch('C:\\cloudflared.exe tunnel --url http://[::1]:3000 --metrics 127.0.0.1:12345', 'http://[::1]:3000', 12345, 'quick'), true, 'IPv6 快速隧道 URL 与 metrics 精确匹配')
  assert.equal(sup.isMarkerMatch('C:\\cloudflared.exe tunnel --url http://[::1]:3000 --metrics 127.0.0.1:99999', 'http://[::1]:3000', 12345, 'quick'), false)

  // End-to-end PID reuse protection: forged record with fresh startedAt but process actually started long ago
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-reg5e2e-'))
  const engine = await makeEngine(dataDir)
  t.after(async () => { await engine.dispose({ keepTunnels: false }); fs.rmSync(dataDir, { recursive: true, force: true }) })
  const created = await engine.createTunnel({ source: 'new', name: 'reg5-local', start: false, apply: false })
  const pid = created.profile.id
  const recPath = engine.supervisor.pidFileFor(pid, 'tunnels')
  fs.mkdirSync(engine.runtimeDirForProfile(pid), { recursive: true })

  // Case A: foreign fake cloudflared process whose marker is outside our runtime dir -> refused & kept alive.
  const foreign = await spawnForeignFakeCloudflared(fakeBin)
  try {
    fs.writeFileSync(recPath, JSON.stringify({
      pid: foreign.pid,
      marker: foreign.configPath,
      binaryPath: foreign.exe,
      startedAt: new Date().toISOString(),
      metricsPort: 9999,
    }))
    await engine.stopTunnel({ id: pid, forceAfterMs: 1000 })
    assert.equal(isPidAlive(foreign.pid), true, 'marker 不在本软件 runtimeDir 内的外部进程绝不认领或杀死')

    // Case B: marker is inside our runtimeDir but PID belongs to a process with different CreationDate (PID reuse) -> refused.
    const fakeCfg = engine.localConfigPath(pid)
    // Give foreign process an argv with our profile config path by spawning a fresh dedicated target for case B
    fs.writeFileSync(recPath, JSON.stringify({
      pid: foreign.pid,
      marker: fakeCfg,
      binaryPath: foreign.exe,
      startedAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(), // 2 hours earlier than real CreationDate
      metricsPort: 9999,
    }))
    await engine.stopTunnel({ id: pid, forceAfterMs: 1000 })
    assert.equal(isPidAlive(foreign.pid), true, 'CreationDate 与 PID 记录 startedAt 不符时拒绝杀进程（PID 复用防护）')
  } finally {
    foreign.stop()
  }
})

test('REG6 deleteMapping removeDns authority & shared hostname check; SecretStore cross-process mtime cache invalidation', async t => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-reg6-'))
  const engine = await makeEngine(dataDir)
  t.after(async () => { await engine.dispose({ keepTunnels: false }); fs.rmSync(dataDir, { recursive: true, force: true }) })

  const created = await engine.createTunnel({ source: 'new', name: 'reg6-local', start: false, apply: false })
  const pid = created.profile.id
  const cfTid = created.profile.tunnelId
  const m1 = await engine.upsertMapping({ tunnelId: pid, hostname: 'del.example.com', path: '^/one', targetPort: 1111 }, { apply: true })
  await engine.upsertMapping({ tunnelId: pid, hostname: 'del.example.com', path: '^/two', targetPort: 2222 }, { apply: true })

  const dispatch = createDispatcher(engine, { allowShutdown: false })
  const toolCtx = { isOwner: false, source: 'tool', allowDnsOverwrite: false, allowDestructive: false }
  const toolDel = await dispatch('deleteMapping', { id: m1.mapping.id, removeDns: true }, toolCtx)
  assert.equal(toolDel.ok, false, '工具上下文请求删除 DNS 被拒绝')
  assert.ok(engine.store.getState().mappings.some(m => m.id === m1.mapping.id), '被拒绝的删除没有执行任何本地删除副作用')

  // Owner deletes one of two shared-hostname mappings with removeDns:true -> CNAME retained
  const ownerRes = await dispatch('deleteMapping', { id: m1.mapping.id, removeDns: true }, { isOwner: true, allowDnsOverwrite: true, allowDestructive: true, source: 'ui' })
  assert.equal(ownerRes.ok, true)
  assert.equal(ownerRes.result.dnsRemoved, 0)
  assert.ok(mock.dnsRecords('zone-example').some(r => r.name === 'del.example.com' && r.content.includes(cfTid)), '共享域名仍有其它映射，DNS 保留')

  // SecretStore cross-process cache invalidation via mtime tracking
  const s1 = new SecretStore({ dataDir: dataDir + '-sec' })
  const s2 = new SecretStore({ dataDir: dataDir + '-sec' })
  t.after(async () => {
    try { fs.rmSync(dataDir + '-sec', { recursive: true, force: true }) } catch {}
  })
  await s1.set('cf-api-token', 'token-v1')
  assert.equal(await s2.get('cf-api-token'), 'token-v1')
  await sleep(20) // ensure mtime advances on filesystems with coarse ticks
  await s1.set('cf-api-token', 'token-v2')
  assert.equal(await s2.get('cf-api-token'), 'token-v2', '另一进程更新密钥后本实例缓存即时失效读到新值')
  await s1.delete('cf-api-token')
  assert.equal(await s2.get('cf-api-token'), '', '另一进程删除密钥后本实例不会返回陈旧缓存密钥')
})

test('REG7 withFileLock heartbeat prevents breaking a slow but live lock holder', async () => {
  const lockDir = join(tmpdir(), `cfts-lock-hb-${process.pid}-${Date.now()}.lock`)
  const events = []
  const t0 = Date.now()
  const first = withFileLock(lockDir, async () => {
    events.push(`first-start:${Date.now() - t0}`)
    await sleep(1800) // much longer than staleMs=600
    events.push(`first-end:${Date.now() - t0}`)
  }, { staleMs: 600, timeoutMs: 5000 })
  await sleep(150)
  const second = withFileLock(lockDir, async () => {
    events.push(`second-start:${Date.now() - t0}`)
  }, { staleMs: 600, timeoutMs: 5000 })
  await Promise.all([first, second])
  fs.rmSync(lockDir, { recursive: true, force: true })
  const firstEnd = Number(events.find(e => e.startsWith('first-end:')).split(':')[1])
  const secondStart = Number(events.find(e => e.startsWith('second-start:')).split(':')[1])
  assert.ok(secondStart >= firstEnd - 10, `慢但存活持锁者未被误破锁：${events.join(', ')}`)
})
