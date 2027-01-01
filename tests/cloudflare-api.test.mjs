import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  CloudflareApiError,
  CloudflareClient,
  decodeTunnelToken,
  mergeRemoteIngress,
} from '../src/core/cloudflare-api.js';

/** 启动本地模拟 Cloudflare API 的 http server，测试结束自动关闭。 */
async function startMockServer(t, handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body;
    try {
      body = rawBody ? JSON.parse(rawBody) : undefined;
    } catch {
      body = rawBody;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const record = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      headers: req.headers,
      body,
    };
    requests.push(record);

    const json = (status, payload, extraHeaders = {}) => {
      if (res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(JSON.stringify(payload));
    };

    try {
      const handled = await handler(record, { json, res });
      if (!handled && !res.writableEnded) {
        json(404, {
          success: false,
          errors: [{ code: 4040, message: `Mock 未实现接口 ${req.method} ${url.pathname}` }],
        });
      }
    } catch (err) {
      json(500, { success: false, errors: [{ code: 5000, message: String(err?.message || err) }] });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  return {
    server,
    port,
    apiBase: `http://127.0.0.1:${port}/client/v4`,
    requests,
  };
}

/** 有状态 DNS 记录 mock（支持 GET 过滤、POST、PUT、DELETE）。 */
function makeDnsMock(zoneId, initialRecords = []) {
  let seq = 100;
  const records = initialRecords.map((r) => ({
    ttl: 1,
    proxied: false,
    ...r,
    id: r.id || `rec-init-${++seq}`,
  }));

  async function handler(req, { json }) {
    const base = `/client/v4/zones/${zoneId}/dns_records`;
    if (req.method === 'GET' && req.path === base) {
      let list = records;
      if (req.query.name !== undefined && req.query.name !== '') {
        const normName = (s) => String(s).toLowerCase().replace(/\.+$/, '');
        list = list.filter((r) => normName(r.name) === normName(req.query.name));
      }
      if (req.query.type !== undefined && req.query.type !== '') {
        list = list.filter((r) => String(r.type).toLowerCase() === req.query.type.toLowerCase());
      }
      json(200, {
        success: true,
        result: list,
        result_info: { page: 1, per_page: 100, count: list.length, total_count: list.length, total_pages: 1 },
      });
      return true;
    }
    if (req.method === 'POST' && req.path === base) {
      const rec = { ...req.body, id: `rec-created-${++seq}` };
      records.push(rec);
      json(200, { success: true, result: rec });
      return true;
    }
    const match = req.path.match(/^\/client\/v4\/zones\/[^/]+\/dns_records\/([^/]+)$/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      const idx = records.findIndex((r) => r.id === id);
      if (idx === -1) {
        json(404, { success: false, errors: [{ code: 8100, message: 'DNS record not found' }] });
        return true;
      }
      if (req.method === 'PUT') {
        records[idx] = { ...records[idx], ...req.body, id };
        json(200, { success: true, result: records[idx] });
        return true;
      }
      if (req.method === 'DELETE') {
        records.splice(idx, 1);
        json(200, { success: true, result: { id } });
        return true;
      }
    }
    return false;
  }

  return { records, handler };
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

function encodeBase64Url(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

// ---------------------------------------------------------------------------
// decodeTunnelToken
// ---------------------------------------------------------------------------

test('decodeTunnelToken 支持 a/t/s 与引号空白清理', () => {
  const raw = { a: 'acct-123', t: 'tun-456', s: 'secret-abc==' };
  const token = Buffer.from(JSON.stringify(raw), 'utf8').toString('base64');
  const decoded = decodeTunnelToken(`  "${token}"\n`);
  assert.deepEqual(decoded, {
    accountId: 'acct-123',
    tunnelId: 'tun-456',
    secret: 'secret-abc==',
    token,
  });
});

test('decodeTunnelToken 支持 accountTag 与 AccountTag 两种键名', () => {
  const t1 = Buffer.from(
    JSON.stringify({ accountTag: 'acc-camel', tunnelId: 'tid-camel', tunnelSecret: 'sec-camel' })
  ).toString('base64');
  assert.deepEqual(decodeTunnelToken(t1), {
    accountId: 'acc-camel',
    tunnelId: 'tid-camel',
    secret: 'sec-camel',
    token: t1,
  });

  // base64url 编码、无 padding、带单引号
  const rawPascal = { AccountTag: 'acc-pascal', TunnelID: 'tid-pascal', TunnelSecret: 'sec-pascal+/secret' };
  const t2 = encodeBase64Url(rawPascal);
  assert.ok(!t2.includes('='));
  const decoded2 = decodeTunnelToken(`'${t2}'`);
  assert.deepEqual(decoded2, {
    accountId: 'acc-pascal',
    tunnelId: 'tid-pascal',
    secret: 'sec-pascal+/secret',
    token: t2,
  });
});

test('decodeTunnelToken 对非法输入抛出中文 Error', () => {
  const invalidInputs = [
    undefined,
    null,
    12345,
    '',
    '   \n ',
    '""""',
    '!!!!@@@@',
    'A', // base64 长度非法
    Buffer.from('not a json at all').toString('base64'),
    Buffer.from('[1,2,3]').toString('base64'),
    Buffer.from('null').toString('base64'),
    Buffer.from(JSON.stringify({ a: 'acc', t: 'tid' })).toString('base64'), // 缺 secret
    Buffer.from(JSON.stringify({ t: 'tid', s: 'sec' })).toString('base64'), // 缺 accountId
    Buffer.from(JSON.stringify({ a: 'acc', s: 'sec' })).toString('base64'), // 缺 tunnelId
    Buffer.from(JSON.stringify({ a: '', t: 'tid', s: 'sec' })).toString('base64'),
  ];
  for (const input of invalidInputs) {
    assert.throws(
      () => decodeTunnelToken(input),
      (err) => err instanceof Error && !(err instanceof CloudflareApiError) && /[一-龥]/.test(err.message)
    );
  }
});

// ---------------------------------------------------------------------------
// mergeRemoteIngress
// ---------------------------------------------------------------------------

test('mergeRemoteIngress 保留其它域名规则、兜底顺序、originRequest/path 与顶层字段', () => {
  const existing = {
    'warp-routing': { enabled: true },
    originRequest: { connectTimeout: 30 },
    ingress: [
      {
        hostname: 'ssh.example.com',
        service: 'tcp://127.0.0.1:63600',
        originRequest: { noTLSVerify: true },
      },
      {
        hostname: 'app.example.com',
        path: '^/old',
        service: 'http://127.0.0.1:8080',
      },
      { service: 'http_status:404' },
    ],
  };
  const snapshot = JSON.parse(JSON.stringify(existing));

  const merged = mergeRemoteIngress(existing, {
    replaceHostnames: ['APP.example.COM'],
    rules: [
      {
        hostname: 'app.example.com',
        service: 'http://127.0.0.1:3000',
        path: '^/api',
        originRequest: { httpHostHeader: 'app.example.com' },
        comment: undefined,
      },
      { hostname: 'new.example.com', service: 'http://127.0.0.1:3001' },
    ],
  });

  assert.deepEqual(merged['warp-routing'], { enabled: true });
  assert.deepEqual(merged.originRequest, { connectTimeout: 30 });
  assert.deepEqual(merged.ingress, [
    {
      hostname: 'app.example.com',
      service: 'http://127.0.0.1:3000',
      path: '^/api',
      originRequest: { httpHostHeader: 'app.example.com' },
    },
    { hostname: 'new.example.com', service: 'http://127.0.0.1:3001' },
    {
      hostname: 'ssh.example.com',
      service: 'tcp://127.0.0.1:63600',
      originRequest: { noTLSVerify: true },
    },
    { service: 'http_status:404' },
  ]);
  // undefined 字段已去除
  assert.equal('comment' in merged.ingress[1], false);
  // 入参未被修改（值不变，且不共享引用）
  assert.deepEqual(existing, snapshot);
  merged.ingress[2].originRequest.noTLSVerify = false;
  assert.equal(existing.ingress[0].originRequest.noTLSVerify, true);
});

test('mergeRemoteIngress 支持深度冻结入参、删除旧托管域名且不重复添加兜底', () => {
  const existing = deepFreeze({
    ingress: [
      { hostname: 'keep.example.com', service: 'http://127.0.0.1:1111' },
      { hostname: 'old-managed.example.com', service: 'http://127.0.0.1:2222' },
      { hostname: 'other.example.com', service: 'http://127.0.0.1:3333' },
      { service: 'http://127.0.0.1:9999' }, // 非 404 的无 hostname 兜底也保留
    ],
  });

  const merged = mergeRemoteIngress(existing, {
    replaceHostnames: ['old-managed.example.com', 'nonexistent.example.com'],
    rules: [{ hostname: 'new-managed.example.com', service: 'http://127.0.0.1:4444' }],
  });

  assert.deepEqual(merged.ingress, [
    { hostname: 'new-managed.example.com', service: 'http://127.0.0.1:4444' },
    { hostname: 'keep.example.com', service: 'http://127.0.0.1:1111' },
    { hostname: 'other.example.com', service: 'http://127.0.0.1:3333' },
    { service: 'http://127.0.0.1:9999' },
  ]);
  const status404Count = merged.ingress.filter((r) => r.service === 'http_status:404').length;
  assert.equal(status404Count, 0); // 已有其它兜底，不额外添加 http_status:404
});

test('mergeRemoteIngress 对空/非对象配置或缺少兜底规则时补标准 404 兜底', () => {
  assert.deepEqual(mergeRemoteIngress(null, { rules: [] }), {
    ingress: [{ service: 'http_status:404' }],
  });
  assert.deepEqual(mergeRemoteIngress('bad', {}), {
    ingress: [{ service: 'http_status:404' }],
  });
  assert.deepEqual(mergeRemoteIngress({ ingress: 'not-array' }, {}), {
    ingress: [{ service: 'http_status:404' }],
  });
  const noFallback = mergeRemoteIngress(
    { ingress: [{ hostname: 'a.example.com', service: 'http://localhost:1' }] },
    { rules: [{ hostname: 'b.example.com', service: 'http://localhost:2' }] }
  );
  assert.deepEqual(noFallback.ingress, [
    { hostname: 'b.example.com', service: 'http://localhost:2' },
    { hostname: 'a.example.com', service: 'http://localhost:1' },
    { service: 'http_status:404' },
  ]);
});

// ---------------------------------------------------------------------------
// ensureDnsCname 全部分支
// ---------------------------------------------------------------------------

const TUNNEL_ID = '12345678-1234-1234-1234-1234567890ab';
const EXPECTED_TARGET = `${TUNNEL_ID}.cfargotunnel.com`;

test('ensureDnsCname 无同名记录时创建 CNAME（ttl=1, proxied 透传）', async (t) => {
  const dns = makeDnsMock('zone-1');
  const mock = await startMockServer(t, dns.handler);
  const client = new CloudflareClient({ apiToken: 'tok', apiBase: mock.apiBase });

  const res = await client.ensureDnsCname('zone-1', 'app.example.com', TUNNEL_ID);
  assert.equal(res.status, 'created');
  assert.equal(res.target, EXPECTED_TARGET);
  assert.equal(res.record.type, 'CNAME');
  assert.equal(res.record.name, 'app.example.com');
  assert.equal(res.record.content, EXPECTED_TARGET);
  assert.equal(res.record.proxied, true);
  assert.equal(res.record.ttl, 1);
  assert.equal(dns.records.length, 1);
});

test('ensureDnsCname 已存在且 proxied 一致时返回 unchanged（无写请求）', async (t) => {
  const dns = makeDnsMock('zone-1', [
    { type: 'CNAME', name: 'app.example.com', content: EXPECTED_TARGET.toUpperCase() + '.', proxied: true, ttl: 120 },
  ]);
  const mock = await startMockServer(t, dns.handler);
  const client = new CloudflareClient({ apiToken: 'tok', apiBase: mock.apiBase });
  mock.requests.length = 0;

  const res = await client.ensureDnsCname('zone-1', 'app.example.com', TUNNEL_ID, { proxied: true });
  assert.equal(res.status, 'unchanged');
  assert.equal(res.record.id, dns.records[0].id);
  assert.equal(dns.records[0].ttl, 120); // 未被改动
  assert.equal(mock.requests.filter((r) => r.method !== 'GET').length, 0);
});

test('ensureDnsCname 已存在但 proxied 不符时 PUT 更新并保留 ttl/comment', async (t) => {
  const dns = makeDnsMock('zone-1', [
    {
      type: 'CNAME',
      name: 'app.example.com',
      content: EXPECTED_TARGET,
      proxied: false,
      ttl: 300,
      comment: '原有备注',
    },
  ]);
  const mock = await startMockServer(t, dns.handler);
  const client = new CloudflareClient({ apiToken: 'tok', apiBase: mock.apiBase });
  mock.requests.length = 0;

  const res = await client.ensureDnsCname('zone-1', 'app.example.com', TUNNEL_ID, { proxied: true });
  assert.equal(res.status, 'updated');
  assert.equal(res.record.proxied, true);
  assert.equal(res.record.ttl, 300);
  assert.equal(res.record.comment, '原有备注');
  assert.equal(dns.records[0].proxied, true);
  assert.equal(dns.records[0].comment, '原有备注');
  const puts = mock.requests.filter((r) => r.method === 'PUT');
  assert.equal(puts.length, 1);
});

test('ensureDnsCname 冲突且 overwrite=false 时返回 conflict 且绝不修改远端', async (t) => {
  const initial = [
    { id: 'a-1', type: 'A', name: 'app.example.com', content: '1.2.3.4', ttl: 60 },
    { id: 'c-other', type: 'CNAME', name: 'other.example.com', content: 'other-tunnel.cfargotunnel.com', proxied: true },
  ];
  const dns = makeDnsMock('zone-1', initial);
  const mock = await startMockServer(t, dns.handler);
  const client = new CloudflareClient({ apiToken: 'tok', apiBase: mock.apiBase });
  mock.requests.length = 0;

  // A 记录冲突
  const res1 = await client.ensureDnsCname('zone-1', 'app.example.com', TUNNEL_ID);
  assert.equal(res1.status, 'conflict');
  assert.equal(res1.target, EXPECTED_TARGET);
  assert.equal(res1.conflicts.length, 1);
  assert.equal(res1.conflicts[0].type, 'A');

  // 同名其它隧道 CNAME 冲突
  dns.records.push({ id: 'c-conflict', type: 'CNAME', name: 'sub.example.com', content: '99999999-9999-9999-9999-999999999999.cfargotunnel.com', proxied: true });
  const res2 = await client.ensureDnsCname('zone-1', 'sub.example.com', TUNNEL_ID, { overwrite: false });
  assert.equal(res2.status, 'conflict');
  assert.equal(res2.conflicts[0].id, 'c-conflict');

  // 已有目标 CNAME 但同时有同名 A 记录冲突：overwrite=false 也不做任何写操作
  dns.records.push(
    { id: 'mine', type: 'CNAME', name: 'mix.example.com', content: EXPECTED_TARGET, proxied: false },
    { id: 'extra-a', type: 'A', name: 'mix.example.com', content: '5.6.7.8' }
  );
  mock.requests.length = 0;
  const res3 = await client.ensureDnsCname('zone-1', 'mix.example.com', TUNNEL_ID);
  assert.equal(res3.status, 'conflict');
  assert.deepEqual(res3.conflicts.map((r) => r.id), ['extra-a']);
  assert.equal(mock.requests.filter((r) => r.method !== 'GET').length, 0);
  assert.ok(dns.records.some((r) => r.id === 'a-1'));
  assert.ok(dns.records.some((r) => r.id === 'c-conflict'));
  assert.equal(dns.records.find((r) => r.id === 'mine').proxied, false); // 未被改成 true
});

test('ensureDnsCname overwrite=true 时删除冲突 A 记录并创建 CNAME（返回 replaced）', async (t) => {
  const dns = makeDnsMock('zone-1', [
    { id: 'a-1', type: 'A', name: 'app.example.com', content: '1.2.3.4' },
    { id: 'aaaa-1', type: 'AAAA', name: 'app.example.com', content: '::1' },
  ]);
  const mock = await startMockServer(t, dns.handler);
  const client = new CloudflareClient({ apiToken: 'tok', apiBase: mock.apiBase });

  const res = await client.ensureDnsCname('zone-1', 'app.example.com', TUNNEL_ID, { overwrite: true, proxied: false });
  assert.equal(res.status, 'created');
  assert.equal(res.replaced, 2);
  assert.equal(res.record.type, 'CNAME');
  assert.equal(res.record.content, EXPECTED_TARGET);
  assert.equal(res.record.proxied, false);
  assert.equal(dns.records.length, 1);
  assert.equal(dns.records[0].type, 'CNAME');
});

test('ensureDnsCname 已有目标 CNAME 且 overwrite=true 时清理多余冲突记录后返回更新/不变结果', async (t) => {
  const dns = makeDnsMock('zone-1', [
    { id: 'mine', type: 'CNAME', name: 'app.example.com', content: EXPECTED_TARGET, proxied: true },
    { id: 'extra', type: 'A', name: 'app.example.com', content: '1.2.3.4' },
  ]);
  const mock = await startMockServer(t, dns.handler);
  const client = new CloudflareClient({ apiToken: 'tok', apiBase: mock.apiBase });

  const res = await client.ensureDnsCname('zone-1', 'app.example.com', TUNNEL_ID, { overwrite: true, proxied: true });
  assert.equal(res.status, 'unchanged');
  assert.equal(dns.records.length, 1);
  assert.equal(dns.records[0].id, 'mine');
});

// ---------------------------------------------------------------------------
// removeDnsCnameIfOwned
// ---------------------------------------------------------------------------

test('removeDnsCnameIfOwned 只删除属于本隧道的 CNAME，保留其它 CNAME/A 记录', async (t) => {
  const dns = makeDnsMock('zone-1', [
    { id: 'mine-1', type: 'CNAME', name: 'app.example.com', content: EXPECTED_TARGET },
    { id: 'mine-2', type: 'CNAME', name: 'app.example.com.', content: EXPECTED_TARGET.toUpperCase() + '.' },
    { id: 'other-tun', type: 'CNAME', name: 'app.example.com', content: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.cfargotunnel.com' },
    { id: 'a-rec', type: 'A', name: 'app.example.com', content: '1.2.3.4' },
    { id: 'other-name', type: 'CNAME', name: 'keep.example.com', content: EXPECTED_TARGET },
  ]);
  const mock = await startMockServer(t, dns.handler);
  const client = new CloudflareClient({ apiToken: 'tok', apiBase: mock.apiBase });

  const res = await client.removeDnsCnameIfOwned('zone-1', 'APP.Example.com.', TUNNEL_ID);
  assert.equal(res.removed, 2);
  const remainingIds = dns.records.map((r) => r.id).sort();
  assert.deepEqual(remainingIds, ['a-rec', 'other-name', 'other-tun']);
});

// ---------------------------------------------------------------------------
// API 错误、网络错误、429 重试、verifyToken 回退
// ---------------------------------------------------------------------------

test('API 返回 success=false 或 HTTP 非 2xx 时抛出 CloudflareApiError 且含远端 message 与状态码', async (t) => {
  const mock = await startMockServer(t, (req, { json }) => {
    if (req.path === '/client/v4/fail-403') {
      json(403, {
        success: false,
        errors: [{ code: 9109, message: 'Invalid access token' }],
        result: null,
      });
      return true;
    }
    if (req.path === '/client/v4/fail-400-nonjson') {
      // 非 JSON 的 HTTP 错误
      return false;
    }
    if (req.path === '/client/v4/fail-soft') {
      json(200, { success: false, errors: [{ code: 1001, message: '软错误详情' }] });
      return true;
    }
    return false;
  });
  // 额外挂一个非 JSON 错误路由（直接改写 handler 较繁琐，另起一个简单 server 也行，这里用 query 触发）
  const client = new CloudflareClient({ apiToken: 'tok', apiBase: mock.apiBase });

  await assert.rejects(
    client.request('GET', '/fail-403'),
    (err) => {
      assert.ok(err instanceof CloudflareApiError);
      assert.equal(err.status, 403);
      assert.equal(err.code, 9109);
      assert.match(err.message, /Invalid access token/);
      assert.match(err.message, /403/);
      assert.match(err.message, /9109/);
      assert.match(err.message, /权限/);
      assert.deepEqual(err.errors, [{ code: 9109, message: 'Invalid access token' }]);
      return true;
    }
  );

  await assert.rejects(
    client.request('GET', '/fail-soft'),
    (err) => {
      assert.ok(err instanceof CloudflareApiError);
      assert.match(err.message, /软错误详情/);
      return true;
    }
  );
});

test('HTTP 错误响应为非 JSON 文本时同样抛 CloudflareApiError', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(502, { 'Content-Type': 'text/html' });
    res.end('<html>Bad Gateway</html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  });
  const apiBase = `http://127.0.0.1:${server.address().port}/client/v4`;
  const client = new CloudflareClient({ apiToken: 'tok', apiBase });
  await assert.rejects(
    client.request('GET', '/user/tokens/verify'),
    (err) => {
      assert.ok(err instanceof CloudflareApiError);
      assert.equal(err.status, 502);
      assert.match(err.message, /502/);
      return true;
    }
  );
});

test('网络异常抛 code=NETWORK_ERROR 的 CloudflareApiError，且 message 含 method/path 不含敏感 query', async (t) => {
  // 先占一个端口拿到后立即关闭，保证连接被拒绝
  const srv = http.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const closedPort = srv.address().port;
  await new Promise((r) => srv.close(r));

  const client = new CloudflareClient({
    apiToken: 'tok',
    apiBase: `http://127.0.0.1:${closedPort}/client/v4`,
  });
  await assert.rejects(
    client.request('GET', '/zones', { query: { name: 'secret-hostname-value', per_page: 50 } }),
    (err) => {
      assert.ok(err instanceof CloudflareApiError);
      assert.equal(err.code, 'NETWORK_ERROR');
      assert.match(err.message, /GET/);
      assert.match(err.message, /\/zones/);
      assert.ok(!err.message.includes('secret-hostname-value'), '错误信息不应包含 query 内容');
      assert.ok(!err.message.includes('?'));
      assert.ok(err.cause);
      return true;
    }
  );
});

test('请求超时抛 code=NETWORK_ERROR 的 CloudflareApiError', async (t) => {
  const mock = await startMockServer(t, async (req, { res }) => {
    // 不主动返回，等待客户端超时中断
    setTimeout(() => {
      if (!res.writableEnded) res.end();
    }, 2000).unref();
    return new Promise(() => {}); // 挂起 handler
  });
  const client = new CloudflareClient({ apiToken: 'tok', apiBase: mock.apiBase, timeoutMs: 100 });
  await assert.rejects(
    client.request('GET', '/slow'),
    (err) => {
      assert.ok(err instanceof CloudflareApiError);
      assert.equal(err.code, 'NETWORK_ERROR');
      assert.match(err.message, /\/slow/);
      return true;
    }
  );
});

test('status 429 最多重试 1 次：第一次 429 后第二次成功', async (t) => {
  let count = 0;
  const mock = await startMockServer(t, (req, { json }) => {
    if (req.path === '/client/v4/user/tokens/verify') {
      count += 1;
      if (count === 1) {
        json(429, { success: false, errors: [{ code: 971, message: 'Rate limited' }] }, { 'Retry-After': '0' });
        return true;
      }
      json(200, { success: true, result: { id: 'token-id-1', status: 'active' } });
      return true;
    }
    return false;
  });
  const client = new CloudflareClient({ apiToken: 'tok', apiBase: mock.apiBase });
  const res = await client.verifyToken();
  assert.deepEqual(res, { valid: true, id: 'token-id-1', status: 'active', via: 'tokens/verify' });
  assert.equal(count, 2);
  assert.equal(mock.requests[0].headers.authorization, 'Bearer tok');
  assert.equal(mock.requests[0].headers['user-agent'], 'cf-tunnel-studio/1.0');
});

test('status 429 持续限流时只重试一次后抛 CloudflareApiError', async (t) => {
  let count = 0;
  const mock = await startMockServer(t, (req, { json }) => {
    count += 1;
    json(429, { success: false, errors: [{ code: 971, message: 'Still rate limited' }] }, { 'Retry-After': '0' });
    return true;
  });
  const client = new CloudflareClient({ apiToken: 'tok', apiBase: mock.apiBase });
  await assert.rejects(
    client.request('GET', '/accounts'),
    (err) => {
      assert.ok(err instanceof CloudflareApiError);
      assert.equal(err.status, 429);
      assert.match(err.message, /Still rate limited/);
      return true;
    }
  );
  assert.equal(count, 2);
});

test('verifyToken 在 tokens/verify 返回 403 时回退 listAccounts，均失败则抛原始错误', async (t) => {
  let accountsMode = 'ok';
  const mock = await startMockServer(t, (req, { json }) => {
    if (req.path === '/client/v4/user/tokens/verify') {
      json(403, { success: false, errors: [{ code: 9109, message: 'Token verify forbidden' }] });
      return true;
    }
    if (req.path === '/client/v4/accounts') {
      if (accountsMode === 'ok') {
        json(200, { success: true, result: [{ id: 'acct-1', name: 'Main Account' }], result_info: { total_pages: 1 } });
      } else {
        json(403, { success: false, errors: [{ code: 9109, message: 'Accounts forbidden too' }] });
      }
      return true;
    }
    return false;
  });
  const client = new CloudflareClient({ apiToken: 'tok', apiBase: mock.apiBase });
  assert.deepEqual(await client.verifyToken(), { valid: true, via: 'accounts' });

  accountsMode = 'fail';
  await assert.rejects(
    client.verifyToken(),
    (err) => {
      assert.ok(err instanceof CloudflareApiError);
      assert.match(err.message, /Token verify forbidden/); // 原始错误而非回退错误
      return true;
    }
  );
});

// ---------------------------------------------------------------------------
// 分页 listZones / listAccounts / listTunnels 与参数重载
// ---------------------------------------------------------------------------

test('listZones 按 result_info.total_pages 分页并携带 account.id 参数，返回完整映射字段', async (t) => {
  const pagesSeen = [];
  const mock = await startMockServer(t, (req, { json }) => {
    if (req.path === '/client/v4/zones') {
      pagesSeen.push(Number(req.query.page));
      assert.equal(req.query.per_page, '50');
      assert.equal(req.query['account.id'], 'acct-xyz');
      const p = Number(req.query.page);
      const items = [];
      const start = (p - 1) * 50;
      const end = Math.min(start + 50, 120);
      for (let i = start; i < end; i++) {
        items.push({
          id: `zone-${i}`,
          name: `z${i}.example.com`,
          status: 'active',
          account: { id: 'acct-xyz', name: 'Acct' },
        });
      }
      json(200, {
        success: true,
        result: items,
        result_info: { page: p, per_page: 50, total_count: 120, total_pages: 3, count: items.length },
      });
      return true;
    }
    return false;
  });
  const client = new CloudflareClient({
    apiToken: '  tok  ',
    accountId: 'acct-xyz',
    apiBase: mock.apiBase + '///', // 测试末尾斜杠清理
  });
  assert.equal(client.apiToken, 'tok');
  assert.equal(client.apiBase, mock.apiBase);

  const zones = await client.listZones();
  assert.deepEqual(pagesSeen, [1, 2, 3]);
  assert.equal(zones.length, 120);
  assert.deepEqual(zones[0], {
    id: 'zone-0',
    name: 'z0.example.com',
    accountId: 'acct-xyz',
    status: 'active',
    raw: zones[0].raw,
  });
  assert.equal(zones[0].raw.id, 'zone-0');

  // findZoneForHostname 最长后缀匹配
  const mock2 = await startMockServer(t, (req, { json }) => {
    if (req.path === '/client/v4/zones') {
      json(200, {
        success: true,
        result: [
          { id: 'z1', name: 'example.com', status: 'active' },
          { id: 'z2', name: 'sub.example.com', status: 'active' },
          { id: 'z3', name: 'other.com', status: 'active' },
        ],
        result_info: { total_pages: 1 },
      });
      return true;
    }
    return false;
  });
  const client2 = new CloudflareClient({ apiToken: 'tok', accountId: 'acct-xyz', apiBase: mock2.apiBase });
  const best = await client2.findZoneForHostname('A.B.Sub.Example.COM.');
  assert.equal(best.id, 'z2');
  assert.equal(await client2.findZoneForHostname('unrelated.org'), null);
});

test('listAccounts / listTunnels 分页与 resolveAccountId 回退', async (t) => {
  const mock = await startMockServer(t, (req, { json }) => {
    if (req.path === '/client/v4/accounts') {
      const p = Number(req.query.page);
      if (p === 1) {
        const list = Array.from({ length: 50 }, (_, i) => ({ id: `a-${i}`, name: `A${i}` }));
        json(200, { success: true, result: list, result_info: { page: 1, per_page: 50, total_pages: 2 } });
      } else {
        json(200, { success: true, result: [{ id: 'a-50', name: 'A50' }], result_info: { page: 2, per_page: 50, total_pages: 2 } });
      }
      return true;
    }
    if (req.path === '/client/v4/accounts/acct-first/cfd_tunnel') {
      assert.equal(req.query.is_deleted, 'false');
      const p = Number(req.query.page);
      json(200, {
        success: true,
        result: [{ id: `tun-p${p}` }],
        result_info: { page: p, per_page: 100, total_pages: 2 },
      });
      return true;
    }
    return false;
  });
  const client = new CloudflareClient({ apiToken: 'tok', apiBase: mock.apiBase });
  const accounts = await client.listAccounts();
  assert.equal(accounts.length, 51);
  assert.deepEqual(accounts[50], { id: 'a-50', name: 'A50' });

  // 没有 this.accountId 时自动 listAccounts 取第一个（a-0）——这里为测试指定 acct-first 验证 cfd_tunnel 分页
  const tunnels = await client.listTunnels('acct-first');
  assert.deepEqual(tunnels, [{ id: 'tun-p1' }, { id: 'tun-p2' }]);

  await assert.rejects(
    new CloudflareClient({
      apiToken: 'tok',
      apiBase: mock.apiBase,
      fetchImpl: async () =>
        new Response(JSON.stringify({ success: true, result: [], result_info: { total_pages: 1 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    }).resolveAccountId(),
    /Account ID/
  );
});

test('隧道与配置方法支持参数重载（按参数个数区分）', async (t) => {
  const acctId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; // 32 位 hex
  const tunId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const calls = [];
  const mock = await startMockServer(t, (req, { json }) => {
    calls.push(`${req.method} ${req.path}`);
    const base = `/client/v4/accounts/${acctId}/cfd_tunnel`;
    if (req.method === 'POST' && req.path === base) {
      json(200, { success: true, result: { id: tunId, name: req.body.name, config_src: req.body.config_src } });
      return true;
    }
    if (req.method === 'GET' && req.path === `${base}/${tunId}/token`) {
      json(200, { success: true, result: { token: 'run-token-string' } });
      return true;
    }
    if (req.method === 'GET' && req.path === `${base}/${tunId}/configurations`) {
      json(200, {
        success: true,
        result: { version: 7, config: { ingress: [{ hostname: 'a.com', service: 'http://localhost:1' }, { service: 'http_status:404' }] } },
      });
      return true;
    }
    if (req.method === 'PUT' && req.path === `${base}/${tunId}/configurations`) {
      json(200, { success: true, result: { version: 8, config: req.body.config } });
      return true;
    }
    if (req.method === 'GET' && req.path === `${base}/${tunId}`) {
      json(200, { success: true, result: { id: tunId, name: 'my-tunnel' } });
      return true;
    }
    if (req.method === 'DELETE' && req.path === `${base}/${tunId}`) {
      json(200, { success: true, result: null });
      return true;
    }
    if (req.path === `/client/v4/accounts/${acctId}/access/apps`) {
      json(403, { success: false, errors: [{ code: 10001, message: 'Access app forbidden' }] });
      return true;
    }
    return false;
  });
  const client = new CloudflareClient({ apiToken: 'tok', accountId: acctId, apiBase: mock.apiBase });

  const created = await client.createLocalTunnel('local-tun', 'c2VjcmV0');
  assert.equal(created.name, 'local-tun');
  assert.deepEqual(created, { id: tunId, name: 'local-tun', config_src: 'local' });

  assert.deepEqual(await client.getTunnel(tunId), { id: tunId, name: 'my-tunnel' });
  assert.deepEqual(await client.getTunnel(acctId, tunId), { id: tunId, name: 'my-tunnel' });

  assert.equal(await client.getTunnelToken(tunId), 'run-token-string');
  assert.equal(await client.getTunnelToken(acctId, tunId), 'run-token-string');

  const cfg1 = await client.getTunnelConfig(tunId);
  assert.equal(cfg1.version, 7);
  assert.equal(cfg1.ingress.length, 2);
  assert.deepEqual(cfg1.ingress, cfg1.config.ingress);

  const putRes = await client.putTunnelConfig(tunId, { ingress: [{ service: 'http_status:404' }] });
  assert.equal(putRes.version, 8);
  const putRes2 = await client.putTunnelConfig(acctId, tunId, { ingress: [{ service: 'http_status:404' }] });
  assert.equal(putRes2.version, 8);

  assert.equal(await client.deleteTunnel(tunId), true);
  assert.deepEqual(await client.listAccessApps('app.example.com'), { supported: false, apps: [] });
  assert.deepEqual(await client.listAccessApps(acctId, 'app.example.com'), { supported: false, apps: [] });

  assert.ok(calls.includes(`GET /client/v4/accounts/${acctId}/cfd_tunnel/${tunId}`));
  assert.ok(calls.includes(`DELETE /client/v4/accounts/${acctId}/cfd_tunnel/${tunId}`));
  assert.ok(calls.includes(`PUT /client/v4/accounts/${acctId}/cfd_tunnel/${tunId}/configurations`));
});
