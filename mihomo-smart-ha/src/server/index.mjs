import http from 'node:http';
import { isIP } from 'node:net';
import { readFile } from 'node:fs/promises';
import { SCENARIO_IDS, mergeConfig, validateConfigContract, RESERVED_GROUP_NAMES } from '../contracts.mjs';
import { normalizeCustomDomainRule } from '../override/index.mjs';

const loopback = new Set(['127.0.0.1', 'localhost', '::1']);
const scenarioIds = Object.values(SCENARIO_IDS);
const staticFiles = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertObject(value, name) {
  if (!isObject(value)) throw new HttpError(400, `${name}必须是对象`);
}

function rejectUnsafeKeys(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new HttpError(400, '配置包含不允许的字段');
    rejectUnsafeKeys(item);
  }
}

function numberIn(value, min, max, label, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new HttpError(400, `${label}必须为 ${min} 至 ${max} 之间的${integer ? '整数' : '数字'}`);
  }
}

function boolean(value, label) {
  if (typeof value !== 'boolean') throw new HttpError(400, `${label}必须是布尔值`);
}

function httpUrl(value, label) {
  try {
    const url = new URL(value);
    if (typeof value !== 'string' || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
  } catch { throw new HttpError(400, `${label}必须是有效的 HTTP(S) 地址`); }
}

function validateConfig(config, allowRemote) {
  assertObject(config, '配置');
  for (const key of ['mihomo', 'hysteresis', 'filters', 'scenarios']) assertObject(config[key], key);
  if (!['dry-run', 'active'].includes(config.mode)) throw new HttpError(400, '模式必须为 dry-run 或 active');
  if (typeof config.listenHost !== 'string' || (!allowRemote && !loopback.has(config.listenHost.toLowerCase()))) throw new HttpError(400, '监听地址必须是回环地址');
  numberIn(config.listenPort, 0, 65535, '端口', true); // 0 requests an isolated OS-assigned port.
  const m = config.mihomo;
  try { validateConfigContract(config, RESERVED_GROUP_NAMES); }
  catch (error) { throw new HttpError(400, error.message); }
  httpUrl(m.controllerUrl, '控制器地址');
  if (typeof m.secret !== 'string') throw new HttpError(400, '控制器密钥必须是字符串');
  numberIn(m.probeConcurrency, 1, 128, '探测并发数', true);
  numberIn(m.probeTimeoutMs, 1, 30000, '探测超时', true);
  numberIn(m.checkIntervalSec, 1, 86400, '探测间隔', true);
  const h = config.hysteresis;
  numberIn(h.minImprovementMs, 0, 600000, '延迟改善阈值');
  numberIn(h.minImprovementRatio, 0, 1, '改善比例阈值');
  numberIn(h.failureThreshold, 1, 100, '连续失败阈值', true);
  numberIn(h.baseCooldownSec, 1, 604800, '基础冷却时间', true);
  numberIn(h.maxCooldownSec, 1, 604800, '最大冷却时间', true);
  if (h.baseCooldownSec > h.maxCooldownSec) throw new HttpError(400, '基础冷却时间不能大于最大冷却时间');
  numberIn(h.ewmaAlpha, 0.001, 1, 'EWMA 系数');
  for (const key of ['hkRegex', 'infoNodeRegex']) {
    if (typeof config.filters[key] !== 'string' || config.filters[key].length > 1024) throw new HttpError(400, `${key} 正则必须是有效字符串`);
    try { new RegExp(config.filters[key], 'i'); } catch { throw new HttpError(400, `${key} 正则语法无效`); }
  }
  boolean(config.filters.allowHkFallbackWhenAllNonHkDead, '香港回退选项');
  for (const id of scenarioIds) {
    const scenario = config.scenarios[id];
    assertObject(scenario, `场景 ${id}`);
    if (scenario.id !== id || typeof scenario.groupName !== 'string' || !scenario.groupName.trim()) throw new HttpError(400, `场景 ${id} 的 ID 或策略组名称无效`);
    boolean(scenario.preferNonHk, `${id} 非港优先选项`);
    httpUrl(scenario.probeUrl, `${id} 主测活地址`);
  }
  const ai = config.scenarios[SCENARIO_IDS.AI_AGY_CODEX];
  if (ai.secondaryProbeUrl !== '') httpUrl(ai.secondaryProbeUrl, 'AI 副测活地址');
  if (ai.relayProbeUrl !== undefined && ai.relayProbeUrl !== '') httpUrl(ai.relayProbeUrl, 'AI 前置测活地址');
  if (ai.relayGroupName !== undefined && typeof ai.relayGroupName !== 'string') throw new HttpError(400, 'AI 前置策略组名称必须是字符串');
  boolean(ai.enableBuiltInAgyDomains, 'AGY 内置域名选项');
  boolean(ai.enableBuiltInCodexDomains, 'Codex 内置域名选项');
  if (!Array.isArray(ai.ruleSets)) throw new HttpError(400, '规则集必须是列表');
  for (const ruleSet of ai.ruleSets) {
    assertObject(ruleSet, '规则集');
    if (typeof ruleSet.name !== 'string' || !/^[a-z0-9_-]+$/i.test(ruleSet.name)) throw new HttpError(400, '规则集名称仅支持字母、数字、下划线或连字符');
    httpUrl(ruleSet.url, '规则集地址');
    if (!['domain', 'ipcidr', 'classical'].includes(ruleSet.behavior ?? 'domain')) throw new HttpError(400, '规则集类型必须为 domain、ipcidr 或 classical');
    if (!['yaml', 'text', 'mrs'].includes(ruleSet.format ?? 'yaml')) throw new HttpError(400, '规则集格式必须为 yaml、text 或 mrs');
  }
  if (!Array.isArray(ai.customDomains)) throw new HttpError(400, '自定义域名必须是列表');
  for (const rule of ai.customDomains) {
    if (typeof rule !== 'string') throw new HttpError(400, '自定义域名必须是字符串');
    const line = rule.trim();
    if (/^PROCESS-(?:NAME|PATH)(?:-REGEX)?\s*(?:,|$)/i.test(line)) throw new HttpError(400, '当前策略仅支持按目标域名 / RULE-SET 分流，请勿填入进程规则');
    if (!normalizeCustomDomainRule(line, ai.groupName)) throw new HttpError(400, '自定义规则仅支持域名、DOMAIN、DOMAIN-SUFFIX、DOMAIN-KEYWORD 或 RULE-SET');
  }
  const subScenario = config.scenarios[SCENARIO_IDS.SUB_UPDATE];
  boolean(subScenario.bindProxyProviders, '订阅代理提供者绑定选项');
  if (!Array.isArray(subScenario.subscriptionDomains) || subScenario.subscriptionDomains.some((item) => typeof item !== 'string')) throw new HttpError(400, '订阅域名必须是字符串列表');
  const subscriptions = subScenario.subscriptions;
  if (!Array.isArray(subscriptions)) throw new HttpError(400, '订阅源必须是列表');
  const seen = new Set();
  for (const sub of subscriptions) {
    assertObject(sub, '订阅源');
    if (/^all$/i.test(sub.id)) throw new HttpError(400, 'all 为多机场合体订阅保留路径 /sub/all，请使用其他订阅 ID');
    if (typeof sub.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(sub.id) || seen.has(sub.id)) throw new HttpError(400, '订阅 ID 必须唯一且仅包含字母、数字、下划线或连字符');
    if (typeof sub.name !== 'string' || !sub.name.trim()) throw new HttpError(400, '订阅名称不能为空');
    httpUrl(sub.url, '订阅地址');
    if (typeof sub.enabled !== 'boolean') throw new HttpError(400, '订阅启用状态必须是布尔值');
    seen.add(sub.id);
  }
  const daily = config.scenarios[SCENARIO_IDS.DAILY_NON_HK];
  boolean(daily.excludeHkStrict, '日常严格排除香港选项');
  numberIn(daily.toleranceMs, 0, 600000, '日常延迟阈值');
}

function publicConfig(config) {
  const copy = structuredClone(config);
  const hasSecret = Boolean(copy.mihomo.secret);
  copy.mihomo = { ...copy.mihomo, secret: '', hasSecret, secretMasked: hasSecret ? '***' : '' };
  return copy;
}

function preparePatch(input) {
  assertObject(input, '配置');
  rejectUnsafeKeys(input);
  const patch = structuredClone(input);
  if ('mihomo' in patch) {
    assertObject(patch.mihomo, 'mihomo');
    const m = patch.mihomo;
    if ('keepSecret' in m && typeof m.keepSecret !== 'boolean') throw new HttpError(400, 'keepSecret 必须是布尔值');
    if ('clearSecret' in m && typeof m.clearSecret !== 'boolean') throw new HttpError(400, 'clearSecret 必须是布尔值');
    if ('secret' in m && typeof m.secret !== 'string') throw new HttpError(400, '控制器密钥必须是字符串');
    if (m.clearSecret === true) m.secret = '';
    else if (m.keepSecret === true || m.secret === '' || m.secret === '***') delete m.secret;
    delete m.keepSecret;
    delete m.clearSecret;
    delete m.hasSecret;
    delete m.secretMasked;
  }
  return patch;
}

async function jsonBody(req) {
  if (!/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] || '')) throw new HttpError(415, '写入请求必须使用 application/json');
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size <= 1024 * 1024) parts.push(part);
  }
  if (size > 1024 * 1024) throw new HttpError(413, '请求体过大');
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw new HttpError(400, 'JSON 请求体无效'); }
}

function safeHost(req, address, allowRemote, boundHost) {
  try {
    const raw = req.headers.host;
    if (!raw || /[\s/@\\?#]/.test(raw)) return false;
    const url = new URL(`http://${raw}`);
    const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const knownHost = loopback.has(hostname) || (allowRemote && (isIP(hostname) || (hostname === boundHost && !['0.0.0.0', '::'].includes(boundHost))));
    return Boolean(knownHost) && Number(url.port || 80) === address.port;
  } catch { return false; }
}

function checkOrigin(req, address) {
  const origin = req.headers.origin;
  if (!origin) return;
  try {
    const url = new URL(origin);
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(host) || url.origin !== origin || url.host.toLowerCase() !== req.headers.host.toLowerCase() || Number(url.port || 80) !== address.port) throw new Error();
  } catch { throw new HttpError(403, '写入请求的来源必须是本机同源地址'); }
}

function headerValue(value) {
  return String(value ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, 512);
}

export function createAppServer(runtimeService, options = {}) {
  const allowRemote = options.allowRemote === true;
  let boundHost = '';
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    res.setHeader('Cache-Control', 'no-store');
    const send = (status, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type });
      res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
    };
    try {
      if (!safeHost(req, server.address(), allowRemote, boundHost)) throw new HttpError(403, 'Host 必须为本机服务地址');
      const url = new URL(req.url, 'http://localhost');
      const { pathname } = url;
      const method = req.method;
      if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
        checkOrigin(req, server.address());
        if (!/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] || '')) throw new HttpError(415, '写入请求必须使用 application/json');
      }
      if (method === 'GET' && pathname === '/api/health') return send(200, { ok: true, ...(options.daemon ? { daemon: { pid: options.daemon.pid, instanceId: options.daemon.instanceId } } : {}) });
      if (method === 'POST' && pathname === '/api/daemon/stop') {
        if (!options.daemon || req.headers.authorization !== `Bearer ${options.daemon.token}`) throw new HttpError(403, '守护进程身份验证失败');
        send(200, { ok: true });
        setImmediate(() => { void options.onShutdown(); });
        return;
      }
      if (method === 'GET' && pathname === '/api/state') return send(200, await runtimeService.getState());
      if (method === 'GET' && pathname === '/api/geo-guard') {
        if (typeof runtimeService.getGeoGuardStatus !== 'function') throw new HttpError(501, '当前运行时不支持 GeoGuard');
        return send(200, await runtimeService.getGeoGuardStatus());
      }
      if (method === 'POST' && pathname === '/api/geo-guard/scan') {
        await jsonBody(req);
        if (typeof runtimeService.scanGeoGuard !== 'function') throw new HttpError(501, '当前运行时不支持 GeoGuard');
        return send(200, await runtimeService.scanGeoGuard());
      }
      if (method === 'POST' && pathname === '/api/geo-guard/clear') {
        const body = await jsonBody(req);
        assertObject(body, '清理参数');
        if ('nodeName' in body && body.nodeName !== null && typeof body.nodeName !== 'string') throw new HttpError(400, 'nodeName 必须是字符串');
        if (typeof runtimeService.clearGeoBlockedNodes !== 'function') throw new HttpError(501, '当前运行时不支持 GeoGuard');
        return send(200, { geoBlockedNodes: await runtimeService.clearGeoBlockedNodes(body.nodeName || null) });
      }
      if (method === 'GET' && pathname === '/api/config') return send(200, publicConfig(await runtimeService.getConfig()));
      if (method === 'PUT' && pathname === '/api/config') {
        const patch = preparePatch(await jsonBody(req));
        validateConfig(mergeConfig(await runtimeService.getConfig(), patch), allowRemote);
        await runtimeService.updateConfig(patch);
        return send(200, publicConfig(await runtimeService.getConfig()));
      }
      if (method === 'POST' && pathname === '/api/mode') {
        const body = await jsonBody(req);
        if (!isObject(body) || !['dry-run', 'active'].includes(body.mode)) throw new HttpError(400, '模式必须为 dry-run 或 active');
        await runtimeService.updateConfig({ mode: body.mode });
        return send(200, { mode: body.mode });
      }
      if (method === 'POST' && pathname === '/api/probe') {
        const body = await jsonBody(req);
        if (!isObject(body) || ('scenarioId' in body && !scenarioIds.includes(body.scenarioId))) throw new HttpError(400, '场景 ID 无效');
        const probeOptions = { ...(body.scenarioId ? { scenarioId: body.scenarioId } : {}), applySwitch: false };
        return send(200, await runtimeService.runHealthCheckCycle(probeOptions));
      }
      if (method === 'GET' && pathname === '/api/discover') {
        const result = await runtimeService.discoverLocalControllers();
        const detected = (result.detected || []).map(({ client, controllerUrl, hasSecret, configPath }) => ({ client, controllerUrl, hasSecret: Boolean(hasSecret), configPath }));
        return send(200, { detected });
      }
      if (method === 'POST' && pathname === '/api/discover/apply') {
        const body = await jsonBody(req);
        assertObject(body, '识别选择');
        rejectUnsafeKeys(body);
        if (Object.keys(body).some(key => !['configPath', 'client'].includes(key)) ||
          ('configPath' in body && typeof body.configPath !== 'string') ||
          ('client' in body && !['verge', 'flclash', 'universal'].includes(body.client))) {
          throw new HttpError(400, '识别选择无效');
        }
        if (typeof runtimeService.applyDiscoveredController !== 'function') throw new HttpError(501, '当前运行时不支持自动导入');
        const result = await runtimeService.applyDiscoveredController(body);
        if (!result?.applied) throw new HttpError(404, '未发现匹配的本机客户端控制器配置');
        const { client, controllerUrl, hasSecret, configPath } = result.applied;
        return send(200, { applied: { client, controllerUrl, hasSecret: Boolean(hasSecret), configPath }, config: publicConfig(await runtimeService.getConfig()) });
      }
      if (method === 'GET' && (pathname === '/api/override' || pathname === '/override.js')) {
        const client = url.searchParams.get('client') || 'universal';
        if (!['verge', 'flclash', 'universal'].includes(client)) throw new HttpError(400, '不支持的客户端类型');
        const artifact = await runtimeService.buildOverrideArtifact(client, { standalone: url.searchParams.get('standalone') === '1' });
        if (pathname === '/api/override') return send(200, artifact);
        res.setHeader('Content-Disposition', 'attachment; filename="mihomo-smart-ha.override.js"');
        return send(200, artifact.script, 'text/javascript; charset=utf-8');
      }
      if (method === 'GET' && pathname === '/sub/all') {
        const result = await runtimeService.fetchMergedSubscription();
        res.setHeader('X-SmartHA-Source', headerValue(result.source ?? 'unavailable'));
        res.setHeader('X-SmartHA-From-Cache', String(Boolean(result.fromCache)));
        res.setHeader('X-SmartHA-Node-Count', String(result.nodeCount ?? 0));
        if (result.degradedSources?.length) res.setHeader('X-SmartHA-Degraded-Sources', headerValue(result.degradedSources.join(',')));
        if (!result.ok) throw new HttpError(result.status ?? 502, result.warning);
        return send(200, result.content, 'text/yaml; charset=utf-8');
      }
      if (method === 'GET' && pathname.startsWith('/sub/')) {
        let id;
        try { id = decodeURIComponent(pathname.slice(5)); } catch { throw new HttpError(400, '订阅 ID 无效'); }
        if (!id || id.includes('/')) throw new HttpError(400, '订阅 ID 无效');
        if (/^all$/i.test(id)) throw new HttpError(400, 'all 为多机场合体订阅保留路径 /sub/all，请使用其他订阅 ID');
        const result = await runtimeService.fetchSubscriptionRelay(id);
        res.setHeader('X-SmartHA-Source', headerValue(result.source));
        res.setHeader('X-SmartHA-From-Cache', String(Boolean(result.fromCache)));
        if (!result.ok) throw new HttpError(502, '订阅代拉失败，且没有可用缓存');
        return send(200, result.content, 'text/plain; charset=utf-8');
      }
      if (method === 'GET' && staticFiles[pathname]) {
        const [name, contentType] = staticFiles[pathname];
        const content = await readFile(new URL(`../web/${name}`, import.meta.url));
        return send(200, content, contentType);
      }
      throw new HttpError(404, '接口或资源不存在');
    } catch (error) {
      if (!res.headersSent) send(error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.message : '服务处理失败，请检查运行状态' });
      else res.destroy();
    }
  });

  return {
    server,
    start(port = 17890, host = '127.0.0.1') {
      if (typeof host !== 'string' || (!allowRemote && !loopback.has(host.toLowerCase()))) throw new Error('拒绝绑定非回环地址；如确需远程访问，请显式设置 allowRemote');
      return new Promise((resolve, reject) => {
        const onError = (error) => { server.off('listening', onListening); reject(error); };
        const onListening = () => { boundHost = host.toLowerCase(); server.off('error', onError); resolve(server.address()); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
    },
    stop() { return new Promise((resolve, reject) => { if (!server.listening) return resolve(); server.close((error) => error ? reject(error) : resolve()); }); },
    getAddress() { return server.address(); },
  };
}
