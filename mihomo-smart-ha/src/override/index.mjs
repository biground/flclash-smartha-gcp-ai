import {
  SCENARIO_IDS, DEFAULT_GROUP_NAMES, DEFAULT_REGEX_PATTERNS,
  DEFAULT_AI_DOMAIN_PRESETS, createDefaultConfig,
  INTERNAL_GROUP_NAMES, RESERVED_GROUP_NAMES, validateConfigContract,
} from '../contracts.mjs';

// This factory is also serialized into the client script. Keep it independent of
// Node APIs, module scope, and client-provided globals such as URL.
function createEngine(defaults, ids, names, patterns, presets, internalNames, reservedNames, validateContract) {
  const autoNames = internalNames.auto;
  const providerFallbackNames = internalNames.fallback;
  const providerAllNames = internalNames.all;
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const unique = (array) => [...new Set(array)];

  function hasProcessRule(rule) {
    const comma = rule.indexOf(',');
    const type = (comma < 0 ? rule : rule.slice(0, comma)).trim().toUpperCase();
    if (type.startsWith('PROCESS-') || type === 'UID') return true;
    if (!['AND', 'OR', 'NOT', 'SUB-RULE'].includes(type)) return false;
    // Like logic.go, balance parentheses and inspect only immediate child
    // rules. Parentheses/text inside a DOMAIN(-REGEX) payload are not types.
    const payload = rule.slice(comma + 1).trim();
    if (comma < 0 || payload[0] !== '(') throw new Error('malformed logic rule');
    const children = [];
    let depth = 0, start = 0, close = -1;
    for (let i = 0; i < payload.length; i++) {
      const char = payload[i];
      if (char === '(') {
        if (depth === 1) start = i + 1;
        depth++;
      } else if (char === ')') {
        if (--depth < 0) throw new Error('malformed logic rule');
        if (depth === 1) children.push(payload.slice(start, i));
        if (depth === 0) { close = i; break; }
      } else if (depth === 1 && type !== 'SUB-RULE' && !/[\s,]/.test(char)) {
        throw new Error('malformed logic rule');
      }
    }
    if (close < 0 || (payload.slice(close + 1).trim() && !payload.slice(close + 1).trim().startsWith(','))) throw new Error('malformed logic rule');
    if (type === 'SUB-RULE') children.splice(0, children.length, payload.slice(1, close));
    if (!children.length) throw new Error('malformed logic rule');
    return children.some(hasProcessRule);
  }

  function clone(value) {
    if (Array.isArray(value)) return value.map(clone);
    if (!isObject(value)) return value;
    const result = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(result, key, { value: clone(value[key]), enumerable: true, writable: true, configurable: true });
    }
    return result;
  }

  function merge(base, overrides) {
    const result = clone(base);
    if (!isObject(overrides)) return result;
    for (const key of Object.keys(overrides)) {
      const value = overrides[key];
      if (value === undefined) continue;
      const merged = isObject(value) && isObject(result[key]) && own(result, key)
        ? merge(result[key], value) : clone(value);
      Object.defineProperty(result, key, { value: merged, enumerable: true, writable: true, configurable: true });
    }
    return result;
  }

  function domain(value) {
    if (typeof value !== 'string') return null;
    const text = value.trim().replace(/^\.+|\.+$/g, '').toLowerCase();
    if (!text || text.length > 253) return null;
    const labels = text.split('.');
    if (!/^[a-z]/.test(labels[labels.length - 1])) return null;
    if (labels.length === 1 && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(text)) return null;
    if (!labels.every((label) => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) return null;
    return text;
  }

  function extractDomainFromUrl(urlStr) {
    if (typeof urlStr !== 'string' || /[\s\\\u0000-\u001f\u007f]/.test(urlStr) || /%(?![0-9a-f]{2})/i.test(urlStr)) return null;
    const match = /^https?:\/\/([^/?#]+)(?:[/?#]|$)/i.exec(urlStr);
    if (!match) return null;
    let authority = match[1];
    if ((authority.match(/@/g) || []).length > 1) return null;
    if (authority.includes('@')) authority = authority.slice(authority.indexOf('@') + 1);
    if (authority.startsWith('[')) return null;
    const parts = authority.split(':');
    if (parts.length > 2 || (parts.length === 2 && (!/^\d+$/.test(parts[1]) || Number(parts[1]) > 65535))) return null;
    return domain(parts[0]);
  }

  function normalizeCustomDomainRule(entry, targetGroup) {
    if (typeof entry !== 'string' || typeof targetGroup !== 'string' || !targetGroup || /[,\r\n]/.test(targetGroup)) return null;
    const parts = entry.trim().split(',').map((part) => part.trim());
    if (parts.length > 2 || !parts[0]) return null;
    const type = parts.length === 1 ? 'DOMAIN-SUFFIX' : parts[0].toUpperCase();
    let value = parts.length === 1 ? parts[0] : parts[1];
    if (type === 'DOMAIN' || type === 'DOMAIN-SUFFIX') value = domain(value);
    else if (type === 'DOMAIN-KEYWORD') value = /^[a-z0-9-]+$/i.test(value || '') ? value.toLowerCase() : null;
    else if (type === 'RULE-SET') value = /^[a-z0-9_-]+$/i.test(value || '') ? value : null;
    else return null;
    return value ? `${type},${value},${targetGroup}` : null;
  }

  function regex(pattern, fallback) {
    try { return new RegExp(pattern, 'i'); } catch { return new RegExp(fallback, 'i'); }
  }

  function effectivePattern(pattern, fallback, extra) {
    return extra && pattern === fallback ? `(${fallback}|${extra})` : pattern;
  }

  function filterCandidateNodes(proxies, filtersConfig = {}) {
    const filters = merge(defaults.filters, filtersConfig);
    const hk = regex(filters.hkRegex, patterns.HK_NODE);
    const info = regex(effectivePattern(filters.infoNodeRegex, patterns.INFO_PSEUDO_NODE, '到期|流量'), `(${patterns.INFO_PSEUDO_NODE}|到期|流量)`);
    const allRealNodes = [];
    const hkNodes = [];
    let nonHkNodes = [];
    const ignoredPseudoNodes = [];
    for (const proxy of Array.isArray(proxies) ? proxies : []) {
      const name = typeof proxy === 'string' ? proxy : proxy && proxy.name;
      if (typeof name !== 'string' || !name || allRealNodes.includes(name) || ignoredPseudoNodes.includes(name)) continue;
      if (info.test(name)) { ignoredPseudoNodes.push(name); continue; }
      allRealNodes.push(name);
      (hk.test(name) ? hkNodes : nonHkNodes).push(name);
    }
    const degradedToAllReal = nonHkNodes.length === 0 && allRealNodes.length > 0 && filters.allowHkFallbackWhenAllNonHkDead !== false;
    if (degradedToAllReal) nonHkNodes = allRealNodes.slice();
    return { allRealNodes, nonHkNodes, hkNodes, ignoredPseudoNodes, degradedToAllReal };
  }

  function privateDirect(rule) {
    if (typeof rule !== 'string') return false;
    const parts = rule.split(',').map((part) => part.trim());
    if (parts[2] !== 'DIRECT') return false;
    if (parts[0].toUpperCase() === 'GEOIP') return parts[1].toUpperCase() === 'LAN';
    if (parts[0].toUpperCase() !== 'IP-CIDR') return false;
    const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d|[12]\d|3[0-2])$/.exec(parts[1]);
    if (!match) return false;
    const octets = match.slice(1, 5).map(Number);
    if (octets.some((value) => value > 255)) return false;
    const mask = Number(match[5]);
    const address = (((octets[0] * 256 + octets[1]) * 256 + octets[2]) * 256 + octets[3]) >>> 0;
    const ranges = [
      [0x0a000000, 8], [0xac100000, 12], [0xc0a80000, 16], [0x7f000000, 8],
      [0xa9fe0000, 16], [0x64400000, 10],
    ];
    return ranges.some(([start, bits]) => mask >= bits && (address >>> (32 - bits)) === (start >>> (32 - bits)));
  }

  function compileMihomoOverride(rawConfig, appConfig, options = {}) {
    if (!isObject(rawConfig)) throw new TypeError('Mihomo config must be an object');
    const config = clone(rawConfig);
    const app = merge(defaults, appConfig);
    validateContract(app, reservedNames);
    const warnings = [];
    const sub = app.scenarios[ids.SUB_UPDATE];
    const ai = app.scenarios[ids.AI_AGY_CODEX];
    const daily = app.scenarios[ids.DAILY_NON_HK];
    const groupNames = {
      [ids.SUB_UPDATE]: sub.groupName,
      [ids.AI_AGY_CODEX]: ai.groupName,
      [ids.DAILY_NON_HK]: daily.groupName,
      MAIN_ENTRY: names.MAIN_ENTRY,
    };
    const ownedNames = unique([...Object.values(groupNames), ...reservedNames]);

    for (const key of ['hkRegex', 'infoNodeRegex']) {
      try { new RegExp(app.filters[key], 'i'); } catch {
        warnings.push(`Invalid ${key}; using the default pattern`);
        app.filters[key] = key === 'hkRegex' ? patterns.HK_NODE : patterns.INFO_PSEUDO_NODE;
      }
    }
    const providers = isObject(config['proxy-providers']) ? config['proxy-providers'] : {};
    if (options.standalone === true) {
      const seen = new Set();
      for (const subscription of sub.subscriptions) {
        if (subscription?.enabled === false) continue;
        if (!subscription || !/^[A-Za-z0-9_-]{1,128}$/.test(subscription.id) || seen.has(subscription.id) ||
            typeof subscription.name !== 'string' || !subscription.name.trim() ||
            typeof subscription.url !== 'string' || !/^https?:\/\/[^\s\\]+$/i.test(subscription.url)) {
          throw new TypeError('独立多机场模式需要有效且唯一的订阅 ID、名称和 HTTP(S) 地址');
        }
        seen.add(subscription.id);
        // Mihomo v1.19.34 adapter/provider/parser.go / override.go.
        Object.defineProperty(providers, `smartha_sub_${subscription.id}`, { enumerable: true, writable: true, configurable: true, value: {
          type: 'http', url: subscription.url, path: `./proxy_providers/smartha_${subscription.id}.yaml`, interval: 3600,
          header: { 'User-Agent': ['clash.meta/v1.19.34'] },
          'health-check': { enable: true, url: sub.probeUrl, interval: 300, 'expected-status': sub.expectedStatus },
          override: { 'additional-prefix': `[${subscription.name}] ` },
        } });
      }
      config['proxy-providers'] = providers;
    }
    if (ownedNames.some((name) => own(providers, name))) {
      throw new TypeError('A generated strategy group name conflicts with a proxy provider name');
    }
    const existingGroups = Array.isArray(config['proxy-groups']) ? config['proxy-groups'] : [];
    const existingByName = new Map(existingGroups.filter((item) => item && typeof item.name === 'string').map((item) => [item.name, item]));
    const rawNodes = Array.isArray(config.proxies) ? config.proxies : [];
    const nodesByName = new Map(rawNodes.filter((item) => item && typeof item.name === 'string').map((item) => [item.name, item]));
    const subName = groupNames[ids.SUB_UPDATE];
    // All generated groups may include these nodes, so any dependency on an
    // owned group would form a cycle, including indirect dialer dependencies.
    function providerReachesOwned(provider, seen) {
      return Boolean(provider && (reachesOwnedGroup(provider.proxy, seen) || reachesOwnedGroup(provider['dialer-proxy'], seen) ||
        (Array.isArray(provider.payload) && provider.payload.some((node) => reachesOwnedGroup(node && node['dialer-proxy'], seen)))));
    }
    function reachesOwnedGroup(name, seen = new Set()) {
      if (ownedNames.includes(name)) return true;
      if (!name || seen.has(name)) return false;
      seen.add(name);
      const existing = existingByName.get(name);
      const node = nodesByName.get(name);
      return Boolean((node && reachesOwnedGroup(node['dialer-proxy'], seen)) || (existing && (
        (Array.isArray(existing.proxies) && existing.proxies.some((item) => reachesOwnedGroup(item, seen))) ||
        (Array.isArray(existing.use) && existing.use.some((key) => providerReachesOwned(providers[key], seen)))
      )));
    }
    let excludedNode = false;
    const safeStaticNodes = rawNodes.filter((node) => {
      const name = typeof node === 'string' ? node : node && node.name;
      const unsafe = ownedNames.includes(name) || ['DIRECT', 'REJECT'].includes(name) ||
        (node && typeof node === 'object' && reachesOwnedGroup(node['dialer-proxy']));
      if (unsafe) excludedNode = true;
      return !unsafe;
    });
    if (excludedNode) warnings.push('Excluded static nodes with reserved names or circular dialer dependencies');
    const candidates = filterCandidateNodes(safeStaticNodes, app.filters);
    if (candidates.degradedToAllReal) warnings.push('No non-HK static nodes; using all real nodes as configured');

    const pooledProviders = new Set(existingGroups.flatMap(group => Array.isArray(group?.use) ? group.use : []));
    const providerNames = Object.keys(providers).filter((key) => {
      if (candidates.allRealNodes.length && options.standalone !== true && !pooledProviders.has(key)) return false;
      const safe = !providerReachesOwned(providers[key], new Set());
      if (!safe) warnings.push(`Skipped provider ${key}: its existing proxy depends on a generated scenario group`);
      return safe;
    });
    if (providerNames.length && app.filters.allowHkFallbackWhenAllNonHkDead !== false) {
      warnings.push('Provider node names are unavailable at compile time; non-HK fallback is evaluated by the kernel at runtime');
    }

    function reachesProvider(name, target, seen = new Set()) {
      if (!name || seen.has(name)) return false;
      seen.add(name);
      const node = nodesByName.get(name);
      const existing = existingByName.get(name);
      return Boolean((node && reachesProvider(node['dialer-proxy'], target, seen)) || (existing && (
        (Array.isArray(existing.proxies) && existing.proxies.some((item) => reachesProvider(item, target, seen))) ||
        (Array.isArray(existing.use) && existing.use.some((key) => key === target ||
          (providers[key] && (reachesProvider(providers[key].proxy, target, seen) || reachesProvider(providers[key]['dialer-proxy'], target, seen) ||
            (Array.isArray(providers[key].payload) && providers[key].payload.some(node => reachesProvider(node && node['dialer-proxy'], target, seen)))))))
      )));
    }
    if (sub.bindProxyProviders !== false) {
      for (const [key, provider] of Object.entries(providers)) {
        if (!isObject(provider) || own(provider, 'proxy')) continue;
        const remote = provider.type === 'http' || (!provider.type && typeof provider.url === 'string' && /^https?:\/\//i.test(provider.url));
        if (!remote) continue;
        if (providerNames.includes(key) || candidates.allRealNodes.some((name) => reachesProvider(name, key))) {
          warnings.push(`Skipped provider ${key} proxy binding to avoid a circular dependency`);
        } else {
          provider.proxy = subName;
        }
      }
    }

    // A generated group can reach original groups through candidate nodes or pooled
    // providers. Only mount selectors that are not reachable in that direction.
    const generatedDependencies = new Set(), visitedProviders = new Set();
    function visitProvider(key) {
      if (visitedProviders.has(key)) return;
      visitedProviders.add(key);
      const provider = providers[key];
      if (!provider) return;
      visitDependency(provider.proxy);
      visitDependency(provider['dialer-proxy']);
      if (Array.isArray(provider.payload)) for (const node of provider.payload) visitDependency(node && node['dialer-proxy']);
    }
    function visitDependency(name) {
      if (!name || ownedNames.includes(name) || generatedDependencies.has(name)) return;
      generatedDependencies.add(name);
      const node = nodesByName.get(name), group = existingByName.get(name);
      if (node) visitDependency(node['dialer-proxy']);
      if (group) {
        if (Array.isArray(group.proxies)) for (const item of group.proxies) visitDependency(item);
        if (Array.isArray(group.use)) for (const key of group.use) visitProvider(key);
      }
    }
    for (const name of candidates.allRealNodes) visitDependency(name);
    for (const key of providerNames) visitProvider(key);
    const legacySelectors = new Set();
    const originalGroups = existingGroups.filter((item) => !item || !ownedNames.includes(item.name)).map((item) => {
      if (!item || item.type !== 'select' || generatedDependencies.has(item.name)) return item;
      legacySelectors.add(item.name);
      const next = { ...item, proxies: [groupNames[ids.DAILY_NON_HK], groupNames[ids.AI_AGY_CODEX]], hidden: true };
      delete next.use;
      return next;
    });
    const scenarioGroups = [];
    const scenarios = [
      [ids.SUB_UPDATE, sub, candidates.allRealNodes, 'fallback'],
      [ids.AI_AGY_CODEX, ai, ai.preferNonHk === false ? candidates.allRealNodes : candidates.nonHkNodes, 'url-test'],
      [ids.DAILY_NON_HK, daily, daily.preferNonHk === false ? candidates.allRealNodes : candidates.nonHkNodes, 'url-test'],
    ];
    for (const [id, scenario, selectedNodes, type] of scenarios) {
      const name = groupNames[id];
      const autoName = autoNames[id];
      const use = providerNames.slice();
      const filtered = id !== ids.SUB_UPDATE && scenario.preferNonHk !== false;
      const patternsToExclude = [effectivePattern(app.filters.infoNodeRegex, patterns.INFO_PSEUDO_NODE, '到期|流量')];
      if (filtered) patternsToExclude.push(app.filters.hkRegex);
      const extra = use.length ? { use, 'exclude-filter': `(?i)(${patternsToExclude.join('|')})` } : {};
      const safeNodes = selectedNodes.length ? selectedNodes : ['REJECT'];
      if (!selectedNodes.length && !use.length) warnings.push(`No eligible nodes for ${name}; using REJECT`);
      const automatic = { name: autoName, type, proxies: safeNodes, url: scenario.probeUrl, 'expected-status': scenario.expectedStatus, interval: 300, 'empty-fallback': 'REJECT', ...extra };
      if (type === 'url-test' && Number.isFinite(scenario.toleranceMs)) automatic.tolerance = scenario.toleranceMs;
      const dynamicFallback = use.length && filtered && app.filters.allowHkFallbackWhenAllNonHkDead !== false;
      // The daemon can only select direct members. Keep emergency HK exits reachable
      // while the initial automatic group and the daemon's policy still prefer non-HK.
      const selectable = filtered && app.filters.allowHkFallbackWhenAllNonHkDead !== false ? candidates.allRealNodes : selectedNodes;
      const selectExtra = use.length ? { use, 'exclude-filter': `(?i)(${(filtered && app.filters.allowHkFallbackWhenAllNonHkDead === false ? patternsToExclude : patternsToExclude.slice(0, 1)).join('|')})` } : {};
      const select = { name, type: 'select', proxies: [dynamicFallback ? providerFallbackNames[id] : autoName, ...selectable], 'empty-fallback': 'REJECT', ...selectExtra };
      scenarioGroups.push(select, automatic);
      if (dynamicFallback) {
        const allReal = {
          ...automatic, name: providerAllNames[id],
          proxies: candidates.allRealNodes.length ? candidates.allRealNodes : ['REJECT'],
          'exclude-filter': `(?i)(${effectivePattern(app.filters.infoNodeRegex, patterns.INFO_PSEUDO_NODE, '到期|流量')})`,
        };
        const fallback = {
          name: providerFallbackNames[id], type: 'fallback', proxies: [autoName, providerAllNames[id]],
          url: scenario.probeUrl, 'expected-status': scenario.expectedStatus, interval: 300, 'empty-fallback': 'REJECT',
        };
        scenarioGroups.push(allReal, fallback);
      }
    }
    scenarioGroups.push({ name: names.MAIN_ENTRY, type: 'select', proxies: [groupNames[ids.DAILY_NON_HK], groupNames[ids.AI_AGY_CODEX], subName, 'DIRECT'] });
    config['proxy-groups'] = [...originalGroups, ...scenarioGroups];

    const ruleProviders = isObject(config['rule-providers']) ? config['rule-providers'] : {};
    // Local rules, sub-rules and inline rule-provider payloads are enforced here.
    // Remote HTTP classical rule sets are fetched by the client kernel, not inspected.
    const subRules = isObject(config['sub-rules']) ? config['sub-rules'] : {};
    function cleanRules(rules, label) {
      return rules.filter(rule => {
        let disallowed = typeof rule !== 'string';
        if (!disallowed) {
          try { disallowed = hasProcessRule(rule); }
          catch {
            disallowed = /PROCESS-|(?:^|[,(])\s*UID\s*,/i.test(rule);
            if (disallowed) warnings.push(`Removed a malformed logic rule containing a process condition from ${label}`);
          }
        }
        if (disallowed) {
          warnings.push(`Removed a disallowed process-based or invalid rule from ${label}`);
          return false;
        }
        return true;
      });
    }
    config.rules = cleanRules(Array.isArray(config.rules) ? config.rules : [], 'rules');
    for (const key of Object.keys(subRules)) if (Array.isArray(subRules[key])) subRules[key] = cleanRules(subRules[key], `sub-rules ${key}`);
    for (const [key, provider] of Object.entries(ruleProviders)) {
      if (provider?.type === 'inline' && provider.behavior === 'classical' && Array.isArray(provider.payload)) provider.payload = cleanRules(provider.payload, `rule-provider payload ${key}`);
    }
    const removedSubs = new Set(), removedProviders = new Set();
    let changed;
    do {
      changed = false;
      for (const key of Object.keys(subRules)) if (Array.isArray(subRules[key]) && !subRules[key].length) {
        delete subRules[key]; removedSubs.add(key); changed = true;
        warnings.push(`Removed empty sub-rule ${key}`);
      }
      for (const [key, provider] of Object.entries(ruleProviders)) if (Array.isArray(provider?.payload) && !provider.payload.length) {
        delete ruleProviders[key]; removedProviders.add(key); changed = true;
        warnings.push(`Removed empty rule-provider ${key}`);
      }
      const prune = rules => rules.filter(rule => {
        const subRef = /SUB-RULE\s*,.*?,\s*([^,()]+)\s*$/i.exec(rule);
        const providerRefs = [...rule.matchAll(/RULE-SET\s*,\s*([^,()]+)/gi)];
        if ((subRef && removedSubs.has(subRef[1].trim())) || providerRefs.some(match => removedProviders.has(match[1].trim()))) {
          warnings.push('Removed a dangling local sub-rule or rule-provider reference'); changed = true; return false;
        }
        return true;
      });
      config.rules = prune(config.rules);
      for (const key of Object.keys(subRules)) if (Array.isArray(subRules[key])) subRules[key] = prune(subRules[key]);
      for (const provider of Object.values(ruleProviders)) if (provider?.type === 'inline' && provider.behavior === 'classical' && Array.isArray(provider.payload)) provider.payload = prune(provider.payload);
    } while (changed);
    const generatedRules = [];
    function add(entry, target) {
      const normalized = normalizeCustomDomainRule(entry, target);
      if (!normalized) { warnings.push('Ignored an invalid or disallowed domain rule'); return; }
      const [type, value] = normalized.split(',');
      if (type === 'RULE-SET' && !own(ruleProviders, value)) {
        warnings.push(`Ignored rule-set ${value}: no rule provider is configured`);
        return;
      }
      generatedRules.push(normalized);
    }

    for (const item of Array.isArray(sub.subscriptionDomains) ? sub.subscriptionDomains : []) add(item, subName);
    for (const subscription of Array.isArray(sub.subscriptions) ? sub.subscriptions : []) {
      if (!subscription || subscription.enabled === false) continue;
      const host = extractDomainFromUrl(subscription.url);
      if (host) add(`DOMAIN,${host}`, subName);
      else warnings.push('Skipped an invalid or IP-only subscription URL');
    }
    for (const ruleSet of Array.isArray(ai.ruleSets) ? ai.ruleSets : []) {
      const name = ruleSet && ruleSet.name;
      if (typeof name !== 'string' || !/^[a-z0-9_-]+$/i.test(name)) { warnings.push('Ignored an invalid rule-set name'); continue; }
      if (!own(ruleProviders, name)) {
        const format = ruleSet.format || 'yaml';
        const behavior = ruleSet.behavior || 'domain';
        if (!['yaml', 'text', 'mrs'].includes(format) || !['domain', 'ipcidr', 'classical'].includes(behavior) ||
            typeof ruleSet.url !== 'string' || !/^https?:\/\/[^\s\\]+$/i.test(ruleSet.url)) {
          warnings.push(`Ignored rule-set ${name}: invalid provider configuration`);
          continue;
        }
        Object.defineProperty(ruleProviders, name, {
          value: { type: 'http', behavior, format, url: ruleSet.url, path: `./ruleset/${name}.${format}`, interval: 86400 },
          enumerable: true, writable: true, configurable: true,
        });
      }
      add(`RULE-SET,${name}`, groupNames[ids.AI_AGY_CODEX]);
    }
    if (Object.keys(ruleProviders).length || own(config, 'rule-providers')) config['rule-providers'] = ruleProviders;
    if (ai.enableBuiltInAgyDomains !== false) for (const entry of presets.agyGoogle) add(entry, groupNames[ids.AI_AGY_CODEX]);
    if (ai.enableBuiltInCodexDomains !== false) for (const entry of presets.codexOpenAI) add(entry, groupNames[ids.AI_AGY_CODEX]);
    for (const entry of Array.isArray(ai.customDomains) ? ai.customDomains : []) add(entry, groupNames[ids.AI_AGY_CODEX]);

    if (legacySelectors.size && isObject(config.dns)) {
      const rewriteDnsServer = (entry) => {
        if (typeof entry !== 'string' || !entry.includes('#')) return entry;
        const hash = entry.indexOf('#');
        const base = entry.slice(0, hash);
        const params = entry.slice(hash + 1).split('&').map((param) => (
          !param || param.includes('=') || !legacySelectors.has(param) ? param : groupNames[ids.DAILY_NON_HK]
        ));
        return `${base}#${params.join('&')}`;
      };
      for (const key of ['nameserver', 'fallback']) {
        if (Array.isArray(config.dns[key])) config.dns[key] = config.dns[key].map(rewriteDnsServer);
      }
      if (isObject(config.dns['nameserver-policy'])) {
        for (const [policyKey, value] of Object.entries(config.dns['nameserver-policy'])) {
          if (typeof value === 'string') config.dns['nameserver-policy'][policyKey] = rewriteDnsServer(value);
          else if (Array.isArray(value)) config.dns['nameserver-policy'][policyKey] = value.map(rewriteDnsServer);
        }
      }
    }

    const aiRuleSetName = /^(?:overseas[-_]?ai|ai|openai|chatgpt|gemini|claude|anthropic|copilot)$/i;
    const configuredAiRuleSets = new Set((Array.isArray(ai.ruleSets) ? ai.ruleSets : []).map((item) => item && item.name).filter(Boolean));
    const aiTakeoverEnabled = ai.enableBuiltInAgyDomains !== false || ai.enableBuiltInCodexDomains !== false;
    const generatedRuleTargets = new Set([subName, groupNames[ids.AI_AGY_CODEX], names.MAIN_ENTRY, ...reservedNames]);
    function rewriteRuleTarget(rule) {
      if (typeof rule !== 'string') return { strip: false, rule };
      const comma = rule.indexOf(',');
      const rawType = (comma < 0 ? rule : rule.slice(0, comma)).trim();
      const type = rawType.toUpperCase();
      if (type === 'MATCH') return { strip: true, rule };
      if (['AND', 'OR', 'NOT'].includes(type)) {
        const payload = comma < 0 ? '' : rule.slice(comma + 1).trim();
        if (payload.startsWith('(')) {
          let depth = 0, close = -1;
          for (let i = 0; i < payload.length; i++) {
            if (payload[i] === '(') depth++;
            else if (payload[i] === ')' && --depth === 0) { close = i; break; }
          }
          if (close >= 0) {
            const tailParts = payload.slice(close + 1).split(',').map((part) => part.trim());
            if (tailParts.length >= 2 && tailParts[0] === '') {
              const target = tailParts[1];
              if (generatedRuleTargets.has(target)) return { strip: true, rule };
              if (legacySelectors.has(target)) {
                return { strip: false, rule: `${rawType},${payload.slice(0, close + 1)},${[groupNames[ids.DAILY_NON_HK], ...tailParts.slice(2)].join(',')}` };
              }
            }
          }
        }
        return { strip: false, rule };
      }
      if (type === 'SUB-RULE') return { strip: false, rule };
      const parts = rule.split(',').map((part) => part.trim());
      if (parts.length < 3) return { strip: false, rule };
      const value = parts[1], target = parts[2];
      const preservedAiRuleSet = type === 'RULE-SET' && aiTakeoverEnabled && aiRuleSetName.test(value) && own(ruleProviders, value) && !configuredAiRuleSets.has(value);
      if (preservedAiRuleSet && (legacySelectors.has(target) || target === groupNames[ids.AI_AGY_CODEX])) {
        return { strip: false, rule: [parts[0], value, groupNames[ids.AI_AGY_CODEX], ...parts.slice(3)].join(',') };
      }
      if (generatedRuleTargets.has(target)) return { strip: true, rule };
      if (legacySelectors.has(target)) {
        return { strip: false, rule: [parts[0], value, groupNames[ids.DAILY_NON_HK], ...parts.slice(3)].join(',') };
      }
      return { strip: false, rule };
    }

    for (const key of Object.keys(subRules)) {
      if (Array.isArray(subRules[key])) subRules[key] = subRules[key].map(rewriteRuleTarget).filter((item) => !item.strip).map((item) => item.rule);
    }
    const originalRules = [];
    for (const rule of Array.isArray(config.rules) ? config.rules : []) {
      const rewritten = rewriteRuleTarget(rule);
      if (!rewritten.strip) originalRules.push(rewritten.rule);
    }
    // Keep existing rule order; insert after the leading LAN protections only.
    let localEnd = 0;
    while (localEnd < originalRules.length && privateDirect(originalRules[localEnd])) localEnd++;
    config.rules = [...originalRules.slice(0, localEnd), ...unique(generatedRules), ...originalRules.slice(localEnd)];
    if (!config.rules.some(rule => /^GEOIP\s*,\s*CN\s*,\s*DIRECT\s*(?:,\s*no-resolve\s*)?$/i.test(rule.trim()))) config.rules.push('GEOIP,CN,DIRECT');
    config.rules.push(`MATCH,${names.MAIN_ENTRY}`);
    return { config, summary: { groupNames, autoGroupNames: clone(autoNames), candidates, degradedToAllReal: candidates.degradedToAllReal, generatedRuleCount: unique(generatedRules).length, warnings } };
  }

  return { extractDomainFromUrl, normalizeCustomDomainRule, filterCandidateNodes, compileMihomoOverride };
}

const defaults = createDefaultConfig();
const engine = createEngine(defaults, SCENARIO_IDS, DEFAULT_GROUP_NAMES, DEFAULT_REGEX_PATTERNS, DEFAULT_AI_DOMAIN_PRESETS, INTERNAL_GROUP_NAMES, RESERVED_GROUP_NAMES, validateConfigContract);

export const { extractDomainFromUrl, normalizeCustomDomainRule, filterCandidateNodes, compileMihomoOverride } = engine;

export function generateOverrideScript(appConfig, clientType = 'universal', options = {}) {
  if (!['universal', 'verge', 'flclash'].includes(clientType)) throw new TypeError('Unsupported client type');
  const app = createDefaultConfig(appConfig);
  validateConfigContract(app, RESERVED_GROUP_NAMES);
  const sub = app.scenarios[SCENARIO_IDS.SUB_UPDATE];
  const ai = app.scenarios[SCENARIO_IDS.AI_AGY_CODEX];
  const daily = app.scenarios[SCENARIO_IDS.DAILY_NON_HK];
  // A script only needs the host, never the subscription URL's credentials or query.
  const subscriptions = (Array.isArray(sub.subscriptions) ? sub.subscriptions : []).map((item) => {
    if (!item || item.enabled === false) return { enabled: false };
    if (options.standalone === true) return { id: item.id, name: item.name, url: item.url };
    const host = extractDomainFromUrl(item.url);
    return { url: host ? `https://${host}` : '' };
  });
  const embedded = {
    filters: {
      hkRegex: app.filters.hkRegex,
      infoNodeRegex: app.filters.infoNodeRegex,
      allowHkFallbackWhenAllNonHkDead: app.filters.allowHkFallbackWhenAllNonHkDead,
    },
    scenarios: {
      [SCENARIO_IDS.SUB_UPDATE]: {
        groupName: sub.groupName, probeUrl: sub.probeUrl, expectedStatus: sub.expectedStatus, bindProxyProviders: sub.bindProxyProviders,
        subscriptionDomains: sub.subscriptionDomains, subscriptions,
      },
      [SCENARIO_IDS.AI_AGY_CODEX]: {
        groupName: ai.groupName, probeUrl: ai.probeUrl, expectedStatus: ai.expectedStatus, preferNonHk: ai.preferNonHk,
        secondaryProbeUrl: ai.secondaryProbeUrl, secondaryExpectedStatus: ai.secondaryExpectedStatus,
        enableBuiltInAgyDomains: ai.enableBuiltInAgyDomains, enableBuiltInCodexDomains: ai.enableBuiltInCodexDomains,
        customDomains: ai.customDomains,
        ruleSets: Array.isArray(ai.ruleSets) ? ai.ruleSets.map((item) => item && ({
          name: item.name, url: item.url, behavior: item.behavior, format: item.format,
        })) : ai.ruleSets,
      },
      [SCENARIO_IDS.DAILY_NON_HK]: {
        groupName: daily.groupName, probeUrl: daily.probeUrl, expectedStatus: daily.expectedStatus, preferNonHk: daily.preferNonHk, toleranceMs: daily.toleranceMs,
      },
    },
  };
  // Escape forbidden tokens inside user input so neither comments nor source code
  // contain them; the resulting input is still rejected by the shared compiler.
  const asSource = (value) => JSON.stringify(value).replace(/PROCESS-(NAME|PATH)/gi, (match) => `${match.slice(0, 7)}\\u002d${match.slice(8)}`);
  const scriptOptions = { standalone: options.standalone === true };
  const summary = engine.compileMihomoOverride({ proxies: [{ name: 'preview-node' }], rules: [] }, embedded, scriptOptions).summary;
  summary.clientType = clientType;
  summary.candidates = null;
  summary.degradedToAllReal = null;
  summary.nodeAvailability = 'resolved when the script runs';
  const script = `// Mihomo Smart HA | client: ${clientType}\n` +
    (options.standalone === true ? '// WARNING: Standalone multi-subscription mode — contains subscription URLs; do NOT share publicly.\n' : '') +
    '// Clash Verge Rev: add as a global extension script; FlClash: add as a JavaScript Override.\n' +
    `// Three scenarios; ${summary.generatedRuleCount} generated rules before subscription-specific compilation.\n` +
    (options.standalone === true ? '// Domain-only routing; subscription providers run in the client kernel.\n' : '// Domain-only routing; no process matching; subscription credentials are omitted.\n') +
    '// Local rules, sub-rules and inline rule-provider payloads are stripped of process rules.\n' +
    '// Remote HTTP classical rule sets are fetched by the kernel: do not use process-based sources.\n' +
    `const validateConfigContract = ${validateConfigContract.toString()};\n` +
    `const createEngine = ${createEngine.toString()};\n` +
    `const engine = createEngine(${asSource(defaults)}, ${asSource(SCENARIO_IDS)}, ${asSource(DEFAULT_GROUP_NAMES)}, ${asSource(DEFAULT_REGEX_PATTERNS)}, ${asSource(DEFAULT_AI_DOMAIN_PRESETS)}, ${asSource(INTERNAL_GROUP_NAMES)}, ${asSource(RESERVED_GROUP_NAMES)}, validateConfigContract);\n` +
    `const appConfig = ${asSource(embedded)};\n` +
    `function main(config, profileName) { return engine.compileMihomoOverride(config, appConfig, ${asSource(scriptOptions)}).config; }\n`;
  return { script, summary };
}
