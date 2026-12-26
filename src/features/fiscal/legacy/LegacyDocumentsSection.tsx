import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { keepWithinCompany } from "@/features/keep-within-company";

import { FISCAL_MODEL_INFO } from "../../../../backend/shared/src/fiscal-document-models";
import { fiscalErrorInfo } from "../api";
import { triggerDownload } from "../download";
import { brl } from "../format";
import { useFiscalCompanyId } from "../hooks";
import { issuedOn } from "../received/labels";

import { fetchLegacyArtifact, legacyPresentation, listLegacyPage, type LegacyArtifactKind, type LegacyDocument } from "./api";

/** Situação crua do emissor antigo → texto para a pessoa; situação desconhecida aparece como veio (sem inventar). */
const STATUS_LABELS: Record<string, string> = {
  autorizado: "Autorizada",
  cancelado: "Cancelada",
  denegado: "Denegada",
  rejeitado: "Rejeitada",
  processando_autorizacao: "Em processamento",
  erro_autorizacao: "Com erro na autorização",
};

const statusText = (document: LegacyDocument): string => (
  document.cancelledAt ? STATUS_LABELS.cancelado! : (STATUS_LABELS[document.status] ?? document.status.replace(/_/gu, " "))
);

const modelText = (type: string): string => (type in FISCAL_MODEL_INFO ? FISCAL_MODEL_INFO[type as keyof typeof FISCAL_MODEL_INFO].label : type.toUpperCase());

/**
 * F4-L1 (telas) — "Notas do sistema anterior": uma seção discreta (fechada) no fim da lista "Todas" de Notas fiscais, SÓ LEITURA.
 * Mostra número, chave, data, valor e situação das notas emitidas antes do corte e deixa baixar o XML e o PDF; não emite, não
 * cancela e não reconsulta. Some quando não há nenhuma. Cancelar uma nota dessas é no portal do emissor.
 */
export function LegacyDocumentsSection() {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canView = can("fiscal", "view");
  const companyId = useFiscalCompanyId();
  // FIX-O9 (d): só as notas antigas (?legacy=true), em páginas; "Carregar mais" segue o cursor do servidor.
  const query = useInfiniteQuery({
    queryKey: ["fiscal", companyId, "legacy-documents"] as const,
    queryFn: ({ pageParam }) => listLegacyPage(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: keepWithinCompany(companyId),
    staleTime: 60_000,
    retry: false,
    enabled: canView && companyId !== "",
  });
  const [problem, setProblem] = useState<string | null>(null);
  const busyRef = useRef(false);
  const download = useMutation({
    mutationFn: async ({ document, kind }: { document: LegacyDocument; kind: LegacyArtifactKind }) => {
      const blob = await fetchLegacyArtifact(document.id, kind);
      const url = URL.createObjectURL(blob);
      const key = legacyPresentation(document).accessKey ?? document.reference;
      triggerDownload(url, `${key}.${kind === "xml" ? "xml" : "pdf"}`);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  });

  if (!canView || query.isPending) return null;

  // Erro na primeira página: aviso e tentar de novo. Erro ao carregar MAIS: a lista já lida fica e o aviso vai embaixo.
  if (query.isError && query.data === undefined) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <p>{fiscalErrorInfo(query.error, "Não foi possível consultar as notas do sistema anterior.").message}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>Tentar de novo</Button>
      </div>
    );
  }

  const items = query.data?.pages.flatMap((page) => page.items) ?? [];
  if (items.length === 0) return null;

  const run = async (document: LegacyDocument, kind: LegacyArtifactKind) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    try {
      await download.mutateAsync({ document, kind });
    } catch (error) {
      setProblem(fiscalErrorInfo(error, "Não foi possível baixar o arquivo. Tente de novo.").message);
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <section aria-label="Notas do sistema anterior" className="rounded-lg border border-border">
      <details>
        <summary className="cursor-pointer rounded-lg px-4 py-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {`Notas do sistema anterior (${items.length}${query.hasNextPage ? "+" : ""})`}
        </summary>
        <div className="space-y-3 px-4 pb-4">
          <div role="note" className="space-y-1 rounded-md border border-border bg-muted/40 p-3 text-sm">
            <p>Estas notas foram emitidas pelo sistema anterior. Aqui você só consulta e baixa os arquivos.</p>
            <p>O cancelamento dessas notas é feito no portal do emissor.</p>
          </div>
          <ul aria-label="Notas do sistema anterior" className="space-y-2">
            {items.map((document) => {
              const view = legacyPresentation(document);
              const number = view.number ? `Nº ${view.number}${view.series ? ` · série ${view.series}` : ""}` : "Aguardando número";
              const title = `${modelText(document.type)} ${number}`;
              return (
                <li key={document.id} className="flex flex-wrap items-start justify-between gap-3 rounded-md border border-border p-3 text-sm">
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-medium">{`${modelText(document.type)} · ${number}`}</p>
                    <p className="break-all text-xs text-muted-foreground">{view.accessKey ?? `Referência ${document.reference}`}</p>
                    <p className="text-xs text-muted-foreground">{`Registrada em ${issuedOn(document.createdAt, companyZone)}`}</p>
                  </div>
                  <div className="space-y-0.5 text-right">
                    <p className="tabular-nums">{view.totalCents === null ? "—" : brl(view.totalCents)}</p>
                    <p className="text-xs text-muted-foreground">{statusText(document)}</p>
                  </div>
                  <div className="flex w-full flex-wrap gap-2 sm:w-auto">
                    <Button type="button" size="sm" variant="outline" className="min-h-9" aria-label={`Baixar XML — ${title}`} disabled={download.isPending} onClick={() => void run(document, "xml")}>Baixar XML</Button>
                    <Button type="button" size="sm" variant="outline" className="min-h-9" aria-label={`Baixar PDF — ${title}`} disabled={download.isPending} onClick={() => void run(document, "danfe")}>Baixar PDF</Button>
                  </div>
                </li>
              );
            })}
          </ul>
          {query.hasNextPage ? (
            <Button type="button" size="sm" variant="outline" className="min-h-9" aria-label="Carregar mais notas do sistema anterior"
              disabled={query.isFetchingNextPage} aria-busy={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
              Carregar mais
            </Button>
          ) : null}
          {query.isFetchNextPageError ? (
            <p role="alert" className="text-sm text-danger">{fiscalErrorInfo(query.failureReason, "Não foi possível carregar mais notas. Tente de novo.").message}</p>
          ) : null}
          {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm font-medium text-danger">{problem}</p> : null}
        </div>
      </details>
    </section>
  );
}
