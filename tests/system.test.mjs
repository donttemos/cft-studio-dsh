import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  isPidAlive,
  inspectPid,
  terminatePidTree,
  findFreePort,
  isPortListening,
  discoverLocalPorts,
  openInBrowser,
  secureFilePermissions,
  autostartFilePath,
  getAutostartStatus,
  setAutostart,
  quoteWindowsArg,
} from '../src/core/system.js';

const IS_WIN = process.platform === 'win32';
const NEVER_TOUCH_PID = 30368; // 用户正在使用的 cloudflared，绝不触碰

let tmpRoot;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-tunnel-studio-sys-'));
});

after(async () => {
  if (tmpRoot) {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  }
});

function findDefinitelyDeadPid() {
  for (let candidate = 99999991; candidate < 100000000; candidate += 1) {
    if (candidate !== NEVER_TOUCH_PID && !isPidAlive(candidate)) return candidate;
  }
  return 99999989;
}

function listen(server, options) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options, () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

/** Strict VBS string literal decoder: asserts every inner quote is doubled. */
function decodeVbsStringLiteral(rawLit) {
  assert.equal(typeof rawLit, 'string');
  assert.ok(rawLit.length >= 2, 'VBS literal too short');
  assert.equal(rawLit[0], '"', 'VBS literal must open with double quote');
  assert.equal(rawLit[rawLit.length - 1], '"', 'VBS literal must close with double quote');
  let out = '';
  let i = 1;
  while (i < rawLit.length - 1) {
    if (rawLit[i] === '"') {
      assert.equal(rawLit[i + 1], '"', 'unescaped double quote inside VBS literal');
      out += '"';
      i += 2;
    } else {
      out += rawLit[i];
      i += 1;
    }
  }
  assert.equal(i, rawLit.length - 1, 'VBS literal closing quote was consumed as escaped quote');
  return out;
}

test('quoteWindowsArg handles boundaries, quotes and trailing backslashes', () => {
  assert.equal(quoteWindowsArg(''), '""');
  assert.equal(quoteWindowsArg('plain'), '"plain"');
  assert.equal(quoteWindowsArg('two words'), '"two words"');
  assert.equal(quoteWindowsArg('say "hi"'), String.raw`"say \"hi\""`);
  assert.equal(quoteWindowsArg('C:\\foo\\bar.exe'), String.raw`"C:\foo\bar.exe"`);
  assert.equal(quoteWindowsArg('C:\\path\\'), String.raw`"C:\path\\"`);
  assert.equal(quoteWindowsArg('C:\\a b\\'), String.raw`"C:\a b\\"`);
  assert.equal(quoteWindowsArg('a\\"b'), String.raw`"a\\\"b"`);
});

test('isPidAlive checks positive integers and handles errors safely', () => {
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(String(process.pid)), true);
  assert.equal(isPidAlive(0), false);
  assert.equal(isPidAlive(-1), false);
  assert.equal(isPidAlive(1.5), false);
  assert.equal(isPidAlive('abc'), false);
  assert.equal(isPidAlive(NaN), false);
  assert.equal(isPidAlive(null), false);
  assert.equal(isPidAlive(undefined), false);
  const deadPid = findDefinitelyDeadPid();
  assert.equal(isPidAlive(deadPid), false);
});

test('inspectPid reports current process command line and dead pid cleanly', async () => {
  const self = await inspectPid(process.pid);
  assert.equal(self.alive, true);
  assert.equal(self.probeOk, true);
  assert.equal(typeof self.commandLine, 'string');
  assert.ok(self.commandLine.length > 0, 'expected non-empty command line for self');

  const dead = await inspectPid(findDefinitelyDeadPid());
  assert.deepEqual(dead, { alive: false, commandLine: '', creationDateMs: null, executablePath: '', probeOk: true });
});

test('terminatePidTree rejects invalid pids, reports already-gone, and only stops our own spawned child', async () => {
  assert.deepEqual(await terminatePidTree(-10), { stopped: false, alreadyGone: false });
  assert.deepEqual(await terminatePidTree(0), { stopped: false, alreadyGone: false });

  const deadPid = findDefinitelyDeadPid();
  const goneRes = await terminatePidTree(deadPid);
  assert.equal(goneRes.alreadyGone, true);
  assert.equal(goneRes.stopped, true);

  // Spawn a dedicated child owned by THIS test process — never any external pid.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  try {
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    assert.ok(isPidAlive(child.pid), 'spawned child should be alive');
    const res = await terminatePidTree(child.pid, { forceAfterMs: 600 });
    assert.equal(res.alreadyGone, false);
    assert.equal(res.stopped, true);
    assert.equal(isPidAlive(child.pid), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }
});

test('findFreePort respects preferred range and exclude, isPortListening tracks server state', async () => {
  const ephemeral = await findFreePort();
  assert.ok(Number.isInteger(ephemeral) && ephemeral > 0 && ephemeral <= 65535);

  const preferredPort = 20100 + Math.floor(Math.random() * 500);
  const excluded = new Set([preferredPort, preferredPort + 1, preferredPort + 2]);
  const chosen = await findFreePort({
    host: '127.0.0.1',
    preferred: preferredPort,
    span: 10,
    exclude: [...excluded],
  });
  assert.ok(chosen >= preferredPort && chosen < preferredPort + 10);
  assert.ok(!excluded.has(chosen));

  const server = net.createServer((socket) => socket.end());
  const port = await listen(server, { host: '127.0.0.1', port: 0 });
  try {
    assert.equal(await isPortListening('127.0.0.1', port), true);
    assert.equal(await isPortListening('', port), true, 'empty host defaults to 127.0.0.1');

    // Occupied preferred port cannot be returned by findFreePort.
    const other = await findFreePort({ host: '127.0.0.1', preferred: port, span: 1 });
    assert.notEqual(other, port);
  } finally {
    await closeServer(server);
  }

  assert.equal(await isPortListening('127.0.0.1', port, 600), false);
  assert.equal(await isPortListening('127.0.0.1', -1), false);
});

test('discoverLocalPorts finds our listening TCP port, applies filters and dedups', async () => {
  const preferred = 21000 + Math.floor(Math.random() * 10000); // stays well inside 20000-45000
  const targetPort = await findFreePort({ host: '0.0.0.0', preferred, span: 10000 });
  assert.ok(targetPort >= 20000 && targetPort < 45000 && targetPort <= 49151);

  const server = net.createServer((socket) => socket.end());
  await listen(server, { host: '0.0.0.0', port: targetPort });
  try {
    assert.equal(await isPortListening('127.0.0.1', targetPort), true);
    const list = await discoverLocalPorts({ maxResults: 500 });
    assert.ok(Array.isArray(list));

    const systemNoise = new Set([135, 139, 445, 5040, 7680, 47001]);
    const seen = new Set();
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      assert.ok(item.port > 0 && item.port <= 49151, `port ${item.port} should not exceed 49151`);
      assert.ok(!systemNoise.has(item.port), `system port ${item.port} should be excluded`);
      assert.ok(!seen.has(item.port), `duplicate port ${item.port}`);
      seen.add(item.port);
      assert.equal(typeof item.address, 'string');
      assert.equal(typeof item.pid, 'number');
      assert.equal(typeof item.processName, 'string');
      assert.equal(typeof item.hint, 'string');
      if (i > 0) assert.ok(list[i - 1].port <= item.port, 'results sorted ascending by port');
    }

    const found = list.find((item) => item.port === targetPort);
    assert.ok(found, `expected to discover our listening port ${targetPort}`);
    assert.equal(found.pid, process.pid);
    if (IS_WIN) {
      assert.ok(found.processName.toLowerCase().includes('node'), `unexpected processName ${found.processName}`);
    }

    const excludedList = await discoverLocalPorts({ excludePorts: [targetPort], maxResults: 500 });
    assert.equal(excludedList.some((item) => item.port === targetPort), false);
  } finally {
    await closeServer(server);
  }
});

test('openInBrowser rejects non-http(s) URLs without throwing', async () => {
  assert.equal(await openInBrowser('ftp://example.com'), false);
  assert.equal(await openInBrowser('javascript:alert(1)'), false);
  assert.equal(await openInBrowser('file:///C:/Windows/notepad.exe'), false);
  assert.equal(await openInBrowser('example.com'), false);
  assert.equal(await openInBrowser(''), false);
});

test('secureFilePermissions returns false for missing files and true for existing files', async () => {
  const missing = path.join(tmpRoot, 'does-not-exist.secret');
  assert.equal(await secureFilePermissions(missing), false);

  const file = path.join(tmpRoot, 'secret.txt');
  fs.writeFileSync(file, 'token=abc');
  assert.equal(await secureFilePermissions(file), true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'token=abc');
  if (!IS_WIN) {
    const mode = fs.statSync(file).mode & 0o777;
    assert.equal(mode, 0o600);
  }
});

test('autostartFilePath and getAutostartStatus default path shapes (read-only)', async () => {
  const p = autostartFilePath('cf-tunnel-studio');
  assert.equal(typeof p, 'string');
  if (IS_WIN) {
    assert.ok(p.endsWith('cf-tunnel-studio.vbs'));
    assert.ok(p.includes('Startup'));
  } else if (process.platform === 'darwin') {
    assert.ok(p.endsWith(path.join('LaunchAgents', 'cf-tunnel-studio.plist')));
  } else {
    assert.ok(p.endsWith(path.join('autostart', 'cf-tunnel-studio.desktop')));
  }

  const status = await getAutostartStatus();
  assert.equal(status.path, p);
  assert.equal(typeof status.supported, 'boolean');
  assert.equal(typeof status.enabled, 'boolean');
});

test('setAutostart writes VBS safely in temp dir, handles quotes, updates and removes it', async () => {
  const startupFilePath = path.join(tmpRoot, 'startup-area', 'Startup', 'test-app.vbs');
  // Hard guard: never point at real Startup directory.
  assert.ok(path.resolve(startupFilePath).startsWith(path.resolve(tmpRoot)));

  const initial = await getAutostartStatus({ startupFilePath });
  assert.deepEqual(initial, {
    supported: true,
    enabled: false,
    path: startupFilePath,
  });

  // Branch 1: existing exePath -> --background
  const exeDir = path.join(tmpRoot, 'My App (Test) & Co');
  fs.mkdirSync(exeDir, { recursive: true });
  const exePath = path.join(exeDir, 'studio app.exe');
  fs.writeFileSync(exePath, '');
  const dataDir = String.raw`C:\Users\test "quoted" & data\folder with space`;

  const onRes = await setAutostart(true, { startupFilePath, exePath, dataDir });
  assert.deepEqual(onRes, { supported: true, enabled: true, path: startupFilePath });
  assert.equal(fs.existsSync(startupFilePath), true);
  assert.equal(fs.existsSync(`${startupFilePath}.tmp`), false, 'temp file renamed atomically');

  const statusOn = await getAutostartStatus({ startupFilePath });
  assert.equal(statusOn.enabled, true);

  const vbs = fs.readFileSync(startupFilePath, 'utf8');
  assert.ok(vbs.includes('Set sh = CreateObject("WScript.Shell")'));
  assert.ok(vbs.includes('sh.Run '));
  assert.ok(vbs.includes(', 0, False'));
  assert.ok(vbs.includes('\r\n'), 'VBS uses CRLF');
  assert.equal(vbs.replace(/\r\n/g, '').includes('\n'), false, 'no bare LF in VBS');
  assert.ok(vbs.includes('""'), 'double quotes are doubled inside VBS literal');

  const runLine = vbs.split('\r\n').find((l) => l.startsWith('sh.Run '));
  assert.ok(runLine, 'sh.Run line present');
  assert.ok(runLine.endsWith(', 0, False'));
  const literal = runLine.slice('sh.Run '.length, -', 0, False'.length);
  const decodedCmd = decodeVbsStringLiteral(literal);
  const expectedCmd = [exePath, '--background', '--data-dir', dataDir]
    .map((part) => quoteWindowsArg(part))
    .join(' ');
  assert.equal(decodedCmd, expectedCmd);
  assert.ok(!decodedCmd.includes('--headless'));

  // Branch 2: overwrite existing startup entry via nodePath + serverScript (exePath missing on disk)
  const nodePath = String.raw`C:\Program Files\nodejs\node.exe`;
  const serverScript = String.raw`C:\srv "untrusted" dir\server.js`;
  const overwriteRes = await setAutostart(true, {
    startupFilePath,
    exePath: path.join(tmpRoot, 'nonexistent-app.exe'),
    nodePath,
    serverScript,
    dataDir: path.join(tmpRoot, 'data dir'),
  });
  assert.deepEqual(overwriteRes, { supported: true, enabled: true, path: startupFilePath });
  const vbs2 = fs.readFileSync(startupFilePath, 'utf8');
  const runLine2 = vbs2.split('\r\n').find((l) => l.startsWith('sh.Run '));
  const decoded2 = decodeVbsStringLiteral(runLine2.slice('sh.Run '.length, -', 0, False'.length));
  assert.ok(decoded2.includes(quoteWindowsArg(nodePath)));
  assert.ok(decoded2.includes(quoteWindowsArg(serverScript)));
  assert.ok(decoded2.includes('--headless'));
  assert.ok(decoded2.includes('--data-dir'));
  assert.ok(!decoded2.includes('--background'));

  // Disable removes the file; disabling again is idempotent.
  const offRes = await setAutostart(false, { startupFilePath });
  assert.deepEqual(offRes, { supported: true, enabled: false, path: startupFilePath });
  assert.equal(fs.existsSync(startupFilePath), false);
  assert.deepEqual(await getAutostartStatus({ startupFilePath }), {
    supported: true,
    enabled: false,
    path: startupFilePath,
  });
  const offAgain = await setAutostart(false, { startupFilePath });
  assert.equal(offAgain.enabled, false);
  assert.equal(offAgain.error, undefined);
});

test('setAutostart works via node fallback and appId-derived filenames stay inside temp override', async () => {
  const startupFilePath = path.join(tmpRoot, 'autostart-node.vbs');
  const res = await setAutostart(true, {
    startupFilePath,
    serverScript: path.join(tmpRoot, 'server.js'),
  });
  assert.equal(res.enabled, true);
  const content = fs.readFileSync(startupFilePath, 'utf8');
  assert.ok(content.includes('node.exe') || content.includes('node'));
  assert.ok(content.includes('--headless'));
  await setAutostart(false, { startupFilePath });
  assert.equal(fs.existsSync(startupFilePath), false);
});
