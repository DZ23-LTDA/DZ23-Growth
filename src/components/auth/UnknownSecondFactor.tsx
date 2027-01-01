import { useState } from "react";
import { Button } from "@/components/ui/button";
import { TotpApiClient, totpErrorMessage, type SecondFactorProof } from "@/services/auth/totp-api-client";

/**
 * Saída de quem não reconhece o segundo fator da própria conta. O pedido não libera a entrada: a administração do
 * DZ23 confere e decide. `proof` é o que a pessoa já provou (o login em andamento ou o link do e-mail).
 */
export function UnknownSecondFactor({ proof, label = "Não fui eu que liguei esta verificação", sentMessage }: { proof: SecondFactorProof; label?: string; sentMessage?: string }) {
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  async function request() {
    setState("sending");
    setError(null);
    try {
      await TotpApiClient.requestReview(proof);
      setState("sent");
    } catch (err) {
      setError(totpErrorMessage(err));
      setState("idle");
    }
  }

  if (state === "sent") {
    if (sentMessage) return <p role="status" className="text-sm text-muted-foreground">{sentMessage}</p>;
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Pedido registrado. A administração do DZ23 vai conferir se a conta é sua antes de retirar a verificação. Até lá, a
        entrada continua pedindo o código. O pedido vale 7 dias e deixa de valer se você entrar com o código. Se for
        aceito, a senha atual cai e você volta criando outra pelo link do e-mail ou entrando com o Google.
      </p>
    );
  }
  return (
    <div className="space-y-1">
      <Button type="button" variant="link" className="h-auto w-full whitespace-normal p-0 text-sm" disabled={state === "sending"} onClick={() => void request()}>
        {state === "sending" ? "Registrando o pedido..." : label}
      </Button>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </div>
  );
}
