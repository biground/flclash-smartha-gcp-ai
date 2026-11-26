import { join, resolve } from 'node:path';
import { SCENARIO_IDS } from './contracts.mjs';
import { generateOverrideScript } from './override/index.mjs';
import { SmartHaEngine, AgyGeoGuard, SubscriptionRelay, discoverLocalControllers as discoverControllers } from './core/index.mjs';
import { mergeSubscriptions } from './core/sub-merger.mjs';
import { MihomoClient } from './core/mihomo-client.mjs';
import { fetchViaLocalHttpProxy } from './core/http-proxy-fetch.mjs';

export * from './contracts.mjs';
export * from './override/index.mjs';
export { SmartHaEngine, MihomoClient, SubscriptionRelay, validateSubscriptionPayload } from './core/index.mjs';
export { createAppServer } from './server/index.mjs';
export { createMockMihomoServer } from './mock/mock-mihomo-server.mjs';

/** Public discovery is filesystem-only and never exposes controller credentials. */
export async function discoverLocalControllers(options) {
  const { detected } = await discoverControllers(options);
  return { detected: detected.map(({ client, controllerUrl, hasSecret, configPath }) => ({ client, controllerUrl, hasSecret, configPath })) };
}

/**
 * Assemble SmartHaRuntimeService. Construction loads a snapshot but never connects or
 * starts a scheduler. Config/state live in <dataDir>/runtime.json; valid subscriptions
 * are atomically cached in <dataDir>/sub-cache. Options permit isolated embedded use.
 */
export function createSmartHaRuntime({ dataDir = './data/runtime', config, client, now, relayOptions, discoveryOptions, geoGuardOptions } = {}) {
  const root = resolve(dataDir);
  const engine = new SmartHaEngine({ config, client, now, storagePath: join(root, 'runtime.json') });
  const geoGuard = new AgyGeoGuard({ engine, now, ...geoGuardOptions });
  const subscriptions = () => engine.getConfig().scenarios[SCENARIO_IDS.SUB_UPDATE].subscriptions;
  const customChannels = Object.hasOwn(relayOptions ?? {}, 'channels') || Object.hasOwn(relayOptions ?? {}, 'fetcher');
  const channels = customChannels ? {} : { channels: [
    { name: 'mihomo-proxy', fetcher: async (url, { headers, signal }) => {
      const controller = new MihomoClient({ ...engine.getConfig().mihomo, timeoutMs: Math.min(1000, relayOptions?.timeoutMs ?? 10000) });
      const configs = await controller.getConfigs({ signal });
      const port = [configs?.['mixed-port'], configs?.port].find(value => Number.isInteger(value) && value >= 1 && value <= 65535);
      if (!port) throw new Error('Mihomo local proxy is unavailable');
      return fetchViaLocalHttpProxy(url, { proxyPort: port, headers, signal, maxBytes: relayOptions?.maxPayloadBytes ?? 8 * 1024 * 1024 });
    } },
    { name: 'direct', fetcher: (...args) => globalThis.fetch(...args) },
  ] };
  const relay = new SubscriptionRelay({ ...relayOptions, ...channels, cacheDir: join(root, 'sub-cache'), subscriptions: subscriptions() });
  return {
    getConfig: () => engine.getConfig(),
    async updateConfig(patch) {
      const updated = await engine.updateConfig(patch);
      relay.subscriptions = subscriptions();
      return updated;
    },
    getState: () => ({ ...engine.getState(), geoGuard: geoGuard.getStatus(), geoBlockedNodes: engine.getGeoBlockedNodes() }),
    getGeoGuardStatus: () => ({ ...geoGuard.getStatus(), geoBlockedNodes: engine.getGeoBlockedNodes() }),
    scanGeoGuard: () => geoGuard.scanNow(),
    clearGeoBlockedNodes: (nodeName) => engine.clearGeoBlockedNodes(nodeName),
    runHealthCheckCycle: options => engine.runHealthCheckCycle(options),
    buildOverrideArtifact: (clientType, options) => generateOverrideScript(engine.getConfig(), clientType, options),
    fetchSubscriptionRelay: (subId, options) => relay.fetchSubscription(subId, options),
    fetchMergedSubscription: () => mergeSubscriptions(relay),
    discoverLocalControllers: (options = discoveryOptions) => discoverLocalControllers(options),
    async applyDiscoveredController({ configPath, client } = {}, discoveryOpts) {
      const { detected } = await discoverControllers(discoveryOpts ?? discoveryOptions);
      const target = configPath !== undefined ? detected.find(item => item.configPath === configPath)
        : client !== undefined ? detected.find(item => item.client === client) : detected[0];
      if (!target) return { ok: false, reason: '未在常见目录发现可用的 Clash Verge / FlClash 控制器配置' };
      await engine.updateConfig({ mihomo: { controllerUrl: target.controllerUrl, secret: target.secretValue } });
      const { client: name, controllerUrl, hasSecret, configPath: path } = target;
      return { applied: { client: name, controllerUrl, hasSecret, configPath: path } };
    },
    startScheduler: options => { engine.startScheduler(options); geoGuard.start(); },
    stopScheduler: async () => { await Promise.allSettled([geoGuard.stop(), engine.stopScheduler()]); },
  };
}
