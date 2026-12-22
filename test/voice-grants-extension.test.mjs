import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VoiceGrants } from '../extension/lib/voice-grants.js';

function fakeChrome(tabs, page = () => ({})) {
  const session = {};
  let scripts = 0;
  const chrome = {
    storage: { session: {
      get: async (k) => ({ [k]: session[k] }),
      set: async (o) => { Object.assign(session, o); },
    } },
    tabs: { get: async (id) => { if (!tabs[id]) throw new Error('No tab'); return { ...tabs[id] }; } },
    scripting: { executeScript: async ({ target }) => { scripts++; return [{ result: page(target.tabId) }]; } },
  };
  return { chrome, session, tabs, scripts: () => scripts };
}

const web = (url, extra = {}) => ({ url, title: 'Quote', incognito: false, ...extra });
const pageOf = (url, text) => () => ({ url, title: 'Quote', selection: '', text });

test('only http(s) pages in normal windows can be granted', async () => {
  const f = fakeChrome({ 1: web('chrome://settings'), 2: web('https://a.example.com/x', { incognito: true }), 3: web('file:///etc/passwd'), 4: web('https://a.example.com/x?token=s3cret') });
  const g = new VoiceGrants(f.chrome);
  await assert.rejects(g.grant(1), /http and https/);
  await assert.rejects(g.grant(2), /Private windows/);
  await assert.rejects(g.grant(3), /http and https/);
  const grant = await g.grant(4);
  assert.equal(grant.origin, 'https://a.example.com');
  assert.ok(!grant.url.includes('s3cret'), 'secret query values are redacted');
  assert.equal(g.snapshot().length, 1);
});

test('a read returns bounded redacted text and never element refs or controls', async () => {
  const text = 'Total is 4200.\nAuthorization: Bearer abc.def.ghi\npassword=hunter2\n' + 'y'.repeat(9000);
  const f = fakeChrome({ 5: web('https://a.example.com/q') }, pageOf('https://a.example.com/q', text));
  const g = new VoiceGrants(f.chrome);
  const grant = await g.grant(5);
  const out = await g.read(5, grant.revision);
  assert.equal(out.__error, undefined);
  assert.ok(out.text.length <= 4000);
  assert.ok(!/hunter2|abc\.def\.ghi/.test(out.text));
  assert.deepEqual(Object.keys(out).sort(), ['capturedAt', 'revision', 'tabId', 'text', 'title', 'url']);
});

test('reads are refused for an ungranted tab or a stale revision', async () => {
  const f = fakeChrome({ 6: web('https://a.example.com/') }, pageOf('https://a.example.com/', 'hi'));
  const g = new VoiceGrants(f.chrome);
  assert.equal((await g.read(6)).__error.code, 'voice_not_granted');
  const grant = await g.grant(6);
  assert.equal((await g.read(6, grant.revision + 1)).__error.code, 'voice_stale');
  assert.equal(f.scripts(), 0, 'no script runs for a refused read');
});

test('a new origin, a closed tab, and revokeAll end the grant and notify once', async () => {
  const revoked = [];
  const f = fakeChrome({ 7: web('https://a.example.com/'), 8: web('https://b.example.com/'), 9: web('https://c.example.com/') }, pageOf('https://a.example.com/', 'hi'));
  const g = new VoiceGrants(f.chrome, { onRevoked: (id, why) => revoked.push([id, why]) });
  await g.grant(7); await g.grant(8); await g.grant(9);
  await g.handleTabUpdated(7, { url: 'https://evil.example.net/' }, {});
  await g.handleTabRemoved(8);
  await g.handleTabRemoved(8);
  assert.deepEqual(revoked, [[7, 'navigated'], [8, 'closed']]);
  await g.revokeAll('killed');
  assert.deepEqual(revoked.at(-1), [9, 'killed']);
  assert.equal(g.snapshot().length, 0);
});

test('same-origin navigation keeps the grant but retires old snapshots', async () => {
  const f = fakeChrome({ 10: web('https://a.example.com/one') });
  const g = new VoiceGrants(f.chrome);
  const before = (await g.grant(10)).revision;
  await g.handleTabUpdated(10, { url: 'https://a.example.com/two' }, {});
  assert.equal(g.has(10), true);
  assert.ok(g.snapshot()[0].revision > before);
  assert.equal((await g.read(10, before)).__error.code, 'voice_stale');
});

test('a page that changes site during the read is never returned', async () => {
  const f = fakeChrome({ 11: web('https://a.example.com/') }, tabId => {
    f.tabs[tabId] = web('https://other.example.net/');
    return { url: 'https://other.example.net/', title: 'x', selection: '', text: 'secret' };
  });
  const g = new VoiceGrants(f.chrome);
  const grant = await g.grant(11);
  const out = await g.read(11, grant.revision);
  assert.equal(out.text, undefined);
  assert.ok(out.__error);
  assert.equal(g.has(11), false);
});

test('grants survive a worker restart, and one that moved while asleep is dropped', async () => {
  const f = fakeChrome({ 12: web('https://a.example.com/'), 13: web('https://b.example.com/') });
  const first = new VoiceGrants(f.chrome);
  await first.grant(12); await first.grant(13);
  f.tabs[13] = web('https://elsewhere.example.net/');
  const revoked = [];
  const second = new VoiceGrants(f.chrome, { onRevoked: (id) => revoked.push(id) });
  await second.init();
  assert.deepEqual(second.snapshot().map((x) => x.tabId), [12]);
  assert.deepEqual(revoked, [13]);
});

test('same-origin navigation during a read is stale, never old text under a new revision', async () => {
  let g;
  const f = fakeChrome({ 14: web('https://a.example.com/one') }, tabId => {
    // The page navigates inside the origin while the script runs.
    f.tabs[tabId] = web('https://a.example.com/two');
    void g.handleTabUpdated(tabId, { url: 'https://a.example.com/two' }, {});
    return { url: 'https://a.example.com/one', title: 'old', selection: '', text: 'old page text' };
  });
  g = new VoiceGrants(f.chrome);
  const first = (await g.grant(14)).revision;
  await new Promise(r => setTimeout(r, 0));
  const out = await g.read(14, first);
  assert.equal(out.text, undefined);
  assert.equal(out.__error.code, 'voice_stale');
  assert.equal(g.has(14), true, 'the grant survives a same-origin navigation');
});
