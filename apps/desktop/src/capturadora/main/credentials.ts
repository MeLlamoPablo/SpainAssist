/**
 * Mis credenciales of the Capturadora: the certificates the person can use in the captured
 * procedure. `.p12`/`.pfx` files they add (kept in the app's folder, the password encrypted with
 * the OS, `safeStorage`) and the certificates with a private key in the OS store (the Windows
 * store of the current user, the macOS keychain), whose keys never leave it.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type CertificateInfo, issuerName, type SigningKey } from '@sa/shared';
import type { RemoteKey, SidecarIdentity } from '@sa/sidecar';
import { certificateInfo, openP12 } from '@sa/signer';
import type { Logger } from '../../main/core/logger';
import { FNMT_AUTHORITIES } from '../../main/fnmt/authorities';
import { OsCertificates } from '../../main/os-certificates/service';
import type { OsKeyStore } from '../../main/os-certificates/store';

export interface CredentialView {
  id: string;
  source: 'file' | 'system';
  holder: string;
  issuer: string;
  validTo: string;
  expired: boolean;
}

interface StoredFile {
  id: string;
  file: string;
  /** The password, encrypted with `seal`. */
  sealed: string;
  info: CertificateInfo;
}

export interface Sealer {
  seal(text: string): string;
  open(sealed: string): string;
}

export class Credentials {
  private files: StoredFile[] = [];
  private readonly os?: OsCertificates;

  constructor(
    private readonly dir: string,
    private readonly sealer: Sealer,
    private readonly logger: Logger,
    store?: OsKeyStore,
  ) {
    if (store)
      this.os = new OsCertificates({
        store,
        authorities: FNMT_AUTHORITIES,
        certificateInfo: (der) => certificateInfo(der),
        logger,
        anyIssuer: true,
      });
  }

  private get index(): string {
    return path.join(this.dir, 'credentials.json');
  }

  async load(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    try {
      this.files = JSON.parse(await fs.readFile(this.index, 'utf8')) as StoredFile[];
    } catch {
      this.files = [];
    }
    await this.os?.refresh();
  }

  private async save(): Promise<void> {
    await fs.writeFile(this.index, JSON.stringify(this.files, null, 2), { mode: 0o600 });
  }

  async refresh(): Promise<void> {
    await this.os?.refresh();
  }

  list(): CredentialView[] {
    const now = Date.now();
    const view = (id: string, source: CredentialView['source'], info: CertificateInfo) => ({
      id,
      source,
      holder: info.holderName ?? info.subject,
      issuer: issuerName(info.issuer),
      validTo: info.validTo,
      expired: Date.parse(info.validTo) < now,
    });
    return [
      ...this.files.map((f) => view(f.id, 'file', f.info)),
      ...(this.os?.list() ?? []).flatMap((c) =>
        c.certificate ? [view(c.id, 'system', c.certificate)] : [],
      ),
    ];
  }

  describe(id: string): string {
    const c = this.list().find((x) => x.id === id);
    return c ? `${c.holder}, de ${c.issuer}, válido hasta ${c.validTo.slice(0, 10)}` : id;
  }

  /** Adds a `.p12`/`.pfx`; throws with a message for the person when the password is wrong. */
  async add(p12: Uint8Array, passphrase: string): Promise<CredentialView> {
    let info: CertificateInfo;
    try {
      info = openP12(p12, passphrase).info;
    } catch (err) {
      throw new Error(
        `No se pudo abrir el certificado: ¿es correcta la contraseña? (${(err as Error).message})`,
      );
    }
    const existing = this.files.find((f) => f.info.fingerprint === info.fingerprint);
    if (existing) await this.remove(existing.id);
    const id = `file-${randomUUID()}`;
    const file = path.join(this.dir, `${id}.p12`);
    await fs.writeFile(file, p12, { mode: 0o600 });
    this.files.push({ id, file, sealed: this.sealer.seal(passphrase), info });
    await this.save();
    this.logger.info('certificate added', { id });
    const added = this.list().find((c) => c.id === id);
    if (!added) throw new Error('The certificate was not added');
    return added;
  }

  async remove(id: string): Promise<void> {
    const file = this.files.find((f) => f.id === id);
    if (!file) return;
    this.files = this.files.filter((f) => f.id !== id);
    await fs.rm(file.file, { force: true });
    await this.save();
  }

  private async openFile(id: string): Promise<{ p12: Buffer; passphrase: string }> {
    const file = this.files.find((f) => f.id === id);
    if (!file) throw new Error('Ese certificado ya no está en Mis credenciales');
    const passphrase = this.sealer.open(file.sealed);
    this.logger.addSecret(passphrase);
    return { p12: await fs.readFile(file.file), passphrase };
  }

  /** The certificate of TLS logins; `consent` runs before the key is used. */
  identity(id: string, consent: (host: string) => Promise<void>): SidecarIdentity {
    if (!id.startsWith('file-')) {
      if (!this.os) throw new Error('No system certificates on this computer');
      const identity = this.os.sidecarIdentity(id);
      const key = identity.key as RemoteKey;
      return {
        ...identity,
        key: {
          prepare: async (host, signal) => {
            await consent(host);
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
          await consent(host);
          const { p12, passphrase } = await this.openFile(id);
          const identity = openP12(p12, passphrase);
          return { chain: identity.chainDer, key: identity.privateKey };
        },
        sign: async () => {
          throw new Error('The certificate was not approved.');
        },
      },
    };
  }

  /** The key of one AutoFirma signature. */
  async signingKey(id: string): Promise<SigningKey> {
    if (!id.startsWith('file-')) {
      if (!this.os) throw new Error('No system certificates on this computer');
      return this.os.signingKey(id);
    }
    const { p12, passphrase } = await this.openFile(id);
    return { kind: 'p12', credentialId: id, p12, passphrase };
  }
}
