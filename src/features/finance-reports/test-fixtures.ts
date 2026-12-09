/**
 * F3-I5 — cenário fixo dos testes do fluxo de caixa e do DRE gerencial (dados sintéticos, empresa A).
 *
 * Cenário da J2: conta com saldo inicial R$ 1.000,00; receita de R$ 1.200,00 em 3 × R$ 400,00 (a 1ª paga com
 * R$ 408,27 = multa e juros); despesa de R$ 350,00 paga. "Hoje" da empresa: 2026-12-09.
 *   Fluxo (mensal): dez/2026 realizado +R$ 408,27 / −R$ 350,00, saldo R$ 1.058,27; previsto de entrada R$ 800,00 (jan e fev).
 *   DRE competência: lucro líquido R$ 858,27. DRE caixa: lucro líquido R$ 58,27.
 */
import type { CashFlowReport, DreLayout, DreLine, DreLineResult, DreReport } from "./api";

export const TODAY = "2026-12-09";
export const ITAU_ID = "11111111-1111-4111-8111-111111111111";
export const CAIXA_ID = "22222222-2222-4222-8222-222222222222";
export const CAT_VENDAS = "aaaaaaaa-0000-4000-8000-000000000002";
export const CAT_ALUGUEL = "aaaaaaaa-0000-4000-8000-000000000001";
export const CAT_TARIFAS = "aaaaaaaa-0000-4000-8000-000000000003";
export const CC_LOJA = "bbbbbbbb-0000-4000-8000-000000000001";
export const LAYOUT_PADRAO = "cccccccc-0000-4000-8000-000000000001";
export const LAYOUT_COPIA = "cccccccc-0000-4000-8000-000000000002";

export const BANK_ACCOUNTS = [
  { id: ITAU_ID, name: "Itaú Empresa", kind: "corrente", bankCode: "341", branch: "1234", accountNumber: "56789-0", openingBalanceCents: 100_000, openingDate: "2026-01-01", isDefault: true, active: true },
  { id: CAIXA_ID, name: "Caixa da loja", kind: "caixa", bankCode: null, branch: null, accountNumber: null, openingBalanceCents: 0, openingDate: "2026-01-01", isDefault: false, active: true },
];

export const BALANCES = {
  accounts: [
    { bankAccountId: ITAU_ID, name: "Itaú Empresa", kind: "corrente", balanceCents: 105_827, asOf: TODAY, lastEntryAt: "2026-12-09" },
    { bankAccountId: CAIXA_ID, name: "Caixa da loja", kind: "caixa", balanceCents: 0, asOf: TODAY, lastEntryAt: null },
  ],
  totalCents: 105_827,
  partial: false,
};

export const CATEGORIES = [
  { id: CAT_ALUGUEL, name: "Aluguel", kind: "despesa", active: true, parentId: null },
  { id: CAT_VENDAS, name: "Vendas", kind: "receita", active: true, parentId: null },
  { id: CAT_TARIFAS, name: "Tarifas bancárias", kind: "despesa", active: true, parentId: null },
];
export const COST_CENTERS = [{ id: CC_LOJA, name: "Loja", code: null, active: true }];

export function cashFlow(overrides: Partial<CashFlowReport> = {}): CashFlowReport {
  return {
    granularity: "mes",
    from: "2026-12",
    to: "2027-02",
    rows: [
      { period: "2026-12", openingCents: 100_000, realizedInCents: 40_827, realizedOutCents: 35_000, plannedInCents: 0, plannedOutCents: 0, closingRealizedCents: 105_827, closingProjectedCents: 105_827 },
      { period: "2027-01", openingCents: 105_827, realizedInCents: 0, realizedOutCents: 0, plannedInCents: 40_000, plannedOutCents: 0, closingRealizedCents: 105_827, closingProjectedCents: 145_827 },
      { period: "2027-02", openingCents: 145_827, realizedInCents: 0, realizedOutCents: 0, plannedInCents: 40_000, plannedOutCents: 0, closingRealizedCents: 105_827, closingProjectedCents: 185_827 },
    ],
    overdue: { inCents: 0, outCents: 0 },
    partial: false,
    ledgerCheck: { ledgerCashCents: 5_827, differenceCents: 0 },
    ...overrides,
  };
}

const MONTHS_2 = ["2026-11", "2026-12"] as const;

function months(values: [number, number]): Record<string, number> {
  return { [MONTHS_2[0]]: values[0], [MONTHS_2[1]]: values[1] };
}

type Spec = { key: string; label: string; kind: DreLineResult["kind"]; novDec: [number, number]; percentOfRevenueBp: number | null };

/** O que o servidor devolve para o layout padrão: competência (nov zerado, dez com o cenário). */
const COMPETENCIA: Spec[] = [
  { key: "receita_bruta", label: "Receita bruta", kind: "grupos", novDec: [0, 120_000], percentOfRevenueBp: 10_000 },
  { key: "deducoes", label: "(−) Deduções", kind: "grupos", novDec: [0, 0], percentOfRevenueBp: 0 },
  { key: "receita_liquida", label: "= Receita líquida", kind: "formula", novDec: [0, 120_000], percentOfRevenueBp: 10_000 },
  { key: "custos", label: "(−) Custos", kind: "grupos", novDec: [0, 0], percentOfRevenueBp: 0 },
  { key: "lucro_bruto", label: "= Lucro bruto", kind: "formula", novDec: [0, 120_000], percentOfRevenueBp: 10_000 },
  { key: "despesas_operacionais", label: "(−) Despesas operacionais", kind: "grupos", novDec: [0, -35_000], percentOfRevenueBp: -2_917 },
  { key: "receitas_financeiras", label: "(+) Receitas financeiras", kind: "grupos", novDec: [0, 827], percentOfRevenueBp: 69 },
  { key: "despesas_financeiras", label: "(−) Despesas financeiras", kind: "grupos", novDec: [0, 0], percentOfRevenueBp: 0 },
  { key: "outras_receitas_despesas", label: "(+/−) Outras receitas e despesas", kind: "grupos", novDec: [0, 0], percentOfRevenueBp: 0 },
  { key: "resultado_antes_ir", label: "= Resultado antes do IR", kind: "formula", novDec: [0, 85_827], percentOfRevenueBp: 7_152 },
  { key: "impostos_sobre_lucro", label: "(−) IRPJ e CSLL", kind: "grupos", novDec: [0, 0], percentOfRevenueBp: 0 },
  { key: "lucro_liquido", label: "= Lucro líquido", kind: "formula", novDec: [0, 85_827], percentOfRevenueBp: 7_152 },
  { key: "fora_do_resultado", label: "Fora do resultado", kind: "titulo", novDec: [0, 0], percentOfRevenueBp: null },
  { key: "investimentos", label: "Investimentos", kind: "grupos", novDec: [0, 0], percentOfRevenueBp: null },
  { key: "retiradas", label: "Retiradas", kind: "grupos", novDec: [0, 0], percentOfRevenueBp: null },
];

const CAIXA: Spec[] = COMPETENCIA.map((spec) => {
  const override: Record<string, [number, number]> = {
    receita_bruta: [0, 40_000], receita_liquida: [0, 40_000], lucro_bruto: [0, 40_000],
    resultado_antes_ir: [0, 5_827], lucro_liquido: [0, 5_827],
  };
  const percent: Record<string, number> = { receita_bruta: 10_000, receita_liquida: 10_000, lucro_bruto: 10_000, despesas_operacionais: -8_750, receitas_financeiras: 207, resultado_antes_ir: 1_457, lucro_liquido: 1_457 };
  return { ...spec, novDec: override[spec.key] ?? spec.novDec, percentOfRevenueBp: spec.percentOfRevenueBp === null ? null : (percent[spec.key] ?? 0) };
});

function toResult(spec: Spec): DreLineResult {
  return { key: spec.key, label: spec.label, kind: spec.kind, months: months(spec.novDec), totalCents: spec.novDec[0] + spec.novDec[1], percentOfRevenueBp: spec.percentOfRevenueBp };
}

export function dre(basis: "competencia" | "caixa" = "competencia", overrides: Partial<DreReport> = {}): DreReport {
  return {
    basis,
    from: "2026-11",
    to: "2026-12",
    layoutId: LAYOUT_PADRAO,
    lines: (basis === "competencia" ? COMPETENCIA : CAIXA).map(toResult),
    unclassified: { key: "nao_classificado", label: "Não classificado", kind: "categorias", months: months([0, 0]), totalCents: 0, percentOfRevenueBp: null },
    partial: false,
    ledgerCheck: { ledgerResultCents: basis === "competencia" ? 85_827 : 5_827, reportResultCents: basis === "competencia" ? 85_827 : 5_827, differenceCents: 0 },
    ...overrides,
  };
}

const draftLine = (key: string, label: string, kind: DreLine["kind"], extra: Partial<DreLine> = {}, position = 0): DreLine => ({
  id: `line-${key}`, position, key, label, kind, dreGroups: null, categoryIds: null, formula: null, showPercent: false, ...extra,
});
const groups = (key: string, label: string, dreGroups: DreLine["dreGroups"], position: number, showPercent = true) =>
  draftLine(key, label, "grupos", { dreGroups, showPercent }, position);
const formula = (key: string, label: string, keys: string[], position: number) =>
  draftLine(key, label, "formula", { formula: { op: "soma", terms: keys.map((term) => ({ key: term, sign: 1 as const })) }, showPercent: true }, position);

export const DEFAULT_LINES: DreLine[] = [
  groups("receita_bruta", "Receita bruta", ["receita_bruta"], 0),
  groups("deducoes", "(−) Deduções", ["deducoes"], 1),
  formula("receita_liquida", "= Receita líquida", ["receita_bruta", "deducoes"], 2),
  groups("custos", "(−) Custos", ["custos"], 3),
  formula("lucro_bruto", "= Lucro bruto", ["receita_liquida", "custos"], 4),
  groups("despesas_operacionais", "(−) Despesas operacionais", ["despesas_operacionais"], 5),
  groups("receitas_financeiras", "(+) Receitas financeiras", ["receitas_financeiras"], 6),
  groups("despesas_financeiras", "(−) Despesas financeiras", ["despesas_financeiras"], 7),
  groups("outras_receitas_despesas", "(+/−) Outras receitas e despesas", ["outras_receitas", "outras_despesas"], 8),
  formula("resultado_antes_ir", "= Resultado antes do IR", ["lucro_bruto", "despesas_operacionais", "receitas_financeiras", "despesas_financeiras", "outras_receitas_despesas"], 9),
  groups("impostos_sobre_lucro", "(−) IRPJ e CSLL", ["impostos_sobre_lucro"], 10),
  formula("lucro_liquido", "= Lucro líquido", ["resultado_antes_ir", "impostos_sobre_lucro"], 11),
  draftLine("fora_do_resultado", "Fora do resultado", "titulo", {}, 12),
  groups("investimentos", "Investimentos", ["investimentos"], 13, false),
  groups("retiradas", "Retiradas", ["retiradas"], 14, false),
];

export function layout(overrides: Partial<DreLayout> = {}): DreLayout {
  return {
    id: LAYOUT_PADRAO, name: "DRE padrão", isDefault: true, lines: DEFAULT_LINES,
    createdAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-01T12:00:00.000Z", createdBy: "sistema", updatedBy: null,
    ...overrides,
  };
}

/** Cópia editável do padrão (só com as linhas do resultado, para o teste ficar curto). */
export function copyLayout(overrides: Partial<DreLayout> = {}): DreLayout {
  return layout({
    id: LAYOUT_COPIA, name: "DRE da loja", isDefault: false,
    lines: [
      groups("receita_bruta", "Receita bruta", ["receita_bruta"], 0),
      groups("despesas_operacionais", "(−) Despesas operacionais", ["despesas_operacionais"], 1),
      formula("resultado", "= Resultado", ["receita_bruta", "despesas_operacionais"], 2),
    ],
    ...overrides,
  });
}
