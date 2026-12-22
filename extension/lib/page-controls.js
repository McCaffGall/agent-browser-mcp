// Serialized as a single function into a named, isolated CDP world. No page
// script can supply a ref by setting or cloning an attribute. A new document
// has a new world. The controller allocates disjoint ranges across documents.
export function pageControls({ action, first, ref, selector, query, limit, clear, value, point }) {
  const state = (globalThis[Symbol.for('relay.controlRefs')] ??= { ids: new WeakMap(), nodes: new Map() });
  const remember = el => {
    const prior = state.ids.get(el);
    const signature = identity(el);
    const id = prior?.signature === signature ? prior.id : 'e' + first++;
    if (prior && prior.id !== id) state.nodes.delete(prior.id);
    state.ids.set(el, { id, signature });
    state.nodes.delete(id);
    state.nodes.set(id, new WeakRef(el));
    if (state.nodes.size > 1024) state.nodes.delete(state.nodes.keys().next().value);
    return id;
  };
  const squash = text =>
    String(text ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  const tag = el => el.localName;
  const visible = el => {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const disabled = el => {
    if (el.matches(':disabled')) return true;
    // Follow the rendered ancestry, including slots and shadow hosts. Native
    // closest() stops at a shadow root and skips a slotted node's container.
    for (let node = el; node;) {
      if (node.matches('[inert],[aria-disabled="true" i]')) return true;
      const parent = node.parentNode;
      node = node.assignedSlot ?? (parent instanceof ShadowRoot ? parent.host : node.parentElement);
    }
    return false;
  };
  const rect = el => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const controls =
    'a,button,input,select,textarea,summary,[role]:not([role="none"],[role="presentation"]),[tabindex]:not([tabindex="-1"]),[contenteditable]:not([contenteditable="false"])';
  const label = el => {
    const ids = el.getAttribute('aria-labelledby');
    const labelled =
      ids &&
      ids
        .trim()
        .split(/\s+/)
        .slice(0, 12)
        .map(id => el.getRootNode().getElementById(id)?.textContent)
        .filter(Boolean)
        .join(' ');
    const associated = el.labels && Array.from(el.labels, l => l.innerText).join(' ');
    const editable = el.isContentEditable || el.matches('input, textarea, select');
    const caption = el.matches('input[type="submit"],input[type="button"],input[type="reset"]') && el.value;
    return squash(
      labelled ||
        el.getAttribute('aria-label') ||
        associated ||
        el.getAttribute('alt') ||
        caption ||
        el.getAttribute('placeholder') ||
        (!editable && (el.innerText || el.textContent)) ||
        el.getAttribute('title') ||
        el.getAttribute('name'),
    ).slice(0, 120);
  };
  const role = el => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    if (tag(el) === 'input') {
      if (['checkbox', 'radio'].includes(el.type)) return el.type;
      if (['button', 'submit', 'reset'].includes(el.type)) return 'button';
      if (['text', 'email', 'url', 'tel'].includes(el.type)) return 'textbox';
      if (el.type === 'search') return 'searchbox';
    }
    if (el.isContentEditable || tag(el) === 'textarea') return 'textbox';
    if (tag(el) === 'select') return el.multiple ? 'listbox' : 'combobox';
    if (el.matches('a[href]')) return 'link';
    return tag(el);
  };
  // Virtual lists and SPAs may recycle a live node for a different action.
  // Compare control identity, never a field's current typed value.
  const identity = el =>
    JSON.stringify([
      role(el),
      label(el),
      el.getAttribute('name'),
      el.getAttribute('type'),
      el.getAttribute('href'),
      el.getAttribute('for'),
    ]);

  // Only the main document and its open shadow roots. A frame may be on a
  // denied origin. Never step into a frame or dereference its URL here.
  function* roots() {
    const queue = [document];
    for (const root of queue) {
      yield root;
      for (const el of root.querySelectorAll('*')) if (el.shadowRoot) queue.push(el.shadowRoot);
    }
  }
  if (action === 'read' || action === 'find') {
    const find = action === 'find';
    const css = find && (/^[.#\[]/.test(query) || /[>=]/.test(query));
    const needle = find && query.toLowerCase();
    const nodes = [];
    const aria = (el, attr) =>
      el.hasAttribute('aria-' + attr) ? el.getAttribute('aria-' + attr) === 'true' : undefined;
    for (const root of roots()) {
      let candidates;
      try {
        candidates = root.querySelectorAll(css ? query : find ? controls + ',label,h1,h2,h3,p,span,div' : controls);
      } catch {
        return { error: 'bad_request', message: 'Invalid CSS selector.' };
      }
      for (const el of candidates) {
        if (!visible(el)) continue;
        const name = label(el);
        const kind = role(el);
        if (find && !css) {
          const fields = [name, kind, el.getAttribute('name'), el.getAttribute('placeholder'), el.innerText];
          if (!fields.some(f => f?.toLowerCase().includes(needle))) continue;
        }
        const rank = find && !css ? (el.matches(controls) ? 2 : 0) + Number(name.toLowerCase() === needle) : 0;
        nodes.push({ el, name, kind, rank });
        if (!find && nodes.length > 120) break;
      }
      if (!find && nodes.length > 120) break;
    }
    if (find) {
      // Prefer the control associated with a label over its label and container.
      if (!css) nodes.sort((a, b) => b.rank - a.rank);
      return {
        // Check the same document as the matches, even if tab state lags a
        // redirect. Site policy needs the scheme and host only.
        url: location.href === 'about:blank' ? 'about:blank' : location.protocol + '//' + location.host,
        matches: nodes.slice(0, limit).map(({ el, name, kind }) => ({
          ref: remember(el),
          tag: tag(el),
          role: kind,
          text: name,
          disabled: disabled(el),
          rect: rect(el),
        })),
      };
    }
    const elements = nodes.slice(0, 120).map(({ el, name, kind }) => {
      const type = tag(el) === 'input' ? el.type : null;
      const secret = type === 'password' || type === 'file' || el.matches('[autocomplete="one-time-code"]');
      return {
        ref: remember(el),
        tag: tag(el),
        type,
        role: kind,
        name: el.getAttribute('name'),
        label: name,
        value: el.matches('input,textarea,select')
          ? secret && el.value
            ? '[redacted]'
            : String(el.value).slice(0, 200)
          : null,
        href: tag(el) === 'a' ? el.getAttribute('href') : null,
        checked: type === 'checkbox' || type === 'radio' ? el.checked : aria(el, 'checked'),
        expanded: aria(el, 'expanded'),
        selected: aria(el, 'selected'),
        disabled: disabled(el),
        rect: rect(el),
      };
    });
    return {
      title: document.title,
      url: location.href,
      text: (document.body?.innerText || '')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, limit),
      elements,
      truncated: nodes.length > 120,
      frames: document.querySelectorAll('iframe,frame').length,
    };
  }

  const active = () => {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el;
  };
  let el;
  if (ref) el = state.nodes.get(ref)?.deref();
  else if (selector) {
    for (const root of roots()) {
      el = root.querySelector(selector);
      if (el) break;
    }
  } else if (action === 'type') el = active();
  if (!el?.isConnected || (ref && state.ids.get(el)?.signature !== identity(el)))
    return { error: ref ? 'stale_ref' : 'target_blocked', message: 'No current element for that target.' };
  if (action === 'file') return el.localName === 'label' && el.control?.type === 'file' ? el.control : el;
  if (!point && action !== 'confirm') el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  if (action === 'scroll') return { found: true, scrollY: Math.round(window.scrollY) };
  const blocked = { error: 'target_blocked', message: 'Control is unavailable or its target changed.' };
  if (!visible(el) || disabled(el) || el.matches('iframe,frame,embed,object')) return blocked;
  const r = el.getBoundingClientRect();
  const x = point?.x ?? (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2;
  const y = point?.y ?? (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2;
  let hit = document.elementFromPoint(x, y);
  while (hit && hit !== el && hit.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (inner === hit) break;
    hit = inner;
  }
  if (!hit || !el.contains(hit)) return blocked;
  if (action === 'click') return { found: true, x, y, ref: remember(el) };
  if (action === 'confirm') return active() === el ? { found: true } : blocked;
  const editable =
    el.isContentEditable ||
    el.matches('textarea') ||
    (tag(el) === 'input' &&
      !['file', 'submit', 'button', 'reset', 'image', 'hidden', 'checkbox', 'radio'].includes(el.type));
  const choice = el.matches('select,input[type="checkbox"],input[type="radio"]');
  if (
    (action === 'type' && !editable) ||
    (action === 'fill' && !editable && !choice) ||
    (action !== 'press' && el.readOnly)
  )
    return blocked;
  el.focus({ preventScroll: true });
  if (active() !== el || disabled(el) || !visible(el)) return blocked;
  if (action === 'fill' || (action === 'type' && clear)) {
    const text = action === 'type' ? '' : String(value ?? '');
    if (el.isContentEditable) el.textContent = text;
    else if (el.matches('input[type="checkbox"],input[type="radio"]')) el.checked = Boolean(value);
    else {
      if (el.matches('select') && !Array.from(el.options).some(o => o.value === text && !o.matches(':disabled')))
        return blocked;
      el.value = text;
    }
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    if (action === 'fill') el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  if (action !== 'fill' && active() !== el) return blocked;
  return { found: true, ok: true, tag: tag(el), ref: remember(el) };
}
