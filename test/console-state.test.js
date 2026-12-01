import test from 'node:test';
import assert from 'node:assert/strict';
import { resetConsolePreferencesCache, updateConsole, updateScrolledContent } from '../ui/console-state.js';

/** Minimal dependency-free DOM tree sufficient to exercise updateConsole directly in Node. */
class FakeNode {
  constructor(nodeType, nodeName, nodeValue = null) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.tagName = nodeType === 1 ? nodeName : undefined;
    this.nodeValue = nodeValue;
    this.childNodes = [];
    this.parentNode = null;
    this._attrs = new Map();
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.open = false;
    this.listeners = new Map();
    this.queryCalls = [];
    this.insertCalls = 0;
  }

  get attributes() {
    return [...this._attrs.entries()].map(([name, value]) => ({ name, value }));
  }

  get dataset() {
    const node = this;
    return new Proxy({}, {
      get(_, prop) {
        const attr = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
        return node._attrs.get(attr);
      },
      set(_, prop, val) {
        const attr = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
        node._attrs.set(attr, String(val));
        return true;
      },
    });
  }

  hasAttribute(name) { return this._attrs.has(name); }
  getAttribute(name) { return this._attrs.get(name) ?? null; }
  setAttribute(name, value) { this._attrs.set(name, String(value)); }
  removeAttribute(name) { this._attrs.delete(name); }

  insertBefore(child, ref) {
    this.insertCalls += 1;
    if (child.parentNode) child.remove();
    child.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }

  cloneNode(deep = false) {
    const copy = new FakeNode(this.nodeType, this.nodeName, this.nodeValue);
    for (const [k, v] of this._attrs) copy._attrs.set(k, v);
    copy.open = this.open;
    if (deep) {
      for (const child of this.childNodes) copy.insertBefore(child.cloneNode(true), null);
    }
    return copy;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  dispatchEvent(event) {
    for (const fn of this.listeners.get(event.type) ?? []) fn(event);
  }

  matches(selector) {
    if (selector === 'details[data-console-key]') {
      return this.tagName === 'DETAILS' && this.hasAttribute('data-console-key');
    }
    return selector.split(',').some((part) => {
      const token = part.trim();
      if (token.startsWith('.')) return (this.getAttribute('class') ?? '').split(/\s+/).includes(token.slice(1));
      if (token === '[data-scroll-preserve]') return this.hasAttribute('data-scroll-preserve');
      return false;
    });
  }

  querySelectorAll(selector) {
    this.queryCalls.push(selector);
    const out = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (selector === '*' || child.matches(selector)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
}

/** Tiny tag parser for our test HTML fixtures (elements, attrs, text nodes). */
const parseHtml = (html) => {
  const frag = new FakeNode(11, '#document-fragment');
  const stack = [frag];
  const tokenRe = /<\/([a-z0-9-]+)>|<([a-z0-9-]+)([^>]*)>|([^<]+)/gi;
  let match;
  while ((match = tokenRe.exec(html))) {
    const [, closeTag, openTag, attrStr, text] = match;
    if (closeTag) {
      if (stack.length > 1) stack.pop();
    } else if (openTag) {
      const el = new FakeNode(1, openTag.toUpperCase());
      const attrRe = /([a-z0-9-]+)(?:="([^"]*)")?/gi;
      let am;
      while ((am = attrRe.exec(attrStr))) {
        el.setAttribute(am[1], am[2] ?? '');
      }
      stack.at(-1).insertBefore(el, null);
      if (!attrStr.trim().endsWith('/')) stack.push(el);
    } else if (text) {
      stack.at(-1).insertBefore(new FakeNode(3, '#text', text), null);
    }
  }
  return frag;
};

const setupDom = (initialStorage = {}) => {
  const store = new Map(Object.entries(initialStorage));
  let reads = 0;
  let writes = 0;
  globalThis.localStorage = {
    getItem: (key) => { reads += 1; return store.has(key) ? store.get(key) : null; },
    setItem: (key, val) => { writes += 1; store.set(key, String(val)); },
  };
  globalThis.document = {
    createElement: (tag) => {
      assert.equal(tag, 'template');
      let content = new FakeNode(11, '#document-fragment');
      return {
        get content() { return content; },
        set innerHTML(html) { content = parseHtml(html); },
      };
    },
  };
  resetConsolePreferencesCache();
  return { store, get reads() { return reads; }, get writes() { return writes; } };
};

test('updateConsole preserves keyed DOM node identity and avoids moving in-place controls', () => {
  setupDom();
  const root = new FakeNode(1, 'ASIDE');
  updateConsole(root, '<button data-command="move">Engines</button><button data-command="phasers">Phasers</button>');
  const [moveBtn, phaserBtn] = root.childNodes;
  root.insertCalls = 0;

  updateConsole(root, '<button data-command="move" disabled="">Engines</button><button data-command="phasers">Phasers</button>');
  assert.strictEqual(root.childNodes[0], moveBtn, 'keyed button keeps DOM identity');
  assert.strictEqual(root.childNodes[1], phaserBtn, 'sibling button keeps DOM identity');
  assert.equal(moveBtn.hasAttribute('disabled'), true, 'attribute update applied');
  assert.equal(root.insertCalls, 0, 'in-place nodes are not moved through insertBefore');
});

test('updateConsole reorders keyed nodes without destroying them and removes stale siblings', () => {
  setupDom();
  const root = new FakeNode(1, 'OL');
  updateConsole(root, '<li id="card-1">First</li><li id="card-2">Second</li>');
  const [first, second] = root.childNodes;

  updateConsole(root, '<li id="card-3">Third</li><li id="card-2">Second updated</li>');
  assert.equal(root.childNodes.length, 2);
  assert.equal(root.childNodes[0].getAttribute('id'), 'card-3');
  assert.strictEqual(root.childNodes[1], second, 'retained keyed node moves rather than cloning');
  assert.equal(second.childNodes[0].nodeValue, 'Second updated');
  assert.equal(first.parentNode, null, 'removed node is detached');
});

test('updateConsole caches section preferences in memory and avoids per-render localStorage reads', () => {
  const env = setupDom({ 'argonaut-web-console-sections': JSON.stringify({ power: true, stance: false }) });
  const root = new FakeNode(1, 'ASIDE');
  const html = '<details data-console-key="power"><summary>Power</summary></details><details data-console-key="stance"><summary>Stance</summary></details>';

  updateConsole(root, html);
  assert.equal(root.childNodes[0].open, true);
  assert.equal(root.childNodes[1].open, false);
  assert.equal(env.reads, 1, 'initial restore reads localStorage once');

  for (let i = 0; i < 20; i += 1) updateConsole(root, html);
  assert.equal(env.reads, 1, 'subsequent renders hit zero localStorage reads');

  root.childNodes[1].open = true;
  root.dispatchEvent({ type: 'toggle', target: root.childNodes[1] });
  assert.equal(env.writes, 1);
  assert.equal(JSON.parse(env.store.get('argonaut-web-console-sections')).stance, true);

  // Newly mounted section reads cached preference without another storage read.
  updateConsole(root, `${html}<details data-console-key="helm"><summary>Helm</summary></details>`);
  assert.equal(env.reads, 1);
  assert.equal(root.childNodes[1].open, true, 'live open state is preserved across reconciliation');
});

test('updateConsole preserves scroll on explicit scrollable containers without scanning querySelectorAll("*")', () => {
  setupDom();
  const root = new FakeNode(1, 'ASIDE');
  updateConsole(root, '<div class="console-secondary" data-console-key="sec"><button data-command="scan">Scan</button></div>');
  const secondary = root.childNodes[0];
  root.scrollTop = 12;
  secondary.scrollTop = 85;
  root.queryCalls.length = 0;

  updateConsole(root, '<div class="console-secondary" data-console-key="sec"><button data-command="scan">Scan</button></div>');
  assert.equal(root.scrollTop, 12);
  assert.equal(secondary.scrollTop, 85);
  assert.equal(root.queryCalls.includes('*'), false, 'never runs querySelectorAll("*")');
});

test('updateScrolledContent keeps scroll position and skips identical innerHTML writes', () => {
  let writes = 0;
  let markup = '<li>A</li>';
  const root = {
    scrollTop: 42,
    scrollLeft: 5,
    get innerHTML() { return markup; },
    set innerHTML(val) { writes += 1; markup = val; this.scrollTop = 0; this.scrollLeft = 0; },
  };
  updateScrolledContent(root, '<li>A</li>');
  assert.equal(writes, 0);
  assert.equal(root.scrollTop, 42);

  updateScrolledContent(root, '<li>B</li>');
  assert.equal(writes, 1);
  assert.equal(root.scrollTop, 42);
  assert.equal(root.scrollLeft, 5);
});
