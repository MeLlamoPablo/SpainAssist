/**
 * `Intl` for codemode modules. QuickJS has none, and its `toLocale…` methods ignore the locale
 * and the time zone, so the sandbox gets a thin `Intl` (INTL_SHIM, evaluated before the kernel)
 * whose objects keep only their constructor's arguments: every method asks the host's own
 * `Intl` through one synchronous host function, `__hostIntl(requestJson) -> answerJson`.
 *
 * A request is JSON data, one of
 *   { c, k }         construct Intl[c] with the arguments in the JSON text k: [locales, options]
 *   { c, k, m, a }   call method m of that object with the arguments a
 *   { f, a }         call the function f of FUNCTIONS with the arguments a
 * and the answer is { ok: result } or { error: { name, message } }. The host looks c, m and f up
 * in the fixed lists below and evaluates nothing the sandbox sent. Values JSON has no form for
 * cross as { $: tag, v }: 'u' undefined, 'n' NaN, ±Infinity and -0, 'b' a bigint, 'd' a Date.
 *
 * The default locale and time zone are the host's.
 */

/** The constructors of Intl and their methods, for the host and for the sandbox. */
const METHODS: Record<string, readonly string[]> = {
  Collator: ['compare', 'resolvedOptions'],
  DateTimeFormat: [
    'format',
    'formatToParts',
    'formatRange',
    'formatRangeToParts',
    'resolvedOptions',
  ],
  DisplayNames: ['of', 'resolvedOptions'],
  DurationFormat: ['format', 'formatToParts', 'resolvedOptions'],
  ListFormat: ['format', 'formatToParts', 'resolvedOptions'],
  Locale: [
    'maximize',
    'minimize',
    'getCalendars',
    'getCollations',
    'getHourCycles',
    'getNumberingSystems',
    'getTextInfo',
    'getTimeZones',
    'getWeekInfo',
  ],
  NumberFormat: ['format', 'formatToParts', 'formatRange', 'formatRangeToParts', 'resolvedOptions'],
  PluralRules: ['select', 'selectRange', 'resolvedOptions'],
  RelativeTimeFormat: ['format', 'formatToParts', 'resolvedOptions'],
  Segmenter: ['segment', 'resolvedOptions'],
};

/** What a Locale knows about itself: read once, when the sandbox constructs it. */
const LOCALE_FIELDS = [
  'baseName',
  'calendar',
  'caseFirst',
  'collation',
  'firstDayOfWeek',
  'hourCycle',
  'language',
  'numberingSystem',
  'numeric',
  'region',
  'script',
  'variants',
];

/** Methods of built-ins that use Intl in a normal engine: the host runs them too. */
const BUILTINS = {
  Date: ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'],
  Number: ['toLocaleString'],
  BigInt: ['toLocaleString'],
  String: ['localeCompare', 'toLocaleUpperCase', 'toLocaleLowerCase'],
} as const;

/** One request's length (UTF-16 units): the engine can't interrupt the host while it answers. */
const MAX_REQUEST_CHARS = 1_000_000;
/** Intl objects one run keeps: a module formats many values with few formatters. */
const CACHE_SIZE = 100;
/** Longer arguments (a list of thousands of locales) are constructed again for each call. */
const CACHE_KEY_CHARS = 1_000;

type AnyFunction = (...args: never[]) => unknown;
type IntlObject = Record<string, AnyFunction>;
type IntlConstructor = (new (
  ...args: unknown[]
) => IntlObject) & { supportedLocalesOf: AnyFunction };

const HOST_INTL = Intl as unknown as Record<string, IntlConstructor | undefined>;
/** Only what this host's Intl has (an older engine has no DurationFormat). */
const AVAILABLE = Object.fromEntries(Object.entries(METHODS).filter(([name]) => HOST_INTL[name]));

const FUNCTIONS = new Map<string, AnyFunction>([
  ['Intl.getCanonicalLocales', Intl.getCanonicalLocales],
  ['Intl.supportedValuesOf', Intl.supportedValuesOf],
]);
for (const name of Object.keys(AVAILABLE)) {
  FUNCTIONS.set(`${name}.supportedLocalesOf`, (...args) =>
    constructorOf(name).supportedLocalesOf(...args),
  );
}
for (const [type, methods] of Object.entries(BUILTINS)) {
  const prototype = (globalThis as unknown as Record<string, { prototype: IntlObject }>)[type]!
    .prototype;
  // Called on the first argument: the built-in checks itself that it is a Date, a number, …
  for (const method of methods) {
    FUNCTIONS.set(`${type}.${method}`, (self, ...args) =>
      Reflect.apply(prototype[method]!, self, args),
    );
  }
}

function constructorOf(name: unknown): IntlConstructor {
  const found = typeof name === 'string' && Object.hasOwn(AVAILABLE, name) && HOST_INTL[name];
  if (!found) throw new TypeError(`Intl.${String(name)} is not a constructor`);
  return found;
}

/** JSON.parse reviver: the values JSON has no form for. */
function revive(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, '$')) return value;
  const { $: tag, v } = value as { $: unknown; v?: unknown };
  if (tag === 'u') return undefined;
  if (tag === 'n') return Number(v);
  if (tag === 'b') return BigInt(String(v));
  if (tag === 'd') return new Date(Number(v));
  return value;
}

interface IntlRequest {
  c?: unknown;
  k?: unknown;
  m?: unknown;
  f?: unknown;
  a?: unknown;
}

function argumentsOf(request: IntlRequest): never[] {
  return (Array.isArray(request.a) ? request.a : []) as never[];
}

/**
 * The host function of one run: answers the requests of its sandbox's Intl, and keeps the Intl
 * objects it constructed for them (constructing one costs far more than using it).
 */
export function intlHost(): (requestJson: string) => string {
  const cache = new Map<string, IntlObject>();

  function objectOf(name: unknown, argsJson: unknown): IntlObject {
    const Constructor = constructorOf(name);
    const key = `${String(name)}${String(argsJson)}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const args: unknown = JSON.parse(String(argsJson), revive);
    const created = new Constructor(...(Array.isArray(args) ? args : []));
    if (key.length > CACHE_KEY_CHARS) return created;
    if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value!);
    cache.set(key, created);
    return created;
  }

  function answer(request: IntlRequest): unknown {
    if (request.f !== undefined) {
      const fn = FUNCTIONS.get(String(request.f));
      if (!fn) throw new TypeError(`${String(request.f)} is not a function`);
      return fn(...argumentsOf(request));
    }
    const object = objectOf(request.c, request.k);
    if (request.m === undefined) {
      if (!(object instanceof Intl.Locale)) return undefined;
      const locale = object as unknown as Record<string, unknown>;
      return {
        tag: object.toString(),
        ...Object.fromEntries(LOCALE_FIELDS.map((field) => [field, locale[field]])),
      };
    }
    const method = METHODS[String(request.c)]!.find((name) => name === request.m);
    if (!method || typeof object[method] !== 'function')
      throw new TypeError(
        `Intl.${String(request.c)}.prototype.${String(request.m)} is not a function`,
      );
    const result = object[method](...argumentsOf(request));
    if (result instanceof Intl.Locale) return result.toString();
    if (method !== 'segment') return result;
    // The sandbox puts `input` back: sent with every segment, it would grow with the square.
    return Array.from(result as Intl.Segments, ({ segment, index, isWordLike }) => ({
      segment,
      index,
      isWordLike,
    }));
  }

  return (requestJson) => {
    try {
      if (requestJson.length > MAX_REQUEST_CHARS)
        throw new RangeError(
          `Intl: the input is too long (${requestJson.length} characters, at most ${MAX_REQUEST_CHARS}).`,
        );
      return JSON.stringify({ ok: answer(JSON.parse(requestJson, revive) as IntlRequest) });
    } catch (error) {
      const { name, message } = error instanceof Error ? error : new Error(String(error));
      return JSON.stringify({ error: { name, message } });
    }
  };
}

/**
 * The sandbox's side, evaluated in every run's context before the kernel (which replaces
 * `String`). Written without template literals and backslashes: it is itself a template string,
 * whose substitutions are the lists above.
 */
export const INTL_SHIM = `
'use strict';
(function () {
  var g = globalThis;
  var host = g.__hostIntl;
  delete g.__hostIntl;

  var METHODS = ${JSON.stringify(AVAILABLE)};
  var LOCALE_FIELDS = ${JSON.stringify(LOCALE_FIELDS)};
  var BUILTINS = ${JSON.stringify(BUILTINS)};
  // As in a normal engine, these are getters that give a function bound to the object, so
  // dates.map(formatter.format) and names.sort(collator.compare) work. The number: its arguments.
  var BOUND = { 'DateTimeFormat.format': 1, 'NumberFormat.format': 1, 'Collator.compare': 2 };
  // These work without new.
  var CALLABLE = { Collator: true, DateTimeFormat: true, NumberFormat: true };
  var ERRORS = { RangeError: RangeError, TypeError: TypeError, SyntaxError: SyntaxError };
  var NativeString = String, NativeDate = Date, parse = JSON.parse, stringify = JSON.stringify;
  var slots = new WeakMap();

  function ask(request) {
    var answer = parse(host(stringify(request)));
    if (answer.error) throw new (ERRORS[answer.error.name] || Error)(answer.error.message);
    return answer.ok;
  }

  /** A value as JSON data (see the tags above). */
  function enc(v) {
    if (v === undefined) return { $: 'u' };
    if (typeof v === 'number') {
      if (Object.is(v, -0)) return { $: 'n', v: '-0' };
      return v !== v || v === 1 / 0 || v === -1 / 0 ? { $: 'n', v: NativeString(v) } : v;
    }
    if (typeof v === 'bigint') return { $: 'b', v: NativeString(v) };
    if (typeof v === 'symbol' || typeof v === 'function') throw new TypeError('Intl: cannot use a ' + typeof v + ' here.');
    if (v === null || typeof v !== 'object') return v;
    if (v instanceof NativeString || v instanceof Number || v instanceof Boolean) return enc(v.valueOf());
    if (v instanceof NativeDate) return { $: 'd', v: enc(v.getTime()) };
    var slot = slots.get(v);
    if (slot && slot.name === 'Locale') return slot.fields.tag;
    if (typeof v[Symbol.iterator] === 'function') return Array.from(v, function (item) { return enc(item); });
    var out = {};
    Object.keys(v).forEach(function (k) { out[k] = enc(v[k]); });
    return out;
  }

  function hidden(target, name, value) {
    Object.defineProperty(target, name, { value: value, writable: true, configurable: true });
  }

  function slotOf(self, name, method) {
    var slot = self !== null && typeof self === 'object' ? slots.get(self) : undefined;
    if (!slot || slot.name !== name) throw new TypeError('Method Intl.' + name + '.prototype.' + method + ' called on incompatible receiver');
    return slot;
  }

  /** What segmenter.segment(input) gives: iterable, with containing(index). */
  function segments(input, list) {
    function at(i) {
      var data = { segment: list[i].segment, index: list[i].index, input: input };
      if ('isWordLike' in list[i]) data.isWordLike = list[i].isWordLike;
      return data;
    }
    var out = {};
    hidden(out, 'containing', function (index) {
      var n = Math.trunc(Number(index)) || 0;
      for (var i = 0; i < list.length; i++) {
        if (n >= list[i].index && n < list[i].index + list[i].segment.length) return at(i);
      }
      return undefined;
    });
    hidden(out, Symbol.iterator, function* () {
      for (var i = 0; i < list.length; i++) yield at(i);
    });
    return out;
  }

  var Intl = {};
  var WRAP = {
    'Locale.maximize': function (tag) { return new Intl.Locale(tag); },
    'Locale.minimize': function (tag) { return new Intl.Locale(tag); },
    'Segmenter.segment': function (list, args) { return segments(NativeString(args[0]), list); },
  };

  Object.keys(METHODS).forEach(function (name) {
    var C = function (locales, options) {
      if (!new.target) {
        if (!CALLABLE[name]) throw new TypeError('Constructor Intl.' + name + " requires 'new'");
        return new C(locales, options);
      }
      // The host checks the arguments now, so a bad locale or option throws here, as in Node.
      var slot = { name: name, k: stringify([enc(locales), enc(options)]) };
      slot.fields = ask({ c: name, k: slot.k });
      slots.set(this, slot);
    };
    Object.defineProperty(C, 'name', { value: name, configurable: true });
    hidden(C.prototype, Symbol.toStringTag, 'Intl.' + name);
    if (name !== 'Locale') hidden(C, 'supportedLocalesOf', function (locales, options) {
      return ask({ f: name + '.supportedLocalesOf', a: enc([locales, options]) });
    });

    METHODS[name].forEach(function (method) {
      var id = name + '.' + method;
      function invoke(slot, args) {
        var result = ask({ c: name, k: slot.k, m: method, a: enc(args) });
        return WRAP[id] ? WRAP[id](result, args) : result;
      }
      if (!BOUND[id]) {
        hidden(C.prototype, method, function () { return invoke(slotOf(this, name, method), [].slice.call(arguments)); });
        return;
      }
      Object.defineProperty(C.prototype, method, {
        configurable: true,
        get: function () {
          var slot = slotOf(this, name, method);
          // Only its own arguments: map and sort pass more (the whole array, each time).
          if (!slot[method]) slot[method] = function () { return invoke(slot, [].slice.call(arguments, 0, BOUND[id])); };
          return slot[method];
        },
      });
    });
    hidden(Intl, name, C);
  });

  LOCALE_FIELDS.forEach(function (field) {
    Object.defineProperty(Intl.Locale.prototype, field, {
      configurable: true,
      get: function () { return slotOf(this, 'Locale', field).fields[field]; },
    });
  });
  hidden(Intl.Locale.prototype, 'toString', function () { return slotOf(this, 'Locale', 'toString').fields.tag; });

  hidden(Intl, Symbol.toStringTag, 'Intl');
  hidden(Intl, 'getCanonicalLocales', function (locales) { return ask({ f: 'Intl.getCanonicalLocales', a: enc([locales]) }); });
  hidden(Intl, 'supportedValuesOf', function (key) { return ask({ f: 'Intl.supportedValuesOf', a: enc([key]) }); });
  hidden(g, 'Intl', Intl);

  Object.keys(BUILTINS).forEach(function (type) {
    var proto = g[type].prototype;
    var valueOf = proto.valueOf;
    BUILTINS[type].forEach(function (method) {
      var native = proto[method];
      hidden(proto, method, function (first) {
        // Without a locale the engine's own case mapping is right, and takes a text of any length.
        if (first === undefined && method.indexOf('toLocale') === 0 && type === 'String') return native.call(this);
        // valueOf refuses a receiver of another type, as the method itself does in Node.
        var self = valueOf.call(this);
        return ask({ f: type + '.' + method, a: enc([type === 'Date' ? new NativeDate(self) : self].concat([].slice.call(arguments))) });
      });
    });
  });

  // The engine's own calls toLocaleString() of each element without the locale and the options.
  function listToLocaleString(locales, options) {
    return Array.prototype.map.call(this, function (item) {
      return item === null || item === undefined ? '' : item.toLocaleString(locales, options);
    }).join(',');
  }
  hidden(Array.prototype, 'toLocaleString', listToLocaleString);
  hidden(Object.getPrototypeOf(Int8Array.prototype), 'toLocaleString', listToLocaleString);
})();
`;
