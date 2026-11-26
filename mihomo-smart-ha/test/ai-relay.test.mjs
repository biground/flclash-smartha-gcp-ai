import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultConfig, DEFAULT_GROUP_NAMES, SCENARIO_IDS } from '../src/contracts.mjs';
import { SmartHaEngine, createMockMihomoServer } from '../src/core/index.mjs';

const SUB = SCENARIO_IDS.SUB_UPDATE;
const AI = SCENARIO_IDS.AI_AGY_CODEX;
const DAILY = SCENARIO_IDS.DAILY_NON_HK;

const GCP = '🛡️ [GCP] 🇺🇸美西专属AI落地';
const RELAY_GROUP = '🌉 AI前置中转-高可用';
const JP = '[Kitty] 🇯🇵Japan 04';
const SG = '[Kitty] 🇸🇬Singapore 01';
const HK = '[Kitty] 🇭🇰Hong Kong 06';

const URLS = {
  sub: 'https://subscription.invalid/health',
  ai: 'https://openai.invalid/v1/models',
  secondary: 'https://gemini.invalid/',
  daily: 'https://daily.invalid/204',
  relay: 'http://198.51.100.36:18080/generate_204',
};

function buildProxies({ aiNow = SG, relayNow = SG } = {}) {
  const proxies = {
    [GCP]: { name: GCP, type: 'Vless', history: [] },
    [JP]: { name: JP, type: 'Vless', history: [] },
    [SG]: { name: SG, type: 'Vless', history: [] },
    [HK]: { name: HK, type: 'Vless', history: [] },
    [RELAY_GROUP]: { name: RELAY_GROUP, type: 'Selector', all: [JP, SG, HK], now: relayNow, history: [] },
    [DEFAULT_GROUP_NAMES[AI]]: { name: DEFAULT_GROUP_NAMES[AI], type: 'Selector', all: [GCP, JP, SG, HK], now: aiNow, history: [] },
    [DEFAULT_GROUP_NAMES[DAILY]]: { name: DEFAULT_GROUP_NAMES[DAILY], type: 'Selector', all: [JP, SG, HK], now: SG, history: [] },
    [DEFAULT_GROUP_NAMES[SUB]]: { name: DEFAULT_GROUP_NAMES[SUB], type: 'Selector', all: [JP, SG, HK], now: SG, history: [] },
  };
  return proxies;
}

test('AI relay optimizes RTT across all regions (including HK), GCP healthy skips airport AI probes, and GCP failure falls back cleanly', async t => {
  const server = await createMockMihomoServer({ proxies: buildProxies({ aiNow: SG, relayNow: SG }) });
  t.after(() => server.closeAsync());

  // Relay 204 delays: HK is fastest to GCP (180ms), JP 260ms, SG 450ms
  server.setProbe(HK, URLS.relay, { delay: 180, targetStatus: 204 });
  server.setProbe(JP, URLS.relay, { delay: 260, targetStatus: 204 });
  server.setProbe(SG, URLS.relay, { delay: 450, targetStatus: 204 });

  // GCP landing is healthy on both AI probes
  server.setProbe(GCP, URLS.ai, { delay: 320 });
  server.setProbe(GCP, URLS.secondary, { delay: 410 });
  // Airport nodes would also respond if probed (we assert they are NOT probed while GCP is healthy!)
  for (const n of [JP, SG, HK]) {
    server.setProbe(n, URLS.ai, { delay: 110 });
    server.setProbe(n, URLS.secondary, { delay: 120 });
    server.setProbe(n, URLS.daily, { delay: 90 });
    server.setProbe(n, URLS.sub, { delay: 90 });
  }

  const engine = new SmartHaEngine({
    config: createDefaultConfig({
      mode: 'active',
      mihomo: { controllerUrl: server.url, probeConcurrency: 4, probeTimeoutMs: 500 },
      scenarios: {
        [SUB]: { probeUrl: URLS.sub },
        [AI]: {
          probeUrl: URLS.ai,
          secondaryProbeUrl: URLS.secondary,
          relayGroupName: RELAY_GROUP,
          relayProbeUrl: URLS.relay,
          relayExpectedStatus: '204',
        },
        [DAILY]: { probeUrl: URLS.daily },
      },
    }),
  });

  // Cycle 1: Relay selects fastest HK (180ms), AI locks GCP, airport nodes get ZERO AI probes!
  const state1 = await engine.runHealthCheckCycle({ scenarioId: AI });
  assert.equal(server.state.proxies[RELAY_GROUP].now, HK);
  assert.equal(server.state.proxies[DEFAULT_GROUP_NAMES[AI]].now, GCP);
  assert.equal(state1.scenarios[AI].landingMode, 'gcp-primary');
  assert.equal(state1.scenarios[AI].relay.currentSelected, HK);
  assert.equal(server.probeCounts[GCP]?.[URLS.ai], 1);
  assert.equal(server.probeCounts[JP]?.[URLS.ai] ?? 0, 0, 'JP must not be probed on AI URLs while GCP is healthy');
  assert.equal(server.probeCounts[SG]?.[URLS.ai] ?? 0, 0, 'SG must not be probed on AI URLs while GCP is healthy');
  assert.equal(server.probeCounts[HK]?.[URLS.ai] ?? 0, 0, 'HK must not be probed on AI URLs while GCP is healthy');

  // Cycle 2a: Single transient GCP failure (< failureThreshold=2) -> holds GCP without probing fallback airports
  server.setProbe(GCP, URLS.ai, { status: 503 });
  server.setProbe(GCP, URLS.secondary, { status: 503 });
  for (const n of [HK, JP, SG]) server.setProbe(n, URLS.relay, { status: 503 });
  server.setProbe(JP, URLS.ai, { delay: 95 });
  server.setProbe(JP, URLS.secondary, { delay: 105 });
  server.setProbe(SG, URLS.ai, { delay: 220 });
  server.setProbe(SG, URLS.secondary, { delay: 240 });

  const state2a = await engine.runHealthCheckCycle({ scenarioId: AI });
  assert.equal(state2a.scenarios[AI].landingMode, 'gcp-transient-hold');
  assert.equal(server.state.proxies[DEFAULT_GROUP_NAMES[AI]].now, GCP, 'Single transient failure must hold GCP');
  assert.equal(server.probeCounts[JP]?.[URLS.ai] ?? 0, 0, 'Must not probe fallback airports on single transient blip');

  // Cycle 2b: Second consecutive GCP failure (reaches failureThreshold=2) -> falls back to fastest non-HK airport node
  const state2b = await engine.runHealthCheckCycle({ scenarioId: AI });
  assert.equal(state2b.scenarios[AI].landingMode, 'airport-fallback');
  assert.equal(server.state.proxies[DEFAULT_GROUP_NAMES[AI]].now, JP, 'Must fall back to fastest healthy non-HK airport node');
  assert.equal(server.probeCounts[JP]?.[URLS.ai], 1, 'Fallback airport nodes must be probed when GCP fails');

  // Cycle 3: GCP recovers (sing-box + ai-health-probe back up, JP now dramatically faster than HK past EWMA hysteresis) -> auto-restore GCP!
  server.setProbe(JP, URLS.relay, { delay: 80, targetStatus: 204 });
  server.setProbe(HK, URLS.relay, { delay: 500, targetStatus: 204 });
  server.setProbe(SG, URLS.relay, { delay: 400, targetStatus: 204 });
  server.setProbe(GCP, URLS.ai, { delay: 300 });
  server.setProbe(GCP, URLS.secondary, { delay: 390 });

  const state3 = await engine.runHealthCheckCycle({ scenarioId: AI });
  assert.equal(server.state.proxies[RELAY_GROUP].now, JP);
  assert.equal(server.state.proxies[DEFAULT_GROUP_NAMES[AI]].now, GCP);
  assert.equal(state3.scenarios[AI].landingMode, 'gcp-primary');
  assert.equal(state3.scenarios[AI].lastSwitchReason, 'preferred-landing-restored');
  assert.equal(server.probeCounts[JP]?.[URLS.ai], 1, 'After GCP restores, airport AI probe count must not increment');
});
