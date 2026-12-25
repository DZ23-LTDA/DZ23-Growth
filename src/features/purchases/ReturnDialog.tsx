import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAccess } from "@/features/access/useAccess";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { parseQuantity } from "../../../backend/shared/src/quantity";

import { BLIND_COUNT_HIDDEN, BlindCountNote } from "./BlindCountParts";
import { purchaseErrorInfo, type PurchaseErrorInfo, type Receipt, type ReturnConfirmResult, type ReturnLineBody, type ReturnPreview, type ReturnPreviewLine } from "./api";
import { formatCents, formatCentsOrDash, formatQty } from "./format";
import { useConfirmReturn, usePreviewReturn, useReceipt } from "./hooks";
import { FINANCE_OUTCOME_LABEL } from "./labels";
import { useProductNames, useSupplierNames } from "./lookups";
import { ActionError, DetailRow, EstimatedTag } from "./parts";

export interface ReturnDialogProps {
  receiptId: string | null;
  onOpenChange: (open: boolean) => void;
}

/**
 * F5-F1 — devolução de compra: mercadoria de um recebimento confirmado que volta ao fornecedor. A prévia mostra o disponível
 * em estoque, o valor pelo custo da entrada (estimado) e o efeito na conta a pagar; confirmar pede a permissão de aprovar e
 * envia o `previewHash`. A nota fiscal de devolução ainda não é emitida pelo DZ23 (o servidor avisa).
 */
export function ReturnDialog({ receiptId, onOpenChange }: ReturnDialogProps) {
  const receipt = useReceipt(receiptId);
  const open = receiptId !== null;
  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title="Devolver mercadoria ao fornecedor">
      {receipt.isPending && open ? <ScreenState kind="loading" headingLevel="h2" title="Carregando o recebimento…" /> : null}
      {receipt.isError ? <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar o recebimento" description={purchaseErrorInfo(receipt.error).message} action={{ label: "Tentar de novo", onClick: () => void receipt.refetch() }} /> : null}
      {receipt.data ? <ReturnBody receipt={receipt.data} onClose={() => onOpenChange(false)} /> : null}
    </SidePanel>
  );
}

function ReturnBody({ receipt, onClose }: { receipt: Receipt; onClose: () => void }) {
  const { can } = useAccess();
  const { nameOf: supplierName } = useSupplierNames();
  const { nameOf: productName, unitOf } = useProductNames();
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<PurchaseErrorInfo | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<ReturnConfirmResult | null>(null);
  const [previewedLines, setPreviewedLines] = useState<ReturnLineBody[]>([]);
  const previewAction = usePreviewReturn();
  const preview = previewAction.data;

  const lines = useMemo(() => receipt.lines, [receipt.lines]);

  const readLines = (): ReturnLineBody[] | null => {
    const body: ReturnLineBody[] = [];
    for (const line of lines) {
      const text = quantities[line.id];
      if (!text || !text.trim()) continue;
      try {
        const qtyMilli = parseQuantity(text);
        if (qtyMilli <= 0) { setProblem(`${productName(line.productId)}: a quantidade precisa ser maior que zero.`); return null; }
        body.push({ receiptLineId: line.id, qtyMilli });
      } catch (error) {
        setProblem(`${productName(line.productId)}: ${error instanceof Error ? error.message : "quantidade inválida."}`);
        return null;
      }
    }
    if (body.length === 0) { setProblem("Informe a quantidade a devolver de ao menos um item."); return null; }
    setProblem(null);
    return body;
  };

  const showPreview = async () => {
    setFailure(null);
    const body = readLines();
    if (!body) return;
    try {
      await previewAction.mutateAsync({ receiptId: receipt.id, lines: body });
      setPreviewedLines(body);
    } catch (error) {
      setFailure(purchaseErrorInfo(error));
    }
  };

  const changeQuantity = (lineId: string, text: string) => {
    setQuantities((current) => ({ ...current, [lineId]: text }));
    if (preview) previewAction.reset();
  };

  const columns: DataTableColumn<Receipt["lines"][number]>[] = [
    { id: "product", header: "Produto", cell: (line) => <span className="font-medium">{productName(line.productId)}</span> },
    { id: "received", header: "Entrou no estoque", cell: (line) => `${formatQty(line.stockQtyMilli)} ${unitOf(line.productId) ?? ""}`.trim() },
    {
      id: "qty",
      header: "Devolver",
      cell: (line) => (
        <Field label={`Quantidade a devolver de ${productName(line.productId)}`} labelClassName="sr-only">
          <Input inputMode="decimal" value={quantities[line.id] ?? ""} disabled={result !== null} onChange={(event) => changeQuantity(line.id, event.target.value)} />
        </Field>
      ),
    },
  ];

  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">{`Fornecedor ${supplierName(receipt.supplierPartyId)}. A quantidade é na unidade do estoque.`}</p>
      <DataTable label="Itens do recebimento" columns={columns} rows={lines} getRowId={(line) => line.id} state="ready" emptyState={<p className="text-sm text-muted-foreground">Este recebimento não tem itens.</p>} />
      {problem ? <p role="alert" className="text-xs font-medium text-danger">{problem}</p> : null}
      <ActionError info={failure} onRetry={failure?.previewStale ? () => void showPreview() : undefined} retryLabel="Ver a prévia de novo" />

      {!result ? <Button type="button" variant="outline" disabled={previewAction.isPending} onClick={() => void showPreview()}>Ver prévia da devolução</Button> : null}

      {preview && !result ? (
        <PreviewSection
          preview={preview}
          productName={productName}
          unitOf={unitOf}
          reason={reason}
          onReason={setReason}
          canConfirm={can("purchases", "approve")}
          onConfirm={() => setConfirming(true)}
        />
      ) : null}

      {result ? <ResultSection result={result} /> : null}

      {confirming && preview ? (
        <ConfirmDialog
          receipt={receipt}
          preview={preview}
          lines={previewedLines}
          reason={reason}
          onOpenChange={setConfirming}
          onStale={() => { setConfirming(false); void showPreview(); }}
          onDone={(done) => { setResult(done); setConfirming(false); }}
        />
      ) : null}
      {result ? <Button type="button" variant="outline" onClick={onClose}>Fechar</Button> : null}
    </div>
  );
}

function PreviewSection({ preview, productName, unitOf, reason, onReason, canConfirm, onConfirm }: {
  preview: ReturnPreview;
  productName: (id: string) => string;
  unitOf: (id: string) => string | undefined;
  reason: string;
  onReason: (text: string) => void;
  canConfirm: boolean;
  onConfirm: () => void;
}) {
  // FIX-O14A (R3-M-01): linha em contagem cega vem SEM "insuficiente" — não bloqueia aqui; se faltar, a confirmação recusa (409).
  const blocked = preview.lines.some((line) => line.insufficientStock === true);
  const columns: DataTableColumn<ReturnPreviewLine>[] = [
    { id: "product", header: "Produto", cell: (line) => productName(line.productId) },
    { id: "qty", header: "Devolvendo", cell: (line) => `${formatQty(line.qtyMilli)} ${unitOf(line.productId) ?? ""}`.trim() },
    { id: "returned", header: "Já devolvido", cell: (line) => formatQty(line.alreadyReturnedQtyMilli) },
    {
      id: "available",
      header: "Disponível agora",
      cell: (line) => (
        <span>
          {line.availableQtyMilli === undefined ? BLIND_COUNT_HIDDEN : formatQty(line.availableQtyMilli)}
          {line.insufficientStock ? <span role="alert" className="block text-xs font-medium text-danger">Sem estoque suficiente: parte já saiu do estoque.</span> : null}
        </span>
      ),
    },
    ...(preview.costVisible ? [{ id: "value", header: "Valor pelo custo da entrada", cell: (line: ReturnPreviewLine) => (line.blindCount && line.estimatedValueCents === undefined
      ? <span>{BLIND_COUNT_HIDDEN}</span> : <span>{formatCentsOrDash(line.estimatedValueCents)}<EstimatedTag /></span>), className: "text-right" }] : []),
  ];
  return (
    <section aria-label="Prévia da devolução" className="space-y-3">
      <h3 className="text-sm font-semibold">O que vai acontecer</h3>
      <DataTable label="Efeito da devolução" columns={columns} rows={preview.lines} getRowId={(line) => line.receiptLineId} state="ready" emptyState={null} />
      {preview.blindCountActive ? <BlindCountNote /> : null}
      {preview.costVisible ? (
        <dl className="divide-y divide-border rounded-md border border-border px-3">
          <DetailRow label="Valor que sai do estoque">{<span>{formatCentsOrDash(preview.estimatedValueCents)}<EstimatedTag /></span>}</DetailRow>
          {preview.estimatedCostDifferenceCents !== undefined && preview.estimatedCostDifferenceCents !== 0 ? <DetailRow label="Diferença de custo">{<span>{formatCents(preview.estimatedCostDifferenceCents)}<EstimatedTag /></span>}</DetailRow> : null}
          {preview.finance.estimatedAbatementCents !== undefined ? <DetailRow label="Abatimento na conta a pagar">{<span>{formatCents(preview.finance.estimatedAbatementCents)}<EstimatedTag /></span>}</DetailRow> : null}
          {preview.finance.estimatedSupplierCreditCents !== undefined && preview.finance.estimatedSupplierCreditCents > 0 ? <DetailRow label="Crédito com o fornecedor">{<span>{formatCents(preview.finance.estimatedSupplierCreditCents)}<EstimatedTag /></span>}</DetailRow> : null}
        </dl>
      ) : <p className="text-xs text-muted-foreground">O seu perfil não vê custos: o estoque sai normalmente.</p>}
      {preview.finance.notices?.length ? (
        <div role="note" aria-label="Conta do fornecedor" className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          {preview.finance.notices.map((notice) => <p key={notice.kind}>{notice.message}</p>)}
        </div>
      ) : null}
      {!preview.finance.financeWired ? <p className="text-xs text-muted-foreground">O financeiro não está ligado a esta devolução: nada será lançado na conta a pagar.</p> : null}
      <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">{preview.fiscalNote.message}</p>
      <Field label="Motivo da devolução (opcional)"><Textarea value={reason} maxLength={500} onChange={(event) => onReason(event.target.value)} /></Field>
      {canConfirm ? <Button type="button" disabled={blocked} onClick={onConfirm}>Confirmar devolução</Button> : <p className="text-sm text-muted-foreground">Só quem tem permissão de aprovar compras confirma a devolução.</p>}
    </section>
  );
}

function ConfirmDialog({ receipt, preview, lines, reason, onOpenChange, onStale, onDone }: {
  receipt: Receipt;
  preview: ReturnPreview;
  lines: ReturnLineBody[];
  reason: string;
  onOpenChange: (open: boolean) => void;
  onStale: () => void;
  onDone: (result: ReturnConfirmResult) => void;
}) {
  const confirm = useConfirmReturn();
  const keeper = useRef(createIdempotencyKeeper("compra-devolucao"));
  const [error, setError] = useState<PurchaseErrorInfo | null>(null);

  const run = async () => {
    setError(null);
    try {
      const result = await confirm.mutateAsync({
        receiptId: receipt.id, lines, previewHash: preview.previewHash, ...(reason.trim() ? { reason: reason.trim() } : {}),
        idempotencyKey: keeper.current.keyFor(`${preview.previewHash}|${reason.trim()}`),
      });
      keeper.current.reset();
      toast.success("Devolução registrada.");
      onDone(result);
    } catch (failure) {
      setError(purchaseErrorInfo(failure));
    }
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Confirmar a devolução</DialogTitle>
          <DialogDescription>Confira o resumo do que muda.</DialogDescription>
        </DialogHeader>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          <li>{`Estoque: saem ${preview.lines.length} ${preview.lines.length === 1 ? "item" : "itens"} do depósito do recebimento.`}</li>
          <li>Custo: a mercadoria sai pelo custo da entrada (valor estimado na prévia; o real aparece no resultado).</li>
          <li>Dinheiro: o valor abate a conta a pagar do recebimento; o que passar vira crédito com o fornecedor.</li>
          <li>Para desfazer: a devolução confirmada não se desfaz; uma nova entrada repõe a mercadoria.</li>
        </ul>
        <ActionError info={error} onRetry={error?.previewStale ? onStale : undefined} retryLabel="Ver a prévia de novo" />
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={confirm.isPending} onClick={() => onOpenChange(false)}>Voltar</Button>
          <Button type="button" disabled={confirm.isPending} onClick={() => void run()}>Confirmar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ResultSection({ result }: { result: ReturnConfirmResult }) {
  const returned = result.purchaseReturn;
  return (
    <section aria-label="Resultado da devolução" className="space-y-2 rounded-md border border-success/40 bg-success/10 p-3">
      <h3 className="text-sm font-semibold">Devolução registrada</h3>
      {result.replayed ? <p className="text-xs text-muted-foreground">Esta devolução já tinha sido registrada.</p> : null}
      <dl className="divide-y divide-border rounded-md border border-border px-3">
        <DetailRow label="Valor que saiu do estoque" strong>{returned.blindCount && returned.valueCents === undefined ? BLIND_COUNT_HIDDEN : formatCentsOrDash(returned.valueCents)}</DetailRow>
        {returned.financeOutcome ? <DetailRow label="Conta a pagar">{FINANCE_OUTCOME_LABEL[returned.financeOutcome]}</DetailRow> : null}
        {typeof returned.abatedCents === "number" && returned.abatedCents > 0 ? <DetailRow label="Abatido na conta a pagar">{formatCents(returned.abatedCents)}</DetailRow> : null}
        {typeof returned.supplierCreditCents === "number" && returned.supplierCreditCents > 0 ? <DetailRow label="Crédito com o fornecedor">{formatCents(returned.supplierCreditCents)}</DetailRow> : null}
      </dl>
      {returned.blindCount ? <BlindCountNote /> : null}
      <p className="text-sm">{result.fiscalNote.message}</p>
    </section>
  );
}
