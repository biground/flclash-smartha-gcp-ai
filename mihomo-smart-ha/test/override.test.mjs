import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createDefaultConfig, DEFAULT_GROUP_NAMES, SCENARIO_IDS } from '../src/contracts.mjs';
import {
  extractDomainFromUrl, normalizeCustomDomainRule, filterCandidateNodes,
  compileMihomoOverride, generateOverrideScript,
} from '../src/override/index.mjs';

const SUB = DEFAULT_GROUP_NAMES[SCENARIO_IDS.SUB_UPDATE];
const AI = DEFAULT_GROUP_NAMES[SCENARIO_IDS.AI_AGY_CODEX];
const DAILY = DEFAULT_GROUP_NAMES[SCENARIO_IDS.DAILY_NON_HK];
const MAIN = DEFAULT_GROUP_NAMES.MAIN_ENTRY;
const auto = { [SUB]: '🔄 自动故障转移-订阅兜底', [AI]: '🤖 自动测速-AI兜底', [DAILY]: '⚡ 自动测速-优选兜底' };
const plain = (value) => JSON.parse(JSON.stringify(value));
const group = (config, name) => config['proxy-groups'].find((item) => item.name === name);
const forbidden = /PROCESS-(?:NAME|PATH)/i;

function sample() {
  return {
    proxies: [
      { name: '日本 Tokyo', type: 'ss', server: 'jp.example', port: 443 },
      { name: '香港 HK', type: 'ss', server: 'hk.example', port: 443 },
      { name: '🇭🇰 节点 2', type: 'ss', server: 'hk2.example', port: 443 },
      { name: '剩余流量 100 GB', type: 'ss', server: 'info.example', port: 443 },
    ],
    'proxy-groups': [{ name: '已有组', type: 'select', proxies: ['日本 Tokyo'] }],
    'rule-providers': { existing: { type: 'file', behavior: 'domain', path: './existing.yaml' } },
    rules: ['GEOIP,LAN,DIRECT', 'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve', 'DOMAIN-SUFFIX,old.example,已有组', 'MATCH,已有组'],
  };
}

function settings() {
  return createDefaultConfig({ scenarios: {
    [SCENARIO_IDS.SUB_UPDATE]: {
      subscriptionDomains: ['.manual.example'],
      subscriptions: [
        { url: 'https://user:secret@SUB.Example.com:8443/api?token=secret', enabled: true },
        { url: 'https://disabled.example/sub', enabled: false },
      ],
    },
    [SCENARIO_IDS.AI_AGY_CODEX]: {
      customDomains: ['cpa.company.internal', '.openai-proxy.dev', 'DOMAIN,relay.example', 'RULE-SET,existing', 'PROCESS-NAME,bad', 'PROCESS-PATH,/bin/bad'],
      ruleSets: [{ name: 'ai-custom', url: 'https://rules.example/ai.yaml', behavior: 'domain', format: 'yaml' }],
    },
  } });
}

test('subscription URL extraction accepts domain URLs but rejects invalid and IP hosts', () => {
  assert.equal(extractDomainFromUrl('https://user:pass@Sub.Example.com:8443/path?q=x'), 'sub.example.com');
  for (const input of ['', 'not a url', 'https://127.0.0.1/a', 'https://[::1]/', 'https://0x7f000001/', 'https://example.com:99999/', 'https://evil.example\\@real.example/']) {
    assert.equal(extractDomainFromUrl(input), null, input);
  }
});

test('custom domain rules accept only valid domain and rule-set forms', () => {
  assert.equal(normalizeCustomDomainRule('.OpenAI-Proxy.dev', AI), `DOMAIN-SUFFIX,openai-proxy.dev,${AI}`);
  assert.equal(normalizeCustomDomainRule('DOMAIN,relay.example', AI), `DOMAIN,relay.example,${AI}`);
  assert.equal(normalizeCustomDomainRule('DOMAIN-KEYWORD,CoDex', AI), `DOMAIN-KEYWORD,codex,${AI}`);
  assert.equal(normalizeCustomDomainRule('RULE-SET,existing', AI), `RULE-SET,existing,${AI}`);
  for (const value of ['PROCESS-NAME,app', 'PROCESS-PATH,/bin/app', 'DOMAIN,ok.example,DIRECT', 'DOMAIN,bad space', 'DOMAIN-SUFFIX,1.2.3.4', 'RULE-SET,../escape']) {
    assert.equal(normalizeCustomDomainRule(value, AI), null, value);
  }
});

test('filters pseudo-nodes and classifies HK while keeping names for proxy groups', () => {
  const result = filterCandidateNodes(sample().proxies, createDefaultConfig().filters);
  assert.deepEqual(result.allRealNodes, ['日本 Tokyo', '香港 HK', '🇭🇰 节点 2']);
  assert.deepEqual(result.nonHkNodes, ['日本 Tokyo']);
  assert.deepEqual(result.hkNodes, ['香港 HK', '🇭🇰 节点 2']);
  assert.deepEqual(result.ignoredPseudoNodes, ['剩余流量 100 GB']);
  assert.equal(result.degradedToAllReal, false);
});

test('all-HK fallback is explicit and can be disabled', () => {
  const proxies = [{ name: 'HK 01' }, { name: '套餐到期' }];
  const enabled = filterCandidateNodes(proxies, createDefaultConfig().filters);
  assert.deepEqual(enabled.nonHkNodes, ['HK 01']);
  assert.equal(enabled.degradedToAllReal, true);
  const disabled = filterCandidateNodes(proxies, { ...createDefaultConfig().filters, allowHkFallbackWhenAllNonHkDead: false });
  assert.deepEqual(disabled.nonHkNodes, []);
  assert.equal(disabled.degradedToAllReal, false);
});

test('dedicated selectors expose controlled HK recovery members while automatic pools stay non-HK', () => {
  const { config } = compileMihomoOverride(sample(), settings());
  for (const name of [AI, DAILY]) {
    assert.ok(group(config, name).proxies.includes('香港 HK'), `${name} must permit HA emergency selection`);
    assert.ok(!group(config, auto[name]).proxies.includes('香港 HK'));
    assert.ok(!group(config, name).proxies.includes('剩余流量 100 GB'));
  }
  const strict = settings();
  strict.filters.allowHkFallbackWhenAllNonHkDead = false;
  assert.ok(!group(compileMihomoOverride(sample(), strict).config, DAILY).proxies.includes('香港 HK'));
});

test('default filters catch compact HK markers and generic traffic or expiration notices', () => {
  const result = filterCandidateNodes([
    { name: 'HK01' }, { name: 'hk05' }, { name: '流量: 99GB' },
    { name: '会员到期 2027' }, { name: '东京' },
  ], createDefaultConfig().filters);
  assert.deepEqual(result.hkNodes, ['HK01', 'hk05']);
  assert.deepEqual(result.ignoredPseudoNodes, ['流量: 99GB', '会员到期 2027']);
  assert.deepEqual(result.nonHkNodes, ['东京']);
});

test('compiler preserves input while creating controllable groups with automatic kernel fallback', () => {
  const input = sample();
  const before = structuredClone(input);
  const { config, summary } = compileMihomoOverride(input, settings());
  assert.deepEqual(input, before);
  assert.deepEqual(config.proxies, before.proxies);
  assert.deepEqual(group(config, '已有组'), { ...before['proxy-groups'][0], proxies: [DAILY, AI], hidden: true });
  for (const name of [SUB, AI, DAILY]) {
    assert.equal(group(config, name).type, 'select');
    assert.equal(group(config, name).proxies[0], auto[name]);
    assert.notEqual(group(config, auto[name]).proxies.length, 0);
  }
  assert.equal(group(config, auto[SUB]).type, 'fallback');
  assert.equal(group(config, auto[AI]).type, 'url-test');
  assert.equal(group(config, auto[DAILY]).type, 'url-test');
  assert.deepEqual(group(config, DAILY).proxies.slice(1), ['日本 Tokyo', '香港 HK', '🇭🇰 节点 2']);
  assert.deepEqual(group(config, auto[DAILY]).proxies, ['日本 Tokyo']);
  assert.deepEqual(group(config, SUB).proxies.slice(1), ['日本 Tokyo', '香港 HK', '🇭🇰 节点 2']);
  assert.equal(group(config, MAIN).proxies[0], DAILY);
  assert.ok(summary.warnings.length >= 2);
});

test('compiler prioritizes local direct then subscription and AI rules and replaces final match', () => {
  const input = sample();
  input.rules.splice(2, 0, 'PROCESS-NAME,unwanted,DIRECT');
  const { config } = compileMihomoOverride(input, settings());
  assert.deepEqual(config.rules.slice(0, 2), input.rules.slice(0, 2));
  assert.ok(config.rules.includes(`DOMAIN,sub.example.com,${SUB}`));
  assert.ok(config.rules.includes(`DOMAIN-SUFFIX,manual.example,${SUB}`));
  assert.ok(!config.rules.some((rule) => rule.includes('disabled.example')));
  assert.ok(config.rules.includes(`DOMAIN-SUFFIX,gemini.google.com,${AI}`));
  assert.ok(config.rules.includes(`DOMAIN-SUFFIX,gemini.google,${AI}`));
  assert.ok(config.rules.includes(`DOMAIN-SUFFIX,notebooklm.google.com,${AI}`));
  assert.ok(config.rules.includes(`DOMAIN-SUFFIX,jetski-webchannel.googleapis.com,${AI}`));
  assert.ok(config.rules.includes(`DOMAIN-SUFFIX,jules.google.com,${AI}`));
  assert.ok(config.rules.includes(`DOMAIN-SUFFIX,labs.google,${AI}`));
  assert.ok(config.rules.includes(`DOMAIN,firebaseappcheck.googleapis.com,${AI}`));
  assert.ok(config.rules.includes(`DOMAIN-SUFFIX,aicode.googleapis.com,${AI}`));
  assert.ok(config.rules.includes(`DOMAIN-SUFFIX,daily-cloudcode-pa.googleapis.com,${AI}`));
  assert.ok(config.rules.includes(`DOMAIN-SUFFIX,openai.com,${AI}`));
  assert.ok(config.rules.includes(`DOMAIN-SUFFIX,cpa.company.internal,${AI}`));
  assert.ok(config.rules.includes(`DOMAIN-SUFFIX,openai-proxy.dev,${AI}`));
  assert.ok(config.rules.includes(`RULE-SET,existing,${AI}`));
  assert.ok(config.rules.includes(`RULE-SET,ai-custom,${AI}`));
  assert.ok(config.rules.indexOf(`DOMAIN,sub.example.com,${SUB}`) < config.rules.indexOf(`DOMAIN-SUFFIX,openai.com,${AI}`));
  assert.equal(config.rules.at(-1), `MATCH,${MAIN}`);
  assert.equal(config.rules.filter((rule) => /^MATCH,/i.test(rule)).length, 1);
  assert.ok(config.rules.includes(`DOMAIN-SUFFIX,old.example,${DAILY}`));
  assert.ok(config.rules.every((rule) => !forbidden.test(rule)));
  assert.equal(config['rule-providers']['ai-custom'].url, 'https://rules.example/ai.yaml');
  assert.equal(config['rule-providers'].existing.path, './existing.yaml');
});

test('provider binding respects explicit proxy and uses static candidates without cycles', () => {
  const input = sample();
  input['proxy-providers'] = {
    remote: { type: 'http', url: 'https://sub.example/p' },
    manual: { type: 'http', url: 'https://sub.example/m', proxy: 'DIRECT' },
    local: { type: 'file', path: './nodes.yaml' },
  };
  const { config } = compileMihomoOverride(input, settings());
  assert.equal(config['proxy-providers'].remote.proxy, SUB);
  assert.equal(config['proxy-providers'].manual.proxy, 'DIRECT');
  assert.equal(config['proxy-providers'].local.proxy, undefined);
  assert.equal(group(config, SUB).use, undefined);
  assert.equal(group(config, auto[SUB]).use, undefined);
  assert.equal(input['proxy-providers'].remote.proxy, undefined);
});

test('provider-only configurations avoid self-reference and filter provider candidates', () => {
  const input = { 'proxy-providers': { remote: { type: 'http', url: 'https://sub.example/p' } }, rules: ['MATCH,DIRECT'] };
  const { config, summary } = compileMihomoOverride(input, settings());
  assert.equal(config['proxy-providers'].remote.proxy, undefined);
  assert.deepEqual(group(config, SUB).use, ['remote']);
  assert.deepEqual(group(config, auto[SUB]).use, ['remote']);
  assert.match(group(config, auto[DAILY])['exclude-filter'], /港/);
  assert.ok(group(config, auto[DAILY]).proxies.length > 0);
  assert.ok(summary.warnings.some((warning) => /provider|循环|依赖/i.test(warning)));
  assert.deepEqual(compileMihomoOverride(config, settings()).config, config);
});

test('provider-only configurations define non-HK-first and all-real kernel fallback groups', () => {
  const input = { 'proxy-providers': { p: { type: 'http', url: 'https://sub.example/p' } }, rules: [] };
  const { config } = compileMihomoOverride(input, settings());
  for (const name of [AI, DAILY]) {
    const fallback = group(config, group(config, name).proxies[0]);
    assert.equal(fallback.type, 'fallback');
    assert.equal(fallback.proxies[0], auto[name]);
    const nonHk = group(config, fallback.proxies[0]);
    const allReal = group(config, fallback.proxies[1]);
    assert.equal(nonHk.type, 'url-test');
    assert.equal(allReal.type, 'url-test');
    assert.equal(nonHk['empty-fallback'], 'REJECT');
    assert.equal(allReal['empty-fallback'], 'REJECT');
    assert.deepEqual(nonHk.use, ['p']);
    assert.deepEqual(allReal.use, ['p']);
    assert.match(nonHk['exclude-filter'], /HK/);
    assert.doesNotMatch(allReal['exclude-filter'], /HK/);
    assert.match(allReal['exclude-filter'], /流量/);
  }
  const strictSettings = settings();
  strictSettings.filters.allowHkFallbackWhenAllNonHkDead = false;
  const strict = compileMihomoOverride(input, strictSettings).config;
  assert.equal(group(strict, DAILY).proxies[0], auto[DAILY]);
});

test('compiler degrades all-HK candidates and keeps groups loadable when fallback is disabled', () => {
  const input = { proxies: [{ name: 'HK 01' }], rules: [] };
  const enabled = compileMihomoOverride(input, settings());
  assert.deepEqual(group(enabled.config, DAILY).proxies.slice(1), ['HK 01']);
  assert.equal(enabled.summary.degradedToAllReal, true);
  const disabledSettings = settings();
  disabledSettings.filters.allowHkFallbackWhenAllNonHkDead = false;
  const disabled = compileMihomoOverride(input, disabledSettings);
  assert.ok(!group(disabled.config, DAILY).proxies.includes('HK 01'));
  assert.ok(group(disabled.config, auto[DAILY]).proxies.length > 0);
  assert.equal(group(disabled.config, auto[DAILY]).proxies[0], 'REJECT');
});

test('compilation is idempotent and does not duplicate rule or strategy group names', () => {
  const once = compileMihomoOverride(sample(), settings()).config;
  const twice = compileMihomoOverride(once, settings()).config;
  assert.deepEqual(twice, once);
  assert.equal(new Set(twice.rules).size, twice.rules.length);
  const names = twice['proxy-groups'].map((item) => item.name);
  assert.equal(new Set(names).size, names.length);
});

test('honors custom group names, disabled presets and provider binding settings', () => {
  const app = createDefaultConfig({ scenarios: {
    [SCENARIO_IDS.SUB_UPDATE]: { groupName: '自定义订阅', bindProxyProviders: false },
    [SCENARIO_IDS.AI_AGY_CODEX]: { groupName: '自定义 AI', enableBuiltInAgyDomains: false, enableBuiltInCodexDomains: false },
    [SCENARIO_IDS.DAILY_NON_HK]: { groupName: '自定义日常' },
  } });
  const input = sample();
  input['proxy-providers'] = { p: { type: 'http', url: 'https://a.example' } };
  const { config } = compileMihomoOverride(input, app);
  assert.equal(config['proxy-providers'].p.proxy, undefined);
  assert.equal(group(config, '自定义日常').type, 'select');
  assert.equal(group(config, MAIN).proxies[0], '自定义日常');
  assert.ok(!config.rules.some((rule) => rule.includes('openai.com') || rule.includes('gemini.google.com')));
});

test('does not include providers whose existing proxy transitively depends on the subscription group', () => {
  const input = {
    'proxy-providers': {
      directCycle: { type: 'http', url: 'https://a.example', proxy: SUB },
      indirectCycle: { type: 'http', url: 'https://b.example', proxy: 'existing-group' },
      aiCycle: { type: 'http', url: 'https://d.example', proxy: AI },
      safe: { type: 'http', url: 'https://c.example', proxy: 'DIRECT' },
    },
    'proxy-groups': [{ name: 'existing-group', type: 'select', proxies: [SUB] }],
    rules: [],
  };
  const { config, summary } = compileMihomoOverride(input, settings());
  assert.deepEqual(group(config, SUB).use, ['safe']);
  assert.equal(config['proxy-providers'].directCycle.proxy, SUB);
  assert.equal(config['proxy-providers'].indirectCycle.proxy, 'existing-group');
  assert.ok(summary.warnings.some((warning) => /directCycle/.test(warning)));
  assert.ok(summary.warnings.some((warning) => /indirectCycle/.test(warning)));
  assert.ok(summary.warnings.some((warning) => /aiCycle/.test(warning)));
});

test('excludes static nodes whose dialer proxy would create a generated-group cycle', () => {
  const input = {
    proxies: [{ name: 'JP cycle', 'dialer-proxy': SUB }, { name: 'US safe' }],
    'proxy-providers': { remote: { type: 'http', url: 'https://sub.example' } },
  };
  const { config, summary } = compileMihomoOverride(input, settings());
  assert.deepEqual(group(config, SUB).proxies.slice(1), ['US safe']);
  assert.deepEqual(group(config, auto[DAILY]).proxies, ['US safe']);
  assert.ok(summary.warnings.some((warning) => /cycle|circular/i.test(warning)));
  assert.deepEqual(config.proxies, input.proxies);
});

test('does not bind a provider that is already used by a candidate dialer chain', () => {
  const input = {
    proxies: [{ name: 'JP via existing', 'dialer-proxy': 'upstream' }],
    'proxy-groups': [{ name: 'upstream', type: 'select', use: ['remote'] }],
    'proxy-providers': { remote: { type: 'http', url: 'https://sub.example' } },
  };
  const { config, summary } = compileMihomoOverride(input, settings());
  assert.equal(config['proxy-providers'].remote.proxy, undefined);
  assert.ok(summary.warnings.some((warning) => /remote/.test(warning) && /circular|cycle/i.test(warning)));
});

test('rejects name collisions between generated groups and proxy providers', () => {
  const input = { 'proxy-providers': { [SUB]: { type: 'http', url: 'https://a.example' } } };
  assert.throws(() => compileMihomoOverride(input, settings()), /provider.*name|name.*provider/i);
});

test('keeps generated references resolvable and fails closed when there are no eligible nodes', () => {
  const { config, summary } = compileMihomoOverride({ proxies: [{ name: '套餐到期' }] }, settings());
  const available = new Set(['DIRECT', 'REJECT', ...config.proxies.map((proxy) => proxy.name), ...config['proxy-groups'].map((item) => item.name)]);
  for (const item of config['proxy-groups']) {
    for (const ref of item.proxies || []) assert.ok(available.has(ref), `${item.name}: ${ref}`);
  }
  assert.deepEqual(group(config, auto[SUB]).proxies, ['REJECT']);
  assert.deepEqual(group(config, auto[AI]).proxies, ['REJECT']);
  assert.deepEqual(group(config, auto[DAILY]).proxies, ['REJECT']);
  assert.ok(summary.warnings.some((warning) => /REJECT/.test(warning)));
});

test('ignores unavailable custom rule providers and invalid remote rule-set declarations', () => {
  const app = createDefaultConfig({ scenarios: { [SCENARIO_IDS.AI_AGY_CODEX]: {
    customDomains: ['RULE-SET,missing'],
    ruleSets: [{ name: '../escape', url: 'https://rules.example/a' }, { name: 'broken', url: 'file:///local' }],
  } } });
  const { config, summary } = compileMihomoOverride(sample(), app);
  assert.ok(!config.rules.some((rule) => /RULE-SET,(missing|broken)/.test(rule)));
  assert.ok(summary.warnings.length >= 3);
});

test('generated script omits unrelated sensitive fields and matches the direct compiler', () => {
  const app = settings();
  app.mihomo.secret = 'controller-secret-unique';
  app.scenarios[SCENARIO_IDS.SUB_UPDATE].extraSecret = 'subscription-extra-secret';
  app.scenarios[SCENARIO_IDS.AI_AGY_CODEX].ruleSets[0].password = 'ruleset-extra-secret';
  const { script, summary } = generateOverrideScript(app);
  for (const secret of ['controller-secret-unique', 'subscription-extra-secret', 'ruleset-extra-secret']) assert.ok(!script.includes(secret));
  assert.equal(summary.candidates, null);
  const context = vm.createContext({});
  vm.runInContext(script, context, { timeout: 1000 });
  assert.deepEqual(plain(context.main(sample())), plain(compileMihomoOverride(sample(), app).config));
});

test('standalone generated scripts execute in vm for each supported client and contain no process rules', () => {
  for (const clientType of ['universal', 'verge', 'flclash']) {
    const { script, summary } = generateOverrideScript(settings(), clientType);
    assert.equal(typeof script, 'string');
    assert.ok(script.length > 0);
    assert.doesNotMatch(script, /\bimport\s/);
    assert.doesNotMatch(script, forbidden);
    assert.doesNotMatch(script, /token=secret|user:secret/);
    assert.ok(summary);
    const context = vm.createContext({});
    vm.runInContext(script, context, { timeout: 1000 });
    const first = plain(context.main(sample(), 'mock'));
    const second = plain(context.main(first, 'mock'));
    assert.deepEqual(second, first);
    assert.ok(first.rules.includes(`DOMAIN-SUFFIX,cpa.company.internal,${AI}`));
    assert.ok(first.rules.includes(`DOMAIN,sub.example.com,${SUB}`));
    assert.deepEqual(group(first, DAILY).proxies.slice(1), ['日本 Tokyo', '香港 HK', '🇭🇰 节点 2']);
    assert.deepEqual(group(first, auto[DAILY]).proxies, ['日本 Tokyo']);
    assert.ok(first.rules.every((rule) => !forbidden.test(rule)));
    const hkOnly = plain(context.main({ proxies: [{ name: 'HK 01' }], rules: [] }));
    assert.deepEqual(group(hkOnly, DAILY).proxies.slice(1), ['HK 01']);
    const providerOnly = plain(context.main({ 'proxy-providers': { p: { type: 'http', url: 'https://a.example' } }, rules: [] }));
    assert.equal(providerOnly['proxy-providers'].p.proxy, undefined);
    assert.deepEqual(group(providerOnly, SUB).use, ['p']);
    assert.equal(group(providerOnly, group(providerOnly, DAILY).proxies[0]).type, 'fallback');
    assert.deepEqual(plain(context.main(providerOnly)), providerOnly);
  }
});
