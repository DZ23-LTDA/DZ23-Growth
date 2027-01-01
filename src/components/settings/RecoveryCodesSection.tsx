import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { SettingsSection } from "@/components/common/SettingsSection";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { AccountSecurityApiClient, type RecoveryCodesStatus } from "@/services/auth/account-security-api-client";
import { passkeyErrorMessage } from "@/services/auth/passkey-errors";

const FEW = 3;

function download(codes: string[]) {
  const url = URL.createObjectURL(new Blob([`Códigos de recuperação DZ23\n\n${codes.join("\n")}\n`], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "dz23-codigos-de-recuperacao.txt";
  link.click();
  URL.revokeObjectURL(url);
}

export function RecoveryCodesSection() {
  const companyZone = useCompanyZone();
  const [status, setStatus] = useState<RecoveryCodesStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const generateRef = useRef<HTMLButtonElement>(null);
  const listTitleRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    let active = true;
    setLoadFailed(false);
    AccountSecurityApiClient.recoveryCodesStatus()
      .then((result) => { if (active) setStatus(result); })
      .catch(() => { if (active) setLoadFailed(true); });
    return () => { active = false; };
  }, [attempt]);

  useEffect(() => {
    if (codes) listTitleRef.current?.focus();
  }, [codes]);

  async function generate() {
    setBusy(true);
    setNotice(null);
    try {
      const generated = await AccountSecurityApiClient.generateRecoveryCodes();
      setCodes(generated);
      setStatus({ remaining: generated.length, generatedAt: new Date().toISOString() });
    } catch (error) {
      setNotice(passkeyErrorMessage(error, "Não foi possível gerar os códigos. Os anteriores continuam valendo; tente de novo."));
    } finally {
      setBusy(false);
    }
  }

  async function copy(values: string[]) {
    try {
      await navigator.clipboard.writeText(values.join("\n"));
      toast.success("Códigos copiados.");
    } catch {
      toast.error("Não foi possível copiar. Baixe o arquivo ou anote os códigos.");
    }
  }

  const hasOld = Boolean(status && (status.generatedAt || status.remaining > 0));

  return (
    <SettingsSection title="Códigos de recuperação" description="Servem para entrar quando você não tem o aparelho em mãos. Cada código vale uma vez.">
      {loadFailed ? (
        <div role="alert" className="space-y-2 rounded-md border border-destructive/40 p-4 text-sm">
          <p>Não foi possível carregar os códigos de recuperação.</p>
          <Button variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>Tentar de novo</Button>
        </div>
      ) : status === null ? (
        <p role="status" className="text-sm text-muted-foreground">Carregando os códigos de recuperação...</p>
      ) : codes ? (
        <div className="space-y-3 rounded-md border border-border p-4">
          <p ref={listTitleRef} tabIndex={-1} className="text-sm font-medium">Guarde estes códigos em lugar seguro. Eles aparecem só agora.</p>
          <ul aria-label="Códigos de recuperação" className="grid grid-cols-1 gap-1 font-mono text-sm sm:grid-cols-2">
            {codes.map((item) => <li key={item}>{item}</li>)}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => void copy(codes)}>Copiar códigos</Button>
            <Button variant="outline" onClick={() => download(codes)}>Baixar códigos</Button>
            <Button onClick={() => { setCodes(null); setTimeout(() => generateRef.current?.focus(), 0); }}>Já guardei os códigos</Button>
          </div>
        </div>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            {hasOld
              ? `Restam ${status.remaining} códigos${status.generatedAt ? `, gerados em ${formatInstant(status.generatedAt, companyZone, "data")}` : ""}. Gerar de novo invalida os antigos.`
              : "Você ainda não gerou códigos de recuperação."}
          </p>
          {hasOld && status.remaining <= FEW ? (
            <Alert>
              <AlertDescription>
                {status.remaining === 0 ? "Seus códigos acabaram." : "Restam poucos códigos."} Gere novos e guarde em lugar seguro.
              </AlertDescription>
            </Alert>
          ) : null}
          <Button ref={generateRef} variant="outline" disabled={busy} onClick={() => (hasOld ? setConfirming(true) : void generate())}>
            {busy ? "Gerando..." : hasOld ? "Gerar novos códigos" : "Gerar códigos"}
          </Button>
        </>
      )}
      {notice ? <p role="alert" className="text-sm text-destructive">{notice}</p> : null}
      <ConfirmDialog
        open={confirming}
        onOpenChange={(open) => {
          setConfirming(open);
          if (!open) setTimeout(() => { if (document.activeElement === document.body) generateRef.current?.focus(); }, 0);
        }}
        title="Gerar novos códigos?"
        description="Todos os códigos antigos deixam de valer, inclusive os que você recebeu ao ligar a verificação em duas etapas."
        confirmLabel="Gerar novos"
        onConfirm={() => void generate()}
      />
    </SettingsSection>
  );
}
