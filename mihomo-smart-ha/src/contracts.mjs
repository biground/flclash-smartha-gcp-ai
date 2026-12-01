/**
 * Shared contracts, constants, and default configuration schema for mihomo-smart-ha.
 *
 * Module Ownership Boundaries:
 * - Ticket 001: src/override/** + test/override.test.mjs
 * - Ticket 002: src/core/** + src/mock/** + test/core.test.mjs
 * - Ticket 003: src/server/** + src/web/** + test/server.test.mjs
 * - Ticket 004 (Integration): src/index.mjs + bin/cli.mjs + test/e2e.test.mjs
 */

export const SCENARIO_IDS = Object.freeze({
  SUB_UPDATE: 'sub_update',
  AI_AGY_CODEX: 'ai_agy_codex',
  DAILY_NON_HK: 'daily_non_hk',
});

export const DEFAULT_GROUP_NAMES = Object.freeze({
  [SCENARIO_IDS.SUB_UPDATE]: '🔄 订阅更新-高可用',
  [SCENARIO_IDS.AI_AGY_CODEX]: '🤖 AI专线-高可用',
  [SCENARIO_IDS.DAILY_NON_HK]: '⚡ 日常非港-最低延迟',
  MAIN_ENTRY: '🚀 场景总入口',
});

export const DEFAULT_REGEX_PATTERNS = Object.freeze({
  // Matches Hong Kong region markers (case-insensitive in JS RegExp)
  HK_NODE: '(?:香港|🇭🇰|Hong[ ._\\-\u00A0]*Kong|(?:^|[^A-Za-z])(?:HKG|HK)(?:[^A-Za-z]|$))',
  // Matches pseudo/informational nodes injected by airports
  INFO_PSEUDO_NODE: '(剩余流量|距离下次重置|套餐到期|到期时间|官网|网址|群组|频道|重置|Traffic|Expire|Website)',
});

// Shared with the standalone compiler. Avoid region markers in internal names:
// Mihomo applies exclude-filter to explicit group references as well as use nodes.
export const INTERNAL_GROUP_NAMES = Object.freeze({
  auto: { sub_update: '🔄 自动故障转移-订阅兜底', ai_agy_codex: '🤖 自动测速-AI兜底', daily_non_hk: '⚡ 自动测速-优选兜底' },
  fallback: { ai_agy_codex: '🤖 自动故障转移-AI优先', daily_non_hk: '⚡ 自动故障转移-优选' },
  all: { ai_agy_codex: '🤖 自动测速-AI全部节点', daily_non_hk: '⚡ 自动测速-全部真实节点' },
});

export const RESERVED_GROUP_NAMES = Object.freeze([
  DEFAULT_GROUP_NAMES.MAIN_ENTRY, ...Object.values(INTERNAL_GROUP_NAMES).flatMap(Object.values),
  // Keep old generated names reserved so saved configurations cannot shadow them.
  '⚡ 自动测速-非港兜底', '🤖 自动故障转移-AI非港优先', '⚡ 自动故障转移-非港优先',
]);

/** Pure and serializable: the same trust-boundary checks run in Core, REST and JS exports. */
export function validateConfigContract(config, reservedNames) {
  for (const sub of config.scenarios?.sub_update?.subscriptions ?? []) {
    if (/^all$/i.test(sub?.id)) throw new TypeError('all 为多机场合体订阅保留路径 /sub/all，请使用其他订阅 ID');
  }
  const m = config.mihomo;
  if (typeof m?.secret !== 'string' || /[^\x20-\x7e]/.test(m.secret)) throw new TypeError('mihomo.secret must contain only legal HTTP Header characters (ASCII space/vchar)');
  if (typeof m.requireTargetVerification !== 'boolean') throw new TypeError('mihomo.requireTargetVerification must be boolean');
  if (!Number.isSafeInteger(m.probeTimeoutMs) || m.probeTimeoutMs < 1 || m.probeTimeoutMs > 30000) throw new TypeError('探测超时 mihomo.probeTimeoutMs must be 1..30000 ms');
  if (typeof m.controllerUrl !== 'string' || !/^https?:\/\/[^/?#@\s]+(?:\/[^?#\s]*)?$/i.test(m.controllerUrl)) {
    throw new TypeError('controllerUrl must be an HTTP(S) URL without credentials, query or fragment');
  }
  const groups = new Set();
  const expectations = new Map();
  for (const id of ['sub_update', 'ai_agy_codex', 'daily_non_hk']) {
    const scene = config.scenarios?.[id];
    if (typeof scene?.groupName !== 'string' || !scene.groupName.trim() || /[,\r\n]/.test(scene.groupName) || reservedNames.includes(scene.groupName) || groups.has(scene.groupName)) {
      throw new TypeError(`Invalid or reserved scenarios.${id}.groupName`);
    }
    groups.add(scene.groupName);
    for (const key of ['expectedStatus', 'secondaryExpectedStatus', 'relayExpectedStatus']) {
      const value = scene[key];
      if (value === undefined || value === '') continue;
      if (typeof value !== 'string' || !value.split(/[,/]/).every(part => {
        const match = /^(\d{3})(?:-(\d{3}))?$/.exec(part);
        return match && Number(match[1]) >= 100 && Number(match[2] ?? match[1]) <= 599 && Number(match[1]) <= Number(match[2] ?? match[1]);
      })) throw new TypeError(`Invalid scenarios.${id}.${key}: use HTTP status ranges such as 200-204,401`);
      if (value.split(/[,/]/).length > 28) throw new TypeError(`Invalid scenarios.${id}.${key}: maximum 28 status ranges`);
    }
    for (const [url, expected] of [[scene.probeUrl, scene.expectedStatus],
      ...(id === 'ai_agy_codex' && scene.secondaryProbeUrl ? [[scene.secondaryProbeUrl, scene.secondaryExpectedStatus]] : []),
      ...(id === 'ai_agy_codex' && scene.relayProbeUrl ? [[scene.relayProbeUrl, scene.relayExpectedStatus]] : [])]) {
      if (!url) continue;
      const normalized = (expected ?? '').replace(/\//g, ',');
      if (expectations.has(url) && expectations.get(url) !== normalized) throw new TypeError('Conflicting expectedStatus for the same probe URL');
      expectations.set(url, normalized);
    }
  }
  return config;
}

export const DEFAULT_AI_DOMAIN_PRESETS = Object.freeze({
  agyGoogle: [
    'DOMAIN-SUFFIX,antigravity.google',
    'DOMAIN-SUFFIX,antigravity-unleash.goog',
    'DOMAIN-SUFFIX,antigravity-pa.googleapis.com',
    'DOMAIN-SUFFIX,antigravity.googleapis.com',
    'DOMAIN-SUFFIX,jetski-webchannel.googleapis.com',
    'DOMAIN-SUFFIX,daily-cloudcode-pa.googleapis.com',
    'DOMAIN-SUFFIX,cloudcode-pa.googleapis.com',
    'DOMAIN-SUFFIX,cloudaicompanion.googleapis.com',
    'DOMAIN-SUFFIX,aicode.googleapis.com',
    'DOMAIN-SUFFIX,aida.googleapis.com',
    'DOMAIN-SUFFIX,aisandbox-pa.googleapis.com',
    'DOMAIN-SUFFIX,aiplatform.googleapis.com',
    'DOMAIN-SUFFIX,generativelanguage.googleapis.com',
    'DOMAIN-SUFFIX,alkalimakersuite-pa.googleapis.com',
    'DOMAIN-SUFFIX,alkalimakersuite-pa.clients6.google.com',
    'DOMAIN-SUFFIX,webchannel-alkalimakersuite-pa.clients6.google.com',
    'DOMAIN-SUFFIX,alkalicore-pa.clients6.google.com',
    'DOMAIN-SUFFIX,geminiweb-pa.clients6.google.com',
    'DOMAIN-SUFFIX,geminiweb-pa.clients.google.com',
    'DOMAIN-SUFFIX,proactivebackend-pa.googleapis.com',
    'DOMAIN-SUFFIX,robinfrontend-pa.googleapis.com',
    'DOMAIN-SUFFIX,geller-pa.googleapis.com',
    'DOMAIN-SUFFIX,waa-pa.clients6.google.com',
    'DOMAIN-SUFFIX,notebooklm-pa.googleapis.com',
    'DOMAIN-SUFFIX,notebooklm.googleapis.com',
    'DOMAIN-SUFFIX,notebooklm.google.com',
    'DOMAIN-SUFFIX,notebooklm.google',
    'DOMAIN-SUFFIX,notebook.google.com',
    'DOMAIN-SUFFIX,notebook.google',
    'DOMAIN-SUFFIX,aistudio.google.com',
    'DOMAIN-SUFFIX,ai.studio',
    'DOMAIN-SUFFIX,gemini.google.com',
    'DOMAIN-SUFFIX,gemini.google',
    'DOMAIN-SUFFIX,gemini.gstatic.com',
    'DOMAIN-SUFFIX,business.gemini.google',
    'DOMAIN-SUFFIX,generativeai.google',
    'DOMAIN-SUFFIX,bard.google.com',
    'DOMAIN-SUFFIX,makersuite.google.com',
    'DOMAIN-SUFFIX,ai.google.dev',
    'DOMAIN-SUFFIX,deepmind.google',
    'DOMAIN-SUFFIX,deepmind.com',
    'DOMAIN-SUFFIX,jules.google.com',
    'DOMAIN-SUFFIX,jules.google',
    'DOMAIN-SUFFIX,labs.google.com',
    'DOMAIN-SUFFIX,labs.google',
    'DOMAIN-SUFFIX,labstailwind.pa.googleapis.com',
    'DOMAIN-SUFFIX,flow.google.com',
    'DOMAIN-SUFFIX,flow.google',
    'DOMAIN-SUFFIX,opal.google.com',
    'DOMAIN-SUFFIX,opal.google',
    'DOMAIN-SUFFIX,stitch.withgoogle.com',
    'DOMAIN,firebaseappcheck.googleapis.com',
    'DOMAIN,content-firebaseappcheck.googleapis.com',
    'DOMAIN,oauth2.googleapis.com',
    'DOMAIN,www.googleapis.com',
    'DOMAIN,apis.google.com',
    'DOMAIN,play.googleapis.com',
    'DOMAIN,securetoken.googleapis.com',
    'DOMAIN,identitytoolkit.googleapis.com',
  ],
  codexOpenAI: [
    'DOMAIN-SUFFIX,openai.com',
    'DOMAIN-SUFFIX,chatgpt.com',
    'DOMAIN-SUFFIX,oaistatic.com',
    'DOMAIN-SUFFIX,oaiusercontent.com',
    'DOMAIN-SUFFIX,openaiapi-site.azureedge.net',
    'DOMAIN-SUFFIX,auth0.com',
    'DOMAIN-SUFFIX,ai.com',
  ],
});

/**
 * Creates a deep-cloned default configuration object.
 * Note: `mode` MUST default to 'dry-run' so initial startup never mutates live proxy selections
 * without explicit user confirmation.
 */
export function createDefaultConfig(overrides = {}) {
  const base = {
    schemaVersion: 1,
    mode: 'dry-run', // 'dry-run' | 'active'
    listenHost: '127.0.0.1',
    listenPort: 17890,
    mihomo: {
      controllerUrl: 'http://127.0.0.1:9097',
      secret: '',
      probeConcurrency: 6,
      probeTimeoutMs: 4000,
      requireTargetVerification: true,
      checkIntervalSec: 60,
    },
    hysteresis: {
      minImprovementMs: 35,
      minImprovementRatio: 0.15,
      failureThreshold: 2,
      baseCooldownSec: 180,
      maxCooldownSec: 1800,
      ewmaAlpha: 0.35,
    },
    filters: {
      hkRegex: DEFAULT_REGEX_PATTERNS.HK_NODE,
      infoNodeRegex: DEFAULT_REGEX_PATTERNS.INFO_PSEUDO_NODE,
      allowHkFallbackWhenAllNonHkDead: true,
    },
    scenarios: {
      [SCENARIO_IDS.SUB_UPDATE]: {
        id: SCENARIO_IDS.SUB_UPDATE,
        groupName: DEFAULT_GROUP_NAMES[SCENARIO_IDS.SUB_UPDATE],
        probeUrl: 'https://cp.cloudflare.com/generate_204',
        expectedStatus: '200-399',
        preferNonHk: false,
        bindProxyProviders: true,
        subscriptionDomains: [],
        subscriptions: [
          // { id: 'default', name: '主力机场', url: 'https://example.com/sub', enabled: true }
        ],
      },
      [SCENARIO_IDS.AI_AGY_CODEX]: {
        id: SCENARIO_IDS.AI_AGY_CODEX,
        groupName: DEFAULT_GROUP_NAMES[SCENARIO_IDS.AI_AGY_CODEX],
        probeUrl: 'https://api.openai.com/v1/models',
        secondaryProbeUrl: 'https://gemini.google.com/',
        expectedStatus: '200-204,401',
        secondaryExpectedStatus: '200-204',
        preferNonHk: true,
        enableBuiltInAgyDomains: true,
        enableBuiltInCodexDomains: true,
        customDomains: [
          // Pure domain rules: 'example-cpa.company.com' or 'DOMAIN-SUFFIX,relay.example.com'
        ],
        ruleSets: [
          // { name: 'ai-custom', url: 'https://...', behavior: 'domain', format: 'yaml' }
        ],
      },
      [SCENARIO_IDS.DAILY_NON_HK]: {
        id: SCENARIO_IDS.DAILY_NON_HK,
        groupName: DEFAULT_GROUP_NAMES[SCENARIO_IDS.DAILY_NON_HK],
        probeUrl: 'https://www.gstatic.com/generate_204',
        expectedStatus: '200-204',
        preferNonHk: true,
        excludeHkStrict: true,
        toleranceMs: 35,
      },
    },
  };

  return mergeConfig(base, overrides);
}

/**
 * Plain object recursive merge helper (arrays are replaced, not concatenated).
 */
export function mergeConfig(target, source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return structuredClone(target);
  }
  const out = structuredClone(target);
  for (const [key, val] of Object.entries(source)) {
    if (val === undefined) continue;
    if (
      val !== null &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      out[key] !== null &&
      typeof out[key] === 'object' &&
      !Array.isArray(out[key])
    ) {
      out[key] = mergeConfig(out[key], val);
    } else {
      out[key] = structuredClone(val);
    }
  }
  return out;
}

/**
 * Expected service interface passed into `createAppServer(deps)` (Ticket 003 / Ticket 004):
 *
 * @typedef {Object} SmartHaRuntimeService
 * @property {() => Object} getConfig - Returns current config snapshot
 * @property {(patch: Object) => Promise<Object>} updateConfig - Validates, persists & applies config patch
 * @property {() => Object} getState - Returns runtime status:
 *   {
 *     mode: 'dry-run' | 'active',
 *     lastCycleAt: string | null,
 *     controllerConnected: boolean,
 *     lastError: string | null,
 *     scenarios: {
 *       [scenarioId]: {
 *         groupName: string,
 *         currentSelected: string | null,
 *         recommended: string | null,
 *         switchedCount: number,
 *         lastSwitchReason: string | null,
 *         candidates: Array<{
 *           name: string,
 *           isHk: boolean,
 *           healthy: boolean,
 *           targetVerified: boolean,
 *           quarantinedUntil: string | null,
 *           consecutiveFailures: number,
 *           lastDelayMs: number | null,
 *           ewmaDelayMs: number | null,
 *           score: number | null
 *         }>
 *       }
 *     },
 *     quarantinedNodes: Array<{ name: string, until: string, reason: string, failures: number }>
 *   }
 * @property {(opts?: { scenarioId?: string, applySwitch?: boolean, force?: boolean }) => Promise<Object>} runHealthCheckCycle - Triggers an immediate non-disruptive single-node probe cycle
 * @property {(clientType?: 'verge' | 'flclash' | 'universal', options?: { standalone?: boolean }) => { script: string, summary: Object }} buildOverrideArtifact - Generates override JS; standalone explicitly embeds enabled subscription URLs
 * @property {() => Promise<Object>} fetchMergedSubscription - Merge enabled sources with per-source LKG, unique prefixed names and degradation metadata
 * @property {(subId: string, opts?: Object) => Promise<{ ok: boolean, content: string, source: string, fromCache: boolean, nodeCount: number, updatedAt: string }>} fetchSubscriptionRelay - High-availability subscription fetch with Last-Known-Good fallback
 * @property {(opts?: Object) => Promise<{ detected: Array<{ client: string, controllerUrl: string, hasSecret: boolean, configPath: string }> }>} discoverLocalControllers - Read-only local Clash Verge / FlClash controller discovery
 * @property {(selection?: { configPath?: string, client?: 'verge' | 'flclash' | 'universal' }, discoveryOpts?: Object) => Promise<Object>} applyDiscoveredController - Persist a discovered controller and its secret without returning the secret
 * @property {(opts?: { immediate?: boolean }) => void} startScheduler - Starts single-flight periodic checks
 * @property {() => Promise<void>} stopScheduler - Stops scheduling and waits for any in-flight cycle
 */
