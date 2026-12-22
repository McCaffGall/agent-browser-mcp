// Token-optimized semantic summaries for browser tool outputs. The raw payload
// lives in an artifact file; these functions turn it into the few numbers and
// findings an agent actually needs.

import { redactSensitiveText, } from './protocol.mjs';

const isRecord = (v) =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round = (v, digits = 0) => {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};

/**
 * Redact every string value in a JSON-like value. Redacting the serialized text
 * instead could let a header pattern swallow the rest of a line and break JSON.
 */
const SECRET_KEY = /^(access_token|refresh_token|id_token|api[_-]?key|token|password|passwd|secret|client_secret|auth|authorization|cookie|set-cookie|x-api-key)$/i;

export function redactDeep(value, depth = 0) {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 64) return '[redacted: nested too deep]';
  if (Array.isArray(value)) return value.map(v => redactDeep(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    // A key/value pair loses its "password: ..." context once split, so redact by key too.
    const key = redactSensitiveText(k);
    out[key] = SECRET_KEY.test(k) && v !== null && v !== '' && typeof v !== 'boolean' ? '[redacted]' : redactDeep(v, depth + 1);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Performance trace

/** Parse raw trace JSON: either {traceEvents:[...]} or a bare event array. */
export function parseTraceEvents(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Streamed array traces are sometimes not closed; try to repair the tail.
    const trimmed = raw.trim().replace(/,\s*$/, '');
    try { parsed = JSON.parse(trimmed.endsWith(']') ? trimmed : `${trimmed}]`); } catch { return []; }
  }
  const events = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.traceEvents) ? parsed.traceEvents : [];
  return events.filter(isRecord);
}

const rate = (v, good, poor) =>
  v === null ? null : v <= good ? 'good' : v <= poor ? 'needs-improvement' : 'poor';

function mainThread(events) {
  const named = events.find(e => e.ph === 'M' && e.name === 'thread_name' && isRecord(e.args) && e.args.name === 'CrRendererMain');
  return named && typeof named.pid === 'number' && typeof named.tid === 'number' ? { pid: named.pid, tid: named.tid } : null;
}

function bottleneckLabel(e) {
  const data = isRecord(e.args?.data) ? (e.args.data) : {};
  const url = typeof data.url === 'string' && data.url ? shortUrl(data.url) : '';
  switch (e.name) {
    case 'EvaluateScript':
    case 'v8.compile':
    case 'FunctionCall':
      return `Script ${url || (typeof data.functionName === 'string' && data.functionName) || '(anonymous)'}`;
    case 'Layout':
      return 'Layout';
    case 'UpdateLayoutTree':
    case 'RecalculateStyles':
      return 'Style recalculation';
    case 'Paint':
    case 'PaintImage':
      return 'Paint';
    case 'ParseHTML':
      return 'HTML parsing';
    case 'GCEvent':
    case 'MajorGC':
    case 'MinorGC':
    case 'V8.GCScavenger':
      return 'Garbage collection';
    default:
      return null;
  }
}

function shortUrl(u) {
  try {
    const p = new URL(u);
    const file = p.pathname.split('/').filter(Boolean).pop() ?? '';
    return `${p.hostname}/${file}`.slice(0, 80);
  } catch {
    return u.slice(0, 80);
  }
}

/**
 * Summarize trace events, preferring vitals the extension measured in-page
 * (web-vitals style observers) and filling gaps from trace events.
 */
export function summarizeTrace(
  events,
  extension = {},
) {
  const ext = isRecord(extension.vitals) ? extension.vitals : {};
  const main = mainThread(events);
  const onMain = (e) => !main || (e.pid === main.pid && e.tid === main.tid);

  // LCP from the trace: last candidate relative to navigationStart.
  let traceLcp = null;
  const navStart = events.filter(e => e.name === 'navigationStart' && typeof e.ts === 'number').pop();
  const lcpCandidates = events.filter(e => e.name === 'largestContentfulPaint::Candidate' && typeof e.ts === 'number');
  if (navStart && lcpCandidates.length) traceLcp = (lcpCandidates[lcpCandidates.length - 1].ts - navStart.ts) / 1000;

  let traceCls = null;
  for (const e of events) {
    if (e.name !== 'LayoutShift') continue;
    const data = isRecord(e.args?.data) ? (e.args.data) : {};
    if (data.had_recent_input === true) continue;
    const delta = num(data.weighted_score_delta) ?? num(data.score) ?? 0;
    traceCls = (traceCls ?? 0) + delta;
  }

  let traceInp = null;
  for (const e of events) {
    if (e.name !== 'EventTiming') continue;
    const data = isRecord(e.args?.data) ? (e.args.data) : {};
    const interactionId = num(data.interactionId) ?? 0;
    const duration = num(data.duration);
    if (interactionId > 0 && duration !== null) traceInp = Math.max(traceInp ?? 0, duration);
  }

  const longTaskDurations = [];
  const buckets = new Map();
  for (const e of events) {
    if (e.ph !== 'X' || typeof e.dur !== 'number' || !onMain(e)) continue;
    const ms = e.dur / 1000;
    if (e.name === 'RunTask' && ms > 50) longTaskDurations.push(ms);
    const label = bottleneckLabel(e);
    if (label) {
      const b = buckets.get(label) ?? { totalMs: 0, count: 0 };
      b.totalMs += ms;
      b.count += 1;
      buckets.set(label, b);
    }
  }
  if (longTaskDurations.length === 0 && Array.isArray(extension.longTasks)) {
    for (const t of extension.longTasks) {
      const d = isRecord(t) ? num(t.durationMs) : null;
      if (d !== null && d > 50) longTaskDurations.push(d);
    }
  }

  const vitals = {
    lcpMs: num(ext.lcpMs) ?? (traceLcp !== null ? round(traceLcp) : null),
    cls: num(ext.cls) ?? (traceCls !== null ? round(traceCls, 3) : null),
    inpMs: num(ext.inpMs) ?? traceInp,
    fcpMs: num(ext.fcpMs),
    ttfbMs: num(ext.ttfbMs),
    totalBlockingTimeMs:
      num(ext.totalBlockingTimeMs) ?? (longTaskDurations.length ? round(longTaskDurations.reduce((a, d) => a + d - 50, 0)) : null),
  };

  const ratings = {};
  const r = (k, v) => { if (v) ratings[k] = v; };
  r('lcp', rate(vitals.lcpMs, 2500, 4000));
  r('cls', rate(vitals.cls, 0.1, 0.25));
  r('inp', rate(vitals.inpMs, 200, 500));
  r('tbt', rate(vitals.totalBlockingTimeMs ?? null, 200, 600));

  const bottlenecks = [...buckets.entries()]
    .map(([label, b]) => ({ label, totalMs: round(b.totalMs, 1), count: b.count }))
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, 5);

  const longTasks = {
    count: longTaskDurations.length,
    totalMs: round(longTaskDurations.reduce((a, d) => a + d, 0)),
    longestMs: round(longTaskDurations.length ? Math.max(...longTaskDurations) : 0),
  };

  const insights = [];
  if (ratings.lcp && ratings.lcp !== 'good') insights.push(`LCP is ${vitals.lcpMs} ms (${ratings.lcp}); target <= 2500 ms. Check the hero image/text request and render-blocking resources.`);
  if (ratings.cls && ratings.cls !== 'good') insights.push(`CLS is ${vitals.cls} (${ratings.cls}); reserve space for images, ads and late-loading content.`);
  if (ratings.inp && ratings.inp !== 'good') insights.push(`INP is ${vitals.inpMs} ms (${ratings.inp}); break up long event handlers.`);
  if (longTasks.count > 0) insights.push(`${longTasks.count} long task(s) blocked the main thread for ${longTasks.totalMs} ms (longest ${longTasks.longestMs} ms).`);
  if (bottlenecks[0]) insights.push(`Top main-thread cost: ${bottlenecks[0].label} (${bottlenecks[0].totalMs} ms over ${bottlenecks[0].count} event(s)).`);
  if (insights.length === 0) insights.push('No Core Web Vitals problems detected in this trace.');
  if (vitals.inpMs === null) insights.push('INP needs a user interaction during the trace; click or type while tracing to measure it.');

  return {
    engine: typeof extension.engine === 'string' ? extension.engine : 'tracing',
    durationMs: num(extension.durationMs),
    vitals,
    ratings,
    longTasks,
    bottlenecks,
    eventCount: events.length,
    insights,
  };
}

// ---------------------------------------------------------------------------
// Heap snapshot / heap census

/** Summarize a raw V8 .heapsnapshot JSON or the extension's performance-query census document. */
export function summarizeHeap(raw, extension = {}, top = 15) {
  let doc;
  try { doc = JSON.parse(raw); } catch { doc = null; }
  const used = num(extension.jsHeapUsedBytes);
  const total = num(extension.jsHeapTotalBytes);

  if (isRecord(doc) && isRecord(doc.snapshot) && Array.isArray(doc.nodes) && Array.isArray(doc.strings)) {
    return { ...summarizeV8Snapshot(doc, top), jsHeapUsedBytes: used, jsHeapTotalBytes: total };
  }

  const census = isRecord(doc) && Array.isArray(doc.constructors) ? doc.constructors
    : Array.isArray(extension.topConstructors) ? extension.topConstructors : [];
  const metrics = isRecord(doc) && isRecord(doc.metrics) ? doc.metrics : isRecord(extension.metrics) ? extension.metrics : {};
  const constructors = census
    .filter(isRecord)
    .map(c => ({ name: String(c.name ?? '?'), count: num(c.count) ?? 0 }))
    .sort((a, b) => b.count - a.count)
    .slice(0, top);
  return {
    engine: (isRecord(doc) && doc.engine === 'performance-query') || extension.engine === 'performance-query' ? 'performance-query' : 'unknown',
    // The extension emits jsHeapUsedBytes/jsHeapTotalBytes/domNodes; raw CDP names are a fallback.
    jsHeapUsedBytes: used ?? num(metrics.jsHeapUsedBytes) ?? num(metrics.JSHeapUsedSize),
    jsHeapTotalBytes: total ?? num(metrics.jsHeapTotalBytes) ?? num(metrics.JSHeapTotalSize),
    nodeCount: num(metrics.domNodes) ?? num(metrics.Nodes),
    detachedDomNodes: null,
    topConstructors: constructors,
    note: 'Chrome blocks V8 heap snapshots for extensions; this is a live object census (counts, not retained sizes).',
  };
}

function summarizeV8Snapshot(doc, top) {
  const meta = isRecord((doc.snapshot).meta) ? ((doc.snapshot).meta) : {};
  const fields = Array.isArray(meta.node_fields) ? (meta.node_fields) : [];
  const nodeTypes = Array.isArray(meta.node_types) && Array.isArray((meta.node_types)[0]) ? ((meta.node_types)[0]) : [];
  const nodes = doc.nodes;
  const strings = doc.strings;
  const width = fields.length || 1;
  const iType = fields.indexOf('type');
  const iName = fields.indexOf('name');
  const iSize = fields.indexOf('self_size');
  const iDetached = fields.indexOf('detachedness');
  const groups = new Map();
  let detached = 0;
  let nodeCount = 0;
  for (let i = 0; i + width <= nodes.length; i += width) {
    nodeCount += 1;
    const type = nodeTypes[nodes[i + iType]] ?? 'unknown';
    if (type === 'hidden' || type === 'synthetic') continue;
    const name = strings[nodes[i + iName]] ?? '';
    const key = type === 'object' || type === 'native' ? name || '(anonymous)' : `(${type})`;
    if ((iDetached >= 0 && nodes[i + iDetached] === 2) || (type === 'native' && name.startsWith('Detached '))) detached += 1;
    const g = groups.get(key) ?? { count: 0, selfBytes: 0 };
    g.count += 1;
    g.selfBytes += iSize >= 0 ? nodes[i + iSize] : 0;
    groups.set(key, g);
  }
  const topConstructors = [...groups.entries()]
    .map(([name, g]) => ({ name: name.slice(0, 80), count: g.count, selfBytes: g.selfBytes }))
    .sort((a, b) => b.selfBytes - a.selfBytes)
    .slice(0, top);
  return { engine: 'heap-profiler', nodeCount, detachedDomNodes: detached, topConstructors };
}

// ---------------------------------------------------------------------------
// CDP audit scorecard

export function scoreAudit(data, topN = 10) {
  const checks = (Array.isArray(data.checks) ? data.checks : []).filter(isRecord);
  const per = new Map();
  for (const c of checks) {
    const w = Math.max(1, Math.min(10, Number(c.weight) || 1));
    const p = per.get(c.category) ?? { got: 0, max: 0 };
    p.max += w;
    if (c.pass) p.got += w;
    per.set(c.category, p);
  }
  const scores = {};
  for (const [cat, p] of per) scores[cat] = p.max ? Math.round((100 * p.got) / p.max) : 100;
  const failing = checks.filter(c => !c.pass).sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0));
  return {
    engine: 'cdp-audit',
    url: typeof data.url === 'string' ? data.url : '',
    scores,
    passed: checks.length - failing.length,
    failed: failing.length,
    topFixes: failing.slice(0, topN).map(c => ({
      category: c.category,
      id: c.id,
      title: c.title,
      ...(c.fix ? { fix: c.fix } : {}),
      ...(Array.isArray(c.items) && c.items.length ? { items: c.items.slice(0, 5).map(s => String(s).slice(0, 160)) } : {}),
    })),
  };
}

// ---------------------------------------------------------------------------
// Console / network logs

export function summarizeConsole(entries) {
  const byLevel = {};
  const errors = [];
  for (const e of entries.filter(isRecord)) {
    const level = typeof e.level === 'string' ? e.level : 'log';
    byLevel[level] = (byLevel[level] ?? 0) + 1;
    if ((level === 'error' || level === 'assert') && typeof e.text === 'string') errors.push(e.text.slice(0, 200));
  }
  return { total: entries.length, byLevel, recentErrors: errors.slice(-5) };
}

export function summarizeNetwork(entries) {
  const byStatus = {};
  const failed = [];
  for (const e of entries.filter(isRecord)) {
    const status = num(e.status);
    const bucket = status === null ? (e.error ? 'failed' : 'pending') : `${Math.floor(status / 100)}xx`;
    byStatus[bucket] = (byStatus[bucket] ?? 0) + 1;
    if (e.error || (status !== null && status >= 400)) {
      failed.push({
        method: String(e.method ?? 'GET'),
        url: String(e.url ?? '').slice(0, 160),
        status,
        error: typeof e.error === 'string' ? e.error.slice(0, 120) : null,
      });
    }
  }
  return { total: entries.length, byStatus, failed: failed.slice(-10) };
}
