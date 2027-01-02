import { useState } from "react";

import { Button } from "@/components/ui/button";
import { accessKeyOffer } from "@/services/auth/access-key-offer";
import { AuthApiClient } from "@/services/auth/auth-api-client";

/** Antes da chave de acesso é preciso comprovar o e-mail: o caminho é o link de redefinição de senha. `canSend` falso: o servidor não envia e-mail. */
export function EmailProofNotice({ email, canSend = true }: { email: string; canSend?: boolean }) {
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [failed, setFailed] = useState(false);

  async function send() {
    setState("sending");
    setFailed(false);
    try {
      await AuthApiClient.requestPasswordReset({ email });
      accessKeyOffer.remember(email);
      setState("sent");
    } catch {
      setFailed(true);
      setState("idle");
    }
  }

  if (!canSend) {
    return (
      <div className="space-y-2 rounded-md border p-3 text-sm">
        <p>Antes de criar a chave de acesso, falta confirmar que este e-mail é seu.</p>
        <p className="text-muted-foreground">O envio de e-mail não está funcionando agora, então o link não sairia. Continue usando o sistema e tente outro dia.</p>
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded-md border p-3 text-sm">
      <p>Antes de criar a chave de acesso, falta confirmar que este e-mail é seu.</p>
      <p className="text-muted-foreground">
        O link que enviamos pede que você defina a senha de novo. Isso encerra as sessões abertas, inclusive esta, e suspende as chaves de integração que você tiver criado.
      </p>
      {state === "sent" ? (
        <p role="status">Pedido enviado. Se {email} estiver certo, o link chega em instantes.</p>
      ) : (
        <Button type="button" variant="outline" className="w-full" disabled={state === "sending" || !email} onClick={() => void send()}>
          {state === "sending" ? "Enviando..." : "Receber o link no e-mail"}
        </Button>
      )}
      {failed ? <p role="alert" className="text-destructive">Não foi possível pedir o link agora. Tente de novo em instantes.</p> : null}
    </div>
  );
}
