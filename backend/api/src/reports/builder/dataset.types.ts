import type { SQL } from 'drizzle-orm';

import type { PeriodBasis } from '../../../../shared/src/report-metric.types.js';
import type { BusinessDate, Period } from '../../../../shared/src/report-period.js';
import type { AccessDecision } from '../../access-control/access-policy.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { TitleVisibility } from '../../finance/ledger/ledger.types.js';
import type { ColumnKind } from '../types.js';

/*
 * F6-B3 (REQ-F6-010, REQ-F6-036; ADR-0009 §2.7): tipos do construtor de relatórios sobre CONJUNTOS DE DADOS
 * DECLARADOS. O usuário só escolhe de listas fechadas (dimensões, medidas e filtros de um conjunto); o compilador
 * (`compile.ts`) gera SQL parametrizado com `sql` do drizzle. Nada aqui recebe texto do usuário como SQL:
 * - dimensões e medidas têm SQL FIXO, escrito no código do conjunto;
 * - medida = agregação de uma LISTA FECHADA (`sum`, `count`, `count_distinct`) sobre uma expressão fixa, ligada a uma
 *   métrica do catálogo (`metricKey`);
 * - filtro = tipo fechado (`em_lista`, `igual`, `intervalo_data`, `texto_contem`), valores validados pelo tipo do valor
 *   (uuid, lista fechada, data, texto curto) e SEMPRE passados como parâmetro (`$n`);
 * - o escopo de quem vê (inquilino, empresa, unidade, "só os seus", centro de custo, conta) entra pelo `base(scope)` do
 *   conjunto, sempre com `AND`, e nenhum filtro do usuário o amplia.
 */

/**
 * Escopo de quem vê — os MESMOS campos do `ReportScope` declarado no plano da F6 para a B2
 * (`reports/engine/report-scope.ts`, em construção na mesma onda). O compilador aceita o `ReportScope` da B2 por tipagem
 * estrutural. Regra da unidade (lição da F5): só o DONO vê todas (`'all'`); para os demais é SEMPRE lista, e lista vazia
 * = "só registros sem unidade". O compilador falha FECHADO: `'all'` ou `null` de quem não é dono vira lista vazia
 * (o `ReportRunContext` da A3 usa `null` para o dono; os dois formatos são aceitos).
 */
export interface DatasetScope {
  tenantId: string;
  companyId: string;
  actorId: string;
  isOwner: boolean;
  /** Fuso da empresa (nome IANA). Vai como parâmetro do SQL (`AT TIME ZONE $n`). */
  timeZone: string;
  /** "Hoje" da empresa pelo relógio injetado (resolve os presets de período). */
  today: BusinessDate;
  businessUnitIds: 'all' | null | readonly string[];
  /** Visibilidade dos títulos por direção (`titleVisibilityFor`); `null` = não vê a direção. */
  titleVisibility: { receber: TitleVisibility | null; pagar: TitleVisibility | null };
  access: EffectiveAccess;
}

/** Tipo da dimensão: `mes` sai como texto `AAAA-MM` (a tela e o arquivo escrevem `MM/AAAA`); `data` como texto `AAAA-MM-DD`. */
export type DimensionKind = 'texto' | 'data' | 'mes' | 'inteiro';

export const DIMENSION_COLUMN_KIND: Readonly<Record<DimensionKind, ColumnKind>> = Object.freeze({
  texto: 'texto',
  data: 'data',
  mes: 'mes',
  inteiro: 'inteiro',
});

export interface DatasetDimension {
  key: string;
  label: string;
  kind: DimensionKind;
  /**
   * Expressão FIXA do rótulo, SEM parâmetro: o `GROUP BY` repete a mesma expressão (com parâmetro o Postgres veria duas
   * expressões diferentes). O que depende do fuso da empresa sai de uma junção LATERAL no `base` (ex.: `bd.business_date`).
   */
  sql: SQL;
  /**
   * Chave de agrupamento além do rótulo (ex.: o id do produto), para dois cadastros com o mesmo nome não virarem uma
   * linha só. Entra no `GROUP BY` e no desempate do `ORDER BY`.
   */
  groupKey?: SQL;
  /**
   * Expressão mais barata que faz os MESMOS grupos na MESMA ordem do rótulo, e da qual o rótulo é calculado (ex.: a data, para o dia por
   * extenso). Agrupa e ordena no lugar dele: o rótulo é montado uma vez por grupo, não por linha.
   */
  sortKey?: SQL;
}

/** Agregações permitidas (lista fechada, ADR-0009 §2.7). */
export type MeasureAggregate = 'sum' | 'count' | 'count_distinct';
export const MEASURE_AGGREGATES: readonly MeasureAggregate[] = Object.freeze(['sum', 'count', 'count_distinct'] as const);

/** Tipos de coluna que uma medida pode ter (dinheiro, quantidade em milésimos, contagem). */
export type MeasureKind = Extract<ColumnKind, 'centavos' | 'milesimos' | 'inteiro'>;

export interface DatasetMeasure {
  key: string;
  /** Chave da métrica do catálogo (`reports/catalog`); a tarefa da biblioteca entrega a métrica. */
  metricKey: string;
  label: string;
  kind: MeasureKind;
  /** Agregação de lista fechada sobre uma expressão FIXA que já devolve inteiro (centavos, milésimos ou 1 por linha). */
  aggregate: { fn: MeasureAggregate; expr: SQL };
  /**
   * Exigência extra de acesso da medida (ex.: custo do estoque — R-F5-08/R-F5-20). Sem ela a compilação para com
   * `403 REPORT_DATASET_DENIED` (nunca devolve a coluna vazia em silêncio).
   */
  requires?: { allowed: (scope: DatasetScope) => boolean; reason: string };
}

export type FilterKind = 'em_lista' | 'igual' | 'intervalo_data' | 'texto_contem';
export const FILTER_KINDS: readonly FilterKind[] = Object.freeze(['em_lista', 'igual', 'intervalo_data', 'texto_contem'] as const);

/** Tipo do VALOR do filtro (validado antes de virar parâmetro). */
export type FilterValueType = 'uuid' | 'lista_fechada' | 'data' | 'texto';

/** Valor já validado que o conjunto recebe para montar o SQL do filtro. */
export type FilterValue =
  | { kind: 'em_lista'; values: readonly string[] }
  | { kind: 'igual'; value: string }
  | { kind: 'intervalo_data'; from: BusinessDate; to: BusinessDate }
  | { kind: 'texto_contem'; pattern: string };

export interface DatasetFilter {
  key: string;
  label: string;
  kind: FilterKind;
  valueType: FilterValueType;
  /** Valores aceitos quando `valueType = 'lista_fechada'`. */
  allowedValues?: readonly string[];
  /** SQL FIXO do filtro com os valores como parâmetro. */
  sql: (value: FilterValue, scope: DatasetScope) => SQL;
  /**
   * Conferência de escopo do valor pedido (unidade, centro de custo): `false` → `403 ACCESS_SCOPE_DENIED`. O filtro só
   * RESTRINGE: o escopo do conjunto continua no `base(scope)`.
   */
  withinScope?: (value: FilterValue, scope: DatasetScope) => boolean;
}

/** O que a definição escolheu do conjunto (para a guarda específica do conjunto). */
export interface DatasetSelection {
  dimensions: readonly string[];
  measures: readonly string[];
  filters: ReadonlyArray<{ key: string; value: FilterValue }>;
}

export interface Dataset {
  key: string;
  label: string;
  /** Módulo do menu (filtra os conjuntos por ramo, DEC-63). */
  module: string;
  /** Acesso ao conjunto (o da fonte, ADR-0009 §2.6), decidido ANTES de ler a definição. */
  access(actorId: string, access: EffectiveAccess): AccessDecision;
  /**
   * `FROM … JOIN … WHERE <inquilino> AND <empresa> AND <escopo de quem vê>` — o compilador só acrescenta `AND (…)`. `selection` diz o que a
   * definição usa: o conjunto pode deixar de fora os cadastros que ninguém pediu, desde que nenhuma linha nem soma mude. Sem ela, vai tudo.
   */
  base(scope: DatasetScope, period: Period, selection?: DatasetSelection): SQL;
  /** Coluna do período (data de negócio; `periodGrain = 'mes'` → texto `AAAA-MM`). */
  periodColumn(scope: DatasetScope): SQL;
  periodGrain: 'dia' | 'mes';
  periodBasis: PeriodBasis;
  dimensions: readonly DatasetDimension[];
  measures: readonly DatasetMeasure[];
  filters: readonly DatasetFilter[];
  /** O que o conjunto não cobre (vai para o envelope do resultado). */
  limitations: readonly string[];
  /** O escopo de quem vê cortou dados (só os seus, unidade, centro de custo, conta)? → `partial: true`. */
  partial(scope: DatasetScope): boolean;
  /**
   * Contagem cega (R-F6-86): condição "há contagem ativa que esconde dados de quem vê?"; `null` = quem vê não tem corte. Verdadeira →
   * o resultado sai `partial` + `blindCount`. Não pode depender de filtro, período nem produto: o sinal diria qual está em contagem.
   */
  blindCount?(scope: DatasetScope): SQL | null;
  /** Guarda extra do conjunto sobre a seleção (lança `ReportBuilderError`). */
  guard?(selection: DatasetSelection, scope: DatasetScope): void;
}

export type ReportBuilderErrorCode = 'REPORT_DEFINITION_INVALID' | 'REPORT_DATASET_DENIED' | 'ACCESS_SCOPE_DENIED' | 'REPORT_PAGE_INVALID';

const STATUS: Readonly<Record<ReportBuilderErrorCode, number>> = Object.freeze({
  REPORT_DEFINITION_INVALID: 400,
  REPORT_DATASET_DENIED: 403,
  ACCESS_SCOPE_DENIED: 403,
  REPORT_PAGE_INVALID: 400,
});

const MESSAGES: Readonly<Record<ReportBuilderErrorCode, string>> = Object.freeze({
  REPORT_DEFINITION_INVALID: 'Definição do relatório inválida. Escolha dimensões, medidas e filtros da lista do conjunto de dados e tente de novo.',
  REPORT_DATASET_DENIED: 'Seu perfil de acesso não permite ver estes dados. Tire a medida ou o filtro sem permissão, ou peça acesso ao dono da empresa.',
  ACCESS_SCOPE_DENIED: 'O filtro pede dados fora do seu acesso (unidade ou centro de custo). Escolha só o que o seu perfil enxerga.',
  REPORT_PAGE_INVALID: 'Página inválida. Use páginas de até 500 linhas e tente de novo.',
});

/**
 * Erro do construtor: `{ code, message }` em português com a próxima ação; o tratador de erros da API devolve como veio.
 * `details` nunca repete o texto do usuário (só caminhos e chaves de lista fechada, cortados).
 */
export class ReportBuilderError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: ReportBuilderErrorCode, readonly details: Record<string, unknown> = {}, message?: string) {
    super(message ?? MESSAGES[code]);
    this.name = 'ReportBuilderError';
    this.statusCode = STATUS[code];
  }
}
