import { readFileSync } from 'node:fs';
import { createDefaultConfig, mergeConfig, SCENARIO_IDS, validateConfigContract, RESERVED_GROUP_NAMES } from '../contracts.mjs';
import { redactCredentials } from './redact.mjs';
import { MihomoClient } from './mihomo-client.mjs';
import { writeAtomic } from './snapshot.mjs';
import { filterCandidateNodes } from '../override/index.mjs';

const IDS = Object.values(SCENARIO_IDS);
const LEGACY_AI_SECONDARY_PROBE_URLS = new Set([
  'https://generativelanguage.googleapis.com/$discovery/rest',
  'https://generativelanguage.googleapis.com/$discovery/rest?version=v1beta',
]);
const NON_EXITS = new Set(['selector', 'urltest', 'fallback', 'loadbalance', 'relay', 'direct', 'reject', 'rejectdrop', 'compatible', 'pass', 'dns']);
const DEFAULT_AI_PREFERRED_NODE_RE = /(?:GCP|专属AI落地)/i;
const iso = time => new Date(time).toISOString();
const quarantined = (node, now) => Date.parse(node.quarantinedUntil ?? '') > now;

function validateConfig(config) {
  validateConfigContract(config, RESERVED_GROUP_NAMES);
  if (!['dry-run', 'active'].includes(config.mode)) throw new TypeError('mode must be dry-run or active');
  new MihomoClient(config.mihomo); // Validate the address without making a request.
  if (!Number.isSafeInteger(config.mihomo.probeConcurrency) || config.mihomo.probeConcurrency < 1) throw new TypeError('mihomo.probeConcurrency must be a positive integer');
  if (!Number.isFinite(config.mihomo.checkIntervalSec) || config.mihomo.checkIntervalSec <= 0) throw new TypeError('checkIntervalSec must be positive');
  const h = config.hysteresis;
  for (const key of ['minImprovementMs', 'minImprovementRatio', 'baseCooldownSec', 'maxCooldownSec', 'ewmaAlpha', 'failureThreshold']) {
    if (!Number.isFinite(h[key]) || h[key] < 0) throw new TypeError(`hysteresis.${key} must be nonnegative`);
  }
  if (h.minImprovementRatio > 1 || h.ewmaAlpha <= 0 || h.ewmaAlpha > 1 || h.baseCooldownSec <= 0 || h.maxCooldownSec < h.baseCooldownSec || !Number.isSafeInteger(h.failureThreshold) || h.failureThreshold < 1) {
    throw new TypeError('Invalid hysteresis ratio, alpha, cooldown or failureThreshold');
  }
  for (const key of ['hkRegex', 'infoNodeRegex']) {
    if (typeof config.filters[key] !== 'string') throw new TypeError(`filters.${key} must be a regex string`);
    try { new RegExp(config.filters[key], 'i'); } catch { throw new TypeError(`Invalid filters.${key}`); }
  }
  for (const key of ['allowHkFallbackWhenAllNonHkDead']) {
    if (typeof config.filters[key] !== 'boolean') throw new TypeError(`filters.${key} must be boolean`);
  }
  for (const id of IDS) {
    const scene = config.scenarios[id];
    if (!Array.isArray(scene.subscriptions ?? [])) throw new TypeError(`scenarios.${id}.subscriptions must be an array`);
    for (const { url } of probeTargets(config, id)) {
      try { if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error(); }
      catch { throw new TypeError(`Invalid scenarios.${id} probe URL`); }
    }
    if (id === SCENARIO_IDS.AI_AGY_CODEX && scene.relayProbeUrl) {
      try { if (!['http:', 'https:'].includes(new URL(scene.relayProbeUrl).protocol)) throw new Error(); }
      catch { throw new TypeError('Invalid scenarios.ai_agy_codex.relayProbeUrl'); }
    }
  }
  return config;
}

function probeTargets(config, id) {
  const scene = config.scenarios[id];
  let primary = scene.probeUrl;
  if (!primary && id === SCENARIO_IDS.SUB_UPDATE) {
    const subscription = scene.subscriptions?.find(item => item.enabled !== false && item.url);
    if (subscription) primary = new URL(subscription.url).origin;
  }
  if (!primary) throw new TypeError(`scenarios.${id}.probeUrl is required`);
  return [{ url: primary, expectedStatus: scene.expectedStatus },
    ...(id === SCENARIO_IDS.AI_AGY_CODEX && scene.secondaryProbeUrl ? [{ url: scene.secondaryProbeUrl, expectedStatus: scene.secondaryExpectedStatus }] : [])];
}

function emptyScene(groupName) {
  return { groupName, currentSelected: null, recommended: null, switchedCount: 0, lastSwitchReason: null, candidates: [] };
}

function emptyState(config) {
  return { mode: config.mode, lastCycleAt: null, controllerConnected: false, lastError: null,
    scenarios: Object.fromEntries(IDS.map(id => [id, emptyScene(config.scenarios[id].groupName)])), quarantinedNodes: [], geoBlockedNodes: [] };
}

async function mapLimit(tasks, limit) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(tasks.length, limit) }, async () => {
    while (index < tasks.length) await tasks[index++]();
  }));
}

/**
 * Single-flight, per-scenario health engine. No I/O occurs on construction except optional
 * storagePath JSON loading. Default memory mode and dry-run do not change any proxy selection.
 *
 * new SmartHaEngine({ config?, client?, storagePath?, now?: () => epochMs })
 * runHealthCheckCycle({ scenarioId?, applySwitch?: true, force?: false })
 * force re-probes cooling nodes; all-dead preferred pools also receive half-open probes.
 * getConfig/getState return detached snapshots matching SmartHaRuntimeService.
 * Override generation, subscription relay and discovery are composed by ticket 004.
 */
export class SmartHaEngine {
  constructor({ config = {}, client, storagePath = null, now = Date.now } = {}) {
    let saved = null;
    if (storagePath) {
      try { saved = JSON.parse(readFileSync(storagePath, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw new Error(`Cannot load HA snapshot: ${error.message}`); }
      if (saved && saved.schemaVersion !== 1) throw new Error('Unsupported HA snapshot schemaVersion');
    }
    const migrateAiProbe = LEGACY_AI_SECONDARY_PROBE_URLS.has(saved?.config?.scenarios?.[SCENARIO_IDS.AI_AGY_CODEX]?.secondaryProbeUrl);
    if (migrateAiProbe) saved.config.scenarios[SCENARIO_IDS.AI_AGY_CODEX].secondaryProbeUrl = 'https://gemini.google.com/';
    this.config = validateConfig(createDefaultConfig(mergeConfig(saved?.config ?? {}, config)));
    this.storagePath = storagePath;
    this.now = now;
    this.injectedClient = client;
    this.client = client ?? new MihomoClient(this.config.mihomo);
    this.state = emptyState(this.config);
    this.health = Object.fromEntries(IDS.map(id => [id, Object.create(null)]));
    this.relayHealth = Object.create(null);
    this.geoBlocked = Object.create(null);
    this.lastAiSwitchAt = 0;
    if (saved) {
      this.state = mergeConfig(this.state, saved.state ?? {});
      this.health = mergeConfig(this.health, saved.health ?? {});
      if (saved.relayHealth && typeof saved.relayHealth === 'object' && !Array.isArray(saved.relayHealth)) {
        this.relayHealth = Object.assign(Object.create(null), structuredClone(saved.relayHealth));
      }
      if (saved.geoBlocked && typeof saved.geoBlocked === 'object' && !Array.isArray(saved.geoBlocked)) {
        this.geoBlocked = Object.assign(Object.create(null), structuredClone(saved.geoBlocked));
      }
      this.state.mode = this.config.mode;
      // Connectivity and recommendations are unverified after restart; never use them to switch.
      this.state.controllerConnected = false;
      for (const id of IDS) this.state.scenarios[id].groupName = this.config.scenarios[id].groupName;
      if (migrateAiProbe) {
        this.health[SCENARIO_IDS.AI_AGY_CODEX] = Object.create(null);
        this.state.scenarios[SCENARIO_IDS.AI_AGY_CODEX] = emptyScene(this.config.scenarios[SCENARIO_IDS.AI_AGY_CODEX].groupName);
        this.state.quarantinedNodes = this.quarantineSummary();
      }
      this.state.geoBlockedNodes = this.getGeoBlockedNodes();
    }
    this.cyclePromise = null;
    this.cycleApplySwitch = false;
    this.updateQueue = Promise.resolve();
    this.pendingUpdates = 0;
    this.scheduler = null;
    this.schedulerGeneration = 0;
    this.scheduledTasks = new Set();
    this.cycleIds = new Set();
    this.sanitizeErrors();
  }

  getConfig() { return structuredClone(this.config); }
  getState() { this.sanitizeErrors(); return structuredClone(this.state); }

  redact(message) { return redactCredentials(message, this.config.mihomo.secret); }

  sanitizeErrors(state = this.state, health = this.health, secret = this.config.mihomo.secret) {
    if (state.lastError) state.lastError = redactCredentials(state.lastError, secret);
    for (const item of state.quarantinedNodes ?? []) item.reason = redactCredentials(item.reason, secret);
    for (const records of Object.values(health)) for (const node of Object.values(records)) {
      if (node.lastFailureReason) node.lastFailureReason = redactCredentials(node.lastFailureReason, secret);
    }
  }

  getGeoBlockedNodes(now = this.now()) {
    const active = [];
    for (const [name, entry] of Object.entries(this.geoBlocked)) {
      if (Date.parse(entry?.until ?? '') > now) active.push(structuredClone(entry));
      else delete this.geoBlocked[name];
    }
    return active.sort((a, b) => Date.parse(b.blockedAt ?? 0) - Date.parse(a.blockedAt ?? 0));
  }

  isGeoBlocked(nodeName, now = this.now()) {
    const entry = this.geoBlocked[nodeName];
    if (!entry) return false;
    if (Date.parse(entry.until ?? '') > now) return true;
    delete this.geoBlocked[nodeName];
    return false;
  }

  async clearGeoBlockedNodes(nodeName = null) {
    const aiHealth = this.health[SCENARIO_IDS.AI_AGY_CODEX] ?? {};
    const resetNode = (name) => {
      delete this.geoBlocked[name];
      if (aiHealth[name] && String(aiHealth[name].lastFailureReason ?? '').startsWith('geo-blocked:')) {
        aiHealth[name].quarantinedUntil = null;
        aiHealth[name].consecutiveFailures = 0;
        aiHealth[name].lastFailureReason = null;
      }
    };
    if (nodeName) resetNode(nodeName);
    else {
      for (const name of Object.keys(this.geoBlocked)) resetNode(name);
      for (const name of Object.keys(aiHealth)) {
        if (String(aiHealth[name]?.lastFailureReason ?? '').startsWith('geo-blocked:')) resetNode(name);
      }
    }
    this.state.geoBlockedNodes = this.getGeoBlockedNodes();
    this.state.quarantinedNodes = this.quarantineSummary();
    await this.persist();
    return this.state.geoBlockedNodes;
  }

  async handleAiGeoBlock({ reason = 'Google AI location not supported', detectedLocation = 'UNSUPPORTED', sourceFile = '', durationMs = 6 * 3600 * 1000, graceMs = 25_000, minRemainingNonHk = 6 } = {}) {
    const now = this.now();
    const id = SCENARIO_IDS.AI_AGY_CODEX;
    const scene = this.config.scenarios[id];
    const status = this.state.scenarios[id];
    let proxies;
    try {
      ({ proxies } = await this.client.getProxies());
    } catch (error) {
      return { acted: false, skipped: 'controller-unreachable', error: this.redact(error.message) };
    }
    const group = proxies?.[scene.groupName];
    let currentNode = typeof group?.now === 'string' ? group.now : null;
    if (!currentNode) return { acted: false, skipped: 'no-active-ai-node' };
    // Resolve through nested groups (e.g. 🤖 自动测速-AI兜底) to identify the actual leaf exit node.
    const seen = new Set([scene.groupName]);
    while (currentNode && !seen.has(currentNode)) {
      seen.add(currentNode);
      const p = proxies?.[currentNode];
      const t = p?.type?.toLowerCase().replace(/[-_\s]/g, '');
      if (t && !NON_EXITS.has(t) && !Array.isArray(p?.all)) break;
      currentNode = typeof p?.now === 'string' ? p.now : null;
    }
    if (!currentNode) return { acted: false, skipped: 'cannot-resolve-leaf-node' };
    const proxyObj = proxies?.[currentNode];
    const type = proxyObj?.type?.toLowerCase().replace(/[-_\s]/g, '');
    if (!type || NON_EXITS.has(type) || Array.isArray(proxyObj?.all)) {
      return { acted: false, skipped: 'active-node-is-group', currentNode };
    }
    if (this.lastAiSwitchAt && now - this.lastAiSwitchAt < graceMs) {
      return { acted: false, skipped: 'within-switch-grace-window', currentNode };
    }

    // Pool exhaustion safety valve: never allow geoBlocked to starve the non-HK pool.
    const classified = filterCandidateNodes(Object.keys(proxies), this.config.filters);
    const hkNodes = new Set(classified.hkNodes);
    const infoNodes = new Set(classified.ignoredPseudoNodes);
    const allGroupNonHkExits = Array.isArray(group?.all)
      ? group.all.filter(name => {
          if (hkNodes.has(name) || infoNodes.has(name)) return false;
          const p = proxies[name];
          const t = p?.type?.toLowerCase().replace(/[-_\s]/g, '');
          return typeof name === 'string' && t && !NON_EXITS.has(t) && !Array.isArray(p?.all);
        })
      : [];
    const maxBlockedAllowed = Math.max(1, allGroupNonHkExits.length - minRemainingNonHk);
    const activeBlockedNonHk = this.getGeoBlockedNodes(now).filter(e => allGroupNonHkExits.includes(e.name));
    if (activeBlockedNonHk.length >= maxBlockedAllowed) {
      // Evict oldest blocked entries so we always retain at least minRemainingNonHk candidates.
      const oldestFirst = activeBlockedNonHk.slice().sort((a, b) => Date.parse(a.blockedAt ?? 0) - Date.parse(b.blockedAt ?? 0));
      const toEvict = activeBlockedNonHk.length - maxBlockedAllowed + 1;
      for (const entry of oldestFirst.slice(0, toEvict)) {
        delete this.geoBlocked[entry.name];
      }
    }

    const prev = this.geoBlocked[currentNode];
    const count = (prev?.count ?? 0) + 1;
    const effectiveDurationMs = Math.min(24 * 3600 * 1000, durationMs * Math.min(count, 4));
    const until = iso(now + effectiveDurationMs);
    this.geoBlocked[currentNode] = {
      name: currentNode,
      blockedAt: iso(now),
      until,
      reason: this.redact(reason),
      detectedLocation,
      sourceFile,
      count,
    };

    const rec = this.health[id][currentNode] ?? {
      name: currentNode, isHk: hkNodes.has(currentNode), consecutiveFailures: 0, lastDelayMs: null, ewmaDelayMs: null, score: null,
    };
    rec.healthy = false;
    rec.lastDelayMs = null;
    rec.score = null;
    rec.consecutiveFailures = Math.max(rec.consecutiveFailures + 1, this.config.hysteresis.failureThreshold);
    rec.quarantinedUntil = until;
    rec.lastFailureReason = `geo-blocked: ${this.redact(reason)}`;
    this.health[id][currentNode] = rec;

    let switchedTo = null;
    let closedConnections = 0;

    if (this.config.mode === 'active' && group?.type?.toLowerCase() === 'selector' && Array.isArray(group.all)) {
      const preferredRe = scene.preferredNodeRegex ? new RegExp(scene.preferredNodeRegex, 'i') : DEFAULT_AI_PREFERRED_NODE_RE;
      const validMembers = group.all.filter(name => {
        if (name === currentNode || this.isGeoBlocked(name, now) || infoNodes.has(name)) return false;
        const p = proxies[name];
        const t = p?.type?.toLowerCase().replace(/[-_\s]/g, '');
        return typeof name === 'string' && t && !NON_EXITS.has(t) && !Array.isArray(p?.all);
      });
      const healthyNonHk = validMembers
        .map(name => this.health[id][name])
        .filter(node => node && node.healthy && !node.isHk && !quarantined(node, now))
        .sort((a, b) => (a.score ?? 1e9) - (b.score ?? 1e9) || a.name.localeCompare(b.name));
      const healthyPreferred = healthyNonHk.filter(node => preferredRe.test(node.name));
      const fallbackNonHk = validMembers.filter(name => !hkNodes.has(name));
      const nextBest = healthyPreferred[0]?.name ?? healthyNonHk[0]?.name ?? fallbackNonHk[0] ?? validMembers[0] ?? null;

      if (nextBest) {
        try {
          await this.client.selectGroupProxy(scene.groupName, nextBest);
          switchedTo = nextBest;
          status.currentSelected = nextBest;
          status.recommended = nextBest;
          status.switchedCount += 1;
          status.lastSwitchReason = `geo-blocked-failover (${detectedLocation})`;
          this.lastAiSwitchAt = now;
        } catch (error) {
          this.state.lastError = this.redact(`geo-guard switch failed: ${error.message}`);
        }
      }

      // Close stale Google/AI connections pinned to old/geo-blocked nodes so agy recovers immediately.
      closedConnections = await this.closeStaleAiConnections({ groupName: scene.groupName, keepNode: switchedTo, targetNode: currentNode });
    }

    this.state.geoBlockedNodes = this.getGeoBlockedNodes(now);
    this.state.quarantinedNodes = this.quarantineSummary();
    await this.persist();
    return { acted: true, blockedNode: currentNode, switchedTo, closedConnections, until, reason };
  }

  async closeStaleAiConnections({ groupName, keepNode = null, targetNode = null } = {}) {
    let closed = 0;
    try {
      const connData = await this.client.getConnections();
      const conns = Array.isArray(connData?.connections) ? connData.connections : [];
      const aiHostRe = /googleapis\.com|google\.com|antigravity|openai\.com|chatgpt\.com|aistudio/i;
      const aiProcRe = /agy|antigravity|language_server/i;
      for (const conn of conns) {
        if (!conn?.id || !Array.isArray(conn.chains)) continue;
        if (keepNode && conn.chains.includes(keepNode)) continue;
        const inAiGroup = groupName && conn.chains.includes(groupName);
        const onTargetNode = targetNode && conn.chains.includes(targetNode);
        if (!inAiGroup && !onTargetNode) continue;
        const host = String(conn.metadata?.host ?? '');
        const proc = String(conn.metadata?.process ?? '');
        if (aiHostRe.test(host) || aiProcRe.test(proc)) {
          try { await this.client.closeConnection(conn.id); closed += 1; } catch { /* ignore */ }
        }
      }
    } catch { /* connections endpoint optional */ }
    return closed;
  }

  async persist(config = this.config, state = this.state, health = this.health, relayHealth = this.relayHealth) {
    this.sanitizeErrors(state, health, config.mihomo.secret);
    state.geoBlockedNodes = this.getGeoBlockedNodes();
    if (this.storagePath) await writeAtomic(this.storagePath, JSON.stringify({ schemaVersion: 1, config, state, health, relayHealth, geoBlocked: this.geoBlocked }, null, 2));
  }

  updateConfig(patch) {
    // A requested read-only mode immediately vetoes writes from probes already in flight.
    if (patch?.mode !== undefined && patch.mode !== 'active') this.cycleApplySwitch = false;
    this.pendingUpdates += 1;
    const update = this.updateQueue.then(async () => {
      await this.cyclePromise;
      const next = validateConfig(mergeConfig(this.config, patch));
      const nextState = this.getState();
      const nextHealth = structuredClone(this.health);
      let nextRelayHealth = structuredClone(this.relayHealth);
      nextState.mode = next.mode;
      const controllerChanged = next.mihomo.controllerUrl !== this.config.mihomo.controllerUrl || next.mihomo.secret !== this.config.mihomo.secret ||
        next.mihomo.requireTargetVerification !== this.config.mihomo.requireTargetVerification;
      for (const id of IDS) {
        const policyChanged = JSON.stringify(next.scenarios[id]) !== JSON.stringify(this.config.scenarios[id]) || JSON.stringify(next.filters) !== JSON.stringify(this.config.filters);
        if (controllerChanged || policyChanged) {
          nextState.scenarios[id] = emptyScene(next.scenarios[id].groupName);
          nextHealth[id] = Object.create(null);
          if (id === SCENARIO_IDS.AI_AGY_CODEX) nextRelayHealth = Object.create(null);
        }
      }
      if (controllerChanged) nextState.controllerConnected = false;
      nextState.quarantinedNodes = this.quarantineSummary(nextHealth);
      await this.persist(next, nextState, nextHealth, nextRelayHealth);
      this.config = next;
      this.state = nextState;
      this.health = nextHealth;
      this.relayHealth = nextRelayHealth;
      this.client = this.injectedClient ?? new MihomoClient(next.mihomo);
      if (this.scheduler) {
        clearInterval(this.scheduler);
        this.scheduler = null;
        this.startScheduler({ immediate: false });
      }
      return this.getConfig();
    });
    this.updateQueue = update.catch(() => {}).finally(() => { this.pendingUpdates -= 1; });
    return update;
  }

  runHealthCheckCycle({ scenarioId, applySwitch = true, force = false } = {}, schedulerGeneration = null) {
    const options = { scenarioId, applySwitch, force };
    if (schedulerGeneration !== null && schedulerGeneration !== this.schedulerGeneration) return Promise.resolve(this.getState());
    if (scenarioId !== undefined && !IDS.includes(scenarioId)) return Promise.reject(new TypeError(`Unknown scenarioId: ${scenarioId}`));
    const ids = scenarioId ? [scenarioId] : IDS;
    if (this.cyclePromise) {
      if (applySwitch === false) this.cycleApplySwitch = false;
      if (!ids.every(id => this.cycleIds.has(id))) {
        return this.cyclePromise.then(() => this.runHealthCheckCycle(options, schedulerGeneration));
      }
      return this.cyclePromise;
    }
    if (this.pendingUpdates) return this.updateQueue.then(() => this.runHealthCheckCycle(options, schedulerGeneration));
    this.cycleApplySwitch = applySwitch !== false;
    this.cycleIds = new Set(ids);
    this.cyclePromise = this.cycle(ids, force).finally(() => { this.cyclePromise = null; this.cycleIds.clear(); });
    return this.cyclePromise;
  }

  quarantineSummary(health = this.health) {
    const now = this.now();
    return IDS.flatMap(id => Object.values(health[id]).filter(node => quarantined(node, now)).map(node => ({
      name: node.name, until: node.quarantinedUntil, reason: this.redact(`${id}: ${node.lastFailureReason ?? 'probe failed'}`), failures: node.consecutiveFailures,
    })));
  }

  async probeNodeTargets(node, targets, { allowQuarantine = true } = {}) {
    const delays = [];
    const errors = [];
    node.targetVerified = true;
    for (const [index, target] of targets.entries()) {
      try {
        const result = await this.client.probeNodeDelay(node.name, { ...target, timeoutMs: this.config.mihomo.probeTimeoutMs });
        const delay = typeof result === 'number' ? result : result?.delay;
        if (!Number.isFinite(delay) || delay <= 0) throw new Error('Invalid delay');
        delays.push(delay);
        node.targetVerified &&= result?.targetVerified === true;
      } catch (error) { node.targetVerified = false; errors.push(this.redact(`probe ${index + 1}: ${error.message}`)); }
    }
    const h = this.config.hysteresis;
    if (errors.length === 0) {
      const delay = Math.max(...delays); // All configured targets must succeed; score the slower target.
      node.healthy = true;
      node.lastDelayMs = delay;
      node.ewmaDelayMs = node.ewmaDelayMs === null ? delay : h.ewmaAlpha * delay + (1 - h.ewmaAlpha) * node.ewmaDelayMs;
      node.score = node.ewmaDelayMs;
      node.consecutiveFailures = 0;
      node.quarantinedUntil = null;
      node.lastFailureReason = null;
    } else {
      node.healthy = false;
      node.lastDelayMs = null;
      node.score = null;
      node.consecutiveFailures += 1;
      node.lastFailureReason = errors.join('; ');
      if (allowQuarantine && node.consecutiveFailures >= h.failureThreshold) {
        const cooldown = Math.min(h.maxCooldownSec, h.baseCooldownSec * 2 ** Math.min(1024, node.consecutiveFailures - h.failureThreshold));
        node.quarantinedUntil = iso(this.now() + cooldown * 1000);
      } else if (!allowQuarantine) {
        node.quarantinedUntil = null;
      }
    }
  }

  async runAiRelayPhase(proxies, scene, status, infoNodes, hkNodes, preferredRe, started, force, switchErrors) {
    const groupName = scene.relayGroupName;
    const probeUrl = scene.relayProbeUrl;
    if (!groupName || !probeUrl) {
      delete status.relay;
      return;
    }
    const group = proxies[groupName];
    if (!group || !Array.isArray(group.all)) {
      delete status.relay;
      return;
    }
    const prevRelay = status.relay ?? { groupName, probeUrl, currentSelected: null, recommended: null, switchedCount: 0, lastSwitchReason: null, candidates: [] };
    const currentSelected = typeof group.now === 'string' ? group.now : null;
    const nodes = [...new Set(group.all)].filter(name => {
      if (typeof name !== 'string' || infoNodes.has(name) || preferredRe.test(name)) return false;
      const proxy = proxies[name];
      const type = proxy?.type?.toLowerCase().replace(/[-_\s]/g, '');
      return Boolean(type && !NON_EXITS.has(type) && !Array.isArray(proxy.all));
    });
    const records = Object.fromEntries(nodes.map(name => [name, {
      healthy: false, quarantinedUntil: null, consecutiveFailures: 0,
      lastDelayMs: null, ewmaDelayMs: null, score: null, ...this.relayHealth[name],
      name, isHk: hkNodes.has(name),
    }]));
    this.relayHealth = records;
    const candidates = Object.values(records);
    const allQuarantined = candidates.length > 0 && candidates.every(node => quarantined(node, started));
    const relayTarget = [{ url: probeUrl, expectedStatus: scene.relayExpectedStatus || '204' }];
    const relayTasks = [];
    for (const node of candidates) {
      if (quarantined(node, started) && !force && !allQuarantined) {
        node.healthy = false;
        node.score = null;
        continue;
      }
      relayTasks.push(() => this.probeNodeTargets(node, relayTarget));
    }
    await mapLimit(relayTasks, this.config.mihomo.probeConcurrency);

    const eligible = candidates
      .filter(node => node.healthy && !quarantined(node, this.now()))
      .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
    let best = eligible[0] ?? null;
    const current = candidates.find(node => node.name === currentSelected);
    let reason = current?.healthy ? 'better-latency' : 'current-unhealthy-or-unset';
    if (best && current?.healthy && !quarantined(current, this.now()) && best.name !== current.name) {
      const improvement = current.ewmaDelayMs - best.ewmaDelayMs;
      const h = this.config.hysteresis;
      if (improvement <= 0 || improvement < h.minImprovementMs || improvement / current.ewmaDelayMs < h.minImprovementRatio) {
        best = current;
        reason = 'hysteresis-retain-current';
      }
    }

    let finalSelected = currentSelected;
    let switchedCount = prevRelay.switchedCount ?? 0;
    let lastSwitchReason = prevRelay.lastSwitchReason ?? null;
    if (this.config.mode === 'active' && this.cycleApplySwitch && best && best.name !== currentSelected) {
      if (group.type?.toLowerCase() !== 'selector' || !group.all.includes(best.name)) {
        switchErrors.push(`ai_relay: dedicated selector unavailable`);
      } else {
        try {
          await this.client.selectGroupProxy(groupName, best.name);
          finalSelected = best.name;
          switchedCount += 1;
          lastSwitchReason = reason;
          // Flush stale AI sockets only when recovering from an unhealthy relay; avoid cutting healthy streams.
          if (!current?.healthy) {
            await this.closeStaleAiConnections({ groupName: scene.groupName, keepNode: null });
          }
        } catch (error) { switchErrors.push(this.redact(`ai_relay: ${error.message}`)); }
      }
    }

    status.relay = {
      groupName,
      probeUrl,
      currentSelected: finalSelected,
      recommended: best?.name ?? null,
      recommendationReason: best ? reason : 'no-healthy-relay',
      switchedCount,
      lastSwitchReason,
      candidates: candidates
        .map(({ name, isHk, healthy, targetVerified = false, quarantinedUntil, consecutiveFailures, lastDelayMs, ewmaDelayMs, score }) => ({
          name, isHk, healthy, targetVerified, quarantinedUntil, consecutiveFailures, lastDelayMs, ewmaDelayMs, score,
        }))
        .sort((a, b) => (a.score ?? 1e9) - (b.score ?? 1e9) || a.name.localeCompare(b.name)),
    };
  }

  async cycle(ids, force) {
    const started = this.now();
    this.state.lastError = null;
    let proxies;
    try {
      ({ proxies } = await this.client.getProxies());
      if (!proxies || typeof proxies !== 'object' || Array.isArray(proxies)) throw new Error('Invalid Mihomo proxies response');
      this.state.controllerConnected = true;
    } catch (error) {
      this.state.controllerConnected = false;
      this.state.lastError = this.redact(error.message);
      for (const id of ids) this.state.scenarios[id].recommended = null;
      this.state.lastCycleAt = iso(started);
      await this.persist();
      return this.getState();
    }
    const classified = filterCandidateNodes(Object.keys(proxies), this.config.filters);
    const hkNodes = new Set(classified.hkNodes);
    const infoNodes = new Set(classified.ignoredPseudoNodes);
    const switchErrors = [];
    const tasks = [];
    for (const id of ids) {
      const scene = this.config.scenarios[id];
      const status = this.state.scenarios[id];
      const group = proxies[scene.groupName];
      status.groupName = scene.groupName;
      status.currentSelected = typeof group?.now === 'string' ? group.now : null;
      const pool = Array.isArray(group?.all) ? group.all : Object.keys(proxies);
      const nodes = [...new Set(pool)].filter(name => {
        const proxy = proxies[name];
        const type = proxy?.type?.toLowerCase().replace(/[-_\s]/g, '');
        return typeof name === 'string' && type && !NON_EXITS.has(type) && !Array.isArray(proxy.all) && !infoNodes.has(name);
      });
      const records = Object.fromEntries(nodes.map(name => [name, {
        healthy: false, quarantinedUntil: null, consecutiveFailures: 0,
        lastDelayMs: null, ewmaDelayMs: null, score: null, ...this.health[id][name],
        name, isHk: hkNodes.has(name),
      }]));
      this.health[id] = records;
      const candidates = Object.values(records);
      const nonHk = candidates.filter(node => !node.isHk);
      const preferNonHk = (id === SCENARIO_IDS.DAILY_NON_HK && scene.excludeHkStrict !== false) || scene.preferNonHk === true;
      const preferred = preferNonHk && nonHk.length ? nonHk : candidates;
      const halfOpen = preferred.length > 0 && preferred.every(node => quarantined(node, started));
      const allQuarantined = candidates.length > 0 && candidates.every(node => quarantined(node, started));

      if (id === SCENARIO_IDS.AI_AGY_CODEX) {
        const preferredRe = scene.preferredNodeRegex ? new RegExp(scene.preferredNodeRegex, 'i') : DEFAULT_AI_PREFERRED_NODE_RE;
        // Phase 1: Optimize/repair dedicated AI relay (e.g. 🌉 AI前置中转-高可用 -> GCP 204 probe) BEFORE probing GCP landing.
        await this.runAiRelayPhase(proxies, scene, status, infoNodes, hkNodes, preferredRe, started, force, switchErrors);

        // Phase 2: Fast-path for dedicated preferred landing (e.g. GCP): probe landing first; skip airport AI probes while healthy.
        const preferredNodes = candidates.filter(node => preferredRe.test(node.name) && !this.isGeoBlocked(node.name, started));
        if (preferredNodes.length > 0 && scene.skipFallbackProbesWhenPreferredHealthy !== false) {
          const targets = probeTargets(this.config, id);
          // Dedicated preferred landing (GCP) is never put into multi-minute quarantine so it recovers immediately next cycle.
          await mapLimit(preferredNodes.map(node => () => this.probeNodeTargets(node, targets, { allowQuarantine: false })), this.config.mihomo.probeConcurrency);
          const preferredHealthy = preferredNodes.some(node => node.healthy && !quarantined(node, this.now()));
          if (preferredHealthy) {
            status.landingMode = 'gcp-primary';
            continue;
          }
          const currentPreferred = preferredNodes.find(node => node.name === status.currentSelected);
          const transientHold = Boolean(
            currentPreferred && currentPreferred.consecutiveFailures > 0 &&
            currentPreferred.consecutiveFailures < this.config.hysteresis.failureThreshold &&
            !quarantined(currentPreferred, this.now()) && !this.isGeoBlocked(currentPreferred.name, this.now())
          );
          if (transientHold) {
            status.landingMode = 'gcp-transient-hold';
            continue;
          }
          status.landingMode = 'airport-fallback';
          // GCP landing is unavailable — fall through to probe all fallback airport nodes (skip already-probed preferredNodes).
          const preferredSet = new Set(preferredNodes.map(node => node.name));
          for (const node of candidates) {
            if (preferredSet.has(node.name)) continue;
            if (this.isGeoBlocked(node.name, started)) {
              const entry = this.geoBlocked[node.name];
              node.healthy = false;
              node.lastDelayMs = null;
              node.score = null;
              node.quarantinedUntil = entry.until;
              node.lastFailureReason = `geo-blocked: ${entry.reason}`;
              continue;
            }
            if (quarantined(node, started) && !force && !allQuarantined && !(halfOpen && preferred.includes(node))) {
              node.healthy = false;
              node.score = null;
              continue;
            }
            tasks.push(() => this.probeNodeTargets(node, targets));
          }
          continue;
        }
        delete status.landingMode;
      }

      const targets = probeTargets(this.config, id);
      for (const node of candidates) {
        if (id === SCENARIO_IDS.AI_AGY_CODEX && this.isGeoBlocked(node.name, started)) {
          const entry = this.geoBlocked[node.name];
          node.healthy = false;
          node.lastDelayMs = null;
          node.score = null;
          node.quarantinedUntil = entry.until;
          node.lastFailureReason = `geo-blocked: ${entry.reason}`;
          continue;
        }
        if (quarantined(node, started) && !force && !allQuarantined && !(halfOpen && preferred.includes(node))) {
          node.healthy = false;
          node.score = null;
          continue;
        }
        tasks.push(() => this.probeNodeTargets(node, targets));
      }
    }
    await mapLimit(tasks, this.config.mihomo.probeConcurrency);
    for (const id of ids) {
      const scene = this.config.scenarios[id];
      const status = this.state.scenarios[id];
      const nodes = Object.values(this.health[id]);
      status.candidates = nodes.map(({ name, isHk, healthy, targetVerified = false, quarantinedUntil, consecutiveFailures, lastDelayMs, ewmaDelayMs, score }) => ({
        name, isHk, healthy, targetVerified, quarantinedUntil, consecutiveFailures, lastDelayMs, ewmaDelayMs, score,
      }));
      let eligible = nodes.filter(node => node.healthy && !quarantined(node, this.now()) && !(id === SCENARIO_IDS.AI_AGY_CODEX && this.isGeoBlocked(node.name, this.now())));
      const nonHk = eligible.filter(node => !node.isHk);
      const strictDaily = id === SCENARIO_IDS.DAILY_NON_HK && scene.excludeHkStrict !== false;
      if (strictDaily) eligible = nonHk.length ? nonHk : this.config.filters.allowHkFallbackWhenAllNonHkDead === true ? eligible : [];
      else if (scene.preferNonHk === true && nonHk.length) eligible = nonHk;
      const preferredRe = id === SCENARIO_IDS.AI_AGY_CODEX
        ? (scene.preferredNodeRegex ? new RegExp(scene.preferredNodeRegex, 'i') : DEFAULT_AI_PREFERRED_NODE_RE)
        : null;
      const preferredEligible = preferredRe ? eligible.filter(node => preferredRe.test(node.name)) : [];
      if (preferredEligible.length) eligible = preferredEligible;
      eligible.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
      let best = eligible[0] ?? null;
      const current = nodes.find(node => node.name === status.currentSelected);
      let reason = current?.healthy ? 'better-latency' : 'current-unhealthy-or-unset';
      const restoringNonHk = current?.isHk && best && !best.isHk && (strictDaily || scene.preferNonHk === true);
      const restoringPreferred = Boolean(preferredRe && best && preferredRe.test(best.name) && (!current || !preferredRe.test(current.name)));
      const retainPreferredOnTransientBlip = Boolean(
        preferredRe && current && preferredRe.test(current.name) &&
        !current.healthy && current.consecutiveFailures > 0 && current.consecutiveFailures < this.config.hysteresis.failureThreshold &&
        !quarantined(current, this.now()) && !this.isGeoBlocked(current.name, this.now())
      );
      const degraded = strictDaily && current?.isHk;
      if (retainPreferredOnTransientBlip) {
        best = current;
        reason = 'preferred-landing-transient-hold';
      } else if (restoringPreferred) reason = 'preferred-landing-restored';
      else if (restoringNonHk) reason = 'non-hk-restored';
      else if (best && current?.healthy && !quarantined(current, this.now()) && !degraded && best.name !== current.name) {
        const improvement = current.ewmaDelayMs - best.ewmaDelayMs;
        const h = this.config.hysteresis;
        if (improvement <= 0 || improvement < h.minImprovementMs || improvement / current.ewmaDelayMs < h.minImprovementRatio) {
          best = current;
          reason = 'hysteresis-retain-current';
        }
      }
      status.recommended = best?.name ?? null;
      status.degraded = strictDaily && best?.isHk === true;
      status.recommendationReason = best ? reason : 'no-healthy-candidate';
      const group = proxies[scene.groupName];
      // This is the only write site. Probe code above cannot switch any proxy.
      if (this.config.mode === 'active' && this.cycleApplySwitch && best && best.name !== status.currentSelected) {
        if (group?.type?.toLowerCase() !== 'selector' || !group.all?.includes(best.name)) {
          switchErrors.push(`${id}: dedicated selector unavailable`);
          continue;
        }
        try {
          await this.client.selectGroupProxy(scene.groupName, best.name);
          status.currentSelected = best.name;
          status.switchedCount += 1;
          status.lastSwitchReason = reason;
          if (id === SCENARIO_IDS.AI_AGY_CODEX) {
            this.lastAiSwitchAt = this.now();
            await this.closeStaleAiConnections({ groupName: scene.groupName, keepNode: best.name });
          }
        } catch (error) { switchErrors.push(this.redact(`${id}: ${error.message}`)); }
      }
    }
    this.state.lastError = switchErrors.length ? switchErrors.join('; ') : null;
    this.state.lastCycleAt = iso(started);
    this.state.quarantinedNodes = this.quarantineSummary();
    await this.persist();
    return this.getState();
  }

  startScheduler({ immediate = true } = {}) {
    if (this.scheduler) return;
    const generation = ++this.schedulerGeneration;
    const tick = () => {
      const task = this.runHealthCheckCycle({}, generation).catch(error => { this.state.lastError = this.redact(error.message); });
      this.scheduledTasks.add(task);
      void task.finally(() => this.scheduledTasks.delete(task));
    };
    this.scheduler = setInterval(tick, this.config.mihomo.checkIntervalSec * 1000);
    this.scheduler.unref();
    if (immediate) void tick();
  }

  async stopScheduler() {
    this.schedulerGeneration += 1;
    this.cycleApplySwitch = false;
    clearInterval(this.scheduler);
    this.scheduler = null;
    await Promise.allSettled([...this.scheduledTasks, this.cyclePromise]);
  }
}
