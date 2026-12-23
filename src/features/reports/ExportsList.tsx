import { useCompanyZone } from "@/contexts/company-zone";
import type { InstantZone } from "@/lib/instante";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Download, RefreshCw } from "lucide-react";
import { useId, useState } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { useTenant } from "@/hooks/useTenant";

import { listReportLibrary } from "./api";
import {
  EXPORT_LIST_LIMIT, EXPORT_STATUS_TEXT, exportErrorMessage, exportFailureText, exportsKeys,
  formatNameOf, getReportExport, listReportExports, loadErrorDescription, openDownloadLink, reportExportDownloadLink, type ReportExportItem,
} from "./api-exports";
import { useReportMembers, useReportsPermissions } from "./api-schedules";
import { formatInstant, formatInteger } from "./format";
import { useReportsCompanyId } from "./hooks";
import { reportsKeys } from "./keys";

/** Enquanto algum pedido está na fila ou sendo gerado, a lista pergunta de novo ao servidor a cada 5 segundos. */
export const EXPORTS_POLL_MS = 5000;

const PENDING: readonly string[] = ["pendente", "gerando"];
const dateOf = (iso: string, timeZone: InstantZone): string => formatInstant(iso, timeZone).slice(0, 10);

function StatusCell({ item, timeZone }: { item: ReportExportItem; timeZone: InstantZone }) {
  if (item.status === "expirado") {
    return (
      <div className="space-y-0.5">
        <p className="font-medium text-foreground">{item.expiresAt ? `Expirou em ${dateOf(item.expiresAt, timeZone)}` : EXPORT_STATUS_TEXT.expirado}</p>
        <p className="text-xs text-muted-foreground">O arquivo foi apagado depois de 7 dias. Peça a exportação de novo.</p>
      </div>
    );
  }
  if (item.status === "falhou") {
    return (
      <div className="space-y-0.5">
        <p className="font-medium text-foreground">{EXPORT_STATUS_TEXT.falhou}</p>
        <p className="text-xs text-muted-foreground">{exportFailureText(item.errorCode)}</p>
      </div>
    );
  }
  return (
    <div className="space-y-0.5">
      <p className="font-medium text-foreground">{EXPORT_STATUS_TEXT[item.status]}</p>
      {item.status === "pronto" && item.expiresAt ? <p className="text-xs text-muted-foreground">{`Vence em ${dateOf(item.expiresAt, timeZone)}`}</p> : null}
      {item.status === "pronto" && !item.capabilities.download ? (
        <p className="text-xs text-muted-foreground">O seu acesso de agora não abre este arquivo. Exporte o relatório de novo ou peça acesso a quem administra a empresa.</p>
      ) : null}
    </div>
  );
}

/**
 * F6-F3 (REQ-F6-016, REQ-F6-017) — aba "Exportações": os pedidos de arquivo da empresa, como o servidor os guarda. As próprias
 * (quem autoriza vê todas, com "Pedido por"). "Gerando" vira "Pronto" sozinho; pronto tem "Baixar" quando o servidor diz que
 * entrega (`capabilities.download`; ele reconfere e dá o link de 5 minutos); vencido mostra "Expirou em DD/MM/AAAA" sem botão; falha diz o motivo e o que fazer. Datas e horas
 * no fuso da empresa, com o fuso escrito. O link do e-mail de um envio agendado traz `?id=`: aquele arquivo aparece no alto, mesmo
 * que já tenha saído das 50 mais recentes. Nada é calculado aqui.
 */
export function ExportsList() {
  const companyZone = useCompanyZone();
  const permissions = useReportsPermissions();
  const { tenant } = useTenant();
  const me = tenant?.membership?.userId ?? "";
  const companyId = useReportsCompanyId();
  const headingId = useId();
  const [downloading, setDownloading] = useState<string | null>(null);

  const list = useQuery({
    queryKey: exportsKeys.list(companyId),
    queryFn: listReportExports,
    enabled: permissions.view,
    retry: false,
    refetchInterval: (query) => (query.state.data?.items.some((item) => PENDING.includes(item.status)) ? EXPORTS_POLL_MS : false),
  });
  const library = useQuery({ queryKey: reportsKeys.library(companyId), queryFn: listReportLibrary, enabled: permissions.view, retry: false });
  const seeAll = list.data?.capabilities.seeAll ?? false;
  const members = useReportMembers(seeAll);
  const linkedId = useSearchParams()[0].get("id") ?? "";
  const linked = useQuery({
    queryKey: exportsKeys.one(companyId, linkedId),
    queryFn: () => getReportExport(linkedId),
    enabled: permissions.view && linkedId !== "",
    retry: false,
    refetchInterval: (query) => (query.state.data && PENDING.includes(query.state.data.status) ? EXPORTS_POLL_MS : false),
  });
  const download = useMutation({ mutationFn: async (item: ReportExportItem) => openDownloadLink((await reportExportDownloadLink(item.id)).url) });

  if (!permissions.view) {
    return <ScreenState kind="forbidden" headingLevel="h2" description="Para ver as exportações é preciso ter acesso a Relatórios. Peça acesso a quem administra a empresa." />;
  }

  const titles = new Map((library.data ?? []).map((report) => [report.key, report.title] as const));
  const titleOf = (item: ReportExportItem): string => (item.sourceKind === "personalizado" ? "Relatório personalizado" : titles.get(item.reportKey ?? "") ?? item.reportKey ?? "Relatório");
  const timeZone = list.data?.timeZone ?? companyZone;

  const runDownload = async (item: ReportExportItem) => {
    setDownloading(item.id);
    try {
      await download.mutateAsync(item);
    } catch (error) {
      toast.error(exportErrorMessage(error, "Não foi possível baixar o arquivo agora. Tente de novo."));
      void list.refetch();
      if (linkedId !== "") void linked.refetch();
    } finally {
      setDownloading(null);
    }
  };

  const downloadButton = (item: ReportExportItem) => (item.capabilities.download ? (
    <Button type="button" variant="outline" className="h-11 w-full sm:w-auto" aria-label={`Baixar ${titleOf(item)} em ${formatNameOf(item.format)}`} disabled={downloading === item.id} onClick={() => void runDownload(item)}>
      <Download aria-hidden="true" className="mr-2 h-4 w-4" />Baixar
    </Button>
  ) : null);

  const columns: DataTableColumn<ReportExportItem>[] = [
    { id: "relatorio", header: "Relatório", cell: (item) => <span className="font-medium text-foreground">{titleOf(item)}</span> },
    { id: "formato", header: "Formato", cell: (item) => formatNameOf(item.format) },
    { id: "pedido", header: "Pedido em", cell: (item) => formatInstant(item.createdAt, timeZone) },
    ...(seeAll
      ? [{ id: "pedidoPor", header: "Pedido por", cell: (item: ReportExportItem) => (item.requestedBy === me ? "Você" : members.nameOf(item.requestedBy) ?? "Pessoa da empresa") }]
      : []),
    { id: "situacao", header: "Situação", cell: (item) => <StatusCell item={item} timeZone={timeZone} /> },
    { id: "linhas", header: "Linhas", className: "text-right tabular-nums", cell: (item) => (item.rowCount === null ? "—" : formatInteger(item.rowCount)) },
    { id: "acoes", header: "Ações", cell: downloadButton },
  ];

  let body;
  if (list.isPending) {
    body = <ScreenState kind="loading" title="Carregando as exportações…" />;
  } else if (list.isError) {
    body = <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as exportações" {...loadErrorDescription(list.error)} action={{ label: "Tentar de novo", onClick: () => void list.refetch() }} />;
  } else {
    body = (
      <>
        <DataTable<ReportExportItem>
          label="Exportações"
          columns={columns}
          rows={list.data.items}
          getRowId={(item) => item.id}
          state="ready"
          emptyState={(
            <ScreenState
              kind="empty"
              headingLevel="h2"
              title="Nenhuma exportação ainda"
              description="Relatórios pequenos baixam na hora; os grandes são gerados em segundo plano. Todos aparecem nesta lista, e cada arquivo fica disponível por 7 dias."
              action={{ label: "Abrir a biblioteca", to: "?aba=biblioteca" }}
            />
          )}
        />
        {list.data.items.length > 0 ? (
          <p className="text-xs text-muted-foreground">
            Horários no fuso {timeZone ?? "de Brasília"}. Cada arquivo fica disponível por 7 dias.
            {list.data.items.length >= EXPORT_LIST_LIMIT ? ` A lista mostra as ${EXPORT_LIST_LIMIT} exportações mais recentes.` : ""}
          </p>
        ) : null}
      </>
    );
  }

  return (
    <section aria-labelledby={headingId} className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <h2 id={headingId} className="text-lg font-semibold text-foreground">Exportações</h2>
          <p className="text-sm text-muted-foreground">
            {seeAll ? "Os arquivos pedidos por você e pelas outras pessoas da empresa." : "Os arquivos que você pediu."} O arquivo é conferido de novo pelo servidor na hora de baixar.
          </p>
        </div>
        <Button type="button" variant="outline" className="h-11 w-full sm:w-auto" disabled={list.isFetching} onClick={() => void list.refetch()}>
          <RefreshCw aria-hidden="true" className="mr-2 h-4 w-4" />Atualizar a lista
        </Button>
      </div>
      {linkedId !== "" ? (
        <section aria-labelledby={`${headingId}-link`} className="space-y-2 rounded-lg border border-info/40 bg-info/10 p-3 text-sm">
          <h3 id={`${headingId}-link`} className="font-medium text-foreground">Arquivo do link que você abriu</h3>
          {linked.isPending ? <p role="status" className="text-muted-foreground">Buscando o arquivo…</p> : null}
          {linked.isError ? (
            <p role="alert" className="text-foreground">
              {exportErrorMessage(linked.error, "Não foi possível abrir este arquivo agora. Tente de novo.")} Se o e-mail era de outra empresa, troque de empresa no alto da tela.
            </p>
          ) : null}
          {linked.data ? (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="space-y-0.5">
                <p className="font-medium text-foreground">{titleOf(linked.data)}</p>
                <StatusCell item={linked.data} timeZone={timeZone} />
              </div>
              {downloadButton(linked.data)}
            </div>
          ) : null}
        </section>
      ) : null}

      {body}
    </section>
  );
}
