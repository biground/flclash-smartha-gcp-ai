import { isIP } from 'node:net';
import { unescape as queryUnescape } from 'node:querystring';
import { isMap, parseDocument } from 'yaml';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const present = value => typeof value === 'string' && value.trim().length > 0;
function port(value, allowZero = false) {
  if (typeof value === 'number') return Number.isInteger(value) && value >= (allowZero ? 0 : 1) && value <= 65535;
  // structure.decodeInt uses strconv.ParseInt(s, 0, bits): no whitespace,
  // optional sign, Go base prefixes/legacy octal, and digit separators.
  if (typeof value !== 'string' || !/^[+\-]?(?:[1-9](?:_?\d)*|0(?:_?[0-7])*|0[xX]_?[\da-fA-F](?:_?[\da-fA-F])*|0[oO]_?[0-7](?:_?[0-7])*|0[bB]_?[01](?:_?[01])*)$/.test(value)) return false;
  const negative = value.startsWith('-');
  const digits = value.replace(/^[+\-]/, '').replaceAll('_', '').replace(/^0(?=\d)/, '0o');
  const number = BigInt(digits) * (negative ? -1n : 1n);
  return number >= (allowZero ? 0n : 1n) && number <= 65535n;
}
const weakString = value => typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
// The kernel does not impose a DNS label whitelist here (e.g. IDNs and
// underscores). Retain the known corrupt dotted-IPv4 guard, allow uncertainty.
const host = value => present(weakString(value)) &&
  (!/^\d+(?:\.\d+){3}$/.test(weakString(value)) || isIP(weakString(value)) === 4);
// Network exits accepted by Mihomo v1.19.34 adapter/parser.go. Local/direct
// adapters cannot prove that a subscription contains a usable remote node.
const proxyTypes = new Set(['ss', 'ssr', 'socks5', 'http', 'vmess', 'vless', 'snell', 'trojan',
  'hysteria', 'hysteria2', 'wireguard', 'tuic', 'shadowquic', 'gost-relay', 'ssh', 'mieru',
  'anytls', 'sudoku', 'masque', 'trusttunnel', 'openvpn', 'tailscale', 'zerotier', 'easytier']);

export function decodeBase64(text, mode = 'standard') {
  // base64.go: outer/VMess/VLESS use RawStd then Std; SSR TryDecodeBase64
  // selects padded/raw by ORIGINAL length and also tries URL-safe. Go ignores
  // CR/LF and does not require unused trailing bits to be zero (non-Strict).
  const raw = text.replace(/[\r\n]/g, '');
  const urlSafe = mode === 'raw-url' || (mode === 'any' && /[-_]/.test(raw));
  if (urlSafe ? /[+/]/.test(raw) : /[-_]/.test(raw)) throw new Error('invalid base64 alphabet');
  const input = urlSafe ? raw.replaceAll('-', '+').replaceAll('_', '/') : raw;
  const padded = mode === 'any' ? text.length % 4 === 0 : mode.startsWith('raw-') ? false : input.includes('=');
  if (padded ? !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input) :
    !/^[A-Za-z0-9+/]*$/.test(input) || input.length % 4 === 1) throw new Error('invalid base64 padding');
  return Buffer.from(input, 'base64').toString('utf8');
}

function checkEscapes(text) {
  // Go unescapes bytes, including %FF; decodeURIComponent alone would reject
  // valid non-UTF-8 bytes. Validate each byte, then let URLSearchParams decode.
  for (const tail of text.split('%').slice(1)) {
    const hex = tail.slice(0, 2);
    if (hex.length !== 2 || hex.trim() !== hex || !Number.isInteger(Number('0x' + hex))) throw new Error('invalid percent escape');
  }
}

function parseQuery(text, strict = false) {
  const params = new URLSearchParams();
  for (const field of text.split('&')) {
    if (!field) continue;
    try {
      // url.ParseQuery returns an error for ';' or bad escapes, while URL.Query
      // ignores only those fields. SSR checks the error; other schemes do not.
      if (field.includes(';')) throw new Error('invalid query separator');
      checkEscapes(field);
      for (const [key, value] of new URLSearchParams(field)) params.append(key, value);
    } catch (error) { if (strict) throw error; }
  }
  return params;
}

function uriText(text) {
  checkEscapes(text);
  return queryUnescape(text);
}

const shareSchemes = new Set(['hysteria', 'hysteria2', 'hy2', 'hysteria2+realm', 'hy2+realm',
  'tuic', 'trojan', 'vless', 'vmess', 'ss', 'ssr', 'socks', 'socks5', 'socks5h', 'http', 'https', 'anytls', 'mierus']);

function shareLink(line) {
  try {
    if (/[\u0000-\u001f\u007f]/.test(line)) return 0;
    const match = /^([^:]+):\/\/(.*)$/.exec(line);
    if (!match || !shareSchemes.has(match[1].toLowerCase())) return 0;
    const scheme = match[1].toLowerCase();
    let body = match[2];
    if (scheme === 'vmess') {
      // converter.go 239-277: base64 JSON must have a STRING ps; add/port/id
      // become server/port/uuid. Only a base64 failure falls back to AEAD URI.
      let decoded;
      try { decoded = decodeBase64(body); } catch { /* Xray VMessAEAD URI below */ }
      if (decoded !== undefined) {
        const record = JSON.parse(decoded);
        return Number(object(record) && typeof record.ps === 'string' && host(record.add) && port(record.port) && present(record.id));
      }
    }
    if (scheme === 'ssr') {
      // converter.go 477-496 skips missing /?, non-six-field records and bad queries.
      const decoded = decodeBase64(body, 'any'), separator = decoded.indexOf('/?');
      if (separator < 0) return 0;
      const fields = decoded.slice(0, separator).split(':');
      // converter.go urlSafe() precedes ParseQuery; '+' is not a space here.
      parseQuery(decoded.slice(separator + 2).replaceAll('+', '-').replaceAll('/', '_'), true);
      return Number(fields.length === 6 && host(fields[0]) && port(fields[1]) &&
        fields.slice(2, 5).every(present) && present(decodeBase64(fields[5].replaceAll('+', '-').replaceAll('/', '_'), 'raw-url')));
    }
    if (scheme === 'ss') {
      // Both SIP002 userinfo (with plugin query) and legacy whole-authority base64.
      if (!body.includes('@')) body = decodeBase64(body.split(/[?#]/)[0], 'raw-standard');
      const url = new URL(`ss://${body}`);
      checkEscapes(url.pathname + url.hash);
      let credentials;
      if (url.password || body.slice(0, body.lastIndexOf('@')).includes(':')) credentials = `${uriText(url.username)}:${uriText(url.password)}`;
      else {
        const user = uriText(url.username);
        for (const mode of ['raw-url', 'standard', 'raw-standard']) {
          try { credentials = decodeBase64(user, mode); if (credentials.includes(':')) break; } catch { /* next converter encoding */ }
        }
        // SS ignores StdEncoding.DecodeString's error and uses decoded prefix
        // bytes. Preserve that permissiveness rather than rejecting the node.
        if (!credentials?.includes(':')) credentials = Buffer.from(user, 'base64').toString('utf8');
      }
      return Number(host(url.hostname) && port(url.port) && /^[^:]+:.+$/.test(credentials ?? ''));
    }
    const hysteria2 = ['hysteria2', 'hy2', 'hysteria2+realm', 'hy2+realm'].includes(scheme);
    if (hysteria2) {
      // v.go splitHysteria2Ports uses the first port as the connection port.
      const authority = body.split(/[/?#]/)[0], colon = authority.lastIndexOf(':');
      const ports = authority.slice(colon + 1);
      if (colon >= 0 && !authority.includes(']') && /[,-]/.test(ports)) {
        if (!ports.split(',').every(segment => {
          const range = segment.split('-');
          return range.length <= 2 && range.every(port) && Number(range[0]) <= Number(range.at(-1));
        })) return 0;
        body = body.slice(0, colon + 1) + ports.split(/[,-]/)[0] + body.slice(authority.length);
      }
    }
    // An opaque scheme preserves explicit HTTP :80 / HTTPS :443; WHATWG URL
    // otherwise removes them, unlike Go net/url used by converter.go.
    let url = new URL(`proxy://${body}`);
    if (scheme === 'vless' && !url.port) {
      const decodedHost = decodeBase64(url.host);
      const user = body.includes('@') ? body.slice(0, body.indexOf('@') + 1) : '';
      url = new URL(`proxy://${user}${decodedHost}${url.pathname}${url.search}${url.hash}`);
    }
    checkEscapes(url.pathname + url.hash);
    const user = uriText(url.username);
    uriText(url.password);
    const query = parseQuery(url.search.slice(1));
    if (!host(url.hostname)) return 0;
    if (scheme === 'mierus') {
      // converter.go generates one node per paired port/protocol. A malformed
      // integer skips that entry; ranges are passed on without parsing.
      const ports = query.getAll('port'), protocols = query.getAll('protocol');
      if (!ports.length || ports.length !== protocols.length) return 0;
      return ports.filter(value => value.includes('-') || (/^[+\-]?\d+$/.test(value) && port(Number(value)))).length;
    }
    if (!port(url.port || (hysteria2 ? '443' : ''))) return 0;
    if (['vmess', 'vless'].includes(scheme)) {
      // v.go returns an error on non-integer ws/httpupgrade early data.
      const earlyData = query.get('ed');
      if (['ws', 'httpupgrade'].includes(query.get('type')?.toLowerCase()) && earlyData &&
        (!/^[+-]?\d+$/.test(earlyData) || BigInt(earlyData) < -9223372036854775808n || BigInt(earlyData) > 9223372036854775807n)) return 0;
      return Number(present(user));
    }
    if (['trojan', 'hysteria2', 'hy2', 'tuic'].includes(scheme)) return Number(present(user));
    // Hysteria auth is optional; SOCKS/HTTP allow anonymous servers.
    // Realm token/auth and AnyTLS userinfo have no converter skip requirement.
    return 1;
  } catch { return 0; }
}

/** Full YAML parsing without executable/custom tags; aliases are expansion-bounded. */
export function parseSubscriptionYaml(text) {
  const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: false,
    customTags: [], resolveKnownTags: false, merge: true, stringKeys: true });
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents)) throw new Error('invalid YAML document');
  return doc.toJS({ maxAliasCount: 100 });
}

// Hysteria2 uses common/utils ranges (comma or slash, at most 28 entries);
// Hysteria uses transport/hysteria/conns/udp/hop.go (comma only).
function hoppingPorts(value, type) {
  value = weakString(value);
  if (typeof value !== 'string') return null;
  const hy2 = type === 'hysteria2';
  if (hy2) value = value.trim();
  if (!value || (hy2 && value === '*')) return false;
  const segments = value.split(hy2 ? /[,/]/ : /,/);
  if (hy2 && segments.length > 28) return null;
  let found = false;
  for (let segment of segments) {
    if (hy2 && !segment) continue;
    if (hy2) segment = segment.trim();
    const bounds = segment.split('-');
    if (bounds.length > 2) return null;
    if (hy2 && !segment) { found = true; continue; }
    for (let bound of bounds) {
      if (hy2) bound = bound.replace(/^[ \[\]]+|[ \[\]]+$/g, '');
      if (!/^\d+$/.test(bound)) return null;
      const n = BigInt(bound);
      if (n > (hy2 ? 18446744073709551615n : 65535n)) return null;
    }
    found = true;
  }
  return found;
}

function proxy(record) {
  if (!object(record) || !present(weakString(record.name)) || !proxyTypes.has(record.type) || !host(record.server)) return false;
  if (record.type === 'mieru' && record['port-range'] !== undefined) {
    const range = typeof record['port-range'] === 'string' && /^(\d+)-(\d+)$/.exec(record['port-range']);
    return Boolean(range && (record.port === undefined || record.port === 0) && port(Number(range[1])) && port(Number(range[2])) && Number(range[1]) <= Number(range[2]));
  }
  if (!['hysteria', 'hysteria2'].includes(record.type)) return port(record.port);
  const hops = record.ports === undefined ? false : hoppingPorts(record.ports, record.type);
  if (hops === null) return false;
  if (record.port !== undefined && !port(record.port, true)) return false;
  if (port(record.port)) return true;
  const protocol = record['obfs-protocol'] || record.protocol || 'udp';
  return Boolean(hops && (record.type === 'hysteria2' || protocol === 'udp'));
}
function provider(record) {
  if (!object(record)) return false;
  if (record.type === 'inline') return Array.isArray(record.payload) && record.payload.length > 0 && record.payload.every(proxy);
  if (record.type === 'file') return present(record.path);
  if (record.type !== 'http' || !present(record.url)) return false;
  try { return ['http:', 'https:'].includes(new URL(record.url).protocol); } catch { return false; }
}

export function validateSubscriptionPayload(rawText) {
  const invalid = reason => ({ ok: false, nodeCount: 0, providerCount: 0, format: null, reason });
  if (typeof rawText !== 'string' || !rawText.trim()) return invalid('empty subscription');
  if (Buffer.byteLength(rawText) > 8 * 1024 * 1024) return invalid('subscription payload exceeds byte limit');
  const text = rawText.replace(/^\uFEFF/, '').trim();
  if (/<(?:!doctype\s+html|html|head|body|script|title)\b/i.test(text)) return invalid('HTML error or login page');
  try {
    let decoded;
    try { decoded = decodeBase64(text); } catch { /* DecodeBase64 returns plaintext on error */ }
    const nodeCount = (decoded ?? text).split('\n').reduce((count, line) => count + shareLink(line.replace(/[ \r]+$/, '')), 0);
    if (nodeCount) return { ok: true, nodeCount, providerCount: 0, format: decoded === undefined ? 'share-links' : 'base64' };
    if (decoded !== undefined) return invalid('base64 content has no convertible share links');
    const config = parseSubscriptionYaml(text);
    const nodes = Object.hasOwn(config, 'proxies') ? config.proxies : [];
    const providers = Object.hasOwn(config, 'proxy-providers') ? config['proxy-providers'] : {};
    if (config.rules !== undefined && (!Array.isArray(config.rules) || !config.rules.every(present))) return invalid('invalid rules');
    if (!Array.isArray(nodes) || !nodes.every(proxy) || !object(providers) || !Object.values(providers).every(provider)) return invalid('invalid nodes or providers');
    if (!nodes.length && !Object.keys(providers).length) return invalid('no usable nodes or providers');
    return { ok: true, nodeCount: nodes.length, providerCount: Object.keys(providers).length, format: 'clash-yaml' };
  } catch (error) { return invalid(error.message); }
}
