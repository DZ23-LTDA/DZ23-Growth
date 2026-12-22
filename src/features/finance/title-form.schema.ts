/**
 * F3-I1 — valores, contas e validação do formulário de conta a receber e a pagar.
 *
 * A tela guarda o que a pessoa digitou (texto: "350,00", "60"); as contas usam as MESMAS funções de
 * dinheiro do servidor (`backend/shared/src/money.ts` e `rounding.ts`): centavos inteiros, rateio exato
 * pelo maior resto quando os percentuais fecham 100%, percentual avulso pela NBR 5891 (empate → par),
 * parcelas iguais com a sobra na 1ª e vencimento mensal que prende no último dia do mês (31/01 → 28/02 → 31/03).
 * O teste compara com essas funções. Nenhum float participa.
 */
import { addMonthsClamped, MAX_CONSUMER_FINE_BP } from "../../../backend/shared/src/finance";
import { allocateProportionally, applyBp, splitInstallments, sumCents } from "../../../backend/shared/src/money";
import { isValidIsoDate } from "../../../backend/shared/src/recurrence";

import type { CreateDocumentBody, DocumentDraft, FinanceDirection, FinancePaymentMethod, TitleDetailData, UpdateDocumentBody } from "./api";
import { addDaysIso, bpToInput, brl, centsToInput, parseMoneyCents, percentToBp } from "./format";

export const MAX_TITLE_INSTALLMENTS = 360;
export const MAX_ALLOCATION_LINES = 100;

export type AllocationMode = "valor" | "percentual";
export type EveryUnit = "mes" | "quinzena" | "semana" | "dias";

export interface AllocationLine {
  key: string;
  categoryId: string;
  costCenterId: string;
  /** Texto do valor ("200,00"). */
  amount: string;
  /** Texto do percentual ("60", "33,33"). */
  percent: string;
}

export interface InstallmentLine {
  key: string;
  dueDate: string;
  amount: string;
}

export interface TitleFormValues {
  direction: FinanceDirection;
  partyId: string;
  partyName: string;
  /** Tipo da pessoa escolhida (`pf` = pessoa física: multa de consumo até 2%). */
  partyKind: "" | "pf" | "pj" | "estrangeiro";
  description: string;
  documentNumber: string;
  competenceDate: string;
  amount: string;
  split: boolean;
  allocMode: AllocationMode;
  singleCategoryId: string;
  singleCostCenterId: string;
  lines: AllocationLine[];
  paymentMode: "avista" | "parcelado";
  installmentCount: string;
  firstDueDate: string;
  every: EveryUnit;
  everyDays: string;
  customInstallments: boolean;
  installments: InstallmentLine[];
  /** Multa (%) e juros ao mês (%) do título; o padrão vem da empresa. */
  fine: string;
  interest: string;
  /** Desconto (R$ por parcela) para quem pagar até o vencimento. */
  discount: string;
  expectedBankAccountId: string;
  paymentMethod: FinancePaymentMethod | "";
  paidNow: boolean;
  paidOn: string;
  paidBankAccountId: string;
  paidMethod: FinancePaymentMethod;
  notes: string;
}

let lineCounter = 0;
export const newKey = (prefix: string): string => `${prefix}${(lineCounter += 1)}`;

export const emptyAllocationLine = (): AllocationLine => ({ key: newKey("a"), categoryId: "", costCenterId: "", amount: "", percent: "" });

export function emptyTitleForm(direction: FinanceDirection, options: { today: string; fineBp: number; interestMonthlyBp: number }): TitleFormValues {
  return {
    direction,
    partyId: "",
    partyName: "",
    partyKind: "",
    description: "",
    documentNumber: "",
    competenceDate: options.today,
    amount: "",
    split: false,
    allocMode: "valor",
    singleCategoryId: "",
    singleCostCenterId: "",
    lines: [emptyAllocationLine(), emptyAllocationLine()],
    paymentMode: "avista",
    installmentCount: "2",
    firstDueDate: options.today,
    every: "mes",
    everyDays: "30",
    customInstallments: false,
    installments: [],
    fine: bpToInput(options.fineBp),
    interest: bpToInput(options.interestMonthlyBp),
    discount: "",
    expectedBankAccountId: "",
    paymentMethod: "",
    paidNow: false,
    paidOn: options.today,
    paidBankAccountId: "",
    paidMethod: "pix",
    notes: "",
  };
}

/* ------------------------------------------------------------------------------------------------
 * Rateio
 * ---------------------------------------------------------------------------------------------- */

/** Percentual avulso (pontos-base) de um valor: a MESMA regra do servidor (NBR 5891, empate → par). */
export function percentLineCents(totalCents: number, bp: number): number {
  return applyBp(totalCents, bp);
}

/** Soma dos percentuais digitados em pontos-base (texto inválido conta 0). */
export function percentTotalBp(values: Pick<TitleFormValues, "lines">): number {
  return values.lines.reduce((sum, line) => sum + (percentToBp(line.percent) ?? 0), 0);
}

export interface AllocationOut {
  categoryId: string;
  costCenterId?: string;
  amountCents: number;
}

/**
 * Linhas do rateio em centavos. Sem rateio: uma linha com o total. Por valor: o que foi digitado. Por %: se os
 * percentuais fecham 100%, rateio exato pelo maior resto (a soma sempre bate); senão, cada linha pela
 * NBR 5891 e a diferença aparece para a pessoa corrigir.
 */
export function computeAllocations(values: TitleFormValues, totalCents: number): AllocationOut[] {
  const withCenter = (categoryId: string, costCenterId: string, amountCents: number): AllocationOut => ({ categoryId, ...(costCenterId ? { costCenterId } : {}), amountCents });
  if (!values.split) return [withCenter(values.singleCategoryId, values.singleCostCenterId, totalCents)];
  if (values.allocMode === "valor") {
    return values.lines.map((line) => withCenter(line.categoryId, line.costCenterId, parseMoneyCents(line.amount) ?? 0));
  }
  const bps = values.lines.map((line) => percentToBp(line.percent) ?? 0);
  const closes = bps.reduce((sum, bp) => sum + bp, 0) === 10_000 && totalCents > 0;
  const amounts = closes ? allocateProportionally(totalCents, bps) : bps.map((bp) => percentLineCents(totalCents, bp));
  return values.lines.map((line, index) => withCenter(line.categoryId, line.costCenterId, amounts[index] ?? 0));
}

/** Total − soma do rateio (positivo = falta; negativo = sobra). */
export function allocationGapCents(values: TitleFormValues, totalCents: number): number {
  return totalCents - sumCents(computeAllocations(values, totalCents).map((line) => line.amountCents));
}

/* ------------------------------------------------------------------------------------------------
 * Parcelas
 * ---------------------------------------------------------------------------------------------- */

export interface PlannedInstallment {
  dueDate: string;
  amountCents: number;
  discountCents?: number;
  discountUntil?: string;
}

function positiveInt(text: string, max: number): number | null {
  if (!/^\d{1,4}$/u.test(text.trim())) return null;
  const value = Number(text.trim());
  return value >= 1 && value <= max ? value : null;
}

function stepDate(first: string, index: number, every: EveryUnit, everyDays: number): string {
  if (every === "mes") return addMonthsClamped(first, index);
  if (every === "semana") return addDaysIso(first, 7 * index);
  if (every === "quinzena") return addDaysIso(first, 15 * index);
  return addDaysIso(first, everyDays * index);
}

/** Parcelas como vão para o servidor: à vista, geradas (N, 1º vencimento, intervalo) ou editadas uma a uma. */
export function planInstallments(values: TitleFormValues, totalCents: number): PlannedInstallment[] {
  const discountCents = parseMoneyCents(values.discount) ?? 0;
  const withDiscount = (item: PlannedInstallment): PlannedInstallment => (
    discountCents > 0 && discountCents < item.amountCents && isValidIsoDate(item.dueDate)
      ? { ...item, discountCents, discountUntil: item.dueDate }
      : item
  );
  if (values.paymentMode === "avista") return [withDiscount({ dueDate: values.firstDueDate, amountCents: totalCents })];
  if (values.customInstallments) {
    return values.installments.map((line) => withDiscount({ dueDate: line.dueDate, amountCents: parseMoneyCents(line.amount) ?? 0 }));
  }
  const count = positiveInt(values.installmentCount, MAX_TITLE_INSTALLMENTS);
  if (count === null || !isValidIsoDate(values.firstDueDate) || totalCents <= 0) return [];
  // Intervalo inválido: sem plano (a tela mostra o erro de everyDays); nunca 30 dias "no chute".
  const days = values.every === "dias" ? positiveInt(values.everyDays, 366) : 1;
  if (days === null) return [];
  const amounts = splitInstallments(totalCents, count);
  return amounts.map((amountCents, index) => withDiscount({ dueDate: stepDate(values.firstDueDate, index, values.every, days), amountCents }));
}

/** Linhas editáveis a partir do plano automático (ao clicar em "Editar parcelas"). */
export function installmentLinesFrom(plan: readonly PlannedInstallment[]): InstallmentLine[] {
  return plan.map((item) => ({ key: newKey("p"), dueDate: item.dueDate, amount: centsToInput(item.amountCents) }));
}

/** Total − soma das parcelas (positivo = falta; negativo = sobra). */
export function installmentsGapCents(totalCents: number, plan: readonly PlannedInstallment[]): number {
  return totalCents - sumCents(plan.map((item) => item.amountCents));
}

export function gapMessage(gapCents: number): string | null {
  if (gapCents > 0) return `Faltam ${brl(gapCents)} para fechar o total.`;
  if (gapCents < 0) return `Sobram ${brl(-gapCents)} além do total.`;
  return null;
}

/* ------------------------------------------------------------------------------------------------
 * Validação
 * ---------------------------------------------------------------------------------------------- */

export type TitleFormErrors = Record<string, string>;

export interface ValidationContext {
  total: number;
  /** A pessoa escolhida é pessoa física (limite de 2% de multa em conta a receber). */
  consumerParty?: boolean;
}

export const CONSUMER_FINE_MESSAGE = "A multa não pode passar de 2% para cliente pessoa física (Código de Defesa do Consumidor).";

export function validateTitleForm(values: TitleFormValues, context: ValidationContext): TitleFormErrors {
  const errors: TitleFormErrors = {};
  const total = context.total;
  if (!values.description.trim()) errors.description = "Escreva a descrição.";
  if (parseMoneyCents(values.amount) === null || total <= 0) errors.amount = "Informe um valor maior que zero.";
  if (!isValidIsoDate(values.competenceDate)) errors.competenceDate = "Informe a competência.";

  // rateio
  if (!values.split) {
    if (!values.singleCategoryId) errors.singleCategoryId = "Escolha a categoria.";
  } else {
    values.lines.forEach((line, index) => {
      if (!line.categoryId) errors[`lines.${index}.categoryId`] = "Escolha a categoria.";
    });
    if (values.lines.length < 2) errors.allocations = "Para dividir, use pelo menos duas linhas.";
    else if (values.allocMode === "percentual") {
      const bp = percentTotalBp(values);
      if (values.lines.some((line) => percentToBp(line.percent) === null)) errors.allocations = "Confira os percentuais: use números de 0 a 100.";
      else if (bp !== 10_000) errors.allocations = bp < 10_000 ? `Faltam ${bpToInput(10_000 - bp)}% para fechar 100%.` : `Passou ${bpToInput(bp - 10_000)}% de 100%.`;
    } else if (total > 0) {
      // Linha em branco ou ilegível nunca vira R$ 0,00 em silêncio.
      values.lines.forEach((line, index) => {
        const cents = parseMoneyCents(line.amount);
        if (cents === null || cents <= 0) errors[`lines.${index}.amount`] = "Informe o valor ou remova a linha.";
      });
      const gap = gapMessage(allocationGapCents(values, total));
      if (gap) errors.allocations = gap.replace("para fechar o total", "no rateio");
    }
  }

  // parcelas
  const parcelado = values.paymentMode === "parcelado";
  if (!parcelado || !values.customInstallments) {
    if (!isValidIsoDate(values.firstDueDate)) errors.firstDueDate = parcelado ? "Informe o 1º vencimento." : "Informe o vencimento.";
  }
  if (parcelado && !values.customInstallments && positiveInt(values.installmentCount, MAX_TITLE_INSTALLMENTS) === null) {
    errors.installmentCount = `Use de 1 a ${MAX_TITLE_INSTALLMENTS} parcelas.`;
  }
  if (parcelado && !values.customInstallments && values.every === "dias" && positiveInt(values.everyDays, 366) === null) {
    errors.everyDays = "Informe de quantos em quantos dias (de 1 a 366).";
  }
  if (parcelado && values.customInstallments) {
    values.installments.forEach((line, index) => {
      if (!isValidIsoDate(line.dueDate)) errors[`installments.${index}.dueDate`] = "Informe o vencimento.";
      const cents = parseMoneyCents(line.amount);
      if (cents === null || cents <= 0) errors[`installments.${index}.amount`] = "Informe um valor maior que zero.";
    });
    const gap = gapMessage(installmentsGapCents(total, planInstallments(values, total)));
    if (gap && total > 0) errors.installments = gap;
  }

  // multa, juros e desconto
  const fineBp = percentToBp(values.fine);
  const interestBp = percentToBp(values.interest);
  if (fineBp === null || fineBp > 1000) errors.fine = "Multa: use de 0 a 10%.";
  else if (values.direction === "receber" && context.consumerParty && fineBp > MAX_CONSUMER_FINE_BP) errors.fine = CONSUMER_FINE_MESSAGE;
  if (interestBp === null || interestBp > 1000) errors.interest = "Juros: use de 0 a 10% ao mês.";
  if (parseMoneyCents(values.discount) === null) errors.discount = "Desconto: informe um valor em reais.";

  // já está pago
  if (values.paidNow) {
    if (!values.paidBankAccountId) errors.paidBankAccountId = "Escolha a conta em que foi pago.";
    if (!isValidIsoDate(values.paidOn)) errors.paidOn = "Informe a data do pagamento.";
  }
  return errors;
}

/* ------------------------------------------------------------------------------------------------
 * Corpo do pedido
 * ---------------------------------------------------------------------------------------------- */

/** Corpo do `POST /api/finance/documents`: centavos inteiros, pontos-base e a chave de idempotência. */
export function toCreateBody(values: TitleFormValues, idempotencyKey: string): CreateDocumentBody {
  const total = parseMoneyCents(values.amount) ?? 0;
  const notes = values.notes.trim();
  const documentNumber = values.documentNumber.trim();
  return {
    idempotencyKey,
    direction: values.direction,
    ...(values.partyId ? { partyId: values.partyId } : {}),
    description: values.description.trim(),
    ...(documentNumber ? { documentNumber } : {}),
    competenceDate: values.competenceDate,
    allocations: computeAllocations(values, total),
    installments: planInstallments(values, total),
    fineBp: percentToBp(values.fine) ?? 0,
    interestMonthlyBp: percentToBp(values.interest) ?? 0,
    ...(values.expectedBankAccountId ? { expectedBankAccountId: values.expectedBankAccountId } : {}),
    ...(values.paymentMethod ? { paymentMethod: values.paymentMethod } : {}),
    ...(notes ? { notes } : {}),
    ...(values.paidNow ? { settleNow: { paidOn: values.paidOn, bankAccountId: values.paidBankAccountId, method: values.paidMethod } } : {}),
  };
}

/** Título que já teve pagamento: rateio e competência não mudam mais (o servidor responde 409). */
export function hasMovement(detail: TitleDetailData): boolean {
  return detail.settlements.length > 0;
}

/** Edição: o que a pessoa pode mudar depende da origem e do movimento. Valor e parcelas não mudam aqui. */
export function canEditStructure(detail: TitleDetailData): boolean {
  return !detail.locked && !hasMovement(detail) && detail.document.status === "ativo";
}

export function formFromDetail(detail: TitleDetailData, options: { today: string; partyName?: string }): TitleFormValues {
  const doc = detail.document;
  const base = emptyTitleForm(doc.direction, { today: options.today, fineBp: doc.fineBp, interestMonthlyBp: doc.interestMonthlyBp });
  const lines = detail.allocations.map((allocation) => ({
    key: newKey("a"), categoryId: allocation.categoryId, costCenterId: allocation.costCenterId ?? "", amount: centsToInput(allocation.amountCents), percent: "",
  }));
  return {
    ...base,
    partyId: doc.partyId ?? "",
    partyName: options.partyName ?? "",
    description: doc.description,
    documentNumber: doc.documentNumber ?? "",
    competenceDate: doc.competenceDate,
    amount: centsToInput(doc.totalCents),
    split: lines.length > 1,
    singleCategoryId: lines.length === 1 ? lines[0]!.categoryId : "",
    singleCostCenterId: lines.length === 1 ? lines[0]!.costCenterId : "",
    lines: lines.length > 1 ? lines : base.lines,
    notes: doc.notes ?? "",
  };
}

/** Corpo do PATCH: só o que mudou e só o que o título deixa mudar. */
export function toPatchBody(values: TitleFormValues, detail: TitleDetailData): UpdateDocumentBody {
  const doc = detail.document;
  const body: UpdateDocumentBody = {
    description: values.description.trim(),
    documentNumber: values.documentNumber.trim() || null,
    notes: values.notes.trim() || null,
  };
  if (canEditStructure(detail)) {
    if (values.competenceDate !== doc.competenceDate) body.competenceDate = values.competenceDate;
    const next = computeAllocations(values, doc.totalCents);
    const before = detail.allocations.map((line) => `${line.categoryId}|${line.costCenterId ?? ""}|${line.amountCents}`);
    const after = next.map((line) => `${line.categoryId}|${line.costCenterId ?? ""}|${line.amountCents}`);
    if (before.join(";") !== after.join(";")) body.allocations = next;
  }
  return body;
}

/** "Salvar e criar outro igual": o rascunho do servidor (`/clone`) volta para o formulário. */
export function formFromDraft(draft: DocumentDraft, options: { today: string; partyName: string }): TitleFormValues {
  const base = emptyTitleForm(draft.direction, { today: options.today, fineBp: draft.fineBp, interestMonthlyBp: draft.interestMonthlyBp });
  const total = sumCents(draft.allocations.map((line) => line.amountCents));
  const lines = draft.allocations.map((line) => ({
    key: newKey("a"), categoryId: line.categoryId, costCenterId: line.costCenterId ?? "", amount: centsToInput(line.amountCents), percent: "",
  }));
  const several = draft.installments.length > 1;
  return {
    ...base,
    partyId: draft.partyId ?? "",
    partyName: options.partyName,
    description: draft.description,
    documentNumber: draft.documentNumber ?? "",
    competenceDate: draft.competenceDate,
    amount: centsToInput(total),
    split: lines.length > 1,
    singleCategoryId: lines.length === 1 ? lines[0]!.categoryId : "",
    singleCostCenterId: lines.length === 1 ? lines[0]!.costCenterId : "",
    lines: lines.length > 1 ? lines : base.lines,
    paymentMode: several ? "parcelado" : "avista",
    installmentCount: String(draft.installments.length),
    firstDueDate: draft.installments[0]?.dueDate ?? options.today,
    customInstallments: several,
    installments: several ? draft.installments.map((item) => ({ key: newKey("p"), dueDate: item.dueDate, amount: centsToInput(item.amountCents) })) : [],
    expectedBankAccountId: draft.expectedBankAccountId ?? "",
    paymentMethod: draft.paymentMethod ?? "",
    notes: draft.notes ?? "",
  };
}

/** Campos de data que nascem com o "hoje" da empresa (FUSO-TELAS): seguem a virada do dia enquanto a pessoa não mexe. */
export const TITLE_SEEDED_DAYS = ["competenceDate", "firstDueDate", "paidOn"] as const satisfies readonly (keyof TitleFormValues)[];

/**
 * FUSO-TELAS: na hora de salvar, o dia vem do relógio da empresa neste instante. Se a tela abriu ontem e o temporizador do dia
 * ainda não rodou, o campo que continua no dia da tela (`from`) passa para o dia de agora (`to`). Campo que a pessoa mudou
 * ou apagou fica como está. Sem dia de agora (fuso sem leitura) devolve os mesmos valores.
 */
export function reseedDays(values: TitleFormValues, from: string, to: string, keys: readonly (keyof TitleFormValues)[] = TITLE_SEEDED_DAYS): TitleFormValues {
  if (!from || !to || from === to) return values;
  let next = values;
  for (const key of keys) if (values[key] === from) next = { ...next, [key]: to };
  return next;
}
