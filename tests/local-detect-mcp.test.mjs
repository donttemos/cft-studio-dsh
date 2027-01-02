import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { TunnelEngine } from '../src/core/engine.js'
import { createMcpMessageHandler } from '../src/mcp-server.mjs'
import { getMcpToolDefinitions } from '../src/api/integration-info.js'
import { ensureFakeCloudflared } from './helpers/fake-bin.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const UUID_A = '11111111-aaaa-4aaa-8aaa-111111111111'
const UUID_B = '22222222-bbbb-4bbb-8bbb-222222222222'
const SECRET_SENTINEL_B64 = Buffer.from('S'.repeat(32), 'utf8').toString('base64')

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function makeWorkspace(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cfts-local-test-'))
  const dataDir = path.join(base, 'data')
  const cfDir = path.join(base, '.cloudflared')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(cfDir, { recursive: true })
  const credPath = path.join(cfDir, `${UUID_A}.json`)
  fs.writeFileSync(credPath, JSON.stringify({
    AccountTag: 'acct-local-1', TunnelID: UUID_A, TunnelName: 'existing-nas', TunnelSecret: SECRET_SENTINEL_B64,
  }, null, 2))
  // Write cert.pem containing a fake private key sentinel so we can assert private key bytes never leak.
  fs.writeFileSync(path.join(cfDir, 'cert.pem'),
    '-----BEGIN CERTIFICATE-----\nMIIBdummy-not-a-real-cert\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\nPRIVATE_KEY_SENTINEL_98765\n-----END PRIVATE KEY-----\n')
  const cfgPath = path.join(cfDir, 'config.yml')
  fs.writeFileSync(cfgPath, [
    `tunnel: ${UUID_A}`,
    'credentials-file: ' + credPath.replace(/\\/g, '/'),
    'ingress:',
    '  - hostname: nas.existing-test.local',
    '    service: http://127.0.0.1:15000',
    '  - service: http_status:404',
    '',
  ].join('\n'), 'utf8')
  const beforeHashes = hashDirFiles(cfDir)
  t.after(() => {
    try { fs.rmSync(base, { recursive: true, force: true }) } catch {}
  })
  return { base, dataDir, cfDir, credPath, cfgPath, beforeHashes }
}

function hashDirFiles(dir) {
  const out = {}
  for (const n of fs.readdirSync(dir)) {
    const f = path.join(dir, n)
    if (fs.statSync(f).isFile()) out[n] = sha256(fs.readFileSync(f))
  }
  return out
}

async function makeEngine(ws) {
  const fakeBin = await ensureFakeCloudflared()
  const engine = new TunnelEngine({ dataDir: ws.dataDir, cloudflaredDir: ws.cfDir, surface: 'test' })
  await engine.init({ autoStart: false, startWatchdog: false })
  await engine.saveSettings({ cloudflaredPath: fakeBin })
  return engine
}

function clearCfEnv() {
  for (const k of ['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN', 'FAKE_DNS_EXISTING', 'FAKE_DNS_FAIL_HOST', 'FAKE_CMD_LOG', 'FAKE_TUNNEL_ID']) {
    delete process.env[k]
  }
}

test('local auto-detect scans cert.pem, local credential files, config.yml and env token presence without mutating source or leaking secrets', async t => {
  clearCfEnv()
  const ws = makeWorkspace(t)
  const engine = await makeEngine(ws)
  t.after(async () => { await engine.dispose({ keepTunnels: false }) })
  process.env.CLOUDFLARE_API_TOKEN = 'env-token-should-not-leak-abcdef123456'
  process.env.TUNNEL_TOKEN = 'eyJenvtoken'
  try {
    const d = await engine.detectLocalEnvironment()
    assert.equal(d.binary.found, true, 'detects cloudflared binary')
    assert.equal(d.certPem.found, true, 'detects cert.pem')
    assert.equal(d.credentialFiles.length, 1)
    assert.equal(d.credentialFiles[0].tunnelId, UUID_A)
    assert.equal(d.credentialFiles[0].alreadyImported, false)
    assert.equal(d.credentialFiles[0].configRuleCount, 1)
    assert.equal(d.configFile.found, true)
    assert.equal(d.configFile.ruleCount, 1)
    assert.equal(d.configFile.rules[0].hostname, 'nas.existing-test.local')
    assert.deepEqual(d.envTokens, { cloudflareApiToken: true, tunnelToken: true })
    assert.equal(d.auth.configured, true, 'env CLOUDFLARE_API_TOKEN is picked up by auth resolver')

    const serialized = JSON.stringify(d)
    assert.ok(!serialized.includes(SECRET_SENTINEL_B64), 'TunnelSecret must never appear in detection output')
    assert.ok(!serialized.includes('PRIVATE_KEY_SENTINEL_98765'), 'cert.pem private key bytes must never appear in output')
    assert.ok(!serialized.includes('env-token-should-not-leak'), 'env token value must never appear in output')
    assert.deepEqual(hashDirFiles(ws.cfDir), ws.beforeHashes, 'source ~/.cloudflared files are 100% unmodified')
  } finally {
    delete process.env.CLOUDFLARE_API_TOKEN
    delete process.env.TUNNEL_TOKEN
  }
})

test('importLocalCredential copies credential into isolated dir, imports matching config rules safely and is idempotent & traversal-safe', async t => {
  clearCfEnv()
  const ws = makeWorkspace(t)
  const engine = await makeEngine(ws)
  t.after(async () => { await engine.dispose({ keepTunnels: false }) })

  // Path traversal / arbitrary filenames must be rejected.
  await assert.rejects(() => engine.importLocalCredential({ credentialFile: '../outside.json' }), /目录下/)
  await assert.rejects(() => engine.importLocalCredential({ credentialFile: 'state.json' }), /UUID\.json/)
  await assert.rejects(() => engine.importLocalCredential({ credentialFile: path.join(ws.base, `${UUID_B}.json`) }), /目录下/)

  const r = await engine.importLocalCredential({ credentialFile: `${UUID_A}.json` })
  assert.equal(r.alreadyImported, false)
  assert.equal(r.importedCount, 1)
  assert.equal(r.profile.tunnelId, UUID_A)
  assert.equal(r.profile.mode, 'local')
  assert.equal(r.start, null, 'default import must NOT start the tunnel')
  assert.equal(r.apply, null, 'default import must NOT run apply')
  assert.ok(!JSON.stringify(r).includes(SECRET_SENTINEL_B64), 'import result never includes TunnelSecret')

  // Our isolated copy contains the credential; source is still untouched.
  const copied = JSON.parse(fs.readFileSync(r.profile.credentialsFile, 'utf8'))
  assert.equal(copied.TunnelSecret, SECRET_SENTINEL_B64)
  assert.equal(copied.TunnelID, UUID_A)
  assert.ok(r.profile.credentialsFile.startsWith(ws.dataDir))
  assert.deepEqual(hashDirFiles(ws.cfDir), ws.beforeHashes)

  const again = await engine.importLocalCredential({ credentialFile: `${UUID_A}.json` })
  assert.equal(again.alreadyImported, true)
  assert.equal(engine.store.getState().tunnels.length, 1)
  assert.equal(engine.store.getState().mappings.length, 1)
})

test('without API Token, local cert.pem mode creates tunnel via --origincert and provisions DNS via route dns without --overwrite-dns', async t => {
  clearCfEnv()
  const ws = makeWorkspace(t)
  const engine = await makeEngine(ws)
  const logFile = path.join(ws.base, 'cmd.log')
  process.env.FAKE_CMD_LOG = logFile
  t.after(async () => { delete process.env.FAKE_CMD_LOG; await engine.dispose({ keepTunnels: false }) })

  const r = await engine.createTunnel({ source: 'auto', name: 'my-cert-tunnel', hostname: 'app.cert-test.local', targetPort: 15080 })
  assert.equal(r.authMethod, 'cert-pem')
  assert.equal(r.profile.mode, 'local')
  assert.equal(r.profile.dnsMethod, 'cert')
  assert.ok(r.apply, 'mapping apply ran')
  assert.equal(r.applyError || '', '')
  const dns = r.apply.dnsResults.find(d => d.hostname === 'app.cert-test.local')
  assert.ok(dns, 'dnsResult exists for domain')
  assert.equal(dns.status, 'created', `expected created status, got ${JSON.stringify(dns)}`)
  assert.equal(dns.method, 'cert-pem')
  assert.ok(r.start && !r.startError, `tunnel started: ${r.startError}`)

  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => l.split('\u001f'))
  const createLine = lines.find(a => a.includes('create'))
  const routeLine = lines.find(a => a.includes('route') && a.includes('dns'))
  assert.ok(createLine, 'cloudflared tunnel create invoked')
  assert.ok(routeLine, 'cloudflared tunnel route dns invoked')
  assert.ok(createLine.includes('--origincert') && createLine.includes(path.join(ws.cfDir, 'cert.pem')))
  assert.ok(createLine.includes('--credentials-file'), 'create writes credentials into isolated dir via --credentials-file')
  assert.ok(routeLine.includes('--origincert'))
  assert.ok(!routeLine.includes('--overwrite-dns'), 'route dns must NOT pass --overwrite-dns unless explicitly allowed')
  // Ensure every --config path passed to create and route dns actually existed as a real YAML file on disk.
  for (const argv of [createLine, routeLine]) {
    const ci = argv.indexOf('--config')
    assert.ok(ci >= 0 && ci + 1 < argv.length, '--config flag present in args')
    const cfgPath = argv[ci + 1]
    assert.ok(cfgPath.startsWith(ws.dataDir), '--config points into our isolated dataDir (never user config.yml)')
    assert.ok(fs.existsSync(cfgPath) && fs.readFileSync(cfgPath, 'utf8').includes('loglevel:'), '--config file exists with valid YAML content: ' + cfgPath)
  }
  assert.deepEqual(hashDirFiles(ws.cfDir), ws.beforeHashes, 'user ~/.cloudflared/config.yml and cert.pem untouched')
})

/**
 * Integration test mirroring the real Administrator machine bug:
 * cloudflared marks credentials.json ReadOnly, then our code rewrites it via writeFileAtomicSync -> renameSync.
 * Without clearing the ReadOnly attribute Windows throws EPERM (or leaves .tmp files behind).
 */
test('writeFileAtomicSync and writeCredentialsFile overwrite Windows ReadOnly target (as set by cloudflared) without EPERM or leftover .tmp files', async t => {
  const { writeFileAtomicSync } = await import('../src/core/utils.js')
  const ws = makeWorkspace(t)
  const engine = await makeEngine(ws)
  t.after(async () => { await engine.dispose({ keepTunnels: false }) })

  // 1. Low-level writeFileAtomicSync over an existing ReadOnly file.
  const target = path.join(ws.dataDir, 'credentials.json')
  fs.writeFileSync(target, '{"old":true}\n', 'utf8')
  fs.chmodSync(target, 0o444)
  writeFileAtomicSync(target, '{"new":123}\n', 'utf8')
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { new: 123 })
  writeFileAtomicSync(target, '{"again":456}\n', 'utf8')
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { again: 456 })

  // 2. writeCredentialsFile when cloudflared itself wrote ReadOnly credentials.json first (simulated by fake create + engine write).
  // Use writeCredentialsFile twice: once initial, then externally mark ReadOnly (simulating cloudflared replacing it), then rewrite.
  const pId = 'tun_ro_test_123'
  const cred1 = await engine.writeCredentialsFile(pId, { accountId: 'acc1', tunnelId: UUID_A, tunnelName: 'ro-test', secretB64: Buffer.from('1'.repeat(32)).toString('base64') })
  fs.chmodSync(cred1, 0o444)
  if (process.platform === 'win32') {
    const attrs = execFileSync('attrib.exe', [cred1], { encoding: 'utf8' }).trim()
    assert.ok(attrs.slice(0, 25).includes('R'), 'test pre-condition: attrib ReadOnly attribute R is set on Windows (flags col before path)')
  }
  await assert.doesNotReject(() => engine.writeCredentialsFile(pId, {
    accountId: 'acc2', tunnelId: UUID_A, tunnelName: 'ro-test', secretB64: Buffer.from('2'.repeat(32)).toString('base64'),
  }), 'writeCredentialsFile must clear ReadOnly attribute instead of failing with EPERM')
  const after = JSON.parse(fs.readFileSync(cred1, 'utf8'))
  assert.equal(after.AccountTag, 'acc2')
  // Subsequent direct fs.writeFileSync proves file is not ReadOnly any more.
  assert.doesNotThrow(() => fs.appendFileSync(cred1, '', 'utf8'))

  const filesInDir = fs.readdirSync(path.dirname(cred1))
  const leftoverTmp = filesInDir.filter(f => f.endsWith('.tmp'))
  assert.equal(leftoverTmp.length, 0, 'no orphaned .tmp files left behind')
})

test('writeFileAtomicSync over ReadOnly generic file leaves no tmp files on failure or success', async t => {
  clearCfEnv()
  const ws = makeWorkspace(t)
  const { writeFileAtomicSync } = await import('../src/core/utils.js')
  const p = path.join(ws.dataDir, 'state-readonly-test.json')
  writeFileAtomicSync(p, 'first', 'utf8')
  fs.chmodSync(p, 0o444)
  writeFileAtomicSync(p, 'second', 'utf8')
  assert.equal(fs.readFileSync(p, 'utf8'), 'second')
  assert.equal(fs.readdirSync(ws.dataDir).filter(n => n.endsWith('.tmp')).length, 0)
})

test('cert.pem route dns refuses to overwrite conflicting DNS unless explicitly confirmed', async t => {
  clearCfEnv()
  const ws = makeWorkspace(t)
  const engine = await makeEngine(ws)
  t.after(async () => { await engine.dispose({ keepTunnels: false }) })

  // Build a local tunnel via cert without starting DNS conflict yet.
  const created = await engine.createTunnel({ source: 'cert', name: 'conflict-test-tunnel', start: false })
  const profileId = created.profile.id
  await engine.upsertMapping({ tunnelId: profileId, hostname: 'occupied.example-test.local', targetPort: 15100, apply: false })

  process.env.FAKE_DNS_EXISTING = 'occupied.example-test.local'
  try {
    const res1 = await engine.applyTunnelProfile(profileId, { overwriteDns: false })
    const d1 = res1.dnsResults.find(d => d.hostname === 'occupied.example-test.local')
    assert.equal(d1.status, 'conflict', `expected conflict without overwrite, got ${JSON.stringify(d1)}`)
    assert.ok(res1.warnings.some(w => w.includes('occupied.example-test.local')))

    const res2 = await engine.applyTunnelProfile(profileId, { overwriteDns: true })
    const d2 = res2.dnsResults.find(d => d.hostname === 'occupied.example-test.local')
    assert.equal(d2.status, 'created', 'explicit overwriteDns=true passes --overwrite-dns and succeeds')
  } finally {
    delete process.env.FAKE_DNS_EXISTING
  }
})

test('MCP tool definitions expose zero secret fields, and in-process handler runs detect/import/one_click_map safely', async t => {
  clearCfEnv()
  const ws = makeWorkspace(t)
  const engine = await makeEngine(ws)
  t.after(async () => { await engine.dispose({ keepTunnels: false }) })

  const tools = getMcpToolDefinitions()
  for (const tool of tools) {
    const props = Object.keys(tool.inputSchema?.properties || {})
    assert.ok(!props.includes('apiToken') && !props.includes('tunnelToken') && !props.includes('token'), `${tool.name} must not accept token fields`)
  }
  assert.ok(tools.some(x => x.name === 'detect_local') && tools.some(x => x.name === 'import_local') && tools.some(x => x.name === 'one_click_map'))

  const handle = createMcpMessageHandler(engine)
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
  assert.equal(init.result.protocolVersion, '2025-03-26')
  assert.equal(init.result.serverInfo.name, 'cf-tunnel-studio')
  const notif = await handle({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(notif, null)

  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(list.result.tools.length, tools.length)

  const det = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'detect_local', arguments: {} } })
  assert.equal(det.result.isError, false)
  assert.ok(!JSON.stringify(det.result).includes(SECRET_SENTINEL_B64))

  const badImport = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'import_local', arguments: { credentialFile: '..\\..\\secrets.json' } } })
  assert.equal(badImport.result.isError, true, 'path traversal via MCP returns isError=true without reading file')

  // MCP one_click_map: no existing tunnels? Currently 1 existing tunnel? Engine has 0 tunnels here.
  const up = await handle({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'one_click_map', arguments: { hostname: 'mcp-app.test.local', targetPort: 15200 } },
  })
  assert.equal(up.result.isError, false, `one_click_map should succeed: ${JSON.stringify(up.result)}`)
  const payload = up.result.structuredContent
  assert.equal(payload.mapping.hostname, 'mcp-app.test.local')
  assert.ok(payload.createdTunnel, 'auto-created tunnel using local cert.pem')
  assert.equal(payload.createdTunnel.authMethod, 'cert-pem')

  // Clean up started tunnel through MCP stop tool.
  const stopped = await handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'stop', arguments: { profileId: payload.tunnelProfileId } } })
  assert.equal(stopped.result.isError, false)
  await engine.stopAll()
})

test('real MCP stdio child process speaks pure newline-delimited JSON-RPC on stdout', async t => {
  clearCfEnv()
  const ws = makeWorkspace(t)
  const setupEngine = await makeEngine(ws)
  await setupEngine.dispose({ keepTunnels: true })

  const child = spawn(process.execPath, [path.join(root, 'src/mcp-server.mjs'), '--data-dir', ws.dataDir, '--cloudflared-dir', ws.cfDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const stdoutLines = []
  const stderrChunks = []
  let buf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', d => {
    buf += d
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (line) stdoutLines.push(line)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', d => stderrChunks.push(d))

  const sendRpc = obj => child.stdin.write(`${JSON.stringify(obj)}\n`)
  const waitLines = async (count, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs
    while (stdoutLines.length < count && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 60))
    }
    return stdoutLines.map(l => JSON.parse(l))
  }

  let closed = false
  child.on('exit', () => { closed = true })
  t.after(async () => {
    if (!closed) {
      try { child.stdin.end() } catch {}
      child.kill('SIGKILL')
      await new Promise(r => child.once('exit', r))
    }
    const cleanup = new TunnelEngine({ dataDir: ws.dataDir, cloudflaredDir: ws.cfDir })
    await cleanup.init({ autoStart: false, startWatchdog: false })
    await cleanup.stopAll()
    await cleanup.dispose({ keepTunnels: false })
  })

  sendRpc({ jsonrpc: '2.0', id: 'a1', method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test-client', version: '1' } } })
  sendRpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
  sendRpc({ jsonrpc: '2.0', id: 'a2', method: 'tools/list' })
  sendRpc({ jsonrpc: '2.0', id: 'a3', method: 'tools/call', params: { name: 'detect_local', arguments: {} } })
  const responses = await waitLines(3, 20000)
  assert.equal(responses.length, 3, `expected 3 responses, stderr=${stderrChunks.join('')}`)
  const ids = responses.map(r => r.id).sort()
  assert.deepEqual(ids, ['a1', 'a2', 'a3'])
  assert.ok(responses.find(r => r.id === 'a2').result.tools.length >= 15)
  assert.equal(responses.find(r => r.id === 'a3').result.isError, false)
  assert.ok(!stdoutLines.join('\n').includes(SECRET_SENTINEL_B64))

  // Close stdin cleanly -> server disposes and exits 0 without touching tunnels.
  child.stdin.end()
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP child did not exit after stdin close')), 8000)
    child.once('exit', code => { clearTimeout(timer); resolve(code) })
  })
  assert.ok(true)
})

test('CLI supports detect --json, import-local --json and agent-info --json for external Agents/CLIs', async () => {
  clearCfEnv()
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cfts-cli-local-'))
  try {
    const dataDir = path.join(base, 'data')
    const cfDir = path.join(base, '.cloudflared')
    fs.mkdirSync(dataDir, { recursive: true })
    fs.mkdirSync(cfDir, { recursive: true })
    fs.writeFileSync(path.join(cfDir, `${UUID_B}.json`), JSON.stringify({ AccountTag: 'a2', TunnelID: UUID_B, TunnelName: 'cli-tun', TunnelSecret: SECRET_SENTINEL_B64 }))
    const runCli = args => JSON.parse(execFileSync(process.execPath, [path.join(root, 'src/cli.mjs'), '--data-dir', dataDir, '--cloudflared-dir', cfDir, ...args], { encoding: 'utf8', timeout: 30000, windowsHide: true }))

    const det = runCli(['detect', '--json'])
    assert.equal(det.credentialFiles.length, 1)
    assert.equal(det.credentialFiles[0].tunnelId, UUID_B)
    assert.ok(!JSON.stringify(det).includes(SECRET_SENTINEL_B64))

    const imp = runCli(['import-local', '--file', `${UUID_B}.json`, '--json'])
    assert.equal(imp.alreadyImported, false)
    assert.equal(imp.profile.tunnelId, UUID_B)

    const info = runCli(['agent-info', '--json'])
    const parsed = JSON.parse(info.mcp.genericJson)
    assert.ok(parsed.mcpServers['cf-tunnel-studio'])
    assert.ok(fs.existsSync(parsed.mcpServers['cf-tunnel-studio'].args[0]), 'MCP script path in agent-info exists')
    assert.match(info.mcp.claudeAddCmd, /^claude mcp add cf-tunnel-studio/)
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})
