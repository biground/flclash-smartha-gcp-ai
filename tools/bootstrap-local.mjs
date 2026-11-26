#!/usr/bin/env node
// One-stop local bootstrap for a fresh machine after cloning this repo.
// Usage:
//   node tools/bootstrap-local.mjs [--flclash-data-dir <path>] [--sync-script <target.js>] [--skip-runtime-init]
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

const flclashDir = argVal('--flclash-data-dir')
  || (process.env.APPDATA ? path.join(process.env.APPDATA, 'com.follow', 'clash') : null);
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

// 2. Initialize runtime.json from subscriptions.local.json if missing (or when explicitly requested)
if (!skipRuntimeInit && !fs.existsSync(runtimeJsonPath)) {
  if (!fs.existsSync(subsLocalPath)) {
    console.error('[ERROR] Missing subscriptions.local.json (copy from subscriptions.local.example.json and fill in your URLs).');
    process.exit(1);
  }
  const subCfg = JSON.parse(fs.readFileSync(subsLocalPath, 'utf8'));
  const { createDefaultConfig, SCENARIO_IDS } = await import('../mihomo-smart-ha/src/contracts.mjs');
  const cfg = createDefaultConfig({
    mode: subCfg.mode || 'active',
    mihomo: {
      controllerUrl: subCfg.controllerUrl || 'http://127.0.0.1:9090',
      secret: subCfg.secret || '',
    },
    filters: {
      hkRegex: '(?:香港|🇭🇰|Hong[ ._\\-\u00A0]*Kong|(?:^|[^A-Za-z])(?:HKG|HK)(?:[^A-Za-z]|$)|马来西亚|马来|🇲🇾|Malaysia|(?:^|[^A-Za-z])(?:MYS|MY)(?:[^A-Za-z]|$))',
    },
    scenarios: {
      [SCENARIO_IDS.SUB_UPDATE]: {
        subscriptions: Array.isArray(subCfg.subscriptions) ? subCfg.subscriptions : [],
      },
    },
  });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(runtimeJsonPath, JSON.stringify({ schemaVersion: 1, config: cfg }, null, 2), 'utf8');
  console.log('[OK] Initialized', runtimeJsonPath);
} else if (fs.existsSync(runtimeJsonPath)) {
  console.log('[OK] Using existing', runtimeJsonPath);
}

// 3. Warn if gcp-landing.local.json is missing (still allowed for airport-only mode)
if (fs.existsSync(gcpLocalPath)) {
  const gcp = JSON.parse(fs.readFileSync(gcpLocalPath, 'utf8'));
  console.log(`[OK] Found gcp-landing.local.json (${gcp.name || 'GCP Landing'}, port ${gcp.port || 443})`);
} else {
  console.warn('[WARN] gcp-landing.local.json not found — building without dedicated GCP landing node.');
}

// 4. Pre-seed 11 ruleset cache files into FlClash data dir if present
const rulesetSrc = path.join(ROOT, 'ruleset-cache');
if (flclashDir && fs.existsSync(flclashDir) && fs.existsSync(rulesetSrc)) {
  const rulesetDst = path.join(flclashDir, 'ruleset');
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

// 5. Rebuild unified FlClash override scripts
execFileSync(process.execPath, [path.join(ROOT, 'tools', 'rebuild-flclash-script.mjs'), '--data-dir', dataDir], {
  stdio: 'inherit',
});

// 6. Dry-run validate generated script in Node VM
const builtScript = path.join(ROOT, 'flclash-scripts', 'smart-ha-complete-with-play-reject.flclash.js');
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
console.log('  2. Import subscription URL in FlClash: http://127.0.0.1:17890/sub/all');
console.log('  3. Attach flclash-scripts/smart-ha-complete-with-play-reject.flclash.js as FlClash override script');
console.log('  4. Open SmartHA Web UI: http://127.0.0.1:17890/');
