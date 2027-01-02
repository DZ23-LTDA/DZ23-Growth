import { supportsOwnOnly } from './access.types.js';
import { requireAuthentication } from '../security/index.js';
import { decideAccess } from './access-policy.js';
import { AccessContextError } from './access.service.js';
import { inBusinessUnits } from '../workspace-records/workspace-records.types.js';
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
  fiscal_setup: 'as configurações fiscais',
  fiscal_received: 'as notas recebidas',
  service_orders: 'as ordens de serviço',
};

/** "em" + rótulo, com a contração quando o rótulo começa por artigo ("em o PDV" → "no PDV", "em a agenda" → "na agenda"). */
function withEm(label: string): string {
  const match = /^(os|as|o|a) (.+)$/u.exec(label);
  if (!match) return `em ${label}`;
  return `n${match[1]} ${match[2]}`;
}

/** O nome da área como aparece nas mensagens ("contas bancárias", "a conciliação bancária"). */
export const accessResourceLabel = (resource: AccessResource): string => RESOURCE_LABELS[resource];

export function accessDeniedMessage(code: AccessDenialCode, target: Pick<AccessTarget, 'resource' | 'action'>): string {
  const verb = ACTION_VERBS[target.action];
  if (code === 'ACCESS_OWN_ONLY' && !supportsOwnOnly(target.resource)) {
    return `O seu perfil está com "só os próprios registros" ${withEm(RESOURCE_LABELS[target.resource])}, que é da empresa inteira, então não dá acesso. Peça a quem administra os perfis para escolher o que você pode ver.`;
  }
  if (code === 'ACCESS_OWN_ONLY') return `Você só pode ${verb} registros seus ${withEm(RESOURCE_LABELS[target.resource])}.`;
  if (code === 'ACCESS_SCOPE_DENIED') return 'Este registro é de uma conta bancária ou centro de custo fora do seu perfil. Peça acesso ao dono ou a um administrador.';
  return `Você não tem permissão para ${verb} ${RESOURCE_LABELS[target.resource]}.`;
}

function accessService(request: FastifyRequest) {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service;
}

/** A ação num recurso, sem registro. Com um registro já lido, a resposta é a de `record-access.ts` (o tipo recusa aqui). */
export type ActionTarget = Omit<AccessTarget, 'record'> & { record?: never };

/** Nega com 403 `{ code, message }` quando o perfil não permite a ação. */
export async function requireAccess(request: FastifyRequest, target: ActionTarget): Promise<EffectiveAccess> {
  return requireTarget(request, target);
}

async function requireTarget(request: FastifyRequest, target: AccessTarget): Promise<EffectiveAccess> {
  const access = await accessService(request).forRequest(request);
  const decision = decideAccess(request.actor?.id ?? '', access, target);
  if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, target));
  return access;
}

/**
 * F4-H6: dado da empresa inteira, sem dono por registro (ex.: notas recebidas pela distribuição DF-e): `requireAccess` e, se
 * TODAS as concessões que dão a ação forem "só os seus", 403 ACCESS_OWN_ONLY (falha fechada: não há o que filtrar). O dono
 * sempre passa.
 */
export async function requireCompanyWideAccess(request: FastifyRequest, target: ActionTarget): Promise<EffectiveAccess> {
  const access = await requireAccess(request, target);
  if (access.isOwner) return access;
  const grants = access.grants.filter((grant) => grant.resource === target.resource && grant.actions.includes(target.action));
  if (grants.length === 0 || grants.every((grant) => grant.ownOnly)) {
    throw new AccessDeniedError('ACCESS_OWN_ONLY', accessDeniedMessage('ACCESS_OWN_ONLY', target));
  }
  return access;
}

/**
 * F1-FIX14: hook de rota (`preValidation`) que decide pelo perfil ANTES da validação do esquema
 * (corpo, parâmetros), do módulo, da licença e do banco. Sem sessão continua 401.
 */
export function accessFirst(target: ActionTarget) {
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

/**
 * FIX-F6-W1 (R-F6-01): registros de workspace que já eram do recurso `reports` antes da F6 — os relatórios salvos antigos e
 * a configuração da saúde do cliente (uma por empresa). Na F6, "só os seus" em `reports` vale para as PRÓPRIAS definições,
 * visões, exportações e agendamentos (tabelas `report_*`); `view` de `reports` continua livre (plano F6, significado das
 * ações). Por isso VER estes registros decide só pela ação (sem o dono do registro), como antes da F6, quando financeiro e
 * contador tinham `reports` [view] livre. Gravar (criar, editar, arquivar) continua pela regra do registro: "só os seus"
 * só edita o que a pessoa criou.
 */
const VIEW_FREE_WORKSPACE_RESOURCES: ReadonlySet<WorkspaceRecordResource> = new Set<WorkspaceRecordResource>(['reports', 'health-score-settings']);

/**
 * Alvo de acesso de um registro de workspace para uma ação. F3-C5: o financeiro antigo (títulos, categorias
 * e centros de custo em JSON) não tem mais alvo — `accessResourceFor` responde 410 RESOURCE_MOVED.
 */
export function workspaceAccessTarget(resource: WorkspaceRecordResource, record: WorkspaceRecordData | undefined, action: AccessAction): AccessTarget {
  const data = record ?? {};
  const target: AccessTarget = { resource: accessResourceFor(resource, data), action };
  if (!record) return target;
  // FIX-F6-W1: ver um registro antigo de `reports` não depende do dono (o "só os seus" de reports é das peças da F6).
  if (action === 'view' && VIEW_FREE_WORKSPACE_RESOURCES.has(resource)) return target;
  return {
    ...target,
    record: {
      ...(typeof data.ownerId === 'string' ? { ownerId: data.ownerId } : {}),
      bankAccountId: typeof data.bankAccountId === 'string' ? data.bankAccountId : null,
      costCenterId: typeof data.costCenterId === 'string' ? data.costCenterId : null,
    },
  };
}

/** A ação no recurso de um registro genérico. `draft` é o que está sendo gravado agora, nunca um registro lido do banco. */
export async function requireWorkspaceAccess(
  request: FastifyRequest,
  resource: WorkspaceRecordResource,
  action: AccessAction,
  draft?: WorkspaceRecordData,
): Promise<EffectiveAccess> {
  return requireTarget(request, workspaceAccessTarget(resource, draft, action));
}

/**
 * F1-FIX12 item 7: decisão de acesso ANTES de validar o corpo, o estado ou chamar a cobrança.
 * Confere só a ação no recurso (sem registro, sem consultar o banco): quem não tem a ação recebe
 * 403 sempre, nunca 404/409/422, e nada de cobrança ou transição roda por ele. A conferência
 * completa com o registro (dono, unidade) continua depois. O corpo não muda o recurso exigido
 * (desde a F3-C5 nenhum recurso de registro depende dele; o financeiro antigo responde 410).
 */
export async function requireWorkspaceActionFirst(
  request: FastifyRequest,
  resource: WorkspaceRecordResource,
  action: AccessAction,
  _rawBody?: unknown,
): Promise<void> {
  await requireTarget(request, workspaceAccessTarget(resource, undefined, action));
}

/** Recursos de acesso que um recurso de registro exige. */
function possibleAccessResources(resource: WorkspaceRecordResource): AccessResource[] {
  return [accessResourceFor(resource)];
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
  const unrestricted = viewable.length === candidates.length && viewable.every((candidate) => {
    const grants = access.grants.filter((grant) => grant.resource === candidate && grant.actions.includes('view'));
    // FIX-F6-W1: nos registros antigos de `reports`, ver não depende de "só os seus" (veja VIEW_FREE_WORKSPACE_RESOURCES).
    if (grants.every((grant) => grant.ownOnly) && !VIEW_FREE_WORKSPACE_RESOURCES.has(resource)) return false;
    if (!SCOPED.has(candidate)) return true;
    return access.scopes.bankAccountIds === 'all' && (candidate === 'bank_accounts' || access.scopes.costCenterIds === 'all');
  });
  return { mode: unrestricted ? 'all' : 'filtered', access };
}

/**
 * F1-FIX3 item 7: listas que não são registros de workspace (vendas e movimentos do PDV, chaves de
 * API). Só lista quem vê TODOS os itens do recurso: dono, ou concessão de `view` sem "só os seus".
 * Sem contexto de empresa ou sem serviço de acesso: false (falha fechada). Perfil que não pôde ser lido é erro: não vira "você não vê".
 */
export async function canViewAllOf(request: FastifyRequest, resource: AccessResource): Promise<boolean> {
  if (!request.server?.access) return false;
  try {
    const access = await accessService(request).forRequest(request);
    if (access.isOwner === true) return true;
    if (!decideAccess(request.actor?.id ?? '', access, { resource, action: 'view' }).allowed) return false;
    return access.grants.some((grant) => grant.resource === resource && grant.actions.includes('view') && grant.ownOnly !== true);
  } catch (error) {
    if (error instanceof AccessContextError) return false;
    throw error;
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
  const units = access.isOwner ? 'all' : request.authContext?.businessUnitIds ?? [];
  return records.filter((record) => inBusinessUnits(resource, record, units) && decideAccess(actorId, access, workspaceAccessTarget(resource, record, 'view')).allowed);
}

function isRecordWithCode(value: unknown): value is { code: string } {
  return typeof value === 'object' && value !== null && typeof (value as { code?: unknown }).code === 'string';
}
