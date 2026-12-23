import { Loader2, Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { NativeSelect } from "@/features/catalog/fields";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { parseQuantity } from "../../../backend/shared/src/quantity";

import { purchaseErrorInfo, type PurchaseErrorInfo, type Quotation } from "./api";
import { useCreateQuotation } from "./hooks";
import { RestrictedField, RestrictedNote } from "@/features/access/Restricted";
import { useProductNames, useSupplierNames } from "./lookups";
import { ActionError } from "./parts";

export interface QuotationFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: (quotation: Quotation) => void;
}

interface FormItem { productId: string; qty: string }

/** Nova cotação: itens com quantidade, fornecedores convidados e o prazo. O preço vem das propostas, não daqui. */
export function QuotationForm({ open, onOpenChange, onSaved }: QuotationFormProps) {
  const [items, setItems] = useState<FormItem[]>([{ productId: "", qty: "" }]);
  const [supplierIds, setSupplierIds] = useState<string[]>([]);
  const [dueOn, setDueOn] = useState("");
  const [notes, setNotes] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<PurchaseErrorInfo | null>(null);
  const create = useCreateQuotation();
  const keeper = useRef(createIdempotencyKeeper("compra-cotacao"));
  const { suppliers, canSee: seesSuppliers } = useSupplierNames();
  const { products, canSee: seesProducts } = useProductNames();

  const reset = () => {
    setItems([{ productId: "", qty: "" }]);
    setSupplierIds([]);
    setDueOn("");
    setNotes("");
    setProblem(null);
    setFailure(null);
  };

  const submit = async () => {
    setFailure(null);
    const body: Array<{ productId: string; qtyMilli: number }> = [];
    for (const [index, item] of items.entries()) {
      if (!item.productId) { setProblem(`Item ${index + 1}: escolha o produto.`); return; }
      try {
        const qtyMilli = parseQuantity(item.qty);
        if (qtyMilli <= 0) { setProblem(`Item ${index + 1}: a quantidade precisa ser maior que zero.`); return; }
        body.push({ productId: item.productId, qtyMilli });
      } catch (error) {
        setProblem(`Item ${index + 1}: ${error instanceof Error ? error.message : "quantidade inválida."}`);
        return;
      }
    }
    if (new Set(body.map((item) => item.productId)).size !== body.length) { setProblem("Cada produto entra uma vez só na cotação."); return; }
    if (supplierIds.length === 0) { setProblem("Convide ao menos um fornecedor."); return; }
    if (!dueOn) { setProblem("Informe até quando os fornecedores podem responder."); return; }
    setProblem(null);
    const payload = { items: body, supplierPartyIds: supplierIds, dueOn, ...(notes.trim() ? { notes: notes.trim() } : {}) };
    try {
      const result = await create.mutateAsync({ ...payload, idempotencyKey: keeper.current.keyFor(JSON.stringify(payload)) });
      keeper.current.reset();
      toast.success("Cotação criada.");
      reset();
      onOpenChange(false);
      onSaved?.(result.quotation);
    } catch (error) {
      setFailure(purchaseErrorInfo(error));
    }
  };

  const footer = (
    <>
      <Button type="button" variant="ghost" disabled={create.isPending} onClick={() => onOpenChange(false)}>Cancelar</Button>
      <Button type="button" disabled={create.isPending} onClick={() => void submit()}>
        {create.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Criar cotação
      </Button>
    </>
  );

  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title="Nova cotação" footer={footer}>
      <form noValidate className="space-y-5" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <fieldset className="space-y-3">
          <legend className="text-sm font-semibold">Itens a cotar</legend>
          {items.map((item, index) => (
            <div key={index} className="space-y-3 rounded-md border border-border p-3">
              {seesProducts ? <Field label="Produto">
                <NativeSelect value={item.productId} onChange={(event) => setItems((current) => current.map((row, at) => (at === index ? { ...row, productId: event.target.value } : row)))}>
                  <option value="">Escolha o produto</option>
                  {products.map((product) => <option key={product.id} value={product.id}>{product.name}</option>)}
                </NativeSelect>
              </Field> : <RestrictedField label="Produto" what="você não vê os produtos, e a cotação precisa de um" />}
              <Field label="Quantidade">
                <Input inputMode="decimal" value={item.qty} onChange={(event) => setItems((current) => current.map((row, at) => (at === index ? { ...row, qty: event.target.value } : row)))} />
              </Field>
              {items.length > 1 ? (
                <Button type="button" variant="ghost" size="sm" onClick={() => setItems((current) => current.filter((_, at) => at !== index))}>
                  <Trash2 className="mr-1.5 size-3.5" aria-hidden="true" />{`Remover o item ${index + 1}`}
                </Button>
              ) : null}
            </div>
          ))}
          <Button type="button" variant="outline" size="sm" onClick={() => setItems((current) => [...current, { productId: "", qty: "" }])}>
            <Plus className="mr-1.5 size-3.5" aria-hidden="true" />Adicionar item
          </Button>
        </fieldset>

        <fieldset className="space-y-2">
          <legend className="text-sm font-semibold">Fornecedores convidados</legend>
          {seesSuppliers ? null : <RestrictedNote what="você não vê os fornecedores, e a cotação precisa de pelo menos um" />}
          {seesSuppliers && suppliers.length === 0 ? <p className="text-xs text-muted-foreground">Nenhum fornecedor cadastrado. Cadastre em Pessoas e volte aqui.</p> : null}
          {suppliers.map((supplier) => {
            const id = `cotacao-fornecedor-${supplier.id}`;
            return (
              <div key={supplier.id} className="flex items-center gap-2">
                <Checkbox
                  id={id}
                  checked={supplierIds.includes(supplier.id)}
                  onCheckedChange={(checked) => setSupplierIds((current) => (checked === true ? [...current, supplier.id] : current.filter((value) => value !== supplier.id)))}
                />
                <label htmlFor={id} className="text-sm">{supplier.name}</label>
              </div>
            );
          })}
        </fieldset>

        <Field label="Responder até"><Input type="date" value={dueOn} onChange={(event) => setDueOn(event.target.value)} /></Field>
        <Field label="Observações"><Textarea value={notes} maxLength={2000} onChange={(event) => setNotes(event.target.value)} /></Field>
        {problem ? <p role="alert" className="text-xs font-medium text-danger">{problem}</p> : null}
        <ActionError info={failure} />
      </form>
    </SidePanel>
  );
}
