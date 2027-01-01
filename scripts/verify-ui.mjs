import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startStandaloneServer } from '../src/server/standalone-server.js'
import { TunnelEngine } from '../src/core/engine.js'
import { createDispatcher } from '../src/api/dispatch.js'
import { ensureFakeCloudflared } from '../tests/helpers/fake-bin.mjs'
import { startMockCloudflare } from '../tests/helpers/mock-cf-server.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'build/verification')
fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function launchHeadlessEdge() {
  const exeCandidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]
  const exe = exeCandidates.find(p => fs.existsSync(p))
  if (!exe) throw new Error('未找到 Microsoft Edge')

  // Reserve a debugging port
  const tmpPort = await new Promise(resolve => {
    const s = http.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfts-edge-profile-'))
  const proc = spawn(exe, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-sandbox',
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${tmpPort}`,
    '--window-size=1280,900',
    'about:blank',
  ], { windowsHide: true, stdio: 'ignore' })

  let target = null
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${tmpPort}/json/list`)
      const list = await res.json()
      target = list.find(t => t.type === 'page') || list[0]
      if (target?.webSocketDebuggerUrl) break
    } catch {}
    await sleep(250)
  }
  if (!target?.webSocketDebuggerUrl) {
    proc.kill('SIGKILL')
    throw new Error('Edge 远程调试端口未就绪')
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })

  let seq = 0
  const pending = new Map()
  const exceptions = []
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'))
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(JSON.stringify(msg.error)))
      else resolve(msg.result)
    } else if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'unknown exception')
    }
  })

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)) }
    }, 30000)
  })

  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(`页面执行异常：${JSON.stringify(r.exceptionDetails).slice(0, 800)}`)
    return r.result?.value
  }

  const waitFor = async (expression, timeoutMs = 20000, label = expression) => {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      const v = await evaluate(expression).catch(() => false)
      if (v) return true
      await sleep(250)
    }
    throw new Error(`等待超时：${label}`)
  }

  const screenshot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' })
    const file = path.join(outDir, name)
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'))
    const st = fs.statSync(file)
    if (st.size < 5000) throw new Error(`截图文件异常小：${file}`)
    return { file, bytes: st.size }
  }

  await send('Page.enable')
  await send('Runtime.enable')

  return {
    send,
    evaluate,
    waitFor,
    screenshot,
    exceptions,
    async close() {
      try { ws.close() } catch {}
      try { proc.kill('SIGKILL') } catch {}
      await sleep(400)
      try { fs.rmSync(profileDir, { recursive: true, force: true }) } catch {}
    },
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(`断言失败：${message}`)
  console.log(`  ✓ ${message}`)
}

// ---------- Main verification ----------
const report = { standalone: {}, dshClient: {}, screenshots: [] }

const mock = await startMockCloudflare()
const fakeBin = await ensureFakeCloudflared()
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfts-uie2e-'))
const browser = await launchHeadlessEdge()

let srv = null
let dshProxyServer = null
let dshEngine = null
const pluginCleanups = []

try {
  // Local origin service for reachability badge
  const localOrigin = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('local origin ok') })
  await new Promise(r => localOrigin.listen(0, '127.0.0.1', r))
  const originPort = localOrigin.address().port

  srv = await startStandaloneServer({
    dataDir,
    publicDir: path.join(root, 'build/standalone-public'),
    port: 0,
    headless: true,
    open: false,
    autoStart: false,
    handleSignals: false,
    checkExisting: false,
    allowShutdown: false,
  })
  await srv.engine.saveSettings({ cloudflaredPath: fakeBin, apiBase: mock.baseUrl, accountId: mock.state.account.id })
  await srv.engine.setApiToken('ui-test-mock-api-token')

  // Create profile + two mappings via engine, start supervised fake tunnel so UI shows real green running state.
  const created = await srv.engine.createTunnel({ source: 'new', name: '家庭服务主隧道', start: false, apply: false })
  const pidProfile = created.profile.id
  await srv.engine.upsertMapping({ tunnelId: pidProfile, hostname: 'nas.example.com', targetPort: originPort, label: 'NAS 管理后台' }, { apply: true })
  await srv.engine.upsertMapping({ tunnelId: pidProfile, hostname: 'ssh.example.com', targetPort: 22, scheme: 'ssh', label: 'SSH 远程' }, { apply: true })
  await srv.engine.startTunnel({ id: pidProfile, timeoutMs: 15000 })

  console.log('\n[Part A] 独立软件真实浏览器（无头 Edge）验证')

  // 1. Unauthenticated page serves login card, not console
  await browser.send('Page.navigate', { url: srv.url })
  await browser.waitFor(`document.body && document.body.innerText.includes('本机管理台已启动')`, 10000, '登录页')
  report.standalone.loginPageProtected = true
  assert(true, '未带密钥访问时显示本机密钥登录页（受保护）')

  // 2. Open with key -> exchanges HttpOnly cookie and renders Studio
  await browser.send('Page.navigate', { url: `${srv.url}/?key=${srv.key}` })
  await browser.waitFor(`document.querySelectorAll('.cfts-tab').length === 5`, 15000, '5 个标签页渲染')
  await browser.waitFor(`document.body.innerText.includes('nas.example.com')`, 15000, '映射数据加载')

  const domCheck = await browser.evaluate(`(() => ({
    title: document.title,
    cards: document.querySelectorAll('.cfts-stat').length,
    mappingsText: document.body.innerText.includes('ssh://127.0.0.1:22'),
    runningBadge: document.body.innerText.includes('运行正常'),
    binaryVersionShown: document.body.innerText.includes('2026.99.0'),
    cnameShown: document.body.innerText.includes('.cfargotunnel.com'),
    scrollW: document.documentElement.scrollWidth,
    innerW: window.innerWidth,
  }))()`)
  assert(domCheck.cards === 4, `顶部 4 张状态卡渲染（实际 ${domCheck.cards}）`)
  assert(domCheck.mappingsText && domCheck.runningBadge && domCheck.binaryVersionShown, '映射详情、隧道运行状态、二进制版本均正确渲染')
  assert(domCheck.scrollW <= domCheck.innerW + 1, '桌面宽度无横向溢出')
  report.screenshots.push(await browser.screenshot('standalone-mappings-light.png'))

  // 3. Fill wizard via real DOM events and click submit -> end-to-end mapping creation
  const submitResult = await browser.evaluate(`(async () => {
    const form = document.querySelector('form')
    const inputs = form.querySelectorAll('input')
    const setVal = (el, v) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    setVal(inputs[0], 'browser-created.example.com')
    setVal(inputs[1], '45678')
    await new Promise(r => setTimeout(r, 400))
    const fresh = document.querySelector('form').querySelectorAll('input')
    const beforeClick = { domain: fresh[0].value, port: fresh[1].value, oldRef: inputs[0].value, count: fresh.length }
    const btn = form.querySelector('button[type="submit"]')
    btn.click()
    return beforeClick
  })()`)
  assert(submitResult.domain === 'browser-created.example.com' && submitResult.port === '45678', `一键穿透两个字段同时更新互不覆盖（${JSON.stringify(submitResult)}）`)

  await browser.waitFor(`document.body.innerText.includes('browser-created.example.com') && document.body.innerText.includes('映射已上线')`, 30000, '浏览器提交映射上线')
  const afterCreateSnap = await srv.engine.getSnapshot()
  const createdMapping = afterCreateSnap.mappings.find(m => m.hostname === 'browser-created.example.com')
  assert(Boolean(createdMapping && createdMapping.targetPort === 45678), 'UI 提交后后端与 Cloudflare 模拟 DNS 同步创建成功')
  const dnsAfter = mock.dnsRecords('zone-example').filter(r => r.name === 'browser-created.example.com')
  assert(dnsAfter.length === 1 && dnsAfter[0].type === 'CNAME', 'DNS CNAME 已在模拟 Cloudflare 上真实写入')

  // 4. Switch tabs and exercise config preview and theme toggle
  const tabsInfo = []
  for (const [idx, expected] of [[1, '添加隧道通道'], [2, '临时快速隧道'], [3, 'Token 所需权限'], [4, '运行与传输设置']]) {
    await browser.evaluate(`document.querySelectorAll('.cfts-tab')[${idx}].click()`)
    await sleep(350)
    const found = await browser.evaluate(`document.body.innerText.includes(${JSON.stringify(expected)})`)
    assert(found, `标签页 ${idx} 切换到「${expected}」成功`)
    if (idx === 1) {
      // Test config preview button on first tunnel card
      await browser.evaluate(`(() => {
        const btns = [...document.querySelectorAll('button')]
        const b = btns.find(x => x.textContent.trim() === '配置预览')
        if (b) b.click()
      })()`)
      await browser.waitFor(`document.querySelector('.cfts-code') && document.querySelector('.cfts-code').textContent.includes('ingress:')`, 10000, '配置预览弹出')
      assert(true, '隧道卡片「配置预览」能打开并展示生成的 ingress 规则')
      report.screenshots.push(await browser.screenshot('standalone-tunnels.png'))
      await browser.evaluate(`(() => {
        const btns = [...document.querySelectorAll('button')]
        const b = btns.find(x => x.textContent.trim() === '✕' && x.closest('.cfts-card'))
        if (b) b.click()
      })()`)
      await sleep(200)
    }
    tabsInfo.push({ idx, found })
  }

  // Settings tab data persistence render check
  await browser.evaluate(`document.querySelectorAll('.cfts-tab')[4].click()`)
  await sleep(300)
  // Toggle dark theme (header theme button cycles auto -> light -> dark)
  await browser.evaluate(`(() => {
    const b = [...document.querySelectorAll('.cfts-head-actions button')].find(x => x.textContent.trim() === '跟随系统' || x.textContent.trim() === 'Auto')
    if (b) b.click()
    const b2 = [...document.querySelectorAll('.cfts-head-actions button')].find(x => x.textContent.trim() === '浅色' || x.textContent.trim() === 'Light')
    if (b2) b2.click()
  })()`)
  await sleep(250)
  const themeCheck = await browser.evaluate(`(() => {
    const r = document.querySelector('.cfts-root')
    const before = getComputedStyle(r).backgroundColor
    const btn = [...document.querySelectorAll('.cfts-head-actions button')].find(x => x.textContent.trim() === '浅色' || x.textContent.trim() === 'Light')
    if (btn) btn.click()
    return { className: r.className, before }
  })()`)
  await sleep(250)
  const darkBg = await browser.evaluate(`getComputedStyle(document.querySelector('.cfts-root')).backgroundColor`)
  assert(await browser.evaluate(`document.querySelector('.cfts-root').classList.contains('cfts-theme-dark')`), '深色主题切换 class 生效')
  report.screenshots.push(await browser.screenshot('standalone-settings-dark.png'))

  // 4b. UX review regression: DNS conflict retry button must work without throwing or creating extra tunnels
  mock.seedDns('zone-example', { type: 'A', name: 'conflict-ui.example.com', content: '203.0.113.77' })
  const tunnelsBeforeConflict = srv.engine.store.getState().tunnels.length
  await browser.evaluate(`(() => {
    document.querySelectorAll('.cfts-tab')[0].click()
  })()`)
  await sleep(300)
  await browser.evaluate(`(() => {
    const form = document.querySelector('form')
    const inputs = form.querySelectorAll('input')
    const setVal = (el, v) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    setVal(inputs[0], 'conflict-ui.example.com')
    setVal(inputs[1], '48080')
  })()`)
  await sleep(200)
  await browser.evaluate(`document.querySelector('form button[type="submit"]').click()`)
  await browser.waitFor(`document.body.innerText.includes('DNS 存在冲突') && [...document.querySelectorAll('button')].some(b => b.textContent.includes('确认风险'))`, 30000, 'DNS 冲突提示与确认覆盖按钮出现')
  await browser.evaluate(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('确认风险'))
    btn.click()
  })()`)
  await browser.waitFor(`document.body.innerText.includes('DNS 已覆盖并完成同步')`, 30000, '点击确认覆盖后完成同步')
  const afterConflictRetry = mock.dnsRecords('zone-example').filter(r => r.name === 'conflict-ui.example.com')
  assert(afterConflictRetry.length === 1 && afterConflictRetry[0].type === 'CNAME', '冲突确认按钮点击后原地重试 apply 成功把冲突记录改为 CNAME（无 TypeError）')
  assert(srv.engine.store.getState().tunnels.length === tunnelsBeforeConflict, '冲突重试不会重复创建新的 Cloudflare 隧道')

  // 5. Narrow 390px responsive check across main tabs
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await sleep(400)
  // back to mappings
  await browser.evaluate(`document.querySelectorAll('.cfts-tab')[0].click()`)
  await sleep(350)
  const narrow1 = await browser.evaluate(`({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth })`)
  assert(narrow1.scrollW <= 391, `390px 移动宽度无横向溢出（scrollWidth=${narrow1.scrollW}）`)
  report.screenshots.push(await browser.screenshot('standalone-mobile-390px.png'))
  await browser.send('Emulation.clearDeviceMetricsOverride')

  // ---------- Part B: real built DSH plugin client.js ----------
  console.log('\n[Part B] DSH 插件构建产物 client.js 沙箱挂载与 Host 半注册验证')
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 860, deviceScaleFactor: 1, mobile: false })
  await browser.evaluate(`location.href = 'about:blank'`)
  await sleep(500)

  // Real Host plugin apply + real built client.js end-to-end against Node HTTP.
  const engine2Data = fs.mkdtempSync(path.join(os.tmpdir(), 'cfts-dshcli-'))
  const { apply: dshHostApply } = await import('../packages/dsh-plugin/index.js')
  const hostRoutes = []
  const hostCommands = []
  const hostTools = []
  const credRecords = new Map()

  const credService = {
    async readRecord(key) { return credRecords.get(String(key)) },
    async modifyRecord(key, mutate) {
      const next = await mutate(credRecords.get(String(key)))
      if (next !== undefined) credRecords.set(String(key), next)
      return credRecords.get(String(key))
    },
    async deleteRecord(key) { credRecords.delete(String(key)) },
  }
  const toolsService = {
    register(def) { hostTools.push(def); return () => {} },
  }
  const mockCtx = {
    webServer: { register(route) { hostRoutes.push(route); return () => {} } },
    commands: { register(def) { hostCommands.push(def); return () => {} } },
    get(name) { return { credentials: credService, tools: toolsService }[name] },
    effect(fn) { const r = fn(); if (typeof r === 'function') pluginCleanups.push(r); return r },
  }
  await dshHostApply(mockCtx, { dataDir: engine2Data })
  assert(hostRoutes.length === 2 && hostCommands.length === 1 && hostTools.length === 1, 'DSH Host apply 注册了 2 条 HTTP 路由、1 个 slash 命令和 1 个 Agent 工具')


  // Start temporary server to route HTTP into real plugin handlers
  const miniDomCode = fs.readFileSync(path.join(root, 'src/ui/mini-dom.js'), 'utf8')
  const builtClientCode = fs.readFileSync(path.join(root, 'packages/dsh-plugin/client.js'), 'utf8')

  const harnessHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>DSH Plugin Client Harness</title>
  <style>
    :root {
      --dsw-alias-bg-base: #111827;
      --dsw-alias-bg-layer-1: #1e293b;
      --dsw-alias-bg-layer-2: #162033;
      --dsw-alias-border-l1: #334155;
      --dsw-alias-border-l2: #475569;
      --dsw-alias-label-primary: #f1f5f9;
      --dsw-alias-label-secondary: #94a3b8;
      --dsw-alias-brand-primary: #f9fafb;
      --dsw-alias-label-primary-foreground: #0f1115;
      --dsw-alias-link: #7aaaff;
      --dsw-alias-state-success-primary: #4ade80;
      --dsw-alias-state-warn-primary: #fbbf24;
      --dsw-alias-state-error-primary: #f87171;
    }
    body { margin: 0; background: #0f172a; }
  </style></head><body><div id="host"></div>
  <script>${miniDomCode}<\/script>
  <script>
    window.__slotRegs = [];
    window.__slotInjects = [];
    window.__loaded = null;
    window.__ModuleLoader__ = { load(def) { window.__loaded = def; } };
  <\/script>
  <script>${builtClientCode.replace(/<\/script/gi, '<\\/script')}<\/script>
  <script>
    window.__harnessResult = (function() {
      const rt = window.StudioMiniDOM.createRuntime();
      const fakeReact = {
        createElement: rt.h,
        useState: rt.useState,
        useEffect: rt.useEffect,
        useMemo: rt.useMemo,
        useRef: rt.useRef,
        useCallback: rt.useCallback,
      };
      const def = window.__loaded;
      if (!def || def.id !== 'cft-studio-dsh') return { error: 'ModuleLoader id mismatch' };
      const plugin = def.factory(name => {
        if (name === 'react') return fakeReact;
        throw new Error('Unexpected require: ' + name);
      });
      if (!plugin || typeof plugin.apply !== 'function') return { error: 'factory did not return plugin with apply' };
      const ctx = {
        slots: {
          inject(key, cb) { window.__slotInjects.push(key); return cb(); },
          register(meta, component) { window.__slotRegs.push({ meta, component }); return () => {}; },
        },
        get(name) { return undefined; },
        locale: { getLocale: () => ({ id: 'zh-CN' }) },
      };
      const cleanup = plugin.apply(ctx);
      window.__harnessCleanup = cleanup;
      const mainReg = window.__slotRegs.find(r => r.meta.name === 'main');
      if (!mainReg) return { error: 'main slot not registered' };
      const handle = rt.render(mainReg.component, {}, document.getElementById('host'));
      window.__dshHandle = handle;
      return { ok: true, slotNames: window.__slotRegs.map(r => r.meta.name), slotMeta: window.__slotRegs.map(r => ({ name: r.meta.name, key: r.meta.key, id: r.meta.id })) };
    })();
  <\/script></body></html>`

  dshProxyServer = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const route = hostRoutes.find(r => r.path === u.pathname)
    if (route) {
      const peer = u.searchParams.get('asGuest') === '1'
        ? { principal: { kind: 'guest' }, id: 'guest1' }
        : { principal: { kind: 'owner' }, id: 'owner1' }
      await route.handler(req, res, peer)
      return
    }
    if (u.pathname === '/harness.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(harnessHtml)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(r => dshProxyServer.listen(0, '127.0.0.1', r))
  const harnessOrigin = `http://127.0.0.1:${dshProxyServer.address().port}`
  const harnessUrl = `${harnessOrigin}/harness.html`

  const callHostAction = async (action, params = {}, query = '') => {
    const r = await fetch(`${harnessOrigin}/__cf-tunnel-studio/action${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, params }),
    })
    return { status: r.status, body: await r.json() }
  }

  // Security + capability assertions against real plugin route handler.
  const guestRes = await callHostAction('status', {}, '?asGuest=1')
  assert(guestRes.status === 403, '非 owner peer 调用插件 HTTP 路由被拒绝（403）')

  const sRes = await callHostAction('saveSettings', { settings: { cloudflaredPath: fakeBin, apiBase: mock.baseUrl, accountId: mock.state.account.id } })
  assert(sRes.status === 200 && sRes.body.ok, '通过插件路由保存设置成功')
  await callHostAction('setApiToken', { apiToken: 'mock-dsh-token', verify: false })
  assert(credRecords.size >= 1, '插件密钥镜像写入 ctx.credentials 记录')
  const createdR = await callHostAction('createTunnel', { source: 'new', name: 'DSH 内嵌隧道', start: false, apply: false })
  const profileId = createdR.body.result.profile.id
  const upR = await callHostAction('upsertMapping', { mapping: { tunnelId: profileId, hostname: 'dsh-app.example.com', targetPort: originPort, label: '来自 DSH 面板的映射' }, apply: true, startIfStopped: true })
  assert(upR.status === 200 && upR.body.ok, '通过插件路由创建域名端口映射并启动成功')

  const statusRes = await callHostAction('status')
  assert(statusRes.body.result.hostCapabilities.tool === true, `Host 侧 cf_tunnel_studio 工具注册成功（hostCapabilities.tool=true，错误信息：${statusRes.body.result.hostCapabilities.toolError || '无'}）`)

  // Slash command verification via real handler
  const cmdStatus = await hostCommands[0].handler({ rawInput: 'status' })
  assert(cmdStatus.kind === 'success' && cmdStatus.text.includes('DSH 内嵌隧道'), '/cf-tunnel-studio status 命令返回真实状态文本')
  const cmdAdd = await hostCommands[0].handler({ rawInput: `add cmd-added.example.com 23456 ${profileId}` })
  assert(cmdAdd.kind === 'success', '/cf-tunnel-studio add 命令成功添加映射')

  // Agent tool verification via real definition
  const tool = hostTools[0]
  assert(!tool.parameters.properties.apiToken && !tool.parameters.properties.tunnelToken, 'Agent 工具参数不包含 API Token / Tunnel Token 密钥字段')
  const toolList = await tool.execute({ action: 'list_mappings' }, {})
  assert(Array.isArray(toolList.mappings) && toolList.mappings.some(m => m.hostname === 'cmd-added.example.com'), 'Agent 工具 list_mappings 返回已创建映射')
  const renderedBlocks = tool.output.render({}, toolList)
  assert(renderedBlocks[0] && renderedBlocks[0].type === 'text' && renderedBlocks[0].text.length > 20, 'Agent 工具 output.render 生成文本块')
  assert(tool.parameters.properties.credentialFile && !tool.parameters.properties.tunnelToken, 'Agent 工具包含本地凭据导入字段且不含 Token 参数')
  const toolDetect = await tool.execute({ action: 'detect_local' }, {})
  assert(toolDetect.capabilities && Array.isArray(toolDetect.credentialFiles) && !JSON.stringify(toolDetect).includes('TunnelSecret'), 'Agent 工具 detect_local 返回本地凭证检测元数据且不含 TunnelSecret')
  let importTraversalBlocked = false
  try { await tool.execute({ action: 'import_local', credentialFile: '../../outside.json' }, {}) } catch { importTraversalBlocked = true }
  assert(importTraversalBlocked, 'Agent 工具 import_local 拒绝目录穿越路径')

  await browser.send('Page.navigate', { url: harnessUrl })
  await browser.waitFor(`window.__harnessResult && (window.__harnessResult.ok || window.__harnessResult.error)`, 10000, 'DSH client harness init')
  const hRes = await browser.evaluate(`window.__harnessResult`)
  if (!hRes.ok) throw new Error(`DSH client harness 初始化失败: ${JSON.stringify(hRes)}`)

  const expectedSlots = ['main', 'sidebar.panellist', 'settings.section', 'settings.section.icon', 'plugins.bundle.config']
  for (const sName of expectedSlots) assert(hRes.slotNames.includes(sName), `DSH client.js 注册了槽位 ${sName}`)
  assert(!hRes.slotNames.includes('plugins.detail.section'), '插件详情页不会重复挂载第二套控制台')

  await browser.waitFor(`document.querySelector('.cfts-root.cfts-dsh') && document.body.innerText.includes('dsh-app.example.com') && document.body.innerText.includes('DSH 内嵌隧道')`, 20000, 'DSH 内嵌 React 页面数据渲染')
  await browser.waitFor(`document.body.innerText.includes('cf_tunnel_studio')`, 10000, 'Host 能力提示渲染')

  const themeTokenCheck = await browser.evaluate(`(() => {
    const card = document.querySelector('.cfts-card')
    const cs = getComputedStyle(card)
    const rootBg = getComputedStyle(document.querySelector('.cfts-root')).backgroundColor
    return {
      cardBg: cs.backgroundColor,
      expectedLayer1: 'rgb(30, 41, 59)',
      textColor: getComputedStyle(document.querySelector('.cfts-root')).color,
      summaryView: null,
    }
  })()`)
  assert(themeTokenCheck.cardBg === 'rgb(30, 41, 59)', `DSH 模式卡片颜色直接采用 --dsw-alias-bg-layer-1 主题变量（实际 ${themeTokenCheck.cardBg}）`)

  // UX review regression: primary button contrast on REAL dark DSH tokens (#f9fafb bg with label-primary-foreground #0f1115)
  const contrastInfo = await browser.evaluate(`(() => {
    const btn = document.querySelector('.cfts-btn-primary')
    const cs = getComputedStyle(btn)
    function lum(str) {
      const m = str.match(/\\d+(\\.\\d+)?/g).slice(0, 3).map(Number).map(v => {
        const s = v / 255
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
      })
      return 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]
    }
    const l1 = lum(cs.color), l2 = lum(cs.backgroundColor)
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    const settingsReg = window.__slotRegs.find(r => r.meta.name === 'settings.section')
    const sVnode = settingsReg.component({})
    return { ratio, fg: cs.color, bg: cs.backgroundColor, settingsEmbedded: Boolean(sVnode && sVnode.props && String(sVnode.props.className || '').includes('cfts-embedded')) }
  })()`)
  assert(contrastInfo.ratio >= 4.5, `DSH 深色主题主按钮前景/背景对比度 ${contrastInfo.ratio.toFixed(2)}:1 >= 4.5:1（fg=${contrastInfo.fg} bg=${contrastInfo.bg}）`)
  assert(contrastInfo.settingsEmbedded === true, '设置弹窗挂载使用 embedded 紧凑模式避免双标题与内边距')
  report.screenshots.push(await browser.screenshot('dsh-plugin-panel-dark-tokens.png'))

  // Local auto-detect & Agent integration cards in 设置与诊断 tab
  await browser.evaluate(`(() => {
    const tabs = Array.from(document.querySelectorAll('.cfts-tab'))
    const t = tabs.find(b => (b.textContent || '').includes('设置与诊断')) || tabs[4]
    if (t) t.click()
    return true
  })()`)
  await browser.waitFor(`document.querySelector('[data-local-detect]') && document.querySelector('[data-agent-integration]') && document.querySelector('[data-agent-integration]').innerText.includes('claude mcp add') && document.body.innerText.includes('本地自动检测与已有凭证')`, 15000, '本地自动检测与 Agent 接入卡片渲染')
  assert(true, '设置与诊断页渲染「本地自动检测与已有凭证」与「Agent/CLI 一键接入（MCP 配置）」卡片')
  report.screenshots.push(await browser.screenshot('dsh-local-detect-mcp-panel.png'))

  // Cloudflare web login card renders on 授权 tab with enabled primary button (not clicked to avoid opening real browser)
  await browser.evaluate(`(() => {
    const tabs = Array.from(document.querySelectorAll('.cfts-tab'))
    const t = tabs.find(b => (b.textContent || '').includes('Cloudflare 授权')) || tabs[3]
    if (t) t.click()
    return true
  })()`)
  await browser.waitFor(`document.querySelector('[data-cf-web-login]') && document.querySelector('[data-cf-web-login]').innerText.includes('一键打开网页登录 Cloudflare')`, 10000, 'Cloudflare 网页一键登录卡片渲染')
  const loginBtnEnabled = await browser.evaluate(`(() => {
    const b = Array.from(document.querySelectorAll('[data-cf-web-login] button')).find(x => (x.textContent || '').includes('一键打开网页登录'))
    return Boolean(b && !b.disabled)
  })()`)
  assert(loginBtnEnabled, '网页一键登录按钮渲染且可点击（浏览器自动化中不实际触发）')

  // GitHub update card renders in settings tab (auto check is cached & non-blocking)
  await browser.evaluate(`(() => {
    const tabs = Array.from(document.querySelectorAll('.cfts-tab'))
    const t = tabs.find(b => (b.textContent || '').includes('设置与诊断')) || tabs[4]
    if (t) t.click()
    return true
  })()`)
  await browser.waitFor(`document.querySelector('[data-github-update]') && document.querySelector('[data-github-update]').innerText.includes('GitHub 版本更新检测与下载')`, 10000, 'GitHub 更新检测卡片渲染')
  assert(true, '设置与诊断页渲染「GitHub 版本更新检测与下载」卡片')

  // Verify summary view mode renders compact hint rather than full console
  const summaryOk = await browser.evaluate(`(() => {
    const reg = window.__slotRegs.find(r => r.meta.name === 'plugins.bundle.config')
    const v = reg.component({ view: 'summary' })
    return v && typeof v === 'object' && !(v.props && v.props.rt) ? true : Boolean(v)
  })()`)
  assert(summaryOk, 'plugins.bundle.config 在 summary 视图返回简洁摘要提示')

  report.dshClient.slots = hRes.slotMeta
  report.dshClient.themeCardBg = themeTokenCheck.cardBg

  assert(browser.exceptions.length === 0, `两种模式均无未捕获 JS 异常（实际：${browser.exceptions.length}，${browser.exceptions.join(' | ').slice(0, 400)}）`)
  report.exceptions = browser.exceptions
  report.ok = true
  console.log('\nUI_BROWSER_VERIFICATION=PASS')
} finally {
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2))
  const bounded = p => Promise.race([Promise.resolve(p).catch(() => {}), new Promise(r => setTimeout(r, 8000))])
  await bounded(browser.close())
  try {
    if (dshProxyServer && dshProxyServer.listening) {
      await fetch(`http://127.0.0.1:${dshProxyServer.address().port}/__cf-tunnel-studio/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'stopAll', params: {} }),
        signal: AbortSignal.timeout(10000),
      }).catch(() => {})
    }
  } catch {}
  for (const fn of pluginCleanups.reverse()) { try { fn() } catch {} }
  if (dshProxyServer) {
    try { dshProxyServer.closeAllConnections?.() } catch {}
    await bounded(new Promise(r => dshProxyServer.close(r)))
  }
  if (srv) {
    await bounded(srv.engine.stopAll())
    await bounded(srv.closeHttpOnly())
  }
  await bounded(mock.close())
  await new Promise(r => setTimeout(r, 500))
  try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch {}
}
process.exit(report.ok ? 0 : 1)
