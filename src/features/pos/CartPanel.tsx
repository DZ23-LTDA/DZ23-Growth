import { Minus, Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import type { SalePreview } from "./api";
import { formatCents, formatQty } from "./format";

/** Linha do carrinho como a pessoa montou (preço do catálogo, quantidade em milésimos). O total da linha é do servidor. */
export interface CartLine {
  key: string;
  productId: string;
  name: string;
  qtyMilli: number;
  unitPriceCents: number;
  /** Etiqueta de balança lida (o valor impresso; o cobrado é o da prévia). */
  labelCents: number | null;
  /** Item pesado/etiquetado: a quantidade não muda com + e −. */
  fixedQty: boolean;
}

export interface CartPanelProps {
  lines: CartLine[];
  /** Prévia do servidor para ESTE carrinho (`null` se ainda não chegou ou sem internet). */
  preview: SalePreview | null;
  previewLoading: boolean;
  previewError: string | null;
  /** Total estimado sem internet (só quando não há prévia). */
  estimateCents: number | null;
  discountText: string;
  /** Motivo de o desconto estar bloqueado (sem internet); `null` = liberado. */
  discountBlockedReason: string | null;
  /** Desconto digitado que não é valor (G-09): a dica de como escrever; `null` = válido ou vazio. */
  discountError?: string | null;
  onDiscountChange: (text: string) => void;
  onIncrease: (key: string) => void;
  onDecrease: (key: string) => void;
  onRemove: (key: string) => void;
  onPay: () => void;
  payDisabledReason: string | null;
}

/**
 * F5-D7 — carrinho do caixa. Mostra o total de cada linha e o total da venda que o SERVIDOR devolveu na prévia; o navegador
 * não soma nada. Sem internet (sem prévia), o total aparece como "estimado" e o servidor confere ao enviar.
 */
export function CartPanel(props: CartPanelProps) {
  const { lines, preview, previewLoading, previewError, estimateCents, discountText, discountBlockedReason } = props;
  const discountError = props.discountError ?? null;
  const discountDescribedBy = [discountBlockedReason ? "pos-desconto-motivo" : null, discountError ? "pos-desconto-erro" : null].filter(Boolean).join(" ") || undefined;
  const lineTotal = (index: number) => {
    const line = preview?.lines[index];
    if (line) return formatCents(line.totalCents);
    return previewLoading ? "Calculando…" : "—";
  };

  return (
    <div className="space-y-3">
      {lines.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">Carrinho vazio. Leia o código de barras ou busque o produto (F2).</p>
      ) : (
        <ul aria-label="Itens do carrinho" className="divide-y rounded-md border">
          {lines.map((line, index) => {
            const unavailable = preview?.lines[index]?.available === false;
            return (
              <li key={line.key} className="flex flex-wrap items-center gap-2 p-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{line.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {`${formatQty(line.qtyMilli)} × ${formatCents(line.unitPriceCents)}`}
                    {line.labelCents !== null ? ` · etiqueta ${formatCents(line.labelCents)}` : ""}
                  </p>
                  {unavailable ? <p className="text-xs text-destructive">Sem saldo suficiente no estoque.</p> : null}
                </div>
                {!line.fixedQty ? (
                  <div className="flex items-center gap-1">
                    <Button type="button" size="icon" variant="outline" className="h-9 w-9" aria-label={`Tirar uma unidade de ${line.name}`} onClick={() => props.onDecrease(line.key)}>
                      <Minus className="h-4 w-4" aria-hidden="true" />
                    </Button>
                    <Button type="button" size="icon" variant="outline" className="h-9 w-9" aria-label={`Pôr mais uma unidade de ${line.name}`} onClick={() => props.onIncrease(line.key)}>
                      <Plus className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </div>
                ) : null}
                <span className="w-24 text-right text-sm font-semibold">{lineTotal(index)}</span>
                <Button type="button" size="icon" variant="ghost" className="h-9 w-9" aria-label={`Remover ${line.name}`} onClick={() => props.onRemove(line.key)}>
                  <Trash2 className="h-4 w-4 text-destructive" aria-hidden="true" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      <div className="space-y-1">
        <label htmlFor="pos-desconto" className="text-sm font-medium">Desconto da venda</label>
        <Input id="pos-desconto" aria-label="Desconto da venda" inputMode="decimal" placeholder="0,00" value={discountText}
          disabled={discountBlockedReason !== null} aria-describedby={discountDescribedBy} aria-invalid={discountError ? true : undefined}
          onChange={(event) => props.onDiscountChange(event.target.value)} />
        {discountBlockedReason ? <p id="pos-desconto-motivo" className="text-xs text-muted-foreground">{discountBlockedReason}</p> : null}
        {discountError ? <p id="pos-desconto-erro" className="text-xs text-destructive">{discountError}</p> : null}
      </div>

      <section aria-label="Totais da venda" className="space-y-1 rounded-md bg-muted p-3 text-sm">
        {preview ? (
          <>
            <div className="flex justify-between gap-2"><span>Subtotal</span><span>{formatCents(preview.subtotalCents)}</span></div>
            {preview.discountCents > 0 ? <div className="flex justify-between gap-2"><span>Desconto</span><span>{formatCents(preview.discountCents)}</span></div> : null}
            <div className="flex justify-between gap-2 text-base font-semibold">
              <span>Total</span><span data-testid="total-venda">{formatCents(preview.totalCents)}</span>
            </div>
          </>
        ) : estimateCents !== null && lines.length > 0 ? (
          <div className="space-y-1">
            <div className="flex justify-between gap-2 text-base font-semibold">
              <span>Total estimado sem internet</span><span data-testid="total-venda">{formatCents(estimateCents)}</span>
            </div>
            <p className="text-xs text-muted-foreground">O servidor confere o valor quando a venda for enviada.</p>
          </div>
        ) : (
          <div className="flex justify-between gap-2 text-base font-semibold">
            <span>Total</span><span>{lines.length === 0 ? formatCents(0) : previewLoading ? "Calculando…" : "—"}</span>
          </div>
        )}
        {previewError ? <p role="alert" className="text-xs text-destructive">{previewError}</p> : null}
      </section>

      <Button type="button" className="h-12 w-full text-base" onClick={props.onPay} disabled={props.payDisabledReason !== null}
        title={props.payDisabledReason ?? undefined}>
        Pagamento (F4)
      </Button>
      {props.payDisabledReason && lines.length > 0 ? <p className="text-xs text-muted-foreground">{props.payDisabledReason}</p> : null}
    </div>
  );
}
