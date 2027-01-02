/**
 * F2-G5 — edição de documento existente com o MESMO formulário da G3.
 *
 * `formFromDocument` transforma o documento gravado (C4) nos valores do formulário; `toSalesPatchBody`
 * faz o caminho de volta para o PATCH: campo opcional apagado vai como `null` (o servidor limpa),
 * o tipo do documento não muda e a chave de idempotência não existe (PATCH é idempotente).
 *
 * Só orçamento aberto (rascunho, enviado, aprovado) e pedido aberto são editáveis no servidor; venda
 * confirmada responde 409 SALE_LOCKED, e a tela nem oferece "Editar" (ver `documentActions`).
 */
import type { ChangedRow } from "@/components/ds/ChangedMeanwhile";
import { makeIdempotencyKey } from "@/lib/idempotency";

import { agreedCentsOf, rescaleInstallments } from "../../../backend/shared/src/price-installments";
import type { SalesDocument } from "../../../backend/shared/src/sales";
import type { SalesDocumentPatch } from "./api";
import {
  automaticInstallments,
  brl,
  centsToInput,
  computeFormTotals,
  dateBr,
  emptySalesForm,
  installmentLinesFrom,
  quantityToInput,
  toSalesDocumentBody,
  type FormTotals,
  type SalesFormValues,
} from "./sales-form.schema";

function bpToPercentInput(bp: number): string {
  const integer = Math.trunc(bp / 100);
  const decimals = bp % 100;
  return decimals === 0 ? String(integer) : `${integer},${String(decimals).padStart(2, "0").replace(/0$/u, "")}`;
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function sameInstallments(a: SalesDocument["installments"], b: SalesDocument["installments"]): boolean {
  return a.length === b.length && a.every((entry, index) => {
    const other = b[index]!;
    return entry.dueDate === other.dueDate && entry.amountCents === other.amountCents && entry.method === other.method;
  });
}

/** R27: as parcelas gravadas trazem o imposto por fora; o formulário trabalha com o preço combinado e o servidor soma o imposto de novo. */
function agreedInstallments(doc: SalesDocument): SalesDocument["installments"] {
  return rescaleInstallments(agreedCentsOf(doc.totals), [...doc.installments].sort((a, b) => a.number - b.number));
}

/** Documento gravado → valores do formulário (o tipo fica travado na edição). */
export function formFromDocument(doc: SalesDocument, partyName: string): SalesFormValues {
  const base = emptySalesForm(doc.kind === "orcamento" ? "orcamento" : "venda", { today: doc.issueDate });
  const installments = agreedInstallments(doc);
  const first = installments[0];
  const values: SalesFormValues = {
    ...base,
    partyId: doc.partyId,
    partyName,
    issueDate: doc.issueDate,
    salespersonId: doc.salespersonId ?? "",
    priceListId: doc.priceListId ?? "",
    financeCategoryId: doc.financeCategoryId ?? "",
    costCenterId: doc.costCenterId ?? "",
    validUntil: doc.validUntil ?? "",
    notes: doc.notes ?? "",
    internalNotes: doc.internalNotes ?? "",
    fiscalOperationNature: doc.fiscalOperationNature ?? "",
    fiscalNotes: doc.fiscalNotes ?? "",
    items: doc.items.map((item) => ({
      key: makeIdempotencyKey("linha"),
      itemId: item.itemId,
      variantId: item.variantId ?? "",
      description: item.description,
      quantity: quantityToInput(item.quantity),
      unitPrice: centsToInput(item.unitPriceCents),
      discount: item.discountCents ? centsToInput(item.discountCents) : "",
      ...(item.costCents !== undefined ? { costCents: item.costCents } : {}),
      // Preço já combinado: trocar de cliente não reprecifica a linha sem a pessoa pedir.
      priceSource: "manual",
    })),
    discountType: doc.discount.type,
    discountValue: doc.discount.value > 0
      ? (doc.discount.type === "percentual" ? bpToPercentInput(doc.discount.value) : centsToInput(doc.discount.value))
      : "",
    freight: doc.freightCents > 0 ? centsToInput(doc.freightCents) : "",
    otherCosts: doc.otherCostsCents > 0 ? centsToInput(doc.otherCostsCents) : "",
    method: first?.method ?? base.method,
    firstDueDate: first?.dueDate ?? doc.issueDate,
    paymentMode: installments.length > 1 ? "parcelado" : "avista",
    installmentCount: String(Math.max(1, installments.length)),
    intervalDays: installments.length > 1 ? String(Math.max(0, daysBetween(installments[0]!.dueDate, installments[1]!.dueDate))) : base.intervalDays,
  };
  if (installments.length > 1) {
    // As parcelas gravadas são as automáticas? Então seguem automáticas (mudam com o total). Senão, à mão.
    const automatic = automaticInstallments(values, agreedCentsOf(doc.totals));
    if (!sameInstallments(automatic, installments)) {
      values.customInstallments = true;
      values.installments = installmentLinesFrom(installments);
    }
  }
  return values;
}

/** Valores do formulário → corpo do PATCH (opcional vazio = `null`, para o servidor limpar). */
export function toSalesPatchBody(values: SalesFormValues, totals: FormTotals, options: { defaultValidityDays?: number; isQuote: boolean }): SalesDocumentPatch {
  const body = toSalesDocumentBody({ ...values, kind: options.isQuote ? "orcamento" : "venda" }, totals, { defaultValidityDays: options.defaultValidityDays });
  const nullable = (value: string | undefined) => (value && value.trim() ? value : null);
  return {
    partyId: body.partyId,
    issueDate: body.issueDate,
    salespersonId: nullable(body.salespersonId),
    priceListId: nullable(body.priceListId),
    financeCategoryId: nullable(body.financeCategoryId),
    costCenterId: nullable(body.costCenterId),
    ...(options.isQuote ? { validUntil: nullable(body.validUntil) } : {}),
    notes: nullable(body.notes),
    internalNotes: nullable(body.internalNotes),
    fiscalOperationNature: nullable(body.fiscalOperationNature),
    fiscalNotes: nullable(body.fiscalNotes),
    items: body.items,
    discount: body.discount ?? null,
    freightCents: body.freightCents ?? 0,
    otherCostsCents: body.otherCostsCents ?? 0,
    installments: body.installments ?? [],
  };
}

/** Itens, desconto, frete, outros custos e parcelas dependem um do outro (o total fecha as parcelas): mudou um, vão todos. */
const VALUE_FIELDS = ["items", "discount", "freightCents", "otherCostsCents", "installments"] as const;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * FIX-REV-E: só o que a pessoa mudou desde que abriu a tela. O que ela não mexeu não vai: não devolve o valor antigo de outra pessoa
 * nem derruba a aprovação do cliente por uma parcela que a tela preencheu sozinha. Nada mudou → vai só a observação, igual.
 */
export function changedSalesPatch(values: SalesFormValues, totals: FormTotals, opened: SalesFormValues, options: { defaultValidityDays?: number; isQuote: boolean }): SalesDocumentPatch {
  const typed = toSalesPatchBody(values, totals, options);
  const before = toSalesPatchBody(opened, computeFormTotals(opened), options);
  const keys = (Object.keys(typed) as Array<keyof SalesDocumentPatch>).filter((key) => !same(typed[key], before[key]));
  const sent = new Set<keyof SalesDocumentPatch>(keys.length > 0 ? keys : ["notes"]);
  if (VALUE_FIELDS.some((key) => sent.has(key))) VALUE_FIELDS.forEach((key) => sent.add(key));
  return Object.fromEntries(Object.entries(typed).filter(([key]) => sent.has(key as keyof SalesDocumentPatch))) as SalesDocumentPatch;
}

/** O que vai mudar no documento de AGORA se a pessoa salvar o que digitou (só os campos que ela mexeu). */
export function salesDifferences(current: SalesDocument, currentPartyName: string, values: SalesFormValues, totals: FormTotals, patch: SalesDocumentPatch): ChangedRow[] {
  const rows: ChangedRow[] = [];
  const add = (key: keyof SalesDocumentPatch, label: string, now: string, typed: string) => {
    if (key in patch && now !== typed) rows.push({ label, now, typed });
  };
  const items = (list: ReadonlyArray<{ description: string; quantity: string; unitPriceCents: number; discountCents?: number }>) => list
    .map((item) => `${quantityToInput(item.quantity)} × ${item.description} a ${brl(item.unitPriceCents)}${item.discountCents ? ` − ${brl(item.discountCents)}` : ""}`).join("; ") || "nenhum";
  const installments = (list: ReadonlyArray<{ dueDate: string; amountCents: number }>) => list.map((row) => `${dateBr(row.dueDate)} ${brl(row.amountCents)}`).join("; ") || "nenhuma";
  const day = (value: string | null | undefined) => (value ? dateBr(value) : "em branco");
  const text = (value: string | null | undefined) => value?.trim() || "em branco";
  if ("partyId" in patch && patch.partyId !== current.partyId) rows.push({ label: "Cliente", now: currentPartyName, typed: values.partyName });
  add("items", (current.totals.taxesOnTopCents ?? 0) > 0 ? "Total sem os impostos por fora" : current.totals.taxesOnTopCents ? "Total sem o ajuste de centavo" : "Total", brl(agreedCentsOf(current.totals)), brl(totals.totals.totalCents));
  add("items", "Itens", items(current.items), items((patch.items ?? []).map((item) => ({ ...item, description: item.description ?? "item", unitPriceCents: item.unitPriceCents ?? 0 }))));
  add("discount", "Desconto", brl(current.totals.discountCents), brl(totals.totals.discountCents));
  add("freightCents", "Frete", brl(current.freightCents), brl(patch.freightCents ?? 0));
  add("otherCostsCents", "Outros custos", brl(current.otherCostsCents), brl(patch.otherCostsCents ?? 0));
  add("installments", "Parcelas", installments(agreedInstallments(current)), installments(patch.installments ?? []));
  add("issueDate", "Data", day(current.issueDate), day(patch.issueDate));
  add("validUntil", "Validade", day(current.validUntil), day(patch.validUntil));
  add("notes", "Observações", text(current.notes), text(patch.notes));
  add("internalNotes", "Observações internas", text(current.internalNotes), text(patch.internalNotes));
  return rows;
}
