import assert from 'node:assert/strict';
import { test } from 'node:test';
import { colorForSeat, makeGroupTitle, makeOwnerKey, redactSensitiveText } from '../src/protocol.mjs';
import { DEFAULT_SETTINGS, evaluateCall, evaluateUrl, validateSettings } from '../src/policy.mjs';

test('hard-blocked browser internal and dangerous schemes fail closed regardless of policy', () => {
  const permissive = { ...DEFAULT_SETTINGS, denyDomains: [] };
  for (const url of [
    'chrome://settings',
    'brave://extensions',
    'edge://flags',
    'chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<h1>hi</h1>',
    'view-source:https://example.com',
  ]) {
    const res = evaluateUrl(url, permissive);
    assert.equal(res.allowed, false, url);
  }
});

test('deny rules override allow rules and wildcard subdomains match apex + children', () => {
  const s = validateSettings({
    ...DEFAULT_SETTINGS,
    defaultPolicy: 'deny',
    allowDomains: ['*.example.org', 'example.com'],
    denyDomains: ['secrets.example.org', '*.1password.com'],
  });

  assert.equal(evaluateUrl('https://example.org/app', s).allowed, true);
  assert.equal(evaluateUrl('https://staging.example.org/app', s).allowed, true);
  assert.equal(evaluateUrl('https://secrets.example.org/admin', s).allowed, false);
  assert.equal(evaluateUrl('https://example.com', s).allowed, true);
  assert.equal(evaluateUrl('https://other.org', s).allowed, false);
  assert.equal(evaluateUrl('https://my.1password.com', s).allowed, false);
});

test('killSwitch and disabled settings block every tool call immediately', () => {
  const killed = { ...DEFAULT_SETTINGS, killSwitch: true };
  assert.equal(evaluateCall('browser_tabs_list', {}, killed).code, 'kill_switch_active');
  assert.equal(evaluateCall('browser_tab_open', { url: 'https://example.com' }, killed).code, 'kill_switch_active');

  const disabled = { ...DEFAULT_SETTINGS, enabled: false };
  assert.equal(evaluateCall('browser_click', { tabId: 1, ref: 'e1' }, disabled).code, 'browser_disabled');
});

test('validateSettings rejects out-of-range timeouts and group limits', () => {
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, actionTimeoutMs: 100 }), /Action timeout/);
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, maxGroups: 999 }), /Max concurrent/);
});

test('seat group helpers assign deterministic colors, compact titles, and scrub secrets', () => {
  assert.equal(colorForSeat('claude'), 'orange');
  assert.equal(colorForSeat('codex-2'), 'green');
  assert.equal(colorForSeat('agy'), 'purple');
  assert.equal(makeOwnerKey('t1', 'claude'), 't1::claude');
  assert.ok(makeGroupTitle('project-very-long-session-name-here', 'claude').length <= 36);

  const scrubbed = redactSensitiveText(
    'Authorization: Bearer secret123 Cookie: sid=abc token=xyz123 eyJaaaaaa.bbbbbb.cccccc',
  );
  assert.doesNotMatch(scrubbed, /secret123|sid=abc|xyz123|eyJaaaaaa/);
});
