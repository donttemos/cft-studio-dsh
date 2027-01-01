/**
 * Operating-system helpers for cf-tunnel-studio.
 *
 * Zero third-party dependencies (Node built-ins only). Works on Windows,
 * macOS and Linux. Subprocess probes never use a shell and never throw into
 * the caller's main flow.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';
const SUPPORTED_AUTOSTART = IS_WIN || IS_MAC || IS_LINUX;

const DEFAULT_APP_ID = 'cf-tunnel-studio';
const DEFAULT_SYSTEM_PORTS = new Set([135, 139, 445, 5040, 7680, 47001]);

const PORT_HINTS = Object.freeze({
  22: 'SSH',
  80: 'HTTP',
  443: 'HTTPS',
  3000: '开发服务',
  5000: 'Synology DSM / 开发服务',
  5001: 'Synology DSM (HTTPS)',
  5173: 'Vite',
  8000: '开发服务',
  8080: 'HTTP 管理',
  8443: 'HTTPS 管理',
  3389: 'Windows 远程桌面',
  9090: 'Web 控制台',
  32400: 'Plex',
  19999: 'Netdata',
  63600: 'DSH 代理',
});

/** Process-name cache for discoverLocalPorts (15 s TTL). */
let processNameCache = {
  expiresAt: 0,
  names: new Map(),
  queried: new Set(),
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run an executable without a shell and resolve with captured text output.
 * Never rejects; timeouts, spawn failures and non-zero exits return ok:false.
 */
function runFile(file, args, options = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile(
        file,
        args,
        {
          shell: false,
          windowsHide: true,
          timeout: 8000,
          encoding: 'utf8',
          maxBuffer: 8 * 1024 * 1024,
          ...options,
        },
        (error, stdout, stderr) => {
          resolve({
            ok: !error,
            stdout: stdout == null ? '' : String(stdout),
            stderr: stderr == null ? '' : String(stderr),
            error: error || undefined,
          });
        },
      );
    } catch (error) {
      resolve({ ok: false, stdout: '', stderr: '', error });
      return;
    }
    if (child && typeof child.once === 'function') {
      // Swallow late spawn/stream errors after settlement; runFile never throws.
      child.on('error', () => {});
    }
  });
}

function toPositiveInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseHostPort(local) {
  if (typeof local !== 'string' || !local) return null;
  let address = '';
  let portText = '';
  if (local.startsWith('[')) {
    const end = local.lastIndexOf(']:');
    if (end === -1) return null;
    address = local.slice(1, end);
    portText = local.slice(end + 2);
  } else {
    const idx = local.lastIndexOf(':');
    if (idx === -1) return null;
    address = local.slice(0, idx);
    portText = local.slice(idx + 1);
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { address, port };
}

function isWildcardAddress(address) {
  return address === '' || address === '*' || address === '0.0.0.0' || address === '::' || address === '[::]';
}

function portHint(port) {
  return Object.prototype.hasOwnProperty.call(PORT_HINTS, port) ? PORT_HINTS[port] : '';
}

// ---------------------------------------------------------------------------
// 1. isPidAlive (sync)
// ---------------------------------------------------------------------------
export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

// ---------------------------------------------------------------------------
// 2. inspectPid
// ---------------------------------------------------------------------------
export async function inspectPid(pid) {
  try {
    if (!isPidAlive(pid)) {
      return { alive: false, commandLine: '', creationDateMs: null, executablePath: '', probeOk: true };
    }
    const n = Math.trunc(Number(pid));
    let commandLine = '';
    let creationDateMs = null;
    let executablePath = '';

    if (IS_WIN) {
      const script =
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${n}" -ErrorAction SilentlyContinue; ` +
        'if ($p) { $cd = $null; try { if ($p.CreationDate) { $d = [datetime]$p.CreationDate; $cd = $d.ToUniversalTime().Subtract([datetime]"1970-01-01").TotalMilliseconds } } catch {}; [pscustomobject]@{ commandLine = $p.CommandLine; creationDateMs = $cd; executablePath = $p.ExecutablePath } | ConvertTo-Json -Compress }';
      const res = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        timeout: 8000,
      });
      if (res.ok && res.stdout.trim()) {
        const out = res.stdout.trim();
        try {
          const obj = JSON.parse(out);
          commandLine = String(obj?.commandLine || '').trim();
          creationDateMs = typeof obj?.creationDateMs === 'number' ? obj.creationDateMs : (obj?.creationDateMs ? Number(obj.creationDateMs) : null);
          executablePath = String(obj?.executablePath || '');
        } catch {
          commandLine = out;
        }
      }
    } else {
      try {
        const raw = await fs.promises.readFile(`/proc/${n}/cmdline`, 'utf8');
        commandLine = raw.replace(/\0/g, ' ').trim();
      } catch {
        commandLine = '';
      }
      if (!commandLine) {
        const res = await runFile('ps', ['-p', String(n), '-o', 'command='], { timeout: 8000 });
        if (res.ok && res.stdout.trim()) {
          commandLine = res.stdout.trim();
        }
      }
    }

    if (commandLine) {
      return { alive: true, commandLine, creationDateMs, executablePath, probeOk: true };
    }

    // Query failed, timed out or returned nothing: re-check liveness so we do
    // not misreport an unverified process as dead.
    if (!isPidAlive(pid)) {
      return { alive: false, commandLine: '', creationDateMs: null, executablePath: '', probeOk: true };
    }
    return { alive: true, commandLine: '', creationDateMs, executablePath, probeOk: false };
  } catch {
    const alive = isPidAlive(pid);
    return alive
      ? { alive: true, commandLine: '', creationDateMs: null, executablePath: '', probeOk: false }
      : { alive: false, commandLine: '', creationDateMs: null, executablePath: '', probeOk: true };
  }
}

// ---------------------------------------------------------------------------
// 3. terminatePidTree
// ---------------------------------------------------------------------------
async function waitForExit(pid, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) break;
    await sleep(Math.min(intervalMs, Math.max(10, deadline - Date.now())));
  }
  return !isPidAlive(pid);
}

export async function terminatePidTree(pid, { forceAfterMs = 4000 } = {}) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) {
    return { stopped: false, alreadyGone: false };
  }
  if (!isPidAlive(n)) {
    return { stopped: true, alreadyGone: true };
  }

  const graceMs = Math.max(0, Number(forceAfterMs) || 0);

  if (IS_WIN) {
    await runFile('taskkill.exe', ['/PID', String(n), '/T'], { timeout: 8000 });
    let exited = await waitForExit(n, graceMs, 200);
    if (!exited && isPidAlive(n)) {
      await runFile('taskkill.exe', ['/PID', String(n), '/T', '/F'], { timeout: 8000 });
      exited = await waitForExit(n, 3000, 200);
    }
    return { stopped: !isPidAlive(n), alreadyGone: false };
  }

  // POSIX: prefer process group, fall back to single pid.
  const signalGroupThenPid = (signal) => {
    try {
      process.kill(-n, signal);
      return;
    } catch {
      // fall through
    }
    try {
      process.kill(n, signal);
    } catch {
      // already exited or no permission
    }
  };

  signalGroupThenPid('SIGTERM');
  let exited = await waitForExit(n, graceMs, 200);
  if (!exited && isPidAlive(n)) {
    signalGroupThenPid('SIGKILL');
    exited = await waitForExit(n, 3000, 200);
  }
  return { stopped: !isPidAlive(n), alreadyGone: false };
}

// ---------------------------------------------------------------------------
// 4. findFreePort
// ---------------------------------------------------------------------------
function listenOnce(port, host) {
  return new Promise((resolve) => {
    let settled = false;
    const server = net.createServer();
    server.on('connection', (socket) => {
      socket.destroy();
    });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (server.listening) {
        try {
          server.close(() => resolve(value));
        } catch {
          resolve(value);
        }
      } else {
        resolve(value);
      }
    };
    server.on('error', () => finish(null));
    try {
      server.listen({ port, host, exclusive: true }, () => {
        const addr = server.address();
        const boundPort = addr && typeof addr === 'object' ? addr.port : port;
        finish(boundPort);
      });
    } catch {
      finish(null);
    }
  });
}

export async function findFreePort({ host = '127.0.0.1', preferred = 0, span = 50, exclude = [] } = {}) {
  const bindHost = host || '127.0.0.1';
  const excludeSet = new Set((Array.isArray(exclude) ? exclude : []).map(Number));
  const pref = Number(preferred);
  const sp = Number(span);

  if (Number.isInteger(pref) && pref > 0 && sp > 0) {
    const end = Math.min(65536, pref + sp);
    for (let p = pref; p < end && p <= 65535; p += 1) {
      if (excludeSet.has(p)) continue;
      const bound = await listenOnce(p, bindHost);
      if (bound !== null) return bound;
    }
  }

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const bound = await listenOnce(0, bindHost);
    if (bound !== null && !excludeSet.has(bound)) return bound;
  }
  throw new Error('Unable to find an available local TCP port');
}

// ---------------------------------------------------------------------------
// 5. isPortListening
// ---------------------------------------------------------------------------
export function isPortListening(host, port, timeoutMs = 900) {
  let targetHost = host;
  let targetPort = port;
  if (targetPort === undefined && (typeof targetHost === 'number' || /^\d+$/.test(String(targetHost ?? '')))) {
    targetPort = targetHost;
    targetHost = '127.0.0.1';
  }
  if (!targetHost) targetHost = '127.0.0.1';

  return new Promise((resolve) => {
    let settled = false;
    let socket;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (socket) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      resolve(Boolean(ok));
    };

    const p = Number(targetPort);
    if (!Number.isInteger(p) || p <= 0 || p > 65535) {
      finish(false);
      return;
    }

    try {
      socket = net.createConnection({ host: String(targetHost), port: p });
      socket.on('connect', () => finish(true));
      socket.on('error', () => finish(false));
      timer = setTimeout(() => finish(false), Math.max(1, Number(timeoutMs) || 900));
    } catch {
      finish(false);
    }
  });
}

// ---------------------------------------------------------------------------
// 6. discoverLocalPorts
// ---------------------------------------------------------------------------
function parseCsvLine(line) {
  const fields = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(field);
      field = '';
    } else {
      field += ch;
    }
  }
  fields.push(field);
  return fields;
}

async function fetchProcessNamesViaPowerShell(pids) {
  if (!pids.length) return null;
  const ids = pids.map((p) => Math.trunc(p)).join(',');
  const script =
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
    `Get-Process -Id ${ids} -ErrorAction SilentlyContinue | ` +
    'Select-Object Id,ProcessName | ConvertTo-Json -Compress';
  const res = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeout: 8000,
  });
  if (!res.ok || !res.stdout.trim()) return null;
  try {
    const parsed = JSON.parse(res.stdout.trim());
    const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
    const map = new Map();
    for (const item of list) {
      if (item && item.Id != null) {
        map.set(Number(item.Id), item.ProcessName != null ? String(item.ProcessName) : '');
      }
    }
    return map;
  } catch {
    return null;
  }
}

async function fetchProcessNamesViaTasklist() {
  const res = await runFile('tasklist.exe', ['/FO', 'CSV', '/NH'], { timeout: 8000 });
  if (!res.ok) return null;
  const map = new Map();
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('INFO:')) continue;
    const cols = parseCsvLine(trimmed);
    if (cols.length >= 2) {
      const pid = Number(cols[1]);
      if (Number.isInteger(pid) && pid > 0) map.set(pid, cols[0]);
    }
  }
  return map;
}

async function resolveWindowsProcessNames(pids) {
  const result = new Map();
  if (!pids.length) return result;

  const now = Date.now();
  const cacheFresh = now < processNameCache.expiresAt;
  const allCached = cacheFresh && pids.every((id) => processNameCache.queried.has(id));
  if (allCached) {
    for (const id of pids) result.set(id, processNameCache.names.get(id) || '');
    return result;
  }

  let fresh = await fetchProcessNamesViaPowerShell(pids);
  if (fresh === null) {
    fresh = await fetchProcessNamesViaTasklist();
  }
  const nextNames = new Map(cacheFresh ? processNameCache.names : undefined);
  for (const [k, v] of fresh || []) nextNames.set(k, v);
  const nextQueried = new Set(cacheFresh ? processNameCache.queried : undefined);

  for (const id of pids) {
    if (!nextNames.has(id)) nextNames.set(id, '');
    nextQueried.add(id);
  }
  processNameCache = {
    names: nextNames,
    queried: nextQueried,
    expiresAt: Date.now() + 15000,
  };

  for (const id of pids) result.set(id, nextNames.get(id) || '');
  return result;
}

async function listWindowsPorts() {
  const res = await runFile('netstat.exe', ['-ano', '-p', 'tcp'], { timeout: 8000 });
  if (!res.ok) return [];

  const rawRows = [];
  const pidSet = new Set();
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 5 || cols[0].toUpperCase() !== 'TCP') continue;
    if (cols[3].toUpperCase() !== 'LISTENING') continue;
    const hp = parseHostPort(cols[1]);
    if (!hp) continue;
    const pid = Number(cols[4]);
    const safePid = Number.isInteger(pid) && pid > 0 ? pid : 0;
    rawRows.push({ port: hp.port, address: hp.address, pid: safePid });
    if (safePid > 0) pidSet.add(safePid);
  }

  const names = await resolveWindowsProcessNames([...pidSet]);
  return rawRows.map((row) => ({
    ...row,
    processName: names.get(row.pid) || '',
  }));
}

async function listSsPorts() {
  const res = await runFile('ss', ['-H', '-ltnp'], { timeout: 8000 });
  if (!res.ok || !res.stdout.trim()) return null;
  const rows = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    const hp = parseHostPort(cols[3]);
    if (!hp) continue;
    const rest = cols.slice(5).join(' ');
    const pidMatch = rest.match(/pid=(\d+)/);
    const nameMatch = rest.match(/\(\("([^"]+)"/) || rest.match(/users:\(\("?([^",)]+)"?/);
    rows.push({
      port: hp.port,
      address: hp.address,
      pid: pidMatch ? Number(pidMatch[1]) : 0,
      processName: nameMatch ? nameMatch[1] : '',
    });
  }
  return rows.length ? rows : null;
}

async function listLsofPorts() {
  const res = await runFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'nPc'], { timeout: 8000 });
  if (!res.ok || !res.stdout) return null;
  const blocks = [];
  let current = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === 'p') {
      const pid = Number(value);
      current = { pid: Number.isInteger(pid) && pid > 0 ? pid : 0, processName: '', endpoints: [] };
      blocks.push(current);
    } else if (tag === 'c' && current) {
      current.processName = value;
    } else if (tag === 'n' && current) {
      current.endpoints.push(value);
    }
  }
  const rows = [];
  for (const block of blocks) {
    for (const endpoint of block.endpoints) {
      const clean = endpoint.replace(/^TCP /, '');
      const hp = parseHostPort(clean);
      if (!hp) continue;
      rows.push({
        port: hp.port,
        address: hp.address,
        pid: block.pid,
        processName: block.processName,
      });
    }
  }
  return rows.length ? rows : null;
}

async function listPosixPorts() {
  try {
    const viaSs = await listSsPorts();
    if (viaSs && viaSs.length) {
      // If ss lacked pid metadata (unprivileged), fill names for known pids.
      return viaSs;
    }
  } catch {
    // fall back to lsof
  }
  try {
    const viaLsof = await listLsofPorts();
    if (viaLsof) return viaLsof;
  } catch {
    // fall through
  }
  return [];
}

export async function discoverLocalPorts({ excludePorts = [], maxResults = 60 } = {}) {
  const excludeSet = new Set((Array.isArray(excludePorts) ? excludePorts : []).map(Number));
  const limit = Number(maxResults);

  let rows = [];
  try {
    if (IS_WIN) {
      rows = await listWindowsPorts();
    } else if (IS_MAC || IS_LINUX) {
      rows = await listPosixPorts();
    } else {
      return [];
    }
  } catch {
    return [];
  }

  const byPort = new Map();
  for (const row of rows) {
    const port = Number(row && row.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    if (port > 49151) continue;
    if (DEFAULT_SYSTEM_PORTS.has(port) || excludeSet.has(port)) continue;

    const candidate = {
      port,
      address: String(row.address || ''),
      pid: Number.isInteger(Number(row.pid)) ? Number(row.pid) : 0,
      processName: row.processName != null ? String(row.processName) : '',
      hint: portHint(port),
    };
    const existing = byPort.get(port);
    if (!existing || (isWildcardAddress(existing.address) && !isWildcardAddress(candidate.address))) {
      byPort.set(port, candidate);
    }
  }

  return [...byPort.values()]
    .sort((a, b) => a.port - b.port)
    .slice(0, Number.isFinite(limit) && limit >= 0 ? limit : 60);
}

// ---------------------------------------------------------------------------
// 7. openInBrowser
// ---------------------------------------------------------------------------
export function openInBrowser(url) {
  if (typeof url !== 'string' || (!url.startsWith('http://') && !url.startsWith('https://'))) {
    return Promise.resolve(false);
  }

  let command;
  let args;
  if (IS_WIN) {
    command = 'rundll32.exe';
    args = ['url.dll,FileProtocolHandler', url];
  } else if (IS_MAC) {
    command = 'open';
    args = [url];
  } else {
    command = 'xdg-open';
    args = [url];
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (!settled) {
        settled = true;
        resolve(Boolean(ok));
      }
    };
    try {
      const child = execFile(
        command,
        args,
        { windowsHide: true, timeout: 10000, shell: false },
        (error) => {
          finish(!error);
        },
      );
      if (child && typeof child.once === 'function') {
        child.once('error', () => finish(false));
      }
    } catch {
      finish(false);
    }
  });
}

// ---------------------------------------------------------------------------
// 8. secureFilePermissions
// ---------------------------------------------------------------------------
export async function secureFilePermissions(filePath) {
  try {
    if (typeof filePath !== 'string' || !filePath) return false;
    if (!fs.existsSync(filePath)) return false;

    if (!IS_WIN) {
      await fs.promises.chmod(filePath, 0o600);
      return true;
    }

    let username = process.env.USERNAME;
    if (!username) {
      try {
        username = os.userInfo().username;
      } catch {
        username = '';
      }
    }
    if (!username) return false;

    const res = await runFile(
      'icacls.exe',
      [filePath, '/inheritance:r', '/grant:r', `${username}:(F)`],
      { timeout: 5000 },
    );
    return res.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 9. Autostart helpers
// ---------------------------------------------------------------------------
export function quoteWindowsArg(arg) {
  const s = String(arg ?? '');
  if (s.length === 0) return '""';
  let out = '"';
  let backslashes = 0;
  for (const ch of s) {
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2) + '\\"';
      backslashes = 0;
    } else {
      out += '\\'.repeat(backslashes) + ch;
      backslashes = 0;
    }
  }
  out += '\\'.repeat(backslashes * 2) + '"';
  return out;
}

function vbsQuote(str) {
  return `"${String(str).replace(/"/g, '""')}"`;
}

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function quoteDesktopArg(arg) {
  const s = String(arg);
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/`/g, '\\`').replace(/\$/g, '\\$')}"`;
}

function buildLaunchTarget({ exePath, nodePath, serverScript, dataDir } = {}) {
  const extra = [];
  if (dataDir) {
    extra.push('--data-dir', String(dataDir));
  }
  if (exePath && typeof exePath === 'string' && fs.existsSync(exePath)) {
    return { executable: exePath, args: ['--background', ...extra] };
  }
  const nodeBin = nodePath || (IS_WIN ? 'node.exe' : 'node');
  const args = [];
  if (serverScript) args.push(String(serverScript));
  args.push('--headless', ...extra);
  return { executable: nodeBin, args };
}

function buildPlist(appId, executable, args) {
  const allArgs = [executable, ...args];
  const argXml = allArgs.map((a) => `      <string>${xmlEscape(a)}</string>`).join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(appId)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argXml,
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <false/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function buildDesktopEntry(appId, executable, args) {
  const execLine = [executable, ...args].map(quoteDesktopArg).join(' ');
  return [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${appId}`,
    `Exec=${execLine}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

async function writeFileAtomic(targetPath, content, mode) {
  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp`;
  await fs.promises.writeFile(tmpPath, content, 'utf8');
  await fs.promises.rename(tmpPath, targetPath);
  if (mode != null) {
    try {
      await fs.promises.chmod(targetPath, mode);
    } catch {
      // POSIX mode may not apply on non-POSIX filesystems; best effort.
    }
  }
}

export function autostartFilePath(appId = DEFAULT_APP_ID) {
  if (IS_WIN) {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', `${appId}.vbs`);
  }
  if (IS_MAC) {
    return path.join(os.homedir(), 'Library', 'LaunchAgents', `${appId}.plist`);
  }
  return path.join(os.homedir(), '.config', 'autostart', `${appId}.desktop`);
}

export async function getAutostartStatus({ appId = DEFAULT_APP_ID, startupFilePath } = {}) {
  const filePath = startupFilePath || autostartFilePath(appId);
  try {
    const supported = SUPPORTED_AUTOSTART;
    const enabled = supported && fs.existsSync(filePath);
    return { supported, enabled, path: filePath };
  } catch {
    return { supported: SUPPORTED_AUTOSTART, enabled: false, path: filePath };
  }
}

export async function setAutostart(enabled, options = {}) {
  const opts = options || {};
  const appId = opts.appId || DEFAULT_APP_ID;
  const filePath = opts.startupFilePath || autostartFilePath(appId);

  if (!SUPPORTED_AUTOSTART) {
    return { supported: false, enabled: false, path: filePath };
  }

  try {
    if (!enabled) {
      try {
        await fs.promises.rm(filePath, { force: true });
      } catch (error) {
        if (error && error.code !== 'ENOENT') throw error;
      }
      return { supported: true, enabled: false, path: filePath };
    }

    const { executable, args } = buildLaunchTarget(opts);

    if (IS_WIN) {
      const cmdLine = [executable, ...args].map((part) => quoteWindowsArg(part)).join(' ');
      const vbs = [
        `' ${appId} autostart`,
        'Set sh = CreateObject("WScript.Shell")',
        `sh.Run ${vbsQuote(cmdLine)}, 0, False`,
        '',
      ].join('\r\n');
      await writeFileAtomic(filePath, vbs);
      await secureFilePermissions(filePath);
      return { supported: true, enabled: true, path: filePath };
    }

    if (IS_MAC) {
      await writeFileAtomic(filePath, buildPlist(appId, executable, args), 0o600);
      await secureFilePermissions(filePath);
      return { supported: true, enabled: true, path: filePath };
    }

    // Linux .desktop
    await writeFileAtomic(filePath, buildDesktopEntry(appId, executable, args), 0o755);
    return { supported: true, enabled: true, path: filePath };
  } catch (error) {
    return {
      supported: true,
      enabled: false,
      path: filePath,
      error: error && error.message ? String(error.message) : String(error),
    };
  }
}
