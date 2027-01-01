/*
 * StudioMiniDOM — zero-dependency lightweight React-compatible subset renderer.
 * Plain browser script (non-ESM): works as a browser global (window.StudioMiniDOM),
 * CommonJS module, or inside a bare Node `vm` context without window/document.
 */
(function (rootScope) {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var XHTML_NS = 'http://www.w3.org/1999/xhtml';

  var SVG_TAGS = {
    svg: true,
    g: true,
    path: true,
    circle: true,
    rect: true,
    line: true,
    polyline: true,
    polygon: true,
    ellipse: true,
    defs: true,
    linearGradient: true,
    radialGradient: true,
    stop: true,
    use: true,
    clipPath: true,
    mask: true,
    text: true,
    tspan: true,
    title: true,
    desc: true,
    marker: true,
    pattern: true,
    symbol: true,
    image: true
  };

  var BOOL_PROPS = {
    disabled: 'disabled',
    selected: 'selected',
    multiple: 'multiple',
    autofocus: 'autofocus',
    autoFocus: 'autofocus',
    readOnly: 'readOnly',
    readonly: 'readOnly',
    required: 'required'
  };

  var hasOwn = Object.prototype.hasOwnProperty;
  var objectIs = Object.is || function (a, b) {
    if (a === b) return a !== 0 || 1 / a === 1 / b;
    return a !== a && b !== b;
  };

  function scheduleMicrotask(cb) {
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(cb);
    } else if (typeof Promise !== 'undefined') {
      Promise.resolve().then(cb);
    } else {
      setTimeout(cb, 0);
    }
  }

  function isTextVnode(vnode) {
    return !!vnode && typeof vnode === 'object' && hasOwn.call(vnode, '__text');
  }

  function normalizeChildren(list) {
    var out = [];
    function push(item) {
      if (item === null || item === undefined || typeof item === 'boolean') return;
      if (Array.isArray(item)) {
        for (var i = 0; i < item.length; i++) push(item[i]);
        return;
      }
      if (typeof item === 'string' || typeof item === 'number') {
        out.push({ __text: String(item) });
        return;
      }
      if (typeof item === 'object') {
        if (item.__fragment && Array.isArray(item.children)) {
          for (var j = 0; j < item.children.length; j++) push(item.children[j]);
          return;
        }
        out.push(item);
      }
    }
    if (list) {
      for (var i = 0; i < list.length; i++) push(list[i]);
    }
    return out;
  }

  function h(type, props) {
    var rawChildren = Array.prototype.slice.call(arguments, 2);
    var flatChildren = normalizeChildren(rawChildren);

    if (typeof type === 'function') {
      var componentProps = {};
      if (props) {
        for (var pk in props) {
          if (hasOwn.call(props, pk)) componentProps[pk] = props[pk];
        }
      }
      componentProps.children = flatChildren;
      var result = type(componentProps);
      if (result === null || result === undefined || typeof result === 'boolean') return null;
      if (Array.isArray(result)) return normalizeChildren(result);
      if (typeof result === 'string' || typeof result === 'number') {
        result = { __text: String(result) };
      }
      var compKey = props && props.key !== undefined ? props.key : null;
      if (result && typeof result === 'object' && compKey !== null) {
        var keyedResult = {};
        for (var rk in result) {
          if (hasOwn.call(result, rk)) keyedResult[rk] = result[rk];
        }
        keyedResult.key = compKey;
        return keyedResult;
      }
      return result;
    }

    var cleanProps = {};
    var key = null;
    if (props) {
      for (var k in props) {
        if (hasOwn.call(props, k)) {
          if (k === 'key') {
            key = props[k] !== null && props[k] !== undefined ? props[k] : null;
          } else {
            cleanProps[k] = props[k];
          }
        }
      }
    }

    return {
      type: type,
      props: cleanProps,
      key: key,
      children: flatChildren
    };
  }

  function toKebab(name) {
    if (name.indexOf('--') === 0) return name;
    return name.replace(/[A-Z]/g, function (ch) {
      return '-' + ch.toLowerCase();
    });
  }

  function setStyleProp(styleObj, name, value) {
    var kebab = toKebab(name);
    if (typeof styleObj.setProperty === 'function') {
      styleObj.setProperty(kebab, String(value));
    } else {
      styleObj[kebab] = String(value);
    }
  }

  function removeStyleProp(styleObj, name) {
    var kebab = toKebab(name);
    if (typeof styleObj.removeProperty === 'function') {
      styleObj.removeProperty(kebab);
    }
    if (styleObj[kebab] !== undefined) {
      try { styleObj[kebab] = ''; } catch (e) { /* ignore */ }
    }
    if (kebab !== name && styleObj[name] !== undefined) {
      try { styleObj[name] = ''; } catch (e) { /* ignore */ }
    }
  }

  function applyStyle(dom, prevStyle, nextStyle) {
    var styleObj = dom.style;
    if (!styleObj) {
      if (nextStyle === null || nextStyle === undefined || nextStyle === false) {
        dom.removeAttribute('style');
      } else if (typeof nextStyle === 'string') {
        dom.setAttribute('style', nextStyle);
      }
      return;
    }

    if (typeof nextStyle === 'string') {
      styleObj.cssText = nextStyle;
      return;
    }

    if (nextStyle === null || nextStyle === undefined || nextStyle === false || nextStyle === '') {
      styleObj.cssText = '';
      return;
    }

    if (typeof nextStyle !== 'object') return;

    // If previously a string (or unknown leftover cssText), clear once before object rules.
    if (typeof prevStyle === 'string') {
      styleObj.cssText = '';
    }

    if (prevStyle && typeof prevStyle === 'object') {
      for (var prevKey in prevStyle) {
        if (hasOwn.call(prevStyle, prevKey) && !(prevKey in nextStyle)) {
          removeStyleProp(styleObj, prevKey);
        }
      }
    }

    for (var key in nextStyle) {
      if (!hasOwn.call(nextStyle, key)) continue;
      var value = nextStyle[key];
      if (value === null || value === undefined || value === false || value === '') {
        removeStyleProp(styleObj, key);
      } else {
        setStyleProp(styleObj, key, value);
      }
    }
  }

  function getInnerHtml(props) {
    if (!props) return null;
    var htmlProp = props.dangerouslySetInnerHTML;
    if (!htmlProp || typeof htmlProp !== 'object') return null;
    if (!('__html' in htmlProp)) return null;
    return htmlProp.__html === null || htmlProp.__html === undefined ? '' : String(htmlProp.__html);
  }

  function clearAllDomChildren(dom) {
    if (dom.childNodes && typeof dom.removeChild === 'function') {
      while (dom.childNodes.length > 0) {
        dom.removeChild(dom.childNodes[dom.childNodes.length - 1]);
      }
    } else {
      dom.innerHTML = '';
    }
  }

  function patchProps(dom, oldProps, newProps) {
    oldProps = oldProps || {};
    newProps = newProps || {};

    var keys = [];
    var seen = {};
    for (var ok in oldProps) {
      if (hasOwn.call(oldProps, ok) && !seen[ok]) {
        seen[ok] = true;
        keys.push(ok);
      }
    }
    for (var nk in newProps) {
      if (hasOwn.call(newProps, nk) && !seen[nk]) {
        seen[nk] = true;
        keys.push(nk);
      }
    }

    if (!dom.__handlers) dom.__handlers = Object.create(null);
    if (!dom.__proxies) dom.__proxies = Object.create(null);

    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (key === 'key' || key === 'children' || key === 'dangerouslySetInnerHTML' || key === 'ref') {
        continue;
      }

      var oldVal = oldProps[key];
      var newVal = newProps[key];

      if (key === 'style') {
        applyStyle(dom, oldVal, newVal);
        continue;
      }

      // Event handlers: onClick -> click, onKeyDown -> keydown, etc.
      if (key.length > 2 && key.charAt(0) === 'o' && key.charAt(1) === 'n' && /^[A-Z]/.test(key.charAt(2))) {
        var eventName = key.slice(2).toLowerCase();
        var handler = typeof newVal === 'function' ? newVal : null;
        dom.__handlers[eventName] = handler;
        var proxy = dom.__proxies[eventName];
        if (handler) {
          if (!proxy) {
            proxy = (function (domRef, evName) {
              return function (event) {
                var fn = domRef.__handlers && domRef.__handlers[evName];
                if (typeof fn === 'function') return fn(event);
              };
            })(dom, eventName);
            dom.__proxies[eventName] = proxy;
            dom.addEventListener(eventName, proxy);
          }
        } else if (proxy) {
          dom.removeEventListener(eventName, proxy);
          delete dom.__proxies[eventName];
        }
        continue;
      }

      // Special DOM properties
      if (key === 'value') {
        var strVal = newVal === null || newVal === undefined ? '' : String(newVal);
        if (dom.value !== strVal) dom.value = strVal;
        continue;
      }
      if (key === 'checked') {
        var checkedVal = !!newVal;
        if (!!dom.checked !== checkedVal) dom.checked = checkedVal;
        continue;
      }
      if (hasOwn.call(BOOL_PROPS, key)) {
        var propName = BOOL_PROPS[key];
        var boolVal = !!newVal;
        if (!!dom[propName] !== boolVal) dom[propName] = boolVal;
        continue;
      }

      if (key === 'className' || key === 'htmlFor') {
        var mappedAttr = key === 'className' ? 'class' : 'for';
        if (newVal === null || newVal === undefined || newVal === false) {
          dom.removeAttribute(mappedAttr);
        } else {
          dom.setAttribute(mappedAttr, String(newVal));
        }
        continue;
      }

      // data-* / aria-* keep exact name and stringify values (aria-pressed="true").
      if (key.indexOf('data-') === 0 || key.indexOf('aria-') === 0) {
        if (newVal === null || newVal === undefined) {
          dom.removeAttribute(key);
        } else {
          dom.setAttribute(key, String(newVal));
        }
        continue;
      }

      // Ref objects: attach DOM node to ref.current
      if (key === 'ref') continue;

      // Generic attributes: preserve exact casing (e.g. SVG viewBox, stroke-width).
      if (newVal === true) {
        dom.setAttribute(key, '');
      } else if (newVal === false || newVal === null || newVal === undefined) {
        dom.removeAttribute(key);
      } else {
        dom.setAttribute(key, String(newVal));
      }
    }

    // Attach refs passed in props (optional convenience, ignored in DOM attributes).
    if (oldProps.ref && typeof oldProps.ref === 'object' && oldProps.ref !== newProps.ref) {
      oldProps.ref.current = null;
    }
    if (newProps.ref && typeof newProps.ref === 'object') {
      newProps.ref.current = dom;
    }

    // dangerouslySetInnerHTML handling
    var nextHtml = getInnerHtml(newProps);
    if (nextHtml !== null) {
      if (dom.__miniHtml !== nextHtml) {
        clearAllDomChildren(dom);
        dom.innerHTML = nextHtml;
        dom.__miniHtml = nextHtml;
      }
      return true;
    }

    if (dom.__miniHtml !== undefined && dom.__miniHtml !== null) {
      clearAllDomChildren(dom);
      dom.__miniHtml = null;
    }
    return false;
  }

  function isSvgContextForTag(tag, parentIsSvg) {
    if (tag === 'foreignObject') return false;
    if (parentIsSvg || tag === 'svg') return true;
    return !!SVG_TAGS[tag];
  }

  function childIsSvgContext(tag, svgContext) {
    if (tag === 'foreignObject') return false;
    return svgContext;
  }

  function createDom(vnode, doc, parentIsSvg) {
    if (isTextVnode(vnode)) {
      return doc.createTextNode(vnode.__text);
    }

    var tag = vnode.type;
    var useSvg = isSvgContextForTag(tag, parentIsSvg);
    var dom;
    if (useSvg && typeof doc.createElementNS === 'function') {
      dom = doc.createElementNS(SVG_NS, tag);
    } else {
      dom = doc.createElement(tag);
    }
    dom.__handlers = Object.create(null);
    dom.__proxies = Object.create(null);
    dom.__miniHtml = null;
    dom.__miniVnodes = [];
    dom.__miniDoms = [];

    var props = vnode.props || {};
    var usedHtml = patchProps(dom, {}, props);
    if (!usedHtml) {
      var childSvg = childIsSvgContext(tag, useSvg || dom.namespaceURI === SVG_NS);
      var newChildren = normalizeChildren(vnode.children);
      dom.__miniDoms = reconcileChildren(dom, [], newChildren, [], childSvg);
      dom.__miniVnodes = newChildren;
    } else {
      dom.__miniVnodes = [];
      dom.__miniDoms = [];
    }
    return dom;
  }

  function canReuseDom(oldVnode, newVnode, parentDom) {
    if (!oldVnode || !newVnode) return false;
    if (isTextVnode(oldVnode) || isTextVnode(newVnode)) {
      return isTextVnode(oldVnode) && isTextVnode(newVnode);
    }
    if (oldVnode.type !== newVnode.type) return false;
    var oldKey = oldVnode.key === undefined ? null : oldVnode.key;
    var newKey = newVnode.key === undefined ? null : newVnode.key;
    if ((oldKey === null || newKey === null) && oldKey !== newKey) return false;
    if (oldKey !== null && newKey !== null && String(oldKey) !== String(newKey)) return false;
    return true;
  }

  function getNextSibling(node) {
    if ('nextSibling' in node) return node.nextSibling;
    var parent = node.parentNode;
    if (!parent || !parent.childNodes) return null;
    var siblings = parent.childNodes;
    for (var i = 0; i < siblings.length; i++) {
      if (siblings[i] === node) {
        return i + 1 < siblings.length ? siblings[i + 1] : null;
      }
    }
    return null;
  }

  function patchElementOrText(parentDom, oldVnode, newVnode, dom, parentIsSvg) {
    if (isTextVnode(newVnode)) {
      if (oldVnode.__text !== newVnode.__text) {
        dom.nodeValue = newVnode.__text;
      }
      return dom;
    }

    var doc = parentDom.ownerDocument || (dom && dom.ownerDocument);
    var tag = newVnode.type;
    var expectedSvg = isSvgContextForTag(tag, parentIsSvg);
    var domIsSvg = dom.namespaceURI === SVG_NS;

    // Namespace mismatch (same tag name in HTML vs SVG) -> recreate.
    if (expectedSvg !== domIsSvg) {
      return createDom(newVnode, doc, parentIsSvg);
    }

    var usedHtml = patchProps(dom, oldVnode.props || {}, newVnode.props || {});
    if (usedHtml) {
      dom.__miniVnodes = [];
      dom.__miniDoms = [];
    } else {
      var childSvg = childIsSvgContext(tag, expectedSvg);
      var newChildren = normalizeChildren(newVnode.children);
      var nextDomChildren = reconcileChildren(
        dom,
        dom.__miniVnodes || [],
        newChildren,
        dom.__miniDoms || [],
        childSvg
      );
      dom.__miniVnodes = newChildren;
      dom.__miniDoms = nextDomChildren;
    }
    return dom;
  }

  function reconcileChildren(parentDom, oldVnodes, newVnodes, oldDomNodes, parentIsSvg) {
    oldVnodes = oldVnodes || [];
    oldDomNodes = oldDomNodes || [];
    newVnodes = normalizeChildren(newVnodes);

    var doc = parentDom.ownerDocument || (oldDomNodes[0] && oldDomNodes[0].ownerDocument);
    if (!doc && typeof document !== 'undefined') doc = document;

    var oldLength = Math.min(oldVnodes.length, oldDomNodes.length);
    var used = new Array(oldLength);
    for (var u = 0; u < oldLength; u++) used[u] = false;

    // Map keyed old vnodes -> index
    var oldByKey = Object.create(null);
    var hasAnyKey = false;
    for (var i = 0; i < oldLength; i++) {
      var k = oldVnodes[i] && oldVnodes[i].key;
      if (k !== null && k !== undefined) {
        hasAnyKey = true;
        var mapKey = '$' + String(k);
        if (!(mapKey in oldByKey)) oldByKey[mapKey] = i;
      }
    }

    var nextVnodes = [];
    var nextDoms = [];
    var matchedOldIndex = new Array(newVnodes.length);
    for (var m = 0; m < matchedOldIndex.length; m++) matchedOldIndex[m] = -1;

    for (var j = 0; j < newVnodes.length; j++) {
      var nv = newVnodes[j];
      var matchedIdx = -1;

      var nk = nv && nv.key;
      if (nk !== null && nk !== undefined && hasAnyKey) {
        var mk = '$' + String(nk);
        if (mk in oldByKey) {
          var cand = oldByKey[mk];
          if (!used[cand] && canReuseDom(oldVnodes[cand], nv, parentDom)) {
            matchedIdx = cand;
          }
        }
      }

      if (matchedIdx === -1 && (nk === null || nk === undefined)) {
        // Unkeyed: try same position first, then first unused compatible unkeyed vnode.
        if (j < oldLength && !used[j]) {
          var posKey = oldVnodes[j] && oldVnodes[j].key;
          if ((posKey === null || posKey === undefined) && canReuseDom(oldVnodes[j], nv, parentDom)) {
            matchedIdx = j;
          }
        }
        if (matchedIdx === -1) {
          for (var s = 0; s < oldLength; s++) {
            if (used[s]) continue;
            var sKey = oldVnodes[s] && oldVnodes[s].key;
            if (sKey !== null && sKey !== undefined) continue;
            if (canReuseDom(oldVnodes[s], nv, parentDom)) {
              matchedIdx = s;
              break;
            }
          }
        }
      }

      var domNode;
      if (matchedIdx !== -1) {
        used[matchedIdx] = true;
        domNode = patchElementOrText(parentDom, oldVnodes[matchedIdx], nv, oldDomNodes[matchedIdx], parentIsSvg);
        if (domNode !== oldDomNodes[matchedIdx]) {
          var replacedDom = oldDomNodes[matchedIdx];
          if (replacedDom && replacedDom.parentNode === parentDom) {
            parentDom.removeChild(replacedDom);
          }
        }
      } else {
        domNode = createDom(nv, doc, parentIsSvg);
      }

      nextVnodes.push(nv);
      nextDoms.push(domNode);
      matchedOldIndex[j] = matchedIdx;
    }

    // Remove unmatched old DOM nodes from this parent.
    for (var r = 0; r < oldLength; r++) {
      if (!used[r]) {
        var staleDom = oldDomNodes[r];
        if (staleDom && staleDom.parentNode === parentDom) {
          parentDom.removeChild(staleDom);
        }
      }
    }

    // Place nodes in desired order (reverse pass keeps suffix contiguous).
    for (var p = nextDoms.length - 1; p >= 0; p--) {
      var currentDom = nextDoms[p];
      var anchor = p + 1 < nextDoms.length ? nextDoms[p + 1] : null;
      if (currentDom.parentNode !== parentDom) {
        if (anchor) parentDom.insertBefore(currentDom, anchor);
        else parentDom.appendChild(currentDom);
      } else if (getNextSibling(currentDom) !== anchor) {
        if (anchor) parentDom.insertBefore(currentDom, anchor);
        else parentDom.appendChild(currentDom);
      }
    }

    return nextDoms;
  }

  function createRuntime() {
    var slots = [];
    var hookIndex = 0;
    var isRenderingRoot = false;

    var mounted = false;
    var unmounted = false;
    var renderScheduled = false;
    var pendingEffects = [];

    var rootComponent = null;
    var currentProps = {};
    var container = null;
    var rootVnodes = [];
    var rootDomNodes = [];

    function copyDeps(deps) {
      return Array.isArray(deps) ? deps.slice() : deps;
    }

    function depsDiffer(prevDeps, nextDeps, initialized) {
      if (!initialized) return true;
      if (nextDeps === undefined) return true;
      if (!Array.isArray(nextDeps) || !Array.isArray(prevDeps)) return true;
      if (nextDeps.length !== prevDeps.length) return true;
      for (var i = 0; i < nextDeps.length; i++) {
        if (!objectIs(nextDeps[i], prevDeps[i])) return true;
      }
      return false;
    }

    function scheduleRender() {
      if (unmounted || !mounted || renderScheduled) return;
      renderScheduled = true;
      scheduleMicrotask(function () {
        renderScheduled = false;
        if (unmounted || !mounted) return;
        performRender(currentProps);
      });
    }

    function useState(initial) {
      var idx = hookIndex++;
      var slot = slots[idx];
      if (!slot) {
        slot = {
          kind: 'state',
          value: typeof initial === 'function' ? initial() : initial,
          set: null
        };
        slot.set = function (nextOrFn) {
          if (unmounted) return;
          var prev = slot.value;
          var next = typeof nextOrFn === 'function' ? nextOrFn(prev) : nextOrFn;
          if (objectIs(prev, next)) return;
          slot.value = next;
          scheduleRender();
        };
        slots[idx] = slot;
      }
      return [slot.value, slot.set];
    }

    function useEffect(fn, deps) {
      var idx = hookIndex++;
      var slot = slots[idx];
      if (!slot || slot.kind !== 'effect') {
        slot = { kind: 'effect', initialized: false, deps: undefined, cleanup: null };
        slots[idx] = slot;
      }
      var changed = depsDiffer(slot.deps, deps, slot.initialized);
      slot.deps = copyDeps(deps);
      slot.initialized = true;
      if (changed) {
        pendingEffects.push({ slot: slot, fn: fn });
      }
    }

    function useMemo(fn, deps) {
      var idx = hookIndex++;
      var slot = slots[idx];
      if (!slot || slot.kind !== 'memo' || depsDiffer(slot.deps, deps, slot.initialized)) {
        slot = {
          kind: 'memo',
          initialized: true,
          deps: copyDeps(deps),
          value: fn()
        };
        slots[idx] = slot;
      }
      return slot.value;
    }

    function useCallback(fn, deps) {
      return useMemo(function () { return fn; }, deps);
    }

    function useRef(initial) {
      var idx = hookIndex++;
      var slot = slots[idx];
      if (!slot || slot.kind !== 'ref') {
        slot = { kind: 'ref', current: initial };
        slots[idx] = slot;
      }
      return slot;
    }

    function runEffectCleanups() {
      for (var i = 0; i < slots.length; i++) {
        var slot = slots[i];
        if (slot && slot.kind === 'effect' && typeof slot.cleanup === 'function') {
          var cleanup = slot.cleanup;
          slot.cleanup = null;
          try {
            cleanup();
          } catch (err) {
            // Ensure remaining cleanups still run.
            scheduleMicrotask(function () { throw err; });
          }
        }
      }
    }

    function flushPendingEffects() {
      if (!pendingEffects.length) return;
      var batch = pendingEffects;
      pendingEffects = [];
      for (var i = 0; i < batch.length; i++) {
        if (unmounted) break;
        var slot = batch[i].slot;
        var effectFn = batch[i].fn;
        if (typeof slot.cleanup === 'function') {
          var prevCleanup = slot.cleanup;
          slot.cleanup = null;
          prevCleanup();
        }
        if (unmounted) break;
        var result = effectFn();
        slot.cleanup = typeof result === 'function' ? result : null;
      }
    }

    function performRender(props) {
      if (unmounted) return;
      hookIndex = 0;
      pendingEffects = [];
      isRenderingRoot = true;
      var raw;
      try {
        raw = typeof rootComponent === 'function' ? rootComponent(props) : rootComponent;
      } finally {
        isRenderingRoot = false;
      }
      var newRootVnodes = normalizeChildren(Array.isArray(raw) ? raw : [raw]);
      var containerIsSvg = !!(container && container.namespaceURI === SVG_NS && container.tagName !== 'foreignObject');
      rootDomNodes = reconcileChildren(container, rootVnodes, newRootVnodes, rootDomNodes, containerIsSvg);
      rootVnodes = newRootVnodes;
      flushPendingEffects();
    }

    function unmountRoot() {
      if (unmounted) return;
      unmounted = true;
      mounted = false;
      renderScheduled = false;
      pendingEffects = [];

      runEffectCleanups();

      if (container) {
        for (var i = 0; i < rootDomNodes.length; i++) {
          var node = rootDomNodes[i];
          if (node && node.parentNode === container) {
            container.removeChild(node);
          }
        }
      }
      rootVnodes = [];
      rootDomNodes = [];
      slots = [];
    }

    function render(Component, props, containerElement) {
      if (!containerElement) {
        throw new Error('StudioMiniDOM.render: containerElement is required');
      }
      if (mounted && !unmounted) {
        unmountRoot();
      }

      slots = [];
      hookIndex = 0;
      pendingEffects = [];
      rootVnodes = [];
      rootDomNodes = [];
      unmounted = false;
      mounted = true;
      renderScheduled = false;
      rootComponent = Component;
      currentProps = props || {};
      container = containerElement;

      performRender(currentProps);

      return {
        update: function (nextProps) {
          if (unmounted) return;
          currentProps = nextProps || {};
          performRender(currentProps);
        },
        unmount: unmountRoot
      };
    }

    function mount(containerElement, Component, initialProps) {
      return render(Component, initialProps, containerElement);
    }

    return {
      h: h,
      useState: useState,
      useEffect: useEffect,
      useMemo: useMemo,
      useRef: useRef,
      useCallback: useCallback,
      render: render,
      mount: mount,
      unmount: unmountRoot
    };
  }

  var defaultRuntime = createRuntime();

  var api = {
    createRuntime: createRuntime,
    h: h,
    render: defaultRuntime.render,
    mount: defaultRuntime.mount,
    unmount: defaultRuntime.unmount
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (typeof window !== 'undefined') {
    window.StudioMiniDOM = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
