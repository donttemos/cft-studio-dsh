import { homedir } from 'node:os'
import { join } from 'node:path'

export const APP_NAME = 'CF Tunnel Studio'
export const APP_ID = 'cf-tunnel-studio'
export const APP_VERSION = '1.1.2'
export const STATE_SCHEMA_VERSION = 1

export const DEFAULT_DATA_DIR = process.env.CFTUNNEL_DATA_DIR || join(homedir(), '.cf-tunnel-studio')

export const SERVICE_SCHEMES = ['http', 'https', 'tcp', 'ssh', 'rdp', 'smb']
export const TUNNEL_PROTOCOLS = ['http2', 'quic', 'auto']
export const EDGE_IP_VERSIONS = ['auto', '4', '6']
export const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'fatal']

export const SCHEME_META = {
  http: { label: 'HTTP', publicPrefix: 'https://', defaultPort: 80, hint: '浏览器直接访问（HTTP 服务经 Cloudflare 以 HTTPS 暴露）' },
  https: { label: 'HTTPS', publicPrefix: 'https://', defaultPort: 443, hint: '自签名证书可开启「跳过源站 TLS 验证」' },
  tcp: { label: 'TCP', publicPrefix: 'tcp://', defaultPort: 0, hint: '客户端需 cloudflared access tcp 或 Cloudflare WARP' },
  ssh: { label: 'SSH', publicPrefix: 'ssh://', defaultPort: 22, hint: '客户端使用 cloudflared access ssh 或 ProxyCommand' },
  rdp: { label: 'RDP', publicPrefix: 'rdp://', defaultPort: 3389, hint: '远程桌面需通过 cloudflared access rdp / WARP' },
  smb: { label: 'SMB', publicPrefix: 'smb://', defaultPort: 445, hint: '文件共享需通过 cloudflared access smb / WARP' },
}

export const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4'
export const CLOUDFLARE_DASHBOARD_TUNNELS = 'https://one.dash.cloudflare.com/'

export const DEFAULT_STATE = {
  schemaVersion: STATE_SCHEMA_VERSION,
  revision: 0,
  settings: {
    accountId: '',
    apiBase: CLOUDFLARE_API_BASE,
    cloudflaredPath: '',
    downloadMirror: '',
    protocol: 'http2',
    autoRestart: true,
    keepRunningOnUnload: true,
    httpProxyNote: '',
  },
  tunnels: [],
  mappings: [],
  quickTunnels: [],
}

export const DEFAULT_CONFIG_FILENAME = 'config.yml'
export const PID_RECORD_FILENAME = 'supervisor.pid.json'
