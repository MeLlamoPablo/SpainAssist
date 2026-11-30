import type { VaultOverview } from '@sa/shared';
import { FileKey, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '../../renderer/src/components/ui/button';
import {
  AddCard,
  CertificateCard,
  CertificateDialog,
  useCertificateDrop,
} from '../../renderer/src/features/vault/CredentialsSection';
import { vaultDict } from '../../renderer/src/features/vault/i18n';
import { useT } from '../../renderer/src/i18n';
import { capturadora } from './capturadora';

/**
 * Mis credenciales' certificates, with Spain Assist's own components and flow (the
 * "Certificates" part of `CredentialsSection`): the vault's .p12 files and the system's FNMT
 * certificates, added by dropping a file or choosing one.
 */
export function Certificates({ overview }: { overview: VaultOverview }) {
  const t = useT(vaultDict);
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const openDialog = (dropped: File | null) => {
    setFile(dropped);
    setOpen(true);
  };
  const drop = useCertificateDrop(openDialog);
  useEffect(
    () =>
      capturadora.onAddCertificate(() => {
        setFile(null);
        setOpen(true);
      }),
    [],
  );
  const certs = overview.credentials.filter((c) => c.kind === 'certificate');
  const biometric = overview.storage.biometricAvailable;
  return (
    <div className="flex flex-col gap-4">
      {certs.map((cert) => (
        <CertificateCard key={cert.id} credential={cert} biometric={biometric} />
      ))}
      {certs.length === 0 ? (
        <AddCard
          icon={FileKey}
          title={t.credentials.cert.title}
          body={t.credentials.cert.what}
          drop={drop}
          action={
            <Button variant="secondary" icon={Plus} onClick={() => openDialog(null)}>
              {t.credentials.cert.add}
            </Button>
          }
        />
      ) : (
        <div>
          <Button variant="ghost" icon={Plus} onClick={() => openDialog(null)}>
            {t.credentials.cert.another}
          </Button>
        </div>
      )}
      <CertificateDialog
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) void capturadora.addCertificateClosed();
        }}
        initialFile={file}
      />
    </div>
  );
}
