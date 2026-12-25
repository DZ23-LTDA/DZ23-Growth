import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { purchaseErrorInfo, type PurchaseErrorInfo, type PurchaseOrder, type Quotation, type QuotationComparison } from "./api";
import { formatCents, formatDateBR, formatQty, parseMoneyToCents } from "./format";
import { useCancelQuotation, useChooseQuotation, useQuotation, useQuotationComparison, useRecordProposal } from "./hooks";
import { useLocationNames, useProductNames, useSupplierNames } from "./lookups";
import { ActionError, DetailRow, QuotationStatusBadge } from "./parts";
import { ReasonDialog } from "./ReasonDialog";

export interface QuotationCompareProps {
  quotationId: string | null;
  onOpenChange: (open: boolean) => void;
  /** Depois de gerar os pedidos: abre o primeiro para a pessoa seguir. */
  onOrdersCreated?: (orders: PurchaseOrder[]) => void;
}

type ComparisonItem = QuotationComparison["items"][number];

/**
 * F5-F1 — cotação aberta: propostas recebidas, comparativo com o menor preço de cada item (decidido pelo servidor), escolha
 * por item e "Gerar pedidos". Os totais por fornecedor e o menor preço são os do servidor.
 */
export function QuotationCompare({ quotationId, onOpenChange, onOrdersCreated }: QuotationCompareProps) {
  const quotation = useQuotation(quotationId);
  const open = quotationId !== null;
  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title="Cotação de compra">
      {quotation.isPending && open ? <ScreenState kind="loading" headingLevel="h2" title="Carregando a cotação…" /> : null}
      {quotation.isError ? <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar a cotação" description={purchaseErrorInfo(quotation.error).message} action={{ label: "Tentar de novo", onClick: () => void quotation.refetch() }} /> : null}
      {quotation.data ? <CompareBody quotation={quotation.data} onClose={() => onOpenChange(false)} onOrdersCreated={onOrdersCreated} /> : null}
    </SidePanel>
  );
}

function CompareBody({ quotation, onClose, onOrdersCreated }: { quotation: Quotation; onClose: () => void; onOrdersCreated?: (orders: PurchaseOrder[]) => void }) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const comparison = useQuotationComparison(quotation.id, quotation.version, quotation.proposals.length > 0);
  const { nameOf: supplierName } = useSupplierNames();
  const { nameOf: productName } = useProductNames();
  const open = quotation.status === "aberta";

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <QuotationStatusBadge status={quotation.status} />
        <span className="text-sm text-muted-foreground">{`Responder até ${formatDateBR(quotation.dueOn, companyZone)}`}</span>
      </div>
      {quotation.cancelReason ? <p className="text-sm text-muted-foreground">{`Motivo do cancelamento: ${quotation.cancelReason}`}</p> : null}

      {quotation.proposals.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nenhum fornecedor respondeu ainda. Registre a proposta de cada um para comparar os preços.</p>
      ) : comparison.isPending ? (
        <ScreenState kind="loading" headingLevel="h2" title="Montando o comparativo…" />
      ) : comparison.isError ? (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível montar o comparativo" description={purchaseErrorInfo(comparison.error).message} action={{ label: "Tentar de novo", onClick: () => void comparison.refetch() }} />
      ) : (
        <ComparisonTable comparison={comparison.data} productName={productName} supplierName={supplierName} />
      )}

      {open && can("purchases", "edit") ? <ProposalForm quotation={quotation} /> : null}
      {open && quotation.proposals.length > 0 && comparison.data && can("purchases", "create") && can("purchases", "edit") ? (
        <ChooseSection quotation={quotation} comparison={comparison.data} onOrdersCreated={onOrdersCreated} onClose={onClose} />
      ) : null}
      {open && can("purchases", "delete") ? <CancelSection quotation={quotation} onClose={onClose} /> : null}
    </div>
  );
}

function ComparisonTable({ comparison, productName, supplierName }: { comparison: QuotationComparison; productName: (id: string) => string; supplierName: (id: string) => string }) {
  const supplierIds = comparison.suppliers.map((supplier) => supplier.supplierPartyId);
  const columns: DataTableColumn<ComparisonItem>[] = [
    { id: "product", header: "Produto", cell: (item) => <span className="font-medium">{productName(item.productId)}</span> },
    { id: "qty", header: "Quantidade", cell: (item) => formatQty(item.qtyMilli) },
    ...supplierIds.map((supplierId): DataTableColumn<ComparisonItem> => ({
      id: `supplier-${supplierId}`,
      header: supplierName(supplierId),
      cell: (item) => {
        const offer = item.offers.find((candidate) => candidate.supplierPartyId === supplierId);
        if (!offer) return <span className="text-muted-foreground">Não cotou</span>;
        const best = item.bestSupplierPartyId === supplierId;
        return (
          <span data-best={best ? "true" : undefined} className={best ? "font-semibold" : undefined}>
            {formatCents(offer.unitPriceCents)}
            <span className="block text-xs text-muted-foreground">{`Total ${formatCents(offer.totalCents)}${offer.leadTimeDays !== null ? ` · ${offer.leadTimeDays} dias` : ""}`}</span>
            {best ? <span className="mt-0.5 inline-block rounded border border-success/40 bg-success/10 px-1 text-xs font-medium">Menor preço</span> : null}
          </span>
        );
      },
    })),
  ];
  return (
    <div className="space-y-4">
      <DataTable label="Comparativo de preços por item" columns={columns} rows={comparison.items} getRowId={(item) => item.productId} state="ready" emptyState={<p className="text-sm text-muted-foreground">Sem itens.</p>} />
      <section aria-label="Total por fornecedor" className="space-y-1">
        <h3 className="text-sm font-semibold">Total por fornecedor</h3>
        <dl className="divide-y divide-border rounded-md border border-border px-3">
          {comparison.suppliers.map((supplier) => (
            <DetailRow key={supplier.supplierPartyId} label={supplierName(supplier.supplierPartyId)}>
              {`${formatCents(supplier.totalCents)} · ${supplier.quotedItems} ${supplier.quotedItems === 1 ? "item" : "itens"}${supplier.maxLeadTimeDays !== null ? ` · até ${supplier.maxLeadTimeDays} dias` : ""}`}
            </DetailRow>
          ))}
        </dl>
      </section>
    </div>
  );
}

function ProposalForm({ quotation }: { quotation: Quotation }) {
  const record = useRecordProposal();
  const { nameOf: supplierName } = useSupplierNames();
  const { nameOf: productName } = useProductNames();
  const [supplierId, setSupplierId] = useState("");
  const [prices, setPrices] = useState<Record<string, { price: string; days: string }>>({});
  const [terms, setTerms] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<PurchaseErrorInfo | null>(null);

  const submit = async () => {
    setFailure(null);
    if (!supplierId) { setProblem("Escolha o fornecedor que respondeu."); return; }
    const lines: Array<{ productId: string; unitPriceCents: number; leadTimeDays: number | null }> = [];
    for (const item of quotation.items) {
      const entry = prices[item.productId];
      if (!entry || !entry.price.trim()) continue;
      const cents = parseMoneyToCents(entry.price);
      if (cents === null) { setProblem(`${productName(item.productId)}: informe o preço no formato 12,50.`); return; }
      const days = entry.days.trim() ? Number(entry.days) : null;
      if (days !== null && (!Number.isInteger(days) || days < 0)) { setProblem(`${productName(item.productId)}: o prazo é um número de dias.`); return; }
      lines.push({ productId: item.productId, unitPriceCents: cents, leadTimeDays: days });
    }
    if (lines.length === 0) { setProblem("Informe o preço de ao menos um item."); return; }
    setProblem(null);
    try {
      await record.mutateAsync({ id: quotation.id, body: { supplierPartyId: supplierId, lines, terms: terms.trim() ? terms.trim() : null } });
      toast.success("Proposta registrada.");
      setPrices({});
      setTerms("");
    } catch (error) {
      setFailure(purchaseErrorInfo(error));
    }
  };

  return (
    <section aria-label="Registrar proposta" className="space-y-3 rounded-md border border-border p-3">
      <h3 className="text-sm font-semibold">Registrar proposta de um fornecedor</h3>
      <Field label="Fornecedor que respondeu">
        <NativeSelect value={supplierId} onChange={(event) => setSupplierId(event.target.value)}>
          <option value="">Escolha o fornecedor</option>
          {quotation.suppliers.map((supplier) => <option key={supplier.supplierPartyId} value={supplier.supplierPartyId}>{supplierName(supplier.supplierPartyId)}</option>)}
        </NativeSelect>
      </Field>
      {quotation.items.map((item) => (
        <div key={item.productId} className="grid grid-cols-2 gap-3">
          <Field label={`Preço de ${productName(item.productId)}`}>
            <Input inputMode="decimal" value={prices[item.productId]?.price ?? ""} onChange={(event) => setPrices((current) => ({ ...current, [item.productId]: { price: event.target.value, days: current[item.productId]?.days ?? "" } }))} />
          </Field>
          <Field label={`Prazo de ${productName(item.productId)} (dias)`}>
            <Input inputMode="numeric" value={prices[item.productId]?.days ?? ""} onChange={(event) => setPrices((current) => ({ ...current, [item.productId]: { price: current[item.productId]?.price ?? "", days: event.target.value } }))} />
          </Field>
        </div>
      ))}
      <Field label="Condições (opcional)"><Input value={terms} maxLength={2000} onChange={(event) => setTerms(event.target.value)} /></Field>
      {problem ? <p role="alert" className="text-xs font-medium text-danger">{problem}</p> : null}
      <ActionError info={failure} />
      <Button type="button" variant="outline" disabled={record.isPending} onClick={() => void submit()}>Registrar proposta</Button>
    </section>
  );
}

function ChooseSection({ quotation, comparison, onOrdersCreated, onClose }: { quotation: Quotation; comparison: QuotationComparison; onOrdersCreated?: (orders: PurchaseOrder[]) => void; onClose: () => void }) {
  const choose = useChooseQuotation();
  const { nameOf: supplierName } = useSupplierNames();
  const { nameOf: productName } = useProductNames();
  const { locations, canSee: seesLocations } = useLocationNames();
  const keeper = useRef(createIdempotencyKeeper("compra-cotacao-escolha"));
  const initial = useMemo(() => Object.fromEntries(comparison.items.map((item) => [item.productId, item.bestSupplierPartyId ?? ""])), [comparison]);
  const [choice, setChoice] = useState<Record<string, string>>({});
  const [locationId, setLocationId] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<PurchaseErrorInfo | null>(null);
  const picked = (productId: string) => choice[productId] ?? initial[productId] ?? "";

  const submit = async () => {
    setFailure(null);
    if (!locationId) { setProblem("Escolha o depósito que vai receber."); return; }
    if (comparison.items.some((item) => !picked(item.productId))) { setProblem("Escolha o fornecedor de cada item (todos precisam ter proposta)."); return; }
    setProblem(null);
    const body = { locationId, choice: comparison.items.map((item) => ({ productId: item.productId, supplierPartyId: picked(item.productId) })) };
    try {
      const result = await choose.mutateAsync({ id: quotation.id, body: { ...body, idempotencyKey: keeper.current.keyFor(JSON.stringify(body)) } });
      keeper.current.reset();
      toast.success(result.orders.length === 1 ? "Pedido gerado em rascunho." : `${result.orders.length} pedidos gerados em rascunho.`);
      onClose();
      onOrdersCreated?.(result.orders);
    } catch (error) {
      setFailure(purchaseErrorInfo(error));
    }
  };

  return (
    <section aria-label="Gerar pedidos" className="space-y-3 rounded-md border border-border p-3">
      <h3 className="text-sm font-semibold">Escolher e gerar os pedidos</h3>
      <p className="text-xs text-muted-foreground">Vem marcado o menor preço de cada item. Será gerado um pedido em rascunho por fornecedor.</p>
      {comparison.items.map((item) => (
        <Field key={item.productId} label={`Fornecedor de ${productName(item.productId)}`}>
          <NativeSelect value={picked(item.productId)} onChange={(event) => setChoice((current) => ({ ...current, [item.productId]: event.target.value }))}>
            <option value="">Escolha o fornecedor</option>
            {item.offers.map((offer) => <option key={offer.supplierPartyId} value={offer.supplierPartyId}>{`${supplierName(offer.supplierPartyId)} — ${formatCents(offer.unitPriceCents)}`}</option>)}
          </NativeSelect>
        </Field>
      ))}
      <Field label="Depósito que vai receber">
        <NativeSelect value={locationId} disabled={!seesLocations} onChange={(event) => setLocationId(event.target.value)}>
          <option value="">Escolha o depósito</option>
          {locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
        </NativeSelect>
      </Field>
      {!seesLocations ? <p className="text-xs text-muted-foreground">O seu perfil não vê os depósitos do estoque. Peça a quem administra a empresa para liberar.</p> : null}
      {problem ? <p role="alert" className="text-xs font-medium text-danger">{problem}</p> : null}
      <ActionError info={failure} />
      <Button type="button" disabled={choose.isPending} onClick={() => void submit()}>Gerar pedidos</Button>
    </section>
  );
}

function CancelSection({ quotation, onClose }: { quotation: Quotation; onClose: () => void }) {
  const [open, setOpen] = useState(false);
  const cancel = useCancelQuotation();
  return (
    <>
      <Button type="button" variant="ghost" onClick={() => setOpen(true)}>Cancelar cotação</Button>
      <ReasonDialog
        open={open}
        onOpenChange={setOpen}
        title="Cancelar a cotação"
        description="A cotação cancelada não gera pedidos. O motivo fica no histórico."
        confirmLabel="Cancelar cotação"
        onConfirm={(reason) => cancel.mutateAsync({ id: quotation.id, reason })}
        onDone={onClose}
      />
    </>
  );
}
