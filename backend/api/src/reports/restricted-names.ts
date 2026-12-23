import { METRIC_CATALOG } from './catalog/index.js';

/**
 * FIX-J2 (J2-D11): nome em português do que a pessoa não vê. `restricted` continua com as chaves (quem integra pela API depende delas); as
 * frases "sem acesso a …" da tela e dos arquivos usam estes nomes. Chave nova sem nome reprova `backend/tests/fix-j2-textos-dos-relatorios.test.ts`.
 */
const NAMES: ReadonlyMap<string, string> = new Map([
  // Fontes dos indicadores (recursos de acesso) e canal do relatório de vendas.
  ['sales', 'vendas'], ['pos', 'caixa (PDV)'], ['canal_pdv', 'caixa (PDV)'], ['inventory', 'estoque'], ['inventory_cost', 'custo do estoque'],
  ['finance_receivables', 'contas a receber'], ['finance_payables', 'contas a pagar'], ['contracts', 'contratos'],
  // Áreas do resumo da empresa.
  ['clientes', 'clientes'], ['crm', 'funil de vendas'], ['tarefas', 'tarefas'], ['produtos', 'produtos e serviços'], ['conversas', 'atendimentos'],
  ['financeiro', 'contas a receber'], ['caixa', 'caixa (PDV)'],
]);
const METRIC_LABELS: ReadonlyMap<string, string> = new Map(METRIC_CATALOG.map((metric) => [metric.key, metric.label]));

export function restrictedName(key: string): string {
  return NAMES.get(key) ?? METRIC_LABELS.get(key) ?? 'outros dados';
}

/** "vendas, caixa (PDV), custo do estoque", sem repetir. */
export function restrictedNames(keys: readonly string[]): string {
  return [...new Set(keys.map(restrictedName))].join(', ');
}
