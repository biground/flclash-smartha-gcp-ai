import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { createSmartHaRuntime, createMockMihomoServer, createAppServer, MihomoClient } from '../../src/index.mjs';

const cert = await readFile(new URL('../fixtures/r016-localhost-cert.pem', import.meta.url));
const key = await readFile(new URL('../fixtures/r016-localhost-key.pem', import.meta.url));
const root = await mkdtemp(join(tmpdir(), 'smartha-016-'));
const seen = { connect: [], http: [], encodings: [], auth: [] };
let finishHang;
const hangClosed = new Promise(resolve => { finishHang = resolve; });
let finishTunnel;
const tunnelClosed = new Promise(resolve => { finishTunnel = resolve; });
const node = name => ({ name, type: 'ss', server: 'node.invalid', port: 443, cipher: 'aes-128-gcm', password: 'fixture' });
async function assertClosed(promise, label) {
  let timer;
  try { await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} socket was not closed`)), 1000); })]); }
  finally { clearTimeout(timer); }
}
const tlsTarget = https.createServer({ cert, key }, (req, res) => {
  seen.encodings.push(req.headers['accept-encoding']);
  if (req.url === '/redirect') { res.writeHead(302, { location: '/a' }); return res.end(); }
  res.end(stringify({ proxies: [node(req.url === '/a' ? '日本' : '美国')] }));
});
const proxy = http.createServer((req, res) => {
  seen.http.push(req.url);
  seen.encodings.push(req.headers['accept-encoding']);
  seen.auth.push(req.headers.authorization ?? null);
  const target = new URL(req.url);
  if (target.pathname === '/sub') { res.writeHead(503); return res.end(); }
  if (target.pathname === '/redirect') { res.writeHead(302, { location: 'http://second.invalid/done' }); return res.end(); }
  if (target.pathname === '/loop') { res.writeHead(302, { location: '/loop' }); return res.end(); }
  if (target.pathname.startsWith('/hops/')) {
    const remaining = Number(target.pathname.slice(6));
    if (remaining) { res.writeHead(307, { location: `/hops/${remaining - 1}` }); return res.end(); }
  }
  if (target.pathname === '/compressed') { res.writeHead(200, { 'content-encoding': 'gzip' }); return res.end('not really gzip'); }
  if (target.pathname === '/large') { res.writeHead(200); res.write('0123456789'); return res.end('abcdefghij'); }
  if (target.pathname === '/hang') { res.once('close', finishHang); res.writeHead(200); res.write('part'); return; }
  res.end(stringify({ proxies: [node('直连代理')] }));
});
const sockets = new Set();
proxy.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
proxy.on('connect', (req, socket, head) => {
  seen.connect.push(req.url);
  if (req.url === 'stall.invalid:443') { socket.once('end', finishTunnel); socket.resume(); return; }
  if (req.url === 'refused.invalid:443') { socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return; }
  if (head.length) socket.unshift(head);
  socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  tlsTarget.emit('connection', socket);
});
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve)); // Guard automatically registers this ephemeral loopback listener.
const proxyPort = proxy.address().port;
const controller = await createMockMihomoServer({ secret: 'fixture-secret', mixedPort: proxyPort, httpPort: 2 });
const subscriptions = ['a', 'b'].map(id => ({ id, name: id, enabled: true, url: `https://blocked.invalid/${id}` }));
const runtime = createSmartHaRuntime({ dataDir: root, config: { mihomo: { controllerUrl: controller.url, secret: 'fixture-secret' }, scenarios: { sub_update: { subscriptions } } }, relayOptions: { timeoutMs: 1200 } });
const app = createAppServer(runtime);
try {
  await assert.rejects(fetch(subscriptions[0].url), /fetch failed|fixture/i, 'direct route must not reach the Internet');
  assert.deepEqual(await new MihomoClient({ controllerUrl: controller.url, secret: 'fixture-secret' }).getConfigs(), { 'mixed-port': proxyPort, port: 2 });
  await assert.rejects(new MihomoClient({ controllerUrl: controller.url, secret: 'wrong' }).getConfigs(), /401/);
  const first = await runtime.fetchSubscriptionRelay('a');
  assert.equal(first.ok, true, first.warning);
  assert.equal(first.source, 'mihomo-proxy');
  assert.equal(first.nodeCount, 1);
  assert.ok(seen.connect.includes('blocked.invalid:443'));
  assert.ok(controller.requestHistory.some(item => item.path === '/configs'));
  await app.start(0);
  const merged = await fetch(`http://127.0.0.1:${app.getAddress().port}/sub/all`);
  assert.equal(merged.status, 200);
  assert.deepEqual(parse(await merged.text()).proxies.map(item => item.name), ['[a] 日本', '[b] 美国']);

  controller.state.mixedPort = 0;
  controller.state.httpPort = proxyPort;
  assert.equal((await runtime.fetchSubscriptionRelay('b')).source, 'mihomo-proxy', 'HTTP port is the fallback when mixed-port is disabled');
  controller.state.httpPort = 0;
  const cached = await runtime.fetchSubscriptionRelay('a');
  assert.equal(cached.source, 'cache-fallback');
  assert.equal(cached.fromCache, true);
  assert.match(cached.warning, /mihomo-proxy:.*direct:/);

  const directServer = http.createServer((req, res) => res.end(stringify({ proxies: [node('直连')] })));
  await new Promise(resolve => directServer.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${directServer.address().port}/sub`;
    controller.state.mixedPort = proxyPort;
    await runtime.updateConfig({ scenarios: { sub_update: { subscriptions: [{ id: 'direct', name: 'direct', url, enabled: true }] } } });
    assert.equal((await runtime.fetchSubscriptionRelay('direct')).source, 'direct');
    assert.ok(seen.http.includes(url), 'proxy failed before direct route succeeded');
    const replacement = await createMockMihomoServer({ secret: 'new-secret', mixedPort: proxyPort });
    try {
      await runtime.updateConfig({ mihomo: { controllerUrl: replacement.url, secret: 'new-secret' }, scenarios: { sub_update: { subscriptions } } });
      assert.equal((await runtime.fetchSubscriptionRelay('a')).source, 'mihomo-proxy');
      assert.ok(replacement.requestHistory.some(item => item.path === '/configs'));
    } finally { await replacement.closeAsync(); }
  } finally { await new Promise(resolve => directServer.close(resolve)); }

  const requestsBeforeCustom = controller.requestHistory.length;
  for (const relayOptions of [
    { fetcher: async () => stringify({ proxies: [node('custom')] }) },
    { channels: [{ name: 'custom-channel', fetcher: async () => stringify({ proxies: [node('custom')] }) }] },
  ]) {
    const custom = createSmartHaRuntime({ dataDir: join(root, `custom-${requestsBeforeCustom}-${Object.keys(relayOptions)[0]}`),
      config: { mihomo: { controllerUrl: controller.url, secret: 'fixture-secret' }, scenarios: { sub_update: { subscriptions } } }, relayOptions });
    assert.equal((await custom.fetchSubscriptionRelay('a')).ok, true);
  }
  assert.equal(controller.requestHistory.length, requestsBeforeCustom, 'explicit transport options must not discover a proxy');

  const { fetchViaLocalHttpProxy } = await import('../../src/core/http-proxy-fetch.mjs');
  const opts = { proxyPort, maxBytes: 4096 };
  for (const host of ['example.com', '127.0.0.2', '[::1]', '', 'localhost.evil']) {
    await assert.rejects(fetchViaLocalHttpProxy('http://blocked.invalid/a', { ...opts, proxyHost: host }), /proxyHost/);
  }
  for (const port of [0, 65536, 1.5, '123']) await assert.rejects(fetchViaLocalHttpProxy('http://blocked.invalid/a', { proxyPort: port }), /proxyPort/);
  const httpsRedirect = await fetchViaLocalHttpProxy('https://blocked.invalid/redirect', opts);
  assert.equal(httpsRedirect.status, 200);
  assert.match(await new Response(httpsRedirect.body).text(), /日本/);
  const redirect = await fetchViaLocalHttpProxy('http://first.invalid/redirect', { ...opts, headers: { authorization: 'Bearer private', 'accept-encoding': 'gzip' } });
  assert.equal(redirect.status, 200);
  await redirect.body.cancel();
  assert.deepEqual(seen.auth.slice(-2), ['Bearer private', null]);
  assert.ok(seen.encodings.every(item => item === 'identity'));
  const fiveHops = await fetchViaLocalHttpProxy('http://first.invalid/hops/5', opts);
  assert.equal(fiveHops.status, 200);
  await fiveHops.body.cancel();
  await assert.rejects(fetchViaLocalHttpProxy('http://first.invalid/hops/6', opts), /redirect/i);
  await assert.rejects(fetchViaLocalHttpProxy('http://first.invalid/loop', opts), /redirect/i);
  await assert.rejects(fetchViaLocalHttpProxy('http://first.invalid/compressed', opts), /encoding/i);
  const oversized = await fetchViaLocalHttpProxy('http://first.invalid/large', { ...opts, maxBytes: 12 });
  await assert.rejects(new Response(oversized.body).text(), /byte limit/i);
  const abort = new AbortController();
  const hanging = await fetchViaLocalHttpProxy('http://first.invalid/hang', { ...opts, signal: abort.signal });
  const reader = hanging.body.getReader();
  await reader.read();
  abort.abort();
  await assert.rejects(reader.read(), /abort/i);
  await assertClosed(hangClosed, 'response');
  await assert.rejects(fetchViaLocalHttpProxy('https://stall.invalid/a', { ...opts, signal: AbortSignal.timeout(100) }), /abort|timeout/i);
  await assertClosed(tunnelClosed, 'CONNECT');
  await assert.rejects(fetchViaLocalHttpProxy('https://refused.invalid/a', opts), /502/);
  await assert.rejects(fetchViaLocalHttpProxy('https://wrong.invalid/a', opts), /certificate|hostname|altname/i);
  console.log('R016 proxy integration passed');
} finally {
  await app.stop();
  await controller.closeAsync();
  for (const socket of sockets) socket.destroy();
  proxy.closeAllConnections();
  await new Promise(resolve => proxy.close(resolve));
  tlsTarget.closeAllConnections();
  await rm(root, { recursive: true, force: true });
}
