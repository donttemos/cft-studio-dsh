import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BinaryManager } from '../src/core/binary.js'
import { ensureFakeCloudflared } from './helpers/fake-bin.mjs'

test('BinaryManager downloads from direct mirror into isolated bin dir, verifies version and reuses managed binary', async t => {
  const fakeExe = await ensureFakeCloudflared()
  // Pad trailing zeros (>4MB) to satisfy size sanity guard; PE ignores appended overlay data.
  const raw = fs.readFileSync(fakeExe)
  const payload = Buffer.concat([raw, Buffer.alloc(4_200_000)])
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-bin-test-'))

  let requests = 0
  const server = http.createServer((req, res) => {
    requests++
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length })
    res.end(payload)
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  t.after(async () => {
    try { server.closeAllConnections?.() } catch {}
    await new Promise(r => server.close(r))
    try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch {}
  })

  const bin = new BinaryManager({ dataDir })
  const progressMessages = []
  const mirrorUrl = `http://127.0.0.1:${port}/cloudflared-windows-amd64.exe`
  const result = await bin.install({
    mirror: mirrorUrl,
    verifySignature: false, // 测试使用本地假二进制（无 Authenticode 签名）；生产路径默认强制验签
    onProgress: p => progressMessages.push(p.message),
  })

  assert.equal(result.installed, true)
  assert.ok(result.version.startsWith('2026.99.0'), `应执行下载后的 cloudflared --version 校验，实际 ${result.version}`)
  assert.equal(result.path, bin.managedPath)
  assert.ok(result.path.startsWith(dataDir), '下载安装目标必须位于本软件数据目录内，绝不覆盖系统 cloudflared')
  assert.ok(progressMessages.length > 0)
  assert.equal(requests, 1)

  const second = await bin.install({ mirror: mirrorUrl, force: false })
  assert.equal(second.reused, true, '已安装受管二进制在无 force 时直接复用不重复下载')
  assert.equal(requests, 1)
})
