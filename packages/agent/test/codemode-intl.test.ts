import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type IntlFiles, intlHost } from '../src/codemode/intl';
import { intlFiles } from '../src/codemode/intl-files';
import { startRun } from './helpers/codemode';

/** 00:30 of 1 July in Madrid, still 30 June in UTC: a date that ignores the time zone is wrong. */
const NOW = new Date('2026-06-30T22:30:00Z');

type Values = Record<string, unknown>;

/** What each expression gives in one module with Intl, by expression (or the error it throws). */
async function inSandbox(expressions: string[]): Promise<Values> {
  const outcome = await startRun(
    `export async function main() { return ${valuesOf(expressions)}; }`,
    { intl: intlFiles() },
  ).done;
  if (outcome.status !== 'succeeded') throw new Error(JSON.stringify(outcome));
  return JSON.parse(outcome.value ?? 'null') as Values;
}

/** What the same expressions give in Node. */
function onHost(expressions: string[]): Values {
  const values: unknown = new Function(`return ${valuesOf(expressions)};`)();
  return JSON.parse(JSON.stringify(values)) as Values;
}

function valuesOf(expressions: string[]): string {
  return `({ ${expressions.map((e) => `${JSON.stringify(e)}: ${guarded(e)}`).join(', ')} })`;
}

/** The expression's value (null for undefined), or the type of what it throws. */
function guarded(expression: string): string {
  return `(() => { try { return ${expression} ?? null; } catch (e) { return { threw: e.constructor.name }; } })()`;
}

async function oneInSandbox(expression: string): Promise<unknown> {
  return (await inSandbox([expression]))[expression];
}

function oneOnHost(expression: string): unknown {
  return onHost([expression])[expression];
}

/** Expressions that give in the sandbox what they give in Node, by part of Intl. */
const SAME_AS_NODE: Record<string, string[]> = {
  'what models wrote when the sandbox had no Intl': [
    `new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Madrid',dateStyle:'short',timeStyle:'short'}).format(new Date())`,
    `new Intl.DateTimeFormat('es-ES',{dateStyle:'long',timeZone:'UTC'}).format(new Date(Date.UTC(2026, 10, 29)))`,
    `new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Madrid'})`,
  ],
  DateTimeFormat: [
    `new Intl.DateTimeFormat('es-ES', { timeZone: 'Atlantic/Canary', hour: '2-digit', minute: '2-digit' }).formatToParts(0)`,
    `new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeZone: 'UTC' }).formatRange(new Date(0), new Date(864e6))`,
    `new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeZone: 'UTC' }).formatRangeToParts(0, 864e6)`,
    `new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', hour12: false }).resolvedOptions()`,
    `new Intl.DateTimeFormat().resolvedOptions().timeZone`,
    `new Intl.DateTimeFormat().format(new Date())`,
    `[new Date(0), new Date(1e12)].map(new Intl.DateTimeFormat('es-ES', { timeZone: 'UTC' }).format)`,
    `Intl.DateTimeFormat('es-ES', { timeZone: 'UTC' }).format(0)`,
    `new Intl.DateTimeFormat(new Intl.Locale('es-ES'), { timeZone: 'UTC' }).format(0)`,
    `new Intl.DateTimeFormat(['xx-XX', 'ca'], { dateStyle: 'full', timeZone: 'UTC' }).format(0)`,
    `new Intl.DateTimeFormat('zh-TW', { dateStyle: 'full', timeZone: 'Asia/Taipei' }).format(0)`,
    `Intl.DateTimeFormat.supportedLocalesOf(['es-ES', 'ca', 'xx-XX'])`,
    `new Intl.DateTimeFormat('es') instanceof Intl.DateTimeFormat`,
    `new Intl.DateTimeFormat('es').constructor === Intl.DateTimeFormat`,
  ],
  NumberFormat: [
    `new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(1234567.891)`,
    `new Intl.NumberFormat('es-ES').format(12345678901234567890n)`,
    `[NaN, -0, Infinity, '1234.5'].map(new Intl.NumberFormat('es-ES', { signDisplay: 'always' }).format)`,
    `new Intl.NumberFormat('es-ES', { style: 'percent', maximumFractionDigits: 1 }).formatToParts(0.256)`,
    `new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).formatRange(3, 5)`,
    `new Intl.NumberFormat('es-ES').formatRangeToParts(3, 5)`,
    `new Intl.NumberFormat('es-ES', { style: 'unit', unit: 'kilometer' }).resolvedOptions()`,
    `new Intl.NumberFormat('de-CH', { style: 'currency', currency: 'CHF' }).format(1234.5)`,
    `Intl.NumberFormat.supportedLocalesOf('es-ES')`,
    `new (class Euros extends Intl.NumberFormat {})('es').format(1.5)`,
  ],
  Collator: [
    `['z', 'ñ', 'a', 'Á', 'n'].sort(new Intl.Collator('es').compare)`,
    `['10', '9', '2'].sort(new Intl.Collator(undefined, { numeric: true }).compare)`,
    `new Intl.Collator('es', { sensitivity: 'base' }).compare('a', 'Á')`,
    `new Intl.Collator('es', { caseFirst: 'upper' }).resolvedOptions()`,
  ],
  PluralRules: [
    `[0, 1, 2].map((n) => new Intl.PluralRules('es').select(n))`,
    `new Intl.PluralRules('en', { type: 'ordinal' }).select(2)`,
    `new Intl.PluralRules('es').selectRange(1, 5)`,
  ],
  RelativeTimeFormat: [
    `new Intl.RelativeTimeFormat('es', { numeric: 'auto' }).format(-1, 'day')`,
    `new Intl.RelativeTimeFormat('es').formatToParts(3, 'month')`,
    `new Intl.RelativeTimeFormat('es', { style: 'short' }).resolvedOptions()`,
  ],
  ListFormat: [
    `new Intl.ListFormat('es', { type: 'conjunction' }).format(['DNI', 'pasaporte', 'NIE'])`,
    `new Intl.ListFormat('es', { type: 'disjunction' }).format(new Set(['DNI', 'NIE']))`,
    `new Intl.ListFormat('es').formatToParts(['DNI', 'NIE'])`,
    `new Intl.ListFormat('es', { style: 'narrow' }).resolvedOptions()`,
  ],
  DisplayNames: [
    `new Intl.DisplayNames('es', { type: 'region' }).of('DE')`,
    `new Intl.DisplayNames('es', { type: 'language' }).of('eu')`,
    `[new Intl.DisplayNames('es', { type: 'region', fallback: 'none' }).of('ZZ')]`,
    `new Intl.DisplayNames('es', { type: 'currency' }).resolvedOptions()`,
  ],
  Segmenter: [
    `Array.from(new Intl.Segmenter('es', { granularity: 'word' }).segment('Hola, ¿qué tal?'))`,
    `[...new Intl.Segmenter().segment('👨‍👩‍👧 año')].map((s) => s.segment)`,
    `new Intl.Segmenter('es', { granularity: 'sentence' }).segment('Uno. Dos. Tres.').containing(6)`,
    `[new Intl.Segmenter('es').segment('Uno').containing(3)]`,
    `new Intl.Segmenter('es', { granularity: 'word' }).resolvedOptions()`,
  ],
  Locale: [
    `((l) => [String(l), l.language, l.script, l.region, l.baseName, l.calendar, l.numeric])(new Intl.Locale('es-Latn-ES', { calendar: 'gregory', numeric: true }))`,
    `new Intl.Locale('es').maximize().toString()`,
    `new Intl.Locale('es-Latn-ES').minimize().baseName`,
    `new Intl.Locale('es-ES').getWeekInfo()`,
  ],
  'the rest of Intl': [
    `new Intl.DurationFormat('es', { style: 'long' }).format({ hours: 1, minutes: 30 })`,
    `Intl.getCanonicalLocales(['ES-es', 'en-us'])`,
    `Object.prototype.toString.call(Intl)`,
  ],
  'built-ins that use Intl': [
    `new Date().toLocaleString('es-ES', { timeZone: 'Atlantic/Canary' })`,
    `new Date().toLocaleTimeString('es-ES', { timeZone: 'Europe/Madrid', timeStyle: 'short' })`,
    `new Date().toLocaleDateString()`,
    `new Date(NaN).toLocaleDateString('es-ES')`,
    `(1234567.891).toLocaleString('es-ES')`,
    `(1234.5).toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })`,
    `(1234567.891).toLocaleString()`,
    `(12345678901234567890n).toLocaleString('es-ES')`,
    `'a'.localeCompare('B')`,
    `['z', 'ñ', 'a', 'Á'].sort((a, b) => a.localeCompare(b, 'es'))`,
    `'a'.localeCompare('á', 'es', { sensitivity: 'base' })`,
    `[1234.5, new Date(0)].toLocaleString('es-ES', { timeZone: 'UTC' })`,
  ],
  // The same type of error: each engine has its own words for it.
  errors: [
    `new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madriz' })`,
    `new Intl.DateTimeFormat('es_ES')`,
    `new Intl.DateTimeFormat('es-ES').format(new Date(NaN))`,
    `new Intl.NumberFormat('es-ES', { style: 'currency' })`,
    `new Intl.Locale()`,
    `Intl.PluralRules('es')`,
    `new Date().toLocaleDateString('es-ES', { timeZone: 'Europe/Madriz' })`,
  ],
};

beforeAll(() => {
  execFileSync(process.execPath, [join(import.meta.dirname, '..', 'scripts', 'build-intl.mjs')], {
    stdio: 'pipe',
  });
}, 120_000);

describe('codemode Intl', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(Object.entries(SAME_AS_NODE))('gives what Node gives: %s', async (_part, expressions) => {
    expect(await inSandbox(expressions)).toEqual(onHost(expressions));
  });

  it('gives the date of the time zone, not of UTC', async () => {
    const madrid = `new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Madrid'})`;
    const utc = `new Date().toLocaleDateString('sv-SE',{timeZone:'UTC'})`;
    expect(await inSandbox([madrid, utc])).toEqual({ [madrid]: '2026-07-01', [utc]: '2026-06-30' });
  });

  describe('where the polyfills differ from Node', () => {
    it('the default locale is the host’s language, without its region', async () => {
      const language = `new Intl.NumberFormat().resolvedOptions().locale.split('-')[0]`;
      expect(await oneInSandbox(language)).toBe(oneOnHost(language));
    });

    it('English times have a narrow no-break space before AM and PM', async () => {
      const time = `new Date().toLocaleTimeString('en-US', { timeZone: 'UTC' })`;
      expect(await oneInSandbox(time)).toBe('10:30:00 PM');
      expect(oneOnHost(time)).toBe('10:30:00 PM');
    });

    it.each([`Intl.supportedValuesOf('currency')`, `new Intl.Locale('es-ES').getTimeZones()`])(
      '%s has more: the ones no longer in use',
      async (list) => {
        expect(await oneInSandbox(list)).toEqual(expect.arrayContaining(oneOnHost(list) as []));
      },
    );

    it('PluralRules resolves the options of a newer Intl too', async () => {
      const options = `new Intl.PluralRules('es').resolvedOptions()`;
      expect(await oneInSandbox(options)).toMatchObject(oneOnHost(options) as object);
    });

    it('case mapping ignores the locale: no polyfill has it', async () => {
      const turkish = `['i'.toLocaleUpperCase('tr'), 'I'.toLocaleLowerCase('tr')]`;
      expect(await oneInSandbox(turkish)).toEqual(['I', 'i']);
      expect(oneOnHost(turkish)).toEqual(['İ', 'ı']);
    });
  });

  it('a run without the files has no Intl, as QuickJS itself', async () => {
    const run = startRun(`export async function main() { return typeof Intl; }`);
    expect(await run.done).toMatchObject({ status: 'succeeded', value: '"undefined"' });
  });

  it('a module can’t reach the host function', async () => {
    expect(await oneInSandbox(`typeof __hostIntl`)).toBe('undefined');
  });

  it('the host reads only the files it lists, whatever the sandbox names', () => {
    const read: string[] = [];
    const files: IntlFiles = {
      locales: (part) => (part === 'numberformat' ? ['en', 'es'] : []),
      read(file) {
        read.push(file);
        return '';
      },
    };
    const load = intlHost(files, () => {});
    load('numberformat', JSON.stringify(['../../secret', 'es-MX', 'constructor', 7]));
    const listed = ['numberformat', 'numberformat/en', 'numberformat/es'];
    expect(read).toContain('numberformat/es');
    expect(read.filter((file) => !listed.includes(file))).toEqual([]);
    expect(() => load('../../secret', '[]')).toThrow(TypeError);
    expect(() => load('constructor', '[]')).toThrow(TypeError);
  });
});
