#!/usr/bin/env node
/**
 * CF Tunnel Studio — Standard MCP (Model Context Protocol) stdio server.
 *
 * Speaks newline-delimited JSON-RPC 2.0 over stdio (MCP stdio transport specification).
 * - stdout is reserved EXCLUSIVELY for protocol frames (no console.log / banners).
 * - Exposes safe, zero-secret tools (local auto-detect, existing credential import,
 *   one-click domain→port mapping, tunnel lifecycle, health & logs).
 * - Connects directly to the shared dataDir (default ~/.cf-tunnel-studio) using cross-process
 *   file locks; keeps background tunnels running when this MCP process exits.
 */
import path from 'node:path'
import process from 'node:process'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { TunnelEngine } from './core/engine.js'
import { getMcpToolDefinitions } from './api/integration-info.js'
import { createToolExecutor } from './api/agent-tools.js'
import { APP_VERSION } from './core/constants.js'

export function createMcpMessageHandler(engine) {
  const tools = getMcpToolDefinitions()
  const toolMap = new Map(tools.map(t => [t.name, t]))
  const execute = createToolExecutor(engine)

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null
    const isNotification = msg.id === undefined || msg.id === null
    const id = msg.id

    const respond = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result })
    const respondError = (code, message, data) => (isNotification ? null : { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } })

    switch (String(msg.method || '')) {
      case 'initialize': {
        const requested = String(msg.params?.protocolVersion || '')
        const supported = ['2024-11-05', '2025-03-26', '2025-06-18']
        return respond({
          protocolVersion: supported.includes(requested) ? requested : '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'cf-tunnel-studio', version: APP_VERSION || '1.0.0' },
          instructions: 'CF Tunnel Studio 本地内网穿透管理工具。先用 detect_local 查看本机已有 cloudflared 与凭证（cert.pem、本地隧道凭据），再用 one_click_map 一键完成 公网域名→本地端口 穿透或 import_local 导入已有隧道。所有工具均不需要也不接受 API Token / Tunnel Token 参数。',
        })
      }
      case 'notifications/initialized':
      case 'initialized':
        return null
      case 'ping':
        return respond({})
      case 'tools/list':
        return respond({
          tools: tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        })
      case 'tools/call': {
        const name = String(msg.params?.name || '')
        if (!toolMap.has(name)) return respondError(-32602, `Unknown tool: ${name}`)
        try {
          const value = await execute(name, msg.params?.arguments || {})
          return respond({
            content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
            structuredContent: value && typeof value === 'object' && !Array.isArray(value) ? value : { result: value },
            isError: false,
          })
        } catch (error) {
          return respond({
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(error?.message || error), code: error?.code || 'ERROR' }, null, 2) }],
            isError: true,
          })
        }
      }
      default:
        if (String(msg.method || '').startsWith('notifications/')) return null
        return respondError(-32601, `Method not found: ${msg.method}`)
    }
  }
}

export function parseMcpServerArgs(argv = process.argv.slice(2)) {
  const out = { dataDir: '', cloudflaredDir: '' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--data-dir' && argv[i + 1]) out.dataDir = argv[++i]
    else if (a.startsWith('--data-dir=')) out.dataDir = a.slice(10)
    else if (a === '--cloudflared-dir' && argv[i + 1]) out.cloudflaredDir = argv[++i]
    else if (a.startsWith('--cloudflared-dir=')) out.cloudflaredDir = a.slice(17)
  }
  return out
}

export async function runStdioServer(argv = process.argv.slice(2)) {
  const opts = parseMcpServerArgs(argv)
  const engine = new TunnelEngine({
    dataDir: opts.dataDir || undefined,
    cloudflaredDir: opts.cloudflaredDir || undefined,
    surface: 'mcp',
  })
  await engine.init({ autoStart: false, startWatchdog: false })
  const handle = createMcpMessageHandler(engine)
  let closing = false

  const shutdown = async (code = 0) => {
    if (closing) return
    closing = true
    try { await engine.dispose({ keepTunnels: true }) } catch {}
    process.exit(code)
  }

  process.on('SIGINT', () => void shutdown(0))
  process.on('SIGTERM', () => void shutdown(0))

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  let chain = Promise.resolve()
  rl.on('line', line => {
    const text = String(line || '').trim()
    if (!text) return
    chain = chain.then(async () => {
      let msg
      try { msg = JSON.parse(text) } catch {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`)
        return
      }
      try {
        const resp = await handle(msg)
        if (resp) process.stdout.write(`${JSON.stringify(resp)}\n`)
      } catch (error) {
        if (msg?.id !== undefined && msg?.id !== null) {
          process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(error?.message || error) } })}\n`)
        }
      }
    })
  })
  rl.on('close', () => void shutdown(0))
  return engine
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : ''
const selfPath = path.resolve(fileURLToPath(import.meta.url))
if (invokedPath && invokedPath === selfPath) {
  runStdioServer().catch(error => {
    process.stderr.write(`cf-tunnel-studio mcp fatal: ${String(error?.stack || error)}\n`)
    process.exit(1)
  })
}
