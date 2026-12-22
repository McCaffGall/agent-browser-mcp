const connStatus = document.getElementById('conn-status');
const groupsList = document.getElementById('groups-list');
const voiceTabTitle = document.getElementById('voice-tab-title');
const voiceTabSub = document.getElementById('voice-tab-sub');
const voiceShareBtn = document.getElementById('voice-share-btn');
const voiceStopBtn = document.getElementById('voice-stop-btn');
const voiceGrantsList = document.getElementById('voice-grants-list');
const wsUrlInput = document.getElementById('ws-url');
const tokenInput = document.getElementById('token-input');
const pairBtn = document.getElementById('pair-btn');
const unpairBtn = document.getElementById('unpair-btn');
const killBtn = document.getElementById('kill-btn');
const msgEl = document.getElementById('msg');

let currentActiveTabId = null;

function showMsg(text) {
  msgEl.textContent = text || '';
}

function send(message) {
  return new Promise(resolve => chrome.runtime.sendMessage(message, resolve));
}

function extractVoiceGrants(state) {
  const byId = new Map();
  const add = (tabId, meta = {}) => {
    const id = Number(tabId);
    if (!Number.isSafeInteger(id)) return;
    const prev = byId.get(id) || { tabId: id, title: '', origin: '' };
    byId.set(id, {
      tabId: id,
      title: String(meta.title || prev.title || ''),
      origin: String(meta.origin || prev.origin || ''),
    });
  };
  for (const list of [state.voiceGrants, state.voiceTabs, state.voiceSharedTabIds]) {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'number') add(item);
        else if (item && typeof item === 'object') add(item.tabId ?? item.id, item);
      }
    } else if (list && typeof list === 'object') {
      for (const [key, val] of Object.entries(list)) {
        add(val && typeof val === 'object' && val.tabId !== undefined ? val.tabId : key, val || {});
      }
    }
  }
  if (state.activeTab?.id !== undefined && (state.activeTab.voiceGranted || state.activeTab.voiceShared)) {
    add(state.activeTab.id, state.activeTab);
  }
  return [...byId.values()];
}

function renderVoice(state) {
  const activeTab = state.activeTab && Number.isSafeInteger(state.activeTab.id) ? state.activeTab : null;
  currentActiveTabId = activeTab ? activeTab.id : null;
  let isHttp = Boolean(activeTab);
  let origin = '';
  if (activeTab?.url) {
    try {
      const parsed = new URL(activeTab.url);
      isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
      origin = isHttp ? parsed.origin : '';
    } catch {
      isHttp = false;
    }
  }
  const grants = extractVoiceGrants(state);
  const activeShared = Boolean(activeTab && grants.some(g => g.tabId === activeTab.id));

  if (!activeTab) {
    voiceTabTitle.textContent = 'No active tab';
    voiceTabSub.textContent = 'Focus a web tab to share read-only text with voice.';
  } else if (activeShared) {
    voiceTabTitle.textContent = activeTab.title || origin || `Tab #${activeTab.id}`;
    voiceTabSub.textContent = `${origin ? `${origin} · ` : ''}Shared with voice (read-only)`;
  } else if (!isHttp) {
    voiceTabTitle.textContent = activeTab.title || 'Browser page';
    voiceTabSub.textContent = 'Only http/https pages can be shared with voice.';
  } else if (state.killSwitch) {
    voiceTabTitle.textContent = activeTab.title || origin || 'Current tab';
    voiceTabSub.textContent = 'Kill Switch active.';
  } else if (!state.connected) {
    voiceTabTitle.textContent = activeTab.title || origin || 'Current tab';
    voiceTabSub.textContent = 'Connect broker to share with voice.';
  } else {
    voiceTabTitle.textContent = activeTab.title || origin || 'Current tab';
    voiceTabSub.textContent = `${origin ? `${origin} · ` : ''}Read-only text only; no tab control`;
  }

  voiceShareBtn.hidden = activeShared;
  voiceShareBtn.disabled = activeShared || !activeTab || !isHttp || Boolean(state.killSwitch) || !state.connected;
  voiceStopBtn.hidden = !activeShared;
  voiceStopBtn.disabled = !activeShared;

  const otherGrants = grants.filter(g => g.tabId !== currentActiveTabId);
  voiceGrantsList.replaceChildren();
  voiceGrantsList.hidden = otherGrants.length === 0;
  for (const grant of otherGrants) {
    const row = document.createElement('div');
    row.className = 'group-row';

    const meta = document.createElement('div');
    meta.className = 'group-meta';
    const title = document.createElement('div');
    title.className = 'group-title';
    title.textContent = grant.title || grant.origin || `Tab #${grant.tabId}`;
    const sub = document.createElement('div');
    sub.className = 'group-sub';
    sub.textContent = `${grant.origin ? `${grant.origin} · ` : ''}Shared with voice (read-only)`;
    meta.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'group-actions';
    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'btn danger small';
    stopBtn.textContent = 'Stop voice sharing';
    stopBtn.addEventListener('click', async () => {
      stopBtn.disabled = true;
      const res = await send({ type: 'voice_revoke', tabId: grant.tabId });
      if (res && res.ok === false) showMsg(res.error || 'Failed to stop voice sharing.');
      else showMsg('Stopped voice sharing.');
      await refresh();
    });
    actions.appendChild(stopBtn);

    row.append(meta, actions);
    voiceGrantsList.appendChild(row);
  }
}

function renderGroups(state) {
  groupsList.replaceChildren();
  if (!state.groups || state.groups.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'group-sub';
    empty.textContent = 'No active agent tab groups.';
    groupsList.appendChild(empty);
    return;
  }

  for (const g of state.groups) {
    const row = document.createElement('div');
    row.className = 'group-row';

    const meta = document.createElement('div');
    meta.className = 'group-meta';
    const title = document.createElement('div');
    title.className = 'group-title';
    title.textContent = `${g.title} (${g.color})`;
    const sub = document.createElement('div');
    sub.className = 'group-sub';
    sub.textContent = `${g.tabs.length} tab(s) · ${g.seat}`;
    meta.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'group-actions';

    if (state.activeTab?.id && !g.tabs.some(t => t.tabId === state.activeTab.id)) {
      const shareBtn = document.createElement('button');
      shareBtn.type = 'button';
      shareBtn.className = 'btn small';
      shareBtn.textContent = 'Share tab';
      shareBtn.addEventListener('click', async () => {
        await send({ type: 'share_tab', ownerKey: g.ownerKey, tabId: state.activeTab.id });
        await refresh();
      });
      actions.appendChild(shareBtn);
    }

    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'btn danger small';
    stopBtn.textContent = 'Stop';
    stopBtn.addEventListener('click', async () => {
      await send({ type: 'stop_group', ownerKey: g.ownerKey });
      await refresh();
    });
    actions.appendChild(stopBtn);

    row.append(meta, actions);
    groupsList.appendChild(row);
  }
}

async function refresh() {
  const state = await send({ type: 'get_state' });
  if (!state) return;
  wsUrlInput.value = wsUrlInput.value || state.wsUrl;
  if (state.killSwitch) {
    connStatus.textContent = 'Kill Switch active (agents blocked)';
    connStatus.className = 'status bad';
  } else if (state.connected) {
    let label = 'Connected';
    try {
      if (state.wsUrl) label = `Connected · ${new URL(state.wsUrl).host}`;
    } catch {
      label = 'Connected';
    }
    connStatus.textContent = label;
    connStatus.className = 'status ok';
  } else if (state.paired) {
    connStatus.textContent = 'Paired · waiting for broker';
    connStatus.className = 'status';
  } else {
    connStatus.textContent = 'Not paired';
    connStatus.className = 'status bad';
  }
  renderVoice(state);
  renderGroups(state);
}

voiceShareBtn.addEventListener('click', async () => {
  if (!Number.isSafeInteger(currentActiveTabId)) return;
  voiceShareBtn.disabled = true;
  const res = await send({ type: 'voice_grant', tabId: currentActiveTabId });
  if (res && res.ok === false) showMsg(res.error || 'Failed to share tab with voice.');
  else showMsg('Shared tab with voice (read-only).');
  await refresh();
});

voiceStopBtn.addEventListener('click', async () => {
  if (!Number.isSafeInteger(currentActiveTabId)) return;
  voiceStopBtn.disabled = true;
  const res = await send({ type: 'voice_revoke', tabId: currentActiveTabId });
  if (res && res.ok === false) showMsg(res.error || 'Failed to stop voice sharing.');
  else showMsg('Stopped voice sharing.');
  await refresh();
});

pairBtn.addEventListener('click', async () => {
  let wsUrl = wsUrlInput.value.trim();
  let token = tokenInput.value.trim();
  if (token.startsWith('{')) {
    try {
      const parsed = JSON.parse(token);
      if (parsed.wsUrl) wsUrl = String(parsed.wsUrl);
      if (parsed.token) token = String(parsed.token);
      wsUrlInput.value = wsUrl;
    } catch {
      showMsg('Invalid JSON payload.');
      return;
    }
  }
  const res = await send({ type: 'pair', wsUrl, token });
  if (!res?.ok) {
    showMsg(res?.error || 'Failed to save pairing.');
    return;
  }
  tokenInput.value = '';
  showMsg('Saved. Connecting...');
  setTimeout(refresh, 400);
});

unpairBtn.addEventListener('click', async () => {
  await send({ type: 'disconnect' });
  showMsg('Unpaired.');
  await refresh();
});

killBtn.addEventListener('click', async () => {
  await send({ type: 'kill_all', closeTabs: false });
  showMsg('Stopped all active agent groups.');
  await refresh();
});

void refresh();
