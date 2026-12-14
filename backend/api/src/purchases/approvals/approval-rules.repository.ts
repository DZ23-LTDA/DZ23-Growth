import { sql } from 'drizzle-orm';

import { centsOf, iso, queryRows, textOrNull } from '../purchase-db.js';
import { databaseErrorCode } from '../purchases.errors.js';
import { PurchaseRepositoryConflict } from '../orders/order.types.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { DbRow } from '../purchase-db.js';
import type { ApprovalRule, PurchaseScope } from '../purchases.types.js';

/**
 * F5-C1: alçada de aprovação da empresa (`purchase_approval_rules`, uma linha por empresa). Sem linha = sem alçada
 * (decisão 17 do plano; PEND-84 confirma o padrão).
 */
export type ApprovalRuleValues = { minTotalCents: number; requireDifferentApprover: boolean; active: boolean };

export interface ApprovalRuleRepository<Tx> {
  find(tx: Tx, scope: PurchaseScope): Promise<ApprovalRule | null>;
  /**
   * Cria (quando `expectedVersion` = 0 e não há linha) ou altera (versão gravada = `expectedVersion`) e devolve a regra
   * gravada; versão diferente → `null`. Criação concorrente → `PurchaseRepositoryConflict('approval_rule')`.
   */
  save(tx: Tx, scope: PurchaseScope, values: ApprovalRuleValues, expectedVersion: number, actorId: string): Promise<ApprovalRule | null>;
}

function ruleOf(row: DbRow): ApprovalRule {
  return {
    id: String(row.id),
    minTotalCents: centsOf(row.min_total_cents),
    requireDifferentApprover: row.require_different_approver === true,
    active: row.active === true,
    version: Number(row.version),
    updatedAt: iso(row.updated_at),
    updatedBy: textOrNull(row.updated_by),
  };
}

const RULE_COLUMNS = sql`r.id::text AS id, r.min_total_cents::text AS min_total_cents, r.require_different_approver, r.active, r.version,
  r.updated_at, r.updated_by`;

export class PostgresApprovalRuleRepository implements ApprovalRuleRepository<DatabaseTransaction> {
  async find(tx: DatabaseTransaction, scope: PurchaseScope): Promise<ApprovalRule | null> {
    const rows = await queryRows(tx, sql`SELECT ${RULE_COLUMNS} FROM public.purchase_approval_rules AS r
      WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId}`);
    return rows[0] ? ruleOf(rows[0]) : null;
  }

  async save(tx: DatabaseTransaction, scope: PurchaseScope, values: ApprovalRuleValues, expectedVersion: number, actorId: string): Promise<ApprovalRule | null> {
    if (expectedVersion === 0) {
      try {
        const rows = await queryRows(tx, sql`
          INSERT INTO public.purchase_approval_rules AS r (tenant_id, company_id, min_total_cents, require_different_approver, active, created_by, updated_by)
          VALUES (${scope.tenantId}, ${scope.companyId}, ${values.minTotalCents}, ${values.requireDifferentApprover}, ${values.active}, ${actorId}, ${actorId})
          RETURNING ${RULE_COLUMNS}`);
        return ruleOf(rows[0]!);
      } catch (error) {
        const { code } = databaseErrorCode(error);
        if (code === '23505') throw new PurchaseRepositoryConflict('approval_rule');
        throw error;
      }
    }
    const rows = await queryRows(tx, sql`
      UPDATE public.purchase_approval_rules AS r SET min_total_cents = ${values.minTotalCents}, require_different_approver = ${values.requireDifferentApprover},
        active = ${values.active}, version = r.version + 1, updated_by = ${actorId}
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.version = ${expectedVersion}
      RETURNING ${RULE_COLUMNS}`);
    return rows[0] ? ruleOf(rows[0]) : null;
  }
}

export class InMemoryApprovalRuleRepository implements ApprovalRuleRepository<unknown> {
  private rules = new Map<string, ApprovalRule>();
  private counter = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  snapshot(): Map<string, ApprovalRule> {
    return structuredClone(this.rules);
  }

  restore(snapshot: Map<string, ApprovalRule>): void {
    this.rules = structuredClone(snapshot);
  }

  async find(_tx: unknown, scope: PurchaseScope): Promise<ApprovalRule | null> {
    const rule = this.rules.get(key(scope));
    return rule ? structuredClone(rule) : null;
  }

  async save(_tx: unknown, scope: PurchaseScope, values: ApprovalRuleValues, expectedVersion: number, actorId: string): Promise<ApprovalRule | null> {
    const current = this.rules.get(key(scope));
    if (expectedVersion === 0) {
      if (current) throw new PurchaseRepositoryConflict('approval_rule');
      this.counter += 1;
      const created: ApprovalRule = { id: `00000000-0000-4000-8000-${String(this.counter).padStart(12, '0')}`, ...values, version: 1,
        updatedAt: this.now().toISOString(), updatedBy: actorId };
      this.rules.set(key(scope), created);
      return structuredClone(created);
    }
    if (!current || current.version !== expectedVersion) return null;
    const updated: ApprovalRule = { ...current, ...values, version: current.version + 1, updatedAt: this.now().toISOString(), updatedBy: actorId };
    this.rules.set(key(scope), updated);
    return structuredClone(updated);
  }
}

const key = (scope: PurchaseScope) => `${scope.tenantId}\u0000${scope.companyId}`;
