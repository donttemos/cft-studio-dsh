// Expects in enclosing factory scope: React, R ({ h, useState, ... }), PACKAGE_ID, view-kit, shared-view.
function apiCall(ctx) {
  return async function callApi(action, params) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 95000)
    try {
      const response = await fetch('/__cf-tunnel-studio/action', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, params: params || {} }),
        signal: controller.signal,
      })
      let payload = null
      try { payload = await response.json() } catch {}
      if (response.status === 401 || response.status === 403) {
        throw new Error((payload && payload.error) || '需要以 DSH owner 身份登录后才能操作穿透管理（401/403）')
      }
      if (!payload) throw new Error(`管理接口响应异常（HTTP ${response.status}）`)
      if (!response.ok || payload.ok === false) throw new Error(payload.error || `操作失败（HTTP ${response.status}）`)
      return payload.result
    } finally {
      clearTimeout(timer)
    }
  }
}

function copyText(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(String(text))
  }
  const ta = document.createElement('textarea')
  ta.value = String(text)
  ta.style.position = 'fixed'
  ta.style.left = '-9999px'
  document.body.appendChild(ta)
  ta.select()
  document.execCommand('copy')
  document.body.removeChild(ta)
  return Promise.resolve()
}

// Cordis Context 代理规定：未在 inject 中声明的服务直接用 ctx.xxx 访问会抛
// "cannot get property ... without inject"。统一用 ctx.get(name) 读取（不要求 inject，未提供时返回 undefined）。
function safeService(ctx, name) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const viaGet = ctx.get(name)
      if (viaGet !== undefined && viaGet !== null) return viaGet
    }
  } catch {}
  if (name === 'slots') {
    try { return ctx.slots || null } catch {}
  }
  return null
}

function detectLang(ctx) {
  try {
    const loc = safeService(ctx, 'locale')
    const snap = (loc && (loc.getSnapshot?.() || loc.getLocale?.())) || {}
    const active = String(snap.active || snap.id || snap.locale || '').toLowerCase()
    if (active.startsWith('zh') || active.includes('zh-')) return 'zh'
    if (active.startsWith('en')) return 'en'
  } catch {}
  if (typeof navigator !== 'undefined') {
    return /^zh/i.test(navigator.language || '') ? 'zh' : 'en'
  }
  return 'zh'
}

function navLabel(ctx) {
  return detectLang(ctx) === 'zh' ? 'CF 穿透' : 'CF Tunnel'
}

function settingsLabel(ctx) {
  return detectLang(ctx) === 'zh' ? 'CF Tunnel Studio（端口穿透）' : 'CF Tunnel Studio'
}

function SidebarIcon(props) {
  const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 20
  return h('svg', {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true,
  },
  h('path', { d: 'M17.5 18H7a4.5 4.5 0 1 1 1.4-8.8A5.5 5.5 0 0 1 19 10.5 3.8 3.8 0 0 1 17.5 18Z' }),
  h('path', { d: 'M8.2 13.5h7.6m-2.2-2.2 2.2 2.2-2.2 2.2' }))
}

function SettingsIcon(props) {
  return SidebarIcon(props)
}

function buildSharedProps(ctx, api, props) {
  return {
    rt: R,
    api,
    surface: 'dsh',
    locale: safeService(ctx, 'locale'),
    initialLang: detectLang(ctx),
    initialTab: 'mappings',
    openExternal: (url) => { try { window.open(url, '_blank', 'noopener,noreferrer') } catch {} },
    copyText,
    downloadText: (filename, text, mime) => {
      try {
        const blob = new Blob([text], { type: mime || 'application/octet-stream;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = filename
        document.body.appendChild(a)
        a.click()
        setTimeout(() => { URL.revokeObjectURL(url); a.remove() }, 500)
      } catch {}
    },
    backToConversation: props && props.backToConversation,
    openCompanionSettings: (sectionId) => {
      const nav = safeService(ctx, 'settingsNavigation')
      if (nav && typeof nav.open === 'function') {
        try { nav.open({ section: String(sectionId || 'tunnel-console') }); return true } catch {}
      }
      try { window.open('https://github.com/donttemos/dsh-tunnel-console', '_blank', 'noopener,noreferrer') } catch {}
      return false
    },
  }
}

// 工厂作用域只创建一次的本地错误边界：即使未来某次渲染发生意外异常，也在卡片内显示可重试提示，
// 绝不让异常冒泡到 DSH 槽位错误边界触发 reportEntryError(abdicate: true)（否则条目会被永久隐藏直到重启）。
// 非 React 的轻量测试渲染器（无 React.Component）下退化为透传包装函数。
const SlotErrorBoundary = React && typeof React.Component === 'function'
  ? class SlotErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null, retry: 0 }
        this.reset = this.reset.bind(this)
      }
      static getDerivedStateFromError(error) {
        return { error }
      }
      reset() {
        this.setState(s => ({ error: null, retry: s.retry + 1 }))
      }
      render() {
        if (!this.state.error) {
          return h(React.Fragment || 'div', React.Fragment ? { key: this.state.retry } : null, this.props.children)
        }
        const zh = /^zh/i.test(typeof navigator !== 'undefined' ? (navigator.language || '') : 'zh')
        const msg = String(this.state.error?.message || this.state.error || '')
        return h('div', {
          role: 'alert',
          style: {
            margin: '16px', padding: '14px 16px', borderRadius: '10px',
            border: '1px solid var(--dsw-alias-border-l2, #3a3f4b)',
            background: 'var(--dsw-alias-bg-layer-1, #1a1d24)',
            color: 'var(--dsw-alias-label-primary, #f9fafb)',
            fontSize: '13px', lineHeight: '1.6',
          },
        },
        h('div', { style: { fontWeight: 600, marginBottom: '6px' } }, zh ? 'CF Tunnel Studio 面板渲染遇到问题' : 'CF Tunnel Studio panel hit a render issue'),
        h('div', { style: { color: 'var(--dsw-alias-label-secondary, #a0a4ae)', wordBreak: 'break-word', marginBottom: '10px' } }, msg),
        h('button', {
          type: 'button',
          onClick: this.reset,
          style: {
            padding: '6px 14px', borderRadius: '6px', cursor: 'pointer', fontSize: '13px',
            border: '1px solid var(--dsw-alias-border-l2, #3a3f4b)',
            background: 'var(--dsw-alias-brand-primary, #f9fafb)',
            color: 'var(--dsw-alias-label-primary-foreground, #0f1115)',
          },
        }, zh ? '重试' : 'Retry'))
      }
    }
  : function SlotErrorBoundaryPassthrough(props) {
      const kids = props.children
      return Array.isArray(kids) && kids.length === 1 ? kids[0] : kids
    }

function applyClient(ctx) {
  const api = apiCall(ctx)
  const sharedProps = props => buildSharedProps(ctx, api, props)
  const slots = safeService(ctx, 'slots')

  function MainPage(props) {
    const layout = safeService(ctx, 'layout')
    const back = layout && typeof layout.selectPanel === 'function' ? () => layout.selectPanel(null) : undefined
    return h(SlotErrorBoundary, null,
      h(StudioSharedView.StudioApp, { ...sharedProps(props), backToConversation: back }))
  }

  function SettingsPage(props) {
    return h(SlotErrorBoundary, null,
      h(StudioSharedView.StudioApp, { ...sharedProps(props), embedded: true }))
  }

  function BundleConfigSlot(props) {
    if (props && props.view === 'summary') {
      return h('div', { className: 'cfts-summary-hint', style: { color: 'var(--dsw-alias-label-secondary)', fontSize: '13px' } },
        detectLang(ctx) === 'zh'
          ? '把本机或局域网端口映射到指定公网域名（Cloudflare Tunnel）：在此管理隧道、DNS CNAME 同步与端口映射，也可点击左侧「CF 穿透」直接进入。'
          : 'Map local or LAN ports to public domains via Cloudflare Tunnel. Manage tunnels, DNS and ingress here or from the CF Tunnel sidebar panel.')
    }
    return h(SlotErrorBoundary, null,
      h(StudioSharedView.StudioApp, { ...sharedProps(null), embedded: true }))
  }

  const cleanups = []
  const trySlot = (label, fn) => {
    try { const d = fn(); if (typeof d === 'function') cleanups.push(d) }
    catch (error) {
      try { console.warn('[cft-studio-dsh] slot skipped:', label, error?.message || error) } catch {}
    }
  }

  trySlot('main', () => slots.inject('main', () => slots.register({
    name: 'main',
    key: 'cf-tunnel-studio',
  }, MainPage)))

  trySlot('sidebar.panellist', () => slots.inject('sidebar.panellist', () => slots.register({
    name: 'sidebar.panellist',
    id: 'cf-tunnel-studio',
    order: 25,
    label: () => navLabel(ctx),
  }, SidebarIcon)))

  trySlot('settings.section', () => slots.inject('settings.section', () => slots.register({
    name: 'settings.section',
    id: 'cf-tunnel-studio',
    order: 55,
    label: () => settingsLabel(ctx),
  }, SettingsPage)))

  trySlot('settings.section.icon', () => slots.inject('settings.section.icon', () => slots.register({
    name: 'settings.section.icon',
    id: 'cf-tunnel-studio',
    order: 55,
    label: () => settingsLabel(ctx),
  }, SettingsIcon)))

  trySlot('plugins.bundle.config', () => slots.inject('plugins.bundle.config', () => slots.register({
    name: 'plugins.bundle.config',
    key: PACKAGE_ID,
  }, BundleConfigSlot)))

  return () => {
    for (const fn of cleanups.splice(0)) {
      try { fn() } catch {}
    }
  }
}
