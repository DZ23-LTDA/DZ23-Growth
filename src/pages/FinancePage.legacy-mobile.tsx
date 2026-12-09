import { Check } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatFinanceDueDate } from "@/lib/date-fields";
import type { Invoice, InvoiceStatus } from "@/services/finance.service";

/**
 * LEGADO (F3-I1): a lista de cartões do Financeiro ANTES do domínio novo de títulos. A tela nova
 * (`src/features/finance/TitlesList.tsx`) não usa isto. Fica só porque `responsive-business-lists.test.tsx`
 * (fora da trava da I1) ainda importa `InvoiceMobileList` de `./FinancePage`. Sai junto com esse teste: ver
 * `evidencias/F03/I1/juncoes.md`, junção 3.
 */
const STATUS_LABEL: Record<InvoiceStatus, string> = { rascunho: "Rascunho", aberta: "Aberta", paga: "Paga", vencida: "Vencida", cancelada: "Cancelada" };
const brl = (value: number) => value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

export function InvoiceMobileList({ items, payable, onDetail, onStatus }: {
  items: Invoice[];
  payable?: boolean;
  onEdit?: (invoice: Invoice) => void;
  onDelete?: (id: string) => void;
  onDetail: (invoice: Invoice) => void;
  onStatus: (id: string, status: InvoiceStatus, message: string) => void;
}) {
  return (
    <div className="space-y-3 p-3 md:hidden" data-testid="finance-mobile-list">
      {items.map((invoice) => (
        <article key={invoice.id} className="rounded-xl border bg-card p-4 shadow-sm">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0"><p className="text-xs text-muted-foreground">{payable ? "Fornecedor" : "Cliente"}</p><h3 className="truncate font-semibold">{invoice.customer}</h3></div>
            <Badge variant="secondary">{STATUS_LABEL[invoice.status]}</Badge>
          </div>
          <p className="mt-2 text-sm">{invoice.description}</p>
          <div className="mt-3 grid grid-cols-2 gap-3 text-sm">
            <div><p className="text-xs text-muted-foreground">Valor</p><p className="font-semibold">{brl(invoice.amount)}</p></div>
            <div><p className="text-xs text-muted-foreground">Vencimento</p><p>{formatFinanceDueDate(invoice.dueAt)}</p></div>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => onDetail(invoice)}>Detalhes</Button>
            {invoice.status !== "paga" ? <Button size="sm" variant="outline" onClick={() => onStatus(invoice.id, "paga", "Marcada como paga")}><Check className="mr-1 h-4 w-4" />Paga</Button> : null}
          </div>
        </article>
      ))}
    </div>
  );
}
