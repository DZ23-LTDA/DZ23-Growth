import { canViewAllOf, requireAccess, requireAnyAccess, requireCompanyWideAccess } from '../../access-control/require-access.js';
import { AuditWriteError, auditHook } from '../../audit-trail/audit-writer.js';
import { successResponse } from '../../core/responses.js';
import { PricingApiError, toPricingHttpError } from '../../pricing/pricing-api.service.js';
import { PricingError } from '../../pricing/pricing.types.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { resolveWorkspaceRecordScope } from '../../workspace-records/workspace-records.validation.js';
import {
  activeQuerySchema,
  createCommissionRuleBodySchema,
  createPriceListBodySchema,
  createSalespersonBodySchema,
  idParamsSchema,
  replacePriceListItemsBodySchema,
  salesSettingsBodySchema,
  unitPriceQuerySchema,
  updateCommissionRuleBodySchema,
  updatePriceListBodySchema,
  updateSalespersonBodySchema,
} from './pricing.schemas.js';
import { reachWithOwnRecord } from '../../parties/own-record-party.js';
import { partyReach } from '../../parties/party-reach.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AccessTarget } from '../../access-control/access-policy.js';
import type { DatabaseService } from '../../database/index.js';
import type { AuditSink } from '../../audit-trail/audit-trail.service.js';
import type { PricingApiService, PricingContext, SalesSettingsCommand } from '../../pricing/pricing-api.service.js';
import type { PricingScope } from '../../pricing/pricing.repository.js';
import type {
  CommissionRule,
  CommissionRulePatch,
  PriceListItem,
  PriceListPatch,
  SalespersonPatch,
} from '../../pricing/pricing.types.js';

/**
 * F2-C3: rotas de preços, vendedores, regras de comissão e configurações de venda. Ordem (padrão
 * de rota da F2): sessão (401) → empresa ativa da sessão → RBAC `workspace:data:read|write` →
 * perfil de acesso (403 ACCESS_*) — tudo no `preValidation`, antes de ler o corpo — → zod (400) →
 * serviço numa transação da empresa com a trilha na mesma transação → `successResponse`.
 *
 * Acesso:
 *   - tabelas de preço, vendedores e preço unitário: ler com vendas: ver OU produtos: ver;
 *     gravar com configurações: editar;
 *   - regras de comissão: ler com comissões: ver ("só os seus": só as regras do vendedor ligado ao
 *     usuário e as de todos); gravar com comissões: aprovar;
 *   - configurações de venda (e numeração): configurações: editar;
 *   - regras de venda (só os campos que a venda e o PDF usam): vendas: ver.
 */
export type PricingRouteDependencies = {
  service: PricingApiService<unknown>;
  /** Trilha da app; sem ela, toda escrita é recusada (503: nada sem auditoria). */
  audit: AuditSink | undefined;
  /** O usuário é membro ATIVO da empresa da sessão? (vínculo do vendedor). */
  isActiveMember: (request: FastifyRequest, userId: string) => Promise<boolean>;
  /** Hoje da EMPRESA (AAAA-MM-DD) para o preço unitário sem `on`. */
  today: (scope: PricingScope) => Promise<string>;
  /** Banco para o passo que continua um registro da pessoa (`reachWithOwnRecord`); ausente no app em memória. */
  database?: Pick<DatabaseService, 'withTenantCompanyScope'>;
};

type Session = { scope: PricingScope; actorId: string };
type Permission = 'workspace:data:read' | 'workspace:data:write';

const READ_TARGETS: readonly AccessTarget[] = [{ resource: 'sales', action: 'view' }, { resource: 'products', action: 'view' }];

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil. */
export const pricingAccessFirst = {
  /** Tabelas de preço, vendedores e preço unitário: vendas OU produtos (ver). */
  readLists: () => async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:read');
    await requireAnyAccess(request, READ_TARGETS);
  },
  writeLists: () => async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:write');
    await requireAccess(request, { resource: 'settings', action: 'edit' });
  },
  readRules: () => async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:read');
    await requireAccess(request, { resource: 'commissions', action: 'view' });
  },
  writeRules: () => async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:write');
    await requireCompanyWideAccess(request, { resource: 'commissions', action: 'approve' }); // regra é da empresa, sem dono
  },
  /** R-F6-73: as regras que o formulário de venda e o PDF usam: vendas (ver). */
  readSalesRules: () => async (request: FastifyRequest) => {
    sessionOf(request, 'workspace:data:read');
    await requireAccess(request, { resource: 'sales', action: 'view' });
  },
  settings: (permission: Permission) => async (request: FastifyRequest) => {
    sessionOf(request, permission);
    await requireAccess(request, { resource: 'settings', action: 'edit' });
  },
};

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

function contextOf(request: FastifyRequest, dependencies: PricingRouteDependencies, session: Session): PricingContext {
  const sink = dependencies.audit;
  const hook = auditHook(request, sink);
  return {
    ...session,
    audit: async (event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await hook([event], transaction);
    },
  };
}

function idOf(request: FastifyRequest): string {
  return idParamsSchema.parse(request.params ?? {}).id;
}

/** Opcional exato: tira as chaves `undefined` (o domínio distingue ausente de `null`). */
function exact<T extends Record<string, unknown>>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}

/* ---------------------------------------- tabelas de preço ------------------------------------ */

export async function handleListPriceLists(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:read');
  const { active } = activeQuerySchema.parse(request.query ?? {});
  return successResponse({ items: await dependencies.service.listPriceLists(session.scope, active) }, request.id);
}

export async function handleGetPriceList(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:read');
  return successResponse({ priceList: await dependencies.service.getPriceList(session.scope, idOf(request)) }, request.id);
}

export async function handleCreatePriceList(request: FastifyRequest, reply: FastifyReply, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  const { idempotencyKey, ...body } = createPriceListBodySchema.parse(request.body);
  const { priceList, replayed } = await dependencies.service.createPriceList(contextOf(request, dependencies, session), idempotencyKey, {
    ...exact(body),
    items: (body.items ?? []).map((item) => exact(item) as PriceListItem),
  });
  return reply.status(replayed ? 200 : 201).send(successResponse({ priceList }, request.id));
}

export async function handleUpdatePriceList(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  const id = idOf(request);
  const patch = exact(updatePriceListBodySchema.parse(request.body ?? {})) as PriceListPatch & { version?: string };
  return successResponse({ priceList: await dependencies.service.updatePriceList(contextOf(request, dependencies, session), id, patch) }, request.id);
}

export async function handleReplacePriceListItems(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  const id = idOf(request);
  const { items, version } = replacePriceListItemsBodySchema.parse(request.body ?? {});
  const priceList = await dependencies.service.replacePriceListItems(contextOf(request, dependencies, session), id, items.map((item) => exact(item) as PriceListItem), version);
  return successResponse({ priceList }, request.id);
}

export async function handleDeletePriceList(request: FastifyRequest, reply: FastifyReply, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  await dependencies.service.deletePriceList(contextOf(request, dependencies, session), idOf(request));
  return reply.status(204).send();
}

/* ---------------------------------------- vendedores ------------------------------------------ */

async function assertMember(request: FastifyRequest, dependencies: PricingRouteDependencies, userId: string | null | undefined): Promise<void> {
  if (userId === undefined || userId === null) return;
  if (!(await dependencies.isActiveMember(request, userId))) {
    throw new PricingApiError(422, 'SALESPERSON_USER_NOT_MEMBER', 'Esse usuário não é membro ativo desta empresa. Convide a pessoa em Usuários ou deixe o vendedor sem usuário.', { userId });
  }
}

export async function handleListSalespeople(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:read');
  const { active } = activeQuerySchema.parse(request.query ?? {});
  return successResponse({ items: await dependencies.service.listSalespeople(session.scope, active) }, request.id);
}

export async function handleGetSalesperson(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:read');
  return successResponse({ salesperson: await dependencies.service.getSalesperson(session.scope, idOf(request)) }, request.id);
}

export async function handleCreateSalesperson(request: FastifyRequest, reply: FastifyReply, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  const { idempotencyKey, ...body } = createSalespersonBodySchema.parse(request.body);
  await assertMember(request, dependencies, body.userId);
  const { salesperson, replayed } = await dependencies.service.createSalesperson(contextOf(request, dependencies, session), idempotencyKey, exact(body));
  return reply.status(replayed ? 200 : 201).send(successResponse({ salesperson }, request.id));
}

export async function handleUpdateSalesperson(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  const id = idOf(request);
  const patch = exact(updateSalespersonBodySchema.parse(request.body ?? {})) as SalespersonPatch;
  await assertMember(request, dependencies, patch.userId);
  return successResponse({ salesperson: await dependencies.service.updateSalesperson(contextOf(request, dependencies, session), id, patch) }, request.id);
}

export async function handleDeleteSalesperson(request: FastifyRequest, reply: FastifyReply, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  await dependencies.service.deleteSalesperson(contextOf(request, dependencies, session), idOf(request));
  return reply.status(204).send();
}

/* ---------------------------------------- regras de comissão ---------------------------------- */

/**
 * "Só os seus" em comissões: os vendedores ligados ao usuário (`userId`). `null` = vê todas.
 * Sem vendedor ligado: lista vazia de ids → só as regras de todos.
 */
async function ownSalespeople(request: FastifyRequest, dependencies: PricingRouteDependencies, session: Session): Promise<string[] | null> {
  if (await canViewAllOf(request, 'commissions')) return null;
  const own = await dependencies.service.findSalespersonByUserId(session.scope, session.actorId);
  return own ? [own.id] : [];
}

export async function handleListCommissionRules(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:read');
  const { active } = activeQuerySchema.parse(request.query ?? {});
  const own = await ownSalespeople(request, dependencies, session);
  const items = await dependencies.service.listCommissionRules(session.scope, {
    ...(active === undefined ? {} : { active }),
    ...(own === null ? {} : { visibleToSalespersonIds: own }),
  });
  return successResponse({ items }, request.id);
}

export async function handleGetCommissionRule(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:read');
  const rule: CommissionRule = await dependencies.service.getCommissionRule(session.scope, idOf(request));
  const own = await ownSalespeople(request, dependencies, session);
  if (own !== null && rule.salespersonId !== null && !own.includes(rule.salespersonId)) {
    // F2-FIX6 (BAIXO): regra de outro vendedor responde como a inexistente (404), sem revelar que existe.
    throw toPricingHttpError(new PricingError('COMMISSION_RULE_NOT_FOUND'));
  }
  return successResponse({ rule }, request.id);
}

export async function handleCreateCommissionRule(request: FastifyRequest, reply: FastifyReply, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  const { idempotencyKey, ...body } = createCommissionRuleBodySchema.parse(request.body);
  const { rule, replayed } = await dependencies.service.createCommissionRule(contextOf(request, dependencies, session), idempotencyKey, exact(body));
  return reply.status(replayed ? 200 : 201).send(successResponse({ rule }, request.id));
}

export async function handleUpdateCommissionRule(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  const id = idOf(request);
  const patch = exact(updateCommissionRuleBodySchema.parse(request.body ?? {})) as CommissionRulePatch;
  return successResponse({ rule: await dependencies.service.updateCommissionRule(contextOf(request, dependencies, session), id, patch) }, request.id);
}

export async function handleDeleteCommissionRule(request: FastifyRequest, reply: FastifyReply, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  await dependencies.service.deleteCommissionRule(contextOf(request, dependencies, session), idOf(request));
  return reply.status(204).send();
}

/* ---------------------------------------- preço unitário e configurações ---------------------- */

export async function handleUnitPrice(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:read');
  const query = unitPriceQuerySchema.parse(request.query ?? {});
  // O item novo de um orçamento ou pedido da pessoa usa a tabela do cliente que já está nele.
  const reaches = query.partyId === undefined ? undefined : await reachWithOwnRecord(dependencies.database,
    partyReach(session.actorId, await request.server.access.forRequest(request), session.scope),
    { from: 'venda_em_aberto', scope: session.scope, actorId: session.actorId, partyId: query.partyId });
  const result = await dependencies.service.unitPrice(session.scope, { ...exact(query), on: query.on ?? await dependencies.today(session.scope) }, reaches);
  return successResponse(result, request.id);
}

export async function handleGetSalesSettings(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:read');
  return successResponse({ settings: await dependencies.service.getSettings(session.scope) }, request.id);
}

export async function handleGetPriceTaxGuide(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:read');
  return successResponse({ guide: await dependencies.service.priceTaxGuide(session.scope) }, request.id);
}

export async function handleGetSalesRules(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:read');
  return successResponse({ rules: await dependencies.service.getSalesRules(session.scope) }, request.id);
}

export async function handleUpdateSalesSettings(request: FastifyRequest, dependencies: PricingRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  const body = salesSettingsBodySchema.parse(request.body ?? {});
  const { nextNumbers, ...rest } = body;
  const command: SalesSettingsCommand = { ...exact(rest), ...(nextNumbers ? { nextNumbers: exact(nextNumbers) } : {}) };
  return successResponse({ settings: await dependencies.service.updateSettings(contextOf(request, dependencies, session), command) }, request.id);
}
