/**
 * Pure credit / loan calculation utilities. No I/O, no React.
 * All rates are decimal monthly (0.02 = 2% a.m.).
 */

export type InterestType = "simples" | "composto" | "price" | "sac";
export type Periodicity = "mensal" | "quinzenal" | "semanal";

export interface InstallmentRow {
  index: number;
  dueDate: string; // ISO date
  amortization: number;
  interest: number;
  principal: number; // remaining after this row
  payment: number;
}

export interface AmortizationSchedule {
  rows: InstallmentRow[];
  totalInterest: number;
  totalPaid: number;
  installmentValue: number; // average
  cet: number; // decimal monthly
}

export interface SimulationInput {
  amount: number;
  rateMonthly: number; // decimal
  installments: number;
  firstDueDate: string; // ISO
  type: InterestType;
  periodicity?: Periodicity;
  downPayment?: number;
  iof?: number;
  adminFee?: number;
}

const round = (n: number) => Math.round(n * 100) / 100;

/**
 * Must stay byte-for-byte equivalent to addPeriods in
 * backend/api/src/credit/credit-calculations.ts. The borrower approves the
 * schedule this file renders, and the backend recomputes it from scratch when
 * the contract, the instalments, the receivables and the confissão de dívida
 * are generated. Any disagreement is a signed document with dates the customer
 * never saw; credit-calculations-agreement.test.ts fails the build on one.
 *
 * This used to parse the date as UTC and then do the arithmetic in local time.
 * In America/Sao_Paulo "2026-01-01" is already 31 December at 21:00 locally, so
 * the month arithmetic started a day behind and overflowed: +2 months landed on
 * 4 March against the backend's 1 March. 78 of 1728 sampled dates disagreed.
 */
function addPeriods(iso: string, n: number, p: Periodicity = "mensal"): string {
  // Anchored at midday UTC so no timezone can shift the calendar day.
  const d = new Date(`${iso}T12:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return iso;
  if (p === "mensal") d.setUTCMonth(d.getUTCMonth() + n);
  else d.setUTCDate(d.getUTCDate() + (p === "quinzenal" ? 15 : 7) * n);
  return d.toISOString().slice(0, 10);
}

export function calculateSimpleInterest(principal: number, rate: number, n: number): number {
  return round(principal * rate * n);
}

export function calculateCompoundInterest(principal: number, rate: number, n: number): number {
  return round(principal * (Math.pow(1 + rate, n) - 1));
}

export function calculatePriceTable(input: SimulationInput): AmortizationSchedule {
  const { amount, rateMonthly: i, installments: n, firstDueDate, periodicity = "mensal" } = input;
  const cashReceived = amount - (input.downPayment ?? 0);
  if (!Number.isFinite(cashReceived) || cashReceived <= 0) throw new RangeError("O valor financiado precisa ser maior que zero.");
  const financed = cashReceived + (input.iof ?? 0) + (input.adminFee ?? 0);
  const pmt = i === 0 ? financed / n : (financed * i) / (1 - Math.pow(1 + i, -n));
  const rows: InstallmentRow[] = [];
  let balance = financed;
  for (let k = 1; k <= n; k++) {
    const interest = round(balance * i);
    const amortization = round(pmt - interest);
    balance = round(balance - amortization);
    rows.push({
      index: k,
      dueDate: addPeriods(firstDueDate, k - 1, periodicity),
      amortization,
      interest,
      principal: Math.max(0, balance),
      payment: round(pmt),
    });
  }
  const totalPaid = round(rows.reduce((s, r) => s + r.payment, 0));
  const totalInterest = round(totalPaid - financed);
  return { rows, totalInterest, totalPaid, installmentValue: round(pmt), cet: calculateEffectiveMonthlyCost(cashReceived, rows.map((row) => row.payment), periodicity) };
}

export function calculateSacTable(input: SimulationInput): AmortizationSchedule {
  const { amount, rateMonthly: i, installments: n, firstDueDate, periodicity = "mensal" } = input;
  const cashReceived = amount - (input.downPayment ?? 0);
  if (!Number.isFinite(cashReceived) || cashReceived <= 0) throw new RangeError("O valor financiado precisa ser maior que zero.");
  const financed = cashReceived + (input.iof ?? 0) + (input.adminFee ?? 0);
  const amort = round(financed / n);
  const rows: InstallmentRow[] = [];
  let balance = financed;
  for (let k = 1; k <= n; k++) {
    const interest = round(balance * i);
    const payment = round(amort + interest);
    balance = round(balance - amort);
    rows.push({
      index: k,
      dueDate: addPeriods(firstDueDate, k - 1, periodicity),
      amortization: amort,
      interest,
      principal: Math.max(0, balance),
      payment,
    });
  }
  const totalPaid = round(rows.reduce((s, r) => s + r.payment, 0));
  const totalInterest = round(totalPaid - financed);
  return { rows, totalInterest, totalPaid, installmentValue: round(totalPaid / n), cet: calculateEffectiveMonthlyCost(cashReceived, rows.map((row) => row.payment), periodicity) };
}

export function calculateInstallments(input: SimulationInput): AmortizationSchedule {
  switch (input.type) {
    case "price":
      return calculatePriceTable(input);
    case "sac":
      return calculateSacTable(input);
    case "composto": {
      const financed = financedPrincipal(input);
      const total = financed + calculateCompoundInterest(financed, input.rateMonthly, input.installments);
      return buildFlat(total, input);
    }
    case "simples":
    default: {
      const financed = financedPrincipal(input);
      const total = financed + calculateSimpleInterest(financed, input.rateMonthly, input.installments);
      return buildFlat(total, input);
    }
  }
}

function buildFlat(total: number, input: SimulationInput): AmortizationSchedule {
  const { installments: n, firstDueDate, periodicity = "mensal" } = input;
  const pmt = round(total / n);
  const rows: InstallmentRow[] = Array.from({ length: n }, (_, k) => ({
    index: k + 1,
    dueDate: addPeriods(firstDueDate, k, periodicity),
    amortization: pmt,
    interest: 0,
    principal: round(total - pmt * (k + 1)),
    payment: pmt,
  }));
  // Derived from what is actually paid, not from the pre-rounding ideal. The
  // instalment is rounded to the cent, so `total` is not what the borrower
  // hands over: taking interest from `total` made the screen contradict itself
  // (totalPaid - principal did not equal totalInterest) and disagree with the
  // backend by up to four centavos on the same simulation.
  const totalPaid = round(pmt * n);
  return {
    rows,
    totalInterest: round(totalPaid - financedPrincipal(input)),
    totalPaid,
    installmentValue: pmt,
    cet: calculateEffectiveMonthlyCost(input.amount - (input.downPayment ?? 0), rows.map((row) => row.payment), periodicity),
  };
}

function financedPrincipal(input: SimulationInput): number {
  const cashReceived = input.amount - (input.downPayment ?? 0);
  if (!Number.isFinite(cashReceived) || cashReceived <= 0) throw new RangeError("O valor financiado precisa ser maior que zero.");
  return cashReceived + (input.iof ?? 0) + (input.adminFee ?? 0);
}

export function calculateLateFees(
  installmentValue: number,
  daysLate: number,
  multaPct = 0.02,
  juroMoraDailyPct = 0.00033,
): { multa: number; mora: number; total: number } {
  const multa = round(installmentValue * multaPct);
  const mora = round(installmentValue * juroMoraDailyPct * Math.max(0, daysLate));
  return { multa, mora, total: round(installmentValue + multa + mora) };
}

export function calculateRenegotiation(
  openInstallments: { value: number; daysLate: number }[],
  newRate: number,
  newTerms: number,
  discountPct: number,
  /** 1º vencimento (AAAA-MM-DD): o dia da EMPRESA (`useBusinessDay`) ou o que a pessoa escolheu; nunca um padrão de Brasília. */
  firstDueDate: string,
): AmortizationSchedule {
  const total = openInstallments.reduce((sum, p) => {
    const fees = calculateLateFees(p.value, p.daysLate);
    return sum + fees.total;
  }, 0);
  const withDiscount = round(total * (1 - discountPct));
  return calculatePriceTable({
    amount: withDiscount,
    rateMonthly: newRate,
    installments: newTerms,
    firstDueDate,
    type: "price",
  });
}

export function calculateFactoringDiscount(
  faceValue: number,
  daysToMaturity: number,
  monthlyRate: number,
  operationalFeePct = 0.005,
): { discount: number; fee: number; netToCedente: number; effectiveRate: number } {
  const dailyRate = monthlyRate / 30;
  const discount = round(faceValue * dailyRate * Math.max(0, daysToMaturity));
  const fee = round(faceValue * operationalFeePct);
  const netToCedente = round(faceValue - discount - fee);
  const effectiveRate = faceValue > 0 ? round((discount + fee) / faceValue * 1000) / 1000 : 0;
  return { discount, fee, netToCedente, effectiveRate };
}

export function calculateEffectiveMonthlyCost(cashReceived: number, payments: readonly number[], periodicity: Periodicity): number {
  if (!Number.isFinite(cashReceived) || cashReceived <= 0 || payments.length === 0 || payments.some((payment) => !Number.isFinite(payment) || payment < 0)) {
    throw new RangeError("O fluxo de caixa do CET é inválido.");
  }
  const npv = (rate: number) => payments.reduce((value, payment, index) => value + payment / Math.pow(1 + rate, index + 1), -cashReceived);
  let low = 0;
  let high = 1;
  while (npv(high) > 0 && high < 1_000_000) high *= 2;
  if (npv(0) <= 0) return 0;
  for (let iteration = 0; iteration < 160; iteration += 1) {
    const middle = (low + high) / 2;
    if (npv(middle) > 0) low = middle; else high = middle;
  }
  const periodRate = (low + high) / 2;
  const periodsPerMonth = periodicity === "mensal" ? 1 : periodicity === "quinzenal" ? 2 : 30 / 7;
  return Math.round((Math.pow(1 + periodRate, periodsPerMonth) - 1) * 1_000_000) / 1_000_000;
}

export function formatBRL(n: number): string {
  return n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}
