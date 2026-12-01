#!/usr/bin/env node
// Regenerates unified Mihomo / Clash Meta JS override scripts
// (works with Clash Verge Rev, FlClash, Mihomo Party, Clash Nyanpasu, and any Mihomo client supporting main(config)).
// Usage:
//   node tools/rebuild-flclash-script.mjs [--client universal|flclash|verge] [--data-dir ./mihomo-smart-ha/data/runtime]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argVal = (flag, fallback = null) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const dataDir = path.resolve(argVal('--data-dir', path.join(ROOT, 'mihomo-smart-ha', 'data', 'runtime')));
const clientType = argVal('--client', 'universal');
if (!['universal', 'flclash', 'verge'].includes(clientType)) {
  console.error(`Unsupported --client "${clientType}". Use universal, flclash, or verge.`);
  process.exit(1);
}

const cliPath = path.join(ROOT, 'mihomo-smart-ha', 'bin', 'cli.mjs');
const scriptsDir = path.join(ROOT, 'flclash-scripts');
const baseEnhancementRaw = fs.readFileSync(path.join(scriptsDir, 'base-enhancement.js'), 'utf8');
const baseEnhancementCore = baseEnhancementRaw.replace(/\nfunction main\(config\)[\s\S]*$/, '').trim();

const gcpLandingPath = path.join(ROOT, 'gcp-landing.local.json');
let gcpLandingClientConfig = null;
if (fs.existsSync(gcpLandingPath)) {
  const raw = JSON.parse(fs.readFileSync(gcpLandingPath, 'utf8'));
  if (raw && raw.server && raw.uuid && raw.publicKey && raw.shortId) {
    const healthProbeUrl = raw.healthProbeUrl
      || (raw.healthProbePort ? `http://${raw.server}:${Number(raw.healthProbePort)}${raw.healthProbePath || '/generate_204'}` : null);
    gcpLandingClientConfig = {
      name: raw.name || '🛡️ [GCP] 🇺🇸美西专属AI落地',
      server: raw.server,
      port: Number(raw.port) || 443,
      uuid: raw.uuid,
      sni: raw.sni || 'www.microsoft.com',
      publicKey: raw.publicKey,
      shortId: raw.shortId,
      ...(healthProbeUrl ? { relayGroupName: raw.relayGroupName || '🌉 AI前置中转-高可用', healthProbeUrl } : {}),
    };
  }
}
const gcpLandingDecl = `const GCP_AI_LANDING_CONFIG = ${JSON.stringify(gcpLandingClientConfig)};`;

const playRejectBlock = `
const LOCAL_PINNED_PLAY_REJECT_RULES = [
  'AND,((PROCESS-NAME,language_server.exe),(DOMAIN,play.googleapis.com)),REJECT',
  'AND,((PROCESS-NAME,Antigravity.exe),(DOMAIN,play.googleapis.com)),REJECT',
  'AND,((PROCESS-NAME,agy.exe),(DOMAIN,play.googleapis.com)),REJECT',
];
function pinLocalPlayRejectRules(rules) {
  const norm = (r) => r.replace(/\\s+/g, '').toUpperCase();
  const pinned = new Set(LOCAL_PINNED_PLAY_REJECT_RULES.map(norm));
  const rest = (Array.isArray(rules) ? rules : []).filter((r) => typeof r !== 'string' || !pinned.has(norm(r)));
  return [...LOCAL_PINNED_PLAY_REJECT_RULES, ...rest];
}
`.trim();

function exportSmartHa(extraArgs = []) {
  return execFileSync(process.execPath, [cliPath, 'export-override', '--client', clientType, '--data-dir', dataDir, ...extraArgs], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
}

function composeUnified(smartHaJs, { withPlayReject = false, label = 'companion /sub/all' } = {}) {
  const renamed = smartHaJs.replace(
    /function main\(config, profileName\)/,
    'function smartHaMain(config, profileName)'
  );
  if (renamed === smartHaJs) {
    throw new Error('Failed to locate main(config, profileName) in exported SmartHA script');
  }
  const header = `// Unified Mihomo Override Script (${label} | client: ${clientType})${withPlayReject ? ' + Play.GoogleAPIs Process Reject' : ''}\n` +
    '// Works with Clash Verge Rev, FlClash, Mihomo Party, Clash Nyanpasu, and any Mihomo (Clash Meta) client supporting main(config).\n' +
    '// Combines Mihomo Smart HA (3 HA scenarios + AI/Sub rules + GCP dialer-proxy) AND Base DNS/Sniffer/AdBlock/CN-Direct 11 Rule-Sets.\n';
  const entry = withPlayReject
    ? `${playRejectBlock}\n\nfunction main(config, profileName) {\n  const step1 = smartHaMain(config, profileName);\n  const step2 = applySmartHaBaseEnhancement(step1);\n  step2.rules = pinLocalPlayRejectRules(step2.rules);\n  return step2;\n}\n`
    : `function main(config, profileName) {\n  const step1 = smartHaMain(config, profileName);\n  return applySmartHaBaseEnhancement(step1);\n}\n`;
  return header + renamed.trimEnd() + '\n\n' + gcpLandingDecl + '\n' + baseEnhancementCore + '\n\n' + entry;
}

const smartHaOnly = exportSmartHa();
const smartHaStandalone = exportSmartHa(['--standalone']);

const completeJs = composeUnified(smartHaOnly, { withPlayReject: false, label: 'Mihomo Client + Companion /sub/all' });
const completePlayRejectJs = composeUnified(smartHaOnly, { withPlayReject: true, label: 'Mihomo Client + Companion /sub/all' });
const standaloneJs = composeUnified(smartHaStandalone, { withPlayReject: false, label: 'Standalone No-Daemon Mode (contains subscription URLs)' });

// Client-agnostic output names (recommended)
fs.writeFileSync(path.join(scriptsDir, 'smart-ha-complete.override.js'), completeJs, 'utf8');
fs.writeFileSync(path.join(scriptsDir, 'smart-ha-complete-with-play-reject.override.js'), completePlayRejectJs, 'utf8');
fs.writeFileSync(path.join(scriptsDir, 'smart-ha-complete.standalone.override.js'), standaloneJs, 'utf8');

// Legacy FlClash aliases kept for backwards compatibility
fs.writeFileSync(path.join(scriptsDir, 'smart-ha-only.flclash.js'), smartHaOnly, 'utf8');
fs.writeFileSync(path.join(scriptsDir, 'smart-ha-complete.flclash.js'), completeJs, 'utf8');
fs.writeFileSync(path.join(scriptsDir, 'smart-ha-complete-with-play-reject.flclash.js'), completePlayRejectJs, 'utf8');
fs.writeFileSync(path.join(scriptsDir, 'smart-ha-complete.standalone.flclash.js'), standaloneJs, 'utf8');

console.log(`Rebuilt unified override scripts (client=${clientType}) in`, scriptsDir);
