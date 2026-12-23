import { useMemo, useRef, useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { ReceiptDialog } from "@/components/pos/ReceiptDialog";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { IssueFromOriginButton } from "@/features/fiscal/issue/IssueFromOriginButton";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { posErrorInfo, type PosSale } from "./api";
import { formatCents, formatDateTimeBR, METHOD_LABEL, plural } from "./format";
import { useCancelSale, useSaleCancelPreview, useShiftSales } from "./hooks";
import { ReasonDialog } from "./ReasonDialog";

/**
 * F5-D7 — vendas do turno, com o total que o servidor gravou. Cancelar (estornar) só com `pos.delete`: prévia do servidor
 * (dinheiro devolvido da gaveta do turno atual, cobranças do cartão a desfazer), motivo e `previewHash`. O estorno em dinheiro
 * ou Pix entra no fechamento do turno em que o cancelamento acontece (ADR-0008 §2.3: o servidor calcula).
 */
/**
 * Em "fechando" o cancelamento fica parado na tela: o estorno de cartão/Pix não trava o turno no servidor e ficaria fora do
 * fechamento que está sendo contado (risco aberto da D3/D4 registrado no LEDGER; a correção no servidor é da L1).
 */
const CLOSING_REASON = "Caixa em fechamento: cancele o fechamento antes de estornar uma venda, para o estorno entrar na contagem.";

export function ShiftSalesList({ shiftId, closing = false }: { shiftId: string; closing?: boolean }) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canCancel = can("pos", "delete");
  const query = useShiftSales(shiftId);
  const sales = useMemo(() => (query.data?.pages ?? []).flatMap((page) => page.items), [query.data]);
  const kind = useScreenState(query, { isEmpty: () => sales.length === 0 });
  const [target, setTarget] = useState<PosSale | null>(null);
  const [fiscalFor, setFiscalFor] = useState<string | null>(null);
  const [receiptOf, setReceiptOf] = useState<PosSale | null>(null);

  const columns: DataTableColumn<PosSale>[] = [
    { id: "when", header: "Hora", cell: (sale) => <SaleTime sale={sale} /> },
    { id: "items", header: "Itens", cell: (sale) => plural(sale.items.length, "item", "itens") },
    { id: "payments", header: "Pagamento", cell: (sale) => sale.payments.map((payment) => METHOD_LABEL[payment.method]).join(" + ") },
    { id: "total", header: "Total", cell: (sale) => formatCents(sale.totalCents), className: "text-right" },
    { id: "status", header: "Situação", cell: (sale) => (sale.status === "cancelada" ? "Cancelada" : "Concluída") },
    {
      id: "actions",
      header: "Ações",
      cell: (sale) => (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" aria-label={`Comprovante da venda de ${formatCents(sale.totalCents)} das ${formatDateTimeBR(sale.createdAt, companyZone)}`} onClick={() => setReceiptOf(sale)}>
            Comprovante
          </Button>
          {sale.status === "concluida" && sale.fiscal.canIssue ? (
            fiscalFor === sale.id
              ? <IssueFromOriginButton origin={{ kind: "pdv", posSaleId: sale.id }} type="nfce" label="Emitir NFC-e" allowedTypes={["nfce", "nfe"]} />
              : <Button type="button" size="sm" variant="outline" onClick={() => setFiscalFor(sale.id)}>Nota fiscal</Button>
          ) : null}
          {canCancel && sale.status === "concluida" ? (
            <Button type="button" size="sm" variant="outline" disabled={closing} title={closing ? CLOSING_REASON : undefined} aria-label={`Cancelar a venda de ${formatCents(sale.totalCents)} das ${formatDateTimeBR(sale.createdAt, companyZone)}`} onClick={() => setTarget(sale)}>
              Cancelar venda
            </Button>
          ) : null}
        </div>
      ),
    },
  ];

  if (kind === "forbidden" || kind === "error" || kind === "offline") {
    return <ScreenState kind={kind} headingLevel="h2" description={kind === "error" ? posErrorInfo(query.error).message : undefined}
      action={kind === "error" ? { label: "Tentar de novo", onClick: () => void query.refetch() } : undefined} />;
  }

  return (
    <section aria-label="Vendas do turno" className="space-y-3">
      {closing && canCancel ? <p className="text-sm text-muted-foreground">{CLOSING_REASON}</p> : null}
      <DataTable
        label="Vendas do turno"
        columns={columns}
        rows={sales}
        getRowId={(sale) => sale.id}
        state={query.isLoading ? "loading" : "ready"}
        emptyState={<ScreenState kind="empty" title="Nenhuma venda neste turno" description="As vendas do turno aparecem aqui assim que forem gravadas." headingLevel="h2" />}
      />
      {query.hasNextPage ? (
        <Button type="button" variant="outline" className="h-11" disabled={query.isFetchingNextPage} aria-busy={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          {query.isFetchingNextPage ? "Carregando mais vendas…" : "Carregar mais vendas"}
        </Button>
      ) : null}
      {receiptOf ? (
        <ReceiptDialog source={{ kind: "venda", saleId: receiptOf.id }} onClose={() => setReceiptOf(null)}
          fiscalAction={receiptOf.fiscal.canIssue ? <IssueFromOriginButton origin={{ kind: "pdv", posSaleId: receiptOf.id }} type="nfce" label="Emitir NFC-e" allowedTypes={["nfce", "nfe"]} /> : undefined} />
      ) : null}
      {target ? <CancelSaleDialog sale={target} onClose={() => setTarget(null)} /> : null}
    </section>
  );
}

/** R-F6-57: a venda feita sem internet conta no dia em que sobe; quando a hora em que foi feita é outra, a lista mostra as duas. */
function SaleTime({ sale }: { sale: PosSale }) {
  const companyZone = useCompanyZone();
  const received = formatDateTimeBR(sale.createdAt, companyZone);
  const sold = sale.soldOfflineAt ? formatDateTimeBR(sale.soldOfflineAt, companyZone) : received;
  if (sold === received) return <>{received}</>;
  return (
    <>
      <span className="block">{`Recebida em ${received}`}</span>
      <span className="block text-xs text-muted-foreground">{`Feita sem internet em ${sold}`}</span>
    </>
  );
}

function CancelSaleDialog({ sale, onClose }: { sale: PosSale; onClose: () => void }) {
  const companyZone = useCompanyZone();
  const [nonce, setNonce] = useState(0);
  const preview = useSaleCancelPreview(sale.id, nonce);
  const mutation = useCancelSale(sale.id);
  const keys = useRef(createIdempotencyKeeper("cancelar")).current;
  const [error, setError] = useState<string | null>(null);
  const data = preview.data;
  return (
    <ReasonDialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title="Cancelar a venda"
      description="O estoque volta pelo valor exato da saída e o financeiro é estornado."
      confirmLabel="Cancelar a venda"
      destructive
      busy={mutation.isPending}
      error={error}
      blockedReason={preview.isError ? posErrorInfo(preview.error).message : null}
      waiting={!data}
      onConfirm={(reason) => {
        if (!data) return;
        setError(null);
        mutation.mutate({ idempotencyKey: keys.keyFor(`${sale.id}:${data.previewHash}:${reason}`), previewHash: data.previewHash, reason }, {
          onSuccess: () => { keys.reset(); onClose(); },
          onError: (failure) => {
            const info = posErrorInfo(failure);
            setError(info.message);
            if (info.serverCode?.endsWith("_PREVIEW_STALE")) setNonce((value) => value + 1);
          },
        });
      }}
    >
      <div className="space-y-1 rounded-md bg-muted p-3">
        <p>{`Venda de ${formatCents(sale.totalCents)} das ${formatDateTimeBR(sale.createdAt, companyZone)}.`}</p>
        {data ? (
          <>
            {data.refundCashCents > 0 ? <p>{`Devolver ${formatCents(data.refundCashCents)} em dinheiro: sai da gaveta do turno aberto deste caixa.`}</p> : null}
            {data.cardTransactionIds.length > 0 ? <p>{`${plural(data.cardTransactionIds.length, "cobrança no cartão será desfeita", "cobranças no cartão serão desfeitas")} na maquininha.`}</p> : null}
          </>
        ) : preview.isLoading ? <p role="status">Carregando a prévia…</p> : null}
        <p className="text-xs text-muted-foreground">O cancelamento não se desfaz: para vender de novo, faça outra venda.</p>
      </div>
    </ReasonDialog>
  );
}
