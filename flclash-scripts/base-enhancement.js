// Base domestic direct, ad-block, overseas-ai, sniffer & DNS enhancement for SmartHA
// Derived from Clash Verge sSmartHAAll0.js; pure ES2020 (QuickJS / FlClash compatible).
function applySmartHaBaseEnhancement(config) {
  const groups = new Set((Array.isArray(config['proxy-groups']) ? config['proxy-groups'] : []).map((g) => g && g.name).filter(Boolean));
  const daily = groups.has('⚡ 日常非港-最低延迟') ? '⚡ 日常非港-最低延迟' : 'PROXY';
  const ai = groups.has('🤖 AI专线-高可用') ? '🤖 AI专线-高可用' : 'PROXY';
  const entry = groups.has('🚀 场景总入口') ? '🚀 场景总入口' : 'PROXY';

  // Hard-exclude Malaysia and ultra-cheap 0.01x/0.1x nodes (heavily GeoIP-poisoned to CN by Google APIs) from AI groups
  const aiExcludedRegionRe = /(?:马来西亚|马来|🇲🇾|Malaysia|(?:^|[^A-Za-z])(?:MYS|MY)(?:[^A-Za-z]|$)|0\.01x|0\.1x)/i;
  if (Array.isArray(config['proxy-groups'])) {
    for (const group of config['proxy-groups']) {
      if (!group || typeof group.name !== 'string') continue;
      if (group.name === ai || group.name.startsWith('🤖 ')) {
        if (Array.isArray(group.proxies)) {
          const filtered = group.proxies.filter((name) => typeof name !== 'string' || !aiExcludedRegionRe.test(name));
          group.proxies = filtered.length ? filtered : ['REJECT'];
        }
      }
    }
  }

  // Optional Plan-A dedicated GCP US-West AI landing node chained via front relay
  // When healthProbeUrl is present, creates a dedicated relay group (all regions including HK/MY) probing GCP directly.
  if (typeof GCP_AI_LANDING_CONFIG === 'object' && GCP_AI_LANDING_CONFIG && GCP_AI_LANDING_CONFIG.server) {
    const landingName = GCP_AI_LANDING_CONFIG.name || '🛡️ [GCP] 🇺🇸美西专属AI落地';
    const relayGroupName = GCP_AI_LANDING_CONFIG.relayGroupName || '🌉 AI前置中转-高可用';
    const relayAutoName = '🌉 自动测速-AI前置';
    const healthProbeUrl = GCP_AI_LANDING_CONFIG.healthProbeUrl || null;
    let dialerTarget = daily;

    if (healthProbeUrl && Array.isArray(config['proxy-groups'])) {
      const infoRe = /(剩余流量|距离下次重置|套餐到期|到期时间|官网|网址|群组|频道|重置|Traffic|Expire|Website|到期|流量)/i;
      const relayNodes = (Array.isArray(config.proxies) ? config.proxies : [])
        .map((p) => (p && typeof p.name === 'string' ? p.name : null))
        .filter((name) => name && name !== landingName && !infoRe.test(name));
      const safeRelayNodes = relayNodes.length ? relayNodes : ['REJECT'];
      const relayAutoGroup = {
        name: relayAutoName,
        type: 'url-test',
        proxies: safeRelayNodes,
        url: healthProbeUrl,
        'expected-status': '204',
        interval: 300,
        tolerance: 35,
        'empty-fallback': 'REJECT',
      };
      const relaySelectGroup = {
        name: relayGroupName,
        type: 'select',
        proxies: [relayAutoName, ...safeRelayNodes],
        'empty-fallback': 'REJECT',
      };
      config['proxy-groups'] = config['proxy-groups'].filter((g) => !g || (g.name !== relayGroupName && g.name !== relayAutoName));
      config['proxy-groups'].push(relaySelectGroup, relayAutoGroup);
      dialerTarget = relayGroupName;
    }

    const landingProxy = {
      name: landingName,
      type: 'vless',
      server: GCP_AI_LANDING_CONFIG.server,
      port: Number(GCP_AI_LANDING_CONFIG.port) || 443,
      uuid: GCP_AI_LANDING_CONFIG.uuid,
      network: 'tcp',
      tls: true,
      udp: true,
      flow: 'xtls-rprx-vision',
      servername: GCP_AI_LANDING_CONFIG.sni || 'www.microsoft.com',
      'client-fingerprint': 'chrome',
      'reality-opts': {
        'public-key': GCP_AI_LANDING_CONFIG.publicKey,
        'short-id': GCP_AI_LANDING_CONFIG.shortId,
      },
      'dialer-proxy': dialerTarget,
    };
    if (!Array.isArray(config.proxies)) config.proxies = [];
    config.proxies = config.proxies.filter((p) => !p || p.name !== landingName);
    config.proxies.push(landingProxy);

    if (Array.isArray(config['proxy-groups'])) {
      const aiGroup = config['proxy-groups'].find((g) => g && g.name === ai);
      if (aiGroup && Array.isArray(aiGroup.proxies)) {
        aiGroup.proxies = [landingName, ...aiGroup.proxies.filter((n) => n !== landingName)];
      }
      // Make 🤖 自动测速-AI兜底 a strict-priority fallback with GCP landing at index 0,
      // so even if a client (e.g. FlClash hourly refresh) resets 🤖 AI专线-高可用 to 🤖 自动测速-AI兜底,
      // traffic still stays 100% on GCP landing with zero exposure window to poisoned airport nodes.
      const aiAutoGroup = config['proxy-groups'].find((g) => g && g.name === '🤖 自动测速-AI兜底');
      if (aiAutoGroup && Array.isArray(aiAutoGroup.proxies)) {
        aiAutoGroup.type = 'fallback';
        aiAutoGroup.proxies = [landingName, ...aiAutoGroup.proxies.filter((n) => n !== landingName)];
        aiAutoGroup.url = 'https://daily-cloudcode-pa.googleapis.com/';
        aiAutoGroup['expected-status'] = '200-499';
        aiAutoGroup.interval = 180;
        delete aiAutoGroup.tolerance;
      }
      // Keep default MATCH entry pinned to daily (airport), NEVER burning GCP AI egress on general web/video traffic
      const entryGroup = config['proxy-groups'].find((g) => g && g.name === entry);
      if (entryGroup && Array.isArray(entryGroup.proxies) && entryGroup.proxies.includes(daily)) {
        entryGroup.proxies = [daily, ...entryGroup.proxies.filter((n) => n !== daily)];
      }
    }
  }

  config.dns = {
    'cache-algorithm': 'arc',
    enable: true,
    'enhanced-mode': 'fake-ip',
    'fake-ip-range': '198.18.0.1/16',
    ipv6: false,
    'prefer-h3': false,
    'respect-rules': true,
    'use-system-hosts': false,
    'default-nameserver': ['223.5.5.5', '119.29.29.29'],
    'direct-nameserver': ['https://doh.pub/dns-query', 'https://dns.alidns.com/dns-query'],
    'direct-nameserver-follow-policy': false,
    'proxy-server-nameserver': ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'],
    nameserver: [
      `https://dns.cloudflare.com/dns-query#${daily}`,
      `https://dns.google/dns-query#${daily}`,
    ],
    'nameserver-policy': {
      'rule-set:category-ads-all,awavenue-ads': 'rcode://success',
      'rule-set:cn': ['https://doh.pub/dns-query', 'https://dns.alidns.com/dns-query'],
    },
    'fake-ip-filter': [
      '*.lan', '*.local', '*.direct', '*.localhost',
      'time.*.com', 'ntp.*.com', 'time.*.gov', 'time.*.apple.com', 'time.windows.com', 'time.nist.gov', '+.pool.ntp.org',
      '*.msftconnecttest.com', '*.msftncsi.com', 'localhost.ptlogin2.qq.com', '*.cmpassport.com',
      '*.mcdn.bilivideo.cn', '*.battlenet.com.cn', '+.wotgame.cn', '+.wggames.cn', '+.wowsgame.cn',
      'id6.me', 'lens.l.google.com', 'captive.apple.com', 'connectivitycheck.gstatic.com',
    ],
  };
  config.sniffer = {
    enable: true,
    'force-dns-mapping': true,
    'override-destination': true,
    'parse-pure-ip': true,
    'skip-domain': ['Mijia Cloud', '+.push.apple.com', '+.apple.com', '+.stun.*.*'],
    sniff: {
      HTTP: { 'override-destination': true, ports: [80, '8080-8880'] },
      QUIC: { ports: [443, 8443] },
      TLS: { ports: [443, 8443] },
    },
  };
  config['tcp-concurrent'] = true;
  config['keep-alive-idle'] = 600;
  config['keep-alive-interval'] = 600;
  config['geo-auto-update'] = false;
  config['geox-url'] = {
    asn: 'https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/GeoLite2-ASN.mmdb',
  };
  config['rule-providers'] = {
    ...(config['rule-providers'] || {}),
    private: { type: 'http', behavior: 'domain', format: 'mrs', interval: 86400, path: './ruleset/private.mrs', url: 'https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/private.mrs' },
    'awavenue-ads': { type: 'http', behavior: 'domain', format: 'mrs', interval: 86400, path: './ruleset/awavenue-ads.mrs', url: 'https://cdn.jsdelivr.net/gh/TG-Twilight/AWAvenue-Ads-Rule@main/Filters/AWAvenue-Ads-Rule-Clash.mrs' },
    'category-ads-all': { type: 'http', behavior: 'domain', format: 'mrs', interval: 86400, path: './ruleset/category-ads-all.mrs', url: 'https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/category-ads-all.mrs' },
    'overseas-ai': { type: 'http', behavior: 'classical', format: 'text', interval: 86400, path: './ruleset/overseas-ai.list', url: 'https://raw.githubusercontent.com/viewer12/OverseasAI.list/main/rule/Clash/OverseasAI/OverseasAI.list' },
    google: { type: 'http', behavior: 'domain', format: 'mrs', interval: 86400, path: './ruleset/google.mrs', url: 'https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/google.mrs' },
    tiktok: { type: 'http', behavior: 'domain', format: 'mrs', interval: 86400, path: './ruleset/tiktok.mrs', url: 'https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/tiktok.mrs' },
    'steam@cn': { type: 'http', behavior: 'domain', format: 'mrs', interval: 86400, path: './ruleset/steam@cn.mrs', url: 'https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/steam@cn.mrs' },
    'apple-cn': { type: 'http', behavior: 'domain', format: 'mrs', interval: 86400, path: './ruleset/apple-cn.mrs', url: 'https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/apple-cn.mrs' },
    'microsoft@cn': { type: 'http', behavior: 'domain', format: 'mrs', interval: 86400, path: './ruleset/microsoft@cn.mrs', url: 'https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/microsoft@cn.mrs' },
    cn: { type: 'http', behavior: 'domain', format: 'mrs', interval: 86400, path: './ruleset/cn.mrs', url: 'https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/cn.mrs' },
    'cn-ip': { type: 'http', behavior: 'ipcidr', format: 'mrs', interval: 86400, path: './ruleset/cn-ip.mrs', url: 'https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geoip/cn.mrs' },
  };

  const preservedSmartHaRules = (Array.isArray(config.rules) ? config.rules : []).filter((rule) => {
    if (typeof rule !== 'string') return false;
    const upper = rule.trim().toUpperCase();
    if (upper.startsWith('MATCH,') || upper.startsWith('GEOIP,LAN,') || upper.startsWith('GEOIP,CN,')) return false;
    return true;
  });

  config.rules = [
    ...new Set([
      'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
      'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
      'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
      'IP-CIDR,169.254.0.0/16,DIRECT,no-resolve',
      'RULE-SET,private,DIRECT',
      'IP-CIDR6,::1/128,DIRECT,no-resolve',
      'IP-CIDR6,fc00::/7,DIRECT,no-resolve',
      'IP-CIDR6,fe80::/10,DIRECT,no-resolve',
      'PROCESS-NAME,WeChatAppEx.exe,DIRECT',
      ...preservedSmartHaRules,
      'RULE-SET,awavenue-ads,REJECT',
      'RULE-SET,category-ads-all,REJECT',
      `RULE-SET,overseas-ai,${daily}`,
      `DOMAIN-SUFFIX,googleapis.cn,${daily}`,
      `DOMAIN-SUFFIX,google.cn,${daily}`,
      `DOMAIN-SUFFIX,xn--ngstr-lra8j.com,${daily}`,
      `RULE-SET,google,${daily}`,
      `RULE-SET,tiktok,${daily}`,
      'RULE-SET,steam@cn,DIRECT',
      'RULE-SET,apple-cn,DIRECT',
      'RULE-SET,microsoft@cn,DIRECT',
      'RULE-SET,cn,DIRECT',
      'RULE-SET,cn-ip,DIRECT,no-resolve',
      'GEOIP,CN,DIRECT,no-resolve',
      `MATCH,${daily}`,
    ]),
  ];
  return config;
}

function main(config) { return applySmartHaBaseEnhancement(config); }
