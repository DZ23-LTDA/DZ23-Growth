import { useId } from "react";

import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/http/ApiError";
import { formatBRL, fromCents } from "@/lib/money";

import { useLateChargesQuery } from "./hooks";

const brl = (cents: number) => formatBRL(fromCents(cents));

/**
 * R27-D5: juros e multas recebidos em vendas com CBS e IBS, para levar ao contador (o DZ23 não emite nota de débito). Só leitura, do servidor.
 * Sem nenhum no período, ou sem acesso às contas a receber da empresa inteira, a lista não aparece.
 */
export function LateChargesList({ from, to }: { from: string; to: string }) {
  const titleId = useId();
  const query = useLateChargesQuery(from, to);
  if (query.isError && !query.data) {
    if (query.error instanceof ApiError && query.error.httpStatus === 403) return null;
    return (
      <p className="text-sm text-muted-foreground">
        Não foi possível conferir os juros e multas do período.{" "}
        <button type="button" className="font-medium text-primary underline underline-offset-4" onClick={() => void query.refetch()}>Tentar de novo</button>
      </p>
    );
  }
  const first = query.data?.pages[0];
  if (!first?.count) return null;
  return (
    <section aria-labelledby={titleId} className="space-y-2 rounded-lg border border-border p-3 text-sm">
      <h3 id={titleId} className="font-semibold text-foreground">Juros e multas para o contador</h3>
      <p className="text-muted-foreground">Recebidos em vendas com CBS e IBS. Eles também pagam esses impostos, e o DZ23 não emite a nota de débito: mostre esta lista ao seu contador.</p>
      <ul className="divide-y divide-border">
        {query.data!.pages.flatMap((page) => page.items).map((item, index) => (
          <li key={`${item.documentId}-${item.receivedOn}-${index}`} className="flex items-baseline justify-between gap-3 py-1.5">
            <span className="min-w-0 break-words">{item.receivedOn.split("-").reverse().join("/")} · {item.documentNumber ?? item.description}</span>
            <span className="shrink-0 tabular-nums">{brl(item.amountCents)}</span>
          </li>
        ))}
      </ul>
      {query.hasNextPage ? <Button type="button" size="sm" variant="outline" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>Ver mais</Button> : null}
      <p className="flex justify-between gap-3 border-t border-border pt-2 font-semibold"><span>Total do período ({first.count})</span><span className="tabular-nums">{brl(first.totalCents)}</span></p>
    </section>
  );
}
