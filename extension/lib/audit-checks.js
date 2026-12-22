// Structured CDP-based audit checks (accessibility, SEO, best-practices, performance)
// executed inside the target tab via chrome.debugger. Returns raw AuditCheck facts
// matching v2/shared/browser.ts so the Relay Deck broker can score, rank, and save
// the full scorecard to disk (engine: "cdp-audit").

import { redactText, redactUrl } from './redaction.js';

export const ALL_AUDIT_CATEGORIES = ['accessibility', 'seo', 'best-practices', 'performance'];

function normalizeCategories(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [...ALL_AUDIT_CATEGORIES];
  const valid = new Set(ALL_AUDIT_CATEGORIES);
  const picked = [];
  for (const item of raw) {
    const k = String(item || '').trim().toLowerCase();
    if (valid.has(k) && !picked.includes(k)) picked.push(k);
  }
  return picked.length > 0 ? picked : [...ALL_AUDIT_CATEGORIES];
}

// Self-contained DOM inspection function evaluated inside the target page.
// Never reads passwords, cookies, localStorage, or auth headers.
const DOM_AUDIT_FN = () => {
  const isVisible = el => {
    try {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch {
      return false;
    }
  };

  const describeEl = el => {
    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : '';
    const cls =
      typeof el.className === 'string' && el.className.trim()
        ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
        : '';
    return `${tag}${id}${cls}`.slice(0, 80);
  };

  const hasAccessibleName = el => {
    const ariaLabel = (el.getAttribute('aria-label') || '').trim();
    if (ariaLabel) return true;
    const labelledBy = (el.getAttribute('aria-labelledby') || '').trim();
    if (labelledBy) {
      for (const id of labelledBy.split(/\s+/)) {
        const ref = document.getElementById(id);
        if (ref && (ref.innerText || ref.textContent || '').trim()) return true;
      }
    }
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (text) return true;
    const title = (el.getAttribute('title') || '').trim();
    if (title) return true;
    const imgAlt = el.querySelector('img[alt]:not([alt=""])');
    if (imgAlt) return true;
    const svgTitle = el.querySelector('svg title');
    if (svgTitle && (svgTitle.textContent || '').trim()) return true;
    return false;
  };

  const htmlLang = (document.documentElement?.getAttribute('lang') || '').trim();
  const title = (document.title || '').trim();
  const metaDesc = (document.querySelector('meta[name="description" i]')?.getAttribute('content') || '').trim();
  const metaViewport = (document.querySelector('meta[name="viewport" i]')?.getAttribute('content') || '').trim();
  const metaRobots = (document.querySelector('meta[name="robots" i]')?.getAttribute('content') || '').trim();
  const canonical = (document.querySelector('link[rel="canonical" i]')?.getAttribute('href') || '').trim();
  const hasDoctype = document.compatMode === 'CSS1Compat' && Boolean(document.doctype);
  const charset = (document.characterSet || '').toUpperCase();

  // Images missing alt attribute
  const missingAlt = [];
  const unsizedImages = [];
  for (const img of document.querySelectorAll('img')) {
    if (!isVisible(img)) continue;
    if (!img.hasAttribute('alt')) {
      if (missingAlt.length < 5) missingAlt.push(describeEl(img));
    }
    const hasDims =
      (img.hasAttribute('width') && img.hasAttribute('height')) ||
      (window.getComputedStyle(img).aspectRatio && window.getComputedStyle(img).aspectRatio !== 'auto');
    if (!hasDims && unsizedImages.length < 5) {
      unsizedImages.push(describeEl(img));
    }
  }

  // Buttons without accessible name
  const unnamedButtons = [];
  for (const btn of document.querySelectorAll('button, [role="button"]')) {
    if (!isVisible(btn)) continue;
    if (!hasAccessibleName(btn) && unnamedButtons.length < 5) {
      unnamedButtons.push(describeEl(btn));
    }
  }

  // Links without discernible text
  const unnamedLinks = [];
  const unsafeBlankLinks = [];
  for (const a of document.querySelectorAll('a[href]')) {
    if (a.getAttribute('target') === '_blank') {
      const rel = (a.getAttribute('rel') || '').toLowerCase();
      if (!rel.includes('noopener') && !rel.includes('noreferrer') && unsafeBlankLinks.length < 5) {
        unsafeBlankLinks.push(describeEl(a));
      }
    }
    if (!isVisible(a)) continue;
    if (!hasAccessibleName(a) && unnamedLinks.length < 5) {
      unnamedLinks.push(describeEl(a));
    }
  }

  // Form controls without labels
  const unlabeledInputs = [];
  const skipTypes = new Set(['hidden', 'submit', 'button', 'reset', 'image']);
  for (const ctrl of document.querySelectorAll('input, select, textarea')) {
    const tag = ctrl.tagName.toLowerCase();
    const type = tag === 'input' ? (ctrl.getAttribute('type') || 'text').toLowerCase() : tag;
    if (skipTypes.has(type)) continue;
    if (!isVisible(ctrl)) continue;
    let labelled = Boolean((ctrl.getAttribute('aria-label') || '').trim() || (ctrl.getAttribute('aria-labelledby') || '').trim());
    if (!labelled && ctrl.id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(ctrl.id)}"]`);
      if (lbl && (lbl.innerText || lbl.textContent || '').trim()) labelled = true;
    }
    if (!labelled && ctrl.closest('label')) labelled = true;
    if (!labelled && (ctrl.getAttribute('title') || '').trim()) labelled = true;
    if (!labelled && unlabeledInputs.length < 5) unlabeledInputs.push(describeEl(ctrl));
  }

  // Heading hierarchy & H1
  const headings = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')].filter(isVisible);
  const h1Count = headings.filter(h => h.tagName === 'H1').length;
  const headingSkips = [];
  let prevLevel = 0;
  for (const h of headings) {
    const lvl = Number(h.tagName.slice(1));
    if (prevLevel > 0 && lvl > prevLevel + 1 && headingSkips.length < 5) {
      headingSkips.push(`h${prevLevel} -> h${lvl} (${describeEl(h)})`);
    }
    prevLevel = lvl;
  }

  const hasMainLandmark = Boolean(document.querySelector('main, [role="main"]'));

  // Duplicate IDs
  const seenIds = new Set();
  const duplicateIds = [];
  for (const el of document.querySelectorAll('[id]')) {
    const id = el.id;
    if (!id) continue;
    if (seenIds.has(id)) {
      if (duplicateIds.length < 5 && !duplicateIds.includes(`#${id}`)) duplicateIds.push(`#${id}`);
    } else {
      seenIds.add(id);
    }
  }

  // Render-blocking scripts in <head>
  const renderBlockingScripts = [];
  for (const s of document.querySelectorAll('head script[src]')) {
    const type = (s.getAttribute('type') || '').toLowerCase();
    if (!s.async && !s.defer && type !== 'module') {
      if (renderBlockingScripts.length < 5) {
        renderBlockingScripts.push((s.getAttribute('src') || '').slice(0, 100));
      }
    }
  }

  // Mixed content (only relevant on https:)
  const mixedContent = [];
  if (location.protocol === 'https:') {
    for (const el of document.querySelectorAll('script[src^="http://"], img[src^="http://"], link[href^="http://"], iframe[src^="http://"]')) {
      const u = el.getAttribute('src') || el.getAttribute('href') || '';
      if (mixedContent.length < 5) mixedContent.push(u.slice(0, 100));
    }
  }

  // Performance timing
  const nav = performance.getEntriesByType?.('navigation')?.[0] || null;
  const paints = performance.getEntriesByType?.('paint') || [];
  const fcpEntry = paints.find(p => p.name === 'first-contentful-paint');
  const lcpEntries = performance.getEntriesByType?.('largest-contentful-paint') || [];
  const lcpEntry = lcpEntries.length > 0 ? lcpEntries[lcpEntries.length - 1] : null;
  const shiftEntries = performance.getEntriesByType?.('layout-shift') || [];
  let cls = null;
  if (shiftEntries.length > 0) {
    cls = 0;
    for (const e of shiftEntries) {
      if (!e.hadRecentInput && typeof e.value === 'number') cls += e.value;
    }
    cls = Math.round(cls * 10000) / 10000;
  }

  return {
    url: location.href,
    protocol: location.protocol,
    hostname: location.hostname,
    title,
    htmlLang,
    metaDesc,
    metaViewport,
    metaRobots,
    canonical,
    hasDoctype,
    charset,
    domNodes: document.getElementsByTagName('*').length,
    missingAlt,
    unsizedImages,
    unnamedButtons,
    unnamedLinks,
    unsafeBlankLinks,
    unlabeledInputs,
    h1Count,
    headingSkips,
    hasMainLandmark,
    duplicateIds,
    renderBlockingScripts,
    mixedContent,
    timing: {
      ttfbMs: nav && typeof nav.responseStart === 'number' && nav.responseStart > 0 ? Math.round(nav.responseStart - (nav.requestStart || 0)) : null,
      domContentLoadedMs: nav && typeof nav.domContentLoadedEventEnd === 'number' && nav.domContentLoadedEventEnd > 0 ? Math.round(nav.domContentLoadedEventEnd) : null,
      loadMs: nav && typeof nav.loadEventEnd === 'number' && nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd) : null,
      fcpMs: fcpEntry ? Math.round(fcpEntry.startTime) : null,
      lcpMs: lcpEntry ? Math.round(lcpEntry.startTime) : null,
      cls,
    },
  };
};

export async function runCdpAudit({ tabId, categories: rawCategories, evalFn, cdpFn, consoleEntries = [], networkEntries = [] }) {
  const categories = normalizeCategories(rawCategories);
  const want = new Set(categories);

  const dom = (await evalFn(tabId, DOM_AUDIT_FN, null)) || {};

  // Optional CDP Accessibility tree check (best-effort)
  let axNodes = null;
  let axHasMain = false;
  if (want.has('accessibility')) {
    try {
      await cdpFn(tabId, 'Accessibility.enable');
      const ax = await cdpFn(tabId, 'Accessibility.getFullAXTree', { depth: 4 });
      if (Array.isArray(ax?.nodes)) {
        axNodes = ax.nodes.length;
        axHasMain = ax.nodes.some(n => String(n?.role?.value || '').toLowerCase() === 'main');
      }
    } catch {
      // Accessibility domain optional in mock / restricted environments
    }
  }

  // Optional CDP Performance metrics (best-effort)
  const perfMap = {};
  try {
    await cdpFn(tabId, 'Performance.enable');
    const perf = await cdpFn(tabId, 'Performance.getMetrics');
    if (Array.isArray(perf?.metrics)) {
      for (const m of perf.metrics) {
        if (m && typeof m.name === 'string' && typeof m.value === 'number') {
          perfMap[m.name] = m.value;
        }
      }
    }
  } catch {
    // Performance domain optional
  }

  const checks = [];
  const add = check => {
    if (want.has(check.category)) checks.push(check);
  };

  // --- Accessibility checks ---
  if (want.has('accessibility')) {
    add({
      category: 'accessibility',
      id: 'html-has-lang',
      title: '<html> element has a valid [lang] attribute',
      pass: Boolean(dom.htmlLang),
      weight: 6,
      ...(dom.htmlLang ? {} : { fix: 'Add a lang attribute to <html>, e.g. <html lang="en">.' }),
    });

    add({
      category: 'accessibility',
      id: 'document-title',
      title: 'Document has a non-empty <title>',
      pass: Boolean(dom.title),
      weight: 5,
      ...(dom.title ? {} : { fix: 'Add a descriptive <title> inside <head>.' }),
    });

    const missingAlt = Array.isArray(dom.missingAlt) ? dom.missingAlt : [];
    add({
      category: 'accessibility',
      id: 'image-alt',
      title: 'Visible images have [alt] attributes',
      pass: missingAlt.length === 0,
      weight: 8,
      ...(missingAlt.length > 0
        ? { fix: 'Add descriptive alt text (or alt="" for purely decorative images) to every <img>.', items: missingAlt }
        : {}),
    });

    const unnamedButtons = Array.isArray(dom.unnamedButtons) ? dom.unnamedButtons : [];
    add({
      category: 'accessibility',
      id: 'button-name',
      title: 'Buttons have an accessible name',
      pass: unnamedButtons.length === 0,
      weight: 8,
      ...(unnamedButtons.length > 0
        ? { fix: 'Give icon/empty buttons visible text or an aria-label.', items: unnamedButtons }
        : {}),
    });

    const unnamedLinks = Array.isArray(dom.unnamedLinks) ? dom.unnamedLinks : [];
    add({
      category: 'accessibility',
      id: 'link-name',
      title: 'Links have a discernible name',
      pass: unnamedLinks.length === 0,
      weight: 7,
      ...(unnamedLinks.length > 0
        ? { fix: 'Add visible text or aria-label to every link.', items: unnamedLinks }
        : {}),
    });

    const unlabeledInputs = Array.isArray(dom.unlabeledInputs) ? dom.unlabeledInputs : [];
    add({
      category: 'accessibility',
      id: 'label',
      title: 'Form controls have associated labels',
      pass: unlabeledInputs.length === 0,
      weight: 8,
      ...(unlabeledInputs.length > 0
        ? { fix: 'Associate each input/select/textarea with a <label for="..."> or aria-label.', items: unlabeledInputs }
        : {}),
    });

    const headingSkips = Array.isArray(dom.headingSkips) ? dom.headingSkips : [];
    add({
      category: 'accessibility',
      id: 'heading-order',
      title: 'Heading elements appear in a sequentially-descending order',
      pass: headingSkips.length === 0,
      weight: 4,
      ...(headingSkips.length > 0
        ? { fix: 'Avoid skipping heading levels (e.g., h1 directly to h3).', items: headingSkips }
        : {}),
    });

    const hasMain = Boolean(dom.hasMainLandmark || axHasMain);
    add({
      category: 'accessibility',
      id: 'landmark-main',
      title: 'Document has a <main> landmark',
      pass: hasMain,
      weight: 4,
      ...(hasMain ? {} : { fix: 'Wrap primary page content in a <main> element (or role="main").' }),
    });

    const vp = String(dom.metaViewport || '');
    const zoomBlocked = /user-scalable\s*=\s*(no|0)/i.test(vp) || /maximum-scale\s*=\s*1(\.0+)?\b/i.test(vp);
    add({
      category: 'accessibility',
      id: 'meta-viewport-zoom',
      title: 'Viewport does not disable pinch-to-zoom',
      pass: !zoomBlocked,
      weight: 5,
      ...(zoomBlocked
        ? { fix: 'Remove user-scalable=no and ensure maximum-scale is omitted or >= 2.', items: [vp.slice(0, 120)] }
        : {}),
    });

    const duplicateIds = Array.isArray(dom.duplicateIds) ? dom.duplicateIds : [];
    add({
      category: 'accessibility',
      id: 'duplicate-id',
      title: 'No duplicate element IDs in the document',
      pass: duplicateIds.length === 0,
      weight: 4,
      ...(duplicateIds.length > 0
        ? { fix: 'Make every HTML id attribute unique so labels and ARIA references resolve accurately.', items: duplicateIds }
        : {}),
    });
  }

  // --- SEO checks ---
  if (want.has('seo')) {
    const titleLen = (dom.title || '').length;
    const titleGood = titleLen > 0 && titleLen <= 70;
    add({
      category: 'seo',
      id: 'seo-title',
      title: 'Document has a concise <title> (1-70 chars)',
      pass: titleGood,
      weight: 8,
      ...(titleGood ? {} : { fix: titleLen === 0 ? 'Add a <title> element.' : `Shorten <title> (currently ${titleLen} chars) to <= 70 chars.` }),
    });

    add({
      category: 'seo',
      id: 'meta-description',
      title: 'Document has a meta description',
      pass: Boolean(dom.metaDesc),
      weight: 7,
      ...(dom.metaDesc ? {} : { fix: 'Add <meta name="description" content="..."> in <head>.' }),
    });

    const hasResponsiveViewport = /width\s*=\s*device-width/i.test(String(dom.metaViewport || ''));
    add({
      category: 'seo',
      id: 'viewport',
      title: 'Has a responsive <meta name="viewport"> tag',
      pass: hasResponsiveViewport,
      weight: 6,
      ...(hasResponsiveViewport ? {} : { fix: 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.' }),
    });

    const robotsBlocked = /\bnoindex\b/i.test(String(dom.metaRobots || ''));
    add({
      category: 'seo',
      id: 'crawlable-robots',
      title: 'Page is not blocked from indexing via meta robots',
      pass: !robotsBlocked,
      weight: 5,
      ...(robotsBlocked ? { fix: 'Remove noindex from <meta name="robots"> if this page should be indexed.', items: [dom.metaRobots] } : {}),
    });

    add({
      category: 'seo',
      id: 'h1-present',
      title: 'Page contains at least one visible <h1> heading',
      pass: (dom.h1Count || 0) >= 1,
      weight: 5,
      ...((dom.h1Count || 0) >= 1 ? {} : { fix: 'Include a single clear <h1> describing the page topic.' }),
    });

    add({
      category: 'seo',
      id: 'canonical',
      title: 'Document specifies a canonical URL',
      pass: Boolean(dom.canonical),
      weight: 4,
      ...(dom.canonical ? {} : { fix: 'Add <link rel="canonical" href="..."> to prevent duplicate-URL indexing.' }),
    });
  }

  // --- Best Practices checks ---
  const consoleErrors = consoleEntries.filter(e => e && (e.level === 'error' || e.level === 'assert'));
  const failedRequests = networkEntries.filter(
    e => e && (e.error || (typeof e.status === 'number' && e.status >= 400)),
  );
  if (want.has('best-practices')) {
    const isLocal = dom.hostname === 'localhost' || dom.hostname === '127.0.0.1' || dom.hostname === '::1';
    const isHttps = dom.protocol === 'https:' || isLocal;
    add({
      category: 'best-practices',
      id: 'is-on-https',
      title: 'Uses HTTPS (or localhost)',
      pass: isHttps,
      weight: 8,
      ...(isHttps ? {} : { fix: 'Serve the site over HTTPS.', items: [redactUrl(dom.url || '')] }),
    });

    add({
      category: 'best-practices',
      id: 'doctype',
      title: 'Page has the HTML doctype',
      pass: Boolean(dom.hasDoctype),
      weight: 4,
      ...(dom.hasDoctype ? {} : { fix: 'Start the HTML document with <!DOCTYPE html> to avoid quirks mode.' }),
    });

    const utf8 = dom.charset === 'UTF-8';
    add({
      category: 'best-practices',
      id: 'charset',
      title: 'Properly defines UTF-8 charset',
      pass: utf8,
      weight: 3,
      ...(utf8 ? {} : { fix: 'Add <meta charset="utf-8"> near the top of <head>.' }),
    });

    add({
      category: 'best-practices',
      id: 'no-console-errors',
      title: 'No browser console errors logged',
      pass: consoleErrors.length === 0,
      weight: 8,
      ...(consoleErrors.length > 0
        ? {
            fix: 'Resolve JavaScript exceptions and console.error messages.',
            items: consoleErrors.slice(-5).map(e => redactText(String(e.text || '')).slice(0, 120)),
          }
        : {}),
    });

    add({
      category: 'best-practices',
      id: 'no-failed-requests',
      title: 'No failed or 4xx/5xx network requests',
      pass: failedRequests.length === 0,
      weight: 7,
      ...(failedRequests.length > 0
        ? {
            fix: 'Fix failing endpoints or broken asset URLs.',
            items: failedRequests
              .slice(-5)
              .map(e => `${e.status ?? e.error ?? 'failed'} ${redactUrl(String(e.url || '')).slice(0, 100)}`),
          }
        : {}),
    });

    const mixed = Array.isArray(dom.mixedContent) ? dom.mixedContent : [];
    add({
      category: 'best-practices',
      id: 'no-mixed-content',
      title: 'No insecure HTTP subresources on HTTPS pages',
      pass: mixed.length === 0,
      weight: 6,
      ...(mixed.length > 0
        ? { fix: 'Upgrade insecure http:// subresource URLs to https://.', items: mixed.map(u => redactUrl(u)) }
        : {}),
    });

    const unsafeBlank = Array.isArray(dom.unsafeBlankLinks) ? dom.unsafeBlankLinks : [];
    add({
      category: 'best-practices',
      id: 'external-links-rel',
      title: 'target="_blank" links set rel="noopener" or rel="noreferrer"',
      pass: unsafeBlank.length === 0,
      weight: 4,
      ...(unsafeBlank.length > 0
        ? { fix: 'Add rel="noopener noreferrer" to links with target="_blank".', items: unsafeBlank }
        : {}),
    });
  }

  // --- Performance checks ---
  const timing = dom.timing || {};
  const domNodeCount = typeof perfMap.Nodes === 'number' ? Math.round(perfMap.Nodes) : Number(dom.domNodes || 0);
  if (want.has('performance')) {
    if (typeof timing.ttfbMs === 'number') {
      add({
        category: 'performance',
        id: 'ttfb',
        title: `Server response time (TTFB) <= 800ms (${timing.ttfbMs}ms)`,
        pass: timing.ttfbMs <= 800,
        weight: 6,
        ...(timing.ttfbMs > 800 ? { fix: 'Reduce server response latency or enable caching/CDN (target TTFB <= 800ms).' } : {}),
      });
    }

    if (typeof timing.fcpMs === 'number') {
      add({
        category: 'performance',
        id: 'fcp',
        title: `First Contentful Paint <= 1800ms (${timing.fcpMs}ms)`,
        pass: timing.fcpMs <= 1800,
        weight: 6,
        ...(timing.fcpMs > 1800 ? { fix: 'Inline critical CSS and defer non-critical scripts to improve FCP.' } : {}),
      });
    }

    if (typeof timing.lcpMs === 'number') {
      add({
        category: 'performance',
        id: 'lcp',
        title: `Largest Contentful Paint <= 2500ms (${timing.lcpMs}ms)`,
        pass: timing.lcpMs <= 2500,
        weight: 8,
        ...(timing.lcpMs > 2500 ? { fix: 'Preload the LCP image/font with fetchpriority="high" and eliminate render-blocking resources.' } : {}),
      });
    }

    if (typeof timing.cls === 'number') {
      add({
        category: 'performance',
        id: 'cls',
        title: `Cumulative Layout Shift <= 0.1 (${timing.cls})`,
        pass: timing.cls <= 0.1,
        weight: 7,
        ...(timing.cls > 0.1 ? { fix: 'Reserve explicit dimensions for images, ads, and dynamic containers to prevent layout shifts.' } : {}),
      });
    }

    add({
      category: 'performance',
      id: 'dom-size',
      title: `DOM size <= 1500 nodes (${domNodeCount} nodes)`,
      pass: domNodeCount <= 1500,
      weight: 5,
      ...(domNodeCount > 1500 ? { fix: 'Virtualize large lists or prune hidden off-screen DOM trees.' } : {}),
    });

    const blocking = Array.isArray(dom.renderBlockingScripts) ? dom.renderBlockingScripts : [];
    add({
      category: 'performance',
      id: 'render-blocking-scripts',
      title: 'No synchronous render-blocking <script src> in <head>',
      pass: blocking.length === 0,
      weight: 5,
      ...(blocking.length > 0
        ? { fix: 'Add defer, async, or type="module" to <script src> tags in <head>.', items: blocking.map(u => redactUrl(u)) }
        : {}),
    });

    const unsized = Array.isArray(dom.unsizedImages) ? dom.unsizedImages : [];
    add({
      category: 'performance',
      id: 'unoptimized-images',
      title: 'Visible images declare explicit width/height or aspect-ratio',
      pass: unsized.length === 0,
      weight: 4,
      ...(unsized.length > 0
        ? { fix: 'Set width and height attributes (or CSS aspect-ratio) on <img> tags to avoid CLS.', items: unsized }
        : {}),
    });
  }

  return {
    tabId,
    url: redactUrl(dom.url || ''),
    title: dom.title || '',
    engine: 'cdp-audit',
    categories,
    checks,
    metrics: {
      domNodes: domNodeCount,
      axNodes,
      jsHeapUsedBytes: typeof perfMap.JSHeapUsedSize === 'number' ? Math.round(perfMap.JSHeapUsedSize) : null,
      jsHeapTotalBytes: typeof perfMap.JSHeapTotalSize === 'number' ? Math.round(perfMap.JSHeapTotalSize) : null,
      jsEventListeners: typeof perfMap.JSEventListeners === 'number' ? Math.round(perfMap.JSEventListeners) : null,
      ttfbMs: timing.ttfbMs ?? null,
      fcpMs: timing.fcpMs ?? null,
      lcpMs: timing.lcpMs ?? null,
      cls: timing.cls ?? null,
      domContentLoadedMs: timing.domContentLoadedMs ?? null,
      loadMs: timing.loadMs ?? null,
      consoleErrorCount: consoleErrors.length,
      failedRequestCount: failedRequests.length,
    },
  };
}
