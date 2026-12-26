import { useId, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { parseMoneyInput } from "@/features/banking/format";

import { parseQuantity } from "../../../backend/shared/src/quantity";

import { inventoryErrorInfo, type ProductionOrder } from "./api";
import { blindQty, formatDateTimeBR, formatMoney, formatQty, PRODUCTION_STATUS_LABELS as STATUS_LABELS } from "./format";
import {
  useCompleteProduction, useCreateProductionOrder, useLocationLabel, useLocationOptions, useProductionOrder, useProductionPreview, useProductionReversePreview,
  useProductNames, useProductUnits, useReverseProduction,
} from "./hooks";
import { useAttemptKey } from "./idempotency";
import { InlineError, NativeSelect, ProductPicker, type ProductChoice } from "./parts";

export interface ProductionOrderDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Ordem existente (rascunho para continuar ou concluída para ver); ausente = ordem nova. */
  orderId?: string | null | undefined;
}

/** Formulário da ordem nova: produto, depósito, quantidade e lote do produto pronto (quando controla lote). */
function OrderForm({ onCreated }: { onCreated: (orderId: string) => void }) {
  const formId = useId();
  const locations = useLocationOptions();
  const create = useCreateProductionOrder();
  const key = useAttemptKey("producao");
  const [product, setProduct] = useState<ProductChoice | null>(null);
  const [locationId, setLocationId] = useState("");
  const [qtyText, setQtyText] = useState("");
  const [lotCode, setLotCode] = useState("");
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (create.isPending) return;
    setProblem(null);
    if (!product) return setProblem("Escolha o produto a produzir.");
    if (!locationId) return setProblem("Escolha o depósito onde a produção acontece.");
    let qtyMilli: number;
    try {
      qtyMilli = parseQuantity(qtyText);
    } catch (error) {
      return setProblem(error instanceof Error ? error.message : "Quantidade fora do formato.");
    }
    if (qtyMilli <= 0) return setProblem("Informe uma quantidade maior que zero.");
    const body = {
      productId: product.id, locationId, qtyMilli,
      ...(lotCode.trim() ? { outputLot: { code: lotCode.trim() } } : {}),
      ...(reason.trim() ? { reason: reason.trim() } : {}),
    };
    create.mutate({ idempotencyKey: key.keyFor(JSON.stringify(body)), ...body }, {
      onSuccess: (created) => { key.reset(); onCreated(created.order.id); },
      onError: (error) => setProblem(inventoryErrorInfo(error).message),
    });
  }

  return (
    <form id={formId} onSubmit={submit} noValidate className="space-y-4">
      <ProductPicker value={product} onChange={setProduct} />
      <Field label="Depósito">
        <NativeSelect value={locationId} onChange={(event) => setLocationId(event.target.value)}>
          <option value="">Escolha o depósito</option>
          {locations.map((location) => <option key={location.id} value={location.id}>{location.label}</option>)}
        </NativeSelect>
      </Field>
      <Field label="Quantidade a produzir">
        <Input inputMode="decimal" autoComplete="off" placeholder="Ex.: 10 ou 2,5" value={qtyText} onChange={(event) => setQtyText(event.target.value)} />
      </Field>
      <Field label="Lote do produto pronto (só se o produto controla lote)">
        <Input value={lotCode} maxLength={60} onChange={(event) => setLotCode(event.target.value)} />
      </Field>
      <Field label="Motivo (opcional)">
        <Input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
      </Field>
      <p className="text-sm text-muted-foreground">Usa a ficha técnica que vale hoje. O consumo de cada componente é calculado pelo servidor.</p>
      <InlineError>{problem}</InlineError>
      <Button type="submit" disabled={create.isPending} aria-busy={create.isPending}>{create.isPending ? "Salvando…" : "Ver prévia"}</Button>
    </form>
  );
}

/**
 * FIX-O8 P-F3-c — estorno da produção concluída (só quem aprova o estoque). A prévia vem do servidor: os movimentos que o
 * estorno desfaz, com a quantidade e o valor EXATOS que o razão gravou (o acabado sai pelo valor da entrada, limitado ao que
 * há em estoque; cada componente volta pelo valor do consumo). Confirma com motivo, `previewHash` e chave de idempotência;
 * prévia velha (409) refaz a prévia e pede nova confirmação. Nenhum valor é calculado aqui.
 */
function ReversePanel({ order, onReversed, onCancel }: { order: ProductionOrder; onReversed: (order: ProductionOrder) => void; onCancel: () => void }) {
  const productName = useProductNames();
  const unitOf = useProductUnits();
  const preview = useProductionReversePreview(order.id);
  const reverse = useReverseProduction();
  const key = useAttemptKey("producao-estorno");
  const reasonId = useId();
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const data = preview.data;

  function confirm() {
    if (!data || reverse.isPending) return;
    const text = reason.trim();
    if (!text) return setProblem("Escreva o motivo do estorno.");
    setProblem(null);
    reverse.mutate({ id: order.id, previewHash: data.previewHash, reason: text, idempotencyKey: key.keyFor(`${order.id}:${data.previewHash}:${text}`) }, {
      onSuccess: (done) => { key.reset(); toast.success("Produção estornada. O produto pronto saiu e os componentes voltaram ao estoque."); onReversed(done.order); },
      onError: (error) => {
        const info = inventoryErrorInfo(error);
        setProblem(info.message);
        if (info.stale) {
          setRefreshing(true);
          void preview.refetch().then(() => setRefreshing(false));
        }
      },
    });
  }

  const blocked = !data || preview.isError || preview.isFetching || refreshing || !data.sufficient || reason.trim() === "";

  return (
    <section aria-labelledby={`${reasonId}-titulo`} className="space-y-3 rounded-md border border-border p-3">
      <h3 id={`${reasonId}-titulo`} className="font-semibold">Estornar esta produção</h3>
      {preview.isPending ? <p role="status" className="text-muted-foreground">Carregando a prévia do estorno…</p> : null}
      {preview.isError ? <InlineError>{inventoryErrorInfo(preview.error).message}</InlineError> : null}
      {data ? (
        <>
          <ul aria-label="O que o estorno desfaz" className="space-y-2">
            {data.movements.map((movement) => {
              const name = productName(movement.productId);
              const output = movement.kind === "production_output";
              return (
                <li key={movement.id} aria-label={name} className="space-y-1 rounded-md border border-border p-2">
                  <p className="font-medium">{name}</p>
                  <p>{`${output ? "Sai do estoque" : "Volta ao estoque"}: ${formatQty(movement.qtyMilli, unitOf(movement.productId))}`}</p>
                  {data.costVisible && typeof movement.valueCents === "number" ? (
                    <p className="tabular-nums">{output ? `Valor da entrada: ${formatMoney(movement.valueCents)} (sai por este valor, limitado ao que há em estoque)` : `Valor do consumo: ${formatMoney(movement.valueCents)}`}</p>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {data.sufficient ? null : (
            <p role="alert" className="font-medium text-danger">
              {`Não dá para estornar: não há o bastante do produto pronto no depósito (disponível: ${formatQty(data.outputAvailableQtyMilli, unitOf(order.productId))}). Parte dele já foi vendida ou usada.`}
            </p>
          )}
          {!data.costVisible ? <p className="text-muted-foreground">Custo: sem permissão para ver.</p> : null}
        </>
      ) : null}
      <Field label="Motivo do estorno">
        <Input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
      </Field>
      <InlineError>{problem}</InlineError>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="destructive" disabled={blocked || reverse.isPending} aria-busy={reverse.isPending || refreshing} onClick={confirm}>
          {reverse.isPending ? "Estornando…" : refreshing ? "Atualizando a prévia…" : "Confirmar estorno"}
        </Button>
        <Button type="button" variant="outline" disabled={reverse.isPending} onClick={onCancel}>Voltar</Button>
      </div>
      <p className="text-xs text-muted-foreground">O estorno acontece uma vez só e não dá para desfazer: para produzir de novo, abra outra ordem.</p>
    </section>
  );
}

/** Ordem concluída, cancelada ou estornada: o que foi produzido e, para quem vê custo, o custo REAL que o razão gravou. */
function OrderSummary({ order, costVisible, onReversed }: { order: ProductionOrder; costVisible: boolean; onReversed: (order: ProductionOrder) => void }) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const productName = useProductNames();
  const unitOf = useProductUnits();
  const locationLabel = useLocationLabel();
  const [reversing, setReversing] = useState(false);
  const canReverse = can("inventory", "approve") && order.status === "concluida";
  return (
    <div className="space-y-3 text-sm">
      <p className="font-medium">{`${formatQty(order.qtyMilli, unitOf(order.productId))} de ${productName(order.productId)} em ${locationLabel(order.locationId)}`}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={order.status === "concluida" ? "default" : "outline"}>{STATUS_LABELS[order.status]}</Badge>
        <span className="text-muted-foreground">{`em ${formatDateTimeBR(order.reversedAt ?? order.completedAt ?? order.cancelledAt ?? order.createdAt, companyZone)}`}</span>
      </div>
      <ul aria-label="Componentes consumidos" className="space-y-1">
        {order.items.map((item) => <li key={item.id}>{`${productName(item.productId)}: ${formatQty(item.qtyMilli, unitOf(item.productId))}`}</li>)}
      </ul>
      {order.status === "cancelada" && order.cancelReason ? <p>{`Motivo do cancelamento: ${order.cancelReason}`}</p> : null}
      {order.status === "estornada" && order.reverseReason ? <p>{`Motivo do estorno: ${order.reverseReason}`}</p> : null}
      {order.status !== "cancelada" && costVisible && typeof order.outputValueCents === "number" ? (
        <div className="space-y-1 tabular-nums">
          <p data-testid="custo-real">{`Custo real do produto pronto: ${formatMoney(order.outputValueCents)}`}</p>
          <p>{`Componentes consumidos: ${formatMoney(order.consumedValueCents ?? 0)} · Custo adicional: ${formatMoney(order.extraCostCents ?? 0)}`}</p>
        </div>
      ) : null}
      {order.status === "estornada" && costVisible && typeof order.reversedOutputValueCents === "number" ? (
        <p className="tabular-nums">{`No estorno saiu ${formatMoney(order.reversedOutputValueCents)} do produto pronto e voltou ${formatMoney(order.reversedConsumedValueCents ?? 0)} aos componentes.`}</p>
      ) : null}
      {!costVisible ? <p className="text-muted-foreground">Custo: sem permissão para ver.</p> : null}
      {canReverse && !reversing ? (
        <Button type="button" variant="outline" onClick={() => setReversing(true)}>Estornar produção</Button>
      ) : null}
      {canReverse && reversing ? <ReversePanel order={order} onReversed={(done) => { setReversing(false); onReversed(done); }} onCancel={() => setReversing(false)} /> : null}
    </div>
  );
}

/** Prévia do rascunho: consumo e disponível de cada componente, custo ESTIMADO e a conclusão com o `previewHash`. */
function OrderPreview({ order, costVisible, onDone }: { order: ProductionOrder; costVisible: boolean; onDone: (order: ProductionOrder) => void }) {
  const productName = useProductNames();
  const unitOf = useProductUnits();
  const locationLabel = useLocationLabel();
  const complete = useCompleteProduction();
  const key = useAttemptKey("producao-conclusao");
  const [extraText, setExtraText] = useState("");
  const [extraCents, setExtraCents] = useState(0);
  const [extraProblem, setExtraProblem] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const preview = useProductionPreview(order.id, extraCents);
  const data = preview.data;

  function changeExtra(text: string) {
    setExtraText(text);
    const parsed = parseMoneyInput(text, { allowEmpty: true });
    if ("error" in parsed) return setExtraProblem(parsed.error);
    setExtraProblem(null);
    setExtraCents(parsed.cents);
  }

  function confirm() {
    if (!data || complete.isPending) return;
    setProblem(null);
    const extra = data.costVisible ? (data.extraCostCents ?? 0) : 0;
    complete.mutate({ id: order.id, previewHash: data.previewHash, extraCostCents: extra, idempotencyKey: key.keyFor(`${order.id}:${data.previewHash}:${extra}`) }, {
      onSuccess: (done) => { key.reset(); toast.success("Produção concluída."); onDone(done.order); },
      onError: (error) => {
        const info = inventoryErrorInfo(error);
        setProblem(info.message);
        if (info.stale) {
          setRefreshing(true);
          void preview.refetch().then(() => setRefreshing(false));
        }
      },
    });
  }

  // FIX-O13B (R2-M-02): em contagem cega o servidor não diz se basta (`sufficient` ausente) — não bloqueia; a conclusão decide.
  const blocked = !data || preview.isError || preview.isFetching || refreshing || data.sufficient === false || extraProblem !== null;

  return (
    <div className="space-y-4">
      <p className="text-sm font-medium">{`Produz ${formatQty(order.qtyMilli, unitOf(order.productId))} de ${productName(order.productId)} em ${locationLabel(order.locationId)}`}</p>
      {costVisible ? (
        <div className="space-y-1">
          <Field label="Custo adicional (mão de obra, embalagem…), opcional">
            <Input inputMode="decimal" autoComplete="off" placeholder="Ex.: 5,00" value={extraText} onChange={(event) => changeExtra(event.target.value)} />
          </Field>
          <InlineError>{extraProblem}</InlineError>
        </div>
      ) : null}
      {preview.isPending ? <p role="status" className="text-sm text-muted-foreground">Carregando a prévia…</p> : null}
      {preview.isError ? <InlineError>{inventoryErrorInfo(preview.error).message}</InlineError> : null}
      {data ? (
        <>
          <ul aria-label="Componentes da produção" className="space-y-3">
            {data.lines.map((line) => (
              <li key={line.itemId} aria-label={productName(line.productId)} className="space-y-1 rounded-md border border-border p-3 text-sm">
                <p className="font-medium">{productName(line.productId)}</p>
                <p>{line.roundedToZero ? "Arredondou para zero: não consome." : `Consome: ${formatQty(line.qtyMilli, unitOf(line.productId))}`}</p>
                <p>{`Disponível: ${blindQty(line.availableQtyMilli, unitOf(line.productId))}`}</p>
                {data.costVisible && typeof line.estimatedValueCents === "number" ? <p className="tabular-nums">{`Custo estimado: ${formatMoney(line.estimatedValueCents)}`}</p> : null}
                {line.sufficient === false ? <p role="alert" className="font-medium text-danger">Sem saldo suficiente no depósito. Lance uma entrada ou transfira o componente antes de produzir.</p> : null}
              </li>
            ))}
          </ul>
          {data.costVisible && typeof data.estimatedOutputValueCents === "number" ? (
            <p data-testid="custo-estimado" className="text-sm tabular-nums">
              {`Custo do produto pronto: ${formatMoney(data.estimatedOutputValueCents)} `}
              <span className="text-muted-foreground">(estimado ao custo médio, mais o custo adicional; o valor real aparece depois de concluir)</span>
            </p>
          ) : null}
          {!data.costVisible ? <p className="text-sm text-muted-foreground">Custo: sem permissão para ver.</p> : null}
        </>
      ) : null}
      <InlineError>{problem}</InlineError>
      <Button type="button" disabled={blocked || complete.isPending} aria-busy={complete.isPending || refreshing} onClick={confirm}>
        {complete.isPending ? "Concluindo…" : refreshing ? "Atualizando a prévia…" : "Concluir produção"}
      </Button>
      <p className="text-xs text-muted-foreground">Concluir baixa os componentes e dá entrada no produto pronto na mesma hora. Se fechar agora, o rascunho fica na lista.</p>
    </div>
  );
}

/**
 * FIX-O8 G-22: rascunho aberto por quem só consulta. A prévia (disponível e custo estimado) é "estoque: criar" no servidor,
 * então não é pedida: a tela mostra o que a ordem consome, como o servidor gravou, e que a conclusão é de quem produz.
 */
function OrderDraftReadOnly({ order }: { order: ProductionOrder }) {
  const productName = useProductNames();
  const unitOf = useProductUnits();
  const locationLabel = useLocationLabel();
  return (
    <div className="space-y-3 text-sm">
      <p className="font-medium">{`Produz ${formatQty(order.qtyMilli, unitOf(order.productId))} de ${productName(order.productId)} em ${locationLabel(order.locationId)}`}</p>
      <Badge variant="secondary">{STATUS_LABELS[order.status]}</Badge>
      <ul aria-label="Componentes da produção" className="space-y-2">
        {order.items.map((item) => (
          <li key={item.id} aria-label={productName(item.productId)} className="rounded-md border border-border p-2">
            <p className="font-medium">{productName(item.productId)}</p>
            <p>{item.roundedToZero ? "Arredondou para zero: não consome." : `Consome: ${formatQty(item.qtyMilli, unitOf(item.productId))}`}</p>
          </li>
        ))}
      </ul>
      <p role="status" className="text-muted-foreground">Aguardando quem produz: concluir a produção é de quem pode lançar no estoque.</p>
    </div>
  );
}

/** A ordem pelo id: prévia (rascunho) ou resumo (concluída, cancelada, estornada). */
function OrderById({ orderId }: { orderId: string }) {
  const { can } = useAccess();
  const detail = useProductionOrder(orderId);
  const [finished, setFinished] = useState<ProductionOrder | null>(null);
  if (detail.isPending) return <p role="status" className="text-sm text-muted-foreground">Carregando a ordem de produção…</p>;
  if (detail.isError || !detail.data) return <InlineError>{inventoryErrorInfo(detail.error).message}</InlineError>;
  const { costVisible } = detail.data;
  const order = finished ?? detail.data.order;
  if (order.status === "rascunho") {
    return can("inventory", "create") ? <OrderPreview order={order} costVisible={costVisible} onDone={setFinished} /> : <OrderDraftReadOnly order={order} />;
  }
  return <OrderSummary order={order} costVisible={costVisible} onReversed={setFinished} />;
}

/**
 * F5-F3 — ordem de produção em três passos: formulário → prévia (consumo, disponível, custo ESTIMADO) → conclusão com o
 * custo REAL do servidor. O link do extrato (`?ordem=<id>`) abre a ordem pelo id.
 */
export function ProductionOrderDialog({ open, onOpenChange, orderId }: ProductionOrderDialogProps) {
  const [createdId, setCreatedId] = useState<string | null>(null);
  const currentId = orderId ?? createdId;
  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title="Ordem de produção">
      {currentId ? <OrderById orderId={currentId} /> : <OrderForm onCreated={setCreatedId} />}
    </SidePanel>
  );
}
