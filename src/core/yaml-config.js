import { toPosixPath } from './utils.js'

const RESERVED_PLAIN = new Set(['true', 'false', 'yes', 'no', 'on', 'off', 'null', '~', 'http_status:404'])

export function yamlScalar(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  const s = String(value)
  if (s === '') return "''"
  if (/^[a-zA-Z0-9_./:-]+$/.test(s) && !RESERVED_PLAIN.has(s.toLowerCase()) && !/^[-?:!&*#{}[\],|>@`]/.test(s)) {
    return s
  }
  return `'${s.replace(/'/g, "''")}'`
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function emitMapEntries(obj, indent) {
  const lines = []
  const pad = ' '.repeat(indent)
  for (const [key, rawVal] of Object.entries(obj || {})) {
    if (rawVal === undefined) continue
    const safeKey = /^[a-zA-Z0-9_-]+$/.test(key) ? key : yamlScalar(key)
    if (isPlainObject(rawVal)) {
      const keys = Object.keys(rawVal).filter(k => rawVal[k] !== undefined)
      if (keys.length === 0) continue
      lines.push(`${pad}${safeKey}:`)
      lines.push(...emitMapEntries(rawVal, indent + 2))
    } else if (Array.isArray(rawVal)) {
      if (rawVal.length === 0) continue
      lines.push(`${pad}${safeKey}:`)
      lines.push(...emitSequence(rawVal, indent + 2))
    } else {
      lines.push(`${pad}${safeKey}: ${yamlScalar(rawVal)}`)
    }
  }
  return lines
}

function emitSequence(list, indent) {
  const lines = []
  const pad = ' '.repeat(indent)
  for (const item of list) {
    if (isPlainObject(item)) {
      const entries = Object.entries(item).filter(([, v]) => v !== undefined)
      if (entries.length === 0) continue
      const [firstKey, firstVal] = entries[0]
      const firstLinePrefix = `${pad}- `
      const firstIndent = ' '.repeat(indent + 2)
      if (isPlainObject(firstVal)) {
        lines.push(`${firstLinePrefix}${firstKey}:`)
        lines.push(...emitMapEntries(firstVal, indent + 4))
      } else {
        lines.push(`${firstLinePrefix}${firstKey}: ${yamlScalar(firstVal)}`)
      }
      for (const [key, val] of entries.slice(1)) {
        if (isPlainObject(val)) {
          const keys = Object.keys(val).filter(k => val[k] !== undefined)
          if (!keys.length) continue
          lines.push(`${firstIndent}${key}:`)
          lines.push(...emitMapEntries(val, indent + 4))
        } else if (Array.isArray(val)) {
          if (!val.length) continue
          lines.push(`${firstIndent}${key}:`)
          lines.push(...emitSequence(val, indent + 4))
        } else {
          lines.push(`${firstIndent}${key}: ${yamlScalar(val)}`)
        }
      }
    } else {
      lines.push(`${pad}- ${yamlScalar(item)}`)
    }
  }
  return lines
}

export function toYaml(data) {
  if (isPlainObject(data)) return emitMapEntries(data, 0)
  if (Array.isArray(data)) return emitSequence(data, 0)
  return [yamlScalar(data)]
}

/**
 * Render an isolated cloudflared config.yml. Never reads or writes the user's
 * default ~/.cloudflared/config.yml.
 */
export function renderCloudflaredConfig({
  tunnelId,
  credentialsFile,
  protocol = 'http2',
  edgeIpVersion = 'auto',
  logLevel = 'info',
  ingress = [],
} = {}) {
  const doc = {
    tunnel: tunnelId,
    'credentials-file': toPosixPath(credentialsFile),
    'no-autoupdate': true,
  }
  if (protocol && protocol !== 'auto') doc.protocol = protocol
  if (edgeIpVersion && edgeIpVersion !== 'auto') doc['edge-ip-version'] = String(edgeIpVersion)
  if (logLevel) doc.loglevel = logLevel
  const cleanIngress = []
  for (const rule of ingress || []) {
    if (!rule || typeof rule !== 'object' || !rule.service) continue
    const r = {}
    if (rule.hostname) r.hostname = rule.hostname
    r.service = rule.service
    if (rule.path) r.path = rule.path
    if (rule.originRequest && typeof rule.originRequest === 'object' && Object.keys(rule.originRequest).length) {
      r.originRequest = rule.originRequest
    }
    cleanIngress.push(r)
  }
  const hasCatchAll = cleanIngress.some(r => !r.hostname)
  if (!hasCatchAll) cleanIngress.push({ service: 'http_status:404' })
  doc.ingress = cleanIngress
  return `${toYaml(doc).join('\n')}\n`
}

function stripInlineComment(line) {
  let single = false
  let double = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === "'" && !double) single = !single
    else if (ch === '"' && !single && line[i - 1] !== '\\') double = !double
    else if (ch === '#' && !single && !double && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line
}

function parseScalar(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'")
  if (s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s) } catch { return s.slice(1, -1) }
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    // Small flow-map support: { noTLSVerify: true, httpHostHeader: example.com }
    const inner = s.slice(1, -1).trim()
    if (!inner) return {}
    const out = {}
    let depth = 0, start = 0, q = ''
    const parts = []
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]
      if (q) { if (ch === q && inner[i - 1] !== '\\') q = '' ; continue }
      if (ch === "'" || ch === '"') { q = ch; continue }
      if (ch === '{') depth++
      if (ch === '}') depth--
      if (ch === ',' && depth === 0) { parts.push(inner.slice(start, i)); start = i + 1 }
    }
    parts.push(inner.slice(start))
    for (const part of parts) {
      const idx = part.indexOf(':')
      if (idx > 0) out[part.slice(0, idx).trim()] = parseScalar(part.slice(idx + 1))
    }
    return out
  }
  const lower = s.toLowerCase()
  if (lower === 'true' || lower === 'yes' || lower === 'on') return true
  if (lower === 'false' || lower === 'no' || lower === 'off') return false
  if (lower === 'null' || s === '~') return null
  if (/^-?\d+$/.test(s)) {
    const n = Number(s)
    // Keep long IDs like tunnel UUID numeric segments or big ints as string if leading zero
    if (!/^0\d/.test(s) && Number.isSafeInteger(n)) return n
  }
  return s
}

function splitKeyValue(text) {
  let single = false, double = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "'" && !double) single = !single
    else if (ch === '"' && !single && text[i - 1] !== '\\') double = !double
    else if (ch === ':' && !single && !double && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      return [text.slice(0, i).trim(), text.slice(i + 1).trim()]
    }
  }
  return null
}

/**
 * Focused YAML block parser sufficient for cloudflared config.yml files
 * (nested mappings, sequences of mappings, scalar values, flow maps, comments).
 */
export function parseCloudflaredConfig(text) {
  const rawLines = String(text ?? '').split(/\r?\n/)
  const lines = []
  for (const raw of rawLines) {
    if (!raw.trim() || raw.trimStart().startsWith('#') || raw.trim() === '---') continue
    const cleaned = stripInlineComment(raw)
    if (!cleaned.trim()) continue
    const indent = cleaned.length - cleaned.trimStart().length
    lines.push({ indent, text: cleaned.trim() })
  }
  let index = 0

  function parseBlock(minIndent) {
    if (index >= lines.length || lines[index].indent < minIndent) return null
    const blockIndent = lines[index].indent
    const isSeq = lines[index].text === '-' || lines[index].text.startsWith('- ')
    const container = isSeq ? [] : {}

    while (index < lines.length) {
      const line = lines[index]
      if (line.indent < blockIndent) break
      if (line.indent > blockIndent) break // malformed indentation: skip safely
      if (isSeq && !(line.text === '-' || line.text.startsWith('- '))) break
      if (!isSeq && (line.text === '-' || line.text.startsWith('- '))) break

      if (isSeq) {
        const rest = line.text === '-' ? '' : line.text.slice(2).trim()
        index++
        if (!rest) {
          const child = parseBlock(blockIndent + 1)
          container.push(child === null ? null : child)
        } else {
          const kv = splitKeyValue(rest)
          if (kv) {
            const item = {}
            const [k, v] = kv
            if (v === '') {
              const child = parseBlock(blockIndent + 3)
              item[k] = child === null ? {} : child
            } else {
              item[k] = parseScalar(v)
            }
            // Additional indented mapping keys belonging to this list item
            const nextIndent = index < lines.length ? lines[index].indent : 0
            if (index < lines.length && lines[index].text.startsWith('- ') === false && nextIndent > blockIndent) {
              const extra = parseMapAt(nextIndent)
              Object.assign(item, extra)
            }
            container.push(item)
          } else {
            container.push(parseScalar(rest))
          }
        }
      } else {
        const kv = splitKeyValue(line.text)
        if (!kv) { index++; continue }
        const [k, v] = kv
        index++
        if (v === '') {
          if (index < lines.length && lines[index].indent > blockIndent) {
            container[k] = parseBlock(lines[index].indent)
          } else {
            container[k] = null
          }
        } else {
          container[k] = parseScalar(v)
        }
      }
    }
    return container
  }

  function parseMapAt(indent) {
    const map = {}
    while (index < lines.length && lines[index].indent === indent && !lines[index].text.startsWith('- ')) {
      const line = lines[index]
      const kv = splitKeyValue(line.text)
      if (!kv) { index++; continue }
      const [k, v] = kv
      index++
      if (v === '') {
        if (index < lines.length && lines[index].indent > indent) containerAssign(map, k, parseBlock(lines[index].indent))
        else map[k] = null
      } else {
        map[k] = parseScalar(v)
      }
    }
    return map
  }

  function containerAssign(map, k, value) {
    map[k] = value === null ? {} : value
  }

  return lines.length ? (parseBlock(lines[0].indent) || {}) : {}
}
