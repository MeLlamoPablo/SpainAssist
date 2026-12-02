import { z } from 'zod';
import {
  ConfirmPrompt,
  CredentialPrompt,
  PhoneCallPrompt,
  type PromptResponse,
  UserActionPrompt,
} from './chat';
import type { UiEvent } from './codemode';
import { Procedure as ProcedureSchema, ProcedureUpdate } from './procedure';
import { FEEDBACK_BODY_MAX, FeedbackKind, FeedbackVote } from './services';
import { PersonalDataInput } from './vault';

/**
 * Host bridge: the contract between the pi extension (running inside the agent child process)
 * and the Electron main process.
 *
 * Two kinds of agents use it (docs/codemode.md):
 *   - the coordinator (ASSISTANT_AGENT_ID): the chat's agent. It only delegates to background
 *     agents (`agents.*`) and reads the procedures' cards;
 *   - background agents: they write modules (`run.*`) that do the work: research, the
 *     browser, the user's questions, the procedures' cards.
 * What each may call: codemodeMayCall.
 *
 * Transport: HTTP on 127.0.0.1 (random port). The agent process receives:
 *   SA_BRIDGE_URL      e.g. http://127.0.0.1:53123
 *   SA_BRIDGE_TOKEN    per-agent bearer token (also identifies the agent)
 *   SA_PROCEDURE_ID    the agent's id (ASSISTANT_AGENT_ID for the coordinator)
 *
 * Request:  POST {SA_BRIDGE_URL}/rpc/{method}
 *           Authorization: Bearer {SA_BRIDGE_TOKEN}
 *           Content-Type: application/json
 *           body = params (validated with BridgeParams[method])
 * Response: 200 { ok: true, result } | 4xx/5xx { ok: false, error: { code, message } }
 *
 * Methods that wait for the user (prompt.*) may take minutes: clients must use no timeout and
 * pass an AbortSignal (the request is cancelled when the agent run is aborted).
 * Secrets never cross this bridge in either direction.
 */

// ---------------------------------------------------------------------------------------------
// Browser observations
// ---------------------------------------------------------------------------------------------

export const BrowserTab = z.object({
  index: z.number().int(),
  url: z.string(),
  title: z.string(),
  active: z.boolean(),
  /** A dialog (alert, confirm, prompt) stops this tab until the agent answers it. */
  dialog: z.boolean().optional(),
});
export type BrowserTab = z.infer<typeof BrowserTab>;

/** A JS dialog that stops a page until the agent answers it (`browser.answerDialog`). */
export const BrowserDialog = z.object({
  type: z.enum(['alert', 'confirm', 'prompt']),
  message: z.string(),
  /** A prompt's prefilled answer. */
  defaultValue: z.string().optional(),
  /** The tab it stops. */
  tab: z.number().int(),
});
export type BrowserDialog = z.infer<typeof BrowserDialog>;

/** What the agent "sees" after every browser action. */
export const BrowserObservation = z.object({
  url: z.string(),
  title: z.string(),
  /**
   * Accessibility snapshot (YAML-like) with element refs, e.g. `- button "Entrar" [ref=e12]`.
   * Refs are valid until the next snapshot. Secrets typed by the app are masked as "••••".
   */
  snapshot: z.string(),
  /** True when the snapshot was cut to fit the size budget. */
  truncated: z.boolean().default(false),
  tabs: z.array(BrowserTab).default([]),
  /**
   * Files downloaded since the last observation. They stay in the procedure's temporary
   * downloads (not the vault) until the agent saves them with `downloads.save`.
   */
  downloads: z
    .array(z.object({ downloadId: z.string(), name: z.string(), mimeType: z.string() }))
    .default([]),
  /** Signatures performed by the app (AutoFirma replacement) since the last observation. */
  signatures: z
    .array(
      z.object({
        status: z.enum(['signed', 'rejected', 'failed']),
        format: z.string(),
        origin: z.string(),
        message: z.string().optional(),
      }),
    )
    .default([]),
  /**
   * Uncaught exceptions and unhandled promise rejections of the page's own scripts since the
   * last observation, e.g. `TypeError: x is not a function (/js/login.js:12)`.
   */
  pageErrors: z.array(z.string()).default([]),
  /** Short notes from the app, e.g. "Client certificate requested by www1.agenciatributaria.gob.es". */
  notes: z.array(z.string()).default([]),
  /** Hosts that asked for a TLS client certificate and got none, since the last observation. */
  certificateRequested: z.array(z.string()).optional(),
  /** Media id of a low-res screenshot for the UI (not sent to the model). */
  imageId: z.string().optional(),
});
export type BrowserObservation = z.infer<typeof BrowserObservation>;

const LiveCoordinate = z.number().finite().min(0).max(100_000);

/**
 * The user's input in a live view of a procedure's page (`browser.live.input`), for its active
 * tab. Coordinates are CSS pixels of the page's viewport (the frames' `width` × `height`).
 */
export const BrowserLiveInput = z.discriminatedUnion('type', [
  z.object({ type: z.literal('mouseMove'), x: LiveCoordinate, y: LiveCoordinate }),
  z.object({
    type: z.enum(['mouseDown', 'mouseUp']),
    x: LiveCoordinate,
    y: LiveCoordinate,
    button: z.enum(['left', 'right', 'middle']).optional(),
  }),
  z.object({
    type: z.literal('wheel'),
    x: LiveCoordinate,
    y: LiveCoordinate,
    deltaX: z.number().finite().min(-10_000).max(10_000),
    deltaY: z.number().finite().min(-10_000).max(10_000),
  }),
  /** A key with its effect (Enter, Backspace, Tab, arrows…), as Playwright's `keyboard.press` names it. */
  z.object({ type: z.literal('key'), key: z.string().min(1).max(40) }),
  /** Typed characters, inserted as the keyboard would (IME, paste). */
  z.object({ type: z.literal('text'), text: z.string().min(1).max(1000) }),
]);
export type BrowserLiveInput = z.infer<typeof BrowserLiveInput>;

/**
 * An element: a ref from the latest snapshot ("e12"), or, from codemode runs, `loc:` and the
 * JSON of a Playwright locator chain (see @sa/browser locator.ts).
 */
const Ref = z
  .string()
  .min(1)
  .max(4000)
  .describe('Element ref from the latest snapshot, e.g. "e12"');

/** A saved document, by its name ("Contrato de compraventa.jpeg", or without the extension). */
const DocumentName = z.string().trim().min(1).max(255);

// ---------------------------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------------------------

/** Agent id of the assistant (orchestrator). Procedure ids never take this value. */
export const ASSISTANT_AGENT_ID = 'assistant';

const ProcedureId = z.string().min(1).max(64);
const RunId = z.string().min(1).max(64);
const AgentId = z.string().min(1).max(64);
/** A codemode key as the kernel stores it: any string of up to 2000 characters, maybe with a "~" before. */
export const StateKey = z.string().min(1).max(2001);

/** A procedure's private working context: for agents, never shown to the user. */
export const WorkingContext = z.object({
  notes: z.string().max(20_000),
  data: z.record(z.string().max(100), z.unknown()),
});
export type WorkingContext = z.infer<typeof WorkingContext>;
export const WORKING_CONTEXT_MAX_BYTES = 64 * 1024;

/** The bridge header with which a codemode agent acts on a procedure (its browser, its card). */
export const PROCEDURE_HEADER = 'x-sa-procedure';

export const BridgeParams = {
  // --- prompts (block until the user answers) ------------------------------------------------
  /**
   * `certificate_site` asks the user to allow certificate logins on `site`, an https origin
   * outside the official list, after the agent checked it in `sources`. The app writes that
   * prompt's copy; `message` is shown as the agent's summary of what it checked.
   */
  'prompt.confirm': ConfirmPrompt.omit({ kind: true, biometric: true })
    .extend({
      confirmKind: z.enum(['action', 'submission', 'payment', 'certificate_site']),
      site: z.string().url().max(300).optional(),
      sources: z.array(z.string().url().max(500)).max(10).optional(),
    })
    .refine(
      (p) => p.confirmKind !== 'certificate_site' || (p.site && (p.sources?.length ?? 0) >= 3),
      {
        message: 'certificate_site needs the site and at least 3 sources.',
      },
    ),
  'prompt.userAction': UserActionPrompt.omit({ kind: true, imageId: true }).extend({
    /** Attach a screenshot of the current page (e.g. to show a QR inside the app). */
    attachScreenshot: z.boolean().default(false),
  }),
  'prompt.credential': CredentialPrompt.omit({ kind: true, replaceId: true }),
  'prompt.phoneCall': PhoneCallPrompt.omit({ kind: true }),

  // --- vault ---------------------------------------------------------------------------------
  /** Read personal data (values included), document list and credential summaries. */
  'vault.read': z.object({ keys: z.array(z.string()).max(50).optional() }),
  /** Save personal data learned during the conversation. */
  'vault.save': z.object({ items: z.array(PersonalDataInput).min(1).max(30) }),
  /**
   * The saved documents' ids and names, nothing else: the coordinator's host keeps the links of
   * its messages as ids and shows the model names (packages/agent/src/host/document-links.ts).
   */
  'vault.documents': z.object({}),
  /**
   * Read the contents of one saved document. Agents choose documents by name, never by id
   * (`findDocumentByName`: the name with or without its extension).
   */
  'vault.document': z.object({ document: DocumentName }),
  /**
   * Give a saved document a readable name ("DNI (anverso)"), for files the user attached under
   * their camera's or scanner's name. The app keeps the original file extension.
   */
  'vault.renameDocument': z.object({
    document: DocumentName,
    name: z.string().trim().min(1).max(120),
  }),

  /**
   * Sign a saved PDF with the user's certificate or DNI, with a visible signature: the user picks
   * where it goes and approves it in the app; the signed PDF replaces the document (same name).
   */
  'vault.signDocument': z.object({ document: DocumentName, credentialId: z.string() }),
  /**
   * Fill in a saved PDF: each value goes where the agent pointed on the page (fractions of the
   * displayed page, from its top left), into the form field, box or line there. A blank gives a
   * new document, or replaces the copy of that blank already named `name`; a copy filled earlier
   * is filled again from its blank, in place.
   */
  'vault.fillDocument': z.object({
    document: DocumentName,
    values: z
      .array(
        z.object({
          page: z.number().int().min(1).max(10_000),
          x: z.number().min(0).max(1),
          y: z.number().min(0).max(1),
          text: z.string().max(2000).optional(),
          check: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(300),
    name: z.string().trim().min(1).max(120).optional(),
  }),

  /** Write a new PDF in the user's documents from Markdown (with fillable blanks and columns). */
  'vault.createDocument': z.object({
    name: z.string().trim().min(1).max(120),
    markdown: z.string().min(1).max(200_000),
  }),

  // --- downloads (procedure agents) ----------------------------------------------------------
  /**
   * Move one of this procedure's temporary downloads into the vault under a readable name.
   * The app keeps the original file extension.
   */
  'downloads.save': z.object({
    downloadId: z.string().min(1).max(120),
    name: z.string().trim().min(1).max(120),
  }),
  /** This procedure's temporary downloads not saved yet, oldest first (from any run). */
  'downloads.list': z.object({}),

  // --- browser -------------------------------------------------------------------------------
  'browser.open': z.object({ url: z.string().url(), newTab: z.boolean().default(false) }),
  'browser.snapshot': z.object({}),
  'browser.click': z.object({ ref: Ref, element: z.string().max(200).optional() }),
  'browser.type': z.object({
    ref: Ref,
    text: z.string().max(5000),
    submit: z.boolean().default(false),
  }),
  /** Type a saved personal-data value without revealing it. */
  'browser.fillFromVault': z.object({
    ref: Ref,
    key: z.string().min(1).max(80),
    submit: z.boolean().default(false),
  }),
  /**
   * Log in on a Cl@ve Permanente page: types the saved DNI/NIE and password and submits. Without a
   * saved Cl@ve Permanente, or when the page `rejected` the saved password, the user first adds
   * (or corrects) it in the app's own form. The model never sees either value.
   */
  'browser.loginClave': z.object({
    usernameRef: Ref,
    passwordRef: Ref,
    rejected: z.boolean().default(false),
    /** Why the procedure needs it, shown if the user has to add it. */
    message: z.string().max(2000).optional(),
  }),
  /**
   * Ask the user for a one-off secret (a code, or a password for a site other than Cl@ve) and
   * type it straight into the page: the model never sees the value, and nothing is saved. Shown
   * as a native prompt in the procedure's chat.
   */
  'browser.fillFromUser': z.object({
    ref: Ref,
    title: z.string().min(1).max(160),
    message: z.string().max(1000).optional(),
    label: z.string().min(1).max(100),
    submit: z.boolean().default(false),
  }),
  'browser.select': z.object({ ref: Ref, values: z.array(z.string()).min(1).max(20) }),
  'browser.check': z.object({ ref: Ref, checked: z.boolean() }),
  'browser.press': z.object({ key: z.string().min(1).max(40) }),
  'browser.wait': z.object({
    text: z.string().max(200).optional(),
    textGone: z.string().max(200).optional(),
    seconds: z.number().min(0).max(60).optional(),
  }),
  /** The previous page of the tab's history, or with `forward` the next one. */
  'browser.back': z.object({ forward: z.boolean().optional() }),
  'browser.tabs': z.object({
    action: z.enum(['list', 'select', 'close']),
    index: z.number().int().min(0).optional(),
  }),
  /** The open dialog that stops the page, if any. */
  'browser.dialog': z.object({}),
  /** Accepts (with a prompt's `text`) or dismisses the open dialog. */
  'browser.answerDialog': z.object({
    accept: z.boolean(),
    text: z.string().max(2000).optional(),
  }),
  /** The page, or with `target` one element of it. */
  'browser.screenshot': z.object({
    fullPage: z.boolean().default(false),
    target: z.string().max(4000).optional(),
  }),
  /** Saved documents into a file field, or with `drop` dragged onto an element (with `data`). */
  'browser.upload': z.object({
    ref: Ref,
    documents: z.array(DocumentName).max(10),
    drop: z.boolean().optional(),
    data: z.record(z.string().max(100), z.string().max(10_000)).optional(),
  }),
  /**
   * Opens a certificate block (`page.withCertificate`): until `browser.endCertificate`, the
   * procedure's sites may use the credential (a certificate or the DNI) for AutoFirma signatures
   * and TLS client-certificate logins. Opening it asks the user nothing: the app asks when a site
   * uses the credential.
   */
  'browser.useCertificate': z.object({
    credentialId: z.string(),
    /** Origins whose TLS logins get the certificate, added to the built-in list. */
    origins: z.array(z.string().url()).max(10).optional(),
    /** The codemode run of the block: its end closes the block if the module could not. */
    runId: z.string().max(64).optional(),
  }),
  /** Closes a certificate block once its signatures and handshakes are over. */
  'browser.endCertificate': z.object({ blockId: z.string().max(64) }),
  'browser.close': z.object({}),
  'browser.reopenHeaded': z.object({}),

  // --- feedback (community learnings) ----------------------------------------------------------
  'feedback.search': z.object({
    query: z.string().min(2).max(300),
    procedure: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  }),
  /** The app scrubs personal data (regex + exact match against the vault) before sending. */
  'feedback.submit': z.object({
    procedure: z.string().min(3).max(200),
    administration: z.string().max(200).optional(),
    region: z.string().max(100).optional(),
    kind: FeedbackKind,
    title: z.string().min(5).max(200),
    body: z.string().min(10).max(FEEDBACK_BODY_MAX),
    tags: z.array(z.string().max(40)).max(10).optional(),
    urls: z.array(z.string().url()).max(5).optional(),
  }),
  /** Rates a learning from feedback.search (by its id). */
  'feedback.vote': z.object({ id: z.string().min(1).max(64), vote: FeedbackVote }),

  // --- runs (docs/codemode.md) -----------------------------------------------------------------
  /**
   * Starts a run of a module with the agent's durable state, or, with `runId`, resumes one of
   * the agent's runs that waits for the user (refused while a live process runs it). Returns the
   * run's procedures: the given ones, then the agent's, most recently touched first.
   */
  'run.begin': z.object({
    runId: RunId.optional(),
    /** The `codemode` call that starts it: a run that outlives its process answers that call. */
    toolCallId: z.string().max(200).optional(),
    title: z.string().max(120).optional(),
    procedures: z.array(ProcedureId).max(20).optional(),
    source: z.string().min(1).max(200_000),
  }),
  'run.memo': z.object({
    runId: RunId,
    key: StateKey,
    value: z.unknown().optional(),
    delete: z.boolean().optional(),
  }),
  /** Interfaces of a run: open (validated, its map addresses located), render, durable, close. */
  'run.ui': z.object({
    runId: RunId,
    action: z.enum(['open', 'render', 'durable', 'close']),
    key: StateKey,
    rev: z.number().int().nonnegative().optional(),
    tree: z.unknown().optional(),
    name: StateKey.optional(),
    value: z.unknown().optional(),
    result: z.unknown().optional(),
  }),
  /**
   * Long poll: the user's events on the run's open interfaces after `after`. Answers at once when
   * there are some, else within 25 s with none; `ended` when the run was cancelled from outside.
   */
  'run.events': z.object({ runId: RunId, after: z.number().int().nonnegative() }),
  /** The calling agent's status on the meter (api.setStatus). */
  'run.setStatus': z.object({ status: z.string().min(1).max(120) }),
  /** The run ended. */
  'run.end': z.object({
    runId: RunId,
    outcome: z.object({
      status: z.enum(['succeeded', 'failed', 'cancelled']),
      error: z.string().max(10_000).optional(),
      code: z.string().max(40).optional(),
    }),
  }),
  /** This agent's runs to resume when its process starts (they wait for the user). */
  'run.resumable': z.object({}),

  /** Every procedure's card (no private context). */
  'procs.list': z.object({ includeArchived: z.boolean().default(false) }),
  'procs.get': z.object({ id: ProcedureId }),
  /**
   * A procedure by a key of the agent's (or a full id): created the first time, the same one on
   * every later run.
   */
  'procs.getOrCreate': ProcedureUpdate.extend({
    id: z.string().min(1).max(64),
    title: ProcedureSchema.shape.title,
  }),
  /** Optimistic concurrency: `conflict` when the procedure changed since `expectedVersion`. */
  'procs.update': z.object({
    id: ProcedureId,
    expectedVersion: z.number().int().nonnegative(),
    patch: ProcedureUpdate,
  }),
  'procs.context': z.object({ id: ProcedureId }),
  'procs.setContext': z.object({ id: ProcedureId, context: WorkingContext.partial() }),

  /** The coordinator's background agents. */
  'agents.start': z.object({
    status: z.string().min(1).max(120),
    brief: z.string().min(1).max(8000),
    procedures: z.array(ProcedureId).max(20).optional(),
  }),
  'agents.message': z.object({
    agentId: AgentId,
    message: z.string().min(1).max(4000),
    urgent: z.boolean().optional(),
    status: z.string().min(1).max(120).optional(),
  }),
  'agents.stop': z.object({ agentId: AgentId }),
  'agents.list': z.object({}),

  /** Reads and light actions on a locator, or on the page with an empty target. */
  'browser.query': z.object({
    target: z.string().max(4000),
    op: z.enum([
      'textContent',
      'innerText',
      'innerHTML',
      'inputValue',
      'getAttribute',
      'isVisible',
      'isHidden',
      'isEnabled',
      'isDisabled',
      'isEditable',
      'isChecked',
      'boundingBox',
      'count',
      'allTextContents',
      'allInnerTexts',
      'waitFor',
      'hover',
      'focus',
      'blur',
      'selectText',
      'dispatchEvent',
      'dragTo',
      'dblclick',
      'press',
      'evaluate',
      'evaluateAll',
    ]),
    args: z
      .object({
        name: z.string().max(100).optional(),
        key: z.string().max(40).optional(),
        fn: z.string().max(20_000).optional(),
        other: z.string().max(4000).optional(),
        arg: z.unknown().optional(),
        state: z.string().max(20).optional(),
        timeout: z.number().int().min(0).max(60_000).optional(),
      })
      .default({}),
  }),
  'browser.reload': z.object({}),
  'browser.info': z.object({}),

  // --- agent host internals (not tools) ------------------------------------------------------
  /**
   * Current inference credential for this agent process, in pi-ai `Credential` shape
   * ({type:'api_key', key} | {type:'oauth', access, refresh, expires, ...}). Called by the agent
   * host's CredentialStore on every read, so key rotation is live. Never persisted by the host.
   */
  'agent.credential': z.object({ providerId: z.string() }),
  /**
   * Ask the app to refresh an expired/expiring OAuth credential (the app serializes refreshes
   * across agent processes and persists the result encrypted). Returns the fresh credential.
   */
  'agent.refreshCredential': z.object({ providerId: z.string() }),
  /**
   * The user's own Exa API key, for the web research of BYOK and custom endpoints. Null
   * when none is saved or the provider is not BYOK or custom. Read on every Exa call (the user
   * may add it while the agent runs) and sent only to Exa; never persisted by the host.
   */
  'agent.exaKey': z.object({}),
  /**
   * The voucher key's spend and cap, from LiteLLM's response headers on each LLM call (see
   * VoucherCreditResponse). It is the spend before that call: for one cap, the app keeps the
   * highest spend it has seen.
   */
  'agent.voucherSpend': z.object({
    spendUsd: z.number().nonnegative(),
    maxBudgetUsd: z.number().nonnegative(),
  }),
} as const;

export type BridgeMethod = keyof typeof BridgeParams;
export type BridgeParamsOf<M extends BridgeMethod> = z.input<(typeof BridgeParams)[M]>;

export interface VaultReadResult {
  /** `shown`: for a field with fixed options, the label of its value in the user's language. */
  personal: { key: string; label: string; value: string; shown?: string }[];
  documents: { name: string; mimeType: string; createdAt: string }[];
  credentials: {
    id: string;
    kind: string;
    label: string;
    policy: 'auto' | 'ask';
    usernameHint?: string;
    certificate?: { holderName?: string; issuer: string; validTo: string };
  }[];
}

export interface BridgeResults {
  'prompt.confirm': Extract<PromptResponse, { kind: 'confirm' }>;
  'prompt.userAction': Extract<PromptResponse, { kind: 'user_action' }>;
  'prompt.credential': Extract<PromptResponse, { kind: 'credential' }>;
  'prompt.phoneCall': Extract<PromptResponse, { kind: 'phone_call' }>;
  'vault.read': VaultReadResult;
  'vault.save': { saved: string[] };
  'vault.documents': { documents: { id: string; name: string; previousNames?: string[] }[] };
  'vault.document': { name: string; mimeType: string; dataBase64: string };
  'vault.renameDocument': { name: string };
  'vault.signDocument': { name: string; signed: boolean };
  'vault.fillDocument': {
    name: string;
    pages: number[];
    /** Where each value landed (`edit`: its index in `values`; `field`: the form field's name). */
    placements: { edit: number; target: 'field' | 'box' | 'line' | 'point'; field?: string }[];
    warnings: string[];
  };
  'vault.createDocument': { name: string; pages: number };
  'downloads.save': { name: string };
  'downloads.list': { downloads: BrowserObservation['downloads'] };
  'browser.open': BrowserObservation;
  'browser.snapshot': BrowserObservation;
  'browser.click': BrowserObservation;
  'browser.type': BrowserObservation;
  'browser.fillFromVault': BrowserObservation;
  'browser.loginClave': BrowserObservation;
  'browser.fillFromUser': BrowserObservation;
  'browser.select': BrowserObservation;
  'browser.check': BrowserObservation;
  'browser.press': BrowserObservation;
  'browser.wait': BrowserObservation;
  'browser.back': BrowserObservation;
  'browser.tabs': { tabs: BrowserTab[] };
  'browser.dialog': { dialog: BrowserDialog | null };
  'browser.answerDialog': BrowserObservation;
  'browser.screenshot': { mimeType: 'image/jpeg' | 'image/png'; dataBase64: string };
  'browser.upload': BrowserObservation;
  'browser.useCertificate': {
    blockId: string;
    enabled: boolean;
    origins: string[];
    message?: string;
  };
  'browser.endCertificate': { ended: boolean };
  'browser.close': { closed: boolean };
  'browser.reopenHeaded': BrowserObservation;
  'feedback.search': { results: import('./services').FeedbackEntry[] };
  'feedback.submit': { submitted: boolean; id?: string; redactions: number; reason?: string };
  'feedback.vote': { counted: boolean; reason?: string };
  'run.begin': {
    runId: string;
    procedures: string[];
    state: {
      memo: Record<string, { value?: unknown }>;
      ui: Record<
        string,
        {
          status: 'open' | 'closed' | 'withdrawn';
          result?: unknown;
          durable?: Record<string, unknown>;
          rev?: number;
        }
      >;
    };
  };
  'run.memo': Record<string, never>;
  /** `close`: a note for the agent, e.g. answers Mis datos refused to save. */
  'run.ui': { note?: string };
  'run.events': { events: { seq: number; key: string; event: UiEvent }[]; ended?: boolean };
  'run.setStatus': Record<string, never>;
  'run.end': Record<string, never>;
  'run.resumable': {
    runs: {
      runId: string;
      toolCallId?: string;
      title?: string;
      source: string;
      procedures: string[];
    }[];
  };
  'procs.list': { procedures: VersionedProcedure[] };
  'procs.get': VersionedProcedure;
  'procs.getOrCreate': VersionedProcedure & { created: boolean };
  'procs.update': VersionedProcedure;
  'procs.context': WorkingContext;
  'procs.setContext': Record<string, never>;
  'agents.start': { agentId: string };
  /** `steered`: the agent reads it now; its runs ended, with what they asked the user. */
  'agents.message': { delivered: 'started' | 'queued'; cancelledPrompts: number; steered?: true };
  'agents.stop': { stopped: boolean };
  'agents.list': {
    agents: {
      id: string;
      status: string;
      activity: string;
      now?: string;
      procedures: string[];
    }[];
  };
  'browser.query': { value: unknown; observation?: BrowserObservation };
  'browser.reload': BrowserObservation;
  'browser.info': { url: string; title: string };
  'agent.credential': { credential: Record<string, unknown> | null };
  'agent.refreshCredential': { credential: Record<string, unknown> | null };
  'agent.exaKey': { key: string | null };
  'agent.voucherSpend': Record<string, never>;
}

/** A procedure card as codemode agents read it (no runtime state, no private context). */
export type VersionedProcedure = import('./procedure').Procedure;

/** The roles of the codemode harness. */
export type CodemodeBridgeRole = 'orchestrator' | 'agent';

/**
 * What each codemode role may call. The coordinator only delegates: its agents and reading the
 * cards (its tools, packages/agent/src/tools/coordinator.ts), plus the saved documents' names for
 * its host's check of the links in its messages. Agents: everything else, runs, procedures,
 * vault, the browser and the user prompts, but no agents of their own.
 */
export function codemodeMayCall(role: CodemodeBridgeRole, method: BridgeMethod): boolean {
  // The coordinator never researches: no Exa key.
  if (method.startsWith('agent.')) return role === 'agent' || method !== 'agent.exaKey';
  if (role === 'orchestrator')
    return (
      method.startsWith('agents.') ||
      method === 'procs.list' ||
      method === 'procs.get' ||
      method === 'vault.documents'
    );
  return !method.startsWith('agents.');
}

export const BridgeErrorCode = z.enum([
  'bad_request',
  'unauthorized',
  'not_found',
  'user_rejected', // the user declined a confirmation / credential use
  'policy_denied', // e.g. credential not allowed on this domain
  'browser_error',
  'page_dialog', // a JS dialog stops the page: the agent answers it (browser.answerDialog)
  'unavailable', // e.g. feedback server unreachable
  'conflict', // codemode: a procedure changed since it was read, a page is locked, a run is live elsewhere
  'internal',
]);
export type BridgeErrorCode = z.infer<typeof BridgeErrorCode>;

export type BridgeResponse<M extends BridgeMethod> =
  | { ok: true; result: BridgeResults[M] }
  | { ok: false; error: { code: BridgeErrorCode; message: string } };

export const BRIDGE_ENV = {
  url: 'SA_BRIDGE_URL',
  token: 'SA_BRIDGE_TOKEN',
  procedureId: 'SA_PROCEDURE_ID',
  language: 'SA_LANGUAGE',
  /** JSON AgentHostConfig (non-secret): provider/model, session file, research settings... */
  config: 'SA_AGENT_CONFIG',
} as const;
