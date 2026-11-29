import type { BrowserLiveInput } from './bridge';
import type { Attachment, ChatItem, ConversationState, PromptResponse } from './chat';
import type { CodemodeAgentInfo, RunInfo, UiEvent } from './codemode';
import type { ProcedureListItem } from './procedure';
import type {
  ByokInput,
  CustomProbeInput,
  CustomProbeResult,
  CustomProviderInput,
  FeatureFlags,
  ModelOption,
  ProviderOption,
  ProviderStatus,
  Settings,
  SettingsPatch,
} from './settings';
import type {
  CredentialPolicy,
  CredentialSummary,
  DocumentMeta,
  DocumentSignature,
  PersonalDataInput,
  PersonalSaveIssue,
  VaultOverview,
} from './vault';

/**
 * Renderer <-> main API. The preload script exposes `window.sa` (see SaApi) using two channels:
 *   - ipcRenderer.invoke(SA_INVOKE_CHANNEL, method, ...args)  -> Promise<result>
 *   - ipcRenderer.on(SA_EVENT_CHANNEL, (_e, event: SaEvent))   -> push events
 * Main validates all inputs (never trust the renderer blindly).
 */

export const SA_INVOKE_CHANNEL = 'sa:invoke';
export const SA_EVENT_CHANNEL = 'sa:event';

/** What the user typed in a `dnie_signature` prompt's `unlock` stage. */
export interface DnieUnlockValues {
  can?: string;
  pin?: string;
}

/**
 * How this copy of the app was installed:
 * - `msix`: the Microsoft Store package, which the Store updates;
 * - `nsis`: the Windows installer from GitHub Releases (or another packaged Windows build);
 * - `dmg`: macOS (the dmg or the zip);
 * - `deb`: the Linux package;
 * - `unpacked`: a packaged Linux build without an installer (`package:dir`);
 * - `dev`: development and test runs.
 */
export type InstallChannel = 'msix' | 'nsis' | 'dmg' | 'deb' | 'unpacked' | 'dev';

/** Which screen the window controls sit over (`app.windowControls`). */
export type WindowControlsStyle = 'onboarding' | 'app';

export interface AppInfo {
  name: string;
  version: string;
  platform: 'darwin' | 'win32' | 'linux';
  installChannel: InstallChannel;
  isDev: boolean;
  /** True when running under the e2e test harness. */
  isE2E: boolean;
  features: FeatureFlags;
  /**
   * The main process runs the error-report SDK (packaged builds, or SA_ERROR_REPORTS_DSN in
   * development), so the renderer starts its own, which hands its events to main.
   */
  errorReports: boolean;
}

export interface SendMessageInput {
  text: string;
  attachments?: Attachment[];
}

/** `chat.rewind` (development builds only): the removed message, to edit and send again. */
export type RewoundMessage = SendMessageInput;

export interface AddDocumentInput {
  name: string;
  mimeType: string;
  /** File contents. */
  bytes: Uint8Array;
  procedureId?: string;
  source?: 'user' | 'scan';
}

export interface AddClaveInput {
  /** DNI/NIE used as Cl@ve username. */
  username: string;
  password: string;
  label?: string;
}

export interface AddCertificateInput {
  fileName: string;
  bytes: Uint8Array;
  passphrase: string;
  label?: string;
}

/** A call recording: WAV, 16-bit PCM, mono, 16 kHz (PHONE_CALL_AUDIO), at most PHONE_CALL_MAX_SECONDS. */
export interface TranscribeCallInput {
  wav: Uint8Array;
}

export type LoginResult = { ok: true; status: ProviderStatus } | { ok: false; error: string };

/**
 * `chatgptStillConnected`: signed out here, but OpenAI could not be told to end the session, so
 * the user should disconnect Spain Assist in ChatGPT's settings themselves.
 */
export interface LogoutResult {
  status: ProviderStatus;
  chatgptStillConnected?: true;
}

/** A redeemed voucher: `addedUsd` is its amount (it may have topped up the existing key). */
export type RedeemVoucherResult =
  | { ok: true; status: ProviderStatus; addedUsd: number }
  | { ok: false; error: string };

/** The address fields saved in Mis datos, to place the user's home on a map. */
export interface HomeAddress {
  street: string;
  postalCode?: string;
  municipality: string;
}

/** A map position. Mapbox results: show as pins only, never store or display the numbers. */
export interface MapPoint {
  latitude: number;
  longitude: number;
}

/** Method name -> [args tuple, result]. */
export interface SaMethods {
  /** The best match for the home address in Spain, or null when nothing matches it. */
  'places.locateHome': [[address: HomeAddress], MapPoint | null];
  /**
   * Pins of a pending form's map field, in option order (null: not found), or null when the
   * field has no map (the user's address lookups are used up): show only the list.
   */
  'places.pins': [[promptItemId: string, fieldKey: string], (MapPoint | null)[] | null];
  'app.info': [[], AppInfo];
  /** Open an https URL in the user's default browser (official sources, help links). */
  'app.openExternal': [[url: string], void];
  /**
   * Shows the window. During the onboarding it opens invisible so the renderer can warm the GPU
   * up first; the renderer calls this once it can draw without stalls.
   */
  'app.reveal': [[], void];
  /**
   * Windows and Linux: styles the window controls (— ☐ ✕) drawn over the app's own title bar,
   * white over the onboarding's gradient, the text colour over the app.
   */
  'app.windowControls': [[style: WindowControlsStyle], void];
  /**
   * Saves every stored transcript (the conversation, each procedure's activity log and agent
   * session) in a new .zip in Downloads, for analysis; returns its file name.
   */
  'app.exportTranscripts': [[], string];
  /** The app's own updates (see UpdateStatus); changes arrive as `updates.status` events. */
  'updates.status': [[], UpdateStatus];
  /** The Microsoft Store build's move from the GitHub (NSIS) install (see DataImportStatus). */
  'dataImport.status': [[], DataImportStatus];
  /** Starts the GitHub install's uninstaller (Windows Settings > Apps if it can't). */
  'dataImport.uninstall': [[], void];
  /** Copies its data into this app's own folder and restarts the app; never resolves then. */
  'dataImport.run': [[], void];
  /** Opens the app's Microsoft Store page, where the Store build updates (`installChannel` msix). */
  'updates.openStore': [[], void];

  'settings.get': [[], Settings];
  'settings.update': [[patch: SettingsPatch], Settings];

  'providers.status': [[], ProviderStatus];
  /** Starts the ChatGPT OAuth flow in the system browser; resolves when finished. */
  'providers.loginChatGPT': [[], LoginResult];
  /**
   * Development builds only: legacy Codex device-code login. Emits `providers.loginProgress` with
   * the user code and verification URL; resolves when finished. Cancel with `cancelLogin`.
   */
  'providers.loginCodexDevice': [[], LoginResult];
  'providers.cancelLogin': [[], void];
  'providers.redeemVoucher': [[code: string], RedeemVoucherResult];
  'providers.setByok': [[input: ByokInput], LoginResult];
  'providers.setCustom': [[input: CustomProviderInput], LoginResult];
  /**
   * Asks a custom endpoint, from main and with the given key, which models it serves and what
   * the model can do. Best effort, a few seconds at most; never fails.
   */
  'providers.probeCustom': [[input: CustomProbeInput], CustomProbeResult];
  'providers.listByok': [[], ProviderOption[]];
  /** Models the connected provider can use (current model first if the list lacks it). */
  'providers.listModels': [[], ModelOption[]];
  'providers.setModel': [[model: string], ProviderStatus];
  'providers.logout': [[], LogoutResult];
  /**
   * BYOK and custom endpoints: saves the user's Exa API key for web research, or deletes it
   * with null. The renderer only ever learns whether one is saved (`ProviderStatus.exaKey`).
   */
  'providers.setExaKey': [[apiKey: string | null], ProviderStatus];

  /** Procedures are created by the assistant (from the conversation), never directly. */
  'procedures.list': [[], ProcedureListItem[]];
  'procedures.get': [[id: string], ProcedureListItem | null];
  /** What the procedure's agent did (tool calls, reports, errors). */
  'procedures.log': [[id: string], ChatItem[]];
  'procedures.rename': [[id: string, title: string], ProcedureListItem];
  'procedures.archive': [[id: string, archived: boolean], ProcedureListItem];
  'procedures.delete': [[id: string], void];
  'procedures.markRead': [[id: string], void];

  /** The single, perpetual conversation with the assistant. */
  'chat.transcript': [[], ChatItem[]];
  'chat.state': [[], ConversationState];
  'chat.send': [[input: SendMessageInput], void];
  /** Stops the assistant's current reply (procedures keep working). */
  'chat.abort': [[], void];
  /** Answers a prompt, whoever asked it (the assistant or a procedure's agent). */
  'chat.respond': [[promptItemId: string, response: PromptResponse], void];
  /** The PDF a pending `pdf_signature` prompt shows (null once it is answered). */
  'chat.promptDocument': [[promptItemId: string], Uint8Array | null];
  /**
   * Development builds only (main refuses it otherwise): stops the coordinator and deletes this
   * user message and everything after it, from the chat and from the model's session. Returns
   * the message, for the composer.
   */
  'chat.rewind': [[userItemId: string], RewoundMessage];

  'vault.overview': [[], VaultOverview];
  'vault.setPersonal': [[items: PersonalDataInput[]], VaultOverview];
  /** Saves every valid item and reports the rejected ones instead of failing (document scans). */
  'vault.setPersonalPartial': [
    [items: PersonalDataInput[]],
    { overview: VaultOverview; rejected: PersonalSaveIssue[] },
  ];
  'vault.deletePersonal': [[keys: string[]], VaultOverview];
  'vault.addDocument': [[input: AddDocumentInput], DocumentMeta];
  'vault.deleteDocument': [[id: string], VaultOverview];
  /** Decrypts to a temp file and opens it with the OS default app. */
  'vault.openDocument': [[id: string], void];
  /** Saves a decrypted copy in Downloads without overwriting; returns its file name. */
  'vault.downloadDocument': [[id: string], string];
  /** Data URL for images (and PDFs' first page if supported), for previews. */
  'vault.previewDocument': [[id: string], string | null];
  /** Who signed a PDF, when and with which certificate (read from the file), in signing order. */
  'vault.documentSignatures': [[id: string], DocumentSignature[]];
  'vault.addClave': [[input: AddClaveInput], CredentialSummary];
  /** Corrects a saved Cl@ve Permanente (DNI/NIE and password), keeping its id and policy. */
  'vault.updateClave': [[id: string, input: AddClaveInput], CredentialSummary];
  /** The DNI/NIE of a saved Cl@ve Permanente, to prefill its form. Never returns the password. */
  'vault.claveUsername': [[id: string], string];
  'vault.addClaveMovil': [[], CredentialSummary];
  /** "I sign with my DNIe and my phone" (one per vault; adding it again returns it). */
  'vault.addDnie': [[], CredentialSummary];
  /** Saves (or, with null, forgets) the DNIe PIN. Write-only: no call returns the PIN. */
  'vault.setDniePin': [[id: string, pin: string | null], CredentialSummary];
  /** Validates the passphrase and extracts certificate metadata. */
  'vault.addCertificate': [[input: AddCertificateInput], CredentialSummary];
  /**
   * Saves a certificate, with its private key and chain, as a `.p12` protected by `password`
   * (`CertificateExportPassword`), where the user picks in the OS save dialog. Touch ID first,
   * when available. Returns the file name, or null when the user cancelled.
   */
  'vault.exportCertificate': [[id: string, password: string], string | null];
  /**
   * Moves a vault certificate (`canMoveToSystem`) to the operating system's store (macOS
   * keychain): it leaves the vault once the app can use it from there, and shows as `external`.
   * For one that is already there (`inSystem`) nothing is installed: the vault's copy goes once
   * the system's is proven to be the same certificate and key. Touch ID first, when available.
   * Returns null when the user cancelled.
   */
  'vault.moveCertificateToSystem': [[id: string], VaultOverview | null];
  /** Opens the program that manages the operating system's certificates (macOS: Keychain Access). */
  'vault.openSystemCertificates': [[], void];
  'vault.setCredentialPolicy': [[id: string, policy: CredentialPolicy], CredentialSummary];
  'vault.deleteCredential': [[id: string], VaultOverview];
  /**
   * Discards a pending FNMT certificate request (`VaultOverview.certificateRequests`) and its
   * key: its certificate can then no longer be downloaded.
   */
  'vault.deleteCertificateRequest': [[id: string], VaultOverview];
  /** Deletes ALL local data: vault, procedures, sessions, settings. */
  'vault.wipeAll': [[], void];

  /**
   * Phone calls (`phone_call` prompts). `transcriptionAvailable`: whether the connected provider
   * can transcribe recordings (vouchers and ChatGPT accounts, through our gateway). `transcribe`:
   * the recording of a pending phone-call prompt; resolves with the text for the user to review.
   */
  'phoneCall.transcriptionAvailable': [[], boolean];
  'phoneCall.transcribe': [[promptItemId: string, input: TranscribeCallInput], { text: string }];

  /**
   * The phone pairing for DNIe signatures. `pair` starts one (a new QR code) unless a pairing is
   * active; `unpair` ends it on both sides.
   */
  'companion.status': [[], CompanionStatus];
  'companion.pair': [[], CompanionStatus];
  'companion.unpair': [[], CompanionStatus];
  /** Replaces the pairing with a new one (a new QR) without failing a signature in progress. */
  'companion.pairAnother': [[], CompanionStatus];
  /**
   * The CAN and/or PIN a pending `dnie_signature` prompt asks for in its `unlock` stage
   * (`DniAccessNumber`, `DniePin`). The only time they cross IPC: main never sends them back.
   */
  'companion.unlock': [[promptItemId: string, values: DnieUnlockValues], void];
  /** Goes on with a DNI request waiting in its `update` stage, without updating the phone app. */
  'companion.skipUpdate': [[promptItemId: string], void];

  /** Codemode: the agents (the progress meter) and the runs with open interfaces or still running. */
  'codemode.state': [[], { agents: CodemodeAgentInfo[]; runs: RunInfo[] }];
  /** The user acted on a run's interface. False when it is no longer open. */
  'codemode.uiEvent': [[runId: string, key: string, event: UiEvent], boolean];
  /** Pins of a PlacePicker of an open interface, in the order given (null: not found). */
  'codemode.pins': [[runId: string, key: string, addresses: string[]], (MapPoint | null)[]];
  /** What an agent did (its activity log). */
  'codemode.agentLog': [[agentId: string], ChatItem[]];
  /** Stops a background agent (its runs keep their state; their interfaces stay). */
  'codemode.stopAgent': [[agentId: string], void];
  /**
   * The renderer could not draw an open interface (`detail`: which component, what it threw). Its
   * run hears it at the line that presented it. False when that tree is no longer shown.
   */
  'codemode.uiFailed': [[runId: string, key: string, rev: number, detail: string], boolean];

  /** Data URL of a stored media item (e.g. screenshot) or null. */
  'media.get': [[id: string], string | null];
  /** Bring the procedure's browser window to the front (if open). */
  'browser.show': [[procedureId: string], void];
  /**
   * Live view of the procedure's page: `stream` sends `browser.frame` events until
   * `browser.live.stop`; `window` brought its real window to the front instead (a headed
   * procedure); null: no page open.
   */
  'browser.live.start': [[procedureId: string], 'stream' | 'window' | null];
  'browser.live.stop': [[procedureId: string], void];
  /** The user's mouse or keys on the streamed page. */
  'browser.live.input': [[procedureId: string, input: BrowserLiveInput], void];
}

export type SaMethod = keyof SaMethods;
export type SaArgs<M extends SaMethod> = SaMethods[M][0];
export type SaResult<M extends SaMethod> = SaMethods[M][1];

export type SaEvent =
  | { type: 'procedure.upserted'; procedure: ProcedureListItem }
  | { type: 'procedure.deleted'; procedureId: string }
  /** Upsert by item id, in a procedure's activity log. */
  | { type: 'procedure.log'; procedureId: string; item: ChatItem }
  /** Upsert by item id, in the conversation. */
  | { type: 'chat.item'; item: ChatItem }
  /** Append text to a streaming assistant item of the conversation. */
  | { type: 'chat.delta'; itemId: string; delta: string }
  | { type: 'chat.state'; state: ConversationState }
  /** The conversation was cut short (`chat.rewind`): these are all its items now. */
  | { type: 'chat.reset'; items: ChatItem[] }
  | { type: 'providers.status'; status: ProviderStatus }
  /** `userCode`: device-code logins (the user types it at `url`). */
  | { type: 'providers.loginProgress'; message: string; url?: string; userCode?: string }
  | { type: 'vault.changed' }
  | { type: 'settings.changed'; settings: Settings }
  | { type: 'companion.changed'; status: CompanionStatus }
  | { type: 'codemode.agent'; agent: CodemodeAgentInfo }
  | { type: 'codemode.agentLog'; agentId: string; item: ChatItem }
  | { type: 'codemode.run'; run: RunInfo }
  | { type: 'updates.status'; status: UpdateStatus }
  /** A frame of a live view (`browser.live.start`): a base64 JPEG of a `width` × `height` page. */
  | { type: 'browser.frame'; procedureId: string; jpeg: string; width: number; height: number }
  /** Main ended a live view (the page closed or moved to a headed browser). */
  | { type: 'browser.liveEnded'; procedureId: string };

/**
 * The app's own updates (electron-updater, GitHub Releases). They download in the background and
 * install when the app quits; with the `must-update` flag, main installs one as soon as it's
 * downloaded and restarts.
 * - `unsupported`: this build can't update itself (development, e2e, macOS until builds are
 *   signed, Linux without the .deb, the Microsoft Store build, which the Store updates); `idle`: no
 *   check yet;
 * - `checking`, `upToDate`;
 * - `downloading` the new `version`, `percent` 0–100; `ready`: downloaded, installs on quit;
 * - `error`: the last check or download failed (it retries on the next check).
 */
export type UpdateStatus =
  | { state: 'unsupported' | 'idle' | 'checking' | 'upToDate' | 'error' }
  | { state: 'downloading'; version: string; percent: number }
  | { state: 'ready'; version: string };

/**
 * The Microsoft Store (MSIX) build's move from the GitHub (NSIS) install on the same Windows
 * account (`apps/desktop/src/main/migrate/`):
 * - `none`: nothing to do (other builds, no GitHub install, or done);
 * - `uninstall`: the GitHub install is still there; nothing else shows until it is uninstalled
 *   (`dataImport.uninstall`, then `dataImport.status` again);
 * - `import`: it is gone and left data; `dataImport.run` copies it in and restarts.
 */
export interface DataImportStatus {
  state: 'none' | 'uninstall' | 'import';
}

/**
 * The desktop's pairing with the phone app (`@sa/companion`):
 * - `unavailable`: no relay server (some test runs); `off`: no pairing (`reason`: why the last
 *   one ended, when the user didn't end it);
 * - `connecting`: reaching the relay; `waiting`: no phone has scanned the QR code yet;
 * - `away`: the phone paired but isn't connected now (app closed, phone asleep);
 * - `connected`.
 */
export interface CompanionStatus {
  state: 'unavailable' | 'off' | 'connecting' | 'waiting' | 'away' | 'connected';
  /** `off` only: why the pairing ended on its own, until the user pairs again or unpairs. */
  reason?: CompanionEndReason;
  /** The pairing link for the QR code, until a phone pairs (it works once). Memory only. */
  link?: string;
  /** The paired phone's model ("Pixel 8"). */
  device?: string;
  /** When the pairing ends (ISO 8601). */
  expiresAt?: string;
  /**
   * `connecting` only: the relay hasn't been reached for a while (`COMPANION_STALLED_MS`): no
   * internet, or the server is down. It keeps retrying.
   */
  stalled?: boolean;
  /**
   * A phone handshook with another protocol version, so it can't sign until one app is updated
   * (`companionOutdatedSide`); cleared when a phone with this one handshakes.
   */
  outdated?: CompanionOutdated;
  /**
   * The phone app the relay offers outside Google Play, while it does (`/android/latest.json`):
   * the notices that ask to update it show a QR to its page instead of naming Google Play.
   */
  phoneApp?: CompanionPhoneApp;
  /**
   * The paired phone's app is older than `phoneApp.version`. It still signs: a DNI request first
   * offers the update, and the user may go on without it (the `update` stage).
   */
  phoneUpdate?: boolean;
}

/** The latest phone app outside Google Play: its version and the page that downloads it. */
export interface CompanionPhoneApp {
  version: string;
  page: string;
}

/** The protocol versions of the phone that handshook and of this desktop. */
export interface CompanionOutdated {
  phone: number;
  desktop: number;
}

/** Which app needs the update: the older one. */
export function companionOutdatedSide(outdated: CompanionOutdated): 'phone' | 'desktop' {
  return outdated.phone < outdated.desktop ? 'phone' : 'desktop';
}

/** How long `connecting` lasts before it reads as `stalled`. */
export const COMPANION_STALLED_MS = 20_000;

/**
 * Why a pairing ended without the user ending it on the desktop: `phone_unpaired` (from the
 * phone app), `expired` (its 72 hours passed), `relay_refused` (the relay closed the room).
 */
export type CompanionEndReason = 'phone_unpaired' | 'expired' | 'relay_refused';

export interface SaApi {
  invoke<M extends SaMethod>(method: M, ...args: SaArgs<M>): Promise<SaResult<M>>;
  /** Subscribe to push events. Returns an unsubscribe function. */
  on(listener: (event: SaEvent) => void): () => void;
}
