/**
 * The sandbox's page and locator against Playwright's Page and Locator.
 *
 * The models write Playwright from memory, so every difference costs a failed run. The lists
 * below are all the differences we want, each with its reason. A difference that is not in a
 * list fails a test: either make the sandbox do what Playwright does, or add it to a list with
 * the reason. An entry that is no longer a difference fails too, so the lists stay true.
 *
 * A new playwright-core can fail these tests: it added a member or an option, and it needs the
 * same decision.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { type Kind, playwrightSurface, type Surface } from './helpers/playwright-surface';
import { type SandboxSurface, sandboxSurface } from './helpers/sandbox-surface';

/** Members of Playwright that the sandbox does not have, by reason. */
const NOT_OFFERED: Record<Kind, Record<string, string[]>> = {
  Locator: {
    'A handle to an object in the page cannot leave the page: evaluate returns JSON.': [
      'elementHandle',
      'elementHandles',
      'evaluateHandle',
    ],
    'The app shows the page with page.snapshot().': ['ariaSnapshotJSON'],
    'Every action waits for the page itself; wait for content with waitFor or page.waitForText.': [
      'waitForFunction',
    ],
    'Raw input devices: the app clicks, types and scrolls as a user does.': ['tap'],
    'For a person who debugs a test.': [
      'description',
      'hideHighlight',
      'highlight',
      'normalize',
      'toString',
    ],
  },
  Page: {
    'It reaches beyond the page of one procedure: other procedures, the network, cookies, storage, files.':
      [
        'addInitScript',
        'addScriptTag',
        'addStyleTag',
        'clock',
        'context',
        'coverage',
        'exposeBinding',
        'exposeFunction',
        'localStorage',
        'opener',
        'pdf',
        'request',
        'requests',
        'route',
        'routeFromHAR',
        'routeWebSocket',
        'screencast',
        'sessionStorage',
        'setContent',
        'setExtraHTTPHeaders',
        'unroute',
        'unrouteAll',
        'video',
        'waitForRequest',
        'waitForResponse',
        'webmcp',
        'workers',
      ],
    'A handle to an object in the page cannot leave the page: evaluate returns JSON.': [
      '$',
      '$$',
      '$$eval',
      '$eval',
      'evaluateHandle',
    ],
    'The app shows the page with page.snapshot().': ['ariaSnapshotJSON', 'content'],
    'Shortcuts that take a selector, which Playwright discourages: the locator has the method.': [
      'check',
      'click',
      'dblclick',
      'dispatchEvent',
      'dragAndDrop',
      'fill',
      'focus',
      'getAttribute',
      'hover',
      'innerHTML',
      'innerText',
      'inputValue',
      'isChecked',
      'isDisabled',
      'isEditable',
      'isEnabled',
      'isHidden',
      'isVisible',
      'selectOption',
      'setChecked',
      'setInputFiles',
      'tap',
      'textContent',
      'type',
      'uncheck',
      'waitForSelector',
    ],
    'A run is a script, not a listener: every action returns the downloads and page errors it caused, and throws page_dialog when the page opens a dialog (page.dialog answers it).':
      [
        'addListener',
        'addLocatorHandler',
        'clearConsoleMessages',
        'clearPageErrors',
        'consoleMessages',
        'off',
        'on',
        'once',
        'pageErrors',
        'prependListener',
        'removeAllListeners',
        'removeListener',
        'removeLocatorHandler',
        'waitForEvent',
      ],
    'Every action waits for the page itself; wait for content with waitForText or locator.waitFor.':
      ['waitForFunction', 'waitForLoadState', 'waitForNavigation', 'waitForURL'],
    'The app owns the window, its tabs (tabs, selectTab, closeTab) and its time limits; frames are reached with frameLocator.':
      [
        'bringToFront',
        'emulateMedia',
        'frame',
        'frames',
        'isClosed',
        'mainFrame',
        'setDefaultNavigationTimeout',
        'setDefaultTimeout',
        'setViewportSize',
        'viewportSize',
      ],
    'Raw input devices: the app clicks, types and scrolls as a user does; keys go through press.': [
      'keyboard',
      'mouse',
      'touchscreen',
    ],
    'For a person who debugs a test.': [
      'cancelPickLocator',
      'hideHighlight',
      'pause',
      'pickLocator',
      'requestGC',
    ],
  },
};

/** Members of the sandbox that Playwright does not have. */
const OURS_ONLY: Record<Kind, Record<string, string>> = {
  Locator: {},
  Page: {
    snapshot: 'How the model sees a page: compact, with refs.',
    ref: 'An element by its ref from snapshot(). Playwright’s getByRef does the same.',
    waitForText: 'Waits for content and returns the page it led to.',
    waitForTextGone: 'Waits for content to go and returns the page it led to.',
    tabs: 'One page object per procedure: its tabs stand in for context.pages().',
    selectTab: 'See tabs.',
    closeTab: 'See tabs.',
    reopenHeaded: 'Moves the procedure to a visible window when a site refuses the headless one.',
    downloads: 'The files the procedure downloaded, kept by the app.',
    fillFromVault: 'The app types a secret that the sandbox never sees.',
    fillFromUser: 'The app asks the user for a secret and types it.',
    loginClave: 'The app types the saved Cl@ve Permanente.',
    withCertificate: 'The user approves each use of their certificate or DNI.',
    useCertificate: 'Gone: it only says to use withCertificate.',
  },
};

/** Members that both have, but that do not behave as in Playwright. */
const BEHAVES_DIFFERENTLY: Record<Kind, Record<string, string>> = {
  Locator: {
    click:
      'Returns what the action led to (url, downloads, notes), as every action does; throws page_dialog when it opens a dialog.',
    dblclick: 'Returns what the action led to.',
    press: 'Returns what the action led to.',
    check: 'Returns what the action led to.',
    uncheck: 'Returns what the action led to.',
    setChecked: 'Returns what the action led to.',
    fill: 'Returns what the action led to. Types key by key where a field needs it. Our option: submit.',
    type: 'The same as fill.',
    pressSequentially: 'The same as fill.',
    clear: 'The same as fill("").',
    scrollIntoViewIfNeeded: 'Only waits until the element is there: actions scroll themselves.',
    describe: 'Returns the same locator: there is no trace to describe it in.',
    selectOption:
      'Takes a label or a value, matched loosely, and not an index. Returns what the action led to.',
    setInputFiles: 'Takes the names of saved documents, never paths.',
    isVisible: 'Looks at the first match when there are several.',
    isHidden: 'Looks at the first match when there are several.',
    waitFor: 'Waits for the first match when there are several.',
    inputValue: 'Refuses a password or secret field; a secret the app typed comes back masked.',
    getAttribute: 'Refuses the value of a password field.',
    evaluate: 'JSON in and out. Refused while a secret the app typed is on the page.',
    evaluateAll: 'JSON in and out. Refused while a secret the app typed is on the page.',
    ariaSnapshot: 'Refuses, and names page.snapshot().',
    page: 'The sandbox’s page of the procedure.',
    dispatchEvent: 'Returns what the action led to.',
    dragTo: 'Returns what the action led to.',
    drop: 'Takes files as the names of saved documents, never paths or bytes. Returns what the action led to.',
    screenshot: 'Returns an image for the model to look at (api.output.image), not bytes.',
  },
  Page: {
    goto: 'Returns what the action led to, not a Response. Our option: newTab.',
    goBack: 'Returns what the action led to, not a Response.',
    goForward: 'Returns what the action led to, not a Response.',
    reload: 'Returns what the action led to, not a Response.',
    press: 'Takes only the key (Playwright: a selector and a key) and presses it on the page.',
    url: 'Asynchronous: the page lives in the app.',
    screenshot: 'Returns an image for the model to look at (api.output.image), not bytes.',
    evaluate: 'JSON in and out. Refused while a secret the app typed is on the page.',
    waitForTimeout: 'At most 60 seconds.',
    close: 'Closes the browser of the procedure.',
    ariaSnapshot: 'Refuses, and names page.snapshot().',
  },
};

/**
 * Options of Playwright that the app does not act on, by reason. "timeout" means the option
 * wherever it is not honoured, "Page.goto.referer" one option, "Page.ariaSnapshot.*" a method.
 */
const IGNORED_OPTIONS: Record<string, string[]> = {
  'The sandbox has no AbortSignal: a run is cancelled as a whole.': ['signal'],
  'Actions, navigation and screenshots have the app’s own time limits. Reads, waitFor, hover, focus and dblclick honour it.':
    ['timeout'],
  'The app acts as a user does: it waits until the element is ready, scrolls to it and types at its own pace.':
    ['delay', 'force', 'noWaitAfter', 'scroll', 'steps', 'trial'],
  'A plain left click in the middle of the element, the only click the app makes.': [
    'button',
    'clickCount',
    'modifiers',
    'position',
    'sourcePosition',
    'targetPosition',
  ],
  'The app decides when a navigation is done.': [
    'waitUntil',
    'Page.goto.referer',
    'Page.close.reason',
    'Page.close.runBeforeUnload',
  ],
  'The app takes the picture for the model: the visible page or the full page, nothing else.': [
    'Page.screenshot.animations',
    'Page.screenshot.caret',
    'Page.screenshot.clip',
    'Page.screenshot.mask',
    'Page.screenshot.maskColor',
    'Page.screenshot.omitBackground',
    'Page.screenshot.path',
    'Page.screenshot.quality',
    'Page.screenshot.scale',
    'Page.screenshot.style',
    'Page.screenshot.type',
    'Locator.screenshot.*',
  ],
  'Page code gets JSON only, never functions of the sandbox.': ['Page.evaluate.exposeFunctions'],
  'Our press has no selector to be strict about.': ['Page.press.strict'],
  'ariaSnapshot refuses.': ['Page.ariaSnapshot.*', 'Locator.ariaSnapshot.*'],
};

const KINDS: Kind[] = ['Page', 'Locator'];
const flat = (byReason: Record<string, string[]>) => Object.values(byReason).flat().sort();

/** Whether a list entry ("timeout", "Page.goto.referer", "Page.ariaSnapshot.*") covers an option. */
function covers(entry: string, option: string): boolean {
  if (entry.endsWith('.*')) return option.startsWith(entry.slice(0, -1));
  return entry.includes('.') ? entry === option : option.endsWith(`.${entry}`);
}

describe('the sandbox’s page and locator against Playwright’s', () => {
  let playwright: Surface;
  let sandbox: SandboxSurface;

  beforeAll(async () => {
    playwright = playwrightSurface();
    sandbox = await sandboxSurface(playwright);
  });

  it.each(KINDS)('%s lacks only the members of Playwright that NOT_OFFERED lists', (kind) => {
    const lacking = Object.keys(playwright[kind]).filter((m) => !sandbox.members[kind].includes(m));
    expect(lacking.sort()).toEqual(flat(NOT_OFFERED[kind]));
  });

  it.each(KINDS)('%s adds only the members that OURS_ONLY lists', (kind) => {
    const added = sandbox.members[kind].filter((m) => !(m in playwright[kind]));
    expect(added.sort()).toEqual(Object.keys(OURS_ONLY[kind]).sort());
  });

  it.each(KINDS)('%s: BEHAVES_DIFFERENTLY names only members that both have', (kind) => {
    const unknown = Object.keys(BEHAVES_DIFFERENTLY[kind]).filter(
      (m) => !(m in playwright[kind] && sandbox.members[kind].includes(m)),
    );
    expect(unknown).toEqual([]);
  });

  it('acts on every option of Playwright that IGNORED_OPTIONS does not list', () => {
    const entries = flat(IGNORED_OPTIONS);
    const unexplained = sandbox.ignoredOptions.filter((o) => !entries.some((e) => covers(e, o)));
    expect(unexplained).toEqual([]);
  });

  it('lists no option in IGNORED_OPTIONS that the app acts on everywhere', () => {
    const stale = flat(IGNORED_OPTIONS).filter(
      (e) => !sandbox.ignoredOptions.some((o) => covers(e, o)),
    );
    expect(stale).toEqual([]);
  });
});
