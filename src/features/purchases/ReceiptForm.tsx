import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { parseQuantity } from "../../../backend/shared/src/quantity";

import {
  purchaseErrorInfo,
  type ConfirmedMovement,
  type PurchaseErrorInfo,
  type PurchaseOrder,
  type Receipt,
  type ReceiptConfirmResult,
  type ReceiptInvoiceSupplier,
  type ReceiptLineBody,
  type ReceiptPreview,
} from "./api";
import { DivergencesPanel } from "./DivergencesPanel";
import { EnteredNotePanel } from "./EnteredNotePanel";
import { OpenNotePayablePanel } from "./OpenNotePayablePanel";
import { BLIND_COUNT_HIDDEN, BlindCountNote, EnteredNotesBeforeWarning } from "./BlindCountParts";
import { centsToInput, formatAverageCost, formatCents, formatCentsOrDash, formatDateBR, formatQty, parseMoneyToCents, qtyToInput } from "./format";
import { useCancelReceipt, useConfirmReceipt, useOrder, useReceipt, useReceiptPreview, useSaveReceiptLines } from "./hooks";
import { RECEIPT_STATUS_LABEL } from "./labels";
import { useProductNames, useSupplierNames } from "./lookups";
import { ActionError, DetailRow, EstimatedTag, StatusBadge } from "./parts";
import { ReasonDialog } from "./ReasonDialog";

export interface ReceiptFormProps {
  receiptId: string | null;
  onOpenChange: (open: boolean) => void;
  /** Recebimento confirmado: abre a devolução. */
  onReturn?: (receipt: Receipt) => void;
}

export function ReceiptForm({ receiptId, onOpenChange, onReturn }: ReceiptFormProps) {
  const receipt = useReceipt(receiptId);
  const open = receiptId !== null;
  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title="Recebimento de mercadoria">
      {receipt.isPending && open ? <ScreenState kind="loading" headingLevel="h2" title="Carregando o recebimento…" /> : null}
      {receipt.isError ? <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar o recebimento" description={purchaseErrorInfo(receipt.error).message} action={{ label: "Tentar de novo", onClick: () => void receipt.refetch() }} /> : null}
      {receipt.data ? <ReceiptLoader receipt={receipt.data} onClose={() => onOpenChange(false)} onReturn={onReturn} /> : null}
    </SidePanel>
  );
}

/** Espera o pedido de origem (para mostrar "pedido × recebido") antes de montar a conferência. */
function ReceiptLoader({ receipt, onClose, onReturn }: { receipt: Receipt; onClose: () => void; onReturn?: (receipt: Receipt) => void }) {
  const order = useOrder(receipt.purchaseOrderId);
  if (receipt.purchaseOrderId !== null && order.isPending) return <ScreenState kind="loading" headingLevel="h2" title="Carregando o pedido…" />;
  return <ReceiptBody receipt={receipt} order={order.data ?? null} onClose={onClose} onReturn={onReturn} />;
}

interface Row {
  key: string;
  orderLineId: string | null;
  productId: string;
  purchaseUnit: string;
  conversionFactor4: number;
  orderedQtyMilli: number | null;
  receivedQtyMilli: number | null;
  qty: string;
  price: string;
  discount: string;
  ipi: string;
  st: string;
  lot: string;
  expiresOn: string;
  /** Dados da nota de papel: ICMS do item e se o PIS e a Cofins são os comuns ("" = ainda não respondido). */
  icms: string;
  pisCofins: "" | "sim" | "nao";
  /** Para que é a compra do item ("" = ainda não respondido). Uso da empresa não dá crédito automático. */
  destination: "" | "revenda" | "uso";
}

const invoiceCells = (saved: Receipt["lines"][number] | undefined): Pick<Row, "icms" | "pisCofins" | "destination"> => ({
  icms: saved?.invoiceTax && saved.invoiceTax.icmsCents > 0 ? centsToInput(saved.invoiceTax.icmsCents) : "",
  pisCofins: !saved?.invoiceTax ? "" : saved.invoiceTax.pisCofinsTaxed ? "sim" : "nao",
  destination: !saved?.invoiceTax ? "" : saved.invoiceTax.ownUse ? "uso" : "revenda",
});

function rowsFor(receipt: Receipt, order: PurchaseOrder | null): Row[] {
  const rows: Row[] = [];
  const used = new Set<string>();
  for (const line of order?.lines ?? []) {
    const saved = receipt.lines.find((candidate) => candidate.orderLineId === line.id);
    if (saved) used.add(saved.id);
    rows.push({
      key: line.id,
      orderLineId: line.id,
      productId: line.productId,
      purchaseUnit: line.purchaseUnit,
      conversionFactor4: line.conversionFactor4,
      orderedQtyMilli: line.qtyMilli,
      receivedQtyMilli: line.receivedQtyMilli,
      qty: saved ? qtyToInput(saved.qtyMilli) : "",
      price: centsToInput(saved ? saved.unitPriceCents : line.unitPriceCents),
      discount: saved && saved.discountCents > 0 ? centsToInput(saved.discountCents) : "",
      ipi: saved && saved.ipiCents > 0 ? centsToInput(saved.ipiCents) : "",
      st: saved && saved.icmsStCents > 0 ? centsToInput(saved.icmsStCents) : "",
      lot: saved?.lot?.code ?? "",
      expiresOn: saved?.lot?.expiresOn ?? "",
      ...invoiceCells(saved),
    });
  }
  for (const saved of receipt.lines.filter((candidate) => !used.has(candidate.id))) {
    rows.push({
      key: saved.id,
      orderLineId: saved.orderLineId,
      productId: saved.productId,
      purchaseUnit: saved.purchaseUnit,
      conversionFactor4: saved.conversionFactor4,
      orderedQtyMilli: null,
      receivedQtyMilli: null,
      qty: qtyToInput(saved.qtyMilli),
      price: centsToInput(saved.unitPriceCents),
      discount: saved.discountCents > 0 ? centsToInput(saved.discountCents) : "",
      ipi: saved.ipiCents > 0 ? centsToInput(saved.ipiCents) : "",
      st: saved.icmsStCents > 0 ? centsToInput(saved.icmsStCents) : "",
      lot: saved.lot?.code ?? "",
      expiresOn: saved.lot?.expiresOn ?? "",
      ...invoiceCells(saved),
    });
  }
  return rows;
}

function cents(text: string): number | null {
  return text.trim() ? parseMoneyToCents(text) : 0;
}

function ReceiptBody({ receipt, order, onClose, onReturn }: { receipt: Receipt; order: PurchaseOrder | null; onClose: () => void; onReturn?: (receipt: Receipt) => void }) {
  const { can } = useAccess();
  const { nameOf: supplierName } = useSupplierNames();
  const { nameOf: catalogName, knownNameOf, unitOf } = useProductNames();
  // F5-J2-FIX: quem recebe sem ver o cadastro de produtos (o estoquista) via "Produto" em todo item; o pedido já traz o nome de cada
  // item (descrição gravada pelo servidor), que vale quando o cadastro não está visível.
  const orderNames = new Map((order?.lines ?? []).map((line) => [line.productId, line.description]));
  // F5-J2D (T3): o cadastro manda quando conhece o item; senão a descrição do pedido; senão o texto neutro do hook.
  const productName = (id: string) => knownNameOf(id) ?? (orderNames.get(id) || catalogName(id));
  const editable = (receipt.status === "rascunho" || receipt.status === "em_conferencia") && can("purchases", "edit");
  const [rows, setRows] = useState<Row[]>(() => rowsFor(receipt, order));
  const [header, setHeader] = useState(() => ({
    freight: centsToInput(receipt.header.freightCents),
    insurance: centsToInput(receipt.header.insuranceCents),
    other: centsToInput(receipt.header.otherCents),
    discount: centsToInput(receipt.header.discountCents),
  }));
  const savedInvoice = receipt.lines[0]?.invoiceTax;
  /** Os dados da nota de papel (crédito de imposto): abertos pela pessoa, quando o servidor diz que a empresa tem crédito. */
  const [invoice, setInvoice] = useState<{ issuedOn: string; supplierRegime: ReceiptInvoiceSupplier | "" } | null>(() => (
    savedInvoice ? { issuedOn: savedInvoice.issuedOn, supplierRegime: savedInvoice.supplierRegime } : null));
  /** A nota emitida antes deste dia pede o PIS e a Cofins (o servidor diz; ausente = o regime não pede). */
  const [asksPisCofinsBefore, setAsksPisCofinsBefore] = useState<string>();
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<PurchaseErrorInfo | null>(null);
  const [previewOn, setPreviewOn] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [result, setResult] = useState<ReceiptConfirmResult | null>(null);
  /** G-03: o formulário mudou depois do último salvamento — a prévia (do estado SALVO) não vale mais até salvar. */
  const [dirty, setDirty] = useState(false);
  const save = useSaveReceiptLines();
  const cancel = useCancelReceipt();
  // Com a nota já salva, a prévia é lida logo ao abrir: é ela que diz se o PIS e a Cofins ainda são perguntados.
  const preview = useReceiptPreview(receipt.id, receipt.version, (previewOn || savedInvoice !== undefined) && editable && !dirty, nonce);
  const pisCofinsBefore = preview.data?.acquisitionCredit?.asksPisCofinsBefore ?? asksPisCofinsBefore;
  const asksPisCofins = invoice !== null && pisCofinsBefore !== undefined && (!invoice.issuedOn || invoice.issuedOn < pisCofinsBefore);

  const markDirty = () => {
    setDirty(true);
    setPreviewOn(false);
    setConfirming(false);
    setAccepted(new Set());
  };
  const setRow = (key: string, patch: Partial<Row>) => {
    markDirty();
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };
  const setHeaderField = (key: "freight" | "insurance" | "other" | "discount", value: string) => {
    markDirty();
    setHeader((current) => ({ ...current, [key]: value }));
  };

  const setInvoiceField = (patch: Partial<NonNullable<typeof invoice>>) => {
    markDirty();
    setInvoice((current) => (current ? { ...current, ...patch } : current));
  };

  const submitLines = async () => {
    setFailure(null);
    if (invoice && !invoice.issuedOn) { setProblem("Informe a data da nota."); return; }
    if (invoice && !invoice.supplierRegime) { setProblem("Escolha o tipo do fornecedor."); return; }
    const lines: ReceiptLineBody[] = [];
    for (const row of rows) {
      if (!row.qty.trim()) continue;
      const label = productName(row.productId);
      let qtyMilli = 0;
      try { qtyMilli = parseQuantity(row.qty); } catch (error) { setProblem(`${label}: ${error instanceof Error ? error.message : "quantidade inválida."}`); return; }
      if (qtyMilli <= 0) { setProblem(`${label}: a quantidade precisa ser maior que zero.`); return; }
      const price = parseMoneyToCents(row.price);
      const discountCents = cents(row.discount);
      const ipiCents = cents(row.ipi);
      const icmsStCents = cents(row.st);
      if (price === null || discountCents === null || ipiCents === null || icmsStCents === null) { setProblem(`${label}: use o formato 12,50 nos valores.`); return; }
      const icmsCents = cents(row.icms);
      if (invoice && icmsCents === null) { setProblem(`${label}: use o formato 12,50 no ICMS da nota.`); return; }
      if (invoice && row.destination === "") { setProblem(`${label}: diga se a compra é para revender ou produzir, ou para uso da empresa.`); return; }
      const ownUse = row.destination === "uso";
      if (asksPisCofins && !ownUse && row.pisCofins === "") { setProblem(`${label}: diga se o PIS e Cofins do item são os comuns.`); return; }
      lines.push({
        orderLineId: row.orderLineId, productId: row.productId, qtyMilli, purchaseUnit: row.purchaseUnit, conversionFactor4: row.conversionFactor4,
        unitPriceCents: price, discountCents, ipiCents, icmsStCents,
        ...(row.lot.trim() ? { lot: { code: row.lot.trim(), ...(row.expiresOn ? { expiresOn: row.expiresOn } : {}) } } : {}),
        ...(invoice && icmsCents !== null ? { invoiceTax: { icmsCents, pisCofinsTaxed: asksPisCofins && !ownUse && row.pisCofins === "sim", ownUse } } : {}),
      });
    }
    if (lines.length === 0) { setProblem("Informe a quantidade recebida de ao menos um item."); return; }
    const freightCents = cents(header.freight);
    const insuranceCents = cents(header.insurance);
    const otherCents = cents(header.other);
    const discountCents = cents(header.discount);
    if (freightCents === null || insuranceCents === null || otherCents === null || discountCents === null) { setProblem("Use o formato 12,50 nas despesas."); return; }
    setProblem(null);
    try {
      await save.mutateAsync({ id: receipt.id, body: { expectedVersion: receipt.version, header: { freightCents, insuranceCents, otherCents, discountCents }, lines,
        ...(invoice?.supplierRegime ? { invoice: { issuedOn: invoice.issuedOn, supplierRegime: invoice.supplierRegime } } : {}) } });
      toast.success("Conferência salva.");
      setDirty(false);
      setPreviewOn(true);
      setAccepted(new Set());
    } catch (error) {
      setFailure(purchaseErrorInfo(error));
    }
  };

  const columns: DataTableColumn<Row>[] = [
    { id: "product", header: "Produto", cell: (row) => <span className="font-medium">{productName(row.productId)}</span> },
    { id: "ordered", header: "Pedido", cell: (row) => (row.orderedQtyMilli === null ? "Fora do pedido" : `${formatQty(row.orderedQtyMilli)} ${row.purchaseUnit}`) },
    { id: "already", header: "Já recebido", cell: (row) => (row.receivedQtyMilli === null ? "—" : `${formatQty(row.receivedQtyMilli)} ${row.purchaseUnit}`) },
    {
      id: "qty",
      header: "Recebendo agora",
      cell: (row) => <Field label={`Quantidade recebida de ${productName(row.productId)}`} labelClassName="sr-only"><Input inputMode="decimal" value={row.qty} disabled={!editable} onChange={(event) => setRow(row.key, { qty: event.target.value })} /></Field>,
    },
    {
      id: "price",
      header: "Preço unitário",
      cell: (row) => <Field label={`Preço unitário de ${productName(row.productId)}`} labelClassName="sr-only"><Input inputMode="decimal" value={row.price} disabled={!editable} onChange={(event) => setRow(row.key, { price: event.target.value })} /></Field>,
    },
    {
      id: "lot",
      header: "Lote e validade",
      cell: (row) => (
        <div className="space-y-1">
          <Field label={`Lote de ${productName(row.productId)}`} labelClassName="sr-only"><Input placeholder="Lote" value={row.lot} disabled={!editable} onChange={(event) => setRow(row.key, { lot: event.target.value })} /></Field>
          <Field label={`Validade de ${productName(row.productId)}`} labelClassName="sr-only"><Input type="date" value={row.expiresOn} disabled={!editable} onChange={(event) => setRow(row.key, { expiresOn: event.target.value })} /></Field>
        </div>
      ),
    },
    ...(invoice ? [{
      id: "tax",
      header: "Imposto na nota",
      cell: (row: Row) => (
        <div className="space-y-1">
          <Field label={`ICMS da nota de ${productName(row.productId)}`} labelClassName="sr-only"><Input inputMode="decimal" placeholder="ICMS" value={row.icms} disabled={!editable} onChange={(event) => setRow(row.key, { icms: event.target.value })} /></Field>
          <Field label={`Para que é a compra de ${productName(row.productId)}`} labelClassName="sr-only">
            <NativeSelect value={row.destination} disabled={!editable} onChange={(event) => setRow(row.key, { destination: event.target.value as Row["destination"] })}>
              <option value="">Para que é a compra…</option>
              <option value="revenda">Revender ou produzir</option>
              <option value="uso">Uso da empresa</option>
            </NativeSelect>
          </Field>
          {asksPisCofins && row.destination !== "uso" ? (
            <Field label={`PIS e Cofins de ${productName(row.productId)}`} labelClassName="sr-only">
              <NativeSelect value={row.pisCofins} disabled={!editable} onChange={(event) => setRow(row.key, { pisCofins: event.target.value as Row["pisCofins"] })}>
                <option value="">PIS e Cofins…</option>
                <option value="sim">Comuns</option>
                <option value="nao">Monofásico, alíquota zero ou isento</option>
              </NativeSelect>
            </Field>
          ) : null}
        </div>
      ),
    }] : []),
  ];

  const lineName = (lineId: string) => {
    const line = receipt.lines.find((candidate) => candidate.id === lineId);
    return line ? productName(line.productId) : "Item";
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge label={RECEIPT_STATUS_LABEL[receipt.status]} tone={receipt.status === "confirmado" ? "success" : receipt.status === "cancelado" ? "danger" : "info"} />
        <span className="text-sm text-muted-foreground">{supplierName(receipt.supplierPartyId)}</span>
        {order ? <span className="text-sm text-muted-foreground">{`Pedido ${order.number}`}</span> : <span className="text-sm text-muted-foreground">Sem pedido</span>}
      </div>

      {receipt.status === "confirmado" ? (
        <ConfirmedView receipt={receipt} productName={productName} unitOf={unitOf} onReturn={can("purchases", "approve") && onReturn ? () => onReturn(receipt) : undefined} />
      ) : (
        <>
          <DataTable label="Conferência dos itens" columns={columns} rows={rows} getRowId={(row) => row.key} state="ready" emptyState={<p className="text-sm text-muted-foreground">Este recebimento não tem itens do pedido. O pedido precisa estar aprovado.</p>} />
          <fieldset className="grid grid-cols-2 gap-3" disabled={!editable}>
            <legend className="text-sm font-semibold">Despesas da nota (só o que não veio por item)</legend>
            <Field label="Frete"><Input inputMode="decimal" value={header.freight} onChange={(event) => setHeaderField("freight", event.target.value)} /></Field>
            <Field label="Seguro"><Input inputMode="decimal" value={header.insurance} onChange={(event) => setHeaderField("insurance", event.target.value)} /></Field>
            <Field label="Outras despesas"><Input inputMode="decimal" value={header.other} onChange={(event) => setHeaderField("other", event.target.value)} /></Field>
            <Field label="Desconto"><Input inputMode="decimal" value={header.discount} onChange={(event) => setHeaderField("discount", event.target.value)} /></Field>
          </fieldset>
          {invoice ? (
            <fieldset className="space-y-3" disabled={!editable}>
              <legend className="text-sm font-semibold">Dados da nota para o crédito de imposto</legend>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Data da nota"><Input type="date" value={invoice.issuedOn} onChange={(event) => setInvoiceField({ issuedOn: event.target.value })} /></Field>
                <Field label="Tipo do fornecedor">
                  <NativeSelect value={invoice.supplierRegime} onChange={(event) => setInvoiceField({ supplierRegime: event.target.value as ReceiptInvoiceSupplier | "" })}>
                    <option value="">Escolha</option>
                    <option value="normal">Regime normal (Presumido ou Real)</option>
                    <option value="simples">Simples Nacional</option>
                    <option value="mei">MEI</option>
                  </NativeSelect>
                </Field>
              </div>
              <p className="text-xs text-muted-foreground">Copie o ICMS de cada item da nota. Se o fornecedor é do Simples, use o valor do crédito de ICMS escrito nas informações complementares, ou deixe em branco se não houver. O DZ23 calcula o resto.</p>
              <Button type="button" variant="ghost" size="sm" onClick={() => { markDirty(); setInvoice(null); }}>Tirar os dados da nota</Button>
            </fieldset>
          ) : null}
          {problem ? <p role="alert" className="text-xs font-medium text-danger">{problem}</p> : null}
          <ActionError info={failure} />

          {receipt.divergences.length > 0 && !previewOn ? (
            <DivergencesPanel divergences={receipt.divergences} pendingIds={receipt.divergences.filter((divergence) => divergence.blocking && !divergence.acceptedAt).map((divergence) => divergence.id)} canAccept={false} accepted={accepted} onToggle={() => undefined} describeLine={lineName} />
          ) : null}

          {editable ? (
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" disabled={save.isPending} onClick={() => void submitLines()}>Salvar conferência</Button>
              {receipt.lines.length > 0 ? <Button type="button" variant="outline" disabled={dirty} aria-describedby={dirty ? "recebimento-sujo" : undefined} onClick={() => { setPreviewOn(true); setNonce((value) => value + 1); }}>Ver prévia da entrada</Button> : null}
              {can("purchases", "delete") ? <Button type="button" variant="ghost" onClick={() => setCancelling(true)}>Cancelar recebimento</Button> : null}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">O seu perfil só consulta recebimentos.</p>
          )}
          {editable && dirty ? <p id="recebimento-sujo" role="status" className="text-xs font-medium text-muted-foreground">Salve a conferência para ver a prévia.</p> : null}

          {previewOn && editable && !dirty ? (
            preview.isPending ? <ScreenState kind="loading" headingLevel="h2" title="Calculando a entrada no estoque…" />
              : preview.isError ? <ScreenState kind="error" headingLevel="h2" title="Não foi possível montar a prévia" description={purchaseErrorInfo(preview.error).message} action={{ label: "Tentar de novo", onClick: () => setNonce((value) => value + 1) }} />
                : (
                  <PreviewSection
                    receipt={preview.data.receipt}
                    preview={preview.data}
                    accepted={accepted}
                    onToggle={(id, on) => setAccepted((current) => { const next = new Set(current); if (on) next.add(id); else next.delete(id); return next; })}
                    productName={productName}
                    unitOf={unitOf}
                    lineName={lineName}
                    onConfirm={() => setConfirming(true)}
                    onInvoice={invoice ? undefined : (before) => { markDirty(); setAsksPisCofinsBefore(before); setInvoice({ issuedOn: "", supplierRegime: "" }); }}
                  />
                )
          ) : null}
        </>
      )}

      {result ? <ResultSection result={result} productName={productName} /> : null}

      {confirming && !dirty && preview.data ? (
        <ConfirmDialog
          receipt={receipt}
          preview={preview.data}
          productName={productName}
          unitOf={unitOf}
          accepted={accepted}
          onOpenChange={setConfirming}
          onDone={(done) => { setResult(done); setPreviewOn(false); }}
          onCancelled={onClose}
          onStale={() => { setConfirming(false); setNonce((value) => value + 1); }}
        />
      ) : null}
      <ReasonDialog
        open={cancelling}
        onOpenChange={setCancelling}
        title="Cancelar o recebimento"
        description="Nada entra no estoque. O pedido continua aberto para receber de novo. O motivo fica no histórico."
        confirmLabel="Cancelar recebimento"
        onConfirm={(reason) => cancel.mutateAsync({ id: receipt.id, reason })}
        onDone={onClose}
      />
    </div>
  );
}

function PreviewSection({ receipt, preview, accepted, onToggle, productName, unitOf, lineName, onConfirm, onInvoice }: {
  receipt: Receipt;
  preview: ReceiptPreview;
  accepted: ReadonlySet<string>;
  onToggle: (id: string, on: boolean) => void;
  productName: (id: string) => string;
  unitOf: (id: string) => string | undefined;
  lineName: (id: string) => string;
  onConfirm: () => void;
  onInvoice?: (asksPisCofinsBefore: string | undefined) => void;
}) {
  const pendingAll = preview.pendingDivergenceIds.every((id) => accepted.has(id));
  const columns: DataTableColumn<ReceiptPreview["stockEffects"][number]>[] = [
    { id: "product", header: "Produto", cell: (effect) => productName(effect.productId) },
    { id: "qty", header: "Entra no estoque", cell: (effect) => `${formatQty(effect.qtyMilli)} ${unitOf(effect.productId) ?? ""}`.trim() },
    ...(preview.costVisible ? [
      { id: "value", header: "Custo da entrada", cell: (effect: ReceiptPreview["stockEffects"][number]) => formatCentsOrDash(effect.valueCents), className: "text-right" },
      // FIX-O14A (R3-M-02): produto em contagem cega — o servidor omitiu o estimado; a tela só diz que está oculto.
      { id: "avg", header: "Custo médio depois", cell: (effect: ReceiptPreview["stockEffects"][number]) => (effect.blindCount && effect.estimatedAverageCost === undefined
        ? <span>{BLIND_COUNT_HIDDEN}</span> : <span>{formatAverageCost(effect.estimatedAverageCost)}<EstimatedTag /></span>), className: "text-right" },
    ] : []),
  ];
  return (
    <section aria-label="Prévia da entrada no estoque" className="space-y-3">
      <h3 className="text-sm font-semibold">O que vai acontecer</h3>
      <DataTable label="Efeito no estoque" columns={columns} rows={preview.stockEffects} getRowId={(effect) => effect.lineId} state="ready" emptyState={<p className="text-sm text-muted-foreground">Nada para dar entrada.</p>} />
      {preview.costVisible ? <p className="text-xs text-muted-foreground">O custo médio é estimado agora e recalculado na confirmação: o valor real aparece no resultado.</p> : <p className="text-xs text-muted-foreground">O seu perfil não vê custos: as quantidades entram normalmente.</p>}
      {preview.acquisitionCredit ? (
        <div className={preview.acquisitionCredit.status === "calculado" ? "text-xs text-muted-foreground" : "space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm"}>
          <p>{preview.acquisitionCredit.message}</p>
          {preview.acquisitionCredit.items ? (
            <ul aria-label="Itens sem crédito de imposto" className="list-disc space-y-1 pl-5">
              {preview.acquisitionCredit.items.map((item) => <li key={item.lineId}><span className="font-medium">{`${lineName(item.lineId)}: `}</span>{item.message}</li>)}
            </ul>
          ) : null}
          {preview.acquisitionCredit.status === "nao_informado" && onInvoice ? <Button type="button" size="sm" variant="outline" onClick={() => onInvoice(preview.acquisitionCredit!.asksPisCofinsBefore)}>Informar os dados da nota</Button> : null}
        </div>
      ) : null}
      {preview.blindCountActive ? <BlindCountNote /> : null}
      {/* FIX-O14A (R3-B-01): a nota deste fornecedor já entrou por XML antes da abertura — só aviso, o servidor deixa confirmar. */}
      <EnteredNotesBeforeWarning notes={preview.enteredNotesBefore} hidden={preview.hiddenEnteredNotesBefore} />
      <DivergencesPanel divergences={receipt.divergences} pendingIds={preview.pendingDivergenceIds} canAccept={preview.canAcceptDivergences} accepted={accepted} onToggle={onToggle} describeLine={lineName} />
      {!pendingAll ? <p role="alert" className="text-xs font-medium text-danger">Há divergência sem aceite. Aceite cada uma para poder confirmar.</p> : null}
      <Button type="button" disabled={!pendingAll || preview.stockEffects.length === 0} onClick={onConfirm}>Confirmar entrada no estoque</Button>
    </section>
  );
}

function ConfirmDialog({ receipt, preview, productName, unitOf, accepted, onOpenChange, onDone, onStale, onCancelled }: {
  receipt: Receipt;
  preview: ReceiptPreview;
  productName: (id: string) => string;
  unitOf: (id: string) => string | undefined;
  accepted: ReadonlySet<string>;
  onOpenChange: (open: boolean) => void;
  onDone: (result: ReceiptConfirmResult) => void;
  onStale: () => void;
  /** FIX-O13A: o recebimento foi cancelado no painel da nota que já entrou por XML. */
  onCancelled: () => void;
}) {
  const confirm = useConfirmReceipt();
  const keeper = useRef(createIdempotencyKeeper("compra-recebimento"));
  const [error, setError] = useState<PurchaseErrorInfo | null>(null);
  const [charged, setCharged] = useState("");
  const [chargedProblem, setChargedProblem] = useState<string | null>(null);
  const asksCharged = preview.chargedAmount?.status === "nao_informado";
  const acceptedIds = useMemo(() => [...accepted].filter((id) => preview.pendingDivergenceIds.includes(id)).sort(), [accepted, preview.pendingDivergenceIds]);

  const run = async () => {
    setError(null);
    setChargedProblem(null);
    const chargedCents = asksCharged && charged.trim() ? parseMoneyToCents(charged) : undefined;
    if (chargedCents === null || chargedCents === 0) { setChargedProblem("Valor cobrado: digite um valor em reais maior que zero, como 1.086,10, ou deixe em branco."); return; }
    try {
      const result = await confirm.mutateAsync({ id: receipt.id, previewHash: preview.previewHash, idempotencyKey: keeper.current.keyFor(`${preview.previewHash}|${acceptedIds.join(",")}|${chargedCents ?? ""}`), acceptedDivergenceIds: acceptedIds, ...(chargedCents === undefined ? {} : { chargedCents }) });
      keeper.current.reset();
      onOpenChange(false);
      onDone(result);
      toast.success("Entrada confirmada no estoque.");
    } catch (failure) {
      setError(purchaseErrorInfo(failure));
    }
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Confirmar a entrada no estoque</DialogTitle>
          <DialogDescription>Confira o resumo do que muda.</DialogDescription>
        </DialogHeader>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          <li>
            {`Estoque: entram ${preview.stockEffects.length} ${preview.stockEffects.length === 1 ? "item" : "itens"} no depósito do recebimento (quantidades da prévia, do que foi salvo):`}
            <ul className="mt-1 list-none space-y-0.5 pl-0">
              {preview.stockEffects.map((effect) => <li key={effect.lineId}>{`${productName(effect.productId)}: entram ${`${formatQty(effect.qtyMilli)} ${unitOf(effect.productId) ?? ""}`.trim()}`}</li>)}
            </ul>
          </li>
          <li>{preview.costVisible ? "Custo: o custo médio de cada produto muda (valor estimado na prévia; o real aparece no resultado)." : "Custo: o custo médio de cada produto muda."}</li>
          <li>{asksCharged ? "Dinheiro: a conta a pagar do fornecedor é criada pelo valor cobrado que você informar abaixo." : "Dinheiro: a conta a pagar do fornecedor é criada ou ligada à nota pelo servidor."}</li>
          <li>Para desfazer: só pela devolução de compra, depois de confirmado.</li>
        </ul>
        {/* FIX-F6-RISCO b: de 2027 em diante a CBS e o IBS vêm por fora do preço; sem a nota, só quem recebeu sabe o valor cobrado. */}
        {asksCharged ? (
          <div className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3">
            <Field label="Valor cobrado pelo fornecedor (R$)"><Input inputMode="decimal" autoComplete="off" value={charged} disabled={confirm.isPending} onChange={(event) => { setCharged(event.target.value); setChargedProblem(null); }}
              aria-invalid={chargedProblem ? true : undefined} aria-describedby={`recebimento-valor-cobrado-ajuda${chargedProblem ? " recebimento-valor-cobrado-erro" : ""}`} /></Field>
            <p id="recebimento-valor-cobrado-ajuda" className="text-xs">{preview.chargedAmount?.status === "nao_informado" ? preview.chargedAmount.message : null}</p>
            {chargedProblem ? <p id="recebimento-valor-cobrado-erro" role="alert" className="text-xs font-medium text-danger">{chargedProblem}</p> : null}
          </div>
        ) : null}
        <EnteredNotesBeforeWarning notes={preview.enteredNotesBefore} hidden={preview.hiddenEnteredNotesBefore} />
        {/* FIX-O11A: a nota do fornecedor já virou conta pela F4 — a tela leva a confirmar e ligar (uma conta só) ou a "outra compra". */}
        {error?.serverCode === "PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE" && error.openNotes.length > 0 ? (
          <OpenNotePayablePanel
            receiptId={receipt.id}
            previewHash={preview.previewHash}
            acceptedDivergenceIds={acceptedIds}
            info={error}
            onLinked={() => onOpenChange(false)}
            onDismissed={() => setError(null)}
          />
        ) : error?.serverCode === "PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED" && error.enteredNotes.length > 0 ? (
          // FIX-O13A: a nota do fornecedor já entrou por XML — a tela mostra as notas e as saídas (cancelar ou "é outra compra").
          <EnteredNotePanel
            receiptId={receipt.id}
            info={error}
            onCancelled={() => { onOpenChange(false); onCancelled(); }}
            onDismissed={() => setError(null)}
          />
        ) : (
          <ActionError info={error} onRetry={error?.previewStale ? onStale : undefined} retryLabel="Ver a prévia de novo" />
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={confirm.isPending} onClick={() => onOpenChange(false)}>Voltar</Button>
          <Button type="button" disabled={confirm.isPending} onClick={() => void run()}>Confirmar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function movementCost(movement: ConfirmedMovement): string {
  // FIX-O14A: produto em contagem cega — o servidor omitiu a posição e o custo médio da empresa.
  if (movement.blindCount && movement.averageUnitCost === undefined) return BLIND_COUNT_HIDDEN;
  return movement.averageUnitCost ? formatAverageCost(movement.averageUnitCost) : "—";
}

/** O resultado: o valor REAL que o servidor devolveu (o que a prévia mostrava era estimado). */
function ResultSection({ result, productName }: { result: ReceiptConfirmResult; productName: (id: string) => string }) {
  const columns: DataTableColumn<ConfirmedMovement>[] = [
    { id: "product", header: "Produto", cell: (movement) => productName(movement.productId) },
    { id: "qty", header: "Entrou", cell: (movement) => formatQty(movement.qtyMilli) },
    { id: "value", header: "Custo da entrada", cell: (movement) => formatCentsOrDash(movement.valueCents), className: "text-right" },
    { id: "avg", header: "Custo médio real", cell: (movement) => movementCost(movement), className: "text-right" },
  ];
  return (
    <section aria-label="Resultado da entrada" className="space-y-2 rounded-md border border-success/40 bg-success/10 p-3">
      <h3 className="text-sm font-semibold">Entrada confirmada</h3>
      {result.replayed ? <p className="text-xs text-muted-foreground">Esta entrada já tinha sido confirmada; os valores reais estão no razão de estoque.</p> : null}
      <DataTable label="Entradas confirmadas" columns={columns} rows={result.movements} getRowId={(movement) => movement.movementId} state="ready" emptyState={null} />
      {result.receipt.payableDocumentId ? <p className="text-sm">A conta a pagar foi criada e ligada a este recebimento.</p> : null}
      {result.chargedAmount?.status === "nao_informado" ? <p className="text-sm font-medium">O valor cobrado não foi informado: a conta saiu pelo custo digitado, que pode não ter a CBS e o IBS. Confira a conta com o boleto ou a fatura antes de pagar.</p> : null}
    </section>
  );
}

function ConfirmedView({ receipt, productName, unitOf, onReturn }: { receipt: Receipt; productName: (id: string) => string; unitOf: (id: string) => string | undefined; onReturn?: () => void }) {
  const companyZone = useCompanyZone();
  const creditCents = receipt.lines.reduce((sum, { invoiceTax }) => sum + (invoiceTax ? invoiceTax.credits.icmsCents + invoiceTax.credits.pisCents + invoiceTax.credits.cofinsCents : 0), 0);
  const columns: DataTableColumn<Receipt["lines"][number]>[] = [
    { id: "product", header: "Produto", cell: (line) => productName(line.productId) },
    { id: "qty", header: "Recebido", cell: (line) => `${formatQty(line.qtyMilli)} ${line.purchaseUnit}` },
    { id: "stock", header: "No estoque", cell: (line) => `${formatQty(line.stockQtyMilli)} ${unitOf(line.productId) ?? ""}`.trim() },
    { id: "cost", header: "Custo", cell: (line) => formatCentsOrDash(line.costCents), className: "text-right" },
  ];
  return (
    <div className="space-y-4">
      <dl className="divide-y divide-border rounded-md border border-border px-3">
        <DetailRow label="Confirmado em">{formatDateBR(receipt.confirmedAt, companyZone)}</DetailRow>
        {creditCents > 0 && typeof receipt.totalCostCents === "number" ? (
          <>
            <DetailRow label="Valor da compra">{formatCents(receipt.totalCostCents + creditCents)}</DetailRow>
            <DetailRow label="Créditos de imposto fora do custo">{formatCents(creditCents)}</DetailRow>
          </>
        ) : null}
        {typeof receipt.totalCostCents === "number" ? <DetailRow label="Custo total da entrada" strong>{formatCents(receipt.totalCostCents)}</DetailRow> : null}
      </dl>
      <DataTable label="Itens recebidos" columns={columns} rows={receipt.lines} getRowId={(line) => line.id} state="ready" emptyState={null} />
      {onReturn ? <Button type="button" variant="outline" onClick={onReturn}>Devolver mercadoria ao fornecedor</Button> : null}
    </div>
  );
}
