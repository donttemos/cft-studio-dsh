import { EDGE_IP_VERSIONS, LOG_LEVELS, SERVICE_SCHEMES, TUNNEL_PROTOCOLS } from './constants.js'

export class ValidationError extends Error {
  constructor(message, field = '') {
    super(message)
    this.name = 'ValidationError'
    this.code = 'VALIDATION_ERROR'
    this.field = field
  }
}

export function normalizeHostname(input) {
  let value = String(input ?? '').trim().toLowerCase()
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  value = value.split(/[/?#\s]/, 1)[0]
  if (value.startsWith('[')) return '' // IP literal is not a valid public DNS hostname
  value = value.replace(/:\d+$/, '').replace(/\.+$/, '')
  return value
}

export function isValidHostname(hostname, { allowWildcard = true } = {}) {
  const host = normalizeHostname(hostname)
  if (!host || host.length > 253) return false
  let body = host
  if (host.startsWith('*.')) {
    if (!allowWildcard) return false
    body = host.slice(2)
  }
  if (/^\d+(\.\d+){3}$/.test(body)) return false
  const labels = body.split('.')
  if (labels.length < 2) return false
  return labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
}

export function normalizeTargetHost(input) {
  let host = String(input ?? '').trim()
  if (!host) return '127.0.0.1'
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (/\s/.test(host) || /[/?#@]/.test(host) || host.includes('://')) {
    throw new ValidationError(`本地目标地址不合法：${host}`, 'targetHost')
  }
  if (host.includes(':')) {
    if (!/^[0-9a-fA-F:%]+$/.test(host)) throw new ValidationError(`IPv6 地址格式不正确：${host}`, 'targetHost')
    return host.toLowerCase()
  }
  if (host.length > 253 || !/^[a-zA-Z0-9._-]+$/.test(host)) {
    throw new ValidationError(`本地目标主机名不合法：${host}`, 'targetHost')
  }
  return host
}

export function formatHostPort(host, port) {
  const h = String(host).includes(':') ? `[${host}]` : String(host)
  return `${h}:${port}`
}

export function buildServiceUrl(mapping) {
  if (mapping.scheme === 'http_status') return `http_status:${mapping.targetPort}`
  return `${mapping.scheme}://${formatHostPort(mapping.targetHost, mapping.targetPort)}`
}

export function mappingIngressRule(mapping) {
  const rule = {}
  if (mapping.hostname) rule.hostname = normalizeHostname(mapping.hostname)
  rule.service = buildServiceUrl(mapping)
  const pathRule = String(mapping.path ?? '').trim()
  if (pathRule) rule.path = pathRule
  const originRequest = {}
  if (mapping.scheme === 'https' && mapping.noTLSVerify) originRequest.noTLSVerify = true
  if (mapping.httpHostHeader && String(mapping.httpHostHeader).trim()) originRequest.httpHostHeader = String(mapping.httpHostHeader).trim()
  if (mapping.originServerName && String(mapping.originServerName).trim()) originRequest.originServerName = String(mapping.originServerName).trim()
  if (Number(mapping.connectTimeout) > 0) originRequest.connectTimeout = `${Number(mapping.connectTimeout)}s`
  if (mapping.http2Origin && mapping.scheme === 'https') originRequest.http2Origin = true
  if (Object.keys(originRequest).length > 0) rule.originRequest = originRequest
  return rule
}

export function normalizeAndValidateMapping(input, { existing = [] } = {}) {
  if (!input || typeof input !== 'object') throw new ValidationError('映射参数不能为空')
  const tunnelId = String(input.tunnelId ?? input.tunnel ?? '').trim()
  if (!tunnelId) throw new ValidationError('请选择所属隧道（tunnelId）', 'tunnelId')

  const hostname = normalizeHostname(input.hostname ?? input.domain)
  if (!isValidHostname(hostname)) {
    throw new ValidationError(`公网域名格式不正确：${input.hostname ?? input.domain ?? ''}（例如 nas.example.com）`, 'hostname')
  }

  const portNum = Number(input.targetPort ?? input.port)
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new ValidationError(`本地端口必须是 1–65535 的整数：${input.targetPort ?? input.port}`, 'targetPort')
  }
  const targetHost = normalizeTargetHost(input.targetHost ?? input.localHost ?? '127.0.0.1')

  const scheme = String(input.scheme ?? input.type ?? 'http').trim().toLowerCase()
  if (!SERVICE_SCHEMES.includes(scheme)) {
    throw new ValidationError(`协议类型必须是 ${SERVICE_SCHEMES.join(' / ')} 之一`, 'scheme')
  }

  const pathRule = String(input.path ?? input.ingressPath ?? '').trim()
  if (pathRule.length > 512 || /[\r\n\0]/.test(pathRule)) {
    throw new ValidationError('路径匹配规则过长或包含非法换行字符', 'path')
  }

  const cleanHeader = (value, label) => {
    const s = String(value ?? '').trim()
    if (s.length > 253 || /[\r\n]/.test(s)) throw new ValidationError(`${label}包含非法字符`, 'originRequest')
    return s
  }
  const httpHostHeader = cleanHeader(input.httpHostHeader, 'HTTP Host Header')
  const originServerName = cleanHeader(input.originServerName, 'Origin Server Name')
  const connectTimeout = Number(input.connectTimeout ?? 0)
  if (!Number.isFinite(connectTimeout) || connectTimeout < 0 || connectTimeout > 86400) {
    throw new ValidationError('连接超时时间必须在 0–86400 秒之间（0 表示默认）', 'connectTimeout')
  }

  const id = String(input.id ?? '').trim()
  const conflict = existing.find(item =>
    item.tunnelId === tunnelId
    && normalizeHostname(item.hostname) === hostname
    && String(item.path ?? '').trim() === pathRule
    && item.id !== id)
  if (conflict) {
    throw new ValidationError(`同一隧道下「${hostname}${pathRule || ''}」已存在映射（${conflict.label || conflict.targetPort}），请编辑原映射或调整路径规则`, 'hostname')
  }

  return {
    id: id || undefined,
    tunnelId,
    hostname,
    path: pathRule,
    targetHost,
    targetPort: portNum,
    scheme,
    enabled: input.enabled !== false,
    label: String(input.label ?? input.name ?? '').trim().slice(0, 80),
    noTLSVerify: Boolean(input.noTLSVerify),
    httpHostHeader,
    originServerName,
    connectTimeout: connectTimeout ? Math.round(connectTimeout) : 0,
    http2Origin: Boolean(input.http2Origin),
    remark: String(input.remark ?? '').trim().slice(0, 300),
  }
}

export function validateProtocol(value, fallback = 'http2') {
  const v = String(value ?? '').trim().toLowerCase()
  if (!v) return fallback
  if (!TUNNEL_PROTOCOLS.includes(v)) throw new ValidationError(`隧道协议必须是 ${TUNNEL_PROTOCOLS.join(' / ')}`, 'protocol')
  return v
}

export function validateLogLevel(value, fallback = 'info') {
  const v = String(value ?? '').trim().toLowerCase()
  if (!v) return fallback
  if (!LOG_LEVELS.includes(v)) throw new ValidationError(`日志级别必须是 ${LOG_LEVELS.join(' / ')}`, 'logLevel')
  return v
}

export function validateEdgeIpVersion(value, fallback = 'auto') {
  const v = String(value ?? '').trim()
  if (!v) return fallback
  if (!EDGE_IP_VERSIONS.includes(v)) throw new ValidationError('edgeIpVersion 只能是 auto、4 或 6', 'edgeIpVersion')
  return v
}

export function publicUrlForMapping(mapping) {
  const host = normalizeHostname(mapping.hostname)
  if (!host) return ''
  if (mapping.scheme === 'http' || mapping.scheme === 'https') return `https://${host}`
  return `${mapping.scheme}://${host}`
}

export function normalizeCustomIngress(rules) {
  if (!Array.isArray(rules)) return []
  const out = []
  for (const raw of rules) {
    if (!raw || typeof raw !== 'object') continue
    const service = String(raw.service ?? '').trim()
    if (!service || /[\r\n]/.test(service)) continue
    const item = {}
    if (raw.hostname) {
      const host = normalizeHostname(raw.hostname)
      if (!isValidHostname(host)) throw new ValidationError(`自定义 ingress 域名不正确：${raw.hostname}`)
      item.hostname = host
    }
    item.service = service
    if (raw.path) {
      const p = String(raw.path).trim()
      if (/[\r\n]/.test(p)) throw new ValidationError('自定义 ingress path 不能包含换行')
      item.path = p
    }
    if (raw.originRequest && typeof raw.originRequest === 'object' && !Array.isArray(raw.originRequest)) {
      item.originRequest = structuredClone(raw.originRequest)
    }
    out.push(item)
  }
  return out
}

export function ingressRuleKey(hostname, path) {
  return `${normalizeHostname(hostname || '')}||${String(path || '').trim()}`
}

function compareIngressSpecificity(a, b) {
  const ap = a.path ? 1 : 0
  const bp = b.path ? 1 : 0
  if (ap !== bp) return bp - ap
  const lenDiff = String(b.path || '').length - String(a.path || '').length
  if (lenDiff !== 0) return lenDiff
  return String(a.path || '').localeCompare(String(b.path || ''))
}

/**
 * Merge enabled mappings with customIngress at exact (hostname, path) granularity.
 * A mapping only overrides a custom rule when BOTH hostname and path match; custom
 * rules for the same hostname with different paths are preserved. Within one
 * hostname, more specific path rules always precede path-less catch-all rules.
 */
export function mergeIngressRulesUnified(customIngress, mappings) {
  const enabled = mappings.filter(m => m.enabled !== false)
  const desired = enabled.map(mappingIngressRule)
  const desiredKeys = new Set(desired.map(r => ingressRuleKey(r.hostname, r.path)))
  const custom = normalizeCustomIngress(customIngress)

  const extraHostRules = custom.filter(rule => {
    if (!rule.hostname) return false // non-host fallbacks appended separately below
    return !desiredKeys.has(ingressRuleKey(rule.hostname, rule.path))
  })
  const customFallbacks = custom.filter(rule => !rule.hostname)

  const allHostRules = [...desired, ...extraHostRules]
  // Stable grouping: preserve desired-first hostname order, then sort rules within each hostname by specificity.
  const hostOrder = []
  const byHost = new Map()
  for (const rule of allHostRules) {
    const h = normalizeHostname(rule.hostname)
    if (!byHost.has(h)) { byHost.set(h, []); hostOrder.push(h) }
    byHost.get(h).push(rule)
  }
  const hostRules = []
  for (const h of hostOrder) {
    const group = byHost.get(h)
    group.sort(compareIngressSpecificity)
    hostRules.push(...group)
  }
  return [...hostRules, ...customFallbacks]
}

export function mergeExtraIngressWithMappings(customIngress, mappings) {
  return mergeIngressRulesUnified(customIngress, mappings)
}
