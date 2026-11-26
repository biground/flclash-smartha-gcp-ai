import { stringify } from 'yaml';
import { decodeBase64, parseSubscriptionYaml, validateSubscriptionPayload } from './subscription-payload.mjs';

const decode = value => decodeURIComponent(value);
const truth = value => /^(1|true)$/i.test(value ?? '');
const splitCredentials = value => {
  const colon = value.indexOf(':');
  return colon < 0 ? [value, ''] : [value.slice(0, colon), value.slice(colon + 1)];
};

// Field names follow Mihomo v1.19.34 common/convert/{converter,v}.go.
function transport(proxy, values) {
  let network = (values.type || 'tcp').toLowerCase();
  if (network === 'tcp' && values.headerType === 'http') network = 'http';
  else if (network === 'http') network = 'h2';
  proxy.network = network === 'httpupgrade' ? 'ws' : network;
  const path = values.path || '/', host = values.host;
  if (network === 'ws' || network === 'httpupgrade') {
    const opts = { path, headers: host ? { Host: host } : {} };
    if (network === 'httpupgrade') opts['v2ray-http-upgrade'] = true;
    if (values.ed) {
      if (network === 'httpupgrade') opts['v2ray-http-upgrade-fast-open'] = true;
      else { opts['max-early-data'] = Number(values.ed); opts['early-data-header-name'] = 'Sec-WebSocket-Protocol'; }
    }
    if (values.eh) opts['early-data-header-name'] = values.eh;
    proxy['ws-opts'] = opts;
  } else if (network === 'grpc') proxy['grpc-opts'] = { 'grpc-service-name': values.serviceName || '' };
  else if (network === 'h2') proxy['h2-opts'] = { path, ...(host ? { host: [host] } : {}) };
  else if (network === 'http') proxy['http-opts'] = { path: [path], headers: host ? { Host: [host] } : {}, ...(values.method ? { method: values.method } : {}) };
  else if (network === 'xhttp') {
    proxy['xhttp-opts'] = { path, ...(host ? { host } : {}), ...(values.mode ? { mode: values.mode } : {}) };
    // Complex XHTTP extensions are explicit: do not silently discard settings.
    if (values.extra) throw new Error('XHTTP extra settings are not supported');
  }
}

function convertLink(line) {
  const scheme = line.slice(0, line.indexOf(':')).toLowerCase();
  let body = line.slice(line.indexOf('://') + 3);
  if (scheme === 'vmess') {
    let record;
    try { record = JSON.parse(decodeBase64(body)); } catch { /* AEAD URI below */ }
    if (record) {
      const proxy = { name: record.ps, type: 'vmess', server: record.add, port: record.port, uuid: record.id,
        alterId: record.aid ?? 0, cipher: record.scy || 'auto', udp: true, xudp: true,
        tls: /tls$/i.test(record.tls || ''), 'skip-cert-verify': false };
      if (record.sni) proxy.servername = record.sni;
      if (record.alpn) proxy.alpn = record.alpn.split(',');
      if (record.fp) proxy['client-fingerprint'] = record.fp;
      const values = { type: record.type === 'http' ? 'tcp' : record.net || 'tcp', headerType: record.type, path: record.path, host: record.host, serviceName: record.path };
      if (['ws', 'httpupgrade'].includes(values.type) && values.path) {
        const path = new URL(values.path, 'https://path.invalid');
        if (path.searchParams.has('ed')) {
          values.ed = path.searchParams.get('ed'); path.searchParams.delete('ed');
          values.path = path.pathname + path.search;
        }
        values.eh = path.searchParams.get('eh');
      }
      transport(proxy, values);
      return [proxy];
    }
  }
  if (scheme === 'ssr') {
    const [authority, query] = decodeBase64(body, 'any').split('/?');
    const [server, port, protocol, cipher, obfs, password] = authority.split(':');
    const q = new URLSearchParams(query.replaceAll('+', '-').replaceAll('/', '_')), optional = {};
    // decodeUrlSafe intentionally ignores errors for optional SSR fields.
    const decodeOptional = value => Buffer.from(value || '', 'base64url').toString('utf8');
    for (const [src, dst] of [['obfsparam', 'obfs-param'], ['protoparam', 'protocol-param']]) {
      if (q.get(src)) optional[dst] = decodeOptional(q.get(src));
    }
    return [{ name: decodeOptional(q.get('remarks')) || server, type: 'ssr', server, port,
      protocol, cipher, obfs, password: decodeBase64(password, 'any'), udp: true, ...optional }];
  }
  let suffix = '';
  if (scheme === 'ss' && !body.includes('@')) {
    const end = body.search(/[?#]/);
    suffix = end < 0 ? '' : body.slice(end);
    body = decodeBase64(end < 0 ? body : body.slice(0, end), 'any') + suffix;
  }
  let ports;
  const hy2 = /^(?:hysteria2|hy2)(?:\+realm)?$/.test(scheme);
  if (hy2) body = body.replace(/^([^/?#]*:)([\d,-]+)(?=[/?#]|$)/, (match, head, value) => {
    if (!/[,-]/.test(value) || head.includes(']')) return match;
    ports = value; return head + value.split(/[,-]/)[0];
  });
  // An opaque scheme retains explicit HTTP :80 / HTTPS :443.
  let url = new URL(`proxy://${body}`);
  if (scheme === 'vless' && !url.port) {
    body = body.replace(url.host, decodeBase64(url.host));
    url = new URL(`proxy://${body}`);
  }
  const q = url.searchParams, values = Object.fromEntries(q);
  const username = decode(url.username), password = decode(url.password);
  const server = url.hostname.replace(/^\[|\]$/g, '');
  const proxy = { name: decode(url.hash.slice(1)) || `${server}:${url.port || 443}`, type: scheme,
    server, port: url.port || (hy2 ? 443 : ''), udp: true };
  const sni = q.get('sni') || q.get('peer');
  if (sni) proxy[['vmess', 'vless'].includes(scheme) ? 'servername' : 'sni'] = sni;
  if (q.get('alpn')) proxy.alpn = q.get('alpn').split(',');
  proxy['skip-cert-verify'] = truth(q.get('insecure') || q.get('allowInsecure') || q.get('allow-insecure'));
  if (scheme === 'ss') {
    let credentials = `${username}:${password}`;
    if (!url.password) {
      try { credentials = decodeBase64(username, 'any'); }
      catch { credentials = Buffer.from(username, 'base64').toString('utf8'); }
    }
    [proxy.cipher, proxy.password] = splitCredentials(credentials);
    proxy['udp-over-tcp'] = truth(q.get('udp-over-tcp')) || q.get('uot') === '1';
    const [plugin, ...opts] = (q.get('plugin') || '').split(';'), p = Object.fromEntries(opts.map(value => splitCredentials(value.replace('=', ':'))));
    if (plugin.includes('obfs')) { proxy.plugin = 'obfs'; proxy['plugin-opts'] = { mode: p.obfs, host: p['obfs-host'] || '' }; }
    else if (plugin === 'v2ray-plugin') {
      proxy.plugin = plugin; proxy['plugin-opts'] = { mode: p.mode || p.obfs || 'websocket', host: p.host || p['obfs-host'] || '', path: p.path || '/', tls: Object.hasOwn(p, 'tls') };
    } else if (plugin) throw new Error('unsupported SS plugin');
  } else if (['vmess', 'vless'].includes(scheme)) {
    proxy.uuid = username;
    proxy.tls = /tls$/i.test(q.get('security') || '') || q.get('security') === 'reality';
    if (proxy.tls) proxy['client-fingerprint'] = q.get('fp') || 'chrome';
    if (q.get('pcs')) proxy.fingerprint = q.get('pcs');
    if (q.get('pbk')) proxy['reality-opts'] = { 'public-key': q.get('pbk'), 'short-id': q.get('sid') || '',
      ...(q.has('support-x25519mlkem768') ? { 'support-x25519mlkem768': truth(q.get('support-x25519mlkem768')) } : {}) };
    if (q.get('packetEncoding') === 'packet') proxy['packet-addr'] = true;
    else if (q.get('packetEncoding') !== 'none') proxy.xudp = true;
    if (scheme === 'vmess') { proxy.alterId = 0; proxy.cipher = q.get('encryption') || 'auto'; }
    else {
      if (q.get('flow')) proxy.flow = q.get('flow').toLowerCase();
      if (q.get('encryption')) proxy.encryption = q.get('encryption');
    }
    transport(proxy, values);
  } else if (scheme === 'trojan') {
    proxy.password = username; proxy['client-fingerprint'] = q.get('fp') || 'chrome';
    if (q.get('pcs')) proxy.fingerprint = q.get('pcs');
    transport(proxy, values);
  } else if (hy2) {
    proxy.type = 'hysteria2';
    if (ports) proxy.ports = ports;
    if (scheme.endsWith('+realm')) {
      proxy['realm-opts'] = { enable: true, 'server-url': `https://${url.host}`, token: decode(url.username + (url.password ? `:${url.password}` : '')),
        'realm-id': decode(url.pathname.slice(1)), ...(q.has('stun') ? { 'stun-servers': q.getAll('stun') } : {}) };
      if (q.has('auth')) proxy.password = q.get('auth');
    } else proxy.password = username + (url.password ? `:${password}` : '');
    for (const key of ['obfs', 'obfs-password', 'up', 'down']) if (q.has(key)) proxy[key] = q.get(key);
    if (q.get('pinSHA256')) proxy.fingerprint = q.get('pinSHA256');
  } else if (scheme === 'hysteria') {
    proxy.auth_str = q.get('auth') || '';
    for (const key of ['obfs', 'protocol']) if (q.has(key)) proxy[key] = q.get(key);
    proxy.up = q.get('up') || q.get('upmbps') || '10 Mbps';
    proxy.down = q.get('down') || q.get('downmbps') || '100 Mbps';
  } else if (scheme === 'tuic') {
    if (url.password) { proxy.uuid = username; proxy.password = password; } else proxy.token = username;
    for (const [src, dst] of [['congestion_control', 'congestion-controller'], ['udp_relay_mode', 'udp-relay-mode']]) if (q.has(src)) proxy[dst] = q.get(src);
    if (q.get('disable_sni') === '1') proxy['disable-sni'] = true;
  } else if (scheme === 'anytls') {
    proxy.username = username; proxy.password = url.password ? password : username;
    if (q.get('hpkp')) proxy.fingerprint = q.get('hpkp');
  } else if (scheme === 'mierus') {
    return q.getAll('port').map((port, i) => ({ name: `${decode(url.hash.slice(1)) || q.get('profile') || server}:${port}/${q.getAll('protocol')[i]}`,
      type: 'mieru', server, ...(port.includes('-') ? { 'port-range': port } : { port: Number(port) }),
      transport: q.getAll('protocol')[i], username, password, udp: true,
      ...Object.fromEntries(['multiplexing', 'handshake-mode', 'traffic-pattern'].filter(key => q.has(key)).map(key => [key, q.get(key)])) }))
      .filter(proxy => proxy['port-range'] || (Number.isInteger(proxy.port) && proxy.port >= 1 && proxy.port <= 65535));
  } else if (['socks', 'socks5', 'socks5h', 'http', 'https'].includes(scheme)) {
    proxy.type = scheme.startsWith('socks') ? 'socks5' : 'http';
    let credentials = `${username}:${password}`;
    if (!url.password && username) { try { credentials = decodeBase64(username); } catch { /* plaintext username */ } }
    [proxy.username, proxy.password] = splitCredentials(credentials);
    if (scheme === 'https') proxy.tls = true;
  } else throw new Error('unsupported share link');
  return [proxy];
}

export function extractSubscriptionNodes(content) {
  const validation = validateSubscriptionPayload(content);
  if (!validation.ok) throw new Error('订阅内容无效');
  if (validation.format === 'clash-yaml') return parseSubscriptionYaml(content);
  const text = validation.format === 'base64' ? decodeBase64(content.trim().replace(/^\uFEFF/, '')) : content;
  const proxies = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!validateSubscriptionPayload(line).ok) continue;
    // Fail this source rather than silently publishing partially converted credentials.
    proxies.push(...convertLink(line));
  }
  const output = { proxies };
  if (!validateSubscriptionPayload(stringify(output)).ok) throw new Error('分享链接无法转换为有效 Mihomo 节点');
  return output;
}

export async function mergeSubscriptions(relay) {
  const subscriptions = relay.subscriptions.filter(sub => sub.enabled !== false);
  if (!subscriptions.length) return { ok: false, status: 400, warning: '尚未配置已启用的订阅源' };
  const results = await Promise.allSettled(subscriptions.map(async sub => {
    const result = await relay.fetchSubscription(sub.id);
    if (!result.ok) throw new Error('订阅源不可用');
    return { sub, result, config: extractSubscriptionNodes(result.content) };
  }));
  const proxies = [], providers = Object.create(null), used = new Set(['PROXY', 'DIRECT', 'REJECT']);
  const degradedSources = []; let fromCache = false, available = 0;
  function unique(name) { let candidate = name, count = 1; while (used.has(candidate)) candidate = `${name} #${++count}`; used.add(candidate); return candidate; }
  for (const [index, entry] of results.entries()) {
    if (entry.status !== 'fulfilled') { degradedSources.push(subscriptions[index].id); continue; }
    const { sub, result, config } = entry.value;
    // Do not publish a disabled/removed/changed source after an in-flight update.
    if (!relay.subscriptions.some(current => current.id === sub.id && current.url === sub.url && current.enabled !== false)) { degradedSources.push(sub.id); continue; }
    available++; fromCache ||= result.fromCache;
    const prefix = `[${sub.name}] `, local = config.proxies ?? [], mapping = new Map();
    const renamed = local.map(proxy => {
      const name = unique(prefix + proxy.name);
      if (!mapping.has(String(proxy.name))) mapping.set(String(proxy.name), name);
      return { ...proxy, name };
    });
    for (const proxy of renamed) {
      if (mapping.has(proxy['dialer-proxy'])) proxy['dialer-proxy'] = mapping.get(proxy['dialer-proxy']);
      proxies.push(proxy);
    }
    for (const [key, provider] of Object.entries(config['proxy-providers'] ?? {})) {
      const name = unique(`${sub.id}_${key}`);
      const copy = { ...provider, override: { ...provider.override, 'additional-prefix': prefix + (provider.override?.['additional-prefix'] || '') } };
      if (provider.type === 'inline') {
        // Inline payload names are known now: globally disambiguate them too.
        const inlineMapping = new Map();
        copy.payload = provider.payload.map(proxy => { const name = unique(prefix + proxy.name); inlineMapping.set(proxy.name, name); return { ...proxy, name }; });
        for (const proxy of copy.payload) if (inlineMapping.has(proxy['dialer-proxy']) || mapping.has(proxy['dialer-proxy'])) proxy['dialer-proxy'] = inlineMapping.get(proxy['dialer-proxy']) || mapping.get(proxy['dialer-proxy']);
        copy.override['additional-prefix'] = '';
      }
      if (mapping.has(copy.proxy)) copy.proxy = mapping.get(copy.proxy);
      else if (copy.proxy && !['DIRECT', 'REJECT'].includes(copy.proxy)) delete copy.proxy; // Original subscription groups are not exported.
      if (mapping.has(copy['dialer-proxy'])) copy['dialer-proxy'] = mapping.get(copy['dialer-proxy']);
      providers[name] = copy;
    }
  }
  if (!available) return { ok: false, status: 502, warning: '所有已启用订阅源均无可用内容', degradedSources };
  const providerNames = Object.keys(providers);
  const config = { proxies, ...(providerNames.length ? { 'proxy-providers': providers } : {}),
    'proxy-groups': [{ name: 'PROXY', type: 'select', proxies: [...proxies.map(proxy => proxy.name), 'DIRECT'], ...(providerNames.length ? { use: providerNames } : {}) }],
    rules: ['GEOIP,LAN,DIRECT', 'GEOIP,CN,DIRECT', 'MATCH,PROXY'] };
  const content = stringify(config);
  const validation = validateSubscriptionPayload(content);
  if (!validation.ok) return { ok: false, status: 502, warning: '合体订阅无法生成有效配置' };
  return { ok: true, content, source: 'merged', fromCache, nodeCount: proxies.length + Object.values(providers).reduce((count, provider) => count + (provider.payload?.length || 0), 0), degradedSources };
}
