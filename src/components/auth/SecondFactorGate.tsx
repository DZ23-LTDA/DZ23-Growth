import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Fingerprint, ShieldCheck } from "lucide-react";

import { EmailProofNotice } from "@/components/auth/EmailProofNotice";
import { RecoveryInProgress } from "@/components/auth/RecoveryInProgress";
import { RecoveryCodesList } from "@/components/auth/RecoveryCodesList";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/useAuth";
import { askStepUp, stepUpMark } from "@/lib/http/stepUp";
import { SecurityTotpCard } from "@/pages/settings/SecurityTotpCard";
import { AccountSecurityApiClient } from "@/services/auth/account-security-api-client";
import { PasskeyApiClient } from "@/services/auth/passkey-api-client";
import { PASSKEY_UNSUPPORTED, passkeyErrorMessage, passkeySupported, serverCodeOf } from "@/services/auth/passkey-errors";
import { suggestPasskeyName } from "@/services/auth/passkey-names";
import type { BlockedStatus } from "@/lib/http/secondFactorBlock";
import { refreshSecondFactor } from "@/services/auth/second-factor-state";
import { useAuthStore } from "@/stores/authStore";

const TEXTS: Record<BlockedStatus, { title: string; intro: string }> = {
  setup: {
    title: "Falta proteger a sua conta",
    intro: "Você já teve o prazo; ative agora para continuar. Leva menos de um minuto e, em seguida, você volta ao que estava fazendo. Seus dados continuam guardados.",
  },
  confirm: {
    title: "Confirme que é você",
    intro: "A sua conta é protegida. Use a chave de acesso, o aplicativo autenticador ou um código de recuperação para continuar. Se você entrou com uma chave que não pede rosto, digital nem PIN, saia, entre com a senha e use a chave em seguida.",
  },
  review: {
    title: "Reative a sua chave de acesso",
    intro: "A senha foi redefinida e as chaves ficaram suspensas. Reative uma que você reconhece, usando o aparelho dela.",
  },
};

/**
 * Depois do prazo, quem precisa de proteção entra só para ativar. O servidor recusa o resto; esta tela mostra o caminho, com a chave de
 * acesso primeiro. `status` é o que o servidor respondeu.
 */
export function SecondFactorGate({ status }: { status: BlockedStatus }) {
  const { signOut } = useAuth();
  const email = useAuthStore((state) => state.user?.email ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [usesApp, setUsesApp] = useState(false);
  const [proofMissing, setProofMissing] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const supported = passkeySupported();
  const keys = useQuery({
    queryKey: ["auth", "gate-passkeys", email], queryFn: () => PasskeyApiClient.list(), enabled: status !== "confirm", retry: false, staleTime: 0,
  });
  const suspended = (keys.data?.passkeys ?? []).filter((item) => item.suspended);
  const needsProof = proofMissing || (status === "setup" && keys.data?.emailProven === false);

  useEffect(() => titleRef.current?.focus(), [status]);

  const run = useCallback(async (action: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (failure) {
      if (serverCodeOf(failure) === "AUTH_EMAIL_PROOF_REQUIRED") setProofMissing(true);
      else setError(passkeyErrorMessage(failure, fallback));
    } finally {
      setBusy(false);
    }
  }, []);

  const proceed = () => run(async () => { await refreshSecondFactor(); }, "Não foi possível continuar agora. Tente de novo em instantes.");

  const create = () => run(async () => {
    const saved = await PasskeyApiClient.register((where) => suggestPasskeyName(where, []));
    if (saved.recoveryCodes?.length) setCodes(saved.recoveryCodes);
    else await refreshSecondFactor();
  }, "A chave de acesso não foi criada. Tente de novo.");

  /** O mesmo diálogo de confirmação do resto do sistema, só com o que esta pessoa tem. */
  const confirm = (only?: "recovery_code") => run(async () => {
    const { methods } = await AccountSecurityApiClient.stepUpMethods();
    const offered = only ? methods.filter((method) => method === only) : methods;
    if (offered.length === 0) return setError("Você não tem código de recuperação. Veja abaixo o que fazer se perdeu o aparelho.");
    const answer = await askStepUp({ code: "AUTH_STEP_UP_REQUIRED", methods: offered, reauthentication: "password" }, stepUpMark());
    if (answer?.outcome === "confirmed") await refreshSecondFactor();
  }, "Não foi possível confirmar agora. Tente de novo em instantes.");

  const reactivate = (id: string) => run(async () => {
    await PasskeyApiClient.reactivate(id);
    await PasskeyApiClient.stepUp();
    await refreshSecondFactor();
  }, "Não foi possível reativar a chave de acesso. Tente de novo.");

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background p-4">
      <RecoveryInProgress />
      <section aria-labelledby="second-factor-title" className="w-full max-w-lg space-y-4 rounded-lg border bg-card p-6">
        <ShieldCheck className="h-8 w-8" aria-hidden="true" />
        <h1 id="second-factor-title" ref={titleRef} tabIndex={-1} className="text-lg font-semibold outline-none">{TEXTS[status].title}</h1>

        {codes ? <RecoveryCodesList codes={codes} onDone={() => { setCodes(null); void proceed(); }} /> : (
          <>
            <p className="text-sm text-muted-foreground">{TEXTS[status].intro}</p>
            {status === "setup" && !usesApp ? (
              <div className="space-y-3">
                <p className="text-sm">
                  Com a chave de acesso você entra usando o rosto, a digital ou o PIN do aparelho. É o jeito mais rápido e o mais seguro: ninguém consegue copiar.
                </p>
                {needsProof ? <EmailProofNotice email={email} canSend={keys.data?.canSendEmail} /> : (
                  <Button type="button" className="w-full" disabled={busy || !supported} onClick={() => void create()}>
                    <Fingerprint className="mr-2 h-4 w-4" aria-hidden="true" />{busy ? "Aguarde..." : "Criar chave de acesso"}
                  </Button>
                )}
                {!supported ? <p className="text-sm text-muted-foreground">{PASSKEY_UNSUPPORTED} Use o aplicativo autenticador ou outro navegador.</p> : null}
                {needsProof ? null : (
                  <Button type="button" variant="outline" className="w-full" disabled={busy} onClick={() => setUsesApp(true)}>Prefiro usar um aplicativo autenticador</Button>
                )}
              </div>
            ) : null}
            {status === "setup" && usesApp ? (
              <div className="space-y-3">
                <SecurityTotpCard gate onEnabled={() => void proceed()} />
                <Button type="button" variant="ghost" className="w-full" disabled={busy} onClick={() => setUsesApp(false)}>Voltar para a chave de acesso</Button>
              </div>
            ) : null}
            {status === "confirm" ? <Button type="button" className="w-full" disabled={busy} onClick={() => void confirm()}>Confirmar agora</Button> : null}
            {status !== "confirm" && suspended.length > 0 ? (
              <ul aria-label="Chaves de acesso suspensas" className="divide-y rounded-md border">
                {suspended.map((item) => (
                  <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                    <span className="min-w-0 break-words text-sm font-medium">{item.name}</span>
                    <Button type="button" size="sm" variant="outline" disabled={busy || !supported} aria-label={`Reativar ${item.name}`} onClick={() => void reactivate(item.id)}>É minha, reativar</Button>
                  </li>
                ))}
              </ul>
            ) : null}
            {status === "review" ? (
              <Button type="button" variant="outline" className="w-full" disabled={busy} onClick={() => void confirm("recovery_code")}>Usar um código de recuperação</Button>
            ) : null}
            {keys.isError ? (
              <div role="alert" className="space-y-2 text-sm">
                <p>Não foi possível carregar as suas chaves de acesso.</p>
                <Button type="button" size="sm" variant="outline" onClick={() => void keys.refetch()}>Tentar de novo</Button>
              </div>
            ) : null}
            {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
            {status !== "setup" || suspended.length > 0 ? (
              <p className="text-sm text-muted-foreground">
                Perdeu o aparelho e não tem código? Saia, use Esqueci minha senha e, no link do e-mail, toque em Perdi meu aparelho antes de criar a senha nova.
              </p>
            ) : null}
          </>
        )}
        <Button type="button" variant="ghost" className="w-full" onClick={() => void signOut()}>Sair</Button>
      </section>
    </main>
  );
}
