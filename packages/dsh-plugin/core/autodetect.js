import fs from 'node:fs'
import crypto from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parseCloudflaredConfig } from './yaml-config.js'
import { readJsonFileSync } from './utils.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CRED_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i

export function resolveCloudflaredDir(override = '') {
  const candidate = String(override || process.env.CFT_CLOUDFLARED_DIR || '').trim()
  if (candidate) return resolve(candidate)
  return resolve(join(homedir(), '.cloudflared'))
}

/**
 * Parse a local cloudflared credentials JSON ({ AccountTag, TunnelID, TunnelSecret }).
 * Returned secretB64 is strictly for writing into our own isolated credentials.json and must NEVER
 * be placed into snapshots, logs, tool responses or MCP results.
 */
export function parseLocalCredentialText(text) {
  let obj = null
  try { obj = JSON.parse(String(text || '').replace(/^\uFEFF/, '').trim()) } catch { throw new Error('凭据文件不是有效的 JSON') }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('凭据文件格式不正确')
  const tunnelId = String(obj.TunnelID || obj.tunnel_id || obj.id || '').trim()
  const accountId = String(obj.AccountTag || obj.account_id || '').trim()
  const secretB64 = String(obj.TunnelSecret || obj.tunnel_secret || '').trim()
  if (!UUID_RE.test(tunnelId)) throw new Error('凭据文件缺少有效的 TunnelID')
  const decoded = Buffer.from(secretB64, 'base64')
  if (!secretB64 || decoded.length < 32) throw new Error('凭据文件 TunnelSecret 格式无效')
  return { accountId, tunnelId, tunnelName: String(obj.TunnelName || '').trim(), secretB64 }
}

/**
 * Only read metadata (size / mtime) and the public X509 certificate expiry from cert.pem.
 * cert.pem also contains a private key PEM block; we never parse or return private key bytes.
 */
function inspectCertPem(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return { found: false, path: filePath || '', size: 0 }
    const st = fs.statSync(filePath)
    if (!st.isFile()) return { found: false, path: filePath, size: 0 }
    let validTo = null
    let expired = null
    try {
      const raw = fs.readFileSync(filePath, 'utf8')
      const m = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(raw)
      if (m) {
        const cert = new crypto.X509Certificate(m[0])
        validTo = cert.validToDate ? cert.validToDate.toISOString() : cert.validTo || null
        if (cert.validToDate) expired = cert.validToDate.getTime() < Date.now()
      }
    } catch {
      // Non-X509 file or unparsable metadata: keep path & size only.
    }
    return { found: true, path: filePath, size: st.size, modifiedAt: st.mtime.toISOString(), validTo, expired }
  } catch {
    return { found: false, path: filePath || '', size: 0 }
  }
}

export function inspectOriginCert(cloudflaredDir, customCertPath = '') {
  const dir = resolveCloudflaredDir(cloudflaredDir)
  const explicit = String(customCertPath || process.env.TUNNEL_ORIGIN_CERT || '').trim()
  const candidates = explicit ? [resolve(explicit), join(dir, 'cert.pem')] : [join(dir, 'cert.pem')]
  for (const p of candidates) {
    const info = inspectCertPem(p)
    if (info.found) return { ...info, isDefault: p === join(dir, 'cert.pem') }
  }
  return { found: false, path: candidates[0] || join(dir, 'cert.pem'), size: 0 }
}

/**
 * Validate that a candidate credential file path refers to <uuid>.json directly inside cloudflaredDir.
 * Prevents callers (including external Agents / MCP prompts) from reading arbitrary local JSON files.
 */
export function resolveSafeCredentialFile(cloudflaredDir, candidate) {
  const dir = resolveCloudflaredDir(cloudflaredDir)
  const raw = String(candidate || '').trim()
  if (!raw) throw new Error('请指定要导入的本地凭据文件名（~/.cloudflared 下的 <TunnelID>.json）')
  const resolved = resolve(raw)
  const hasPathSep = raw.includes('/') || raw.includes('\\')
  const target = hasPathSep ? resolved : resolve(dir, basename(raw))
  if (dirname(target) !== dir) throw new Error('出于安全考虑，本地凭据导入仅允许 ~/.cloudflared 目录下的隧道凭据 .json 文件')
  if (!CRED_FILE_RE.test(basename(target))) throw new Error('凭据文件名必须是 <TunnelID>.json 格式（UUID.json）')
  if (!fs.existsSync(target)) throw new Error(`本地凭据文件不存在：${target}`)
  return target
}

export function readLocalCredentialSafe(cloudflaredDir, candidate) {
  const target = resolveSafeCredentialFile(cloudflaredDir, candidate)
  const st = fs.statSync(target)
  if (st.size > 128 * 1024) throw new Error('凭据文件体积异常，拒绝读取')
  return { file: target, parsed: parseLocalCredentialText(fs.readFileSync(target, 'utf8')) }
}

/**
 * Scan local ~/.cloudflared (or override dir) for cert.pem, <uuid>.json credential files and config.yml rules.
 * Strictly read-only: NEVER writes, deletes, or modifies anything in cloudflaredDir, and NEVER returns secrets.
 */
export function scanLocalCloudflared(cloudflaredDir = '', { ourTunnels = [] } = {}) {
  const dir = resolveCloudflaredDir(cloudflaredDir)
  const certPem = inspectOriginCert(dir)
  const candidates = []
  let skippedInvalid = 0
  try {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      const names = fs.readdirSync(dir).filter(n => CRED_FILE_RE.test(n)).sort().slice(0, 50)
      for (const name of names) {
        try {
          const full = join(dir, name)
          const st = fs.statSync(full)
          if (!st.isFile() || st.size > 128 * 1024) { skippedInvalid++; continue }
          const parsed = parseLocalCredentialText(fs.readFileSync(full, 'utf8'))
          candidates.push({
            file: name,
            path: full,
            tunnelId: parsed.tunnelId,
            accountId: parsed.accountId,
            tunnelName: parsed.tunnelName || '',
            sizeBytes: st.size,
            modifiedAt: st.mtime.toISOString(),
            alreadyImported: ourTunnels.some(t => String(t.tunnelId) === parsed.tunnelId),
            // Explicitly never attach TunnelSecret / secretB64 here.
          })
        } catch {
          skippedInvalid++
        }
      }
    }
  } catch {
    // Directory unreadable: return empty lists gracefully.
  }

  let configInfo = { found: false, path: join(dir, 'config.yml'), tunnel: '', ruleCount: 0, rules: [] }
  const cfgPath = join(dir, 'config.yml')
  try {
    if (fs.existsSync(cfgPath) && fs.statSync(cfgPath).size < 512 * 1024) {
      const text = fs.readFileSync(cfgPath, 'utf8')
      const cfg = parseCloudflaredConfig(text)
      const ingress = Array.isArray(cfg.ingress) ? cfg.ingress : []
      const hostRules = []
      for (const r of ingress) {
        if (!r || typeof r !== 'object') continue
        if (r.hostname && r.service && !String(r.service).startsWith('http_status:')) {
          hostRules.push({ hostname: String(r.hostname), path: r.path ? String(r.path) : '' })
        }
      }
      configInfo = {
        found: true,
        path: cfgPath,
        tunnel: UUID_RE.test(String(cfg.tunnel || '')) ? String(cfg.tunnel) : '',
        ruleCount: hostRules.length,
        rules: hostRules.slice(0, 50),
      }
    }
  } catch {
    // Keep minimal info if parse fails.
  }

  // Attach matched config rule count for each candidate tunnel (read-only metadata).
  for (const c of candidates) {
    c.configRuleCount = configInfo.found && configInfo.tunnel && configInfo.tunnel === c.tunnelId ? configInfo.ruleCount : 0
  }

  return {
    dir,
    exists: fs.existsSync(dir),
    certPem,
    credentialFiles: candidates,
    skippedInvalid,
    configFile: configInfo,
  }
}
