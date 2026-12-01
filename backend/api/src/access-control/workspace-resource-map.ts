import type { WorkspaceRecordResource } from '../workspace-records/workspace-records.types.js';
import type { AccessResource } from './access.types.js';

/**
 * Recurso de acesso exigido por cada recurso de registro (F1-C2).
 *
 * Exaustivo e sem padrão permissivo: o `Record` obriga um destino para cada recurso mantido
 * pela F0 (KEPT_RESOURCES) e um recurso fora do mapa é recusado com erro, nunca liberado.
 * `finance` depende da direção do lançamento, por isso fica fora da tabela fixa.
 *
 * Categorias e centros de custo do financeiro são LIDOS com `finance_payables`; gravar neles
 * exige `settings.edit` (regra aplicada nos handlers, F1-C3).
 */
type FixedResource = Exclude<WorkspaceRecordResource, 'finance'>;

const FIXED: Readonly<Record<FixedResource, AccessResource>> = Object.freeze({
  contacts: 'customers',
  products: 'products',
  deals: 'sales',
  'pos-quotes': 'sales',
  'finance-categories': 'finance_payables',
  'finance-cost-centers': 'finance_payables',
  inventory: 'inventory',
  purchases: 'purchases',
  'pos-suspended-sales': 'pos',
  'pos-returns': 'pos',
  'pos-commission-rules': 'pos',
  'pos-commissions': 'pos',
  'pos-operators': 'pos',
  'pos-audit': 'pos',
  whatsapp: 'inbox',
  tasks: 'tasks',
  projects: 'tasks',
  calendar: 'calendar',
  documents: 'documents',
  'financial-documents': 'documents',
  contracts: 'contracts',
  agents: 'sofia',
  knowledge: 'sofia',
  reports: 'reports',
  'health-score-settings': 'reports',
  modules: 'settings',
  automations: 'settings',
  companies: 'settings',
  users: 'users',
});

/** Destino de cada recurso; `finance` resolve pela direção em `accessResourceFor`. */
export const WORKSPACE_ACCESS_RESOURCE_MAP: Readonly<Record<WorkspaceRecordResource, AccessResource | 'finance_by_direction'>> = Object.freeze({
  ...FIXED,
  finance: 'finance_by_direction',
});

/** Direções que contam como "a pagar" (mesmas de dashboard.service.ts). O resto é "a receber". */
const PAYABLE_DIRECTIONS: ReadonlySet<string> = new Set(['pagar', 'out']);

export function accessResourceFor(resource: WorkspaceRecordResource, data: Record<string, unknown>): AccessResource {
  if (resource === 'finance') {
    const direction = data !== null && typeof data === 'object' ? data.direction : undefined;
    const normalized = typeof direction === 'string' ? direction.trim().toLocaleLowerCase('pt-BR') : '';
    return PAYABLE_DIRECTIONS.has(normalized) ? 'finance_payables' : 'finance_receivables';
  }
  if (!Object.hasOwn(FIXED, resource)) {
    throw new Error(`ACCESS_RESOURCE_UNMAPPED: recurso de registro sem recurso de acesso: ${String(resource)}`);
  }
  return FIXED[resource];
}
