import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'

/**
 * Spawn an isolated fake cloudflared.exe process NOT managed by our engine.
 * Used as a safe target to verify our supervisor refuses to kill foreign processes
 * (never touches the user's real cloudflared).
 */
export async function spawnForeignFakeCloudflared(fakeBinPath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfts-foreign-'))
  const exe = path.join(dir, 'cloudflared.exe')
  const cfg = path.join(dir, 'foreign-config.yml')
  fs.copyFileSync(fakeBinPath, exe)
  fs.writeFileSync(cfg, 'ingress:\n  - service: http_status:404\n', 'utf8')
  const child = spawn(exe, ['tunnel', '--no-autoupdate', '--metrics', '127.0.0.1:0', '--config', cfg, 'run', '00000000-0000-0000-0000-000000000000'], {
    stdio: 'ignore',
    windowsHide: true,
  })
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  // Give metrics listener a moment to bind
  await new Promise(r => setTimeout(r, 300))
  return {
    pid: child.pid,
    exe,
    dir,
    configPath: cfg,
    startedAt: new Date().toISOString(),
    stop() {
      try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 }) } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    },
  }
}
