import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { useEstablishmentZone } from "@/features/fiscal/establishment-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { NativeSelect } from "@/features/catalog/fields";
import type { ReceivedNote } from "@/features/fiscal/received/api";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import {
  purchaseCodeMessage,
  purchaseErrorInfo,
  type PurchaseErrorInfo,
  type XmlChoice,
  type XmlEntryConfirmResult,
  type XmlEntryPreview,
  type XmlPreviewLine,
} from "./api";
import { DivergencesPanel } from "./DivergencesPanel";
import { BLIND_COUNT_HIDDEN, BlindCountNote } from "./BlindCountParts";
import { formatAverageCost, formatCents, formatCentsOrDash, formatDateBR, formatQty, noteAmountText } from "./format";
import { useConfirmXmlEntry, useOrders, useXmlEntryPreview, useXmlEntryStatus } from "./hooks";
import { ItemMatchRow, type XmlChoiceDraft } from "./ItemMatchRow";
import { useLocationNames, useProductNames } from "./lookups";
import { OpenManualReceiptPanel } from "./OpenManualReceiptPanel";
import { ActionError, EstimatedTag } from "./parts";
import { ReformPanel } from "./ReformPanel";

export interface XmlEntryWizardProps {
  /** A nota recebida (F4) que vai dar entrada; ausente = fechado. */
  note: ReceivedNote | null;
  onOpenChange: (open: boolean) => void;
}

const STEPS = ["Escolher a nota", "Casar os itens", "Confirmar a entrada"] as const;

/**
 * F5-F1 — entrada de compra pelo XML da nota recebida, em 3 passos: (1) a nota e o depósito; (2) o produto de cada item, com o
 * motivo da sugestão e o fator de conversão; (3) a prévia do efeito no estoque, no custo médio (estimado) e na conta a pagar.
 * Quem decide se a nota pode entrar, o custo e as divergências é o servidor.
 */
export function XmlEntryWizard({ note, onOpenChange }: XmlEntryWizardProps) {
  return (
    <SidePanel open={note !== null} onOpenChange={onOpenChange} title="Dar entrada pela nota do fornecedor">
      {note ? <WizardBody key={note.id} note={note} onClose={() => onOpenChange(false)} /> : null}
    </SidePanel>
  );
}

function WizardBody({ note, onClose }: { note: ReceivedNote; onClose: () => void }) {
  const noteZone = useEstablishmentZone(note);
  const [step, setStep] = useState(0);
  const [locationId, setLocationId] = useState("");
  const [orderId, setOrderId] = useState("");
  const [choices, setChoices] = useState<Record<number, XmlChoiceDraft>>({});
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(new Set());
  const [reviewed, setReviewed] = useState<ReadonlySet<string>>(new Set());
  const [nonce, setNonce] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<XmlEntryConfirmResult | null>(null);
  const status = useXmlEntryStatus(note.id);
  const { locations, canSee: seesLocations } = useLocationNames();
  const { products, nameOf: productName, canSee: seesProducts } = useProductNames();
  const approved = useOrders({ status: "aprovado" });
  const partial = useOrders({ status: "parcialmente_recebido" });
  const orders = [...(approved.data?.items ?? []), ...(partial.data?.items ?? [])];

  const homologation = note.environment === "homologacao";
  const blockedCode = status.data && !status.data.enterable.ok ? status.data.enterable.code : homologation ? "PURCHASE_XML_HOMOLOGATION" : null;
  const blockedMessage = blockedCode ? (purchaseCodeMessage(blockedCode) ?? "Esta nota não pode dar entrada agora.") : null;

  // Só a escolha com produto vai ao servidor; o fator digitado antes do produto fica guardado no rascunho do item (G-02).
  const input = useMemo(() => (step >= 1 && locationId
    ? { receivedDocumentId: note.id, locationId, purchaseOrderId: orderId || null, choices: Object.values(choices).filter((choice): choice is XmlChoice => Boolean(choice.productId)) }
    : null), [step, locationId, orderId, choices, note.id]);
  const preview = useXmlEntryPreview(input, nonce);
  const previewInfo = preview.isError ? purchaseErrorInfo(preview.error) : null;

  const changeChoice = (line: XmlPreviewLine, patch: Partial<XmlChoice>) => {
    setChoices((current) => {
      const base: XmlChoiceDraft | undefined = current[line.xmlItem];
      const productId = patch.productId ?? base?.productId ?? line.chosen.productId ?? undefined;
      const next: XmlChoiceDraft = {
        xmlItem: line.xmlItem,
        ...(productId ? { productId } : {}),
        conversionFactor4: patch.conversionFactor4 ?? base?.conversionFactor4 ?? line.chosen.conversionFactor4,
        ...(base?.orderLineId !== undefined ? { orderLineId: base.orderLineId } : {}),
        ...(base?.saveLink !== undefined ? { saveLink: base.saveLink } : {}),
        ...(base?.newLot ? { newLot: base.newLot } : {}),
        ...(base?.ownUse !== undefined ? { ownUse: base.ownUse } : {}),
        ...(patch.ownUse !== undefined ? { ownUse: patch.ownUse } : {}),
        ...(patch.saveLink !== undefined ? { saveLink: patch.saveLink } : {}),
        ...(patch.newLot !== undefined ? { newLot: patch.newLot } : {}),
      };
      return { ...current, [line.xmlItem]: next };
    });
    setAccepted(new Set());
    setReviewed(new Set());
  };

  const data = preview.data;
  const refreshing = preview.isFetching;
  const itemsReady = data !== undefined && !refreshing && data.unmatchedItems.length === 0 && !data.lines.some((line) => line.lotMissing);

  return (
    <div className="space-y-5">
      <ol aria-label="Passos da entrada" className="flex flex-wrap gap-2 text-sm">
        {STEPS.map((label, index) => (
          <li key={label} aria-current={index === step ? "step" : undefined} className={index === step ? "font-semibold" : "text-muted-foreground"}>{`${index + 1}. ${label}`}</li>
        ))}
      </ol>

      <dl className="rounded-md border border-border p-3 text-sm">
        <dt className="sr-only">Nota</dt>
        <dd className="font-medium">{note.issuerName ?? note.issuerCnpj}</dd>
        <dd className="text-muted-foreground">{`${noteAmountText(note, "Valor não informado")} · emitida em ${formatDateBR(note.issuedAt, noteZone)}`}</dd>
      </dl>

      {result ? <ResultView result={result} productName={productName} /> : null}

      {!result && blockedMessage ? (
        <div role="alert" className="space-y-2 rounded-md border border-danger/40 bg-danger/10 p-3 text-sm">
          <p className="font-medium">Esta nota não pode dar entrada.</p>
          <p>{blockedMessage}</p>
        </div>
      ) : null}

      {!result && !blockedMessage && step === 0 ? (
        <div className="space-y-4">
          {status.isPending ? <ScreenState kind="loading" headingLevel="h2" title="Conferindo a nota…" /> : null}
          {status.isError ? <ActionError info={purchaseErrorInfo(status.error)} onRetry={() => void status.refetch()} /> : null}
          <Field label="Depósito que vai receber">
            <NativeSelect value={locationId} disabled={!seesLocations} onChange={(event) => setLocationId(event.target.value)}>
              <option value="">Escolha o depósito</option>
              {locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
            </NativeSelect>
          </Field>
          {!seesLocations ? <p className="text-xs text-muted-foreground">O seu perfil não vê os depósitos do estoque. Peça a quem administra a empresa para liberar.</p> : null}
          <Field label="Pedido de compra (opcional)">
            <NativeSelect value={orderId} onChange={(event) => setOrderId(event.target.value)}>
              <option value="">Sem pedido</option>
              {orders.map((order) => <option key={order.id} value={order.id}>{`${order.number} — ${formatCents(order.totalCents)}`}</option>)}
            </NativeSelect>
          </Field>
          <Button type="button" disabled={!locationId || status.isPending} onClick={() => setStep(1)}>Continuar</Button>
        </div>
      ) : null}

      {!result && !blockedMessage && step >= 1 ? (
        <>
          {preview.isPending ? <ScreenState kind="loading" headingLevel="h2" title="Lendo a nota e montando a prévia…" /> : null}
          {previewInfo?.serverCode === "PURCHASE_XML_OPEN_MANUAL_RECEIPT" ? (
            <div className="space-y-2">
              <OpenManualReceiptPanel receivedDocumentId={note.id} info={previewInfo} onLinked={onClose} onDismissed={() => setNonce((value) => value + 1)} />
              <Button type="button" variant="outline" onClick={() => setStep(0)}>Voltar</Button>
            </div>
          ) : previewInfo ? (
            <div className="space-y-2">
              <ActionError info={previewInfo} onRetry={previewInfo.previewStale || previewInfo.uncertain ? () => setNonce((value) => value + 1) : undefined} retryLabel="Ver a prévia de novo" />
              <Button type="button" variant="outline" onClick={() => setStep(0)}>Voltar</Button>
            </div>
          ) : null}
          {data && step === 1 ? (
            <div className="space-y-4">
              <ul aria-label="Itens da nota" className="space-y-3">
                {data.lines.map((line) => (
                  <ItemMatchRow key={line.lineId} line={line} products={products} canPickProduct={seesProducts} choice={choices[line.xmlItem]} costVisible={data.costVisible} onChange={(patch) => changeChoice(line, patch)} />
                ))}
              </ul>
              {data.unmatchedItems.length > 0 ? <p role="alert" className="text-sm font-medium text-danger">{`Falta escolher o produto de ${data.unmatchedItems.length === 1 ? "1 item" : `${data.unmatchedItems.length} itens`} da nota.`}</p> : null}
              <div className="flex gap-2">
                <Button type="button" variant="ghost" onClick={() => setStep(0)}>Voltar</Button>
                <Button type="button" disabled={!itemsReady} onClick={() => setStep(2)}>Ver o efeito no estoque</Button>
              </div>
            </div>
          ) : null}
          {data && step === 2 ? (
            <ConfirmStep
              preview={data}
              accepted={accepted}
              reviewed={reviewed}
              onToggle={(id, on) => setAccepted((current) => toggled(current, id, on))}
              onReview={(id, on) => setReviewed((current) => toggled(current, id, on))}
              productName={productName}
              unitOf={(id) => products.find((product) => product.id === id)?.unit}
              onBack={() => setStep(1)}
              onConfirm={() => setConfirming(true)}
              busy={refreshing}
            />
          ) : null}
        </>
      ) : null}

      {confirming && data ? (
        <ConfirmDialog
          note={note}
          preview={data}
          input={input}
          accepted={accepted}
          reviewed={reviewed}
          onOpenChange={setConfirming}
          onStale={() => { setConfirming(false); setNonce((value) => value + 1); }}
          onDone={(done) => { setResult(done); setConfirming(false); }}
        />
      ) : null}

      {result ? <Button type="button" variant="outline" onClick={onClose}>Fechar</Button> : null}
    </div>
  );
}

function toggled(current: ReadonlySet<string>, id: string, on: boolean): ReadonlySet<string> {
  const next = new Set(current);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}

function ConfirmStep({ preview, accepted, reviewed, onToggle, onReview, productName, unitOf, onBack, onConfirm, busy }: {
  preview: XmlEntryPreview;
  accepted: ReadonlySet<string>;
  reviewed: ReadonlySet<string>;
  onToggle: (id: string, on: boolean) => void;
  onReview: (id: string, on: boolean) => void;
  productName: (id: string) => string;
  unitOf: (id: string) => string | undefined;
  onBack: () => void;
  onConfirm: () => void;
  /** A prévia está sendo refeita: confirmar agora usaria um previewHash velho. */
  busy: boolean;
}) {
  const allAccepted = preview.pendingDivergenceIds.every((id) => accepted.has(id));
  const allReviewed = (preview.reform?.pendingReviewIds ?? []).every((id) => reviewed.has(id));
  const columns: DataTableColumn<XmlPreviewLine>[] = [
    { id: "product", header: "Produto", cell: (line) => productName(line.chosen.productId ?? "") },
    { id: "qty", header: "Entra no estoque", cell: (line) => `${formatQty(line.qtyStockMilli)} ${unitOf(line.chosen.productId ?? "") ?? ""}`.trim() },
    ...(preview.costVisible ? [
      { id: "cost", header: "Custo da linha", cell: (line: XmlPreviewLine) => formatCentsOrDash(line.costCents), className: "text-right" },
      // FIX-O14A (R3-M-02): produto em contagem cega — o servidor omitiu o estimado; a tela só diz que está oculto.
      { id: "avg", header: "Custo médio depois", cell: (line: XmlPreviewLine) => (line.blindCount && line.estimatedAverageCost === undefined
        ? <span>{BLIND_COUNT_HIDDEN}</span> : <span>{formatAverageCost(line.estimatedAverageCost)}<EstimatedTag /></span>), className: "text-right" },
    ] : []),
  ];
  const payable = preview.payable.existingDocumentId
    ? "A conta a pagar desta nota já existe: ela será ligada a esta entrada e nenhuma outra será criada."
    : preview.payable.willCreate
      ? "Será criada a conta a pagar desta compra, com as parcelas da nota."
      : "Esta entrada não cria conta a pagar.";
  return (
    <section aria-label="Prévia da entrada" className="space-y-4">
      <h3 className="text-sm font-semibold">O que vai acontecer</h3>
      <DataTable label="Efeito no estoque" columns={columns} rows={preview.lines} getRowId={(line) => line.lineId} state="ready" emptyState={null} />
      {preview.costVisible ? <p className="text-xs text-muted-foreground">O custo médio é estimado agora e recalculado na confirmação: o valor real aparece no resultado.</p> : null}
      {preview.blindCountActive ? <BlindCountNote /> : null}
      {preview.totals ? <p className="text-sm">{`Total das mercadorias ${formatCents(preview.totals.goodsCents)} · custo total da entrada ${formatCents(preview.totals.totalCostCents)}`}</p> : null}
      <WithheldCreditsNote lines={preview.lines} />
      <p className="rounded-md border border-border bg-muted p-3 text-sm">{payable}</p>
      {preview.reform ? <ReformPanel reform={preview.reform} reviewed={reviewed} onReview={onReview} /> : null}
      <ManualReceiptsInReviewWarning preview={preview} />
      <DivergencesPanel divergences={preview.divergences} pendingIds={preview.pendingDivergenceIds} canAccept={preview.canAcceptDivergences} accepted={accepted} onToggle={onToggle} />
      {!allAccepted ? <p role="alert" className="text-xs font-medium text-danger">Há divergência sem aceite. Aceite cada uma para poder confirmar.</p> : null}
      {!allReviewed ? <p role="alert" className="text-xs font-medium text-danger">Há ponto de imposto sem conferir. Marque cada um para poder confirmar.</p> : null}
      <div className="flex gap-2">
        <Button type="button" variant="ghost" onClick={onBack}>Voltar</Button>
        <Button type="button" disabled={!allAccepted || !allReviewed || !preview.readyToConfirm || busy} onClick={onConfirm}>Confirmar entrada no estoque</Button>
      </div>
    </section>
  );
}

/** Os itens que ficaram sem crédito de imposto, com o que conferir (a mensagem é do servidor). Um item com vários lotes aparece uma vez. */
function WithheldCreditsNote({ lines }: { lines: XmlPreviewLine[] }) {
  const noted = lines.filter((line, index) => line.creditNote && lines.findIndex((other) => other.xmlItem === line.xmlItem) === index);
  if (noted.length === 0) return null;
  return (
    <section aria-label="Itens sem crédito de imposto" className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
      <h4 className="font-semibold">Confira: itens sem crédito de imposto</h4>
      <ul className="list-disc space-y-1 pl-5">
        {noted.map((line) => <li key={line.xmlItem}><span className="font-medium">{`${line.name}: `}</span>{line.creditNote!.message}</li>)}
      </ul>
    </section>
  );
}

const RECEIPT_IN_REVIEW_STATUS: Record<"rascunho" | "em_conferencia", string> = { rascunho: "em rascunho", em_conferencia: "em conferência" };

/**
 * JUNCAO-O13 (sugestão (b) da R2-M-01): o servidor avisa na prévia os recebimentos manuais ainda abertos (sem nota) do fornecedor
 * desta nota. Se a nota entrar agora, o confirm deles passa a recusar (seria entrada e conta em dobro). Só aviso: a entrada segue
 * possível (pode ser outra compra); a recusa, se houver, é a do confirm do recebimento.
 */
function ManualReceiptsInReviewWarning({ preview }: { preview: XmlEntryPreview }) {
  const companyZone = useCompanyZone();
  const visible = preview.manualReceiptsInReview ?? [];
  const hidden = preview.hiddenManualReceiptsInReview ?? 0;
  if (visible.length === 0 && hidden === 0) return null;
  const total = visible.length + hidden;
  return (
    <section aria-label="Recebimento manual aberto deste fornecedor" role="status" className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
      <h4 className="font-semibold">{total === 1 ? "Há um recebimento manual aberto deste fornecedor" : `Há ${total} recebimentos manuais abertos deste fornecedor`}</h4>
      <p>
        Se a mercadoria desta nota é a mesma de um recebimento feito à mão que ainda não foi confirmado, dar entrada por aqui faz a confirmação
        dele ser recusada (seria entrada e conta em dobro): depois será preciso cancelar aquele recebimento. Se for outra compra, pode seguir.
      </p>
      {visible.length > 0 ? (
        <ul aria-label="Recebimentos manuais abertos do fornecedor" className="list-disc space-y-1 pl-5">
          {visible.map((item) => (
            <li key={item.id}>{`Recebimento ${RECEIPT_IN_REVIEW_STATUS[item.status]}, aberto em ${formatDateBR(item.openedAt, companyZone)}${item.purchaseOrderId ? " · com pedido" : " · sem pedido"}`}</li>
          ))}
        </ul>
      ) : null}
      {hidden > 0 ? <p className="text-xs text-muted-foreground">{hidden === 1 ? "1 recebimento fica fora do que o seu perfil vê." : `${hidden} recebimentos ficam fora do que o seu perfil vê.`}</p> : null}
    </section>
  );
}

function ConfirmDialog({ note, preview, input, accepted, reviewed, onOpenChange, onStale, onDone }: {
  note: ReceivedNote;
  preview: XmlEntryPreview;
  input: { receivedDocumentId: string; locationId: string; purchaseOrderId: string | null; choices: XmlChoice[] } | null;
  accepted: ReadonlySet<string>;
  reviewed: ReadonlySet<string>;
  onOpenChange: (open: boolean) => void;
  onStale: () => void;
  onDone: (result: XmlEntryConfirmResult) => void;
}) {
  const confirm = useConfirmXmlEntry();
  const keeper = useRef(createIdempotencyKeeper("compra-xml"));
  const [error, setError] = useState<PurchaseErrorInfo | null>(null);
  const acceptedIds = useMemo(() => [...accepted].filter((id) => preview.pendingDivergenceIds.includes(id)).sort(), [accepted, preview.pendingDivergenceIds]);

  const reviewedIds = useMemo(() => (preview.reform?.pendingReviewIds ?? []).filter((id) => reviewed.has(id)).sort(), [reviewed, preview.reform]);

  const run = async () => {
    if (!input) return;
    setError(null);
    try {
      const result = await confirm.mutateAsync({ ...input, previewHash: preview.previewHash, idempotencyKey: keeper.current.keyFor(`${preview.previewHash}|${[...acceptedIds, ...reviewedIds].join(",")}`), acceptedDivergenceIds: acceptedIds, ...(reviewedIds.length > 0 ? { acceptedReviewIds: reviewedIds } : {}) });
      keeper.current.reset();
      toast.success("Entrada confirmada no estoque.");
      onDone(result);
    } catch (failure) {
      setError(purchaseErrorInfo(failure));
    }
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Confirmar a entrada da nota</DialogTitle>
          <DialogDescription>{`Nota de ${note.issuerName ?? note.issuerCnpj}. Confira o resumo do que muda.`}</DialogDescription>
        </DialogHeader>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          <li>{`Estoque: entram ${preview.lines.length} ${preview.lines.length === 1 ? "item" : "itens"} no depósito escolhido.`}</li>
          <li>Custo: o custo médio de cada produto muda (valor estimado na prévia; o real aparece no resultado).</li>
          {preview.reform?.amountDue && !preview.payable.existingDocumentId ? <li>{`Dinheiro: a conta a pagar será de ${formatCents(preview.reform.amountDue.cents)}.`}</li> : null}
          <li>{preview.payable.existingDocumentId ? "Dinheiro: a conta a pagar que a nota já tem é reaproveitada; nenhuma outra é criada." : "Dinheiro: o servidor cria ou liga a conta a pagar da compra."}</li>
          <li>Para desfazer: só pela devolução de compra, depois de confirmado. Cada nota entra uma vez só.</li>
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

function ResultView({ result, productName }: { result: XmlEntryConfirmResult; productName: (id: string) => string }) {
  return (
    <section aria-label="Resultado da entrada" className="space-y-2 rounded-md border border-success/40 bg-success/10 p-3">
      <h3 className="text-sm font-semibold">Entrada confirmada</h3>
      {result.replayed ? <p className="text-xs text-muted-foreground">Esta nota já tinha dado entrada; os valores reais estão no razão de estoque.</p> : null}
      <ul className="space-y-1 text-sm">
        {result.movements.map((movement) => (
          <li key={movement.movementId}>{`${productName(movement.productId)}: entraram ${formatQty(movement.qtyMilli)} · custo médio real ${formatAverageCost(movement.averageUnitCost)}`}</li>
        ))}
      </ul>
      {result.payableDocumentId ? <p className="text-sm">A conta a pagar está ligada a este recebimento.</p> : null}
    </section>
  );
}
