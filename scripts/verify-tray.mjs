import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const appDir = path.join(root, 'build/standalone-app')
const exePath = path.join(appDir, 'CfTunnelStudio.exe')
const nodeExe = path.join(appDir, 'runtime', 'node.exe')
const cliScript = path.join(appDir, 'app', 'src', 'cli.mjs')
const dataDir = path.join(root, 'build', `tray-e2e-data-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)

const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
function assert(cond, msg) {
  if (!cond) throw new Error(`TRAY_ASSERT_FAIL: ${msg}`)
  results.push(msg)
  console.log('  ✓ ' + msg)
}

function readRuntime() {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'runtime.json'), 'utf8')) } catch { return null }
}

function findProcessesByDataDir() {
  const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process -Filter \"Name = 'CfTunnelStudio.exe' OR Name = 'node.exe'\" | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress"], { encoding: 'utf8', timeout: 20000, windowsHide: true })
  const list = JSON.parse(ps.stdout || '[]')
  const arr = Array.isArray(list) ? list : (list ? [list] : [])
  const normDir = dataDir.toLowerCase()
  return arr.filter(p => p && typeof p.CommandLine === 'string' && p.CommandLine.toLowerCase().includes(normDir))
}

let trayProc = null
let cleanupTargetPids = new Set()

try {
  assert(fs.existsSync(exePath) && fs.existsSync(nodeExe), '托盘 EXE 与内置 runtime/node.exe 均存在')

  trayProc = spawn(exePath, ['--background', '--data-dir', dataDir], { windowsHide: true, stdio: 'ignore' })
  assert(Boolean(trayProc.pid), `托盘进程已启动（PID ${trayProc.pid}）`)

  let rt = null
  for (let i = 0; i < 80; i++) {
    rt = readRuntime()
    if (rt && rt.url && rt.key && rt.port) break
    await sleep(250)
  }
  assert(Boolean(rt && rt.port && rt.key), `后端服务就绪并写入 runtime.json（http://127.0.0.1:${rt && rt.port}）`)
  assert(rt.port >= 1024, '后端监听端口合法且非特权端口')

  // Authenticated API call via Bearer key
  const apiRes = await fetch(`${rt.url}/api/action`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rt.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'status', params: {} }),
  })
  const apiJson = await apiRes.json()
  assert(apiRes.status === 200 && apiJson.ok === true && apiJson.result.surface === 'standalone', '通过托盘 runtime.json 中的 key 调用管理 API 成功')

  // Static assets all served
  for (const asset of ['/', '/mini-dom.js', '/view-kit.js', '/shared-view.js', '/boot.js', '/icon.png']) {
    const r = await fetch(`${rt.url}${asset}`, { headers: { Authorization: `Bearer ${rt.key}` } })
    assert(r.status === 200, `静态资源 ${asset} 返回 HTTP 200`)
  }

  // Bundled runtime CLI works without system Node on PATH
  const cliOut = execFileSync(nodeExe, [cliScript, 'status', '--data-dir', dataDir, '--json'], { encoding: 'utf8', timeout: 20000, windowsHide: true })
  const cliJson = JSON.parse(cliOut)
  assert(cliJson.surface === 'cli' && Array.isArray(cliJson.mappings), '内置 node.exe 运行 cli.mjs 输出合法 JSON 状态')

  const cmdOut = execFileSync('cmd.exe', ['/c', path.join(appDir, 'cf-tunnel.cmd'), 'list', '--data-dir', dataDir], { encoding: 'utf8', timeout: 20000, windowsHide: true })
  assert(cmdOut.includes('暂无映射') || cmdOut.trim().length > 0, 'cf-tunnel.cmd 包装脚本在 cmd.exe 下正常执行')

  // Second tray instance on same dataDir exits without spawning a second server
  const proc2 = spawn(exePath, ['--background', '--data-dir', dataDir], { windowsHide: true, stdio: 'ignore' })
  const exitedCode = await new Promise(resolve => {
    const t = setTimeout(() => resolve('timeout'), 10000)
    proc2.on('exit', code => { clearTimeout(t); resolve(code) })
  })
  if (exitedCode === 'timeout') { try { proc2.kill('SIGKILL') } catch {} }
  assert(exitedCode !== 'timeout' && exitedCode === 0, `同数据目录第二个托盘实例自动退出（exit=${exitedCode}，单实例生效）`)

  const procsNow = findProcessesByDataDir()
  const trayProcs = procsNow.filter(p => /CfTunnelStudio\.exe$/i.test(p.ExecutablePath || '') || p.Name === 'CfTunnelStudio.exe')
  assert(trayProcs.length === 1, `数据目录对应托盘宿主只有 1 个（实际 ${trayProcs.length}）`)

  // Crash-recovery watchdog: kill node child, TrayHost restarts it automatically.
  const firstNodePid = rt.pid
  const firstServerExitAt = Date.now()
  void firstServerExitAt
  try { process.kill(firstNodePid, 'SIGKILL') } catch {}
  let rtAfterRestart = null
  for (let i = 0; i < 80; i++) {
    await sleep(300)
    const cur = readRuntime()
    if (cur && cur.pid && cur.pid !== firstNodePid && cur.url) {
      const okFetch = await fetch(`${cur.url}/api/action`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cur.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'status', params: {} }),
      }).then(r => r.json()).catch(() => null)
      if (okFetch && okFetch.ok) { rtAfterRestart = cur; break }
    }
  }
  assert(Boolean(rtAfterRestart && rtAfterRestart.pid !== firstNodePid), `看门狗检测到后端退出后自动恢复新实例（新 PID ${rtAfterRestart && rtAfterRestart.pid}）`)

  // Exit regression: exiting via --stop (same BeginExit path as tray menu exit) must terminate BOTH tray EXE and backend node.
  const origTrayPid = trayProc.pid
  const trayExitPromise = new Promise(resolve => {
    const t = setTimeout(() => resolve('timeout'), 18000)
    trayProc.once('exit', code => { clearTimeout(t); resolve(code) })
  })
  execFileSync(exePath, ['--stop', '--data-dir', dataDir], { encoding: 'utf8', timeout: 30000, windowsHide: true })
  const trayExitResult = await trayExitPromise
  assert(trayExitResult !== 'timeout' && trayExitResult === 0, `点击退出路径后托盘宿主 EXE 进程彻底退出（PID ${origTrayPid}, exit=${trayExitResult}）`)

  let nodeGone = false
  for (let i = 0; i < 30; i++) {
    try { process.kill(rtAfterRestart.pid, 0); await sleep(200) } catch { nodeGone = true; break }
  }
  assert(nodeGone, '退出后对应后端 node.exe 进程也已退出（未被孤立保留）')
  const afterExitProcs = findProcessesByDataDir()
  assert(afterExitProcs.length === 0, `退出后该数据目录无任何残留托盘/后端进程（实际 ${afterExitProcs.length}）`)

  // Clean restart after exit proves mutex released and state not corrupted.
  const trayProc2 = spawn(exePath, ['--background', '--data-dir', dataDir], { windowsHide: true, stdio: 'ignore' })
  trayProc = trayProc2
  let rt2 = null
  for (let i = 0; i < 80; i++) {
    await sleep(250)
    const cur = readRuntime()
    if (cur && cur.pid && cur.pid !== rtAfterRestart.pid) {
      const ok = await fetch(`${cur.url}/api/action`, { method: 'POST', headers: { Authorization: `Bearer ${cur.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status', params: {} }) }).then(r => r.json()).catch(() => null)
      if (ok && ok.ok) { rt2 = cur; break }
    }
  }
  assert(Boolean(rt2 && rt2.pid !== rtAfterRestart.pid), '退出后重新启动新实例正常拉起后端并释放互斥锁（无单实例残留锁）')
  execFileSync(exePath, ['--stop', '--data-dir', dataDir], { encoding: 'utf8', timeout: 30000, windowsHide: true })
  await sleep(500)

  console.log('TRAY_VERIFICATION=PASS')
} finally {
  const procs = findProcessesByDataDir()
  // Only kill exact CfTunnelStudio.exe or runtime node processes matching this temp dataDir.
  for (const p of procs) {
    if (p.ExecutablePath && path.resolve(p.ExecutablePath).toLowerCase().startsWith(path.resolve(appDir).toLowerCase())) {
      cleanupTargetPids.add(p.ProcessId)
    }
  }
  for (const pid of cleanupTargetPids) {
    try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 8000 }) } catch {}
  }
  await sleep(600)
  try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch {}
}
process.exit(0)
