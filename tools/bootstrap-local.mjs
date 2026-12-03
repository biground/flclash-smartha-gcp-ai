#!/usr/bin/env node
// One-stop local bootstrap for a fresh machine after cloning this repo.
// Works with Clash Verge Rev, FlClash, Mihomo Party, Clash Nyanpasu, or standalone Mihomo.
//
// Usage:
//   node tools/bootstrap-local.mjs [--client universal|flclash|verge] [--client-data-dir <path>] [--sync-script <target.js>] [--skip-runtime-init]
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argVal = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
};

const requestedClient = argVal('--client');
const explicitClientDir = argVal('--client-data-dir') || argVal('--flclash-data-dir');
const syncScriptPath = argVal('--sync-script');
const skipRuntimeInit = args.includes('--skip-runtime-init');

const dataDir = path.join(ROOT, 'mihomo-smart-ha', 'data', 'runtime');
const runtimeJsonPath = path.join(dataDir, 'runtime.json');
const subsLocalPath = path.join(ROOT, 'subscriptions.local.json');
const gcpLocalPath = path.join(ROOT, 'gcp-landing.local.json');

// 1. Check node_modules
const yamlPkg = path.join(ROOT, 'mihomo-smart-ha', 'node_modules', 'yaml', 'package.json');
if (!fs.existsSync(yamlPkg)) {
  console.error('[ERROR] mihomo-smart-ha dependencies not installed. Run: cd mihomo-smart-ha && npm install');
  process.exit(1);
}

// 2. Auto-discover any installed Mihomo-based client controller
const { discoverLocalControllers } = await import('../mihomo-smart-ha/src/core/discovery.mjs');
const { detected } = await discoverLocalControllers();
const primaryDetected = detected[0] || null;
if (detected.length) {
  console.log('[DETECT] Discovered local Mihomo controller(s):');
  for (const d of detected) {
    console.log(`  - client=${d.client} url=${d.controllerUrl} hasSecret=${d.hasSecret} config=${d.configPath}`);
  }
} else {
  console.log('[DETECT] No local Mihomo client config auto-discovered yet (you can set controllerUrl manually in subscriptions.local.json or Web UI).');
}

// 3. Initialize runtime.json from subscriptions.local.json if missing
let effectiveClient = requestedClient || primaryDetected?.client || 'universal';
if (!skipRuntimeInit && !fs.existsSync(runtimeJsonPath)) {
  if (!fs.existsSync(subsLocalPath)) {
    console.error('[ERROR] Missing subscriptions.local.json (copy from subscriptions.local.example.json and fill in your URLs).');
    process.exit(1);
  }
  const subCfg = JSON.parse(fs.readFileSync(subsLocalPath, 'utf8'));
  if (!requestedClient && subCfg.client) effectiveClient = subCfg.client;
  const controllerUrl = (!subCfg.controllerUrl || subCfg.controllerUrl === 'auto')
    ? (primaryDetected?.controllerUrl || 'http://127.0.0.1:9097')
    : subCfg.controllerUrl;
  const secret = (subCfg.controllerUrl === 'auto' && !subCfg.secret && primaryDetected)
    ? (primaryDetected.secretValue || '')
    : (subCfg.secret || '');

  const { createDefaultConfig, SCENARIO_IDS } = await import('../mihomo-smart-ha/src/contracts.mjs');
  let aiRelayOverrides = {};
  if (fs.existsSync(gcpLocalPath)) {
    const gcpRaw = JSON.parse(fs.readFileSync(gcpLocalPath, 'utf8'));
    const relayProbeUrl = gcpRaw?.healthProbeUrl
      || (gcpRaw?.server && gcpRaw?.healthProbePort ? `http://${gcpRaw.server}:${Number(gcpRaw.healthProbePort)}${gcpRaw.healthProbePath || '/generate_204'}` : '');
    if (relayProbeUrl) {
      aiRelayOverrides = {
        relayGroupName: gcpRaw.relayGroupName || '🌉 AI前置中转-高可用',
        relayProbeUrl,
        relayExpectedStatus: '204',
      };
    }
  }
  const cfg = createDefaultConfig({
    mode: subCfg.mode || 'active',
    mihomo: { controllerUrl, secret, probeTimeoutMs: 8000 },
    hysteresis: { failureThreshold: 3 },
    filters: {
      hkRegex: '(?:香港|🇭🇰|Hong[ ._\\-\u00A0]*Kong|(?:^|[^A-Za-z])(?:HKG|HK)(?:[^A-Za-z]|$)|马来西亚|马来|🇲🇾|Malaysia|(?:^|[^A-Za-z])(?:MYS|MY)(?:[^A-Za-z]|$))',
    },
    scenarios: {
      [SCENARIO_IDS.SUB_UPDATE]: {
        subscriptions: Array.isArray(subCfg.subscriptions) ? subCfg.subscriptions : [],
      },
      [SCENARIO_IDS.AI_AGY_CODEX]: {
        // Keep GCP landing strictly for Google/Gemini/Antigravity domains so outbound to Google APIs stays $0
        // and non-Google/OpenAI/Cloudflare traffic neither undercounts --dport 443 nor triggers Carrier Peering ($0.08/GiB).
        enableBuiltInAgyDomains: true,
        enableBuiltInCodexDomains: false,
        probeUrl: 'https://daily-cloudcode-pa.googleapis.com/',
        secondaryProbeUrl: 'https://generativelanguage.googleapis.com/v1beta/models',
        expectedStatus: '200-499',
        secondaryExpectedStatus: '400-499',
        ...aiRelayOverrides,
      },
    },
  });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(runtimeJsonPath, JSON.stringify({ schemaVersion: 1, config: cfg }, null, 2), 'utf8');
  console.log(`[OK] Initialized ${runtimeJsonPath} (controller=${controllerUrl})`);
} else if (fs.existsSync(runtimeJsonPath)) {
  console.log('[OK] Using existing', runtimeJsonPath);
}

// 4. Check gcp-landing.local.json
if (fs.existsSync(gcpLocalPath)) {
  const gcp = JSON.parse(fs.readFileSync(gcpLocalPath, 'utf8'));
  console.log(`[OK] Found gcp-landing.local.json (${gcp.name || 'GCP Landing'}, port ${gcp.port || 443})`);
} else {
  console.warn('[WARN] gcp-landing.local.json not found — building without dedicated GCP landing node.');
}

// 5. Pre-seed 11 ruleset cache files into detected client data dir (or explicit --client-data-dir)
const clientDataDir = explicitClientDir || (primaryDetected ? path.dirname(primaryDetected.configPath) : null);
const rulesetSrc = path.join(ROOT, 'ruleset-cache');
if (clientDataDir && fs.existsSync(clientDataDir) && fs.existsSync(rulesetSrc)) {
  const rulesetDst = path.join(clientDataDir, 'ruleset');
  fs.mkdirSync(rulesetDst, { recursive: true });
  let copied = 0;
  for (const name of fs.readdirSync(rulesetSrc)) {
    const target = path.join(rulesetDst, name);
    if (!fs.existsSync(target)) {
      fs.copyFileSync(path.join(rulesetSrc, name), target);
      copied++;
    }
  }
  console.log(`[OK] Ruleset cache checked in ${rulesetDst} (seeded ${copied} missing files)`);
}

// 6. Rebuild unified Mihomo override scripts
execFileSync(process.execPath, [
  path.join(ROOT, 'tools', 'rebuild-flclash-script.mjs'),
  '--client', effectiveClient,
  '--data-dir', dataDir,
], { stdio: 'inherit' });

// 7. Dry-run validate generated universal override script in Node VM
const builtScript = path.join(ROOT, 'flclash-scripts', 'smart-ha-complete-with-play-reject.override.js');
const ctx = vm.createContext({});
vm.runInContext(fs.readFileSync(builtScript, 'utf8'), ctx);
const sample = ctx.main({
  proxies: [
    { name: '[Airport] 🇸🇬SG 01', type: 'ss', server: '1.1.1.1', port: 443 },
    { name: '[Airport] 🇲🇾MY 01', type: 'ss', server: '2.2.2.2', port: 443 },
  ],
  'proxy-groups': [],
  rules: [],
}, 'bootstrap-check');

const aiGroup = sample['proxy-groups'].find((g) => g.name === '🤖 AI专线-高可用');
const entryGroup = sample['proxy-groups'].find((g) => g.name === '🚀 场景总入口');
const dailyGroup = sample['proxy-groups'].find((g) => g.name === '⚡ 日常非港-最低延迟');
console.log('[VERIFY] Target client profile:', effectiveClient);
console.log('[VERIFY] Entry default:', entryGroup?.proxies?.[0]);
console.log('[VERIFY] AI group top-2:', aiGroup?.proxies?.slice(0, 2));
console.log('[VERIFY] Daily group contains GCP?:', dailyGroup?.proxies?.some((n) => n.includes('GCP')));
console.log('[VERIFY] Total rules:', sample.rules?.length);

if (syncScriptPath) {
  fs.mkdirSync(path.dirname(path.resolve(syncScriptPath)), { recursive: true });
  fs.copyFileSync(builtScript, syncScriptPath);
  console.log('[OK] Synced built script to', syncScriptPath);
}

console.log('\nNext steps:');
console.log('  1. Enable autostart: node mihomo-smart-ha/bin/cli.mjs autostart on --data-dir mihomo-smart-ha/data/runtime');
console.log('  2. Import subscription URL in your Mihomo client: http://127.0.0.1:17890/sub/all');
console.log('  3. Attach flclash-scripts/smart-ha-complete-with-play-reject.override.js as JS override / global extension script');
console.log('  4. Open SmartHA Web UI: http://127.0.0.1:17890/');
