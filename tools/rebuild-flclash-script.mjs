#!/usr/bin/env node
// Regenerates unified FlClash JS override scripts (SmartHA + base DNS/Sniffer/Rule-Sets)
// Usage: node tools/rebuild-flclash-script.mjs [--data-dir ./mihomo-smart-ha/data/runtime]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dataDirIdx = args.indexOf('--data-dir');
const dataDir = dataDirIdx >= 0 && args[dataDirIdx + 1]
  ? path.resolve(args[dataDirIdx + 1])
  : path.join(ROOT, 'mihomo-smart-ha', 'data', 'runtime');

const cliPath = path.join(ROOT, 'mihomo-smart-ha', 'bin', 'cli.mjs');
const scriptsDir = path.join(ROOT, 'flclash-scripts');
const baseEnhancementRaw = fs.readFileSync(path.join(scriptsDir, 'base-enhancement.js'), 'utf8');
const baseEnhancementCore = baseEnhancementRaw.replace(/\nfunction main\(config\)[\s\S]*$/, '').trim();

const gcpLandingPath = path.join(ROOT, 'gcp-landing.local.json');
let gcpLandingClientConfig = null;
if (fs.existsSync(gcpLandingPath)) {
  const raw = JSON.parse(fs.readFileSync(gcpLandingPath, 'utf8'));
  if (raw && raw.server && raw.uuid && raw.publicKey && raw.shortId) {
    gcpLandingClientConfig = {
      name: raw.name || '🛡️ [GCP] 🇺🇸美西专属AI落地',
      server: raw.server,
      port: Number(raw.port) || 443,
      uuid: raw.uuid,
      sni: raw.sni || 'www.microsoft.com',
      publicKey: raw.publicKey,
      shortId: raw.shortId,
    };
  }
}
const gcpLandingDecl = `const GCP_AI_LANDING_CONFIG = ${JSON.stringify(gcpLandingClientConfig)};`;

const playRejectBlock = `
const LOCAL_PINNED_PLAY_REJECT_RULES = [
  'AND,((PROCESS-NAME,language_server.exe),(DOMAIN,play.googleapis.com)),REJECT',
  'AND,((PROCESS-NAME,Antigravity.exe),(DOMAIN,play.googleapis.com)),REJECT',
];
function pinLocalPlayRejectRules(rules) {
  const norm = (r) => r.replace(/\\s+/g, '').toUpperCase();
  const pinned = new Set(LOCAL_PINNED_PLAY_REJECT_RULES.map(norm));
  const rest = (Array.isArray(rules) ? rules : []).filter((r) => typeof r !== 'string' || !pinned.has(norm(r)));
  return [...LOCAL_PINNED_PLAY_REJECT_RULES, ...rest];
}
`.trim();

function exportSmartHa(extraArgs = []) {
  return execFileSync(process.execPath, [cliPath, 'export-override', '--client', 'flclash', '--data-dir', dataDir, ...extraArgs], {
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
  const header = `// Unified FlClash Override Script (${label})${withPlayReject ? ' + Play.GoogleAPIs Process Reject' : ''}\n` +
    '// Combines Mihomo Smart HA (3 HA scenarios + AI/Sub rules + legacy select hide) AND Base DNS/Sniffer/AdBlock/CN-Direct 11 Rule-Sets.\n';
  const entry = withPlayReject
    ? `${playRejectBlock}\n\nfunction main(config, profileName) {\n  const step1 = smartHaMain(config, profileName);\n  const step2 = applySmartHaBaseEnhancement(step1);\n  step2.rules = pinLocalPlayRejectRules(step2.rules);\n  return step2;\n}\n`
    : `function main(config, profileName) {\n  const step1 = smartHaMain(config, profileName);\n  return applySmartHaBaseEnhancement(step1);\n}\n`;
  return header + renamed.trimEnd() + '\n\n' + gcpLandingDecl + '\n' + baseEnhancementCore + '\n\n' + entry;
}

const smartHaOnly = exportSmartHa();
const smartHaStandalone = exportSmartHa(['--standalone']);

fs.writeFileSync(path.join(scriptsDir, 'smart-ha-only.flclash.js'), smartHaOnly, 'utf8');
fs.writeFileSync(
  path.join(scriptsDir, 'smart-ha-complete.flclash.js'),
  composeUnified(smartHaOnly, { withPlayReject: false, label: 'Desktop FlClash + Companion /sub/all' }),
  'utf8'
);
fs.writeFileSync(
  path.join(scriptsDir, 'smart-ha-complete-with-play-reject.flclash.js'),
  composeUnified(smartHaOnly, { withPlayReject: true, label: 'Desktop FlClash + Companion /sub/all' }),
  'utf8'
);
fs.writeFileSync(
  path.join(scriptsDir, 'smart-ha-complete.standalone.flclash.js'),
  composeUnified(smartHaStandalone, { withPlayReject: false, label: 'Standalone No-Daemon Mode (contains subscription URLs)' }),
  'utf8'
);

console.log('Rebuilt FlClash scripts in', scriptsDir);
