/**
 * F2-G3 — valores, contas e validação do formulário único (orçamento, venda e venda recorrente).
 *
 * A tela guarda o que a pessoa digitou (texto: "29,90", "0,5"); as contas usam as MESMAS funções de
 * dinheiro do servidor (`backend/shared/src/money.ts`, F2-A3), em centavos inteiros e sem float:
 * linha = quantidade × preço (meio para cima) − desconto da linha; desconto do documento em R$ ou %
 * sobre a soma das linhas (nunca acima dela), rateado pelo maior resto; total = itens − desconto +
 * frete + outros; parcelas iguais com a sobra na 1ª. O teste compara com `computeTotals` (F2-C2).
 */
import {
  allocateProportionally,
  applyBp,
  formatBRL as formatCents,
  MAX_MONEY_CENTS,
  multiplyQuantity,
  splitInstallments,
  toCents,
} from "../../../backend/shared/src/money";
import { billingDates, type BillingFrequency } from "../../../backend/shared/src/recurrence";
import { SALES_LIMITS, type PaymentMethod, type SalesInstallment, type SalesTotals } from "../../../backend/shared/src/sales";

import type { ContractBody, SalesDocumentBody } from "./api";

export type SalesFormKind = "orcamento" | "venda" | "recorrente";

export const KIND_LABELS: Record<SalesFormKind, { tab: string; title: string; one: string }> = {
  orcamento: { tab: "Orçamento", title: "Novo orçamento", one: "Orçamento" },
  venda: { tab: "Venda", title: "Nova venda", one: "Venda" },
  recorrente: { tab: "Venda recorrente", title: "Nova venda recorrente", one: "Contrato" },
};

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  pix: "Pix",
  boleto: "Boleto",
  cartao_credito: "Cartão de crédito",
  cartao_debito: "Cartão de débito",
  dinheiro: "Dinheiro",
  transferencia: "Transferência",
  a_combinar: "A combinar",
  outro: "Outro",
  pix_automatico: "Pix Automático",
};

export const FREQUENCY_LABELS: Record<BillingFrequency, string> = {
  mensal: "Mensal",
  bimestral: "Bimestral",
  trimestral: "Trimestral",
  semestral: "Semestral",
  anual: "Anual",
};

export const ADJUSTMENT_INDEX_LABELS = { ipca: "IPCA", igpm: "IGP-M", inpc: "INPC" } as const;
export type AdjustmentIndexOption = keyof typeof ADJUSTMENT_INDEX_LABELS;

export interface ItemLine {
  /** Chave estável da linha na tela (não vai ao servidor). */
  key: string;
  itemId: string;
  variantId: string;
  description: string;
  quantity: string;
  unitPrice: string;
  discount: string;
  /** Custo unitário do cadastro (só mostrado a quem tem products.edit). */
  costCents?: number;
  /** Tipo do item no catálogo: serviço sai em NFS-e, o resto em NF-e. */
  type?: "produto" | "servico" | "kit";
  /** De onde veio o preço (lista_item, lista_percentual, variacao, item; "manual" = digitado). */
  priceSource?: string;
  /** Tabela de preço que deu o preço da linha. */
  priceListUsed?: string;
}

export interface InstallmentLine {
  key: string;
  dueDate: string;
  amount: string;
  method: PaymentMethod;
}

export interface RecurrenceValues {
  frequency: BillingFrequency;
  dayOfMonth: string;
  startDate: string;
  endMode: "sem_fim" | "ate_data" | "n_vezes";
  endDate: string;
  endCount: string;
  adjustmentMode: "nenhum" | "indice" | "percentual_fixo";
  adjustmentIndex: AdjustmentIndexOption;
  adjustmentPercent: string;
  adjustmentMonth: string;
  /** Ativar ao salvar (começa a gerar cobranças); desligado, fica em rascunho. */
  activateNow: boolean;
}

export interface SalesFormValues {
  kind: SalesFormKind;
  partyId: string;
  partyName: string;
  issueDate: string;
  salespersonId: string;
  priceListId: string;
  financeCategoryId: string;
  costCenterId: string;
  items: ItemLine[];
  /** R27: os serviços que a pessoa separou para a segunda venda, aberta quando esta for salva. */
  later?: ItemLine[];
  discountType: "valor" | "percentual";
  discountValue: string;
  freight: string;
  otherCosts: string;
  paymentMode: "avista" | "parcelado";
  installmentCount: string;
  firstDueDate: string;
  intervalDays: string;
  method: PaymentMethod;
  customInstallments: boolean;
  installments: InstallmentLine[];
  validUntil: string;
  notes: string;
  internalNotes: string;
  fiscalOperationNature: string;
  fiscalNotes: string;
  recurrence: RecurrenceValues;
}

/**
 * R27: a venda com mercadoria e serviço separada em duas. A mercadoria fica (com frete e outros custos); o serviço vai para `later`.
 * `null` quando dividir pede uma decisão da pessoa: desconto em reais no total, parcelas digitadas à mão ou item sem tipo conhecido.
 */
export function splitByNote(values: SalesFormValues): Pick<SalesFormValues, "items" | "later"> | null {
  if (values.kind === "recorrente" || values.customInstallments || values.items.some((line) => line.type === undefined)) return null;
  if (values.discountType === "valor" && (parseMoneyCents(values.discountValue) ?? 0) > 0) return null;
  const later = values.items.filter((line) => line.type === "servico");
  if (later.length === 0 || later.length === values.items.length) return null;
  return { items: values.items.filter((line) => line.type !== "servico"), later };
}

export function emptySalesForm(kind: SalesFormKind, options: { today: string }): SalesFormValues {
  return {
    kind,
    partyId: "",
    partyName: "",
    issueDate: options.today,
    salespersonId: "",
    priceListId: "",
    financeCategoryId: "",
    costCenterId: "",
    items: [],
    discountType: "valor",
    discountValue: "",
    freight: "",
    otherCosts: "",
    paymentMode: "avista",
    installmentCount: "1",
    firstDueDate: options.today,
    intervalDays: "30",
    method: "pix",
    customInstallments: false,
    installments: [],
    validUntil: "",
    notes: "",
    internalNotes: "",
    fiscalOperationNature: "",
    fiscalNotes: "",
    recurrence: {
      frequency: "mensal",
      dayOfMonth: "",
      startDate: options.today,
      endMode: "sem_fim",
      endDate: "",
      endCount: "",
      adjustmentMode: "nenhum",
      adjustmentIndex: "ipca",
      adjustmentPercent: "",
      adjustmentMonth: "",
      activateNow: true,
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Leitura do que foi digitado
 * ---------------------------------------------------------------------------------------------- */

/** "1.234,56" / "R$ 29,90" → centavos; vazio = 0; inválido, negativo ou com 3 casas = null. */
export function parseMoneyCents(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  try {
    const cents = toCents(trimmed);
    return cents < 0 || cents > MAX_MONEY_CENTS ? null : cents;
  } catch {
    return null;
  }
}

/** "0,5" → "0.5"; "2" → "2". Maior que zero, até 4 casas; senão null. */
export function parseQuantity(text: string): string | null {
  const raw = text.trim().replace(",", ".");
  if (!/^\d{1,10}(?:\.\d{1,4})?$/u.test(raw) || !/[1-9]/u.test(raw)) return null;
  const [integer = "0", decimals = ""] = raw.split(".");
  const whole = integer.replace(/^0+(?=\d)/u, "");
  const trimmed = decimals.replace(/0+$/u, "");
  return trimmed ? `${whole}.${trimmed}` : whole;
}

/** "10" → 1000; "5,25" → 525 (pontos-base). Fora de 0 a 100 %, ou com mais de 2 casas: null. */
export function percentToBp(text: string): number | null {
  const raw = text.trim().replace(",", ".");
  if (!raw) return 0;
  if (!/^\d{1,3}(?:\.\d{1,2})?$/u.test(raw)) return null;
  const [integer = "0", decimals = ""] = raw.split(".");
  const bp = Number(integer) * 100 + Number(decimals.padEnd(2, "0"));
  return bp > 10_000 ? null : bp;
}

/** Centavos → texto do campo ("1.234,56"). */
export function centsToInput(cents: number): string {
  return formatCents(cents).replace(/^-?R\$\s/u, "");
}

/** Centavos → "R$ 1.234,56". */
export function brl(cents: number): string {
  return formatCents(cents);
}

/** Quantidade canônica ("0.5") → como aparece no campo ("0,5"). */
export function quantityToInput(quantity: string): string {
  return quantity.replace(".", ",");
}

/* ------------------------------------------------------------------------------------------------
 * Contas
 * ---------------------------------------------------------------------------------------------- */

export interface FormLine {
  grossCents: number;
  discountCents: number;
  lineTotalCents: number;
  allocatedDiscountCents: number;
  /** A linha tem quantidade, preço e desconto legíveis e não negativos. */
  valid: boolean;
}

export interface FormTotals {
  lines: FormLine[];
  totals: SalesTotals;
  /** Desconto do documento: centavos pedidos (antes de conferir o teto). */
  requestedDiscountCents: number;
  /** Desconto do documento em pontos-base sobre os itens (para a alçada). */
  discountBp: number;
  /** O desconto pedido passa da soma dos itens (ou de 100 %) ou não é legível. */
  discountInvalid: boolean;
}

function lineOf(item: ItemLine): Omit<FormLine, "allocatedDiscountCents"> {
  const unit = parseMoneyCents(item.unitPrice);
  const quantity = parseQuantity(item.quantity);
  const discount = parseMoneyCents(item.discount);
  if (unit === null || quantity === null || discount === null) {
    return { grossCents: 0, discountCents: 0, lineTotalCents: 0, valid: false };
  }
  const grossCents = multiplyQuantity(unit, quantity);
  const lineTotalCents = grossCents - discount;
  if (lineTotalCents < 0) return { grossCents, discountCents: discount, lineTotalCents: 0, valid: false };
  return { grossCents, discountCents: discount, lineTotalCents, valid: true };
}

export function computeFormTotals(values: Pick<SalesFormValues, "items" | "discountType" | "discountValue" | "freight" | "otherCosts">): FormTotals {
  const raw = values.items.map(lineOf);
  const itemsCents = raw.reduce((sum, line) => sum + line.lineTotalCents, 0);
  let requestedDiscountCents = 0;
  let discountInvalid = false;
  if (values.discountType === "percentual") {
    const bp = percentToBp(values.discountValue);
    if (bp === null) discountInvalid = true;
    else requestedDiscountCents = applyBp(itemsCents, bp);
  } else {
    const cents = parseMoneyCents(values.discountValue);
    if (cents === null) discountInvalid = true;
    else requestedDiscountCents = cents;
  }
  if (requestedDiscountCents > itemsCents) discountInvalid = true;
  const discountCents = discountInvalid ? 0 : requestedDiscountCents;
  const allocated = itemsCents > 0 ? allocateProportionally(discountCents, raw.map((line) => line.lineTotalCents)) : raw.map(() => 0);
  const freightCents = parseMoneyCents(values.freight) ?? 0;
  const otherCostsCents = parseMoneyCents(values.otherCosts) ?? 0;
  const discountBp = itemsCents > 0 ? Math.ceil((discountCents * 10_000) / itemsCents) : 0;
  return {
    lines: raw.map((line, index) => ({ ...line, allocatedDiscountCents: allocated[index] ?? 0 })),
    totals: {
      itemsCents,
      discountCents,
      freightCents,
      otherCostsCents,
      totalCents: itemsCents - discountCents + freightCents + otherCostsCents,
    },
    requestedDiscountCents,
    discountBp,
    discountInvalid,
  };
}

/** Soma dias corridos a `AAAA-MM-DD` (calendário UTC, sem fuso), como o servidor. */
export function addDaysIso(date: string, days: number): string {
  const time = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(time)) return date;
  return new Date(time + days * 86_400_000).toISOString().slice(0, 10);
}

/** "2027-01-10" → "10/01/2027". */
export function dateBr(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : date;
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  return new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

function positiveInt(text: string, max: number): number | null {
  if (!/^\d{1,4}$/u.test(text.trim())) return null;
  const value = Number(text.trim());
  return value >= 1 && value <= max ? value : null;
}

/** Parcelas automáticas (iguais, sobra na 1ª) a partir do número, 1º vencimento e intervalo. */
export function automaticInstallments(values: SalesFormValues, totalCents: number): SalesInstallment[] {
  const count = values.paymentMode === "avista" ? 1 : positiveInt(values.installmentCount, SALES_LIMITS.maxInstallments) ?? 1;
  const interval = Number(values.intervalDays.trim() || "30");
  const intervalDays = Number.isInteger(interval) && interval >= 0 && interval <= SALES_LIMITS.maxIntervalDays ? interval : 30;
  const first = isIsoDate(values.firstDueDate) ? values.firstDueDate : values.issueDate;
  const amounts = splitInstallments(Math.max(0, totalCents), count);
  return amounts.map((amountCents, index) => ({
    number: index + 1,
    dueDate: addDaysIso(first, index * intervalDays),
    amountCents,
    method: values.method,
  }));
}

/** Parcelas que vão para o servidor: as editadas à mão ou as automáticas. */
export function planInstallments(values: SalesFormValues, totalCents: number): SalesInstallment[] {
  if (values.paymentMode === "parcelado" && values.customInstallments && values.installments.length > 0) {
    return values.installments.map((line, index) => ({
      number: index + 1,
      dueDate: line.dueDate,
      amountCents: parseMoneyCents(line.amount) ?? 0,
      method: line.method,
    }));
  }
  return automaticInstallments(values, totalCents);
}

/** Parcelas automáticas viradas linhas editáveis ("Editar parcelas"). */
export function installmentLinesFrom(installments: readonly SalesInstallment[]): InstallmentLine[] {
  return installments.map((installment) => ({
    key: `parcela-${installment.number}`,
    dueDate: installment.dueDate,
    amount: centsToInput(installment.amountCents),
    method: installment.method,
  }));
}

/** Total − soma das parcelas (positivo = falta; negativo = sobra). */
export function installmentsGapCents(totalCents: number, installments: readonly SalesInstallment[]): number {
  return totalCents - installments.reduce((sum, installment) => sum + installment.amountCents, 0);
}

export function gapMessage(gapCents: number): string | null {
  if (gapCents > 0) return `Faltam ${brl(gapCents)} para fechar o total.`;
  if (gapCents < 0) return `Sobram ${brl(-gapCents)} além do total.`;
  return null;
}

/** Valor de uma cobrança do contrato (itens − desconto; sem frete). */
export function contractAmountCents(values: SalesFormValues): number {
  const totals = computeFormTotals({ ...values, freight: "", otherCosts: "" });
  return totals.totals.totalCents;
}

export interface RecurrencePreviewEntry {
  dueDate: string;
  amountCents: number;
}

/** Próximas cobranças (mesma regra de calendário do servidor, `billingDates` da F2-D1). */
export function recurrencePreview(values: SalesFormValues, count: number): RecurrencePreviewEntry[] {
  const r = values.recurrence;
  const day = positiveInt(r.dayOfMonth, 31);
  if (day === null || !isIsoDate(r.startDate)) return [];
  const end = contractEnd(r);
  if (!end) return [];
  try {
    const amountCents = contractAmountCents(values);
    return billingDates({ startDate: r.startDate, dayOfMonth: day, frequency: r.frequency, end, alreadyGenerated: 0 }, r.startDate, count)
      .map((dueDate) => ({ dueDate, amountCents }));
  } catch {
    return [];
  }
}

function contractEnd(r: RecurrenceValues): { mode: "sem_fim" } | { mode: "ate_data"; date: string } | { mode: "n_vezes"; count: number } | null {
  if (r.endMode === "sem_fim") return { mode: "sem_fim" };
  if (r.endMode === "ate_data") return isIsoDate(r.endDate) && r.endDate >= r.startDate ? { mode: "ate_data", date: r.endDate } : null;
  const count = positiveInt(r.endCount, 1000);
  return count === null ? null : { mode: "n_vezes", count };
}

/* ------------------------------------------------------------------------------------------------
 * Validação (mesmas regras do servidor; ele confere de novo)
 * ---------------------------------------------------------------------------------------------- */

export type SalesFormErrors = Record<string, string>;

export function validateSalesForm(values: SalesFormValues, totals: FormTotals): SalesFormErrors {
  const errors: SalesFormErrors = {};
  if (!values.partyId) errors.partyId = "Escolha o cliente.";
  if (values.kind !== "recorrente" && !isIsoDate(values.issueDate)) errors.issueDate = "Data no formato dd/mm/aaaa.";
  if (values.items.length === 0) errors.items = "Inclua pelo menos um item.";
  if (values.items.length > SALES_LIMITS.maxItems) errors.items = "Até 1.000 itens por documento.";
  values.items.forEach((item, index) => {
    if (!item.itemId) errors[`items.${index}.item`] = "Escolha o item do catálogo.";
    if (parseQuantity(item.quantity) === null) errors[`items.${index}.quantity`] = "Quantidade maior que zero, até 4 casas.";
    if (parseMoneyCents(item.unitPrice) === null) errors[`items.${index}.unitPrice`] = "Preço em reais, ex.: 29,90.";
    const line = totals.lines[index];
    if (parseMoneyCents(item.discount) === null) errors[`items.${index}.discount`] = "Desconto em reais, ex.: 5,00.";
    else if (line && !line.valid && parseQuantity(item.quantity) !== null && parseMoneyCents(item.unitPrice) !== null) {
      errors[`items.${index}.discount`] = "O desconto da linha passa de quantidade × preço.";
    }
  });
  if (totals.discountInvalid) {
    errors.discount = values.discountType === "percentual" && percentToBp(values.discountValue) === null
      ? "Percentual de 0 a 100, até 2 casas."
      : "O desconto não pode passar do valor dos itens.";
  }
  if (values.kind !== "recorrente") {
    if (parseMoneyCents(values.freight) === null) errors.freight = "Frete em reais, ex.: 15,00.";
    if (parseMoneyCents(values.otherCosts) === null) errors.otherCosts = "Valor em reais, ex.: 5,00.";
    if (values.kind === "orcamento" && values.validUntil && (!isIsoDate(values.validUntil) || values.validUntil < values.issueDate)) {
      errors.validUntil = "A validade não pode vir antes da emissão.";
    }
    if (values.paymentMode === "parcelado") {
      if (positiveInt(values.installmentCount, SALES_LIMITS.maxInstallments) === null) errors.installmentCount = "De 1 a 120 parcelas.";
      if (!isIsoDate(values.firstDueDate)) errors.firstDueDate = "Data do 1º vencimento.";
      const interval = values.intervalDays.trim();
      if (!/^\d{1,3}$/u.test(interval) || Number(interval) > SALES_LIMITS.maxIntervalDays) errors.intervalDays = "Intervalo de 0 a 365 dias.";
      if (values.customInstallments) {
        values.installments.forEach((line, index) => {
          if (parseMoneyCents(line.amount) === null) errors[`installments.${index}.amount`] = "Valor em reais, ex.: 14,50.";
          if (!isIsoDate(line.dueDate)) errors[`installments.${index}.dueDate`] = "Data de vencimento.";
        });
        const gap = gapMessage(installmentsGapCents(totals.totals.totalCents, planInstallments(values, totals.totals.totalCents)));
        if (gap) errors.installments = gap;
      }
    }
  } else {
    const r = values.recurrence;
    if (positiveInt(r.dayOfMonth, 31) === null) errors["recurrence.dayOfMonth"] = "Dia de vencimento de 1 a 31.";
    if (!isIsoDate(r.startDate)) errors["recurrence.startDate"] = "Data de início.";
    if (r.endMode === "ate_data") {
      if (!isIsoDate(r.endDate)) errors["recurrence.endDate"] = "Data do fim.";
      else if (isIsoDate(r.startDate) && r.endDate < r.startDate) errors["recurrence.endDate"] = "O fim não pode vir antes do início.";
    }
    if (r.endMode === "n_vezes" && positiveInt(r.endCount, 1000) === null) errors["recurrence.endCount"] = "De 1 a 1.000 cobranças.";
    if (r.adjustmentMode !== "nenhum" && positiveInt(r.adjustmentMonth, 12) === null) errors["recurrence.adjustmentMonth"] = "Escolha o mês do reajuste.";
    if (r.adjustmentMode === "percentual_fixo" && (r.adjustmentPercent.trim() === "" || percentToBp(r.adjustmentPercent) === null)) {
      errors["recurrence.adjustmentPercent"] = "Percentual de 0 a 100.";
    }
  }
  return errors;
}

/* ------------------------------------------------------------------------------------------------
 * Corpo para a API
 * ---------------------------------------------------------------------------------------------- */

function optional<T extends Record<string, unknown>>(entries: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== "" && value !== undefined && value !== null) out[key] = value;
  }
  return out as Partial<T>;
}

function itemsBody(values: SalesFormValues) {
  return values.items.map((item) => {
    const discountCents = parseMoneyCents(item.discount) ?? 0;
    return {
      itemId: item.itemId,
      ...(item.variantId ? { variantId: item.variantId } : {}),
      ...(item.description.trim() ? { description: item.description.trim().slice(0, SALES_LIMITS.maxDescriptionLength) } : {}),
      quantity: parseQuantity(item.quantity) ?? item.quantity,
      unitPriceCents: parseMoneyCents(item.unitPrice) ?? 0,
      ...(discountCents > 0 ? { discountCents } : {}),
    };
  });
}

function discountBody(values: SalesFormValues) {
  if (values.discountType === "percentual") {
    const bp = percentToBp(values.discountValue) ?? 0;
    return bp > 0 ? { type: "percentual" as const, value: bp } : undefined;
  }
  const cents = parseMoneyCents(values.discountValue) ?? 0;
  return cents > 0 ? { type: "valor" as const, value: cents } : undefined;
}

/**
 * FUSO-TELAS: dia que a tela sugeriu (o "hoje" da empresa) e que a pessoa não mexeu. Na hora de salvar vale o dia do relógio da
 * empresa NESTE instante: o campo que ainda está no dia da tela (`from`) passa para o dia de agora (`to`). Campo que a pessoa
 * mudou ou apagou fica como está. Sem dia de agora (fuso sem leitura) devolve os mesmos valores.
 */
export function reseedSalesDays(values: SalesFormValues, from: string, to: string): SalesFormValues {
  if (!from || !to || from === to) return values;
  let next = values;
  if (values.issueDate === from) next = { ...next, issueDate: to };
  if (values.firstDueDate === from) next = { ...next, firstDueDate: to };
  if (values.recurrence.startDate === from) next = { ...next, recurrence: { ...next.recurrence, startDate: to } };
  return next;
}

/**
 * Corpo do POST /api/sales/documents (sem a chave de idempotência). `issueDate: "empresa"` (FUSO-TELAS): a pessoa não escolheu
 * outro dia, então a emissão NÃO vai no corpo e o servidor usa o dia da empresa. A validade em branco continua saindo da data que
 * a tela mostra (é a que a pessoa viu na dica "vale N dias, até …").
 */
export function toSalesDocumentBody(values: SalesFormValues, totals: FormTotals, options: { defaultValidityDays?: number; issueDate?: "informada" | "empresa" } = {}): SalesDocumentBody {
  const kind = values.kind === "orcamento" ? "orcamento" : "venda";
  const serverFills = options.issueDate === "empresa";
  let validUntil = values.validUntil;
  if (kind === "orcamento" && !validUntil && options.defaultValidityDays) validUntil = addDaysIso(values.issueDate, options.defaultValidityDays);
  const discount = discountBody(values);
  const freightCents = parseMoneyCents(values.freight) ?? 0;
  const otherCostsCents = parseMoneyCents(values.otherCosts) ?? 0;
  return {
    kind,
    partyId: values.partyId,
    ...(serverFills ? {} : { issueDate: values.issueDate }),
    ...optional({
      salespersonId: values.salespersonId,
      priceListId: values.priceListId,
      financeCategoryId: values.financeCategoryId,
      costCenterId: values.costCenterId,
      validUntil: kind === "orcamento" ? validUntil : "",
      notes: values.notes.trim(),
      internalNotes: values.internalNotes.trim(),
      fiscalOperationNature: values.fiscalOperationNature.trim(),
      fiscalNotes: values.fiscalNotes.trim(),
    }),
    items: itemsBody(values),
    ...(discount ? { discount } : {}),
    ...(freightCents > 0 ? { freightCents } : {}),
    ...(otherCostsCents > 0 ? { otherCostsCents } : {}),
    installments: planInstallments(values, totals.totals.totalCents),
  };
}

/** Corpo do POST /api/sales/contracts (sem a chave de idempotência). */
export function toContractBody(values: SalesFormValues): ContractBody {
  const r = values.recurrence;
  const discount = discountBody(values);
  const end = contractEnd(r) ?? { mode: "sem_fim" as const };
  const month = positiveInt(r.adjustmentMonth, 12) ?? 1;
  let adjustment: ContractBody["adjustment"] = null;
  if (r.adjustmentMode === "indice") adjustment = { mode: "indice", index: r.adjustmentIndex, month };
  if (r.adjustmentMode === "percentual_fixo") adjustment = { mode: "percentual_fixo", percentBp: percentToBp(r.adjustmentPercent) ?? 0, month };
  const day = positiveInt(r.dayOfMonth, 31);
  return {
    partyId: values.partyId,
    ...optional({
      salespersonId: values.salespersonId,
      financeCategoryId: values.financeCategoryId,
      costCenterId: values.costCenterId,
      notes: values.notes.trim(),
    }),
    items: itemsBody(values),
    ...(discount ? { discount } : {}),
    billing: {
      frequency: r.frequency,
      ...(day !== null ? { dayOfMonth: day } : {}),
      startDate: r.startDate,
      end,
      paymentMethod: values.method,
    },
    adjustment,
  };
}
