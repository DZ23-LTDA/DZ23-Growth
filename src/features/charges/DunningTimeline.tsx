import { Loader2 } from "lucide-react";
import { useId } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { Button } from "@/components/ui/button";

import { financeErrorInfo } from "./api";
import { CHANNEL_LABEL, messageStatusLabel, offsetLabel } from "./format";
import { useInstallmentDunning, usePauseDunning } from "./hooks";

export interface DunningTimelineProps {
  installmentId: string;
  /** `charges.edit`: pode pausar e retomar. */
  canEdit: boolean;
}

/**
 * F3-I4 — lembretes (régua de cobrança) da parcela: cada mensagem com canal, quando sai (dias em relação ao
 * vencimento) e o que aconteceu. "Pausar lembretes" para só esta parcela (a régua da empresa continua) e
 * "Retomar lembretes" desfaz. Mensagem pulada diz o motivo em palavras simples. Só leitura sem `charges.edit`.
 */
export function DunningTimeline({ installmentId, canEdit }: DunningTimelineProps) {
  const companyZone = useCompanyZone();
  const headingId = useId();
  const dunning = useInstallmentDunning(installmentId);
  const pause = usePauseDunning(installmentId);
  const data = dunning.data;
  const open = data ? data.status === "aberta" || data.status === "parcial" : false;

  const toggle = async () => {
    if (!data) return;
    try {
      const next = await pause.mutateAsync(!data.paused);
      toast.success(next.paused ? "Lembretes pausados para esta parcela." : "Lembretes retomados para esta parcela.");
    } catch (error) {
      toast.error(financeErrorInfo(error).message);
    }
  };

  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <h3 id={headingId} className="text-sm font-semibold">Lembretes da parcela</h3>
      {dunning.isPending ? <p role="status" className="text-sm text-muted-foreground">Carregando os lembretes…</p> : null}
      {dunning.isError ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-danger">{financeErrorInfo(dunning.error).message}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void dunning.refetch()}>Tentar de novo</Button>
        </div>
      ) : null}
      {data ? (
        <>
          {data.paused ? <p className="rounded-md border border-border bg-muted p-3 text-sm">Lembretes pausados: nenhuma mensagem sai para esta parcela até você retomar.</p> : null}
          {data.messages.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhum lembrete agendado para esta parcela. A régua da empresa se configura em Configurações › Financeiro.</p>
          ) : (
            <ul className="space-y-2">
              {data.messages.map((message) => (
                <li key={message.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-md border border-border p-2 text-sm">
                  <span className="font-medium">{CHANNEL_LABEL[message.channel] ?? message.channel}</span>
                  <span className="text-muted-foreground">{offsetLabel(message.offsetDays)}</span>
                  <span className="text-foreground">{messageStatusLabel(message, companyZone)}</span>
                </li>
              ))}
            </ul>
          )}
          {canEdit && (open || data.paused) ? (
            <Button type="button" variant="outline" size="sm" disabled={pause.isPending} onClick={() => void toggle()}>
              {pause.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              {data.paused ? "Retomar lembretes" : "Pausar lembretes"}
            </Button>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
