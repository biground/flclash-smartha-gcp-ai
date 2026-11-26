import { redactCredentials } from './redact.mjs';

/** Native Mihomo External Controller client; construction never opens a connection. */
export class MihomoClient {
  constructor({ controllerUrl, secret = '', timeoutMs = 5000, requireTargetVerification = true, fetcher = globalThis.fetch } = {}) {
    if (typeof secret !== 'string' || /[^\x20-\x7e]/.test(secret)) throw new TypeError('mihomo.secret contains illegal HTTP Header characters');
    const url = new URL(controllerUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new TypeError('controllerUrl must be an HTTP(S) URL without credentials, query or fragment');
    }
    this.controllerUrl = url.href.replace(/\/$/, '');
    this.secret = secret;
    this.timeoutMs = timeoutMs;
    this.fetcher = fetcher;
    if (typeof requireTargetVerification !== 'boolean') throw new TypeError('mihomo.requireTargetVerification must be boolean');
    this.requireTargetVerification = requireTargetVerification;
    this.probeLocks = new Map();
  }

  async request(path, { method = 'GET', body, timeoutMs = this.timeoutMs, signal } = {}) {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(timeoutMs);
    const abortTimeout = () => controller.abort(timeout.reason);
    const abortSignal = () => controller.abort(signal.reason);
    timeout.addEventListener('abort', abortTimeout, { once: true });
    signal?.addEventListener('abort', abortSignal, { once: true });
    if (signal?.aborted) abortSignal();
    try {
      const headers = { accept: 'application/json' };
      if (this.secret) headers.authorization = `Bearer ${this.secret}`;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await this.fetcher(`${this.controllerUrl}${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal, redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        // Do not expose upstream bodies or URL credentials in runtime status.
        throw new Error(`Mihomo HTTP ${response.status}`);
      }
      return response.status === 204 ? null : await response.json();
    } catch (error) {
      // Rebuild the error without a raw cause/stack, which could contain Authorization.
      throw new Error(redactCredentials(error.message, this.secret));
    } finally {
      timeout.removeEventListener('abort', abortTimeout);
      signal?.removeEventListener('abort', abortSignal);
    }
  }

  getVersion() { return this.request('/version'); }
  getProxies() { return this.request('/proxies'); }
  getConfigs({ signal } = {}) { return this.request('/configs', { signal }); }
  getConnections({ signal } = {}) { return this.request('/connections', { signal }); }
  closeConnection(id, { signal } = {}) {
    return this.request(`/connections/${encodeURIComponent(id)}`, { method: 'DELETE', signal });
  }

  /** Serialize each (node, raw URL) exchange through its post-delay verification. */
  async probeNodeDelay(nodeName, { url, timeoutMs = this.timeoutMs, expectedStatus }) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new TypeError('probe timeoutMs must be 1..30000');
    const key = JSON.stringify([nodeName, url]);
    const previous = this.probeLocks.get(key);
    let release;
    const lock = new Promise(resolve => { release = resolve; });
    this.probeLocks.set(key, lock);
    await previous;
    try {
      const path = `/proxies/${encodeURIComponent(nodeName)}`;
      const query = new URLSearchParams({ url, timeout: String(timeoutMs) });
      if (expectedStatus) query.set('expected', expectedStatus);
      const result = await this.request(`${path}/delay?${query}`, { timeoutMs });
      if (!Number.isFinite(result?.delay) || result.delay <= 0) throw new Error('Invalid Mihomo delay');
      // v1.19.34 adapter.Proxy.MarshalJSON uses raw URL keys, not encoded URLs.
      // /delay can return 200 + positive t while extra[url].alive is false.
      const detail = await this.request(path, { timeoutMs });
      const state = Object.hasOwn(detail?.extra ?? {}, url) ? detail.extra[url] : undefined;
      if (state === undefined) {
        if (this.requireTargetVerification) throw new Error('target verification unavailable: missing extra URL state (requires Mihomo v1.19.34+)');
        return { delay: result.delay, targetVerified: false };
      }
      if (state?.alive === false) throw new Error('target status not expected');
      if (state?.alive !== true) throw new Error('target verification unavailable: invalid alive state');
      if (Object.hasOwn(state, 'history') && (!Array.isArray(state.history) || !Number.isFinite(state.history.at(-1)?.delay) || state.history.at(-1).delay <= 0)) {
        throw new Error('target history inconsistent: latest delay must be positive');
      }
      return { delay: result.delay, targetVerified: true };
    } finally {
      release();
      if (this.probeLocks.get(key) === lock) this.probeLocks.delete(key);
    }
  }

  selectGroupProxy(groupName, proxyName) {
    return this.request(`/proxies/${encodeURIComponent(groupName)}`, { method: 'PUT', body: { name: proxyName } });
  }
}
