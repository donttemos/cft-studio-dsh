import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import zlib from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const skipRuntime = process.argv.includes('--skip-runtime')

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8')
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true })
}

function writeFileAtomic(file, content) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, content)
  try { if (fs.existsSync(file)) fs.chmodSync(file, 0o666) } catch {}
  fs.renameSync(tmp, file)
}

function copyDirFiles(srcDir, destDir, filter = () => true) {
  ensureDir(destDir)
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (!ent.isFile() || !filter(ent.name)) continue
    const target = path.join(destDir, ent.name)
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    fs.copyFileSync(path.join(srcDir, ent.name), tmp)
    try { if (fs.existsSync(target)) fs.chmodSync(target, 0o666) } catch {}
    fs.renameSync(tmp, target)
  }
}

function checkJsSyntax(label, code, filename = label) {
  try {
    new vm.Script(code, { filename })
  } catch (error) {
    console.error(`[build] 语法检查失败：${label}\n${error.stack}`)
    throw error
  }
}

// ---------- 1. Pure-JS PNG + ICO generator (original artwork) ----------
function crc32(buf) {
  let table = crc32.table
  if (!table) {
    table = crc32.table = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
      let c = i
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
      table[i] = c >>> 0
    }
  }
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crcBuf])
}

function makeIconPng(size = 64) {
  const px = Buffer.alloc(size * size * 4)
  const set = (x, y, r, g, b, a = 255) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    const i = (y * size + x) * 4
    px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a
  }
  const radius = size * 0.22
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Rounded square signed check
      const cx = Math.min(Math.max(x, radius), size - 1 - radius)
      const cy = Math.min(Math.max(y, radius), size - 1 - radius)
      const dist = Math.hypot(x - cx, y - cy)
      if (dist > radius) continue
      const t = y / size
      set(x, y, Math.round(42 + 20 * t), Math.round(104 + 30 * t), Math.round(232 - 10 * t), 255)
    }
  }
  // Cloud body (white)
  const circle = (cx, cy, r) => {
    for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++) {
      for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
        if (Math.hypot(x - cx, y - cy) <= r) set(x, y, 255, 255, 255, 255)
      }
    }
  }
  const fillRect = (x0, y0, x1, y1, r, g, b) => {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) set(x, y, r, g, b, 255)
  }
  const u = size / 64
  circle(23 * u, 31 * u, 9 * u)
  circle(35 * u, 26 * u, 11 * u)
  circle(44 * u, 33 * u, 8 * u)
  fillRect(17 * u, 29 * u, 48 * u, 38 * u, 255, 255, 255)

  // Cut tunnel arch hole (blue) and draw orange portal dot
  const blue = (x, y) => {
    const t = y / size
    set(x, y, Math.round(42 + 20 * t), Math.round(104 + 30 * t), Math.round(232 - 10 * t), 255)
  }
  for (let y = 25 * u; y <= 39 * u; y++) {
    for (let x = 25 * u; x <= 37 * u; x++) {
      const arch = y >= 31 * u ? (x >= 25 * u && x <= 37 * u) : Math.hypot(x - 31 * u, y - 31 * u) <= 6 * u
      if (arch) blue(x, y)
    }
  }
  circle(31 * u, 34.5 * u, 2.2 * u)
  for (let y = Math.floor(34.5 * u - 2.2 * u); y <= Math.ceil(34.5 * u + 2.2 * u); y++) {
    for (let x = Math.floor(31 * u - 2.2 * u); x <= Math.ceil(31 * u + 2.2 * u); x++) {
      if (Math.hypot(x - 31 * u, y - 34.5 * u) <= 2.2 * u) set(x, y, 246, 130, 31, 255)
    }
  }

  // Encode PNG
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1)
    raw[rowStart] = 0
    px.copy(raw, rowStart + 1, y * size * 4, (y + 1) * size * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function makeIcoFromPng(png, size = 64) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(1, 4)
  const entry = Buffer.alloc(16)
  entry[0] = size >= 256 ? 0 : size
  entry[1] = size >= 256 ? 0 : size
  entry[2] = 0
  entry[3] = 0
  entry.writeUInt16LE(1, 4)
  entry.writeUInt16LE(32, 6)
  entry.writeUInt32LE(png.length, 8)
  entry.writeUInt32LE(22, 12)
  return Buffer.concat([header, entry, png])
}

// ---------- 2. Sync core + api into DSH plugin package ----------
const pluginDir = path.join(root, 'packages', 'dsh-plugin')
fs.rmSync(path.join(pluginDir, 'core'), { recursive: true, force: true })
fs.rmSync(path.join(pluginDir, 'api'), { recursive: true, force: true })
copyDirFiles(path.join(root, 'src/core'), path.join(pluginDir, 'core'), n => n.endsWith('.js'))
copyDirFiles(path.join(root, 'src/api'), path.join(pluginDir, 'api'), n => n.endsWith('.js'))
fs.copyFileSync(path.join(root, 'src/mcp-server.mjs'), path.join(pluginDir, 'mcp-server.mjs'))

const iconPng = makeIconPng(64)
const icoBuf = makeIcoFromPng(iconPng, 64)
ensureDir(path.join(root, 'build'))
fs.writeFileSync(path.join(root, 'build', 'icon.ico'), icoBuf)
fs.writeFileSync(path.join(root, 'build', 'icon.png'), iconPng)

// ---------- 3. Build DSH client.js ----------
const viewKitSrc = read('src/ui/view-kit.js')
const sharedViewSrc = read('src/ui/shared-view.js')
const clientBodySrc = read('src/dsh/client-body.js')

checkJsSyntax('view-kit.js', viewKitSrc)
checkJsSyntax('shared-view.js', sharedViewSrc)
checkJsSyntax('mini-dom.js', read('src/ui/mini-dom.js'))

const dshClientCode = `window.__ModuleLoader__.load({
    id: 'cft-studio-dsh',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const R = {
      h: React.createElement,
      useState: React.useState,
      useEffect: React.useEffect,
      useMemo: React.useMemo,
      useRef: React.useRef,
      useCallback: React.useCallback,
    }
    const PACKAGE_ID = 'cft-studio-dsh'

${viewKitSrc}

${sharedViewSrc}

${clientBodySrc}

    return {
      inject: ['slots'],
      apply(ctx) {
        return applyClient(ctx)
      },
    }
  },
})
`
checkJsSyntax('dsh client.js', dshClientCode, 'dsh-client.js')
writeFileAtomic(path.join(pluginDir, 'client.js'), dshClientCode)

// ---------- 4. Build standalone public assets ----------
const publicSrcOut = path.join(root, 'build/standalone-public')
fs.rmSync(publicSrcOut, { recursive: true, force: true })
ensureDir(publicSrcOut)
fs.copyFileSync(path.join(root, 'src/ui/mini-dom.js'), path.join(publicSrcOut, 'mini-dom.js'))
fs.copyFileSync(path.join(root, 'src/ui/view-kit.js'), path.join(publicSrcOut, 'view-kit.js'))
fs.copyFileSync(path.join(root, 'src/ui/shared-view.js'), path.join(publicSrcOut, 'shared-view.js'))
fs.copyFileSync(path.join(root, 'src/ui/standalone-boot.js'), path.join(publicSrcOut, 'boot.js'))
fs.writeFileSync(path.join(publicSrcOut, 'icon.png'), iconPng)
fs.writeFileSync(path.join(publicSrcOut, 'icon.ico'), icoBuf)

const indexHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>CF Tunnel Studio — Cloudflare 端口域名穿透管理台</title>
  <link rel="icon" type="image/png" href="/icon.png">
  <style>html,body{margin:0;padding:0;min-height:100%;background:#f5f7fb}@media(prefers-color-scheme:dark){html,body{background:#0f172a}}</style>
</head>
<body>
  <div id="root"><div style="padding:40px;font-family:sans-serif;color:#64748b">正在加载 CF Tunnel Studio 控制台…</div></div>
  <script src="/mini-dom.js"></script>
  <script src="/view-kit.js"></script>
  <script src="/shared-view.js"></script>
  <script src="/boot.js"></script>
</body>
</html>
`
fs.writeFileSync(path.join(publicSrcOut, 'index.html'), indexHtml, 'utf8')

// ---------- 5. Assemble standalone Windows portable folder ----------
const standaloneOut = path.join(root, 'build/standalone-app')
fs.rmSync(standaloneOut, { recursive: true, force: true })
ensureDir(standaloneOut)
ensureDir(path.join(standaloneOut, 'app'))

// Copy JS runtime modules into app/src/...
copyDirFiles(path.join(root, 'src/core'), path.join(standaloneOut, 'app/src/core'), n => n.endsWith('.js'))
copyDirFiles(path.join(root, 'src/api'), path.join(standaloneOut, 'app/src/api'), n => n.endsWith('.js'))
copyDirFiles(path.join(root, 'src/server'), path.join(standaloneOut, 'app/src/server'), n => n.endsWith('.js'))
fs.copyFileSync(path.join(root, 'src/cli.mjs'), path.join(standaloneOut, 'app/src/cli.mjs'))
fs.copyFileSync(path.join(root, 'src/mcp-server.mjs'), path.join(standaloneOut, 'app/src/mcp-server.mjs'))
fs.writeFileSync(path.join(standaloneOut, 'app/package.json'), `${JSON.stringify({ type: 'module' }, null, 2)}\n`, 'utf8')
fs.cpSync(publicSrcOut, path.join(standaloneOut, 'app/public'), { recursive: true })

// Runtime node.exe (self-contained, no system Node required).
if (!skipRuntime) {
  ensureDir(path.join(standaloneOut, 'runtime'))
  fs.copyFileSync(process.execPath, path.join(standaloneOut, 'runtime', 'node.exe'))
}

fs.writeFileSync(path.join(standaloneOut, 'icon.ico'), icoBuf)
fs.writeFileSync(path.join(standaloneOut, 'icon.png'), iconPng)
fs.writeFileSync(path.join(standaloneOut, 'cf-tunnel.cmd'), '@echo off\r\n"%~dp0runtime\\node.exe" "%~dp0app\\src\\cli.mjs" %*\r\n', 'utf8')
fs.writeFileSync(path.join(standaloneOut, 'cf-tunnel-mcp.cmd'), '@echo off\r\n"%~dp0runtime\\node.exe" "%~dp0app\\src\\mcp-server.mjs" %*\r\n', 'utf8')
fs.writeFileSync(path.join(standaloneOut, 'cf-tunnel.ps1'), '& "$PSScriptRoot\\runtime\\node.exe" "$PSScriptRoot\\app\\src\\cli.mjs" @args\r\n', 'utf8')
fs.writeFileSync(path.join(standaloneOut, '启动CF-Tunnel-Studio.cmd'), '@echo off\r\nstart "" "%~dp0CfTunnelStudio.exe"\r\n', 'utf8')

const installShortcutPs1 = `$ws = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath('Desktop')
$lnkPath = Join-Path $desktop 'CF Tunnel Studio.lnk'
$lnk = $ws.CreateShortcut($lnkPath)
$lnk.TargetPath = Join-Path $PSScriptRoot 'CfTunnelStudio.exe'
$lnk.WorkingDirectory = $PSScriptRoot
$lnk.IconLocation = Join-Path $PSScriptRoot 'CfTunnelStudio.exe,0'
$lnk.Description = 'CF Tunnel Studio - Cloudflare 端口域名穿透'
$lnk.Save()
Write-Host "桌面快捷方式已创建：$lnkPath"
`
fs.writeFileSync(path.join(standaloneOut, '安装桌面快捷方式.ps1'), installShortcutPs1, 'utf8')

// Compile TrayHost.exe via .NET Framework csc.exe
const cscPath = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
if (fs.existsSync(cscPath)) {
  const outExe = path.join(standaloneOut, 'CfTunnelStudio.exe')
  const res = spawnSync(cscPath, [
    '/nologo',
    '/target:winexe',
    '/platform:anycpu',
    '/optimize+',
    '/reference:System.dll,System.Core.dll,System.Drawing.dll,System.Windows.Forms.dll,System.Web.Extensions.dll',
    `/win32icon:${path.join(standaloneOut, 'icon.ico')}`,
    `/out:${outExe}`,
    path.join(root, 'standalone', 'TrayHost.cs'),
  ], { encoding: 'utf8', windowsHide: true, timeout: 60000 })
  if (res.status !== 0) {
    console.error('[build] csc.exe 编译失败：\n', res.stdout, res.stderr)
    throw new Error('TrayHost.cs 编译失败')
  }
  console.log(`[build] TrayHost 编译成功：${outExe}（${fs.statSync(outExe).size} 字节）`)
} else {
  console.warn('[build] 未找到 .NET Framework csc.exe，跳过 EXE 编译')
}

// Verify plugin index syntax via node --check (ESM parse)
const nodeCheck = spawnSync(process.execPath, ['--check', path.join(pluginDir, 'index.js')], { encoding: 'utf8' })
if (nodeCheck.status !== 0) throw new Error(`plugin index.js 语法错误：${nodeCheck.stderr}`)
const srvCheck = spawnSync(process.execPath, ['--check', path.join(standaloneOut, 'app/src/server/standalone-server.js')], { encoding: 'utf8' })
if (srvCheck.status !== 0) throw new Error(`standalone-server.js 语法错误：${srvCheck.stderr}`)
for (const mcpFile of [path.join(pluginDir, 'mcp-server.mjs'), path.join(standaloneOut, 'app/src/mcp-server.mjs')]) {
  const mcpCheck = spawnSync(process.execPath, ['--check', mcpFile], { encoding: 'utf8' })
  if (mcpCheck.status !== 0) throw new Error(`mcp-server.mjs 语法错误：${mcpCheck.stderr}`)
}

console.log('[build] 完成：DSH 插件包（packages/dsh-plugin）与独立软件目录（build/standalone-app）已生成')
