/* CF Tunnel Studio shared view kit (plain browser script; scoped under var in DSH factory). */
var StudioViewKit = (function () {
  const LIGHT_VARS = [
    '--cfts-bg: #f5f7fb',
    '--cfts-card: #ffffff',
    '--cfts-card2: #f8fafc',
    '--cfts-border: #e2e8f0',
    '--cfts-border-strong: #cbd5e1',
    '--cfts-text: #0f172a',
    '--cfts-muted: #64748b',
    '--cfts-accent: #e86f10',
    '--cfts-accent-text: #ffffff',
    '--cfts-accent-soft: rgba(232, 111, 16, 0.10)',
    '--cfts-blue: #2563eb',
    '--cfts-blue-soft: rgba(37, 99, 235, 0.10)',
    '--cfts-ok: #15803d',
    '--cfts-ok-soft: rgba(21, 128, 61, 0.11)',
    '--cfts-warn: #b45309',
    '--cfts-warn-soft: rgba(180, 83, 9, 0.12)',
    '--cfts-err: #dc2626',
    '--cfts-err-soft: rgba(220, 38, 38, 0.10)',
    '--cfts-input: #ffffff',
    '--cfts-shadow: 0 1px 3px rgba(15, 23, 42, 0.05)',
    '--cfts-code-bg: #f1f5f9',
  ].join('; ')

  const DARK_VARS = [
    '--cfts-bg: #0f172a',
    '--cfts-card: #1e293b',
    '--cfts-card2: #162033',
    '--cfts-border: #334155',
    '--cfts-border-strong: #475569',
    '--cfts-text: #f1f5f9',
    '--cfts-muted: #94a3b8',
    '--cfts-accent: #f6821f',
    '--cfts-accent-text: #ffffff',
    '--cfts-accent-soft: rgba(246, 130, 31, 0.16)',
    '--cfts-blue: #60a5fa',
    '--cfts-blue-soft: rgba(96, 165, 250, 0.14)',
    '--cfts-ok: #4ade80',
    '--cfts-ok-soft: rgba(74, 222, 128, 0.13)',
    '--cfts-warn: #fbbf24',
    '--cfts-warn-soft: rgba(251, 191, 36, 0.14)',
    '--cfts-err: #f87171',
    '--cfts-err-soft: rgba(248, 113, 113, 0.14)',
    '--cfts-input: #0f172a',
    '--cfts-shadow: 0 1px 4px rgba(0, 0, 0, 0.22)',
    '--cfts-code-bg: #0f172a',
  ].join('; ')

  const CSS = `
.cfts-root {
  ${LIGHT_VARS};
  color: var(--cfts-text);
  font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
  font-size: 14px;
  line-height: 1.5;
  box-sizing: border-box;
  padding: 20px 24px 40px;
  background: var(--cfts-bg);
  min-height: 100%;
  width: 100%;
  max-width: 100%;
}
.cfts-root *, .cfts-root *::before, .cfts-root *::after { box-sizing: border-box; }
.cfts-root.cfts-dsh {
  --cfts-bg: transparent;
  --cfts-card: var(--dsw-alias-bg-layer-1);
  --cfts-card2: var(--dsw-alias-bg-layer-2);
  --cfts-border: var(--dsw-alias-border-l1);
  --cfts-border-strong: var(--dsw-alias-border-l2);
  --cfts-text: var(--dsw-alias-label-primary);
  --cfts-muted: var(--dsw-alias-label-secondary);
  --cfts-accent: var(--dsw-alias-brand-primary);
  --cfts-accent-text: var(--dsw-alias-label-primary-foreground, #ffffff);
  --cfts-accent-soft: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  --cfts-blue: var(--dsw-alias-link, #4176e6);
  --cfts-blue-soft: color-mix(in srgb, var(--cfts-blue) 10%, transparent);
  --cfts-ok: var(--dsw-alias-state-success-primary);
  --cfts-ok-soft: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent);
  --cfts-warn: var(--dsw-alias-state-warn-primary);
  --cfts-warn-soft: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 13%, transparent);
  --cfts-err: var(--dsw-alias-state-error-primary);
  --cfts-err-soft: color-mix(in srgb, var(--dsw-alias-state-error-primary) 11%, transparent);
  --cfts-input: var(--dsw-alias-bg-base);
  --cfts-code-bg: var(--dsw-alias-bg-base);
  --cfts-shadow: none;
  min-height: 100%;
}
.cfts-root.cfts-dsh.cfts-embedded { padding: 4px 0 20px; min-height: 0; }
.cfts-root.cfts-dsh.cfts-embedded .cfts-head { margin-bottom: 10px; }
.cfts-root.cfts-theme-light { ${LIGHT_VARS}; }
.cfts-root.cfts-theme-dark { ${DARK_VARS}; }
@media (prefers-color-scheme: dark) {
  .cfts-root:not(.cfts-dsh).cfts-theme-auto { ${DARK_VARS}; }
}

.cfts-root a { color: var(--cfts-blue); text-decoration: none; }
.cfts-root a:hover, .cfts-root a.cfts-domain-link { text-decoration: underline; text-underline-offset: 3px; }
.cfts-root button { font-family: inherit; }
.cfts-root input, .cfts-root select, .cfts-root textarea {
  font-family: inherit; font-size: 13.5px; color: var(--cfts-text);
  background: var(--cfts-input); border: 1px solid var(--cfts-border-strong);
  border-radius: 8px; padding: 8px 10px; outline: none; width: 100%;
}
.cfts-root input:focus, .cfts-root select:focus, .cfts-root textarea:focus {
  border-color: var(--cfts-accent);
  box-shadow: 0 0 0 3px var(--cfts-accent-soft);
}
.cfts-root input[type="checkbox"], .cfts-root input[type="radio"] { width: auto; margin: 0; accent-color: var(--cfts-accent); }
.cfts-root textarea { min-height: 88px; resize: vertical; font-family: Consolas, "Cascadia Code", monospace; font-size: 12.5px; }

.cfts-wrap { max-width: 1180px; margin: 0 auto; container-type: inline-size; }
.cfts-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 18px; }
.cfts-brand { display: flex; align-items: center; gap: 12px; min-width: 0; }
.cfts-title { font-size: 22px; font-weight: 700; margin: 0; letter-spacing: -0.2px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.cfts-sub { color: var(--cfts-muted); font-size: 13px; margin-top: 3px; }
.cfts-head-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.cfts-card {
  background: var(--cfts-card); border: 1px solid var(--cfts-border);
  border-radius: 12px; padding: 16px 18px; box-shadow: var(--cfts-shadow);
  margin-bottom: 14px; min-width: 0;
}
.cfts-card-accent { border-left: 4px solid var(--cfts-accent); }
.cfts-card-title { font-size: 15px; font-weight: 650; margin: 0 0 4px; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.cfts-card-desc { color: var(--cfts-muted); font-size: 12.5px; margin: 0 0 12px; }

.cfts-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px; }
.cfts-stat { background: var(--cfts-card); border: 1px solid var(--cfts-border); border-radius: 11px; padding: 12px 14px; min-width: 0; }
.cfts-stat-label { font-size: 12px; color: var(--cfts-muted); display: flex; align-items: center; gap: 6px; }
.cfts-stat-val { font-size: 17px; font-weight: 650; margin-top: 5px; word-break: break-word; }

.cfts-tabs { display: flex; gap: 6px; flex-wrap: wrap; border-bottom: 1px solid var(--cfts-border); margin-bottom: 16px; padding-bottom: 0; }
.cfts-tab {
  border: 1px solid transparent; border-bottom: none; background: transparent; color: var(--cfts-muted);
  padding: 9px 14px; border-radius: 9px 9px 0 0; cursor: pointer; font-size: 13.5px; font-weight: 550;
  display: inline-flex; align-items: center; gap: 7px;
}
.cfts-tab:hover { color: var(--cfts-text); background: var(--cfts-card2); }
.cfts-tab-on {
  color: var(--cfts-accent); background: var(--cfts-card);
  border-color: var(--cfts-border); position: relative;
}
.cfts-tab-on::after { content: ""; position: absolute; left: 0; right: 0; bottom: -1px; height: 2px; background: var(--cfts-card); }

.cfts-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  padding: 7px 12px; border-radius: 8px; font-size: 13px; font-weight: 550;
  border: 1px solid var(--cfts-border-strong); background: var(--cfts-card); color: var(--cfts-text);
  cursor: pointer; transition: background .12s ease, border-color .12s ease; white-space: nowrap;
}
.cfts-btn:hover:not(:disabled) { background: var(--cfts-card2); border-color: var(--cfts-accent); }
.cfts-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.cfts-btn-primary { background: var(--cfts-accent); border-color: var(--cfts-accent); color: var(--cfts-accent-text); }
.cfts-btn-primary:hover:not(:disabled) { background: var(--cfts-accent); opacity: 0.92; color: var(--cfts-accent-text); }
.cfts-btn-outline { color: var(--cfts-accent); border-color: var(--cfts-accent); background: transparent; }
.cfts-btn-outline:hover:not(:disabled) { background: var(--cfts-accent-soft); }
.cfts-btn-danger { color: var(--cfts-err); border-color: var(--cfts-border-strong); }
.cfts-btn-danger:hover:not(:disabled) { background: var(--cfts-err-soft); border-color: var(--cfts-err); }
.cfts-btn-sm { padding: 4px 9px; font-size: 12px; border-radius: 7px; }
.cfts-btn-lg { padding: 10px 18px; font-size: 14px; }
.cfts-link-btn { background: none; border: none; color: var(--cfts-blue); cursor: pointer; padding: 2px 4px; font-size: 12.5px; }

.cfts-badge {
  display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; font-weight: 550;
  padding: 2px 8px; border-radius: 999px; background: var(--cfts-card2); color: var(--cfts-muted);
  border: 1px solid var(--cfts-border); white-space: nowrap;
}
.cfts-badge-ok { background: var(--cfts-ok-soft); color: var(--cfts-ok); border-color: transparent; }
.cfts-badge-warn { background: var(--cfts-warn-soft); color: var(--cfts-warn); border-color: transparent; }
.cfts-badge-err { background: var(--cfts-err-soft); color: var(--cfts-err); border-color: transparent; }
.cfts-badge-blue { background: var(--cfts-blue-soft); color: var(--cfts-blue); border-color: transparent; }
.cfts-badge-accent { background: var(--cfts-accent-soft); color: var(--cfts-accent); border-color: transparent; }
.cfts-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; background: currentColor; }

.cfts-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.cfts-between { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.cfts-grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.cfts-grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.cfts-grid-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
.cfts-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.cfts-label { font-size: 12.5px; font-weight: 550; color: var(--cfts-text); }
.cfts-hint { font-size: 11.5px; color: var(--cfts-muted); line-height: 1.45; }
.cfts-check { display: inline-flex; align-items: flex-start; gap: 7px; font-size: 12.5px; cursor: pointer; line-height: 1.45; }

.cfts-map-item {
  border: 1px solid var(--cfts-border); border-radius: 10px; padding: 12px 14px; margin-bottom: 9px;
  background: var(--cfts-card); min-width: 0;
}
.cfts-map-item-off { opacity: 0.72; }
.cfts-domain { font-weight: 650; font-size: 14.5px; word-break: break-all; }
.cfts-mono { font-family: Consolas, "Cascadia Code", monospace; font-size: 12.5px; word-break: break-all; }
.cfts-code {
  background: var(--cfts-code-bg); border: 1px solid var(--cfts-border); border-radius: 8px;
  padding: 10px 12px; font-family: Consolas, "Cascadia Code", monospace; font-size: 12px;
  white-space: pre-wrap; word-break: break-all; max-height: 360px; overflow: auto; color: var(--cfts-text);
}
.cfts-muted { color: var(--cfts-muted); }
.cfts-small { font-size: 12px; }
.cfts-mt8 { margin-top: 8px; } .cfts-mt12 { margin-top: 12px; } .cfts-mt16 { margin-top: 16px; }
.cfts-mb8 { margin-bottom: 8px; } .cfts-mb12 { margin-bottom: 12px; }

.cfts-alert { border-radius: 10px; padding: 11px 14px; margin-bottom: 12px; border: 1px solid var(--cfts-border); font-size: 13px; }
.cfts-alert-info { background: var(--cfts-blue-soft); border-color: transparent; }
.cfts-alert-warn { background: var(--cfts-warn-soft); border-color: transparent; }
.cfts-alert-err { background: var(--cfts-err-soft); border-color: transparent; }
.cfts-alert-ok { background: var(--cfts-ok-soft); border-color: transparent; }

.cfts-progress { height: 6px; background: var(--cfts-card2); border-radius: 999px; overflow: hidden; margin-top: 8px; width: 100%; }
.cfts-progress-bar { height: 100%; background: var(--cfts-accent); border-radius: 999px; transition: width .3s ease; }
.cfts-progress-indet { width: 36%; animation: cfts-slide 1.2s ease-in-out infinite; }
@keyframes cfts-slide { 0% { transform: translateX(-110%); } 100% { transform: translateX(310%); } }

.cfts-pill-port {
  display: inline-flex; align-items: center; gap: 6px; padding: 5px 9px; border-radius: 8px;
  background: var(--cfts-card2); border: 1px solid var(--cfts-border); cursor: pointer; font-size: 12px;
}
.cfts-pill-port:hover { border-color: var(--cfts-accent); }
.cfts-divider { height: 1px; background: var(--cfts-border); margin: 12px 0; }
.cfts-empty { text-align: center; color: var(--cfts-muted); padding: 32px 16px; border: 1px dashed var(--cfts-border-strong); border-radius: 12px; }

@media (max-width: 900px) {
  .cfts-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .cfts-grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .cfts-grid-3 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 560px) {
  .cfts-root { padding: 12px 12px 28px; }
  .cfts-grid-2, .cfts-grid-3 { grid-template-columns: minmax(0, 1fr); }
  .cfts-title { font-size: 19px; }
  .cfts-card { padding: 13px 13px; }
  .cfts-btn { white-space: normal; }
}
@container (max-width: 780px) {
  .cfts-stats, .cfts-grid-4, .cfts-grid-3 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container (max-width: 460px) {
  .cfts-grid-2, .cfts-grid-3, .cfts-grid-4, .cfts-stats { grid-template-columns: minmax(0, 1fr); }
}
`

  const SCHEMES = [
    { value: 'http', label: 'HTTP', defaultPort: 80 },
    { value: 'https', label: 'HTTPS', defaultPort: 443 },
    { value: 'tcp', label: 'TCP', defaultPort: 0 },
    { value: 'ssh', label: 'SSH', defaultPort: 22 },
    { value: 'rdp', label: 'RDP', defaultPort: 3389 },
    { value: 'smb', label: 'SMB', defaultPort: 445 },
  ]

  function iconPaths(name) {
    switch (name) {
      case 'link': return [['path', { d: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71' }], ['path', { d: 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71' }]]
      case 'server': return [['rect', { x: 3, y: 4, width: 18, height: 7, rx: 2 }], ['rect', { x: 3, y: 13, width: 18, height: 7, rx: 2 }], ['path', { d: 'M7 7.5h.01M7 16.5h.01' }]]
      case 'bolt': return [['polygon', { points: '13 2 3 14 12 14 11 22 21 10 12 10 13 2' }]]
      case 'key': return [['circle', { cx: 7.5, cy: 15.5, r: 4.5 }], ['path', { d: 'M10.7 12.3 21 2m-4 4 3 3m-6 0 2 2' }]]
      case 'gear': return [['circle', { cx: 12, cy: 12, r: 3 }], ['path', { d: 'M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.64 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9v.09a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51.91Z' }]]
      case 'refresh': return [['path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }], ['polyline', { points: '21 3 21 9 15 9' }]]
      case 'copy': return [['rect', { x: 9, y: 9, width: 12, height: 12, rx: 2 }], ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }]]
      case 'plus': return [['path', { d: 'M12 5v14M5 12h14' }]]
      case 'trash': return [['polyline', { points: '3 6 5 6 21 6' }], ['path', { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }]]
      case 'play': return [['polygon', { points: '6 3 20 12 6 21 6 3' }]]
      case 'stop': return [['rect', { x: 5, y: 5, width: 14, height: 14, rx: 2 }]]
      case 'restart': return [['path', { d: 'M3 12a9 9 0 1 0 2.64-6.36L3 8' }], ['polyline', { points: '3 3 3 8 8 8' }]]
      case 'external': return [['path', { d: 'M14 3h7v7' }], ['path', { d: 'M10 14 21 3' }], ['path', { d: 'M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5' }]]
      case 'check': return [['polyline', { points: '20 6 9 17 4 12' }]]
      case 'alert': return [['path', { d: 'M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z' }], ['path', { d: 'M12 9v4M12 17h.01' }]]
      case 'arrowRight': return [['path', { d: 'M5 12h14M13 6l6 6-6 6' }]]
      case 'cloud': return [['path', { d: 'M17.5 19H7a5 5 0 1 1 1.7-9.7A6 6 0 0 1 20 11.5 3.8 3.8 0 0 1 17.5 19Z' }]]
      case 'terminal': return [['polyline', { points: '4 17 10 11 4 5' }], ['path', { d: 'M12 19h8' }]]
      case 'back': return [['path', { d: 'M19 12H5M11 18l-6-6 6-6' }]]
      case 'search': return [['circle', { cx: 11, cy: 11, r: 7 }], ['path', { d: 'm20 20-3.5-3.5' }]]
      default: return [['circle', { cx: 12, cy: 12, r: 9 }]]
    }
  }

  function icon(h, name, size = 16) {
    return h('svg', {
      viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
      'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true,
      style: { flexShrink: 0 },
    }, iconPaths(name).map((entry, idx) => h(entry[0], { key: idx, ...entry[1] })))
  }

  function logo(h, size = 34) {
    return h('svg', { viewBox: '0 0 40 40', width: size, height: size, 'aria-hidden': true, style: { flexShrink: 0 } },
      h('defs', null, h('linearGradient', { id: 'cfts-logo-g', x1: '0', y1: '0', x2: '1', y2: '1' },
        h('stop', { offset: '0%', 'stop-color': '#ff9a3c' }), h('stop', { offset: '100%', 'stop-color': '#f26a0c' }))),
      h('path', { d: 'M28.5 31H11a7 7 0 1 1 2.1-13.7A8.5 8.5 0 0 1 29.6 15a5.5 5.5 0 0 1-1.1 16Z', fill: 'url(#cfts-logo-g)' }),
      h('path', { d: 'M16 25a5 5 0 0 1 8 0', stroke: '#fff', 'stroke-width': 2.4, fill: 'none', 'stroke-linecap': 'round' }),
      h('circle', { cx: 20, cy: 26.2, r: 1.6, fill: '#fff' }),
    )
  }

  function btn(h, opts = {}, children = []) {
    const cls = ['cfts-btn']
    if (opts.kind === 'primary') cls.push('cfts-btn-primary')
    else if (opts.kind === 'outline') cls.push('cfts-btn-outline')
    else if (opts.kind === 'danger') cls.push('cfts-btn-danger')
    if (opts.size === 'sm') cls.push('cfts-btn-sm')
    if (opts.size === 'lg') cls.push('cfts-btn-lg')
    if (opts.className) cls.push(opts.className)
    return h('button', {
      key: opts.key,
      type: opts.submit ? 'submit' : 'button',
      className: cls.join(' '),
      disabled: Boolean(opts.disabled),
      title: opts.title || '',
      onClick: opts.onClick || undefined,
    }, children)
  }

  function badge(h, kind, content) {
    const cls = ['cfts-badge']
    if (kind && kind !== 'default') cls.push(`cfts-badge-${kind}`)
    return h('span', { className: cls.join(' ') }, content)
  }

  function dotBadge(h, colorKind, text) {
    return badge(h, colorKind, [h('span', { key: 'd', className: 'cfts-dot' }), h('span', { key: 't' }, text)])
  }

  function field(h, label, control, hint, key) {
    return h('div', { key, className: 'cfts-field' },
      label ? h('label', { className: 'cfts-label' }, label) : null,
      control,
      hint ? h('div', { className: 'cfts-hint' }, hint) : null,
    )
  }

  function textInput(h, { value, onInput, placeholder = '', type = 'text', disabled = false, mono = false, onKeyDown }) {
    const props = {
      type,
      value: value === undefined || value === null ? '' : value,
      placeholder,
      disabled,
      onKeyDown: onKeyDown || undefined,
      className: mono ? 'cfts-mono' : '',
      autoComplete: 'off',
      spellCheck: false,
    }
    if (onInput) {
      if (h.__mini) props.onInput = onInput
      else props.onChange = onInput
    }
    return h('input', props)
  }

  function textareaInput(h, { value, onInput, placeholder = '', spellCheck = false }) {
    const props = { value: value || '', placeholder, spellCheck }
    if (onInput) {
      if (h.__mini) props.onInput = onInput
      else props.onChange = onInput
    }
    return h('textarea', props)
  }

  function selectInput(h, { value, onChange, options, disabled = false }) {
    return h('select', {
      value: String(value),
      disabled,
      onChange: e => onChange(e.target.value),
    }, options.map(o => h('option', { key: o.value, value: o.value }, o.label)))
  }

  function checkbox(h, { checked, onChange, label }) {
    return h('label', { className: 'cfts-check' },
      h('input', { type: 'checkbox', checked: Boolean(checked), onChange: e => onChange(Boolean(e.target.checked)) }),
      h('span', null, label),
    )
  }

  function progress(h, percent, indeterminate = false) {
    return h('div', { className: 'cfts-progress', role: 'progressbar', 'aria-valuenow': indeterminate ? undefined : Math.round(percent || 0) },
      h('div', {
        className: `cfts-progress-bar${indeterminate ? ' cfts-progress-indet' : ''}`,
        style: indeterminate ? undefined : { width: `${Math.max(0, Math.min(100, percent || 0))}%` },
      }),
    )
  }

  function statusBadge(h, state, L) {
    const map = {
      running: ['ok', L('运行正常', 'Running')],
      starting: ['warn', L('连接中…', 'Starting…')],
      degraded: ['warn', L('未建立连接', 'Degraded')],
      stopped: ['default', L('已停止', 'Stopped')],
      error: ['err', L('异常退出', 'Error')],
      unknown: ['warn', L('状态待确认', 'Unverified')],
    }
    const item = map[state] || ['default', String(state || L('未知', 'Unknown'))]
    return dotBadge(h, item[0], item[1])
  }

  function fmtUptime(sec, L) {
    const n = Number(sec || 0)
    if (n <= 0) return '-'
    const d = Math.floor(n / 86400)
    const hh = Math.floor((n % 86400) / 3600)
    const mm = Math.floor((n % 3600) / 60)
    const ss = n % 60
    if (d > 0) return `${d}d ${hh}h`
    if (hh > 0) return `${hh}h ${mm}m`
    if (mm > 0) return `${mm}m ${ss}s`
    return `${ss}s`
  }

  function schemeLabel(value) {
    return (SCHEMES.find(s => s.value === value) || { label: String(value || 'http').toUpperCase() }).label
  }

  function errText(e) {
    return String(e && e.message ? e.message : e || '未知错误')
  }

  return { CSS, SCHEMES, icon, logo, btn, badge, dotBadge, field, textInput, textareaInput, selectInput, checkbox, progress, statusBadge, fmtUptime, schemeLabel, errText }
})()
