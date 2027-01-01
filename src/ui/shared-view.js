/* CF Tunnel Studio shared application view (plain script; no imports/exports).
 * Hooks are called ONLY in StudioApp at top level with fixed order.
 * Every sub-area is a pure render helper called directly returning host-tag vnodes.
 */
var StudioSharedView = (function () {
  const K = StudioViewKit

  function cleanMappingFields(m) {
    return {
      id: m.id || undefined,
      tunnelId: m.tunnelId || m.tunnelProfileId,
      hostname: m.hostname,
      path: m.path || '',
      targetHost: m.targetHost || '127.0.0.1',
      targetPort: Number(m.targetPort),
      scheme: m.scheme || 'http',
      enabled: m.enabled !== false,
      label: m.label || '',
      noTLSVerify: Boolean(m.noTLSVerify),
      httpHostHeader: m.httpHostHeader || '',
      originServerName: m.originServerName || '',
      connectTimeout: m.connectTimeout || 0,
    }
  }

  function emptyWizard(data) {
    const tunnels = (data && data.profiles) || []
    return {
      domain: '',
      port: '',
      targetHost: '127.0.0.1',
      scheme: 'http',
      path: '',
      label: '',
      tunnelChoice: tunnels.length ? tunnels[0].id : '__new__',
      newTunnelName: '',
      protocol: (data && data.settings && data.settings.protocol) || 'http2',
      noTLSVerify: false,
      overwriteDns: false,
    }
  }

  function defaultMappingDraft(tunnelProfileId) {
    return {
      id: '',
      tunnelId: tunnelProfileId || '',
      hostname: '',
      targetPort: '',
      targetHost: '127.0.0.1',
      scheme: 'http',
      path: '',
      label: '',
      noTLSVerify: false,
      httpHostHeader: '',
      originServerName: '',
      connectTimeout: '',
      enabled: true,
      overwriteDns: false,
      startIfStopped: false,
    }
  }

  function schemeSelectOptions(L) {
    return K.SCHEMES.map(s => ({ value: s.value, label: s.label }))
  }

  function noticeBox(h, vm) {
    const n = vm.s.notice
    if (!n) return null
    const cls = n.kind === 'error' ? 'cfts-alert cfts-alert-err' : n.kind === 'warn' ? 'cfts-alert cfts-alert-warn' : n.kind === 'ok' ? 'cfts-alert cfts-alert-ok' : 'cfts-alert cfts-alert-info'
    return h('div', { className: cls, role: n.kind === 'error' ? 'alert' : 'status' },
      h('div', { className: 'cfts-between' },
        h('strong', null, n.title || (n.kind === 'error' ? vm.L('操作未完成', 'Operation failed') : vm.L('提示', 'Notice'))),
        h('button', { type: 'button', className: 'cfts-link-btn', onClick: () => vm.u.notice(null) }, '✕'),
      ),
      Array.isArray(n.lines) && n.lines.length
        ? h('ul', { className: 'cfts-small', style: { margin: '6px 0 0', paddingLeft: '18px' } }, n.lines.filter(Boolean).map((line, idx) => h('li', { key: idx, className: 'cfts-mb8' }, line)))
        : (n.text ? h('div', { className: 'cfts-mt8 cfts-small' }, n.text) : null),
      n.action
        ? h('div', { className: 'cfts-mt8' },
          K.btn(h, {
            kind: n.action.kind || 'outline',
            size: 'sm',
            disabled: Boolean(vm.busy),
            onClick: n.action.run,
          }, n.action.label))
        : null,
    )
  }

  function progressBanner(h, vm) {
    const p = vm.s.jobProgress
    if (!p && !vm.busy) return null
    const percent = p ? p.percent : 0
    const msg = p ? p.message : (vm.L('正在执行：', 'Working: ') + (vm.busyLabel || vm.busy))
    return h('div', { className: 'cfts-card', style: { padding: '11px 14px', marginBottom: 12 } },
      h('div', { className: 'cfts-between cfts-small' },
        h('span', null, msg || vm.L('处理中…', 'Working…')),
        p && typeof p.percent === 'number' && p.percent > 0 ? h('span', { className: 'cfts-muted' }, `${Math.round(p.percent)}%`) : null,
      ),
      K.progress(h, percent, !p || !p.percent),
    )
  }

  function copyButton(vm, text, label) {
    const { h, L, actions } = vm
    if (!text) return null
    return K.btn(h, { size: 'sm', onClick: () => actions.copy(text) }, [K.icon(h, 'copy', 13), label || L('复制', 'Copy')])
  }

  function renderStats(h, vm) {
    const { L, data } = vm
    const profiles = data.profiles || []
    const running = profiles.filter(p => p.runtime && p.runtime.state === 'running').length
    const enabledMaps = (data.mappings || []).filter(m => m.enabled)
    const reachable = enabledMaps.filter(m => m.targetListening).length
    const binOk = data.binary && data.binary.found
    const authOk = data.auth && data.auth.configured

    const items = [
      {
        icon: 'key',
        label: L('Cloudflare API 授权', 'Cloudflare API'),
        value: authOk ? L(`已配置 · ${data.auth.mask || ''}`, `Configured · ${data.auth.mask || ''}`) : L('未配置', 'Not configured'),
        extra: !authOk ? K.btn(h, { size: 'sm', kind: 'outline', onClick: () => vm.u.tab('auth') }, L('去授权', 'Configure')) : h('span', { className: 'cfts-badge cfts-badge-ok' }, data.auth.source === 'env' ? 'ENV' : 'Token'),
      },
      {
        icon: 'cloud',
        label: 'cloudflared',
        value: binOk ? `v${data.binary.version}` : L('未安装', 'Not installed'),
        extra: !binOk
          ? K.btn(h, { size: 'sm', kind: 'primary', disabled: Boolean(vm.busy || vm.s.trackingJob), onClick: actionsInstall(vm) }, L('一键安装', 'Install now'))
          : h('span', { className: 'cfts-badge cfts-badge-ok' }, data.binary.source === 'managed' ? L('内置/托管', 'Managed') : L('系统', 'System')),
      },
      {
        icon: 'server',
        label: L('隧道健康', 'Tunnels'),
        value: `${running} / ${profiles.length} ${L('运行正常', 'running')}`,
        extra: h('span', { className: 'cfts-hint' }, L('按隧道维度统计连接', 'Edge health per tunnel')),
      },
      {
        icon: 'link',
        label: L('域名映射', 'Mappings'),
        value: `${enabledMaps.length} ${L('条启用', 'enabled')}`,
        extra: h('span', { className: 'cfts-hint' }, `${reachable}/${enabledMaps.length} ${L('本地端口可达', 'local ports reachable')}`),
      },
    ]
    return h('div', { className: 'cfts-stats' }, items.map((it, i) =>
      h('div', { key: i, className: 'cfts-stat' },
        h('div', { className: 'cfts-stat-label' }, K.icon(h, it.icon, 14), it.label),
        h('div', { className: 'cfts-stat-val' }, it.value),
        h('div', { className: 'cfts-mt8' }, it.extra),
      ),
    ))
  }

  function actionsInstall(vm) {
    return () => vm.actions.installBinary(false)
  }

  function renderJobBars(h, vm) {
    const jobs = (vm.data && vm.data.jobs) || []
    const active = jobs.filter(j => !j.done && j.id !== vm.s.trackingJob)
    if (!active.length) return null
    return h('div', null, active.map(j =>
      h('div', { key: j.id, className: 'cfts-card' },
        h('div', { className: 'cfts-small cfts-between' }, h('span', null, j.message || j.label), h('span', { className: 'cfts-muted' }, `${j.percent || 0}%`)),
        K.progress(h, j.percent, !j.percent),
      ),
    ))
  }

  // ---------------- Mappings tab ----------------
  function renderWizard(h, vm) {
    const { L, s, u, data } = vm
    const w = s.wizard
    const tunnels = data.profiles || []
    const needsNew = w.tunnelChoice === '__new__' || !tunnels.length
    const adv = s.showWizardAdv

    const tunnelOptions = [
      ...tunnels.map(t => ({ value: t.id, label: `${t.name} (${t.mode === 'token' ? 'Dashboard' : '本地配置'})` })),
      { value: '__new__', label: L('＋ 新建本地托管隧道（推荐）', '＋ Create new local tunnel (recommended)') },
    ]

    const submit = (e) => {
      if (e && e.preventDefault) e.preventDefault()
      vm.actions.quickPublish(false)
    }

    return h('div', { className: 'cfts-card cfts-card-accent' },
      h('div', { className: 'cfts-card-title' },
        h('span', { className: 'cfts-row' }, K.icon(h, 'bolt', 18), L('一键穿透：公网域名 → 本地端口', 'Quick publish: public domain → local port')),
        K.btn(h, { size: 'sm', onClick: () => u.showWizardAdv(!adv) }, adv ? L('收起高级选项', 'Hide advanced') : L('高级选项', 'Advanced options')),
      ),
      h('p', { className: 'cfts-card-desc' },
        L('填入一个公网域名和本机服务端口（也可填局域网 IP），自动完成 Cloudflare 隧道、DNS CNAME 与 ingress 配置并启动通道。', 'Enter a public domain and local port. Automatically configures tunnel, DNS CNAME, ingress and starts the tunnel.')),
      !(data.auth && data.auth.configured)
        ? h('div', { className: 'cfts-alert cfts-alert-info cfts-small' },
          h('div', null, L('尚未配置 Cloudflare API Token：新建命名隧道需先配置 API Token；若下方选择已有隧道（或先到「隧道管理」导入 Tunnel Token），可保存映射并启动隧道，但需手动添加 DNS CNAME。也可直接用「临时快速隧道」免登录体验。', 'No API Token configured: creating a new named tunnel requires an API Token. Existing/imported tunnels can run with manual DNS CNAME, or use a Quick Tunnel for instant access.')),
          h('div', { className: 'cfts-mt8' },
            K.btn(h, { size: 'sm', kind: 'outline', onClick: () => u.tab('auth') }, L('去配置 API Token', 'Configure API Token')),
            ' ',
            K.btn(h, { size: 'sm', onClick: () => { u.tab('tunnels'); u.tunnelDraft({ source: 'token', tunnelToken: '', name: '', protocol: data.settings.protocol || 'http2', preferMode: 'token', startNow: false }) } }, L('导入 Tunnel Token', 'Import Tunnel Token')),
            ' ',
            K.btn(h, { size: 'sm', onClick: () => u.tab('quick') }, L('试试免登录临时隧道', 'Try quick tunnel'))))
        : null,
      h('form', { onSubmit: submit },
        h('div', { className: 'cfts-grid-4' },
          K.field(h, L('公网域名 *', 'Public domain *'), K.textInput(h, { value: w.domain, placeholder: 'app.example.com', mono: true, onInput: e => u.wizard(prev => ({ ...prev, domain: e.target.value })) }), L('需在你已接入 Cloudflare 的域名下', 'Must belong to a zone on Cloudflare')),
          K.field(h, L('本地端口 *', 'Local port *'), K.textInput(h, { value: w.port, placeholder: '8080', type: 'number', mono: true, onInput: e => u.wizard(prev => ({ ...prev, port: e.target.value })) }), L('例如 NAS:5000、RDP:3389、Web:3000', 'e.g. NAS:5000, RDP:3389, Web:3000')),
          K.field(h, L('目标地址', 'Target host'), K.textInput(h, { value: w.targetHost, placeholder: '127.0.0.1', mono: true, onInput: e => u.wizard(prev => ({ ...prev, targetHost: e.target.value })) }), L('本机用 127.0.0.1，内网设备可填内网 IP', '127.0.0.1 or LAN IP')),
          K.field(h, L('服务协议', 'Protocol'), K.selectInput(h, { value: w.scheme, options: schemeSelectOptions(L), onChange: v => u.wizard(prev => ({ ...prev, scheme: v, port: prev.port || defaultPortHint(v) })) }), K.SCHEMES.find(x => x.value === w.scheme)?.label === 'HTTP' ? L('浏览器直接 HTTPS 访问', 'Direct HTTPS browser access') : schemeHint(L, w.scheme)),
        ),
        h('div', { className: 'cfts-grid-2 cfts-mt12' },
          K.field(h, L('使用隧道', 'Tunnel'), K.selectInput(h, { value: tunnels.length ? w.tunnelChoice : '__new__', options: tunnelOptions, onChange: v => u.wizard(prev => ({ ...prev, tunnelChoice: v })) })),
          needsNew
            ? K.field(h, L('新隧道名称（可选）', 'New tunnel name (optional)'), K.textInput(h, { value: w.newTunnelName, placeholder: L('默认按域名自动生成', 'Auto-generated from domain'), onInput: e => u.wizard(prev => ({ ...prev, newTunnelName: e.target.value })) }))
            : K.field(h, L('本地源站类型', 'Origin scheme'), h('div', { className: 'cfts-hint' }, h('span', { className: 'cfts-badge cfts-badge-accent' }, w.scheme.toUpperCase()), ' ', schemeHint(L, w.scheme))),
        ),
        adv ? h('div', { className: 'cfts-mt12 cfts-card2' },
          h('div', { className: 'cfts-grid-3' },
            K.field(h, L('路径匹配（可选正则）', 'Path rule (optional regex)'), K.textInput(h, { value: w.path, placeholder: '^/api', mono: true, onInput: e => u.wizard(prev => ({ ...prev, path: e.target.value })) }), L('留空匹配整个域名；同域名多映射时路径规则优先', 'Regex matched before host-only rules')),
            K.field(h, L('备注名称', 'Label'), K.textInput(h, { value: w.label, placeholder: L('例如：群晖 NAS', 'e.g. NAS'), onInput: e => u.wizard(prev => ({ ...prev, label: e.target.value })) })),
            K.field(h, L('隧道传输协议', 'Tunnel transport'), K.selectInput(h, { value: w.protocol, options: [{ value: 'http2', label: 'HTTP/2 (TCP 7844，抗封锁)' }, { value: 'quic', label: 'QUIC (UDP 7844)' }, { value: 'auto', label: 'Auto' }], onChange: v => u.wizard(prev => ({ ...prev, protocol: v })) }), L('新建隧道时使用', 'Used when creating a new tunnel')),
          ),
          h('div', { className: 'cfts-row cfts-mt12', style: { gap: 18 } },
            w.scheme === 'https' ? K.checkbox(h, { checked: w.noTLSVerify, onChange: v => u.wizard(prev => ({ ...prev, noTLSVerify: v })), label: L('跳过源站 TLS 证书验证（自签名证书开启）', 'Skip origin TLS verification (self-signed)') }) : null,
            K.checkbox(h, { checked: w.overwriteDns, onChange: v => u.wizard(prev => ({ ...prev, overwriteDns: v })), label: L('若域名已有 A/其它 CNAME 记录则覆盖（谨慎勾选）', 'Overwrite conflicting A/CNAME records (use with care)') }),
          ),
        ) : null,
        h('div', { className: 'cfts-row cfts-mt16' },
          K.btn(h, { kind: 'primary', size: 'lg', submit: true, disabled: Boolean(vm.busy) }, [K.icon(h, 'bolt', 16), vm.busy === 'quickPublish' ? L('正在上线…', 'Publishing…') : L('创建映射并上线', 'Create mapping & go live')]),
          K.btn(h, { onClick: () => vm.actions.openMappingEditor('new', null, { tunnelId: tunnels.length ? (w.tunnelChoice === '__new__' ? tunnels[0].id : w.tunnelChoice) : '', domain: w.domain, targetPort: w.port }) }, L('完整表单添加', 'Full mapping form')),
        ),
      ),
    )
  }

  function defaultPortHint(scheme) {
    const found = K.SCHEMES.find(x => x.value === scheme)
    return found && found.defaultPort ? String(found.defaultPort) : ''
  }

  function schemeHint(L, scheme) {
    switch (scheme) {
      case 'https': return L('源站为 HTTPS 自签名时开启跳过验证', 'Enable no-TLS-verify for self-signed origin')
      case 'tcp': return L('TCP 服务需客户端 cloudflared access tcp 或 WARP', 'TCP requires cloudflared access tcp or WARP on clients')
      case 'ssh': return L('SSH 服务可配合 cloudflared access ssh', 'Use cloudflared access ssh on client')
      case 'rdp': return L('Windows 远程桌面，客户端需 WARP 或 cloudflared', 'Windows RDP via WARP or cloudflared')
      case 'smb': return L('SMB 文件共享，客户端需 WARP 或 cloudflared', 'SMB file share via WARP or cloudflared')
      default: return L('HTTP 服务经 Cloudflare 自动提供 HTTPS', 'HTTP origin exposed via Cloudflare HTTPS')
    }
  }

  function renderMappingEditor(h, vm) {
    const d = vm.s.mappingDraft
    if (!d) return null
    const { L, u } = vm
    const isEdit = Boolean(d.id)
    const tunnels = vm.data.profiles || []
    const set = (patch) => u.mappingDraft(prev => ({ ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) }))

    const save = (e) => {
      if (e && e.preventDefault) e.preventDefault()
      vm.actions.saveMappingDraft()
    }

    return h('div', { className: 'cfts-card cfts-card-accent', key: 'mapping-editor' },
      h('div', { className: 'cfts-card-title' },
        L(isEdit ? '编辑端口域名映射' : '添加端口域名映射', isEdit ? 'Edit mapping' : 'Add mapping'),
        K.btn(h, { size: 'sm', onClick: () => u.mappingDraft(null) }, L('取消', 'Cancel')),
      ),
      h('form', { onSubmit: save },
        h('div', { className: 'cfts-grid-3' },
          K.field(h, L('所属隧道 *', 'Tunnel *'), K.selectInput(h, {
            value: d.tunnelId,
            disabled: isEdit,
            options: tunnels.map(t => ({ value: t.id, label: `${t.name} (${t.mode === 'token' ? 'Dashboard' : '本地配置'})` })),
            onChange: v => set({ tunnelId: v }),
          }), L('域名将映射到该隧道的出口', 'Public hostname routed to this tunnel')),
          K.field(h, L('公网域名 *', 'Public hostname *'), K.textInput(h, { value: d.hostname, placeholder: 'nas.example.com', mono: true, onInput: e => set({ hostname: e.target.value }) })),
          K.field(h, L('备注', 'Label'), K.textInput(h, { value: d.label, placeholder: L('例如：开发后台', 'e.g. Admin UI'), onInput: e => set({ label: e.target.value }) })),
        ),
        h('div', { className: 'cfts-grid-4 cfts-mt12' },
          K.field(h, L('协议类型', 'Scheme'), K.selectInput(h, { value: d.scheme, options: schemeSelectOptions(L), onChange: v => set(prev => ({ scheme: v, targetPort: prev.targetPort || defaultPortHint(v) })) })),
          K.field(h, L('目标地址（IP/主机名）', 'Target host'), K.textInput(h, { value: d.targetHost, mono: true, onInput: e => set({ targetHost: e.target.value }) })),
          K.field(h, L('本地端口 *', 'Local port *'), K.textInput(h, { value: d.targetPort, type: 'number', mono: true, onInput: e => set({ targetPort: e.target.value }) })),
          K.field(h, L('路径匹配（正则，可选）', 'Path regex (optional)'), K.textInput(h, { value: d.path, placeholder: '^/api', mono: true, onInput: e => set({ path: e.target.value }) })),
        ),
        h('div', { className: 'cfts-grid-3 cfts-mt12' },
          K.field(h, L('HTTP Host Header 重写', 'HTTP Host header'), K.textInput(h, { value: d.httpHostHeader, placeholder: L('可选，源站虚拟主机名', 'Optional upstream Host header'), mono: true, onInput: e => set({ httpHostHeader: e.target.value }) })),
          K.field(h, L('源站 TLS SNI (originServerName)', 'Origin Server Name'), K.textInput(h, { value: d.originServerName, mono: true, onInput: e => set({ originServerName: e.target.value }) })),
          K.field(h, L('连接超时秒数', 'Connect timeout (s)'), K.textInput(h, { value: d.connectTimeout, type: 'number', placeholder: '默认 30', onInput: e => set({ connectTimeout: e.target.value }) })),
        ),
        h('div', { className: 'cfts-row cfts-mt12', style: { gap: 18 } },
          K.checkbox(h, { checked: d.enabled, onChange: v => set({ enabled: v }), label: L('启用该映射', 'Enable mapping') }),
          d.scheme === 'https' ? K.checkbox(h, { checked: d.noTLSVerify, onChange: v => set({ noTLSVerify: v }), label: L('跳过源站 TLS 验证', 'Skip origin TLS verify') }) : null,
          K.checkbox(h, { checked: d.startIfStopped, onChange: v => set({ startIfStopped: v }), label: L('保存后若隧道未运行则一并启动', 'Start tunnel after saving if stopped') }),
          K.checkbox(h, { checked: d.overwriteDns, onChange: v => set({ overwriteDns: v }), label: L('覆盖冲突的同名 DNS 记录', 'Overwrite conflicting DNS records') }),
        ),
        h('div', { className: 'cfts-row cfts-mt16' },
          K.btn(h, { kind: 'primary', submit: true, disabled: Boolean(vm.busy) }, L(isEdit ? '保存并同步配置' : '创建并同步配置', isEdit ? 'Save & sync' : 'Create & sync')),
          K.btn(h, { onClick: () => u.mappingDraft(null) }, L('取消', 'Cancel')),
        ),
      ),
    )
  }

  function renderPortsDiscovery(h, vm) {
    const p = vm.s.portsPanel
    if (!p) return null
    const { L } = vm
    return h('div', { className: 'cfts-card' },
      h('div', { className: 'cfts-between' },
        h('strong', null, L('本机正在监听的 TCP 端口（点击填入）', 'Local listening TCP ports (click to use)')),
        h('div', { className: 'cfts-row' },
          K.btn(h, { size: 'sm', disabled: p.loading, onClick: () => vm.actions.loadPorts() }, L('重新扫描', 'Rescan')),
          K.btn(h, { size: 'sm', onClick: () => vm.u.portsPanel(null) }, L('收起', 'Hide')),
        ),
      ),
      p.loading ? h('div', { className: 'cfts-hint cfts-mt8' }, L('正在扫描端口…', 'Scanning ports…')) : null,
      p.error ? h('div', { className: 'cfts-alert cfts-alert-warn cfts-mt8' }, p.error) : null,
      p.items && p.items.length
        ? h('div', { className: 'cfts-row cfts-mt12' }, p.items.map(item =>
          h('button', {
            key: item.port,
            type: 'button',
            className: 'cfts-pill-port',
            title: `${item.address || ''} · PID ${item.pid || '-'}`,
            onClick: () => {
              if (vm.s.mappingDraft) {
                vm.u.mappingDraft({ ...vm.s.mappingDraft, targetHost: '127.0.0.1', targetPort: String(item.port) })
              } else {
                vm.u.wizard(prev => ({ ...prev, port: String(item.port), targetHost: '127.0.0.1' }))
              }
              try { const card = document.querySelector('.cfts-root .cfts-card-accent'); card && card.scrollIntoView({ behavior: 'smooth', block: 'nearest' }) } catch {}
            },
          },
          h('strong', { className: 'cfts-mono' }, item.port),
          h('span', { className: 'cfts-muted' }, item.processName || ''),
          item.hint ? h('span', { className: 'cfts-hint' }, item.hint) : null,
          ),
        ))
        : (!p.loading ? h('div', { className: 'cfts-hint cfts-mt12' }, L('未发现常见监听端口（系统高端临时端口已过滤）', 'No common listening ports found')) : null),
    )
  }

  function renderMappingItem(m, vm) {
    const { h, L, actions, u } = vm
    const isHttp = m.scheme === 'http' || m.scheme === 'https'
    const prof = vm.data.profiles.find(p => p.id === m.tunnelProfileId) || {}
    const rt = prof.runtime || {}
    const la = prof.lastApplySummary || null
    const hasDnsIssue = Boolean(m.enabled && la && ((la.dnsStatuses || []).some(d => d.hostname === m.hostname && (d.status === 'manual' || d.status === 'conflict' || d.status === 'error')) || la.warningCount > 0))
    const targetLoopback = ['127.0.0.1', 'localhost', '::1'].includes(String(m.targetHost || '').toLowerCase())
    const targetLabel = targetLoopback
      ? (m.targetListening ? L('本地端口可达', 'Target reachable') : L('本地端口未监听', 'Target not listening'))
      : (m.targetListening ? L('目标端口可达', 'Target reachable') : L('目标端口未监听', 'Target not listening'))

    const probe = vm.s.probeResults[m.id]
    const confirm = vm.s.confirmState && vm.s.confirmState.kind === 'deleteMapping' && vm.s.confirmState.id === m.id ? vm.s.confirmState : null

    return h('div', { key: m.id, className: `cfts-map-item${m.enabled ? '' : ' cfts-map-item-off'}` },
      h('div', { className: 'cfts-between' },
        h('div', { className: 'cfts-row' },
          K.badge(h, 'default', [K.icon(h, isHttp ? 'link' : 'server', 12), K.schemeLabel(m.scheme)]),
          h('span', { className: 'cfts-domain' }, m.hostname + (m.path ? ` (${m.path})` : '')),
          m.label ? K.badge(h, 'default', m.label) : null,
          !m.enabled ? K.badge(h, 'default', L('已停用', 'Disabled')) : null,
        ),
        h('div', { className: 'cfts-row' },
          m.enabled ? K.statusBadge(h, rt.state || 'stopped', L) : null,
          K.badge(h, m.targetListening ? 'ok' : 'warn', targetLabel),
          hasDnsIssue ? K.badge(h, 'warn', L('待配 DNS/ingress', 'Pending DNS/ingress')) : null,
        ),
      ),
      h('div', { className: 'cfts-row cfts-mt8', style: { justifyContent: 'space-between' } },
        h('div', { className: 'cfts-row' },
          h('button', { type: 'button', className: 'cfts-link-btn cfts-small', title: L('前往隧道管理查看详情', 'Open tunnel details'), onClick: () => u.tab('tunnels') }, m.tunnelName),
          K.icon(h, 'arrowRight', 13),
          h('span', { className: 'cfts-mono' }, m.service),
        ),
        isHttp
          ? h('a', { href: m.publicUrl, target: '_blank', rel: 'noreferrer noopener', className: 'cfts-mono cfts-domain-link' }, m.publicUrl, ' ↗')
          : h('span', { className: 'cfts-hint' }, m.publicClientHint),
      ),
      h('div', { className: 'cfts-row cfts-mt8', style: { gap: 6 } },
        isHttp ? K.btn(h, { size: 'sm', kind: 'outline', onClick: () => vm.props.openExternal(m.publicUrl) }, L('打开', 'Open')) : null,
        copyButton(vm, isHttp ? m.publicUrl : `${m.scheme}://${m.hostname}`, L('复制地址', 'Copy address')),
        K.btn(h, { size: 'sm', disabled: Boolean(vm.busy || (probe && probe.loading)), onClick: () => actions.testPublic(m) }, probe && probe.loading ? L('测试中…', 'Testing…') : L('测试公网', 'Test public')),
        K.btn(h, { size: 'sm', onClick: () => actions.openMappingEditor('edit', m) }, L('编辑', 'Edit')),
        K.btn(h, { size: 'sm', disabled: Boolean(vm.busy), onClick: () => actions.toggleMapping(m) }, m.enabled ? L('停用', 'Disable') : L('启用', 'Enable')),
        K.btn(h, { size: 'sm', kind: 'danger', disabled: Boolean(vm.busy), onClick: () => vm.u.confirmState({ kind: 'deleteMapping', id: m.id, removeDns: false }) }, L('删除', 'Delete')),
      ),
      probe ? h('div', { className: `cfts-alert cfts-mt8 ${probe.loading ? 'cfts-alert-info' : probe.ok ? 'cfts-alert-ok' : 'cfts-alert-err'} cfts-small` },
        probe.loading ? L('正在测试公网访问…', 'Testing public URL…') : `${probe.text}`,
      ) : null,
      confirm ? renderDeleteMappingConfirm(confirm, vm) : null,
    )
  }

  function renderDeleteMappingConfirm(c, vm) {
    const { h, L, u } = vm
    return h('div', { className: 'cfts-alert cfts-alert-warn cfts-mt12' },
      h('div', { className: 'cfts-small' }, L('确定删除该域名映射？删除后会同步移除该域名在隧道中的 ingress 规则（不影响其它域名规则）。', 'Remove this mapping and its tunnel ingress rule? Other domain rules are preserved.')),
      h('div', { className: 'cfts-mt8' },
        K.checkbox(h, { checked: c.removeDns, onChange: v => u.confirmState(prev => ({ ...prev, removeDns: v })), label: L('同时删除指向本隧道的 DNS CNAME 记录（仅当指向本隧道时才会删）', 'Also delete DNS CNAME if it points to this tunnel') })),
      h('div', { className: 'cfts-row cfts-mt12' },
        K.btn(h, { size: 'sm', kind: 'danger', disabled: Boolean(vm.busy), onClick: () => vm.actions.confirmDeleteMapping(c) }, L('确认删除', 'Confirm delete')),
        K.btn(h, { size: 'sm', onClick: () => u.confirmState(null) }, L('取消', 'Cancel')),
      ),
    )
  }

  function renderMappingsTab(h, vm) {
    const { L, s, u, data } = vm
    const all = data.mappings || []
    const q = s.query.trim().toLowerCase()
    const filtered = all.filter(m => {
      if (s.tunnelFilter && m.tunnelProfileId !== s.tunnelFilter) return false
      if (!q) return true
      return `${m.hostname} ${m.targetPort} ${m.label || ''} ${m.service}`.toLowerCase().includes(q)
    })

    return h('div', null,
      renderWizard(h, vm),
      renderPortsDiscovery(h, vm),
      s.mappingDraft && !s.mappingDraft.id ? renderMappingEditor(h, vm) : null,
      h('div', { className: 'cfts-card' },
        h('div', { className: 'cfts-between' },
          h('div', { className: 'cfts-card-title', style: { margin: 0 } }, L('全部端口映射', 'All port mappings'), K.badge(h, 'accent', all.length)),
          h('div', { className: 'cfts-row' },
            K.btn(h, { size: 'sm', onClick: () => vm.actions.loadPorts() }, [K.icon(h, 'search', 13), L('发现本机端口', 'Discover ports')]),
            K.btn(h, {
              size: 'sm', kind: 'outline', onClick: () => {
                const t = s.tunnelFilter || (data.profiles[0] && data.profiles[0].id) || ''
                if (!t) { u.tab('tunnels'); u.tunnelDraft({ source: 'new', name: '', protocol: data.settings.protocol || 'http2', startNow: true }); return }
                vm.actions.openMappingEditor('new', null, { tunnelId: t })
              },
            }, [K.icon(h, 'plus', 13), L('新增映射', 'Add mapping')]),
          ),
        ),
        h('div', { className: 'cfts-grid-2 cfts-mt12' },
          K.textInput(h, { value: s.query, placeholder: L('搜索域名、端口、备注…', 'Search domain, port, label…'), onInput: e => u.query(e.target.value) }),
          K.selectInput(h, { value: s.tunnelFilter, options: [{ value: '', label: L('全部隧道', 'All tunnels') }, ...data.profiles.map(p => ({ value: p.id, label: p.name }))], onChange: v => u.tunnelFilter(v) }),
        ),
        h('div', { className: 'cfts-mt16' },
          filtered.length
            ? filtered.map(m => s.mappingDraft && s.mappingDraft.id === m.id ? renderMappingEditor(h, vm) : renderMappingItem(m, vm))
            : h('div', { className: 'cfts-empty' }, all.length ? L('没有匹配的搜索结果', 'No matching mappings') : L('还没有域名映射。使用上方「一键穿透」填入域名和端口即可开始。', 'No mappings yet. Use the quick wizard above.')),
        ),
      ),
    )
  }

  // ---------------- Tunnels tab ----------------
  function renderTunnelCreateCard(h, vm) {
    const d = vm.s.tunnelDraft
    const { L, u, data } = vm
    if (!d) {
      return h('div', { className: 'cfts-card' },
        h('div', { className: 'cfts-between' },
          h('div', null,
            h('div', { className: 'cfts-card-title', style: { margin: 0 } }, L('添加隧道通道', 'Add tunnel')),
            h('div', { className: 'cfts-hint cfts-mt8' }, L('支持：新建隧道（API 自动创建）、接管 Cloudflare 账号已有隧道、导入 Dashboard Tunnel Token。隧道配置相互隔离，绝不覆盖系统 ~/.cloudflared/config.yml。', 'Create new, adopt existing Cloudflare tunnels, or import a Tunnel Token.'))),
          h('div', { className: 'cfts-row' },
            K.btn(h, { kind: 'primary', onClick: () => u.tunnelDraft({ source: 'new', name: '', protocol: data.settings.protocol || 'http2', startNow: true }) }, [K.icon(h, 'plus', 14), L('新建隧道', 'New tunnel')]),
            K.btn(h, { onClick: () => { u.tunnelDraft({ source: 'adopt', tunnelId: '', name: '', protocol: data.settings.protocol || 'http2', importExisting: true }); vm.actions.loadCfTunnels() } }, L('接管已有隧道', 'Adopt existing')),
            K.btn(h, { onClick: () => u.tunnelDraft({ source: 'token', tunnelToken: '', name: '', protocol: data.settings.protocol || 'http2', preferMode: 'token', startNow: false }) }, L('导入 Token', 'Import Token')),
          ),
        ),
      )
    }

    const set = patch => u.tunnelDraft(prev => ({ ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) }))
    const submit = e => { if (e && e.preventDefault) e.preventDefault(); vm.actions.submitTunnelDraft() }

    return h('div', { className: 'cfts-card cfts-card-accent' },
      h('div', { className: 'cfts-card-title' },
        d.source === 'new' ? L('新建 Cloudflare 隧道（本地配置模式）', 'Create Cloudflare tunnel (local mode)') : d.source === 'adopt' ? L('接管已有 Cloudflare 隧道', 'Adopt existing tunnel') : L('导入 Tunnel Token', 'Import Tunnel Token'),
        K.btn(h, { size: 'sm', onClick: () => u.tunnelDraft(null) }, L('关闭', 'Close')),
      ),
      d.source === 'new'
        ? h('form', { onSubmit: submit },
          h('div', { className: 'cfts-grid-3' },
            K.field(h, L('隧道名称', 'Tunnel name'), K.textInput(h, { value: d.name, placeholder: L('例如：home-services（可中文显示名）', 'e.g. home-services'), onInput: e => set({ name: e.target.value }) })),
            K.field(h, L('传输协议', 'Protocol'), K.selectInput(h, { value: d.protocol, options: [{ value: 'http2', label: 'HTTP/2' }, { value: 'quic', label: 'QUIC' }, { value: 'auto', label: 'Auto' }], onChange: v => set({ protocol: v }) })),
            K.field(h, L('创建后', 'After create'), K.checkbox(h, { checked: d.startNow !== false, onChange: v => set({ startNow: v }), label: L('立即启动隧道进程', 'Start tunnel immediately') })),
          ),
          h('p', { className: 'cfts-hint cfts-mt8' }, L('通过 Cloudflare API 在你的账号下创建一条全新的本地配置隧道，凭据单独保存在本软件数据目录中，不需要 cert.pem。', 'Creates a fresh locally-managed tunnel via Cloudflare API and stores its credentials isolated in this app.')),
          h('div', { className: 'cfts-row' },
            K.btn(h, { kind: 'primary', submit: true, disabled: Boolean(vm.busy) }, L('创建隧道', 'Create tunnel')),
            K.btn(h, { onClick: () => u.tunnelDraft(null) }, L('取消', 'Cancel')),
          ),
        )
        : d.source === 'adopt'
          ? h('form', { onSubmit: submit },
            h('div', { className: 'cfts-row cfts-mb12' },
              K.btn(h, { size: 'sm', disabled: vm.s.cfTunnels && vm.s.cfTunnels.loading, onClick: e => { e.preventDefault(); vm.actions.loadCfTunnels() } }, L('刷新账号下隧道列表', 'Refresh account tunnels')),
              h('span', { className: 'cfts-hint' }, L('点击列表中的「接管」可直接接入，或在下方手动填 Tunnel ID', 'Click Adopt below, or enter a tunnel ID manually')),
            ),
            vm.s.cfTunnels && vm.s.cfTunnels.items && vm.s.cfTunnels.items.length
              ? h('div', { className: 'cfts-mb12' }, vm.s.cfTunnels.items.map(t =>
                h('div', { key: t.id, className: 'cfts-map-item' },
                  h('div', { className: 'cfts-between' },
                    h('div', { className: 'cfts-row' },
                      h('strong', null, t.name),
                      K.badge(h, t.config_src === 'cloudflare' || t.remote_config ? 'blue' : 'default', t.config_src === 'cloudflare' || t.remote_config ? 'Dashboard 托管' : '本地配置'),
                      t.addedLocally ? K.badge(h, 'ok', L('已接入', 'Added')) : null,
                    ),
                    t.addedLocally
                      ? K.badge(h, 'default', t.connectionsCount + ' ' + L('连接', 'conns'))
                      : K.btn(h, { size: 'sm', kind: 'outline', disabled: Boolean(vm.busy), onClick: () => vm.actions.adoptSpecificTunnel(t) }, L('接管', 'Adopt')),
                  ),
                  h('div', { className: 'cfts-mono cfts-hint cfts-mt8' }, t.id),
                ),
              ))
              : (vm.s.cfTunnels && vm.s.cfTunnels.loading ? h('div', { className: 'cfts-hint cfts-mb12' }, L('正在读取 Cloudflare 账号隧道…', 'Loading account tunnels…')) : (vm.s.cfTunnels && vm.s.cfTunnels.error ? h('div', { className: 'cfts-alert cfts-alert-warn' }, vm.s.cfTunnels.error) : null)),
            h('div', { className: 'cfts-grid-2' },
              K.field(h, L('Cloudflare Tunnel ID *', 'Cloudflare Tunnel ID *'), K.textInput(h, { value: d.tunnelId, placeholder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx', mono: true, onInput: e => set({ tunnelId: e.target.value }) })),
              K.field(h, L('显示名称（可选）', 'Display name'), K.textInput(h, { value: d.name, onInput: e => set({ name: e.target.value }) })),
            ),
            h('div', { className: 'cfts-row cfts-mt8' },
              K.checkbox(h, { checked: d.importExisting !== false, onChange: v => set({ importExisting: v }), label: L('保留远端/已有 ingress 规则为自定义规则（推荐）', 'Preserve existing ingress rules as custom rules') }),
              K.checkbox(h, { checked: d.startNow !== false, onChange: v => set({ startNow: v }), label: L('接管后立即启动', 'Start after adopting') }),
            ),
            h('div', { className: 'cfts-row cfts-mt12' },
              K.btn(h, { kind: 'primary', submit: true, disabled: Boolean(vm.busy) }, L('确认接管', 'Adopt tunnel')),
              K.btn(h, { onClick: () => u.tunnelDraft(null) }, L('取消', 'Cancel')),
            ),
          )
          : h('form', { onSubmit: submit },
            K.field(h, 'Tunnel Token *', K.textInput(h, { type: 'password', value: d.tunnelToken, placeholder: 'eyJhIjoi...', mono: true, onInput: e => set({ tunnelToken: e.target.value }) }), L('粘贴 Dashboard → 网络 → Tunnels 中的隧道令牌（Token 只会加密保存在本机，不会写入配置明文或日志）', 'Paste Tunnel Token from Cloudflare Zero Trust Dashboard. Stored encrypted locally.')),
            h('div', { className: 'cfts-grid-3 cfts-mt12' },
              K.field(h, L('显示名称', 'Display name'), K.textInput(h, { value: d.name, onInput: e => set({ name: e.target.value }) })),
              K.field(h, L('配置方式', 'Run mode'), K.selectInput(h, { value: d.preferMode || 'token', options: [{ value: 'token', label: L('Token / 远端配置（跟随 Dashboard ingress）', 'Token / remote config (follow Dashboard)') }, { value: 'local', label: L('本地凭据模式（用本地 config.yml ingress）', 'Local credentials (local config.yml ingress)') }], onChange: v => set({ preferMode: v }) })),
              K.field(h, L('传输协议', 'Protocol'), K.selectInput(h, { value: d.protocol, options: [{ value: 'http2', label: 'HTTP/2' }, { value: 'quic', label: 'QUIC' }, { value: 'auto', label: 'Auto' }], onChange: v => set({ protocol: v }) })),
            ),
            h('div', { className: 'cfts-row cfts-mt12' },
              K.checkbox(h, { checked: Boolean(d.startNow), onChange: v => set({ startNow: v }), label: L('导入后立即在本机启动隧道进程', 'Start tunnel process on this machine right after import') })),
            h('div', { className: 'cfts-row cfts-mt12' },
              K.btn(h, { kind: 'primary', submit: true, disabled: Boolean(vm.busy) }, L('导入隧道', 'Import tunnel')),
              K.btn(h, { onClick: () => u.tunnelDraft(null) }, L('取消', 'Cancel')),
            ),
          ),
    )
  }

  function renderProfileCard(p, vm) {
    const { h, L, actions } = vm
    const rt = p.runtime || {}
    const stateLabel = K.statusBadge(h, rt.state, L)
    const confirm = vm.s.confirmState && vm.s.confirmState.kind === 'deleteTunnel' && vm.s.confirmState.id === p.id ? vm.s.confirmState : null
    const editor = vm.s.profileEditor && vm.s.profileEditor.id === p.id ? vm.s.profileEditor : null

    return h('div', { key: p.id, className: 'cfts-card' },
      h('div', { className: 'cfts-between' },
        h('div', { className: 'cfts-row' },
          stateLabel,
          h('strong', { style: { fontSize: 15 } }, p.name),
          K.badge(h, p.mode === 'token' ? 'blue' : 'accent', p.mode === 'token' ? 'Token · Dashboard' : L('本地配置', 'Local config')),
          K.badge(h, 'default', String(p.protocol || 'http2').toUpperCase()),
          p.autoStart ? K.badge(h, 'default', L('随宿主自启', 'Auto-start')) : null,
          rt.autoRestartPaused ? K.badge(h, 'err', L('自愈已暂停', 'Auto-heal paused')) : null,
        ),
        h('div', { className: 'cfts-row' },
          rt.running ? K.btn(h, { size: 'sm', kind: 'outline', disabled: Boolean(vm.busy), onClick: () => actions.tunnelAction('stopTunnel', p.id) }, [K.icon(h, 'stop', 12), L('停止', 'Stop')])
            : K.btn(h, { size: 'sm', kind: 'primary', disabled: Boolean(vm.busy), onClick: () => actions.tunnelAction('startTunnel', p.id) }, [K.icon(h, 'play', 12), L('启动', 'Start')]),
          K.btn(h, { size: 'sm', disabled: Boolean(vm.busy), onClick: () => actions.tunnelAction('restartTunnel', p.id) }, [K.icon(h, 'restart', 12), L('重启', 'Restart')]),
          K.btn(h, { size: 'sm', disabled: Boolean(vm.busy), onClick: () => actions.applyProfile(p.id, false) }, L('应用并同步', 'Apply & sync')),
        ),
      ),

      h('div', { className: 'cfts-grid-4 cfts-mt12 cfts-small' },
        h('div', null, h('span', { className: 'cfts-muted' }, L('边缘连接：', 'Edge conns: ')), h('strong', null, rt.activeConnections || 0), p.colos && p.colos.length ? '' : (rt.colos && rt.colos.length ? h('span', { className: 'cfts-muted' }, ` (${rt.colos.join(', ')})`) : '')),
        h('div', null, h('span', { className: 'cfts-muted' }, L('协议/节点：', 'Proto/Colo: ')), rt.protocolObserved || p.protocol, rt.colos && rt.colos.length ? ` · ${rt.colos.slice(0, 3).join(',')}` : ''),
        h('div', null, h('span', { className: 'cfts-muted' }, 'PID: '), rt.pid || '-', ' · ', K.fmtUptime(rt.uptimeSeconds, L)),
        h('div', null, h('span', { className: 'cfts-muted' }, 'Tunnel ID: '), h('span', { className: 'cfts-mono' }, `${p.tunnelId.slice(0, 8)}…${p.tunnelId.slice(-4)}`)),
      ),

      rt.message || rt.lastError
        ? h('div', { className: `cfts-alert cfts-mt12 ${rt.state === 'error' ? 'cfts-alert-err' : rt.state === 'degraded' ? 'cfts-alert-warn' : 'cfts-alert-info'} cfts-small` },
          rt.message || '', rt.lastError && rt.lastError !== rt.message ? h('div', { className: 'cfts-mt8 cfts-mono' }, rt.lastError.slice(0, 400)) : null)
        : null,

      h('div', { className: 'cfts-row cfts-mt12' },
        h('span', { className: 'cfts-hint' }, 'CNAME '), h('span', { className: 'cfts-mono' }, `${p.tunnelId}.cfargotunnel.com`), copyButton(vm, `${p.tunnelId}.cfargotunnel.com`, L('复制 CNAME', 'Copy CNAME')),
      ),

      h('div', { className: 'cfts-row cfts-mt12', style: { gap: 6 } },
        K.btn(h, { size: 'sm', kind: 'outline', onClick: () => actions.openMappingEditor('new', null, { tunnelId: p.id }) }, [K.icon(h, 'plus', 12), L('加映射', 'Add mapping')]),
        K.btn(h, { size: 'sm', onClick: () => actions.importIngress(p) }, L('导入已有规则', 'Import rules')),
        K.btn(h, { size: 'sm', onClick: () => actions.previewConfig(p) }, L('配置预览', 'Config')),
        K.btn(h, { size: 'sm', onClick: () => actions.openLogs(p) }, L('日志', 'Logs')),
        K.btn(h, { size: 'sm', onClick: () => actions.editProfile(p) }, L('设置', 'Settings')),
        K.btn(h, { size: 'sm', kind: 'danger', onClick: () => vm.u.confirmState({ kind: 'deleteTunnel', id: p.id, removeDns: false, deleteRemote: false, confirmText: '' }) }, L('移除', 'Remove')),
      ),

      editor ? renderProfileEditor(h, editor, p, vm) : null,
      confirm ? renderDeleteTunnelConfirm(h, confirm, p, vm) : null,
    )
  }

  function renderProfileEditor(h, ed, p, vm) {
    const { L, u } = vm
    const set = patch => u.profileEditor(prev => ({ ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) }))
    return h('div', { className: 'cfts-card cfts-card-accent cfts-mt12' },
      h('div', { className: 'cfts-card-title' }, L('隧道参数设置', 'Tunnel settings'), K.btn(h, { size: 'sm', onClick: () => u.profileEditor(null) }, L('收起', 'Collapse'))),
      h('div', { className: 'cfts-grid-4' },
        K.field(h, L('显示名称', 'Display name'), K.textInput(h, { value: ed.name, onInput: e => set({ name: e.target.value }) })),
        K.field(h, L('传输协议', 'Protocol'), K.selectInput(h, { value: ed.protocol, options: [{ value: 'http2', label: 'HTTP/2' }, { value: 'quic', label: 'QUIC' }, { value: 'auto', label: 'Auto' }], onChange: v => set({ protocol: v }) })),
        K.field(h, L('日志级别', 'Log level'), K.selectInput(h, { value: ed.logLevel, options: ['debug', 'info', 'warn', 'error'].map(x => ({ value: x, label: x })), onChange: v => set({ logLevel: v }) })),
        K.field(h, L('边缘 IP 版本', 'Edge IP version'), K.selectInput(h, { value: ed.edgeIpVersion, options: [{ value: 'auto', label: 'auto' }, { value: '4', label: 'IPv4' }, { value: '6', label: 'IPv6' }], onChange: v => set({ edgeIpVersion: v }) })),
      ),
      h('div', { className: 'cfts-row cfts-mt12', style: { gap: 18 } },
        K.checkbox(h, { checked: ed.autoStart, onChange: v => set({ autoStart: v }), label: L('随本软件/DSH 启动自动拉起', 'Auto-start with app / DSH') }),
        K.checkbox(h, { checked: ed.autoRestart, onChange: v => set({ autoRestart: v }), label: L('异常退出自动重启（带退避与熔断）', 'Auto-restart on crash (with backoff)') }),
      ),
      h('div', { className: 'cfts-mt12' },
        K.field(h, L('额外保留的 ingress 规则（JSON 数组，例如非端口映射的特殊规则）', 'Extra custom ingress rules (JSON array)'),
          K.textareaInput(h, { value: ed.customText, onInput: e => set({ customText: e.target.value }) }),
          L('同一域名若已在映射列表中由映射规则接管；此处适合放置特殊服务规则。保存后可点「应用并同步」。', 'Rules for hostnames already managed in Mappings are handled by mappings.')),
      ),
      h('div', { className: 'cfts-row cfts-mt12' },
        K.btn(h, { kind: 'primary', disabled: Boolean(vm.busy), onClick: () => vm.actions.saveProfileEditor(ed, false) }, L('保存设置', 'Save settings')),
        K.btn(h, { disabled: Boolean(vm.busy), onClick: () => vm.actions.saveProfileEditor(ed, true) }, L('保存并重启生效', 'Save & restart')),
      ),
      h('div', { className: 'cfts-hint cfts-mt8' }, `Runtime dir: ${p.runtimeDir || ''}`),
    )
  }

  function renderDeleteTunnelConfirm(h, c, p, vm) {
    const { L, u } = vm
    const isTokenTunnelId = c.confirmText === p.tunnelId
    return h('div', { className: 'cfts-alert cfts-alert-warn cfts-mt12' },
      h('strong', null, L(`移除隧道「${p.name}」？`, `Remove tunnel "${p.name}"?`)),
      h('p', { className: 'cfts-small' }, L('默认仅从本软件移除并停止本软件拉起的进程，不会删除 Cloudflare 账号中的远端隧道，也不会动其它域名规则。', 'Removes only local management and stops its process by default.')),
      h('div', { className: 'cfts-row cfts-mt8', style: { gap: 16 } },
        K.checkbox(h, { checked: c.removeDns, onChange: v => u.confirmState(prev => ({ ...prev, removeDns: v })), label: L('清理本软件映射的 CNAME（仅删指向本隧道的）', 'Clean owned DNS CNAMEs') }),
        p.mode === 'token' ? K.checkbox(h, { checked: c.cleanRemoteIngress !== false, onChange: v => u.confirmState(prev => ({ ...prev, cleanRemoteIngress: v })), label: L('清理本隧道托管过的远端 ingress 规则', 'Clean managed remote ingress rules') }) : null,
      ),
      h('div', { className: 'cfts-mt12' },
        K.checkbox(h, { checked: c.deleteRemote, onChange: v => u.confirmState(prev => ({ ...prev, deleteRemote: v, confirmText: '' })), label: L('【高危】同时从 Cloudflare 账号永久删除这条远端隧道', 'DANGER: Also permanently delete remote tunnel from Cloudflare') })),
      c.deleteRemote
        ? h('div', { className: 'cfts-mt8' },
          h('div', { className: 'cfts-hint cfts-mb8' }, L(`请输入完整 Tunnel ID 确认：${p.tunnelId}`, `Type full Tunnel ID to confirm: ${p.tunnelId}`)),
          K.textInput(h, { value: c.confirmText, placeholder: p.tunnelId, mono: true, onInput: e => u.confirmState(prev => ({ ...prev, confirmText: e.target.value })) }))
        : null,
      h('div', { className: 'cfts-row cfts-mt12' },
        K.btn(h, { size: 'sm', kind: 'danger', disabled: Boolean(vm.busy) || (c.deleteRemote && !isTokenTunnelId), onClick: () => vm.actions.confirmDeleteTunnel(c) }, L('确认执行', 'Confirm')),
        K.btn(h, { size: 'sm', onClick: () => u.confirmState(null) }, L('取消', 'Cancel')),
      ),
    )
  }

  function renderTunnelsTab(h, vm) {
    const profiles = vm.data.profiles || []
    return h('div', null,
      renderTunnelCreateCard(h, vm),
      profiles.length
        ? profiles.map(p => renderProfileCard(p, vm))
        : h('div', { className: 'cfts-empty' }, vm.L('还没有隧道通道。点击上方「新建隧道」「接管已有隧道」或「导入 Token」。', 'No tunnels yet.')),
    )
  }

  // ---------------- Quick tunnels tab ----------------
  function renderQuickTab(h, vm) {
    const { h: _h, L, s, u, data } = vm
    const q = s.quickForm
    const list = data.quickTunnels || []
    return h('div', null,
      h('div', { className: 'cfts-card cfts-card-accent' },
        h('div', { className: 'cfts-card-title' }, [K.icon(h, 'bolt', 16), L('临时快速隧道（免账号 / 免域名 / 免 Token）', 'Quick Tunnel (no account / domain / token)')]),
        h('p', { className: 'cfts-card-desc' }, L('直接把一个本地端口暴露成随机的 https://xxx.trycloudflare.com 地址，适合临时演示、Webhook 联调与测试。临时域名由 Cloudflare 匿名服务分配（不保证 SLA，偶发 429 限流时请稍后重试或使用自有域名）。', 'Expose a local port at a random trycloudflare.com URL for testing and demos.')),
        h('form', { onSubmit: e => { if (e && e.preventDefault) e.preventDefault(); vm.actions.startQuick() } },
          h('div', { className: 'cfts-grid-3' },
            K.field(h, L('本地端口 *', 'Local port *'), K.textInput(h, { value: q.targetPort, type: 'number', placeholder: '3000', mono: true, onInput: e => u.quickForm(prev => ({ ...prev, targetPort: e.target.value })) })),
            K.field(h, L('目标地址', 'Target host'), K.textInput(h, { value: q.targetHost, mono: true, onInput: e => u.quickForm(prev => ({ ...prev, targetHost: e.target.value })) })),
            K.field(h, L('源站协议', 'Origin scheme'), K.selectInput(h, { value: q.scheme, options: [{ value: 'http', label: 'HTTP' }, { value: 'https', label: 'HTTPS（跳过证书验证）' }], onChange: v => u.quickForm(prev => ({ ...prev, scheme: v })) })),
          ),
          h('div', { className: 'cfts-row cfts-mt12' },
            K.btn(h, { kind: 'primary', submit: true, disabled: Boolean(vm.busy) }, [K.icon(h, 'play', 14), vm.busy === 'quickStart' ? L('正在申请临时域名…', 'Provisioning…') : L('启动临时公网隧道', 'Start quick tunnel')]),
          ),
        ),
      ),
      list.length
        ? list.map(item => {
          const rt = item.runtime || {}
          return h('div', { key: item.id, className: 'cfts-card' },
            h('div', { className: 'cfts-between' },
              h('div', { className: 'cfts-row' }, K.statusBadge(h, rt.state, L), h('strong', null, item.name || `Port ${item.targetPort}`), K.badge(h, 'blue', 'trycloudflare.com')),
              h('div', { className: 'cfts-row' },
                rt.running
                  ? K.btn(h, { size: 'sm', disabled: Boolean(vm.busy), onClick: () => vm.actions.stopQuick(item.id) }, L('停止', 'Stop'))
                  : K.btn(h, { size: 'sm', kind: 'outline', disabled: Boolean(vm.busy), onClick: () => vm.actions.restartQuick(item) }, L('重新启动', 'Start')),
                K.btn(h, { size: 'sm', kind: 'danger', disabled: Boolean(vm.busy), onClick: () => vm.actions.deleteQuick(item.id) }, L('移除记录', 'Remove')),
              ),
            ),
            rt.publicUrl
              ? h('div', { className: 'cfts-row cfts-mt12' },
                h('a', { href: rt.publicUrl, target: '_blank', rel: 'noreferrer noopener', className: 'cfts-mono', style: { fontSize: 15 } }, rt.publicUrl),
                copyButton(vm, rt.publicUrl, L('复制链接', 'Copy URL')),
                K.btn(h, { size: 'sm', onClick: () => vm.props.openExternal(rt.publicUrl) }, L('浏览器打开', 'Open')),
              )
              : h('div', { className: 'cfts-hint cfts-mt12' }, rt.running ? L('正在等待 Cloudflare 分配公网地址…', 'Waiting for public URL…') : (rt.message || L('未运行', 'Stopped'))),
            h('div', { className: 'cfts-hint cfts-mt8' }, `→ ${rt.targetUrl || ''} · PID ${rt.pid || '-'}`),
          )
        })
        : h('div', { className: 'cfts-empty' }, L('暂无临时快速隧道记录', 'No quick tunnels yet')),
    )
  }

  // ---------------- Auth tab ----------------
  function renderAuthTab(h, vm) {
    const { L, s, u, data } = vm
    const a = s.authForm
    const auth = data.auth || {}
    const showTok = Boolean(s.showTokens['api']);

    return h('div', null,
      renderCloudflareLoginCard(h, vm),

      h('div', { className: 'cfts-card' },
        h('div', { className: 'cfts-between' },
          h('div', { className: 'cfts-card-title', style: { margin: 0 } }, L('Cloudflare API Token 状态', 'API Token status')),
          auth.configured ? K.dotBadge(h, 'ok', L(`已配置（来源：${auth.source === 'stored' ? '本机加密存储' : '环境变量'}）`, 'Configured')) : K.dotBadge(h, 'warn', L('未配置', 'Not configured')),
        ),
        h('div', { className: 'cfts-grid-2 cfts-mt12' },
          h('div', { className: 'cfts-small' }, L('Account ID：', 'Account ID: '), h('span', { className: 'cfts-mono' }, data.settings.accountId || L('自动获取', 'Auto-detect'))),
          h('div', { className: 'cfts-small' }, 'API Base: ', h('span', { className: 'cfts-mono' }, data.settings.apiBase || '')),
        ),
        h('div', { className: 'cfts-row cfts-mt12' },
          K.btn(h, { size: 'sm', disabled: Boolean(vm.busy), onClick: () => vm.actions.testSavedAuth() }, L('测试当前已保存授权', 'Test current credentials')),
          K.btn(h, { size: 'sm', onClick: () => vm.props.openExternal('https://dash.cloudflare.com/profile/api-tokens') }, [L('打开 Cloudflare API Tokens 页面', 'Open API Tokens dashboard'), K.icon(h, 'external', 12)]),
        ),
      ),

      h('div', { className: 'cfts-card cfts-card-accent' },
        h('div', { className: 'cfts-card-title' }, L('保存 / 更新 API Token', 'Save / update API Token')),
        h('p', { className: 'cfts-card-desc' },
          L('用于自动创建隧道、写入远端 ingress 和创建 DNS CNAME。密钥不会出现在配置明文、日志或状态接口中。', 'Used to create tunnels, sync ingress and manage DNS CNAME records.')),
        h('div', { className: 'cfts-grid-2' },
          K.field(h, 'Cloudflare API Token', K.textInput(h, {
            type: showTok ? 'text' : 'password',
            value: a.apiToken,
            placeholder: L('粘贴新的 API Token（不会回显已存 Token）', 'Paste API Token'),
            mono: true,
            onInput: e => u.authForm(prev => ({ ...prev, apiToken: e.target.value })),
          })),
          K.field(h, L('Account ID（可留空自动获取）', 'Account ID (optional, auto-detected)'), K.textInput(h, { value: a.accountId, placeholder: '32 位十六进制账号 ID', mono: true, onInput: e => u.authForm(prev => ({ ...prev, accountId: e.target.value })) })),
        ),
        h('div', { className: 'cfts-row cfts-mt12', style: { gap: 18 } },
          K.checkbox(h, { checked: showTok, onChange: v => u.showTokens(prev => ({ ...prev, api: v })), label: L('显示 Token 明文输入', 'Show token input') }),
          K.checkbox(h, { checked: a.verify !== false, onChange: v => u.authForm(prev => ({ ...prev, verify: v })), label: L('保存前自动验证权限', 'Verify before saving') }),
        ),
        h('div', { className: 'cfts-row cfts-mt16' },
          K.btn(h, { kind: 'primary', disabled: Boolean(vm.busy) || !a.apiToken.trim(), onClick: () => vm.actions.saveAuth() }, L('验证并保存', 'Verify & save')),
          K.btn(h, { kind: 'danger', disabled: Boolean(vm.busy) || !auth.hasSavedToken, onClick: () => vm.actions.clearAuth() }, L('清除已保存 Token', 'Clear saved token')),
        ),
      ),

      !auth.configured ? renderLocalDetectCard(h, vm) : null,

      h('div', { className: 'cfts-card' },
        h('div', { className: 'cfts-card-title' }, L('Token 所需权限与创建步骤', 'Required token permissions')),
        h('ol', { className: 'cfts-small', style: { paddingLeft: '20px', lineHeight: 1.9 } },
          h('li', null, L('打开上方 API Tokens 页面 →「创建令牌」→ 选择「自定义令牌」。', 'Open API Tokens → Create Token → Custom token.')),
          h('li', null, L('权限 1（账户级）：账户 → Cloudflare Tunnel → 编辑（Edit）——用于列出/新建/接管隧道、修改托管隧道 ingress。', 'Account → Cloudflare Tunnel → Edit')),
          h('li', null, L('权限 2（区域级）：区域 → DNS → 编辑（Edit）——用于创建/更新 CNAME 记录。', 'Zone → DNS → Edit')),
          h('li', null, L('权限 3（区域级）：区域 → 区域 → 读取（Read）——用于根据域名查找所属 Zone。', 'Zone → Zone → Read')),
          h('li', null, L('区域资源：选择「包括 → 特定区域 → 你的域名」（或所有区域）；账户资源选择你的账户。创建后粘贴到上方。', 'Zone Resources: Include → Specific zone (your domain).')),
        ),
        h('div', { className: 'cfts-hint' }, L('说明：仅用本机 cert.pem（cloudflared login）的账号也可在「隧道管理」粘贴 Tunnel Token 直接运行隧道；DNS 与本地托管隧道自动写入则推荐使用上方 API Token。', 'Tip: You can also run a tunnel using just a Tunnel Token; API Token enables full DNS and ingress automation.')),
      ),
    )
  }

  // ---------------- Settings tab ----------------
  function renderUpdateCard(h, vm) {
    const { L, s, u, data } = vm
    const st = s.updateState
    const info = st.info
    const downloading = Boolean(st.jobId && st.progress && !st.progress.done) || Boolean(st.jobId && !st.progress)
    const dlAssets = (info?.assets || []).filter(a => a.kind !== 'checksums' && a.kind !== 'other')
    const curVer = info?.currentVersion || data.version || ''
    return h('div', { className: 'cfts-card', 'data-github-update': '1' },
      h('div', { className: 'cfts-between' },
        h('div', { className: 'cfts-card-title', style: { margin: 0 } }, L('GitHub 版本更新检测与下载', 'GitHub Update Check & Download')),
        h('div', { className: 'cfts-row' },
          K.btn(h, { size: 'sm', kind: 'outline', disabled: Boolean(vm.busy), onClick: () => vm.actions.runUpdateCheck(true) }, L('检测更新', 'Check updates')),
          K.btn(h, {
            size: 'sm', kind: 'outline',
            onClick: () => vm.props.openExternal(info?.releaseUrl || `https://github.com/${(info && info.repo) || 'donttemos/cft-studio-dsh'}/releases`),
          }, L('GitHub Release 页', 'Open Releases')),
        ),
      ),
      h('div', { className: 'cfts-row cfts-mt8' },
        h('span', { className: 'cfts-small' }, `${L('当前版本', 'Current')}: v${curVer}`),
        info ? K.dotBadge(h, info.updateAvailable ? 'warn' : 'ok', info.updateAvailable ? L(`发现新版本 v${info.latestVersion}`, `New version v${info.latestVersion}`) : L(`已是最新（最新 v${info.latestVersion}）`, 'Up to date')) : null,
      ),
      st.checkError ? h('div', { className: 'cfts-alert cfts-alert-warn cfts-mt8' },
        h('div', null, st.checkError),
        h('div', { className: 'cfts-hint cfts-mt8' }, L('GitHub 匿名 API 偶发限流不影响手动下载，可点右上角「GitHub Release 页」在浏览器中直接下载最新包。', 'If GitHub rate-limits the API, use the Release page button to download manually.')),
      ) : null,
      info ? h('div', { className: 'cfts-mt12' },
        h('div', { className: 'cfts-small' }, `${info.releaseName || info.tagName} · ${String(info.publishedAt || '').slice(0, 10)}${info.isPrerelease ? ' · Pre-release' : ''}`),
        info.notes ? h('pre', { className: 'cfts-code cfts-mt8', style: { maxHeight: '140px', overflow: 'auto', whiteSpace: 'pre-wrap' } }, info.notes.slice(0, 900)) : null,
        dlAssets.length ? h('div', { className: 'cfts-grid-2 cfts-mt12', style: { alignItems: 'end' } },
          K.field(h, L('选择要下载的更新包', 'Update package to download'), K.selectInput(h, {
            value: st.assetName || info.recommendedAssetName || (dlAssets[0] && dlAssets[0].name) || '',
            options: dlAssets.map(a => ({ value: a.name, label: `${a.name}（${(a.size / 1024 / 1024).toFixed(2)} MB）` })),
            onChange: v => u.updateState(prev => ({ ...prev, assetName: v })),
          })),
          h('div', { className: 'cfts-row', style: { paddingBottom: '2px' } },
            K.btn(h, {
              kind: 'primary', disabled: Boolean(vm.busy) || downloading || !dlAssets.length,
              onClick: () => vm.actions.runDownloadUpdate(),
            }, downloading ? L('正在下载更新包…', 'Downloading…') : L('下载更新包并校验 SHA-256', 'Download & verify SHA-256')),
          ),
        ) : h('div', { className: 'cfts-hint cfts-mt8' }, L('该 Release 暂无可自动下载的 ZIP / TGZ 更新包，请到 GitHub Release 页面查看。', 'No downloadable packages found on this release.')),
      ) : (!st.checkError ? h('div', { className: 'cfts-hint cfts-mt8' }, L('正在检测 GitHub 更新…（也可点击「检测更新」按钮）', 'Checking GitHub updates…')) : null),

      st.progress ? h('div', { className: 'cfts-mt12' },
        h('div', { className: `cfts-alert ${st.progress.error ? 'cfts-alert-warn' : st.progress.done ? 'cfts-alert-ok' : 'cfts-alert-info'}` },
          `${st.progress.percent || 0}% · ${st.progress.error || st.progress.message || ''}`),
      ) : null,

      st.result ? h('div', { className: 'cfts-mt12', style: { padding: '10px 12px', border: '1px solid var(--dsw-alias-border-l1, #e5e7eb)', borderRadius: '8px' } },
        h('div', { className: 'cfts-row' },
          st.result.sha256Verified ? K.dotBadge(h, 'ok', L('SHA-256 校验通过', 'SHA-256 verified')) : K.dotBadge(h, 'warn', L('未匹配 SHA256 清单项', 'SHA256 not listed')),
          h('span', { className: 'cfts-small' }, st.result.assetName),
          !st.result.sha256Verified ? K.btn(h, { size: 'sm', kind: 'outline', disabled: downloading, onClick: () => vm.actions.runVerifyUpdate(st.result.assetName) }, L('重新校验 SHA-256', 'Re-verify SHA-256')) : null,
        ),
        h('div', { className: 'cfts-small cfts-mono cfts-mt8', style: { wordBreak: 'break-all' } }, st.result.filePath),
        st.result.extractedDir ? h('div', { className: 'cfts-small cfts-mono cfts-mt8', style: { wordBreak: 'break-all' } }, `${L('已解压目录', 'Extracted')}: ${st.result.extractedDir}`) : null,
        h('div', { className: 'cfts-row cfts-mt8' },
          copyButton(vm, st.result.filePath, L('复制文件路径', 'Copy path')),
          K.btn(h, { size: 'sm', onClick: () => vm.actions.openUpdateDir(st.result.filePath) }, L('打开所在目录', 'Open folder')),
          st.result.extractedDir ? K.btn(h, { size: 'sm', onClick: () => vm.actions.openUpdateDir(st.result.extractedDir) }, L('打开解压目录', 'Open extracted dir')) : null,
        ),
        h('div', { className: 'cfts-hint cfts-mt8' },
          st.result.extractedDir
            ? L('为避免损坏正在运行的程序，下载包不会自动覆盖当前安装文件。你可直接在「解压目录」中运行新版 CfTunnelStudio.exe（配置自动共享 ~/.cf-tunnel-studio），或确认后手动复制覆盖到安装目录。', 'To avoid corrupting a running app, packages are never auto-installed. Run the new CfTunnelStudio.exe from the extracted folder or copy files over manually.')
            : L('插件 .tgz 包不会自动安装或执行：可在 DSH 插件管理器中选择本地安装该 .tgz，或复制路径自行发布/安装。', 'Plugin .tgz is never auto-installed: pick it in DSH Plugin Manager local install, or install manually.')),
      ) : null,

      st.history && st.history.length ? h('div', { className: 'cfts-mt12' },
        h('div', { className: 'cfts-hint', style: { fontWeight: 600 } }, L('最近已下载的更新包（保存在本软件数据目录 updates 下）', 'Recently downloaded packages')),
        ...st.history.slice(0, 4).map((hItem, idx) => h('div', { className: 'cfts-between cfts-small cfts-mt8', key: `${hItem.filePath}-${idx}` },
          h('span', { className: 'cfts-mono', style: { wordBreak: 'break-all' } }, `${hItem.version} · ${hItem.assetName}${hItem.sha256Verified ? ' ✓' : ''}`),
          h('div', { className: 'cfts-row' },
            copyButton(vm, hItem.filePath, L('复制路径', 'Copy')),
            K.btn(h, { size: 'sm', kind: 'outline', onClick: () => vm.actions.openUpdateDir(hItem.filePath) }, L('打开', 'Open')),
          ),
        )),
      ) : null,
    )
  }

  function renderCloudflareLoginCard(h, vm) {
    const { L, s, u } = vm
    const st = s.cfLogin
    const running = Boolean(st && !st.done)
    return h('div', { className: 'cfts-card cfts-card-accent', 'data-cf-web-login': '1' },
      h('div', { className: 'cfts-between' },
        h('div', { className: 'cfts-card-title', style: { margin: 0 } }, L('网页一键登录 Cloudflare（免 API Token）', 'One-click Cloudflare Web Login (no API Token)')),
        st && st.done && !st.error
          ? K.dotBadge(h, 'ok', L('已获取本地证书', 'Certificate ready'))
          : running ? K.dotBadge(h, 'warn', L('等待网页授权…', 'Waiting for browser…')) : null,
      ),
      h('p', { className: 'cfts-card-desc cfts-mt8' },
        L('点击后自动打开 Cloudflare 官方登录网页 → 你在网页里登录并勾选授权域名 → 软件自动把签发的 cert.pem 下载到本软件隔离目录（绝不覆盖你原有的 ~/.cloudflared/cert.pem）。完成后即可直接用本地证书一键建隧道与自动配 DNS。',
          'Opens Cloudflare official login page -> sign in and pick your zone -> cert.pem downloads into this app\'s isolated folder (your own ~/.cloudflared/cert.pem is never overwritten). Then create tunnels & DNS with local cert directly.')),
      (!st || (st.done && st.error)) ? h('div', { className: 'cfts-row cfts-mt12' },
        K.btn(h, { kind: 'primary', disabled: Boolean(vm.busy), onClick: () => vm.actions.startWebLogin() }, st?.error ? L('重试网页登录', 'Retry web login') : L('一键打开网页登录 Cloudflare', 'Open Cloudflare web login')),
        h('span', { className: 'cfts-hint' }, L('或者继续使用下方 API Token / 导入 Tunnel Token', 'Or use API Token / Tunnel Token below')),
      ) : null,
      st && st.error ? h('div', { className: 'cfts-alert cfts-alert-warn cfts-mt12' }, st.error) : null,
      running ? h('div', { className: 'cfts-mt12' },
        h('div', { className: 'cfts-alert cfts-alert-info' }, st.message || L('正在启动登录流程…', 'Starting login…')),
        h('div', { className: 'cfts-row cfts-mt8' },
          st.loginUrl ? K.btn(h, { kind: 'primary', size: 'sm', onClick: () => vm.actions.openLoginUrl() }, L('打开登录链接（未自动弹出时点我）', 'Open login link')) : null,
          K.btn(h, { size: 'sm', kind: 'danger', onClick: () => vm.actions.cancelWebLogin() }, L('取消登录', 'Cancel login')),
        ),
        st.loginUrl ? h('div', { className: 'cfts-hint cfts-mono cfts-mt8', style: { wordBreak: 'break-all' } }, st.loginUrl) : null,
      ) : null,
      st && st.done && !st.error ? h('div', { className: 'cfts-mt12' },
        h('div', { className: 'cfts-alert cfts-alert-ok' }, st.message),
        s.localDetect?.certPem?.path ? h('div', { className: 'cfts-hint cfts-mono cfts-mt8' }, s.localDetect.certPem.path) : null,
        h('div', { className: 'cfts-row cfts-mt8' },
          K.btn(h, { kind: 'primary', size: 'sm', onClick: () => {
            u.tab('settings')
            setNotice({ kind: 'ok', title: L('本地证书已就绪', 'Local cert ready'), text: L('请在下方「用本地 cert.pem 一键新建隧道」中填入公网域名与本地端口后点击创建。', 'Fill domain & port in the local cert tunnel card below.') })
          } }, L('去用本地证书一键建隧道并配域名', 'Go create tunnel with local cert')),
          K.btn(h, { size: 'sm', disabled: Boolean(vm.busy), onClick: () => vm.actions.startWebLogin() }, L('重新登录（换账号/授权域名）', 'Re-login')),
        ),
      ) : null,
    )
  }

  // ---------------- Local auto-detect & existing credentials & external Agent integration ----------------
  function renderLocalDetectCard(h, vm) {
    const { L, s, u } = vm
    const d = s.localDetect
    const cd = s.certDraft
    const unimported = d ? d.credentialFiles.filter(c => !c.alreadyImported) : []
    return h('div', { className: 'cfts-card', 'data-local-detect': '1' },
      h('div', { className: 'cfts-between' },
        h('div', { className: 'cfts-card-title', style: { margin: 0 } }, L('本地自动检测与已有凭证', 'Local auto-detection & existing credentials')),
        h('div', { className: 'cfts-row' },
          (!d || !d.capabilities?.canCreateViaCertPem) ? K.btn(h, { size: 'sm', kind: 'primary', disabled: Boolean(vm.busy), onClick: () => { u.tab('auth'); vm.actions.startWebLogin() } }, L('网页一键登录 CF', 'Web login CF')) : null,
          K.btn(h, { size: 'sm', kind: d ? 'outline' : 'primary', disabled: Boolean(vm.busy), onClick: () => vm.actions.runLocalDetect() }, d ? L('重新检测', 'Re-scan') : L('立即检测本机凭证', 'Scan local credentials')),
        ),
      ),
      h('p', { className: 'cfts-hint cfts-mt8' },
        L('只读检测本机 cloudflared、~/.cloudflared/cert.pem（cloudflared login 证书）、本地已有隧道凭据 JSON 与 config.yml 规则及环境变量 Token 是否存在；绝不修改原文件，绝不回显密钥明文。', 'Read-only scan of local cloudflared, cert.pem, existing tunnel credential files and env token presence. Never modifies original files or exposes secret values.')),
      d ? h('div', { className: 'cfts-mt12' },
        h('div', { className: 'cfts-grid-2' },
          h('div', { className: 'cfts-small' }, L('cloudflared：', 'cloudflared: '), d.binary?.found ? `${d.binary.version}（${d.binary.path}）` : L('未找到', 'Not found')),
          h('div', { className: 'cfts-small' },
            L('cert.pem 本地证书：', 'cert.pem: '),
            d.certPem?.found ? (d.certPem.expired ? L('已过期（需重新 login）', 'Expired') : L('可用（可免 API Token 建隧道与配 DNS）', 'Usable')) : L('未找到', 'Not found'),
          ),
          h('div', { className: 'cfts-small' }, L('本地凭据文件：', 'Credential files: '), `${d.credentialFiles.length}（未导入 ${unimported.length}）`),
          h('div', { className: 'cfts-small' },
            L('环境变量 Token：', 'Env tokens: '),
            `API Token ${d.envTokens?.cloudflareApiToken ? L('已存在', 'present') : L('无', 'none')} / Tunnel Token ${d.envTokens?.tunnelToken ? L('已存在', 'present') : L('无', 'none')}`),
        ),
        d.certPem?.found ? h('div', { className: 'cfts-hint cfts-mt8 cfts-mono' }, d.certPem.path) : null,
        h('div', { className: 'cfts-alert cfts-alert-info cfts-mt12' }, d.hint || ''),

        d.capabilities?.canCreateViaCertPem ? h('div', { className: 'cfts-card cfts-mt12', style: { margin: 0 } },
          h('div', { className: 'cfts-card-title' }, L('用本地 cert.pem 一键新建隧道（无需 API Token）', 'Create tunnel via local cert.pem (no API Token)')),
          h('div', { className: 'cfts-grid-3' },
            K.field(h, L('隧道名称（可留空自动命名）', 'Tunnel name (optional)'), K.textInput(h, { value: cd.name, placeholder: 'my-local-tunnel', onInput: e => u.certDraft(prev => ({ ...prev, name: e.target.value })) })),
            K.field(h, L('首个公网域名（可选，填了即自动配 DNS）', 'First domain (optional)'), K.textInput(h, { value: cd.domain, placeholder: 'nas.example.com', onInput: e => u.certDraft(prev => ({ ...prev, domain: e.target.value })) })),
            K.field(h, L('本地端口（配合域名）', 'Local port'), K.textInput(h, { value: cd.port, placeholder: '5000', onInput: e => u.certDraft(prev => ({ ...prev, port: e.target.value.replace(/[^0-9]/g, '') })) })),
          ),
          h('div', { className: 'cfts-row cfts-mt8' },
            K.btn(h, {
              kind: 'primary', size: 'sm', disabled: Boolean(vm.busy),
              onClick: () => vm.actions.createWithCert(),
            }, L('一键创建隧道并自动上线', 'Create tunnel & go live')),
            h('span', { className: 'cfts-hint' }, L('提示：cert.pem 通常只对 cloudflared login 时选择的那个域名后缀（Zone）有 DNS 权限。', 'Note: cert.pem DNS permission is usually scoped to the zone selected during cloudflared login.')),
          ),
        ) : null,

        d.credentialFiles.length ? h('div', { className: 'cfts-mt12' },
          h('div', { className: 'cfts-card-title' }, L('本机已有隧道凭据（一键导入到本软件隔离目录）', 'Existing local credentials (import into isolated directory)')),
          h('div', { className: 'cfts-hint cfts-mt8' }, L('导入仅复制凭据并默认读取本机 config.yml 中的域名规则到本软件（绝不改动原 config.yml、不覆盖 DNS、不自动启动以免与原进程重复）。', 'Import copies credentials and rules only. Source files are untouched.')),
          ...d.credentialFiles.map(c => h('div', { className: 'cfts-between cfts-mt8', style: { padding: '8px 10px', border: '1px solid var(--dsw-alias-border-l1, #e5e7eb)', borderRadius: '8px' } },
            h('div', { className: 'cfts-small' },
              h('div', { className: 'cfts-mono' }, `${c.tunnelId.slice(0, 8)}…${c.tunnelId.slice(-4)}${c.tunnelName ? ` · ${c.tunnelName}` : ''}`),
              h('div', { className: 'cfts-hint' }, `${c.file}${c.configRuleCount ? ` · config.yml ${c.configRuleCount} 条域名规则` : ''}`),
            ),
            c.alreadyImported
              ? K.dotBadge(h, 'ok', L('已导入', 'Imported'))
              : K.btn(h, { size: 'sm', kind: 'primary', disabled: Boolean(vm.busy), onClick: () => vm.actions.importLocalCred(c.file) }, L('导入', 'Import')),
          )),
        ) : null,
      ) : null,
    )
  }

  function renderAgentIntegrationCard(h, vm) {
    const { L, s } = vm
    const info = s.agentInfo
    return h('div', { className: 'cfts-card', 'data-agent-integration': '1' },
      h('div', { className: 'cfts-between' },
        h('div', { className: 'cfts-card-title', style: { margin: 0 } }, L('各家 Agent / CLI 一键操作配置（标准 MCP / CLI）', 'One-click config by external Agents / CLIs (MCP & CLI)')),
        K.btn(h, { size: 'sm', disabled: Boolean(vm.busy), onClick: () => vm.actions.loadAgentInfo(true) }, L('刷新配置', 'Refresh')),
      ),
      h('p', { className: 'cfts-hint cfts-mt8' },
        L('本软件不内置大模型。Claude Code、Codex、Cursor、Gemini CLI 等外部 Agent 使用它们自己的模型，通过下方标准 MCP Server（stdio）或 CLI --json 调用即可完成本地检测、导入本地凭证与一键穿透；所有工具参数均不含密钥字段、不允许覆盖冲突 DNS。', 'No built-in LLM. External agents connect over standard MCP stdio or CLI --json using their own models. Tool inputs never accept secrets.')),
      info ? h('div', { className: 'cfts-mt12' },
        h('div', { className: 'cfts-small', style: { fontWeight: 600 } }, 'Claude Code 一键接入命令'),
        h('div', { className: 'cfts-row cfts-mt8' }, h('pre', { className: 'cfts-code', style: { flex: 1, margin: 0 } }, info.mcp.claudeAddCmd), copyButton(vm, info.mcp.claudeAddCmd, L('复制命令', 'Copy'))),
        h('div', { className: 'cfts-small cfts-mt12', style: { fontWeight: 600 } }, L('通用 MCP 配置 JSON（Claude Desktop / Cursor / 其它支持 mcpServers 的客户端）', 'Generic mcpServers JSON')),
        h('div', { className: 'cfts-row cfts-mt8' }, h('pre', { className: 'cfts-code', style: { flex: 1, margin: 0 } }, info.mcp.genericJson), copyButton(vm, info.mcp.genericJson, L('复制 JSON', 'Copy JSON'))),
        h('div', { className: 'cfts-small cfts-mt12', style: { fontWeight: 600 } }, 'Codex config.toml'),
        h('div', { className: 'cfts-row cfts-mt8' }, h('pre', { className: 'cfts-code', style: { flex: 1, margin: 0 } }, info.mcp.codexToml), copyButton(vm, info.mcp.codexToml, L('复制 TOML', 'Copy TOML'))),
        h('div', { className: 'cfts-small cfts-mt12', style: { fontWeight: 600 } }, L('CLI 一键调用（供脚本与 CLI Agent 使用，加 --json 机器可读）', 'CLI commands (use --json for machine-readable output)')),
        h('pre', { className: 'cfts-code cfts-mt8' }, info.cli.examples.join('\n')),
        h('div', { className: 'cfts-hint' }, L('MCP 可用工具：', 'MCP tools: ') + info.mcp.tools.map(t => t.name).join(', ')),
      ) : h('div', { className: 'cfts-hint cfts-mt12' }, L('正在加载接入配置…', 'Loading integration config…')),
    )
  }

  function renderSettingsTab(h, vm) {
    const { L, s, u, data } = vm
    const st = s.settingsDraft || data.settings || {}
    const set = patch => u.settingsDraft(prev => ({ ...(prev || st), ...(typeof patch === 'function' ? patch(prev) : patch) }))
    const a = s.autostart

    return h('div', null,
      renderLocalDetectCard(h, vm),
      renderAgentIntegrationCard(h, vm),
      renderUpdateCard(h, vm),

      h('div', { className: 'cfts-card' },
        h('div', { className: 'cfts-card-title' }, L('运行与传输设置', 'Runtime & transport settings')),
        h('div', { className: 'cfts-grid-3' },
          K.field(h, L('新隧道默认协议', 'Default tunnel protocol'), K.selectInput(h, { value: st.protocol || 'http2', options: [{ value: 'http2', label: 'HTTP/2（推荐）' }, { value: 'quic', label: 'QUIC' }, { value: 'auto', label: 'Auto' }], onChange: v => set({ protocol: v }) })),
          K.field(h, L('自定义 cloudflared 路径', 'Custom cloudflared path'), K.textInput(h, { value: st.cloudflaredPath || '', placeholder: L('留空自动查找或使用托管版本', 'Leave blank to auto-detect'), mono: true, onInput: e => set({ cloudflaredPath: e.target.value }) })),
          K.field(h, L('下载加速镜像（可选前缀）', 'Download mirror prefix (optional)'), K.textInput(h, { value: st.downloadMirror || '', placeholder: 'https://gh-proxy.com/', mono: true, onInput: e => set({ downloadMirror: e.target.value }) }), L('留空仅从 GitHub 官方下载并校验 Cloudflare 签名；网络受限时可显式配置镜像前缀', 'Official GitHub + signature verification by default; set mirror only if needed')),
        ),
        h('div', { className: 'cfts-row cfts-mt12', style: { gap: 18 } },
          K.checkbox(h, { checked: st.autoRestart !== false, onChange: v => set({ autoRestart: v }), label: L('开启看门狗自动重启（默认开启，带 60 秒启动宽限与 10 分钟 6 次熔断）', 'Enable watchdog auto-restart') }),
          K.checkbox(h, { checked: st.keepRunningOnUnload !== false, onChange: v => set({ keepRunningOnUnload: v }), label: L('关闭控制台 / 重载 DSH 插件时保持隧道后台运行', 'Keep tunnels running when closing UI / reloading DSH plugin') }),
        ),
        h('div', { className: 'cfts-row cfts-mt12' },
          K.btn(h, { kind: 'primary', disabled: Boolean(vm.busy), onClick: () => vm.actions.saveSettingsDraft() }, L('保存设置', 'Save settings')),
          K.btn(h, { disabled: Boolean(vm.busy), onClick: actionsInstall(vm) }, data.binary && data.binary.found ? L('重新下载/更新 cloudflared', 'Reinstall / update cloudflared') : L('一键安装 cloudflared', 'Install cloudflared')),
        ),
      ),

      vm.props.surface !== 'dsh'
        ? h('div', { className: 'cfts-card' },
          h('div', { className: 'cfts-between' },
            h('div', null,
              h('div', { className: 'cfts-card-title', style: { margin: 0 } }, L('Windows 开机自动启动', 'Launch at Windows sign-in')),
              h('div', { className: 'cfts-hint cfts-mt8' }, a && a.path ? a.path : L('开机登录后自动在后台启动管理台并拉起设为「自启」的隧道。', 'Automatically starts the tray app and auto-start tunnels at sign-in.'))),
            a
              ? K.btn(h, { kind: a.enabled ? 'danger' : 'outline', disabled: Boolean(vm.busy), onClick: () => vm.actions.toggleAutostart(!a.enabled) }, a.enabled ? L('已开启（点击关闭）', 'Enabled (disable)') : L('未开启（点击开启）', 'Enable'))
              : h('span', { className: 'cfts-hint' }, L('读取中…', 'Loading…')),
          ),
        )
        : h('div', { className: 'cfts-alert cfts-alert-info' },
          L('当前运行在 DSH 插件内：隧道随 DSH 启动拉起的策略由每条隧道的「随宿主自启（autoStart）」开关控制，已后台运行的隧道在插件重载时会默认保留。与独立软件共享同一数据目录时，两边不会重复拉起进程。', 'In DSH plugin mode, autoStart controls tunnel startup with DSH.')),

      h('div', { className: 'cfts-card' },
        h('div', { className: 'cfts-card-title' }, L('数据目录与双形态共享', 'Data directory & sharing')),
        h('div', { className: 'cfts-row' }, h('span', { className: 'cfts-mono' }, data.dataDir), copyButton(vm, data.dataDir, L('复制路径', 'Copy path'))),
        h('p', { className: 'cfts-hint cfts-mt8' },
          L('独立软件与 DSH 插件默认共用此目录（~/.cf-tunnel-studio）：域名映射、隧道列表和加密密钥互通；跨进程文件锁与 PID 命令行归属核验确保不会重复启动同一个隧道进程。密钥使用 Windows DPAPI（当前用户）或 AES-256-GCM（0600 权限）加密保存。', 'Standalone app and DSH plugin share this folder by default with cross-process locking.')),
      ),

      h('div', { className: 'cfts-card' },
        h('div', { className: 'cfts-card-title' }, L('配置备份、导入与诊断', 'Backup, import & diagnostics')),
        h('div', { className: 'cfts-row' },
          K.btn(h, { onClick: () => vm.actions.exportConfig() }, L('导出配置备份（不含密钥）', 'Export config backup (no secrets)')),
          K.btn(h, { onClick: () => vm.actions.exportDiagnostics() }, L('导出脱敏诊断包', 'Export redacted diagnostics')),
          K.btn(h, { onClick: () => vm.actions.copyDiagnosticsText() }, L('复制诊断摘要', 'Copy summary')),
        ),
        h('div', { className: 'cfts-mt12' },
          K.field(h, L('粘贴配置备份 JSON 进行导入（合并到现有配置，不覆盖已存在隧道）', 'Paste backup JSON to import (merges safely)'),
            K.textareaInput(h, { value: s.importText, placeholder: '{"app":"cf-tunnel-studio","tunnels":[...],"mappings":[...]}', onInput: e => u.importText(e.target.value) })),
          K.btn(h, { size: 'sm', className: 'cfts-mt8', disabled: Boolean(vm.busy) || !s.importText.trim(), onClick: () => vm.actions.importConfigText() }, L('导入配置', 'Import config')),
        ),
      ),

      h('div', { className: 'cfts-card' },
        h('div', { className: 'cfts-card-title' }, L('命令行速查', 'CLI cheat sheet')),
        h('pre', { className: 'cfts-code' }, [
          '# 查看状态 / 列出映射',
          'cf-tunnel status',
          'cf-tunnel list',
          '',
          '# 添加域名 → 本地端口映射并自动上线（自动新建或使用现有隧道）',
          'cf-tunnel add --domain app.example.com --port 8080 --new-tunnel my-tunnel',
          '',
          '# 临时快速隧道（免登录）',
          'cf-tunnel quick --port 3000',
        ].join('\n')),
      ),

      h('div', { className: 'cfts-card', 'data-companion-nav': 'dsh-tunnel-console' },
        h('div', { className: 'cfts-card-title' }, L('关联插件与快捷导航', 'Related plugin & quick navigation')),
        h('p', { className: 'cfts-hint', style: { margin: '0 0 8px' } },
          L('同一作者配套插件「DSH Tunnel Console（DSH 内网穿透控制台，npm: dsh-tunnel-console）」：专注把 DSH 自身的 Web 管理界面一键穿透到公网（Cloudflare / ZeroNews），并提供短码登录、临时分享链接与设备配对。本插件（npm: cft-studio-dsh）面向任意本地或局域网端口到指定公网域名的映射，两者互补、互不改写对方的隧道配置。',
            'Companion plugin by the same author: DSH Tunnel Console (npm: dsh-tunnel-console) exposes the DSH Web UI itself via Cloudflare / ZeroNews with access codes and pairing, while CF Tunnel Studio (npm: cft-studio-dsh) maps any local or LAN port to a public domain. They complement each other without rewriting each other\'s tunnel config.')),
        h('div', { className: 'cfts-row' },
          vm.props.surface === 'dsh' && typeof vm.props.openCompanionSettings === 'function'
            ? K.btn(h, { kind: 'primary', size: 'sm', onClick: () => vm.props.openCompanionSettings('tunnel-console') }, L('一键打开 DSH 内网穿透控制台设置', 'Open Tunnel Console settings'))
            : null,
          K.btn(h, { size: 'sm', onClick: () => vm.props.openExternal('https://github.com/donttemos/dsh-tunnel-console') }, 'GitHub: dsh-tunnel-console'),
          K.btn(h, { size: 'sm', onClick: () => vm.props.openExternal('https://www.npmjs.com/package/dsh-tunnel-console') }, 'npm: dsh-tunnel-console'),
        ),
      ),
    )
  }

  // ---------------- Detail box (logs / config preview / ingress result) ----------------
  function renderDetailBox(h, vm) {
    const box = vm.s.detailBox
    if (!box) return null
    return h('div', { className: 'cfts-card cfts-card-accent', key: 'detail-box' },
      h('div', { className: 'cfts-between' },
        h('strong', null, box.title),
        h('div', { className: 'cfts-row' },
          box.text ? copyButton(vm, box.text, vm.L('复制内容', 'Copy content')) : null,
          box.download ? K.btn(h, { size: 'sm', onClick: box.download }, vm.L('下载文件', 'Download')) : null,
          box.reload ? K.btn(h, { size: 'sm', onClick: box.reload }, vm.L('刷新', 'Refresh')) : null,
          K.btn(h, { size: 'sm', onClick: () => vm.u.detailBox(null) }, '✕'),
        ),
      ),
      box.loading ? h('div', { className: 'cfts-hint cfts-mt12' }, vm.L('加载中…', 'Loading…')) : null,
      box.lines ? h('pre', { className: 'cfts-code cfts-mt12' }, box.lines.length ? box.lines.join('\n') : vm.L('（暂无日志输出）', '(No log output yet)')) : null,
      box.text ? h('pre', { className: 'cfts-code cfts-mt12' }, box.text) : null,
      box.extra ? h('div', { className: 'cfts-hint cfts-mt8' }, box.extra) : null,
    )
  }

  // ---------------- Root component (ONLY place hooks are used) ----------------
  function StudioApp(props) {
    const R = props.rt || props
    const h = (type, p, ...kids) => R.h(type, p, ...kids)
    h.__mini = props.surface !== 'dsh'
    const api = props.api
    const initialLang = props.initialLang || (typeof navigator !== 'undefined' && /^en/i.test(navigator.language || '') ? 'en' : 'zh')

    const [tab, setTab] = R.useState(props.initialTab || 'mappings')
    const [lang, setLang] = R.useState(initialLang)
    const [theme, setTheme] = R.useState('auto')
    const [data, setData] = R.useState(null)
    const [loading, setLoading] = R.useState(true)
    const [autoRefresh, setAutoRefresh] = R.useState(true)
    const [busy, setBusy] = R.useState('')
    const [notice, setNotice] = R.useState(null)
    const [query, setQuery] = R.useState('')
    const [tunnelFilter, setTunnelFilter] = R.useState('')
    const [wizard, setWizard] = R.useState(() => emptyWizard(null))
    const [showWizardAdv, setShowWizardAdv] = R.useState(false)
    const [mappingDraft, setMappingDraft] = R.useState(null)
    const [tunnelDraft, setTunnelDraft] = R.useState(null)
    const [profileEditor, setProfileEditor] = R.useState(null)
    const [authForm, setAuthForm] = R.useState({ apiToken: '', accountId: '', verify: true })
    const [quickForm, setQuickForm] = R.useState({ targetPort: '', targetHost: '127.0.0.1', scheme: 'http' })
    const [confirmState, setConfirmState] = R.useState(null)
    const [portsPanel, setPortsPanel] = R.useState(null)
    const [cfTunnels, setCfTunnels] = R.useState(null)
    const [detailBox, setDetailBox] = R.useState(null)
    const [settingsDraft, setSettingsDraft] = R.useState(null)
    const [autostart, setAutostart] = R.useState(null)
    const [importText, setImportText] = R.useState('')
    const [trackingJob, setTrackingJob] = R.useState(null)
    const [jobProgress, setJobProgress] = R.useState(null)
    const [showTokens, setShowTokens] = R.useState({})
    const [probeResults, setProbeResults] = R.useState({})
    const [localDetect, setLocalDetect] = R.useState(null)
    const [agentInfo, setAgentInfo] = R.useState(null)
    const [certDraft, setCertDraft] = R.useState({ name: '', domain: '', port: '' })
    const [cfLogin, setCfLogin] = R.useState(null)
    const [updateState, setUpdateState] = R.useState({ info: null, assetName: '', jobId: '', progress: null, result: null, history: [], checkError: '' })
    const refreshLock = R.useRef(false)
    const busyRef = R.useRef(false)

    const L = (zh, en) => (lang === 'zh' ? zh : en)

    const refresh = async (showSpinner = false, silent = false) => {
      if (refreshLock.current) return null
      refreshLock.current = true
      if (showSpinner) setLoading(true)
      try {
        const snap = await api('status', { detail: false })
        setData(snap)
        // Initialize wizard default selection once real profiles arrive.
        setWizard(prev => {
          if (prev.tunnelChoice === '__new__' && snap.profiles && snap.profiles.length) return { ...prev, tunnelChoice: snap.profiles[0].id }
          return prev
        })
        if (!silent) setNotice(prev => (prev && prev.kind === 'error' && prev.transient ? null : prev))
        return snap
      } catch (e) {
        if (!silent || !data) {
          setNotice({ kind: 'error', title: L('无法连接后端服务', 'Cannot reach backend'), lines: [K.errText(e)], transient: true })
        }
        return null
      } finally {
        if (showSpinner) setLoading(false)
        refreshLock.current = false
      }
    }

    R.useEffect(() => {
      void refresh(true, false)
      api('getAutostart').then(a => setAutostart(a)).catch(() => setAutostart({ supported: false, enabled: false }))
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    R.useEffect(() => {
      if (!autoRefresh) return undefined
      const timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return
        void refresh(false, true)
      }, 4000)
      return () => clearInterval(timer)
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [autoRefresh])

    R.useEffect(() => {
      if (!trackingJob) return undefined
      let stopped = false
      const tick = async () => {
        try {
          const res = await api('getJob', { jobId: trackingJob })
          if (stopped || !res || !res.job) return
          const j = res.job
          setJobProgress({ percent: j.percent || 0, message: j.message, done: j.done, error: j.error })
          if (j.done) {
            setTrackingJob(null)
            await refresh(false, true)
            setNotice(j.error
              ? { kind: 'error', title: L('后台任务失败', 'Background task failed'), lines: [j.error] }
              : { kind: 'ok', title: L('任务完成', 'Task completed'), text: j.message })
            setTimeout(() => setJobProgress(null), 1200)
          }
        } catch (e) { void e }
      }
      void tick()
      const timer = setInterval(tick, 1100)
      return () => { stopped = true; clearInterval(timer) }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [trackingJob])

    R.useEffect(() => {
      const activeJobId = cfLogin && !cfLogin.done ? cfLogin.jobId : ''
      if (!activeJobId) return undefined
      let stopped = false
      const tick = async () => {
        try {
          const res = await api('getJob', { jobId: activeJobId })
          if (stopped || !res || !res.job) return
          const j = res.job
          setCfLogin(prev => prev && prev.jobId === activeJobId
            ? { ...prev, loginUrl: j.loginUrl || prev.loginUrl || '', message: j.message || prev.message, done: Boolean(j.done), error: j.error || '' }
            : prev)
          if (j.done) {
            await refresh(false, true)
            try { const d = await api('detectLocalEnvironment', {}); if (!stopped) setLocalDetect(d) } catch {}
            if (!stopped) {
              setNotice(j.error
                ? { kind: 'error', title: L('Cloudflare 网页登录未完成', 'Cloudflare web login did not complete'), lines: String(j.error).split('\n').filter(Boolean) }
                : { kind: 'ok', title: L('Cloudflare 网页登录成功', 'Cloudflare web login succeeded'), text: j.message })
            }
          }
        } catch {}
      }
      void tick()
      const timer = setInterval(tick, 1000)
      return () => { stopped = true; clearInterval(timer) }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cfLogin ? cfLogin.jobId : '', cfLogin ? cfLogin.done : false])

    R.useEffect(() => {
      if (tab !== 'settings' && tab !== 'auth') return
      if (!localDetect) void api('detectLocalEnvironment', {}).then(setLocalDetect).catch(() => {})
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tab])

    R.useEffect(() => {
      if (tab !== 'settings' || agentInfo) return
      void api('getAgentIntegration', {}).then(setAgentInfo).catch(() => {})
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tab])

    R.useEffect(() => {
      if (tab !== 'settings') return
      void api('listUpdateDownloads', {}).then(list => u.updateState(prev => ({ ...prev, history: Array.isArray(list) ? list : [] }))).catch(() => {})
      if (updateState.info || updateState.checkError) return
      void api('checkUpdate', { force: false }).then(r => {
        setUpdateState(prev => ({ ...prev, info: r, assetName: prev.assetName || r.recommendedAssetName || '', checkError: '' }))
      }).catch(e => {
        setUpdateState(prev => ({ ...prev, checkError: K.errText(e) }))
      })
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tab])

    R.useEffect(() => {
      const jobId = updateState && updateState.jobId
      if (!jobId) return undefined
      let stopped = false
      const tick = async () => {
        try {
          const res = await api('getJob', { jobId })
          if (stopped || !res || !res.job) return
          const j = res.job
          setUpdateState(prev => prev.jobId !== jobId ? prev : {
            ...prev,
            progress: { percent: j.percent || 0, message: j.message || '', done: Boolean(j.done), error: j.error || '' },
            ...(j.done && !j.error ? { result: j.result || null } : {}),
          })
          if (j.done) {
            try {
              const list = await api('listUpdateDownloads', {})
              if (!stopped) setUpdateState(prev => ({ ...prev, history: Array.isArray(list) ? list : [] }))
            } catch {}
            if (!stopped) {
              setNotice(j.error
                ? { kind: 'error', title: L('更新包下载未完成', 'Update download failed'), lines: [j.error] }
                : { kind: 'ok', title: L('更新包已就绪', 'Update package ready'), text: j.message || L('已下载并校验完成', 'Downloaded and verified') })
            }
          }
        } catch {}
      }
      void tick()
      const timer = setInterval(tick, 1000)
      return () => { stopped = true; clearInterval(timer) }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [updateState ? updateState.jobId : ''])

    R.useEffect(() => {
      const loc = props.locale
      if (!loc || typeof loc.subscribe !== 'function') return undefined
      return loc.subscribe(() => {
        try {
          const snap = loc.getSnapshot?.() || loc.getLocale?.() || {}
          const active = String(snap.active || '').toLowerCase()
          if (active.startsWith('zh')) setLang('zh')
          else if (active.startsWith('en')) setLang('en')
        } catch {}
      })
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    const run = async (label, fn, opts = {}) => {
      if ((busyRef.current || busy) && !opts.allowDuringBusy) return null
      busyRef.current = true
      setBusy(label)
      setNotice(null)
      try {
        const res = await fn()
        if (opts.reload !== false) await refresh(false, true)
        return res
      } catch (e) {
        let msg = K.errText(e)
        if (/429/.test(msg) && (label === 'quickStart' || /快速|quick/i.test(msg))) {
          msg += '\n' + L('提示：Cloudflare 匿名快速隧道对当前 IP 限流，建议稍后重试或改用绑定自有域名的「域名端口映射」。', 'Tip: trycloudflare rate-limited this IP. Retry later or use your own domain mapping.')
        }
        setNotice({ kind: 'error', title: L('操作未完成', 'Operation failed'), lines: msg.split('\n').filter(Boolean) })
        return null
      } finally {
        busyRef.current = false
        setBusy('')
      }
    }

    const busyLabelMap = {
      installBinary: L('正在下载安装 cloudflared…', 'Installing cloudflared…'),
      cfWebLogin: L('正在启动 Cloudflare 网页登录…', 'Starting Cloudflare web login…'),
      saveMapping: L('正在保存并同步端口映射…', 'Saving & syncing mapping…'),
      createTunnel: L('正在创建/导入隧道…', 'Creating/importing tunnel…'),
      applyTunnel: L('正在同步 Cloudflare ingress 与 DNS…', 'Syncing Cloudflare ingress & DNS…'),
      saveAuth: L('正在验证并保存 API Token…', 'Verifying & saving API Token…'),
      testAuth: L('正在测试 Cloudflare 连接…', 'Testing Cloudflare connection…'),
      startTunnel: L('正在启动隧道进程…', 'Starting tunnel…'),
      stopTunnel: L('正在停止隧道进程…', 'Stopping tunnel…'),
      restartTunnel: L('正在重启隧道进程…', 'Restarting tunnel…'),
      deleteTunnel: L('正在移除隧道…', 'Removing tunnel…'),
      quickPublish: L('正在执行穿透上线流程…', 'Publishing tunnel mapping…'),
    }

    const summarizeApply = (res) => {
      if (!res) return []
      const lines = []
      const conflictHosts = []
      for (const d of res.dnsResults || []) {
        if (d.status === 'created') lines.push(L(`${d.hostname}：DNS CNAME 已配置`, `${d.hostname}: DNS CNAME configured`))
        else if (d.status === 'updated' || d.status === 'unchanged') lines.push(L(`${d.hostname}：DNS CNAME 已指向本隧道`, `${d.hostname}: CNAME points to this tunnel`))
        else if (d.status === 'conflict') { conflictHosts.push(d.hostname); lines.push(L(`${d.hostname}：${d.message || 'DNS 记录冲突未覆盖'}`, `${d.hostname}: DNS conflict not overwritten`)) }
        else if (d.status === 'manual') lines.push(L(`${d.hostname}：需手动添加 CNAME → ${res.cnameTarget}`, `${d.hostname}: add manual CNAME → ${res.cnameTarget}`))
        else if (d.status === 'error') lines.push(L(`${d.hostname}：DNS 配置失败 — ${d.message}`, `${d.hostname}: DNS failed — ${d.message}`))
      }
      for (const w of res.warnings || []) {
        if (conflictHosts.some(hh => String(w).includes(hh))) continue // dedupe conflict text already in lines
        lines.push(L(`注意：${w}`, `Note: ${w}`))
      }
      if (res.restarted) lines.push(L('隧道配置已变更，已自动重启生效。', 'Tunnel config changed; restarted to apply.'))
      if (res.started) lines.push(L('隧道已自动启动。', 'Tunnel started automatically.'))
      return lines
    }

    const conflictsKeepOpen = res => {
      const d = (res && res.apply && res.apply.dnsResults) || []
      return d.some(x => x.status === 'conflict' || x.status === 'manual' || x.status === 'error')
    }

    const actions = {
      refresh: () => refresh(true, false),
      copy: async text => {
        try {
          if (props.copyText) await props.copyText(text)
          else if (typeof navigator !== 'undefined' && navigator.clipboard) await navigator.clipboard.writeText(String(text))
          setNotice({ kind: 'ok', title: L('已复制到剪贴板', 'Copied to clipboard'), text: String(text).slice(0, 120) })
        } catch (e) {
          setNotice({ kind: 'warn', title: L('复制失败，请手动选择复制', 'Copy failed'), text: String(text).slice(0, 200) })
        }
      },
      installBinary: force => {
        void run('installBinary', async () => {
          const r = await api('installBinary', { force: Boolean(force) })
          if (r && r.jobId) {
            setJobProgress({ percent: 1, message: L('开始下载 cloudflared…', 'Starting download…'), done: false })
            setTrackingJob(r.jobId)
          }
          return r
        }, { reload: true })
      },

      quickPublish: overwriteDns => {
        const w = wizard
        if (!data || !data.binary || !data.binary.found) {
          setNotice({
            kind: 'warn',
            title: L('需要先安装 cloudflared（尚未创建隧道或映射）', 'cloudflared is required first'),
            text: L('点击下方按钮自动下载到数据目录并校验签名（无需管理员权限）。安装完成后再次点击「创建映射并上线」即可，当前填写的域名和端口已为您保留。', 'Click below to download cloudflared into the data directory, then publish again. Your form input is preserved.'),
            action: { kind: 'primary', label: L('一键下载安装 cloudflared', 'Download & install cloudflared'), run: () => actions.installBinary(false) },
          })
          return
        }
        if (!w.domain.trim() || !w.port) {
          setNotice({ kind: 'warn', title: L('请填写完整', 'Missing fields'), text: L('请至少填写公网域名和本地端口。', 'Enter both a domain and a local port.') })
          return
        }
        void run('quickPublish', async () => {
          setJobProgress({ percent: 10, message: L('准备隧道通道…', 'Preparing tunnel…'), done: false })
          let profileId = w.tunnelChoice
          const noProfiles = !data || !data.profiles || !data.profiles.length
          if (!profileId || profileId === '__new__' || noProfiles) {
            setJobProgress({ percent: 20, message: L('正在通过 Cloudflare API 创建隧道…', 'Creating Cloudflare tunnel…'), done: false })
            const created = await api('createTunnel', {
              source: 'new',
              name: w.newTunnelName || '',
              protocol: w.protocol || 'http2',
              autoStart: true,
              start: false,
              apply: false,
            })
            profileId = created.profile.id
            await refresh(false, true)
          }
          setJobProgress({ percent: 45, message: L('正在写入 DNS CNAME 与隧道 ingress…', 'Syncing DNS CNAME and ingress…'), done: false })
          const res = await api('upsertMapping', {
            mapping: {
              tunnelId: profileId,
              hostname: w.domain.trim(),
              targetPort: Number(w.port),
              targetHost: (w.targetHost || '127.0.0.1').trim(),
              scheme: w.scheme,
              path: w.path || '',
              label: w.label || '',
              noTLSVerify: Boolean(w.noTLSVerify),
            },
            overwriteDns: overwriteDns || Boolean(w.overwriteDns),
            apply: true,
            startIfStopped: true,
          })
          setJobProgress({ percent: 95, message: L('正在汇总配置结果…', 'Summarizing results…'), done: false })

          const lines = summarizeApply(res.apply)
          const m = res.mapping || {}
          const prof = (data.profiles || []).find(p => p.id === profileId) || {}
          const cnameTarget = m.cnameTarget || res.apply?.cnameTarget || (prof.tunnelId ? `${prof.tunnelId}.cfargotunnel.com` : '')
          if (m.scheme === 'http' || m.scheme === 'https') lines.unshift(`${L('公网地址', 'Public URL')}：${m.publicUrl || ('https://' + w.domain)}`)

          const makeRetryAction = label => ({
            label,
            kind: 'outline',
            run: () => {
              void run('retryApply', async () => {
                const r = await api('applyTunnel', { profileId, overwriteDns: overwriteDns || Boolean(w.overwriteDns), startIfStopped: true })
                const stillConflict = (r.dnsResults || []).some(x => x.status === 'conflict')
                const stillManual = (r.dnsResults || []).some(x => x.status === 'manual' || x.status === 'error') || (r.warnings || []).length > 0
                setNotice({
                  kind: stillConflict || stillManual ? 'warn' : 'ok',
                  title: stillConflict ? L('仍有 DNS 冲突未解决', 'DNS conflicts remain') : (stillManual ? L('已重试同步，仍有待完成项', 'Retried with remaining manual steps') : L('重新同步完成，配置已生效', 'Re-sync complete')),
                  lines: summarizeApply(r),
                })
                return r
              })
            },
          })

          if (res.applyError) {
            setNotice({
              kind: 'warn',
              title: L('映射已保存，但同步/启动未完成（可直接重试）', 'Mapping saved; sync/start incomplete'),
              lines: [res.applyError, ...lines],
              action: {
                kind: 'primary',
                label: L('重新同步并启动隧道', 'Retry sync & start tunnel'),
                run: makeRetryAction(L('重试中…', 'Retrying…')).run,
              },
            })
          } else {
            const dnsList = (res.apply && res.apply.dnsResults) || []
            const conflicts = dnsList.filter(d => d.status === 'conflict')
            const needsManual = dnsList.some(d => d.status === 'manual' || d.status === 'error')
            const nonConflictWarnings = (res.apply?.warnings || []).filter(w => !conflicts.some(c => w.includes(c.hostname)))
            const incomplete = needsManual || nonConflictWarnings.length > 0 || Boolean(res.apply && res.apply.remoteSkipped)
            const manualStep = L(
              `下一步请手动完成公网接入：${m.hostname} 添加 DNS CNAME 指向 ${cnameTarget}（开启代理），若为纯 Token/Dashboard 托管隧道还需在 Cloudflare Dashboard → Tunnels → Public Hostname 添加 ${m.hostname} → ${m.service}。`,
              `Manual step: create CNAME ${m.hostname} → ${cnameTarget} (proxied) and, for token/Dashboard tunnels, add Public Hostname ${m.hostname} → ${m.service} in Cloudflare Dashboard.`
            )
            setNotice({
              kind: conflicts.length || incomplete ? 'warn' : 'ok',
              title: conflicts.length
                ? L('映射已保存，但 DNS 存在冲突未覆盖', 'Mapping saved, DNS conflicts not overwritten')
                : incomplete
                  ? L('映射与隧道已保存，但公网域名尚未配通', 'Mapping saved, public domain not yet wired')
                  : L('映射已上线！', 'Mapping is live!'),
              lines: incomplete ? [manualStep, ...lines] : lines,
              action: conflicts.length
                ? {
                  label: L('确认风险：覆盖本隧道冲突 DNS 并重新同步', 'Overwrite conflicting DNS & re-sync'),
                  kind: 'danger',
                  run: () => {
                    void run('retryApply', async () => {
                      const r = await api('applyTunnel', { profileId, overwriteDns: true, startIfStopped: true })
                      const stillConflict = (r.dnsResults || []).some(x => x.status === 'conflict')
                      setNotice({ kind: stillConflict ? 'warn' : 'ok', title: stillConflict ? L('仍有 DNS 冲突未解决', 'DNS conflicts remain') : L('DNS 已覆盖并完成同步', 'DNS overwritten & synced'), lines: summarizeApply(r) })
                      return r
                    })
                  },
                }
                : incomplete
                  ? { kind: 'outline', label: L('去配置 API Token 自动同步', 'Configure API Token for auto-sync'), run: () => u.tab('auth') }
                  : undefined,
            })
          }
          setWizard(prev => ({ ...prev, port: (res.applyError || conflictsKeepOpen(res)) ? prev.port : '', tunnelChoice: profileId }))
          setTimeout(() => setJobProgress(null), 800)
        })
      },

      openMappingEditor: (mode, existing, preset = {}) => {
        if (mode === 'new') {
          const defaultTunnel = preset.tunnelId || (data && data.profiles[0] && data.profiles[0].id) || ''
          setMappingDraft({ ...defaultMappingDraft(defaultTunnel), domain: preset.domain || '', hostname: preset.hostname || preset.domain || '', targetPort: preset.targetPort || '', targetHost: preset.targetHost || '127.0.0.1', label: preset.label || '' })
        } else if (existing) {
          setMappingDraft({
            ...cleanMappingFields(existing),
            targetPort: String(existing.targetPort),
            connectTimeout: existing.connectTimeout ? String(existing.connectTimeout) : '',
            overwriteDns: false,
            startIfStopped: false,
          })
        }
      },

      saveMappingDraft: () => {
        const d = mappingDraft
        if (!d) return
        void run('saveMapping', async () => {
          const res = await api('upsertMapping', {
            mapping: { ...cleanMappingFields(d), id: d.id || undefined, targetPort: Number(d.targetPort), connectTimeout: Number(d.connectTimeout || 0) },
            overwriteDns: Boolean(d.overwriteDns),
            apply: true,
            startIfStopped: Boolean(d.startIfStopped),
          })
          const m = res.mapping || {}
          setMappingDraft(null)
          setConfirmState(null)
          if (res.applyError) {
            setNotice({
              kind: 'warn', title: L('映射已保存，但云端同步未完成', 'Saved, but cloud sync did not complete'),
              lines: [res.applyError, ...(res.apply ? summarizeApply(res.apply) : [])],
              action: {
                kind: 'primary', label: L('重试同步并启动', 'Retry sync & start'),
                run: () => { void run('retryApply', () => api('applyTunnel', { profileId: m.tunnelId, overwriteDns: Boolean(d.overwriteDns), startIfStopped: true }).then(r => { setNotice({ kind: 'ok', title: L('重新同步已执行', 'Re-sync finished'), lines: summarizeApply(r) }); return r })) },
              },
            })
          } else {
            const dnsList = (res.apply && res.apply.dnsResults) || []
            const conflicts = dnsList.filter(x => x.status === 'conflict')
            const incomplete = dnsList.some(x => x.status === 'manual' || x.status === 'error') || ((res.apply?.warnings || []).filter(w => !conflicts.some(c => w.includes(c.hostname))).length > 0)
            setNotice({
              kind: conflicts.length || incomplete ? 'warn' : 'ok',
              title: conflicts.length ? L('已保存（存在 DNS 冲突项）', 'Saved with DNS conflicts') : incomplete ? L('映射已保存，公网尚需手动 DNS/ingress 配置', 'Saved; manual DNS/ingress steps remain') : L('映射配置已保存并同步', 'Mapping saved and synced'),
              lines: [m.publicUrl ? `${m.publicUrl} → ${m.service}` : `${m.hostname} → ${m.service}`, ...summarizeApply(res.apply)],
              action: conflicts.length ? {
                label: L('覆盖本隧道冲突 DNS 并重试同步', 'Overwrite conflicting DNS & retry'),
                kind: 'danger',
                run: () => {
                  void run('retryApply', async () => {
                    const r = await api('applyTunnel', { profileId: m.tunnelId, overwriteDns: true, startIfStopped: Boolean(d.startIfStopped) })
                    const stillConflict = (r.dnsResults || []).some(x => x.status === 'conflict')
                    setNotice({ kind: stillConflict ? 'warn' : 'ok', title: stillConflict ? L('仍有 DNS 冲突未解决', 'DNS conflicts remain') : L('重新同步完成', 'Re-sync complete'), lines: summarizeApply(r) })
                    return r
                  })
                },
              } : incomplete ? { kind: 'outline', label: L('去配置 API Token 自动同步', 'Configure API Token'), run: () => u.tab('auth') } : undefined,
            })
          }
        })
      },

      toggleMapping: m => {
        void run('toggleMapping', async () => {
          const res = await api('upsertMapping', { mapping: { ...cleanMappingFields(m), enabled: !m.enabled }, apply: true })
          setNotice({
            kind: res.applyError ? 'warn' : 'ok',
            title: m.enabled ? L('已停用该映射', 'Mapping disabled') : L('已启用该映射', 'Mapping enabled'),
            lines: res.applyError ? [res.applyError] : (m.enabled ? [L('对应 ingress 规则已移除（DNS 记录保留以便下次启用）', 'Ingress rule removed (DNS kept for re-enable).')] : summarizeApply(res.apply)),
          })
        })
      },

      confirmDeleteMapping: c => {
        void run('deleteMapping', async () => {
          const res = await api('deleteMapping', { id: c.id, removeDns: Boolean(c.removeDns), sync: true })
          setConfirmState(null)
          setMappingDraft(null)
          setNotice({ kind: res.warnings && res.warnings.length ? 'warn' : 'ok', title: L('映射已删除', 'Mapping removed'), lines: (res.warnings || []) })
        })
      },

      testPublic: m => {
        setProbeResults(prev => ({ ...prev, [m.id]: { loading: true } }))
        api('testPublicUrl', { hostname: m.hostname, url: m.scheme === 'http' || m.scheme === 'https' ? m.publicUrl : '' })
          .then(r => {
            const text = r.hint || (r.status ? `HTTP ${r.status} · ${r.latencyMs} ms` : '')
            setProbeResults(prev => ({ ...prev, [m.id]: { loading: false, ok: Boolean(r.ok), text: `${r.status ? `HTTP ${r.status} · ` : ''}${r.latencyMs !== undefined ? `${r.latencyMs} ms · ` : ''}${text}` } }))
          })
          .catch(e => setProbeResults(prev => ({ ...prev, [m.id]: { loading: false, ok: false, text: K.errText(e) } })))
      },

      loadPorts: async () => {
        setPortsPanel({ loading: true, items: [] })
        try {
          const r = await api('discoverPorts')
          setPortsPanel({ loading: false, items: r.ports || [] })
        } catch (e) {
          setPortsPanel({ loading: false, items: [], error: K.errText(e) })
        }
      },

      tunnelAction: (action, profileId) => {
        const names = { startTunnel: L('启动隧道', 'Start tunnel'), stopTunnel: L('停止隧道', 'Stop tunnel'), restartTunnel: L('重启隧道', 'Restart tunnel') }
        void run(action, async () => {
          setJobProgress({ percent: 0, message: `${names[action]}…`, done: false })
          try {
            await api(action, { id: profileId })
            await refresh(false, true)
            const snap = data // refreshed below via fresh call
            void snap
            const latest = await api('status', { detail: false })
            const p = latest.profiles.find(x => x.id === profileId)
            const rt = (p && p.runtime) || {}
            setNotice(rt.state === 'error'
              ? { kind: 'error', title: L('隧道启动后异常', 'Tunnel reported an error'), lines: [rt.lastError || rt.message || '请查看日志排查'] }
              : { kind: 'ok', title: `${names[action]} · ${p ? p.name : ''}`, text: rt.state === 'running' ? L('已连接 Cloudflare 边缘', 'Connected to Cloudflare edge') : (rt.message || L('指令已执行', 'Done')) })
          } finally {
            setTimeout(() => setJobProgress(null), 600)
          }
        })
      },

      applyProfile: (profileId, overwriteDns) => {
        void run('applyTunnel', async () => {
          setJobProgress({ percent: 0, message: L('正在同步 Cloudflare ingress 与 DNS…', 'Syncing ingress and DNS…'), done: false })
          try {
            const r = await api('applyTunnel', { profileId, overwriteDns: Boolean(overwriteDns) })
            const conflicts = (r.dnsResults || []).filter(x => x.status === 'conflict')
            setNotice({
              kind: conflicts.length || r.warnings.length ? 'warn' : 'ok',
              title: conflicts.length ? L('同步完成，部分 DNS 记录冲突未覆盖', 'Synced with DNS conflicts') : (r.warnings && r.warnings.length ? L('同步完成（有提示）', 'Synced with notes') : L('Cloudflare 配置同步完成', 'Cloudflare sync complete')),
              lines: summarizeApply(r),
              action: conflicts.length && !overwriteDns ? { label: L('覆盖本隧道全部冲突 DNS 后重新同步', 'Overwrite all conflicting DNS on this tunnel & re-sync'), kind: 'danger', run: () => actions.applyProfile(profileId, true) } : undefined,
            })
          } finally {
            setTimeout(() => setJobProgress(null), 600)
          }
        })
      },

      submitTunnelDraft: () => {
        const d = tunnelDraft
        if (!d) return
        void run('createTunnel', async () => {
          let params
          if (d.source === 'new') params = { source: 'new', name: d.name, protocol: d.protocol, start: false, apply: false }
          else if (d.source === 'adopt') params = { source: 'adopt', tunnelId: d.tunnelId, name: d.name, protocol: d.protocol, importExisting: d.importExisting !== false }
          else params = { source: 'token', tunnelToken: d.tunnelToken, name: d.name, protocol: d.protocol, preferMode: d.preferMode || 'token' }

          const created = await api('createTunnel', params)
          let startErr = ''
          const shouldStart = d.source === 'token' ? d.startNow === true : d.startNow !== false
          if (shouldStart) {
            try { await api('startTunnel', { id: created.profile.id }) } catch (e) { startErr = K.errText(e) }
          }
          setTunnelDraft(null)
          const warnings = [...(created.warnings || []), startErr]
          setNotice({ kind: warnings.length ? 'warn' : 'ok', title: L(`隧道「${created.profile.name}」已添加`, `Tunnel "${created.profile.name}" added`), lines: warnings })
        })
      },

      loadCfTunnels: async () => {
        setCfTunnels({ loading: true, items: [] })
        try {
          const r = await api('listCloudflareTunnels', {})
          setCfTunnels({ loading: false, items: r.tunnels || [] })
        } catch (e) {
          setCfTunnels({ loading: false, items: [], error: K.errText(e) })
        }
      },

      adoptSpecificTunnel: t => {
        void run('adoptTunnel', async () => {
          const created = await api('createTunnel', { source: 'adopt', tunnelId: t.id, name: t.name, protocol: (data.settings && data.settings.protocol) || 'http2', importExisting: true })
          setTunnelDraft(null)
          setCfTunnels(null)
          setNotice({ kind: 'ok', title: L(`已接管隧道「${created.profile.name}」`, 'Tunnel adopted'), text: L('原有域名规则已保留在自定义规则中，可直接添加新映射后点「应用并同步」，或点击「导入已有规则」把原规则转成可编辑映射。', 'Existing ingress rules were preserved.') })
        })
      },

      importIngress: p => {
        void run('importIngress', async () => {
          const r = await api('importExistingIngress', { profileId: p.id })
          setNotice({ kind: 'ok', title: L('导入已有 ingress 规则完成', 'Imported existing ingress rules'), lines: [`${L('转换为可编辑端口映射', 'Converted to mappings')}：${r.importedMappings}`, `${L('保留为自定义规则', 'Kept as custom rules')}：${r.importedCustomRules}`, `${L('跳过（已存在或兜底规则）', 'Skipped')}：${r.skipped}`, ...(r.warnings || [])] })
        })
      },

      editProfile: p => {
        setProfileEditor({
          id: p.id,
          name: p.name,
          protocol: p.protocol || 'http2',
          logLevel: p.logLevel || 'info',
          edgeIpVersion: p.edgeIpVersion || 'auto',
          autoStart: Boolean(p.autoStart),
          autoRestart: p.autoRestart !== false,
          customText: JSON.stringify(p.customIngress || [], null, 2),
        })
      },

      saveProfileEditor: (ed, restart) => {
        void run('updateTunnel', async () => {
          let customIngress = []
          try { customIngress = JSON.parse(ed.customText || '[]') } catch { throw new Error('自定义 ingress 规则不是合法 JSON 数组') }
          if (!Array.isArray(customIngress)) throw new Error('自定义 ingress 规则必须是 JSON 数组')
          await api('updateTunnel', { id: ed.id, name: ed.name, protocol: ed.protocol, logLevel: ed.logLevel, edgeIpVersion: ed.edgeIpVersion, autoStart: ed.autoStart, autoRestart: ed.autoRestart, customIngress, restart })
          setProfileEditor(null)
          setNotice({ kind: 'ok', title: L('隧道设置已保存', 'Tunnel settings saved') })
        })
      },

      previewConfig: p => {
        const load = () => {
          setDetailBox(prev => ({ ...(prev || {}), kind: 'config', title: `${p.name} · ${L('配置预览', 'Config preview')}`, loading: true, text: '' }))
          api('previewConfig', { profileId: p.id }).then(r => {
            setDetailBox({
              kind: 'config',
              title: `${p.name} · ${L('本地配置与 ingress 规则预览', 'Config & ingress preview')}`,
              text: r.mode === 'local' ? r.yaml : `Token / Dashboard 托管模式\n建议远端 ingress 规则：\n${JSON.stringify(r.ingressRules, null, 2)}`,
              extra: `${L('CNAME 目标', 'CNAME target')}: ${r.cnameTarget}`,
              loading: false,
              reload: load,
              download: props.downloadText ? () => props.downloadText(`cloudflared-${p.name}.yml`, r.yaml, 'text/yaml') : undefined,
            })
          }).catch(e => setDetailBox({ kind: 'config', title: L('配置预览失败', 'Preview failed'), text: K.errText(e), loading: false }))
        }
        load()
      },

      openLogs: p => {
        const load = async () => {
          setDetailBox(prev => ({ ...(prev || {}), kind: 'logs', title: `${p.name} · ${L('运行日志（已脱敏）', 'Logs (redacted)')}`, profileId: p.id, loading: true }))
          try {
            const r = await api('getLogs', { profileId: p.id, lines: 120 })
            setDetailBox(prev => ({ ...(prev || {}), kind: 'logs', title: `${p.name} · ${L('运行日志（已脱敏）', 'Logs (redacted)')}`, profileId: p.id, lines: r.lines || [], loading: false, reload: load }))
          } catch (e) {
            setDetailBox(prev => ({ ...(prev || {}), kind: 'logs', title: L('读取日志失败', 'Failed to load logs'), text: K.errText(e), loading: false }))
          }
        }
        void load()
      },

      confirmDeleteTunnel: c => {
        void run('deleteTunnel', async () => {
          await api('deleteTunnel', {
            id: c.id,
            removeDns: Boolean(c.removeDns),
            cleanRemoteIngress: c.cleanRemoteIngress !== false,
            deleteRemote: Boolean(c.deleteRemote),
            confirmTunnelId: c.confirmText,
          })
          setConfirmState(null)
          setNotice({ kind: 'ok', title: L('隧道已从列表移除', 'Tunnel removed') })
        })
      },

      startQuick: () => {
        const q = quickForm
        if (!q.targetPort) { setNotice({ kind: 'warn', title: L('请填写本地端口', 'Enter a local port') }); return }
        void run('quickStart', async () => {
          setJobProgress({ percent: 0, message: L('正在向 Cloudflare 申请临时域名并建立通道…', 'Provisioning quick tunnel…'), done: false })
          try {
            const r = await api('startQuickTunnel', { targetPort: Number(q.targetPort), targetHost: q.targetHost || '127.0.0.1', scheme: q.scheme || 'http' })
            const st = r.status || {}
            setNotice({
              kind: st.publicUrl ? 'ok' : 'warn',
              title: st.publicUrl ? L('临时公网隧道已创建！', 'Quick tunnel ready!') : L('快速隧道已启动，等待地址分配', 'Quick tunnel starting'),
              lines: [st.publicUrl || '', r.warning || ''].filter(Boolean),
            })
            if (st.publicUrl) setQuickForm(prev => ({ ...prev, targetPort: '' }))
            setTimeout(() => setJobProgress(null), 600)
          } catch (e) {
            setJobProgress(null)
            throw e
          }
        })
      },

      restartQuick: item => {
        void run('quickStart', () => api('startQuickTunnel', { id: item.id, targetPort: item.targetPort, targetHost: item.targetHost, scheme: item.scheme }))
      },

      stopQuick: id => {
        void run('stopQuick', () => api('stopQuickTunnel', { id }))
      },

      deleteQuick: id => {
        void run('deleteQuick', () => api('deleteQuickTunnel', { id }))
      },

      testSavedAuth: () => {
        void run('testAuth', async () => {
          const r = await api('testCloudflare', {})
          setNotice({ kind: r.valid ? 'ok' : 'warn', title: r.valid ? L('Cloudflare API 连接正常', 'Cloudflare API OK') : L('连接异常', 'Connection issue'), lines: [`Account ID: ${r.accountId}${r.accountName ? ` (${r.accountName})` : ''}`, r.zonesError ? `Zone 列表权限提示：${r.zonesError}` : `${L('可访问 Zone 数量', 'Zones accessible')}: ${r.zonesCount}`, ...(r.warnings || [])] })
        })
      },

      saveAuth: () => {
        void run('saveAuth', async () => {
          const r = await api('setApiToken', { apiToken: authForm.apiToken.trim(), accountId: authForm.accountId.trim(), verify: authForm.verify !== false })
          void r
          setAuthForm(prev => ({ ...prev, apiToken: '' }))
          setNotice({ kind: 'ok', title: L('API Token 已验证并加密保存', 'API Token verified and saved'), text: L('现在可以一键新建隧道、同步 DNS 和 ingress 了。', 'Tunnel creation, DNS and ingress automation are now enabled.') })
        })
      },

      clearAuth: () => {
        void run('clearAuth', async () => {
          await api('clearApiToken')
          setNotice({ kind: 'ok', title: L('已清除保存的 API Token', 'Saved API Token cleared') })
        })
      },

      saveSettingsDraft: () => {
        const st = settingsDraft || (data && data.settings) || {}
        void run('saveSettings', async () => {
          await api('saveSettings', { settings: { protocol: st.protocol, cloudflaredPath: st.cloudflaredPath, downloadMirror: st.downloadMirror, autoRestart: st.autoRestart !== false, keepRunningOnUnload: st.keepRunningOnUnload !== false } })
          setSettingsDraft(null)
          setNotice({ kind: 'ok', title: L('设置已保存', 'Settings saved') })
        })
      },

      toggleAutostart: enabled => {
        void run('autostart', async () => {
          const r = await api('setAutostart', { enabled })
          setAutostart(r)
          if (r.error) throw new Error(r.error)
          setNotice({ kind: 'ok', title: enabled ? L('已开启开机自启', 'Launch at sign-in enabled') : L('已关闭开机自启', 'Launch at sign-in disabled') })
        }, { reload: false })
      },

      exportConfig: () => {
        void run('exportConfig', async () => {
          const r = await api('exportConfig', {})
          const text = JSON.stringify(r.config, null, 2)
          if (props.downloadText) {
            props.downloadText(`cf-tunnel-studio-backup-${new Date().toISOString().slice(0, 10)}.json`, text, 'application/json')
            setNotice({ kind: 'ok', title: L('配置备份已导出', 'Backup exported'), text: L('文件已开始下载（不含任何密钥）。', 'Download started (no secrets included).') })
          } else {
            await actions.copy(text)
            setNotice({ kind: 'ok', title: L('配置备份已复制到剪贴板', 'Backup copied to clipboard') })
          }
        }, { reload: false })
      },

      exportDiagnostics: () => {
        void run('exportDiag', async () => {
          const r = await api('exportDiagnostics', {})
          const text = JSON.stringify(r, null, 2)
          if (props.downloadText) props.downloadText(`cf-tunnel-diagnostics-${Date.now()}.json`, text, 'application/json')
          else await actions.copy(text)
          setNotice({ kind: 'ok', title: L('脱敏诊断包已生成（不含 Token / Cookie / 密钥）', 'Redacted diagnostics generated') })
        }, { reload: false })
      },

      copyDiagnosticsText: () => {
        void run('copyDiag', async () => {
          const r = await api('exportDiagnostics', {})
          await actions.copy(JSON.stringify(r, null, 2))
        }, { reload: false })
      },

      importConfigText: () => {
        void run('importConfig', async () => {
          let parsed
          try { parsed = JSON.parse(importText) } catch { throw new Error('JSON 解析失败，请粘贴完整备份文件内容') }
          const r = await api('importConfig', { config: parsed })
          setImportText('')
          setNotice({ kind: 'ok', title: L('配置导入完成', 'Config imported'), lines: [`${L('新增隧道', 'Tunnels added')}: ${r.importedTunnels}，${L('新增映射', 'Mappings added')}: ${r.importedMappings}`, ...(r.warnings || [])] })
        })
      },

      startWebLogin: () => {
        void run('cfWebLogin', async () => {
          setCfLogin(null)
          const r = await api('startCloudflareLogin', { autoOpenBrowser: true })
          const j = r.job || {}
          setCfLogin({
            jobId: r.jobId,
            loginUrl: r.loginUrl || j.loginUrl || '',
            message: j.message || L('正在启动登录…', 'Starting…'),
            done: Boolean(j.done),
            error: j.error || '',
          })
          if (j.done && j.error) throw new Error(j.error)
          setNotice({
            kind: 'ok',
            title: L('已自动打开 Cloudflare 官方登录网页', 'Cloudflare login page opened'),
            text: L('请在浏览器中登录并点击目标域名旁的「Authorize（授权）」；完成后本页面自动下载证书并提示成功。若浏览器未弹出，请点击卡片中的「打开登录链接」。', 'Finish authorization in your browser; this page updates automatically.'),
          })
          return r
        })
      },

      cancelWebLogin: () => {
        const jobId = cfLogin && cfLogin.jobId
        if (!jobId) return
        void api('cancelCloudflareLogin', { jobId }).then(() => {
          setCfLogin(prev => prev && prev.jobId === jobId ? { ...prev, done: true, error: '', message: L('已取消本次网页登录', 'Web login cancelled') } : prev)
          setNotice({ kind: 'warn', title: L('已取消网页登录', 'Web login cancelled'), text: L('未下载证书、未修改任何本机已有文件。', 'Nothing was downloaded or modified.') })
        }).catch(e => {
          setNotice({ kind: 'error', title: L('取消失败', 'Cancel failed'), lines: [K.errText(e)] })
        })
      },

      openLoginUrl: () => {
        if (cfLogin && cfLogin.loginUrl) props.openExternal(cfLogin.loginUrl)
      },

      runUpdateCheck: (force = true) => {
        void run('checkUpdate', async () => {
          const r = await api('checkUpdate', { force: Boolean(force) })
          setUpdateState(prev => {
            const stillValid = (r.assets || []).some(a => a.name === prev.assetName && a.kind !== 'checksums')
            return {
              ...prev, info: r, checkError: '',
              assetName: stillValid ? prev.assetName : (r.recommendedAssetName || (r.assets && r.assets[0] && r.assets[0].name) || ''),
            }
          })
          setNotice({
            kind: r.updateAvailable ? 'ok' : 'warn',
            title: r.updateAvailable ? L('发现新版本可下载', 'New update available') : L('版本检测结果', 'Version check result'),
            text: r.message || `${r.currentVersion} → ${r.tagName}`,
          })
          return r
        }, { reload: false })
      },

      runVerifyUpdate: (assetName) => {
        void api('downloadUpdate', { assetName: assetName || (updateState && updateState.assetName) || undefined, verifyOnly: true }).then(r => {
          setUpdateState(prev => ({
            ...prev, jobId: r.jobId,
            progress: { percent: 5, message: L('正在重新校验 SHA-256…', 'Re-verifying SHA-256…'), done: false, error: '' },
          }))
        }).catch(e => {
          setUpdateState(prev => ({ ...prev, progress: { percent: 0, message: K.errText(e), done: true, error: K.errText(e) } }))
        })
      },

      runDownloadUpdate: () => {
        const assetName = updateState && updateState.assetName
        void api('downloadUpdate', { assetName: assetName || undefined }).then(r => {
          setUpdateState(prev => ({
            ...prev, jobId: r.jobId,
            progress: { percent: 1, message: L('开始准备下载 GitHub 更新包…', 'Starting download…'), done: false, error: '' },
            result: null,
          }))
        }).catch(e => {
          setUpdateState(prev => ({ ...prev, progress: { percent: 0, message: K.errText(e), done: true, error: K.errText(e) } }))
        })
      },

      openUpdateDir: (dir) => {
        void api('openUpdateFolder', { dir }).catch(e => {
          setNotice({ kind: 'error', title: L('打开目录失败', 'Could not open folder'), lines: [K.errText(e)] })
        })
      },

      runLocalDetect: () => {
        void run('localDetect', async () => {
          const d = await api('detectLocalEnvironment', {})
          setLocalDetect(d)
          setNotice({ kind: 'ok', title: L('本地自动检测完成', 'Local scan completed'), text: d.hint })
        }, { reload: false })
      },

      importLocalCred: (file) => {
        void run('importLocal', async () => {
          const r = await api('importLocalCredential', { credentialFile: file, withConfig: true, apply: false, start: false })
          const d = await api('detectLocalEnvironment', {})
          setLocalDetect(d)
          setNotice({
            kind: 'ok',
            title: r.alreadyImported ? L('该隧道已在列表中', 'Already imported') : L('本地凭据已导入', 'Local credential imported'),
            lines: [
              r.profile ? `${r.profile.name} (${r.profile.tunnelId})` : '',
              L(`已导入映射 ${r.importedCount || 0} 条；默认未自动启动，请到「域名端口映射」或「隧道管理」确认后启动。`, `Imported ${r.importedCount || 0} mappings. Start them from Mappings when ready.`),
              ...(r.warnings || []),
            ].filter(Boolean),
          })
        })
      },

      createWithCert: () => {
        void run('createCertTunnel', async () => {
          const domain = String(certDraft.domain || '').trim()
          const port = Number(certDraft.port || 0)
          if ((domain && !port) || (!domain && port)) throw new Error('域名与本地端口需要同时填写（或都留空仅创建隧道）')
          const r = await api('createTunnel', {
            source: 'cert',
            name: certDraft.name || undefined,
            hostname: domain || undefined,
            targetPort: port || undefined,
            overwriteDns: false,
          })
          setCertDraft({ name: '', domain: '', port: '' })
          const d = await api('detectLocalEnvironment', {})
          setLocalDetect(d)
          const lines = [
            `${r.profile?.name || ''} (${r.profile?.tunnelId || ''})`,
            ...(r.apply ? summarizeApply(r.apply) : [L('隧道已创建（未指定域名映射）', 'Tunnel created')]),
            r.startError ? `启动提示：${r.startError}` : (r.start ? L('隧道已启动', 'Tunnel started') : ''),
          ].filter(Boolean)
          setNotice({
            kind: r.applyError ? 'warn' : 'ok',
            title: L('本地 cert.pem 隧道创建完成', 'Tunnel created via local cert.pem'),
            lines,
          })
          setTab('mappings')
        })
      },
    }

    const s = {
      tab, lang, theme, data, loading, autoRefresh, notice, query, tunnelFilter,
      wizard, showWizardAdv, mappingDraft, tunnelDraft, profileEditor, authForm,
      quickForm, confirmState, portsPanel, cfTunnels, detailBox, settingsDraft,
      autostart, importText, trackingJob, jobProgress, showTokens, probeResults,
      localDetect, agentInfo, certDraft, cfLogin, updateState,
    }
    const u = {
      tab: setTab, lang: setLang, theme: setTheme, data: setData, loading: setLoading,
      autoRefresh: setAutoRefresh, notice: setNotice, query: setQuery, tunnelFilter: setTunnelFilter,
      wizard: setWizard, showWizardAdv: setShowWizardAdv, mappingDraft: setMappingDraft,
      tunnelDraft: setTunnelDraft, profileEditor: setProfileEditor, authForm: setAuthForm,
      quickForm: setQuickForm, confirmState: setConfirmState, portsPanel: setPortsPanel,
      cfTunnels: setCfTunnels, detailBox: setDetailBox, settingsDraft: setSettingsDraft,
      autostart: setAutostart, importText: setImportText, trackingJob: setTrackingJob,
      jobProgress: setJobProgress, showTokens: setShowTokens, probeResults: setProbeResults,
      localDetect: setLocalDetect, agentInfo: setAgentInfo, certDraft: setCertDraft, cfLogin: setCfLogin, updateState: setUpdateState,
    }
    const busyLabel = busy ? (busyLabelMap[busy] || L('正在处理…', 'Working…')) : ''
    const vm = { h, L, props, api, s, u, busy, busyLabel, data, actions }

    const rootCls = [
      'cfts-root',
      props.surface === 'dsh' ? 'cfts-dsh' : 'cfts-theme-' + theme,
      props.embedded ? 'cfts-embedded' : '',
    ].join(' ')

    return h('div', { className: rootCls },
      h('style', { 'data-cfts-style': '1' }, K.CSS),
      h('div', { className: 'cfts-wrap' },
        h('div', { className: 'cfts-head' },
          props.embedded
            ? h('div', { className: 'cfts-small cfts-muted' }, props.surface === 'dsh' ? L('Cloudflare Tunnel 域名与端口映射', 'Cloudflare Tunnel domain & port mappings') : '')
            : h('div', { className: 'cfts-brand' },
            K.logo(h, 40),
            h('div', null,
              h('h1', { className: 'cfts-title' }, 'CF Tunnel Studio', K.badge(h, 'accent', props.surface === 'dsh' ? 'DSH Plugin' : L('独立版', 'Standalone'))),
              h('div', { className: 'cfts-sub' }, L('基于 Cloudflare Tunnel 的端口 ↔ 域名内网穿透管理台', 'Cloudflare Tunnel domain-to-port manager')),
            ),
          ),
          h('div', { className: 'cfts-head-actions' },
            props.backToConversation ? K.btn(h, { size: 'sm', onClick: props.backToConversation }, [K.icon(h, 'back', 13), L('返回对话', 'Back')]) : null,
            props.surface !== 'dsh'
              ? K.btn(h, { size: 'sm', onClick: () => u.theme(theme === 'auto' ? 'light' : theme === 'light' ? 'dark' : 'auto'), title: L('切换主题', 'Switch theme') }, theme === 'dark' ? L('深色', 'Dark') : theme === 'light' ? L('浅色', 'Light') : L('跟随系统', 'Auto'))
              : null,
            K.btn(h, { size: 'sm', onClick: () => { const next = lang === 'zh' ? 'en' : 'zh'; u.lang(next); if (props.onLangChange) props.onLangChange(next) } }, lang === 'zh' ? 'EN' : '中文'),
            K.btn(h, { size: 'sm', onClick: () => u.autoRefresh(!autoRefresh) }, autoRefresh ? L('自动刷新：开', 'Auto-refresh: on') : L('自动刷新：关', 'Auto-refresh: off')),
            K.btn(h, { size: 'sm', disabled: loading, onClick: actions.refresh }, [K.icon(h, 'refresh', 13), L('刷新', 'Refresh')]),
          ),
        ),
        data && data.hostCapabilities && data.surface === 'dsh' && (data.hostCapabilities.tool || data.hostCapabilities.toolError)
          ? h('div', { className: `cfts-alert ${data.hostCapabilities.tool ? 'cfts-alert-ok' : 'cfts-alert-warn'} cfts-small` },
            data.hostCapabilities.tool
              ? L('宿主集成正常：面板路由、/cf-tunnel-studio 命令与 Agent 工具 cf_tunnel_studio 均已就绪。', 'Host integration ready: routes, /cf-tunnel-studio command and agent tool cf_tunnel_studio are active.')
              : `${L('Agent 工具注册失败：', 'Agent tool registration failed: ')}${data.hostCapabilities.toolError}`,
          )
          : null,

        data ? renderStats(h, vm) : null,
        data && !data.binary.found ? h('div', { className: 'cfts-alert cfts-alert-warn' },
          h('div', { className: 'cfts-between' },
            h('span', null, L('未检测到 cloudflared 可执行文件。点击下方按钮可自动下载安装到数据目录（无需管理员权限），也可以到「设置与诊断」指定已有路径。', 'cloudflared binary not found. Install it automatically below or set its path in Settings.')),
            K.btn(h, { size: 'sm', kind: 'primary', disabled: Boolean(vm.busy || vm.s.trackingJob), onClick: actionsInstall(vm) }, L('一键下载安装 cloudflared', 'Download & install cloudflared')),
          ),
        ) : null,

        h('div', { className: 'cfts-tabs', role: 'tablist' },
          [
            { id: 'mappings', label: L('域名端口映射', 'Mappings'), icon: 'link', count: data ? (data.mappings || []).length : null },
            { id: 'tunnels', label: L('隧道管理', 'Tunnels'), icon: 'server', count: data ? (data.profiles || []).length : null },
            { id: 'quick', label: L('临时快速隧道', 'Quick Tunnels'), icon: 'bolt' },
            { id: 'auth', label: L('Cloudflare 授权', 'CF Auth'), icon: 'key' },
            { id: 'settings', label: L('设置与诊断', 'Settings'), icon: 'gear' },
          ].map(item =>
            h('button', {
              key: item.id, type: 'button', role: 'tab', 'aria-selected': tab === item.id ? 'true' : 'false',
              className: `cfts-tab${tab === item.id ? ' cfts-tab-on' : ''}`,
              onClick: () => u.tab(item.id),
            }, [K.icon(h, item.icon, 14), h('span', null, item.label), item.count !== null ? K.badge(h, tab === item.id ? 'accent' : 'default', item.count) : null]),
          ),
        ),

        noticeBox(h, vm),
        renderJobBars(h, vm),
        progressBanner(h, vm),
        data ? renderDetailBox(h, vm) : null,

        loading && !data
          ? h('div', { className: 'cfts-empty' }, L('正在加载隧道状态…', 'Loading tunnel status…'))
          : data
            ? h('div', null,
              tab === 'mappings' ? renderMappingsTab(h, vm) : null,
              tab === 'tunnels' ? renderTunnelsTab(h, vm) : null,
              tab === 'quick' ? renderQuickTab(h, vm) : null,
              tab === 'auth' ? renderAuthTab(h, vm) : null,
              tab === 'settings' ? renderSettingsTab(h, vm) : null,
            )
            : h('div', { className: 'cfts-empty' }, L('状态加载失败，请点击右上角「刷新」重试。', 'Failed to load status. Click Refresh to retry.')),
      ),
    )
  }

  return { StudioApp }
})()
