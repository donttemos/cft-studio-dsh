import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startStandaloneServer } from '../src/server/standalone-server.js'

test('standalone server auth, CSRF, Host/Origin checks, cookies and static serving', async t => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'cfts-srv-'))
  const publicDir = join(process.cwd(), 'build/standalone-public')
  const srv = await startStandaloneServer({
    dataDir,
    publicDir: fs.existsSync(join(publicDir, 'index.html')) ? publicDir : undefined,
    port: 0,
    headless: true,
    open: false,
    autoStart: false,
    handleSignals: false,
    checkExisting: false,
    allowShutdown: false,
  })
  t.after(async () => {
    await srv.closeHttpOnly()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  const base = srv.url

  // Unauthenticated API blocked
  const r1 = await fetch(`${base}/api/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status' }) })
  assert.equal(r1.status, 401)

  // DNS rebinding protection: forged Host header rejected (use http.request to bypass undici Host header restriction)
  const port = srv.port
  const r2Status = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/action', method: 'POST', headers: { Host: 'evil.example.com', Authorization: `Bearer ${srv.key}`, 'Content-Type': 'application/json' } }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end('{}')
  })
  assert.equal(r2Status, 403)

  // Cross-origin POST rejected even with valid key
  const r3 = await fetch(`${base}/api/action`, {
    method: 'POST',
    headers: { Origin: 'https://evil.example.com', Authorization: `Bearer ${srv.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'status' }),
  })
  assert.equal(r3.status, 403)

  // Exchange key in URL for HttpOnly cookie and clean redirect
  const r4 = await fetch(`${base}/?key=${srv.key}`, { redirect: 'manual' })
  assert.equal(r4.status, 302)
  assert.equal(r4.headers.get('location'), '/')
  const setCookie = r4.headers.get('set-cookie')
  assert.ok(setCookie.includes('HttpOnly') && setCookie.includes('SameSite=Strict'))
  const cookie = setCookie.split(';')[0]

  // Cookie without CSRF header rejected
  const r5 = await fetch(`${base}/api/action`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'status' }) })
  assert.equal(r5.status, 403)

  // Cookie + CSRF header succeeds and returns non-secret snapshot
  const r6 = await fetch(`${base}/api/action`, {
    method: 'POST',
    headers: { cookie, 'x-cf-tunnel-request': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'status' }),
  })
  assert.equal(r6.status, 200)
  const body = await r6.json()
  assert.equal(body.ok, true)
  assert.equal(body.result.surface, 'standalone')
  assert.ok(Array.isArray(body.result.mappings))

  // Bearer header works for local CLI/tray callers
  const r7 = await fetch(`${base}/api/action`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${srv.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'discoverPorts' }),
  })
  assert.equal(r7.status, 200)

  // Static traversal blocked
  const r8 = await fetch(`${base}/..%2f..%2fpackage.json`, { headers: { cookie } })
  assert.ok(r8.status === 403 || r8.status === 404)
  if (r8.status === 200) {
    const text = await r8.text()
    assert.ok(!text.includes('"cf-tunnel-studio"'))
  }

  // shutdownServer action disabled when allowShutdown:false (cannot kill test runner)
  const r9 = await fetch(`${base}/api/action`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${srv.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'shutdownServer', params: {} }),
  })
  assert.notEqual(r9.status, 200)
})
