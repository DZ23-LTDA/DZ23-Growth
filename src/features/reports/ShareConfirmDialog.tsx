import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";

import {
  COMPARISON_LABELS, builderKeys, builderErrorMessage, periodText, previewDefinitionShare, previewViewShare, serverCodeOf, shareDefinition, shareView, useRefreshBuilder,
  type DefinitionSharePreview, type ViewSharePreview,
} from "./api-builder";
import { useReportsCompanyId } from "./hooks";
import { REPORT_FILTER_FIELDS } from "./ReportFilters";

export interface ShareConfirmDialogProps {
  kind: "definition" | "view";
  id: string | null;
  /** Nome do relatório de uma visão (a prévia do servidor traz só a chave). */
  targetTitle?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onShared?: () => void;
}

interface ShareSummary { name: string; description: string | null; lines: Array<readonly [string, string]>; notice: string; hash: string }

const listText = (items: readonly string[], none: string) => (items.length > 0 ? items.join(", ") : none);

function definitionSummary(preview: DefinitionSharePreview, hash: string): ShareSummary {
  return {
    name: preview.name, description: preview.description, notice: preview.notice, hash,
    lines: [
      ["Conjunto de dados", preview.datasetLabel],
      ["Agrupado por", listText(preview.dimensions, "Sem agrupamento")],
      ["Medidas", listText(preview.measures, "Nenhuma")],
      ["Filtros", listText(preview.filters, "Nenhum")],
      ["Período", periodText(preview.period)],
      ["Comparação", COMPARISON_LABELS[preview.comparison] ?? "Nenhuma"],
      ["Quem vê", "Toda a empresa (cada pessoa com o próprio acesso)"],
    ],
  };
}

/** Filtro guardado na visão da biblioteca → "Canal: Caixa (PDV)" pelos rótulos da própria tela; sem rótulo, a chave. */
function libraryFilterText(reportKey: string, key: string, value: string): string {
  const field = REPORT_FILTER_FIELDS[reportKey]?.find((entry) => entry.name === key);
  if (!field) return `${key}: ${value}`;
  if (field.kind === "select") return `${field.label}: ${field.options.find((option) => option.value === value)?.label ?? value}`;
  return `${field.label}: ${value}`;
}

function viewSummary(preview: ViewSharePreview, hash: string, targetTitle: string | undefined): ShareSummary {
  const library = preview.target.kind === "biblioteca";
  const filters = preview.filters;
  const period = library ? { ...(typeof filters.preset === "string" ? { preset: filters.preset } : {}), ...(typeof filters.from === "string" ? { from: filters.from, to: filters.to } : {}) } : filters.period;
  const extra = library && preview.target.kind === "biblioteca"
    ? Object.entries(filters).filter(([key, value]) => !["preset", "from", "to"].includes(key) && typeof value === "string").map(([key, value]) => libraryFilterText((preview.target as { reportKey: string }).reportKey, key, String(value)))
    : [];
  return {
    name: preview.name, description: null, notice: preview.notice, hash,
    lines: [
      ["Relatório", targetTitle ?? (library ? "Relatório da biblioteca" : "Relatório personalizado")],
      ["Período", periodText(period)],
      ["Filtros", listText(extra, "Nenhum")],
      ["Comparação", COMPARISON_LABELS[preview.comparison] ?? "Nenhuma"],
      ["Quem vê", "Toda a empresa (cada pessoa com o próprio acesso)"],
    ],
  };
}

/**
 * Compartilhar com a empresa (R-F6-01, confirmação vinculada): primeiro a PRÉVIA do servidor (o que vai e para quem), depois a confirmação
 * com o `previewHash` daquela prévia. Se o item mudou no meio, o servidor responde 409 `REPORT_PREVIEW_STALE`: a tela diz "mudou. Confira de
 * novo.", recarrega a prévia e só compartilha com o hash novo, depois de a pessoa ler de novo e confirmar. Quem não pode (só dono e
 * administrador) nem chega aqui: o botão não aparece; se chegar, o servidor recusa e a mensagem dele é mostrada.
 */
export function ShareConfirmDialog({ kind, id, targetTitle, open, onOpenChange, onShared }: ShareConfirmDialogProps) {
  const companyId = useReportsCompanyId();
  const refresh = useRefreshBuilder();
  const [stale, setStale] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);

  const preview = useQuery({
    queryKey: [...builderKeys.all(companyId), "share-preview", kind, id ?? ""],
    queryFn: async (): Promise<ShareSummary> => {
      if (kind === "definition") {
        const result = await previewDefinitionShare(id ?? "");
        return definitionSummary(result.preview, result.previewHash);
      }
      const result = await previewViewShare(id ?? "");
      return viewSummary(result.preview, result.previewHash, targetTitle);
    },
    enabled: open && id !== null,
    retry: false,
    gcTime: 0,
    staleTime: 0,
  });

  const close = (next: boolean) => {
    if (!next) {
      setStale(false);
      setFailure(null);
    }
    onOpenChange(next);
  };

  const confirm = async () => {
    const summary = preview.data;
    if (!summary || id === null || sharing) return;
    setSharing(true);
    setFailure(null);
    setStale(false);
    try {
      if (kind === "definition") await shareDefinition(id, summary.hash);
      else await shareView(id, summary.hash);
      toast.success(kind === "definition" ? "Relatório compartilhado com a empresa." : "Visão compartilhada com a empresa.");
      void refresh();
      onShared?.();
      close(false);
    } catch (error) {
      if (serverCodeOf(error) === "REPORT_PREVIEW_STALE") {
        setStale(true);
        void preview.refetch();
      } else {
        setFailure(builderErrorMessage(error));
      }
    } finally {
      setSharing(false);
    }
  };

  const loadFailure = preview.isError ? builderErrorMessage(preview.error) : null;
  const summary = preview.data;
  const reviewing = preview.isFetching && summary !== undefined;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent aria-busy={preview.isFetching}>
        <DialogHeader>
          <DialogTitle>Compartilhar com a empresa</DialogTitle>
          <DialogDescription>Confira o que vai ser compartilhado e confirme. Nada é compartilhado antes disso.</DialogDescription>
        </DialogHeader>

        {stale ? <p role="status" className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm font-medium text-foreground">{kind === "definition" ? "A definição mudou. Confira de novo." : "A visão mudou. Confira de novo."}</p> : null}
        {failure ? <p role="alert" className="rounded-md border border-danger/50 bg-danger/10 p-3 text-sm text-foreground">{failure}</p> : null}
        {loadFailure ? <p role="alert" className="rounded-md border border-danger/50 bg-danger/10 p-3 text-sm text-foreground">{loadFailure}</p> : null}

        {preview.isPending && !loadFailure ? (
          <div role="status" aria-label="Carregando a prévia" className="space-y-2"><Skeleton className="h-5 w-2/3" /><Skeleton className="h-16 w-full" /></div>
        ) : null}

        {summary && !loadFailure ? (
          <div className="space-y-3 text-sm">
            <p className="text-base font-semibold text-foreground">{summary.name}</p>
            {summary.description ? <p className="text-muted-foreground">{summary.description}</p> : null}
            <dl className="space-y-2">
              {summary.lines.map(([label, value]) => (
                <div key={label} className="grid grid-cols-1 gap-0.5 sm:grid-cols-3 sm:gap-3">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="min-w-0 break-words text-foreground sm:col-span-2">{value}</dd>
                </div>
              ))}
            </dl>
            <p className="text-muted-foreground">{summary.notice}</p>
          </div>
        ) : null}

        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" className="h-11" onClick={() => close(false)}>Cancelar</Button>
          {summary && !loadFailure ? (
            <Button type="button" className="h-11" disabled={sharing || reviewing} aria-busy={sharing} onClick={() => void confirm()}>
              {sharing ? <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" /> : null}Compartilhar com a empresa
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
