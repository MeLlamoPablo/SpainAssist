import { match } from '@formatjs/intl-localematcher';

/**
 * `Intl` for codemode modules. QuickJS has none, and its `toLocale…` methods ignore the locale
 * and the time zone, so the sandbox gets the FormatJS polyfills (scripts/build-intl.mjs bundles
 * them and their data into dist/intl). All of them with the data of every locale are far too
 * much for a run, so INTL_SHIM (evaluated before the kernel) makes each part of `Intl` load when
 * the module first reads it, and the data of a locale when the module first asks for that
 * locale: both through one synchronous host function, `__hostIntl(part, localesJson)`, which
 * evaluates the files in the run's context.
 *
 * The default locale and time zone are the host's. Collator, Segmenter and DurationFormat have
 * their data inside, and their default locale is `en`.
 */

/** The files of dist/intl: `numberformat` is a polyfill, `numberformat/es` its data for `es`. */
export interface IntlFiles {
  /** The locales the part has a data file for (none: its data is inside the polyfill). */
  locales(part: string): readonly string[];
  /** The source of a file. */
  read(file: string): string;
}

/** The parts of Intl, and the polyfill (a file of dist/intl) of each. */
const PARTS: Record<string, string> = {
  Collator: 'collator',
  DateTimeFormat: 'datetimeformat',
  DisplayNames: 'displaynames',
  DurationFormat: 'durationformat',
  ListFormat: 'listformat',
  Locale: 'locale',
  NumberFormat: 'numberformat',
  PluralRules: 'pluralrules',
  RelativeTimeFormat: 'relativetimeformat',
  Segmenter: 'segmenter',
  getCanonicalLocales: 'getcanonicallocales',
  supportedValuesOf: 'supportedvaluesof',
};

/** Methods of built-ins that the polyfill of a part replaces: they need its data too. */
const METHODS: Record<string, [type: string, method: string][]> = {
  DateTimeFormat: [
    ['Date', 'toLocaleString'],
    ['Date', 'toLocaleDateString'],
    ['Date', 'toLocaleTimeString'],
  ],
  NumberFormat: [
    ['Number', 'toLocaleString'],
    ['BigInt', 'toLocaleString'],
  ],
};

/** Locales one call may ask data for: the engine can't interrupt the host while it loads them. */
const MAX_LOCALES = 100;

/**
 * The host function of one run: evaluates in its context (`evaluate`) the polyfill of a part of
 * Intl when the sandbox first needs it, and the data of the locales the sandbox names. The files
 * it reads are the ones `files` lists: the sandbox's text only chooses among them.
 */
export function intlHost(
  files: IntlFiles,
  evaluate: (source: string, name: string) => void,
): (part: string, localesJson: string) => void {
  const { locale: defaultLocale, timeZone } = new Intl.DateTimeFormat().resolvedOptions();
  const polyfills = new Set(Object.values(PARTS));
  const loaded = new Set<string>();

  function load(file: string): void {
    if (loaded.has(file)) return;
    evaluate(files.read(file), `intl/${file}.js`);
    loaded.add(file);
  }

  /** The data the polyfill resolves this locale to, with either of Intl's two ways to match. */
  function loadData(part: string, locale: string): void {
    const available = files.locales(part);
    if (!available.length) return;
    // The best first: the first data a polyfill gets is its default locale.
    for (const algorithm of ['best fit', 'lookup'] as const) {
      let found: string;
      try {
        found = match([locale], available, '', { algorithm });
      } catch {
        // Not a locale: the polyfill says so when it gets it.
        return;
      }
      if (available.includes(found)) load(`${part}/${found}`);
    }
  }

  return (part, localesJson) => {
    if (!polyfills.has(part)) throw new TypeError(`Intl has no part "${part}".`);
    if (!loaded.has(part)) {
      load(part);
      loadData(part, defaultLocale);
      if (part === PARTS.DateTimeFormat) {
        load(`${part}/tz`);
        evaluate(
          `Intl.DateTimeFormat.__setDefaultTimeZone(${JSON.stringify(timeZone)})`,
          'intl/default-time-zone.js',
        );
      }
    }
    const locales: unknown = JSON.parse(localesJson);
    if (!Array.isArray(locales)) return;
    for (const locale of locales.slice(0, MAX_LOCALES)) loadData(part, String(locale));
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

  var PARTS = ${JSON.stringify(PARTS)};
  var METHODS = ${JSON.stringify(METHODS)};
  var NativeString = String, stringify = JSON.stringify;
  var Intl = {};
  // The polyfill's own method of a built-in, by 'Date.toLocaleString'.
  var polyfilled = {};

  function hidden(target, name, value) {
    Object.defineProperty(target, name, { value: value, writable: true, configurable: true });
  }

  /** The locales as the module gave them: the host loads the data of the ones that are locales. */
  function tags(locales) {
    try {
      if (locales === undefined) return [];
      var list = typeof locales === 'string' || typeof locales.length !== 'number' ? [locales] : Array.from(locales);
      return list.map(function (locale) { return NativeString(locale); });
    } catch (e) {
      return [];
    }
  }

  function need(name, locales) {
    host(PARTS[name], stringify(tags(locales)));
  }

  /** The polyfill's constructor, behind one that first gets the data of the locales it is given. */
  function withData(name, Real) {
    var supportedLocalesOf = function (locales, options) {
      need(name, locales);
      return Real.supportedLocalesOf(locales, options);
    };
    var Wrapped = new Proxy(Real, {
      construct: function (target, args, newTarget) {
        need(name, args[0]);
        return Reflect.construct(target, args, newTarget === Wrapped ? target : newTarget);
      },
      apply: function (target, self, args) {
        need(name, args[0]);
        return Reflect.apply(target, self, args);
      },
      get: function (target, key) {
        return key === 'supportedLocalesOf' ? supportedLocalesOf : target[key];
      },
    });
    hidden(Real.prototype, 'constructor', Wrapped);
    return Wrapped;
  }

  function methodWithData(name, type, method) {
    hidden(g[type].prototype, method, function (locales, options) {
      // Reading the part loads its polyfill, which has this method.
      if (!polyfilled[type + '.' + method]) void Intl[name];
      need(name, locales);
      var result = polyfilled[type + '.' + method].call(this, locales, options);
      // The polyfill gives this for any error. For a real date, the constructor says which.
      if (result === 'Invalid Date' && type === 'Date' && !isNaN(this)) new Intl[name](locales, options);
      return result;
    });
  }

  var loading = {};
  function load(name) {
    if (loading[name]) return undefined;
    loading[name] = true;
    try {
      // The host evaluates the polyfill, which puts its own value in place of this getter.
      host(PARTS[name], '[]');
    } finally {
      loading[name] = false;
    }
    var value = Object.getOwnPropertyDescriptor(Intl, name).value;
    if (typeof value === 'function' && value.supportedLocalesOf) {
      value = withData(name, value);
      hidden(Intl, name, value);
    }
    (METHODS[name] || []).forEach(function (pair) {
      polyfilled[pair[0] + '.' + pair[1]] = g[pair[0]].prototype[pair[1]];
      methodWithData(name, pair[0], pair[1]);
    });
    return value;
  }

  Object.keys(PARTS).forEach(function (name) {
    Object.defineProperty(Intl, name, {
      configurable: true,
      get: function () { return load(name); },
      set: function (value) { hidden(Intl, name, value); },
    });
    (METHODS[name] || []).forEach(function (pair) { methodWithData(name, pair[0], pair[1]); });
  });
  hidden(Intl, Symbol.toStringTag, 'Intl');
  hidden(g, 'Intl', Intl);

  hidden(String.prototype, 'localeCompare', function (that, locales, options) {
    return new Intl.Collator(locales, options).compare(this, that);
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
