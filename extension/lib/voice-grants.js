// Read-only page context for voice. The owner grants one tab from the popup.
// A grant is separate from agent tab groups and sharedTabIds: it exposes only
// redacted visible text through voice read, never controls, refs, input, or any
// agent tool. It ends on owner revoke, tab close, a new origin, the kill switch,
// or a broker disconnect, and survives service worker sleep in session storage.

import { redactText, redactUrl } from './redaction.js';

const STORAGE_KEY = 'agent_browser_voice_grants_v1';
export const VOICE_TEXT_LIMIT = 4000;

function originOf(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : '';
  } catch {
    return '';
  }
}

// Runs in the page, so it must be self-contained. innerText is rendered text:
// it leaves out hidden nodes and never includes password or input values.
function pageText(limit) {
  const body = document.body;
  const selection = String(globalThis.getSelection?.() ?? '').trim();
  return {
    title: document.title || '',
    url: location.href,
    selection: selection.slice(0, 1000),
    text: String(body?.innerText ?? '').slice(0, limit * 4),
  };
}

export class VoiceGrants {
  constructor(chromeApi, options = {}) {
    this.chrome = chromeApi;
    this.onChange = options.onChange || (() => {});
    this.onRevoked = options.onRevoked || (() => {});
    this.grants = new Map(); // tabId -> { tabId, origin, title, url, grantedAt, revision }
    this.readyPromise = null;
    this.nextRevision = 1;
  }

  init() {
    if (!this.readyPromise) this.readyPromise = this._load();
    return this.readyPromise;
  }

  async _load() {
    try {
      const stored = (await this.chrome.storage?.session?.get(STORAGE_KEY))?.[STORAGE_KEY];
      for (const g of Array.isArray(stored) ? stored : []) {
        if (!Number.isSafeInteger(g?.tabId) || !originOf(g.url)) continue;
        this.grants.set(g.tabId, g);
        this.nextRevision = Math.max(this.nextRevision, Number(g.revision) + 1 || 1);
      }
    } catch {
      // Treat a failed load as no grants: fail closed.
    }
    // A tab that closed or moved to another origin while the worker slept loses its grant.
    for (const g of [...this.grants.values()]) {
      let tab = null;
      try { tab = await this.chrome.tabs.get(g.tabId); } catch { /* closed */ }
      if (!tab || originOf(tab.url) !== g.origin) await this._revoke(g.tabId, tab ? 'navigated' : 'closed');
    }
  }

  async _persist() {
    try {
      await this.chrome.storage?.session?.set({ [STORAGE_KEY]: [...this.grants.values()] });
    } catch {
      // Memory state remains authoritative for this worker.
    }
  }

  snapshot() {
    return [...this.grants.values()].map(g => ({
      tabId: g.tabId,
      title: g.title,
      url: g.url,
      origin: g.origin,
      grantedAt: g.grantedAt,
      revision: g.revision,
    }));
  }

  has(tabId) {
    return this.grants.has(tabId);
  }

  async grant(tabId) {
    await this.init();
    const tab = await this.chrome.tabs.get(tabId);
    const origin = originOf(tab.url);
    if (!origin) throw new Error('Only http and https pages can be shared with voice.');
    if (tab.incognito) throw new Error('Private windows cannot be shared with voice.');
    const existing = this.grants.get(tabId);
    const grant = {
      tabId,
      origin,
      title: redactText(tab.title || ''),
      url: redactUrl(tab.url || ''),
      grantedAt: existing?.grantedAt ?? new Date().toISOString(),
      revision: existing && existing.origin === origin ? existing.revision : this.nextRevision++,
    };
    this.grants.set(tabId, grant);
    await this._persist();
    this.onChange();
    return grant;
  }

  async revoke(tabId, reason = 'owner') {
    await this.init();
    return this._revoke(tabId, reason);
  }

  // init() waits on this during the first load, so it must never call init() itself.
  async _revoke(tabId, reason) {
    if (!this.grants.delete(tabId)) return false;
    await this._persist();
    this.onChange();
    this.onRevoked(tabId, reason);
    return true;
  }

  async revokeAll(reason) {
    await this.init();
    for (const tabId of [...this.grants.keys()]) await this.revoke(tabId, reason);
  }

  async handleTabRemoved(tabId) {
    if (this.grants.has(tabId)) await this.revoke(tabId, 'closed');
  }

  async handleTabUpdated(tabId, changeInfo, tab) {
    const grant = this.grants.get(tabId);
    if (!grant) return;
    if (changeInfo.url !== undefined) {
      if (originOf(changeInfo.url) !== grant.origin) return this.revoke(tabId, 'navigated');
      grant.url = redactUrl(changeInfo.url);
      // Same-origin navigation is new content: older snapshots must not be reused.
      grant.revision = this.nextRevision++;
    }
    if (changeInfo.title !== undefined) grant.title = redactText(tab?.title ?? changeInfo.title ?? '');
    if (changeInfo.url !== undefined || changeInfo.title !== undefined) {
      await this._persist();
      this.onChange();
    }
  }

  /** One bounded, redacted text snapshot of a granted tab, or an __error. */
  async read(tabId, expectedRevision) {
    await this.init();
    const grant = this.grants.get(tabId);
    if (!grant) return { __error: { code: 'voice_not_granted', message: 'That tab is not shared with voice.' } };
    if (expectedRevision !== undefined && expectedRevision !== grant.revision) {
      return { __error: { code: 'voice_stale', message: 'The shared page changed. Share it again.' } };
    }
    // Copy by value: the grant object is updated in place on navigation.
    const revision = grant.revision;
    let tab;
    try { tab = await this.chrome.tabs.get(tabId); } catch {
      await this.revoke(tabId, 'closed');
      return { __error: { code: 'voice_revoked', message: 'The shared tab was closed.' } };
    }
    if (originOf(tab.url) !== grant.origin) {
      await this.revoke(tabId, 'navigated');
      return { __error: { code: 'voice_revoked', message: 'The shared tab moved to another site.' } };
    }
    let page;
    try {
      const [result] = await this.chrome.scripting.executeScript({
        target: { tabId },
        func: pageText,
        args: [VOICE_TEXT_LIMIT],
        world: 'ISOLATED',
      });
      page = result?.result;
    } catch {
      return { __error: { code: 'voice_unreadable', message: 'The shared page could not be read.' } };
    }
    // The page could have moved while the script ran: never return another origin's text.
    const after = this.grants.get(tabId);
    let latest = null;
    try { latest = await this.chrome.tabs.get(tabId); } catch { /* closed during read */ }
    if (!after || !latest || originOf(latest.url) !== grant.origin || originOf(page?.url) !== grant.origin) {
      if (after && (!latest || originOf(latest.url) !== grant.origin)) await this.revoke(tabId, 'navigated');
      return { __error: { code: 'voice_revoked', message: 'The shared page changed during the read.' } };
    }
    // Same-origin navigation during the read: the text may belong to the old page. Never label it new.
    if (after.revision !== revision) {
      return { __error: { code: 'voice_stale', message: 'The shared page changed during the read.' } };
    }
    const squash = s => redactText(String(s ?? '')).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    const selection = squash(page.selection);
    const body = squash(page.text);
    const text = (selection ? `Selected by the owner: ${selection}\n\n` : '') + body;
    return {
      tabId,
      url: redactUrl(page.url),
      title: squash(page.title).slice(0, 200),
      text: text.slice(0, VOICE_TEXT_LIMIT),
      capturedAt: new Date().toISOString(),
      revision,
    };
  }
}
