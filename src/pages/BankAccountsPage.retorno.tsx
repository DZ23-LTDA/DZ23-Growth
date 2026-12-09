import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";

import { PageHeader } from "@/components/ds/PageHeader";
import { Button } from "@/components/ui/button";
import { WAITING_CREDENTIAL, bankingErrorInfo } from "@/features/banking/api";
import { useCompleteBankConnection } from "@/features/banking/hooks";
import { usePageTitle } from "@/hooks/usePageTitle";

/** Para onde voltar quando algo dá errado, e destino padrão se o servidor não disser outro. */
const BANKS_PATH = "/dashboard/bancos";

type Outcome = { kind: "working" } | { kind: "missing" } | { kind: "waiting" } | { kind: "error"; message: string };

/** Só aceita um endereço de dentro do app (o servidor manda `/dashboard/bancos?conexao=<id>`). */
function safeRedirect(target: string | undefined): string {
  return target && target.startsWith("/dashboard/bancos") ? target : BANKS_PATH;
}

/**
 * F3-I2 — volta do banco (Open Finance): o banco devolve a pessoa para cá com `state` e `code`; a tela
 * conclui a conexão no servidor (que confere que o retorno é desta empresa e desta pessoa) e segue para
 * o passo de ligar as contas. O retorno é de uso único: a chamada acontece uma vez, mesmo se a tela remontar.
 * Rota: `/dashboard/bancos/retorno` (junção no roteador).
 */
export function BankAccountsReturnPage() {
  usePageTitle("Conectando o banco");
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const complete = useCompleteBankConnection();
  const calledFor = useRef<string | null>(null);
  const state = params.get("state") ?? "";
  const code = params.get("code") ?? "";
  const [outcome, setOutcome] = useState<Outcome>(state && code ? { kind: "working" } : { kind: "missing" });

  useEffect(() => {
    if (!state || !code) {
      setOutcome({ kind: "missing" });
      return;
    }
    const signature = `${state}:${code}`;
    if (calledFor.current === signature) return;
    calledFor.current = signature;
    setOutcome({ kind: "working" });
    complete.mutateAsync({ state, code }).then(
      (result) => navigate(safeRedirect(result.redirectTo), { replace: true }),
      (error: unknown) => {
        const info = bankingErrorInfo(error);
        setOutcome(info.waitingCredential ? { kind: "waiting" } : { kind: "error", message: info.message });
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- uma chamada por retorno; `complete` e `navigate` não mudam o que é pedido
  }, [state, code]);

  return (
    <div className="space-y-4">
      <PageHeader title="Conectando o banco" />
      {outcome.kind === "working" ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          Concluindo a conexão com o banco…
        </p>
      ) : null}
      {outcome.kind === "missing" ? <p role="alert" className="text-sm text-danger">O banco não devolveu os dados da autorização.</p> : null}
      {outcome.kind === "waiting" ? (
        <div role="status" className="space-y-1 rounded-md border border-border bg-muted p-3 text-sm">
          <p className="font-medium text-foreground">{WAITING_CREDENTIAL}</p>
          <p className="text-muted-foreground">A conexão automática espera a credencial do provedor. Quem administra a empresa configura em Configurações › Integrações.</p>
        </div>
      ) : null}
      {outcome.kind === "error" ? <p role="alert" className="text-sm text-danger">{outcome.message}</p> : null}
      {outcome.kind !== "working" ? (
        <Button asChild variant="outline">
          <Link to={BANKS_PATH}>Voltar para as contas</Link>
        </Button>
      ) : null}
    </div>
  );
}

export default BankAccountsReturnPage;
