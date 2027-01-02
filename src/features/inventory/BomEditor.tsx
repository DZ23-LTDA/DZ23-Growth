import { useId, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import { inventoryErrorInfo, type BillOfMaterials, type BomBody } from "./api";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { awaitingDay, useBusinessDayField } from "@/hooks/useBusinessDay";
import { useCreateBom, useProductNames, useProductUnits } from "./hooks";
import { useAttemptKey } from "./idempotency";
import { factorText, machineFactor } from "./indicators-format";
import { InlineError, ProductPicker, type ProductChoice } from "./parts";

interface ComponentLine {
  key: number;
  product: ProductChoice | null;
  qtyText: string;
}

export interface BomEditorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Versão de partida (o editor abre com os componentes dela); ausente = ficha nova. */
  base?: BillOfMaterials | undefined;
}

/**
 * F5-F3 — ficha técnica por versão. Salvar cria uma VERSÃO nova que vale a partir da data escolhida (hoje ou depois); a
 * anterior termina na véspera. Quantidade por unidade do produto pronto, até 4 casas, enviada como texto de máquina
 * ("0.2500"). Componente igual ao produto ou ciclo (A usa B que usa A) é recusado pelo servidor, e a tela mostra o motivo.
 */
export function BomEditor({ open, onOpenChange, base }: BomEditorProps) {
  const formId = useId();
  const productName = useProductNames();
  const unitOf = useProductUnits();
  const create = useCreateBom();
  const key = useAttemptKey("ficha-tecnica");
  const [product, setProduct] = useState<ProductChoice | null>(base ? { id: base.productId, name: productName(base.productId) } : null);
  // FUSO-TELAS: a versão nasce valendo a partir de "hoje" NO DIA DA EMPRESA (segue a virada do dia até a pessoa escolher outro).
  const validFromField = useBusinessDayField();
  const { value: validFrom, set: setValidFrom, day } = validFromField;
  const [notes, setNotes] = useState(base?.notes ?? "");
  const [lines, setLines] = useState<ComponentLine[]>(
    base && base.items.length > 0
      ? base.items.map((item, index) => ({ key: index + 1, product: { id: item.productId, name: productName(item.productId) }, qtyText: factorText(item.factor4) }))
      : [{ key: 1, product: null, qtyText: "" }],
  );
  const [nextKey, setNextKey] = useState(lines.length + 1);
  const [problem, setProblem] = useState<string | null>(null);

  const patch = (lineKey: number, change: Partial<ComponentLine>) => setLines((current) => current.map((line) => (line.key === lineKey ? { ...line, ...change } : line)));

  function submit(event: FormEvent) {
    event.preventDefault();
    if (create.isPending) return;
    setProblem(null);
    if (!product) return setProblem("Escolha o produto pronto da ficha técnica.");
    const validFromNow = validFromField.current();
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(validFromNow)) return setProblem("Escolha a data em que a versão começa a valer.");
    const items: BomBody["items"] = [];
    for (const [index, line] of lines.entries()) {
      const where = lines.length > 1 ? ` (componente ${index + 1})` : "";
      if (!line.product) return setProblem(`Escolha o componente${where}.`);
      const parsed = machineFactor(line.qtyText);
      if ("error" in parsed) return setProblem(`${parsed.error}${where}`);
      items.push({ productId: line.product.id, quantity: parsed.value });
    }
    const body = { productId: product.id, validFrom: validFromNow, items, ...(notes.trim() ? { notes: notes.trim() } : {}) };
    create.mutate({ idempotencyKey: key.keyFor(JSON.stringify(body)), ...body }, {
      onSuccess: (bom) => { key.reset(); toast.success(`Ficha técnica salva: versão ${bom.version}.`); onOpenChange(false); },
      onError: (error) => setProblem(inventoryErrorInfo(error).message),
    });
  }

  return (
    <SidePanel
      open={open}
      onOpenChange={onOpenChange}
      title={base ? "Nova versão da ficha técnica" : "Nova ficha técnica"}
      footer={(
        <>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button type="submit" form={formId} disabled={create.isPending || awaitingDay(day, validFrom)} aria-busy={create.isPending}>{create.isPending ? "Salvando…" : "Salvar versão"}</Button>
        </>
      )}
    >
      <form id={formId} onSubmit={submit} noValidate className="space-y-4">
        {base ? (
          <div className="space-y-1 text-sm">
            <p className="font-medium">Produto pronto</p>
            <p>{productName(base.productId)}</p>
            <p className="text-muted-foreground">{`Parte da versão ${base.version}. A versão nova substitui a atual a partir da data escolhida.`}</p>
          </div>
        ) : <ProductPicker label="Produto pronto" value={product} onChange={setProduct} />}
        <Field label="Vale a partir de">
          <Input type="date" value={validFrom} min={day.today || undefined} onChange={(event) => setValidFrom(event.target.value)} />
        </Field>
        <BusinessDayNotice day={day} />
        {lines.map((line, index) => (
          <fieldset key={line.key} className="space-y-3 rounded-md border border-border p-3">
            <legend className="px-1 text-sm font-medium">{lines.length > 1 ? `Componente ${index + 1}` : "Componente"}</legend>
            <ProductPicker label="Componente" value={line.product} onChange={(choice) => patch(line.key, { product: choice })} />
            <Field label={`Quantidade por unidade do produto pronto${line.product && unitOf(line.product.id) ? ` (${unitOf(line.product.id)})` : ""}`}>
              <Input inputMode="decimal" autoComplete="off" placeholder="Ex.: 0,25" value={line.qtyText} onChange={(event) => patch(line.key, { qtyText: event.target.value })} />
            </Field>
            {lines.length > 1 ? (
              <Button type="button" variant="outline" size="sm" aria-label={`Remover componente ${index + 1}`} onClick={() => setLines((current) => current.filter((item) => item.key !== line.key))}>
                Remover componente
              </Button>
            ) : null}
          </fieldset>
        ))}
        <Button type="button" variant="outline" size="sm" onClick={() => { setLines((current) => [...current, { key: nextKey, product: null, qtyText: "" }]); setNextKey((value) => value + 1); }}>
          Adicionar componente
        </Button>
        <Field label="Observação (opcional)">
          <Input value={notes} maxLength={500} onChange={(event) => setNotes(event.target.value)} />
        </Field>
        <InlineError>{problem}</InlineError>
      </form>
    </SidePanel>
  );
}
