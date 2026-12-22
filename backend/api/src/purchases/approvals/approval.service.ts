import { PurchaseError } from '../purchases.errors.js';
import { PurchaseRepositoryConflict } from '../orders/order.types.js';

import type { PurchaseBackend } from '../purchases.backend.js';
import type { ApprovalRule, ApprovalRuleInput, PurchaseActorContext, PurchaseReadContext } from '../purchases.types.js';

/**
 * F5-C1: alçada de aprovação (decisão 17 do plano; PEND-84).
 *
 * - Sem regra (ou inativa): quem tem `purchases.approve` aprova, inclusive o próprio pedido.
 * - Com regra ativa: a partir de `minTotalCents` (inclusive) e com `requireDifferentApprover`, quem criou o pedido não
 *   aprova (403 PURCHASE_SELF_APPROVAL_FORBIDDEN). Abaixo do valor, o próprio criador com `approve` pode aprovar.
 * - A alçada decide QUEM aprova, nunca dispensa a aprovação: todo pedido passa por uma pessoa com a prévia e o
 *   `previewHash` (regra 6, Plano §18.16). Enviar nunca aprova sozinho.
 * - Configurar a alçada é configuração da empresa (`settings.edit` na rota), com versão otimista e trilha na transação.
 */
export type ApprovalDecision = { differentApproverRequired: boolean; allowed: boolean };

export function approvalDecision(rule: ApprovalRule | null, order: { totalCents: number; createdBy: string }, approverId: string): ApprovalDecision {
  const differentApproverRequired = rule !== null && rule.active && rule.requireDifferentApprover && order.totalCents >= rule.minTotalCents;
  return { differentApproverRequired, allowed: !differentApproverRequired || approverId !== order.createdBy };
}

const MAX_RULE_CENTS = 99_999_999_999_999;

export class PurchaseApprovalRuleService<Tx = unknown> {
  constructor(private readonly deps: { backend: PurchaseBackend<Tx> }) {}

  get backend(): PurchaseBackend<Tx> {
    return this.deps.backend;
  }

  async get(ctx: PurchaseReadContext): Promise<ApprovalRule | null> {
    return this.backend.transaction(ctx.scope, (tx) => this.backend.rules.find(tx, ctx.scope));
  }

  async save(ctx: PurchaseActorContext, input: ApprovalRuleInput): Promise<ApprovalRule> {
    if (!Number.isSafeInteger(input?.minTotalCents) || input.minTotalCents < 0 || input.minTotalCents > MAX_RULE_CENTS
      || typeof input.requireDifferentApprover !== 'boolean' || typeof input.active !== 'boolean'
      || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) {
      throw new PurchaseError('PURCHASE_APPROVAL_RULE_INVALID');
    }
    const values = { minTotalCents: input.minTotalCents, requireDifferentApprover: input.requireDifferentApprover, active: input.active };
    return this.backend.transaction(ctx.scope, async (tx) => {
      const before = await this.backend.rules.find(tx, ctx.scope);
      if ((before?.version ?? 0) !== input.expectedVersion) throw new PurchaseError('PURCHASE_APPROVAL_RULE_CONCURRENT_UPDATE');
      let saved: ApprovalRule | null;
      try {
        saved = await this.backend.savepoint(tx, (inner) => this.backend.rules.save(inner, ctx.scope, values, input.expectedVersion, ctx.actorId));
      } catch (error) {
        if (error instanceof PurchaseRepositoryConflict) throw new PurchaseError('PURCHASE_APPROVAL_RULE_CONCURRENT_UPDATE');
        throw error;
      }
      if (!saved) throw new PurchaseError('PURCHASE_APPROVAL_RULE_CONCURRENT_UPDATE');
      await ctx.audit({
        scope: { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId },
        action: 'purchases.approval_rule.update',
        resource: 'purchase_approval_rules',
        recordId: saved.id,
        summary: `Alçada de compras: a partir de ${saved.minTotalCents} centavos ${saved.requireDifferentApprover ? 'outra pessoa aprova' : 'o próprio criador pode aprovar'}${saved.active ? '' : ' (desligada)'}`,
        ...(before ? { before: { ...before } } : {}),
        after: { ...saved },
      }, this.backend.auditTransaction(tx));
      return saved;
    });
  }
}
