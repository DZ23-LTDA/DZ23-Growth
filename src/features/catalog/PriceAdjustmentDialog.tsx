import { useMemo, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { createIdempotencyKeeper } from "@/lib/idempotency";
import { formatBRL, fromCents, parseBrazilianNumber, toCents } from "@/lib/money";

import {
  applyPriceAdjustment,
  catalogErrorInfo,
  previewPriceAdjustment,
  type CatalogCategory,
  type PriceAdjustmentMode,
  type PriceAdjustmentPreview,
  type PriceAdjustmentRequest,
  type PriceAdjustmentRounding,
} from "./api";
import { describedBy } from "./catalog-form";
import { FieldError, NativeSelect } from "./fields";
import { useInvalidateCatalogQueries } from "./hooks";

export interface PriceAdjustmentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  categories: readonly CatalogCategory[];
}

const MODE_LABELS: Record<PriceAdjustmentMode, { option: string; field: string; placeholder: string; help: string }> = {
  percentual: { option: "Aumentar ou reduzir em %", field: "Percentual", placeholder: "Ex.: 10 ou -5", help: "Use número negativo para reduzir." },
  somar: { option: "Somar ou subtrair um valor", field: "Valor a somar", placeholder: "Ex.: 2,00 ou -1,50", help: "Use valor negativo para subtrair." },
  definir: { option: "Definir um preço único", field: "Novo preço", placeholder: "Ex.: 19,90", help: "Todos os itens escolhidos ficam com este preço." },
};

const ROUNDINGS: ReadonlyArray<{ value: PriceAdjustmentRounding; label: string }> = [
  { value: "nenhum", label: "Não arredondar" },
  { value: "final_90", label: "Terminar em ,90" },
  { value: "final_99", label: "Terminar em ,99" },
  { value: "inteiro", label: "Real inteiro mais próximo" },
];

const PREVIEW_ROWS_SHOWN = 100;
const STALE_CODES = new Set(["PRICE_ADJUSTMENT_STALE", "PRICE_ADJUSTMENT_EXPIRED", "PRICE_ADJUSTMENT_TOKEN_INVALID"]);

/** Valor digitado → inteiro da API (pontos-base ou centavos) ou mensagem do problema. */
function parseValue(mode: PriceAdjustmentMode, text: string): { value: number } | { error: string } {
  const number = parseBrazilianNumber(text);
  if (!Number.isFinite(number)) return { error: "Digite um número (ex.: 10 ou 2,50)." };
  if (mode === "percentual") {
    const bp = Math.round(number * 100);
    if (bp === 0) return { error: "Digite um percentual diferente de zero." };
    if (bp < -9999 || bp > 100_000) return { error: "Use de -99,99 % a 1.000 %." };
    return { value: bp };
  }
  const cents = number < 0 ? -toCents(-number) : toCents(number);
  if (mode === "definir" && cents <= 0) return { error: "O novo preço precisa ser maior que zero." };
  if (cents === 0) return { error: "Digite um valor diferente de zero." };
  return { value: cents };
}

/**
 * F2-G2 — reajuste de preço em lote (F2-B4 + FIX2): a pessoa escolhe os itens e a regra, vê a prévia
 * com o preço de antes e de depois e só então aplica. Mudar a regra apaga a prévia. Se os preços
 * mudaram entre a prévia e a aplicação, o servidor recusa (409) e a tela pede nova prévia.
 */
export function PriceAdjustmentDialog({ open, onOpenChange, categories }: PriceAdjustmentDialogProps) {
  const [scope, setScope] = useState("todos");
  const [mode, setMode] = useState<PriceAdjustmentMode>("percentual");
  const [valueText, setValueText] = useState("");
  const [rounding, setRounding] = useState<PriceAdjustmentRounding>("nenhum");
  const [valueError, setValueError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ fingerprint: string; data: PriceAdjustmentPreview } | null>(null);
  const keeper = useRef(createIdempotencyKeeper("reajuste"));
  const invalidate = useInvalidateCatalogQueries();

  const filter = useMemo<PriceAdjustmentRequest["filter"]>(() => {
    if (scope.startsWith("categoria:")) return { categoryId: scope.slice("categoria:".length) };
    if (scope === "produto" || scope === "servico" || scope === "kit") return { type: scope };
    return {};
  }, [scope]);
  const fingerprint = JSON.stringify({ filter, mode, valueText: valueText.trim(), rounding });
  const currentPreview = preview && preview.fingerprint === fingerprint ? preview.data : null;

  const previewMutation = useMutation({ mutationFn: (request: PriceAdjustmentRequest) => previewPriceAdjustment(request) });
  const applyMutation = useMutation({
    mutationFn: (token: string) => applyPriceAdjustment(token, keeper.current.keyFor(token)),
  });

  const reset = () => {
    setPreview(null);
    setProblem(null);
    setValueError(null);
    keeper.current.reset();
  };

  const close = (next: boolean) => {
    if (!next) reset();
    onOpenChange(next);
  };

  const runPreview = async () => {
    setProblem(null);
    const parsed = parseValue(mode, valueText);
    if ("error" in parsed) {
      setValueError(parsed.error);
      return;
    }
    setValueError(null);
    try {
      const data = await previewMutation.mutateAsync({ filter, mode, value: parsed.value, rounding });
      setPreview({ fingerprint, data });
    } catch (error) {
      setPreview(null);
      setProblem(catalogErrorInfo(error).message);
    }
  };

  const runApply = async () => {
    if (!currentPreview) return;
    setProblem(null);
    try {
      const result = await applyMutation.mutateAsync(currentPreview.previewToken);
      keeper.current.reset();
      await invalidate();
      toast.success(result.updated === 1 ? "1 preço atualizado." : `${result.updated} preços atualizados.`, {
        description: "Kits com preço pela soma dos itens foram recalculados junto.",
      });
      close(false);
    } catch (error) {
      const info = catalogErrorInfo(error);
      if (info.serverCode && STALE_CODES.has(info.serverCode)) {
        setPreview(null);
        keeper.current.reset();
      }
      setProblem(info.message);
    }
  };

  const labels = MODE_LABELS[mode];
  const valueErrorId = "reajuste-valor-erro";
  const valueHelpId = "reajuste-valor-ajuda";
  const changing = currentPreview ? currentPreview.rows.filter((row) => row.afterCents !== row.beforeCents).length : 0;
  const busy = previewMutation.isPending || applyMutation.isPending;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Reajustar preços</DialogTitle>
          <DialogDescription>
            Escolha os itens e a regra, confira a prévia e só então aplique. Nada muda antes de você aplicar.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Quais itens">
            <NativeSelect value={scope} onChange={(event) => setScope(event.target.value)}>
              <option value="todos">Todos os itens</option>
              <option value="produto">Só produtos</option>
              <option value="servico">Só serviços</option>
              <option value="kit">Só kits com preço fixo</option>
              {categories.map((category) => (
                <option key={category.id} value={`categoria:${category.id}`}>Categoria: {category.name}</option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="Como reajustar">
            <NativeSelect
              value={mode}
              onChange={(event) => {
                setMode(event.target.value as PriceAdjustmentMode);
                setValueError(null);
              }}
            >
              {(Object.keys(MODE_LABELS) as PriceAdjustmentMode[]).map((value) => (
                <option key={value} value={value}>{MODE_LABELS[value].option}</option>
              ))}
            </NativeSelect>
          </Field>
          <div className="space-y-1">
            <Field label={labels.field}>
              <Input
                value={valueText}
                inputMode="decimal"
                placeholder={labels.placeholder}
                aria-invalid={valueError ? true : undefined}
                aria-describedby={describedBy(valueError ? valueErrorId : valueHelpId)}
                onChange={(event) => setValueText(event.target.value)}
              />
            </Field>
            {valueError ? <FieldError id={valueErrorId} message={valueError} /> : <p id={valueHelpId} className="text-xs text-muted-foreground">{labels.help}</p>}
          </div>
          <Field label="Arredondamento">
            <NativeSelect value={rounding} onChange={(event) => setRounding(event.target.value as PriceAdjustmentRounding)}>
              {ROUNDINGS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </NativeSelect>
          </Field>
        </div>
        <p className="text-xs text-muted-foreground">
          Kits com preço pela soma dos itens não entram na lista: eles acompanham o novo preço dos itens que usam.
        </p>

        <div>
          <Button type="button" variant="outline" disabled={busy} onClick={() => void runPreview()}>
            {previewMutation.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Ver prévia
          </Button>
        </div>

        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">{problem}</p> : null}

        {currentPreview ? (
          <section className="space-y-2" aria-live="polite">
            <p className="text-sm font-medium">
              {currentPreview.count === 0
                ? "Nenhum item encontrado com este filtro."
                : `${changing === 1 ? "1 item vai" : `${changing} itens vão`} mudar de preço${currentPreview.count !== changing ? ` (de ${currentPreview.count} encontrados)` : ""}.`}
            </p>
            {currentPreview.rows.length > 0 ? (
              <div className="max-h-72 overflow-y-auto rounded-md border border-border">
                <table aria-label="Prévia do reajuste" className="w-full text-sm">
                  <thead className="sticky top-0 bg-muted text-left text-xs text-muted-foreground">
                    <tr>
                      <th scope="col" className="px-3 py-2 font-medium">Item</th>
                      <th scope="col" className="px-3 py-2 text-right font-medium">Antes</th>
                      <th scope="col" className="px-3 py-2 text-right font-medium">Depois</th>
                    </tr>
                  </thead>
                  <tbody>
                    {currentPreview.rows.slice(0, PREVIEW_ROWS_SHOWN).map((row) => (
                      <tr key={row.id} className="border-t border-border">
                        <td className="px-3 py-2">{row.name}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-muted-foreground">{formatBRL(fromCents(row.beforeCents))}</td>
                        <td className="px-3 py-2 text-right font-medium tabular-nums">{formatBRL(fromCents(row.afterCents))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            {currentPreview.rows.length > PREVIEW_ROWS_SHOWN ? (
              <p className="text-xs text-muted-foreground">
                Mostrando {PREVIEW_ROWS_SHOWN} de {currentPreview.rows.length}. O reajuste vale para todos.
              </p>
            ) : null}
          </section>
        ) : null}

        <DialogFooter>
          <Button type="button" variant="ghost" disabled={applyMutation.isPending} onClick={() => close(false)}>Cancelar</Button>
          <Button type="button" disabled={!currentPreview || changing === 0 || busy} onClick={() => void runApply()}>
            {applyMutation.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            {currentPreview && changing > 0 ? `Aplicar reajuste em ${changing === 1 ? "1 item" : `${changing} itens`}` : "Aplicar reajuste"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
