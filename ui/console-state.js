// Presentation state lives in the DOM, outside the saved simulation. Reconcile
// controls instead of replacing them so native focus, pending edits, and details
// expansion survive the frequent live render (including a change of conn).
const KEY_ATTRS = Object.freeze([
  'id', 'data-console-key', 'data-command', 'data-stance',
  'data-facing-turn', 'data-arc-focus', 'data-power-sink',
]);

const SCROLL_SELECTOR = '[data-scroll-preserve], .console-secondary, .schematic, .priority-orders';

const controlKey = (node) => {
  if (node.nodeType !== 1) return null;
  for (let i = 0; i < KEY_ATTRS.length; i += 1) {
    const attr = KEY_ATTRS[i];
    if (node.hasAttribute(attr)) {
      return `${attr}:${node.getAttribute(attr)}:${node.getAttribute('data-power-delta') ?? ''}`;
    }
  }
  return null;
};

const wired = new WeakSet();
const preferenceKey = 'argonaut-web-console-sections';
let cachedPreferences = null;

const readPreferences = () => {
  if (cachedPreferences !== null) return cachedPreferences;
  try {
    cachedPreferences = JSON.parse(localStorage.getItem(preferenceKey)) ?? {};
  } catch {
    /* Private browsing may refuse storage. */
    cachedPreferences = {};
  }
  return cachedPreferences;
};

/** Test hook to clear the in-memory section-expansion cache. */
export const resetConsolePreferencesCache = () => { cachedPreferences = null; };

const restoreSections = (root) => {
  const sections = root.querySelectorAll?.('details[data-console-key]') ?? [];
  if (sections.length > 0) {
    let preferences = null;
    for (const section of sections) {
      if (!section.dataset.preferenceRestored) {
        if (!preferences) preferences = readPreferences();
        section.open = preferences[section.dataset.consoleKey] === true;
        section.dataset.preferenceRestored = 'true';
      }
    }
  }
  if (wired.has(root) || !root.addEventListener) return;
  wired.add(root);
  root.addEventListener('toggle', (event) => {
    const section = event.target;
    if (!section.matches?.('details[data-console-key]')) return;
    const preferences = readPreferences();
    preferences[section.dataset.consoleKey] = section.open;
    try { localStorage.setItem(preferenceKey, JSON.stringify(preferences)); } catch { /* The live DOM still retains expansion. */ }
  }, true);
};

const syncNode = (current, next) => {
  if (current.nodeType !== 1) {
    if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue;
    return;
  }
  for (const attr of [...current.attributes]) {
    if (current.tagName === 'DETAILS' && attr.name === 'open') continue;
    if (attr.name === 'data-preference-restored') continue;
    if (!next.hasAttribute(attr.name)) current.removeAttribute(attr.name);
  }
  for (const attr of next.attributes) {
    if (current.tagName === 'DETAILS' && attr.name === 'open') continue;
    if (current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value);
  }
  syncChildren(current, next);
};

const syncChildren = (current, next) => {
  const available = [...current.childNodes];
  const wantedNodes = [...next.childNodes];
  const byKey = new Map();
  const unkeyed = [];
  for (const node of available) {
    const key = controlKey(node);
    if (key !== null) {
      const bucketKey = `${node.nodeType}:${node.nodeName}:${key}`;
      const bucket = byKey.get(bucketKey);
      if (bucket) bucket.push(node);
      else byKey.set(bucketKey, [node]);
    } else {
      unkeyed.push(node);
    }
  }
  for (let index = 0; index < wantedNodes.length; index += 1) {
    const wanted = wantedNodes[index];
    const key = controlKey(wanted);
    let match = null;
    if (key !== null) {
      const bucket = byKey.get(`${wanted.nodeType}:${wanted.nodeName}:${key}`);
      if (bucket?.length) match = bucket.shift();
    } else {
      const idx = unkeyed.findIndex((node) => node.nodeType === wanted.nodeType && node.nodeName === wanted.nodeName);
      if (idx >= 0) match = unkeyed.splice(idx, 1)[0];
    }
    if (match) {
      syncNode(match, wanted);
      // Avoid moving a node that is already in place: moving a focused control
      // through insertBefore can itself discard focus in some browsers.
      const at = current.childNodes[index];
      if (at !== match) current.insertBefore(match, at ?? null);
    } else {
      current.insertBefore(wanted.cloneNode(true), current.childNodes[index] ?? null);
    }
  }
  for (const bucket of byKey.values()) {
    for (const node of bucket) node.remove();
  }
  for (const node of unkeyed) node.remove();
};

export const updateConsole = (root, html) => {
  // Dependency-free renderer tests have only an innerHTML stub.
  if (!root?.childNodes || !document.createElement) { root.innerHTML = html; return; }
  const next = document.createElement('template');
  next.innerHTML = html;
  const scroll = [];
  if (root.scrollTop || root.scrollLeft) scroll.push([root, root.scrollTop, root.scrollLeft]);
  for (const node of root.querySelectorAll?.(SCROLL_SELECTOR) ?? []) {
    if (node.scrollTop || node.scrollLeft) scroll.push([node, node.scrollTop, node.scrollLeft]);
  }
  syncChildren(root, next.content);
  restoreSections(root);
  for (const [node, top, left] of scroll) { node.scrollTop = top; node.scrollLeft = left; }
};

export const updateScrolledContent = (root, html) => {
  const top = root.scrollTop;
  const left = root.scrollLeft;
  if (root.innerHTML !== html) root.innerHTML = html;
  if (top != null) root.scrollTop = top;
  if (left != null) root.scrollLeft = left;
};
