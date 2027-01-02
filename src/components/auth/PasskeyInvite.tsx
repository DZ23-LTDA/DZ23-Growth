import { useEffect, useRef, useState } from "react";
import { Fingerprint } from "lucide-react";
import { toast } from "sonner";

import { EmailProofNotice } from "@/components/auth/EmailProofNotice";
import { RecoveryCodesList } from "@/components/auth/RecoveryCodesList";
import { Button } from "@/components/ui/button";
import { PasskeyApiClient } from "@/services/auth/passkey-api-client";
import { passkeyErrorMessage, serverCodeOf } from "@/services/auth/passkey-errors";
import { deviceWord, suggestPasskeyName } from "@/services/auth/passkey-names";
import { refreshSecondFactor } from "@/services/auth/second-factor-state";

/**
 * Último passo do cadastro da conta: convite para criar a chave de acesso e, depois da primeira, a de outro
 * aparelho como reserva. Recusar ou concluir não volta a perguntar; há sempre um botão para seguir.
 * Sem o e-mail comprovado, no lugar do botão de criar vem o caminho para comprovar.
 */
export function PasskeyInvite({ onDone, email = "", needsEmailProof = false }: { onDone: () => void; email?: string; needsEmailProof?: boolean }) {
  const [proofMissing, setProofMissing] = useState(needsEmailProof);
  const [names, setNames] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const created = names.length;
  const device = deviceWord();

  useEffect(() => titleRef.current?.focus(), [created]);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      let chosen = "";
      const { recoveryCodes } = await PasskeyApiClient.register((saved) => (chosen = suggestPasskeyName(saved, names)));
      if (recoveryCodes?.length) setCodes(recoveryCodes);
      void refreshSecondFactor().catch(() => undefined);
      toast.success("Chave de acesso criada.");
      setNames((current) => [...current, chosen]);
    } catch (failure) {
      if (serverCodeOf(failure) === "AUTH_EMAIL_PROOF_REQUIRED") setProofMissing(true);
      else setError(passkeyErrorMessage(failure, "A chave de acesso não foi criada. Tente de novo ou deixe para depois."));
    } finally {
      setBusy(false);
    }
  }

  if (codes) {
    return (
      <section aria-label="Códigos de recuperação" className="mx-auto max-w-md space-y-4 rounded-lg border bg-card p-6">
        <RecoveryCodesList codes={codes} onDone={() => setCodes(null)} />
      </section>
    );
  }

  const leave = created > 0 ? "Concluir" : "Agora não";

  return (
    <section aria-labelledby="access-key-invite-title" className="mx-auto max-w-md space-y-4 rounded-lg border bg-card p-6">
      <Fingerprint className="h-8 w-8" aria-hidden="true" />
      <h2 id="access-key-invite-title" ref={titleRef} tabIndex={-1} className="text-lg font-semibold">
        {created === 0 ? "Criar chave de acesso" : created === 1 ? "Quer cadastrar outro aparelho como reserva?" : "Pronto, você tem uma reserva"}
      </h2>
      {created === 0 ? (
        <>
          <p className="text-sm text-muted-foreground">
            Com ela você entra usando o rosto, a digital ou o PIN, sem digitar a senha.{" "}
            {device === "computador"
              ? "Dá para salvar neste computador (Windows Hello ou Touch ID) ou no celular, lendo o QR code; o melhor é cadastrar os dois."
              : `Dá para salvar neste ${device} ou em outro aparelho; o melhor é cadastrar dois.`}
          </p>
          <p className="text-sm text-muted-foreground">
            Se este {device} é compartilhado, {device === "computador" ? "escolha o celular" : "não salve a chave nele"}. Você pode fazer isso depois em Configurações, Segurança.
          </p>
        </>
      ) : (
        <>
          <p role="status" className="text-sm">Criada: {names.join(" e ")}.</p>
          {created === 1 ? (
            <p className="text-sm text-muted-foreground">
              Se um aparelho se perder, o outro ainda entra. No pedido do navegador, escolha o outro lugar:{" "}
              {device === "computador" ? "o celular pelo QR code, ou este computador" : `outro aparelho, ou este ${device}`}.
            </p>
          ) : null}
        </>
      )}
      {proofMissing ? <EmailProofNotice email={email} /> : null}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <div className="flex flex-col gap-2 sm:flex-row">
        {created < 2 && !proofMissing ? (
          <Button className="flex-1" disabled={busy} onClick={() => void create()}>
            {busy ? "Criando..." : created === 0 ? "Criar chave de acesso" : "Cadastrar outro aparelho"}
          </Button>
        ) : null}
        <Button variant={created < 2 ? "ghost" : "default"} className="flex-1" disabled={busy} onClick={onDone}>{leave}</Button>
      </div>
    </section>
  );
}
