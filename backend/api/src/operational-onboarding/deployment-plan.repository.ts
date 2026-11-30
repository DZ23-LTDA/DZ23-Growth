import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { DatabaseService } from '../database/index.js';
import { DeploymentPlanError } from './deployment-plan.js';
import type { DeploymentPlan, DeploymentPlanScope, DeploymentPlanStore } from './deployment-plan.js';
import { deploymentPlans } from './deployment-plan.schema.js';

export class DeploymentPlanRepository implements DeploymentPlanStore {
  constructor(private readonly database: DatabaseService, private readonly now: () => Date = () => new Date()) {}

  async saveDraft(scope: DeploymentPlanScope, plan: DeploymentPlan): Promise<DeploymentPlan> {
    return this.database.withTenantScope(scope, async (tx) => {
      const existing = await tx.select().from(deploymentPlans).where(this.where(scope, plan.id)).limit(1);
      if (existing[0]) {
        if (existing[0].inputHash !== plan.inputHash) throw new DeploymentPlanError('DEPLOYMENT_PLAN_ID_CONFLICT', 'Não foi possível identificar este plano com segurança. Prepare uma nova recomendação.', 409);
        return existing[0].plan;
      }
      const now = this.now();
      await tx.insert(deploymentPlans).values({
        id: randomUUID(), tenantId: scope.tenantId, companyId: scope.companyId, planId: plan.id,
        rulesVersion: plan.rulesVersion, inputHash: plan.inputHash, status: 'DRAFT', plan,
        createdBy: scope.actorId, createdAt: now, expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1_000),
      });
      return plan;
    });
  }

  async review(scope: DeploymentPlanScope, plan: DeploymentPlan): Promise<DeploymentPlan> {
    return this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx.select().from(deploymentPlans).where(this.where(scope, plan.id)).limit(1).for('update');
      const row = rows[0];
      if (!row || row.inputHash !== plan.inputHash) throw new DeploymentPlanError('DEPLOYMENT_PLAN_NOT_FOUND', 'Prepare novamente o plano antes de revisá-lo.', 404);
      if (row.status !== 'APPLIED' && row.expiresAt.getTime() <= this.now().getTime()) throw new DeploymentPlanError('DEPLOYMENT_PLAN_EXPIRED', 'Este plano expirou. Prepare uma nova recomendação.', 409);
      if (row.status === 'APPLIED') return row.plan;
      const now = this.now();
      await tx.update(deploymentPlans).set({ status: 'REVIEWED', reviewedBy: scope.actorId, reviewedAt: now }).where(and(eq(deploymentPlans.tenantId, scope.tenantId), eq(deploymentPlans.companyId, scope.companyId), eq(deploymentPlans.planId, plan.id)));
      return row.plan;
    });
  }

  async requireReviewed(scope: DeploymentPlanScope, plan: DeploymentPlan): Promise<void> {
    await this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx.select().from(deploymentPlans).where(this.where(scope, plan.id)).limit(1);
      const row = rows[0];
      if (!row || row.inputHash !== plan.inputHash || !['REVIEWED', 'APPLYING', 'APPLIED'].includes(row.status)) throw new DeploymentPlanError('DEPLOYMENT_PLAN_REVIEW_REQUIRED', 'Revise o plano de implantação antes de continuar.', 409);
      if (row.status !== 'APPLIED' && row.expiresAt.getTime() <= this.now().getTime()) throw new DeploymentPlanError('DEPLOYMENT_PLAN_EXPIRED', 'Este plano expirou. Prepare uma nova recomendação.', 409);
    });
  }

  async beginApply(scope: DeploymentPlanScope, plan: DeploymentPlan): Promise<void> {
    await this.database.withTenantScope(scope, async (tx) => {
      const rows = await tx.select().from(deploymentPlans).where(this.where(scope, plan.id)).limit(1).for('update');
      const row = rows[0];
      if (!row || row.inputHash !== plan.inputHash || !['REVIEWED', 'APPLYING', 'APPLIED'].includes(row.status)) throw new DeploymentPlanError('DEPLOYMENT_PLAN_REVIEW_REQUIRED', 'Revise o plano de implantação antes de continuar.', 409);
      if (row.expiresAt.getTime() <= this.now().getTime()) throw new DeploymentPlanError('DEPLOYMENT_PLAN_EXPIRED', 'Este plano expirou. Prepare uma nova recomendação.', 409);
      if (row.status !== 'APPLIED') {
        await tx.update(deploymentPlans).set({ status: 'APPLYING', applyingBy: scope.actorId, applyingAt: this.now() }).where(and(eq(deploymentPlans.tenantId, scope.tenantId), eq(deploymentPlans.companyId, scope.companyId), eq(deploymentPlans.planId, plan.id)));
      }
    });
  }

  async markApplied(scope: DeploymentPlanScope, planId: string): Promise<void> {
    await this.database.withTenantScope(scope, async (tx) => {
      await tx.update(deploymentPlans).set({ status: 'APPLIED', appliedBy: scope.actorId, appliedAt: this.now() }).where(and(eq(deploymentPlans.tenantId, scope.tenantId), eq(deploymentPlans.companyId, scope.companyId), eq(deploymentPlans.planId, planId)));
    });
  }

  private where(scope: DeploymentPlanScope, planId: string) {
    return and(eq(deploymentPlans.tenantId, scope.tenantId), eq(deploymentPlans.companyId, scope.companyId), eq(deploymentPlans.planId, planId));
  }
}
