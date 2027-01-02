import { useState } from "react";

import { Field } from "@/components/ds/Field";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { RestrictedField } from "@/features/access/Restricted";
import { NativeSelect } from "@/features/catalog/fields";

import type { XmlChoice, XmlPreviewLine } from "./api";
import { describeConversion, formatCentsOrDash, formatAverageCost, formatFactor, formatQty, parseFactor4 } from "./format";
import { MATCH_REASON_LABEL } from "./labels";
import { EstimatedTag } from "./parts";

/** O que a pessoa já decidiu num item, mesmo antes de escolher o produto (o fator digitado antes não se perde: G-02). */
export type XmlChoiceDraft = Omit<XmlChoice, "productId"> & { productId?: string };

export interface ItemMatchRowProps {
  line: XmlPreviewLine;
  products: Array<{ id: string; name: string; unit: string }>;
  /** FIX-J2: falso para quem não vê produtos (a sugestão do servidor continua valendo; só não dá para trocar). */
  canPickProduct?: boolean;
  /** O que a pessoa já mudou neste item (vale a sugestão quando vazio). */
  choice: XmlChoiceDraft | undefined;
  costVisible: boolean;
  onChange: (patch: Partial<XmlChoice>) => void;
}

/**
 * F5-F1 — um item da nota: o motivo da sugestão de produto ("vínculo salvo", "GTIN", "código do fornecedor", "pedido"), o
 * produto, o fator de conversão (CX = 12 UN) e se o vínculo fica salvo para as próximas notas. Quantidade do estoque e custo
 * são os do servidor (o custo médio é estimado).
 */
export function ItemMatchRow({ line, products, canPickProduct = true, choice, costVisible, onChange }: ItemMatchRowProps) {
  const chosenProductId = choice?.productId ?? line.chosen.productId ?? "";
  const factor4 = choice?.conversionFactor4 ?? line.chosen.conversionFactor4;
  const [factorText, setFactorText] = useState(formatFactor(factor4));
  const [factorProblem, setFactorProblem] = useState<string | null>(null);
  const stockUnit = products.find((product) => product.id === chosenProductId)?.unit;

  // G-02: o campo acompanha o fator que vale para o item (o da pessoa ou o da prévia nova do servidor). Ajuste durante a
  // renderização (padrão do React para estado derivado de prop), sem efeito.
  const [seenFactor4, setSeenFactor4] = useState(factor4);
  if (seenFactor4 !== factor4) {
    setSeenFactor4(factor4);
    setFactorText(formatFactor(factor4));
    setFactorProblem(null);
  }

  const commitFactor = () => {
    const parsed = parseFactor4(factorText.trim() || "1");
    if (parsed === null) {
      setFactorProblem("Fator: número maior que zero, com vírgula (ex.: 12 para CX com 12).");
      return;
    }
    setFactorProblem(null);
    // Guardado mesmo sem produto escolhido: vai junto quando o produto for escolhido (G-02).
    if (parsed !== factor4) onChange({ conversionFactor4: parsed });
  };

  // Só faz sentido quando a empresa tem crédito neste item (ou a pessoa já marcou).
  const ownUse = choice?.ownUse === true;
  const asksOwnUse = ownUse || (line.recoverableCredits?.totalCents ?? 0) > 0;

  return (
    <li className="space-y-3 rounded-md border border-border p-3">
      <div>
        <p className="font-medium">{line.name}</p>
        <p className="text-xs text-muted-foreground">{`Código do fornecedor ${line.supplierCode}${line.gtin ? ` · GTIN ${line.gtin}` : ""} · Na nota: ${formatQty(line.qtyMilli)} ${line.commercialUnit}`}</p>
        <p className="text-xs">
          <span className="font-medium">Sugestão: </span>{MATCH_REASON_LABEL[line.suggestion.reason]}
        </p>
      </div>
      {canPickProduct ? <Field label={`Produto do item ${line.xmlItem}`}>
        <NativeSelect value={chosenProductId} onChange={(event) => { if (event.target.value) onChange({ productId: event.target.value }); }}>
          <option value="">Escolha o produto</option>
          {products.map((product) => <option key={product.id} value={product.id}>{product.name}</option>)}
        </NativeSelect>
      </Field> : <RestrictedField label={`Produto do item ${line.xmlItem}`} what={chosenProductId ? "você não vê os produtos; vale o produto sugerido para este item" : "você não vê os produtos, e este item precisa de um"} />}
      <Field label={`Fator de conversão do item ${line.xmlItem}`}>
        <Input inputMode="decimal" value={factorText} aria-invalid={factorProblem ? true : undefined} onChange={(event) => setFactorText(event.target.value)} onBlur={commitFactor} />
      </Field>
      {factorProblem ? <p role="alert" className="text-xs font-medium text-danger">{factorProblem}</p> : null}
      <p className="text-sm">
        {stockUnit ? <span className="font-medium">{describeConversion(line.purchaseUnit, factor4, stockUnit)}</span> : <span>{`${line.purchaseUnit} com ${formatFactor(factor4)}`}</span>}
        {` — entram ${formatQty(line.qtyStockMilli)} ${stockUnit ?? "no estoque"}`}
      </p>
      {costVisible ? (
        <p className="text-xs text-muted-foreground">
          {`Custo da linha ${formatCentsOrDash(line.costCents)} · custo médio depois ${formatAverageCost(line.estimatedAverageCost)}`}<EstimatedTag />
        </p>
      ) : null}
      {asksOwnUse ? (
        <div className="flex items-center gap-2">
          <Checkbox id={`uso-${line.lineId}`} checked={ownUse} onCheckedChange={(checked) => onChange({ ownUse: checked === true })} disabled={!chosenProductId} />
          <label htmlFor={`uso-${line.lineId}`} className="text-sm">É para uso da empresa (não é para revender nem produzir)</label>
        </div>
      ) : null}
      {line.creditNote ? <p role="status" className="rounded-md border border-warning/40 bg-warning/10 p-2 text-xs">{line.creditNote.message}</p> : null}
      <div className="flex items-center gap-2">
        <Checkbox id={`vinculo-${line.lineId}`} checked={choice?.saveLink === true} onCheckedChange={(checked) => onChange({ saveLink: checked === true })} disabled={!chosenProductId} />
        <label htmlFor={`vinculo-${line.lineId}`} className="text-sm">Salvar este vínculo para as próximas notas deste fornecedor</label>
      </div>
      {line.lotMissing ? (
        <div className="grid grid-cols-2 gap-3">
          <Field label={`Lote do item ${line.xmlItem}`}>
            <Input value={choice?.newLot?.code ?? ""} onChange={(event) => onChange({ newLot: { ...(choice?.newLot ?? {}), code: event.target.value } })} />
          </Field>
          <Field label={`Validade do item ${line.xmlItem}`}>
            <Input type="date" value={choice?.newLot?.expiresOn ?? ""} onChange={(event) => onChange({ newLot: { code: choice?.newLot?.code ?? "", ...(event.target.value ? { expiresOn: event.target.value } : {}) } })} />
          </Field>
        </div>
      ) : null}
    </li>
  );
}
