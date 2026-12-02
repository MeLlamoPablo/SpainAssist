/**
 * The codemode kernel: plain JavaScript evaluated in every run's QuickJS context before the
 * module. It builds `api` and the `@spainassist/ui` module, keeps durable state, renders
 * interfaces with a small hooks runtime and dispatches the user's events.
 *
 * Host functions (removed from globalThis before user code runs):
 *   __hostCall(op, argsJson) -> Promise<resultJson>  rejects with an Error whose message is JSON
 *                                                    {code, message, op, effect, retryable}
 *   __hostEmit(kind, json)                           sync notification (render, durable)
 *   __hostLog(line)
 *   __boot                                           JSON: {procedures, state, components, inputs, renamed}
 *
 * Exposed back to the host: __sa_dispatch(key, handlerId, rev, valueJson) and
 * __sa_main(moduleFactory) (the host grabs them, then deletes the globals).
 *
 * Determinism: state is keyed by explicit names (memo keys, UI keys, durable names), never by
 * call order, so `Promise.all` and races replay correctly. Memoized values are JSON round-tripped
 * on the first run too, so a first run and a replay see identical values.
 *
 * Written without template literals: this file is itself a template string (whose only
 * substitution is the handler of UI_FAILED).
 */
import { UI_FAILED } from '@sa/shared';

export const KERNEL = String.raw`
'use strict';
(function () {
  var g = globalThis;
  var host = { call: g.__hostCall, emit: g.__hostEmit, log: g.__hostLog };
  var boot = JSON.parse(g.__boot);
  delete g.__hostCall; delete g.__hostEmit; delete g.__hostLog; delete g.__boot;

  var KEY_MAX = 2000;

  // ------------------------------------------------------------------------------------------
  // Errors and JSON
  // ------------------------------------------------------------------------------------------

  class CodemodeError extends Error {
    constructor(info) {
      super(info && info.message ? info.message : 'Error');
      this.name = 'CodemodeError';
      this.code = (info && info.code) || 'internal';
      if (info && info.op) this.op = info.op;
      this.effect = (info && info.effect) || 'unknown';
      this.retryable = !!(info && info.retryable);
      if (info && info.details !== undefined) this.details = info.details;
    }
    toJSON() {
      return { name: this.name, code: this.code, message: this.message, op: this.op, effect: this.effect };
    }
  }

  function fromHostError(error, op) {
    var info;
    try { info = JSON.parse(error && error.message); } catch (_) { info = null; }
    if (!info || typeof info !== 'object') info = { code: 'internal', message: String(error && error.message || error) };
    if (!info.op) info.op = op;
    return new CodemodeError(info);
  }

  function describe(value) {
    if (value === null) return 'null';
    if (typeof value === 'function') return 'a function';
    if (typeof value === 'symbol') return 'a symbol';
    if (typeof value === 'bigint') return 'a bigint';
    if (Array.isArray(value)) return 'an array';
    return typeof value;
  }

  /** JSON text of a value, refusing what would not survive a restart. */
  function toJson(value, what) {
    var seen = [];
    var text = JSON.stringify(value === undefined ? null : value, function (k, v) {
      if (typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint')
        throw new TypeError(what + ' must be JSON-serializable (found ' + describe(v) + (k ? ' at "' + k + '"' : '') + ').');
      if (v && typeof v === 'object') {
        // Keep only the ancestors of v: the same object in two places is not a cycle.
        while (seen.length && seen[seen.length - 1] !== this) seen.pop();
        if (seen.indexOf(v) !== -1) throw new TypeError(what + ' must not contain cycles.');
        seen.push(v);
      }
      return v;
    });
    return text;
  }

  function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }

  /**
   * A key's stored form: the key itself, but "__proto__" (which a plain object can't hold) and
   * keys that start with "~" get a "~" before them. Distinct keys stay distinct, and the keys of
   * earlier versions (letters, digits and _.:-) are stored as they were.
   */
  function checkKey(key, what) {
    if (typeof key !== 'string' || !key || key.length > KEY_MAX)
      throw new TypeError(what + ' must be a non-empty string of at most ' + KEY_MAX + ' characters, got ' + (typeof key === 'string' ? 'one of ' + key.length : describe(key)) + '.');
    return key === '__proto__' || key.charAt(0) === '~' ? '~' + key : key;
  }

  function ownKey(stored) {
    return stored.charAt(0) === '~' ? stored.slice(1) : stored;
  }

  function call(op, args) {
    var json = args === undefined ? '{}' : toJson(args, op + ' arguments');
    // Where the module called: a failure that arrives later is thrown from there.
    var origin = new Error('').stack;
    return host.call(op, json).then(
      function (text) { return text === '' || text === undefined ? undefined : JSON.parse(text); },
      function (error) { var failure = fromHostError(error, op); failure.stack = origin; throw failure; }
    );
  }

  function emit(kind, payload) {
    host.emit(kind, JSON.stringify(payload));
  }

  // ------------------------------------------------------------------------------------------
  // console
  // ------------------------------------------------------------------------------------------

  function format(args) {
    var parts = [];
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (typeof a === 'string') parts.push(a);
      else if (a instanceof Error) parts.push(a.name + ': ' + a.message);
      else {
        try { parts.push(JSON.stringify(a)); } catch (_) { parts.push(String(a)); }
      }
    }
    return parts.join(' ');
  }
  g.console = {
    log: function () { host.log(format(arguments)); },
    info: function () { host.log(format(arguments)); },
    warn: function () { host.log('[warn] ' + format(arguments)); },
    error: function () { host.log('[error] ' + format(arguments)); },
    debug: function () {},
  };

  // ------------------------------------------------------------------------------------------
  // Durable state: api.state
  // ------------------------------------------------------------------------------------------

  var memo = new Map();
  var stateIn = boot.state || {};
  Object.keys(stateIn.memo || {}).forEach(function (key) { memo.set(key, stateIn.memo[key]); });
  var inflight = new Map();

  var state = {
    memo: function (key, fn) {
      var k = checkKey(key, 'state.memo key');
      if (typeof fn !== 'function') throw new TypeError('state.memo("' + key + '", fn): fn must be a function.');
      if (memo.has(k)) return Promise.resolve(clone(memo.get(k).value));
      if (inflight.has(k)) return inflight.get(k);
      var promise = Promise.resolve().then(fn).then(function (value) {
        var json = toJson(value, 'The value of state.memo("' + key + '")');
        var stored = JSON.parse(json);
        return call('state.set', { key: k, value: stored }).then(function () {
          memo.set(k, { value: stored });
          return clone(stored);
        });
      });
      inflight.set(k, promise);
      var clear = function () { inflight.delete(k); };
      promise.then(clear, clear);
      return promise;
    },
    get: function (key) {
      var k = checkKey(key, 'state.get key');
      return memo.has(k) ? clone(memo.get(k).value) : undefined;
    },
    has: function (key) {
      return memo.has(checkKey(key, 'state.has key'));
    },
    set: function (key, value) {
      var k = checkKey(key, 'state.set key');
      var stored = JSON.parse(toJson(value, 'The value of state.set("' + key + '")'));
      return call('state.set', { key: k, value: stored }).then(function () {
        memo.set(k, { value: stored });
      });
    },
    delete: function (key) {
      var k = checkKey(key, 'state.delete key');
      return call('state.delete', { key: k }).then(function () { memo.delete(k); });
    },
    keys: function () { return Array.from(memo.keys()).map(ownKey); },
  };

  // ------------------------------------------------------------------------------------------
  // Interfaces: a small hooks runtime rendering to serializable trees
  // ------------------------------------------------------------------------------------------

  var COMPONENTS = boot.components;
  var INTRINSIC = new Set(COMPONENTS);
  var INPUTS = new Set(boot.inputs);
  // () => {}, (v) => {}, async () => {}, function () {}: comments and whitespace only.
  var EMPTY_FN = /^(async\s*)?(function\s*\w*\s*)?(\([^)]*\)|\w+)\s*(=>)?\s*\{(\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*\}$/;
  var FRAGMENT = '__sa_Fragment';
  var uiIn = stateIn.ui || {};
  var openUis = new Map();
  var hookCtx = null;
  var activeUi = null;

  function h(type, props) {
    var children = [];
    for (var i = 2; i < arguments.length; i++) children.push(arguments[i]);
    var p = props || {};
    return { $$sa: true, type: type, props: p, key: p.key, children: children };
  }

  function renderNodes(el, path, ui, out) {
    if (el === null || el === undefined || el === false || el === true || el === '') return;
    if (typeof el === 'string' || typeof el === 'number') { out.push(String(el)); return; }
    if (Array.isArray(el)) {
      for (var i = 0; i < el.length; i++) {
        var c = el[i];
        var seg = c && c.$$sa && c.key !== undefined && c.key !== null ? 'k' + String(c.key) : String(i);
        renderNodes(c, path + '.' + seg, ui, out);
      }
      return;
    }
    if (!el || el.$$sa !== true) {
      if (el && typeof el.then === 'function') throw new TypeError('A component returned a Promise: components must be synchronous; load data before api.ui.present or in an event handler.');
      throw new TypeError('Cannot render ' + describe(el) + ' (at ' + path + ').');
    }
    if (el.type === FRAGMENT) { renderNodes(el.children, path, ui, out); return; }
    if (typeof el.type === 'function') {
      var cpath = path + ':' + (el.type.name || 'Component');
      ui.mounted.add(cpath);
      var props = Object.assign({}, el.props);
      if (el.children.length) props.children = el.children.length === 1 ? el.children[0] : el.children;
      var prev = hookCtx;
      hookCtx = { ui: ui, path: cpath, index: 0 };
      var result;
      try { result = el.type(props); } finally { hookCtx = prev; }
      renderNodes(result, cpath, ui, out);
      return;
    }
    if (typeof el.type !== 'string' || !INTRINSIC.has(el.type))
      throw new TypeError('Unknown component ' + JSON.stringify(typeof el.type === 'string' ? el.type : describe(el.type)) + '. Import components from "@spainassist/ui": ' + COMPONENTS.filter(function (c) { return c !== 'Root'; }).join(', ') + '.');
    var nodeProps = {};
    var keys = Object.keys(el.props);
    for (var k = 0; k < keys.length; k++) {
      var name = keys[k];
      if (name === 'key' || name === 'children') continue;
      var v = el.props[name];
      if (v === undefined || v === null) continue;
      if (typeof v === 'function') {
        // onChange={() => {}} drops what the user does: never a placeholder for a real handler.
        if (EMPTY_FN.test(Function.prototype.toString.call(v)))
          throw new TypeError('<' + el.type + '> ' + name + ' does nothing (an empty function): the user\'s input would be lost. Store it (onChange={setValue}) or act on it (onClick={() => api.ui.close(result)}).');
        var id = path + '#' + name;
        ui.handlers.set(id, v);
        nodeProps[name] = { $handler: id };
      } else {
        nodeProps[name] = JSON.parse(toJson(v, '<' + el.type + '> prop "' + name + '"'));
      }
    }
    // The app would show the control and drop what the user enters.
    if (INPUTS.has(el.type) && !nodeProps.onChange && nodeProps.disabled !== true)
      throw new TypeError('<' + el.type + '> has no onChange: the user\'s input would be lost. Store it (onChange={setValue}).');
    if (el.type === 'PlacePicker' && nodeProps.value === undefined && el.props.selectedOption !== undefined) {
      var so = el.props.selectedOption;
      nodeProps.value = so && typeof so === 'object' ? so.value : so;
      delete nodeProps.selectedOption;
    } else if (el.type === 'PlacePicker') delete nodeProps.selectedOption;
    var kids = [];
    renderNodes(el.children, path + '/', ui, kids);
    out.push({ type: el.type, props: nodeProps, children: kids });
  }

  function renderUi(ui) {
    ui.handlers = new Map();
    var mounted = new Set();
    ui.mounted = mounted;
    var children = [];
    var prevActive = activeUi;
    activeUi = ui;
    // render is the root component, so it may call hooks itself: present(key, () => { useDurableState… }).
    try { renderNodes(h(ui.render, null), 'r', ui, children); } finally { activeUi = prevActive; }
    ui.hooks.forEach(function (_, p) { if (!mounted.has(p)) ui.hooks.delete(p); });
    // An empty card would wait for an answer the user has no way to give.
    if (!children.some(function (c) { return typeof c !== 'string' || c.trim(); }))
      throw new TypeError('ui.present("' + ownKey(ui.key) + '"): the render function showed nothing (it returned null or no components). Return what the user should see, e.g. () => <Form title="…">…</Form>.');
    return { type: 'Root', props: {}, children: children };
  }

  // A form the user can't submit waits forever: exactly one <Actions> with a Button, and every
  // Button has an onClick (checked on the first render, so present() throws in the module).
  function checkActions(tree, key) {
    var actions = 0, buttonsInActions = 0, dead = [];
    (function walk(node, inActions) {
      if (typeof node === 'string') return;
      if (node.type === 'Actions') actions++;
      if (node.type === 'Button') {
        if (inActions) buttonsInActions++;
        if (!node.props.onClick) dead.push(JSON.stringify(textOf(node) || 'Button'));
      }
      for (var i = 0; i < node.children.length; i++) walk(node.children[i], inActions || node.type === 'Actions');
    })(tree, false);
    var where = 'ui.present("' + key + '"): ';
    if (dead.length) throw new TypeError(where + 'the Button ' + dead.join(', ') + ' has no onClick. Every Button needs one; the one that submits calls api.ui.close(result).');
    if (actions !== 1 || buttonsInActions === 0)
      throw new TypeError(where + 'an interface needs exactly one <Actions> with at least one <Button onClick={…}> (found ' + actions + ' <Actions>, ' + buttonsInActions + ' Button in them). The user submits with a Button whose onClick calls api.ui.close(result).');
  }

  function textOf(node) {
    if (typeof node === 'string') return node;
    return node.children.map(textOf).join('').trim();
  }

  function failUi(ui, error) {
    if (!ui.open) return;
    ui.open = false;
    openUis.delete(ui.key);
    ui.reject(error);
  }

  function scheduleRender(ui) {
    if (ui.scheduled || !ui.open) return;
    ui.scheduled = true;
    Promise.resolve().then(function () {
      ui.scheduled = false;
      if (!ui.open || ui.closing) return;
      var tree;
      try { tree = renderUi(ui); } catch (e) { failUi(ui, e); return; }
      var json = JSON.stringify(tree);
      if (json === ui.lastJson) return;
      ui.lastJson = json;
      ui.rev++;
      emit('ui.render', { key: ui.key, rev: ui.rev, tree: tree });
    });
  }

  function currentHook(what) {
    if (!hookCtx) throw new Error(what + ' can only be called while a component renders (in the render function given to api.ui.present or a component it renders).');
    return hookCtx;
  }

  function slot(what, init) {
    var ctx = currentHook(what);
    var list = ctx.ui.hooks.get(ctx.path);
    if (!list) { list = []; ctx.ui.hooks.set(ctx.path, list); }
    var i = ctx.index++;
    if (!(i in list)) list[i] = init();
    return { cell: list[i], ui: ctx.ui };
  }

  function useState(initial) {
    var s = slot('useState', function () { return { value: typeof initial === 'function' ? initial() : initial }; });
    var cell = s.cell;
    if (!cell.set) {
      var ui = s.ui;
      cell.set = function (next) {
        var value = typeof next === 'function' ? next(cell.value) : next;
        if (Object.is(value, cell.value)) return;
        cell.value = value;
        scheduleRender(ui);
      };
    }
    return [cell.value, cell.set];
  }

  function useDurableState(shown, initial) {
    var ctx = currentHook('useDurableState');
    var name = checkKey(shown, 'useDurableState name');
    var ui = ctx.ui;
    var has = Object.prototype.hasOwnProperty.call(ui.durable, name);
    var value = has ? clone(ui.durable[name]) : (typeof initial === 'function' ? initial() : initial);
    var setter = ui.setters.get(name);
    if (!setter) {
      setter = function (next) {
        var current = Object.prototype.hasOwnProperty.call(ui.durable, name) ? clone(ui.durable[name]) : value;
        var v = typeof next === 'function' ? next(current) : next;
        var stored = JSON.parse(toJson(v, 'useDurableState("' + shown + '") value'));
        if (JSON.stringify(stored) === JSON.stringify(ui.durable[name])) return;
        ui.durable[name] = stored;
        emit('ui.durable', { key: ui.key, name: name, value: stored });
        scheduleRender(ui);
      };
      ui.setters.set(name, setter);
    }
    return [value, setter];
  }

  function depsChanged(a, b) {
    if (!a || !b || a.length !== b.length) return true;
    for (var i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return true;
    return false;
  }

  function useMemo(fn, deps) {
    var s = slot('useMemo', function () { return {}; });
    if (!('value' in s.cell) || depsChanged(s.cell.deps, deps)) {
      s.cell.value = fn();
      s.cell.deps = deps;
    }
    return s.cell.value;
  }

  function useCallback(fn, deps) { return useMemo(function () { return fn; }, deps); }
  function useRef(initial) { return slot('useRef', function () { return { current: initial }; }).cell; }

  function present(shown, render) {
    var key = checkKey(shown, 'ui.present key');
    if (typeof render !== 'function') throw new TypeError('ui.present("' + shown + '", render): render must be a function returning a component, e.g. () => <MyForm api={api} />.');
    var saved = uiIn[key];
    if (saved && saved.status === 'closed') return Promise.resolve(clone(saved.result));
    if (openUis.has(key)) return Promise.reject(new Error('The interface "' + shown + '" is already open.'));
    return new Promise(function (resolve, reject) {
      var ui = {
        key: key, render: render, open: true, closing: false, scheduled: false,
        durable: saved && saved.durable ? clone(saved.durable) : {},
        hooks: new Map(), setters: new Map(), handlers: new Map(), mounted: new Set(),
        rev: saved && typeof saved.rev === 'number' ? saved.rev : 0,
        lastJson: '', resolve: resolve, reject: reject,
        // Where the module presented it: a failure the app reports later is thrown from here.
        origin: new Error('').stack,
      };
      var tree;
      try { tree = renderUi(ui); checkActions(tree, shown); } catch (e) { reject(e); return; }
      ui.lastJson = JSON.stringify(tree);
      ui.rev++;
      openUis.set(key, ui);
      call('ui.open', { key: key, rev: ui.rev, tree: tree }).then(null, function (e) { failUi(ui, e); });
    });
  }

  function close(result, key) {
    var ui;
    if (key !== undefined) {
      ui = openUis.get(checkKey(key, 'ui.close key'));
      if (!ui) return Promise.reject(new Error('No open interface "' + key + '".'));
    } else if (activeUi) {
      ui = activeUi;
    } else if (openUis.size === 1) {
      ui = openUis.values().next().value;
    } else {
      return Promise.reject(new Error(openUis.size ? 'Several interfaces are open: pass the key, api.ui.close(result, key).' : 'No interface is open.'));
    }
    if (ui.closing || !ui.open) return Promise.resolve();
    ui.closing = true;
    var stored;
    try { stored = JSON.parse(toJson(result, 'api.ui.close result')); } catch (e) { ui.closing = false; return Promise.reject(e); }
    return call('ui.close', { key: ui.key, result: stored }).then(function () {
      ui.open = false;
      openUis.delete(ui.key);
      uiIn[ui.key] = { status: 'closed', result: stored };
      ui.resolve(clone(stored));
    }, function (e) {
      ui.closing = false;
      failUi(ui, e);
      throw e;
    });
  }

  function dispatch(key, handler, rev, valueJson) {
    var ui = openUis.get(key);
    if (!ui || !ui.open || ui.closing) return 'closed';
    if (handler === ${JSON.stringify(UI_FAILED)}) {
      // The app could not draw it: present() fails as if the interface had been refused.
      var failure = new CodemodeError({
        code: 'bad_request', op: 'ui.present', effect: 'not_started', message: String(JSON.parse(valueJson)),
      });
      if (ui.origin) failure.stack = ui.origin;
      failUi(ui, failure);
      return 'ok';
    }
    var fn = ui.handlers.get(handler);
    if (!fn) return 'stale';
    var value = valueJson === '' || valueJson === undefined ? undefined : JSON.parse(valueJson);
    var prev = activeUi;
    activeUi = ui;
    try {
      var r = value === undefined ? fn() : fn(value);
      if (r && typeof r.then === 'function') r.then(null, function (e) { failUi(ui, e); });
    } catch (e) {
      failUi(ui, e);
    } finally {
      activeUi = prev;
    }
    return 'ok';
  }

  var uiModule = { h: h, Fragment: FRAGMENT, useState: useState, useDurableState: useDurableState, useMemo: useMemo, useCallback: useCallback, useRef: useRef };
  COMPONENTS.forEach(function (c) { if (c !== 'Root') uiModule[c] = c; });
  // Old names, for the saved sources of runs that wait for the user (UI_RENAMED).
  Object.keys(boot.renamed).forEach(function (old) { uiModule[old] = boot.renamed[old]; });

  var ui = {
    present: present,
    close: close,
    useState: useState,
    useDurableState: useDurableState,
    useMemo: useMemo,
    useCallback: useCallback,
    useRef: useRef,
    isOpen: function (key) { return typeof key === 'string' && openUis.has(checkKey(key, 'ui.isOpen key')); },
  };

  // ------------------------------------------------------------------------------------------
  // Procedures
  // ------------------------------------------------------------------------------------------

  class Procedure {
    constructor(data) { this._set(data); }
    _set(data) {
      var self = this;
      Object.keys(data).forEach(function (k) { self[k] = data[k]; });
    }
    update(patch) {
      var self = this;
      return call('procedures.update', { id: this.id, expectedVersion: this.version, patch: patch || {} })
        .then(function (data) { self._set(data); touched(self.id); return self; });
    }
    refresh() {
      var self = this;
      return call('procedures.get', { id: this.id }).then(function (data) { self._set(data); return self; });
    }
    context() { return call('procedures.context', { id: this.id }); }
    setContext(context) { return call('procedures.setContext', { id: this.id, context: context }); }
  }

  /** The procedure touched last comes first: the default page. */
  function touched(id) {
    boot.procedures = [id].concat(boot.procedures.filter(function (p) { return p !== id; }));
  }

  var procedures = {
    list: function (opts) {
      return call('procedures.list', opts || {}).then(function (list) {
        return list.map(function (d) { return new Procedure(d); });
      });
    },
    get: function (id) { return call('procedures.get', { id: id }).then(function (d) { return new Procedure(d); }); },
    getOrCreate: function (input) {
      if (!input || typeof input !== 'object') throw new TypeError('procedures.getOrCreate({ id, title }) needs an object.');
      return call('procedures.getOrCreate', input).then(function (d) {
        touched(d.id);
        return new Procedure(d);
      });
    },
    context: function (id) { return call('procedures.context', { id: id }); },
  };

  // ------------------------------------------------------------------------------------------
  // Browser: Playwright-shaped pages and locators, executed by the app
  // ------------------------------------------------------------------------------------------

  function fnSource(fn, what) {
    if (typeof fn === 'string') return '(' + fn + ')';
    if (typeof fn !== 'function') throw new TypeError(what + ' needs a function.');
    return String(fn);
  }

  /** RegExps cross the sandbox boundary as {$re, flags}, locators (has, hasNot) as their chain. */
  function ser(value) {
    if (value instanceof RegExp) return { $re: value.source, flags: value.flags };
    if (value instanceof Locator) return value._chain;
    if (Array.isArray(value)) return value.map(ser);
    if (value && typeof value === 'object') {
      var out = {};
      Object.keys(value).forEach(function (k) { out[k] = ser(value[k]); });
      return out;
    }
    return value;
  }

  /**
   * Members the runtime probes (promises, JSON, inspection) and that an object may lack quietly.
   */
  var PROBED = new Set(['then', 'catch', 'finally', 'toJSON', 'toString', 'valueOf', 'inspect', 'nodeType', '$$typeof', 'asymmetricMatch', 'length']);

  /**
   * obj, naming what it has when code reads a member it lacks: "locator.pressSequentially
   * does not exist" instead of QuickJS's bare "not a function", which models can't act on.
   */
  function strict(obj, what) {
    return new Proxy(obj, {
      get: function (target, key, receiver) {
        if (typeof key !== 'string' || key in target || PROBED.has(key)) return Reflect.get(target, key, receiver);
        var names = [];
        for (var o = target; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
          Object.getOwnPropertyNames(o).forEach(function (n) {
            if (n !== 'constructor' && n.charAt(0) !== '_' && names.indexOf(n) === -1) names.push(n);
          });
        }
        // The member's real home, when a page or a locator has it: api.waitForTimeout is page's.
        var home = [['page', Page.prototype], ['locator', Locator.prototype]].filter(function (h) { return h[0] !== what && key in h[1]; })[0];
        throw new TypeError(what + '.' + key + ' does not exist' + (home ? '; ' + home[0] + '.' + key + ' does' : '') + '. ' + what + ' has: ' + names.join(', ') + '.');
      },
    });
  }

  class Locator {
    constructor(page, chain) { this._page = page; this._chain = chain; return strict(this, 'locator'); }
    _with(step) { return new Locator(this._page, this._chain.concat([ser(step)])); }
    _op(op, extra) { return this._page._op(op, Object.assign({ target: this._chain }, extra || {})); }
    /** A read or a light action; options: Playwright's timeout. */
    _query(op, options, extra) { return this._op(op, Object.assign({ options: options || null }, extra || {})); }
    _other(other, what) {
      if (!(other instanceof Locator)) throw new TypeError('locator.' + what + '(other) needs a locator of the same page.');
      return this._with([what, other._chain]);
    }
    page() { return this._page; }
    /** Playwright's description is for its traces; the locator stays the same. */
    describe() { return this; }
    locator(selector, options) { return this._with(['locator', selector, options || null]); }
    getByRole(role, options) { return this._with(['getByRole', role, options || null]); }
    getByText(text, options) { return this._with(['getByText', text, options || null]); }
    getByLabel(text, options) { return this._with(['getByLabel', text, options || null]); }
    getByPlaceholder(text, options) { return this._with(['getByPlaceholder', text, options || null]); }
    getByTitle(text, options) { return this._with(['getByTitle', text, options || null]); }
    getByAltText(text, options) { return this._with(['getByAltText', text, options || null]); }
    getByTestId(id) { return this._with(['getByTestId', id]); }
    frameLocator(selector) { return this._with(['frameLocator', selector]); }
    contentFrame() { return this._with(['contentFrame']); }
    filter(options) { return this._with(['filter', options || {}]); }
    visible(options) { return this.filter({ visible: !(options && options.visible === false) }); }
    or(other) { return this._other(other, 'or'); }
    and(other) { return this._other(other, 'and'); }
    within(other) { return this._other(other, 'within'); }
    nth(index) { return this._with(['nth', index]); }
    first() { return this._with(['first']); }
    last() { return this._with(['last']); }
    click(options) { return this._op('click', { options: options || null }); }
    dblclick(options) { return this._query('dblclick', options); }
    hover(options) { return this._query('hover', options); }
    focus(options) { return this._query('focus', options); }
    blur(options) { return this._query('blur', options); }
    clear() { return this.fill(''); }
    selectText(options) { return this._query('selectText', options); }
    dispatchEvent(type, eventInit, options) { return this._query('dispatchEvent', options, { name: type, arg: eventInit === undefined ? null : eventInit }); }
    dragTo(target, options) {
      if (!(target instanceof Locator)) throw new TypeError('locator.dragTo(target) needs a locator of the same page.');
      return this._query('dragTo', options, { other: target._chain });
    }
    /** Drops saved documents (by name) and data onto the element, as a drag from outside the page. */
    drop(payload) {
      var p = payload || {};
      var files = p.files === undefined ? [] : [].concat(p.files);
      if (files.some(function (f) { return typeof f !== 'string'; })) throw new TypeError('locator.drop takes files as names of saved documents.');
      return this._op('drop', { documents: files, data: p.data });
    }
    boundingBox(options) { return this._query('boundingBox', options); }
    screenshot() { return this._page._op('screenshot', { target: this._chain }); }
    fill(value, options) { return this._op('fill', { value: String(value), submit: !!(options && options.submit) }); }
    press(key) { return this._op('press', { key: key }); }
    /** Playwright's key-by-key typing; fill types key by key itself where a field needs it. */
    pressSequentially(text) { return this.fill(text); }
    /** Actions scroll to their element themselves; this only waits until it is there. */
    scrollIntoViewIfNeeded(options) { return this.waitFor({ state: 'attached', timeout: options && options.timeout }); }
    type(text) { return this.fill(text); }
    check() { return this._op('check', { checked: true }); }
    uncheck() { return this._op('check', { checked: false }); }
    setChecked(checked) { return this._op('check', { checked: !!checked }); }
    selectOption(values) {
      return this._op('selectOption', { values: [].concat(values).map(function (v) {
        if (typeof v !== 'object' || !v) return String(v);
        if (typeof v.label !== 'string' && typeof v.value !== 'string') throw new TypeError('locator.selectOption chooses an option by its label or its value.');
        return typeof v.label === 'string' ? v.label : v.value;
      }) });
    }
    /** Uploads saved documents (names from api.vault.read) into a file field. */
    setInputFiles(names) { return this._op('setInputFiles', { documents: [].concat(names) }); }
    textContent(options) { return this._query('textContent', options); }
    innerText(options) { return this._query('innerText', options); }
    innerHTML(options) { return this._query('innerHTML', options); }
    inputValue(options) { return this._query('inputValue', options); }
    getAttribute(name, options) { return this._query('getAttribute', options, { name: name }); }
    isVisible() { return this._op('isVisible'); }
    isHidden() { return this._op('isHidden'); }
    isEnabled(options) { return this._query('isEnabled', options); }
    isDisabled(options) { return this._query('isDisabled', options); }
    isEditable(options) { return this._query('isEditable', options); }
    isChecked(options) { return this._query('isChecked', options); }
    count() { return this._op('count'); }
    allTextContents() { return this._op('allTextContents'); }
    allInnerTexts() { return this._op('allInnerTexts'); }
    ariaSnapshot() { return noAriaSnapshot(); }
    waitFor(options) { return this._op('waitFor', { options: options || null }); }
    evaluate(fn, arg, options) { return this._query('evaluate', options, { fn: fnSource(fn, 'locator.evaluate'), arg: arg === undefined ? null : arg }); }
    evaluateAll(fn, arg) { return this._op('evaluateAll', { fn: fnSource(fn, 'locator.evaluateAll'), arg: arg === undefined ? null : arg }); }
    all() {
      var self = this;
      return this.count().then(function (n) {
        var out = [];
        for (var i = 0; i < n; i++) out.push(self.nth(i));
        return out;
      });
    }
    toJSON() { return { locator: this._chain }; }
  }

  /** page.dialog: the page's alerts, confirms and prompts, which wait for an answer. */
  class PageDialog {
    constructor(page) { this._page = page; return strict(this, 'page.dialog'); }
    current() { return this._page._op('dialog'); }
    accept(text) { return this._page._op('answerDialog', text === undefined ? { accept: true } : { accept: true, text: String(text) }); }
    dismiss() { return this._page._op('answerDialog', { accept: false }); }
    toJSON() { return { dialog: this._page.procedureId }; }
  }

  class Page {
    constructor(procedureId) { this.procedureId = procedureId; this.dialog = new PageDialog(this); return strict(this, 'page'); }
    _op(op, args) { return call('browser.' + op, Object.assign({ procedureId: this.procedureId }, args || {})); }
    _loc(step) { return new Locator(this, [ser(step)]); }
    locator(selector, options) { return this._loc(['locator', selector, options || null]); }
    getByRole(role, options) { return this._loc(['getByRole', role, options || null]); }
    getByText(text, options) { return this._loc(['getByText', text, options || null]); }
    getByLabel(text, options) { return this._loc(['getByLabel', text, options || null]); }
    getByPlaceholder(text, options) { return this._loc(['getByPlaceholder', text, options || null]); }
    getByTitle(text, options) { return this._loc(['getByTitle', text, options || null]); }
    getByAltText(text, options) { return this._loc(['getByAltText', text, options || null]); }
    getByTestId(id) { return this._loc(['getByTestId', id]); }
    frameLocator(selector) { return this._loc(['frameLocator', selector]); }
    /** An element by its ref from page.snapshot() ("e12"). */
    ref(ref) { return this._loc(['ref', ref]); }
    getByRef(ref) { return this.ref(ref); }
    goto(url, options) { return this._op('goto', { url: url, newTab: !!(options && options.newTab) }); }
    goBack() { return this._op('goBack'); }
    goForward() { return this._op('goForward'); }
    reload() { return this._op('reload'); }
    url() { return this._op('info').then(function (i) { return i.url; }); }
    title() { return this._op('info').then(function (i) { return i.title; }); }
    snapshot() { return this._op('snapshot'); }
    ariaSnapshot() { return noAriaSnapshot(); }
    press(key) { return this._op('press', { key: key }); }
    waitForTimeout(ms) { return this._op('wait', { seconds: Math.min(60, Math.max(0, Number(ms) || 0) / 1000) }); }
    waitForText(text, options) { return this._op('wait', { text: text, seconds: options && options.timeout ? options.timeout / 1000 : undefined }); }
    waitForTextGone(text, options) { return this._op('wait', { textGone: text, seconds: options && options.timeout ? options.timeout / 1000 : undefined }); }
    screenshot(options) { return this._op('screenshot', { fullPage: !!(options && options.fullPage) }); }
    evaluate(fn, arg) { return this._op('evaluate', { target: [], fn: fnSource(fn, 'page.evaluate'), arg: arg === undefined ? null : arg }); }
    tabs() { return this._op('tabs', { action: 'list' }); }
    selectTab(index) { return this._op('tabs', { action: 'select', index: index }); }
    closeTab(index) { return this._op('tabs', { action: 'close', index: index }); }
    close() { return this._op('close'); }
    reopenHeaded() { return this._op('reopenHeaded'); }
    downloads() { return this._op('downloads'); }
    fillFromVault(target, key, options) { return this._op('fillFromVault', { target: targetOf(target), key: key, submit: !!(options && options.submit) }); }
    fillFromUser(target, options) { return this._op('fillFromUser', Object.assign({ target: targetOf(target) }, options || {})); }
    loginClave(options) {
      var o = options || {};
      return this._op('loginClave', { username: targetOf(o.username), password: targetOf(o.password), rejected: !!o.rejected, message: o.message });
    }
    /** The block runs while the site may use the certificate; its end waits for the signatures. */
    withCertificate(options, fn) {
      var usage = 'page.withCertificate({ credentialId, origins }, async () => { await page.getByRole("button", { name: "Acceder" }).click(); })';
      if (typeof options === 'function' || !options || typeof options.credentialId !== 'string') return Promise.reject(new CodemodeError({ code: 'bad_request', message: 'page.withCertificate needs credentialId, the certificate or DNI to use (its id in api.vault.read().credentials): ' + usage + '.' }));
      if (typeof fn !== 'function') return Promise.reject(new CodemodeError({ code: 'bad_request', message: 'page.withCertificate needs the block: ' + usage + '.' }));
      var page = this;
      return this._op('useCertificate', options).then(function (block) {
        function end() { return page._op('endCertificate', { blockId: block.blockId }); }
        return Promise.resolve().then(fn).then(
          function (value) { return end().then(function () { return value; }); },
          function (error) { return end().then(function () { throw error; }, function () { throw error; }); }
        );
      });
    }
    useCertificate() { return Promise.reject(new CodemodeError({ code: 'bad_request', message: 'page.useCertificate() is gone: put the click that logs in or signs in page.withCertificate({ credentialId, origins }, async () => { ... }).' })); }
    toJSON() { return { page: this.procedureId }; }
  }

  /** Playwright habit: say what to use instead of failing with "not a function". */
  function noAriaSnapshot() {
    return Promise.reject(new CodemodeError({ code: 'bad_request', message: 'ariaSnapshot() is not available: use page.snapshot() to see the page (refs included), and locator.innerText() or allInnerTexts() to read a part of it.' }));
  }

  function targetOf(target) {
    if (target instanceof Locator) return target._chain;
    if (typeof target === 'string' && /^(?:f\d+)?e\d+$/.test(target.trim())) return [['ref', target]];
    // A label or a selector as a string is never guessed into a locator: the app types secrets there.
    if (typeof target === 'string') throw new TypeError(JSON.stringify(target.slice(0, 80)) + ' is not a ref: pass a locator, e.g. page.getByLabel(' + JSON.stringify(target.slice(0, 80)) + '), or a ref from page.snapshot().');
    throw new TypeError('Expected a locator (page.getByLabel(...)) or a ref from page.snapshot().');
  }

  function primaryProcedure(id) {
    var chosen = id || boot.procedures[0];
    if (!chosen) throw new CodemodeError({ code: 'bad_request', message: 'The browser belongs to a procedure, and this run has none yet. To read a public page first, use api.fetchUrl(url). To act on a site, create the procedure first (api.procedures.getOrCreate({ id, title })), or pass the id of an existing one.' });
    return chosen;
  }

  var browser = {
    currentPage: function (options) {
      var id = typeof options === 'string' ? options : options && options.procedureId;
      return Promise.resolve(new Page(primaryProcedure(id)));
    },
    page: function (procedureId) { return new Page(primaryProcedure(procedureId)); },
  };

  // ------------------------------------------------------------------------------------------
  // Everything else
  // ------------------------------------------------------------------------------------------

  /**
   * Research as a string that can't be cut: slicing it gives it back whole, so a module can't
   * drop part of what the model must read. String(research) keeps it (String is shadowed for
   * it: real runs wrote String(legal).slice(0, 1500)); new String stays the real one.
   */
  class Research extends String {
    slice() { return this.valueOf(); }
    substring() { return this.valueOf(); }
    substr() { return this.valueOf(); }
  }
  var NativeString = g.String;
  function StringLite(value) {
    if (new.target) return new NativeString(value);
    return value instanceof Research ? value : NativeString(value);
  }
  StringLite.prototype = NativeString.prototype;
  Object.setPrototypeOf(StringLite, NativeString);
  g.String = StringLite;

  var images = [];
  var api = {
    state: state,
    ui: ui,
    setStatus: function (status) { return call('setStatus', { status: String(status) }); },
    output: {
      // The label is the image's caption in the tool result: images shown from parallel
      // callbacks arrive in the order they finish.
      image: function (image, label) {
        if (!image || typeof image.imageId !== 'string') throw new TypeError('output.image needs an image from page.screenshot() or documents.read().');
        var entry = { imageId: image.imageId };
        if (label !== undefined && label !== null && String(label).trim()) entry.label = String(label).trim().slice(0, 200);
        images.push(entry);
      },
    },
    procedures: procedures,
    search: function (input) {
      return call('search', typeof input === 'string' ? { prompt: input } : input).then(function (text) { return typeof text === 'string' ? new Research(text) : text; });
    },
    fetchUrl: function (url, options) { return call('fetchUrl', Object.assign({ url: url }, options || {})); },
    fetch: function (url, init) {
      var i = init || {};
      return call('fetch', { url: String(url), method: i.method, headers: i.headers, body: i.body }).then(function (r) {
        // Habit of fetch: say how to keep a file instead of "not a function".
        function binary() { return Promise.reject(new CodemodeError({ code: 'bad_request', message: 'api.fetch reads text and JSON. To keep a file: r = await page.goto(url), then api.documents.saveDownload(r.downloads[0].downloadId, name).' })); }
        return {
          arrayBuffer: binary, blob: binary, bytes: binary,
          ok: r.status >= 200 && r.status < 300, status: r.status, statusText: r.statusText, url: r.url,
          headers: r.headers, redirected: r.redirected, truncated: r.truncated,
          text: function () { return Promise.resolve(r.text); },
          json: function () { return Promise.resolve().then(function () { return JSON.parse(r.text); }); },
        };
      });
    },
    boe: { search: function (input) { return call('boe.search', typeof input === 'string' ? { query: input } : input); } },
    vault: {
      read: function (options) { return call('vault.read', options || {}); },
      save: function (items) { return call('vault.save', { items: items }); },
    },
    documents: {
      read: function (name, options) { return call('documents.read', Object.assign({ name: name }, options || {})); },
      saveDownload: function (downloadId, name) { return call('documents.saveDownload', { downloadId: downloadId, name: name }); },
      rename: function (name, newName) { return call('documents.rename', { name: name, newName: newName }); },
      fill: function (name, values, options) { return call('documents.fill', { name: name, values: values, copyName: (options || {}).name }); },
      create: function (name, markdown) { return call('documents.create', { name: name, markdown: markdown }); },
      sign: function (name, options) {
        if (!options || typeof options.credentialId !== 'string') return Promise.reject(new CodemodeError({ code: 'bad_request', message: 'api.documents.sign needs credentialId, the certificate or DNI to sign with (its id in api.vault.read().credentials): api.documents.sign(name, { credentialId }).' }));
        return call('documents.sign', { name: name, credentialId: options.credentialId });
      },
    },
    feedback: {
      search: function (input) { return call('feedback.search', typeof input === 'string' ? { query: input } : input); },
      submit: function (input) { return call('feedback.submit', input); },
      vote: function (id, vote) { return call('feedback.vote', { id: id, vote: vote }); },
    },
    user: {
      confirm: function (input) { return call('user.confirm', input).then(function (r) { return r.approved; }); },
      requestAction: function (input) {
        return call('user.requestAction', input).then(function (r) {
          // What the user wrote (a captcha's characters, a code) reaches the agent even when the
          // module drops it.
          if (r && r.note) host.log('[user] On "' + String((input || {}).title || '') + '" the user noted: ' + r.note);
          return r;
        });
      },
      requestCredential: function (input) { return call('user.requestCredential', input); },
      phoneCall: function (input) { return call('user.phoneCall', input); },
    },
  };

  function unavailable(name, why) {
    Object.defineProperty(api, name, {
      enumerable: false,
      get: function () { throw new CodemodeError({ code: 'policy_denied', message: 'api.' + name + ' is not available here: ' + why }); },
    });
  }

  api.browser = browser;
  // Models write api.memo for api.state.memo often enough to keep it working.
  Object.defineProperty(api, 'memo', { enumerable: false, value: function (key, fn) { return state.memo(key, fn); } });
  unavailable('agents', 'agents start no other agents.');
  Object.freeze(api.state); Object.freeze(api.ui);
  ['procedures', 'ui', 'vault', 'documents', 'user'].forEach(function (k) { api[k] = strict(api[k], 'api.' + k); });
  // Habit of browsers: QuickJS has no timers, and "setTimeout is not defined" names no way out.
  g.setTimeout = g.setInterval = function () { throw new TypeError('setTimeout is not available: use await page.waitForTimeout(ms).'); };

  // ------------------------------------------------------------------------------------------
  // Modules and entry points for the host
  // ------------------------------------------------------------------------------------------

  /** URLSearchParams, as much as modules use: QuickJS has none. */
  class URLSearchParamsLite {
    constructor(init) {
      this._pairs = [];
      var text = typeof init === 'string' ? init.replace(/^\?/, '') : '';
      if (text) text.split('&').forEach(function (part) {
        if (!part) return;
        var i = part.indexOf('=');
        var dec = function (x) { try { return decodeURIComponent(x.replace(/\+/g, ' ')); } catch (e) { return x; } };
        this._pairs.push(i === -1 ? [dec(part), ''] : [dec(part.slice(0, i)), dec(part.slice(i + 1))]);
      }, this);
      else if (init && typeof init === 'object') Object.keys(init).forEach(function (k) { this._pairs.push([k, String(init[k])]); }, this);
    }
    get(name) { var p = this._pairs.find(function (x) { return x[0] === name; }); return p ? p[1] : null; }
    getAll(name) { return this._pairs.filter(function (x) { return x[0] === name; }).map(function (x) { return x[1]; }); }
    has(name) { return this._pairs.some(function (x) { return x[0] === name; }); }
    set(name, value) { this.delete(name); this._pairs.push([name, String(value)]); }
    append(name, value) { this._pairs.push([name, String(value)]); }
    delete(name) { this._pairs = this._pairs.filter(function (x) { return x[0] !== name; }); }
    forEach(fn) { this._pairs.forEach(function (x) { fn(x[1], x[0]); }); }
    entries() { return this._pairs.map(function (x) { return [x[0], x[1]]; })[Symbol.iterator](); }
    keys() { return this._pairs.map(function (x) { return x[0]; })[Symbol.iterator](); }
    values() { return this._pairs.map(function (x) { return x[1]; })[Symbol.iterator](); }
    [Symbol.iterator]() { return this.entries(); }
    toString() { return this._pairs.map(function (x) { return encodeURIComponent(x[0]) + '=' + encodeURIComponent(x[1]); }).join('&'); }
  }

  /** URL for http(s) addresses, relative ones resolved against a base: QuickJS has none. */
  class URLLite {
    constructor(input, base) {
      var text = String(input).trim();
      var m = /^([a-zA-Z][a-zA-Z0-9+.-]*:)\/\/([^\/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(text);
      if (!m) {
        if (base === undefined) throw new TypeError('Invalid URL: ' + text);
        var b = base instanceof URLLite ? base : new URLLite(base);
        var path = b.pathname;
        if (/^\/\//.test(text)) return new URLLite(b.protocol + text);
        var rest = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(text);
        var p = rest[1];
        if (p === '') p = path;
        else if (p.charAt(0) !== '/') p = path.replace(/[^\/]*$/, '') + p;
        var out = [];
        p.split('/').forEach(function (seg, i, all) {
          if (seg === '..') { if (out.length > 1) out.pop(); if (i === all.length - 1) out.push(''); }
          else if (seg === '.') { if (i === all.length - 1) out.push(''); }
          else out.push(seg);
        });
        var search = rest[2] !== undefined ? rest[2] : (rest[1] === '' ? b.search : '');
        return new URLLite(b.origin + out.join('/') + search + (rest[3] || ''));
      }
      this.protocol = m[1].toLowerCase();
      this.host = m[2].toLowerCase();
      var hp = /^(.*?)(?::(\d+))?$/.exec(this.host);
      this.hostname = hp[1];
      this.port = hp[2] || '';
      this.pathname = m[3] || '/';
      this.search = m[4] && m[4] !== '?' ? m[4] : '';
      this.hash = m[5] && m[5] !== '#' ? m[5] : '';
      this.searchParams = new URLSearchParamsLite(this.search);
    }
    get origin() { return this.protocol + '//' + this.host; }
    get href() {
      var q = this.searchParams.toString();
      return this.origin + this.pathname + (q ? '?' + q : '') + this.hash;
    }
    toString() { return this.href; }
    toJSON() { return this.href; }
  }

  var modules = { '@spainassist/ui': uiModule };
  function requireModule(name) {
    if (Object.prototype.hasOwnProperty.call(modules, name)) return modules[name];
    throw new Error('Cannot import "' + name + '": only "@spainassist/ui" is available.');
  }

  if (typeof g.URL === 'undefined') { g.URLSearchParams = URLSearchParamsLite; g.URL = URLLite; }
  // What a module forgets to import still works: the components and hooks are globals too.
  Object.keys(uiModule).forEach(function (k) { if (!(k in g)) g[k] = uiModule[k]; });
  g.__sa_h = h;
  g.__sa_Fragment = FRAGMENT;
  g.__sa_dispatch = dispatch;
  g.__sa_images = function () { return JSON.stringify(images); };
  g.__sa_openUis = function () { return JSON.stringify(Array.from(openUis.keys())); };
  g.__sa_main = function (factory) {
    var module = { exports: {} };
    factory(module, module.exports, requireModule);
    var main = module.exports.main || module.exports.default;
    if (typeof main !== 'function') throw new TypeError('The module must export an async function main(api).');
    return Promise.resolve().then(function () { return main(strict(api, 'api')); }).then(function (value) {
      return value === undefined ? '' : toJson(value, 'The value main returned');
    });
  };
})();
`;
