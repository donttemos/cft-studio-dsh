/**
 * Cloudflare API 客户端与隧道配置辅助函数。
 *
 * 安全原则：默认绝不覆盖用户已有的其它 DNS 记录，也绝不删除非本次管理域名的 ingress 规则。
 * 仅依赖 Node.js 内置模块与全局 fetch（Node 22+）。
 */

/** Cloudflare API 专用错误类型，携带远端错误码、HTTP 状态码与错误明细。 */
export class CloudflareApiError extends Error {
  constructor(message, { code, status, errors, cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'CloudflareApiError';
    this.code = code;
    this.status = status;
    this.errors = errors;
    this.cause = cause;
  }
}

function deepClone(value) {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

/** 判断一条 ingress 规则是否为「无 hostname 的兜底规则」。 */
function isFallbackRule(rule) {
  return (
    !rule ||
    typeof rule !== 'object' ||
    rule.hostname === undefined ||
    rule.hostname === null ||
    rule.hostname === ''
  );
}

/** 规范化 DNS 名称用于比较：去首尾空白、小写、去末尾点。 */
function normalizeDnsName(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '');
}

/**
 * 解析 Cloudflare Tunnel Token（cloudflared run --token 使用的 base64/base64url 字符串）。
 * 兼容 a/t/s、accountTag/tunnelId/tunnelSecret、AccountTag/TunnelID/TunnelSecret 三种键名。
 */
export function decodeTunnelToken(tokenText) {
  if (typeof tokenText !== 'string') {
    throw new Error('隧道 Token 无效：令牌必须是字符串。请粘贴完整的 Tunnel Token（或隧道凭据 base64 文本）。');
  }
  // 去除首尾引号与所有空白字符（base64 字符集本身不包含空白）
  let cleaned = tokenText.trim();
  cleaned = cleaned.replace(/^['"]+/, '').replace(/['"]+$/, '');
  cleaned = cleaned.replace(/\s+/g, '');
  if (!cleaned) {
    throw new Error('隧道 Token 无效：令牌内容为空。请填写有效的 Cloudflare Tunnel Token。');
  }

  // 统一 base64url 字符并补齐 padding
  let base64 = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new Error('隧道 Token 无效：包含非法的 base64/base64url 字符。请确认复制的是完整 Token，不要混入其它文字。');
  }
  base64 = base64.replace(/=+$/, '');
  if (base64.length === 0 || base64.length % 4 === 1) {
    throw new Error('隧道 Token 无效：base64 编码长度不合法。请重新复制完整的隧道 Token。');
  }
  base64 += '='.repeat((4 - (base64.length % 4)) % 4);

  let jsonText;
  try {
    const buf = Buffer.from(base64, 'base64');
    if (buf.length === 0) {
      throw new Error('empty');
    }
    jsonText = buf.toString('utf8');
  } catch {
    throw new Error('隧道 Token 解码失败：无法进行 base64 解码。请检查 Token 是否完整。');
  }

  let obj;
  try {
    obj = JSON.parse(jsonText);
  } catch {
    throw new Error('隧道 Token 格式错误：解码后不是有效的 JSON。请确认使用的是 Cloudflare Tunnel Token 而非普通 API Token。');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('隧道 Token 格式错误：解码后的 JSON 不是对象。请使用 Cloudflare 控制台或 cloudflared 生成的 Tunnel Token。');
  }

  const accountId = obj.a ?? obj.accountTag ?? obj.AccountTag;
  const tunnelId = obj.t ?? obj.tunnelId ?? obj.TunnelID;
  const secret = obj.s ?? obj.tunnelSecret ?? obj.TunnelSecret;

  if (typeof accountId !== 'string' || !accountId.trim()) {
    throw new Error('隧道 Token 缺少账户标识（a / accountTag / AccountTag）。请检查 Token 是否完整有效。');
  }
  if (typeof tunnelId !== 'string' || !tunnelId.trim()) {
    throw new Error('隧道 Token 缺少隧道 ID（t / tunnelId / TunnelID）。请检查 Token 是否完整有效。');
  }
  if (typeof secret !== 'string' || !secret.trim()) {
    throw new Error('隧道 Token 缺少隧道密钥（s / tunnelSecret / TunnelSecret）。请检查 Token 是否完整有效。');
  }

  return {
    accountId,
    tunnelId,
    secret,
    token: cleaned,
  };
}

/**
 * 合并远端隧道 ingress 配置：
 * - 深拷贝返回新对象，绝不修改入参；
 * - 仅移除 replaceHostnames 指定的 hostname 规则（大小写不敏感），保留其它所有规则与顶层字段；
 * - 托管 rules 插入在所有保留的带 hostname 规则之前（避免既有 *.example.com 泛域名规则遮蔽精确域名映射）；
 * - 所有无 hostname 兜底规则统一放在末尾，保证兜底不截断后续规则；
 * - 若原本没有任何无 hostname 兜底规则，末尾补 { service: 'http_status:404' }。
 */
export function mergeRemoteIngress(existingConfig, { replaceHostnames = [], rules = [] } = {}) {
  const isObj =
    existingConfig !== null &&
    typeof existingConfig === 'object' &&
    !Array.isArray(existingConfig);
  const base = isObj ? deepClone(existingConfig) : {};

  const replaceSet = new Set(
    (Array.isArray(replaceHostnames) ? replaceHostnames : [])
      .map((h) => String(h ?? '').trim().toLowerCase())
      .filter(Boolean)
  );

  const existingIngress = Array.isArray(existingConfig?.ingress) ? existingConfig.ingress : [];
  const kept = [];
  for (const rule of existingIngress) {
    if (rule && typeof rule === 'object' && rule.hostname !== undefined && rule.hostname !== null) {
      const hostLower = String(rule.hostname).trim().toLowerCase();
      if (hostLower && replaceSet.has(hostLower)) {
        continue; // 仅删除本次明确要替换的域名规则
      }
    }
    kept.push(deepClone(rule));
  }

  // rules 去掉 undefined 字段，并过滤掉可能破坏兜底结构的无 hostname 规则
  const cleanRules = (Array.isArray(rules) ? rules : [])
    .filter((r) => !isFallbackRule(r))
    .map((r) => {
      const item = {};
      for (const [key, val] of Object.entries(r)) {
        if (val !== undefined) {
          item[key] = deepClone(val);
        }
      }
      return item;
    });

  const keptNonFallback = kept.filter((rule) => !isFallbackRule(rule));
  const keptFallbacks = kept.filter((rule) => isFallbackRule(rule));
  const nextIngress = [...cleanRules, ...keptNonFallback, ...keptFallbacks];

  // 若原本已有 http_status:404 或其它无 hostname 兜底规则，保留原有的、不重复添加；
  // 若原本没有任何无 hostname 兜底规则，则在末尾补标准 404 兜底。
  const hasAnyFallback = nextIngress.some((rule) => isFallbackRule(rule));
  if (!hasAnyFallback) {
    nextIngress.push({ service: 'http_status:404' });
  }

  return {
    ...base,
    ingress: nextIngress,
  };
}

/** 把远端错误载荷组装为带中文提示的 CloudflareApiError。 */
function buildApiError(method, cleanPath, status, payload, statusText = '') {
  const errors = Array.isArray(payload?.errors) ? payload.errors : [];
  const summary = errors
    .map((e) => {
      const msg = e && typeof e === 'object' ? e.message : String(e);
      if (!msg) return '';
      if (e && typeof e === 'object' && e.code !== undefined && e.code !== null && e.code !== '') {
        return `${msg}（code: ${e.code}）`;
      }
      return String(msg);
    })
    .filter(Boolean)
    .join('；');

  let hint;
  if (status === 400) hint = '请检查请求参数、域名或隧道配置格式是否正确。';
  else if (status === 401) hint = 'API Token 无效或已过期，请更新为有效的 API Token。';
  else if (status === 403) hint = 'API Token 权限不足或无权访问该资源，请为 Token 授予所需的 Zone.DNS 编辑或 Account.Cloudflare Tunnel 编辑权限。';
  else if (status === 404) hint = '目标资源不存在（请核对 Account ID、Zone、隧道 ID 或 DNS 记录是否正确）。';
  else if (status === 409) hint = '远端资源状态冲突（可能已存在同名记录），请检查现有配置。';
  else if (status === 429) hint = '请求触发 Cloudflare 速率限制，请稍后重试。';
  else if (status >= 500) hint = 'Cloudflare 服务端暂时异常，请稍后重试。';
  else hint = '请检查请求内容与账户权限后重试。';

  const detail = summary || (payload && payload.message) || statusText || '远端未返回具体错误说明';
  const message = `Cloudflare API 请求失败（${method} ${cleanPath}，HTTP ${status}）：${detail}。${hint}`;

  return new CloudflareApiError(message, {
    code: errors[0]?.code ?? status,
    status,
    errors,
  });
}

/** 生成保留只读字段之外的 DNS 更新载荷（至少含 spec 要求的键）。 */
function buildDnsUpdateBody(record, hostname, target, proxied) {
  const body = {};
  if (record.comment !== undefined && record.comment !== null) body.comment = record.comment;
  if (Array.isArray(record.tags)) body.tags = record.tags;
  body.type = 'CNAME';
  body.name = hostname;
  body.content = target;
  body.proxied = Boolean(proxied);
  body.ttl = record.ttl || 1;
  return body;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class CloudflareClient {
  constructor({
    apiToken,
    accountId = '',
    apiBase = 'https://api.cloudflare.com/client/v4',
    fetchImpl = null,
    timeoutMs = 15000,
    userAgent = 'cf-tunnel-studio/1.0',
  } = {}) {
    this.apiToken = String(apiToken ?? '').trim();
    this.accountId = accountId;
    this.apiBase = String(apiBase || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.timeoutMs = timeoutMs;
    this.userAgent = userAgent;
  }

  /**
   * 发起 Cloudflare API 请求并返回完整 payload（含 result / result_info）。
   * 429 最多自动重试 1 次；网络异常/超时抛 code='NETWORK_ERROR' 的 CloudflareApiError。
   */
  async request(method, path, { query, body, signal, timeoutMs } = {}) {
    const httpMethod = String(method || 'GET').toUpperCase();
    const rawPath = String(path ?? '');
    const cleanPathForLog = rawPath.split('?')[0]; // 错误信息绝不携带 query，避免泄露敏感参数

    let url = this.apiBase + rawPath;
    if (query && typeof query === 'object') {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === '') continue;
        if (Array.isArray(value)) {
          for (const item of value) {
            if (item !== undefined && item !== null && item !== '') params.append(key, String(item));
          }
        } else {
          params.append(key, String(value));
        }
      }
      const qs = params.toString();
      if (qs) url += (url.includes('?') ? '&' : '?') + qs;
    }

    const headers = {
      Authorization: `Bearer ${this.apiToken}`,
      'User-Agent': this.userAgent,
    };
    let bodyText;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyText = typeof body === 'string' ? body : JSON.stringify(body);
    }

    const effectiveTimeout = timeoutMs !== undefined ? timeoutMs : this.timeoutMs;
    const timeoutNumber = Number(effectiveTimeout);

    for (let attempt = 1; attempt <= 2; attempt++) {
      const signals = [];
      if (effectiveTimeout !== null && effectiveTimeout !== false && Number.isFinite(timeoutNumber) && timeoutNumber > 0) {
        signals.push(AbortSignal.timeout(timeoutNumber));
      }
      if (signal) signals.push(signal);

      let combinedSignal;
      if (signals.length === 1) combinedSignal = signals[0];
      else if (signals.length > 1) {
        combinedSignal = typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : signals[0];
      }

      let response;
      try {
        response = await this.fetchImpl(url, {
          method: httpMethod,
          headers,
          body: bodyText,
          signal: combinedSignal,
        });
      } catch (err) {
        let reason;
        if (err?.name === 'TimeoutError' || (err?.name === 'AbortError' && !signal?.aborted)) {
          reason = `请求超时或被中止（超时阈值 ${effectiveTimeout}ms，错误：${err?.message || err?.name}）`;
        } else {
          const causeMsg = err?.cause?.message || err?.cause?.code || err?.message || String(err);
          // 防止底层错误对象把完整 URL（含 query）拼进 message
          const safeCauseMsg = String(causeMsg).split('?')[0];
          reason = signal?.aborted ? `请求已被调用方取消（${safeCauseMsg}）` : `网络连接异常（${safeCauseMsg}）`;
        }
        throw new CloudflareApiError(
          `Cloudflare API 网络请求失败（${httpMethod} ${cleanPathForLog}）：${reason}。请检查网络连通性、代理/VPN 设置或 apiBase 地址是否正确后重试。`,
          { code: 'NETWORK_ERROR', cause: err }
        );
      }

      // 429 速率限制：最多重试 1 次
      if (response.status === 429 && attempt === 1) {
        try {
          await response.arrayBuffer(); // 消费响应体释放连接
        } catch {
          // 忽略读取异常，继续重试
        }
        const retryAfterSec = Number.parseFloat(response.headers?.get?.('retry-after'));
        const waitMs =
          Number.isFinite(retryAfterSec) && retryAfterSec >= 0
            ? Math.min(retryAfterSec * 1000, 2000)
            : 500;
        if (waitMs > 0) await sleep(waitMs);
        continue;
      }

      const text = await response.text();
      let payload = null;
      let parsedOk = false;
      if (text === '' || text === undefined) {
        payload = { success: response.ok, result: null };
        parsedOk = true;
      } else {
        try {
          payload = JSON.parse(text);
          parsedOk = true;
        } catch {
          parsedOk = false;
        }
      }

      if (!parsedOk) {
        if (!response.ok) {
          throw new CloudflareApiError(
            `Cloudflare API 请求失败（${httpMethod} ${cleanPathForLog}，HTTP ${response.status}）：远端返回了非 JSON 响应。请检查 apiBase 是否正确，或稍后重试。`,
            {
              code: `HTTP_${response.status}`,
              status: response.status,
              errors: [{ message: String(text).slice(0, 300) }],
            }
          );
        }
        throw new CloudflareApiError(
          `Cloudflare API 响应格式异常（${httpMethod} ${cleanPathForLog}，HTTP ${response.status}）：响应内容不是有效的 JSON，请稍后重试。`,
          { code: 'INVALID_RESPONSE', status: response.status, errors: [] }
        );
      }

      if (!response.ok || payload?.success === false) {
        throw buildApiError(httpMethod, cleanPathForLog, response.status, payload, response.statusText);
      }

      return payload;
    }

    // 理论上不会到达（循环内部必然 return 或 throw）
    throw new CloudflareApiError(`Cloudflare API 请求异常结束（${httpMethod} ${cleanPathForLog}）。`, {
      code: 'UNKNOWN',
    });
  }

  /** 验证 API Token；tokens/verify 返回 400/401/403 时回退尝试 listAccounts()。 */
  async verifyToken() {
    try {
      const payload = await this.request('GET', '/user/tokens/verify');
      return {
        valid: true,
        id: payload?.result?.id,
        status: payload?.result?.status,
        via: 'tokens/verify',
      };
    } catch (err) {
      if (err instanceof CloudflareApiError && [400, 401, 403].includes(err.status)) {
        try {
          await this.listAccounts();
          return { valid: true, via: 'accounts' };
        } catch {
          throw err; // 回退也失败时抛出原始错误，便于定位最初原因
        }
      }
      throw err;
    }
  }

  /** 分页获取可见账户列表 [{ id, name }]。 */
  async listAccounts() {
    const accounts = [];
    let page = 1;
    while (true) {
      const payload = await this.request('GET', '/accounts', {
        query: { per_page: 50, page },
      });
      const list = Array.isArray(payload?.result) ? payload.result : [];
      for (const item of list) {
        accounts.push({ id: item?.id, name: item?.name });
      }

      const info = payload?.result_info || {};
      if (typeof info.total_pages === 'number' && info.total_pages > 0) {
        if (page >= info.total_pages) break;
      } else if (info.nextOffset || info.next_offset) {
        // 有下一页游标时继续
      } else if (list.length < 50) {
        break;
      }

      if (list.length === 0) break;
      page += 1;
      if (page > 1000) break; // 防御异常分页死循环
    }
    return accounts;
  }

  /** 解析 Account ID：显式参数 > this.accountId > listAccounts 第一个 > 抛中文错误。 */
  async resolveAccountId(accountId = '') {
    if (accountId !== undefined && accountId !== null && String(accountId).trim() !== '') {
      return String(accountId).trim();
    }
    if (this.accountId !== undefined && this.accountId !== null && String(this.accountId).trim() !== '') {
      return String(this.accountId).trim();
    }
    const accounts = await this.listAccounts();
    if (accounts.length > 0 && accounts[0]?.id) {
      return accounts[0].id;
    }
    throw new Error(
      '无法确定 Cloudflare Account ID：当前 API Token 未查询到可见账户。请在配置中手动填写 Account ID，或检查 API Token 是否具备账户读取权限（Account Settings Read）。'
    );
  }

  /** 分页列出 Zones；能确定 accountId 时附带 account.id 过滤。 */
  async listZones(accountId = '') {
    let resolvedAccountId = '';
    if (accountId !== undefined && accountId !== null && String(accountId).trim() !== '') {
      resolvedAccountId = String(accountId).trim();
    } else if (this.accountId !== undefined && this.accountId !== null && String(this.accountId).trim() !== '') {
      resolvedAccountId = String(this.accountId).trim();
    }

    const zones = [];
    let page = 1;
    while (true) {
      const payload = await this.request('GET', '/zones', {
        query: {
          ...(resolvedAccountId ? { 'account.id': resolvedAccountId } : {}),
          per_page: 50,
          page,
        },
      });
      const list = Array.isArray(payload?.result) ? payload.result : [];
      for (const z of list) {
        zones.push({
          id: z?.id,
          name: z?.name,
          accountId: z?.account?.id || resolvedAccountId,
          status: z?.status,
          raw: z,
        });
      }

      const info = payload?.result_info || {};
      if (typeof info.total_pages === 'number' && info.total_pages > 0) {
        if (page >= info.total_pages) break;
      } else if (list.length < 50) {
        break;
      }

      if (list.length === 0) break;
      page += 1;
      if (page > 1000) break;
    }
    return zones;
  }

  /** 查找覆盖指定 hostname 的最长匹配 zone（如 a.b.example.com 优先匹配 b.example.com），无匹配返回 null。 */
  async findZoneForHostname(hostname, accountId = '') {
    const host = normalizeDnsName(hostname);
    if (!host) return null;
    const zones = await this.listZones(accountId);
    let best = null;
    let bestLen = -1;
    for (const z of zones) {
      const zName = normalizeDnsName(z?.name);
      if (!zName) continue;
      if (zName === host || host.endsWith('.' + zName)) {
        if (zName.length > bestLen) {
          best = z;
          bestLen = zName.length;
        }
      }
    }
    return best;
  }

  /** 分页列出未删除的隧道，返回 result 数组。 */
  async listTunnels(accountId = '') {
    const acctId = await this.resolveAccountId(accountId);
    const tunnels = [];
    let page = 1;
    while (true) {
      const payload = await this.request('GET', `/accounts/${encodeURIComponent(acctId)}/cfd_tunnel`, {
        query: { is_deleted: 'false', per_page: 100, page },
      });
      const list = Array.isArray(payload?.result) ? payload.result : [];
      tunnels.push(...list);

      const info = payload?.result_info || {};
      if (typeof info.total_pages === 'number' && info.total_pages > 0) {
        if (page >= info.total_pages) break;
      } else if (list.length < 100) {
        break;
      }

      if (list.length === 0) break;
      page += 1;
      if (page > 1000) break;
    }
    return tunnels;
  }

  /** 解析 (tunnelId) 或 (accountId, tunnelId) 两种调用形式。 */
  async _resolveTunnelArgs(args) {
    if (args.length <= 1) {
      const accountId = await this.resolveAccountId();
      return { accountId, tunnelId: args[0] };
    }
    const accountId = await this.resolveAccountId(args[0] || '');
    return { accountId, tunnelId: args[1] };
  }

  async getTunnel(accountId, tunnelId) {
    const resolved = await this._resolveTunnelArgs(Array.from(arguments));
    const payload = await this.request(
      'GET',
      `/accounts/${encodeURIComponent(resolved.accountId)}/cfd_tunnel/${encodeURIComponent(resolved.tunnelId)}`
    );
    return payload?.result;
  }

  async createLocalTunnel(accountId, name, tunnelSecretBase64) {
    const args = Array.from(arguments);
    let acctId;
    let tunnelName;
    let secret;
    if (args.length === 2) {
      acctId = await this.resolveAccountId();
      tunnelName = args[0];
      secret = args[1];
    } else {
      acctId = await this.resolveAccountId(args[0] || '');
      tunnelName = args[1];
      secret = args[2];
    }
    const payload = await this.request('POST', `/accounts/${encodeURIComponent(acctId)}/cfd_tunnel`, {
      body: {
        name: tunnelName,
        tunnel_secret: secret,
        config_src: 'local',
      },
    });
    return payload?.result;
  }

  async deleteTunnel(accountId, tunnelId) {
    const resolved = await this._resolveTunnelArgs(Array.from(arguments));
    const payload = await this.request(
      'DELETE',
      `/accounts/${encodeURIComponent(resolved.accountId)}/cfd_tunnel/${encodeURIComponent(resolved.tunnelId)}`
    );
    return payload?.result ?? true;
  }

  async getTunnelToken(accountId, tunnelId) {
    const resolved = await this._resolveTunnelArgs(Array.from(arguments));
    const payload = await this.request(
      'GET',
      `/accounts/${encodeURIComponent(resolved.accountId)}/cfd_tunnel/${encodeURIComponent(resolved.tunnelId)}/token`
    );
    const r = payload?.result;
    if (typeof r === 'string') return r;
    if (r && typeof r.token === 'string') return r.token;
    return String(r?.token ?? r ?? '');
  }

  async getTunnelConfig(accountId, tunnelId) {
    const resolved = await this._resolveTunnelArgs(Array.from(arguments));
    const payload = await this.request(
      'GET',
      `/accounts/${encodeURIComponent(resolved.accountId)}/cfd_tunnel/${encodeURIComponent(resolved.tunnelId)}/configurations`
    );
    const result = payload?.result;
    let configObj = {};
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      if (result.config && typeof result.config === 'object' && !Array.isArray(result.config)) {
        configObj = result.config;
      } else {
        configObj = result;
      }
    }
    return {
      raw: result,
      config: configObj,
      ingress: Array.isArray(configObj?.ingress) ? configObj.ingress : [],
      version: result?.version,
    };
  }

  async putTunnelConfig(accountId, tunnelId, config) {
    const args = Array.from(arguments);
    let acctId;
    let tId;
    let cfg;
    if (args.length === 2) {
      acctId = await this.resolveAccountId();
      tId = args[0];
      cfg = args[1];
    } else {
      acctId = await this.resolveAccountId(args[0] || '');
      tId = args[1];
      cfg = args[2];
    }
    const payload = await this.request(
      'PUT',
      `/accounts/${encodeURIComponent(acctId)}/cfd_tunnel/${encodeURIComponent(tId)}/configurations`,
      { body: { config: cfg } }
    );
    return payload?.result;
  }

  async listDnsRecords(zoneId, { name, type } = {}) {
    const out = [];
    let page = 1;
    while (true) {
      const payload = await this.request('GET', `/zones/${encodeURIComponent(zoneId)}/dns_records`, {
        query: { name, type, per_page: 100, page },
      });
      const list = Array.isArray(payload?.result) ? payload.result : [];
      out.push(...list);
      const totalPages = payload?.result_info?.total_pages;
      if (typeof totalPages === 'number' && totalPages > 0) {
        if (page >= totalPages) break;
      } else if (list.length < 100) {
        break;
      }
      if (!list.length || page > 1000) break;
      page += 1;
    }
    return out;
  }

  /**
   * 确保 hostname 存在指向 `${tunnelId}.cfargotunnel.com` 的 CNAME。
   * 默认 overwrite=false 时遇到任何 A/AAAA/其它 CNAME 冲突绝不修改远端，返回 conflict。
   */
  async ensureDnsCname(zoneId, hostname, tunnelId, { overwrite = false, proxied = true } = {}) {
    const target = `${tunnelId}.cfargotunnel.com`;
    const targetNorm = normalizeDnsName(target);
    const hostNorm = normalizeDnsName(hostname);
    const zoneSeg = encodeURIComponent(zoneId);
    const isConflictType = (r) => ['CNAME', 'A', 'AAAA'].includes(String(r?.type ?? '').toUpperCase());

    const allRecords = await this.listDnsRecords(zoneId, { name: hostname });
    const sameName = (Array.isArray(allRecords) ? allRecords : []).filter(
      (r) => r && normalizeDnsName(r.name) === hostNorm
    );

    const createBody = () => ({
      type: 'CNAME',
      name: hostname,
      content: target,
      proxied: Boolean(proxied),
      ttl: 1,
    });

    const createCname = async () => {
      const payload = await this.request('POST', `/zones/${zoneSeg}/dns_records`, {
        body: createBody(),
      });
      return payload?.result;
    };

    const deleteRecord = async (rec) => {
      if (!rec || rec.id === undefined || rec.id === null) return false;
      await this.request('DELETE', `/zones/${zoneSeg}/dns_records/${encodeURIComponent(rec.id)}`);
      return true;
    };

    // 1. 已存在指向本隧道 target 的 CNAME
    const ownedCname = sameName.find(
      (r) => String(r.type ?? '').toUpperCase() === 'CNAME' && normalizeDnsName(r.content) === targetNorm
    );

    if (ownedCname) {
      const others = sameName.filter((r) => r !== ownedCname && isConflictType(r));
      if (others.length > 0) {
        if (!overwrite) {
          return { status: 'conflict', conflicts: others, target };
        }
        for (const rec of others) {
          await deleteRecord(rec);
        }
      }

      const needsUpdate = Boolean(ownedCname.proxied) !== Boolean(proxied);
      if (needsUpdate) {
        const body = buildDnsUpdateBody(ownedCname, hostname, target, proxied);
        const payload = await this.request(
          'PUT',
          `/zones/${zoneSeg}/dns_records/${encodeURIComponent(ownedCname.id)}`,
          { body }
        );
        return {
          status: 'updated',
          record: payload?.result ?? { ...ownedCname, ...body },
          target,
        };
      }
      return { status: 'unchanged', record: ownedCname, target };
    }

    // 2. 没有指向本隧道的 CNAME，检查同名冲突记录（指向别的 target 的 CNAME、A、AAAA）
    const conflicts = sameName.filter(isConflictType);
    if (conflicts.length > 0) {
      if (!overwrite) {
        return { status: 'conflict', conflicts, target };
      }
      // In-place PUT update of the first conflicting record instead of delete-then-create:
      // if PUT fails, the user's original A/AAAA/CNAME record is never deleted.
      const first = conflicts[0];
      const updateBody = { type: 'CNAME', name: hostname, content: target, proxied: Boolean(proxied), ttl: 1 };
      let putPayload;
      try {
        putPayload = await this.request('PUT', `/zones/${zoneSeg}/dns_records/${encodeURIComponent(first.id)}`, { body: updateBody });
      } catch (putErr) {
        // If Cloudflare rejects type change via PUT (defensive), fall back to delete+create WITH rollback of originals.
        const backups = conflicts.map((r) => deepClone(r));
        let replaced = 0;
        try {
          for (const rec of conflicts) {
            const ok = await deleteRecord(rec);
            if (ok) replaced += 1;
          }
          const record = await createCname();
          return { status: 'created', replaced: backups.length, record, target };
        } catch (fallbackErr) {
          const rollbackErrors = [];
          for (const orig of backups) {
            try {
              const body = { type: orig.type, name: orig.name, content: orig.content, proxied: Boolean(orig.proxied), ttl: orig.ttl || 1 };
              await this.request('POST', `/zones/${zoneSeg}/dns_records`, { body });
            } catch (re) {
              rollbackErrors.push(re?.message || String(re));
            }
          }
          throw new Error(`覆盖 DNS 记录失败：${fallbackErr?.message || fallbackErr}${rollbackErrors.length ? `；且原记录回滚异常：${rollbackErrors.join(' | ')}` : '（原冲突记录已尝试回滚恢复）'}（原 PUT 错误：${putErr?.message || putErr}）`);
        }
      }
      const record = putPayload?.result || { ...first, ...updateBody };
      let cleanedExtra = 0;
      let cleanupWarning = '';
      for (const rec of conflicts.slice(1)) {
        try {
          const ok = await deleteRecord(rec);
          if (ok) cleanedExtra += 1;
        } catch (e) {
          cleanupWarning = `主 CNAME 已生效，但部分多余同名记录删除失败：${e?.message || e}`;
          break;
        }
      }
      return {
        status: 'created',
        replaced: 1 + cleanedExtra,
        record,
        target,
        updatedInPlace: true,
        ...(cleanupWarning ? { warning: cleanupWarning } : {}),
      };
    }

    // 3. 无同名冲突记录，直接创建
    const record = await createCname();
    return { status: 'created', record, target };
  }

  /** 仅删除确实属于本隧道的同名 CNAME 记录（name + type=CNAME + content 匹配），返回 { removed }。 */
  async removeDnsCnameIfOwned(zoneId, hostname, tunnelId) {
    const targetNorm = normalizeDnsName(`${tunnelId}.cfargotunnel.com`);
    const hostNorm = normalizeDnsName(hostname);
    const zoneSeg = encodeURIComponent(zoneId);

    const records = await this.listDnsRecords(zoneId, { name: hostname });
    const owned = (Array.isArray(records) ? records : []).filter(
      (r) =>
        r &&
        normalizeDnsName(r.name) === hostNorm &&
        String(r.type ?? '').toUpperCase() === 'CNAME' &&
        normalizeDnsName(r.content) === targetNorm
    );

    let removed = 0;
    for (const rec of owned) {
      if (rec.id === undefined || rec.id === null) continue;
      await this.request('DELETE', `/zones/${zoneSeg}/dns_records/${encodeURIComponent(rec.id)}`);
      removed += 1;
    }
    return { removed };
  }

  /** 查询 Access 应用；1 参为 (hostname)，2 参为 (accountId, hostname)。无权限（4xx）返回 supported:false。 */
  async listAccessApps(accountId, hostname) {
    const args = Array.from(arguments);
    let acctId;
    let domain;
    if (args.length <= 1) {
      acctId = await this.resolveAccountId();
      domain = args[0];
    } else {
      acctId = await this.resolveAccountId(args[0] || '');
      domain = args[1];
    }

    try {
      const payload = await this.request(
        'GET',
        `/accounts/${encodeURIComponent(acctId)}/access/apps`,
        { query: { domain, per_page: 50 } }
      );
      return {
        supported: true,
        apps: Array.isArray(payload?.result) ? payload.result : [],
      };
    } catch (err) {
      if (err instanceof CloudflareApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
        return { supported: false, apps: [] };
      }
      throw err;
    }
  }
}
