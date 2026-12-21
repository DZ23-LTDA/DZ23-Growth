import { useId, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { parseMoneyInput } from "@/features/banking/format";

import { parseQuantity } from "../../../backend/shared/src/quantity";

import { inventoryErrorInfo, type MovementBody, type MovementResult } from "./api";
import { BLIND_COUNT_LABEL, blindQty, formatMoney, formatQty, movementKindLabel } from "./format";
import { useCreateMovement, useLocationOptions, useLots, useProductUnits } from "./hooks";
import { useAttemptKey } from "./idempotency";
import { InlineError, NativeSelect, ProductPicker, type ProductChoice } from "./parts";

export interface ManualMovementInitial {
  kind?: MovementBody["kind"];
  productId?: string;
  productName?: string;
  locationId?: string;
}

export interface ManualMovementDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial?: ManualMovementInitial | undefined;
}

function quantityProblem(text: string): { qtyMilli: number } | { error: string } {
  try {
    const qtyMilli = parseQuantity(text);
    return qtyMilli > 0 ? { qtyMilli } : { error: "Informe uma quantidade maior que zero." };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Quantidade fora do formato: use vírgula para decimais." };
  }
}

/**
 * F5-F2 — "Lançar movimento": entrada com custo total, saída ou ajuste, sempre com o motivo. O servidor calcula o custo da
 * saída e do ajuste (custo médio): a tela só mostra o valor real que ele devolveu. Repetir o mesmo pedido depois de um erro
 * reaproveita a chave de idempotência.
 */
export function ManualMovementDialog({ open, onOpenChange, initial }: ManualMovementDialogProps) {
  const formId = useId();
  const create = useCreateMovement();
  const attempt = useAttemptKey("estoque-manual");
  const [kind, setKind] = useState<MovementBody["kind"]>(initial?.kind ?? "entry");
  const [product, setProduct] = useState<ProductChoice | null>(initial?.productId ? { id: initial.productId, name: initial.productName ?? "Produto" } : null);
  const [locationId, setLocationId] = useState(initial?.locationId ?? "");
  const [lotId, setLotId] = useState("");
  const [newLotCode, setNewLotCode] = useState("");
  const [newLotExpires, setNewLotExpires] = useState("");
  const [qtyText, setQtyText] = useState("");
  const [costText, setCostText] = useState("");
  const [direction, setDirection] = useState<"" | "in" | "out">("");
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<MovementResult | null>(null);

  const locations = useLocationOptions(locationId);
  const unitOf = useProductUnits();
  const lots = useLots({ ...(product ? { productId: product.id } : {}), ...(locationId ? { locationId } : {}), pageSize: 200 }, Boolean(product && locationId));

  function submit(event: FormEvent) {
    event.preventDefault();
    if (create.isPending) return;
    setProblem(null);
    if (!product) return setProblem("Escolha o produto.");
    if (!locationId) return setProblem("Escolha o depósito.");
    const qty = quantityProblem(qtyText);
    if ("error" in qty) return setProblem(qty.error);
    let valueCents: number | undefined;
    if (kind === "entry") {
      if (costText.trim() === "") return setProblem("Informe o custo total da mercadoria que entrou (em reais; pode ser R$ 0,00 em bonificação).");
      const cost = parseMoneyInput(costText, { allowEmpty: false });
      if ("error" in cost) return setProblem(cost.error);
      valueCents = cost.cents;
    }
    if (kind === "adjustment" && direction === "") return setProblem("Escolha se o ajuste é uma entrada ou uma saída.");
    if (lotId && newLotCode.trim()) return setProblem("Escolha um lote existente ou informe um lote novo, não os dois.");
    if (reason.trim() === "") return setProblem("Diga o motivo do movimento.");
    const body: Omit<MovementBody, "idempotencyKey"> = {
      kind, productId: product.id, locationId, qtyMilli: qty.qtyMilli, reason: reason.trim(),
      ...(lotId ? { lotId } : {}),
      ...(kind === "entry" && newLotCode.trim() ? { newLot: { code: newLotCode.trim(), ...(newLotExpires ? { expiresOn: newLotExpires } : {}) } } : {}),
      ...(valueCents !== undefined ? { valueCents } : {}),
      ...(kind === "adjustment" && direction !== "" ? { direction } : {}),
    };
    const idempotencyKey = attempt.keyFor(JSON.stringify(body));
    create.mutate({ idempotencyKey, ...body }, {
      onSuccess: (result) => { attempt.reset(); setDone(result); toast.success("Movimento lançado."); },
      onError: (error) => setProblem(inventoryErrorInfo(error).message),
    });
  }

  function again() {
    setDone(null);
    setQtyText("");
    setCostText("");
    setReason("");
    setNewLotCode("");
    setNewLotExpires("");
    setLotId("");
  }

  return (
    <SidePanel
      open={open}
      onOpenChange={onOpenChange}
      title="Lançar movimento"
      footer={done ? (
        <>
          <Button type="button" variant="outline" onClick={again}>Lançar outro</Button>
          <Button type="button" onClick={() => onOpenChange(false)}>Fechar</Button>
        </>
      ) : (
        <>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button type="submit" form={formId} disabled={create.isPending} aria-busy={create.isPending}>{create.isPending ? "Lançando…" : "Lançar"}</Button>
        </>
      )}
    >
      {done ? (
        <div className="space-y-3" role="status">
          <p className="font-medium">Movimento lançado.</p>
          {done.movements.map((movement) => (
            <div key={movement.id} className="space-y-1 rounded-md border border-border p-3 text-sm">
              <p>{`${movementKindLabel(movement.kind)}: ${formatQty(movement.qtyMilli, unitOf(movement.productId))}`}</p>
              {done.costVisible && movement.valueCents !== undefined ? (
                <p data-testid="valor-real" className="tabular-nums">{`Valor registrado pelo servidor: ${formatMoney(movement.valueCents)}`}</p>
              ) : <p className="text-muted-foreground">Custo: sem permissão para ver.</p>}
              {/* FIX-O13B (R2-M-02): em contagem cega o servidor não manda o saldo resultante a quem não aprova inventário. */}
              <p className="text-muted-foreground">{`Saldo da empresa depois: ${blindQty(movement.resultingCompanyQtyMilli, unitOf(movement.productId))}`}</p>
            </div>
          ))}
        </div>
      ) : (
        <form id={formId} onSubmit={submit} noValidate className="space-y-4">
          <Field label="Tipo">
            <NativeSelect
              value={kind}
              onChange={(event) => {
                const next = event.target.value as MovementBody["kind"];
                setKind(next);
                setProblem(null);
                // FIX-O7 G-13: o lote novo só existe na entrada; ao sair dela, o campo some e o que foi digitado vai junto.
                if (next !== "entry") { setNewLotCode(""); setNewLotExpires(""); }
              }}
            >
              <option value="entry">Entrada (com custo)</option>
              <option value="output">Saída</option>
              <option value="adjustment">Ajuste</option>
            </NativeSelect>
          </Field>
          <ProductPicker value={product} onChange={(next) => { setProduct(next); setLotId(""); }} />
          <Field label="Depósito">
            <NativeSelect value={locationId} onChange={(event) => { setLocationId(event.target.value); setLotId(""); }}>
              <option value="">Escolha o depósito</option>
              {locations.map((location) => <option key={location.id} value={location.id}>{location.label}</option>)}
            </NativeSelect>
          </Field>
          <Field label="Lote existente">
            <NativeSelect value={lotId} onChange={(event) => setLotId(event.target.value)}>
              <option value="">{kind === "output" ? "Sem lote (o servidor usa o que vence primeiro)" : "Sem lote"}</option>
              {(lots.data?.items ?? []).map((lot) => <option key={`${lot.id}:${lot.locationId}`} value={lot.id}>{lot.availableMilli === undefined ? `${lot.code} — ${BLIND_COUNT_LABEL}` : `${lot.code} — ${blindQty(lot.availableMilli, unitOf(lot.productId))} disponível`}</option>)}
            </NativeSelect>
          </Field>
          {kind === "entry" ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Código do lote novo"><Input value={newLotCode} maxLength={60} onChange={(event) => setNewLotCode(event.target.value)} /></Field>
              <Field label="Validade do lote novo"><Input type="date" value={newLotExpires} onChange={(event) => setNewLotExpires(event.target.value)} /></Field>
            </div>
          ) : null}
          {kind === "adjustment" ? (
            <Field label="Sentido do ajuste">
              <NativeSelect value={direction} onChange={(event) => setDirection(event.target.value as "" | "in" | "out")}>
                <option value="">Escolha o sentido</option>
                <option value="in">Entrada (sobra)</option>
                <option value="out">Saída (falta)</option>
              </NativeSelect>
            </Field>
          ) : null}
          <Field label="Quantidade">
            <Input inputMode="decimal" autoComplete="off" value={qtyText} placeholder="Ex.: 2,5" onChange={(event) => setQtyText(event.target.value)} />
          </Field>
          {kind === "entry" ? (
            <Field label="Custo total (R$)">
              <Input inputMode="decimal" autoComplete="off" value={costText} placeholder="Ex.: 120,00" onChange={(event) => setCostText(event.target.value)} />
            </Field>
          ) : (
            <p className="text-sm text-muted-foreground">O custo desta {kind === "output" ? "saída" : "movimentação"} é calculado pelo sistema (custo médio). O valor real aparece depois de lançar.</p>
          )}
          <Field label="Motivo">
            <Textarea rows={2} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
          </Field>
          <InlineError>{problem}</InlineError>
        </form>
      )}
    </SidePanel>
  );
}
