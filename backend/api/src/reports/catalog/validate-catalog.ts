import {
  METRIC_REFRESHES,
  METRIC_UNITS,
  metricBasesOf,
  PERIOD_BASES,
  type MetricDefinition,
  type PeriodBasis,
} from '../../../../shared/src/report-metric.types.js';

/*
 * F6-A3 (REQ-F6-024, REQ-F6-025; ADR-0009 §2.2; decisões do coordenador R-F6-02 a R-F6-05): validação do catálogo de
 * métricas. Devolve a LISTA de erros (vazia = válido), cada um começando pela chave da métrica, em português. Regras:
 * - chave `^[a-z][a-z0-9_]{2,60}$` e única; rótulo não vazio e único (sem diferenciar maiúscula);
 * - unidade, base e atualização dentro da lista fechada; domínio não vazio;
 * - fórmula, tabelas de origem e limitações não vazias ("Nenhuma conhecida." é aceita só se escrita); colunas de origem
 *   em lista (pode ser vazia, como na ADR-0009 §2.2), nunca em branco;
 * - pelo menos uma permissão que revela, todas com ação `view`;
 * - `estimate: true` exige uma limitação que contenha "estimativa";
 * - R-F6-04: `allowedBases` (opcional) é lista não vazia, sem repetição, de bases conhecidas, que inclui `basis`;
 * - R-F6-05: `basis: 'composta'` ⇔ `components` não vazio; cada componente é OUTRA métrica válida do catálogo, numa base
 *   que ela permite; as tabelas de origem de cada componente estão na origem da composta e a base de cada componente
 *   aparece escrita nas limitações;
 * - semântica (GOAL §9, não são sinônimos), sobre TODAS as bases da métrica (`metricBasesOf`):
 *   - R-F6-02: rótulo com "Receita" NÃO pode usar base `caixa` (isso é "Recebimento"); competência e posição passam;
 *   - R-F6-03: rótulo com "Recebido"/"Recebimento" só com `caixa`, e só em métrica de dinheiro (`centavos`); entrada
 *     física de mercadoria usa "Entradas de mercadoria";
 *   - "Faturamento" só com `emissao`; "Saldo" só com `posicao`; "Contas a receber"/"Contas a pagar" só com `posicao`;
 *     "CMV" só com `movimento` (ADR-0009 §2.3);
 *   - rótulo com "DRE" nunca contém "contábil" (a DRE do DZ23 é gerencial).
 */

const KEY_PATTERN = /^[a-z][a-z0-9_]{2,60}$/u;

type SemanticRule = {
  word: string;
  pattern: RegExp;
  /** `exige`: toda base da métrica tem de ser esta; `proibe`: nenhuma base pode ser esta. */
  kind: 'exige' | 'proibe';
  basis: PeriodBasis;
  /** Só vale para métrica de dinheiro (R-F6-03). */
  moneyOnly?: boolean;
  hint: string;
};

const SEMANTIC_RULES: readonly SemanticRule[] = [
  { word: 'Receita', pattern: /\breceitas?\b/iu, kind: 'proibe', basis: 'caixa', hint: 'dinheiro que entrou é "Recebimento"; use "competencia" ou "posicao"' },
  { word: 'Recebido', pattern: /\breceb(?:id[oa]s?|imentos?)\b/iu, kind: 'exige', basis: 'caixa', moneyOnly: true, hint: 'entrada física de mercadoria é "Entradas de mercadoria"' },
  { word: 'Faturamento', pattern: /\bfaturamentos?\b/iu, kind: 'exige', basis: 'emissao', hint: 'faturamento é venda confirmada' },
  { word: 'Saldo', pattern: /\bsaldos?\b/iu, kind: 'exige', basis: 'posicao', hint: 'saldo é posição numa data' },
  { word: 'Contas a receber', pattern: /\bcontas?\s+a\s+receber\b/iu, kind: 'exige', basis: 'posicao', hint: 'é o que está em aberto numa data' },
  { word: 'Contas a pagar', pattern: /\bcontas?\s+a\s+pagar\b/iu, kind: 'exige', basis: 'posicao', hint: 'é o que está em aberto numa data' },
  { word: 'CMV', pattern: /\bCMV\b/u, kind: 'exige', basis: 'movimento', hint: 'o CMV sai do razão de estoque' },
];

/** Como a base aparece escrita numa limitação (com ou sem acento). */
const BASIS_IN_TEXT: Readonly<Record<PeriodBasis, RegExp>> = {
  emissao: /emiss[aã]o/iu,
  competencia: /compet[eê]ncia/iu,
  caixa: /caixa/iu,
  posicao: /posi[cç][aã]o/iu,
  movimento: /movimento/iu,
};

/**
 * Exceções NOMEADAS às regras semânticas de rótulo (ADR-0009 §2.2 "Custo se estiver errado" e §6): métrica + palavra da
 * regra + motivo. VAZIA na A3 (as decisões R-F6-02 e R-F6-03 resolveram A-01 e A-02 na própria regra). Entrada nova só
 * pelo coordenador, com motivo escrito e teste na tarefa que a pedir; a preferência é corrigir o rótulo, nunca o cálculo.
 */
export const SEMANTIC_RULE_EXCEPTIONS: ReadonlyArray<{ key: string; word: string; reason: string }> = Object.freeze([]);

const isExcepted = (key: string, word: string): boolean => SEMANTIC_RULE_EXCEPTIONS.some((exception) => exception.key === key && exception.word === word);

const nonEmptyText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const nonEmptyTextList = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(nonEmptyText);
const isPeriodBasis = (value: unknown): value is PeriodBasis => PERIOD_BASES.includes(value as PeriodBasis);

function nameOf(metric: MetricDefinition): string {
  return typeof metric.key === 'string' && metric.key.length > 0 ? metric.key.slice(0, 80) : '(sem chave)';
}

/** Erros da métrica sozinha (sem olhar os componentes no catálogo). */
function ownErrors(metric: MetricDefinition): string[] {
  const errors: string[] = [];
  const add = (text: string): void => {
    errors.push(`${nameOf(metric)}: ${text}`);
  };

  if (typeof metric.key !== 'string' || !KEY_PATTERN.test(metric.key)) add('chave fora do padrão (minúsculas, números e "_", de 3 a 61 caracteres, começando por letra).');
  if (!nonEmptyText(metric.label)) add('rótulo vazio.');
  if (!METRIC_UNITS.includes(metric.unit)) add(`unidade "${String(metric.unit)}" fora da lista (${METRIC_UNITS.join(', ')}).`);
  const basisKnown = isPeriodBasis(metric.basis) || metric.basis === 'composta';
  if (!basisKnown) add(`base de período "${String(metric.basis)}" fora da lista (${PERIOD_BASES.join(', ')} ou composta).`);
  if (!METRIC_REFRESHES.includes(metric.refresh)) add(`atualização "${String(metric.refresh)}" fora da lista (${METRIC_REFRESHES.join(', ')}).`);
  if (!nonEmptyText(metric.domain)) add('domínio vazio.');
  if (!nonEmptyText(metric.formula)) add('fórmula vazia.');
  // ADR-0009 §2.2 regra 2: `origin.tables` não vazio. `origin.columns` é obrigatório no tipo (`string[]`) e pode ser a
  // lista VAZIA (métrica que vem de serviço, sem coluna própria); ausente ou com item em branco é recusado (falha fechada).
  const columns: unknown = metric.origin?.columns;
  if (!nonEmptyTextList(metric.origin?.tables)) add('origem sem tabelas.');
  if (!Array.isArray(columns) || !columns.every(nonEmptyText)) add('origem com colunas que não são texto preenchido.');
  if (!nonEmptyTextList(metric.limitations)) add('limitações vazias (escreva "Nenhuma conhecida." se for o caso).');
  const revealedBy = Array.isArray(metric.revealedBy) ? metric.revealedBy : [];
  if (revealedBy.length === 0 || !revealedBy.every((grant) => nonEmptyText(grant?.resource) && grant.action === 'view')) {
    add('precisa de ao menos uma permissão que a revela, todas com ação "view".');
  }
  if (typeof metric.estimate !== 'boolean') add('"estimate" precisa ser verdadeiro ou falso.');
  if (metric.estimate === true && !(Array.isArray(metric.limitations) && metric.limitations.some((text) => nonEmptyText(text) && /estimativa/iu.test(text)))) {
    add('é estimativa e nenhuma limitação diz "estimativa" (o selo Estimativa precisa da limitação escrita).');
  }

  // R-F6-04: bases permitidas.
  const allowed: unknown = metric.allowedBases;
  if (allowed !== undefined) {
    if (metric.basis === 'composta') add('bases permitidas não cabem em métrica composta (cada componente tem a sua).');
    else if (!Array.isArray(allowed) || allowed.length === 0 || !allowed.every(isPeriodBasis)) add('bases permitidas: lista vazia ou com base desconhecida.');
    else if (new Set(allowed).size !== allowed.length) add('bases permitidas com base repetida.');
    else if (!allowed.includes(metric.basis)) add(`bases permitidas não incluem a base padrão "${String(metric.basis)}".`);
  }

  // R-F6-05: forma da composta (a conferência no catálogo fica em `componentErrors`).
  const components: unknown = metric.components;
  const hasComponents = Array.isArray(components) && components.length > 0;
  if (metric.basis === 'composta' && !hasComponents) add('base "composta" sem componentes.');
  if (metric.basis !== 'composta' && components !== undefined) add('tem componentes e a base não é "composta".');

  if (nonEmptyText(metric.label) && basisKnown) {
    const bases = metric.basis === 'composta' && !hasComponents ? [] : metricBasesOf(metric).filter(isPeriodBasis);
    for (const rule of SEMANTIC_RULES) {
      if (!rule.pattern.test(metric.label) || isExcepted(metric.key, rule.word)) continue;
      if (rule.moneyOnly && metric.unit !== 'centavos') continue;
      if (rule.kind === 'proibe' && bases.includes(rule.basis)) {
        add(`rótulo com "${rule.word}" não pode usar a base "${rule.basis}" (${rule.hint}); são métricas diferentes.`);
      }
      if (rule.kind === 'exige' && bases.some((basis) => basis !== rule.basis)) {
        add(`rótulo com "${rule.word}" só com base de período "${rule.basis}" (está "${bases.join(', ')}"; ${rule.hint}); são métricas diferentes.`);
      }
    }
    if (/\bDRE\b/u.test(metric.label) && /cont[aá]bil/iu.test(metric.label)) {
      add('rótulo com "DRE" não pode dizer "contábil": a DRE do DZ23 é gerencial.');
    }
  }
  return errors;
}

/** R-F6-05: cada componente é outra métrica válida do catálogo, numa base que ela permite, com origem e base escritas. */
function componentErrors(metric: MetricDefinition, byKey: ReadonlyMap<string, MetricDefinition>, invalidKeys: ReadonlySet<string>): string[] {
  if (metric.basis !== 'composta' || !Array.isArray(metric.components)) return [];
  const errors: string[] = [];
  const add = (text: string): void => {
    errors.push(`${nameOf(metric)}: ${text}`);
  };
  const tables = new Set(Array.isArray(metric.origin?.tables) ? metric.origin.tables : []);
  const limitations = Array.isArray(metric.limitations) ? metric.limitations.filter(nonEmptyText) : [];
  for (const component of metric.components) {
    const key = typeof component?.metricKey === 'string' ? component.metricKey.slice(0, 80) : '(sem chave)';
    if (!isPeriodBasis(component?.basis)) {
      add(`componente "${key}" com base desconhecida.`);
      continue;
    }
    if (key === metric.key) {
      add(`componente "${key}" aponta para ela mesma.`);
      continue;
    }
    const target = byKey.get(key);
    if (!target) {
      add(`componente "${key}" não existe no catálogo.`);
      continue;
    }
    if (invalidKeys.has(key)) add(`componente "${key}" é inválido no catálogo.`);
    if (!metricBasesOf(target).includes(component.basis)) add(`componente "${key}" na base "${component.basis}", que ele não permite.`);
    const targetTables: unknown = target.origin?.tables;
    for (const table of Array.isArray(targetTables) ? targetTables : []) {
      if (!tables.has(table)) add(`tabela "${String(table)}" do componente "${key}" fora da origem da composta.`);
    }
    if (!limitations.some((text) => BASIS_IN_TEXT[component.basis].test(text))) {
      add(`base "${component.basis}" do componente "${key}" não aparece nas limitações.`);
    }
  }
  return errors;
}

export function validateCatalog(catalog: readonly MetricDefinition[]): string[] {
  if (!Array.isArray(catalog)) return ['catálogo: precisa ser uma lista de métricas.'];
  const errors: string[] = [];
  const keys = new Set<string>();
  const labels = new Set<string>();
  const byKey = new Map<string, MetricDefinition>();
  const invalidKeys = new Set<string>();
  const metrics: MetricDefinition[] = [];
  for (const metric of catalog) {
    if (metric === null || typeof metric !== 'object') {
      errors.push('(sem chave): métrica que não é objeto.');
      continue;
    }
    metrics.push(metric);
    const own = ownErrors(metric);
    errors.push(...own);
    if (typeof metric.key === 'string') {
      if (keys.has(metric.key)) errors.push(`${metric.key.slice(0, 80)}: chave repetida no catálogo.`);
      keys.add(metric.key);
      if (!byKey.has(metric.key)) byKey.set(metric.key, metric);
      if (own.length > 0) invalidKeys.add(metric.key);
    }
    if (nonEmptyText(metric.label)) {
      const normalized = metric.label.trim().toLocaleLowerCase('pt-BR');
      if (labels.has(normalized)) errors.push(`${nameOf(metric)}: rótulo repetido no catálogo ("${metric.label.trim()}").`);
      labels.add(normalized);
    }
  }
  for (const metric of metrics) errors.push(...componentErrors(metric, byKey, invalidKeys));
  return errors;
}
