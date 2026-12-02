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
import { makeIdempotencyKey } from "@/lib/idempotency";

import type { SalesDocument } from "../../../backend/shared/src/sales";
import type { SalesDocumentPatch } from "./api";
import {
  automaticInstallments,
  centsToInput,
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

/** Documento gravado → valores do formulário (o tipo fica travado na edição). */
export function formFromDocument(doc: SalesDocument, partyName: string): SalesFormValues {
  const base = emptySalesForm(doc.kind === "orcamento" ? "orcamento" : "venda", { today: doc.issueDate });
  const installments = [...doc.installments].sort((a, b) => a.number - b.number);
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
    const automatic = automaticInstallments(values, doc.totals.totalCents);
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
