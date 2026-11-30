/**
 * Mis credenciales of the Capturadora: Spain Assist's own vault and certificate stack, so the
 * renderer can use its components (`window.sa`, the `vault.*` calls below). Certificates are
 * `.p12` files in an encrypted vault (`@sa/vault`, key in the OS's safeStorage) and the FNMT
 * certificates of the OS store (`withOsCertificates`), exactly as in the app.
 */
import { X509Certificate } from 'node:crypto';
import type { CredentialSummary, SigningKey } from '@sa/shared';
import { type RemoteKey, SidecarError, type SidecarIdentity } from '@sa/sidecar';
import { openP12 } from '@sa/signer';
import { certificateInfo, Vault } from '@sa/vault';
import type { EventBus } from '../../main/core/events';
import type { Logger } from '../../main/core/logger';
import { FNMT_AUTHORITIES } from '../../main/fnmt/authorities';
import { OsCertificates } from '../../main/os-certificates/service';
import type { OsKeyStore } from '../../main/os-certificates/store';
import { withOsCertificates } from '../../main/os-certificates/vault';
import type { Biometric, VaultPort } from '../../main/ports';
import type { ChooseSavePath } from '../../main/vault/certificate-export';
import { createSafeStorageKeyProvider, type SafeStorageLike } from '../../main/vault/keyProvider';
import { VaultService } from '../../main/vault/service';

export interface CertificatesOptions {
  vaultDir: string;
  tmpDir: string;
  downloadsDir: string;
  safeStorage: SafeStorageLike;
  store?: OsKeyStore;
  biometric: Biometric;
  events: EventBus;
  logger: Logger;
  openPath(path: string): Promise<string>;
  openSystemCertificates?(): Promise<void>;
  chooseSavePath: ChooseSavePath;
}

export class Certificates {
  private constructor(
    readonly service: VaultService,
    private readonly vault: VaultPort,
    private readonly os: OsCertificates | undefined,
    private readonly events: EventBus,
    private readonly logger: Logger,
  ) {}

  static async open(o: CertificatesOptions): Promise<Certificates> {
    const keys = await createSafeStorageKeyProvider(o.safeStorage, process.platform, o.logger);
    const own: VaultPort = await Vault.open(o.vaultDir, keys);
    const os = o.store
      ? new OsCertificates({
          store: o.store,
          authorities: FNMT_AUTHORITIES,
          certificateInfo: (der) => certificateInfo(new X509Certificate(der)),
          logger: o.logger.child('os-certificates'),
        })
      : undefined;
    await os?.refresh();
    const vault = os ? withOsCertificates(own, os) : own;
    const service = new VaultService({
      vault,
      events: o.events,
      logger: o.logger.child('vault'),
      biometric: o.biometric,
      tmpDir: o.tmpDir,
      downloadsDir: o.downloadsDir,
      openPath: o.openPath,
      ...(o.openSystemCertificates ? { openSystemCertificates: o.openSystemCertificates } : {}),
      lang: () => 'es',
      chooseSavePath: o.chooseSavePath,
      ...(os ? { osCertificates: os } : {}),
    });
    return new Certificates(service, vault, os, o.events, o.logger);
  }

  /** The renderer's `vault.*` calls that Mis credenciales' certificate components make. */
  handle(method: string, args: unknown[]): Promise<unknown> | unknown {
    const s = this.service;
    const [a, b] = args as [never, never];
    switch (method) {
      case 'vault.overview':
        return s.overview();
      case 'vault.addCertificate':
        return s.addCertificate(a);
      case 'vault.deleteCredential':
        return s.deleteCredential(a);
      case 'vault.setCredentialPolicy':
        return s.setCredentialPolicy(a, b);
      case 'vault.openSystemCertificates':
        return s.openSystemCertificates();
      case 'vault.exportCertificate':
        return s.exportCertificate(a, b);
      case 'vault.moveCertificateToSystem':
        return s.moveCertificateToSystem(a);
      default:
        throw new Error(`${method} is not available in the Capturadora`);
    }
  }

  /** Certificates in date. */
  usable(): CredentialSummary[] {
    const now = Date.now();
    return this.vault
      .listCredentials()
      .filter(
        (c) =>
          c.kind === 'certificate' && !(c.certificate && Date.parse(c.certificate.validTo) < now),
      );
  }

  get(id: string): CredentialSummary | undefined {
    return this.vault.listCredentials().find((c) => c.id === id);
  }

  describe(c: CredentialSummary): string {
    const info = c.certificate;
    if (!info) return c.label;
    return `${info.holderName ?? c.label}, válido hasta el ${new Date(info.validTo).toLocaleDateString('es-ES')}`;
  }

  private async used(id: string): Promise<void> {
    await this.vault.markCredentialUsed(id).catch(() => {});
    this.events.emit({ type: 'vault.changed' });
  }

  /**
   * The certificate of TLS logins. `consent` runs once, before the key is first used (as the
   * app's consent card does); a "no" stays a "no".
   */
  identity(id: string, consent: (host: string) => Promise<void>): SidecarIdentity {
    let consented: Promise<void> | undefined;
    const ask = (host: string) => {
      consented ??= consent(host).then(
        () => this.used(id),
        (err) => {
          throw new SidecarError('declined', (err as Error).message);
        },
      );
      return consented;
    };
    const credential = this.get(id);
    if (credential?.external) {
      if (!this.os) throw new Error('No system certificates on this computer');
      const identity = this.os.sidecarIdentity(id);
      const key = identity.key as RemoteKey;
      return {
        ...identity,
        key: {
          prepare: async (host, signal) => {
            await ask(host);
            return key.prepare(host, signal);
          },
          sign: key.sign,
        },
      };
    }
    return {
      id,
      maxConns: 6,
      key: {
        prepare: async (host) => {
          await ask(host);
          const secret = await this.vault.getCredentialSecret(id);
          if (secret.kind !== 'certificate') throw new Error('Unexpected credential type');
          this.logger.addSecret(secret.passphrase);
          const p12 = openP12(secret.p12, secret.passphrase);
          return { chain: p12.chainDer, key: p12.privateKey };
        },
        sign: async () => {
          throw new SidecarError('unavailable', 'The certificate was not approved.');
        },
      },
    };
  }

  /** The key of one AutoFirma signature (already approved by the person). */
  async signingKey(id: string): Promise<SigningKey | null> {
    const credential = this.get(id);
    if (!credential) return null;
    await this.used(id);
    if (credential.external) return this.os?.signingKey(id) ?? null;
    const secret = await this.vault.getCredentialSecret(id);
    if (secret.kind !== 'certificate') return null;
    this.logger.addSecret(secret.passphrase);
    return { kind: 'p12', credentialId: id, p12: secret.p12, passphrase: secret.passphrase };
  }
}
