import { ACCESS_ACTIONS, ACCESS_RESOURCES } from '../../api/src/access-control/access.types.js';

import type { AccessAction, AccessResource } from '../../api/src/access-control/access.types.js';

/*
 * DEC-90: o que cada permissão pede. Quem decide é o banco (função second_factor_required, a única lista em uso); aqui fica o que se espera
 * dela, permissão por permissão. Permissão nova entra aqui antes de entrar no produto: se mexe com dinheiro, nota, acesso ou dado pessoal,
 * em `requires`, e na função por migração; se não, em `free`, com o motivo. `view` só consulta e nunca pede.
 */
type Kind = 'dinheiro' | 'nota' | 'acesso' | 'dado pessoal';
type Rule =
  | { kind: Kind; requires: readonly string[]; free?: Readonly<Record<string, string>>; /** Não pede quando o perfil marca "só os seus". */ ownOnlyFree?: string }
  | { free: string };

const CHANGES = ['create', 'edit', 'delete', 'approve'] as const;
const money: Rule = { kind: 'dinheiro', requires: CHANGES };
const invoice: Rule = { kind: 'nota', requires: CHANGES };
const access: Rule = { kind: 'acesso', requires: CHANGES };

export const SECOND_FACTOR_RULES: Readonly<Record<string, Rule>> = {
  finance_receivables: money,
  finance_payables: money,
  bank_accounts: money,
  charges: { kind: 'dinheiro', requires: CHANGES, ownOnlyFree: 'o vendedor gera a cobrança das próprias vendas' },
  reconciliation: money,
  payment_batches: money,
  finance_setup: money,
  commissions: money,
  // O contrato ativo gera a cobrança de todo mês.
  contracts: money,
  fiscal: invoice,
  fiscal_setup: invoice,
  fiscal_received: invoice,
  users: access,
  settings: access,
  privacy_requests: { kind: 'dado pessoal', requires: ['edit', 'delete', 'approve'], free: { create: 'registrar o pedido não abre dado nenhum; atender, sim (approve)' } },

  customers: { free: 'cadastro do dia a dia do balcão' },
  suppliers: { free: 'cadastro do dia a dia de compras' },
  products: { free: 'catálogo' },
  sales: { free: 'venda do dia a dia; receber e estornar são do financeiro' },
  pos: { free: 'caixa do dia a dia, com turno conferido' },
  purchases: { kind: 'dinheiro', requires: ['approve'], free: { create: 'montar o pedido não compromete dinheiro; aprovar, sim', edit: 'o mesmo', delete: 'o mesmo' } },
  inventory: { free: 'estoque' },
  service_orders: { free: 'execução do serviço; receber é do financeiro' },
  // Cada consulta é paga e abre dado pessoal. Ver o histórico (view) só consulta.
  credit_checks: { kind: 'dado pessoal', requires: CHANGES },
  data_imports: { free: 'só importa no que o perfil já pode criar' },
  reports: { free: 'cada relatório ainda exige o acesso da fonte' },
  inbox: { free: 'atendimento do dia a dia' },
  tasks: { free: 'tarefas' },
  calendar: { free: 'agenda' },
  documents: { free: 'documentos do dia a dia' },
  sofia: { free: 'a assistente só faz o que o perfil da pessoa permite' },
  audit: { free: 'só se consulta' },
};

/** Permissões sem classificação: nem exigem, nem dizem por que não. */
export function unclassified(resources: readonly string[] = ACCESS_RESOURCES, actions: readonly string[] = ACCESS_ACTIONS): string[] {
  const known = new Set<string>(['view', ...CHANGES]);
  return resources.flatMap((resource) => actions.filter((action) => {
    const rule = Object.hasOwn(SECOND_FACTOR_RULES, resource) ? SECOND_FACTOR_RULES[resource] : undefined;
    if (!rule || !known.has(action)) return true;
    return action !== 'view' && 'requires' in rule && !rule.requires.includes(action) && !rule.free?.[action];
  }).map((action) => `${resource}.${action}`));
}

export function requiresSecondFactor(grant: { resource: AccessResource; actions: readonly AccessAction[]; ownOnly: boolean }): boolean {
  const rule = SECOND_FACTOR_RULES[grant.resource];
  return rule !== undefined && 'requires' in rule && !(grant.ownOnly && rule.ownOnlyFree) && grant.actions.some((action) => rule.requires.includes(action));
}
