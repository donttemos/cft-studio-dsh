import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const releaseVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || '1.1.0'
const releaseDir = path.join(root, 'release')
const stageRoot = path.join(path.dirname(root), `.cfts-package-stage-${process.pid}`)

fs.rmSync(releaseDir, { recursive: true, force: true })
fs.rmSync(stageRoot, { recursive: true, force: true })
fs.mkdirSync(releaseDir, { recursive: true })
fs.mkdirSync(stageRoot, { recursive: true })

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', windowsHide: true, timeout: 300000, ...opts })
  if (res.status !== 0) throw new Error(`命令失败 (${res.status}): ${cmd} ${args.join(' ')}`)
}

function psEncode(script) {
  return Buffer.from(script, 'utf16le').toString('base64')
}

function compressArchive(srcPattern, destZip) {
  const safeSrc = srcPattern.replace(/'/g, "''")
  const safeDest = destZip.replace(/'/g, "''")
  const ps = `$ProgressPreference = 'SilentlyContinue'; Compress-Archive -Path '${safeSrc}' -DestinationPath '${safeDest}' -Force -CompressionLevel Optimal`
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', psEncode(ps)])
}

console.log('[package] 1/5 执行完整构建…')
run(process.execPath, [path.join(root, 'scripts', 'build.mjs')])

// License & README into plugin and standalone
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(root, 'packages/dsh-plugin/LICENSE'))
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(root, 'build/standalone-app/LICENSE.txt'))
fs.copyFileSync(path.join(root, 'README.md'), path.join(root, 'build/standalone-app/README-完整说明.zh.md'))
if (fs.existsSync(path.join(root, 'README.en.md'))) {
  fs.copyFileSync(path.join(root, 'README.en.md'), path.join(root, 'build/standalone-app/README-English.md'))
}

const quickStandaloneReadme = `# CF Tunnel Studio 独立软件（Windows 便携版）

本包已内置 Node 运行时（runtime/node.exe）与托盘宿主（CfTunnelStudio.exe），目标电脑无需安装 Node 或任何依赖。

## 使用方法

1. 将整个文件夹解压到普通目录（如 D:\\Tools\\cf-tunnel-studio，避免 C:\\Program Files 等需要管理员写权限的目录）。
2. 双击 CfTunnelStudio.exe。右下角系统托盘出现蓝色云朵图标。
3. 双击托盘图标（或右键 →「打开管理控制台」）在浏览器中打开管理台。
4. 首次使用：
   - 若电脑未安装 cloudflared，面板顶部点击「一键下载安装」。
   - 在「Cloudflare 授权」页填入 API Token（权限：Account 的 Cloudflare Tunnel 编辑、Zone 的 DNS 编辑、Zone 读取），点「验证并保存」。
   - 在「域名端口映射」填入公网域名（如 nas.example.com）和本地端口（如 5000），点击「创建映射并上线」。

## 托盘菜单说明

- 打开管理控制台：自动带上当前会话密钥打开浏览器。
- 启动全部隧道 / 停止全部隧道：批量控制已配置的隧道。
- 开机自动启动：切换 Windows 登录后后台自启（勾选状态与设置页同步）。
- 退出（隧道保持后台运行）：关闭托盘与管理后端（进程彻底退出），已启动的隧道继续在后台提供穿透。
- 退出并停止全部隧道：先停止本软件启动的所有隧道再彻底退出（会有确认弹窗）。
- 命令行退出：也可执行 CfTunnelStudio.exe --stop（保留隧道退出）或 CfTunnelStudio.exe --stop-tunnels（停止全部隧道退出）。

## 与 DSH 插件共享配置

独立软件与 DSH 插件 cft-studio-dsh 默认共用 ~/.cf-tunnel-studio 目录：
- 一边新增的域名映射，另一边刷新即可看到。
- 跨进程文件锁与进程归属核验保证不会重复拉起同一个隧道。

## 命令行

本目录下 cf-tunnel.cmd（使用内置 runtime/node.exe）：

    cf-tunnel.cmd status
    cf-tunnel.cmd list
    cf-tunnel.cmd add --domain app.example.com --port 8080 --new-tunnel my-tunnel
    cf-tunnel.cmd quick --port 3000

可选：右键「以管理员身份运行 PowerShell」非必需，普通 PowerShell 执行 install-shortcut 脚本（安装桌面快捷方式.ps1）可在桌面创建快捷方式。

完整说明与协议限制见《README-完整说明.zh.md》。
`
fs.writeFileSync(path.join(root, 'build/standalone-app/README-快速上手.txt'), quickStandaloneReadme, 'utf8')

// Update plugin package.json files array to include LICENSE
const pluginPkgPath = path.join(root, 'packages/dsh-plugin/package.json')
const pluginPkg = JSON.parse(fs.readFileSync(pluginPkgPath, 'utf8'))
if (!pluginPkg.files.includes('LICENSE')) pluginPkg.files.push('LICENSE')
fs.writeFileSync(pluginPkgPath, `${JSON.stringify(pluginPkg, null, 2)}\n`, 'utf8')

console.log('[package] 2/5 压缩独立软件便携 ZIP（含内置 node.exe，压缩需数十秒）…')
const standaloneStage = path.join(stageRoot, 'standalone', 'cf-tunnel-studio')
fs.cpSync(path.join(root, 'build/standalone-app'), standaloneStage, { recursive: true })
const standaloneZip = path.join(releaseDir, `cf-tunnel-studio-standalone-v${releaseVersion}-win-x64.zip`)
compressArchive(standaloneStage, standaloneZip)

console.log('[package] 3/5 打包 DSH 插件 npm tgz…')
const npmCliCandidates = [
  path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  'C:\\Users\\29840\\devtools\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
]
const npmCli = npmCliCandidates.find(p => fs.existsSync(p))
if (npmCli) {
  run(process.execPath, [npmCli, 'pack', path.join(root, 'packages/dsh-plugin'), '--pack-destination', releaseDir])
} else {
  run('cmd.exe', ['/d', '/c', 'npm', 'pack', path.join(root, 'packages/dsh-plugin'), '--pack-destination', releaseDir])
}

console.log('[package] 3.5/5 同步预览截图到 docs/screenshots…')
const shotSrcDir = path.join(root, 'build/verification')
if (fs.existsSync(shotSrcDir)) {
  fs.cpSync(shotSrcDir, path.join(root, 'docs/screenshots'), { recursive: true })
}

console.log('[package] 4/5 打包源码 ZIP（不含临时构建目录）…')
const srcStage = path.join(stageRoot, 'source', 'cf-tunnel-studio')
fs.cpSync(root, srcStage, {
  recursive: true,
  filter(src) {
    const rel = path.relative(root, src)
    if (!rel) return true
    const first = rel.split(path.sep)[0]
    if (['build', 'release', 'node_modules', '.git'].includes(first)) return false
    if (rel.endsWith('.log') || rel.endsWith('.tgz')) return false
    // Exclude temporary probe files in build (already excluded by build dir)
    return true
  },
})
const sourceZip = path.join(releaseDir, `cf-tunnel-studio-source-v${releaseVersion}.zip`)
compressArchive(srcStage, sourceZip)

console.log('[package] 5/5 生成 SHA256 校验清单…')
if (fs.existsSync(shotSrcDir)) {
  fs.cpSync(shotSrcDir, path.join(releaseDir, 'screenshots'), { recursive: true })
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}
const manifest = []
for (const name of fs.readdirSync(releaseDir).filter(n => !n.endsWith('SHA256SUMS.txt') && n !== 'manifest.json').sort()) {
  const full = path.join(releaseDir, name)
  if (!fs.statSync(full).isFile()) continue
  manifest.push({ file: name, bytes: fs.statSync(full).size, sha256: sha256File(full) })
}
const sumsText = manifest.map(m => `${m.sha256}  ${m.file}`).join('\n') + '\n'
fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), sumsText, 'utf8')
fs.writeFileSync(path.join(releaseDir, 'manifest.json'), `${JSON.stringify({ version: releaseVersion, generatedAt: new Date().toISOString(), artifacts: manifest }, null, 2)}\n`, 'utf8')

fs.rmSync(stageRoot, { recursive: true, force: true })
for (const m of manifest) console.log(`  ${m.file}  ${(m.bytes / 1024 / 1024).toFixed(2)} MB  sha256=${m.sha256.slice(0, 16)}…`)
console.log('[package] 全部完成 → ' + releaseDir)

