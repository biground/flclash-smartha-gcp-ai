(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const ids = { sub: 'sub_update', ai: 'ai_agy_codex', daily: 'daily_non_hk' };
  let config = null;
  let noticeTimer;

  function notice(message) {
    const element = $('notice');
    element.textContent = message;
    element.classList.add('visible');
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => element.classList.remove('visible'), 4500);
  }

  async function api(path, options = {}) {
    const response = await fetch(path, options);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `请求失败 (${response.status})`);
    return result;
  }

  function json(method, body) {
    return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  }

  async function run(button, action) {
    if (button) button.disabled = true;
    try { await action(); } catch (error) { notice(error.message || '操作失败，请稍后重试'); }
    finally { if (button) button.disabled = false; }
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try { await navigator.clipboard.writeText(text); return; } catch { /* Try the local browser fallback. */ }
    }
    const input = document.createElement('textarea');
    input.value = text;
    input.setAttribute('aria-label', '待复制内容');
    document.body.append(input);
    input.select();
    const copied = document.execCommand('copy');
    input.remove();
    if (!copied) throw new Error('复制失败，请检查浏览器剪贴板权限');
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function relayUrl(id) {
    const host = ['localhost', '[::1]'].includes(location.hostname) ? location.hostname : '127.0.0.1';
    return `http://${host}${location.port ? `:${location.port}` : ''}/sub/${encodeURIComponent(id)}`;
  }

  function subscriptionRow(sub) {
    const row = element('div', 'subscription-row');
    row.dataset.id = sub.id;
    const nameLabel = element('label', '', '名称');
    const name = element('input');
    name.value = sub.name;
    name.placeholder = '例如：主力机场';
    name.required = true;
    name.dataset.field = 'name';
    nameLabel.append(name);
    const urlLabel = element('label', '', '订阅 URL');
    const url = element('input');
    url.type = 'url';
    url.value = sub.url;
    url.placeholder = 'https://…';
    url.required = true;
    url.dataset.field = 'url';
    urlLabel.append(url);
    const enabledLabel = element('label', 'check');
    const enabled = element('input');
    enabled.type = 'checkbox';
    enabled.checked = sub.enabled;
    enabled.dataset.field = 'enabled';
    enabledLabel.append(enabled, document.createTextNode('启用'));
    const actions = element('div', 'subscription-actions');
    const address = element('span', 'relay-address', relayUrl(sub.id));
    const copy = element('button', 'mini-button', '复制代拉地址');
    const test = element('button', 'mini-button', '测试代拉');
    const remove = element('button', 'mini-button delete', '删除');
    for (const button of [copy, test, remove]) button.type = 'button';
    const status = element('div', 'subscription-status', '保存后可复制或测试代拉地址。');
    const saved = () => config?.scenarios[ids.sub].subscriptions.find((item) => item.id === sub.id);
    function requireSaved() {
      const current = saved();
      if (!current || current.url !== url.value.trim() || current.enabled !== enabled.checked) throw new Error('请先保存订阅源，再复制或测试代拉地址');
      if (!current.enabled) throw new Error('请先启用并保存该订阅源');
    }
    copy.addEventListener('click', () => run(copy, async () => { requireSaved(); await copyText(relayUrl(sub.id)); notice('代拉地址已复制'); }));
    test.addEventListener('click', () => run(test, async () => {
      requireSaved();
      status.textContent = '正在测试订阅代拉…';
      try {
        const response = await fetch(`/sub/${encodeURIComponent(sub.id)}`, { cache: 'no-store' });
        if (!response.ok) {
          const result = await response.json().catch(() => ({}));
          throw new Error(result.error || `测试失败 (${response.status})`);
        }
        const cached = response.headers.get('X-SmartHA-From-Cache') === 'true';
        const source = response.headers.get('X-SmartHA-Source') || '未知来源';
        if (response.body) await response.body.cancel();
        status.textContent = `代拉成功 · ${cached ? '使用最近可用缓存' : '使用最新结果'} · 来源：${source}`;
        notice('订阅代拉测试完成');
      } catch (error) {
        status.textContent = `代拉失败：${error.message}`;
        throw error;
      }
    }));
    remove.addEventListener('click', () => { row.remove(); updateEmptySubscriptions(); });
    actions.append(address, copy, test, remove);
    row.append(nameLabel, urlLabel, enabledLabel, actions, status);
    return row;
  }

  function updateEmptySubscriptions() {
    const list = $('subscription-list');
    const empty = list.querySelector('.subscription-empty');
    if (!list.querySelector('.subscription-row') && !empty) list.append(element('div', 'subscription-empty empty', '还没有订阅源，添加后即可生成本地代拉地址。'));
    if (list.querySelector('.subscription-row') && empty) empty.remove();
  }

  function renderSubscriptions() {
    const list = $('subscription-list');
    list.replaceChildren(...config.scenarios[ids.sub].subscriptions.map(subscriptionRow));
    updateEmptySubscriptions();
  }

  function renderControllerConfig() {
    $('controller-url').value = config.mihomo.controllerUrl;
    $('controller-secret').value = '';
    $('controller-secret').placeholder = config.mihomo.hasSecret ? '已保存密钥，留空保留' : '未设置';
    $('clear-secret').checked = false;
  }

  function renderConfig() {
    renderControllerConfig();
    renderSubscriptions();
    const ai = config.scenarios[ids.ai];
    $('agy-preset').checked = ai.enableBuiltInAgyDomains;
    $('codex-preset').checked = ai.enableBuiltInCodexDomains;
    $('custom-domains').value = ai.customDomains.join('\n');
    $('ai-probe-url').value = ai.probeUrl;
    $('ai-secondary-url').value = ai.secondaryProbeUrl;
    $('hk-regex').value = config.filters.hkRegex;
    $('min-improvement').value = config.hysteresis.minImprovementMs;
    $('min-ratio').value = config.hysteresis.minImprovementRatio;
    $('failure-threshold').value = config.hysteresis.failureThreshold;
    $('tolerance').value = config.scenarios[ids.daily].toleranceMs;
  }

  async function save(patch) {
    config = await api('/api/config', json('PUT', patch));
  }

  function displayNumber(value, suffix = '') {
    return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value * 10) / 10}${suffix}` : '—';
  }

  function cooldown(until) {
    const remaining = Date.parse(until) - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return '—';
    const seconds = Math.ceil(remaining / 1000);
    return seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
  }

  function cell(row, value, className) {
    const td = element('td');
    if (className) td.append(element('span', className, value));
    else td.textContent = value;
    row.append(td);
  }

  function candidatesTable(id, candidates, daily) {
    const tbody = $(id);
    tbody.replaceChildren();
    if (!candidates.length) {
      const row = element('tr');
      const empty = element('td', 'empty', '暂无探测数据');
      empty.colSpan = daily ? 7 : 4;
      row.append(empty);
      tbody.append(row);
      return;
    }
    const ordered = daily ? [...candidates].sort((a, b) => {
      if (Boolean(a.isHk) !== Boolean(b.isHk)) return a.isHk ? 1 : -1;
      const delay = (node) => typeof node.ewmaDelayMs === 'number' && Number.isFinite(node.ewmaDelayMs) ? node.ewmaDelayMs : Infinity;
      return delay(a) - delay(b);
    }) : candidates;
    for (const node of ordered) {
      const row = element('tr');
      cell(row, node.name || '—');
      if (daily) cell(row, node.isHk ? '香港' : '非港', `pill${node.isHk ? ' hk' : ''}`);
      cell(row, node.healthy ? '健康' : '不可用', `pill${node.healthy ? '' : ' bad'}`);
      cell(row, displayNumber(node.lastDelayMs, ' ms'));
      if (daily) {
        cell(row, displayNumber(node.ewmaDelayMs, ' ms'));
        cell(row, displayNumber(node.consecutiveFailures, ' 次'));
        cell(row, cooldown(node.quarantinedUntil));
      } else cell(row, displayNumber(node.score));
      tbody.append(row);
    }
  }

  function renderState(state) {
    const connected = Boolean(state.controllerConnected);
    $('connection-dot').className = `status-dot ${connected ? 'online' : 'offline'}`;
    $('connection-label').textContent = connected ? '控制器已连接' : '控制器未连接';
    $('connection-label').title = state.lastError || '';
    const active = state.mode === 'active';
    $('mode-title').textContent = active ? '⚡ 自动高可用接管' : '🛡️ 只读演练（不改当前节点）';
    $('mode-description').textContent = active ? '自动更新专属策略组；手动测活仍不会切换节点。' : '只观测并推荐节点，不会更改当前选择。';
    for (const button of document.querySelectorAll('[data-mode]')) {
      const selected = button.dataset.mode === state.mode;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
    const time = state.lastCycleAt ? new Date(state.lastCycleAt) : null;
    $('last-update').textContent = time && !Number.isNaN(time.valueOf()) ? `上次测活 ${time.toLocaleString()}` : '尚无测活记录';
    const scenarios = state.scenarios || {};
    for (const [prefix, id] of Object.entries(ids)) {
      const scenario = scenarios[id] || {};
      $(`${prefix}-current`).textContent = scenario.currentSelected || '—';
      $(`${prefix}-recommended`).textContent = `推荐 ${scenario.recommended || '—'}`;
    }
    const subNodes = scenarios[ids.sub]?.candidates || [];
    const chips = $('sub-candidates');
    chips.classList.toggle('empty', !subNodes.length);
    chips.replaceChildren(...(subNodes.length ? subNodes.map((node) => element('span', 'candidate-chip', `${node.name} · ${node.healthy ? displayNumber(node.lastDelayMs, ' ms') : '不可用'}`)) : [document.createTextNode('暂无探测数据')]));
    candidatesTable('ai-candidates', scenarios[ids.ai]?.candidates || [], false);
    candidatesTable('daily-candidates', scenarios[ids.daily]?.candidates || [], true);
  }

  async function refreshState() {
    try { renderState(await api('/api/state')); }
    catch (error) {
      $('connection-dot').className = 'status-dot offline';
      $('connection-label').textContent = '控制台连接中断';
      $('connection-label').title = error.message;
    }
  }

  $('controller-form').addEventListener('submit', (event) => {
    event.preventDefault();
    run(event.submitter, async () => {
      const secret = $('controller-secret').value;
      const clearSecret = $('clear-secret').checked;
      if (secret && clearSecret) throw new Error('请输入新密钥或选择清除，不能同时选择');
      await save({ mihomo: { controllerUrl: $('controller-url').value.trim(), ...(secret ? { secret } : {}), ...(clearSecret ? { clearSecret: true } : {}) } });
      $('controller-secret').value = '';
      $('controller-secret').placeholder = config.mihomo.hasSecret ? '已保存密钥，留空保留' : '未设置';
      $('clear-secret').checked = false;
      notice('控制器连接设置已保存');
      await refreshState();
    });
  });

  function clientName(client) {
    return { verge: 'Clash Verge', flclash: 'FlClash', universal: '其他客户端' }[client] || client;
  }

  async function applyDiscovery(item) {
    const result = await api('/api/discover/apply', json('POST', { configPath: item.configPath }));
    config = result.config;
    renderControllerConfig();
    $('discovery-choices').replaceChildren();
    const name = clientName(result.applied.client);
    const message = result.applied.hasSecret
      ? `已自动导入 ${name} 控制器地址与密钥（无需手动输入 Secret）`
      : `已自动导入 ${name} 控制器地址；该客户端未设置密钥`;
    $('discover-result').textContent = message;
    notice(message);
    await refreshState();
  }
  $('discover').addEventListener('click', (event) => run(event.currentTarget, async () => {
    const result = await api('/api/discover');
    const discovered = result.detected || [];
    const choices = $('discovery-choices');
    choices.replaceChildren();
    if (discovered.length === 1) return applyDiscovery(discovered[0]);
    if (!discovered.length) {
      $('discover-result').textContent = '没有发现本机配置；可手动填写控制器地址和密钥。';
      return;
    }
    $('discover-result').textContent = '发现多个客户端配置，请选择要导入的一项：';
    for (const item of discovered) {
      const button = element('button', 'discovery-choice');
      button.type = 'button';
      button.append(element('strong', '', `${clientName(item.client)} · ${item.controllerUrl} · ${item.hasSecret ? '含密钥' : '无密钥'}`),
        element('span', '', item.configPath));
      button.addEventListener('click', () => run(button, () => applyDiscovery(item)));
      choices.append(button);
    }
  }));

  for (const button of document.querySelectorAll('[data-mode]')) button.addEventListener('click', () => run(button, async () => {
    const mode = button.dataset.mode;
    if (mode === 'active' && !window.confirm('启用自动接管后，服务会按策略自动切换专属策略组。确定启用吗？')) return;
    await api('/api/mode', json('POST', { mode }));
    notice(mode === 'active' ? '已启用自动高可用接管' : '已切换到只读演练');
    await refreshState();
  }));

  async function probe(button, scenarioId) {
    await run(button, async () => {
      notice('正在进行无损单节点测活…');
      await api('/api/probe', json('POST', scenarioId ? { scenarioId } : {}));
      await refreshState();
      notice('无损测活完成');
    });
  }
  $('probe-all').addEventListener('click', (event) => probe(event.currentTarget));
  for (const button of document.querySelectorAll('.probe-scenario')) button.addEventListener('click', () => probe(button, button.dataset.scenario));

  $('add-subscription').addEventListener('click', () => {
    const id = globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `sub-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    $('subscription-list').append(subscriptionRow({ id, name: '', url: '', enabled: true }));
    updateEmptySubscriptions();
  });
  $('subscriptions-form').addEventListener('submit', (event) => {
    event.preventDefault();
    run(event.submitter, async () => {
      const subscriptions = [...$('subscription-list').querySelectorAll('.subscription-row')].map((row) => ({
        id: row.dataset.id,
        name: row.querySelector('[data-field="name"]').value.trim(),
        url: row.querySelector('[data-field="url"]').value.trim(),
        enabled: row.querySelector('[data-field="enabled"]').checked,
      }));
      await save({ scenarios: { [ids.sub]: { subscriptions } } });
      renderSubscriptions();
      notice('订阅源已保存');
    });
  });

  $('ai-form').addEventListener('submit', (event) => {
    event.preventDefault();
    run(event.submitter, async () => {
      await save({ scenarios: { [ids.ai]: {
        enableBuiltInAgyDomains: $('agy-preset').checked,
        enableBuiltInCodexDomains: $('codex-preset').checked,
        customDomains: $('custom-domains').value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
        probeUrl: $('ai-probe-url').value.trim(), secondaryProbeUrl: $('ai-secondary-url').value.trim(),
      } } });
      notice('AI 专线设置已保存');
    });
  });
  $('daily-form').addEventListener('submit', (event) => {
    event.preventDefault();
    run(event.submitter, async () => {
      await save({ filters: { hkRegex: $('hk-regex').value }, hysteresis: {
        minImprovementMs: Number($('min-improvement').value), minImprovementRatio: Number($('min-ratio').value),
        failureThreshold: Number($('failure-threshold').value),
      }, scenarios: { [ids.daily]: { toleranceMs: Number($('tolerance').value) } } });
      notice('日常非港策略已保存');
    });
  });

  $('merged-relay-url').textContent = relayUrl('all');
  $('copy-merged-relay').addEventListener('click', event => run(event.currentTarget, async () => {
    await copyText(relayUrl('all'));
    notice('多机场合体订阅地址已复制，请填入客户端订阅地址');
  }));
  $('test-merged-relay').addEventListener('click', event => run(event.currentTarget, async () => {
    const status = $('merged-relay-status');
    status.textContent = '正在合并已保存且启用的订阅源…';
    try {
      const response = await fetch('/sub/all', { cache: 'no-store' });
      if (!response.ok) throw new Error((await response.json()).error || `测试失败 (${response.status})`);
      const cached = response.headers.get('X-SmartHA-From-Cache') === 'true';
      const degraded = response.headers.get('X-SmartHA-Degraded-Sources');
      status.textContent = `合体成功 · ${response.headers.get('X-SmartHA-Node-Count')} 个已展开节点 · ${cached ? '部分源使用可用缓存' : '最新结果'}${degraded ? ` · 暂不可用源：${degraded}` : ''}`;
      await response.body?.cancel();
    } catch (error) { status.textContent = `合体失败：${error.message}`; throw error; }
  }));
  const exportQuery = () => `client=${encodeURIComponent($('client-type').value)}${$('standalone-override').checked ? '&standalone=1' : ''}`;
  const updateDownload = () => { $('download-override').href = `/override.js?${exportQuery()}`; };
  $('client-type').addEventListener('change', updateDownload);
  $('standalone-override').addEventListener('change', updateDownload);
  $('copy-override').addEventListener('click', (event) => run(event.currentTarget, async () => {
    const artifact = await api(`/api/override?${exportQuery()}`);
    await copyText(artifact.script);
    notice($('standalone-override').checked ? '独立多机场脚本已复制；含订阅链接，请勿公开分享' : '覆写脚本已复制，请粘贴到客户端');
  }));

  run(null, async () => {
    config = await api('/api/config');
    renderConfig();
    await refreshState();
  });
  setInterval(refreshState, 10000);
})();
