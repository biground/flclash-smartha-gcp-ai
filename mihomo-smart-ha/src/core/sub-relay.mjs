import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeAtomic } from './snapshot.mjs';
import { validateSubscriptionPayload } from './subscription-payload.mjs';
export { validateSubscriptionPayload } from './subscription-payload.mjs';

const digest = content => createHash('sha256').update(content).digest('hex');
const tooLarge = () => new Error('subscription payload exceeds byte limit');

async function readBoundedFile(path, limit) {
  // Check before allocating/reading; cap the read even if the file grows after stat.
  if ((await stat(path)).size > limit) throw tooLarge();
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (info.size > limit) throw tooLarge();
    const buffer = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > info.size || size > limit) throw tooLarge();
    return { content: new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)), mtime: info.mtime };
  } finally { await file.close(); }
}

async function readBoundedResponse(response, limit, signal) {
  if (typeof response === 'string') {
    if (Buffer.byteLength(response) > limit) throw tooLarge();
    return response;
  }
  const length = response?.headers?.get('content-length');
  if (length && /^\d+$/.test(length) && Number(length) > limit) {
    await response.body?.cancel();
    throw tooLarge();
  }
  if (!response?.ok) {
    await response?.body?.cancel();
    throw new Error(`HTTP ${response?.status ?? 'invalid response'}`);
  }
  if (!response.body?.getReader) throw new Error('missing response stream');
  const reader = response.body.getReader();
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  const parts = []; let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw tooLarge(); }
      parts.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, size));
  } finally { signal.removeEventListener('abort', abort); reader.releaseLock(); }
}

/** URL-scoped LKG, bounded decoded streams and a relay-wide fetch concurrency cap.
 * Explicit options.url is supported for embedded callers without a config list;
 * HTTP callers cannot supply it. Disabled/removed configured subscriptions are revoked.
 */
export class SubscriptionRelay {
  constructor({ cacheDir = 'data/sub-cache', subscriptions = [], channels, headers, fetcher = globalThis.fetch, timeoutMs = 10000,
    maxPayloadBytes = 8 * 1024 * 1024, maxConcurrentFetches = 3 } = {}) {
    for (const [key, value] of Object.entries({ maxPayloadBytes, maxConcurrentFetches })) {
      if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${key} must be a positive integer`);
    }
    Object.assign(this, { cacheDir, subscriptions, timeoutMs, maxPayloadBytes, maxConcurrentFetches });
    this.channels = channels ?? [{ name: 'direct', fetcher }];
    this.headers = headers;
    this.inFlight = new Map();
    this.activeFetches = 0;
    this.waiters = [];
  }

  fetchSubscription(subId, options = {}) {
    if (/^all$/i.test(subId)) return Promise.resolve(this.failure('all 为多机场合体订阅保留路径 /sub/all，请使用其他订阅 ID'));
    if (typeof subId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(subId)) return Promise.resolve(this.failure('Invalid subscription id'));
    const subscription = this.subscriptions.find(item => item.id === subId);
    const configuredUrl = subscription?.url;
    if (subscription?.enabled === false || (!subscription && !options.url)) return Promise.resolve(this.failure('Subscription disabled or removed'));
    const url = options.url ?? subscription?.url;
    try { if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error(); }
    catch { return Promise.resolve(this.failure('Subscription URL missing or invalid')); }
    const key = `${subId}-${digest(url)}`;
    if (this.inFlight.has(key)) return this.inFlight.get(key);
    const authorized = () => {
      const current = this.subscriptions.find(item => item.id === subId);
      return subscription ? current?.enabled !== false && current?.url === configuredUrl : !current || (current.enabled !== false && current.url === url);
    };
    const pending = this.withSlot(() => this.fetchAndCache(key, url, options, authorized)).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, pending);
    return pending;
  }

  async withSlot(task) {
    if (this.activeFetches >= this.maxConcurrentFetches) await new Promise(resolve => this.waiters.push(resolve));
    else this.activeFetches++;
    try { return await task(); }
    finally {
      const next = this.waiters.shift();
      if (next) next(); else this.activeFetches--;
    }
  }

  failure(warning) {
    return { ok: false, content: '', source: 'unavailable', fromCache: false, nodeCount: 0, updatedAt: null, warning };
  }

  async fetchAndCache(key, url, options, authorized) {
    const channels = options.channels ?? (options.fetcher ? [{ name: 'custom', fetcher: options.fetcher }] : this.channels);
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const errors = [];
    if (!authorized()) return this.failure('Subscription disabled, removed or URL changed');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) return this.failure('Invalid subscription timeoutMs');
    for (const [index, channel] of channels.entries()) {
      const name = /^[\w-]{1,64}$/.test(channel.name ?? '') ? channel.name : `channel-${index + 1}`;
      const controller = new AbortController();
      let timer;
      try {
        const content = await Promise.race([
          Promise.resolve().then(async () => {
            const headers = new Headers({ accept: 'text/plain, application/yaml, */*', 'user-agent': 'clash.meta/v1.19.34' });
            for (const extra of [this.headers, options.headers]) for (const [key, value] of new Headers(extra)) headers.set(key, value);
            const response = await (channel.fetcher ?? channel.fetch)(url, { signal: controller.signal, redirect: 'follow', headers: Object.fromEntries(headers) });
            if (controller.signal.aborted) { await response?.body?.cancel(); throw new Error('timeout'); }
            return readBoundedResponse(response, this.maxPayloadBytes, controller.signal);
          }),
          new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, timeoutMs); }),
        ]);
        if (!authorized()) return this.failure('Subscription disabled, removed or URL changed');
        const validation = validateSubscriptionPayload(content);
        if (!validation.ok) throw new Error('invalid subscription payload');
        const updatedAt = new Date().toISOString();
        const result = { ok: true, content, source: name, fromCache: false, nodeCount: validation.nodeCount, updatedAt };
        const meta = { schemaVersion: 1, updatedAt, source: name, nodeCount: validation.nodeCount,
          providerCount: validation.providerCount, format: validation.format, sha256: digest(content) };
        try {
          await writeAtomic(join(this.cacheDir, `${key}.txt`), content);
          await writeAtomic(join(this.cacheDir, `${key}.meta.json`), JSON.stringify(meta, null, 2));
        } catch { result.warning = 'Online subscription valid, but local snapshot could not be persisted'; }
        return authorized() ? result : this.failure('Subscription disabled, removed or URL changed');
      } catch (error) {
        const reason = /timeout|abort/i.test(error.message) ? 'timeout' : /byte limit/.test(error.message) ? 'payload exceeds byte limit' :
          /^HTTP \d+$/.test(error.message) ? error.message : /payload/.test(error.message) ? 'invalid subscription payload' : 'channel failed';
        errors.push(`${name}: ${reason}`);
      } finally { clearTimeout(timer); }
    }
    if (!authorized()) return this.failure('Subscription disabled, removed or URL changed');
    try {
      const { content, mtime } = await readBoundedFile(join(this.cacheDir, `${key}.txt`), this.maxPayloadBytes);
      const validation = validateSubscriptionPayload(content);
      if (!validation.ok) throw new Error('Invalid cached subscription');
      let meta;
      try { meta = JSON.parse((await readBoundedFile(join(this.cacheDir, `${key}.meta.json`), Math.min(this.maxPayloadBytes, 64 * 1024))).content); } catch { /* recover atomically written txt */ }
      const updatedAt = meta?.sha256 === digest(content) && Number.isFinite(Date.parse(meta.updatedAt)) ? meta.updatedAt : mtime.toISOString();
      if (!authorized()) return this.failure('Subscription disabled, removed or URL changed');
      return { ok: true, content, source: 'cache-fallback', fromCache: true, nodeCount: validation.nodeCount,
        updatedAt, warning: errors.join('; ') || 'All online channels unavailable' };
    } catch {
      return this.failure(`${errors.join('; ') || 'All online channels unavailable'}; no valid Last-Known-Good snapshot`);
    }
  }
}
