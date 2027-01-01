import { randomUUID } from 'node:crypto';

import { PLAN_LIMITS, SEAT_EXEMPT_ROLES, UNLIMITED, countsTowardUserLimit } from '../../../../shared/src/plan-matrix.js';
import { LicenseService } from '../licenses/license.service.js';
import { PLAN_CHANGE_RULES } from '../subscriptions/plan-change.policy.js';

import type { PlanLimitKey } from '../../../../shared/src/plan-matrix.js';
import type { BillingPlanCode } from '../billing.types.js';
import type { BillingRepository } from '../repositories/index.js';
import type { StorageForcedConfirm } from '../../storage/index.js';

/**
 * Limites da D18 aplicados de verdade (D6b item 6).
 *
 * Cada ação que gasta cota passa por aqui no ponto de entrada: convidar
 * usuário, criar empresa, conectar número de WhatsApp, emitir nota fiscal,
 * mensagem da Sofia e upload. Acima do limite: 402 PLAN_LIMIT_REACHED com
 * mensagem para leigo. `-1` (UNLIMITED) = sem limite (uso justo).
 *
 * O limite vem do plano da assinatura da empresa (plans.limits, semeado de
 * PLAN_LIMITS). Sem assinatura válida não há cota: 402 BILLING_LICENSE_REQUIRED.
 *
 * Empresa adicional do grupo (sem assinatura própria) usa o plano da empresa que paga, e a cota é UMA SÓ: contador do mês,
 * armazenamento, trava e contagem ficam na empresa que paga. Somar empresas não multiplica o plano.
 */

type Scope = { tenantId: string; companyId: string };
/** `concludesExisting`: conclui o que já existe (devolução, nova tentativa). Sem assinatura, segue com a cota do plano que a empresa tinha. */
type QuotaOptions = { concludesExisting?: boolean };

export type CountedLimitKey = Extract<PlanLimitKey, 'users' | 'companies' | 'whatsappNumbers'>;
export type MonthlyLimitKey = Extract<PlanLimitKey, 'fiscalDocumentsPerMonth' | 'sofiaMessagesPerMonth'>;

const MONTHLY_COUNTER: Readonly<Record<MonthlyLimitKey, string>> = {
  fiscalDocumentsPerMonth: 'usage.fiscal_documents',
  sofiaMessagesPerMonth: 'usage.sofia_messages',
};

/**
 * Armazenamento (F0-D6c): reserva por arquivo em KiB (storage_quota_reservations),
 * não mais um contador eterno. Reserva no pedido de upload, confirma ao concluir,
 * devolve na falha e na exclusão; a reserva não confirmada vence sozinha.
 */
const KIB_PER_GB = 1024 * 1024;

const LIMIT_TEXT: Readonly<Record<PlanLimitKey, (limit: number) => string>> = {
  users: (n) => `até ${n} ${n === 1 ? 'usuário' : 'usuários'} (o contador da empresa não conta)`,
  companies: (n) => `até ${n} ${n === 1 ? 'empresa' : 'empresas'}`,
  whatsappNumbers: (n) => `até ${n} ${n === 1 ? 'número de WhatsApp' : 'números de WhatsApp'}`,
  fiscalDocumentsPerMonth: (n) => `até ${n} notas fiscais por mês`,
  sofiaMessagesPerMonth: (n) => `até ${n} mensagens da Sofia por mês`,
  storageGb: (n) => `até ${n} GB de armazenamento`,
};

export class PlanLimitError extends Error {
  readonly code = 'PLAN_LIMIT_REACHED';
  readonly statusCode = 402;

  constructor(readonly limitKey: PlanLimitKey, readonly limit: number) {
    super(`Seu plano permite ${LIMIT_TEXT[limitKey](limit)}. Faça upgrade em Configurações > Plano.`);
    this.name = 'PlanLimitError';
  }
}

export class PlanLicenseRequiredError extends Error {
  readonly code = 'BILLING_LICENSE_REQUIRED';
  readonly statusCode = 402;

  constructor() {
    super('Sua assinatura não está ativa. Regularize em Configurações > Plano para continuar.');
    this.name = 'PlanLicenseRequiredError';
  }
}

/**
 * DEC-65 (F0-G A2): escrita e envio só com licença válida. Sem assinatura, cancelada, vencida
 * ou fora da carência: 402 BILLING_LICENSE_REQUIRED, o mesmo código das cotas. A leitura não
 * passa por aqui (o inbox fica somente leitura, para exportação e LGPD).
 */
export async function requireValidLicense(
  licenses: Pick<LicenseService, 'validateLicense'>,
  scope: Scope,
): Promise<void> {
  const license = await licenses.validateLicense({ tenantId: scope.tenantId, companyId: scope.companyId });
  if (!license.allowed) throw new PlanLicenseRequiredError();
}

/** Quantos membros ocupam vaga de usuário: ativos ou convidados, sem o contador. */
export function countUsersTowardLimit(members: ReadonlyArray<{ role: string; status: string }>): number {
  return members.filter((member) =>
    (member.status === 'active' || member.status === 'invited') && countsTowardUserLimit(member.role)).length;
}

export class PlanLimitService {
  private readonly licenses: LicenseService;

  constructor(private readonly repository: BillingRepository) {
    this.licenses = new LicenseService(repository);
  }

  /** O limite do plano da empresa para esta chave. */
  async resolveLimit(scope: Scope & { key: PlanLimitKey; now?: Date }): Promise<number> {
    return (await this.resolveQuota(scope)).limit;
  }

  /** O limite e a empresa que paga: é nela que a cota do grupo é contada. */
  private async resolveQuota(scope: Scope & QuotaOptions & { key: PlanLimitKey; now?: Date }): Promise<{ limit: number; payer: Scope }> {
    const { license, payerCompanyId } = await this.licenses.validateGroupLicense({
      tenantId: scope.tenantId, companyId: scope.companyId, ...(scope.now ? { now: scope.now } : {}),
    });
    if (!license.planCode || (!license.allowed && !scope.concludesExisting)) throw new PlanLicenseRequiredError();
    const plan = await this.repository.getPlanByCode(license.planCode);
    const fromPlan = plan?.limits?.[scope.key];
    // plans.limits é semeado da matriz; se o seed estiver velho, vale a matriz.
    const limit = typeof fromPlan === 'number' ? fromPlan : PLAN_LIMITS[license.planCode][scope.key];
    return { limit, payer: { tenantId: scope.tenantId, companyId: payerCompanyId } };
  }

  /** Quem paga, sem exigir licença: devolver o que foi gasto e ler o uso valem sempre. */
  private async payerOf(scope: Scope): Promise<Scope> {
    return { tenantId: scope.tenantId, companyId: await this.licenses.payerCompanyId({ tenantId: scope.tenantId, companyId: scope.companyId }) };
  }

  /** O que as OUTRAS empresas da mesma assinatura já ocupam (pessoas diferentes, números de WhatsApp). */
  private async usedByGroup(scope: Scope, payer: Scope, key: CountedLimitKey): Promise<number> {
    if (key === 'companies') return 0; // quem conta as empresas já conta as do grupo inteiro
    // Num grupo com mais de uma assinatura, as adicionais pesam só na cota da empresa que as cobre.
    if (payer.companyId === scope.companyId && await this.licenses.coveringCompanyId(scope) !== scope.companyId) return 0;
    return this.repository.groupUsage({ tenantId: scope.tenantId, companyId: scope.companyId, payerCompanyId: payer.companyId, kind: key, exemptRoles: SEAT_EXEMPT_ROLES });
  }

  /**
   * O que a empresa e o grupo já usam e não cabe no plano pedido (troca de plano). Só avisa: nada é apagado nem bloqueado aqui.
   * `counted`: usuários desta empresa e empresas do grupo.
   */
  async overPlan(scope: Scope & { planCode: BillingPlanCode }, counted: { users: number; companies: number }): Promise<Array<{ key: 'users' | 'companies'; used: number; limit: number }>> {
    const plan = await this.repository.getPlanByCode(scope.planCode);
    const others = await this.usedByGroup(scope, scope, 'users');
    return PLAN_CHANGE_RULES.warnedLimits.flatMap((key) => {
      const limit = plan?.limits?.[key] ?? PLAN_LIMITS[scope.planCode][key];
      const used = counted[key] + (key === 'users' ? others : 0);
      return limit !== UNLIMITED && used > limit ? [{ key, used, limit }] : [];
    });
  }

  /** Recursos contados (usuários, empresas, números): `current` é o que já existe. */
  async assertCanAdd(input: Scope & { key: CountedLimitKey; current: number; adding?: number }): Promise<void> {
    const { limit, payer } = await this.resolveQuota(input);
    if (limit === UNLIMITED) return;
    if (input.current + await this.usedByGroup(input, payer, input.key) + (input.adding ?? 1) > limit) {
      await this.recordReached(input, input.key, limit);
      throw new PlanLimitError(input.key, limit);
    }
  }

  /**
   * Recurso contado com trava por empresa (F0-D6c): `body` conta o que existe e
   * cria o recurso dentro da trava; `assertRoom(atual)` recusa com 402 se não
   * couber. Duas requisições do mesmo grupo não contam a mesma vaga.
   */
  async withCountedLimit<T>(
    input: Scope & { key: CountedLimitKey },
    body: (assertRoom: (current: number, adding?: number) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const { limit, payer } = await this.resolveQuota(input);
    return this.repository.withUsageLock({ ...payer, lockKey: `limit:${input.key}` }, () =>
      body(async (current, adding = 1) => {
        if (limit === UNLIMITED || current + await this.usedByGroup(input, payer, input.key) + adding <= limit) return;
        await this.recordReached(input, input.key, limit);
        throw new PlanLimitError(input.key, limit);
      }));
  }

  /** Cotas por mês (notas fiscais, Sofia): soma 1 no mês corrente (UTC) ou recusa. */
  async consume(input: Scope & QuotaOptions & { key: MonthlyLimitKey; amount?: number; now?: Date }): Promise<{ used: number; limit: number }> {
    const now = input.now ?? new Date();
    const { limit, payer } = await this.resolveQuota({ ...input, now });
    const result = await this.repository.consumeUsage({
      ...payer,
      featureKey: MONTHLY_COUNTER[input.key],
      ...monthPeriod(now),
      amount: input.amount ?? 1,
      limit,
    });
    if (!result.allowed) {
      await this.recordReached(input, input.key, limit);
      throw new PlanLimitError(input.key, limit);
    }
    return { used: result.quantity, limit };
  }

  /** Devolve o que `consume` gastou quando a ação não aconteceu (F0-D6c). Nunca abaixo de zero. */
  async refund(input: Scope & { key: MonthlyLimitKey; amount?: number; now?: Date }): Promise<void> {
    await this.repository.releaseUsage({
      ...await this.payerOf(input),
      featureKey: MONTHLY_COUNTER[input.key],
      ...monthPeriod(input.now ?? new Date()),
      amount: input.amount ?? 1,
    });
  }

  /** Confere, sem gastar, se ainda cabe uma ação no mês (402 se não couber). */
  async assertMonthlyAvailable(input: Scope & QuotaOptions & { key: MonthlyLimitKey; now?: Date }): Promise<void> {
    const now = input.now ?? new Date();
    const { limit } = await this.resolveQuota({ ...input, now });
    if (limit === UNLIMITED) return;
    const used = await this.monthlyUsage({ ...input, now });
    if (used + 1 > limit) {
      await this.recordReached(input, input.key, limit);
      throw new PlanLimitError(input.key, limit);
    }
  }

  async monthlyUsage(input: Scope & { key: MonthlyLimitKey; now?: Date }): Promise<number> {
    return this.repository.readUsage({
      ...await this.payerOf(input),
      featureKey: MONTHLY_COUNTER[input.key],
      ...monthPeriod(input.now ?? new Date()),
    });
  }

  /** Reserva os bytes de um arquivo até `expiresAt` (ou renova a reserva). 402 acima do limite. */
  async reserveStorage(input: Scope & { resourceKey: string; bytes: number; expiresAt: Date; now?: Date }): Promise<{ usedKib: number; limitGb: number }> {
    const now = input.now ?? new Date();
    const { limit: limitGb, payer } = await this.resolveQuota({ ...input, key: 'storageGb', now });
    const result = await this.repository.reserveStorage({
      ...payer,
      resourceKey: input.resourceKey,
      kib: toKib(input.bytes),
      limitKib: limitKib(limitGb),
      expiresAt: input.expiresAt,
      now,
    });
    if (!result.allowed) {
      await this.recordReached(input, 'storageGb', limitGb);
      throw new PlanLimitError('storageGb', limitGb);
    }
    return { usedKib: result.usedKib, limitGb };
  }

  /** Confirma o arquivo concluído; se a reserva já tinha vencido, reocupa só se couber. */
  async confirmStorage(input: Scope & { resourceKey: string; bytes: number; now?: Date } & StorageForcedConfirm): Promise<{ usedKib: number; skipped: boolean }> {
    const now = input.now ?? new Date();
    // F0-D6e: `force` reconfirma recurso já pronto sem conferir limite nem licença.
    // F0-D6f: só com a guarda `onlyIf` (o recurso continua pronto, checado dentro da trava).
    if (input.force && typeof input.onlyIf !== 'function') throw new Error('STORAGE_FORCE_REQUIRES_GUARD');
    const { limit: limitGb, payer } = input.force
      ? { limit: UNLIMITED, payer: await this.payerOf(input) }
      : await this.resolveQuota({ ...input, key: 'storageGb', now });
    const result = await this.repository.confirmStorage({
      ...payer,
      resourceKey: input.resourceKey,
      kib: toKib(input.bytes),
      limitKib: input.force ? -1 : limitKib(limitGb),
      now,
      ...(input.onlyIf ? { onlyIf: input.onlyIf } : {}),
    });
    // F0-D6g: a guarda barrou (o recurso não está mais pronto): nada confirmado, sem limite atingido.
    if (result.skipped) return { usedKib: result.usedKib, skipped: true };
    if (!result.allowed) {
      await this.recordReached(input, 'storageGb', limitGb);
      throw new PlanLimitError('storageGb', limitGb);
    }
    return { usedKib: result.usedKib, skipped: false };
  }

  /** Devolve os bytes do arquivo (falha, exclusão). Idempotente e sem exigir licença. */
  async releaseStorage(input: Scope & { resourceKey: string; now?: Date; unless?: () => Promise<boolean> }): Promise<{ usedKib: number }> {
    const payer = await this.payerOf(input);
    const release = (companyId: string) => this.repository.releaseStorage({
      tenantId: input.tenantId,
      companyId,
      resourceKey: input.resourceKey,
      now: input.now ?? new Date(),
      ...(input.unless ? { unless: input.unless } : {}),
    });
    const result = await release(payer.companyId);
    // Quem paga pode ter mudado depois do envio (a adicional contratou a própria assinatura): a reserva antiga também volta.
    const others = [input.companyId, ...await this.repository.listSubscribedCompanyIds({ tenantId: input.tenantId, companyId: input.companyId })];
    for (const companyId of new Set(others)) if (companyId !== payer.companyId) await release(companyId);
    return result;
  }

  async storageUsageKib(input: Scope & { now?: Date }): Promise<number> {
    return this.repository.storageUsage({ ...await this.payerOf(input), now: input.now ?? new Date() });
  }

  /** F0-D6f: reconfirmação de armazenamento que falhou, para reconciliação (só ids e código). */
  async recordStorageReconcileNeeded(input: Scope & { resourceKey: string; reasonCode: string }): Promise<void> {
    await this.repository.recordBillingEvent({
      id: randomUUID(),
      tenantId: input.tenantId,
      companyId: input.companyId,
      eventType: 'storage_quota_reconcile_needed',
      status: 'failed',
      reasonCode: input.reasonCode.slice(0, 80),
      metadata: { resourceKey: input.resourceKey.slice(0, 200) },
      createdAt: new Date().toISOString(),
    });
  }

  private async recordReached(scope: Scope, key: PlanLimitKey, limit: number): Promise<void> {
    await this.repository.recordBillingEvent({
      id: randomUUID(),
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      eventType: 'plan_limit_reached',
      status: 'failed',
      reasonCode: 'PLAN_LIMIT_REACHED',
      metadata: { limitKey: key, limit },
      createdAt: new Date().toISOString(),
    });
  }
}

function toKib(bytes: number): number {
  return Math.max(1, Math.ceil(bytes / 1024));
}

function limitKib(limitGb: number): number {
  return limitGb === UNLIMITED ? UNLIMITED : limitGb * KIB_PER_GB;
}

function monthPeriod(now: Date): { periodStart: string; periodEnd: string } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { periodStart: start.toISOString(), periodEnd: end.toISOString() };
}
