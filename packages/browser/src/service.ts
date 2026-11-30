/**
 * BrowserService implementation: one lazily-launched Chromium, one isolated context per
 * procedure. See README.md for the design and the risks.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AFIRMA_BINDING,
  AFIRMA_NOTICE,
  type AfirmaCall,
  type AfirmaHandlerContext,
  type AfirmaReply,
  type BrowserObservation,
  type BrowserTab,
  FNMT_BINDING,
  FNMT_ERROR,
  FNMT_NOTICE,
  type FnmtCall,
  type FnmtReply,
  safeFileName,
} from '@sa/shared';
import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Cookie,
  chromium,
  type Dialog,
  type Download,
  type FileChooser,
  type Frame,
  type LaunchOptions,
  type Locator,
  type Page,
  type Request,
  type Response,
} from 'playwright-core';
import {
  CaptureRun,
  type CaptureStep,
  claimScratch,
  currentCaptureTool,
  releaseScratch,
  SECRET_FIELD_STYLE,
  tracesDirOf,
} from './capture';
import { certificateHosts } from './certificates';
import {
  BrowserError,
  cleanPlaywrightMessage,
  maskSecrets,
  secretVariants,
  staleRefError,
  toActionError,
} from './errors';
import { buildLocator, describeChain, isLocatorTarget, parseTarget } from './locator';
import { NetworkTracker } from './network';
import {
  afirmaPageNote,
  CLIENT_CERT_NET_ERROR,
  certificateFailedNote,
  certificateRequestedNote,
  detectPageNotes,
  fnmtPageNote,
} from './notes';
import { type RefMeta, renderSnapshot } from './snapshot';
import type {
  BrowserQueryArgs,
  BrowserQueryOp,
  BrowserService,
  BrowserServiceOptions,
  ClientCertificateUse,
  CrlSetComponent,
  DropPayload,
  LiveInput,
  Logger,
  RefInfo,
  ScreencastFrame,
  TypeOptions,
} from './types';
import { parseUserAction, USER_ACTION_BINDING, USER_ACTION_RECORDER } from './user-actions';
import {
  collectPasswordValues,
  effectiveFrameUrl,
  fileNameFromContentDisposition,
  fileNameFromUrl,
  guessMimeType,
  hostOf,
  isHttpUrl,
  noop,
  originOf,
  settleAll,
  sha256,
  sleep,
  withTimeout,
} from './util';

type StorageState = Exclude<BrowserContextOptions['storageState'], string | undefined>;

const REF_RE = /^(?:f\d+)?e\d+$/;
const DEFAULT_BUDGET = 24_000;
/** How agents open a page (codemode's API, `declarations.ts`). */
const OPEN_A_PAGE = 'Open a page first: (await api.browser.currentPage()).goto(url).';
const NO_TAB_MESSAGE = `No tab is open. ${OPEN_A_PAGE}`;
const QUIET_MS = 350;
/** The longest a page that looks like it submits itself gets to start doing so (`leavesByItself`). */
const SELF_SUBMIT_WAIT_MS = 2_000;
/** The longest a click waits for a window it asked to open (`watchPopups`). */
const POPUP_WAIT_MS = 5_000;
/** Closing the pages of a context before the context itself, and the wait for either. */
const PAGE_CLOSE_MS = 3_000;
const CONTEXT_CLOSE_MS = 15_000;
/**
 * How long after launch a seeded CRLSet takes to reach the network stack: Chromium hands it over
 * in its after-startup tasks, about 2 s after launch on a Mac (README.md, "Revoked certificates").
 */
const CRLSET_SETTLE_MS = 5_000;
/**
 * The component updater's server while a CRLSet is seeded: it must run to load the seeded
 * CRLSet, but never download anything. Port 9 is on Chromium's list of unsafe ports, so nothing
 * is ever sent there.
 */
const NO_COMPONENT_UPDATES = '--component-updater=url-source=http://127.0.0.1:9/';
/**
 * macOS: without NativeNotifications and SystemNotifications, Chrome for Testing connects its app
 * and its "Helper (Alerts)" app to the notification server at launch, and on the first launch
 * macOS shows a "Notifications may include alerts…" banner for each. The agent's browser never
 * shows notifications. Chromium reads only the last `--disable-features`, so this one repeats
 * Playwright's own list (playwright-core 1.64.1, `chromiumSwitches.ts`); launch.test.ts fails
 * when Playwright's list changes.
 */
const MAC_DISABLE_FEATURES = `--disable-features=${[
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'DestroyProfileOnBrowserClose',
  'DialMediaRouteProvider',
  'GlobalMediaControls',
  'HttpsUpgrades',
  'LensOverlay',
  'MediaRouter',
  'PaintHolding',
  'ThirdPartyStoragePartitioning',
  'BlockOriginHeaderModificationOnRedirect',
  'AvoidCorsURLLoaderRestartOnRedirect',
  'Translate',
  'AutoDeElevate',
  'OptimizationHints',
  'NetworkTimeServiceQuerying',
  'AimEnabled',
  'msForceBrowserSignIn',
  'msEdgeUpdateLaunchServicesPreferredVersion',
  'NativeNotifications',
  'SystemNotifications',
].join(',')}`;
/** Temporary profiles of CRLSet launches, in the OS temp directory. */
export const PROFILE_PREFIX = 'sa-agent-profile-';
/**
 * A browser that closes by itself this soon after launch, before any of its pages loaded a site,
 * never got going. After EARLY_EXITS_LIMIT of those in a row the service stops relaunching:
 * agents retry a closed browser, so one that dies at startup would relaunch on every tool call.
 */
/** Capturadora: the open tabs, in the persistent profile (`saveTabs`). */
const SAVED_TABS = 'sa-tabs.json';

interface SavedTab {
  url: string;
  sessionStorage: Record<string, string>;
}

/**
 * Capturadora: the file Chromium just saved for a download named `name`: that name, or the one
 * Chromium made unique ("name (2).pdf"), most recently changed.
 */
async function newestDownload(dir: string, name: string): Promise<string | undefined> {
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  const literal = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${literal(base)}(?: \\(\\d+\\))?${literal(ext)}$`);
  let best: { file: string; at: number } | undefined;
  for (const entry of await fs.readdir(dir).catch(() => [] as string[])) {
    if (!pattern.test(entry)) continue;
    const file = path.join(dir, entry);
    const at = (await fs.stat(file).catch(() => undefined))?.mtimeMs ?? 0;
    if (!best || at > best.at) best = { file, at };
  }
  return best?.file;
}

/** Capturadora: puts a saved tab's sessionStorage back before its page's own scripts run. */
function RESTORE_SESSION_STORAGE(arg: { origin: string; items: Record<string, string> }): void {
  try {
    if (location.origin !== arg.origin || sessionStorage.length) return;
    for (const [key, value] of Object.entries(arg.items)) sessionStorage.setItem(key, value);
  } catch {}
}

const EARLY_EXIT_MS = 10_000;
const EARLY_EXITS_LIMIT = 2;
const BROWSER_CLOSED = 'The browser window was closed or crashed. Try again: it will be reopened.';
const BROWSER_UNAVAILABLE =
  'The browser keeps closing by itself right after it starts, so it was not opened again. Do not retry browser actions: tell the user the browser could not start on this computer, and that restarting the app may help.';
/**
 * Chromium fails a screenshot at once, instead of waiting, while it has no frame of the page to
 * copy: headed, the pages of a browser that started a moment ago (README.md, "Observations and
 * actions"). Screenshots try again this often until they time out.
 */
const NO_FRAME = /Unable to capture screenshot/;
const NO_FRAME_RETRY_MS = 200;
/** New tabs, navigations and observations this slow get a debug line with their timings. */
const SLOW_MS = 5_000;

const silentLogger: Logger = { debug: noop, info: noop, warn: noop, error: noop };

interface Screencast {
  onFrame: (frame: ScreencastFrame) => void | Promise<void>;
  size?: { width: number; height: number };
  quality?: number;
  page?: Page;
  disposable?: { dispose(): Promise<void> };
  stopped: boolean;
  chain: Promise<void>;
}

interface Session {
  id: string;
  context?: BrowserContext;
  everHadContext: boolean;
  pages: Page[];
  active?: Page;
  /** This context's username on the TLS sidecar: random, never the procedure id. */
  proxyUser: string;
  pendingState?: StorageState;
  cachedCookies?: Cookie[];
  lastUrl?: string;
  secrets: Set<string>;
  secretVariants: string[];
  lastRefs: Map<string, RefMeta>;
  downloads: BrowserObservation['downloads'];
  signatures: BrowserObservation['signatures'];
  dialogs: string[];
  /** Script errors of the pages since the last observation. */
  pageErrors: string[];
  /** Page errors already logged (main.log gets each one once per session). */
  loggedPageErrors: Set<string>;
  /** Origins whose AutoFirma note the agent already got. */
  afirmaOrigins: Set<string>;
  /** Origins whose FNMT certificate request note the agent already got. */
  fnmtOrigins: Set<string>;
  notes: string[];
  /** Hosts that asked for a client certificate and got none, since the last observation. */
  certificateRequested: string[];
  /** Downloads / inline PDF captures / certificate checks in progress. */
  pending: Set<Promise<unknown>>;
  /** AutoFirma and FNMT calls in progress (usually waiting for the user's approval). */
  afirmaInFlight: Set<Promise<unknown>>;
  /** Inline PDFs already captured, by content hash: the download's name once it is kept. */
  pdfHashes: Map<string, string | undefined>;
  pdfPages: WeakMap<Page, string>;
  crashedPages: WeakSet<Page>;
  /** Pages whose current document holds a secret the app typed: no page code may read them. */
  secretPages: WeakSet<Page>;
  lastMedia?: { at: number; id: string; key: string };
  queue: Promise<void>;
  screencast?: Screencast;
  /** Capture mode: the recording of the current context. */
  capture?: CaptureRun;
  /** Capturadora: the user actions being recorded, in order. */
  userActions?: Promise<void>;
  closed: boolean;
  visible: boolean;
  windowQueue: Promise<void>;
}

interface RunOptions {
  /** Create the session if there is none. */
  create?: boolean;
  /** Capture mode: record this action as a step (with `ref`'s element). */
  step?: Pick<CaptureStep, 'action' | 'args'> & { ref?: string };
}

export class PlaywrightBrowserService implements BrowserService {
  private readonly log: Logger;
  private readonly sessions = new Map<string, Session>();
  private readonly trackers = new WeakMap<Page, NetworkTracker>();
  /** Per page, the navigation count of the document `leavesByItself` already waited on. */
  private readonly selfSubmitChecked = new WeakMap<Page, number>();
  private browser?: Browser;
  private launching?: Promise<Browser>;
  /** The browser of the last launch until it closes: since when, and whether a page loaded. */
  private launched?: { browser: Browser; at: number; loaded: boolean };
  /** Browsers in a row that closed by themselves before loading a page (EARLY_EXIT_MS). */
  private earlyExits = 0;
  /** Deletes the temporary profile of a CRLSet launch (launchWithCrlSet). */
  private readonly removeProfiles = new WeakMap<Browser, () => Promise<void>>();
  private userAgent?: string;
  private readonly budget: number;
  private readonly actionTimeout: number;
  private readonly navigationTimeout: number;
  private readonly settleTimeout: number;
  private readonly signatureWait: number;
  private readonly mediaInterval: number;
  /** Capture mode: this service's private scratch directory (capture.ts). */
  private readonly captureScratch?: Promise<string>;
  /** Capture runs being saved. */
  private readonly captureWork = new Set<Promise<unknown>>();

  constructor(private readonly opts: BrowserServiceOptions) {
    this.log = opts.logger ?? silentLogger;
    this.budget = opts.snapshotBudget ?? DEFAULT_BUDGET;
    this.actionTimeout = opts.actionTimeoutMs ?? 8_000;
    this.navigationTimeout = opts.navigationTimeoutMs ?? 30_000;
    this.settleTimeout = opts.settleTimeoutMs ?? 10_000;
    this.signatureWait = opts.signatureWaitMs ?? 60_000;
    this.mediaInterval = opts.mediaIntervalMs ?? 1_500;
    if (opts.capture) {
      this.captureScratch = claimScratch(opts.capture.scratchDir);
      this.captureScratch.catch((err) =>
        this.log.warn('browser capture unavailable', { error: errorMessage(err) }),
      );
    }
  }

  // =============================================================================================
  // Public API
  // =============================================================================================

  async open(
    procedureId: string,
    url: string,
    opts: { newTab?: boolean } = {},
  ): Promise<BrowserObservation> {
    const target = validateUrl(url);
    return this.run(
      procedureId,
      async (s) => {
        const context = await this.ensureContext(s);
        let page = opts.newTab ? undefined : this.livePage(s);
        if (page && s.crashedPages.has(page)) {
          await page.close().catch(noop);
          page = undefined;
        }
        if (!page) {
          const started = Date.now();
          page = await context.newPage();
          const ms = Date.now() - started;
          if (ms >= SLOW_MS) this.log.debug('slow new tab', { procedureId, ms });
        }
        this.activate(s, page);
        await this.navigate(s, page, target);
        return this.observe(s);
      },
      { create: true, step: { action: 'open', args: { url, newTab: !!opts.newTab } } },
    );
  }

  snapshot(procedureId: string): Promise<BrowserObservation> {
    return this.act(procedureId, { action: 'snapshot', args: {} }, async (s) => {
      await this.pageFor(s);
      return this.observe(s, { initialWait: 0, condense: !!this.opts.condenseSnapshot });
    });
  }

  click(procedureId: string, ref: string): Promise<BrowserObservation> {
    return this.act(procedureId, { action: 'click', args: { ref }, ref }, async (s) => {
      const page = await this.pageFor(s);
      const loc = await this.resolveRef(page, ref);
      const stopIntercept = this.interceptFileChooser(s, page);
      const popups = await this.watchPopups(s, page);
      try {
        try {
          // A popup over the element fails in seconds, not after the whole timeout: Playwright
          // retries a covered click until it expires, and models then click it again.
          const covered = await loc.click({ trial: true, timeout: COVER_WAIT_MS }).then(
            () => undefined,
            (err: unknown) => (/intercepts pointer events/i.test(String(err)) ? err : undefined),
          );
          if (covered) throw covered;
          await loc.click();
        } catch (err) {
          throw toActionError(err, `click ${ref}`, s.secretVariants, await coverOf(loc, err));
        }
        await popups.arrived();
        return await this.observe(s);
      } finally {
        stopIntercept();
        await popups.stop();
      }
    });
  }

  type(
    procedureId: string,
    ref: string,
    text: string,
    opts: TypeOptions = {},
  ): Promise<BrowserObservation> {
    const step = {
      action: 'type',
      args: { ref, text, submit: !!opts.submit, secret: !!opts.secret },
      ref,
    };
    return this.act(procedureId, step, async (s) => {
      if (opts.secret) this.addSecret(s, text);
      const page = await this.pageFor(s);
      if (opts.secret) s.secretPages.add(page);
      const loc = await this.resolveRef(page, ref);
      if (opts.expect) await this.checkExpectation(s, page, loc, ref, opts.expect);
      const what = `type into ${ref}`;
      const field = await fieldState(loc);
      if (field.locked) {
        s.notes.push(
          `${ref} is ${field.locked}, so nothing was typed. Use its picker/calendar or the button next to it, or fill in what the page asks first.`,
        );
        return this.observe(s);
      }
      try {
        // Marked before typing too (screenshots and, in capture mode, trace screenshots).
        if (opts.secret)
          await loc.evaluate((el) => el.setAttribute('data-sa-secret', '')).catch(noop);
        await this.fill(loc, text);
        if (opts.secret) {
          // Lets screenshots mask the field (best effort; the page may re-render it).
          await loc.evaluate((el) => el.setAttribute('data-sa-secret', '')).catch(noop);
        }
        const note = keptValueNote(ref, text, await settledValue(loc, !field.suggests), {
          secret: !!opts.secret || field.password,
          marked: field.marked,
        });
        if (note) s.notes.push(note);
        if (opts.submit) await loc.press('Enter');
      } catch (err) {
        throw toActionError(err, what, s.secretVariants);
      }
      this.log.debug('type', { procedureId, ref, chars: text.length, secret: !!opts.secret });
      return this.observe(s);
    });
  }

  select(procedureId: string, ref: string, values: string[]): Promise<BrowserObservation> {
    return this.act(procedureId, { action: 'select', args: { ref, values }, ref }, async (s) => {
      const page = await this.pageFor(s);
      const loc = await this.resolveRef(page, ref);
      const options = await loc
        .evaluate((el) =>
          el instanceof HTMLSelectElement
            ? Array.from(el.options).map((o) => ({ value: o.value, label: o.label || o.text }))
            : null,
        )
        .catch(() => null);
      try {
        if (options) {
          const chosen = values.map((v) => {
            const match = matchOption(options, v);
            if (!match) {
              const list = options
                .slice(0, 40)
                .map((o) => `"${o.label}"`)
                .join(', ');
              throw new BrowserError(
                'bad_input',
                `No option "${v}" in ${ref}. Options: ${list}${options.length > 40 ? ', …' : ''}.`,
              );
            }
            return match.value;
          });
          await loc.selectOption(chosen.map((value) => ({ value })));
        } else {
          // Custom combobox/listbox: open it, then click the options by their accessible name.
          await loc.click();
          const handle = await loc.elementHandle();
          const frame = (await handle?.ownerFrame()) ?? page.mainFrame();
          await handle?.dispose();
          for (const v of values) {
            await frame.getByRole('option', { name: v }).first().click({ timeout: 4_000 });
          }
        }
      } catch (err) {
        throw toActionError(err, `select in ${ref}`, s.secretVariants);
      }
      return this.observe(s);
    });
  }

  check(procedureId: string, ref: string, checked: boolean): Promise<BrowserObservation> {
    return this.act(procedureId, { action: 'check', args: { ref, checked }, ref }, async (s) => {
      const page = await this.pageFor(s);
      const loc = await this.resolveRef(page, ref);
      try {
        await loc.setChecked(checked);
      } catch (err) {
        const what = `${checked ? 'check' : 'uncheck'} ${ref}`;
        throw toActionError(err, what, s.secretVariants, await coverOf(loc, err));
      }
      return this.observe(s);
    });
  }

  press(procedureId: string, key: string): Promise<BrowserObservation> {
    return this.act(procedureId, { action: 'press', args: { key } }, async (s) => {
      const page = await this.pageFor(s);
      try {
        await page.keyboard.press(key);
      } catch (err) {
        throw toActionError(err, `press ${key}`, s.secretVariants);
      }
      return this.observe(s);
    });
  }

  wait(
    procedureId: string,
    opts: { text?: string; textGone?: string; seconds?: number },
  ): Promise<BrowserObservation> {
    return this.act(procedureId, { action: 'wait', args: { ...opts } }, async (s) => {
      await this.pageFor(s);
      const seconds = Math.max(0, Math.min(opts.seconds ?? 0, 60));
      if (!opts.text && !opts.textGone) {
        await sleep(seconds ? seconds * 1000 : 1000);
      } else {
        const timeout = seconds ? seconds * 1000 : 20_000;
        if (opts.text && !(await this.waitForText(s, opts.text, true, timeout))) {
          s.notes.push(`"${opts.text}" did not appear within ${Math.round(timeout / 1000)} s.`);
        }
        if (opts.textGone && !(await this.waitForText(s, opts.textGone, false, timeout))) {
          s.notes.push(
            `"${opts.textGone}" was still visible after ${Math.round(timeout / 1000)} s.`,
          );
        }
      }
      return this.observe(s, { initialWait: 0 });
    });
  }

  back(procedureId: string, direction: 'back' | 'forward' = 'back'): Promise<BrowserObservation> {
    return this.act(procedureId, { action: direction, args: {} }, async (s) => {
      const page = await this.pageFor(s);
      const before = page.url();
      try {
        if (direction === 'forward') await page.goForward({ waitUntil: 'commit' });
        else await page.goBack({ waitUntil: 'commit' });
      } catch (err) {
        if (/net::ERR_CACHE_MISS/.test(errorMessage(err)))
          throw new BrowserError(
            'navigation',
            "Could not go back: the previous page was the result of a submitted form, and the browser cannot show it again without sending the form again. The tab now shows the browser's error page; a reload sends the form again, opening a URL does not.",
          );
        throw new BrowserError(
          'navigation',
          `Could not go ${direction}: ${cleanPlaywrightMessage(errorMessage(err))}`,
        );
      }
      if (page.url() === before)
        s.notes.push(
          `There is no ${direction === 'forward' ? 'next' : 'previous'} page in this tab.`,
        );
      return this.observe(s);
    });
  }

  tabs(
    procedureId: string,
    action: 'list' | 'select' | 'close',
    index?: number,
  ): Promise<BrowserTab[]> {
    const step = action === 'list' ? undefined : { action: 'tabs', args: { action, index } };
    return this.act(procedureId, step, async (s) => {
      await this.ensureContext(s);
      const pages = s.pages.filter((p) => !p.isClosed());
      if (action !== 'list') {
        const page = index === undefined ? undefined : pages[index];
        if (!page) {
          throw new BrowserError(
            'bad_input',
            pages.length
              ? `No tab with index ${index}. Open tabs: 0 to ${pages.length - 1}.`
              : 'No tab is open.',
          );
        }
        if (action === 'select') {
          this.activate(s, page);
          await page.bringToFront().catch(noop);
        } else {
          await page.close({ runBeforeUnload: false }).catch(noop);
        }
      }
      return this.tabsInfo(s);
    });
  }

  screenshot(
    procedureId: string,
    opts: { fullPage?: boolean; target?: string } = {},
  ): Promise<{ mimeType: 'image/jpeg'; data: Buffer }> {
    return this.run(procedureId, async (s) => {
      const page = await this.pageFor(s);
      try {
        const data = await this.takeScreenshot(
          opts.target ? await this.resolveLocatorOrRef(page, opts.target) : page,
          { quality: 70, fullPage: !!opts.fullPage, mask: this.secretMasks(page) },
          15_000,
        );
        return { mimeType: 'image/jpeg' as const, data };
      } catch (err) {
        throw toActionError(err, 'take a screenshot', s.secretVariants);
      }
    });
  }

  upload(
    procedureId: string,
    ref: string,
    files: { name: string; mimeType: string; buffer: Buffer }[],
  ): Promise<BrowserObservation> {
    const step = {
      action: 'upload',
      args: {
        ref,
        files: files.map((f) => ({ name: f.name, mimeType: f.mimeType, size: f.buffer.length })),
      },
      ref,
    };
    return this.act(procedureId, step, async (s) => {
      const page = await this.pageFor(s);
      const loc = await this.resolveRef(page, ref);
      const payload = files.map((f) => ({
        name: safeFileName(f.name, 'fichero'),
        mimeType: f.mimeType,
        buffer: f.buffer,
      }));
      try {
        try {
          // Works on <input type=file> and on <label>s of one (Playwright follows labels).
          await loc.setInputFiles(payload, { timeout: 3_000 });
        } catch (err) {
          if (
            !/not an? (?:HTML)?input|input\[type=file\]|Node is not an HTMLInputElement|is not a file input/i.test(
              errorMessage(err),
            )
          ) {
            throw err;
          }
          // A button that opens the native file picker.
          const chooser = page.waitForEvent('filechooser', { timeout: 5_000 });
          await loc.click();
          const fc: FileChooser = await chooser.catch(() => {
            throw new BrowserError(
              'action',
              `${ref} did not open a file picker. Use the ref of the file field or of its "Examinar"/"Adjuntar" button.`,
            );
          });
          await fc.setFiles(payload);
        }
      } catch (err) {
        throw toActionError(err, `upload to ${ref}`, s.secretVariants);
      }
      return this.observe(s);
    });
  }

  drop(procedureId: string, ref: string, payload: DropPayload): Promise<BrowserObservation> {
    const step = {
      action: 'drop',
      args: {
        ref,
        files: payload.files.map((f) => ({
          name: f.name,
          mimeType: f.mimeType,
          size: f.buffer.length,
        })),
        data: Object.keys(payload.data ?? {}),
      },
      ref,
    };
    return this.act(procedureId, step, async (s) => {
      const page = await this.pageFor(s);
      const loc = await this.resolveRef(page, ref);
      const files = payload.files.map((f) => ({
        name: safeFileName(f.name, 'fichero'),
        mimeType: f.mimeType,
        buffer: f.buffer,
      }));
      try {
        await loc.drop(
          { ...(files.length ? { files } : {}), ...(payload.data ? { data: payload.data } : {}) },
          { timeout: 10_000 },
        );
      } catch (err) {
        throw toActionError(err, `drop on ${ref}`, s.secretVariants);
      }
      return this.observe(s);
    });
  }

  async describeRef(procedureId: string, ref: string): Promise<RefInfo | null> {
    const target = ref.trim();
    if (!this.sessions.has(procedureId) || !(REF_RE.test(target) || isLocatorTarget(target)))
      return null;
    return this.run(procedureId, async (s) => {
      const page = this.livePage(s);
      if (!page || !s.context) return null;
      let loc: Locator;
      try {
        loc = buildLocator(page, parseTarget(target));
      } catch {
        return null;
      }
      const count = await loc.count().catch(() => 0);
      // Strict like Playwright: a locator that matches several elements describes none.
      if (count !== 1 && (count < 1 || isLocatorTarget(target))) return null;
      return this.refInfo(s, page, loc.first(), target);
    });
  }

  /**
   * Codemode: a read or a light action on a locator (`target`, see locator.ts) or, with no
   * target, on the page. Results are JSON, secrets typed by the app masked. Page code
   * (`evaluate`) runs only in the page, and never while a secret the app typed is in its document.
   */
  query(
    procedureId: string,
    target: string,
    op: BrowserQueryOp,
    args: BrowserQueryArgs = {},
  ): Promise<unknown> {
    const step = MUTATING_QUERIES.has(op) ? { action: op, args: { target, ...args } } : undefined;
    return this.act(procedureId, step, async (s) => {
      const page = await this.pageFor(s);
      // Playwright reads 0 as "no limit": the longest allowed instead.
      const limit = (ms: number) => (ms === 0 ? 60_000 : Math.min(ms, 60_000));
      const timeout = limit(args.timeout ?? 10_000);
      const mask = (value: unknown): unknown => maskDeep(value, s.secretVariants);
      if (op === 'evaluate' || op === 'evaluateAll') {
        if (s.secretPages.has(page))
          throw new BrowserError(
            'expectation_failed',
            'Page code is refused while a secret the app typed is on this page. Navigate (or submit) first; the app types secrets so that no code reads them.',
          );
        const source = String(args.fn ?? '');
        if (!source.trim() || source.length > 20_000)
          throw new BrowserError('bad_input', 'evaluate needs a function.');
        // A function whose source is the workflow's: Playwright sends String(fn) to the page and
        // never calls it here.
        const pageFunction = Object.assign(() => undefined, { toString: () => source });
        const arg = args.arg ?? null;
        try {
          const value = !target
            ? await withTimeout(
                page.evaluate(pageFunction as never, arg),
                timeout + 5_000,
                'evaluate timed out',
              )
            : op === 'evaluateAll'
              ? await buildLocator(page, parseTarget(target)).evaluateAll(
                  pageFunction as never,
                  arg,
                )
              : await (await this.resolveLocatorOrRef(page, target)).evaluate(
                  pageFunction as never,
                  arg,
                  { timeout },
                );
          return mask(capJson(value));
        } catch (err) {
          throw toActionError(err, op, s.secretVariants);
        }
      }
      if (!target) {
        throw new BrowserError('bad_input', `${op} needs a locator.`);
      }
      const loc =
        op === 'count' ||
        op === 'allTextContents' ||
        op === 'allInnerTexts' ||
        op === 'waitFor' ||
        op === 'isVisible' ||
        op === 'isHidden'
          ? buildLocator(page, parseTarget(target))
          : await this.resolveLocatorOrRef(page, target);
      try {
        switch (op) {
          case 'count':
            return await loc.count();
          case 'isVisible':
            return await loc.first().isVisible();
          case 'isHidden':
            return await loc.first().isHidden();
          case 'isEnabled':
            return await loc.isEnabled({ timeout });
          case 'isDisabled':
            return await loc.isDisabled({ timeout });
          case 'isEditable':
            return await loc.isEditable({ timeout });
          case 'isChecked':
            return await loc.isChecked({ timeout });
          case 'boundingBox':
            return await loc.boundingBox({ timeout });
          case 'textContent':
            return mask(await loc.textContent({ timeout }));
          case 'innerText':
            // biome-ignore lint/performance/useDomNodeTextContent: Playwright's Locator.innerText, not the DOM's
            return mask(await loc.innerText({ timeout }));
          case 'innerHTML':
            return mask(capJson(await loc.innerHTML({ timeout })));
          case 'inputValue': {
            const field = await fieldState(loc);
            if (field.password || field.marked)
              throw new BrowserError(
                'expectation_failed',
                'The value of a password or secret field is never read.',
              );
            return mask(await loc.inputValue({ timeout }));
          }
          case 'getAttribute': {
            const name = String(args.name ?? '');
            if (!/^[a-zA-Z_:][-a-zA-Z0-9_:.]{0,80}$/.test(name))
              throw new BrowserError('bad_input', 'getAttribute needs an attribute name.');
            if (name.toLowerCase() === 'value' && (await fieldState(loc)).password)
              throw new BrowserError(
                'expectation_failed',
                'The value of a password field is never read.',
              );
            return mask(await loc.getAttribute(name, { timeout }));
          }
          case 'allTextContents':
            return mask(capJson(await loc.allTextContents()));
          case 'allInnerTexts':
            return mask(capJson(await loc.allInnerTexts()));
          case 'waitFor': {
            const state = args.state ?? 'visible';
            if (!['attached', 'detached', 'visible', 'hidden'].includes(state))
              throw new BrowserError('bad_input', 'Unknown waitFor state.');
            await loc
              .first()
              .waitFor({ state: state as 'visible', timeout: limit(args.timeout ?? 20_000) });
            return null;
          }
          case 'hover':
            await loc.hover({ timeout });
            return null;
          case 'focus':
            await loc.focus({ timeout });
            return null;
          case 'blur':
            await loc.blur({ timeout });
            return null;
          case 'selectText':
            await loc.selectText({ timeout });
            return null;
          case 'dispatchEvent': {
            const type = String(args.name ?? '');
            if (!/^[a-zA-Z][-a-zA-Z0-9_:.]{0,60}$/.test(type))
              throw new BrowserError(
                'bad_input',
                'dispatchEvent needs an event type like "click".',
              );
            await loc.dispatchEvent(type, (args.arg ?? undefined) as never, { timeout });
            return this.observe(s);
          }
          case 'dragTo': {
            if (!args.other)
              throw new BrowserError('bad_input', 'dragTo needs a locator to drop on.');
            await loc.dragTo(await this.resolveLocatorOrRef(page, args.other), { timeout });
            return this.observe(s);
          }
          case 'dblclick':
            await loc.dblclick({ timeout });
            return this.observe(s);
          case 'press': {
            const key = String(args.key ?? '');
            if (!key || key.length > 40)
              throw new BrowserError('bad_input', 'press needs a key like "Enter".');
            await loc.press(key, { timeout });
            return this.observe(s);
          }
        }
      } catch (err) {
        if (err instanceof BrowserError) throw err;
        throw toActionError(err, op, s.secretVariants);
      }
      throw new BrowserError('bad_input', `Unknown operation ${op}.`);
    });
  }

  /** Reloads the active tab. */
  reload(procedureId: string): Promise<BrowserObservation> {
    return this.act(procedureId, { action: 'reload', args: {} }, async (s) => {
      const page = await this.pageFor(s);
      try {
        await page.reload({ waitUntil: 'commit' });
      } catch (err) {
        throw new BrowserError(
          'navigation',
          `Could not reload: ${cleanPlaywrightMessage(errorMessage(err))}`,
        );
      }
      return this.observe(s);
    });
  }

  /** URL and title of the active tab, without a snapshot: about:blank before any page opens. */
  info(procedureId: string): Promise<{ url: string; title: string }> {
    // Like a fresh Playwright page, rather than an error to read before the first goto.
    if (!this.sessions.has(procedureId)) return Promise.resolve({ url: 'about:blank', title: '' });
    return this.run(procedureId, async (s) => {
      if (!this.livePage(s)) return { url: 'about:blank', title: '' };
      const page = await this.pageFor(s);
      return {
        url: maskSecrets(page.url(), s.secretVariants),
        title: maskSecrets(await page.title().catch(() => ''), s.secretVariants),
      };
    });
  }

  private resolveLocatorOrRef(page: Page, target: string): Promise<Locator> {
    return isLocatorTarget(target)
      ? this.resolveLocator(page, target)
      : this.resolveRef(page, target);
  }

  async useClientCertificate(procedureId: string, use: ClientCertificateUse | null): Promise<void> {
    const sidecar = this.opts.certificates;
    if (!sidecar)
      throw new BrowserError(
        'certificate',
        'Certificate logins are not available on this computer (the TLS helper is missing).',
      );
    const hosts = use ? certificateHosts(use.origins) : [];
    await this.run(
      procedureId,
      async (s) => {
        try {
          await sidecar.configure(s.proxyUser, hosts, use?.identity ?? null);
        } catch (err) {
          throw new BrowserError(
            'certificate',
            `The certificate could not be used: ${errorMessage(err)}`,
          );
        }
      },
      { create: true },
    );
  }

  currentUrl(procedureId: string): string | undefined {
    const s = this.sessions.get(procedureId);
    if (!s?.context || !this.browser?.isConnected()) return undefined;
    return this.livePage(s)?.url();
  }

  isOpen(procedureId: string): boolean {
    const s = this.sessions.get(procedureId);
    return !!s?.context && !!this.browser?.isConnected() && !!this.livePage(s);
  }

  async show(procedureId: string): Promise<void> {
    const s = this.sessions.get(procedureId);
    if (!s) return;
    const page = this.livePage(s);
    s.visible = true;
    await this.queueWindowChange(s, async () => {
      if (!s.visible || !page || page.isClosed()) return;
      if (this.opts.startHidden && !this.opts.headless) await this.setWindowState(page, 'normal');
      await page.bringToFront();
    });
  }

  async hide(procedureId: string): Promise<void> {
    const s = this.sessions.get(procedureId);
    if (!s) return;
    s.visible = false;
    if (this.opts.headless || !this.opts.startHidden) return;
    await this.queueWindowChange(s, async () => {
      if (s.visible) return;
      for (const page of s.pages) {
        if (!page.isClosed()) await this.setWindowState(page, 'minimized');
      }
    });
  }

  private queueWindowChange(s: Session, change: () => Promise<void>): Promise<void> {
    const result = s.windowQueue.then(change);
    s.windowQueue = result.catch(noop);
    return result;
  }

  private async setWindowState(page: Page, windowState: 'normal' | 'minimized'): Promise<void> {
    const cdp = await page.context().newCDPSession(page);
    try {
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
      // Native window transitions are asynchronous (notably on macOS).
      for (let attempt = 0; attempt < 30; attempt++) {
        const { bounds } = await cdp.send('Browser.getWindowBounds', { windowId });
        if (bounds.windowState === windowState) return;
        await sleep(50);
      }
      throw new BrowserError('action', `Could not change the browser window to ${windowState}.`);
    } finally {
      await cdp.detach().catch(noop);
    }
  }

  async exportState(procedureId: string): Promise<string | null> {
    if (!this.sessions.has(procedureId)) return null;
    return this.run(procedureId, async (s) => {
      if (s.context && this.browser?.isConnected()) {
        return JSON.stringify(await s.context.storageState());
      }
      if (s.pendingState) return JSON.stringify(s.pendingState);
      if (s.cachedCookies) return JSON.stringify({ cookies: s.cachedCookies, origins: [] });
      return null;
    });
  }

  async importState(procedureId: string, state: string): Promise<void> {
    const parsed = parseStorageState(state);
    await this.run(
      procedureId,
      async (s) => {
        if (s.context && this.browser?.isConnected()) await s.context.setStorageState(parsed);
        else s.pendingState = parsed;
      },
      { create: true },
    );
  }

  async close(procedureId: string): Promise<void> {
    const s = this.sessions.get(procedureId);
    if (!s) return;
    this.sessions.delete(procedureId);
    await this.disposeSession(s);
  }

  async closeAll(): Promise<void> {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(sessions.map((s) => this.disposeSession(s)));
    const browser = this.browser ?? (await this.launching?.catch(() => undefined));
    this.browser = undefined;
    // Closed on purpose: no early exit, and a later call may launch again.
    this.launched = undefined;
    this.earlyExits = 0;
    await browser?.close().catch(noop);
    // Again, now that the process is gone: a headed Chromium still writes to its profile after
    // `disconnected` (seen on macOS), so that first deletion can fail or be undone.
    if (browser) await this.removeProfiles.get(browser)?.();
    if (this.captureScratch) {
      await settleAll(this.captureWork, 60_000);
      // Raw trace resources shared by every context of the browser.
      await this.captureScratch.then(releaseScratch).catch(noop);
    }
  }

  startScreencast(
    procedureId: string,
    onFrame: (frame: ScreencastFrame) => void | Promise<void>,
    opts: { width?: number; height?: number; quality?: number } = {},
  ): Promise<() => Promise<void>> {
    return this.run(procedureId, async (s) => {
      await this.pageFor(s);
      if (s.screencast) await this.stopScreencast(s, s.screencast);
      const sc: Screencast = {
        onFrame,
        size: opts.width && opts.height ? { width: opts.width, height: opts.height } : undefined,
        quality: opts.quality,
        stopped: false,
        chain: Promise.resolve(),
      };
      s.screencast = sc;
      this.followScreencast(s);
      await sc.chain;
      return () => this.stopScreencast(s, sc);
    });
  }

  async input(procedureId: string, event: LiveInput): Promise<void> {
    const s = this.sessions.get(procedureId);
    const page = s && !s.closed ? this.livePage(s) : undefined;
    if (!page || !this.browser?.isConnected()) return;
    const at = (n: number) => (Number.isFinite(n) ? Math.max(0, n) : 0);
    switch (event.type) {
      case 'mouseMove':
        await page.mouse.move(at(event.x), at(event.y));
        return;
      case 'mouseDown':
      case 'mouseUp':
        await page.mouse.move(at(event.x), at(event.y));
        await page.mouse[event.type === 'mouseDown' ? 'down' : 'up']({
          button: event.button ?? 'left',
        });
        return;
      case 'wheel':
        await page.mouse.move(at(event.x), at(event.y));
        await page.mouse.wheel(event.deltaX, event.deltaY);
        return;
      case 'key':
        await page.keyboard.press(event.key);
        return;
      case 'text':
        await page.keyboard.insertText(event.text);
        return;
    }
  }

  // =============================================================================================
  // Sessions, browser and contexts
  // =============================================================================================

  /** `run` for an action that capture mode records as a step. */
  private act<T>(
    procedureId: string,
    step: NonNullable<RunOptions['step']> | undefined,
    fn: (s: Session) => Promise<T>,
  ): Promise<T> {
    return this.run(procedureId, fn, { step });
  }

  private async run<T>(
    procedureId: string,
    fn: (s: Session) => Promise<T>,
    opts: RunOptions = {},
  ): Promise<T> {
    // Read before awaiting anything: the caller's async context.
    const tool = opts.step ? currentCaptureTool() : undefined;
    let s = this.sessions.get(procedureId);
    if (!s) {
      if (!opts.create) {
        throw new BrowserError('no_page', `No browser is open for this procedure. ${OPEN_A_PAGE}`);
      }
      s = newSession(procedureId);
      this.sessions.set(procedureId, s);
    }
    const session = s;
    const previous = session.queue;
    let release: () => void = noop;
    session.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    let step: CaptureStep | undefined;
    try {
      await previous;
      if (session.closed)
        throw new BrowserError('closed', 'The browser for this procedure was closed.');
      if (opts.step && this.opts.capture) {
        const { ref, ...rest } = opts.step;
        const meta = ref ? session.lastRefs.get(ref.trim()) : undefined;
        step = { ...rest, ...(ref ? { target: { ref, ...meta } } : {}), ...(tool ? { tool } : {}) };
      }
      return await fn(session);
    } catch (err) {
      const error = publicError(session, err);
      if (step) step.error = error.message;
      throw error;
    } finally {
      if (step) await this.recordStep(session, step);
      release();
    }
  }

  /** Capture mode: the HTML of every page after an action, and its line of actions.jsonl. */
  private async recordStep(s: Session, step: CaptureStep): Promise<void> {
    const run = s.capture;
    if (!run || s.closed) return;
    try {
      await run.recordStep(step, s.pages, this.livePage(s));
    } catch (err) {
      this.log.warn('could not record a capture step', { error: errorMessage(err) });
    }
  }

  /**
   * Capture mode: saves the session's run (scrubbed) to its capture folder. With `context`,
   * stops its trace and closes it first.
   */
  private async endCapture(s: Session, context?: BrowserContext): Promise<void> {
    const run = s.capture;
    s.capture = undefined;
    if (context && run) await context.tracing.stop({ path: run.tracePath }).catch(noop);
    if (context) await closeContext(context);
    if (run) await this.saveCapture(s, run);
  }

  /** Scrubs a run into the procedure's capture folder. `traceGoesOn`: its context records on. */
  private async saveCapture(s: Session, run: CaptureRun, traceGoesOn = false): Promise<void> {
    const capture = this.opts.capture;
    const scratch = this.captureScratch;
    if (!capture || !scratch) return;
    const keepTyped = capture.scrub === false;
    const secrets = keepTyped ? [] : [...s.secrets];
    const browserVersion = this.browser?.version();
    const work = (async () => {
      const out = await run.finish({
        dir: capture.dir(s.id),
        secrets,
        redact: this.opts.certificates ? [this.opts.certificates.credentials.password] : [],
        keepTyped,
        tracesDir: tracesDirOf(await scratch),
        traceGoesOn,
        browserVersion,
      });
      if (out) this.log.info('browser capture saved', { procedureId: s.id, dir: out });
    })().catch((err) =>
      this.log.warn('could not save a browser capture', { error: errorMessage(err) }),
    );
    this.captureWork.add(work);
    await work.finally(() => this.captureWork.delete(work));
  }

  /**
   * Capturadora: opens the procedure's browser (the persistent profile brings back its tabs) and
   * shows it. With no tabs to bring back, it opens `url`, or an empty tab without one.
   */
  async start(procedureId: string, url?: string): Promise<void> {
    const target = url === undefined ? undefined : validateUrl(url);
    await this.run(
      procedureId,
      async (s) => {
        const context = await this.ensureContext(s);
        const open = context.pages().filter((p) => !p.isClosed());
        const blank = open.every((p) => p.url() === 'about:blank');
        if (blank) {
          const saved = await this.savedTabs();
          const tabs = saved.length ? saved : target ? [{ url: target, sessionStorage: {} }] : [];
          if (!tabs.length && !open.length) await context.newPage();
          for (const [i, tab] of tabs.entries()) {
            const page = open[i] ?? (await context.newPage());
            if (Object.keys(tab.sessionStorage).length)
              await page
                .addInitScript(RESTORE_SESSION_STORAGE, {
                  origin: originOf(tab.url),
                  items: tab.sessionStorage,
                })
                .catch(noop);
            await page.goto(tab.url, { waitUntil: 'domcontentloaded' }).catch(noop);
          }
        }
        s.visible = true;
        const page = this.livePage(s) ?? open[0];
        await page?.bringToFront().catch(noop);
      },
      { create: true },
    );
  }

  /** Capturadora: the tabs `saveTabs` kept in the profile, oldest first. */
  private async savedTabs(): Promise<SavedTab[]> {
    const dir = this.opts.profileDir;
    if (!dir) return [];
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(dir, SAVED_TABS), 'utf8')) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (t): t is SavedTab =>
          !!t &&
          typeof t.url === 'string' &&
          isHttpUrl(t.url) &&
          !!t.sessionStorage &&
          typeof t.sessionStorage === 'object',
      );
    } catch {
      return [];
    }
  }

  /**
   * Capturadora: writes the open tabs (URL and sessionStorage) into the profile, for `start` to
   * reopen after Chromium closes. Called with each `finishCapture`.
   */
  private async saveTabs(s: Session): Promise<void> {
    const dir = this.opts.profileDir;
    if (!dir || !s.context) return;
    const tabs: SavedTab[] = [];
    for (const page of s.pages) {
      if (page.isClosed() || !isHttpUrl(page.url())) continue;
      const sessionStorage = await withTimeout(
        page
          .evaluate(() => Object.fromEntries(Object.entries(window.sessionStorage)))
          .catch(() => ({})),
        2_000,
        {},
      );
      tabs.push({ url: page.url(), sessionStorage: sessionStorage as Record<string, string> });
    }
    if (!tabs.length) return;
    const file = path.join(dir, SAVED_TABS);
    await fs.writeFile(`${file}.tmp`, JSON.stringify(tabs), { mode: 0o600 });
    await fs.rename(`${file}.tmp`, file);
  }

  /** Capturadora: an action the user made by hand in a page (from the recorder's binding). */
  private onUserAction(s: Session, context: BrowserContext, frame: Frame, payload: unknown): void {
    if (s.context !== context || s.closed) return;
    const action = parseUserAction(payload);
    if (!action) return;
    for (const secret of action.secrets ?? []) this.addSecret(s, secret);
    if (!action.action) return;
    let frameUrl: string | undefined;
    try {
      frameUrl = frame.url();
    } catch {}
    const step: CaptureStep = {
      action: `user.${action.action}`,
      args: { ...action.args, ...(frameUrl ? { frameUrl } : {}) },
    };
    const previous = s.userActions ?? Promise.resolve();
    s.userActions = previous.then(() => this.recordStep(s, step));
    try {
      this.opts.capture?.onUserAction?.(s.id);
    } catch {}
  }

  /**
   * Saves the session's run and records the next one on the same context: its trace chunk ends
   * here and a new one starts. The context, its pages and their state stay as they are, so a
   * captured procedure browses as an uncaptured one does (closing the context here made the next
   * action reopen the last URL with a GET, which a page reached by a form post may refuse).
   */
  async finishCapture(procedureId: string): Promise<void> {
    const scratch = this.captureScratch;
    if (!scratch || !this.sessions.get(procedureId)?.capture) return;
    await this.run(procedureId, async (s) => {
      await this.saveTabs(s).catch((err) =>
        this.log.warn('could not save the open tabs', { error: errorMessage(err) }),
      );
      const run = s.capture;
      const context = s.context;
      if (!run || !context) return;
      s.capture = undefined;
      await context.tracing.stopChunk({ path: run.tracePath }).catch(noop);
      try {
        const next = await CaptureRun.create(await scratch, await run.next());
        await context.tracing.startChunk({ title: s.id });
        s.capture = next;
      } catch (err) {
        this.log.warn('could not record the next capture run', { error: errorMessage(err) });
      }
      await this.saveCapture(s, run, !!s.capture);
    });
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    this.launching ??= this.launch().finally(() => {
      this.launching = undefined;
    });
    return this.launching;
  }

  private async launchOptions(): Promise<LaunchOptions> {
    const headless = !!this.opts.headless;
    return {
      headless,
      args: [
        ...(this.opts.startHidden ? ['--start-minimized'] : []),
        ...(process.platform === 'darwin' ? [MAC_DISABLE_FEATURES] : []),
        // Trust the sidecar's key: only hosts with a client certificate present it.
        ...(this.opts.certificates?.launchArgs ?? []),
        ...(this.opts.launchArgs ?? []),
      ],
      executablePath: this.opts.executablePath,
      // New headless (full Chromium) instead of chromium-headless-shell: the shell is blocked by
      // some government WAFs (docs/research/browser.md §5.1).
      channel:
        this.opts.channel ?? (headless && !this.opts.executablePath ? 'chromium' : undefined),
      // Capture mode: raw trace files go to the private scratch directory, not the OS temp dir.
      tracesDir: await this.captureScratch?.then(tracesDirOf, () => undefined),
      ...(this.opts.handleSignals === false
        ? { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }
        : {}),
    };
  }

  private async launch(): Promise<Browser> {
    if (this.earlyExits >= EARLY_EXITS_LIMIT)
      throw new BrowserError('unavailable', BROWSER_UNAVAILABLE);
    const started = Date.now();
    const headless = !!this.opts.headless;
    const options = await this.launchOptions();
    const crlSet = await this.opts.crlSet?.().catch((err) => {
      this.log.warn('no CRLSet for the browser', { error: errorMessage(err) });
      return undefined;
    });
    const browser = crlSet
      ? await this.launchWithCrlSet(options, crlSet)
      : await chromium.launch(options);
    const launched = { browser, at: Date.now(), loaded: false };
    this.launched = launched;
    browser.on('disconnected', () => this.onBrowserDisconnected(browser));
    // Already closed by itself (before the listener): an early exit all the same.
    if (!browser.isConnected()) this.onBrowserDisconnected(browser);
    if (this.opts.certificates) {
      try {
        await answerProxyLogins(browser, this.opts.certificates.credentials);
      } catch (err) {
        // Closed here on purpose, unless it already closed by itself.
        if (this.launched === launched) this.launched = undefined;
        await browser.close().catch(noop);
        throw err;
      }
    }
    this.userAgent = headless ? await headfulUserAgent(browser) : undefined;
    if (!browser.isConnected()) throw new BrowserError('closed', BROWSER_CLOSED);
    this.browser = browser;
    this.log.info('browser launched', {
      headless,
      version: browser.version(),
      launchMs: launched.at - started,
    });
    return browser;
  }

  /**
   * Capturadora: launches Chromium on the persistent profile (`profileDir`) and returns its one
   * context, with `contextOptions` (the proxy, locale...). The CRLSet is seeded into the profile
   * as `launchWithCrlSet` does. Chromium's own session restore doesn't run under Playwright, so
   * `saveTabs` and `start` keep the tabs (and their sessionStorage) themselves.
   */
  private async launchProfile(contextOptions: BrowserContextOptions): Promise<BrowserContext> {
    const profile = this.opts.profileDir;
    if (!profile) throw new Error('No profile folder');
    if (this.earlyExits >= EARLY_EXITS_LIMIT)
      throw new BrowserError('unavailable', BROWSER_UNAVAILABLE);
    await fs.mkdir(profile, { recursive: true, mode: 0o700 });
    const options = await this.launchOptions();
    const crlSet = await this.opts.crlSet?.().catch((err) => {
      this.log.warn('no CRLSet for the browser', { error: errorMessage(err) });
      return undefined;
    });
    if (crlSet)
      await fs.cp(crlSet.dir, path.join(profile, 'CertificateRevocation', crlSet.version), {
        recursive: true,
        force: true,
      });
    const { storageState: _ignored, ...persistent } = contextOptions;
    const context = await chromium.launchPersistentContext(profile, {
      ...options,
      ...persistent,
      // Playwright's switches that make Chromium behave unlike the person's own browser: the
      // automation bar, no popup blocker, no prompt before re-sending a form, no back-forward
      // cache.
      ignoreDefaultArgs: [
        '--enable-automation',
        '--disable-popup-blocking',
        '--disable-prompt-on-repost',
        '--disable-back-forward-cache',
        ...(crlSet ? ['--disable-component-update'] : []),
      ],
      args: [...(options.args ?? []), ...(crlSet ? [NO_COMPONENT_UPDATES] : [])],
    });
    const browser = context.browser();
    if (!browser) {
      await context.close().catch(noop);
      throw new Error('The persistent launch returned no browser');
    }
    const launched = { browser, at: Date.now(), loaded: false };
    this.launched = launched;
    browser.on('disconnected', () => this.onBrowserDisconnected(browser));
    if (this.opts.certificates) {
      try {
        await answerProxyLogins(browser, this.opts.certificates.credentials);
      } catch (err) {
        if (this.launched === launched) this.launched = undefined;
        await context.close().catch(noop);
        throw err;
      }
    }
    this.browser = browser;
    await this.nativeDownloads(browser).catch((err) =>
      this.log.warn('downloads stay with Playwright', { error: errorMessage(err) }),
    );
    if (crlSet) await sleep(CRLSET_SETTLE_MS);
    this.log.info('browser launched on the persistent profile', { version: browser.version() });
    return context;
  }

  /**
   * Capturadora: Chromium saves downloads as it does for anyone (its own names, its download
   * bubble) into `userDownloadsDir`, instead of Playwright's temporary folder. Each finished one
   * goes to `onUserDownload` too.
   */
  private async nativeDownloads(browser: Browser): Promise<void> {
    const dir = this.opts.userDownloadsDir;
    if (!dir) return;
    const cdp = await browser.newBrowserCDPSession();
    const names = new Map<string, string>();
    cdp.on('Browser.downloadWillBegin', (e) => names.set(e.guid, e.suggestedFilename));
    cdp.on('Browser.downloadProgress', (e) => {
      if (e.state !== 'completed' && e.state !== 'canceled') return;
      const name = names.get(e.guid);
      names.delete(e.guid);
      if (e.state !== 'completed' || !name) return;
      void (async () => {
        const file = await newestDownload(dir, name);
        if (file) await this.opts.onUserDownload?.(file);
      })().catch((err) =>
        this.log.warn('a download was not reported', { error: errorMessage(err) }),
      );
    });
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: dir,
      eventsEnabled: true,
    });
  }

  /**
   * Launches Chromium on a new profile seeded with the CRLSet. Playwright's `launch` always starts
   * from an empty profile of its own, so this is a persistent launch on a temporary profile
   * (deleted when the browser goes away) whose browser gives sessions their contexts as usual.
   * Chromium loads a seeded CRLSet only while its component updater runs (NO_COMPONENT_UPDATES),
   * and enforces it a moment later, so this waits CRLSET_SETTLE_MS before the first page.
   *
   * The persistent launch opens a blank window (Playwright passes `about:blank` instead of
   * `--no-startup-window`), and that window stays open for the browser's whole life, minimized
   * at launch with `startHidden`: Chromium enforces the CRLSet in after-startup tasks that
   * never run if it closes first, and on Windows and Linux a browser started this way quits when
   * its last window closes (on macOS it keeps running). Closed, it took the browser down as soon
   * as no session had a window, so before the first one. It belongs to the persistent context,
   * which no session uses: sessions get their own contexts, so tabs, snapshots and captures
   * never see it.
   */
  private async launchWithCrlSet(
    options: LaunchOptions,
    crlSet: CrlSetComponent,
  ): Promise<Browser> {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), PROFILE_PREFIX));
    const removeProfile = () =>
      fs.rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(noop);
    let context: BrowserContext | undefined;
    try {
      await fs.cp(crlSet.dir, path.join(profile, 'CertificateRevocation', crlSet.version), {
        recursive: true,
      });
      context = await chromium.launchPersistentContext(profile, {
        ...options,
        ignoreDefaultArgs: ['--disable-component-update'],
        args: [...(options.args ?? []), NO_COMPONENT_UPDATES],
      });
      const browser = context.browser();
      if (!browser) throw new Error('The persistent launch returned no browser');
      browser.on('disconnected', () => void removeProfile());
      this.removeProfiles.set(browser, removeProfile);
      // Minimized at once, like the windows of sessions: macOS ignores --start-minimized for it.
      // A minimized window still runs the after-startup tasks; only a closed one doesn't.
      if (this.opts.startHidden && !options.headless) {
        for (const page of context.pages()) {
          await this.setWindowState(page, 'minimized').catch((err) =>
            this.log.warn('could not minimize browser window', { error: errorMessage(err) }),
          );
        }
      }
      await sleep(CRLSET_SETTLE_MS);
      this.log.info('browser enforces a CRLSet', { version: crlSet.version });
      return browser;
    } catch (err) {
      await context?.close().catch(noop);
      await removeProfile();
      throw err;
    }
  }

  private onBrowserDisconnected(browser: Browser): void {
    if (this.browser === browser) this.browser = undefined;
    for (const s of this.sessions.values()) {
      if (s.context && s.context.browser() !== browser && s.context.browser() !== null) continue;
      s.context = undefined;
      s.pages = [];
      s.active = undefined;
      // Saves what the run has (no HAR or trace: they died with the browser).
      if (s.capture) void this.endCapture(s);
    }
    const launched = this.launched?.browser === browser ? this.launched : undefined;
    if (!launched) {
      // Closed by the service (closeAll, a failed launch).
      this.log.warn('browser disconnected');
      return;
    }
    this.launched = undefined;
    const afterLaunchMs = Date.now() - launched.at;
    const early = afterLaunchMs < EARLY_EXIT_MS && !launched.loaded;
    this.earlyExits = early ? this.earlyExits + 1 : 0;
    this.log.warn('browser disconnected', {
      afterLaunchMs,
      pageLoaded: launched.loaded,
      earlyExits: this.earlyExits,
    });
    if (this.earlyExits >= EARLY_EXITS_LIMIT)
      this.log.error('browser keeps closing right after launch: not relaunching it', {
        earlyExits: this.earlyExits,
      });
  }

  private async ensureContext(s: Session): Promise<BrowserContext> {
    if (s.context && this.browser?.isConnected()) return s.context;
    const recovering = s.everHadContext;
    const state =
      s.pendingState ??
      (recovering && s.cachedCookies ? { cookies: s.cachedCookies, origins: [] } : undefined);
    s.pendingState = undefined;
    const context = await this.newContext(s, state);
    this.adoptContext(s, context);
    if (recovering && !this.opts.profileDir) {
      const url = s.lastUrl;
      if (isHttpUrl(url)) {
        const page = await context.newPage();
        await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(noop);
      }
      s.notes.push(
        'The browser had stopped and was restarted (cookies kept). The last page was reopened: check it before continuing.',
      );
    }
    return context;
  }

  /** Creates a context for the session without attaching it yet. */
  private async newContext(s: Session, storageState?: StorageState): Promise<BrowserContext> {
    const browser = this.opts.profileDir ? undefined : await this.ensureBrowser();
    // Capturadora: a person browses as in their own Chrome, with the system's language and time.
    const human = !!this.opts.profileDir;
    const options: BrowserContextOptions = {
      ...(human ? {} : { locale: 'es-ES', timezoneId: 'Europe/Madrid' }),
      acceptDownloads: true,
      viewport:
        this.opts.viewport !== undefined
          ? this.opts.viewport
          : this.opts.headless
            ? { width: 1280, height: 800 }
            : null,
      userAgent: this.userAgent,
      ignoreHTTPSErrors: this.opts.ignoreHTTPSErrors || undefined,
      storageState,
      // Every context goes through the TLS sidecar on its own port: plain tunnels, except for the
      // hosts where useClientCertificate turned a certificate on (certificates.ts). No proxy
      // credentials here: the browser-level handler answers them (answerProxyLogins).
      proxy: this.opts.certificates
        ? { server: await this.opts.certificates.openSession(s.proxyUser) }
        : undefined,
    };
    // Capture mode: a new run per context (an earlier one is saved first). Its HAR comes from the
    // trace, so `finishCapture` can save a run without closing the context.
    let capture: CaptureRun | undefined;
    if (this.captureScratch) {
      if (s.capture) await this.endCapture(s);
      capture = await this.captureScratch.then(
        (scratch) => CaptureRun.create(scratch),
        (err) => {
          this.log.warn('browser capture unavailable', { error: errorMessage(err) });
          return undefined;
        },
      );
    }
    const context = browser
      ? await browser.newContext(options)
      : await this.launchProfile(options).catch(async (err) => {
          // The run never recorded anything: its scratch folder goes.
          if (capture) await capture.discard().catch(noop);
          throw err;
        });
    if (capture) {
      try {
        await context.tracing.start({
          name: capture.id,
          screenshots: true,
          snapshots: true,
          title: s.id,
        });
        await context.addInitScript(SECRET_FIELD_STYLE);
      } catch (err) {
        await context.close().catch(noop);
        throw err;
      }
      s.capture = capture;
    }
    context.setDefaultTimeout(this.actionTimeout);
    context.setDefaultNavigationTimeout(this.navigationTimeout);
    context.on('page', (page) => this.attachPage(s, context, page));
    context.on('close', () => {
      if (s.context !== context) return;
      s.context = undefined;
      s.pages = [];
      s.active = undefined;
    });
    for (const content of this.opts.initScripts ?? []) {
      try {
        await context.addInitScript({ content });
      } catch (err) {
        await context.close().catch(noop);
        throw err;
      }
    }
    if (capture && this.opts.capture?.recordUserActions) {
      await context.exposeBinding(
        USER_ACTION_BINDING,
        (source: { frame: Frame }, payload: unknown) =>
          this.onUserAction(s, context, source.frame, payload),
      );
      await context.addInitScript({ content: USER_ACTION_RECORDER });
    }
    await this.installAfirma(s, context);
    await this.installFnmt(s, context);
    return context;
  }

  private adoptContext(s: Session, context: BrowserContext): void {
    s.context = context;
    s.everHadContext = true;
    s.pages = [];
    s.active = undefined;
    for (const page of context.pages()) this.attachPage(s, context, page);
  }

  private async disposeSession(s: Session): Promise<void> {
    s.closed = true;
    await settleAll(s.pending, 5_000);
    await this.saveTabs(s).catch(noop);
    if (s.screencast) await this.stopScreencast(s, s.screencast);
    const context = s.context;
    s.context = undefined;
    s.pages = [];
    s.active = undefined;
    // Capture mode: stops the trace and closes the context, then saves the run (scrubbed).
    await this.endCapture(s, context);
    s.secrets.clear();
    s.secretVariants = [];
    this.opts.certificates?.endSession(s.proxyUser);
    s.pendingState = undefined;
    s.cachedCookies = undefined;
  }

  // =============================================================================================
  // Pages
  // =============================================================================================

  private attachPage(s: Session, context: BrowserContext, page: Page): void {
    if (s.context !== context || s.pages.includes(page)) return;
    s.pages.push(page);
    if (this.opts.startHidden && !this.opts.headless && !s.visible) {
      const hiding = this.queueWindowChange(s, async () => {
        if (!s.visible && !page.isClosed()) await this.setWindowState(page, 'minimized');
      }).catch((err) => {
        this.log.warn('could not minimize browser window', { error: errorMessage(err) });
      });
      s.pending.add(hiding);
      void hiding.finally(() => s.pending.delete(hiding));
    }
    this.trackers.set(page, new NetworkTracker(page));
    page.on('close', () => {
      s.pages = s.pages.filter((p) => p !== page);
      if (s.active === page) {
        s.active = s.pages[s.pages.length - 1];
        this.followScreencast(s);
      }
    });
    // Capturadora: the person answers the page's dialogs in Chromium's own (a listener that
    // doesn't answer keeps Playwright from dismissing them).
    if (this.opts.profileDir) page.on('dialog', noop);
    else page.on('dialog', (dialog) => void this.onDialog(s, dialog));
    page.on('pageerror', (error) => this.onPageError(s, page, error));
    // Capturadora: Chromium saves downloads itself, into the person's Downloads (launchProfile).
    if (!this.opts.profileDir) page.on('download', (download) => this.onDownload(s, download));
    page.on('response', (response) => this.onResponse(s, page, response));
    page.on('requestfailed', (request) => this.onRequestFailed(s, request));
    page.on('crash', () => {
      s.crashedPages.add(page);
      s.notes.push('The tab crashed. The next action will reload it.');
    });
    page.on('framenavigated', (frame) => {
      // A new document: the secret typed into the previous one is gone with it.
      if (frame === page.mainFrame()) s.secretPages.delete(page);
      if (frame === page.mainFrame() && s.active === page && isHttpUrl(frame.url())) {
        s.lastUrl = frame.url();
      }
    });
    page.on('domcontentloaded', () => {
      // The browser got going: closing later is not an early exit (EARLY_EXIT_MS).
      const launched = this.launched;
      if (launched?.browser === context.browser() && isHttpUrl(page.url())) launched.loaded = true;
    });
    // Popups and new tabs become the active page.
    this.activate(s, page);
  }

  private activate(s: Session, page: Page): void {
    if (s.active === page) return;
    s.active = page;
    this.followScreencast(s);
  }

  private livePage(s: Session): Page | undefined {
    if (s.active && !s.active.isClosed()) return s.active;
    const page = [...s.pages].reverse().find((p) => !p.isClosed());
    s.active = page;
    return page;
  }

  /** The active page, recovering a crashed browser or tab first. */
  private async pageFor(s: Session): Promise<Page> {
    const context = await this.ensureContext(s);
    let page = this.livePage(s);
    if (page && s.crashedPages.has(page)) {
      const url = page.url();
      await page.close().catch(noop);
      page = await context.newPage();
      this.activate(s, page);
      if (isHttpUrl(url)) await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(noop);
      s.notes.push('The tab had crashed and was reloaded.');
    }
    if (!page) throw new BrowserError('no_page', NO_TAB_MESSAGE);
    return page;
  }

  private async navigate(s: Session, page: Page, url: string): Promise<void> {
    const started = Date.now();
    // Diagnostics: a navigation that ends without its page, or slowly. The host only, never the URL.
    const ended = (outcome: string) => {
      const ms = Date.now() - started;
      if (outcome !== 'loaded' || ms >= SLOW_MS)
        this.log.debug('navigation', { procedureId: s.id, host: hostOf(url), outcome, ms });
    };
    let response: Response | null;
    try {
      response = await page.goto(url, { waitUntil: 'domcontentloaded' });
    } catch (err) {
      let msg = errorMessage(err);
      // Through the sidecar Chromium only sees a failed tunnel; the sidecar knows why.
      if (/ERR_TUNNEL_CONNECTION_FAILED/.test(msg)) {
        const target = new URL(url);
        const cause = this.opts.certificates?.networkError(
          s.proxyUser,
          `${target.hostname}:${target.port || (target.protocol === 'http:' ? '80' : '443')}`,
        );
        if (cause) msg = msg.replace('ERR_TUNNEL_CONNECTION_FAILED', cause);
      }
      ended(navigationOutcome(msg));
      if (/Download is starting/i.test(msg)) return; // handled by the download listener
      if (CLIENT_CERT_NET_ERROR.test(msg)) {
        this.certificateRequested(s, hostOf(url));
        return;
      }
      if (/net::ERR_ABORTED|frame was detached|navigation .*interrupted/i.test(msg)) return;
      if (/Timeout \d+ms exceeded/i.test(msg)) {
        s.notes.push(
          `${hostOf(url)} is slow: the page had not finished loading after ${Math.round(this.navigationTimeout / 1000)} s.`,
        );
        return;
      }
      const net = /net::(ERR_[A-Z_]+)/.exec(msg)?.[1];
      throw new BrowserError(
        'navigation',
        `Could not open ${url}: ${net ? `${net} (${netErrorHint(net)})` : cleanPlaywrightMessage(msg)}`,
      );
    }
    // A plain http:// site the sidecar couldn't reach: its answer says why.
    const header = response?.headers()['x-sa-network-error'];
    const unreachable = header && /^ERR_[A-Z_]+$/.test(header) ? header : undefined;
    ended(unreachable ?? 'loaded');
    if (unreachable)
      throw new BrowserError(
        'navigation',
        `Could not open ${url}: ${unreachable} (${netErrorHint(unreachable)})`,
      );
  }

  private async resolveRef(page: Page, ref: string): Promise<Locator> {
    const r = ref.trim();
    if (isLocatorTarget(r)) return this.resolveLocator(page, r);
    if (!REF_RE.test(r)) {
      throw new BrowserError(
        'invalid_ref',
        `"${ref}" is not a ref. Use a ref from the latest snapshot, like e12 or f2e5.`,
      );
    }
    const loc = page.locator(`aria-ref=${r}`);
    let count = 0;
    try {
      count = await loc.count();
    } catch {
      throw staleRefError(r);
    }
    if (count < 1) throw staleRefError(r);
    return loc.first();
  }

  /** A codemode locator, strict like Playwright's: exactly one element. */
  private async resolveLocator(page: Page, target: string): Promise<Locator> {
    const chain = parseTarget(target);
    const loc = buildLocator(page, chain);
    let count = 0;
    try {
      count = await loc.count();
    } catch (err) {
      throw new BrowserError(
        'bad_input',
        `Invalid locator ${describeChain(chain)}: ${cleanPlaywrightMessage(errorMessage(err))}`,
      );
    }
    if (count === 1) return loc;
    if (count === 0) {
      // Give the page a moment, as Playwright's actions would.
      const appeared = await loc
        .first()
        .waitFor({ state: 'attached', timeout: 5_000 })
        .then(() => true)
        .catch(() => false);
      const now = appeared ? await loc.count().catch(() => 0) : 0;
      if (now === 1) return loc;
      if (now === 0)
        throw new BrowserError(
          'stale_ref',
          `${describeChain(chain)} matches no element. Read page.snapshot() to see the page.`,
        );
      count = now;
    }
    throw new BrowserError(
      'bad_input',
      `${describeChain(chain)} matches ${count} elements: make it specific (exact: true, filter, nth, first).`,
    );
  }

  private async refInfo(
    s: Session,
    page: Page,
    loc: Locator,
    ref: string,
  ): Promise<RefInfo | null> {
    const handle = await loc.elementHandle({ timeout: 2_000 }).catch(() => null);
    if (!handle) return null;
    try {
      const frame = await handle.ownerFrame();
      // Selector matching and getAttribute run in Playwright's isolated world, so page scripts
      // cannot fake the answer by patching DOM prototypes.
      const isInput =
        (await loc
          .locator('xpath=self::input')
          .count()
          .catch(() => 0)) > 0;
      let inputType: string | undefined;
      if (isInput) {
        const raw = await loc.getAttribute('type', { timeout: 1_000 }).catch(() => null);
        inputType = (raw ?? '').trim().toLowerCase() || 'text';
      }
      const meta = s.lastRefs.get(ref);
      return {
        role: meta?.role ?? '',
        name: meta?.name ?? '',
        inputType,
        frameUrl: frame?.url() ?? page.url(),
      };
    } finally {
      await handle.dispose().catch(noop);
    }
  }

  private async checkExpectation(
    s: Session,
    page: Page,
    loc: Locator,
    ref: string,
    expect: NonNullable<TypeOptions['expect']>,
  ): Promise<void> {
    const info = await this.refInfo(s, page, loc, ref);
    if (!info) throw staleRefError(ref);
    if (expect.inputType && info.inputType !== expect.inputType.toLowerCase()) {
      throw new BrowserError(
        'expectation_failed',
        `${ref} is not a ${expect.inputType} field (it is ${info.inputType ? `a ${info.inputType} input` : `a ${info.role || 'non-input'} element`}).`,
      );
    }
    if (expect.frameOrigin && originOf(info.frameUrl) !== originOf(expect.frameOrigin)) {
      throw new BrowserError(
        'expectation_failed',
        `${ref} is not on ${originOf(expect.frameOrigin)} (it is on ${originOf(info.frameUrl)}).`,
      );
    }
  }

  /** fill() for normal inputs; key-by-key typing for inputs with key handlers or masks. */
  private async fill(loc: Locator, text: string): Promise<void> {
    const picky = await loc
      .evaluate((el) => {
        const has = (n: string) => el.hasAttribute(n);
        return (
          has('onkeyup') ||
          has('onkeydown') ||
          has('onkeypress') ||
          has('data-mask') ||
          has('data-inputmask') ||
          el.classList.contains('hasDatepicker')
        );
      })
      .catch(() => false);
    if (!picky) {
      await loc.fill(text);
      const value = await loc.inputValue({ timeout: 1_000 }).catch(() => undefined);
      if (value === undefined || value === text) {
        // fill() fires input events only; a real key press lets sites that validate on
        // keydown/keyup notice the new value (End does not change it).
        if (value !== undefined) await loc.press('End').catch(noop);
        return;
      }
    }
    await loc.fill('');
    await loc.pressSequentially(text, { delay: text.length > 80 ? 0 : 20 });
  }

  private async waitForText(
    s: Session,
    text: string,
    visible: boolean,
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const page = this.livePage(s);
      if (page) {
        let found = false;
        for (const frame of page.frames().slice(0, 20)) {
          const n = await withTimeout(
            frame.getByText(text).filter({ visible: true }).count(),
            1_500,
            0,
          );
          if (n > 0) {
            found = true;
            break;
          }
        }
        if (found === visible) return true;
      }
      if (Date.now() >= deadline) return false;
      await sleep(250);
    }
  }

  /**
   * Counts the windows the page asks to open (CDP `Page.windowOpen`: window.open, target=_blank
   * links, forms) so `arrived` can wait for them to become tabs. Playwright only announces a popup
   * once it has started, which on a busy machine can be after the opener looks settled.
   */
  private async watchPopups(
    s: Session,
    page: Page,
  ): Promise<{ arrived(): Promise<void>; stop(): Promise<void> }> {
    let requested = 0;
    const popups: Page[] = [];
    const onPopup = (popup: Page): void => void popups.push(popup);
    page.on('popup', onPopup);
    const cdp = await page
      .context()
      .newCDPSession(page)
      .catch(() => undefined);
    cdp?.on('Page.windowOpen', () => requested++);
    await cdp?.send('Page.enable').catch(noop);
    return {
      arrived: async () => {
        // Capped: a blocked popup is asked for but never opens.
        const deadline = Date.now() + Math.min(this.settleTimeout, POPUP_WAIT_MS);
        const ready = () => popups.length >= requested && popups.every((p) => s.pages.includes(p));
        while (!ready() && Date.now() < deadline) await sleep(25);
      },
      stop: async () => {
        page.off('popup', onPopup);
        await cdp?.detach().catch(noop);
      },
    };
  }

  private interceptFileChooser(s: Session, page: Page): () => void {
    // Without a listener a native file dialog would open (and block) in headed mode.
    const onChooser = (): void => {
      s.notes.push(
        'The page opened a file picker. Use locator.setInputFiles on the file field or its button.',
      );
    };
    page.on('filechooser', onChooser);
    return () => page.off('filechooser', onChooser);
  }

  private secretMasks(page: Page): Locator[] {
    return page
      .frames()
      .filter((f) => !f.isDetached())
      .slice(0, 10)
      .flatMap((f) => [f.locator('input[type="password" i]'), f.locator('[data-sa-secret]')]);
  }

  private addSecret(s: Session, secret: string): void {
    if (!secret || s.secrets.has(secret)) return;
    s.secrets.add(secret);
    s.secretVariants = [...new Set([...s.secretVariants, ...secretVariants(secret)])].sort(
      (a, b) => b.length - a.length,
    );
  }

  private async tabsInfo(s: Session): Promise<BrowserTab[]> {
    const pages = s.pages.filter((p) => !p.isClosed());
    const titles = await Promise.all(pages.map((p) => withTimeout(p.title(), 1_000, '')));
    return pages.map((p, index) => ({
      index,
      url: maskSecrets(p.url(), s.secretVariants),
      title: maskSecrets(titles[index] ?? '', s.secretVariants),
      active: p === s.active,
    }));
  }

  // =============================================================================================
  // Observations
  // =============================================================================================

  private async observe(
    s: Session,
    opts: { initialWait?: number; condense?: boolean } = {},
  ): Promise<BrowserObservation> {
    const first = this.livePage(s);
    if (!first) throw new BrowserError('no_page', NO_TAB_MESSAGE);
    const started = Date.now();
    await this.settle(s, first, opts.initialWait ?? 100);
    const settled = Date.now();
    await this.waitForBackgroundWork(s);
    const reading = Date.now();

    let page = this.livePage(s) ?? first;
    let before: Awaited<ReturnType<typeof collectPasswordValues>>;
    let after: typeof before;
    let json: unknown;
    let snapshotError: string | undefined;
    for (let attempt = 0; ; attempt++) {
      before = await collectPasswordValues(page);
      json = [];
      snapshotError = undefined;
      try {
        json = await this.captureSnapshot(page, opts.condense);
      } catch (err) {
        snapshotError = cleanPlaywrightMessage(errorMessage(err));
      }
      after = before.count ? await collectPasswordValues(page) : before;
      // A popup the action opened can be reported late (on a busy machine, after the settle
      // above): if the active tab changed while the page was being read, observe that tab
      // instead, so the snapshot, its refs and `tabs` all describe the same page.
      const live = this.livePage(s);
      if (!live || live === page || attempt >= 2) break;
      page = live;
      await this.settle(s, page, 0);
    }
    const rendered = renderSnapshot(json, {
      budget: this.budget,
      secrets: s.secretVariants,
      passwordValues: [...before.values, ...after.values],
    });
    if (opts.condense && this.opts.condenseSnapshot && rendered.text) {
      const slim = await this.opts.condenseSnapshot(rendered.text, json, () =>
        this.takeScreenshot(page, { quality: 70 }, 5_000),
      );
      rendered.truncated ||= slim !== rendered.text;
      rendered.text = slim;
    }
    s.lastRefs = rendered.refs;
    const url = page.url();
    if (isHttpUrl(url)) s.lastUrl = url;

    const read = Date.now();
    const [title, tabs, imageId] = await Promise.all([
      withTimeout(page.title(), 2_000, ''),
      this.tabsInfo(s),
      this.captureMedia(s, page, sha256(`${url}\n${rendered.text}`)),
    ]);
    const done = Date.now();
    if (done - started >= SLOW_MS)
      this.log.debug('slow observation', {
        procedureId: s.id,
        settleMs: settled - started,
        backgroundMs: reading - settled,
        snapshotMs: read - reading,
        titleTabsScreenshotMs: done - read,
      });

    const notes = s.notes.splice(0);
    notes.push(
      ...detectPageNotes({
        url,
        title,
        text: rendered.fullText,
        frameUrls: page.frames().map((f) => f.url()),
      }),
    );
    const pdfName = s.pdfPages.get(page);
    if (snapshotError) {
      notes.push(`Could not read the page (${snapshotError}). Take a new snapshot.`);
    } else if (!rendered.text.trim()) {
      notes.push(
        pdfName
          ? `This tab shows a PDF ("${pdfName}"); its text is not in the snapshot. It is in page.downloads() until saved.`
          : 'The page looks empty (it may still be loading).',
      );
    }
    if (s.context) {
      void s.context
        .cookies()
        .then((cookies) => {
          s.cachedCookies = cookies;
        })
        .catch(noop);
    }

    const mask = (v: string): string => maskSecrets(v, s.secretVariants);
    return {
      url: mask(url),
      title: mask(title),
      snapshot: rendered.text,
      truncated: rendered.truncated,
      tabs,
      downloads: s.downloads.splice(0).map((d) => ({ ...d, name: mask(d.name) })),
      signatures: s.signatures
        .splice(0)
        .map((e) => (e.message === undefined ? e : { ...e, message: mask(e.message) })),
      dialogs: s.dialogs.splice(0).map(mask),
      pageErrors: s.pageErrors.splice(0).map(mask),
      notes: [...new Set(notes.map(mask))],
      ...(s.certificateRequested.length
        ? { certificateRequested: s.certificateRequested.splice(0) }
        : {}),
      imageId,
    };
  }

  /** Waits for the load state and a quiet network (with caps), following popups. */
  private async settle(s: Session, first: Page, initialWait: number): Promise<void> {
    const deadline = Date.now() + this.settleTimeout;
    // Never 0: a Playwright timeout of 0 means "wait forever".
    const remaining = () => Math.max(1, deadline - Date.now());
    if (initialWait) await sleep(initialWait);
    // A page that submits itself takes two rounds: the wait for it to leave, then the next page.
    for (let round = 0; round < 12 && Date.now() < deadline; round++) {
      const page = this.livePage(s) ?? first;
      if (page.isClosed()) return;
      const tracker = this.trackers.get(page);
      const navigations = tracker?.navigations ?? 0;
      await page.waitForLoadState('domcontentloaded', { timeout: remaining() }).catch(noop);
      if (tracker) {
        while (Date.now() < deadline && !page.isClosed()) {
          const now = Date.now();
          if (tracker.busy(now) === 0 && now - tracker.lastActivity >= QUIET_MS) break;
          await sleep(50);
        }
      }
      await page.waitForLoadState('load', { timeout: Math.min(1_500, remaining()) }).catch(noop);
      if ((tracker?.navigations ?? 0) === navigations && this.livePage(s) === page) {
        if (!tracker || !(await this.leavesByItself(page, tracker, deadline))) return;
      }
    }
  }

  /**
   * A login gateway's hops are pages that submit themselves a moment after they loaded, when the
   * page already looks settled: their only form has nothing for a person to fill. Waits on such a
   * page until its navigation starts (true), once per document; false when the page stays.
   */
  private async leavesByItself(
    page: Page,
    tracker: NetworkTracker,
    deadline: number,
  ): Promise<boolean> {
    const navigations = tracker.navigations;
    if (this.selfSubmitChecked.get(page) === navigations) return false;
    this.selfSubmitChecked.set(page, navigations);
    const submitsItself = await withTimeout(
      page.evaluate(
        () =>
          document.forms.length === 1 &&
          !document.querySelector(
            'input:not([type=hidden],[type=submit],[type=button],[type=image],[type=reset]),select,textarea',
          ),
      ),
      1_000,
      false,
    );
    // The page may have left while it was read (the read then fails): that is an answer too.
    const left = () => tracker.navigating || tracker.navigations !== navigations;
    if (!submitsItself) return left();
    const end = Math.min(deadline, Date.now() + SELF_SUBMIT_WAIT_MS);
    while (Date.now() < end && !page.isClosed()) {
      if (left()) return true;
      await sleep(50);
    }
    return false;
  }

  private async waitForBackgroundWork(s: Session): Promise<void> {
    // Work can start more work (an inline PDF's viewer sub-request): wait until none is left.
    const deadline = Date.now() + 20_000;
    while (s.pending.size) {
      if (!(await settleAll(s.pending, Math.max(1, deadline - Date.now())))) {
        s.notes.push(
          'A download is still in progress; it will be reported in a later observation.',
        );
        break;
      }
    }
    if (s.afirmaInFlight.size) {
      const done = await settleAll(s.afirmaInFlight, this.signatureWait);
      if (!done) {
        s.notes.push(
          'A signature or certificate request is waiting for the user to approve it in the app. Wait (page.waitForTimeout) before continuing.',
        );
        return;
      }
      // The site usually submits a form after the signature: let it settle again.
      const page = this.livePage(s);
      if (page) await this.settle(s, page, 100);
      if (s.pending.size) await settleAll(s.pending, 20_000);
    }
  }

  private async captureSnapshot(page: Page, boxes = false): Promise<unknown> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await page.ariaSnapshotJSON({ mode: 'ai', boxes, timeout: 10_000 });
      } catch (err) {
        lastError = err;
        if (page.isClosed()) break;
        await sleep(300);
        await page.waitForLoadState('domcontentloaded', { timeout: 3_000 }).catch(noop);
      }
    }
    throw lastError;
  }

  /** Low-res JPEG for the UI (not for the model), throttled. */
  private async captureMedia(s: Session, page: Page, key: string): Promise<string | undefined> {
    const save = this.opts.saveMedia;
    if (!save) return undefined;
    const last = s.lastMedia;
    const now = Date.now();
    if (last && last.key === key) return last.id;
    if (last && now - last.at < this.mediaInterval) return undefined;
    try {
      const jpeg = await this.takeScreenshot(page, { quality: 45 }, 5_000);
      const id = await save(s.id, jpeg);
      s.lastMedia = { at: now, id, key };
      return id;
    } catch (err) {
      this.log.debug('ui screenshot failed', { procedureId: s.id, error: errorMessage(err) });
      return undefined;
    }
  }

  /**
   * A JPEG of the page with its secrets masked. While Chromium has no frame of the page yet
   * (NO_FRAME), it tries again until `timeout`.
   */
  private async takeScreenshot(
    page: Page | Locator,
    opts: { quality: number; fullPage?: boolean; mask?: Locator[] },
    timeout: number,
  ): Promise<Buffer> {
    const deadline = Date.now() + timeout;
    for (;;) {
      try {
        return await page.screenshot({
          type: 'jpeg',
          quality: opts.quality,
          scale: 'css',
          // Only a page has more than what shows.
          ...('goto' in page ? { fullPage: !!opts.fullPage } : {}),
          mask: opts.mask ?? ('goto' in page ? this.secretMasks(page) : []),
          maskColor: '#888888',
          // Never 0: a Playwright timeout of 0 means "wait forever".
          timeout: Math.max(1, deadline - Date.now()),
        });
      } catch (err) {
        if (!NO_FRAME.test(errorMessage(err)) || deadline - Date.now() <= NO_FRAME_RETRY_MS)
          throw err;
        await sleep(NO_FRAME_RETRY_MS);
      }
    }
  }

  // =============================================================================================
  // Page events: dialogs, downloads, inline PDFs, certificate errors
  // =============================================================================================

  private async onDialog(s: Session, dialog: Dialog): Promise<void> {
    const type = dialog.type();
    const message = dialog.message().replace(/\s+/g, ' ').trim().slice(0, 300);
    try {
      if (type === 'prompt') {
        await dialog.dismiss();
        s.dialogs.push(`prompt "${message}" → dismissed`);
      } else if (type === 'beforeunload') {
        await dialog.accept();
        s.dialogs.push('"Leave this page?" → accepted');
      } else {
        await dialog.accept();
        s.dialogs.push(`${type} "${message}" → accepted`);
      }
    } catch (err) {
      this.log.debug('dialog handling failed', { error: errorMessage(err) });
    }
  }

  /** Uncaught exceptions and unhandled rejections of the page's scripts (any frame). */
  private onPageError(s: Session, page: Page, error: Error): void {
    const text = describePageError(error);
    if (s.pageErrors.length < MAX_PAGE_ERRORS && !s.pageErrors.includes(text)) {
      s.pageErrors.push(text);
    }
    if (s.loggedPageErrors.size < 100 && !s.loggedPageErrors.has(text)) {
      s.loggedPageErrors.add(text);
      let host = '';
      try {
        host = hostOf(page.url());
      } catch {
        host = '';
      }
      this.log.warn('page script error', {
        procedureId: s.id,
        host,
        error: maskSecrets(text, s.secretVariants),
      });
    }
  }

  private onDownload(s: Session, download: Download): void {
    this.track(
      s,
      (async () => {
        const name = safeFileName(download.suggestedFilename(), 'descarga');
        await fs.mkdir(this.opts.downloadsDir, { recursive: true });
        const staged = path.join(this.opts.downloadsDir, `${randomUUID()}-${name}`);
        try {
          await download.saveAs(staged);
        } catch {
          const failure = await download.failure().catch(() => null);
          s.notes.push(`The download of "${name}" failed${failure ? ` (${failure})` : ''}.`);
          await fs.rm(staged, { force: true }).catch(noop);
          return;
        } finally {
          await download.delete().catch(noop);
        }
        await this.deliver(s, staged, name);
      })(),
    );
  }

  private onResponse(s: Session, page: Page, response: Response): void {
    let headers: Record<string, string>;
    try {
      headers = response.headers();
    } catch {
      return;
    }
    const contentType = headers['content-type'] ?? '';
    if (/application\/(?:x-)?pdf/i.test(contentType)) {
      if (!this.opts.profileDir) this.captureInlinePdf(s, page, response, headers);
    } else if (headers['x-sa-certificate-requested'] === 'none') {
      // The site asked for a client certificate and the sidecar presented none (Chromium never
      // sees the request: it would open its own certificate picker).
      try {
        if (response.request().isNavigationRequest() && response.frame() === page.mainFrame())
          this.certificateRequested(s, hostOf(response.url()));
      } catch {
        // The frame is gone.
      }
    } else if (headers['x-sa-certificate-error'] && response.status() === 502) {
      // The sidecar's page when a certificate login failed upstream (packages/sidecar).
      const code = headers['x-sa-certificate-error'];
      this.track(
        s,
        (async () => {
          if (!response.request().isNavigationRequest()) return;
          const text = await response.text().catch(() => '');
          const detail = /SpainAssist certificate error \([^)]*\): ([^<]*)/.exec(text)?.[1];
          s.notes.push(certificateFailedNote(hostOf(response.url()), code, decodeEntities(detail)));
        })(),
      );
    }
  }

  /**
   * PDFs that Chromium shows in its viewer fire no download event. The main-frame response body
   * is the viewer's HTML wrapper; the real bytes arrive in a sub-request (type "other") that
   * reuses the original response (even for POST results). Keep whichever body is a real PDF.
   */
  private captureInlinePdf(
    s: Session,
    page: Page,
    response: Response,
    headers: Record<string, string>,
  ): void {
    const disposition = headers['content-disposition'];
    if (disposition && /^\s*attachment/i.test(disposition)) return; // a download event follows
    const type = response.request().resourceType();
    if (type !== 'document' && type !== 'other') return;
    // If this body is the viewer's wrapper, the viewer's sub-request can start after the page
    // looks settled (slow machines): stay pending until it arrives, so this observation reports
    // the PDF. Listen now: it can arrive before this body is read.
    const viewer =
      type === 'document' ? page.waitForResponse(isViewerPdf, { timeout: 10_000 }) : undefined;
    viewer?.catch(noop);
    this.track(
      s,
      (async () => {
        const body = await response.body().catch(() => null);
        if (body?.subarray(0, 5).toString('latin1') !== '%PDF-') {
          await viewer?.catch(noop);
          return;
        }
        const hash = sha256(body);
        if (s.pdfHashes.has(hash)) {
          // The same PDF again: no second download, but the page still shows a PDF, not nothing.
          const earlier = s.pdfHashes.get(hash);
          if (earlier) {
            s.pdfPages.set(page, earlier);
            s.notes.push(`The PDF shown in the browser was already downloaded ("${earlier}").`);
          }
          return;
        }
        if (s.pdfHashes.size > 200) s.pdfHashes.clear();
        s.pdfHashes.set(hash, undefined);
        let name =
          fileNameFromContentDisposition(disposition) ??
          fileNameFromUrl(pdfSourceUrl(response, page), 'documento.pdf');
        name = safeFileName(name, 'documento.pdf');
        if (!/\.pdf$/i.test(name)) name = safeFileName(`${name}.pdf`);
        await fs.mkdir(this.opts.downloadsDir, { recursive: true });
        const staged = path.join(this.opts.downloadsDir, `${randomUUID()}-${name}`);
        await fs.writeFile(staged, body);
        const doc = await this.deliver(s, staged, name, 'application/pdf');
        if (doc) {
          s.pdfHashes.set(hash, doc.name);
          s.pdfPages.set(page, doc.name);
          s.notes.push(`The PDF shown in the browser was downloaded ("${doc.name}").`);
        }
      })(),
    );
  }

  private onRequestFailed(s: Session, request: Request): void {
    const text = request.failure()?.errorText ?? '';
    if (!CLIENT_CERT_NET_ERROR.test(text)) return;
    let navigation = false;
    try {
      navigation = request.isNavigationRequest();
    } catch {
      return;
    }
    if (navigation) this.certificateRequested(s, hostOf(request.url()));
  }

  private certificateRequested(s: Session, host: string): void {
    try {
      this.opts.onCertificateRequested?.(s.id, host);
    } catch (err) {
      this.log.warn('onCertificateRequested failed', { error: errorMessage(err) });
    }
    s.notes.push(certificateRequestedNote(host));
    if (!s.certificateRequested.includes(host)) s.certificateRequested.push(host);
  }

  /** Hands a staged file to the app, records it for the next observation, deletes what's left. */
  private async deliver(
    s: Session,
    stagedPath: string,
    name: string,
    mimeType?: string,
  ): Promise<{ downloadId: string; name: string; mimeType: string } | undefined> {
    try {
      let type = mimeType;
      if (!type) {
        const handle = await fs.open(stagedPath, 'r');
        const head = Buffer.alloc(8);
        await handle.read(head, 0, 8, 0).finally(() => handle.close());
        type = guessMimeType(name, head);
      }
      const doc = await this.opts.onDownload(s.id, {
        path: stagedPath,
        suggestedName: name,
        mimeType: type,
      });
      const entry = {
        downloadId: String(doc.downloadId),
        name: String(doc.name),
        mimeType: String(doc.mimeType),
      };
      s.downloads.push(entry);
      return entry;
    } catch (err) {
      this.log.error('could not keep a downloaded file', {
        procedureId: s.id,
        error: errorMessage(err),
      });
      s.notes.push(`"${name}" was downloaded but could not be kept.`);
      return undefined;
    } finally {
      await fs.rm(stagedPath, { force: true }).catch(noop);
    }
  }

  private track(s: Session, work: Promise<unknown>): void {
    const guarded = work.catch((err) => {
      this.log.debug('background task failed', { error: errorMessage(err) });
    });
    s.pending.add(guarded);
    void guarded.finally(() => s.pending.delete(guarded));
  }

  // =============================================================================================
  // AutoFirma replacement
  // =============================================================================================

  private async installAfirma(s: Session, context: BrowserContext): Promise<void> {
    const afirma = this.opts.afirma;
    if (!afirma) return;
    await context.exposeBinding(AFIRMA_BINDING, (source: { frame: Frame }, call: unknown) =>
      this.onAfirmaCall(s, source.frame, call),
    );
    if (afirma.shimSource) await context.addInitScript({ content: afirma.shimSource });
  }

  private onAfirmaCall(s: Session, frame: Frame, raw: unknown): Promise<AfirmaReply> {
    const afirma = this.opts.afirma;
    const notice = parseAfirmaArgs(raw);
    if (notice?.method === AFIRMA_NOTICE) {
      this.onAfirmaNotice(s, effectiveFrameUrl(frame), notice.args);
      return Promise.resolve({ ok: true, callbackArgs: [] });
    }
    const work = (async (): Promise<AfirmaReply> => {
      // origin/url come from the calling frame as seen by the browser, never from the page.
      const url = effectiveFrameUrl(frame);
      const origin = originOf(url);
      const parsed = parseAfirmaArgs(raw);
      if (!afirma || !parsed) {
        return {
          ok: false,
          errorType: 'java.lang.IllegalArgumentException',
          errorMessage: 'Invalid AutoFirma call',
        };
      }
      const call: AfirmaCall = { method: parsed.method, args: parsed.args, origin, url };
      let reported = false;
      const report: AfirmaHandlerContext['report'] = (event) => {
        reported = true;
        s.signatures.push({
          status: event.status,
          format: String(event.format ?? ''),
          origin: String(event.origin ?? origin),
          ...(event.message !== undefined ? { message: String(event.message).slice(0, 500) } : {}),
        });
      };
      const host = hostOf(url);
      try {
        const ctx: AfirmaHandlerContext = { ...afirma.context(s.id), procedureId: s.id, report };
        const reply = await afirma.handler(call, ctx);
        if (reply.ok) {
          this.log.info('AutoFirma call', { procedureId: s.id, method: call.method, host });
        } else {
          const code = (reply as { errorCode?: unknown }).errorCode;
          this.log.info('AutoFirma call failed', {
            procedureId: s.id,
            method: call.method,
            host,
            errorType: reply.errorType,
            ...(typeof code === 'string' ? { code } : {}),
            error: maskSecrets(reply.errorMessage.slice(0, 300), s.secretVariants),
          });
          // Signatures report themselves; anything else the page asked AutoFirma for gets a note.
          if (!reported) {
            s.notes.push(
              `The page's AutoFirma call ${call.method} failed: ${reply.errorMessage.slice(0, 200) || reply.errorType}.`,
            );
          }
        }
        return reply;
      } catch (err) {
        this.log.error('AutoFirma handler failed', {
          procedureId: s.id,
          method: call.method,
          error: errorMessage(err),
        });
        report({ status: 'failed', format: '', origin, message: 'Internal error while signing' });
        return { ok: false, errorType: 'java.lang.Exception', errorMessage: 'Internal error' };
      }
    })();
    s.afirmaInFlight.add(work);
    void work.finally(() => s.afirmaInFlight.delete(work)).catch(noop);
    return work;
  }

  // =============================================================================================
  // FNMT Configurador replacement (certificate requests)
  // =============================================================================================

  private async installFnmt(s: Session, context: BrowserContext): Promise<void> {
    const fnmt = this.opts.fnmt;
    if (!fnmt) return;
    await context.exposeBinding(FNMT_BINDING, (source: { frame: Frame }, call: unknown) =>
      this.onFnmtCall(s, source.frame, call),
    );
    await context.addInitScript({ content: fnmt.shimSource });
  }

  private onFnmtCall(s: Session, frame: Frame, raw: unknown): Promise<FnmtReply> {
    const fnmt = this.opts.fnmt;
    // origin/url come from the calling frame as seen by the browser, never from the page.
    const url = effectiveFrameUrl(frame);
    const origin = originOf(url);
    const host = hostOf(url);
    const parsed = parseAfirmaArgs(raw);
    if (parsed?.method === FNMT_NOTICE) {
      this.onFnmtNotice(s, url, parsed.args);
      return Promise.resolve({ ok: true });
    }
    if (!fnmt || !parsed || (parsed.method !== 'requestCert' && parsed.method !== 'installCert')) {
      return Promise.resolve({
        ok: false,
        errorType: 'java.lang.IllegalArgumentException',
        errorMessage: 'Llamada no válida',
      });
    }
    const call: FnmtCall = { method: parsed.method, args: parsed.args, origin, url };
    const work = (async (): Promise<FnmtReply> => {
      try {
        const reply = await fnmt.handler(call, s.id);
        if (reply.ok) {
          this.log.info('FNMT call', { procedureId: s.id, method: call.method, host });
          s.notes.push(
            call.method === 'requestCert'
              ? `The app generated the certificate request's key (kept in the user's vault) and gave the request to ${host || 'the page'}, which now sends it to FNMT. Continue with the page; FNMT emails the request code that the download needs.`
              : `The certificate from ${host || 'the page'} is now in the user's vault as a digital certificate, with their saved credentials. The app can use it for certificate logins and signatures.`,
          );
        } else {
          this.log.info('FNMT call failed', {
            procedureId: s.id,
            method: call.method,
            host,
            errorType: reply.errorType,
            error: maskSecrets(reply.errorMessage.slice(0, 300), s.secretVariants),
          });
          s.notes.push(
            reply.errorType === FNMT_ERROR.cancelled
              ? `The user did not approve the certificate ${call.method === 'requestCert' ? 'request' : 'download'}. Ask whether they want to try again.`
              : `The page's certificate ${call.method === 'requestCert' ? 'request' : 'download'} failed in the app: ${reply.errorMessage.slice(0, 200) || reply.errorType}.`,
          );
        }
        return reply;
      } catch (err) {
        this.log.error('FNMT handler failed', {
          procedureId: s.id,
          method: call.method,
          error: errorMessage(err),
        });
        s.notes.push(`The page's certificate ${call.method} failed in the app (internal error).`);
        return { ok: false, errorType: FNMT_ERROR.generic, errorMessage: 'Error interno' };
      }
    })();
    s.afirmaInFlight.add(work);
    void work.finally(() => s.afirmaInFlight.delete(work)).catch(noop);
    return work;
  }

  /** The FNMT shim's diagnostics (`FNMT_NOTICE`): never generates, never waits. */
  private onFnmtNotice(s: Session, url: string, args: unknown[]): void {
    const kind = args[0];
    const detail = typeof args[1] === 'string' ? args[1].slice(0, 64) : '';
    const origin = originOf(url);
    const host = hostOf(url);
    if (kind === 'loaded') {
      this.log.info('FNMT certificate request page', { procedureId: s.id, host, version: detail });
      if (s.fnmtOrigins.has(origin) || s.fnmtOrigins.size >= 50) return;
      s.fnmtOrigins.add(origin);
      s.notes.push(fnmtPageNote(host));
    } else if (kind === 'ignored' && /^[A-Za-z_$][\w$]*$/.test(detail)) {
      this.log.warn('FNMT method not implemented', { procedureId: s.id, host, method: detail });
      s.notes.push(
        `The page called FnmtCertRequest.${detail}, which the app's replacement for FNMT's Configurador does not implement; the call was ignored. If the page then gets stuck, tell the user this step is not supported yet.`,
      );
    }
  }

  /** The shim's diagnostics (`AFIRMA_NOTICE`): never signs, never waits. */
  private onAfirmaNotice(s: Session, url: string, args: unknown[]): void {
    const kind = args[0];
    const detail = typeof args[1] === 'string' ? args[1].slice(0, 64) : '';
    const origin = originOf(url);
    const host = hostOf(url);
    if (kind === 'loaded') {
      this.log.info('AutoFirma page', { procedureId: s.id, host, version: detail });
      if (s.afirmaOrigins.has(origin) || s.afirmaOrigins.size >= 50) return;
      s.afirmaOrigins.add(origin);
      s.notes.push(afirmaPageNote(host));
    } else if (kind === 'ignored' && /^[A-Za-z_$][\w$]*$/.test(detail)) {
      this.log.warn('AutoFirma method not implemented', {
        procedureId: s.id,
        host,
        method: detail,
      });
      s.notes.push(
        `The page called AutoScript.${detail}, which the app's AutoFirma replacement does not implement; the call was ignored. If the page then gets stuck, tell the user this site's AutoFirma flow is not supported yet.`,
      );
    }
  }

  // =============================================================================================
  // Screencast
  // =============================================================================================

  private followScreencast(s: Session): void {
    const sc = s.screencast;
    if (!sc || sc.stopped) return;
    sc.chain = sc.chain.then(async () => {
      if (sc.stopped) return;
      const page = s.active && !s.active.isClosed() ? s.active : undefined;
      if (page === sc.page) return;
      const previous = sc.disposable;
      sc.disposable = undefined;
      sc.page = page;
      await previous?.dispose().catch(noop);
      if (!page || sc.stopped) return;
      try {
        sc.disposable = await page.screencast.start({
          onFrame: (frame) => sc.onFrame(frame),
          size: sc.size,
          quality: sc.quality,
        });
      } catch (err) {
        this.log.debug('screencast start failed', { error: errorMessage(err) });
      }
    });
  }

  private async stopScreencast(s: Session, sc: Screencast): Promise<void> {
    sc.stopped = true;
    if (s.screencast === sc) s.screencast = undefined;
    await sc.chain.catch(noop);
    const d = sc.disposable;
    sc.disposable = undefined;
    await d?.dispose().catch(noop);
  }
}

/** Codemode queries that change the page (capture mode records them as steps). */
const MUTATING_QUERIES: ReadonlySet<BrowserQueryOp> = new Set([
  'hover',
  'focus',
  'blur',
  'selectText',
  'dispatchEvent',
  'dragTo',
  'dblclick',
  'press',
  'evaluate',
]);
const MAX_QUERY_JSON = 200_000;

/** Values a query returns must be JSON and not huge. */
function capJson(value: unknown): unknown {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new BrowserError(
      'bad_input',
      'The page returned something that is not JSON (an element? return its text or attributes).',
    );
  }
  if (text === undefined) return null;
  if (text.length > MAX_QUERY_JSON)
    throw new BrowserError(
      'bad_input',
      `The result is too large (${text.length} characters): return less.`,
    );
  return JSON.parse(text) as unknown;
}

/** Masks secrets in every string of a JSON value. */
function maskDeep(value: unknown, secrets: string[]): unknown {
  if (!secrets.length) return value;
  if (typeof value === 'string') return maskSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, secrets));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, secrets)]));
  return value;
}

// ===============================================================================================
// Helpers
// ===============================================================================================

function newSession(id: string): Session {
  return {
    id,
    everHadContext: false,
    pages: [],
    proxyUser: randomUUID(),
    secrets: new Set(),
    secretVariants: [],
    lastRefs: new Map(),
    downloads: [],
    signatures: [],
    dialogs: [],
    pageErrors: [],
    loggedPageErrors: new Set(),
    afirmaOrigins: new Set(),
    fnmtOrigins: new Set(),
    notes: [],
    certificateRequested: [],
    pending: new Set(),
    afirmaInFlight: new Set(),
    pdfHashes: new Map(),
    pdfPages: new WeakMap(),
    crashedPages: new WeakSet(),
    secretPages: new WeakSet(),
    queue: Promise.resolve(),
    closed: false,
    visible: false,
    windowQueue: Promise.resolve(),
  };
}

/** The viewer's stream request has a chrome-extension:// URL; its frame keeps the real one. */
function pdfSourceUrl(response: Response, page: Page): string {
  const url = response.url();
  if (isHttpUrl(url)) return url;
  try {
    const frameUrl = response.frame().url();
    if (isHttpUrl(frameUrl)) return frameUrl;
  } catch {
    // no frame (service worker)
  }
  return page.url();
}

/** The viewer's stream request: it carries the PDF's bytes (see captureInlinePdf). */
function isViewerPdf(response: Response): boolean {
  return (
    response.request().resourceType() === 'other' &&
    /application\/(?:x-)?pdf/i.test(response.headers()['content-type'] ?? '')
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function publicError(s: Session, err: unknown): BrowserError {
  if (err instanceof BrowserError) {
    return new BrowserError(err.code, maskSecrets(err.message, s.secretVariants));
  }
  const raw = errorMessage(err);
  if (
    /Target (?:page, context or browser )?(?:has been )?closed|Browser has been closed|browser has disconnected/i.test(
      raw,
    )
  ) {
    return new BrowserError('closed', BROWSER_CLOSED);
  }
  return new BrowserError('internal', maskSecrets(cleanPlaywrightMessage(raw), s.secretVariants));
}

function validateUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new BrowserError(
      'bad_input',
      `"${url}" is not a valid URL. Use a full address like https://sede.example.gob.es/.`,
    );
  }
  if (
    parsed.protocol !== 'https:' &&
    parsed.protocol !== 'http:' &&
    parsed.href !== 'about:blank'
  ) {
    throw new BrowserError(
      'bad_input',
      `Only http(s) addresses can be opened (got ${parsed.protocol}).`,
    );
  }
  return parsed.href;
}

function netErrorHint(code: string): string {
  if (/NAME_NOT_RESOLVED|NAME_RESOLUTION/.test(code)) return 'the address does not exist; check it';
  if (/CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_CLOSED|EMPTY_RESPONSE/.test(code))
    return 'the site did not answer; it may be down';
  if (/TIMED_OUT/.test(code)) return 'the site took too long to answer';
  if (/INTERNET_DISCONNECTED|NETWORK_CHANGED/.test(code)) return 'no internet connection';
  if (/CERT_/.test(code)) return 'the site has an invalid security certificate; do not continue';
  return 'network error';
}

/** How a failed `page.goto` ended, for the log: no URL, which its message carries. */
function navigationOutcome(msg: string): string {
  if (/Timeout \d+ms exceeded/i.test(msg)) return 'timeout';
  if (/Download is starting/i.test(msg)) return 'download';
  if (/frame was detached/i.test(msg)) return 'frame detached';
  if (/navigation .*interrupted/i.test(msg)) return 'interrupted by another navigation';
  return /net::(ERR_[A-Z_]+)/.exec(msg)?.[1] ?? 'error';
}

/** How long a click waits for something on top of its element to go away. */
const COVER_WAIT_MS = 2_500;

/**
 * What covers `loc` when Playwright says another element intercepts its clicks: the open dialog
 * by its name, else the covering element's text. Its markup in Playwright's log is often a bare
 * `<div>…</div>`, and a model that doesn't see the dialog (it may sit at the end of a long
 * snapshot) keeps clicking the button behind it.
 */
async function coverOf(loc: Locator, err: unknown): Promise<string | undefined> {
  if (!/intercepts pointer events/i.test(err instanceof Error ? err.message : String(err))) {
    return undefined;
  }
  // No functions inside: the app's bundle wraps named ones in a helper the page doesn't have.
  const found = await loc
    .evaluate((el) => {
      const box = el.getBoundingClientRect();
      const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      if (!top || top === el || el.contains(top)) return undefined;
      // The whole overlay: the highest ancestor of what is on top that doesn't hold the element.
      let cover = top;
      while (
        cover.parentElement &&
        cover.parentElement !== document.body &&
        !cover.parentElement.contains(el)
      ) {
        cover = cover.parentElement;
      }
      const modal = 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]';
      const dialog = top.closest(modal) ?? cover.querySelector(modal);
      const labelled = dialog?.getAttribute('aria-labelledby')?.split(' ')[0];
      const heading = 'h1, h2, h3, h4, legend';
      return {
        dialog: !!dialog,
        names: dialog
          ? [
              dialog.getAttribute('aria-label'),
              labelled ? document.getElementById(labelled)?.textContent : undefined,
              dialog.querySelector(heading)?.textContent,
              // biome-ignore lint/performance/useDomNodeTextContent: the text on screen, not hidden nodes
              (dialog as HTMLElement).innerText,
            ]
          : [],
        heading: cover.querySelector(heading)?.textContent,
        // biome-ignore lint/performance/useDomNodeTextContent: the text on screen, not hidden nodes
        text: (cover as HTMLElement).innerText,
      };
    })
    .catch(() => undefined);
  if (!found) return undefined;
  const clip = (t: string | null | undefined) => (t ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (found.dialog) {
    const name = found.names.map(clip).find(Boolean);
    return name ? `the dialog "${name}"` : 'a dialog';
  }
  const heading = clip(found.heading);
  if (heading) return `a popup titled "${heading}"`;
  const text = clip(found.text);
  return text ? `an element that reads "${text}"` : undefined;
}

interface FieldState {
  /** Native state that blocks typing: "read-only" or "disabled". */
  locked?: string;
  /** ARIA-only state the page may enforce with scripts. */
  marked?: string;
  password: boolean;
  /** Shows suggestions while focused (blurring would hide them). */
  suggests: boolean;
}

async function fieldState(loc: Locator): Promise<FieldState> {
  return loc
    .evaluate((el): FieldState => {
      const text = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
      const aria = (n: string) => el.getAttribute(n) === 'true';
      return {
        locked: el.matches(':disabled')
          ? 'disabled'
          : text && el.readOnly
            ? 'read-only'
            : undefined,
        marked: aria('aria-readonly')
          ? 'read-only'
          : aria('aria-disabled')
            ? 'disabled'
            : undefined,
        password: el instanceof HTMLInputElement && el.type === 'password',
        suggests:
          el.getAttribute('role') === 'combobox' ||
          el.hasAttribute('aria-autocomplete') ||
          el.hasAttribute('list'),
      };
    })
    .catch(() => ({ password: false, suggests: false }));
}

/**
 * The field's value once the page had a moment to react. With `blur`, also after the field
 * loses focus (date pickers and masks often clear or reformat it then); focus is given back so
 * a later key press still goes to the field.
 */
async function settledValue(loc: Locator, blur: boolean): Promise<string | undefined> {
  const page = loc.page();
  await page.waitForTimeout(100);
  if (blur) {
    await loc.evaluate((el) => (el as HTMLElement).blur()).catch(noop);
    await page.waitForTimeout(100);
  }
  const value = await loc.inputValue({ timeout: 1_000 }).catch(() => undefined);
  if (blur) await loc.focus({ timeout: 1_000 }).catch(noop);
  return value;
}

/** A note when the page did not keep the typed text. Secret values are never echoed. */
function keptValueNote(
  ref: string,
  typed: string,
  value: string | undefined,
  opts: { secret: boolean; marked?: string },
): string | undefined {
  if (value === undefined) return;
  const loose = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  if (opts.secret ? value !== '' : loose(value) === loose(typed)) return;
  const marked = opts.marked ? ` It is marked ${opts.marked}.` : '';
  const now = opts.secret ? 'is empty' : `now contains "${value}" (typed "${typed}")`;
  return `${ref} ${now}: the page rejected or reformatted the value.${marked} It may be read-only or need its picker/calendar.`;
}

/** Normalizes for loose option matching: lowercase, no accents, collapsed spaces. */
function looseText(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function matchOption(
  options: { value: string; label: string }[],
  wanted: string,
): { value: string; label: string } | undefined {
  const exact = options.find((o) => o.value === wanted) ?? options.find((o) => o.label === wanted);
  if (exact) return exact;
  const w = looseText(wanted);
  const loose =
    options.find((o) => looseText(o.label) === w) ?? options.find((o) => looseText(o.value) === w);
  if (loose) return loose;
  const partial = options.filter((o) => looseText(o.label).includes(w));
  return partial.length === 1 ? partial[0] : undefined;
}

const MAX_PAGE_ERRORS = 5;

/** `TypeError: x is not a function (/js/login.js:12)`: no query strings, short. */
function describePageError(error: Error): string {
  const name = error?.name && error.name !== 'Error' ? `${error.name}: ` : '';
  const message = String(error?.message ?? error)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  let where = '';
  // The page writes its stack: matching it whole takes time that grows with its square.
  const stack = String(error?.stack ?? '').slice(0, 4096);
  const frame = /\(?((?:https?|file):\/\/[^\s)]+?):(\d+):\d+\)?/.exec(stack);
  if (frame?.[1]) {
    try {
      where = ` (${new URL(frame[1]).pathname}:${frame[2]})`;
    } catch {
      where = '';
    }
  }
  return `${name}${message || 'Unknown error'}${where}`;
}

function parseAfirmaArgs(raw: unknown): { method: string; args: unknown[] } | null {
  if (!raw || typeof raw !== 'object') return null;
  const { method, args } = raw as { method?: unknown; args?: unknown };
  if (typeof method !== 'string' || !/^[A-Za-z][\w.]{0,63}$/.test(method)) return null;
  if (args !== undefined && !Array.isArray(args)) return null;
  return { method, args: Array.isArray(args) ? args.slice(0, 32) : [] };
}

function isCookie(c: unknown): boolean {
  if (!c || typeof c !== 'object') return false;
  const k = c as Record<string, unknown>;
  return (
    typeof k.name === 'string' &&
    typeof k.value === 'string' &&
    typeof k.domain === 'string' &&
    typeof k.path === 'string' &&
    typeof k.expires === 'number' &&
    typeof k.httpOnly === 'boolean' &&
    typeof k.secure === 'boolean' &&
    (k.sameSite === 'Strict' || k.sameSite === 'Lax' || k.sameSite === 'None')
  );
}

function parseStorageState(state: string): StorageState {
  let raw: unknown;
  try {
    raw = JSON.parse(state);
  } catch {
    throw new BrowserError('bad_input', 'The saved browser state is not valid JSON.');
  }
  if (!raw || typeof raw !== 'object') {
    throw new BrowserError('bad_input', 'The saved browser state is not an object.');
  }
  const { cookies, origins } = raw as { cookies?: unknown; origins?: unknown };
  const validOrigins = (Array.isArray(origins) ? origins : []).filter(
    (o): o is StorageState['origins'][number] =>
      !!o &&
      typeof o === 'object' &&
      typeof (o as { origin?: unknown }).origin === 'string' &&
      Array.isArray((o as { localStorage?: unknown }).localStorage),
  );
  return {
    cookies: (Array.isArray(cookies) ? cookies : []).filter(isCookie) as StorageState['cookies'],
    origins: validOrigins,
  };
}

/**
 * Answers the TLS sidecar's proxy authentication (its per-launch password) for every context,
 * from one browser-level DevTools session. Chromium only reports auth challenges for requests it
 * intercepts, so http(s) requests are paused and each one continues at once; chrome-extension://
 * requests (Chromium's PDF viewer) are left alone and the HTTP cache stays on. Playwright's own
 * proxy credentials would intercept every request of the context instead, which breaks PDFs
 * shown inline. Sites' own auth challenges keep Chromium's default behaviour.
 */
async function answerProxyLogins(
  browser: Browser,
  credentials: { username: string; password: string },
): Promise<void> {
  const cdp = await browser.newBrowserCDPSession();
  const answered = new Set<string>();
  cdp.on('Fetch.requestPaused', (event) => {
    cdp.send('Fetch.continueRequest', { requestId: event.requestId }).catch(noop);
  });
  cdp.on('Fetch.authRequired', (event) => {
    // A second challenge for the same request means the password was refused: stop there.
    const proxy = event.authChallenge.source === 'Proxy' && !answered.has(event.requestId);
    if (proxy) answered.add(event.requestId);
    if (answered.size > 1000) answered.clear();
    cdp
      .send('Fetch.continueWithAuth', {
        requestId: event.requestId,
        authChallengeResponse: proxy
          ? { response: 'ProvideCredentials', ...credentials }
          : { response: event.authChallenge.source === 'Proxy' ? 'CancelAuth' : 'Default' },
      })
      .catch(noop);
  });
  await cdp.send('Fetch.enable', {
    handleAuthRequests: true,
    patterns: [{ urlPattern: 'http://*' }, { urlPattern: 'https://*' }],
  });
}

/**
 * Closes a context after its pages. `context.close()` alone never finishes for a context that
 * records a HAR and ever showed a PDF in Chromium's viewer (even after navigating away); closing
 * the pages first takes milliseconds. Neither wait can block the caller: a context that does not
 * close in time is left to the browser (which closes with the service).
 */
async function closeContext(context: BrowserContext): Promise<void> {
  await Promise.all(
    context
      .pages()
      .map((page) => withTimeout(page.close({ runBeforeUnload: false }), PAGE_CLOSE_MS, undefined)),
  );
  await withTimeout(context.close(), CONTEXT_CLOSE_MS, undefined);
}

async function headfulUserAgent(browser: Browser): Promise<string | undefined> {
  try {
    const cdp = await browser.newBrowserCDPSession();
    const version = (await cdp.send('Browser.getVersion')) as { userAgent?: string };
    await cdp.detach().catch(noop);
    return version.userAgent?.replace(/HeadlessChrome/g, 'Chrome');
  } catch {
    return undefined;
  }
}

function decodeEntities(text: string | undefined): string {
  return (text ?? '')
    .replace(/&#39;/g, "'")
    .replace(/&#34;|&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}
