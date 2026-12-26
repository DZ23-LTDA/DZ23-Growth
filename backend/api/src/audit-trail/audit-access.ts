import { decideAccess } from '../access-control/access-policy.js';
import { AccessContextError } from '../access-control/access.service.js';
import {
  HIDE_ALL_AUDIT_BLIND_SCOPE, NO_AUDIT_BLIND_SCOPE, auditCatalogCostVisible, auditContentVisibility, auditInventoryCostVisible, auditSeesLegalHolds,
} from './audit-visibility.js';
import type { AccessService } from '../access-control/access.service.js';

import type { FastifyRequest } from 'fastify';
import type { AuditTrailScope } from './audit-trail.repository.js';
import type { AuditBlindScope, AuditContentVisibility } from './audit-visibility.js';

/**
 * F1-D2/F1-C3: decide `audit.view` (ver e exportar a trilha) no servidor.
 *
 * Desde a C3 a regra é a mesma de todo o resto: o acesso efetivo do `AccessService`
 * (papel ativo de dono/administrador do inquilino, senão o perfil gravado no vínculo, senão o
 * perfil pronto do papel; desconhecido cai em "somente leitura", que não vê auditoria) passado
 * ao `decideAccess` com `{ resource: 'audit', action: 'view' }`.
 */
/**
 * FIX-O15A (R4-B-04): fonte do recorte da contagem cega da empresa (contagens cegas ativas de TODOS os depósitos). Postgres:
 * `postgresCompanyBlindCounts` (o plugin da trilha liga).
 */
export type AuditBlindSource = (scope: AuditTrailScope) => Promise<AuditBlindScope>;

export class AuditViewAccess {
  constructor(private readonly access: Pick<AccessService, 'forRequest'>, private readonly blindSource?: AuditBlindSource) {}

  /**
   * FIX-O15A (R4-B-04): o recorte da contagem cega de quem lê a trilha. O dono e quem aprova inventário veem tudo
   * (`NO_AUDIT_BLIND_SCOPE`). Para os outros, as contagens cegas ativas da empresa; sem a fonte, sem acesso lido ou com erro
   * ao ler: tudo oculto (falha fechada, com rastro sem número).
   */
  async blindScope(request: FastifyRequest, scope: AuditTrailScope): Promise<AuditBlindScope> {
    try {
      const effective = await this.access.forRequest(request);
      if (effective.isOwner === true || decideAccess(request.actor?.id ?? '', effective, { resource: 'inventory', action: 'approve' }).allowed) return NO_AUDIT_BLIND_SCOPE;
      if (!this.blindSource) return HIDE_ALL_AUDIT_BLIND_SCOPE;
      return await this.blindSource(scope);
    } catch (error) {
      request.log?.warn?.({ event: 'audit_blind_count_failed', errorName: error instanceof Error ? error.name : typeof error }, 'quantidade oculta: contagem cega não lida');
      return HIDE_ALL_AUDIT_BLIND_SCOPE;
    }
  }

  async canView(request: FastifyRequest, scope: AuditTrailScope): Promise<boolean> {
    const actor = request.actor;
    const membership = request.membershipContext;
    if (!request.authenticated || !actor || !membership) return false;
    // A sessão manda: nunca decide sobre outra empresa que não a da sessão.
    if (membership.tenantId !== scope.tenantId || membership.companyId !== scope.companyId) return false;
    try {
      const effective = await this.access.forRequest(request);
      return decideAccess(actor.id, effective, { resource: 'audit', action: 'view' }).allowed;
    } catch (error) {
      if (error instanceof AccessContextError) return false;
      throw error;
    }
  }

  /**
   * Junção O3 (R-F5-08): a pessoa pode ver CUSTO do estoque na trilha (valor de movimento, custo médio)? Erro ao ler o
   * acesso: não (falha fechada).
   */
  async costVisibility(request: FastifyRequest): Promise<boolean> {
    try {
      return auditInventoryCostVisible(await this.access.forRequest(request));
    } catch (error) {
      // JUNCAO-O11 (TRIAGEM-J2BE T2): falha fechada com rastro (sem custo no log).
      request.log?.warn?.({ event: 'audit_cost_visibility_failed', errorName: error instanceof Error ? error.name : typeof error }, 'custo oculto: acesso não lido');
      return false;
    }
  }

  /**
   * F1-FIX5: para cada recurso de evento, se o conteúdo (resumo, `changes`, registro) pode sair
   * para esta pessoa. Erro ao ler o acesso: nada sai (falha fechada).
   */
  async contentVisibility(request: FastifyRequest): Promise<AuditContentVisibility> {
    const actorId = request.actor?.id ?? '';
    try {
      return auditContentVisibility(actorId, await this.access.forRequest(request));
    } catch (error) {
      request.log?.warn?.({ event: 'audit_content_visibility_failed', errorName: error instanceof Error ? error.name : typeof error }, 'auditoria sem conteúdo: acesso não lido');
      return auditContentVisibility(actorId, undefined);
    }
  }

  /** R-SEG-19: a pessoa pode saber que existe processo? Erro ao ler o acesso: não (falha fechada). */
  async seesLegalHolds(request: FastifyRequest): Promise<boolean> {
    try {
      return auditSeesLegalHolds(request.actor?.id ?? '', await this.access.forRequest(request));
    } catch (error) {
      request.log?.warn?.({ event: 'audit_legal_hold_visibility_failed', errorName: error instanceof Error ? error.name : typeof error }, 'eventos de processo ocultos: acesso não lido');
      return false;
    }
  }

  /**
   * F5-J2D (triagem I2, R-F5-08): a pessoa pode ver o CUSTO CADASTRADO do catálogo no histórico do item (`costPriceCents`)?
   * Dono, concessões da R-F5-08 ou `products.edit`. Erro ao ler o acesso: não (falha fechada).
   */
  async catalogCostVisibility(request: FastifyRequest): Promise<boolean> {
    try {
      return auditCatalogCostVisible(await this.access.forRequest(request));
    } catch (error) {
      // JUNCAO-O11 (TRIAGEM-J2BE T2): falha fechada com rastro (sem custo no log).
      request.log?.warn?.({ event: 'audit_catalog_cost_visibility_failed', errorName: error instanceof Error ? error.name : typeof error }, 'custo oculto: acesso não lido');
      return false;
    }
  }
}
