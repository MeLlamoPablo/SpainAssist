import { networkInterfaces } from 'node:os';
import { certificateSite } from '@sa/browser';
import {
  DesktopPairing,
  type PairingEndReason,
  type PairingStatus,
  type PhoneKey,
  type PhoneNeed,
  PhoneSignError,
  type PhoneSignErrorCode,
  PhoneSigner,
  type RelaySocketOptions,
} from '@sa/companion';
import {
  type AfirmaSignatureSummary,
  type CertificateRefusal,
  COMPANION_STALLED_MS,
  type CompanionAlgorithm,
  type CompanionCheck,
  type CompanionEndReason,
  type CompanionPhoneApp,
  type CompanionStatus,
  type CredentialSummary,
  companionOutdatedSide,
  DniAccessNumber,
  DniePin,
  type DnieSignaturePrompt,
  type DnieUnlock,
  type DnieUnlockValues,
  type ExternalSigningKey,
  type Language,
  type SignatureBinding,
  type SignatureDigest,
} from '@sa/shared';
import { SidecarError, type SidecarHash, type SidecarIdentity } from '@sa/sidecar';
import type { PromptManager } from '../chat/prompts';
import { UserError } from '../core/errors';
import type { EventBus } from '../core/events';
import { type StringKey, t } from '../core/i18n';
import type { Logger } from '../core/logger';
import { errorMessage, formatBytes, hostOf } from '../core/util';
import type { SignerLib, VaultPort } from '../ports';
import type { ProcedureService } from '../procedures/service';
import type { FetchFn } from '../remote/http';
import { dnieChain } from './dnie-chain';
import {
  PHONE_APP_REFRESH_MS,
  PHONE_APP_RETRY_MS,
  phoneAppBehind,
  readLatestPhoneApp,
} from './phone-app';

export interface CompanionDeps {
  /** ws(s):// or http(s):// base URL of the relay; undefined = DNI signing unavailable. */
  relayUrl?: string;
  /** Development: put this machine's LAN address in the QR when the relay is on loopback. */
  lanRelay?: boolean;
  appVersion: string;
  /** Reads the relay's latest phone app (`/android/latest.json`). */
  fetch: FetchFn;
  events: EventBus;
  prompts: PromptManager;
  procedures: ProcedureService;
  vault: () => VaultPort;
  /** Parses the card's certificate for Mis datos (from `@sa/signer`). */
  certificateInfo?: SignerLib['certificateInfo'];
  logger: Logger;
  lang: () => Language;
  /** Tests: the relay socket (e.g. `@sa/companion/testing`'s MemoryRelay). */
  socket?: RelaySocketOptions['WebSocket'];
}

/** Close the phone approval after a quiet period, before its next-item timeout. */
export const DNIE_LOGIN_IDLE_MS = 90_000;

/** A `dnie_signature` prompt waiting in its `unlock` stage. */
interface UnlockWaiter {
  unlock: DnieUnlock;
  resolve(values: { can?: string; pin?: string }): void;
}

const TLS_ALGORITHMS: Record<SidecarHash, SignatureDigest> = {
  'SHA-1': 'sha1',
  'SHA-256': 'sha256',
  'SHA-384': 'sha384',
  'SHA-512': 'sha512',
};

const ALGORITHMS: Record<SignatureDigest, CompanionAlgorithm> = {
  sha1: 'SHA1withRSA',
  sha256: 'SHA256withRSA',
  sha384: 'SHA384withRSA',
  sha512: 'SHA512withRSA',
};

/**
 * Why a DNI request ended: the signer's codes, or the phone's app speaking another protocol
 * version (`phone_outdated`: update the phone app; `desktop_outdated`: update this one).
 */
type RefusalCode = PhoneSignErrorCode | 'phone_outdated' | 'desktop_outdated';
/** `phone_outdated` while the relay offers the phone app outside Google Play: a QR downloads it. */
type NoticeCode = RefusalCode | 'phone_outdated_download';

/** What the user reads when the phone did not sign (declines and cancels show nothing). */
const NOTICES: Partial<Record<NoticeCode, StringKey>> = {
  pin_blocked: 'dnieError_pin_blocked',
  card_unsupported: 'dnieError_card_unsupported',
  no_certificate: 'dnieError_no_certificate',
  certificate_expired: 'dnieError_certificate_expired',
  wrong_card: 'dnieError_wrong_card',
  binding_mismatch: 'dnieError_binding_mismatch',
  nfc_unavailable: 'dnieError_nfc_unavailable',
  timeout: 'dnieError_timeout',
  phone_away: 'dnieError_phone_away',
  busy: 'dnieError_busy',
  unpaired: 'dnieError_unpaired',
  expired: 'dnieError_expired',
  relay_refused: 'dnieError_relay_refused',
  phone_outdated: 'dnieError_phone_outdated',
  phone_outdated_download: 'dnieError_phone_outdated_download',
  desktop_outdated: 'dnieError_desktop_outdated',
};

/** What the user reads when the site's certificate filters refuse the DNI's certificate. */
const REFUSAL_NOTICES: Record<CertificateRefusal, StringKey> = {
  no_match: 'dnieError_filter_no_match',
  authentication_only: 'dnieError_authentication_only',
};

/** Why a DNI login wasn't approved, for the agent. */
const LOGIN_REFUSALS: Partial<Record<NoticeCode, string>> = {
  rejected: 'the user declined it on the phone',
  cancelled: 'the user cancelled it',
  timeout: 'nobody approved it in time',
  phone_away: 'the user did not open the phone app in time, so the request never reached the phone',
  pin_blocked: 'the DNI PIN is blocked',
  wrong_card: 'a different DNI was held to the phone',
  unpaired: 'the phone was unpaired',
  expired: 'the phone pairing expired',
  relay_refused: 'the relay server refused the phone connection',
  phone_outdated:
    'the Spain Assist app on the phone is out of date: the user must update it from Google Play and open it again',
  phone_outdated_download:
    "the Spain Assist app on the phone is out of date: the user must update it (Spain Assist shows a QR to download it, in the DNI request and next to the DNI in the user's saved data) and open it again",
  desktop_outdated:
    'the phone app is newer than this desktop app: the user must update Spain Assist on the computer',
};

/** `promise`, or a `declined` error once `signal` aborts (the browser dropped the connection). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new SidecarError('declined', 'The browser dropped the connection.'));
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** "Seguridad Social (idp.seg-social.es, ipce.seg-social.es…)", or just the host. */
function siteLabel(host: string): string {
  const site = certificateSite(host);
  return site.name === host ? host : `${site.name} (${site.hosts.join(', ')})`;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** A loopback relay seen from the phone: the same port on this machine's LAN address. */
function lanRelayUrl(relayUrl: string): string {
  const url = new URL(relayUrl);
  if (!LOOPBACK.has(url.hostname)) return relayUrl;
  for (const addresses of Object.values(networkInterfaces())) {
    const lan = addresses?.find((a) => a.family === 'IPv4' && !a.internal);
    if (lan) {
      url.hostname = lan.address;
      return url.toString().replace(/\/+$/, '');
    }
  }
  return relayUrl;
}

/** What the user reads about an ending: nothing when they unpaired on the desktop. */
function endReason(reason: PairingEndReason): CompanionEndReason | undefined {
  return reason === 'unpaired' ? undefined : reason;
}

function toCheck(binding: SignatureBinding | undefined): CompanionCheck | undefined {
  if (!binding) return undefined;
  if (binding.kind === 'cms') return binding;
  return {
    kind: 'pades',
    document: binding.document,
    update: Buffer.from(binding.update).toString('base64'),
    byteRange: binding.byteRange,
  };
}

/**
 * The pairing with the phone app and signatures with the DNI in it (`@sa/companion`). One
 * pairing at a time, created on demand (a signature, or "Vincular móvil"). The QR link stays in
 * memory: the renderer gets it through `companion.status`, never in a saved prompt.
 */
export class CompanionService {
  private pairing?: DesktopPairing;
  private endLogin?: () => void;
  /** The procedure whose DNI login approval `endLogin` ends. */
  private loginProcedure?: string;
  /** The certificate blocks that sent the phone a request: it hears when they end. */
  private readonly sessions = new Set<string>();
  /** Why the last pairing ended on its own, until the user pairs again or unpairs. */
  private ended?: CompanionEndReason;
  /** The pairing has been `connecting` for `COMPANION_STALLED_MS` (no relay). */
  private stalled = false;
  private stallTimer?: ReturnType<typeof setTimeout>;
  /** Requests waiting on the phone, failed at once when it turns out to speak another protocol. */
  private readonly onOutdated = new Set<(code: RefusalCode) => void>();
  private readonly signer: PhoneSigner;
  private readonly relayUrl?: string;
  /** The CAN the user typed, until the card accepts it and it goes into Mis datos. */
  private can?: string;
  /** CANs the card refused: not offered again while the app runs (also Mis datos' one). */
  private readonly refusedCans = new Set<string>();
  /** PINs the user typed that the card hasn't accepted yet (not in the vault), by credential. */
  private readonly typedPins = new Map<string, string>();
  private readonly unlocks = new Map<string, UnlockWaiter>();
  /** DNI login news for each procedure's agent (`takeLoginNotes`). */
  private readonly logins = new Map<string, { waiting?: string; notes: string[] }>();
  /** The phone app the relay offers outside Google Play, as last read; undefined: none known. */
  private phoneApp?: CompanionPhoneApp;
  /** When the relay's phone app may be read again (0: now; Infinity: a read is under way). */
  private phoneAppDue = 0;
  /** DNI requests waiting in their `update` stage: each goes on when called. */
  private readonly updates = new Map<string, () => void>();
  /** The phone app version the user went on without, while the app runs: not offered again. */
  private skippedUpdate?: string;

  constructor(private readonly deps: CompanionDeps) {
    this.relayUrl = deps.relayUrl && deps.lanRelay ? lanRelayUrl(deps.relayUrl) : deps.relayUrl;
    this.signer = new PhoneSigner({ send: (m) => this.pairing?.send(m) ?? false });
    this.refreshPhoneApp();
  }

  status(): CompanionStatus {
    if (!this.relayUrl) return { state: 'unavailable' };
    const pairing = this.pairing;
    if (!pairing) return this.ended ? { state: 'off', reason: this.ended } : { state: 'off' };
    return this.describe(pairing, pairing.status);
  }

  /** Starts a pairing (a new QR code) unless one is active. */
  pair(): CompanionStatus {
    if (!this.relayUrl) return { state: 'unavailable' };
    if (!this.pairing) this.start(this.relayUrl);
    return this.status();
  }

  /**
   * A new pairing (a new QR) in place of the current one, e.g. for another phone. Unlike
   * `unpair`, a signature in progress goes on: it is sent again to the phone that pairs.
   */
  pairAnother(): CompanionStatus {
    if (!this.relayUrl) return { state: 'unavailable' };
    this.endLogin?.();
    const previous = this.pairing;
    this.pairing = undefined;
    previous?.unpair();
    this.start(this.relayUrl);
    return this.status();
  }

  unpair(): CompanionStatus {
    this.endLogin?.();
    const pairing = this.pairing;
    this.pairing = undefined;
    this.ended = undefined;
    this.watchStall();
    pairing?.unpair();
    this.signer.onEnded('unpaired');
    this.emit();
    return this.status();
  }

  /**
   * What the user typed in a pending prompt's `unlock` stage (`companion.unlock`). It must hold
   * what the prompt asks for. Validated by the IPC schema; never logged.
   */
  unlock(itemId: string, values: DnieUnlockValues): void {
    const lang = this.deps.lang();
    const waiter = this.unlocks.get(itemId);
    if (!waiter) throw new UserError(t(lang, 'promptNotPending'), 'not_pending');
    if (values.pin) this.deps.logger.addSecret(values.pin);
    const can = DniAccessNumber.safeParse(values.can).success ? values.can : undefined;
    const pin = DniePin.safeParse(values.pin).success ? values.pin : undefined;
    if ((waiter.unlock.can && !can) || (waiter.unlock.pin && !pin))
      throw new UserError(t(lang, 'dnieUnlockMissing'), 'invalid_input');
    this.unlocks.delete(itemId);
    waiter.resolve({
      ...(waiter.unlock.can ? { can } : {}),
      ...(waiter.unlock.pin ? { pin } : {}),
    });
  }

  /**
   * The user goes on with a request waiting in its `update` stage without updating the phone
   * app (`companion.skipUpdate`). That version isn't offered again while the app runs.
   */
  skipUpdate(itemId: string): void {
    const go = this.updates.get(itemId);
    if (!go) throw new UserError(t(this.deps.lang(), 'promptNotPending'), 'not_pending');
    this.skippedUpdate = this.phoneApp?.version;
    this.deps.logger.info('phone app update skipped', { version: this.skippedUpdate });
    go();
  }

  /**
   * The procedure's certificate block ended: its DNI login approval ends, if it holds one, and
   * the phone lets go of the card it kept for the block's requests.
   */
  endSession(procedureId: string, session: string): void {
    if (this.loginProcedure === procedureId) this.endLogin?.();
    if (this.sessions.delete(session)) this.signer.endSession(session);
  }

  shutdown(): void {
    this.endLogin?.();
    this.signer.onEnded('unpaired');
    const pairing = this.pairing;
    this.pairing = undefined;
    this.watchStall();
    pairing?.unpair();
  }

  /**
   * A signature with the DNI in the phone: shows the card, which first offers the phone app's
   * update when the paired phone's is behind (the user may go on without it), then asks for the
   * CAN and the PIN when the desktop doesn't have them, then the QR code when no phone is connected,
   * sends the request, and resolves with the key once the phone has read the card's
   * certificate. Null when the user cancels, declines or it fails (with a notice).
   */
  async approve(
    procedureId: string,
    summary: AfirmaSignatureSummary,
    credential: CredentialSummary,
    options: {
      /** The certificate block that asks: the phone keeps the card for its next requests. */
      session?: string;
      login?: {
        /** What the user approves: the login's site, with all its hosts. */
        site: string;
        signal?: AbortSignal;
        onCancelled?: () => void;
        onRefused?: (code: RefusalCode) => void;
      };
    } = {},
  ): Promise<ExternalSigningKey | null> {
    const { login, session } = options;
    if (!login) this.endLogin?.();
    const { deps } = this;
    const lang = deps.lang();
    const host = hostOf(summary.origin);
    if (!this.relayUrl) {
      deps.procedures.addNotice(procedureId, 'warning', t(lang, 'dnieUnavailable'));
      return null;
    }
    this.pair();
    const purpose = login
      ? 'login'
      : summary.method === 'selectCertificate'
        ? 'certificate'
        : 'document';
    const details: { label: string; value: string }[] = [
      ...(!login
        ? [{ label: t(lang, 'detailWhat'), value: summary.description.slice(0, 500) }]
        : []),
      { label: t(lang, 'detailFor'), value: login?.site ?? host },
    ];
    if (summary.dataSize !== undefined && purpose === 'document' && !summary.signatures)
      details.push({ label: t(lang, 'detailSize'), value: formatBytes(summary.dataSize) });
    // Reading the certificate needs no PIN.
    const needsPin = purpose !== 'certificate';
    let can = this.knownCan();
    let pin = needsPin ? await this.savedPin(credential) : undefined;
    // A PIN the user typed goes into the vault once the card accepts it (the first signature).
    // Until then it is kept in memory: a login approval that ends before a handshake doesn't
    // ask for it again.
    let typedPin = false;
    if (needsPin && !pin) {
      pin = this.typedPins.get(credential.id);
      typedPin = !!pin;
    }
    const first: DnieUnlock = { can: !can, pin: needsPin && !pin };
    const base: DnieSignaturePrompt = {
      kind: 'dnie_signature',
      purpose,
      title: t(lang, login ? 'dnieLoginTitle' : 'dnieSignatureTitle'),
      message: login
        ? t(lang, 'dnieLoginTitle')
        : t(lang, purpose === 'certificate' ? 'dnieCertificateMessage' : 'dnieSignatureMessage', {
            host,
          }),
      details,
      stage: 'phone',
    };
    const start: DnieSignaturePrompt =
      first.can || first.pin ? { ...base, stage: 'unlock', unlock: first } : base;
    // A newer phone app comes first: nothing goes to the phone until it is updated or skipped.
    let prompt: DnieSignaturePrompt = this.updateToOffer() ? { ...base, stage: 'update' } : start;

    let itemId: string | undefined;
    const abort = new AbortController();
    const cancel = () => {
      abort.abort();
      login?.onCancelled?.();
    };
    login?.signal?.addEventListener('abort', cancel, { once: true });
    if (login?.signal?.aborted) abort.abort();
    deps.prompts.ask(procedureId, prompt, { onShown: (id) => (itemId = id) }).then(
      (answer) => {
        if (answer.kind === 'dnie_signature' && answer.outcome === 'cancelled') cancel();
      },
      // The procedure stopped or the app quits.
      () => cancel(),
    );
    const show = (next: DnieSignaturePrompt) => {
      prompt = next;
      if (itemId) deps.prompts.update(itemId, prompt);
    };
    const settle = (outcome: 'signed' | 'failed' | 'cancelled') => {
      login?.signal?.removeEventListener('abort', cancel);
      if (itemId) deps.prompts.settle(itemId, { kind: 'dnie_signature', outcome });
    };

    if (prompt.stage === 'update') {
      deps.logger.info('dnie waits for the phone app update', { procedureId });
      if (!(await this.waitUpdate(itemId, abort.signal))) {
        settle('cancelled');
        login?.onRefused?.('cancelled');
        return null;
      }
      show(start);
    }

    if (prompt.stage === 'unlock') {
      const typed = await this.waitUnlock(itemId, first, abort.signal);
      if (!typed) {
        settle('cancelled');
        login?.onRefused?.('cancelled');
        return null;
      }
      can = typed.can ?? can;
      if (typed.pin) {
        pin = typed.pin;
        typedPin = true;
        this.typedPins.set(credential.id, pin);
      }
      show(base);
    }

    // The phone needs a new CAN or PIN: the card refused it (never offered again), or a request
    // sent again after a reconnect came without the PIN. The user types it here.
    const onNeed = async (need: PhoneNeed): Promise<string | null> => {
      if (need.what === 'can') this.canRefused(can);
      else if (need.refused && !typedPin) await this.forgetPin(credential);
      else if (need.refused) this.typedPins.delete(credential.id);
      const unlock: DnieUnlock = {
        can: need.what === 'can',
        pin: need.what === 'pin',
        ...(need.refused ? { refused: need.what } : {}),
        ...(need.triesLeft ? { triesLeft: need.triesLeft } : {}),
      };
      deps.logger.info('dnie needs a new value', { procedureId, what: need.what });
      show({ ...base, stage: 'unlock', unlock });
      const typed = await this.waitUnlock(itemId, unlock, abort.signal);
      if (!typed) return null;
      show({ ...base, stage: 'card' });
      if (need.what === 'can') {
        can = typed.can;
        return can ?? null;
      }
      pin = typed.pin;
      typedPin = true;
      if (pin) this.typedPins.set(credential.id, pin);
      return pin ?? null;
    };

    // A phone that speaks another protocol version can't take the request: say so at once.
    let outdated: RefusalCode | undefined;
    const failOutdated = (code: RefusalCode) => {
      outdated = code;
      abort.abort();
    };
    this.onOutdated.add(failOutdated);
    const known = this.pairing?.outdated;
    if (known) failOutdated(`${companionOutdatedSide(known)}_outdated`);

    if (session) this.sessions.add(session);
    let key: PhoneKey;
    try {
      key = await this.signer.request({
        ...(session ? { session } : {}),
        purpose,
        origin: summary.origin,
        description: summary.description,
        format: summary.format,
        documents: summary.documents,
        verifiable: summary.verifiable,
        ...(summary.signatures ? { signatures: summary.signatures } : {}),
        can: can as string,
        ...(pin ? { pin } : {}),
        onNeed,
        signal: abort.signal,
        onStage: (stage) => show({ ...base, stage }),
      });
    } catch (err) {
      const code: RefusalCode = outdated ?? (err instanceof PhoneSignError ? err.code : 'internal');
      if (code === 'pin_blocked') await this.forgetPin(credential);
      deps.logger.info('dnie signature not approved', { procedureId, code });
      login?.onRefused?.(code);
      const declined = code === 'cancelled' || code === 'rejected';
      settle(declined ? 'cancelled' : 'failed');
      if (!declined) {
        deps.procedures.addNotice(
          procedureId,
          'warning',
          t(lang, NOTICES[this.noticeCode(code)] ?? 'dnieError_failed'),
        );
      }
      return null;
    } finally {
      this.onOutdated.delete(failOutdated);
    }

    // The card gave its certificates: it accepted the CAN.
    await this.saveCan(can as string);
    if (!login) await this.remember(credential, key.certificates[0] as Buffer);
    deps.logger.info('dnie signature approved', { procedureId, host, format: summary.format });
    let released = false;
    return {
      kind: 'external',
      credentialId: credential.id,
      certificates: dnieChain(key.certificates, 'signature'),
      // The card's AUTENTICACIÓN, for the site's certificate filters (newer phones send it).
      ...(!login && key.otherCertificate ? { otherCertificates: [key.otherCertificate] } : {}),
      sign: (data, digest, binding) =>
        key.sign(data, ALGORITHMS[digest], toCheck(binding), !!login).then(
          async (signature) => {
            if (typedPin && pin) {
              typedPin = false;
              await this.savePin(credential, pin);
            }
            return signature;
          },
          async (err) => {
            if (err instanceof PhoneSignError && err.code === 'pin_blocked')
              await this.forgetPin(credential);
            throw err;
          },
        ),
      release: (ok, refusal) => {
        if (released) return;
        released = true;
        key.finish(ok);
        settle(abort.signal.aborted ? 'cancelled' : ok ? 'signed' : 'failed');
        if (refusal)
          deps.logger.info('dnie certificate refused by the site filters', {
            procedureId,
            host,
            refusal,
          });
        if (!ok && !abort.signal.aborted)
          deps.procedures.addNotice(
            procedureId,
            'warning',
            refusal ? t(lang, REFUSAL_NOTICES[refusal], { host }) : t(lang, 'dnieError_failed'),
          );
      },
    };
  }

  /**
   * Authentication key for the browser sidecar, for a certificate block (`session`) whose TLS
   * logins go to `origins`; the private key stays on the phone. Nothing reaches the phone here:
   * the first site that asks for the certificate starts the approval (`prepare`), which is the
   * user's consent, and gives the sidecar the card's certificate. One phone approval covers the
   * hosts of one site (`certificateSite`): a login that hops between them signs every handshake
   * with the card already on the phone. Another site asks again.
   */
  login(
    procedureId: string,
    credential: CredentialSummary,
    options: { session: string; origins: string[] },
  ): SidecarIdentity {
    const { logger } = this.deps;
    let active: ExternalSigningKey | undefined;
    let currentOrigin: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The phone approval that the browser's connections wait for; it is cancelled only when they
    // have all been dropped.
    let preparing: { done: Promise<void>; waiting: number; abort: AbortController } | undefined;
    let chain: Uint8Array[] | undefined;
    const siteOf = (host: string) => certificateSite(host).id;
    const sameSite = (host: string) =>
      !!currentOrigin && siteOf(new URL(currentOrigin).hostname) === siteOf(host);
    // The origin as the block has it (with its port, when it has one).
    const originOf = (host: string) =>
      options.origins.find((origin) => new URL(origin).hostname === host) ?? `https://${host}`;
    const end = (ok = true) => {
      clearTimeout(timer);
      timer = undefined;
      active?.release(ok);
      active = undefined;
    };
    const idle = () => {
      clearTimeout(timer);
      timer = setTimeout(() => end(), DNIE_LOGIN_IDLE_MS);
      timer.unref();
    };
    const acquire = async (site: string, signal?: AbortSignal) => {
      this.endLogin?.();
      const label = siteLabel(hostOf(site));
      this.loginNews(procedureId).waiting = label;
      let refused: RefusalCode | undefined;
      const key = await this.approve(
        procedureId,
        {
          method: 'selectCertificate',
          origin: site,
          description: t(this.deps.lang(), 'dnieLoginTitle'),
          format: '',
          algorithm: 'SHA256withRSA',
          documents: [],
          verifiable: false,
        },
        credential,
        {
          session: options.session,
          login: {
            site: label,
            signal,
            onCancelled: () => end(false),
            onRefused: (code) => {
              refused = code;
            },
          },
        },
      ).finally(() => {
        const news = this.logins.get(procedureId);
        if (news?.waiting === label) news.waiting = undefined;
      });
      if (!key) {
        const why =
          (refused && LOGIN_REFUSALS[this.noticeCode(refused)]) ??
          `it failed (${refused ?? 'unavailable'})`;
        this.loginNews(procedureId).notes.push(
          `The DNI login for ${label} was not approved: ${why}.`,
        );
        throw new SidecarError('declined', 'DNI login was not approved.');
      }
      if (chain && !Buffer.from(chain[0]!).equals(Buffer.from(key.certificates[0]!))) {
        key.release(false);
        this.loginNews(procedureId).notes.push(
          `The DNI login for ${label} failed: the user held a different DNI than for the previous login.`,
        );
        throw new SidecarError('wrong_card', 'Use the same DNI for this login.');
      }
      this.loginNews(procedureId).notes.push(
        `The user approved the DNI login for ${label} on their phone.`,
      );
      await this.used(credential);
      chain = dnieChain(key.certificates.slice(0, 1), 'tls');
      active = key;
      currentOrigin = site;
      this.endLogin = end;
      this.loginProcedure = procedureId;
      idle();
    };
    return {
      id: credential.id,
      key: {
        prepare: async (host, signal) => {
          if (signal.aborted) throw new SidecarError('declined');
          if (active && !sameSite(host)) end();
          if (!active) {
            const site = originOf(host);
            if (!preparing) {
              const abort = new AbortController();
              const job = {
                abort,
                waiting: 0,
                done: acquire(site, abort.signal).finally(() => {
                  if (preparing === job) preparing = undefined;
                }),
              };
              preparing = job;
            }
            const job = preparing;
            job.waiting++;
            const leave = () => {
              if (--job.waiting === 0 && preparing === job) job.abort.abort();
            };
            signal.addEventListener('abort', leave, { once: true });
            try {
              await untilAborted(job.done, signal);
            } finally {
              signal.removeEventListener('abort', leave);
              if (!signal.aborted) job.waiting--;
            }
          }
          idle();
          return { chain: chain as Uint8Array[] };
        },
        sign: async (digest, hash, host, signal) => {
          if (signal.aborted || !active || !sameSite(host))
            throw new SidecarError('declined', 'DNI login approval ended.');
          clearTimeout(timer);
          const key = active;
          // A dropped connection stops waiting only for its own signature: the phone finishes it
          // and the approval stays for the browser's next handshakes.
          const signature = key.sign(digest, TLS_ALGORITHMS[hash]).then(
            (bytes) => Buffer.from(bytes),
            (err) => {
              const code = err instanceof PhoneSignError ? err.code : 'internal';
              logger.warn('dnie login signature failed', { procedureId, host, code });
              this.loginNews(procedureId).notes.push(
                `The phone could not sign the DNI login for ${host} (${code}). Ask the user to keep the DNI on the phone, then start the login again from the site.`,
              );
              if (active === key) end(false);
              throw new SidecarError('failed', 'The phone could not complete the login.');
            },
          );
          void signature
            .finally(() => {
              if (active) idle();
            })
            .catch(() => {});
          return untilAborted(signature, signal);
        },
      },
    };
  }

  /**
   * What happened to the procedure's DNI logins since the last call, and whether one waits for
   * the user on the phone: notes for the agent's next browser observation.
   */
  takeLoginNotes(procedureId: string): string[] {
    const news = this.logins.get(procedureId);
    if (!news) return [];
    const notes = news.notes.splice(0);
    if (news.waiting)
      notes.push(
        this.pairing?.connected
          ? `Waiting for the user to approve the DNI login for ${news.waiting} on their phone. The page may not change until then: use page.waitForTimeout instead of clicking again.`
          : `Waiting for the user to open the Spain Assist app on their phone, which gets the DNI login for ${news.waiting} only while it is open. The page may not change until then: use page.waitForTimeout instead of clicking again.`,
      );
    else this.logins.delete(procedureId);
    return notes;
  }

  private loginNews(procedureId: string): { waiting?: string; notes: string[] } {
    let news = this.logins.get(procedureId);
    if (!news) {
      news = { notes: [] };
      this.logins.set(procedureId, news);
    }
    return news;
  }

  /**
   * The CAN the user typed, or Mis datos' one (scanned with the DNI, or typed and accepted by
   * the card), unless the card refused it. Never logged.
   */
  private knownCan(): string | undefined {
    if (this.can) return this.can;
    try {
      const can = this.deps.vault().getPersonal('dniAccessNumber')?.value;
      return can && DniAccessNumber.safeParse(can).success && !this.refusedCans.has(can)
        ? can
        : undefined;
    } catch {
      // The vault can't be read: the user types it.
      return undefined;
    }
  }

  /** The card accepted this CAN: it goes into Mis datos, with the DNI's data, for later runs. */
  private async saveCan(can: string): Promise<void> {
    try {
      const vault = this.deps.vault();
      if (vault.getPersonal('dniAccessNumber')?.value === can) return;
      await vault.setPersonal([{ key: 'dniAccessNumber', value: can }], 'manual');
      this.deps.events.emit({ type: 'vault.changed' });
    } catch (err) {
      this.deps.logger.warn('dnie can not saved', { error: errorMessage(err) });
    }
  }

  private canRefused(can: string | undefined): void {
    if (!can) return;
    this.refusedCans.add(can);
    if (this.can === can) this.can = undefined;
  }

  /** The PIN saved on the DNI credential. Never logged. */
  private async savedPin(credential: CredentialSummary): Promise<string | undefined> {
    try {
      const secret = await this.deps.vault().getCredentialSecret(credential.id);
      const pin = secret.kind === 'dnie' ? secret.pin : undefined;
      if (!pin || !DniePin.safeParse(pin).success) return undefined;
      this.deps.logger.addSecret(pin);
      return pin;
    } catch {
      // The vault can't be read: the user types it.
      return undefined;
    }
  }

  private async savePin(credential: CredentialSummary, pin: string): Promise<void> {
    this.typedPins.delete(credential.id);
    try {
      await this.deps.vault().setDniePin(credential.id, pin);
      this.deps.events.emit({ type: 'vault.changed' });
    } catch (err) {
      this.deps.logger.warn('dnie pin not saved', { error: errorMessage(err) });
    }
  }

  /** The card refused the saved PIN, or blocked: it isn't sent again until the user saves one. */
  private async forgetPin(credential: CredentialSummary): Promise<void> {
    this.typedPins.delete(credential.id);
    try {
      if (!this.deps.vault().getCredential(credential.id)?.hasPin) return;
      await this.deps.vault().setDniePin(credential.id, null);
      this.deps.events.emit({ type: 'vault.changed' });
    } catch (err) {
      this.deps.logger.warn('dnie pin not forgotten', { error: errorMessage(err) });
    }
  }

  /**
   * Waits for `companion.unlock` on the prompt, and remembers the CAN the user typed while the
   * app runs. Null when the request is cancelled first.
   */
  private waitUnlock(
    itemId: string | undefined,
    unlock: DnieUnlock,
    signal: AbortSignal,
  ): Promise<{ can?: string; pin?: string } | null> {
    if (!itemId || signal.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const onAbort = () => {
        if (this.unlocks.get(itemId)?.resolve === done) this.unlocks.delete(itemId);
        resolve(null);
      };
      const done = (values: { can?: string; pin?: string }) => {
        signal.removeEventListener('abort', onAbort);
        if (values.can) {
          this.refusedCans.delete(values.can);
          this.can = values.can;
        }
        resolve(values);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.unlocks.set(itemId, { unlock, resolve: done });
    });
  }

  /**
   * Waits in the `update` stage until the phone app is updated (a newer one connects), stops
   * being offered, or the user goes on without it. False when the request is cancelled.
   */
  private waitUpdate(itemId: string | undefined, signal: AbortSignal): Promise<boolean> {
    if (!itemId || signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (go: boolean) => {
        signal.removeEventListener('abort', onAbort);
        this.updates.delete(itemId);
        resolve(go);
      };
      const onAbort = () => finish(false);
      signal.addEventListener('abort', onAbort, { once: true });
      this.updates.set(itemId, () => finish(true));
    });
  }

  /** Keeps the card's certificate details on the credential (shown in Mis datos). */
  private async remember(credential: CredentialSummary, certificate: Buffer): Promise<void> {
    const vault = this.deps.vault();
    try {
      const info = this.deps.certificateInfo?.(certificate);
      if (info && credential.certificate?.fingerprint !== info.fingerprint)
        await vault.setDnieCertificate(credential.id, info);
    } catch (err) {
      this.deps.logger.warn('dnie certificate not saved', { error: errorMessage(err) });
    }
    await this.used(credential);
  }

  /** A signature or a login used the DNI: Mis datos shows when. */
  private async used(credential: CredentialSummary): Promise<void> {
    try {
      await this.deps.vault().markCredentialUsed(credential.id);
      this.deps.events.emit({ type: 'vault.changed' });
    } catch (err) {
      this.deps.logger.warn('dnie credential not updated', { error: errorMessage(err) });
    }
  }

  private start(relayUrl: string): void {
    const { deps } = this;
    const pairing = new DesktopPairing({
      relayUrl,
      appVersion: deps.appVersion,
      onStatus: (status) => {
        if (this.pairing !== pairing) return;
        // The phone gets requests only while its app is open: wait for it to come back.
        if (status.state !== 'connected') this.signer.onAway();
        if (status.state === 'ended') {
          this.pairing = undefined;
          this.ended = endReason(status.reason);
          // A signature in progress fails with the reason (the phone's unpairing reads as one).
          this.signer.onEnded(status.reason === 'phone_unpaired' ? 'unpaired' : status.reason);
        }
        this.watchStall(status);
        this.refreshPhoneApp();
        this.emit();
        const outdated = pairing.outdated;
        if (outdated) {
          const code: RefusalCode = `${companionOutdatedSide(outdated)}_outdated`;
          for (const fail of [...this.onOutdated]) fail(code);
        }
      },
      onMessage: (message) => {
        if (this.pairing === pairing) this.signer.onMessage(message);
      },
      onSession: () => {
        if (this.pairing === pairing) this.signer.onSession();
      },
      log: (message, fields) => deps.logger.info(message, fields),
      ...(deps.socket ? { socket: { WebSocket: deps.socket } } : {}),
    });
    this.pairing = pairing;
    this.ended = undefined;
    this.watchStall();
    deps.logger.info('companion pairing started', { relay: new URL(relayUrl).host });
    this.refreshPhoneApp();
    this.emit();
  }

  /**
   * Reads the relay's latest phone app in the background: when the service starts, then when a
   * pairing starts or changes and the last read is older than `PHONE_APP_REFRESH_MS`. A read
   * that fails keeps what was known and never reaches the user.
   */
  private refreshPhoneApp(): void {
    const { relayUrl, deps } = this;
    if (!relayUrl || Date.now() < this.phoneAppDue) return;
    this.phoneAppDue = Number.POSITIVE_INFINITY;
    readLatestPhoneApp(deps.fetch, relayUrl).then(
      (latest) => {
        this.phoneAppDue = Date.now() + PHONE_APP_REFRESH_MS;
        const changed =
          latest?.version !== this.phoneApp?.version || latest?.page !== this.phoneApp?.page;
        this.phoneApp = latest;
        if (changed && this.pairing) this.emit();
      },
      (err) => {
        this.phoneAppDue = Date.now() + PHONE_APP_RETRY_MS;
        deps.logger.info('latest phone app not read', { error: errorMessage(err) });
      },
    );
  }

  /**
   * The relay's phone app when the paired phone's is older (its last handshake says which it
   * runs, also while it is away). None while the phone speaks another protocol: that update
   * isn't optional, and has its own notice.
   */
  private phoneUpdate(): CompanionPhoneApp | undefined {
    const { phoneApp, pairing } = this;
    if (!phoneApp || !pairing || pairing.outdated) return undefined;
    const status = pairing.status;
    const phone = 'phone' in status ? status.phone : undefined;
    return phone && phoneAppBehind(phone.app, phoneApp.version) ? phoneApp : undefined;
  }

  /** The update a DNI request offers before it starts: not one the user already went without. */
  private updateToOffer(): CompanionPhoneApp | undefined {
    const update = this.phoneUpdate();
    return update && update.version !== this.skippedUpdate ? update : undefined;
  }

  /** The notice of a refusal: an out-of-date phone app is told where to update from. */
  private noticeCode(code: RefusalCode): NoticeCode {
    return code === 'phone_outdated' && this.phoneApp ? 'phone_outdated_download' : code;
  }

  /**
   * Starts counting while the pairing is `connecting` (from its first attempt, through the relay
   * socket's backoff); any other status, or none, stops it.
   */
  private watchStall(status?: PairingStatus): void {
    if (status?.state === 'connecting') {
      if (this.stalled || this.stallTimer) return;
      this.stallTimer = setTimeout(() => {
        this.stallTimer = undefined;
        this.stalled = true;
        this.deps.logger.info('companion relay unreachable');
        this.emit();
      }, COMPANION_STALLED_MS);
      this.stallTimer.unref?.();
      return;
    }
    clearTimeout(this.stallTimer);
    this.stallTimer = undefined;
    this.stalled = false;
  }

  private describe(pairing: DesktopPairing, status: PairingStatus): CompanionStatus {
    const expiresAt = new Date(pairing.expiresAt).toISOString();
    const phoneApp = this.phoneApp;
    // What is known of the phone app, whatever the state.
    const app = {
      ...(pairing.outdated ? { outdated: pairing.outdated } : {}),
      ...(phoneApp ? { phoneApp } : {}),
      ...(this.phoneUpdate() ? { phoneUpdate: true } : {}),
    };
    switch (status.state) {
      case 'connected':
        return { state: 'connected', device: status.phone.device, expiresAt, ...app };
      // The QR works only until a phone pairs: a paired phone reconnects on its own.
      case 'away':
        return { state: 'away', device: status.phone.device, expiresAt, ...app };
      case 'waiting':
        return { state: 'waiting', ...link(pairing), expiresAt, ...app };
      case 'connecting':
        return {
          state: 'connecting',
          ...link(pairing),
          expiresAt,
          ...(status.phone ? { device: status.phone.device } : {}),
          ...(this.stalled ? { stalled: true } : {}),
          ...app,
        };
      case 'ended': {
        const reason = endReason(status.reason);
        return reason ? { state: 'off', reason } : { state: 'off' };
      }
    }
  }

  private emit(): void {
    // Requests waiting for the phone app's update go on once there is none to offer.
    if (this.updates.size > 0 && !this.updateToOffer())
      for (const go of [...this.updates.values()]) go();
    this.deps.events.emit({ type: 'companion.changed', status: this.status() });
  }
}

function link(pairing: DesktopPairing): { link?: string } {
  return pairing.link ? { link: pairing.link } : {};
}
