import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { intlHost } from '../src/codemode/intl';
import { startRun } from './helpers/codemode';

/** 00:30 of 1 July in Madrid, still 30 June in UTC: a date that ignores the time zone is wrong. */
const NOW = new Date('2026-06-30T22:30:00Z');

/** What the expression gives in a module, as JSON (or the error it throws). */
async function inSandbox(expression: string): Promise<unknown> {
  const outcome = await startRun(`export async function main() { return ${guarded(expression)}; }`)
    .done;
  if (outcome.status !== 'succeeded') throw new Error(JSON.stringify(outcome));
  return JSON.parse(outcome.value ?? 'null');
}

/** What the same expression gives in Node, as JSON (or the error it throws). */
function onHost(expression: string): unknown {
  const value: unknown = new Function(`return ${guarded(expression)};`)();
  return JSON.parse(JSON.stringify(value ?? null));
}

/** The expression's value, or the type and the message of what it throws. */
function guarded(expression: string): string {
  return `(() => { try { return ${expression}; } catch (e) { return { threw: e.constructor.name, message: e.message }; } })()`;
}

async function expectSameAsHost(expression: string): Promise<void> {
  expect(await inSandbox(expression)).toEqual(onHost(expression));
}

describe('codemode Intl', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('what models wrote when the sandbox had no Intl', () => {
    it.each([
      `new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Madrid',dateStyle:'short',timeStyle:'short'}).format(new Date())`,
      `new Intl.DateTimeFormat('es-ES',{dateStyle:'long',timeZone:'UTC'}).format(new Date(Date.UTC(2026, 10, 29)))`,
      `new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Madrid'})`,
    ])('%s', expectSameAsHost);

    it('gives the date of the time zone, not of UTC', async () => {
      const madrid = await inSandbox(
        `new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Madrid'})`,
      );
      const utc = await inSandbox(`new Date().toLocaleDateString('sv-SE',{timeZone:'UTC'})`);
      expect(madrid).not.toEqual(utc);
    });
  });

  describe('gives what the host’s Intl gives', () => {
    it.each([
      `new Intl.DateTimeFormat('es-ES', { timeZone: 'Atlantic/Canary', hour: '2-digit', minute: '2-digit' }).formatToParts(0)`,
      `new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeZone: 'UTC' }).formatRange(new Date(0), new Date(864e6))`,
      `new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeZone: 'UTC' }).formatRangeToParts(0, 864e6)`,
      `new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', hour12: false }).resolvedOptions()`,
      `new Intl.DateTimeFormat().resolvedOptions()`,
      `new Intl.DateTimeFormat().format()`,
      `[new Date(0), new Date(1e12)].map(new Intl.DateTimeFormat('es-ES', { timeZone: 'UTC' }).format)`,
      `Intl.DateTimeFormat('es-ES', { timeZone: 'UTC' }).format(0)`,
      `new Intl.DateTimeFormat(new Intl.Locale('es-ES'), { timeZone: 'UTC' }).format(0)`,
      `Intl.DateTimeFormat.supportedLocalesOf(['es-ES', 'ca', 'xx-XX'])`,
    ])('DateTimeFormat: %s', expectSameAsHost);

    it.each([
      `new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(1234567.891)`,
      `new Intl.NumberFormat('es-ES').format(12345678901234567890n)`,
      `[NaN, -0, Infinity, '1234.5'].map(new Intl.NumberFormat('es-ES', { signDisplay: 'always' }).format)`,
      `new Intl.NumberFormat('es-ES', { style: 'percent', maximumFractionDigits: 1 }).formatToParts(0.256)`,
      `new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).formatRange(3, 5)`,
      `new Intl.NumberFormat('es-ES').formatRangeToParts(3, 5)`,
      `new Intl.NumberFormat('es-ES', { style: 'unit', unit: 'kilometer' }).resolvedOptions()`,
      `Intl.NumberFormat.supportedLocalesOf('es-ES')`,
    ])('NumberFormat: %s', expectSameAsHost);

    it.each([
      `['z', 'ñ', 'a', 'Á', 'n'].sort(new Intl.Collator('es').compare)`,
      `['10', '9', '2'].sort(new Intl.Collator(undefined, { numeric: true }).compare)`,
      `new Intl.Collator('es', { sensitivity: 'base' }).compare('a', 'Á')`,
      `new Intl.Collator('es', { caseFirst: 'upper' }).resolvedOptions()`,
    ])('Collator: %s', expectSameAsHost);

    it.each([
      `[0, 1, 2].map((n) => new Intl.PluralRules('es').select(n))`,
      `new Intl.PluralRules('en', { type: 'ordinal' }).select(2)`,
      `new Intl.PluralRules('es').selectRange(1, 5)`,
      `new Intl.PluralRules('es').resolvedOptions()`,
    ])('PluralRules: %s', expectSameAsHost);

    it.each([
      `new Intl.RelativeTimeFormat('es', { numeric: 'auto' }).format(-1, 'day')`,
      `new Intl.RelativeTimeFormat('es').formatToParts(3, 'month')`,
      `new Intl.RelativeTimeFormat('es', { style: 'short' }).resolvedOptions()`,
    ])('RelativeTimeFormat: %s', expectSameAsHost);

    it.each([
      `new Intl.ListFormat('es', { type: 'conjunction' }).format(['DNI', 'pasaporte', 'NIE'])`,
      `new Intl.ListFormat('es', { type: 'disjunction' }).format(new Set(['DNI', 'NIE']))`,
      `new Intl.ListFormat('es').formatToParts(['DNI', 'NIE'])`,
      `new Intl.ListFormat('es', { style: 'narrow' }).resolvedOptions()`,
    ])('ListFormat: %s', expectSameAsHost);

    it.each([
      `new Intl.DisplayNames('es', { type: 'region' }).of('DE')`,
      `new Intl.DisplayNames('es', { type: 'language' }).of('eu')`,
      `[new Intl.DisplayNames('es', { type: 'region', fallback: 'none' }).of('ZZ')]`,
      `new Intl.DisplayNames('es', { type: 'currency' }).resolvedOptions()`,
    ])('DisplayNames: %s', expectSameAsHost);

    it.each([
      `Array.from(new Intl.Segmenter('es', { granularity: 'word' }).segment('Hola, ¿qué tal?'))`,
      `[...new Intl.Segmenter().segment('👨‍👩‍👧 año')].map((s) => s.segment)`,
      `new Intl.Segmenter('es', { granularity: 'sentence' }).segment('Uno. Dos. Tres.').containing(6)`,
      `[new Intl.Segmenter('es').segment('Uno').containing(3)]`,
      `new Intl.Segmenter('es', { granularity: 'word' }).resolvedOptions()`,
    ])('Segmenter: %s', expectSameAsHost);

    it.each([
      `((l) => [String(l), l.language, l.script, l.region, l.baseName, l.calendar, l.numeric])(new Intl.Locale('es-Latn-ES', { calendar: 'gregory', numeric: true }))`,
      `new Intl.Locale('es').maximize().toString()`,
      `new Intl.Locale('es-Latn-ES').minimize().baseName`,
      `new Intl.Locale('es-ES').getWeekInfo()`,
      `new Intl.Locale('es-ES').getTimeZones()`,
    ])('Locale: %s', expectSameAsHost);

    it.each([
      `new Intl.DurationFormat('es', { style: 'long' }).format({ hours: 1, minutes: 30 })`,
      `Intl.getCanonicalLocales(['ES-es', 'en-us'])`,
      `Intl.supportedValuesOf('currency')`,
      `Object.prototype.toString.call(Intl)`,
    ])('Intl: %s', expectSameAsHost);

    it.each([
      `new Date().toLocaleString('es-ES', { timeZone: 'Atlantic/Canary' })`,
      `new Date().toLocaleTimeString('es-ES', { timeZone: 'Europe/Madrid', timeStyle: 'short' })`,
      `new Date().toLocaleString()`,
      `new Date(NaN).toLocaleDateString('es-ES')`,
      `(1234567.891).toLocaleString('es-ES')`,
      `(1234.5).toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })`,
      `(1234567.891).toLocaleString()`,
      `(12345678901234567890n).toLocaleString('es-ES')`,
      `'a'.localeCompare('B')`,
      `['z', 'ñ', 'a', 'Á'].sort((a, b) => a.localeCompare(b, 'es'))`,
      `'a'.localeCompare('á', 'es', { sensitivity: 'base' })`,
      `['i'.toLocaleUpperCase('tr'), 'I'.toLocaleLowerCase('tr'), 'i'.toLocaleUpperCase()]`,
      `[1234.5, new Date(0)].toLocaleString('es-ES', { timeZone: 'UTC' })`,
    ])('built-ins that use Intl: %s', expectSameAsHost);

    it.each([
      `new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madriz' })`,
      `new Intl.DateTimeFormat('es_ES')`,
      `new Intl.DateTimeFormat('es-ES').format(new Date(NaN))`,
      `new Intl.NumberFormat('es-ES', { style: 'currency' })`,
      `new Intl.Locale()`,
      `Intl.PluralRules('es')`,
      `new Date().toLocaleDateString('es-ES', { timeZone: 'Europe/Madriz' })`,
    ])('errors: %s', async (expression) => {
      await expectSameAsHost(expression);
      expect(onHost(expression)).toHaveProperty('threw');
    });
  });

  it('answers only for the constructors, methods and functions of its lists', () => {
    const ask = (request: object) => JSON.parse(intlHost()(JSON.stringify(request)));
    expect(ask({ c: 'NumberFormat', k: '["es-ES"]', m: 'format', a: [1.5] })).toEqual({
      ok: new Intl.NumberFormat('es-ES').format(1.5),
    });
    expect(ask({ c: 'constructor', k: '[]' })).toHaveProperty('error.name', 'TypeError');
    expect(ask({ c: 'NumberFormat', k: '[]', m: 'constructor', a: ['return 1'] })).toHaveProperty(
      'error.name',
      'TypeError',
    );
    expect(ask({ f: 'Function', a: ['return 1'] })).toHaveProperty('error.name', 'TypeError');
  });
});
