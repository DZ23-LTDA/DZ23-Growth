import { useInfiniteQuery } from "@tanstack/react-query";
import { useContext } from "react";

import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { TenantContext } from "@/contexts/tenant-context";
import { ApiError } from "@/lib/http/ApiError";
import { formatBRL, fromCents } from "@/lib/money";
import { cn } from "@/lib/utils";

import { RECEIVABLE_STATUS_LABELS, dateBR, listPartyReceivablesPage, salesReportKeys } from "./api";
import { SaleOriginLink } from "./SaleLinks";

const PAGE_SIZE = 20;

function forbiddenMessage(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.httpStatus !== 403) return null;
  return error.message || "Seu perfil não vê todas as contas a receber deste cadastro.";
}

/**
 * F2-G8 — títulos a receber da pessoa pela rota própria (F2-FIX7, `GET /api/parties/:id/receivables`),
 * paginada no servidor, com "Venda nº N" ligando ao detalhe da venda. Quem não vê TODAS as contas a
 * receber recebe 403 do servidor; a tela explica sem virar erro genérico.
 */
export function PartyReceivablesList({ partyId, allowed }: { partyId: string; allowed: boolean }) {
  const companyId = useContext(TenantContext)?.tenant?.company?.id ?? "";
  const query = useInfiniteQuery({
    queryKey: salesReportKeys.partyReceivables(companyId, partyId),
    queryFn: ({ pageParam }) => listPartyReceivablesPage(partyId, { page: pageParam, pageSize: PAGE_SIZE }),
    initialPageParam: 1,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((sum, page) => sum + page.items.length, 0);
      return loaded < last.total && last.items.length > 0 ? last.page + 1 : undefined;
    },
    enabled: allowed && partyId !== "",
  });

  if (!allowed) {
    return <p className="text-sm text-muted-foreground">Seu perfil não inclui contas a receber. Peça a quem administra a empresa para liberar.</p>;
  }
  if (query.isPending) return <ScreenState kind="loading" title="Carregando os títulos…" />;
  if (query.isError) {
    const forbidden = forbiddenMessage(query.error);
    if (forbidden) return <p className="text-sm text-muted-foreground">{forbidden}</p>;
    return (
      <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os títulos"
        description="Confira a internet e tente de novo." action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
    );
  }

  const items = query.data.pages.flatMap((page) => page.items);
  const total = query.data.pages.at(-1)?.total ?? items.length;
  if (items.length === 0) {
    return <p className="text-sm text-muted-foreground">Nenhuma conta a receber ligada a este cadastro.</p>;
  }
  return (
    <div className="space-y-3">
      <ul aria-label="Contas a receber deste cadastro" className="space-y-2">
        {items.map((title) => (
          <li key={title.id} className="flex flex-wrap items-baseline justify-between gap-2 rounded-md border border-border p-3 text-sm">
            <span className="min-w-0 break-words font-medium text-foreground">{title.description}</span>
            <span className="tabular-nums text-foreground">{formatBRL(fromCents(title.amountCents))}</span>
            <span className="flex w-full flex-wrap items-center gap-x-2 text-muted-foreground">
              <span>Vence em {dateBR(title.dueDate)} ·</span>
              <span className={cn(title.status === "vencida" && "font-medium text-danger", title.status === "paga" && "text-success")}>
                {RECEIVABLE_STATUS_LABELS[title.status] ?? title.status}
              </span>
              {title.openCents > 0 && title.openCents !== title.amountCents ? (
                <span>· falta {formatBRL(fromCents(title.openCents))}</span>
              ) : null}
              <SaleOriginLink record={title} />
            </span>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        <span>{items.length} de {total} títulos</span>
        {query.hasNextPage ? (
          <Button type="button" variant="outline" size="sm" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
            {query.isFetchingNextPage ? "Carregando…" : "Carregar mais"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
