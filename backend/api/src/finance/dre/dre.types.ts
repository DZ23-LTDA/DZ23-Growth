import { DRE_GROUPS } from '../../../../shared/src/finance.js';

import type { DreGroup } from '../../../../shared/src/finance.js';
import type { FinanceScope } from '../setup/setup.repository.js';

/**
 * F3-B7: DRE por competência e por caixa e DRE gerencial editável — tipos, limites e erros.
 *
 * - O DRE lê SÓ o razão (`fin_ledger_entries`, B2/B3) na base pedida: `competencia` (quando o fato
 *   aconteceu) ou `caixa` (quando o dinheiro entrou ou saiu). Transferência entre contas não tem
 *   categoria e fica fora do DRE.
 * - Valores com o sinal do razão: receita positiva, despesa negativa (a "Despesa operacional" de
 *   350,00 aparece como −35000). Fórmula soma termos com sinal (`sign: 1 | -1`); o layout padrão soma
 *   tudo com +1 (as despesas já são negativas).
 * - Resultado = Σ do razão nas categorias de resultado (todos os grupos menos Investimentos e
 *   Retiradas, que ficam "Fora do resultado"). `ledgerCheck` confere o relatório contra essa soma
 *   calculada à parte: `differenceCents = 0` quando o layout fecha.
 */
export type { DreGroup, FinanceScope };
export { DRE_GROUPS };

export const DRE_BASES = ['competencia', 'caixa'] as const;
export type DreBasis = (typeof DRE_BASES)[number];

export const DRE_LINE_KINDS = ['grupos', 'categorias', 'formula', 'titulo'] as const;
export type DreLineKind = (typeof DRE_LINE_KINDS)[number];

/** Grupos que não entram no resultado (aparecem "Fora do resultado" e fora da conferência). */
export const DRE_NON_RESULT_GROUPS: readonly DreGroup[] = Object.freeze(['investimentos', 'retiradas', 'tributos_cobrados'] as DreGroup[]);
export const isResultGroup = (group: DreGroup): boolean => !DRE_NON_RESULT_GROUPS.includes(group);

export const MAX_DRE_MONTHS = 24;
export const MAX_DRE_LINES = 100;
export const MAX_DRE_FORMULA_TERMS = 50;
export const MAX_DRE_CATEGORIES_PER_LINE = 200;
export const MAX_DRE_LAYOUT_NAME = 120;
export const MAX_DRE_LINE_LABEL = 120;
export const DRE_LINE_KEY_PATTERN = /^[a-z0-9_]{1,40}$/u;

/** Chave da linha que é o resultado do exercício no layout (o padrão a tem). */
export const DRE_RESULT_LINE_KEY = 'lucro_liquido';
/** Linha extra do relatório: categorias que não caem em nenhuma linha do layout. */
export const DRE_UNCLASSIFIED_KEY = 'nao_classificado';
export const DRE_UNCLASSIFIED_LABEL = 'Não classificado';
/** Linha extra quando há imposto cobrado do cliente e o modelo não tem linha para ele (R27): não é receita nem despesa da empresa. */
export const DRE_COLLECTED_TAXES_LABEL = 'Impostos cobrados do cliente (fora do resultado)';

export interface DreFormulaTerm { key: string; sign: 1 | -1 }
export interface DreFormula { op: 'soma'; terms: DreFormulaTerm[] }

/** Linha do layout como o editor manda (sem id nem posição: a ordem do vetor é a posição). */
export interface DreLineDraft {
  key: string;
  label: string;
  kind: DreLineKind;
  /** `grupos`: grupos do DRE somados nesta linha. Nas outras, `null`. */
  dreGroups: DreGroup[] | null;
  /** `categorias`: categorias (ids exatos, sem descer para as filhas) somadas nesta linha. Nas outras, `null`. */
  categoryIds: string[] | null;
  /** `formula`: soma com sinal de outras linhas. Nas outras, `null`. */
  formula: DreFormula | null;
  showPercent: boolean;
}

export interface DreLine extends DreLineDraft { id: string; position: number }

export interface DreLayout {
  id: string;
  name: string;
  isDefault: boolean;
  lines: DreLine[];
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export type DreLayoutErrorCode = 'FORMULA_UNKNOWN_KEY' | 'FORMULA_CYCLE' | 'CATEGORY_IN_TWO_LINES' | 'KEY_DUPLICATE';
export type DreLayoutValidation = { ok: true } | { ok: false; errors: Array<{ key: string; code: DreLayoutErrorCode }> };

export interface DreLineResult {
  key: string;
  label: string;
  kind: DreLineKind;
  /** Mês `AAAA-MM` → centavos (todos os meses do período, zero inclusive). */
  months: Record<string, number>;
  totalCents: number;
  /** Total da linha sobre a receita bruta, em pontos-base; `null` sem `showPercent` ou sem receita. */
  percentOfRevenueBp: number | null;
}

export interface DreLedgerCheck {
  /** Σ do razão nas categorias de resultado, calculada à parte (sem o layout). */
  ledgerResultCents: number;
  /** Resultado do relatório: linha de resultado + parte de resultado do "Não classificado". */
  reportResultCents: number;
  differenceCents: number;
}

export interface DreReport {
  basis: DreBasis;
  from: string;
  to: string;
  layoutId: string;
  lines: DreLineResult[];
  unclassified: DreLineResult;
  /** O perfil só enxerga parte dos centros de custo (ou das contas, no caixa): o DRE soma só o visível. */
  partial: boolean;
  ledgerCheck: DreLedgerCheck;
  /** Meses do período que mostram o modelo de antes da última mudança, porque já estavam fechados quando ela foi feita (R-DIN-05). Ausente: nenhum. */
  closedLayoutMonths?: string[];
  /** O imposto das notas de venda na receita líquida. Ausente: a regra não vale (caixa, ou período que termina antes dela). */
  saleTaxes?: DreSaleTaxes;
}

export interface DreSaleTaxes {
  /** `false`: a DRE está filtrada por centro de custo, e a nota não se reparte por centro; o imposto ficou fora. */
  included: boolean;
  /** O que as notas acrescentaram ao que já estava lançado nas deduções, no período e por mês (negativo: a devolução passou da venda). */
  addedCents: number;
  months: Record<string, number>;
  /** De onde saiu: o imposto das notas de venda, o crédito das compras e o que a empresa lançou nas deduções (fora as devoluções), no período. */
  notesCents: number;
  purchaseCreditCents: number;
  /** CBS e IBS a recuperar das compras, que saíram da despesa para a linha dos tributos. Ausente: nenhum. */
  reformCreditCents?: number;
  postedCents: number;
  /** Vendas do período sem nota autorizada, nas unidades que a pessoa vê. */
  salesWithoutNote: number;
  /** A pessoa não vê todas as unidades: a contagem acima é só das dela. */
  salesWithoutNoteByUnit?: true;
}

/** O que a DRE lê das notas de venda e das compras, por mês (AAAA-MM). */
export interface DreTaxFacts {
  months: ReadonlyArray<{ month: string; cents: number }>;
  purchaseCredits: ReadonlyArray<{ month: string; cents: number }>;
  /** CBS e IBS a recuperar que estão dentro da conta do fornecedor, na categoria dela (negativo: a devolução da compra). Ausente: nenhum. */
  reformCredits?: ReadonlyArray<{ month: string; cents: number; categoryId: string; dreGroup: DreGroup }>;
  salesWithoutNote: number;
}

/** R-DIN-05: as linhas que um modelo tinha depois de `afterMonth` até `throughMonth` (AAAA-MM), guardadas quando ele mudou com o mês fechado. */
export interface DreClosedLayout { afterMonth: string; throughMonth: string; lines: readonly DreLineDraft[] }

/** Soma do razão por (categoria, mês), na base e no período pedidos, só do que a pessoa enxerga. */
export interface DreAggregateRow { categoryId: string; month: string; amountCents: number; /** O grupo que valia no mês (R-DIN-05); sem ele, o atual da categoria. */ dreGroup?: DreGroup }

export interface DreCategoryInfo { id: string; name: string; kind: 'receita' | 'despesa'; dreGroup: DreGroup }

/** O que a pessoa enxerga (escopo do perfil). `'all'` = sem restrição. */
/** `businessUnitIds` só limita a contagem de vendas sem nota (os valores são da empresa inteira); ausente: nenhuma unidade. */
export type DreVisibility = { costCenterIds: readonly string[] | 'all'; bankAccountIds: readonly string[] | 'all'; businessUnitIds?: readonly string[] | 'all' };

export interface DreAggregateQuery {
  basis: DreBasis;
  /** Primeiro dia do mês inicial (AAAA-MM-DD). */
  fromDate: string;
  /** Último dia do mês final (AAAA-MM-DD). */
  toDate: string;
  visibility: DreVisibility;
  /** Filtro escolhido na tela (centros); `undefined` = todos os visíveis. */
  costCenterIds?: readonly string[];
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

export type DreErrorCode =
  | 'DRE_RANGE_INVALID'
  | 'DRE_RANGE_TOO_LARGE'
  | 'DRE_LAYOUT_NOT_FOUND'
  | 'DRE_LAYOUT_INVALID'
  | 'DRE_LAYOUT_CATEGORY_UNKNOWN'
  | 'DRE_LAYOUT_DEFAULT_LOCKED'
  | 'DRE_LAYOUT_DEFAULT_REQUIRED'
  | 'DRE_LAYOUT_NAME_DUPLICATE'
  | 'DRE_LAYOUT_PATCH_EMPTY';

export const DRE_ERRORS: Record<DreErrorCode, { status: number; message: string }> = {
  DRE_RANGE_INVALID: { status: 422, message: 'O mês final vem antes do inicial. Escolha um período em ordem (de AAAA-MM até AAAA-MM).' },
  DRE_RANGE_TOO_LARGE: { status: 422, message: `O DRE mostra até ${MAX_DRE_MONTHS} meses por vez. Escolha um período menor.` },
  DRE_LAYOUT_NOT_FOUND: { status: 404, message: 'Modelo de DRE não encontrado nesta empresa. Escolha outro modelo ou use o padrão.' },
  DRE_LAYOUT_INVALID: { status: 422, message: 'O modelo de DRE tem erro: veja as linhas apontadas (chave repetida, fórmula com linha que não existe ou circular, categoria em duas linhas).' },
  DRE_LAYOUT_CATEGORY_UNKNOWN: { status: 422, message: 'Uma das categorias do modelo não existe nesta empresa. Escolha categorias do seu plano.' },
  DRE_LAYOUT_DEFAULT_LOCKED: { status: 409, message: 'O modelo padrão não pode ser apagado. Marque outro modelo como padrão antes.' },
  DRE_LAYOUT_DEFAULT_REQUIRED: { status: 409, message: 'A empresa precisa de um modelo padrão. Marque outro modelo como padrão em vez de desmarcar este.' },
  DRE_LAYOUT_NAME_DUPLICATE: { status: 409, message: 'Já existe um modelo de DRE com este nome. Use outro nome.' },
  DRE_LAYOUT_PATCH_EMPTY: { status: 400, message: 'Nada para alterar: envie ao menos um campo.' },
};

export class DreError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: DreErrorCode, readonly details?: Record<string, unknown>) {
    super(DRE_ERRORS[code].message);
    this.name = 'DreError';
    this.statusCode = DRE_ERRORS[code].status;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Período
 * ---------------------------------------------------------------------------------------------- */

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/u;

export const isDreMonth = (value: unknown): value is string => typeof value === 'string' && MONTH.test(value);

/** Meses `AAAA-MM` de `from` até `to`, inclusive. Fora de ordem → DRE_RANGE_INVALID; mais de 24 → DRE_RANGE_TOO_LARGE. */
export function dreMonths(from: string, to: string): string[] {
  if (!isDreMonth(from) || !isDreMonth(to)) throw new DreError('DRE_RANGE_INVALID');
  if (to < from) throw new DreError('DRE_RANGE_INVALID');
  const [fromYear, fromMonth] = from.split('-').map(Number) as [number, number];
  const [toYear, toMonth] = to.split('-').map(Number) as [number, number];
  const count = (toYear - fromYear) * 12 + (toMonth - fromMonth) + 1;
  if (count > MAX_DRE_MONTHS) throw new DreError('DRE_RANGE_TOO_LARGE', { months: count, max: MAX_DRE_MONTHS });
  const months: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const total = fromYear * 12 + (fromMonth - 1) + index;
    months.push(`${String(Math.floor(total / 12)).padStart(4, '0')}-${String((total % 12) + 1).padStart(2, '0')}`);
  }
  return months;
}

/** Primeiro e último dia do período (datas puras, sem fuso: o razão já grava o dia de Brasília). */
export function dreDateRange(from: string, to: string): { fromDate: string; toDate: string } {
  const [year, month] = to.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { fromDate: `${from}-01`, toDate: `${to}-${String(last).padStart(2, '0')}` };
}
