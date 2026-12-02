import { describeChain, isLocatorTarget, LOCATOR_PREFIX } from '@sa/browser';
import {
  ASSISTANT_AGENT_ID,
  type BrowserObservation,
  type ConfirmPrompt,
  type CredentialPrompt,
  type CredentialSummary,
  credentialAllowedOn,
  type DocumentMeta,
  findDocumentByName,
  hiddenFromAgents,
  type Language,
  type PhoneCallPrompt,
  PIN_KEY,
  type PromptResponse,
  personalFieldDef,
  type UserActionPrompt,
} from '@sa/shared';
import { documentFileName } from '../browser/downloads';
import type { BrowserHolder } from '../browser/holder';
import type { PromptManager } from '../chat/prompts';
import type { ConversationService } from '../conversation/service';
import {
  BridgeError,
  browserError,
  SIGN_IN_ENDED_MESSAGE,
  SignInEndedError,
  UserError,
} from '../core/errors';
import type { EventBus } from '../core/events';
import { t } from '../core/i18n';
import { type Logger, truncate } from '../core/logger';
import { errorMessage, hostOf } from '../core/util';
import type { MediaStore } from '../media/store';
import type { Biometric, BrowserPort, SignerLib, VaultPort } from '../ports';
import type { ProcedureService } from '../procedures/service';
import type { ProviderManager } from '../providers/manager';
import type { FeedbackService } from '../remote/feedback';
import type { BridgeContext, CapabilityHandlers } from './server';

/** Largest saved document `vault.document` sends to an agent (it travels base64 over the bridge). */
const MAX_READ_DOCUMENT_BYTES = 25 * 1024 * 1024;
const ONE_CERTIFICATE_BLOCK =
  'A page.withCertificate block is already open for this page: open one at a time, never nested.';

export interface BridgeHandlerDeps {
  procedures: ProcedureService;
  conversation: ConversationService;
  prompts: PromptManager;
  vault: () => VaultPort;
  browser: BrowserHolder;
  media: MediaStore;
  events: EventBus;
  providers: Pick<
    ProviderManager,
    'credentialFor' | 'refreshCredential' | 'exaKey' | 'voucherSpend'
  >;
  feedback: Pick<FeedbackService, 'search' | 'submit' | 'vote' | 'describeShared'>;
  biometric: Biometric;
  /** Filling in and writing PDFs (`vault.fillDocument`, `vault.createDocument`); without it
   *  those methods are unavailable. */
  signer?: Pick<SignerLib, 'fillPdf' | 'createPdf'>;
  /** Origins that commonly ask for a TLS client certificate (from @sa/browser). */
  certificateOrigins: readonly string[];
  logger: Logger;
  lang: () => Language;
  /** How long an "ask before use" approval covers the same credential + site (default 2 min). */
  approvalTtlMs?: number;
}

/** A personal data field's label in the app's language (the vault keeps the one it was saved with). */
export function personalLabel(key: string, lang: Language, fallback?: string): string {
  return personalFieldDef(key)?.label[lang] ?? fallback ?? key.replace(/^custom\./, '');
}

/** A ref or locator that found no single element, as the agent wrote it. */
function notFoundTarget(what: string, target: string): BridgeError {
  let shown = `the ref ${JSON.stringify(target.slice(0, 80))}`;
  if (isLocatorTarget(target)) {
    try {
      shown = describeChain(JSON.parse(target.slice(LOCATOR_PREFIX.length)));
    } catch {
      shown = 'the locator';
    }
  }
  return new BridgeError(
    'not_found',
    `${what} not found: ${shown} matches no element, or more than one. Take a new snapshot and pass a ref or a locator of that one field.`,
  );
}

function refuseHiddenKey(key: string | undefined): void {
  if (!key || !hiddenFromAgents(key)) return;
  throw new BridgeError(
    'policy_denied',
    PIN_KEY.test(key)
      ? 'PINs are secrets, not personal data: agents never ask for, save or type them. A one-time PIN goes through page.fillFromUser. The user saves the DNI PIN in the app, with their DNI, and only the paired phone gets it.'
      : `"${key}" is not available to agents.`,
  );
}

function isExpired(c: CredentialSummary): boolean {
  const validTo = c.certificate?.validTo;
  return !!validTo && Date.parse(validTo) < Date.now();
}

/**
 * Why `origin` can never be offered as a certificate site, or null when the user may be asked.
 * Real sedes are public https hosts with a domain name.
 */
function certificateSiteBlock(origin: URL): string | null {
  if (origin.protocol !== 'https:') return 'it is not https';
  const host = origin.hostname.toLowerCase();
  if (host.startsWith('[') || /^[\d.]+$/.test(host)) return 'it is an IP address';
  if (
    !host.includes('.') ||
    host === 'localhost' ||
    /\.(localhost|local|internal|test)$/.test(host)
  )
    return 'it is not a public host';
  if (host.startsWith('xn--') || host.includes('.xn--')) return 'it has non-Latin characters';
  return null;
}

/**
 * Implementations of every host-bridge method (see @sa/shared bridge.ts). Each runs for the
 * procedure identified by the caller's token. Secrets never travel back to the agent.
 */
export function createBridgeHandlers(deps: BridgeHandlerDeps): CapabilityHandlers {
  const lang = () => deps.lang();
  const approvals = new Map<string, number>();
  /** Per procedure: origins outside the official list where the user allowed certificate logins. */
  const certificateSites = new Map<string, Set<string>>();
  /** "procedureId origin" of unlisted sites the agent tried the DNI on: allowing one says DNI. */
  const dnieSiteRequests = new Set<string>();
  /** Procedures that called browser.loginClave: before the first call, no page refused a login. */
  const claveTried = new Set<string>();
  async function browserCall<T>(fn: (b: BrowserPort) => Promise<T>): Promise<T> {
    try {
      return await fn(deps.browser.get());
    } catch (err) {
      if (err instanceof BridgeError) throw err;
      throw browserError(err);
    }
  }

  /** A browser action's observation, with news of the procedure's DNI logins for the agent. */
  async function observe(
    procedureId: string,
    fn: (b: BrowserPort) => Promise<BrowserObservation>,
  ): Promise<BrowserObservation> {
    const observation = await browserCall(fn);
    const refusal = deps.browser.certificateBlocks.refusal(
      procedureId,
      observation.certificateRequested,
    );
    if (refusal) throw new BridgeError('browser_error', refusal);
    const notes = deps.browser.loginNotes(procedureId);
    return notes.length ? { ...observation, notes: [...observation.notes, ...notes] } : observation;
  }

  function vaultChanged(): void {
    deps.events.emit({ type: 'vault.changed' });
  }

  /** "Guardado en Mis datos: …" in the conversation (whoever saved it). */
  function savedNotice(agentId: string, keys: { key: string; label?: string }[]): void {
    if (keys.length === 0) return;
    const labels = keys.map((k) => personalLabel(k.key, lang(), k.label)).join(', ');
    deps.conversation.addNotice(
      'info',
      t(lang(), 'savedToVault', { labels }),
      agentId === ASSISTANT_AGENT_ID || !deps.procedures.has(agentId) ? undefined : agentId,
    );
  }

  /** The saved document an agent means by `name` (`findDocumentByName`); agents never see ids. */
  function documentNamed(name: string): DocumentMeta {
    const documents = deps.vault().listDocuments();
    const lookup = findDocumentByName(documents, name);
    if ('found' in lookup) return lookup.found;
    if ('renamed' in lookup)
      throw new BridgeError(
        'not_found',
        `No document is named "${name}" now: it was renamed to "${lookup.renamed.name}".`,
      );
    if ('ambiguous' in lookup)
      throw new BridgeError(
        'not_found',
        `"${name}" could be ${lookup.ambiguous.map((d) => `"${d.name}"`).join(' or ')}: give the whole name.`,
      );
    const names = documents.slice(0, 30).map((d) => `"${d.name}"`);
    throw new BridgeError(
      'not_found',
      names.length > 0
        ? `No document is named "${name}". Saved documents: ${names.join(', ')}.`
        : `No document is named "${name}": there are no saved documents.`,
    );
  }

  /** A saved credential the agent may use. */
  function requireCredential(id: string): CredentialSummary {
    const credential = deps.vault().getCredential(id);
    if (!credential)
      throw new BridgeError('not_found', 'No such credential. Call vault_read to list them.');
    return credential;
  }

  /** The certificate or DNI the agent named to log in or sign with. */
  function requireCertificate(id: string): CredentialSummary {
    const credential = requireCredential(id);
    if (credential.kind !== 'certificate' && credential.kind !== 'dnie')
      throw new BridgeError('bad_request', 'This credential is not a digital certificate.');
    if (credential.kind === 'certificate' && isExpired(credential))
      throw new BridgeError(
        'bad_request',
        'This certificate has expired. Tell the user to renew it.',
      );
    return credential;
  }

  /**
   * In-app confirmation for credentials set to "ask", plus Touch ID when available and a
   * `touchIdReason` is given. The DNI passes none: its phone approval and card are the second
   * factor.
   */
  async function approveCredentialUse(
    ctx: Pick<BridgeContext, 'procedureId' | 'signal'>,
    cacheKey: string,
    prompt: Omit<ConfirmPrompt, 'kind' | 'confirmKind' | 'biometric'>,
    touchIdReason?: string,
  ): Promise<void> {
    const until = approvals.get(cacheKey);
    if (until && until > Date.now()) return;
    const response: PromptResponse = await deps.prompts.ask(
      ctx.procedureId,
      {
        kind: 'confirm',
        confirmKind: 'credential',
        ...prompt,
        confirmLabel: t(lang(), 'useLabel'),
        rejectLabel: t(lang(), 'dontUseLabel'),
        biometric: touchIdReason !== undefined && deps.biometric.available(),
      },
      { signal: ctx.signal },
    );
    if (response.kind !== 'confirm' || !response.approved)
      throw new BridgeError('user_rejected', 'The user did not allow using this credential.');
    if (touchIdReason !== undefined && !(await deps.biometric.prompt(touchIdReason)))
      throw new BridgeError('user_rejected', 'The user did not confirm with Touch ID.');
    approvals.set(cacheKey, Date.now() + (deps.approvalTtlMs ?? 120_000));
  }

  /**
   * Asks the user to allow certificate logins on a site outside the official list, for this
   * procedure only. The copy is the app's: the agent's text only appears as its summary.
   */
  async function confirmCertificateSite(
    ctx: BridgeContext,
    params: { message: string; site?: string; sources?: string[] },
  ): Promise<Extract<PromptResponse, { kind: 'confirm' }>> {
    const pid = ctx.procedureId;
    const url = new URL(params.site ?? '');
    const block = certificateSiteBlock(url);
    if (block)
      throw new BridgeError(
        'policy_denied',
        `The certificate can't be presented to ${url.host} (${block})`,
      );
    if (
      credentialAllowedOn('certificate', url.origin) ||
      certificateSites.get(pid)?.has(url.origin)
    )
      return { kind: 'confirm', approved: true };
    const dnie = dnieSiteRequests.has(`${pid} ${url.origin}`);
    const response = await deps.prompts.ask(
      pid,
      {
        kind: 'confirm',
        confirmKind: 'certificate_site',
        title: t(lang(), dnie ? 'dnieSiteTitle' : 'certificateSiteTitle', {
          host: url.host,
        }).slice(0, 160),
        message: [
          t(lang(), dnie ? 'dnieSiteMessage' : 'certificateSiteMessage', { host: url.host }),
          `**${t(lang(), 'certificateSiteChecked')}** ${params.message}`,
        ]
          .join('\n\n')
          .slice(0, 2000),
        details: [
          { label: t(lang(), 'detailWebsite'), value: url.origin.slice(0, 500) },
          ...(params.sources ?? []).map((source, i) => ({
            label: `${t(lang(), 'detailSource')} ${i + 1}`,
            value: source.slice(0, 500),
          })),
        ],
        confirmLabel: t(lang(), 'allowLabel'),
        rejectLabel: t(lang(), 'dontAllowLabel'),
      },
      { signal: ctx.signal },
    );
    if (response.kind !== 'confirm') throw new BridgeError('internal', 'Unexpected response.');
    if (response.approved) {
      const sites = certificateSites.get(pid) ?? new Set<string>();
      sites.add(url.origin);
      certificateSites.set(pid, sites);
    }
    return response;
  }

  /** A field of an official Cl@ve login page; the password only into a password input. */
  async function checkClaveField(pid: string, ref: string, field: 'username' | 'password') {
    const info = await browserCall((b) => b.describeRef(pid, ref));
    if (!info) throw notFoundTarget(`The ${field} field was`, ref);
    if (!credentialAllowedOn('clave_permanente', info.frameUrl))
      throw new BridgeError(
        'policy_denied',
        `Cl@ve credentials can only be typed on official Cl@ve login pages over https. This field is on ${hostOf(info.frameUrl)}, which is not allowed.`,
      );
    if (field === 'password' && info.inputType !== 'password')
      throw new BridgeError('policy_denied', 'A password can only be typed into a password field.');
    if (field === 'username' && info.inputType === 'password')
      throw new BridgeError(
        'policy_denied',
        'The DNI/NIE goes into the username field, not the password field.',
      );
    return info;
  }

  /** The Cl@ve Permanente to log in with: the most recently used one. */
  function savedClave(): CredentialSummary | undefined {
    return deps
      .vault()
      .listCredentials()
      .filter((c) => c.kind === 'clave_permanente')
      .sort((a, b) => (b.lastUsedAt ?? b.createdAt).localeCompare(a.lastUsedAt ?? a.createdAt))[0];
  }

  /** Types one field of a saved Cl@ve Permanente, asking first when its policy says so. */
  async function fillCredential(
    ctx: BridgeContext,
    params: { ref: string; credentialId: string; field: 'username' | 'password'; submit: boolean },
  ): Promise<BrowserObservation> {
    const pid = ctx.procedureId;
    const vault = deps.vault();
    const credential = requireCredential(params.credentialId);
    const check = () => checkClaveField(pid, params.ref, params.field);
    const info = await check();
    if (credential.policy === 'ask') {
      const host = hostOf(info.frameUrl);
      await approveCredentialUse(
        ctx,
        `${pid}:${credential.id}:${host}`,
        {
          title: t(lang(), 'credentialTitle'),
          message: t(lang(), 'credentialMessage', { host }),
          details: [
            { label: t(lang(), 'detailCredential'), value: credential.label },
            { label: t(lang(), 'detailWebsite'), value: host },
          ],
        },
        t(lang(), 'touchIdClave'),
      );
      await check(); // the page may have changed while the user was deciding
    }
    const secret = await vault.getCredentialSecret(credential.id);
    if (secret.kind !== 'clave_permanente')
      throw new BridgeError('internal', 'Unexpected credential type.');
    const value = params.field === 'password' ? secret.password : secret.username;
    deps.logger.addSecret(value);
    const observation = await observe(pid, (b) =>
      b.type(pid, params.ref, value, {
        submit: params.submit,
        secret: true,
        expect: {
          frameOrigin: new URL(info.frameUrl).origin,
          inputType: params.field === 'password' ? 'password' : info.inputType,
        },
      }),
    );
    await vault.markCredentialUsed(credential.id);
    vaultChanged();
    deps.logger.info('credential typed', { procedureId: pid, field: params.field });
    return observation;
  }

  return {
    // --- prompts -----------------------------------------------------------------------------
    'prompt.confirm': async (params, ctx) => {
      const { site, sources, ...rest } = params;
      if (rest.confirmKind === 'certificate_site') return confirmCertificateSite(ctx, params);
      const prompt: ConfirmPrompt = { kind: 'confirm', ...rest };
      const response = await deps.prompts.ask(ctx.procedureId, prompt, { signal: ctx.signal });
      if (response.kind !== 'confirm') throw new BridgeError('internal', 'Unexpected response.');
      return response;
    },

    'prompt.userAction': async (params, ctx) => {
      const pid = ctx.procedureId;
      const { attachScreenshot, ...rest } = params;
      const browser = deps.browser.current();
      let imageId: string | undefined;
      // A captcha always shows its page: the user can type what they read there.
      if ((attachScreenshot || rest.actionKind === 'captcha') && browser?.isOpen(pid)) {
        try {
          const shot = await browser.screenshot(pid);
          imageId = await deps.media.save(pid, shot.data, shot.mimeType);
        } catch (err) {
          deps.logger.warn('screenshot for user action failed', { error: errorMessage(err) });
        }
      }
      const prompt: UserActionPrompt = {
        kind: 'user_action',
        ...rest,
        showBrowser: rest.showBrowser && rest.actionKind !== 'offline' && !!browser?.isOpen(pid),
        ...(imageId ? { imageId } : {}),
      };
      const pending = deps.prompts.ask(pid, prompt, { signal: ctx.signal });
      try {
        const response = await pending;
        if (response.kind !== 'user_action')
          throw new BridgeError('internal', 'Unexpected response.');
        return response;
      } finally {
        await deps.browser
          .hideAfterHelp(pid)
          .catch((err) =>
            deps.logger.warn('could not hide the browser', { error: errorMessage(err) }),
          );
      }
    },

    'prompt.credential': async (params, ctx) => {
      if (params.credential === 'clave_permanente')
        throw new BridgeError(
          'bad_request',
          'Log in with page.loginClave: it asks the user for their Cl@ve Permanente when none is saved.',
        );
      const prompt: CredentialPrompt = { kind: 'credential', ...params };
      const response = await deps.prompts.ask(ctx.procedureId, prompt, { signal: ctx.signal });
      if (response.kind !== 'credential') throw new BridgeError('internal', 'Unexpected response.');
      const credential = response.credentialId
        ? deps.vault().getCredential(response.credentialId)
        : undefined;
      return credential?.kind === params.credential
        ? { kind: 'credential', credentialId: credential.id }
        : { kind: 'credential' };
    },

    'prompt.phoneCall': async (params, ctx) => {
      const prompt: PhoneCallPrompt = { kind: 'phone_call', ...params };
      const response = await deps.prompts.ask(ctx.procedureId, prompt, { signal: ctx.signal });
      if (response.kind !== 'phone_call') throw new BridgeError('internal', 'Unexpected response.');
      return response;
    },

    // --- vault -------------------------------------------------------------------------------
    'vault.read': async (params) => {
      const vault = deps.vault();
      const keys = params.keys ? new Set(params.keys) : undefined;
      return {
        personal: vault
          .listPersonal()
          .filter((p) => (!keys || keys.has(p.key)) && !hiddenFromAgents(p.key))
          .map((p) => {
            // A select's value is a code (POL): its label is what a form wants (Polonia).
            const shown = personalFieldDef(p.key)?.options?.find((o) => o.value === p.value)?.label[
              lang()
            ];
            return { key: p.key, label: p.label, value: p.value, ...(shown ? { shown } : {}) };
          }),
        documents: vault.listDocuments().map((d) => ({
          name: d.name,
          mimeType: d.mimeType,
          createdAt: d.createdAt,
        })),
        credentials: vault.listCredentials().map((c) => ({
          id: c.id,
          kind: c.kind,
          label: c.label,
          policy: c.policy,
          ...(c.usernameHint ? { usernameHint: c.usernameHint } : {}),
          ...(c.certificate
            ? {
                certificate: {
                  ...(c.certificate.holderName ? { holderName: c.certificate.holderName } : {}),
                  issuer: c.certificate.issuer,
                  validTo: c.certificate.validTo,
                },
              }
            : {}),
        })),
      };
    },

    'vault.save': async (params, ctx) => {
      for (const item of params.items) refuseHiddenKey(item.key);
      const items = params.items.map((i) => ({
        ...i,
        ...(i.key.startsWith('custom.') && !i.label ? { label: i.key.slice(7) } : {}),
      }));
      try {
        await deps.vault().setPersonal(items, 'agent');
      } catch (err) {
        throw new BridgeError('bad_request', truncate(errorMessage(err), 300));
      }
      vaultChanged();
      savedNotice(ctx.procedureId, items);
      return { saved: items.map((i) => i.key) };
    },

    'vault.documents': async () => ({
      documents: deps
        .vault()
        .listDocuments()
        .map((d) => ({
          id: d.id,
          name: d.name,
          ...(d.previousNames ? { previousNames: d.previousNames } : {}),
        })),
    }),
    'vault.document': async (params) => {
      const vault = deps.vault();
      const meta = documentNamed(params.document);
      if (meta.size > MAX_READ_DOCUMENT_BYTES)
        throw new BridgeError('bad_request', 'The document is too large to read (max 25 MB).');
      const bytes = await vault.readDocument(meta.id);
      return {
        name: meta.name,
        mimeType: meta.mimeType,
        dataBase64: Buffer.from(bytes).toString('base64'),
      };
    },
    'vault.renameDocument': async (params) => {
      const vault = deps.vault();
      const meta = documentNamed(params.document);
      let renamed: { id: string; name: string };
      try {
        renamed = await vault.renameDocument(meta.id, documentFileName(params.name, meta.name));
      } catch (err) {
        throw new BridgeError('bad_request', truncate(errorMessage(err), 300));
      }
      vaultChanged();
      return { name: renamed.name };
    },

    'vault.fillDocument': async (params, ctx) => {
      const vault = deps.vault();
      const meta = documentNamed(params.document);
      if (!deps.signer) throw new BridgeError('unavailable', 'Filling in PDFs is not available.');
      if (meta.mimeType !== 'application/pdf')
        throw new BridgeError('bad_request', 'Only PDF documents can be filled in.');
      // A copy filled in earlier is filled in again from its blank, so every call has all values.
      const blank = meta.filledFrom ? vault.getDocument(meta.filledFrom) : meta;
      if (!blank)
        throw new BridgeError(
          'bad_request',
          'The blank form this copy was filled in from is no longer in the documents.',
        );
      if (meta.filledFrom && meta.signedAt)
        throw new BridgeError(
          'bad_request',
          'This copy is signed: filling it in again would remove the signature.',
        );
      let filled: Awaited<ReturnType<SignerLib['fillPdf']>>;
      try {
        filled = await deps.signer.fillPdf(await vault.readDocument(blank.id), params.values);
      } catch (err) {
        if (err instanceof Error && err.name === 'FillError')
          throw new BridgeError('bad_request', truncate(err.message, 300));
        throw err;
      }
      let saved: { id: string; name: string };
      if (meta.filledFrom) {
        saved = await vault.replaceDocument(meta.id, filled.pdf);
        if (params.name)
          saved = await vault.renameDocument(meta.id, documentFileName(params.name, meta.name));
      } else {
        const base = blank.name.replace(/\.pdf$/i, '');
        const name = documentFileName(
          params.name ?? t(lang(), 'filledDocumentName', { name: base }),
          blank.name,
        );
        // A copy of this blank with that name is a draft the agent filled earlier: replace it.
        // Never a document the agent didn't fill from this blank (the user's own).
        const draft = vault
          .listDocuments()
          .find((d) => d.name.normalize('NFC') === name.normalize('NFC'));
        if (draft && (draft.filledFrom !== blank.id || draft.signedAt))
          throw new BridgeError(
            'bad_request',
            `"${draft.name}" is already in the documents and is not an unsigned copy filled in from "${blank.name}": give the copy another name.`,
          );
        saved = draft
          ? await vault.replaceDocument(draft.id, filled.pdf)
          : await vault.addDocument({
              name,
              mimeType: 'application/pdf',
              source: 'agent',
              bytes: filled.pdf,
              procedureId: ctx.procedureId,
              filledFrom: blank.id,
            });
      }
      vaultChanged();
      return {
        name: saved.name,
        pages: filled.pages,
        placements: filled.placements,
        warnings: filled.warnings,
      };
    },

    'vault.createDocument': async (params, ctx) => {
      if (!deps.signer) throw new BridgeError('unavailable', 'Writing PDFs is not available.');
      const name = documentFileName(params.name, 'document.pdf');
      let created: Awaited<ReturnType<SignerLib['createPdf']>>;
      try {
        created = await deps.signer.createPdf(params.markdown, name.replace(/\.pdf$/i, ''));
      } catch (err) {
        throw new BridgeError('bad_request', truncate(errorMessage(err), 300));
      }
      const saved = await deps.vault().addDocument({
        name,
        mimeType: 'application/pdf',
        source: 'agent',
        bytes: created.pdf,
        procedureId: ctx.procedureId,
      });
      vaultChanged();
      return { name: saved.name, pages: created.pages };
    },

    'vault.signDocument': async (params, ctx) => {
      const meta = documentNamed(params.document);
      if (meta.mimeType !== 'application/pdf') {
        throw new BridgeError('bad_request', 'Only PDF documents can be signed.');
      }
      const credential = requireCertificate(params.credentialId);
      try {
        const signed = await deps.browser.signDocument(
          ctx.procedureId,
          meta.id,
          credential.id,
          ctx.signal,
        );
        return { name: signed.name, signed: true };
      } catch (err) {
        if (err instanceof UserError && err.code === 'cancelled') {
          return { name: meta.name, signed: false };
        }
        throw new BridgeError('bad_request', truncate(errorMessage(err), 300));
      }
    },

    // --- downloads ---------------------------------------------------------------------------
    'downloads.save': async (params, ctx) => {
      let saved: { id: string; name: string } | undefined;
      try {
        saved = await deps.browser.saveDownload(ctx.procedureId, params.downloadId, params.name);
      } catch (err) {
        throw new BridgeError('bad_request', truncate(errorMessage(err), 300));
      }
      if (!saved)
        throw new BridgeError(
          'not_found',
          'No such download in this procedure (it may be saved already). Use a downloadId from a browser result.',
        );
      return { name: saved.name };
    },
    'downloads.list': async (_params, ctx) => ({
      downloads: deps.browser.downloads
        .list(ctx.procedureId)
        .map((d) => ({ downloadId: d.id, name: d.name, mimeType: d.mimeType })),
    }),

    // --- browser -----------------------------------------------------------------------------
    'browser.open': async (params, ctx) => {
      const protocol = new URL(params.url).protocol;
      if (protocol !== 'https:' && protocol !== 'http:')
        throw new BridgeError('policy_denied', 'Only http(s) pages can be opened.');
      return observe(ctx.procedureId, (b) =>
        b.open(ctx.procedureId, params.url, { newTab: params.newTab }),
      );
    },
    'browser.snapshot': async (_params, ctx) =>
      observe(ctx.procedureId, (b) => b.snapshot(ctx.procedureId)),
    'browser.click': async (params, ctx) =>
      observe(ctx.procedureId, (b) => b.click(ctx.procedureId, params.ref)),
    'browser.type': async (params, ctx) =>
      observe(ctx.procedureId, (b) =>
        b.type(ctx.procedureId, params.ref, params.text, { submit: params.submit }),
      ),
    'browser.fillFromVault': async (params, ctx) => {
      refuseHiddenKey(params.key);
      const item = deps.vault().getPersonal(params.key);
      if (!item)
        throw new BridgeError('not_found', `No personal data saved under "${params.key}".`);
      return observe(ctx.procedureId, (b) =>
        b.type(ctx.procedureId, params.ref, item.value, { submit: params.submit }),
      );
    },
    'browser.loginClave': async (params, ctx) => {
      const pid = ctx.procedureId;
      // Check the page before asking the user anything.
      for (const [ref, field] of [
        [params.usernameRef, 'username'],
        [params.passwordRef, 'password'],
      ] as const)
        await checkClaveField(pid, ref, field);
      // Models send rejected: true on their first call too: that would interrupt the user for a
      // password that no page refused, so the first call types the saved one.
      const rejected = params.rejected && claveTried.has(pid);
      claveTried.add(pid);
      let credentialId = savedClave()?.id;
      if (!credentialId || rejected) {
        const replaceId = rejected ? credentialId : undefined;
        const prompt: CredentialPrompt = {
          kind: 'credential',
          credential: 'clave_permanente',
          title: t(lang(), replaceId ? 'claveRejectedTitle' : 'claveMissingTitle'),
          message: (
            params.message ?? t(lang(), replaceId ? 'claveRejectedMessage' : 'claveMissingMessage')
          ).slice(0, 2000),
          ...(replaceId ? { replaceId } : {}),
        };
        const response = await deps.prompts.ask(pid, prompt, { signal: ctx.signal });
        const added =
          response.kind === 'credential' && response.credentialId
            ? deps.vault().getCredential(response.credentialId)
            : undefined;
        if (added?.kind !== 'clave_permanente')
          throw new BridgeError(
            'user_rejected',
            replaceId
              ? 'The user did not correct their Cl@ve Permanente. Do not retry it: ask which other supported method they can use.'
              : 'The user has no Cl@ve Permanente. Ask which other supported method they can use.',
          );
        credentialId = added.id;
      }
      await fillCredential(ctx, {
        ref: params.usernameRef,
        credentialId,
        field: 'username',
        submit: false,
      });
      return fillCredential(ctx, {
        ref: params.passwordRef,
        credentialId,
        field: 'password',
        submit: true,
      });
    },
    'browser.fillFromUser': async (params, ctx) => {
      const pid = ctx.procedureId;
      const info = await browserCall((b) => b.describeRef(pid, params.ref));
      if (!info) throw notFoundTarget('The field was', params.ref);
      // The Cl@ve Permanente password is never asked on its own: the app's form takes the DNI/NIE
      // and the password together, into the vault.
      if (info.inputType === 'password' && credentialAllowedOn('clave_permanente', info.frameUrl))
        throw new BridgeError(
          'policy_denied',
          "This is the Cl@ve Permanente password: never ask the user for it. Log in with page.loginClave: it types the saved Cl@ve Permanente, or asks the user for it in the app's own form.",
        );
      const host = hostOf(info.frameUrl);
      const note = t(lang(), 'fillFromUserNote', { host });
      const message = params.message ? `${params.message}\n\n${note}` : note;
      const response = await deps.prompts.ask(
        pid,
        {
          kind: 'form',
          title: params.title,
          message: message.slice(0, 2000),
          fields: [{ key: 'value', label: params.label, type: 'secret', required: true }],
          allowDismiss: false,
        },
        { signal: ctx.signal },
      );
      // The transcript stores this response redacted (secret field); the value only goes to
      // the page.
      const value =
        response.kind === 'form' && !response.dismissed ? response.values?.value : undefined;
      if (typeof value !== 'string' || value.length === 0)
        throw new BridgeError('user_rejected', 'The user did not provide the value.');
      deps.logger.addSecret(value);
      return observe(pid, (b) =>
        b.type(pid, params.ref, value, {
          submit: params.submit,
          secret: true,
          expect: { frameOrigin: new URL(info.frameUrl).origin, inputType: info.inputType },
        }),
      );
    },
    'browser.select': async (params, ctx) =>
      observe(ctx.procedureId, (b) => b.select(ctx.procedureId, params.ref, params.values)),
    'browser.check': async (params, ctx) =>
      observe(ctx.procedureId, (b) => b.check(ctx.procedureId, params.ref, params.checked)),
    'browser.press': async (params, ctx) =>
      observe(ctx.procedureId, (b) => b.press(ctx.procedureId, params.key)),
    'browser.wait': async (params, ctx) =>
      observe(ctx.procedureId, (b) =>
        b.wait(ctx.procedureId, {
          ...(params.text !== undefined ? { text: params.text } : {}),
          ...(params.textGone !== undefined ? { textGone: params.textGone } : {}),
          ...(params.seconds !== undefined ? { seconds: params.seconds } : {}),
        }),
      ),
    'browser.back': async (params, ctx) =>
      observe(ctx.procedureId, (b) => b.back(ctx.procedureId, params.forward ? 'forward' : 'back')),
    'browser.tabs': async (params, ctx) => ({
      tabs: await browserCall((b) => b.tabs(ctx.procedureId, params.action, params.index)),
    }),
    'browser.dialog': async (_params, ctx) => ({
      dialog: await browserCall((b) => b.dialog(ctx.procedureId)),
    }),
    'browser.answerDialog': async (params, ctx) =>
      observe(ctx.procedureId, (b) => b.answerDialog(ctx.procedureId, params.accept, params.text)),
    'browser.screenshot': async (params, ctx) => {
      const shot = await browserCall((b) =>
        b.screenshot(ctx.procedureId, {
          fullPage: params.fullPage,
          ...(params.target ? { target: params.target } : {}),
        }),
      );
      return { mimeType: shot.mimeType, dataBase64: shot.data.toString('base64') };
    },
    'browser.upload': async (params, ctx) => {
      const vault = deps.vault();
      const files: { name: string; mimeType: string; buffer: Buffer }[] = [];
      for (const name of params.documents) {
        const meta = documentNamed(name);
        files.push({
          name: meta.name,
          mimeType: meta.mimeType,
          buffer: Buffer.from(await vault.readDocument(meta.id)),
        });
      }
      if (params.drop)
        return observe(ctx.procedureId, (b) =>
          b.drop(ctx.procedureId, params.ref, {
            files,
            ...(params.data ? { data: params.data } : {}),
          }),
        );
      if (!files.length) throw new BridgeError('bad_request', 'Name the documents to upload.');
      return observe(ctx.procedureId, (b) => b.upload(ctx.procedureId, params.ref, files));
    },
    'browser.useCertificate': async (params, ctx) => {
      const blocks = deps.browser.certificateBlocks;
      if (blocks.current(ctx.procedureId)) throw new BridgeError('conflict', ONE_CERTIFICATE_BLOCK);
      const pid = ctx.procedureId;
      const credential = requireCertificate(params.credentialId);
      const requested: string[] = [];
      for (const raw of params.origins ?? []) {
        const url = new URL(raw);
        const allowed =
          credentialAllowedOn('certificate', url.origin) ||
          certificateSites.get(pid)?.has(url.origin);
        if (!allowed) {
          const block = certificateSiteBlock(url);
          if (!block && credential.kind === 'dnie') dnieSiteRequests.add(`${pid} ${url.origin}`);
          throw new BridgeError(
            'policy_denied',
            block
              ? `The certificate can only be presented to official sites over https, and ${url.host} can't be one (${block})`
              : `${url.host} is not on the app's list of official sites. Only a TLS client-certificate login needs origins: when the site signs or logs in through AutoFirma, call page.withCertificate({ credentialId }, …) without origins. For a TLS login, the user can allow the site, but first triple-check that it really is the official sede of the administration this procedure needs: with your research tools, find at least 3 independent official sources (e.g. the administration's own website, its diputación or the administration directory at administracion.gob.es) that link to this exact host for this procedure. Watch for look-alike addresses. If it checks out, call confirm_action with confirmKind "certificate_site", site "${url.origin}", sources (those URLs) and a message summarising what you checked, then call page.withCertificate again. If it doesn't check out, don't ask the user to allow it: tell them what you found`,
          );
        }
        requested.push(url.origin);
      }
      // Without the sidecar the block still serves AutoFirma signatures and logins.
      const tls = deps.browser.certificateLoginsAvailable();
      if (!tls && requested.length)
        throw new BridgeError(
          'browser_error',
          'Certificate logins are unavailable: sa-sidecar is missing or could not start. Use another login method or install the bundled helper.',
        );
      const origins = tls ? [...new Set([...deps.certificateOrigins, ...requested])] : [];
      const block = blocks.open(pid, credential.id, origins.length > 0, params.runId);
      if (!block) throw new BridgeError('conflict', ONE_CERTIFICATE_BLOCK);
      if (!block.tls) return { blockId: block.id, enabled: false, origins };
      // The DNI's consent is its approval on the phone.
      const consent =
        credential.policy === 'ask' && credential.kind !== 'dnie'
          ? (host: string, signal: AbortSignal) =>
              approveCredentialUse(
                { procedureId: pid, signal },
                `${pid}:${credential.id}:${origins.join(',')}`,
                {
                  title: t(lang(), 'certificateTitle'),
                  message: t(lang(), 'certificateMessage'),
                  details: [
                    {
                      label: t(lang(), 'detailCertificate'),
                      value: (credential.certificate?.holderName ?? credential.label).slice(0, 500),
                    },
                    { label: t(lang(), 'detailWebsite'), value: host.slice(0, 500) },
                  ],
                },
                t(lang(), 'touchIdCertificate'),
              )
          : undefined;
      try {
        await browserCall((b) =>
          b.useClientCertificate(pid, {
            origins,
            identity: deps.browser.certificateIdentity(block, credential, {
              origins,
              ...(consent ? { consent } : {}),
            }),
          }),
        );
      } catch (err) {
        blocks.drop(block.id);
        throw err;
      }
      return { blockId: block.id, enabled: true, origins };
    },
    'browser.endCertificate': async (params) => ({
      ended: await deps.browser.certificateBlocks.close(params.blockId),
    }),
    'browser.close': async (_params, ctx) => {
      try {
        await deps.browser.close(ctx.procedureId);
      } catch (err) {
        throw new BridgeError('browser_error', truncate(errorMessage(err), 500));
      }
      return { closed: true };
    },
    'browser.reopenHeaded': async (_params, ctx) =>
      observe(ctx.procedureId, () => deps.browser.reopenHeaded(ctx.procedureId)),

    // --- feedback --------------------------------------------------------------
    'feedback.search': async (params) => deps.feedback.search(params),
    'feedback.vote': async (params) => deps.feedback.vote(params),
    'feedback.submit': async (params, ctx) => {
      const { result, shared } = await deps.feedback.submit(params);
      if (shared)
        deps.procedures.addNotice(ctx.procedureId, 'info', deps.feedback.describeShared(shared));
      return result;
    },

    // --- agent host internals --------------------------------------------------------------
    'agent.credential': async (params) => ({
      credential: await deps.providers.credentialFor(params.providerId),
    }),
    'agent.refreshCredential': async (params) => {
      try {
        return { credential: await deps.providers.refreshCredential(params.providerId) };
      } catch (err) {
        deps.logger.warn('credential refresh failed', { error: errorMessage(err) });
        if (err instanceof SignInEndedError) {
          throw new BridgeError('unavailable', SIGN_IN_ENDED_MESSAGE);
        }
        // Most likely OpenAI didn't answer: the reason (a 504, no connection) is what tells the
        // user what happened, and the next run asks again.
        throw new BridgeError(
          'unavailable',
          `Could not renew the sign-in (${truncate(errorMessage(err), 300)}). Try again later.`,
        );
      }
    },
    'agent.exaKey': async () => ({ key: (await deps.providers.exaKey()) ?? null }),
    'agent.voucherSpend': async (params) => {
      deps.providers.voucherSpend(params);
      return {};
    },
  };
}
