import http from 'node:http';
import tls from 'node:tls';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';

const redirects = new Set([301, 302, 303, 307, 308]);
const validPort = port => Number.isInteger(port) && port >= 1 && port <= 65535;
const tooLarge = () => new Error('subscription payload exceeds byte limit');

function targetUrl(value, base) {
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new TypeError('target must be an HTTP(S) URL without credentials');
  url.hash = '';
  return url;
}

function connectTunnel(target, proxyHost, proxyPort, signal) {
  return new Promise((resolve, reject) => {
    const authority = `${target.hostname}:${target.port || 443}`;
    const request = http.request({ host: proxyHost, port: proxyPort, method: 'CONNECT',
      path: authority, headers: { host: authority }, signal });
    request.once('error', reject);
    request.once('response', response => { response.destroy(); reject(new Error('Proxy did not establish a CONNECT tunnel')); });
    request.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT HTTP ${response.statusCode}`));
        return;
      }
      if (head.length) socket.unshift(head);
      const hostname = target.hostname.replace(/^\[|\]$/g, '');
      const secure = tls.connect({ socket, host: hostname, servername: isIP(hostname) ? undefined : hostname });
      const abort = () => secure.destroy(signal.reason ?? new Error('aborted'));
      const cleanup = () => signal?.removeEventListener('abort', abort);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      secure.once('error', error => { cleanup(); reject(error); });
      secure.once('secureConnect', () => { cleanup(); resolve(secure); });
    });
    request.end();
  });
}

async function requestOnce(target, { proxyHost, proxyPort, headers, signal }) {
  signal?.throwIfAborted();
  let socket, agent;
  if (target.protocol === 'https:') {
    socket = await connectTunnel(target, proxyHost, proxyPort, signal);
    agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => socket;
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { socket?.destroy(); reject(signal.reason); return; }
    const requestHeaders = new Headers(headers);
    requestHeaders.set('host', target.host);
    requestHeaders.set('connection', 'close');
    requestHeaders.set('accept-encoding', 'identity');
    requestHeaders.delete('proxy-authorization');
    const request = http.request({
      host: socket ? target.hostname.replace(/^\[|\]$/g, '') : proxyHost,
      port: socket ? Number(target.port || 443) : proxyPort,
      path: socket ? `${target.pathname}${target.search}` : target.href,
      method: 'GET', headers: Object.fromEntries(requestHeaders), agent: agent ?? false, signal,
    });
    request.once('error', reject);
    request.once('response', response => {
      const abort = () => response.destroy(signal.reason ?? new Error('aborted'));
      const cleanup = () => signal?.removeEventListener('abort', abort);
      signal?.addEventListener('abort', abort, { once: true });
      response.once('close', cleanup);
      if (signal?.aborted) abort();
      resolve(response);
    });
    request.end();
  });
}

/** Fetch through an HTTP proxy bound to loopback; TLS certificates are always verified. */
export async function fetchViaLocalHttpProxy(value, { proxyHost = '127.0.0.1', proxyPort, headers, signal, maxBytes } = {}) {
  if (!['127.0.0.1', 'localhost', '::1'].includes(proxyHost)) throw new TypeError('proxyHost must be a loopback address');
  if (!validPort(proxyPort)) throw new TypeError('proxyPort must be an integer in 1..65535');
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) throw new TypeError('maxBytes must be a positive integer');
  if (proxyHost === 'localhost') proxyHost = '127.0.0.1';
  let target = targetUrl(value), requestHeaders = new Headers(headers);
  for (let count = 0; ; count++) {
    const response = await requestOnce(target, { proxyHost, proxyPort, headers: requestHeaders, signal });
    const responseHeaders = new Headers();
    for (let i = 0; i < response.rawHeaders.length; i += 2) responseHeaders.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
    const location = responseHeaders.get('location');
    if (redirects.has(response.statusCode) && location) {
      response.destroy();
      if (count >= 5) throw new Error('Too many redirects');
      const next = targetUrl(location, target);
      if (next.origin !== target.origin) {
        requestHeaders.delete('authorization');
        requestHeaders.delete('cookie');
      }
      target = next;
      continue;
    }
    const encoding = responseHeaders.get('content-encoding');
    if (encoding && encoding.trim().toLowerCase() !== 'identity') { response.destroy(); throw new Error('Unsupported content encoding'); }
    const length = responseHeaders.get('content-length');
    if (maxBytes !== undefined && length && /^\d+$/.test(length) && Number(length) > maxBytes) { response.destroy(); throw tooLarge(); }
    let size = 0;
    const body = Readable.toWeb(response).pipeThrough(new TransformStream({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (maxBytes !== undefined && size > maxBytes) throw tooLarge();
        controller.enqueue(chunk);
      },
    }));
    return { ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode, headers: responseHeaders, body };
  }
}
