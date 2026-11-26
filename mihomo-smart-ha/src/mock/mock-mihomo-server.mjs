import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Isolated fault-injection controller. Always binds 127.0.0.1:0; never forwards requests.
 * probes[nodeName][url] = number | { delay, targetStatus, status, waitMs, message }.
 * status is the controller fault; targetStatus is the probed HTTP endpoint status.
 * subscriptions[path] = string | { body, status, waitMs, contentType }.
 * Await the factory, then use server.url, setProbe(), setSubscription(), closeAsync().
 */
export async function createMockMihomoServer(initialState = {}) {
  const state = structuredClone({ version: 'mock-mihomo-1.0', secret: '', proxies: {}, probes: {}, subscriptions: {}, ...initialState });
  for (const [name, proxy] of Object.entries(state.proxies)) {
    state.proxies[name] = { name, type: 'Shadowsocks', alive: true, history: [], extra: {}, ...proxy };
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    server.requestHistory.push({ method: req.method, path: url.pathname });
    const json = (status, body) => {
      if (res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(body));
    };
    try {
      if ((url.pathname === '/version' || url.pathname === '/configs' || url.pathname.startsWith('/proxies')) && state.secret && req.headers.authorization !== `Bearer ${state.secret}`) {
        return json(401, { message: 'Unauthorized' });
      }
      if (req.method === 'GET' && url.pathname === '/version') return json(200, { version: state.version, meta: true });
      if (req.method === 'GET' && url.pathname === '/configs') return json(200, state.configs ?? { 'mixed-port': state.mixedPort ?? 0, port: state.httpPort ?? 0 });
      if (req.method === 'GET' && url.pathname === '/proxies') return json(200, { proxies: state.proxies });
      const delayMatch = url.pathname.match(/^\/proxies\/([^/]+)\/delay$/);
      if (req.method === 'GET' && delayMatch) {
        const nodeName = decodeURIComponent(delayMatch[1]);
        const target = url.searchParams.get('url');
        if (!state.proxies[nodeName]) return json(404, { message: 'Proxy not found' });
        server.probeCounts[nodeName] ??= Object.create(null);
        server.probeCounts[nodeName][target] = (server.probeCounts[nodeName][target] ?? 0) + 1;
        const expected = url.searchParams.get('expected');
        server.probeHistory.push({ nodeName, url: target, timeout: Number(url.searchParams.get('timeout')), expected });
        const configured = state.probes[nodeName]?.[target] ?? state.probes[nodeName]?.['*'] ?? { status: 504 };
        const result = typeof configured === 'number' ? { delay: configured } : configured;
        server.concurrentProbes += 1;
        server.maxConcurrentProbes = Math.max(server.maxConcurrentProbes, server.concurrentProbes);
        try {
          if (result.waitMs > 0) await sleep(result.waitMs);
          const controllerOk = (result.status ?? 200) < 400 && Number.isFinite(result.delay) && result.delay > 0;
          const satisfied = controllerOk && (!expected || expected === '*' || expected.split(/[,/]/).some(part => {
            const [min, max = min] = part.split('-').map(Number);
            return (result.targetStatus ?? 200) >= min && (result.targetStatus ?? 200) <= max;
          }));
          const proxy = state.proxies[nodeName], time = new Date().toISOString();
          proxy.alive = controllerOk;
          proxy.history = [...(proxy.history ?? []), { time, delay: controllerOk ? result.delay : 0 }].slice(-10);
          proxy.extra ??= {};
          proxy.extra[target] = { alive: satisfied, history: [...(proxy.extra[target]?.history ?? []), { time, delay: satisfied ? result.delay : 0 }].slice(-10) };
          if (!controllerOk) return json(result.status >= 400 ? result.status : 503, { message: result.message ?? 'Invalid delay or unreachable' });
          return json(200, { delay: result.delay });
        } finally { server.concurrentProbes -= 1; }
      }
      const groupMatch = url.pathname.match(/^\/proxies\/([^/]+)$/);
      if (req.method === 'GET' && groupMatch) {
        const proxy = state.proxies[decodeURIComponent(groupMatch[1])];
        return json(proxy ? 200 : 404, proxy ?? { message: 'Proxy not found' });
      }
      if (req.method === 'PUT' && groupMatch) {
        const groupName = decodeURIComponent(groupMatch[1]);
        const group = state.proxies[groupName];
        let raw = '';
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 64_000) return json(413, { message: 'Body too large' });
        }
        let body;
        try { body = JSON.parse(raw); } catch { return json(400, { message: 'Invalid JSON' }); }
        if (group?.type?.toLowerCase() !== 'selector' || !group.all?.includes(body.name)) return json(400, { message: 'Invalid selector or member' });
        group.now = body.name;
        server.switchHistory.push({ groupName, proxyName: body.name });
        res.writeHead(204, { connection: 'close' });
        return res.end();
      }
      if (req.method === 'GET' && Object.hasOwn(state.subscriptions, url.pathname)) {
        const configured = state.subscriptions[url.pathname];
        const reply = typeof configured === 'string' ? { body: configured } : configured;
        if (reply.waitMs > 0) await sleep(reply.waitMs);
        if (!res.destroyed) {
          res.writeHead(reply.status ?? 200, { 'content-type': reply.contentType ?? 'text/plain; charset=utf-8', connection: 'close' });
          res.end(reply.body ?? '');
        }
        return;
      }
      json(404, { message: 'Not found' });
    } catch (error) { json(400, { message: error.message }); }
  });
  Object.assign(server, {
    state, requestHistory: [], switchHistory: [], probeHistory: [], probeCounts: Object.create(null),
    concurrentProbes: 0, maxConcurrentProbes: 0,
    setProbe(nodeName, url, result) {
      state.probes[nodeName] ??= Object.create(null);
      state.probes[nodeName][url] = structuredClone(result);
    },
    setSubscription(path, reply) { state.subscriptions[path] = structuredClone(reply); },
    closeAsync() {
      return new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  server.url = `http://127.0.0.1:${server.address().port}`;
  server.controllerUrl = server.url;
  return server;
}
