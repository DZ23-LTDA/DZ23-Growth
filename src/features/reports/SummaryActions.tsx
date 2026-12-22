import { useQueryClient } from "@tanstack/react-query";
import { Download, List, Printer } from "lucide-react";
import { useRef, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { exportFileName, exportLibraryReport, type OperationalBlockKey, type Period, type ReportQuery } from "./api";
import { exportErrorMessage, exportFilters, exportsKeys, isKeyTaken, isTooLargeForNow, requestReportExport, saveBlobAs } from "./api-exports";
import { useReportsCompanyId } from "./hooks";

/** O relatório da biblioteca com a lista de cada área do resumo. "Clientes" era só um número, sem lista. */
export const BLOCK_REPORT: Readonly<Partial<Record<OperationalBlockKey, string>>> = {
  financeiro: "contas_do_periodo",
  crm: "oportunidades",
  caixa: "vendas_do_caixa",
  tarefas: "tarefas",
  produtos: "catalogo_itens",
  conversas: "atendimentos",
};
export const SUMMARY_REPORT = "resumo_operacional";

export interface SummaryActionsProps {
  reportKey: string;
  /** Nome da área, para quem usa leitor de tela ("CSV de Tarefas"). */
  name: string;
  /** O período que o servidor usou nos números da tela: o arquivo sai com os mesmos dias. */
  period: Period;
  filters?: Record<string, string>;
  /** A área tem uma lista para abrir na biblioteca. */
  list?: boolean;
  /** Números da tela ainda são do período anterior. */
  disabled?: boolean;
}

/**
 * FIX-L1 (R-F6-33): "CSV" e "Imprimir" no próprio cartão, como na tela antiga. O arquivo é o do SERVIDOR (D2/E2): mesma conferência de
 * acesso, mesma trilha. "Imprimir" abre o PDF numa aba, com a lista inteira. Acima de 5.000 linhas o pedido segue em segundo plano.
 */
export function SummaryActions({ reportKey, name, period, filters = {}, list = false, disabled = false }: SummaryActionsProps) {
  const { can } = useAccess();
  const companyId = useReportsCompanyId();
  const queryClient = useQueryClient();
  const keeper = useRef(createIdempotencyKeeper("relatorio-cartao"));
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState(false);

  if (!can("reports", "view")) return null;

  const query: ReportQuery = { preset: "personalizado", from: period.from, to: period.to, comparison: "nenhuma", page: 1, pageSize: 50, filters };

  /** A mesma regra do `ExportButton`: a chave só vale com o pedido na fila; encerrado, ou de outro período, pede de novo com chave nova. */
  const requestInBackground = async (format: "csv" | "pdf") => {
    const request = () => requestReportExport({ reportKey, format, query, idempotencyKey: keeper.current.keyFor(`${reportKey}|${format}|${JSON.stringify(exportFilters(query))}`) });
    try {
      const { export: found, replayed } = await request();
      if (!replayed || found.status === "pendente" || found.status === "gerando") return;
    } catch (error) {
      if (!isKeyTaken(error)) throw error;
    }
    keeper.current.reset();
    await request();
  };

  const generate = async (format: "csv" | "pdf", deliver: (file: Blob) => void, giveUp: () => void) => {
    setBusy(true);
    setQueued(false);
    try {
      deliver(await exportLibraryReport(reportKey, format, query));
    } catch (error) {
      giveUp();
      if (!isTooLargeForNow(error)) {
        toast.error(exportErrorMessage(error));
        return;
      }
      try {
        await requestInBackground(format);
        setQueued(true);
        void queryClient.invalidateQueries({ queryKey: exportsKeys.list(companyId) });
      } catch (requestError) {
        toast.error(exportErrorMessage(requestError, "Não foi possível pedir o arquivo agora. Tente de novo."));
      }
    } finally {
      setBusy(false);
    }
  };

  const downloadCsv = () => generate("csv", (file) => {
    saveBlobAs(file, exportFileName(reportKey, "csv", period));
    toast.success("Arquivo gerado pelo servidor e salvo no seu aparelho.");
  }, () => undefined);

  const print = () => {
    // A aba abre no clique: aberta só depois da resposta, o navegador a bloquearia.
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    return generate("pdf", (file) => {
      if (tab === null) {
        saveBlobAs(file, exportFileName(reportKey, "pdf", period));
        toast.success("O navegador bloqueou a nova aba. O PDF foi salvo no seu aparelho: abra e imprima.");
        return;
      }
      // O endereço fica vivo enquanto esta página existir: a pessoa pode imprimir ou recarregar a aba do PDF depois.
      tab.location.replace(URL.createObjectURL(file));
    }, () => tab?.close());
  };

  const off = disabled || busy;
  const full = list ? `de ${name}` : `do ${name}`;
  return (
    <div className="flex flex-col gap-2 sm:items-end">
      <div className="flex flex-wrap gap-1">
        <Button type="button" variant="ghost" className="h-11 px-3" aria-label={`CSV ${full}`} disabled={off} onClick={() => void downloadCsv()}>
          <Download aria-hidden="true" className="mr-1 h-4 w-4" />CSV
        </Button>
        <Button type="button" variant="ghost" className="h-11 px-3" aria-label={`Imprimir ${name}`} disabled={off} onClick={() => void print()}>
          <Printer aria-hidden="true" className="mr-1 h-4 w-4" />Imprimir
        </Button>
        {list ? (
          <Button asChild variant="ghost" className="h-11 px-3">
            <Link to={{ search: `?aba=biblioteca&relatorio=${reportKey}` }} aria-label={`Ver a lista de ${name}`}><List aria-hidden="true" className="mr-1 h-4 w-4" />Ver a lista</Link>
          </Button>
        ) : null}
      </div>
      {queued ? (
        <p role="status" className="text-sm text-muted-foreground">
          A lista é grande e vai ser gerada em segundo plano. <Link to={{ search: "?aba=exportacoes" }} className="font-medium text-primary underline underline-offset-4">Ver exportações</Link>
        </p>
      ) : null}
    </div>
  );
}
