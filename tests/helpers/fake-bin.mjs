import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
let cachedPath = ''

export async function ensureFakeCloudflared() {
  if (cachedPath && fs.existsSync(cachedPath)) return cachedPath
  const srcFile = path.join(here, 'fake-cloudflared.cs')
  const src = fs.readFileSync(srcFile, 'utf8')
  const hash = crypto.createHash('sha256').update(src).digest('hex').slice(0, 12)
  const dir = path.join(tmpdir(), `cfts-fake-cf-${hash}`)
  fs.mkdirSync(dir, { recursive: true })
  const exe = path.join(dir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')
  if (fs.existsSync(exe)) { cachedPath = exe; return exe }

  const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
  if (fs.existsSync(csc)) {
    const csOut = path.join(dir, `fake-${process.pid}.exe`)
    const res = spawnSync(csc, ['/nologo', '/target:exe', '/optimize+', `/out:${csOut}`, srcFile], { encoding: 'utf8', windowsHide: true, timeout: 60000 })
    if (res.status !== 0) throw new Error(`fake cloudflared csc 编译失败: ${res.stdout}\n${res.stderr}`)
    fs.renameSync(csOut, exe)
    cachedPath = exe
    return exe
  }
  throw new Error('测试环境需要 .NET csc.exe 编译假 cloudflared')
}
