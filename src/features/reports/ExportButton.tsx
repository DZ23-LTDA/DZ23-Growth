import { useQueryClient } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { useRef, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { EXPORT_FORMATS, exportFileName, exportLibraryReport, type ExportFormat, type Period, type ReportQuery } from "./api";
import { getDefinition, useRefreshBuilder } from "./api-builder";
import {
  definitionExportQuery, exportDefinition, exportErrorMessage, exportFilters, exportsKeys, isKeyTaken, isTooLargeForNow, requestReportExport, saveBlobAs,
  type DefinitionRef, type ExportSource,
} from "./api-exports";
import { useReportsCompanyId } from "./hooks";

/** O que está na tela: um relatório da biblioteca com o período e os filtros dela, ou um relatório personalizado na versão aberta. */
type ExportButtonSource =
  | {
    reportKey: string;
    /** O período e os filtros que estão na tela (o arquivo leva todas as linhas deles, sem página nem comparação). */
    query: ReportQuery;
    definition?: undefined;
  }
  | { definition: DefinitionRef; reportKey?: undefined; query?: undefined };

export type ExportButtonProps = ExportButtonSource & {
  /** Período que o servidor devolveu para o relatório da tela (dá nome ao arquivo). `null` enquanto não há resultado. */
  period: Period | null;
  /** Desliga os botões enquanto o relatório da tela não está pronto. */
  disabled?: boolean;
};

/**
 * F6-F3 (REQ-F6-016, R-F6-18) — exportar um relatório pelo SERVIDOR. Os botões vêm da lista de formatos (`EXPORT_FORMATS`: o PDF
 * entra com uma linha na lista) e só aparecem para quem tem "relatórios: ver". Até 5.000 linhas o arquivo desce na hora; acima
 * disso o servidor responde que é grande demais, e a tela faz o pedido em segundo plano (idempotente: a mesma chave devolve o mesmo
 * pedido) e manda acompanhar na aba Exportações. A chave só vale enquanto o pedido está na fila: se o servidor devolve um pedido já
 * encerrado (falhou, venceu ou já ficou pronto) ou diz que ela é de outro período, a tela pede de novo com chave nova (FIX-F6-W5: antes
 * dizia "Vamos gerar" e nada era gerado). Nada é calculado aqui.
 *
 * F6-FIX-EXPORTA (J2-D24) — o relatório personalizado usa o mesmo caminho. O arquivo na hora sai da versão ATUAL da definição; por isso, depois
 * de baixar, a tela confere a versão: se outra pessoa alterou o relatório, o arquivo é descartado e a versão que está na tela é pedida em
 * segundo plano (o servidor guarda as versões), com o aviso e o botão de atualizar.
 */
export function ExportButton({ reportKey, query, definition, period, disabled = false }: ExportButtonProps) {
  const { can } = useAccess();
  const companyId = useReportsCompanyId();
  const queryClient = useQueryClient();
  const keeper = useRef(createIdempotencyKeeper("relatorio-exportacao"));
  const [exporting, setExporting] = useState<ExportFormat | null>(null);
  /** O pedido em segundo plano; `changedFrom` = a versão que estava na tela quando se viu que o relatório tinha mudado. */
  const [queued, setQueued] = useState<{ changedFrom: number | null } | null>(null);
  const refreshReport = useRefreshBuilder();

  if (!can("reports", "view")) return null;

  const requestInBackground = async (format: ExportFormat, source: ExportSource, sourceKey: string, sent: ReportQuery) => {
    const request = () => requestReportExport({ ...source, format, query: sent, idempotencyKey: keeper.current.keyFor(`${sourceKey}|${format}|${JSON.stringify(exportFilters(sent))}`) });
    try {
      const { export: found, replayed } = await request();
      if (!replayed || found.status === "pendente" || found.status === "gerando") return;
    } catch (error) {
      if (!isKeyTaken(error)) throw error;
    }
    keeper.current.reset();
    await request();
  };

  const runExport = async (format: ExportFormat) => {
    if (!period) return;
    setExporting(format);
    setQueued(null);
    const inBackground = async (changedFrom: number | null) => {
      try {
        if (definition) await requestInBackground(format, { definition }, `personalizado:${definition.id}:${definition.version}`, definitionExportQuery(period));
        else await requestInBackground(format, { reportKey }, reportKey, query);
        setQueued({ changedFrom });
        void queryClient.invalidateQueries({ queryKey: exportsKeys.list(companyId) });
      } catch (requestError) {
        toast.error(exportErrorMessage(requestError, "Não foi possível pedir o arquivo agora. Tente de novo."));
      }
    };
    try {
      const file = definition ? await exportDefinition(definition.id, format, period) : await exportLibraryReport(reportKey, format, query);
      if (definition && (await getDefinition(definition.id)).version !== definition.version) {
        await inBackground(definition.version);
        return;
      }
      saveBlobAs(file, exportFileName(definition ? "personalizado" : reportKey, format, period));
      toast.success("Arquivo gerado pelo servidor e salvo no seu aparelho.");
    } catch (error) {
      if (isTooLargeForNow(error)) await inBackground(null);
      else toast.error(exportErrorMessage(error));
    } finally {
      setExporting(null);
    }
  };

  const busy = disabled || exporting !== null;
  return (
    <div className="flex flex-col gap-2 sm:items-end">
      <div role="group" aria-label="Exportar" className="flex flex-col gap-2 sm:flex-row">
        {EXPORT_FORMATS.map((entry) => (
          <Button key={entry.format} type="button" variant="outline" className="h-11 w-full sm:w-auto" disabled={busy} onClick={() => void runExport(entry.format)}>
            <Download aria-hidden="true" className="mr-2 h-4 w-4" />{entry.label}
          </Button>
        ))}
      </div>
      {queued ? (
        <div role="status" className="rounded-lg border border-info/40 bg-info/10 p-3 text-sm sm:max-w-sm">
          <p className="font-medium text-foreground">Vamos gerar em segundo plano</p>
          <p className="text-muted-foreground">
            {queued.changedFrom === null
              ? "O relatório é grande para baixar na hora. O arquivo fica pronto em alguns minutos e vale por 7 dias."
              : `O relatório foi alterado depois que você o abriu. O arquivo sai como estava na sua tela (versão ${queued.changedFrom}), fica pronto em alguns minutos e vale por 7 dias.`}
          </p>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            {definition && queued.changedFrom === definition.version ? <Button type="button" variant="outline" className="h-11" onClick={() => void refreshReport()}>Atualizar a tela</Button> : null}
            <Button asChild variant="link" className="h-11 px-0">
              <Link to={{ search: "?aba=exportacoes" }}>Ver exportações</Link>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
