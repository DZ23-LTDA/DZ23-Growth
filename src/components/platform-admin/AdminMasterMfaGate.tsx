import { useEffect, useState } from "react";
import { KeyRound, ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useInsideMainLandmark } from "@/components/layout/main-landmark-context";
import { PasskeyApiClient } from "@/services/auth/passkey-api-client";

import type { ReactNode } from "react";

// O backend aceita o step-up por 300 segundos. Renovar a interface antes do
// limite preserva uma pequena margem para relógio/rede e impede telas que
// parecem liberadas, mas cujas requisições já recebem AUTH_STEP_UP_REQUIRED.
const STEP_UP_UI_LIFETIME_MS = 270_000;

/**
 * O browser nunca decide se uma sessão é forte: o backend ainda exige um JWT
 * WebAuthn recente. Este gate só fornece a transição explícita para o dono da
 * plataforma, evitando que o painel tente carregar dezenas de consultas e
 * apresente erros 403 genéricos.
 */
export function AdminMasterMfaGate({ children }: { children: ReactNode }) {
  const [unlocked, setUnlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const insideMain = useInsideMainLandmark();

  useEffect(() => {
    if (!unlocked) return;
    const expiry = window.setTimeout(() => {
      setUnlocked(false);
      setError("A confirmação com a chave de acesso expirou. Confirme novamente para continuar no Admin Master.");
    }, STEP_UP_UI_LIFETIME_MS);
    return () => window.clearTimeout(expiry);
  }, [unlocked]);

  const authenticate = async () => {
    setBusy(true);
    setError(null);
    try {
      await PasskeyApiClient.stepUp();
      setUnlocked(true);
    } catch {
      setError("Não foi possível confirmar sua chave de acesso. Tente novamente ou cadastre uma chave de acesso na conta DZ23.");
    } finally {
      setBusy(false);
    }
  };

  if (unlocked) return <>{children}</>;

  const card = (
      <Card className="w-full max-w-lg">
        <CardHeader>
          <div className="mb-2 flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 text-primary">
            <ShieldCheck aria-hidden="true" className="h-5 w-5" />
          </div>
          <CardTitle>Confirme sua identidade</CardTitle>
          <CardDescription>
            O Admin Master exige uma chave de acesso confirmada há pouco antes de consultar dados administrativos ou executar ações privilegiadas.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {error ? <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">{error}</p> : null}
          <Button type="button" className="w-full" disabled={busy} onClick={() => void authenticate()}>
            <KeyRound className="mr-2 h-4 w-4" />
            {busy ? "Confirmando chave de acesso…" : "Autenticar com chave de acesso"}
          </Button>
          <p className="text-center text-xs text-muted-foreground">
            Ainda não possui uma chave de acesso? <a className="underline underline-offset-2" href="https://app.dz23.com.br/dashboard/configuracoes?section=seguranca">Cadastre-a na Segurança da sua conta</a> e volte a esta tela.
          </p>
        </CardContent>
      </Card>
  );

  // F0-E1: dentro do painel (AppShell) o <main> já existe; sozinho (host adm.*) o gate abre o dele.
  if (insideMain) {
    return <section aria-label="Confirmação de identidade do Admin Master" className="grid place-items-center p-4">{card}</section>;
  }
  return (
    <main id="main-content" tabIndex={-1} className="grid min-h-screen place-items-center bg-muted/30 p-4">
      {card}
    </main>
  );
}
