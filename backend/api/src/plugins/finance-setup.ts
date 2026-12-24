import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess, requireAnyAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { businessTimeZoneOf } from '../companies/business-time-zone.js';
import { successResponse } from '../core/responses.js';
import { BANK_ACCOUNT_KINDS } from '../finance/setup/setup.schema.js';
import { FinanceSetupService, postgresFinanceSetupBackend } from '../finance/setup/setup.service.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { DRE_GROUPS, businessToday } from '../../../shared/src/finance.js';
import { MAX_MONEY_CENTS } from '../../../shared/src/money.js';
import { documentQuery, documentParams, semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AccessTarget } from '../access-control/access-policy.js';
import type { AccessAction, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';
import type { FinanceSetupBackend, FinanceSetupContext, ScopeVisibility } from '../finance/setup/setup.service.js';

/**
 * F3-B4: API dos cadastros financeiros.
 *
 *   GET|POST     /api/finance/categories                  ver títulos (receber OU pagar) OU financeiro: ver | financeiro: editar
 *   GET|PATCH    /api/finance/categories/:id              idem
 *   POST         /api/finance/categories/:id/deactivate   financeiro: editar
 *   GET|POST     /api/finance/cost-centers(/:id)          idem às categorias; lista e detalhe no escopo de centro do perfil
 *   POST         /api/finance/cost-centers/:id/deactivate financeiro: editar
 *   GET|POST     /api/finance/bank-accounts(/:id)         contas: ver | criar | editar; no escopo de conta do perfil (fora → 404)
 *   POST         /api/finance/bank-accounts/:id/deactivate contas: excluir; saldo ≠ 0 → 409 BANK_ACCOUNT_HAS_BALANCE
 *   GET|PATCH    /api/finance/settings                    ver títulos OU financeiro: ver | financeiro: editar
 *
 * ("financeiro" = recurso `finance_setup`.) Ordem (padrão de rota da F2/F3): sessão (401) → empresa ativa
 * da sessão → RBAC `workspace:data:read|write` → perfil (403 ACCESS_*) — tudo no `preValidation`, antes
 * de ler o corpo — → zod (400) → serviço numa transação da empresa com a trilha na mesma transação →
 * `successResponse`. Respostas só com dados da empresa da sessão.
 *
 * Inventário de acesso: fragmento `f3-cadastros-financeiros`. Junção: `app.ts` chama
 * `registerFinanceSetupRoutes(app, financeSetup)` depois de `registerAccessControl` e de
 * `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export type FinanceSetupPluginDependencies = {
  /** Repositório + razão + transação. Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). App de teste: `inMemoryFinanceSetupBackend()`. */
  backend?: FinanceSetupBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** Hoje (AAAA-MM-DD, Brasília): abertura padrão da conta nova. */
  today?: () => string;
};

type Session = { scope: FinanceScope; actorId: string };
type Permission = 'workspace:data:read' | 'workspace:data:write';

/** Ler categorias, centros e configurações: quem vê qualquer título ou as configurações do financeiro. */
const SETUP_READERS: readonly AccessTarget[] = [
  { resource: 'finance_receivables', action: 'view' },
  { resource: 'finance_payables', action: 'view' },
  { resource: 'finance_setup', action: 'view' },
];

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400). Regras do cadastro voltam do domínio (B1) como 4xx.
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const NAME = z.string().max(500);
const INT = z.number().int();
const RATE_BP = INT.min(0).max(1000);
const idempotencyKey = z.string().trim().min(8).max(200);
const booleanQuery = z.enum(['true', 'false']).transform((value) => value === 'true');

const idParams = z.object({ id: UUID }).strict();
const categoriesQuery = z.object({ kind: z.enum(['receita', 'despesa']).optional(), active: booleanQuery.optional() }).strict();
const activeQuery = z.object({ active: booleanQuery.optional() }).strict();

const categoryFields = {
  parentId: UUID.nullable(),
  name: NAME,
  kind: z.enum(['receita', 'despesa']),
  dreGroup: z.enum(DRE_GROUPS),
  position: INT.min(0).max(100_000),
};
const createCategoryBody = z.object({
  idempotencyKey,
  name: categoryFields.name,
  parentId: categoryFields.parentId.optional(),
  kind: categoryFields.kind.optional(),
  dreGroup: categoryFields.dreGroup.optional(),
  position: categoryFields.position.optional(),
}).strict();
const updateCategoryBody = z.object({
  name: categoryFields.name.optional(),
  parentId: categoryFields.parentId.optional(),
  kind: categoryFields.kind.optional(),
  dreGroup: categoryFields.dreGroup.optional(),
  position: categoryFields.position.optional(),
  active: z.boolean().optional(),
}).strict();

const createCostCenterBody = z.object({ idempotencyKey, name: NAME, code: z.string().max(100).nullable().optional() }).strict();
const updateCostCenterBody = z.object({ name: NAME.optional(), code: z.string().max(100).nullable().optional(), active: z.boolean().optional() }).strict();

const OPENING_CENTS = INT.min(-MAX_MONEY_CENTS).max(MAX_MONEY_CENTS);
const bankAccountFields = {
  name: NAME,
  kind: z.enum(BANK_ACCOUNT_KINDS),
  bankCode: z.string().max(20).nullable(),
  branch: z.string().max(100).nullable(),
  accountNumber: z.string().max(100).nullable(),
  openingBalanceCents: OPENING_CENTS,
  openingDate: DATE,
  isDefault: z.boolean(),
};
const createBankAccountBody = z.object({
  idempotencyKey,
  name: bankAccountFields.name,
  kind: bankAccountFields.kind,
  bankCode: bankAccountFields.bankCode.optional(),
  branch: bankAccountFields.branch.optional(),
  accountNumber: bankAccountFields.accountNumber.optional(),
  openingBalanceCents: bankAccountFields.openingBalanceCents.optional(),
  openingDate: bankAccountFields.openingDate.optional(),
  isDefault: bankAccountFields.isDefault.optional(),
}).strict();
const updateBankAccountBody = z.object({
  name: bankAccountFields.name.optional(),
  kind: bankAccountFields.kind.optional(),
  bankCode: bankAccountFields.bankCode.optional(),
  branch: bankAccountFields.branch.optional(),
  accountNumber: bankAccountFields.accountNumber.optional(),
  openingBalanceCents: bankAccountFields.openingBalanceCents.optional(),
  openingDate: bankAccountFields.openingDate.optional(),
  isDefault: bankAccountFields.isDefault.optional(),
  active: z.boolean().optional(),
}).strict();
const emptyBody = z.object({}).strict().optional();

const updateSettingsBody = z.object({
  defaultFineBp: RATE_BP.optional(),
  defaultInterestMonthlyBp: RATE_BP.optional(),
  posCashAccountId: UUID.nullable().optional(),
  posCardAccountId: UUID.nullable().optional(),
  chargesAccountId: UUID.nullable().optional(),
  paymentBatchAccountId: UUID.nullable().optional(),
}).strict();

/* ------------------------------------------------------------------------------------------------
 * Documentação OpenAPI (esquema Fastify só descreve; quem valida é o zod, depois do acesso)
 * ---------------------------------------------------------------------------------------------- */

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object',
        required: ['code', 'message'],
        additionalProperties: true,
        properties: {
          code: { type: 'string', enum: [...codes] },
          message: { type: 'string' },
          details: { type: 'object', additionalProperties: true },
        },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'FINANCE_SETUP_PATCH_EMPTY'], 'Pedido inválido (campo fora do formato, campo desconhecido ou nada para alterar)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação');
const E404 = errorEnvelope(404, ['FINANCE_CATEGORY_NOT_FOUND', 'FINANCE_COST_CENTER_NOT_FOUND', 'FINANCE_BANK_ACCOUNT_NOT_FOUND'], 'Cadastro não encontrado nesta empresa (ou fora do escopo do perfil)');
const E409 = errorEnvelope(409, [
  'FINANCE_CATEGORY_NAME_DUPLICATE', 'FINANCE_COST_CENTER_NAME_DUPLICATE', 'FINANCE_COST_CENTER_CODE_DUPLICATE', 'FINANCE_SYSTEM_CATEGORY_LOCKED',
  'FINANCE_BANK_ACCOUNT_DEFAULT_INACTIVE', 'FINANCE_BANK_ACCOUNT_DEFAULT_CONFLICT', 'FINANCE_SETUP_KEY_IMMUTABLE', 'BANK_ACCOUNT_HAS_BALANCE',
  'BANK_ACCOUNT_OPENING_AFTER_ENTRIES', 'FINANCE_CATEGORY_IN_USE', 'FINANCE_BANK_ACCOUNT_IN_USE_BY_SETTINGS',
], 'Conflito com o que já está gravado');
const E422 = errorEnvelope(422, [
  'FINANCE_SETUP_INVALID', 'FINANCE_CATEGORY_PARENT_NOT_FOUND', 'FINANCE_CATEGORY_CYCLE', 'FINANCE_CATEGORY_DEPTH', 'FINANCE_CATEGORY_KIND_MISMATCH',
  'FINANCE_SETTINGS_ACCOUNT_INVALID',
], 'Regra do cadastro (árvore de categorias, banco de 3 dígitos, conta das configurações desta empresa e ativa)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');

const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404 };
const write = { 200: ok('Registro gravado (ou o mesmo de antes, com a mesma chave)'), 201: ok('Registro criado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Finance'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const READ_NOTE = 'Exige contas a receber: ver OU contas a pagar: ver OU configurações do financeiro: ver.';
const EDIT_NOTE = 'Exige configurações do financeiro: editar.';
const SCOPE_NOTE = 'Só as contas do escopo do perfil; conta fora dele → 404.';

const schemas = {
  listCategories: { tags, security, summary: 'Lista as categorias financeiras (plano de contas gerencial)', description: `Query: kind (receita|despesa), active (true|false). ${READ_NOTE}`, response: read },
  getCategory: { tags, security, params, summary: 'Categoria financeira', description: READ_NOTE, response: read },
  createCategory: {
    tags, security, summary: 'Cria categoria financeira (idempotente)',
    description: `Corpo { idempotencyKey, name, parentId?, kind? (receita|despesa), dreGroup?, position? }. Filha sem kind/dreGroup herda os da mãe; até 3 níveis; mãe do mesmo tipo. ${EDIT_NOTE}`,
    response: write,
  },
  updateCategory: { tags, security, params, summary: 'Altera categoria financeira', description: `Categoria do sistema só muda nome e posição. Categoria já usada em rateio ou no razão não troca entre receita e despesa (409 FINANCE_CATEGORY_IN_USE). ${EDIT_NOTE}`, response: write },
  deactivateCategory: { tags, security, params, summary: 'Desativa categoria financeira', description: `Categoria do sistema não desativa (409). ${EDIT_NOTE}`, response: write },
  listCostCenters: { tags, security, summary: 'Lista os centros de custo', description: `Query: active. Só os centros do escopo do perfil. ${READ_NOTE}`, response: read },
  getCostCenter: { tags, security, params, summary: 'Centro de custo', description: `Fora do escopo do perfil → 404. ${READ_NOTE}`, response: read },
  createCostCenter: { tags, security, summary: 'Cria centro de custo (idempotente)', description: `Corpo { idempotencyKey, name, code? }. ${EDIT_NOTE}`, response: write },
  updateCostCenter: { tags, security, params, summary: 'Altera centro de custo', description: EDIT_NOTE, response: write },
  deactivateCostCenter: { tags, security, params, summary: 'Desativa centro de custo', description: EDIT_NOTE, response: write },
  listBankAccounts: { tags, security, summary: 'Lista as contas bancárias e caixas', description: `Query: active. ${SCOPE_NOTE} Exige contas bancárias: ver.`, response: read },
  getBankAccount: { tags, security, params, summary: 'Conta bancária', description: `${SCOPE_NOTE} Exige contas bancárias: ver.`, response: read },
  createBankAccount: {
    tags, security, summary: 'Cria conta bancária ou caixa (idempotente)',
    description: 'Corpo { idempotencyKey, name, kind, bankCode? (3 dígitos), branch?, accountNumber?, openingBalanceCents? (centavos), openingDate? (padrão hoje), isDefault? }. Exige contas bancárias: criar.',
    response: write,
  },
  updateBankAccount: {
    tags, security, params, summary: 'Altera conta bancária',
    description: `Abertura depois do primeiro lançamento de caixa → 409 BANK_ACCOUNT_OPENING_AFTER_ENTRIES; active:false segue a regra de desativar. ${SCOPE_NOTE} Exige contas bancárias: editar.`,
    response: write,
  },
  deactivateBankAccount: {
    tags, security, params, summary: 'Desativa conta bancária',
    description: `Saldo (inicial + razão de caixa) diferente de zero → 409 BANK_ACCOUNT_HAS_BALANCE; conta padrão → 409; conta usada nas configurações do financeiro (dinheiro ou cartão do PDV, cobranças) → 409 FINANCE_BANK_ACCOUNT_IN_USE_BY_SETTINGS. ${SCOPE_NOTE} Exige contas bancárias: excluir.`,
    response: write,
  },
  getSettings: { tags, security, summary: 'Configurações do financeiro (juros, multa e contas padrão)', description: READ_NOTE, response: read },
  updateSettings: {
    tags, security, summary: 'Altera as configurações do financeiro',
    description: `Corpo { defaultFineBp? (0 a 1000), defaultInterestMonthlyBp? (0 a 1000), posCashAccountId?, posCardAccountId?, chargesAccountId?, paymentBatchAccountId? (conta ativa desta empresa ou null) }. ${EDIT_NOTE}`,
    response: write,
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil. */
const accessFirst = {
  readSetup: () => async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:read');
    await requireAnyAccess(request, SETUP_READERS);
  },
  editSetup: () => async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:write');
    await requireAccess(request, { resource: 'finance_setup', action: 'edit' });
  },
  bankAccounts: (action: AccessAction) => async (request: FastifyRequest) => {
    sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    await requireAccess(request, { resource: 'bank_accounts', action });
  },
};

/** Contas que o perfil enxerga para a ação (escopo de conta; "só os seus" não se aplica a conta → nenhuma). */
function bankAccountVisibility(request: FastifyRequest, access: EffectiveAccess, action: AccessAction): (ids: readonly string[]) => ScopeVisibility {
  if (access.isOwner) return () => 'all';
  const actorId = request.actor?.id ?? '';
  return (ids) => ids.filter((id) => decideAccess(actorId, access, { resource: 'bank_accounts', action, record: { bankAccountId: id } }).allowed);
}

/** Centros de custo do escopo do perfil (falha fechada: escopo malformado → nenhum). */
function costCenterVisibility(access: EffectiveAccess): ScopeVisibility {
  if (access.isOwner) return 'all';
  const scope = access.scopes?.costCenterIds;
  if (scope === 'all') return 'all';
  return Array.isArray(scope) ? scope.filter((id): id is string => typeof id === 'string') : [];
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerFinanceSetupRoutes(app: FastifyInstance, dependencies: FinanceSetupPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresFinanceSetupBackend(app.database) as FinanceSetupBackend<unknown>);
  const service = new FinanceSetupService(backend);
  const sink = dependencies.audit ?? auditSinkOf(app);
  // F4-H5 (F3 B1): a data padrão do saldo inicial é o "hoje" da EMPRESA (fuso dela), não o de São Paulo.
  const today = async (scope: FinanceScope): Promise<string> => dependencies.today?.()
    ?? backend.transaction(scope, async (tx) => businessToday(new Date(), await businessTimeZoneOf(backend.repository, tx, scope)));

  const contextOf = (request: FastifyRequest, session: Session): FinanceSetupContext => {
    const hook = auditHook(request, sink);
    return {
      ...session,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;
  const created = <T>(reply: FastifyReply, request: FastifyRequest, key: string, result: { record: T; replayed: boolean }) =>
    reply.status(result.replayed ? 200 : 201).send(successResponse({ [key]: result.record }, request.id));
  const accountsVisibleTo = async (request: FastifyRequest, action: AccessAction, scope: FinanceScope): Promise<ScopeVisibility> => {
    const access = await effectiveAccess(request);
    const pick = bankAccountVisibility(request, access, action);
    if (access.isOwner) return 'all';
    // Visibilidade por id: avalia o perfil para cada conta da empresa (lista pequena).
    const all = await service.listBankAccounts(scope, 'all');
    return pick(all.map((account) => account.id));
  };
  const r = accessFirst;

  /* categorias */
  app.get('/api/finance/categories', { schema: { ...schemas.listCategories, ...documentQuery(categoriesQuery) }, preValidation: r.readSetup() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = categoriesQuery.parse(request.query ?? {});
    const items = await service.listCategories(session.scope, { ...(query.kind ? { kind: query.kind } : {}), ...(query.active === undefined ? {} : { active: query.active }) });
    return successResponse({ items }, request.id);
  });
  app.get('/api/finance/categories/:id', { schema: { ...schemas.getCategory, ...documentParams(idParams) }, preValidation: r.readSetup() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse({ category: await service.getCategory(session.scope, idOf(request)) }, request.id);
  });
  app.post('/api/finance/categories', { schema: schemas.createCategory, preValidation: r.editSetup() }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { idempotencyKey: key, ...body } = createCategoryBody.parse(request.body);
    return created(reply, request, 'category', await service.createCategory(contextOf(request, session), key, exact(body)));
  });
  app.patch('/api/finance/categories/:id', { schema: schemas.updateCategory, preValidation: r.editSetup() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = updateCategoryBody.parse(request.body ?? {});
    return successResponse({ category: await service.updateCategory(contextOf(request, session), id, exact(body)) }, request.id);
  });
  app.post('/api/finance/categories/:id/deactivate', { schema: schemas.deactivateCategory, preValidation: r.editSetup() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    emptyBody.parse(request.body ?? undefined);
    return successResponse({ category: await service.deactivateCategory(contextOf(request, session), id) }, request.id);
  });

  /* centros de custo */
  app.get('/api/finance/cost-centers', { schema: { ...schemas.listCostCenters, ...documentQuery(activeQuery) }, preValidation: r.readSetup() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = activeQuery.parse(request.query ?? {});
    const visibility = costCenterVisibility(await effectiveAccess(request));
    return successResponse({ items: await service.listCostCenters(session.scope, visibility, query.active === undefined ? {} : { active: query.active }) }, request.id);
  });
  app.get('/api/finance/cost-centers/:id', { schema: { ...schemas.getCostCenter, ...documentParams(idParams) }, preValidation: r.readSetup() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const visibility = costCenterVisibility(await effectiveAccess(request));
    return successResponse({ costCenter: await service.getCostCenter(session.scope, visibility, idOf(request)) }, request.id);
  });
  app.post('/api/finance/cost-centers', { schema: schemas.createCostCenter, preValidation: r.editSetup() }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { idempotencyKey: key, ...body } = createCostCenterBody.parse(request.body);
    return created(reply, request, 'costCenter', await service.createCostCenter(contextOf(request, session), key, exact(body)));
  });
  app.patch('/api/finance/cost-centers/:id', { schema: schemas.updateCostCenter, preValidation: r.editSetup() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = updateCostCenterBody.parse(request.body ?? {});
    const visibility = costCenterVisibility(await effectiveAccess(request));
    return successResponse({ costCenter: await service.updateCostCenter(contextOf(request, session), visibility, id, exact(body)) }, request.id);
  });
  app.post('/api/finance/cost-centers/:id/deactivate', { schema: schemas.deactivateCostCenter, preValidation: r.editSetup() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    emptyBody.parse(request.body ?? undefined);
    const visibility = costCenterVisibility(await effectiveAccess(request));
    return successResponse({ costCenter: await service.deactivateCostCenter(contextOf(request, session), visibility, id) }, request.id);
  });

  /* contas bancárias */
  app.get('/api/finance/bank-accounts', { schema: { ...schemas.listBankAccounts, ...documentQuery(activeQuery) }, preValidation: r.bankAccounts('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = activeQuery.parse(request.query ?? {});
    const visibility = await accountsVisibleTo(request, 'view', session.scope);
    return successResponse({ items: await service.listBankAccounts(session.scope, visibility, query.active === undefined ? {} : { active: query.active }) }, request.id);
  });
  app.get('/api/finance/bank-accounts/:id', { schema: { ...schemas.getBankAccount, ...documentParams(idParams) }, preValidation: r.bankAccounts('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const id = idOf(request);
    const visibility = await accountsVisibleTo(request, 'view', session.scope);
    return successResponse({ bankAccount: await service.getBankAccount(session.scope, visibility, id) }, request.id);
  });
  app.post('/api/finance/bank-accounts', { schema: schemas.createBankAccount, preValidation: r.bankAccounts('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { idempotencyKey: key, ...body } = createBankAccountBody.parse(request.body);
    const input = exact({ ...body, openingDate: body.openingDate ?? await today(session.scope) });
    return created(reply, request, 'bankAccount', await service.createBankAccount(contextOf(request, session), key, input));
  });
  app.patch('/api/finance/bank-accounts/:id', { schema: schemas.updateBankAccount, preValidation: r.bankAccounts('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = updateBankAccountBody.parse(request.body ?? {});
    const visibility = await accountsVisibleTo(request, 'edit', session.scope);
    return successResponse({ bankAccount: await service.updateBankAccount(contextOf(request, session), visibility, id, exact(body)) }, request.id);
  });
  app.post('/api/finance/bank-accounts/:id/deactivate', { schema: schemas.deactivateBankAccount, preValidation: r.bankAccounts('delete') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    emptyBody.parse(request.body ?? undefined);
    const visibility = await accountsVisibleTo(request, 'delete', session.scope);
    return successResponse({ bankAccount: await service.deactivateBankAccount(contextOf(request, session), visibility, id) }, request.id);
  });

  /* configurações */
  app.get('/api/finance/settings', { schema: { ...schemas.getSettings, ...semFiltros() }, preValidation: r.readSetup() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse({ settings: await service.getSettings(session.scope) }, request.id);
  });
  app.patch('/api/finance/settings', { schema: schemas.updateSettings, preValidation: r.editSetup() }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = updateSettingsBody.parse(request.body ?? {});
    return successResponse({ settings: await service.updateSettings(contextOf(request, session), exact(body)) }, request.id);
  });
}

/** Opcional exato: tira as chaves `undefined` (o domínio distingue ausente de `null`). */
function exact<T extends Record<string, unknown>>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}
