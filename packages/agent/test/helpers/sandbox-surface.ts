/**
 * What the sandbox's page and locator really offer, found by using them: their members, and for
 * each option that Playwright has, whether the app acts on it. Nothing here is a hand-kept list
 * of what we support, so it cannot drift from the code.
 *
 * An option counts as honoured when it reaches the app's side of the bridge (the call differs
 * from the same call without the option) and, for an option that describes a locator, when the
 * app's replay (@sa/browser) accepts it on that step.
 */
import { LOCATOR_STEP_OPTIONS } from '@sa/shared';
import type { BridgeTransport } from '../../src/bridge/client';
import { createHostOps, createImageStore } from '../../src/codemode/host-ops';
import { startRun } from './codemode';
import type { Kind, Surface } from './playwright-surface';

const PROCEDURE = 'p_aaaaaaaaaaaaaaaa';

/** The arguments (as source) that come before `options` in a call. */
const ARGUMENTS: Record<string, string> = {
  locator: "'a'",
  frameLocator: "'iframe'",
  getByRole: "'button'",
  getByText: "'x'",
  getByLabel: "'x'",
  getByPlaceholder: "'x'",
  getByTitle: "'x'",
  getByAltText: "'x'",
  fill: "'x'",
  type: "'x'",
  pressSequentially: "'x'",
  press: "'Enter'",
  selectOption: "'x'",
  setInputFiles: "'Contrato.pdf'",
  setChecked: 'true',
  getAttribute: "'href'",
  dispatchEvent: "'click', {}",
  dragTo: "page.locator('b')",
  drop: "{ data: { 'text/plain': 'x' } }",
  evaluate: '() => 1, null',
  evaluateAll: '() => 1, null',
  goto: "'https://sede.example.gob.es/'",
};

/** A value (as source) of the type Playwright gives the option. */
function sampleOf(type: string): string {
  if (/\bLocator\b/.test(type)) return "page.locator('i')";
  if (type.startsWith('{')) return '{}';
  if (type.startsWith('Array') || type.endsWith('[]')) return '[]';
  const literal = /"([^"]+)"/.exec(type)?.[1];
  if (literal) return JSON.stringify(literal);
  if (/\bboolean\b/.test(type)) return 'true';
  if (/\bnumber\b/.test(type)) return '7';
  if (/\bstring\b|\bRegExp\b/.test(type)) return "'x'";
  return '{}';
}

interface Probe {
  kind: Kind;
  method: string;
  option: string;
}

/** A sandbox module that lists the members and makes each probe's call twice: plain, then with the option. */
function moduleSource(probes: Probe[], playwright: Surface): string {
  const calls = probes.map(({ kind, method, option }) => {
    const args = ARGUMENTS[method];
    const sample = sampleOf(playwright[kind][method]?.[option] ?? '');
    const plain = `s.${kind}.${method}(${args ?? ''})`;
    const withOption = `s.${kind}.${method}(${args ? `${args}, ` : ''}{ ${option}: ${sample} })`;
    return `await probe(() => ${plain}); await probe(() => ${withOption});`;
  });
  return `export async function main(api) {
    const page = await api.browser.currentPage();
    const s = { Page: page, Locator: page.locator('main') };
    const names = (o) => Object.getOwnPropertyNames(Object.getPrototypeOf(o)).filter((n) => n !== 'constructor' && n !== 'toJSON' && n[0] !== '_');
    // A marker in the bridge log, then the call. A locator makes no call until something reads it.
    async function probe(call) {
      await page.waitForTimeout(0);
      try {
        const result = await call();
        if (result && typeof result === 'object' && 'count' in result) await result.count();
      } catch (e) {}
    }
    ${calls.join('\n    ')}
    return { Page: names(s.Page), Locator: names(s.Locator) };
  }`;
}

const ANSWER = {
  url: 'https://sede.example.gob.es/',
  title: 'Sede',
  snapshot: '',
  truncated: false,
  tabs: [],
  downloads: [],
  signatures: [],
  dialogs: [],
  pageErrors: [],
  notes: [],
  value: 1,
  mimeType: 'image/png',
  dataBase64: '',
};

/** Whether the app's replay accepts `option` on a locator step (it refuses every other one). */
function replayAccepts(method: string, option: string): boolean {
  const accepted: Record<string, readonly string[]> = LOCATOR_STEP_OPTIONS;
  return accepted[method]?.includes(option) ?? false;
}

export interface SandboxSurface {
  /** Kind -> the members the sandbox object has. */
  members: Record<Kind, string[]>;
  /** "Locator.filter.has": every option of Playwright that the app does not act on. */
  ignoredOptions: string[];
}

/** Probes every option Playwright has on the methods that both sides offer. */
export async function sandboxSurface(playwright: Surface): Promise<SandboxSurface> {
  const MARKER = 'marker';
  const log: unknown[] = [];
  const bridge: BridgeTransport = {
    async call(method, params) {
      log.push({ method, params });
      return ANSWER as never;
    },
  };
  const hostOps = createHostOps({
    bridge,
    images: createImageStore(),
    procedures: () => [PROCEDURE],
    imagesSupported: true,
  });
  const run = (probes: Probe[]) =>
    startRun(moduleSource(probes, playwright), {
      procedures: [PROCEDURE],
      call: async (op, args, ctx) => {
        if (op !== 'browser.wait') return hostOps(op, args, ctx);
        log.push(MARKER);
        return undefined;
      },
    }).done;

  const listed = await run([]);
  if (listed.status !== 'succeeded') throw new Error(JSON.stringify(listed));
  const members = JSON.parse(listed.value ?? '') as Record<Kind, string[]>;

  const probes: Probe[] = [];
  for (const kind of ['Page', 'Locator'] as const)
    for (const method of members[kind])
      for (const option of Object.keys(playwright[kind][method] ?? {}))
        probes.push({ kind, method, option });
  log.length = 0;
  const probed = await run(probes);
  if (probed.status !== 'succeeded') throw new Error(JSON.stringify(probed));

  // The log is: marker, plain call, marker, call with the option, … for each probe.
  const segments: unknown[][] = [];
  for (const entry of log) {
    if (entry === MARKER) segments.push([]);
    else segments.at(-1)?.push(entry);
  }
  const ignoredOptions = probes
    .filter(({ method, option }, i) => {
      const plain = JSON.stringify(segments[2 * i] ?? []);
      const withOption = JSON.stringify(segments[2 * i + 1] ?? []);
      if (plain === withOption) return true;
      // An option inside a locator's chain is honoured only when the replay accepts it.
      const describesLocator = withOption.includes(`\\"${option}\\"`);
      return describesLocator && !replayAccepts(method, option);
    })
    .map(({ kind, method, option }) => `${kind}.${method}.${option}`);
  return { members, ignoredOptions };
}
