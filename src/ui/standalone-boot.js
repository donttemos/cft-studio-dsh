/* global StudioMiniDOM, StudioSharedView */
(function () {
  const rootEl = document.getElementById('root')

  async function api(action, params) {
    const response = await fetch('/api/action', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-CF-Tunnel-Request': '1',
      },
      body: JSON.stringify({ action, params: params || {} }),
    })
    let payload = null
    try { payload = await response.json() } catch {}
    if (response.status === 401 || response.status === 403) {
      const err = new Error((payload && payload.error) || '登录状态已失效，请刷新页面重新验证密钥')
      err.code = response.status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN'
      throw err
    }
    if (!payload) throw new Error(`服务响应异常（HTTP ${response.status}）`)
    if (payload.ok === false || !response.ok) throw new Error(payload.error || `操作失败（HTTP ${response.status}）`)
    return payload.result
  }

  function downloadText(filename, text, mime) {
    const blob = new Blob([text], { type: mime || 'application/octet-stream;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    setTimeout(() => {
      URL.revokeObjectURL(url)
      a.remove()
    }, 500)
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(String(text))
      return true
    }
    const ta = document.createElement('textarea')
    ta.value = String(text)
    ta.style.position = 'fixed'
    ta.style.left = '-9999px'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  }

  const rt = StudioMiniDOM.createRuntime()
  window.__studioRuntime = rt
  rt.render(StudioSharedView.StudioApp, {
    rt,
    api,
    surface: 'standalone',
    initialTab: 'mappings',
    openExternal: (url) => {
      const w = window.open(url, '_blank', 'noopener,noreferrer')
      if (!w) window.location.href = url
    },
    copyText,
    downloadText,
  }, rootEl)
})()
