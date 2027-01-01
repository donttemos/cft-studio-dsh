import http from 'node:http'
import crypto from 'node:crypto'

function makeTunnelToken(accountId, tunnelId, secretB64) {
  return Buffer.from(JSON.stringify({ a: accountId, t: tunnelId, s: secretB64 })).toString('base64')
}

export async function startMockCloudflare() {
  const state = {
    account: { id: 'a1b2c3d4e5f6478899aabbccddeeff00', name: 'Mock Account' },
    zones: [
      { id: 'zone-example', name: 'example.com', status: 'active', account: { id: 'a1b2c3d4e5f6478899aabbccddeeff00' } },
      { id: 'zone-demo', name: 'demo.test', status: 'active', account: { id: 'a1b2c3d4e5f6478899aabbccddeeff00' } },
    ],
    tunnels: new Map(),
    dns: new Map(), // zoneId -> Map(recordId -> record)
    writes: [], // audit log of mutating API calls
  }

  state.dns.set('zone-example', new Map())
  state.dns.set('zone-demo', new Map())

  function seedTunnel({ id, name, configSrc = 'local', ingress = [], secretB64 }) {
    const tid = id || crypto.randomUUID()
    const sec = secretB64 || crypto.randomBytes(32).toString('base64')
    state.tunnels.set(tid, {
      id: tid,
      name: name || tid.slice(0, 8),
      account_tag: state.account.id,
      config_src: configSrc,
      remote_config: configSrc === 'cloudflare',
      status: 'inactive',
      connections: [],
      _secret: sec,
      _token: makeTunnelToken(state.account.id, tid, sec),
      _config: { ingress: structuredClone(ingress), 'warp-routing': { enabled: false } },
      _configVersion: 1,
      deleted_at: null,
    })
    return tid
  }

  // Seed a pre-existing Dashboard-managed tunnel with an unrelated rule to protect.
  const existingManagedId = seedTunnel({
    name: 'existing-dashboard',
    configSrc: 'cloudflare',
    ingress: [
      { hostname: 'keep.example.com', service: 'http://127.0.0.1:7777', originRequest: { noTLSVerify: true } },
      { service: 'http_status:404' },
    ],
  })

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const p = url.pathname
    let bodyText = ''
    for await (const c of req) bodyText += c
    let body = null
    try { body = bodyText ? JSON.parse(bodyText) : null } catch {}

    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    const ok = result => send(200, { success: true, result, errors: [], result_info: { page: 1, per_page: 100, count: Array.isArray(result) ? result.length : 1, total_count: Array.isArray(result) ? result.length : 1, total_pages: 1 } })
    const fail = (status, message, code = status) => send(status, { success: false, errors: [{ code, message }], result: null })

    if (req.method !== 'GET') state.writes.push({ method: req.method, path: p, body })

    if (p === '/client/v4/user/tokens/verify') return ok({ id: 'mock-token-id', status: 'active' })
    if (p === '/client/v4/accounts' && req.method === 'GET') return ok([state.account])

    if (p === '/client/v4/zones' && req.method === 'GET') {
      const name = url.searchParams.get('name')
      const list = name ? state.zones.filter(z => z.name === name) : state.zones
      return ok(list)
    }

    const mDnsList = /^\/client\/v4\/zones\/([^/]+)\/dns_records$/.exec(p)
    if (mDnsList) {
      const zoneId = decodeURIComponent(mDnsList[1])
      const map = state.dns.get(zoneId)
      if (!map) return fail(404, 'Zone not found')
      if (req.method === 'GET') {
        const name = url.searchParams.get('name')
        let list = [...map.values()]
        if (name) list = list.filter(r => r.name.toLowerCase() === name.toLowerCase())
        return ok(list)
      }
      if (req.method === 'POST') {
        const rec = { id: crypto.randomUUID(), ...body, proxied: Boolean(body.proxied) }
        map.set(rec.id, rec)
        return send(200, { success: true, result: rec, errors: [] })
      }
    }

    const mDnsOne = /^\/client\/v4\/zones\/([^/]+)\/dns_records\/([^/]+)$/.exec(p)
    if (mDnsOne) {
      const map = state.dns.get(decodeURIComponent(mDnsOne[1]))
      const id = decodeURIComponent(mDnsOne[2])
      if (!map || !map.has(id)) return fail(404, 'Record not found')
      if (req.method === 'DELETE') { map.delete(id); return ok({ id }) }
      if (req.method === 'PUT') {
        const prev = map.get(id)
        const next = { ...prev, ...body, id }
        map.set(id, next)
        return send(200, { success: true, result: next, errors: [] })
      }
    }

    if (/^\/client\/v4\/accounts\/[^/]+\/cfd_tunnel$/.test(p)) {
      if (req.method === 'GET') {
        const list = [...state.tunnels.values()].filter(t => !t.deleted_at).map(t => publicTunnel(t))
        return ok(list)
      }
      if (req.method === 'POST') {
        for (const t of state.tunnels.values()) {
          if (!t.deleted_at && t.name === body?.name) return fail(400, `Tunnel name ${body.name} already exists`, 1033)
        }
        const id = crypto.randomUUID()
        const secret = body?.tunnel_secret || crypto.randomBytes(32).toString('base64')
        const t = {
          id,
          name: body?.name || id.slice(0, 8),
          account_tag: state.account.id,
          config_src: body?.config_src || 'local',
          remote_config: body?.config_src === 'cloudflare',
          status: 'inactive',
          connections: [],
          _secret: secret,
          _token: makeTunnelToken(state.account.id, id, secret),
          _config: { ingress: [{ service: 'http_status:404' }] },
          _configVersion: 1,
          deleted_at: null,
        }
        state.tunnels.set(id, t)
        return send(200, { success: true, result: publicTunnel(t), errors: [] })
      }
    }

    const mTunOne = /^\/client\/v4\/accounts\/([^/]+)\/cfd_tunnel\/([^/]+)$/.exec(p)
    if (mTunOne) {
      const t = state.tunnels.get(decodeURIComponent(mTunOne[2]))
      if (!t) return fail(404, 'Tunnel not found', 1054)
      if (req.method === 'GET') return ok(publicTunnel(t))
      if (req.method === 'DELETE') {
        t.deleted_at = new Date().toISOString()
        return ok({ id: t.id })
      }
    }

    const mTunSub = /^\/client\/v4\/accounts\/([^/]+)\/cfd_tunnel\/([^/]+)\/(token|configurations)$/.exec(p)
    if (mTunSub) {
      const t = state.tunnels.get(decodeURIComponent(mTunSub[2]))
      const sub = mTunSub[3]
      if (!t || t.deleted_at) return fail(404, 'Tunnel not found')
      if (sub === 'token' && req.method === 'GET') return ok(t._token)
      if (sub === 'configurations' && req.method === 'GET') return ok({ config: t._config, version: t._configVersion })
      if (sub === 'configurations' && req.method === 'PUT') {
        if (state.failPutConfig) return fail(state.failPutConfigStatus || 403, state.failPutConfigMsg || 'Injected mock PUT configuration failure', 403)
        t._config = structuredClone(body.config)
        t._configVersion++
        t.remote_config = true
        t.config_src = 'cloudflare'
        return ok({ config: t._config, version: t._configVersion })
      }
    }

    const mAccess = /^\/client\/v4\/accounts\/[^/]+\/access\/apps$/.exec(p)
    if (mAccess) return ok([])

    return fail(404, `No mock handler for ${req.method} ${p}`)
  })

  function publicTunnel(t) {
    const { _secret, _token, _config, _configVersion, ...rest } = t
    return structuredClone(rest)
  }

  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const url = `http://127.0.0.1:${port}`

  return {
    url,
    baseUrl: `${url}/client/v4`,
    state,
    seedTunnel,
    seedDns(zoneId, { type = 'A', name, content }) {
      const map = state.dns.get(zoneId)
      const rec = { id: crypto.randomUUID(), type, name, content, proxied: false, ttl: 120 }
      map.set(rec.id, rec)
      return rec
    },
    dnsRecords(zoneId) {
      return [...state.dns.get(zoneId).values()]
    },
    close: () => new Promise(r => {
      try { server.closeAllConnections?.() } catch {}
      server.close(r)
    }),
  }
}
