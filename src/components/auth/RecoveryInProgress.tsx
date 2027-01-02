import { useState } from "react";
import { KeyRound } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { refreshSecondFactor } from "@/services/auth/second-factor-state";
import { TotpApiClient } from "@/services/auth/totp-api-client";
import { useAuthStore } from "@/stores/authStore";

/**
 * Enquanto houver uma recuperação da conta em andamento, a pessoa a vê em toda entrada. Depois de usar o segundo fator, cancela com um toque;
 * antes dele, só impede que conclua sozinha, e o pedido espera quem decide.
 */
export function RecoveryInProgress() {
  const zone = useCompanyZone();
  const recovery = useAuthStore((state) => state.secondFactor?.recovery ?? null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!recovery) return null;

  async function stop() {
    setBusy(true);
    setFailed(false);
    try {
      await TotpApiClient.cancelRecovery();
      await refreshSecondFactor();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Recuperação da conta em andamento" className="flex flex-wrap items-center justify-between gap-3 border-b border-warning/40 bg-warning/10 px-4 py-2 text-sm">
      <div className="flex min-w-0 items-start gap-2">
        <KeyRound className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <div>
          <p>
            <strong className="font-medium">Há um pedido para recuperar a sua conta</strong>, feito em {formatInstant(recovery.createdAt, zone, "completo")}.
            {recovery.waitUntil ? ` A partir de ${formatInstant(recovery.waitUntil, zone, "completo")}, quem pediu pode concluir pelo link do e-mail.` : ""}
            {recovery.contested ? " Ele não conclui mais sozinho: o dono da empresa ou a administração do DZ23 decide." : ""}
          </p>
          {recovery.canCancel ? <p>Se não foi você, cancele e troque a senha.</p> : (
            <>
              <p>Se foi você: {recovery.contested ? "crie uma senha nova em Esqueci minha senha, para tirar quem entrou com a antiga, e " : ""}fale com o dono da empresa ou com a administração do DZ23.</p>
              <p>Se não foi você: {recovery.waitUntil ? "impeça que conclua sozinha e " : ""}troque a senha. Entrar com a chave, o aplicativo ou um código de recuperação cancela o pedido.</p>
            </>
          )}
          {failed ? <p role="alert" className="text-destructive">Não foi possível fazer isso agora. Tente de novo.</p> : null}
        </div>
      </div>
      {recovery.canCancel || recovery.waitUntil ? (
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void stop()}>
          {busy ? "Aguarde..." : recovery.canCancel ? "Cancelar recuperação" : "Impedir que conclua sozinha"}
        </Button>
      ) : null}
    </section>
  );
}
