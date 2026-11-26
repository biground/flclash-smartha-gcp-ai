import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createDefaultConfig, mergeConfig, SCENARIO_IDS } from '../src/contracts.mjs';
import { createAppServer } from '../src/server/index.mjs';

function fakeRuntime() {
  let config = createDefaultConfig({ mihomo: { secret: 'private-secret' } });
  const calls = { updates: [], probes: [], artifacts: [], relays: [], discovers: 0 };
  return {
    calls,
    getConfig: () => structuredClone(config),
    async updateConfig(patch) {
      calls.updates.push(structuredClone(patch));
      config = mergeConfig(config, patch);
      return structuredClone(config);
    },
    getState: () => ({
      mode: config.mode, controllerConnected: true, lastCycleAt: null, lastError: null,
      scenarios: { [SCENARIO_IDS.SUB_UPDATE]: { currentSelected: '节点 A', recommended: '节点 B', candidates: [] } },
      quarantinedNodes: [],
    }),
    async runHealthCheckCycle(opts) { calls.probes.push(opts); return { ok: true, options: opts }; },
    buildOverrideArtifact(client) {
      calls.artifacts.push(client);
      return { script: 'function main(config) { return config; }', summary: { client } };
    },
    async fetchSubscriptionRelay(id) {
      calls.relays.push(id);
      if (id === 'missing') return { ok: false, content: '', source: 'none', fromCache: false, nodeCount: 0 };
      return { ok: true, content: 'proxies:\n  - name: test\n', source: 'last-known-good', fromCache: true, nodeCount: 1, updatedAt: '2026-01-01T00:00:00Z' };
    },
    async discoverLocalControllers() {
      calls.discovers++;
      return { detected: [{ client: 'verge', controllerUrl: 'http://127.0.0.1:9097', hasSecret: true, configPath: 'fake/path', secret: 'do-not-disclose' }] };
    },
  };
}

async function withApp(run) {
  const runtime = fakeRuntime();
  const app = createAppServer(runtime);
  await app.start(0, '127.0.0.1');
  const port = app.getAddress().port;
  const request = (path, { method = 'GET', body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
  try { await run({ runtime, app, port, request }); } finally { await app.stop(); }
}

const jsonHeaders = { 'Content-Type': 'application/json' };
const parse = (response) => JSON.parse(response.text);

test('拒绝未经授权的非回环监听地址，并支持显式允许远程监听', async () => {
  const app = createAppServer(fakeRuntime());
  assert.throws(() => app.start(0, '0.0.0.0'), /回环|loopback/i);
  assert.throws(() => app.start(0, 'example.com'), /回环|loopback/i);
  await app.start(0);
  assert.equal(app.getAddress().address, '127.0.0.1');
  await app.stop();
  const allowed = createAppServer(fakeRuntime(), { allowRemote: true });
  const listen = allowed.server.listen.bind(allowed.server);
  allowed.server.listen = (port, host) => {
    assert.equal(host, '0.0.0.0');
    return listen(port, '127.0.0.1'); // Verify the override without exposing a test listener.
  };
  await allowed.start(0, '0.0.0.0');
  assert.equal(allowed.getAddress().address, '127.0.0.1');
  const port = allowed.getAddress().port;
  const reboundStatus = await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/config', headers: { Host: `evil.example:${port}` } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
  });
  await allowed.stop();
  assert.equal(reboundStatus, 403);
});

test('健康、状态、脱敏配置及静态资源可读取', () => withApp(async ({ request }) => {
  assert.equal(parse(await request('/api/health')).ok, true);
  const state = parse(await request('/api/state'));
  assert.equal(state.controllerConnected, true);
  assert.equal(state.scenarios.sub_update.currentSelected, '节点 A');
  const response = await request('/api/config');
  const config = parse(response);
  assert.equal(config.mihomo.secret, '');
  assert.equal(config.mihomo.hasSecret, true);
  assert.equal(config.mihomo.secretMasked, '***');
  assert.doesNotMatch(response.text, /private-secret/);
  assert.equal(response.headers['cache-control'], 'no-store');
  for (const [path, type] of [['/', 'text/html'], ['/styles.css', 'text/css'], ['/app.js', 'javascript']]) {
    const res = await request(path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers['content-type'], new RegExp(type));
    assert.ok(res.text.length > 100);
  }
  assert.equal((await request('/missing')).status, 404);
  const appCode = await readFile(new URL('../src/web/app.js', import.meta.url), 'utf8');
  assert.doesNotThrow(() => new vm.Script(appCode));
  const html = await readFile(new URL('../src/web/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /(?:src|href)\s*=\s*["']https?:\/\//i);
  const css = await readFile(new URL('../src/web/styles.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /@import|url\(\s*["']?https?:\/\//i);
}));

test('写请求需要 JSON 与本机同源 Origin，并拒绝恶意 Host', () => withApp(async ({ request, port, runtime }) => {
  const origin = `http://127.0.0.1:${port}`;
  const write = { method: 'POST', body: { mode: 'active' }, headers: jsonHeaders };
  assert.equal((await request('/api/mode', { ...write, headers: {} })).status, 415);
  assert.equal((await request('/api/mode', { ...write, headers: { ...jsonHeaders, Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await request('/api/mode', { ...write, headers: { ...jsonHeaders, Origin: `http://localhost:${port + 1}` } })).status, 403);
  assert.equal((await request('/api/mode', { ...write, headers: { ...jsonHeaders, Origin: `http://[::1]:${port}` } })).status, 403);
  assert.equal((await request('/api/state', { headers: { Host: `evil.example:${port}` } })).status, 403);
  assert.equal((await request('/api/mode', { ...write, headers: { ...jsonHeaders, Origin: origin } })).status, 200);
  assert.equal((await request('/api/mode', { ...write, headers: { ...jsonHeaders, Host: `localhost:${port}`, Origin: `http://localhost:${port}` } })).status, 200);
  assert.equal((await request('/anything', { method: 'DELETE' })).status, 415);
  assert.equal((await request('/anything', { method: 'DELETE', headers: jsonHeaders })).status, 404);
  assert.equal(runtime.calls.updates.length, 2);
  assert.equal((await request('/api/mode', { ...write, body: '{' })).status, 400);
}));

test('配置密钥脱敏、保留、更新和显式清除', () => withApp(async ({ request, runtime }) => {
  const put = (body) => request('/api/config', { method: 'PUT', headers: jsonHeaders, body });
  for (const mihomo of [{ controllerUrl: 'http://127.0.0.1:9090' }, { secret: '' }, { secret: '***' }, { secret: 'ignored', keepSecret: true }]) {
    const response = await put({ mihomo });
    assert.equal(response.status, 200, response.text);
    assert.doesNotMatch(response.text, /private-secret|ignored/);
    assert.equal(runtime.getConfig().mihomo.secret, 'private-secret');
  }
  let response = await put({ mihomo: { secret: 'new-secret' } });
  assert.equal(response.status, 200);
  assert.doesNotMatch(response.text, /new-secret/);
  assert.equal(runtime.getConfig().mihomo.secret, 'new-secret');
  response = await put({ mihomo: { clearSecret: true } });
  assert.equal(response.status, 200);
  assert.equal(parse(response).mihomo.hasSecret, false);
  assert.equal(runtime.getConfig().mihomo.secret, '');
  assert.equal('clearSecret' in runtime.getConfig().mihomo, false);
  assert.equal('keepSecret' in runtime.getConfig().mihomo, false);
}));

test('拒绝进程规则、畸形正则、越界数值及无效配置', () => withApp(async ({ request, runtime }) => {
  const invalid = [
    [{ scenarios: { ai_agy_codex: { customDomains: ['PROCESS-NAME,app.exe'] } } }, /当前策略仅支持按目标域名 \/ RULE-SET 分流，请勿填入进程规则/],
    [{ scenarios: { ai_agy_codex: { customDomains: ['process-path,C:\\app.exe'] } } }, /请勿填入进程规则/],
    [{ filters: { hkRegex: '[' } }, /正则/],
    [{ filters: { infoNodeRegex: '(' } }, /正则/],
    [{ listenPort: 65536 }, /端口/],
    [{ mihomo: { probeTimeoutMs: -1 } }, /超时/],
    [{ hysteresis: { failureThreshold: 0 } }, /阈值/],
    [{ hysteresis: { ewmaAlpha: 2 } }, /EWMA/],
    [{ scenarios: { daily_non_hk: { toleranceMs: -1 } } }, /阈值/],
    [{ scenarios: { ai_agy_codex: { enableBuiltInAgyDomains: 'false' } } }, /布尔/],
    [{ filters: { allowHkFallbackWhenAllNonHkDead: 'false' } }, /布尔/],
    [{ scenarios: { ai_agy_codex: { ruleSets: 'broken' } } }, /规则集/],
    [{ mode: 'invalid' }, /模式/],
    [{ scenarios: { ai_agy_codex: { customDomains: ['IP-CIDR,1.1.1.1/32'] } } }, /域名/],
  ];
  for (const [body, message] of invalid) {
    const res = await request('/api/config', { method: 'PUT', headers: jsonHeaders, body });
    assert.equal(res.status, 400, res.text);
    assert.match(parse(res).error, message);
  }
  assert.equal(runtime.calls.updates.length, 0);
  const valid = await request('/api/config', { method: 'PUT', headers: jsonHeaders, body: { scenarios: { ai_agy_codex: { customDomains: ['cpa.example.com', 'DOMAIN-SUFFIX,relay.example.com', 'RULE-SET,ai-custom'] } } } });
  assert.equal(valid.status, 200, valid.text);
}));

test('三场景配置支持增改与删除，并保留其他设置', () => withApp(async ({ request, runtime }) => {
  const put = (body) => request('/api/config', { method: 'PUT', headers: jsonHeaders, body });
  const first = { id: 'sample-1', name: '测试订阅', url: 'https://example.com/sub', enabled: true };
  let response = await put({ scenarios: { sub_update: { subscriptions: [first] }, ai_agy_codex: {
    enableBuiltInAgyDomains: false, customDomains: ['cpa.example.com'],
    probeUrl: 'https://example.com/primary', secondaryProbeUrl: 'https://example.com/backup',
  }, daily_non_hk: { toleranceMs: 25 } }, filters: { hkRegex: 'HK|香港' }, hysteresis: { minImprovementMs: 40, failureThreshold: 3 } });
  assert.equal(response.status, 200, response.text);
  let saved = runtime.getConfig();
  assert.deepEqual(saved.scenarios.sub_update.subscriptions, [first]);
  assert.equal(saved.scenarios.ai_agy_codex.enableBuiltInAgyDomains, false);
  assert.equal(saved.scenarios.ai_agy_codex.enableBuiltInCodexDomains, true);
  assert.deepEqual(saved.scenarios.ai_agy_codex.customDomains, ['cpa.example.com']);
  assert.equal(saved.filters.hkRegex, 'HK|香港');
  assert.equal(saved.hysteresis.failureThreshold, 3);
  assert.equal(saved.scenarios.daily_non_hk.toleranceMs, 25);
  response = await put({ scenarios: { sub_update: { subscriptions: [{ ...first, name: '修改后' }] } } });
  assert.equal(response.status, 200);
  response = await put({ scenarios: { sub_update: { subscriptions: [] } } });
  assert.equal(response.status, 200);
  saved = runtime.getConfig();
  assert.deepEqual(saved.scenarios.sub_update.subscriptions, []);
  assert.deepEqual(saved.scenarios.ai_agy_codex.customDomains, ['cpa.example.com']);
  assert.equal(saved.mihomo.secret, 'private-secret');
}));

test('HTTP 校验与覆写引擎对齐关键词、规则集类型和可关闭的副探针', () => withApp(async ({ request, runtime }) => {
  const put = (ai) => request('/api/config', { method: 'PUT', headers: jsonHeaders, body: { scenarios: { ai_agy_codex: ai } } });
  const customDomains = ['.CPA.example.com', 'DOMAIN,relay.example.com', 'DOMAIN-KEYWORD,CoDex', 'RULE-SET,ai_custom'];
  for (const behavior of ['domain', 'ipcidr', 'classical']) {
    const response = await put({ customDomains, secondaryProbeUrl: '', ruleSets: [
      { name: 'ai_custom', url: 'https://rules.example/ai.yaml', behavior, format: 'yaml' },
    ] });
    assert.equal(response.status, 200, response.text);
    assert.equal(runtime.getConfig().scenarios.ai_agy_codex.secondaryProbeUrl, '');
  }
  // Partial updates after disabling the secondary probe must still pass validation.
  assert.equal((await request('/api/config', { method: 'PUT', headers: jsonHeaders, body: { hysteresis: { minImprovementMs: 40 } } })).status, 200);
  for (const ai of [
    { customDomains: ['PROCESS-NAME,app.exe'] }, { customDomains: ['PROCESS-PATH,/bin/app'] },
    { customDomains: ['DOMAIN-KEYWORD,codex,DIRECT'] }, { customDomains: ['DOMAIN-KEYWORD,bad word'] },
    { ruleSets: [{ name: 'bad', url: 'https://rules.example/a', behavior: 'script', format: 'yaml' }] },
    { ruleSets: [{ name: '../escape', url: 'https://rules.example/a', behavior: 'domain', format: 'yaml' }] },
    { ruleSets: [{ name: 'bad', url: 'https://rules.example/a', behavior: 'domain', format: 'exe' }] },
  ]) assert.equal((await put(ai)).status, 400);
}));

test('模式切换和手动探测遵守只读安全边界', () => withApp(async ({ request, runtime }) => {
  const post = (path, body) => request(path, { method: 'POST', headers: jsonHeaders, body });
  assert.equal((await post('/api/mode', { mode: 'active' })).status, 200);
  assert.equal(runtime.getConfig().mode, 'active');
  assert.equal((await post('/api/mode', { mode: 'bad' })).status, 400);
  let response = await post('/api/probe', { scenarioId: 'ai_agy_codex', applySwitch: true });
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(runtime.calls.probes[0], { scenarioId: 'ai_agy_codex', applySwitch: false });
  response = await post('/api/probe', {});
  assert.equal(response.status, 200);
  assert.deepEqual(runtime.calls.probes[1], { applySwitch: false });
  assert.equal((await post('/api/probe', { scenarioId: 'unknown' })).status, 400);
  assert.equal((await post('/api/mode', { mode: 'dry-run' })).status, 200);
  assert.equal(runtime.getConfig().mode, 'dry-run');
}));

test('发现结果按契约脱敏，脚本可按客户端生成并下载', () => withApp(async ({ request, runtime }) => {
  const discover = await request('/api/discover');
  assert.equal(parse(discover).detected[0].hasSecret, true);
  assert.doesNotMatch(discover.text, /do-not-disclose|"secret"/);
  assert.equal(runtime.calls.discovers, 1);
  const artifact = await request('/api/override?client=flclash');
  assert.equal(parse(artifact).summary.client, 'flclash');
  const script = await request('/override.js?client=verge');
  assert.equal(script.status, 200);
  assert.match(script.headers['content-type'], /javascript/);
  assert.match(script.headers['content-disposition'], /mihomo-smart-ha\.override\.js/);
  assert.match(script.text, /function main/);
  assert.deepEqual(runtime.calls.artifacts, ['flclash', 'verge']);
  assert.equal((await request('/override.js?client=bad')).status, 400);
}));

test('发现导入接口校验输入和请求来源，且对运行时结果再次脱敏', () => withApp(async ({ request, runtime, port }) => {
  const calls = [];
  runtime.applyDiscoveredController = async selection => {
    calls.push(selection);
    return { applied: { client: 'verge', controllerUrl: 'http://127.0.0.1:9097', hasSecret: true,
      configPath: 'fake/path', secretValue: 'discovery-private-secret' } };
  };
  const post = (body, headers = jsonHeaders) => request('/api/discover/apply', { method: 'POST', headers, body });
  for (const body of [null, [], { configPath: 1 }, { configPath: null }, { client: 'bad' }, { client: null },
    { extra: 'no' }, '{"__proto__":{"polluted":true}}', '{"constructor":{"prototype":{"polluted":true}}}']) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await post({}, {})).status, 415);
  assert.equal((await post({}, { ...jsonHeaders, Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({}, { ...jsonHeaders, Host: `evil.example:${port}` })).status, 403);
  assert.equal(calls.length, 0);
  const response = await post({ configPath: 'fake/path', client: 'flclash' }, { ...jsonHeaders, Origin: `http://127.0.0.1:${port}` });
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(calls[0], { configPath: 'fake/path', client: 'flclash' });
  assert.deepEqual(parse(response).applied, { client: 'verge', controllerUrl: 'http://127.0.0.1:9097', hasSecret: true, configPath: 'fake/path' });
  assert.doesNotMatch(response.text, /private-secret|secretValue/);
  runtime.applyDiscoveredController = async () => ({ ok: false, reason: 'unavailable' });
  const missing = await post({});
  assert.equal(missing.status, 404);
  assert.equal(parse(missing).error, '未发现匹配的本机客户端控制器配置');
  delete runtime.applyDiscoveredController;
  assert.equal((await post({})).status, 501);
}));

test('订阅代拉输出正文、来源、缓存状态和错误状态', () => withApp(async ({ request, runtime }) => {
  const result = await request('/sub/my%20id');
  assert.equal(result.status, 200);
  assert.match(result.text, /proxies:/);
  assert.equal(result.headers['x-smartha-source'], 'last-known-good');
  assert.equal(result.headers['x-smartha-from-cache'], 'true');
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.deepEqual(runtime.calls.relays, ['my id']);
  assert.equal((await request('/sub/missing')).status, 502);
}));

test('前端按非港优先及 EWMA 展示节点，并将节点名作为文本', async () => {
  class Element {
    constructor(tag = 'div') {
      this.tag = tag; this.children = []; this.dataset = {}; this.value = ''; this.textContent = '';
      this.classList = { add() {}, remove() {}, toggle() {} };
    }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener() {}
    setAttribute() {}
    querySelector(selector) {
      if (selector === '.subscription-row') return this.children.find((item) => item.className === 'subscription-row') || null;
      if (selector === '.subscription-empty') return this.children.find((item) => item.className === 'subscription-empty empty') || null;
      return null;
    }
  }
  const elements = new Map();
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
    querySelectorAll() { return []; },
    createElement(tag) { return new Element(tag); },
    createTextNode(text) { const node = new Element('#text'); node.textContent = text; return node; },
  };
  const candidate = (name, isHk, ewmaDelayMs) => ({ name, isHk, ewmaDelayMs, healthy: true, lastDelayMs: 50, consecutiveFailures: 0, quarantinedUntil: null });
  const config = createDefaultConfig();
  config.mihomo.hasSecret = false;
  const state = { mode: 'dry-run', controllerConnected: true, scenarios: { daily_non_hk: { candidates: [
    candidate('香港', true, 5), candidate('慢', false, 120), candidate('<img src=x>', false, 30), candidate('无延迟', false, null),
  ] } } };
  const source = await readFile(new URL('../src/web/app.js', import.meta.url), 'utf8');
  const context = { document, navigator: {}, window: {}, location: { port: '17890' },
    fetch: async (path) => ({ ok: true, json: async () => path === '/api/config' ? config : state }),
    setInterval() {}, setTimeout() {}, clearTimeout() {}, URL, Date, console };
  new vm.Script(source).runInNewContext(context);
  await new Promise((resolve) => setImmediate(resolve));
  const rows = elements.get('daily-candidates').children;
  assert.deepEqual(rows.map((row) => row.children[0].textContent), ['<img src=x>', '慢', '无延迟', '香港']);
  assert.equal(rows[0].children[0].children.length, 0);
  assert.equal(rows[0].children[1].children[0].textContent, '非港');
  assert.equal(rows[3].children[1].children[0].textContent, '香港');
});

test('前端对单个配置直接导入，多个配置等待用户选择，并保持其他未保存输入', async () => {
  class Element {
    constructor(tag = 'div') {
      this.tag = tag; this.children = []; this.dataset = {}; this.value = ''; this.textContent = '';
      this.listeners = {}; this.classList = { add() {}, remove() {}, toggle() {} };
    }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    setAttribute() {}
    querySelector(selector) {
      if (selector === '.subscription-row') return this.children.find(item => item.className === 'subscription-row') || null;
      if (selector === '.subscription-empty') return this.children.find(item => item.className === 'subscription-empty empty') || null;
      return null;
    }
    click() { return this.listeners.click({ currentTarget: this }); }
  }
  const elements = new Map();
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
    querySelectorAll() { return []; },
    createElement(tag) { return new Element(tag); },
    createTextNode(text) { const node = new Element('#text'); node.textContent = text; return node; },
  };
  const config = createDefaultConfig();
  config.mihomo.hasSecret = false;
  const one = { client: 'verge', controllerUrl: 'http://127.0.0.1:10001', hasSecret: true, configPath: 'verge/config.yaml' };
  const two = { client: 'flclash', controllerUrl: 'http://127.0.0.1:10002', hasSecret: false, configPath: '<img src=x>/config.yaml' };
  let detected = [one];
  const posts = [];
  const state = { mode: 'dry-run', controllerConnected: false, scenarios: {} };
  const fetch = async (path, options = {}) => {
    let result;
    if (path === '/api/config') result = config;
    else if (path === '/api/state') result = state;
    else if (path === '/api/discover') result = { detected };
    else if (path === '/api/discover/apply') {
      const selection = JSON.parse(options.body);
      posts.push(selection);
      const applied = detected.find(item => item.configPath === selection.configPath);
      result = { applied, config: { ...config, mihomo: { ...config.mihomo, controllerUrl: applied.controllerUrl, hasSecret: applied.hasSecret } } };
    } else throw new Error(`Unexpected request ${path}`);
    return { ok: true, json: async () => result };
  };
  const source = await readFile(new URL('../src/web/app.js', import.meta.url), 'utf8');
  new vm.Script(source).runInNewContext({ document, navigator: {}, window: {}, location: { port: '17890' },
    fetch, setInterval() {}, setTimeout() {}, clearTimeout() {}, URL, Date, console });
  await new Promise(resolve => setImmediate(resolve));
  elements.get('custom-domains').value = 'unsaved.example';
  await elements.get('discover').click();
  assert.deepEqual(posts, [{ configPath: one.configPath }]);
  assert.equal(elements.get('controller-url').value, one.controllerUrl);
  assert.match(elements.get('controller-secret').placeholder, /已保存/);
  assert.match(elements.get('discover-result').textContent, /Clash Verge.*无需手动输入 Secret/);
  assert.equal(elements.get('custom-domains').value, 'unsaved.example');
  detected = [one, two];
  await elements.get('discover').click();
  assert.equal(posts.length, 1, 'multiple candidates require an explicit selection');
  const choices = elements.get('discovery-choices').children;
  assert.equal(choices.length, 2);
  assert.match(choices[0].children[0].textContent, /Clash Verge.*含密钥/);
  assert.match(choices[1].children[0].textContent, /FlClash.*无密钥/);
  assert.equal(choices[1].children[1].textContent, two.configPath);
  assert.equal(choices[1].children[1].children.length, 0, 'file paths are text, not HTML');
  await choices[1].click();
  assert.deepEqual(posts[1], { configPath: two.configPath });
  assert.equal(elements.get('controller-url').value, two.controllerUrl);
  assert.match(elements.get('discover-result').textContent, /未设置密钥/);
  assert.equal(elements.get('discovery-choices').children.length, 0);
  detected = [];
  await elements.get('discover').click();
  assert.equal(posts.length, 2);
  assert.match(elements.get('discover-result').textContent, /没有发现/);
});
