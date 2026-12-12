import { decideAccess } from '../access-control/access-policy.js';
import { ACCESS_RESOURCES } from '../access-control/access.types.js';
import { WORKSPACE_ACCESS_RESOURCE_MAP } from '../access-control/workspace-resource-map.js';
import { LEGACY_FINANCE_AUDIT_AREAS, isLegacyFinanceResource } from '../finance/legacy/legacy-finance-resources.js';

import type { AccessResource, EffectiveAccess } from '../access-control/access.types.js';

/**
 * F1-FIX5: quem tem `audit.view` vê QUE houve a ação (quem, quando, a ação e a área), mas o
 * CONTEÚDO do evento (resumo com o nome do registro, `changes` e o id do registro) só quando o
 * perfil vê TODA aquela área — o mesmo critério da lista sem filtro (`workspaceListAccess` modo
 * `all`): dono; ou `view` sem "só os seus" e, nas áreas com escopo (financeiro, contas), sem
 * restrição de conta bancária/centro de custo. Área desconhecida: sem conteúdo (falha fechada).
 */

/** Áreas de acesso por recurso gravado na trilha (o financeiro antigo: `LEGACY_FINANCE_AUDIT_AREAS`). */
const NON_WORKSPACE_AUDIT_RESOURCES: Readonly<Record<string, readonly AccessResource[]>> = Object.freeze({
  // A trilha da própria auditoria e as sessões (entrar, sair, trocar de empresa) são de quem audita.
  audit: ['audit'],
  session: ['audit'],
  company: ['settings'],
  // F4-G2: trilha do envio da nota (nota fiscal), da configuração do envio automático e das exportações por competência.
  fiscal_document: ['fiscal'],
  fiscal_delivery_settings: ['fiscal_setup'],
  fiscal_batch_export: ['fiscal'],
  // F4-FIX-O18: título da F3 que a conferência da liquidação deixou para trás (o id é do título: notas fiscais E contas a receber).
  fiscal_settlement_link: ['fiscal', 'finance_receivables'],
  onboarding: ['settings'],
  limits: ['settings'],
  user: ['users'],
  access_profiles: ['users'],
  company_memberships: ['users'],
});

// F3-A1: cobranças, conciliação e lotes carregam conta bancária e centro de custo; perfil com escopo
// restrito não vê o conteúdo desses eventos (falha fechada; o escopo fino de cada rota é da H2).
const SCOPED_AREAS: ReadonlySet<AccessResource> = new Set([
  'finance_receivables', 'finance_payables', 'bank_accounts', 'charges', 'reconciliation', 'payment_batches',
]);

const AREA_LABELS: Readonly<Record<AccessResource, string>> = Object.freeze({
  customers: 'Clientes',
  products: 'Produtos',
  sales: 'Vendas',
  purchases: 'Compras',
  inventory: 'Estoque',
  pos: 'PDV',
  finance_receivables: 'Contas a receber',
  finance_payables: 'Contas a pagar',
  bank_accounts: 'Contas bancárias',
  fiscal: 'Notas fiscais',
  reports: 'Relatórios',
  inbox: 'Conversas',
  tasks: 'Tarefas',
  calendar: 'Agenda',
  documents: 'Documentos',
  contracts: 'Contratos',
  sofia: 'Sofia',
  settings: 'Configurações',
  users: 'Usuários e perfis',
  audit: 'Auditoria',
  suppliers: 'Fornecedores',
  commissions: 'Comissões',
  credit_checks: 'Consulta de crédito',
  data_imports: 'Importação de dados',
  privacy_requests: 'Pedidos de privacidade',
  charges: 'Cobranças',
  reconciliation: 'Conciliação bancária',
  payment_batches: 'Pagamentos em lote',
  finance_setup: 'Configurações do financeiro',
  fiscal_setup: 'Configurações fiscais',
  fiscal_received: 'Notas recebidas',
});

/** Áreas de acesso que o recurso do evento exige; lista vazia = desconhecido (nunca libera). */
export function auditAreasFor(resource: string): readonly AccessResource[] {
  if (Object.hasOwn(NON_WORKSPACE_AUDIT_RESOURCES, resource)) return NON_WORKSPACE_AUDIT_RESOURCES[resource]!;
  // F3-C5: eventos antigos do financeiro de workspace_records (o recurso foi cortado; a trilha fica).
  if (isLegacyFinanceResource(resource)) return LEGACY_FINANCE_AUDIT_AREAS[resource];
  if (Object.hasOwn(WORKSPACE_ACCESS_RESOURCE_MAP, resource)) {
    return [WORKSPACE_ACCESS_RESOURCE_MAP[resource as keyof typeof WORKSPACE_ACCESS_RESOURCE_MAP]];
  }
  if ((ACCESS_RESOURCES as readonly string[]).includes(resource)) return [resource as AccessResource];
  return [];
}

/** O perfil vê TODOS os registros da área (sem "só os seus" e sem escopo de conta/centro). */
function seesWholeArea(actorId: string, access: EffectiveAccess, area: AccessResource): boolean {
  if (!decideAccess(actorId, access, { resource: area, action: 'view' }).allowed) return false;
  const grants = access.grants.filter((grant) => grant.resource === area && grant.actions.includes('view'));
  if (grants.length === 0 || grants.every((grant) => grant.ownOnly === true)) return false;
  if (!SCOPED_AREAS.has(area)) return true;
  return access.scopes?.bankAccountIds === 'all' && (area === 'bank_accounts' || access.scopes?.costCenterIds === 'all');
}

/** Decide, para cada recurso do evento, se o conteúdo pode sair. Sem acesso conhecido: nada sai. */
export function auditContentVisibility(actorId: string, access: EffectiveAccess | undefined): (resource: string) => boolean {
  const cache = new Map<string, boolean>();
  return (resource) => {
    if (!access) return false;
    if (access.isOwner === true) return true;
    const known = cache.get(resource);
    if (known !== undefined) return known;
    const areas = auditAreasFor(resource);
    const visible = areas.length > 0 && areas.every((area) => seesWholeArea(actorId, access, area));
    cache.set(resource, visible);
    return visible;
  };
}

/** Resumo genérico, sem conteúdo: "Registro de Vendas alterado". */
export function restrictedAuditSummary(resource: string, action: string): string {
  const areas = auditAreasFor(resource);
  const area = areas.length === 0
    ? 'outra área'
    : areas.length > 1 && areas.every((item) => item === 'finance_receivables' || item === 'finance_payables')
      ? 'Financeiro'
      : AREA_LABELS[areas[0]!];
  const verb = /(?:^|[.:_-])(?:create|created|criar)$/u.test(action)
    ? 'criado'
    : /(?:^|[.:_-])(?:delete|deleted|remove|removed|excluir)$/u.test(action)
      ? 'excluído'
      : 'alterado';
  return `Registro de ${area} ${verb}`;
}
