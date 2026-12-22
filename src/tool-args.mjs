// Validation and preset resolution for the DevTools browser tools. The
// extension only ever receives concrete, normalized argument shapes.

import crypto from 'node:crypto';
import { evaluateUrl } from './policy.mjs';

export class ToolArgError extends Error {
  code = 'bad_request';
}

const isRecord = (v) =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const MOBILE_UA_IOS =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const MOBILE_UA_ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const TABLET_UA_IPAD =
  'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

export const DEVICE_PRESETS = {
  'iphone-15': { viewport: { width: 393, height: 852, deviceScaleFactor: 3, mobile: true, hasTouch: true }, userAgent: MOBILE_UA_IOS },
  'iphone-se': { viewport: { width: 375, height: 667, deviceScaleFactor: 2, mobile: true, hasTouch: true }, userAgent: MOBILE_UA_IOS },
  'pixel-8': { viewport: { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true, hasTouch: true }, userAgent: MOBILE_UA_ANDROID },
  ipad: { viewport: { width: 820, height: 1180, deviceScaleFactor: 2, mobile: true, hasTouch: true }, userAgent: TABLET_UA_IPAD },
  laptop: { viewport: { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false, hasTouch: false } },
  desktop: { viewport: { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false, hasTouch: false } },
};

const kbps = (n) => Math.round((n * 1000) / 8);

/** Bytes/second throughput + latency (ms), matching Chrome DevTools' throttling presets. */
export const NETWORK_PRESETS = {
  none: null,
  offline: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
  'slow-3g': { offline: false, latency: 2000, downloadThroughput: kbps(400), uploadThroughput: kbps(400) },
  'fast-3g': { offline: false, latency: 563, downloadThroughput: kbps(1440), uploadThroughput: kbps(675) },
  'slow-4g': { offline: false, latency: 150, downloadThroughput: kbps(1600), uploadThroughput: kbps(750) },
  'fast-4g': { offline: false, latency: 60, downloadThroughput: kbps(9000), uploadThroughput: kbps(1500) },
};

const numIn = (v, min, max, label) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new ToolArgError(`${label} must be a number between ${min} and ${max}.`);
  return n;
};

export function normalizeEmulate(tabId, args) {
  if (args.reset === true) return { tabId, reset: true };
  const out = { tabId };
  const presetName = typeof args.device === 'string' ? args.device : typeof args.preset === 'string' ? args.preset : '';
  if (presetName) {
    const preset = DEVICE_PRESETS[presetName.trim().toLowerCase()];
    if (!preset) throw new ToolArgError(`Unknown device preset "${presetName}". Use one of: ${Object.keys(DEVICE_PRESETS).join(', ')}.`);
    out.viewport = { ...preset.viewport };
    if (preset.userAgent) out.userAgent = preset.userAgent;
  }
  if (isRecord(args.viewport)) {
    const v = args.viewport;
    const base = out.viewport ?? { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false, hasTouch: false };
    out.viewport = {
      width: v.width !== undefined ? Math.round(numIn(v.width, 200, 7680, 'viewport.width')) : base.width,
      height: v.height !== undefined ? Math.round(numIn(v.height, 200, 4320, 'viewport.height')) : base.height,
      deviceScaleFactor: v.deviceScaleFactor !== undefined ? numIn(v.deviceScaleFactor, 0.5, 4, 'viewport.deviceScaleFactor') : base.deviceScaleFactor,
      mobile: v.mobile !== undefined ? v.mobile === true : base.mobile,
      hasTouch: v.hasTouch !== undefined ? v.hasTouch === true : base.hasTouch,
    };
  }
  if (args.userAgent !== undefined) {
    if (typeof args.userAgent !== 'string' || !args.userAgent.trim() || args.userAgent.length > 512) {
      throw new ToolArgError('userAgent must be a non-empty string up to 512 characters.');
    }
    out.userAgent = args.userAgent.trim();
  }
  if (args.geolocation !== undefined) {
    if (!isRecord(args.geolocation)) throw new ToolArgError('geolocation must be {latitude, longitude, accuracy?}.');
    const g = args.geolocation;
    out.geolocation = {
      latitude: numIn(g.latitude, -90, 90, 'geolocation.latitude'),
      longitude: numIn(g.longitude, -180, 180, 'geolocation.longitude'),
      accuracy: g.accuracy !== undefined ? numIn(g.accuracy, 0, 100_000, 'geolocation.accuracy') : 100,
    };
  }
  if (args.network !== undefined) {
    if (typeof args.network === 'string') {
      const key = args.network.trim().toLowerCase();
      if (!(key in NETWORK_PRESETS)) {
        throw new ToolArgError(`Unknown network preset "${args.network}". Use one of: ${Object.keys(NETWORK_PRESETS).join(', ')}.`);
      }
      out.network = NETWORK_PRESETS[key];
    } else if (args.network === null) {
      out.network = null;
    } else if (isRecord(args.network)) {
      const n = args.network;
      out.network = {
        offline: n.offline === true,
        latency: numIn(n.latency ?? 0, 0, 60_000, 'network.latency'),
        downloadThroughput: numIn(n.downloadThroughput ?? -1, -1, 1e10, 'network.downloadThroughput'),
        uploadThroughput: numIn(n.uploadThroughput ?? -1, -1, 1e10, 'network.uploadThroughput'),
      };
    } else {
      throw new ToolArgError('network must be a preset name, null, or {offline, latency, downloadThroughput, uploadThroughput}.');
    }
  }
  if (args.cpuThrottlingRate !== undefined) out.cpuThrottlingRate = numIn(args.cpuThrottlingRate, 1, 20, 'cpuThrottlingRate');
  if (Object.keys(out).length === 1) {
    throw new ToolArgError('browser_emulate needs device, viewport, userAgent, geolocation, network, cpuThrottlingRate, or reset:true.');
  }
  return out;
}

export const MAX_MOCK_RULES = 50;
export const MAX_MOCK_WILDCARDS = 8;
// Literal scheme + literal host + "/" (or end). No * or ? may appear before the path:
// the glob's * also matches "/" and ? matches any character, so either would let a
// pattern reach a host other than the one the policy check saw.
const MOCK_HOST = /^https?:\/\/([A-Za-z0-9.-]+(?::\d{1,5})?)(?:\/|$)/;

/**
 * Mock rules must name one exact host that the site policy allows: a wildcard
 * host could stub responses for a denied site the page then talks to.
 */
export function checkMockHosts(rules, settings) {
  for (const rule of rules) {
    const host = MOCK_HOST.exec(rule.urlPattern)?.[1];
    if (!host || /\.(?::|$)/.test(host) || host.startsWith('.')) {
      return { code: 'bad_request', message: `urlPattern "${rule.urlPattern}" must start with http(s):// and an exact host followed by /, e.g. https://api.example.com/v1/*` };
    }
    const check = evaluateUrl(`https://${host}/`, settings);
    if (!check.allowed) return { code: 'policy_blocked', message: `Mock rule host ${host} is blocked by the browser site policy: ${check.reason ?? 'denied'}` };
  }
  return null;
}
export const MAX_MOCK_BODY_BYTES = 1024 * 1024;
const BLOCKED_PATTERN_SCHEMES = /^(?:chrome|chrome-extension|brave|edge|devtools|view-source|file|javascript|data|blob):/i;
const FAIL_REASONS = new Set([
  'Failed', 'Aborted', 'TimedOut', 'AccessDenied', 'ConnectionClosed', 'ConnectionReset', 'ConnectionRefused',
  'ConnectionAborted', 'ConnectionFailed', 'NameNotResolved', 'InternetDisconnected', 'AddressUnreachable',
  'BlockedByClient', 'BlockedByResponse',
]);

export function normalizeMockNetwork(
  tabId,
  args,
) {
  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : 'list';
  if (action === 'list') return { tabId, action };
  if (action === 'clear') {
    if (args.ruleIds === undefined) return { tabId, action };
    if (!Array.isArray(args.ruleIds) || !args.ruleIds.every(id => typeof id === 'string')) {
      throw new ToolArgError('ruleIds must be an array of rule id strings.');
    }
    return { tabId, action, ruleIds: (args.ruleIds).slice(0, MAX_MOCK_RULES) };
  }
  if (action !== 'add') throw new ToolArgError('browser_mock_network action must be add, list, or clear.');
  const raw = Array.isArray(args.rules) ? args.rules : isRecord(args.rule) ? [args.rule] : [];
  if (raw.length === 0) throw new ToolArgError('browser_mock_network add requires rules: [{urlPattern, status?, body?, ...}].');
  if (raw.length > MAX_MOCK_RULES) throw new ToolArgError(`At most ${MAX_MOCK_RULES} mock rules per tab.`);
  const rules = raw.map((r, i) => {
    if (!isRecord(r)) throw new ToolArgError(`rules[${i}] must be an object.`);
    const urlPattern = typeof r.urlPattern === 'string' ? r.urlPattern.trim() : '';
    if (!urlPattern || urlPattern.length > 2048) throw new ToolArgError(`rules[${i}].urlPattern is required (max 2048 chars).`);
    if (BLOCKED_PATTERN_SCHEMES.test(urlPattern)) throw new ToolArgError(`rules[${i}].urlPattern targets a blocked scheme.`);
    if ((urlPattern.match(/\*/g) ?? []).length > MAX_MOCK_WILDCARDS) {
      throw new ToolArgError(`rules[${i}].urlPattern may use at most ${MAX_MOCK_WILDCARDS} * wildcards.`);
    }
    const headers = {};
    if (r.headers !== undefined) {
      if (!isRecord(r.headers)) throw new ToolArgError(`rules[${i}].headers must be an object of strings.`);
      for (const [k, v] of Object.entries(r.headers).slice(0, 50)) headers[String(k).slice(0, 200)] = String(v).slice(0, 4096);
    }
    let body = '';
    let bodyEncoding = r.bodyEncoding === 'base64' ? 'base64' : 'utf8';
    if (typeof r.body === 'string') {
      body = r.body;
    } else if (r.body !== undefined && r.body !== null) {
      body = JSON.stringify(r.body);
      bodyEncoding = 'utf8';
      if (!Object.keys(headers).some(h => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
    }
    const bodyBytes = bodyEncoding === 'base64' ? Math.floor((body.length * 3) / 4) : Buffer.byteLength(body, 'utf8');
    if (bodyBytes > MAX_MOCK_BODY_BYTES) throw new ToolArgError(`rules[${i}].body exceeds ${MAX_MOCK_BODY_BYTES} bytes.`);
    const rule = {
      id: typeof r.id === 'string' && r.id.trim() ? r.id.trim().slice(0, 64) : `mock-${crypto.randomUUID().slice(0, 8)}`,
      urlPattern,
      status: r.status !== undefined ? Math.round(numIn(r.status, 100, 599, `rules[${i}].status`)) : 200,
      headers,
      body,
      bodyEncoding,
    };
    if (typeof r.method === 'string' && r.method.trim()) rule.method = r.method.trim().toUpperCase().slice(0, 16);
    if (r.delayMs !== undefined) rule.delayMs = Math.round(numIn(r.delayMs, 0, 30_000, `rules[${i}].delayMs`));
    if (r.failReason !== undefined) {
      if (typeof r.failReason !== 'string' || !FAIL_REASONS.has(r.failReason)) {
        throw new ToolArgError(`rules[${i}].failReason must be one of: ${[...FAIL_REASONS].join(', ')}.`);
      }
      rule.failReason = r.failReason;
    }
    if (r.times !== undefined) rule.times = Math.round(numIn(r.times, 1, 10_000, `rules[${i}].times`));
    return rule;
  });
  return { tabId, action, rules };
}

export function normalizePerfTrace(tabId, args) {
  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
  if (action !== 'start' && action !== 'stop') throw new ToolArgError('browser_perf_trace action must be "start" or "stop".');
  return action === 'start' ? { tabId, action, reload: args.reload === true } : { tabId, action };
}

const AUDIT_CATEGORIES = ['accessibility', 'seo', 'best-practices', 'performance'];

export function normalizeAudit(tabId, args) {
  if (args.categories === undefined) return { tabId, categories: [...AUDIT_CATEGORIES] };
  const list = Array.isArray(args.categories) ? args.categories : typeof args.categories === 'string' ? args.categories.split(',') : null;
  if (!list) throw new ToolArgError('categories must be a list of accessibility, seo, best-practices, performance.');
  const cats = [...new Set(list.map(c => String(c).trim().toLowerCase()))];
  const bad = cats.filter(c => !AUDIT_CATEGORIES.includes(c));
  if (bad.length || cats.length === 0) throw new ToolArgError(`Unknown audit categories: ${bad.join(', ') || '(none)'}. Use ${AUDIT_CATEGORIES.join(', ')}.`);
  return { tabId, categories: cats };
}

/** Broker-side options every tool may carry; stripped before dispatch to the extension. */

export function extractCallOptions(args) {
  const opts = { inline: args.inline === true };
  if (typeof args.outPath === 'string' && args.outPath.trim()) opts.outPath = args.outPath.trim();
  if (args.timeoutMs !== undefined) opts.timeoutMs = Math.round(numIn(args.timeoutMs, 1000, 120_000, 'timeoutMs'));
  delete args.outPath;
  delete args.inline;
  delete args.timeoutMs;
  return opts;
}

/** Tools that do heavier DevTools work get a longer default timeout. */
export const HEAVY_TOOL_TIMEOUT_MS = 60_000;
export const HEAVY_TOOLS = new Set(['browser_perf_trace', 'browser_heapsnapshot', 'browser_lighthouse']);
