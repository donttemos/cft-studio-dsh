import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { TunnelEngine } from '../src/core/engine.js'
import { createDispatcher } from '../src/api/dispatch.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfts-react-eng-'))
const engine = new TunnelEngine({ dataDir, surface: 'dsh' })
await engine.init({ autoStart: false, startWatchdog: false })
const dispatch = createDispatcher(engine, { allowShutdown: false })

const vendorDir = path.join(root, 'build/react-vendor')
const pluginClient = fs.readFileSync(path.join(root, 'packages/dsh-plugin/client.js'), 'utf8')

const harnessHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>React Real Repro</title>
<style>
:root {
  --dsw-alias-bg-base: #0f1115; --dsw-alias-bg-layer-1: #1a1d24; --dsw-alias-bg-layer-2: #232730;
  --dsw-alias-border-l1: #2c303a; --dsw-alias-border-l2: #3a3f4b; --dsw-alias-label-primary: #f9fafb;
  --dsw-alias-label-secondary: #a0a4ae; --dsw-alias-brand-primary: #f9fafb; --dsw-alias-label-primary-foreground: #0f1115;
  --dsw-alias-link: #7aaaff; --dsw-alias-state-success-primary: #4ade80; --dsw-alias-state-warn-primary: #fbbf24;
  --dsw-alias-state-error-primary: #f87171;
}
body { margin: 0; background: #0f1115; color: #f9fafb; }
.mount-box { margin-bottom: 24px; border: 1px dashed #444; }
</style></head><body>
<div id="m-main" class="mount-box"></div>
<div id="m-settings" class="mount-box"></div>
<div id="m-bundle" class="mount-box"></div>

<script>
window.__errors = [];
window.__consoleErrors = [];
window.addEventListener('error', e => window.__errors.push({ kind: 'window-error', message: e.error ? (e.error.stack || e.error.message) : e.message }));
window.addEventListener('unhandledrejection', e => window.__errors.push({ kind: 'unhandledrejection', message: String(e.reason && (e.reason.stack || e.reason.message) || e.reason) }));
const origErr = console.error;
console.error = function(...args) { window.__consoleErrors.push(args.map(a => String(a && (a.stack || a.message) || a)).join(' ').slice(0, 1500)); return origErr.apply(this, args); };

const __registry = new Map();
window.__ModuleLoader__ = {
  load(def) { __registry.set(def.chunk || def.id, { def, exports: null, loading: false }); }
};
function __instantiate(key) {
  const rec = __registry.get(key);
  if (!rec) throw new Error('Module not registered in harness: ' + key);
  if (rec.exports !== null) return rec.exports;
  if (rec.loading) throw new Error('Cycle: ' + key);
  rec.loading = true;
  const dir = key.includes('/') ? key.slice(0, key.lastIndexOf('/') + 1) : '';
  const localRequire = spec => {
    if (spec === 'react') return __instantiate('client.react.js');
    if (spec === 'react-dom/client') return __instantiate('client.react-dom-client.js');
    if (spec === 'react-dom') return __instantiate('client.react-dom.js');
    let resolved = spec.startsWith('./') || spec.startsWith('../') ? dir + spec.replace(/^\\.\\//, '') : spec;
    if (!__registry.has(resolved) && __registry.has(spec)) resolved = spec;
    return __instantiate(resolved);
  };
  rec.exports = rec.def.factory(localRequire);
  rec.loading = false;
  return rec.exports;
}
</script>
<script src="/react-runtime.js"></script>
<script src="/react.js"></script>
<script src="/react-dom.js"></script>
<script src="/react-dom-client.js"></script>
<script src="/plugin-client.js"></script>
<script>
(function() {
  const reactMod = __instantiate('client.react.js');
  const React = reactMod.default && reactMod.createElement ? reactMod : (reactMod.default || reactMod);
  window.__ReactVersion = React.version;
  const ReactDOMClientMod = __instantiate('client.react-dom-client.js');
  const createRoot = ReactDOMClientMod.createRoot || (ReactDOMClientMod.default && ReactDOMClientMod.default.createRoot);

  class ErrorCatcher extends React.Component {
    constructor(p) { super(p); this.state = { err: null }; }
    static getDerivedStateFromError(err) { return { err: err.message || String(err) }; }
    componentDidCatch(err, info) { window.__errors.push({ kind: 'componentDidCatch', tag: this.props.tag, message: err.message || String(err), stack: err.stack || '', componentStack: info && info.componentStack }); }
    render() { return this.state.err ? React.createElement('pre', { style: { color: '#f87171' } }, 'CRASHED: ' + this.state.err) : this.props.children; }
  }

  const slotRegs = [];
  const localeService = { getSnapshot: () => ({ active: 'zh-CN', revision: 1 }), subscribe: () => () => {} };
  const rawCtx = {
    slots: {
      inject(key, cb) { return cb(); },
      register(meta, comp) { slotRegs.push({ meta, comp }); return () => {}; },
    },
    get(name) {
      if (name === 'locale') return localeService;
      if (name === 'slots') return target_slots();
      if (name === 'settingsNavigation') return { open(target) { window.__lastNavTarget = target; } };
      return undefined;
    },
  };
  function target_slots() { return rawCtx.slots; }
  // Simulate @deepseek-ai/cordis Context proxy (reflect.ts): direct access to a service
  // not listed in inject: ['slots'] throws 'cannot get property ... without inject'.
  const INJECTED = new Set(['slots']);
  const NON_SERVICE_PROPS = new Set(['get', 'slots', 'then', 'fiber', 'reflect', 'events', 'logger']);
  const ctx = new Proxy(rawCtx, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !INJECTED.has(prop) && !NON_SERVICE_PROPS.has(prop)) {
        throw new Error('cannot get property "' + prop + '" without inject');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  window.__doCompanionClickTest = async () => {
    const box = document.getElementById('m-settings');
    const clickByText = (txt) => {
      const b = Array.from(box.querySelectorAll('button')).find(el => (el.innerText || el.textContent || '').includes(txt));
      if (!b) return false;
      b.click();
      return true;
    };
    const tabClicked = clickByText('设置与诊断');
    await new Promise(r => setTimeout(r, 500));
    const jumpClicked = clickByText('一键打开 DSH 内网穿透控制台设置');
    return { tabClicked, jumpClicked, navTarget: window.__lastNavTarget || null };
  };
  window.__ctxProxyChecks = {
    directLocaleThrows: (() => { try { void ctx.locale; return false; } catch (e) { return /without inject/.test(String(e.message)); } })(),
    getLocaleWorks: ctx.get('locale') === localeService,
  };
  window.__slotCount = slotRegs.length;
  const loadedPlugin = __registry.get('cft-studio-dsh').def.factory(spec => {
    if (spec === 'react') return React;
    return __registry.get(spec) ? __instantiate(spec) : undefined;
  });
  window.__pluginShape = { hasApply: typeof loadedPlugin.apply === 'function', inject: loadedPlugin.inject };

  const results = {};
  try {
    const cleanup = loadedPlugin.apply(ctx);
    window.__cleanup = cleanup;
    const tests = [
      { name: 'main', mountId: 'm-main', props: {} },
      { name: 'settings.section', mountId: 'm-settings', props: { close: () => {} } },
      { name: 'plugins.bundle.config', mountId: 'm-bundle', props: { view: 'page' } },
    ];
    for (const t of tests) {
      const r = slotRegs.find(x => x.meta.name === t.name);
      if (!r) { results[t.name] = 'NOT REGISTERED'; continue; }
      const container = document.getElementById(t.mountId);
      const root = createRoot(container);
      root.render(React.createElement(ErrorCatcher, { tag: t.name }, React.createElement(r.comp, t.props)));
      results[t.name] = 'render-called';
    }
    window.__renderResults = results;
  } catch (e) {
    window.__errors.push({ kind: 'apply-threw', message: e.message, stack: e.stack });
  }
})();
</script></body></html>`

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1')
  if (req.method === 'POST' && u.pathname === '/__cf-tunnel-studio/action') {
    let raw = ''
    for await (const c of req) raw += c
    const body = JSON.parse(raw || '{}')
    const out = await dispatch(body.action, body.params || {}, { isOwner: true, allowDnsOverwrite: true, allowDestructive: true, source: 'ui' })
    res.writeHead(out.ok ? 200 : 400, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(out))
    return
  }
  const files = {
    '/react-runtime.js': path.join(vendorDir, 'client.rolldown-runtime.js'),
    '/react.js': path.join(vendorDir, 'client.react.js'),
    '/react-dom.js': path.join(vendorDir, 'client.react-dom.js'),
    '/react-dom-client.js': path.join(vendorDir, 'client.react-dom-client.js'),
    '/plugin-client.js': path.join(root, 'packages/dsh-plugin/client.js'),
  }
  if (files[u.pathname]) {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
    res.end(fs.readFileSync(files[u.pathname]))
    return
  }
  if (u.pathname === '/harness.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(harnessHtml)
    return
  }
  res.writeHead(404)
  res.end()
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${server.address().port}/harness.html`

const edge = spawn('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-sandbox',
  `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), 'cfts-rp-edge-'))}`,
  '--remote-debugging-port=0', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })

let wsUrl = ''
edge.stderr.on('data', d => { const m = /DevTools listening on (ws:\/\/\S+)/.exec(String(d)); if (m) wsUrl = m[1] })
for (let i = 0; i < 60 && !wsUrl; i++) await new Promise(r => setTimeout(r, 150))
const debugPort = /:(\d+)\//.exec(wsUrl)[1]
const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
const ws = new WebSocket(list.find(t => t.type === 'page').webSocketDebuggerUrl)
await new Promise(r => ws.addEventListener('open', r, { once: true }))
let seq = 0; const pending = new Map()
ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } })
const send = (method, params = {}) => new Promise(r => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })) })
await send('Runtime.enable')
await send('Page.enable')
await send('Page.navigate', { url })
await new Promise(r => setTimeout(r, 6000))
const navTest = await send('Runtime.evaluate', { expression: `window.__doCompanionClickTest()`, awaitPromise: true, returnByValue: true })

const out = await send('Runtime.evaluate', {
  expression: `JSON.stringify({ reactVersion: window.__ReactVersion, ctxProxyChecks: window.__ctxProxyChecks, companionNavClickTest: ${JSON.stringify(navTest.result?.result?.value || null)}, pluginShape: window.__pluginShape, renderResults: window.__renderResults, errors: window.__errors, consoleErrors: window.__consoleErrors.slice(0, 20), textLens: ['m-main','m-settings','m-bundle'].map(id => document.getElementById(id).innerText.length), sampleText: document.getElementById('m-settings').innerText.slice(0, 200) })`,
  returnByValue: true,
})
console.log(JSON.stringify(JSON.parse(out.result?.result?.value || '{}'), null, 2))

ws.close()
edge.kill('SIGKILL')
try { server.closeAllConnections?.() } catch {}
await new Promise(r => server.close(r))
await engine.dispose({ keepTunnels: false })
fs.rmSync(dataDir, { recursive: true, force: true })
process.exit(0)
