import { requireAuthentication } from '../security/index.js';
import { decideAccess } from './access-policy.js';
import { accessResourceFor } from './workspace-resource-map.js';

import type { FastifyRequest } from 'fastify';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../workspace-records/workspace-records.types.js';
import type { AccessDenialCode, AccessTarget } from './access-policy.js';
import type { AccessAction, AccessResource, EffectiveAccess } from './access.types.js';

/**
 * Permissões finas aplicadas na requisição (F1-C3). O RBAC grosso (workspace:data:*) continua
 * antes; aqui decide o perfil de acesso da empresa da sessão (`app.access`, AccessService).
 */
export class AccessDeniedError extends Error {
  readonly statusCode = 403;

  constructor(readonly code: AccessDenialCode, message: string) {
    super(message);
    this.name = 'AccessDeniedError';
  }
}

const ACTION_VERBS: Readonly<Record<AccessAction, string>> = {
  view: 'ver',
  create: 'criar',
  edit: 'editar',
  delete: 'excluir',
  approve: 'aprovar',
};

const RESOURCE_LABELS: Readonly<Record<AccessResource, string>> = {
  customers: 'clientes',
  products: 'produtos',
  sales: 'vendas',
  purchases: 'compras',
  inventory: 'estoque',
  pos: 'o PDV',
  finance_receivables: 'contas a receber',
  finance_payables: 'contas a pagar',
  bank_accounts: 'contas bancárias',
  fiscal: 'notas fiscais',
  reports: 'relatórios',
  inbox: 'conversas',
  tasks: 'tarefas',
  calendar: 'a agenda',
  documents: 'documentos',
  contracts: 'contratos',
  sofia: 'a Sofia',
  settings: 'as configurações',
  users: 'usuários e perfis',
  audit: 'a auditoria',
  suppliers: 'fornecedores',
  commissions: 'comissões',
  credit_checks: 'a consulta de crédito',
  data_imports: 'a importação de dados',
  privacy_requests: 'os pedidos de privacidade',
  charges: 'cobranças',
  reconciliation: 'a conciliação bancária',
  payment_batches: 'pagamentos em lote',
  finance_setup: 'as configurações do financeiro',
};

export function accessDeniedMessage(code: AccessDenialCode, target: Pick<AccessTarget, 'resource' | 'action'>): string {
  const verb = ACTION_VERBS[target.action];
  if (code === 'ACCESS_OWN_ONLY') return `Você só pode ${verb} registros seus em ${RESOURCE_LABELS[target.resource]}.`;
  if (code === 'ACCESS_SCOPE_DENIED') return 'Este registro é de uma conta bancária ou centro de custo fora do seu perfil. Peça acesso ao dono ou a um administrador.';
  return `Você não tem permissão para ${verb} ${RESOURCE_LABELS[target.resource]}.`;
}

function accessService(request: FastifyRequest) {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service;
}

/** Nega com 403 `{ code, message }` quando o perfil não permite a ação. */
export async function requireAccess(request: FastifyRequest, target: AccessTarget): Promise<EffectiveAccess> {
  const access = await accessService(request).forRequest(request);
  const decision = decideAccess(request.actor?.id ?? '', access, target);
  if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, target));
  return access;
}

/**
 * F1-FIX14: hook de rota (`preValidation`) que decide pelo perfil ANTES da validação do esquema
 * (corpo, parâmetros), do módulo, da licença e do banco. Sem sessão continua 401.
 */
export function accessFirst(target: AccessTarget) {
  return async (request: FastifyRequest): Promise<void> => {
    requireAuthentication(request);
    await requireAccess(request, target);
  };
}

/**
 * F1-FIX14: pré-checagem quando a ação exata só se sabe depois (uso do arquivo, ferramenta da
 * operação): nega com 403 se o perfil não tem NENHUMA das ações; a conferência exata vem depois.
 */
export async function requireAnyAccess(request: FastifyRequest, targets: readonly AccessTarget[]): Promise<EffectiveAccess> {
  const access = await accessService(request).forRequest(request);
  const actorId = request.actor?.id ?? '';
  if (targets.some((target) => decideAccess(actorId, access, target).allowed)) return access;
  const first = targets[0]!;
  throw new AccessDeniedError('ACCESS_ACTION_DENIED', accessDeniedMessage('ACCESS_ACTION_DENIED', first));
}

/** Catálogos do financeiro: ler com finance_payables, gravar exige settings.edit (mapa da C2). */
const FINANCE_CATALOGS = new Set<WorkspaceRecordResource>(['finance-categories', 'finance-cost-centers']);

/** Alvo de acesso de um registro de workspace para uma ação. */
export function workspaceAccessTarget(resource: WorkspaceRecordResource, record: WorkspaceRecordData | undefined, action: AccessAction): AccessTarget {
  if (FINANCE_CATALOGS.has(resource)) {
    return action === 'view' ? { resource: 'finance_payables', action: 'view' } : { resource: 'settings', action: 'edit' };
  }
  const data = record ?? {};
  const target: AccessTarget = { resource: accessResourceFor(resource, data), action };
  if (!record) return target;
  return {
    ...target,
    record: {
      ...(typeof data.ownerId === 'string' ? { ownerId: data.ownerId } : {}),
      bankAccountId: typeof data.bankAccountId === 'string' ? data.bankAccountId : null,
      costCenterId: typeof data.costCenterId === 'string' ? data.costCenterId : null,
    },
  };
}

export async function requireWorkspaceAccess(
  request: FastifyRequest,
  resource: WorkspaceRecordResource,
  action: AccessAction,
  record?: WorkspaceRecordData,
): Promise<EffectiveAccess> {
  return requireAccess(request, workspaceAccessTarget(resource, record, action));
}

/**
 * F1-FIX12 item 7: decisão de acesso ANTES de validar o corpo, o estado ou chamar a cobrança.
 * Confere só a ação no recurso (sem registro, sem consultar o banco): quem não tem a ação recebe
 * 403 sempre, nunca 404/409/422, e nada de cobrança ou transição roda por ele. No financeiro o
 * recurso sai da direção do PRÓPRIO corpo; sem direção no corpo, na criação vale "a receber"
 * (o padrão de `accessResourceFor`) e na edição/exclusão basta a ação em uma das direções — a
 * conferência completa com o registro (direção gravada, dono, conta e centro) continua depois.
 */
export async function requireWorkspaceActionFirst(
  request: FastifyRequest,
  resource: WorkspaceRecordResource,
  action: AccessAction,
  rawBody?: unknown,
): Promise<void> {
  const body = rawBody !== null && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody as Record<string, unknown> : {};
  if (resource === 'finance' && typeof body.direction !== 'string' && action !== 'create') {
    const access = await accessService(request).forRequest(request);
    const actorId = request.actor?.id ?? '';
    const candidates = possibleAccessResources(resource);
    if (candidates.some((candidate) => decideAccess(actorId, access, { resource: candidate, action }).allowed)) return;
    const target = { resource: candidates[0]!, action };
    throw new AccessDeniedError('ACCESS_ACTION_DENIED', accessDeniedMessage('ACCESS_ACTION_DENIED', target));
  }
  const direction = resource === 'finance' && typeof body.direction === 'string' ? { direction: body.direction } : {};
  const target = workspaceAccessTarget(resource, undefined, action);
  await requireAccess(request, resource === 'finance' ? { ...target, resource: accessResourceFor(resource, direction) } : target);
}

/** Recursos de acesso que um recurso de registro pode exigir (finance depende da direção). */
function possibleAccessResources(resource: WorkspaceRecordResource): AccessResource[] {
  if (FINANCE_CATALOGS.has(resource)) return ['finance_payables'];
  if (resource === 'finance') return ['finance_receivables', 'finance_payables'];
  return [accessResourceFor(resource, {})];
}

const SCOPED: ReadonlySet<AccessResource> = new Set(['finance_receivables', 'finance_payables', 'bank_accounts']);

export type WorkspaceListAccess =
  | { mode: 'denied'; error: AccessDeniedError }
  | { mode: 'all'; access: EffectiveAccess }
  | { mode: 'filtered'; access: EffectiveAccess };

/**
 * Como listar: `denied` quando o perfil não vê nenhum registro do recurso (403, não lista vazia);
 * `all` quando vê todos (paginação do banco); `filtered` quando a visão depende do registro
 * (ownOnly, escopo de conta/centro de custo, ou só uma das direções do financeiro) — aí a lista
 * e o total saem do filtro, nunca da contagem do banco (risco 2).
 */
export async function workspaceListAccess(request: FastifyRequest, resource: WorkspaceRecordResource): Promise<WorkspaceListAccess> {
  const access = await accessService(request).forRequest(request);
  if (access.isOwner) return { mode: 'all', access };
  const actorId = request.actor?.id ?? '';
  const candidates = possibleAccessResources(resource);
  const viewable = candidates.filter((candidate) => decideAccess(actorId, access, { resource: candidate, action: 'view' }).allowed);
  if (viewable.length === 0) {
    const target = { resource: candidates[0]!, action: 'view' as const };
    return { mode: 'denied', error: new AccessDeniedError('ACCESS_ACTION_DENIED', accessDeniedMessage('ACCESS_ACTION_DENIED', target)) };
  }
  if (FINANCE_CATALOGS.has(resource)) return { mode: 'all', access };
  const unrestricted = viewable.length === candidates.length && viewable.every((candidate) => {
    const grants = access.grants.filter((grant) => grant.resource === candidate && grant.actions.includes('view'));
    if (grants.every((grant) => grant.ownOnly)) return false;
    if (!SCOPED.has(candidate)) return true;
    return access.scopes.bankAccountIds === 'all' && (candidate === 'bank_accounts' || access.scopes.costCenterIds === 'all');
  });
  return { mode: unrestricted ? 'all' : 'filtered', access };
}

/**
 * F1-FIX3 item 7: listas que não são registros de workspace (vendas e movimentos do PDV, chaves de
 * API). Só lista quem vê TODOS os itens do recurso: dono, ou concessão de `view` sem "só os seus".
 * Sem contexto de empresa, sem serviço de acesso ou com erro: false (falha fechada).
 */
export async function canViewAllOf(request: FastifyRequest, resource: AccessResource): Promise<boolean> {
  try {
    const access = await accessService(request).forRequest(request);
    if (access.isOwner === true) return true;
    if (!decideAccess(request.actor?.id ?? '', access, { resource, action: 'view' }).allowed) return false;
    return access.grants.some((grant) => grant.resource === resource && grant.actions.includes('view') && grant.ownOnly !== true);
  } catch {
    return false;
  }
}

/** Só os registros que o perfil pode ver. Sem contexto de empresa, nenhum. */
export async function filterByAccess<T extends WorkspaceRecordData>(
  request: FastifyRequest,
  resource: WorkspaceRecordResource,
  records: T[],
): Promise<T[]> {
  let access: EffectiveAccess;
  try {
    access = await accessService(request).forRequest(request);
  } catch (error) {
    // F1-FIX5 item 2.5: falha fechada, mas registrada. Só o tipo do erro e quantos registros
    // ficaram de fora; nada do conteúdo dos registros vai para o log.
    request.log?.error?.({
      event: 'access_filter_failed',
      resource,
      recordCount: records.length,
      errorName: error instanceof Error ? error.name : typeof error,
      ...(isRecordWithCode(error) ? { errorCode: error.code } : {}),
      requestId: request.id,
    }, 'filtro de acesso falhou: nenhum registro foi mostrado');
    return [];
  }
  const actorId = request.actor?.id ?? '';
  return records.filter((record) => decideAccess(actorId, access, workspaceAccessTarget(resource, record, 'view')).allowed);
}

function isRecordWithCode(value: unknown): value is { code: string } {
  return typeof value === 'object' && value !== null && typeof (value as { code?: unknown }).code === 'string';
}
