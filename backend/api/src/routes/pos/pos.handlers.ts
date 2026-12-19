import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';

import { decideAccess } from '../../access-control/access-policy.js';
import { canViewAllOf, requireAccess, requireCompanyWideAccess } from '../../access-control/require-access.js';
import { successResponse } from '../../core/responses.js';
import { RouteMovedError, movedPathWithId } from '../../core/route-moved.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { resolveWorkspaceRecordScope } from '../../workspace-records/index.js';
import { posCashRegisters, posSales } from '../../pos/index.js';
import { posCompanyQuerySchema } from './pos.schemas.js';
import { requirePosModule } from './pos-module.js';

import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../../access-control/access.types.js';
import type { DatabaseService } from '../../database/index.js';
import type { SuccessResponse } from '../../core/responses.js';
import type {
  PosCashMovement,
  PosCashRegister,
  PosSale,
} from '../../pos/index.js';

/*
 * F1-FIX13: abrir/fechar/reabrir caixa, vender, cancelar, sangria/suprimento e o caixa atual
 * decidem pelo perfil de acesso (`pos`) logo depois do RBAC, antes do corpo e do banco.
 * F1-FIX16: logo depois do perfil, o módulo PDV ligado na empresa e a licença com o PDV
 * (requirePosModule), como no estoque e nas notas fiscais: autenticação → perfil → módulo/licença
 * → corpo/banco.
 */
export async function handleGetCurrentRegister(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PosCashRegister | null>> {
  const scope = resolvePosScope(request, 'workspace:data:read');
  const access = await requireAccess(request, { resource: 'pos', action: 'view' });
  await requirePosModule(app, scope);
  const register = await app.pos.getCurrentRegister(scope);
  // FIX-F5-O0: "só os seus" vê só o próprio turno; o de outro operador volta como "não há caixa aberto".
  if (register && isOwnOnly(request, access, 'view')) {
    const owner = await posShiftOwners(app).registerOwner(scope, register.id);
    if (!owns(request, access, 'view', owner)) return successResponse(null, request.id);
  }
  return successResponse(register, request.id);
}

/** F5-L1: escrita antiga do PDV cortada — perfil (pos.create), módulo/licença do PDV e depois 410 RESOURCE_MOVED com o caminho novo; nada é lido nem gravado. */
export async function handleOpenRegister(request: FastifyRequest, app: FastifyInstance): Promise<never> {
  requireAuthentication(request);
  const scope = resolvePosScope(request, 'workspace:data:write');
  await requireAccess(request, { resource: 'pos', action: 'create' });
  await requirePosModule(app, scope);
  const next = '/api/pos/v2/shifts';
  throw new RouteMovedError(next, `Abrir o caixa pelo caminho antigo foi desligado: abra o turno escolhendo o terminal (${next}).`);
}

/** F5-L1: escrita antiga do PDV cortada — perfil (pos.edit), módulo/licença do PDV e depois 410 RESOURCE_MOVED com o caminho novo; nada é lido nem gravado. */
export async function handleCloseRegister(request: FastifyRequest, app: FastifyInstance): Promise<never> {
  requireAuthentication(request);
  const scope = resolvePosScope(request, 'workspace:data:write');
  await requireAccess(request, { resource: 'pos', action: 'edit' });
  await requirePosModule(app, scope);
  const next = movedPathWithId('/api/pos/v2/shifts/:id/close', request.params);
  throw new RouteMovedError(next, `Fechar o caixa pelo caminho antigo foi desligado: feche o turno com a contagem por forma de pagamento (${next}).`);
}

/** F5-L1: escrita antiga do PDV cortada — perfil (pos.approve), módulo/licença do PDV e depois 410 RESOURCE_MOVED com o caminho novo; nada é lido nem gravado. */
export async function handleReopenRegister(request: FastifyRequest, app: FastifyInstance): Promise<never> {
  requireAuthentication(request);
  const scope = resolvePosScope(request, 'workspace:data:write');
  await requireAccess(request, { resource: 'pos', action: 'approve' });
  await requirePosModule(app, scope);
  const next = movedPathWithId('/api/pos/v2/shifts/:id/reopen', request.params);
  throw new RouteMovedError(next, `Reabrir o caixa pelo caminho antigo foi desligado: reabra o turno com a prévia e a aprovação (${next}).`);
}

export async function handleListSales(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PosSale[]>> {
  const scope = resolvePosScope(request, 'workspace:data:read');
  // F2-F1 (dívida da F1): sem `pos.view` → 403 ACCESS_ACTION_DENIED (era lista vazia), antes do módulo e do banco.
  await requireAccess(request, { resource: 'pos', action: 'view' });
  await requirePosModule(app, scope);
  // F1-FIX3 item 7 (risco 2): vê só as suas (venda do PDV não tem dono) → nenhuma venda (falha fechada).
  if (!(await canViewAllOf(request, 'pos'))) return successResponse([], request.id);
  return successResponse(await app.pos.listSales(scope), request.id);
}

/** F5-L1: escrita antiga do PDV cortada — perfil (pos.create), módulo/licença do PDV e depois 410 RESOURCE_MOVED com o caminho novo; nada é lido nem gravado. */
export async function handleFinalizeSale(request: FastifyRequest, app: FastifyInstance): Promise<never> {
  requireAuthentication(request);
  const scope = resolvePosScope(request, 'workspace:data:write');
  await requireAccess(request, { resource: 'pos', action: 'create' });
  await requirePosModule(app, scope);
  const next = '/api/pos/v2/sales';
  throw new RouteMovedError(next, `Vender pelo caminho antigo (valores em reais calculados no navegador) foi desligado: a venda usa a prévia do servidor em centavos (${next}).`);
}

/** F5-L1: escrita antiga do PDV cortada — perfil (pos.delete), módulo/licença do PDV e depois 410 RESOURCE_MOVED com o caminho novo; nada é lido nem gravado. */
export async function handleCancelSale(request: FastifyRequest, app: FastifyInstance): Promise<never> {
  requireAuthentication(request);
  const scope = resolvePosScope(request, 'workspace:data:write');
  await requireAccess(request, { resource: 'pos', action: 'delete' });
  await requirePosModule(app, scope);
  const next = movedPathWithId('/api/pos/v2/sales/:id/cancel', request.params);
  throw new RouteMovedError(next, `Cancelar venda pelo caminho antigo foi desligado: o cancelamento usa a prévia e a confirmação (${next}).`);
}

export async function handleListCashMovements(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PosCashMovement[]>> {
  const scope = resolvePosScope(request, 'workspace:data:read');
  await requireAccess(request, { resource: 'pos', action: 'view' });
  await requirePosModule(app, scope);
  if (!(await canViewAllOf(request, 'pos'))) return successResponse([], request.id);
  return successResponse(await app.pos.listCashMovements(scope), request.id);
}

/** F5-L1: escrita antiga do PDV cortada — perfil (pos.create), módulo/licença do PDV e depois 410 RESOURCE_MOVED com o caminho novo; nada é lido nem gravado. */
export async function handleCreateCashMovement(request: FastifyRequest, app: FastifyInstance): Promise<never> {
  requireAuthentication(request);
  const scope = resolvePosScope(request, 'workspace:data:write');
  await requireAccess(request, { resource: 'pos', action: 'create' });
  await requirePosModule(app, scope);
  const next = '/api/pos/v2/shifts/:id/cash-movements';
  throw new RouteMovedError(next, `Sangria e suprimento pelo caminho antigo foram desligados: lance no turno aberto (${next}).`);
}

export async function handleGetIntegrationOutboxStatus(
  request: FastifyRequest,
  app: FastifyInstance,
) {
  const scope = resolvePosScope(request, 'workspace:data:read');
  // FIX-F5-O0: diagnóstico das vendas da empresa inteira; "só os seus" não tem o que filtrar → 403 ACCESS_OWN_ONLY.
  await requireCompanyWideAccess(request, { resource: 'pos', action: 'view' });
  await requirePosModule(app, scope);
  return successResponse(await app.pos.getIntegrationOutboxStatus(scope), request.id);
}

/*
 * FIX-F5-O0 — "só os seus" no caixa antigo (ADR-0008 §2.1/§2.2): o dono do turno é quem o abriu (`created_by` de
 * pos_cash_registers) e a venda tem dono pelo turno. Quem tem a ação só com "só os seus" lê e grava só o próprio turno:
 * caixa atual de outro → null (como sem caixa); fechar, reabrir, vender, sangria/suprimento ou cancelar em turno alheio →
 * 403 ACCESS_OWN_ONLY. Dono, administrador e qualquer concessão sem "só os seus" não leem o dono (nada muda para eles).
 * F5-D2: a leitura do dono antes da transação ficou só como recusa antecipada (preparar fora); a decisão que vale é a do
 * serviço, DENTRO da trava do turno (`ownerOnly` repassado a fechar, reabrir, sangria/suprimento e vender): entre a leitura
 * e a gravação o turno aberto do "Caixa 1" pode ter mudado de dono (fechou e outro operador abriu).
 */

export type PosShiftOwner = { found: boolean; ownerId?: string };

export type PosHandlerScope = ReturnType<typeof resolvePosScope>;

export interface PosShiftOwnerReader {
  registerOwner(scope: PosHandlerScope, registerId: string): Promise<PosShiftOwner>;
  openRegisterOwner(scope: PosHandlerScope): Promise<PosShiftOwner>;
  saleOwner(scope: PosHandlerScope, saleId: string): Promise<PosShiftOwner>;
}

/** Leitor do dono do turno no Postgres, com o mesmo filtro de unidade do repositório do PDV. */
export class DatabasePosShiftOwnerReader implements PosShiftOwnerReader {
  constructor(private readonly database: DatabaseService) {}

  async registerOwner(scope: PosHandlerScope, registerId: string): Promise<PosShiftOwner> {
    const rows = await this.database.withTenantScope(scope, async (db) => db.select({ ownerId: posCashRegisters.createdBy })
      .from(posCashRegisters)
      .where(and(
        eq(posCashRegisters.id, registerId),
        eq(posCashRegisters.tenantId, scope.tenantId),
        eq(posCashRegisters.companyId, scope.companyId),
        visibleUnit(posCashRegisters.businessUnitId, scope),
        isNull(posCashRegisters.deletedAt),
      ))
      .limit(1)
      .execute());
    return ownerOf(rows[0]);
  }

  async openRegisterOwner(scope: PosHandlerScope): Promise<PosShiftOwner> {
    // O mesmo turno que o serviço usa para vender e lançar sangria/suprimento: o aberto mais recente do "Caixa 1" visível
    // (F5-D2: com vários terminais, o caminho antigo fica no "Caixa 1").
    const rows = await this.database.withTenantScope(scope, async (db) => db.select({ ownerId: posCashRegisters.createdBy })
      .from(posCashRegisters)
      .where(and(
        eq(posCashRegisters.tenantId, scope.tenantId),
        eq(posCashRegisters.companyId, scope.companyId),
        visibleUnit(posCashRegisters.businessUnitId, scope),
        inArray(posCashRegisters.status, ['aberto', 'fechando']),
        isNull(posCashRegisters.closedAt),
        isNull(posCashRegisters.deletedAt),
        sql`EXISTS (SELECT 1 FROM public.pos_terminals AS legacy_terminal
          WHERE legacy_terminal.tenant_id = ${posCashRegisters.tenantId} AND legacy_terminal.company_id = ${posCashRegisters.companyId}
            AND legacy_terminal.id = ${posCashRegisters.terminalId} AND legacy_terminal.is_legacy_default)`,
      ))
      .orderBy(desc(posCashRegisters.openedAt), desc(posCashRegisters.id))
      .limit(1)
      .execute());
    return ownerOf(rows[0]);
  }

  async saleOwner(scope: PosHandlerScope, saleId: string): Promise<PosShiftOwner> {
    const rows = await this.database.withTenantScope(scope, async (db) => db.select({ ownerId: posCashRegisters.createdBy })
      .from(posSales)
      .innerJoin(posCashRegisters, and(
        eq(posCashRegisters.id, posSales.registerId),
        eq(posCashRegisters.tenantId, posSales.tenantId),
        eq(posCashRegisters.companyId, posSales.companyId),
      ))
      .where(and(
        eq(posSales.id, saleId),
        eq(posSales.tenantId, scope.tenantId),
        eq(posSales.companyId, scope.companyId),
        visibleUnit(posSales.businessUnitId, scope),
        isNull(posSales.deletedAt),
      ))
      .limit(1)
      .execute());
    return ownerOf(rows[0]);
  }
}

const shiftOwnerReaders = new WeakMap<FastifyInstance, PosShiftOwnerReader>();

/** Troca o leitor do dono do turno de um app (testes sem banco). */
export function setPosShiftOwnerReader(app: FastifyInstance, reader: PosShiftOwnerReader): void {
  shiftOwnerReaders.set(app, reader);
}

function posShiftOwners(app: FastifyInstance): PosShiftOwnerReader {
  let reader = shiftOwnerReaders.get(app);
  if (!reader) {
    reader = new DatabasePosShiftOwnerReader(app.database);
    shiftOwnerReaders.set(app, reader);
  }
  return reader;
}

function ownerOf(row: { ownerId: string | null } | undefined): PosShiftOwner {
  if (!row) return { found: false };
  return row.ownerId ? { found: true, ownerId: row.ownerId } : { found: true };
}

/** A ação vale só nos próprios registros (todas as concessões dela são "só os seus" e não é o dono da empresa). */
function isOwnOnly(request: FastifyRequest, access: EffectiveAccess, action: AccessAction): boolean {
  return !decideAccess(request.actor?.id ?? '', access, { resource: 'pos', action, record: {} }).allowed;
}

function owns(request: FastifyRequest, access: EffectiveAccess, action: AccessAction, owner: PosShiftOwner): boolean {
  const record = owner.ownerId ? { ownerId: owner.ownerId } : {};
  return decideAccess(request.actor?.id ?? '', access, { resource: 'pos', action, record }).allowed;
}


/** Turno pelo id: alheio → 403; inexistente segue para o serviço (404 do domínio). */

/** Turno aberto que o serviço vai usar: de outro operador → 403; nenhum aberto segue para o serviço (409 do domínio). */

/** Mesma regra de unidade do repositório do PDV (`visibleUnitCondition`). */
function visibleUnit(column: AnyPgColumn, scope: PosHandlerScope) {
  if (scope.businessUnitId) return or(isNull(column), eq(column, scope.businessUnitId));
  const ids = [...new Set(scope.businessUnitIds)];
  if (ids.length > 0) return or(isNull(column), inArray(column, ids));
  return isNull(column);
}

/** F2-FIX13: como levar a venda do PDV para Vendas (espelho + comissão) ou cancelar o espelho. */

function resolvePosScope(
  request: FastifyRequest,
  permission: 'workspace:data:read' | 'workspace:data:write',
) {
  const query = posCompanyQuerySchema.parse(request.query);
  const scope = resolveWorkspaceRecordScope(request.membershipContext, query.companyId);
  const businessUnitIds = [...new Set(request.authContext?.businessUnitIds ?? [])].sort();

  requirePermission(request, permission, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    ...(query.businessUnitId ? { businessUnitId: query.businessUnitId } : {}),
    scope: 'company',
  });

  return {
    ...scope,
    businessUnitIds,
    ...(query.businessUnitId ? { businessUnitId: query.businessUnitId } : {}),
  };
}


