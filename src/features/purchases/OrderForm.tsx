import { Loader2, Plus, Trash2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { DraftFormGuard } from "@/features/drafts/DraftFormGuard";
import { draftSignature, useDraftForm } from "@/features/drafts/useDraftForm";
import { NativeSelect } from "@/features/catalog/fields";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { parseQuantity } from "../../../backend/shared/src/quantity";

import { purchaseErrorInfo, type OrderBody, type OrderLineBody, type PaymentInstallmentTerm, type PurchaseErrorInfo, type PurchaseOrder } from "./api";
import { centsToInput, formatFactor, parseFactor4, parseMoneyToCents, parsePercentPpm, ppmToPercentInput, qtyToInput } from "./format";
import { useCreateOrder, useUpdateOrder } from "./hooks";
import { RestrictedField } from "@/features/access/Restricted";
import { useLocationNames, useProductNames, useSupplierNames } from "./lookups";
import { ActionError } from "./parts";

interface FormLine { productId: string; qty: string; unit: string; factor: string; price: string; discount: string; ipi: string; st: string }
interface FormInstallment { days: string; percent: string }
interface OrderFormValues {
  supplierPartyId: string;
  locationId: string;
  expectedOn: string;
  freight: string;
  insurance: string;
  other: string;
  discount: string;
  notes: string;
  /** Vazio = o servidor usa o padrão (à vista). */
  installments: FormInstallment[];
  lines: FormLine[];
}

const EMPTY_LINE: FormLine = { productId: "", qty: "", unit: "", factor: "1", price: "", discount: "", ipi: "", st: "" };
const MONEY_FIELDS = ["freight", "insurance", "other", "discount"] as const;
type MoneyField = (typeof MONEY_FIELDS)[number];
const MONEY_LABEL: Record<MoneyField, string> = { freight: "Frete", insurance: "Seguro", other: "Outras despesas", discount: "Desconto do pedido" };

function emptyValues(): OrderFormValues {
  return { supplierPartyId: "", locationId: "", expectedOn: "", freight: "", insurance: "", other: "", discount: "", notes: "", installments: [], lines: [{ ...EMPTY_LINE }] };
}

const moneyOrEmpty = (cents: number) => (cents > 0 ? centsToInput(cents) : "");

function valuesFromOrder(order: PurchaseOrder): OrderFormValues {
  return {
    supplierPartyId: order.supplierPartyId,
    locationId: order.locationId,
    expectedOn: order.expectedOn ?? "",
    freight: moneyOrEmpty(order.freightCents),
    insurance: moneyOrEmpty(order.insuranceCents),
    other: moneyOrEmpty(order.otherCents),
    discount: moneyOrEmpty(order.discountCents),
    notes: order.notes ?? "",
    installments: order.paymentTerms.installments.map((item) => ({ days: String(item.days), percent: ppmToPercentInput(item.percentPpm) })),
    lines: order.lines.map((line) => ({
      productId: line.productId,
      qty: qtyToInput(line.qtyMilli),
      unit: line.purchaseUnit,
      factor: formatFactor(line.conversionFactor4),
      price: centsToInput(line.unitPriceCents),
      discount: moneyOrEmpty(line.discountCents),
      ipi: moneyOrEmpty(line.ipiCents),
      st: moneyOrEmpty(line.icmsStCents),
    })),
  };
}

type Problems = { lines: Record<number, string>; installments: Record<number, string> } & Partial<Record<"supplierPartyId" | "locationId" | MoneyField, string>>;

/**
 * Lê o que a pessoa digitou. Só converte texto em centavos, milésimos e ppm; nenhuma conta de total, de parcela nem de
 * imposto (o servidor calcula e confere que as parcelas somam 100%).
 *
 * G-04: na EDIÇÃO, despesa ou desconto apagado vai como zero (campo ausente manteria o valor antigo no servidor).
 */
function buildBody(values: OrderFormValues, editing: boolean): { body: OrderBody } | { problems: Problems } {
  const problems: Problems = { lines: {}, installments: {} };
  if (!values.supplierPartyId) problems.supplierPartyId = "Escolha o fornecedor.";
  if (!values.locationId) problems.locationId = "Escolha o depósito que vai receber.";
  const header: Partial<Record<MoneyField, number>> = {};
  for (const key of MONEY_FIELDS) {
    const text = values[key];
    if (!text.trim()) {
      if (editing) header[key] = 0;
      continue;
    }
    const cents = parseMoneyToCents(text);
    if (cents === null) problems[key] = "Use o formato 1.234,50.";
    else header[key] = cents;
  }
  const lineMoney = (text: string): number | null | undefined => (text.trim() ? parseMoneyToCents(text) : undefined);
  const lines: OrderLineBody[] = [];
  values.lines.forEach((line, index) => {
    if (!line.productId) { problems.lines[index] = "Escolha o produto."; return; }
    let qtyMilli = 0;
    try { qtyMilli = parseQuantity(line.qty); } catch (failure) { problems.lines[index] = failure instanceof Error ? failure.message : "Quantidade inválida."; return; }
    if (qtyMilli <= 0) { problems.lines[index] = "A quantidade precisa ser maior que zero."; return; }
    const unit = line.unit.trim().toUpperCase();
    if (!/^[A-Z0-9]{1,6}$/u.test(unit)) { problems.lines[index] = "Unidade de compra: até 6 letras ou números (ex.: CX, UN)."; return; }
    const factor = parseFactor4(line.factor.trim() || "1");
    if (factor === null) { problems.lines[index] = "Fator de conversão: número maior que zero, com vírgula (ex.: 12 para CX com 12)."; return; }
    const unitPriceCents = parseMoneyToCents(line.price);
    if (unitPriceCents === null) { problems.lines[index] = "Informe o preço unitário no formato 12,50."; return; }
    const discountCents = lineMoney(line.discount);
    const ipiCents = lineMoney(line.ipi);
    const icmsStCents = lineMoney(line.st);
    if (discountCents === null || ipiCents === null || icmsStCents === null) { problems.lines[index] = "Desconto, IPI e ICMS-ST do item: use o formato 12,50."; return; }
    lines.push({
      productId: line.productId, qtyMilli, purchaseUnit: unit, conversionFactor4: factor, unitPriceCents,
      ...(discountCents !== undefined ? { discountCents } : editing ? { discountCents: 0 } : {}),
      ...(ipiCents !== undefined ? { ipiCents } : editing ? { ipiCents: 0 } : {}),
      ...(icmsStCents !== undefined ? { icmsStCents } : editing ? { icmsStCents: 0 } : {}),
    });
  });
  const installments: PaymentInstallmentTerm[] = [];
  values.installments.forEach((item, index) => {
    const days = Number(item.days.trim());
    if (!/^\d{1,4}$/u.test(item.days.trim()) || days > 3650) { problems.installments[index] = "prazo em dias, de 0 a 3650."; return; }
    const percentPpm = parsePercentPpm(item.percent);
    if (percentPpm === null) { problems.installments[index] = "percentual de 0,0001 a 100, com vírgula (ex.: 33,3334)."; return; }
    installments.push({ days, percentPpm });
  });
  const failed = Object.keys(problems.lines).length > 0 || Object.keys(problems.installments).length > 0
    || problems.supplierPartyId || problems.locationId || MONEY_FIELDS.some((key) => problems[key]);
  if (failed) return { problems };
  return {
    body: {
      supplierPartyId: values.supplierPartyId,
      locationId: values.locationId,
      expectedOn: values.expectedOn || null,
      ...(installments.length > 0 ? { paymentTerms: { installments } } : {}),
      ...(header.freight !== undefined ? { freightCents: header.freight } : {}),
      ...(header.insurance !== undefined ? { insuranceCents: header.insurance } : {}),
      ...(header.other !== undefined ? { otherCents: header.other } : {}),
      ...(header.discount !== undefined ? { discountCents: header.discount } : {}),
      notes: values.notes.trim() ? values.notes.trim() : null,
      lines,
    },
  };
}

export interface OrderFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Pedido em rascunho para editar; ausente = novo pedido. */
  order?: PurchaseOrder | null;
  onSaved?: (order: PurchaseOrder) => void;
  /**
   * Junção da onda 8 (F3 → F1): itens que a reposição do estoque sugere (`/dashboard/compras?novo=1&itens=…`), com a quantidade
   * em milésimos na UNIDADE DE ESTOQUE do produto. Só valem para o pedido novo.
   */
  initialLines?: ReadonlyArray<{ productId: string; qtyMilli: number }>;
  /** Depósito que vai receber, quando o link da reposição traz um (`&deposito=<id>`). Só vale para o pedido novo. */
  initialLocationId?: string;
}

export function OrderForm(props: OrderFormProps) {
  return <OrderFormBody key={`${props.order?.id ?? "novo"}-${props.open ? "on" : "off"}`} {...props} />;
}

/**
 * Pedido novo vindo da reposição: cada item na unidade de estoque do produto, com fator 1. O link não traz unidade nem fator de
 * compra e o navegador não converte quantidade; quem compra em caixa troca a unidade, o fator e a quantidade.
 */
function valuesFromReplenishment(
  lines: ReadonlyArray<{ productId: string; qtyMilli: number }>,
  locationId: string | undefined,
  unitOf: (id: string) => string | undefined,
): OrderFormValues {
  return {
    ...emptyValues(),
    locationId: locationId ?? "",
    lines: lines.map((line) => ({ ...EMPTY_LINE, productId: line.productId, qty: qtyToInput(line.qtyMilli), unit: (unitOf(line.productId) ?? "").toUpperCase(), factor: "1" })),
  };
}

function OrderFormBody({ open, onOpenChange, order, onSaved, initialLines, initialLocationId }: OrderFormProps) {
  const editing = order ?? null;
  const fromReplenishment = !editing && (initialLines?.length ?? 0) > 0 ? initialLines! : null;
  const { products, isLoading: loadingProducts, canSee: seesProducts } = useProductNames();
  // A unidade de estoque chega com a lista de produtos: a inicial é refeita quando ela carrega (antes de a pessoa mexer).
  const initial = useMemo(
    () => (editing
      ? valuesFromOrder(editing)
      : fromReplenishment
        ? valuesFromReplenishment(fromReplenishment, initialLocationId, (id) => products.find((product) => product.id === id)?.unit)
        : emptyValues()),
    [editing, fromReplenishment, initialLocationId, products],
  );
  // Rascunho da reposição em chave própria por link (não mistura com o rascunho comum nem com outro link).
  const formKey = editing
    ? `compras:pedido:editar:${editing.id}`
    : fromReplenishment
      ? `compras:pedido:novo:reposicao:${initialLocationId ?? ""}:${fromReplenishment.map((line) => `${line.productId}~${line.qtyMilli}`).join(",")}`
      : "compras:pedido:novo";
  const form = useDraftForm<OrderFormValues>({ formKey, initial, active: open });
  const { values, setValues } = form;
  const { suppliers, isLoading: loadingSuppliers, canSee: seesSuppliers } = useSupplierNames();
  const { locations, canSee: seesLocations, isLoading: loadingLocations } = useLocationNames();
  const create = useCreateOrder();
  const update = useUpdateOrder();
  const keeper = useRef(createIdempotencyKeeper("compra-pedido"));
  const [problems, setProblems] = useState<Problems | null>(null);
  const [failure, setFailure] = useState<PurchaseErrorInfo | null>(null);
  const busy = create.isPending || update.isPending;
  // Rascunho salvo antes desta versão da tela pode não ter os campos novos.
  const installments = values.installments ?? [];

  const set = <K extends keyof OrderFormValues>(key: K, value: OrderFormValues[K]) => setValues((current) => ({ ...current, [key]: value }));
  const setLine = (index: number, patch: Partial<FormLine>) => setValues((current) => ({ ...current, lines: current.lines.map((line, at) => (at === index ? { ...line, ...patch } : line)) }));
  const setInstallment = (index: number, patch: Partial<FormInstallment>) => setValues((current) => ({ ...current, installments: (current.installments ?? []).map((item, at) => (at === index ? { ...item, ...patch } : item)) }));
  const close = () => form.requestClose(() => onOpenChange(false));

  const submit = async () => {
    setFailure(null);
    const built = buildBody({ ...emptyValues(), ...values, installments, lines: values.lines.map((line) => ({ ...EMPTY_LINE, ...line })) }, editing !== null);
    if ("problems" in built) {
      setProblems(built.problems);
      return;
    }
    setProblems(null);
    try {
      const saved = editing
        ? await update.mutateAsync({ id: editing.id, body: { ...built.body, expectedVersion: editing.version } })
        : (await create.mutateAsync({ ...built.body, idempotencyKey: keeper.current.keyFor(draftSignature(built.body)) })).order;
      keeper.current.reset();
      form.clearOnSave();
      toast.success(editing ? "Pedido atualizado." : "Pedido criado em rascunho.");
      onSaved?.(saved);
      onOpenChange(false);
    } catch (error) {
      setFailure(purchaseErrorInfo(error));
    }
  };

  const footer = (
    <>
      <Button type="button" variant="ghost" disabled={busy} onClick={close}>Cancelar</Button>
      <Button type="button" disabled={busy} onClick={() => void submit()}>
        {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        {editing ? "Salvar alterações" : "Salvar rascunho"}
      </Button>
    </>
  );

  return (
    <>
      <SidePanel open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())} title={editing ? `Editar o pedido ${editing.number}` : "Novo pedido"} footer={footer}>
        <form noValidate className="space-y-5" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          {seesSuppliers ? <Field label="Fornecedor">
            <NativeSelect value={values.supplierPartyId} aria-invalid={problems?.supplierPartyId ? true : undefined} disabled={loadingSuppliers} onChange={(event) => set("supplierPartyId", event.target.value)}>
              <option value="">{loadingSuppliers ? "Carregando…" : "Escolha o fornecedor"}</option>
              {suppliers.map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name}</option>)}
            </NativeSelect>
          </Field> : <RestrictedField label="Fornecedor" what={editing ? "você não vê os fornecedores; o do pedido fica como está" : "você não vê os fornecedores, e o pedido precisa de um"} />}
          {problems?.supplierPartyId ? <p role="alert" className="text-xs font-medium text-danger">{problems.supplierPartyId}</p> : null}
          {seesSuppliers && suppliers.length === 0 && !loadingSuppliers ? <p className="text-xs text-muted-foreground">Nenhum fornecedor para escolher. Cadastre o fornecedor em Pessoas e tente de novo.</p> : null}

          <Field label="Depósito que vai receber">
            <NativeSelect value={values.locationId} aria-invalid={problems?.locationId ? true : undefined} disabled={loadingLocations || !seesLocations} onChange={(event) => set("locationId", event.target.value)}>
              <option value="">{loadingLocations ? "Carregando…" : "Escolha o depósito"}</option>
              {locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
            </NativeSelect>
          </Field>
          {!seesLocations ? <p className="text-xs text-muted-foreground">O seu perfil não vê os depósitos de compras. Peça a quem administra a empresa para liberar.</p> : null}
          {problems?.locationId ? <p role="alert" className="text-xs font-medium text-danger">{problems.locationId}</p> : null}

          <Field label="Previsão de entrega">
            <Input type="date" value={values.expectedOn} onChange={(event) => set("expectedOn", event.target.value)} />
          </Field>

          <fieldset className="space-y-4">
            <legend className="text-sm font-semibold">Itens</legend>
            {fromReplenishment ? (
              <p className="text-xs text-muted-foreground">
                Itens sugeridos pela reposição do estoque, com a quantidade na unidade de estoque (fator 1). Se for comprar em outra
                unidade (caixa, fardo), troque a unidade, o fator e a quantidade.
              </p>
            ) : null}
            {loadingProducts ? <p className="text-xs text-muted-foreground">Carregando os produtos…</p> : null}
            {values.lines.map((line, index) => (
              <div key={index} className="space-y-3 rounded-md border border-border p-3">
                {seesProducts ? <Field label="Produto">
                  <NativeSelect
                    value={line.productId}
                    onChange={(event) => {
                      const product = products.find((item) => item.id === event.target.value);
                      setLine(index, { productId: event.target.value, ...(product && !line.unit ? { unit: (product.unit || "UN").toUpperCase() } : {}) });
                    }}
                  >
                    <option value="">Escolha o produto</option>
                    {products.map((product) => <option key={product.id} value={product.id}>{product.name}</option>)}
                  </NativeSelect>
                </Field> : <RestrictedField label="Produto" what={line.productId ? "você não vê os produtos; o deste item fica como está" : "você não vê os produtos, e o item precisa de um"} />}
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Quantidade"><Input inputMode="decimal" value={line.qty} onChange={(event) => setLine(index, { qty: event.target.value })} /></Field>
                  <Field label="Unidade de compra"><Input value={line.unit} maxLength={6} onChange={(event) => setLine(index, { unit: event.target.value })} /></Field>
                  <Field label="Fator (CX com quantas unidades?)"><Input inputMode="decimal" value={line.factor} onChange={(event) => setLine(index, { factor: event.target.value })} /></Field>
                  <Field label="Preço unitário"><Input inputMode="decimal" value={line.price} onChange={(event) => setLine(index, { price: event.target.value })} /></Field>
                  <Field label="Desconto do item"><Input inputMode="decimal" value={line.discount ?? ""} onChange={(event) => setLine(index, { discount: event.target.value })} /></Field>
                  <Field label="IPI do item"><Input inputMode="decimal" value={line.ipi ?? ""} onChange={(event) => setLine(index, { ipi: event.target.value })} /></Field>
                  <Field label="ICMS-ST do item"><Input inputMode="decimal" value={line.st ?? ""} onChange={(event) => setLine(index, { st: event.target.value })} /></Field>
                </div>
                {problems?.lines[index] ? <p role="alert" className="text-xs font-medium text-danger">{`Item ${index + 1}: ${problems.lines[index]}`}</p> : null}
                {values.lines.length > 1 ? (
                  <Button type="button" variant="ghost" size="sm" onClick={() => setValues((current) => ({ ...current, lines: current.lines.filter((_, at) => at !== index) }))}>
                    <Trash2 className="mr-1.5 size-3.5" aria-hidden="true" />{`Remover o item ${index + 1}`}
                  </Button>
                ) : null}
              </div>
            ))}
            <Button type="button" variant="outline" size="sm" onClick={() => setValues((current) => ({ ...current, lines: [...current.lines, { ...EMPTY_LINE }] }))}>
              <Plus className="mr-1.5 size-3.5" aria-hidden="true" />Adicionar item
            </Button>
          </fieldset>

          <fieldset className="grid grid-cols-2 gap-3">
            <legend className="text-sm font-semibold">Despesas e desconto do pedido</legend>
            {MONEY_FIELDS.map((key) => (
              <Field key={key} label={MONEY_LABEL[key]}><Input inputMode="decimal" value={values[key] ?? ""} aria-invalid={problems?.[key] ? true : undefined} onChange={(event) => set(key, event.target.value)} /></Field>
            ))}
          </fieldset>
          {MONEY_FIELDS.map((key) => (problems?.[key] ? <p key={key} role="alert" className="text-xs font-medium text-danger">{`${MONEY_LABEL[key]}: ${problems[key]}`}</p> : null))}

          <fieldset className="space-y-3">
            <legend className="text-sm font-semibold">Condição de pagamento</legend>
            <p className="text-xs text-muted-foreground">{installments.length === 0 ? "Sem parcelas: à vista. O servidor calcula o valor de cada parcela." : "Prazo e percentual de cada parcela; os percentuais somam 100%. O servidor confere e calcula os valores."}</p>
            {installments.map((item, index) => (
              <div key={index} className="space-y-2 rounded-md border border-border p-3">
                <div className="grid grid-cols-2 gap-3">
                  <Field label={`Prazo da parcela ${index + 1} (dias)`}><Input inputMode="numeric" value={item.days} onChange={(event) => setInstallment(index, { days: event.target.value })} /></Field>
                  <Field label={`Percentual da parcela ${index + 1}`}><Input inputMode="decimal" value={item.percent} onChange={(event) => setInstallment(index, { percent: event.target.value })} /></Field>
                </div>
                {problems?.installments[index] ? <p role="alert" className="text-xs font-medium text-danger">{`Parcela ${index + 1}: ${problems.installments[index]}`}</p> : null}
                <Button type="button" variant="ghost" size="sm" onClick={() => setValues((current) => ({ ...current, installments: (current.installments ?? []).filter((_, at) => at !== index) }))}>
                  <Trash2 className="mr-1.5 size-3.5" aria-hidden="true" />{`Remover a parcela ${index + 1}`}
                </Button>
              </div>
            ))}
            <Button type="button" variant="outline" size="sm" onClick={() => setValues((current) => ({ ...current, installments: [...(current.installments ?? []), { days: "", percent: "" }] }))}>
              <Plus className="mr-1.5 size-3.5" aria-hidden="true" />Adicionar parcela
            </Button>
          </fieldset>

          <Field label="Observações"><Textarea value={values.notes} maxLength={2000} onChange={(event) => set("notes", event.target.value)} /></Field>
          <p className="text-xs text-muted-foreground">O total do pedido e o valor de cada parcela são calculados pelo servidor quando você salva.</p>
          <ActionError info={failure} />
        </form>
      </SidePanel>
      <DraftFormGuard form={form} />
    </>
  );
}
