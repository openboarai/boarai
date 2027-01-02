(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const lang = new URLSearchParams(location.search).get('lang') || document.documentElement.lang;
  const t = (zh, en) => lang.startsWith('zh') ? zh : en;
  const labels = {
    add: t('添加服务', 'Add server'), import: t('导入 JSON', 'Import JSON'),
    refresh: t('刷新', 'Refresh'), nameLabel: t('服务名称', 'Server name'),
    transportLabel: t('连接方式', 'Transport'), urlLabel: t('服务地址', 'Endpoint URL'),
    connectLabel: t('连接超时（秒）', 'Connection timeout (s)'),
    callLabel: t('调用超时（秒）', 'Tool timeout (s)'),
    save: t('保存', 'Save'), test: t('测试连接', 'Test connection'),
    jsonLabel: t('粘贴 HTTP 或 SSE 服务配置，已有同名服务不会被覆盖。', 'Paste HTTP or SSE settings. Existing names are protected.'),
    doImport: t('导入', 'Import'),
    hint: t('本地命令和认证信息可在数据目录的 config/mcp.json 中设置。修改后点击刷新。', 'Configure local commands and credentials in config/mcp.json in the data directory, then refresh.'),
  };
  for (const [id, value] of Object.entries(labels)) $(id).textContent = value;
  const states = {
    connected: t('已连接', 'Connected'), connecting: t('连接中', 'Connecting'),
    retrying: t('等待重连', 'Reconnecting'), disabled: t('已停用', 'Disabled'),
    stopped: t('已停止', 'Stopped'),
  };
  let busy = false, last = '', editing = false;
  const expanded = new Map();
  const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  function message(text = '', error = false) {
    $('message').textContent = text;
    $('message').className = error ? 'error' : 'muted';
  }
  function button(label, fn, cls) {
    const b = el('button', label, cls);
    b.type = 'button';
    b.onclick = fn;
    return b;
  }
  function closeForms() {
    $('editor').hidden = $('jsonForm').hidden = true;
    $('json').value = '';
    $('url').value = '';
    message();
  }
  function edit(server) {
    closeForms();
    editing = !!server;
    $('heading').textContent = editing ? t('编辑服务', 'Edit server') : labels.add;
    $('editor').hidden = false;
    $('name').value = server?.name || '';
    $('name').readOnly = editing;
    $('transport').value = server?.transport || 'http';
    $('url').value = server?.url || '';
    $('timeout').value = server?.timeout || 15;
    $('toolTimeout').value = server?.tool_timeout || 120;
    $(editing ? 'url' : 'name').focus();
  }
  function readForm() {
    return {name: $('name').value.trim(), edit: editing, server: {
      url: $('url').value.trim(), transport: $('transport').value,
      timeout: Number($('timeout').value), tool_timeout: Number($('toolTimeout').value),
    }};
  }
  function render(state) {
    const list = $('list');
    list.replaceChildren();
    for (const issue of state.issues || []) list.append(el('p', issue, 'error'));
    if (!state.servers.length) {
      const empty = el('p', t('还没有连接。添加服务或导入 mcpServers 配置。', 'Add a server or import an mcpServers configuration.'), 'muted');
      empty.id = 'empty';
      list.append(empty);
    }
    for (const s of state.servers) {
      const card = el('article'), title = el('div', undefined, 'row');
      title.append(el('h2', s.name), el('span', '', 'spacer'),
        el('span', states[s.status] || s.status, 'state ' + s.status));
      const subtitle = [s.transport === 'http' ? 'Streamable HTTP' : s.transport.toUpperCase(),
        s.url || s.address, s.protocol].filter(Boolean).join('  ·  ');
      card.append(title, el('p', subtitle, 'muted'));
      if (s.error) card.append(el('p', s.error, 'error'));
      const local = s.transport === 'stdio';
      const controls = el('div', undefined, 'row');
      const act = (op, params = {}) => request(op, {name: s.name, ...params});
      if (s.enabled) controls.append(button(t('重新连接', 'Reconnect'), () => act('restart')));
      if (!local) {
        if (s.url) controls.append(button(t('编辑', 'Edit'), () => edit(s)));
        controls.append(button(s.enabled ? t('停用', 'Disable') : t('启用', 'Enable'),
          () => act('enable', {enabled: !s.enabled})));
        controls.append(el('span', '', 'spacer'), button(t('移除', 'Remove'), () => {
          if (confirm(t('移除服务 ', 'Remove server ') + s.name + '?')) act('remove');
        }, 'danger'));
      }
      card.append(controls);
      if (s.available.length && s.status === 'connected') {
        const tools = el('details', undefined, 'tools');
        tools.open = expanded.get(s.name) ?? (state.servers.length === 1 && s.available.length <= 10);
        tools.ontoggle = () => {
          if (tools.isConnected) expanded.set(s.name, tools.open);
        };
        tools.append(el('summary', t('已注册工具 ', 'Registered tools ') + s.tools.length + ' / ' + s.available.length));
        const grid = el('div', undefined, 'tool-list');
        const disabled = new Set(s.disabledTools);
        for (const name of s.available) {
          const label = el('label', undefined, 'tool');
          if (!local) {
            const box = el('input');
            box.type = 'checkbox';
            box.checked = !disabled.has(name);
            box.onchange = async () => {
              box.checked ? disabled.delete(name) : disabled.add(name);
              const ok = await act('tools', {disabledTools: [...disabled]});
              if (!ok) {
                box.checked = !box.checked;
                box.checked ? disabled.delete(name) : disabled.add(name);
              }
            };
            label.append(box);
          }
          label.append(el('code', name));
          grid.append(label);
        }
        tools.append(grid);
        card.append(tools);
      }
      list.append(card);
    }
  }
  async function request(op, params = {}, silent = false) {
    if (busy) return false;
    busy = true;
    if (!silent) {
      message(t('正在处理…', 'Working…'));
      document.querySelectorAll('button,input[type=checkbox]').forEach(b => b.disabled = true);
    }
    try {
      const reply = await boar.callAction('manage', {op, ...params});
      if (!reply.ok || !reply.view?.[0]) throw new Error(reply.message || t('操作失败', 'Request failed'));
      const state = reply.view[0];
      if (op === 'test') {
        message(t('连接成功，发现 ', 'Connected · ') + state.tools.length + t(' 个工具', ' tools') + ' · ' + state.protocol);
      } else {
        if (['save', 'import'].includes(op)) closeForms();
        const signature = JSON.stringify(state);
        if (signature !== last || !silent) render(state);
        last = signature;
        if (!silent) message();
      }
      return true;
    } catch (e) {
      if (!silent) message(e.message, true);
      return false;
    } finally {
      busy = false;
      if (!silent) document.querySelectorAll('button,input[type=checkbox]').forEach(b => b.disabled = false);
    }
  }
  $('add').onclick = () => edit();
  $('import').onclick = () => {
    closeForms();
    $('jsonForm').hidden = false;
    $('json').focus();
  };
  $('refresh').onclick = () => request('reload');
  $('editor').onsubmit = e => { e.preventDefault(); request('save', readForm()); };
  $('test').onclick = () => { if ($('editor').reportValidity()) request('test', readForm()); };
  $('jsonForm').onsubmit = e => {
    e.preventDefault();
    try {
      const {mcpServers} = JSON.parse($('json').value);
      if (!mcpServers) throw new Error();
      request('import', {mcpServers});
    } catch {
      message(t('请检查 JSON 格式，需要包含 mcpServers 对象。', 'Expected JSON with an mcpServers object.'), true);
    }
  };
  document.querySelectorAll('.cancel').forEach(b => {
    b.textContent = t('取消', 'Cancel');
    b.onclick = closeForms;
  });
  request('status');
  setInterval(() => {
    if (!document.hidden && !busy && $('editor').hidden && $('jsonForm').hidden) request('status', {}, true);
  }, 5000);
})();
