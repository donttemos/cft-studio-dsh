import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.join(__dirname, '..', 'src', 'ui', 'mini-dom.js');
const SRC_CODE = fs.readFileSync(SRC_PATH, 'utf8');

const XHTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';

// ---------------------------------------------------------------------------
// Lightweight Fake DOM
// ---------------------------------------------------------------------------

function camelFromKebab(kebab) {
  return kebab.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

class FakeStyle {
  constructor() {
    this._props = Object.create(null);
    this._order = [];
    this.cssTextValue = '';
  }

  setProperty(name, value) {
    const kebab = name.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
    const str = String(value);
    if (!(kebab in this._props)) this._order.push(kebab);
    this._props[kebab] = str;
    this[camelFromKebab(kebab)] = str;
    this._syncCssText();
  }

  removeProperty(name) {
    const kebab = name.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
    const prev = this._props[kebab];
    delete this._props[kebab];
    const idx = this._order.indexOf(kebab);
    if (idx >= 0) this._order.splice(idx, 1);
    this[camelFromKebab(kebab)] = '';
    this._syncCssText();
    return prev === undefined ? '' : prev;
  }

  getPropertyValue(name) {
    const kebab = name.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
    return kebab in this._props ? this._props[kebab] : '';
  }

  _syncCssText() {
    this.cssTextValue = this._order.map((k) => `${k}: ${this._props[k]};`).join(' ');
  }

  get cssText() {
    return this.cssTextValue;
  }

  set cssText(text) {
    for (const k of [...this._order]) {
      delete this._props[k];
      this[camelFromKebab(k)] = '';
    }
    this._order = [];
    const str = String(text == null ? '' : text).trim();
    if (str) {
      for (const part of str.split(';')) {
        const colon = part.indexOf(':');
        if (colon === -1) continue;
        const prop = part.slice(0, colon).trim();
        const val = part.slice(colon + 1).trim();
        if (prop) this.setProperty(prop, val);
      }
    }
    this.cssTextValue = this._order.map((k) => `${k}: ${this._props[k]};`).join(' ');
  }
}

class FakeNode {
  constructor(nodeType, ownerDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument || null;
    this.parentNode = null;
    this.childNodes = [];
  }

  get firstChild() {
    return this.childNodes.length ? this.childNodes[0] : null;
  }

  get lastChild() {
    return this.childNodes.length ? this.childNodes[this.childNodes.length - 1] : null;
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const list = this.parentNode.childNodes;
    const idx = list.indexOf(this);
    return idx >= 0 && idx + 1 < list.length ? list[idx + 1] : null;
  }

  get previousSibling() {
    if (!this.parentNode) return null;
    const list = this.parentNode.childNodes;
    const idx = list.indexOf(this);
    return idx > 0 ? list[idx - 1] : null;
  }

  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    this.childNodes.push(node);
    node.parentNode = this;
    if (this._innerHTML) this._innerHTML = '';
    return node;
  }

  insertBefore(node, ref) {
    if (ref === null || ref === undefined) return this.appendChild(node);
    if (node === ref) return node;
    if (node.parentNode) node.parentNode.removeChild(node);
    const idx = this.childNodes.indexOf(ref);
    if (idx === -1) throw new Error('insertBefore: reference node is not a child');
    this.childNodes.splice(idx, 0, node);
    node.parentNode = this;
    if (this._innerHTML) this._innerHTML = '';
    return node;
  }

  removeChild(node) {
    const idx = this.childNodes.indexOf(node);
    if (idx === -1) throw new Error('removeChild: node is not a child');
    this.childNodes.splice(idx, 1);
    node.parentNode = null;
    return node;
  }

  replaceChild(newNode, oldNode) {
    const idx = this.childNodes.indexOf(oldNode);
    if (idx === -1) throw new Error('replaceChild: old node is not a child');
    if (newNode !== oldNode) {
      if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
      const newIdx = this.childNodes.indexOf(oldNode);
      this.childNodes[newIdx] = newNode;
      newNode.parentNode = this;
      oldNode.parentNode = null;
    }
    return oldNode;
  }

  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  addEventListener(type, fn) {
    if (!this._listeners) this._listeners = Object.create(null);
    if (!this._listeners[type]) this._listeners[type] = [];
    if (!this._listeners[type].includes(fn)) this._listeners[type].push(fn);
  }

  removeEventListener(type, fn) {
    if (!this._listeners || !this._listeners[type]) return;
    const arr = this._listeners[type];
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }

  dispatchEvent(event) {
    if (!event || !event.type) throw new Error('dispatchEvent requires event.type');
    if (!event.target) {
      try { event.target = this; } catch { /* read-only */ }
    }
    const arr = (this._listeners && this._listeners[event.type]) || [];
    for (const fn of [...arr]) fn.call(this, event);
    return !event.defaultPrevented;
  }

  listenerCount(type) {
    return (this._listeners && this._listeners[type]) ? this._listeners[type].length : 0;
  }
}

class FakeText extends FakeNode {
  constructor(data, doc) {
    super(3, doc);
    this.nodeName = '#text';
    this._data = String(data);
  }

  get nodeValue() {
    return this._data;
  }

  set nodeValue(v) {
    this._data = String(v);
  }

  get data() {
    return this._data;
  }

  set data(v) {
    this._data = String(v);
  }

  get textContent() {
    return this._data;
  }

  set textContent(v) {
    this._data = String(v == null ? '' : v);
  }
}

class FakeElement extends FakeNode {
  constructor(tag, ns, doc) {
    super(1, doc);
    this.namespaceURI = ns || XHTML_NS;
    this.localName = tag;
    this.tagName = ns === SVG_NS ? tag : tag.toUpperCase();
    this.nodeName = this.tagName;
    this.attributes = Object.create(null);
    this.style = new FakeStyle();
    this._listeners = Object.create(null);
    this._innerHTML = '';
    this.innerHTMLWrites = 0;
    this._setAttributeCounts = Object.create(null);

    // Standard reflected / special properties
    this._value = '';
    this.valueWrites = 0;
    this.checked = false;
    this.disabled = false;
    this.selected = false;
    this.multiple = false;
    this.autofocus = false;
    this.readOnly = false;
    this.required = false;
  }

  get value() {
    return this._value;
  }

  set value(v) {
    this.valueWrites++;
    this._value = String(v);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
    this._setAttributeCounts[name] = (this._setAttributeCounts[name] || 0) + 1;
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name);
  }

  removeAttribute(name) {
    delete this.attributes[name];
  }

  setAttributeCount(name) {
    return this._setAttributeCounts[name] || 0;
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(html) {
    this.innerHTMLWrites++;
    for (const child of [...this.childNodes]) this.removeChild(child);
    this._innerHTML = String(html);
  }

  get textContent() {
    if (this.childNodes.length) {
      return this.childNodes.map((c) => c.textContent).join('');
    }
    return this._innerHTML ? this._innerHTML.replace(/<[^>]*>/g, '') : '';
  }

  set textContent(value) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    this._innerHTML = '';
    const str = String(value == null ? '' : value);
    if (str !== '') this.appendChild(this.ownerDocument.createTextNode(str));
  }
}

class FakeDocument {
  constructor() {
    this.nodeType = 9;
    this.defaultView = null;
  }

  createElement(tag) {
    return new FakeElement(tag, XHTML_NS, this);
  }

  createElementNS(ns, tag) {
    return new FakeElement(tag, ns, this);
  }

  createTextNode(text) {
    return new FakeText(text, this);
  }
}

function makeContainer() {
  const doc = new FakeDocument();
  const container = doc.createElement('div');
  return { doc, container };
}

function loadMiniDOMInMode(mode) {
  if (mode === 'cjs') {
    const moduleObj = { exports: {} };
    const sandbox = { module: moduleObj, exports: moduleObj.exports };
    vm.runInNewContext(SRC_CODE, sandbox, { filename: 'mini-dom.js' });
    return moduleObj.exports;
  }
  if (mode === 'global') {
    const win = {};
    const sandbox = { window: win };
    vm.runInNewContext(SRC_CODE, sandbox, { filename: 'mini-dom.js' });
    return win.StudioMiniDOM;
  }
  // bare: no window, no document, no module, no queueMicrotask
  const sandbox = {};
  vm.runInNewContext(SRC_CODE, sandbox, { filename: 'mini-dom.js' });
  assert.ok(sandbox.StudioMiniDOM === undefined, 'should not pollute global without window');
  // Run again with only window added (still no document/module) to get global export
  const sandbox2 = { window: {} };
  vm.runInNewContext(SRC_CODE, sandbox2, { filename: 'mini-dom.js' });
  return sandbox2.window.StudioMiniDOM;
}

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

function textOf(el) {
  return el.textContent;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('module format: non-ESM, CJS export, window global, bare vm sandbox without window/document', () => {
  assert.ok(!/^\s*(import|export)\s/m.test(SRC_CODE), 'must not contain ESM import/export syntax');

  const cjsApi = loadMiniDOMInMode('cjs');
  const globalApi = loadMiniDOMInMode('global');
  const bareApi = loadMiniDOMInMode('bare');

  for (const api of [cjsApi, globalApi, bareApi]) {
    assert.equal(typeof api.createRuntime, 'function');
    const rt = api.createRuntime();
    for (const key of ['h', 'useState', 'useEffect', 'useMemo', 'useRef', 'useCallback', 'render', 'unmount']) {
      assert.equal(typeof rt[key], 'function', `runtime.${key} should be a function`);
    }
    assert.equal(typeof rt.mount, 'function', 'runtime.mount alias should exist');
  }
});

test('h: props null, nested array flatten, ignore null/undefined/boolean, text conversion, key extraction', () => {
  const { h } = loadMiniDOMInMode('cjs');
  const vnode = h('div', { className: 'box', key: 'k1' },
    'hello',
    0,
    42,
    null,
    undefined,
    true,
    false,
    [h('span', null, 'a'), ['b', [null, h('i', null, 'c')]]]
  );

  assert.equal(vnode.type, 'div');
  assert.equal(vnode.key, 'k1');
  assert.equal('key' in vnode.props, false);
  assert.equal(vnode.props.className, 'box');
  assert.deepEqual(
    Array.from(vnode.children.map((c) => (c.__text !== undefined ? c.__text : c.type))),
    ['hello', '0', '42', 'span', 'b', 'i']
  );

  const noProps = h('div', null);
  assert.equal(noProps.children.length, 0);
  assert.equal(noProps.key, null);

  const withUndefProps = h('div');
  assert.equal(withUndefProps.children.length, 0);
});

test('h: function components receive props + flattened children, support array / string / null returns', () => {
  const { h } = loadMiniDOMInMode('cjs');

  function Card(props) {
    assert.equal(props.title, 'T');
    return h('section', { className: 'card' }, props.children);
  }
  const cardVnode = h(Card, { title: 'T' }, ['x', [h('em', null, 'y')]]);
  assert.equal(cardVnode.type, 'section');
  assert.equal(cardVnode.children.length, 2);
  assert.equal(cardVnode.children[0].__text, 'x');

  function Pair() {
    return [h('span', { key: '1' }, 'one'), h('span', { key: '2' }, 'two')];
  }
  const parent = h('div', null, h(Pair));
  assert.equal(parent.children.length, 2);
  assert.equal(parent.children[0].children[0].__text, 'one');

  function TextComp() { return 'plain'; }
  assert.equal(h(TextComp).__text, 'plain');

  function NullComp() { return null; }
  assert.equal(h('div', null, h(NullComp)).children.length, 0);
});

test('mount & basic DOM creation, text patching in place, className/htmlFor/data/aria/boolean/SVG case attrs', () => {
  const StudioMiniDOM = loadMiniDOMInMode('global');
  const rt = StudioMiniDOM.createRuntime();
  const { container } = makeContainer();

  const handle = rt.render((props) => (
    rt.h('div', { className: 'panel', 'data-id': props.id, 'aria-live': 'polite' },
      rt.h('label', { htmlFor: 'inp', hidden: true, spellcheck: false }, 'Name'),
      rt.h('input', { id: 'inp', type: 'text', placeholder: props.ph, required: true }),
      props.text
    )
  ), { id: 7, ph: 'type...', text: 'hello' }, container);

  assert.equal(container.childNodes.length, 1);
  const root = container.firstChild;
  assert.equal(root.tagName.toLowerCase(), 'div');
  assert.equal(root.namespaceURI, XHTML_NS);
  assert.equal(root.getAttribute('class'), 'panel');
  assert.equal(root.getAttribute('data-id'), '7');
  assert.equal(root.getAttribute('aria-live'), 'polite');
  const label = root.childNodes[0];
  assert.equal(label.getAttribute('for'), 'inp');
  assert.equal(label.getAttribute('hidden'), '');
  assert.equal(label.getAttribute('spellcheck'), null);
  const input = root.childNodes[1];
  assert.equal(input.getAttribute('type'), 'text');
  assert.equal(input.getAttribute('placeholder'), 'type...');
  assert.equal(input.required, true);

  const textNode = root.childNodes[2];
  assert.equal(textNode.nodeValue, 'hello');
  assert.equal(root.textContent, 'Namehello');

  handle.update({ id: 8, ph: 'next', text: 'world' });
  assert.equal(container.firstChild, root, 'root div reused');
  assert.equal(root.getAttribute('data-id'), '8');
  assert.equal(input.getAttribute('placeholder'), 'next');
  assert.equal(root.childNodes[2], textNode, 'text node reused');
  assert.equal(textNode.nodeValue, 'world');
  assert.equal(textNode.data, 'world');

  // Removing className/boolean attr
  handle.update({ id: 9, ph: null, text: 'x' });
  assert.equal(input.hasAttribute('placeholder'), false);
});

test('style: kebab-case and camelCase via object, cleanup removed keys, clear null/false/empty, string cssText', () => {
  const rt = loadMiniDOMInMode('cjs').createRuntime();
  const { container } = makeContainer();
  const h = rt.h;

  const handle = rt.render((p) => h('div', { style: p.style }), { style: { color: 'red', backgroundColor: 'blue', 'font-size': '14px', opacity: 0 } }, container);
  const el = container.firstChild;
  assert.equal(el.style.getPropertyValue('color'), 'red');
  assert.equal(el.style.getPropertyValue('background-color'), 'blue');
  assert.equal(el.style.backgroundColor, 'blue');
  assert.equal(el.style.getPropertyValue('font-size'), '14px');
  assert.equal(el.style.getPropertyValue('opacity'), '0');

  handle.update({ style: { color: 'green', marginTop: '4px', backgroundColor: null } });
  assert.equal(el.style.getPropertyValue('color'), 'green');
  assert.equal(el.style.getPropertyValue('background-color'), '', 'backgroundColor cleared');
  assert.equal(el.style.getPropertyValue('font-size'), '', 'removed key font-size cleared');
  assert.equal(el.style.getPropertyValue('opacity'), '', 'removed key opacity cleared');
  assert.equal(el.style.getPropertyValue('margin-top'), '4px');

  handle.update({ style: { color: '' } });
  assert.equal(el.style.getPropertyValue('color'), '', 'empty string clears property');

  handle.update({ style: 'display: flex; gap: 8px;' });
  assert.equal(el.style.getPropertyValue('display'), 'flex');
  assert.equal(el.style.getPropertyValue('gap'), '8px');

  handle.update({ style: { padding: '2px' } });
  assert.equal(el.style.getPropertyValue('display'), '', 'previous string styles cleared when switching to object');
  assert.equal(el.style.getPropertyValue('padding'), '2px');

  handle.update({ style: null });
  assert.equal(el.style.cssText, '');
});

test('special DOM properties: value minimal writes (null->""), checked, disabled, readOnly, autofocus, required', () => {
  const rt = loadMiniDOMInMode('cjs').createRuntime();
  const { container } = makeContainer();
  const h = rt.h;

  const handle = rt.render((p) => h('input', {
    value: p.value,
    checked: p.checked,
    disabled: p.disabled,
    readOnly: p.readOnly,
    autofocus: p.autofocus,
    required: p.required,
    multiple: p.multiple,
    selected: p.selected
  }), { value: 'abc', checked: false, disabled: false }, container);

  const input = container.firstChild;
  assert.equal(input.value, 'abc');
  assert.equal(input.valueWrites, 1, 'initial value write');

  // Simulate user typing cursor position / focus: same value must not be rewritten
  input.valueWrites = 0;
  handle.update({ value: 'abc', checked: true, disabled: true });
  assert.equal(input.valueWrites, 0, 'unchanged value not rewritten');
  assert.equal(input.checked, true);
  assert.equal(input.disabled, true);

  handle.update({ value: null, checked: false });
  assert.equal(input.value, '', 'null value becomes empty string');
  assert.equal(input.valueWrites, 1);
  assert.equal(input.checked, false);

  handle.update({ value: 0, disabled: true, readOnly: true, autofocus: true, required: true, multiple: true, selected: true });
  assert.equal(input.value, '0');
  assert.equal(input.readOnly, true, 'readOnly property name mapped');
  assert.equal(input.autofocus, true, 'autofocus property name mapped');
  assert.equal(input.required, true);
  assert.equal(input.multiple, true);
  assert.equal(input.selected, true);
});

test('events: onXxx mapped to lowercase event names, stable proxy listener, latest handler, removal on null', () => {
  const rt = loadMiniDOMInMode('cjs').createRuntime();
  const { container } = makeContainer();
  const h = rt.h;

  const calls = [];
  const handle = rt.render((p) => h('button', {
    onClick: p.onClick,
    onKeyDown: p.onKeyDown,
    onInput: p.onInput
  }, 'btn'), {
    onClick: (e) => calls.push(['first', e.detail]),
    onKeyDown: (e) => calls.push(['key', e.key])
  }, container);

  const btn = container.firstChild;
  assert.equal(btn.listenerCount('click'), 1);
  assert.equal(btn.listenerCount('keydown'), 1);

  btn.dispatchEvent({ type: 'click', detail: 3 });
  assert.deepEqual(calls, [['first', 3]]);

  handle.update({
    onClick: (e) => calls.push(['second', e.detail]),
    onKeyDown: null
  });
  assert.equal(btn.listenerCount('click'), 1, 'no duplicate click listeners stacked');
  assert.equal(btn.listenerCount('keydown'), 0, 'keydown listener removed when handler null');

  btn.dispatchEvent({ type: 'click', detail: 9 });
  assert.deepEqual(calls, [['first', 3], ['second', 9]]);

  btn.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(calls.length, 2, 'removed keydown handler not called');

  handle.update({});
  assert.equal(btn.listenerCount('click'), 0, 'click listener removed when handler omitted');
});

test('SVG namespace: createElementNS for svg context and known SVG tags, exact attribute case', () => {
  const rt = loadMiniDOMInMode('cjs').createRuntime();
  const { container } = makeContainer();
  const h = rt.h;

  rt.render(() => h('div', null,
    h('svg', { viewBox: '0 0 24 24', width: 24 },
      h('g', null,
        h('path', { d: 'M0 0L10 10', 'stroke-width': 2, fill: 'none' }),
        h('circle', { cx: 5, cy: 5, r: 4 }),
        h('rect', { x: 1, y: 2 }),
        h('line', { x1: 0, y1: 0, x2: 1, y2: 1 }),
        h('polyline', { points: '0,0 1,1' }),
        h('polygon', { points: '0,0 1,1 2,0' }),
        h('ellipse', { cx: 2, cy: 3 }),
        h('defs', null, h('linearGradient', { id: 'g1' }, h('stop', { offset: '0%' }))),
        h('clipPath', { id: 'cp' }, h('use', { href: '#a' })),
        h('mask', { id: 'm1' })
      )
    ),
    h('g', null, h('path')),
    h('span', null, 'html')
  ), {}, container);

  const div = container.firstChild;
  assert.equal(div.namespaceURI, XHTML_NS);
  const svg = div.childNodes[0];
  assert.equal(svg.namespaceURI, SVG_NS);
  assert.equal(svg.getAttribute('viewBox'), '0 0 24 24', 'viewBox casing preserved');
  assert.equal(svg.getAttribute('viewbox'), null);

  const g = svg.firstChild;
  assert.equal(g.namespaceURI, SVG_NS);
  for (const child of g.childNodes) {
    assert.equal(child.namespaceURI, SVG_NS, `${child.tagName} should be SVG namespace`);
  }
  const path = g.childNodes[0];
  assert.equal(path.getAttribute('stroke-width'), '2');
  assert.equal(path.getAttribute('d'), 'M0 0L10 10');

  // Tag in SVG tag list even outside <svg>
  assert.equal(div.childNodes[1].namespaceURI, SVG_NS);
  assert.equal(div.childNodes[1].firstChild.namespaceURI, SVG_NS);
  assert.equal(div.childNodes[2].namespaceURI, XHTML_NS);
});

test('keyed children reconciliation: reorder/insert/remove reuses DOM nodes and preserves input focus state', () => {
  const rt = loadMiniDOMInMode('cjs').createRuntime();
  const { container } = makeContainer();
  const h = rt.h;

  const Item = ({ label }) => h('li', { className: 'row' },
    h('input', { className: 'row-input', placeholder: label }),
    label
  );

  const renderList = (keys) => rt.render((props) =>
    h('ul', null, props.keys.map((k) => h(Item, { key: k, label: k }))), { keys }, container);

  const handle = renderList(['a', 'b', 'c', 'd']);
  const ul = container.firstChild;
  const [liA, liB, liC, liD] = ul.childNodes;
  const inputB = liB.childNodes[0];
  inputB.value = 'typed-by-user';
  inputB.focused = true; // marker property on fake DOM node

  handle.update({ keys: ['d', 'b', 'a', 'e'] });
  assert.equal(ul.childNodes.length, 4);
  assert.equal(ul.childNodes[0], liD);
  assert.equal(ul.childNodes[1], liB, 'li B reused and moved');
  assert.equal(ul.childNodes[2], liA, 'li A reused and moved');
  assert.equal(ul.childNodes[3].textContent, 'e');
  assert.equal(liB.childNodes[0], inputB);
  assert.equal(inputB.value, 'typed-by-user', 'input DOM value not clobbered by rebuild');
  assert.equal(inputB.focused, true);
  assert.equal(liC.parentNode, null, 'removed key c node detached');
  assert.deepEqual(Array.from(ul.childNodes).map((n) => n.textContent), ['d', 'b', 'a', 'e']);
});

test('keyed children: same key different tag replaces node; mixed keyed/unkeyed; multiple root nodes cleanup only own nodes', () => {
  const rt = loadMiniDOMInMode('cjs').createRuntime();
  const { container } = makeContainer();
  const h = rt.h;

  const preexisting = container.ownerDocument.createElement('p');
  preexisting.textContent = 'keep me';
  container.appendChild(preexisting);

  const handle = rt.render((p) => [
    h('div', { key: 'x' }, p.mode === 1 ? 'first' : 'second'),
    h(p.mode === 1 ? 'span' : 'strong', { key: 'y' }, 'swap'),
    h('div', null, 'unkeyed')
  ], { mode: 1 }, container);

  assert.equal(container.childNodes.length, 4);
  assert.equal(container.childNodes[0], preexisting);
  const rootDiv = container.childNodes[1];
  const span = container.childNodes[2];
  const unkeyedDiv = container.childNodes[3];

  handle.update({ mode: 2 });
  assert.equal(container.childNodes[1], rootDiv, 'keyed div reused');
  assert.equal(rootDiv.textContent, 'second');
  assert.equal(container.childNodes[2].tagName.toLowerCase(), 'strong');
  assert.equal(container.childNodes[2] === span, false, 'different tag with same key replaced');
  assert.equal(span.parentNode, null);
  assert.equal(container.childNodes[3], unkeyedDiv, 'unkeyed div reused');

  handle.unmount();
  assert.equal(container.childNodes.length, 1);
  assert.equal(container.childNodes[0], preexisting, 'pre-existing sibling untouched after unmount');
});

test('unkeyed same tag children reuse DOM nodes and update text/attributes', () => {
  const rt = loadMiniDOMInMode('cjs').createRuntime();
  const { container } = makeContainer();
  const h = rt.h;

  const handle = rt.render((p) => h('div', null,
    p.items.map((t) => h('span', { className: 'item' }, t))
  ), { items: ['a', 'b'] }, container);

  const parent = container.firstChild;
  const [s0, s1] = parent.childNodes;
  handle.update({ items: ['c', 'd', 'e'] });
  assert.equal(parent.childNodes.length, 3);
  assert.equal(parent.childNodes[0], s0);
  assert.equal(parent.childNodes[1], s1);
  assert.equal(parent.textContent, 'cde');
});

test('useState: microtask batching, functional updates, Object.is bailout, stable setter, after unmount noop', async () => {
  const rt = loadMiniDOMInMode('cjs').createRuntime();
  const { container } = makeContainer();
  const h = rt.h;

  let renderCount = 0;
  let setters = [];
  let currentSet = null;

  function App(props) {
    const [count, setCount] = rt.useState(props.start);
    const [nan, setNan] = rt.useState(NaN);
    renderCount++;
    currentSet = setCount;
    setters.push(setCount);
    rt.__setNan = setNan;
    return h('div', null, `count=${count};nan=${Number.isNaN(nan)}`);
  }

  const handle = rt.render(App, { start: 1 }, container);
  assert.equal(renderCount, 1);
  assert.equal(container.textContent, 'count=1;nan=true');

  currentSet(2);
  currentSet((prev) => prev + 3);
  currentSet((prev) => prev * 2);
  assert.equal(renderCount, 1, 'not rendered synchronously before microtask');

  await flushMicrotasks();
  assert.equal(renderCount, 2, 'multiple setStates batched into one render');
  assert.equal(container.textContent, 'count=10;nan=true');
  assert.equal(setters[0], currentSet, 'setState identity stable across renders');

  // Object.is bailout: same value and NaN -> NaN
  currentSet((prev) => prev);
  rt.__setNan(NaN);
  await flushMicrotasks();
  assert.equal(renderCount, 2, 'Object.is equal values do not trigger re-render');

  // NaN -> 1 via direct set, then 0 vs -0 distinct in Object.is
  currentSet(0);
  await flushMicrotasks();
  assert.equal(renderCount, 3);
  currentSet(-0);
  await flushMicrotasks();
  assert.equal(renderCount, 4, 'Object.is distinguishes +0 and -0');

  // Props update preserves state
  handle.update({ start: 999 });
  assert.equal(renderCount, 5);
  assert.equal(container.textContent, 'count=0;nan=true');

  handle.unmount();
  assert.equal(container.childNodes.length, 0);
  currentSet(100);
  await flushMicrotasks();
  assert.equal(renderCount, 5, 'setState after unmount is a no-op');
  assert.equal(container.childNodes.length, 0);
});

test('runtime.unmount() method also unmounts current root', () => {
  const rt = loadMiniDOMInMode('cjs').createRuntime();
  const { container } = makeContainer();
  rt.render(() => rt.h('span', null, 'x'), {}, container);
  assert.equal(container.childNodes.length, 1);
  rt.unmount();
  assert.equal(container.childNodes.length, 0);
});

test('mount(container, Component, initialProps) alias works', () => {
  const rt = loadMiniDOMInMode('cjs').createRuntime();
  const { container } = makeContainer();
  const handle = rt.mount(container, (p) => rt.h('p', null, p.msg), { msg: 'via mount' });
  assert.equal(container.textContent, 'via mount');
  handle.update({ msg: 'updated' });
  assert.equal(container.textContent, 'updated');
  handle.unmount();
  assert.equal(container.childNodes.length, 0);
});

test('useEffect: after DOM commit, deps comparison, cleanup order, unmount cleanup, no deps runs each render', async () => {
  const rt = loadMiniDOMInMode('cjs').createRuntime();
  const { container } = makeContainer();
  const h = rt.h;

  const log = [];
  let setOther;

  function App(props) {
    const [count, setCount] = rt.useState(0);
    setOther = setCount;
    rt.useEffect(() => {
      // DOM must already be committed when effect runs
      const committedText = container.textContent;
      log.push(['effect-count', count, committedText]);
      return () => log.push(['cleanup-count', count]);
    }, [count]);

    rt.useEffect(() => {
      log.push(['effect-every']);
    });

    rt.useEffect(() => {
      log.push(['effect-mount-only']);
      return () => log.push(['cleanup-mount-only']);
    }, []);

    return h('div', null, `v=${count}`);
  }

  const handle = rt.render(App, {}, container);
  assert.deepEqual(log, [
    ['effect-count', 0, 'v=0'],
    ['effect-every'],
    ['effect-mount-only']
  ]);

  log.length = 0;
  setOther(1);
  await flushMicrotasks();
  assert.deepEqual(log, [
    ['cleanup-count', 0],
    ['effect-count', 1, 'v=1'],
    ['effect-every']
  ]);

  log.length = 0;
  handle.update({});
  assert.deepEqual(log, [['effect-every']], 'deps unchanged skip effect, no-deps effect runs');

  log.length = 0;
  handle.unmount();
  assert.equal(log.length, 2);
  assert.ok(log.some((entry) => entry[0] === 'cleanup-count' && entry[1] === 1));
  assert.ok(log.some((entry) => entry[0] === 'cleanup-mount-only'));
});

test('useEffect: effect calling setState schedules follow-up render without infinite loop', async () => {
  const rt = loadMiniDOMInMode('cjs').createRuntime();
  const { container } = makeContainer();
  const h = rt.h;

  let renders = 0;
  let cleanups = 0;

  function App() {
    const [ready, setReady] = rt.useState(false);
    renders++;
    rt.useEffect(() => {
      if (!ready) {
        setReady(true);
      }
      return () => { cleanups++; };
    }, [ready]);
    return h('div', null, ready ? 'ready' : 'loading');
  }

  rt.render(App, {}, container);
  assert.equal(container.textContent, 'loading');
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(container.textContent, 'ready');
  assert.equal(renders, 2, 'exactly two renders (initial + effect update)');
  assert.equal(cleanups, 1, 'first effect cleaned up once when deps changed');
});

test('useMemo / useCallback / useRef semantics across renders', async () => {
  const rt = loadMiniDOMInMode('cjs').createRuntime();
  const { container } = makeContainer();
  const h = rt.h;

  let computeCalls = 0;
  let memoValue;
  let cbA;
  let cbB;
  let refObj;

  function App(props) {
    const [tick, setTick] = rt.useState(0);
    rt.useEffect(() => { /* noop */ }, [tick]);
    memoValue = rt.useMemo(() => {
      computeCalls++;
      return props.a * 10;
    }, [props.a]);
    cbA = rt.useCallback(() => props.a, [props.a]);
    cbB = rt.useCallback(() => tick, [tick]);
    refObj = rt.useRef('initial');
    rt.__setTick = setTick;
    return h('div', null, String(memoValue));
  }

  const handle = rt.render(App, { a: 2 }, container);
  assert.equal(memoValue, 20);
  assert.equal(computeCalls, 1);
  assert.equal(refObj.current, 'initial');
  refObj.current = 'mutated';

  const firstCbA = cbA;
  handle.update({ a: 2 });
  assert.equal(computeCalls, 1, 'memo cached when deps unchanged');
  assert.equal(cbA, firstCbA, 'callback stable when deps unchanged');

  handle.update({ a: 3 });
  assert.equal(computeCalls, 2, 'memo recomputes on dep change');
  assert.equal(memoValue, 30);
  assert.notEqual(cbA, firstCbA);
  assert.equal(cbA(), 3);

  rt.__setTick(1);
  await flushMicrotasks();
  assert.equal(computeCalls, 2);
  assert.equal(refObj.current, 'mutated', 'ref persists .current mutation across renders');
});

test('dangerouslySetInnerHTML: sets innerHTML, only updates on string change, ignores children diff, unmounts cleanly', () => {
  const rt = loadMiniDOMInMode('cjs').createRuntime();
  const { container } = makeContainer();
  const h = rt.h;

  const handle = rt.render((p) => h('div', {
    dangerouslySetInnerHTML: p.html !== undefined ? { __html: p.html } : undefined
  }, p.html !== undefined ? 'ignored child' : h('span', null, 'normal')), { html: '<b>bold</b>' }, container);

  const div = container.firstChild;
  assert.equal(div.innerHTML, '<b>bold</b>');
  assert.equal(div.innerHTMLWrites, 1);
  assert.equal(div.textContent, 'bold');
  assert.equal(div.childNodes.length, 0, 'vnode children ignored while innerHTML set');

  handle.update({ html: '<b>bold</b>' });
  assert.equal(div.innerHTMLWrites, 1, 'innerHTML not reassigned when html string unchanged');

  handle.update({ html: '<i>italic</i>' });
  assert.equal(div.innerHTML, '<i>italic</i>');
  assert.equal(div.innerHTMLWrites, 2);

  // Switch back to normal children
  handle.update({ html: undefined });
  assert.equal(div.textContent, 'normal');
  assert.equal(div.childNodes.length, 1);
  assert.equal(div.childNodes[0].tagName.toLowerCase(), 'span');

  handle.unmount();
  assert.equal(container.childNodes.length, 0);
});

test('hooks rules: shared-view style App uses hooks while child components are pure h callers, works across CJS/global/bare runtimes', async () => {
  for (const mode of ['cjs', 'global', 'bare']) {
    const StudioMiniDOM = loadMiniDOMInMode(mode);
    const rt = StudioMiniDOM.createRuntime();
    const h = rt.h;
    const { container } = makeContainer();

    const PureChild = (props) => h('li', null, props.text);

    function App(props) {
      const [items, setItems] = rt.useState(() => ['one']);
      const ref = rt.useRef(0);
      ref.current++;
      const memoJoined = rt.useMemo(() => items.join(','), [items]);
      const onAdd = rt.useCallback(() => setItems((prev) => [...prev, props.label || 'next']), [props.label, setItems]);
      rt.useEffect(() => {
        if (props.autoAdd) onAdd();
      }, [props.autoAdd]);
      return h('div', { className: 'app' },
        h('button', { onClick: onAdd }, 'add'),
        h('p', null, memoJoined),
        h('ul', null, items.map((it, i) => h(PureChild, { key: it, text: it, idx: i })))
      );
    }

    const handle = rt.render(App, { label: 'two' }, container);
    assert.ok(container.textContent.includes('one'));
    const btn = container.firstChild.childNodes[0];
    btn.dispatchEvent({ type: 'click' });
    await flushMicrotasks();
    assert.ok(container.textContent.includes('one,two'), `${mode} runtime click->state->render works`);
    handle.unmount();
    assert.equal(container.childNodes.length, 0);
  }
});
