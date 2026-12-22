import { useId, useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import { parseQuantity } from "../../../backend/shared/src/quantity";

import { inventoryErrorInfo, type TransferBody, type TransferCompleted, type TransferRow } from "./api";
import { BLIND_COUNT_LABEL, blindQty, formatMoney, formatQty, qtyInputText } from "./format";
import { useCompleteTransfer, useCreateTransfer, useLocationLabel, useLocationOptions, useLots, useProductNames, useProductUnits, useTransferPreview } from "./hooks";
import { useAttemptKey } from "./idempotency";
import { InlineError, NativeSelect, ProductPicker, type ProductChoice } from "./parts";

export interface TransferInitial {
  fromLocationId?: string;
  productId?: string;
  productName?: string;
  lotId?: string;
}

export interface TransferDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Saldo de onde a pessoa veio (produto e depósito de origem já preenchidos). */
  initial?: TransferInitial | undefined;
  /** Rascunho já salvo: abre direto na prévia. */
  draft?: TransferRow | undefined;
}

interface Line {
  key: number;
  product: ProductChoice | null;
  lotId: string;
  qtyText: string;
}

type Step = "form" | "preview" | "done";

function LineFields({ line, index, count, fromLocationId, onChange, onRemove }: {
  line: Line; index: number; count: number; fromLocationId: string; onChange: (patch: Partial<Line>) => void; onRemove: () => void;
}) {
  const lots = useLots({ ...(line.product ? { productId: line.product.id } : {}), ...(fromLocationId ? { locationId: fromLocationId } : {}), pageSize: 200 }, Boolean(line.product && fromLocationId));
  return (
    <fieldset className="space-y-3 rounded-md border border-border p-3">
      <legend className="px-1 text-sm font-medium">{count > 1 ? `Item ${index + 1}` : "Item"}</legend>
      <ProductPicker value={line.product} onChange={(product) => onChange({ product, lotId: "" })} />
      <Field label="Lote">
        <NativeSelect value={line.lotId} onChange={(event) => onChange({ lotId: event.target.value })}>
          <option value="">Automático (o que vence primeiro)</option>
          {(lots.data?.items ?? []).map((lot) => <option key={`${lot.id}:${lot.locationId}`} value={lot.id}>{lot.availableMilli === undefined ? `${lot.code} — ${BLIND_COUNT_LABEL}` : `${lot.code} — ${blindQty(lot.availableMilli)} disponível`}</option>)}
        </NativeSelect>
      </Field>
      <Field label="Quantidade">
        <Input inputMode="decimal" autoComplete="off" value={line.qtyText} placeholder="Ex.: 5 ou 2,5" onChange={(event) => onChange({ qtyText: event.target.value })} />
      </Field>
      {count > 1 ? <Button type="button" variant="outline" size="sm" aria-label={`Remover item ${index + 1}`} onClick={onRemove}>Remover item</Button> : null}
    </fieldset>
  );
}

/**
 * F5-F2 — transferência entre depósitos em três passos: formulário → prévia → conclusão. A prévia mostra o que o servidor
 * conferiu (disponível na origem, sai de um depósito e entra no outro) e o valor ao custo médio como ESTIMADO; a conclusão
 * mostra o valor REAL que o servidor gravou. A confirmação manda o `previewHash`; se algo mudou (409), a prévia recarrega.
 */
export function TransferDialog({ open, onOpenChange, initial, draft }: TransferDialogProps) {
  const formId = useId();
  const locations = useLocationOptions();
  const locationLabel = useLocationLabel();
  const productName = useProductNames();
  const create = useCreateTransfer();
  const complete = useCompleteTransfer();
  const createKey = useAttemptKey("transferencia");
  const completeKey = useAttemptKey("transferencia-conclusao");

  const [step, setStep] = useState<Step>(draft ? "preview" : "form");
  const [transfer, setTransfer] = useState<TransferRow | null>(draft ?? null);
  const [fromLocationId, setFromLocationId] = useState(draft?.fromLocationId ?? initial?.fromLocationId ?? "");
  const [toLocationId, setToLocationId] = useState(draft?.toLocationId ?? "");
  const [reason, setReason] = useState(draft?.reason ?? "");
  const [lines, setLines] = useState<Line[]>([{
    key: 1,
    product: initial?.productId ? { id: initial.productId, name: initial.productName ?? "Produto" } : null,
    lotId: initial?.lotId ?? "",
    qtyText: "",
  }]);
  const [nextKey, setNextKey] = useState(2);
  const [problem, setProblem] = useState<string | null>(null);
  const [result, setResult] = useState<TransferCompleted | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const unitOf = useProductUnits();
  const [replacing, setReplacing] = useState(false);
  const preview = useTransferPreview(step === "preview" && transfer ? transfer.id : null);
  const originLots = useLots({ ...(transfer ? { locationId: transfer.fromLocationId } : {}), pageSize: 200 }, step === "preview" && Boolean(transfer));
  const lotCodes = useMemo(() => new Map((originLots.data?.items ?? []).map((lot) => [lot.id, lot.code])), [originLots.data]);

  function patchLine(key: number, patch: Partial<Line>) {
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  }

  function submitForm(event: FormEvent) {
    event.preventDefault();
    if (create.isPending) return;
    setProblem(null);
    if (!fromLocationId || !toLocationId) return setProblem("Escolha os depósitos de origem e de destino.");
    if (fromLocationId === toLocationId) return setProblem("Escolha depósitos diferentes: a origem e o destino não podem ser o mesmo.");
    const items: TransferBody["items"] = [];
    for (const [index, line] of lines.entries()) {
      const where = lines.length > 1 ? ` (item ${index + 1})` : "";
      if (!line.product) return setProblem(`Escolha o produto${where}.`);
      let qtyMilli: number;
      try {
        qtyMilli = parseQuantity(line.qtyText);
      } catch (error) {
        return setProblem(`${error instanceof Error ? error.message : "Quantidade fora do formato."}${where}`);
      }
      if (qtyMilli <= 0) return setProblem(`Informe uma quantidade maior que zero${where}.`);
      items.push({ productId: line.product.id, lotId: line.lotId || null, qtyMilli });
    }
    const body = { fromLocationId, toLocationId, items, ...(reason.trim() ? { reason: reason.trim() } : {}) };
    create.mutate({ idempotencyKey: createKey.keyFor(JSON.stringify(body)), ...body }, {
      onSuccess: (created) => { createKey.reset(); setTransfer(created.transfer); setStep("preview"); },
      onError: (error) => setProblem(inventoryErrorInfo(error).message),
    });
  }

  /** FIX-O7 G-11: troca a origem e solta o lote escolhido de cada item (ele era do depósito antigo). */
  function changeOrigin(locationId: string) {
    setFromLocationId(locationId);
    setLines((current) => current.map((line) => ({ ...line, lotId: "" })));
  }

  /**
   * FIX-O7 G-11: da prévia de volta ao formulário, com o que está no rascunho. Não há edição de rascunho no servidor: salvar de
   * novo cria outro rascunho, e o anterior fica na aba Transferências (a tela avisa).
   */
  function backToForm() {
    if (!transfer) return;
    setFromLocationId(transfer.fromLocationId);
    setToLocationId(transfer.toLocationId);
    setReason(transfer.reason ?? "");
    setLines(transfer.items.map((item, index) => ({
      key: index + 1, product: { id: item.productId, name: productName(item.productId) }, lotId: item.lotId ?? "", qtyText: qtyInputText(item.qtyMilli),
    })));
    setNextKey(transfer.items.length + 1);
    setProblem(null);
    setReplacing(true);
    setTransfer(null);
    setStep("form");
  }

  function confirm() {
    const data = preview.data;
    if (!transfer || !data || complete.isPending) return;
    setProblem(null);
    complete.mutate({ id: transfer.id, previewHash: data.previewHash, idempotencyKey: completeKey.keyFor(`${transfer.id}:${data.previewHash}`) }, {
      onSuccess: (done) => { completeKey.reset(); setResult(done); setStep("done"); toast.success("Transferência concluída."); },
      onError: (error) => {
        const info = inventoryErrorInfo(error);
        setProblem(info.message);
        if (info.stale) {
          // A prévia perdeu a validade: recarrega e só libera o botão quando a prévia nova já está na tela.
          setRefreshing(true);
          void preview.refetch().then(() => setRefreshing(false));
        }
      },
    });
  }

  const data = preview.data;
  // FIX-O7 G-11: prévia com erro (por exemplo, a recarga depois do 409 falhou) ou ainda recarregando nunca libera a confirmação
  // com o hash antigo.
  // FIX-O13B (R2-M-02): em contagem cega o servidor não diz se basta (`sufficient` ausente) — não bloqueia; a conclusão decide.
  const blocked = !data || preview.isError || preview.isFetching || data.lines.some((line) => line.sufficient === false);
  const from = transfer ? locationLabel(transfer.fromLocationId) : "";
  const to = transfer ? locationLabel(transfer.toLocationId) : "";

  let footer;
  if (step === "form") {
    footer = (
      <>
        <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
        <Button type="submit" form={formId} disabled={create.isPending} aria-busy={create.isPending}>{create.isPending ? "Salvando…" : "Ver prévia"}</Button>
      </>
    );
  } else if (step === "preview") {
    footer = (
      <>
        <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Fechar</Button>
        <Button type="button" variant="outline" disabled={!transfer || complete.isPending} onClick={backToForm}>Voltar e corrigir</Button>
        <Button type="button" disabled={blocked || complete.isPending || refreshing} aria-busy={complete.isPending || refreshing} onClick={confirm}>{complete.isPending ? "Transferindo…" : refreshing ? "Atualizando a prévia…" : "Confirmar transferência"}</Button>
      </>
    );
  } else {
    footer = <Button type="button" onClick={() => onOpenChange(false)}>Fechar</Button>;
  }

  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title="Nova transferência" footer={footer}>
      {step === "form" ? (
        <form id={formId} onSubmit={submitForm} noValidate className="space-y-4">
          <Field label="Depósito de origem">
            <NativeSelect value={fromLocationId} onChange={(event) => changeOrigin(event.target.value)}>
              <option value="">Escolha a origem</option>
              {locations.map((location) => <option key={location.id} value={location.id}>{location.label}</option>)}
            </NativeSelect>
          </Field>
          <Field label="Depósito de destino">
            <NativeSelect value={toLocationId} onChange={(event) => setToLocationId(event.target.value)}>
              <option value="">Escolha o destino</option>
              {locations.map((location) => <option key={location.id} value={location.id}>{location.label}</option>)}
            </NativeSelect>
          </Field>
          {lines.map((line, index) => (
            <LineFields
              key={line.key} line={line} index={index} count={lines.length} fromLocationId={fromLocationId}
              onChange={(patch) => patchLine(line.key, patch)}
              onRemove={() => setLines((current) => current.filter((item) => item.key !== line.key))}
            />
          ))}
          <Button type="button" variant="outline" size="sm" onClick={() => { setLines((current) => [...current, { key: nextKey, product: null, lotId: "", qtyText: "" }]); setNextKey((value) => value + 1); }}>
            Adicionar item
          </Button>
          <Field label="Motivo (opcional)">
            <Input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
          </Field>
          {replacing ? <p className="text-sm text-muted-foreground">Ao ver a prévia de novo, um rascunho novo é salvo. O rascunho anterior continua na aba Transferências: cancele-o lá se não for usar.</p> : null}
          <InlineError>{problem}</InlineError>
        </form>
      ) : null}

      {step === "preview" ? (
        <div className="space-y-4">
          {preview.isPending ? <p role="status" className="text-sm text-muted-foreground">Carregando a prévia…</p> : null}
          {preview.isError ? <InlineError>{inventoryErrorInfo(preview.error).message}</InlineError> : null}
          {data ? (
            <>
              <ul aria-label="Itens da transferência" className="space-y-3">
                {data.lines.map((line) => (
                  <li key={line.itemId} className="space-y-1 rounded-md border border-border p-3 text-sm">
                    <p className="font-medium">{productName(line.productId)}</p>
                    {line.lotId ? <p className="text-muted-foreground">{`Lote ${lotCodes.get(line.lotId) ?? "escolhido"}`}</p> : null}
                    <p>{`Sai de ${from}: ${formatQty(line.qtyMilli, unitOf(line.productId))}`}</p>
                    <p>{`Entra em ${to}: ${formatQty(line.qtyMilli, unitOf(line.productId))}`}</p>
                    <p>{`Disponível na origem: ${blindQty(line.availableQtyMilli, unitOf(line.productId))}`}</p>
                    {line.sufficient === false ? <p role="alert" className="font-medium text-danger">Sem saldo suficiente na origem. Reduza a quantidade, ou lance uma entrada antes.</p> : null}
                  </li>
                ))}
              </ul>
              {!data.costVisible ? <p className="text-sm text-muted-foreground">Custo: sem permissão para ver.</p> : null}
              {data.costVisible && typeof data.estimatedValueCents === "number" ? (
                <p data-testid="valor-estimado" className="text-sm tabular-nums">
                  {`Valor estimado: ${formatMoney(data.estimatedValueCents)} `}
                  <span className="text-muted-foreground">(estimado ao custo médio; o valor real aparece depois de confirmar)</span>
                </p>
              ) : null}
              {/* FIX-O7 G-11: pode ver custo, mas o servidor não mandou o valor: não é falta de permissão. */}
              {data.costVisible && typeof data.estimatedValueCents !== "number" ? (
                <p className="text-sm text-muted-foreground">Custo indisponível nesta prévia: o valor real aparece depois de confirmar.</p>
              ) : null}
              <p className="text-sm text-muted-foreground">Se você fechar agora, o rascunho fica salvo na aba Transferências.</p>
            </>
          ) : null}
          <InlineError>{problem}</InlineError>
        </div>
      ) : null}

      {step === "done" && result ? (
        <div className="space-y-3" role="status">
          <p className="font-medium">Transferência concluída</p>
          <p className="text-sm">{`${locationLabel(result.transfer.fromLocationId)} → ${locationLabel(result.transfer.toLocationId)}`}</p>
          {result.costVisible && typeof result.transfer.completedValueCents === "number" ? (
            <p data-testid="valor-real" className="text-sm tabular-nums">{`Valor real transferido: ${formatMoney(result.transfer.completedValueCents)}`}</p>
          ) : (
            <p className="text-sm text-muted-foreground">{result.costVisible ? "Custo indisponível agora: o valor real aparece na aba Transferências." : "Custo: sem permissão para ver."}</p>
          )}
        </div>
      ) : null}
    </SidePanel>
  );
}
