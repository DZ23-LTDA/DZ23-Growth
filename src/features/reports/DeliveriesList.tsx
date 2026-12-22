import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/http/ApiError";

import {
  NO_PROVIDER_NOTICE, deliveryHelp, deliveryStatusText, listDeliveries, occurrenceText, schedulesKeys, useReportMembers,
  type ReportSchedule, type ScheduleDelivery,
} from "./api-schedules";
import { formatInstant, formatInteger } from "./format";
import { useReportsCompanyId } from "./hooks";

/**
 * F6-F3 (REQ-F6-020) — o que aconteceu com cada ocorrência do envio, pessoa por pessoa, como o servidor guarda: Enviada, Pulada
 * (sem acesso, sem e-mail, ocorrência perdida, e-mail ainda não configurado), Falhou e Incerta. "Incerta" quer dizer que o sistema
 * não sabe se o e-mail saiu e NÃO vai mandar de novo sozinho; a explicação fica escrita na linha. Quem só recebe o envio vê só as
 * entregas dele (o servidor filtra). Paginado pelo servidor. A data e a hora da ocorrência são as da empresa, com o fuso escrito.
 */
export function DeliveriesList({ schedule }: { schedule: ReportSchedule }) {
  const companyId = useReportsCompanyId();
  const [page, setPage] = useState(1);
  const members = useReportMembers();
  const query = useQuery({
    queryKey: schedulesKeys.deliveries(companyId, schedule.id, page),
    queryFn: () => listDeliveries(schedule.id, page),
    retry: false,
    placeholderData: (previous) => previous,
  });

  if (query.isPending) return <ScreenState kind="loading" title="Carregando as entregas…" />;
  if (query.isError) {
    const message = query.error instanceof ApiError && query.error.code === "network" ? "Confira a internet e tente de novo." : undefined;
    return <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as entregas" {...(message ? { description: message } : {})} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  }

  const { items, total, pageSize } = query.data;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const withoutProvider = items.some((item) => item.status === "pulada" && item.reason === "sem_provedor");

  const columns: DataTableColumn<ScheduleDelivery>[] = [
    { id: "ocorrencia", header: "Ocorrência", cell: (item) => <span className="tabular-nums">{occurrenceText(item.occurrenceKey)}</span> },
    { id: "pessoa", header: "Pessoa", cell: (item) => members.nameOf(item.recipientUserId) ?? "Pessoa da empresa" },
    {
      id: "situacao",
      header: "Situação",
      cell: (item) => {
        // O aviso de e-mail não configurado já está no alto: a linha só diz "Pulada — e-mail ainda não configurado".
        const help = item.reason === "sem_provedor" ? null : deliveryHelp(item);
        return (
          <div className="space-y-0.5">
            <p className="font-medium text-foreground">{deliveryStatusText(item)}</p>
            {help ? <p className="text-xs text-muted-foreground">{help}</p> : null}
          </div>
        );
      },
    },
  ];

  const emptyDescription = schedule.status === "ativo" && schedule.nextOccurrenceAt
    ? `A primeira acontece em ${formatInstant(schedule.nextOccurrenceAt, schedule.timeZone)}.`
    : schedule.status === "aguardando_autorizacao"
      ? "Nada é enviado antes da autorização. Depois de autorizado, cada envio aparece aqui."
      : "Quando o envio rodar, cada pessoa aparece aqui com o resultado.";

  return (
    <div className="space-y-4">
      {withoutProvider ? (
        <div role="status" aria-label="Aviso do e-mail" className="rounded-lg border border-warning/50 bg-warning/10 p-3 text-sm">
          <p className="font-medium text-foreground">{NO_PROVIDER_NOTICE}</p>
          <p className="text-muted-foreground">Enquanto o e-mail da empresa não for conectado, as ocorrências ficam puladas e nada sai. Quando for conectado, as próximas ocorrências saem normalmente.</p>
        </div>
      ) : null}
      <DataTable<ScheduleDelivery>
        label="Entregas"
        columns={columns}
        rows={items}
        getRowId={(item) => item.id}
        state="ready"
        emptyState={<ScreenState kind="empty" headingLevel="h2" title="Nenhuma entrega ainda" description={emptyDescription} />}
      />
      {items.length > 0 ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-muted-foreground">{`${formatInteger(total)} ${total === 1 ? "entrega" : "entregas"}. Horários no fuso ${schedule.timeZone}.`}</p>
          {pages > 1 ? (
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" className="h-11" aria-label="Página anterior" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft aria-hidden="true" className="h-4 w-4" /></Button>
              <span className="text-sm tabular-nums">Página {page} de {pages}</span>
              <Button type="button" variant="outline" className="h-11" aria-label="Próxima página" disabled={page >= pages} onClick={() => setPage(page + 1)}><ChevronRight aria-hidden="true" className="h-4 w-4" /></Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
