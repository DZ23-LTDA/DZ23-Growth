import { useCallback, useState } from "react";
import { useLocation, useNavigate } from "react-router";

import { PageHeader } from "@/components/ds/PageHeader";
import { useAccess } from "@/features/access/useAccess";

import { salesFormKindFromSearch } from "./openSalesForm";
import { SalesDocumentForm, type SalesFormDoneOptions, type SalesFormResult } from "./SalesDocumentForm";
import { KIND_LABELS, type SalesFormKind } from "./sales-form.schema";

/** Para onde a tela volta depois de salvar ou cancelar (a página Vendas, F2-G5). */
export const SALES_HOME_PATH = "/dashboard/vendas";

/**
 * F2-G3 — tela do formulário único (`/dashboard/vendas/novo?novo=orcamento|venda|contrato`).
 * O tipo vem do endereço (atalhos N O, N V, N K e menu "Novo"); sem permissão para nenhum tipo,
 * a tela diz o que falta em vez de mostrar um formulário que o servidor recusaria.
 *
 * Depois de salvar: volta para Vendas com `?documento=<id>` (e `&enviar=1` no "Salvar e enviar",
 * para a G5 abrir o envio do orçamento) ou `?contrato=<id>`.
 */
export function SalesFormScreen() {
  const location = useLocation();
  const navigate = useNavigate();
  const { can, status } = useAccess();
  const requested = salesFormKindFromSearch(location.search) ?? "venda";
  const allowed = (kind: SalesFormKind) => (kind === "recorrente" ? can("contracts", "create") : can("sales", "create"));
  const initialKind: SalesFormKind | null = allowed(requested)
    ? requested
    : (["venda", "orcamento", "recorrente"] as const).find(allowed) ?? null;
  const [kind, setKind] = useState<SalesFormKind | null>(initialKind);
  const title = KIND_LABELS[kind ?? initialKind ?? requested].title;

  const onKindChange = useCallback((next: SalesFormKind) => setKind(next), []);
  const onDone = useCallback((result: SalesFormResult, options: SalesFormDoneOptions) => {
    if (options.andNew) return;
    const params = new URLSearchParams();
    if ("kind" in result) {
      params.set("documento", result.id);
      if (options.send) params.set("enviar", "1");
    } else {
      params.set("contrato", result.id);
    }
    navigate(`${SALES_HOME_PATH}?${params.toString()}`);
  }, [navigate]);

  if (status === "loading") {
    return <p role="status" className="p-4 text-sm text-muted-foreground">Carregando permissões…</p>;
  }

  return (
    <div className="mx-auto w-full max-w-5xl">
      <PageHeader title={title} description="Orçamento, venda e venda recorrente no mesmo formulário." />
      {initialKind ? (
        <SalesDocumentForm initialKind={initialKind} onDone={onDone} onCancel={() => navigate(SALES_HOME_PATH)} onKindChange={onKindChange} />
      ) : (
        <p className="rounded-md border border-border bg-muted/40 p-4 text-sm">
          Seu perfil não permite criar vendas, orçamentos nem contratos. Peça acesso a quem administra a empresa.
        </p>
      )}
    </div>
  );
}
