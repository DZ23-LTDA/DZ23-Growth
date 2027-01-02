import { useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { TotpApiClient, totpErrorMessage } from "@/services/auth/totp-api-client";

/**
 * Perdeu o aparelho e não tem código. Com a senha atual junto do link do e-mail, a própria pessoa conclui depois de 72 horas; sem ela, o
 * pedido espera o dono da empresa ou a administração do DZ23. Pedir nunca libera na hora.
 */
export function RecoverAccess({ resetToken }: { resetToken: string }) {
  const zone = useCompanyZone();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ waitUntil: string | null } | null>(null);

  async function request(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setSent(await TotpApiClient.requestReview({ resetToken, ...(password ? { currentPassword: password } : {}) }));
    } catch (failure) {
      setError(totpErrorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <div role="status" className="space-y-2 text-sm">
        {sent.waitUntil ? (
          <p>
            Pedido registrado. A partir de {formatInstant(sent.waitUntil, zone, "completo")}, peça outro link em Esqueci minha senha e crie uma senha nova: a entrada
            será liberada para você ativar a proteção de novo. Você tem até 7 dias depois deste pedido. Se a senha mudar antes, ou se alguém entrar com ela e pedir
            para parar, o pedido não se perde: passa a esperar o dono da empresa ou a administração do DZ23.
          </p>
        ) : (
          <p>Pedido registrado. O dono da empresa ou a administração do DZ23 vai conferir se é você antes de liberar. Se passarem 7 dias sem resposta, peça de novo.</p>
        )}
        <p>Os donos da empresa foram avisados e podem liberar antes. Se você achar o aparelho, entre com ele: o pedido é cancelado.</p>
      </div>
    );
  }
  return (
    // Fica fora do formulário da senha nova: são dois pedidos diferentes.
    <form onSubmit={(event) => void request(event)} className="space-y-3" noValidate>
      <p>Tem um código de recuperação? Ele resolve na hora: entre com a senha e digite o código.</p>
      <p>Sem código, peça para recuperar o acesso. O dono da empresa pode liberar antes; se você souber a senha atual, conclui sozinho depois de 72 horas.</p>
      <div className="space-y-1.5">
        <Label htmlFor="recover-current-password">Senha atual (se você lembra)</Label>
        <Input id="recover-current-password" type="password" autoComplete="current-password" maxLength={256} value={password} onChange={(event) => setPassword(event.target.value)} />
      </div>
      <Button type="submit" variant="outline" className="w-full" disabled={busy}>{busy ? "Registrando o pedido..." : "Recuperar o acesso"}</Button>
      {error ? <p role="alert" className="text-destructive">{error}</p> : null}
    </form>
  );
}
