import { useId } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { useCompanyZone } from "@/contexts/company-zone";
import { useAccess } from "@/features/access/useAccess";

import { financeErrorInfo, type NoticeRetryResult, type StoppedNotice, type StoppedNoticeReason } from "./api";
import { brl, dayBr } from "./format";
import { useRetryNotice, useStoppedNotices } from "./hooks";

const REASON: Record<StoppedNoticeReason, string> = {
  sem_resposta: "O provedor não respondeu. Confira a cobrança no site do provedor.",
  sem_conta: "A empresa não tem conta bancária ativa para receber a baixa. Cadastre uma em Financeiro › Contas.",
  sem_credencial: "A conexão com o provedor está desligada. Ligue em Configurações › Integrações.",
  nao_confirmado: "O provedor ainda não confirma o pagamento. Confira a cobrança no site do provedor.",
  falha: "O DZ23 não conseguiu concluir a baixa. Se continuar, fale com o suporte.",
};

function tellResult(result: NoticeRetryResult): void {
  if (result.state === "pago") toast.success("Pagamento confirmado pelo provedor.");
  else if (result.state === "encerrado") toast.info("O provedor encerrou esta cobrança. Não há pagamento a baixar.");
  else toast.warning(`Ainda sem baixa. ${result.reason ? REASON[result.reason] : ""}`.trim());
}

/**
 * REQ-F3-020/022: o provedor avisou um pagamento e a baixa não saiu. "Tentar de novo" só pergunta ao provedor: se ele confirmar, a baixa
 * é a de sempre, uma por cobrança. Só para quem aprova recebimentos (o servidor também confere).
 */
export function StoppedNotices() {
  const { can } = useAccess();
  const allowed = can("finance_receivables", "approve");
  const list = useStoppedNotices(allowed);
  const titleId = useId();
  if (!allowed) return null;
  if (list.isError) {
    return (
      <div role="alert" className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
        <span>Não foi possível ver se há pagamento avisado sem baixa.</span>
        <Button type="button" variant="outline" className="min-h-11" onClick={() => void list.refetch()}>Tentar de novo</Button>
      </div>
    );
  }
  const items = list.data ?? [];
  if (items.length === 0) return null;
  return (
    <section aria-labelledby={titleId} className="space-y-3 rounded-md border border-warning/40 bg-warning/10 p-3">
      <div>
        <h2 id={titleId} className="text-lg font-semibold">Pagamentos avisados sem baixa</h2>
        <p className="text-sm">O provedor avisou o pagamento, mas ele ainda não entrou no Financeiro. Tentar de novo só pergunta ao provedor: nunca lança duas vezes.</p>
      </div>
      <ul className="space-y-2">
        {items.map((notice) => <li key={notice.chargeId}><Notice notice={notice} /></li>)}
      </ul>
    </section>
  );
}

function Notice({ notice }: { notice: StoppedNotice }) {
  const zone = useCompanyZone();
  const retry = useRetryNotice();
  const titleId = useId();
  const who = notice.payerName ?? notice.description;
  return (
    <article aria-labelledby={titleId} className="flex flex-col gap-3 rounded-md border border-border bg-card p-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-1 text-sm">
        <h3 id={titleId} className="break-words text-base font-semibold">{brl(notice.amountCents)}{who ? ` · ${who}` : ""}</h3>
        <p>Avisado em {dayBr(notice.firstNoticeAt, zone)}. {REASON[notice.reason]}</p>
        <p className="text-muted-foreground">{notice.state === "parado" ? "Parado: o DZ23 não tenta mais sozinho." : "O DZ23 continua tentando sozinho."}</p>
      </div>
      <Button type="button" variant="outline" className="min-h-11 shrink-0" disabled={retry.isPending} aria-busy={retry.isPending} aria-describedby={titleId}
        onClick={() => retry.mutate(notice.chargeId, { onSuccess: tellResult, onError: (error) => toast.error(financeErrorInfo(error).message) })}>
        Tentar de novo
      </Button>
    </article>
  );
}
