import { useId, useState, type ReactNode } from "react";
import { toast } from "sonner";

import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useCompanyZone } from "@/contexts/company-zone";
import { useAccess } from "@/features/access/useAccess";

import {
  financeErrorInfo,
  type NoticeRetryResult,
  type RefundNotice,
  type RefundNoticeReason,
  type RefundRetryResult,
  type StoppedNotice,
  type StoppedNoticeReason,
} from "./api";
import { brl, dayBr } from "./format";
import { useRetryNotice, useRetryRefund, useStoppedNotices } from "./hooks";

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

const REFUND_REASON: Record<RefundNoticeReason, string> = {
  sem_valor: "O provedor avisou um estorno de parte do valor e ainda não disse quanto. Confira a cobrança no site do provedor.",
  em_processamento: "O provedor ainda está processando este estorno. O valor entra quando ele concluir.",
  valor_maior_que_o_pago: "O provedor informou um estorno maior do que o cliente pagou. Nada foi registrado. Confira a cobrança no site do provedor.",
  sem_resposta: REASON.sem_resposta,
  sem_credencial: REASON.sem_credencial,
  falha: "O DZ23 não conseguiu registrar o estorno. Se continuar, fale com o suporte.",
};

function tellChecked(result: RefundRetryResult): void {
  if (result.state === "registrado") toast.success("Aviso de estorno encerrado.");
  else toast.warning(`O aviso continua aberto. ${result.reason ? REFUND_REASON[result.reason] : ""}`.trim());
}

function tellRefund(result: RefundRetryResult): void {
  if (result.state === "registrado") toast.success("Estorno registrado. Veja em Pagamentos sem título.");
  else toast.warning(`Ainda sem registro. ${result.reason ? REFUND_REASON[result.reason] : ""}`.trim());
}

/**
 * REQ-F3-020/022: o provedor avisou um pagamento e a baixa não saiu. "Tentar de novo" só pergunta ao provedor: se ele confirmar, a baixa
 * é a de sempre, uma por cobrança. Só para quem aprova recebimentos (o servidor também confere).
 * O estorno avisado e ainda não registrado aparece no seu próprio quadro e só sai dele registrado.
 */
export function StoppedNotices() {
  const { can } = useAccess();
  const allowed = can("finance_receivables", "approve");
  const list = useStoppedNotices(allowed);
  if (!allowed) return null;
  if (list.isError) {
    return (
      <div role="alert" className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
        <span>Não foi possível ver se há pagamento avisado sem baixa ou estorno sem registro.</span>
        <Button type="button" variant="outline" className="min-h-11" onClick={() => void list.refetch()}>Tentar de novo</Button>
      </div>
    );
  }
  const { items, refunds } = list.data ?? { items: [], refunds: [] };
  return (
    <>
      {refunds.length > 0 && (
        <Board title="Estornos avisados sem registro" text="O provedor devolveu dinheiro ao cliente e isso ainda não foi registrado. Tentar de novo registra só o que falta: nunca duas vezes.">
          {refunds.map((notice) => <li key={notice.id}><Refund notice={notice} /></li>)}
        </Board>
      )}
      {items.length > 0 && (
        <Board title="Pagamentos avisados sem baixa" text="O provedor avisou o pagamento, mas ele ainda não entrou no Financeiro. Tentar de novo só pergunta ao provedor: nunca lança duas vezes.">
          {items.map((notice) => <li key={notice.chargeId}><Notice notice={notice} /></li>)}
        </Board>
      )}
    </>
  );
}

function Board({ title, text, children }: { title: string; text: string; children: ReactNode }) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="space-y-3 rounded-md border border-warning/40 bg-warning/10 p-3">
      <div>
        <h2 id={titleId} className="text-lg font-semibold">{title}</h2>
        <p className="text-sm">{text}</p>
      </div>
      <ul className="space-y-2">{children}</ul>
    </section>
  );
}

function Notice({ notice }: { notice: StoppedNotice }) {
  const zone = useCompanyZone();
  const retry = useRetryNotice();
  return (
    <Item title={[brl(notice.amountCents), notice.payerName ?? notice.description]} text={`Avisado em ${dayBr(notice.firstNoticeAt, zone)}. ${REASON[notice.reason]}`}
      note={notice.state === "parado" ? "Parado: o DZ23 não tenta mais sozinho." : "O DZ23 continua tentando sozinho."} pending={retry.isPending}
      onRetry={() => retry.mutate(notice.chargeId, { onSuccess: tellResult, onError: (error) => toast.error(financeErrorInfo(error).message) })} />
  );
}

function Refund({ notice }: { notice: RefundNotice }) {
  const zone = useCompanyZone();
  const retry = useRetryRefund();
  const [confirming, setConfirming] = useState(false);
  const overPaid = notice.reason === "valor_maior_que_o_pago";
  const value = notice.amountCents === null ? `Parte de ${brl(notice.chargeAmountCents)}` : brl(notice.amountCents);
  const onError = (error: unknown) => toast.error(financeErrorInfo(error).message);
  return (
    <>
      <Item title={[value, notice.payerName ?? notice.description]} text={`Avisado em ${dayBr(notice.receivedAt, zone)}. ${REFUND_REASON[notice.reason]}`}
        note={overPaid ? "Se o pagamento foi todo devolvido, encerre o aviso: o DZ23 registra só até o valor pago. Se não foi, peça a correção ao provedor."
          : notice.overdue ? "Já passou de 7 dias. Confira no site do provedor; se não houver outro valor devolvido, encerre o aviso." : "O DZ23 continua tentando sozinho até registrar."}
        pending={retry.isPending} onRetry={() => retry.mutate({ id: notice.id }, { onSuccess: tellRefund, onError })}>
        {(notice.overdue || overPaid) && <Button type="button" variant="ghost" className="min-h-11" disabled={retry.isPending} onClick={() => setConfirming(true)}>Já conferi, encerrar</Button>}
      </Item>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{overPaid ? "O pagamento foi todo devolvido?" : "Não há outro valor devolvido?"}</AlertDialogTitle>
            <AlertDialogDescription>
              {overPaid
                ? "Encerre só depois de conferir a cobrança no site do provedor. O DZ23 registra o estorno até o valor pago. Seu nome fica no histórico."
                : "Encerre só depois de conferir a cobrança no site do provedor. O DZ23 pergunta a ele mais uma vez, registra o que aparecer e continua conferindo por 180 dias. Seu nome fica no histórico."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Voltar</AlertDialogCancel>
            <AlertDialogAction onClick={() => retry.mutate({ id: notice.id, checked: true }, { onSuccess: tellChecked, onError })}>Encerrar aviso</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function Item({ title, text, note, pending, onRetry, children }: { title: string[]; text: string; note: string; pending: boolean; onRetry(): void; children?: ReactNode }) {
  const titleId = useId();
  return (
    <article aria-labelledby={titleId} className="flex flex-col gap-3 rounded-md border border-border bg-card p-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-1 text-sm">
        <h3 id={titleId} className="break-words text-base font-semibold">{title.filter(Boolean).join(" · ")}</h3>
        <p>{text}</p>
        <p className="text-muted-foreground">{note}</p>
      </div>
      <div className="flex shrink-0 flex-col gap-2">
        <Button type="button" variant="outline" className="min-h-11" disabled={pending} aria-busy={pending} aria-describedby={titleId} onClick={onRetry}>
          Tentar de novo
        </Button>
        {children}
      </div>
    </article>
  );
}
