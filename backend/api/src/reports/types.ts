import type { z } from 'zod';

import type { Comparison, ComparisonMode } from '../../../shared/src/report-compare.js';
import type { MetricBasis } from '../../../shared/src/report-metric.types.js';
import type { BusinessDate, Period } from '../../../shared/src/report-period.js';
import type { AccessDecision } from '../access-control/access-policy.js';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { DatabaseTransaction } from '../database/connection/client.js';

/*
 * F6-A3 (REQ-F6-023, REQ-F6-024, REQ-F6-055): o envelope ÚNICO de todo relatório da F6 e o contrato de um relatório da
 * biblioteca. Dono: A3. Mudança depois da onda 1 = pedido ao coordenador, que aplica entre ondas (plano, "Conflitos já
 * separados").
 *
 * Regras que o tipo carrega:
 * - dinheiro em centavos inteiros (`*Cents`), quantidade em milésimos, percentual em pontos-base, dias inteiros;
 *   `null` = "sem base" ou "restrito" (nunca 0 inventado);
 * - todo relatório informa período, fuso, "gerado em" e "dados até" (o instante do retrato REPEATABLE READ) e as
 *   limitações (REQ-F6-055);
 * - todo relatório traz o bloco de conferência: total do relatório × total da fonte, diferença em centavos;
 * - `metrics` lista as chaves do catálogo usadas (a tela mostra "Sobre esta métrica").
 */

export type { BusinessDate, Comparison, ComparisonMode, MetricBasis, Period };

/** Tipo da coluna: a tela só formata (`formatBRL`, `DD/MM/AAAA`, pontos-base → "20,00 %"); a exportação tipa a célula. */
export type ColumnKind = 'texto' | 'centavos' | 'milesimos' | 'inteiro' | 'pontos_base' | 'data' | 'mes' | 'dias';

export const COLUMN_KINDS: readonly ColumnKind[] = Object.freeze(['texto', 'centavos', 'milesimos', 'inteiro', 'pontos_base', 'data', 'mes', 'dias'] as const);

export interface ReportColumn {
  key: string;
  label: string;
  kind: ColumnKind;
  /** Chave do catálogo de métricas quando a coluna é uma métrica. */
  metricKey?: string;
}

export type ReconciliationUnit = 'centavos' | 'quantidade' | 'pontos_base';

/** Uma linha do bloco de conferência: total do relatório × total recalculado da fonte transacional. */
export interface ReconciliationLine {
  label: string;
  reportCents: number;
  sourceCents: number;
  /** `reportCents − sourceCents`; o esperado é 0. */
  differenceCents: number;
  /** Fonte conferida (tabela ou serviço), em texto para gente. */
  source: string;
  /** O que os três números são. Ausente = centavos; quantidade e percentual (pontos-base) usam os mesmos campos *Cents, sem ser dinheiro. */
  unit?: ReconciliationUnit;
}

export interface ReportResult<Row> {
  reportKey: string;
  title: string;
  period: Period;
  comparison: { mode: ComparisonMode; period: Period | null };
  columns: ReportColumn[];
  rows: Row[];
  /** Paginação das linhas de detalhe (até 500 por página); `null` quando o relatório não pagina. */
  page: {
    page: number;
    pageSize: number;
    total: number;
    /** Continuação por chave (REQ-F6-031): devolva em `cursor` para a página seguinte; `null` = última página. Ausente = só por número. */
    nextCursor?: string | null | undefined;
  } | null;
  /** Totais por chave de coluna/métrica; `null` = restrito pelo acesso ou sem base. */
  totals: Record<string, number | null>;
  totalsComparison: Record<string, Comparison> | null;
  reconciliation: ReconciliationLine[];
  /** Chaves do catálogo de métricas usadas neste resultado. */
  metrics: string[];
  /**
   * R-F6-04/R-F6-05: a base de período USADA por métrica neste resultado (chave → base); para a métrica que permite
   * várias bases, a escolhida na consulta; para a composta, `composta` (as bases dos componentes estão no catálogo).
   */
  metricBases: Record<string, MetricBasis>;
  /** O acesso de quem vê cortou parte dos dados (centro de custo, "só os seus", unidade). */
  partial: boolean;
  /** Métricas ou colunas que o acesso de quem vê não revela (saem `null`). */
  restricted: string[];
  /** Contagem cega em alguma linha do CONJUNTO inteiro, não só desta página: os totais `null` são por ela.
   * No construtor o produto em contagem sai das linhas e dos totais, e o sinal avisa que falta dado. Ausente = nenhuma. */
  blindCount?: true;
  limitations: string[];
  /** Avisos deste período, à vista na tela e em todos os arquivos (a limitação vale sempre e fica no fim). Ausente = nenhum. */
  notices?: string[];
  /** Instante em que o relatório foi gerado (ISO 8601, UTC). */
  generatedAt: string;
  /** Instante do retrato coerente lido (início da transação READ ONLY REPEATABLE READ; ISO 8601, UTC). */
  dataAsOf: string;
  /** Fuso da empresa (nome IANA) em que o período foi lido. */
  timeZone: string;
}

/**
 * Contexto de UMA execução de relatório, montado pelo motor (B2): a única conexão (`tx`, transação READ ONLY
 * REPEATABLE READ já aberta com `statement_timeout`), quem vê e o acesso dele, a empresa e as unidades visíveis.
 * Regra da unidade (lição da F5): `businessUnitIds = null` só para o dono (vê todas); para os demais é SEMPRE lista,
 * e lista vazia = "só registros sem unidade", nunca "sem filtro".
 * O relatório não abre outra conexão (`f5-sem-segunda-conexao.test.ts` varre `reports/`).
 */
export interface ReportRunContext {
  tx: DatabaseTransaction;
  tenantId: string;
  companyId: string;
  actorId: string;
  access: EffectiveAccess;
  businessUnitIds: string[] | null;
  /** Fuso da empresa (nome IANA; sem fuso gravado, `America/Sao_Paulo`). */
  timeZone: string;
  /** "Hoje" da empresa pelo relógio injetado. */
  today: BusinessDate;
  generatedAt: string;
  dataAsOf: string;
}

/** Tipo de cada valor da chave de uma lista (os campos do ORDER BY e, por último, o id). */
export type KeysetKind = 'instante' | 'data' | 'texto' | 'inteiro' | 'booleano' | 'uuid';

/** Um relatório da biblioteca. `access` decide no servidor, ANTES de ler filtros ou dados (primeiro 403). */
export interface LibraryReport<Filters, Row> {
  key: string;
  title: string;
  /** Módulo do menu (filtra a biblioteca por ramo, DEC-63). */
  module: string;
  access(actorId: string, access: EffectiveAccess): AccessDecision;
  filters: z.ZodType<Filters>;
  /** Aceita período maior que 366 dias ("todo o período"): só para lista paginada e somada no banco, que o tempo-limite segura (FIX-L1). */
  longPeriod?: true;
  /** Lista de detalhe paginada por chave: o tipo de cada valor do cursor. Sem isto o relatório só pagina por número. */
  keyset?: readonly KeysetKind[];
  run(ctx: ReportRunContext, filters: Filters): Promise<ReportResult<Row>>;
}
