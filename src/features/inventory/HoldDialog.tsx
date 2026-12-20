import { useId, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

import { parseQuantity } from "../../../backend/shared/src/quantity";

import { inventoryErrorInfo } from "./api";
import { BLIND_COUNT_LABEL, blindQty, formatQty } from "./format";
import { useCreateBlock, useCreateReservation, useLocationOptions, useLots } from "./hooks";
import { useAttemptKey } from "./idempotency";
import { InlineError, NativeSelect, ProductPicker, type ProductChoice } from "./parts";

export interface HoldInitial {
  productId?: string;
  productName?: string;
  locationId?: string;
  lotId?: string;
}

export interface HoldDialogProps {
  mode: "reservation" | "block";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial?: HoldInitial | undefined;
}

const TEXTS = {
  reservation: { title: "Nova reserva", submit: "Reservar", pending: "Reservando…", done: "Reserva criada.", hint: "A reserva separa a quantidade para quem pediu: ela sai do disponível, mas continua em mãos até a venda." },
  block: { title: "Novo bloqueio", submit: "Bloquear", pending: "Bloqueando…", done: "Quantidade bloqueada.", hint: "Bloqueado não sai por venda nem entra no disponível. Quem aprova libera depois, com o motivo." },
} as const;

/** Data e hora locais ("2026-12-20T18:00") → ISO com fuso, o que o servidor exige em `expiresAt`. */
function toIsoWithZone(local: string): string | null {
  const time = new Date(local).getTime();
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/**
 * F5-F2 — reserva manual e bloqueio de estoque: produto, depósito, lote, quantidade e motivo. O servidor confere o disponível
 * (e diz quanto há, se faltar); a tela só envia, com chave de idempotência.
 */
export function HoldDialog({ mode, open, onOpenChange, initial }: HoldDialogProps) {
  const text = TEXTS[mode];
  const formId = useId();
  const reserve = useCreateReservation();
  const block = useCreateBlock();
  const attempt = useAttemptKey(mode === "reservation" ? "reserva-manual" : "bloqueio");
  const [product, setProduct] = useState<ProductChoice | null>(initial?.productId ? { id: initial.productId, name: initial.productName ?? "Produto" } : null);
  const [locationId, setLocationId] = useState(initial?.locationId ?? "");
  const [lotId, setLotId] = useState(initial?.lotId ?? "");
  const [qtyText, setQtyText] = useState("");
  const [expires, setExpires] = useState("");
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const locations = useLocationOptions(locationId);
  const lots = useLots({ ...(product ? { productId: product.id } : {}), ...(locationId ? { locationId } : {}), pageSize: 200 }, Boolean(product && locationId));
  const pending = reserve.isPending || block.isPending;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setProblem(null);
    if (!product) return setProblem("Escolha o produto.");
    if (!locationId) return setProblem("Escolha o depósito.");
    let qtyMilli: number;
    try {
      qtyMilli = parseQuantity(qtyText);
    } catch (error) {
      return setProblem(error instanceof Error ? error.message : "Quantidade fora do formato: use vírgula para decimais.");
    }
    if (qtyMilli <= 0) return setProblem("Informe uma quantidade maior que zero.");
    if (reason.trim() === "") return setProblem("Diga o motivo.");
    let expiresAt: string | undefined;
    if (mode === "reservation" && expires) {
      const iso = toIsoWithZone(expires);
      if (!iso) return setProblem("A data de validade da reserva está fora do formato.");
      expiresAt = iso;
    }
    const body = { productId: product.id, locationId, qtyMilli, reason: reason.trim(), ...(lotId ? { lotId } : {}) };
    const idempotencyKey = attempt.keyFor(JSON.stringify({ ...body, expiresAt }));
    const callbacks = {
      onSuccess: () => { attempt.reset(); toast.success(text.done); onOpenChange(false); },
      onError: (error: unknown) => setProblem(inventoryErrorInfo(error).message),
    };
    if (mode === "reservation") reserve.mutate({ idempotencyKey, ...body, ...(expiresAt ? { expiresAt } : {}) }, callbacks);
    else block.mutate({ idempotencyKey, ...body }, callbacks);
  }

  return (
    <SidePanel
      open={open}
      onOpenChange={onOpenChange}
      title={text.title}
      footer={(
        <>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button type="submit" form={formId} disabled={pending} aria-busy={pending}>{pending ? text.pending : text.submit}</Button>
        </>
      )}
    >
      <form id={formId} onSubmit={submit} noValidate className="space-y-4">
        <p className="text-sm text-muted-foreground">{text.hint}</p>
        <ProductPicker value={product} onChange={(next) => { setProduct(next); setLotId(""); }} />
        <Field label="Depósito">
          <NativeSelect value={locationId} onChange={(event) => { setLocationId(event.target.value); setLotId(""); }}>
            <option value="">Escolha o depósito</option>
            {locations.map((location) => <option key={location.id} value={location.id}>{location.label}</option>)}
          </NativeSelect>
        </Field>
        <Field label="Lote">
          <NativeSelect value={lotId} onChange={(event) => setLotId(event.target.value)}>
            <option value="">Sem lote</option>
            {(lots.data?.items ?? []).map((lot) => <option key={`${lot.id}:${lot.locationId}`} value={lot.id}>{lot.availableMilli === undefined ? `${lot.code} — ${BLIND_COUNT_LABEL}` : `${lot.code} — ${blindQty(lot.availableMilli)} disponível`}</option>)}
          </NativeSelect>
        </Field>
        <Field label="Quantidade">
          <Input inputMode="decimal" autoComplete="off" value={qtyText} placeholder="Ex.: 2,5" onChange={(event) => setQtyText(event.target.value)} />
        </Field>
        {mode === "reservation" ? (
          <Field label="Vale até (opcional)">
            <Input type="datetime-local" value={expires} onChange={(event) => setExpires(event.target.value)} />
          </Field>
        ) : null}
        <Field label="Motivo">
          <Textarea rows={2} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
        </Field>
        <InlineError>{problem}</InlineError>
      </form>
    </SidePanel>
  );
}
