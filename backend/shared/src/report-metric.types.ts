/**
 * F6-A3 (REQ-F6-024, REQ-F6-025; GOAL §12 "origem, fórmula, período, atualização e limitações"; GOAL §9: faturamento,
 * receita, recebido, contas a receber, lucro, margem, saldo e CMV NÃO são sinônimos).
 *
 * Tipos do catálogo de métricas dos relatórios. Cada métrica tem UMA base de período e uma origem escrita; a tela mostra
 * isso em "Sobre esta métrica". O catálogo em si mora em `backend/api/src/reports/catalog/` (validado por
 * `validateCatalog`).
 */

/** Unidade do número: dinheiro em centavos, quantidade em milésimos, percentual em pontos-base, dias inteiros. */
export type MetricUnit = 'centavos' | 'milesimos' | 'contagem' | 'pontos_base' | 'dias';
/**
 * Base de período (uma por leitura; a métrica pode permitir mais de uma, R-F6-04): `emissao` (venda confirmada, pedido), `competencia` (DRE competência,
 * contratos), `caixa` (fluxo, DRE caixa, recebido/pago), `posicao` (estoque e contas em aberto numa data),
 * `movimento` (razão de estoque, CMV pela data do movimento).
 */
export type PeriodBasis = 'emissao' | 'competencia' | 'caixa' | 'posicao' | 'movimento';
/** `tempo_real_na_consulta` (calculado na hora em que se abre) ou `retrato_do_envio` (congelado no envio agendado). */
export type MetricRefresh = 'tempo_real_na_consulta' | 'retrato_do_envio';

/**
 * Base declarada da métrica: uma `PeriodBasis` ou `composta` (R-F6-05: métrica feita de componentes, cada um com a sua
 * base — ex.: margem bruta = faturamento por emissão − CMV por movimento).
 */
export type MetricBasis = PeriodBasis | 'composta';

export const METRIC_UNITS: readonly MetricUnit[] = Object.freeze(['centavos', 'milesimos', 'contagem', 'pontos_base', 'dias'] as const);
export const PERIOD_BASES: readonly PeriodBasis[] = Object.freeze(['emissao', 'competencia', 'caixa', 'posicao', 'movimento'] as const);

/** Componente de uma métrica composta: outra métrica do catálogo, lida numa base dela. */
export interface MetricComponent {
  metricKey: string;
  basis: PeriodBasis;
}
export const METRIC_REFRESHES: readonly MetricRefresh[] = Object.freeze(['tempo_real_na_consulta', 'retrato_do_envio'] as const);

export interface MetricDefinition {
  /** `^[a-z][a-z0-9_]{2,60}$`, única no catálogo. */
  key: string;
  /** Rótulo único, em português, como aparece na tela. */
  label: string;
  unit: MetricUnit;
  /** Base padrão (uma só) ou `composta` (aí `components` é obrigatório). */
  basis: MetricBasis;
  /**
   * R-F6-04: bases que a consulta pode escolher (ex.: `dre_resultado` em `competencia` e `caixa`); inclui `basis`. Sem o
   * campo, a métrica só tem `basis`. O envelope do resultado informa a base usada (`ReportResult.metricBases`).
   */
  allowedBases?: PeriodBasis[];
  /** R-F6-05: componentes da métrica `composta` (cada um com a própria base; aparecem em origem e limitações). */
  components?: MetricComponent[];
  /**
   * Tabelas e colunas de onde o número sai. `tables` nunca vazia; `columns` sempre presente, pode ser `[]` (métrica que vem
   * de um serviço, sem coluna própria) e nunca tem item em branco (ADR-0009 §2.2 regra 2; `validateCatalog`).
   */
  origin: { tables: string[]; columns: string[] };
  /** Fórmula escrita para gente (não é código). */
  formula: string;
  refresh: MetricRefresh;
  /** O que o número NÃO cobre. "Nenhuma conhecida." só se escrita; estimativa diz "estimativa" aqui. */
  limitations: string[];
  /** Permissões que revelam a métrica (quem não tem nenhuma recebe `null` com `restricted`). */
  revealedBy: Array<{ resource: string; action: 'view' }>;
  /** Número aproximado: a tela mostra o selo "Estimativa". */
  estimate: boolean;
  /** Domínio do catálogo (`vendas`, `financeiro`, `estoque`, `compras`, `contratos`, `indicadores`…). */
  domain: string;
}

/**
 * Bases de período que a métrica envolve: as permitidas (`allowedBases`, ou só `basis`) ou, na composta, as dos
 * componentes. Serve às regras semânticas do catálogo e ao motor (a base pedida precisa estar aqui).
 */
export function metricBasesOf(metric: Pick<MetricDefinition, 'basis' | 'allowedBases' | 'components'>): PeriodBasis[] {
  if (metric.basis === 'composta') return [...new Set((metric.components ?? []).map((component) => component.basis))];
  return metric.allowedBases && metric.allowedBases.length > 0 ? [...new Set(metric.allowedBases)] : [metric.basis];
}
