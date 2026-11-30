import { randomUUID } from 'node:crypto';

import { PLAN_LIMITS, UNLIMITED, countsTowardUserLimit } from '../../../../shared/src/plan-matrix.js';
import { LicenseService } from '../licenses/license.service.js';

import type { PlanLimitKey } from '../../../../shared/src/plan-matrix.js';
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
 */

type Scope = { tenantId: string; companyId: string };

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
    const license = await this.licenses.validateLicense({ ...scope, ...(scope.now ? { now: scope.now } : {}) });
    if (!license.allowed || !license.planCode) throw new PlanLicenseRequiredError();
    const plan = await this.repository.getPlanByCode(license.planCode);
    const fromPlan = plan?.limits?.[scope.key];
    // plans.limits é semeado da matriz; se o seed estiver velho, vale a matriz.
    const value = typeof fromPlan === 'number' ? fromPlan : PLAN_LIMITS[license.planCode][scope.key];
    return value;
  }

  /** Recursos contados (usuários, empresas, números): `current` é o que já existe. */
  async assertCanAdd(input: Scope & { key: CountedLimitKey; current: number; adding?: number }): Promise<void> {
    const limit = await this.resolveLimit(input);
    if (limit === UNLIMITED) return;
    if (input.current + (input.adding ?? 1) > limit) {
      await this.recordReached(input, input.key, limit);
      throw new PlanLimitError(input.key, limit);
    }
  }

  /**
   * Recurso contado com trava por empresa (F0-D6c): `body` conta o que existe e
   * cria o recurso dentro da trava; `assertRoom(atual)` recusa com 402 se não
   * couber. Duas requisições da mesma empresa não contam a mesma vaga.
   */
  async withCountedLimit<T>(
    input: Scope & { key: CountedLimitKey },
    body: (assertRoom: (current: number, adding?: number) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const limit = await this.resolveLimit(input);
    return this.repository.withUsageLock({ tenantId: input.tenantId, companyId: input.companyId, lockKey: `limit:${input.key}` }, () =>
      body(async (current, adding = 1) => {
        if (limit === UNLIMITED || current + adding <= limit) return;
        await this.recordReached(input, input.key, limit);
        throw new PlanLimitError(input.key, limit);
      }));
  }

  /** Cotas por mês (notas fiscais, Sofia): soma 1 no mês corrente (UTC) ou recusa. */
  async consume(input: Scope & { key: MonthlyLimitKey; amount?: number; now?: Date }): Promise<{ used: number; limit: number }> {
    const now = input.now ?? new Date();
    const limit = await this.resolveLimit({ ...input, now });
    const result = await this.repository.consumeUsage({
      tenantId: input.tenantId,
      companyId: input.companyId,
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
      tenantId: input.tenantId,
      companyId: input.companyId,
      featureKey: MONTHLY_COUNTER[input.key],
      ...monthPeriod(input.now ?? new Date()),
      amount: input.amount ?? 1,
    });
  }

  /** Confere, sem gastar, se ainda cabe uma ação no mês (402 se não couber). */
  async assertMonthlyAvailable(input: Scope & { key: MonthlyLimitKey; now?: Date }): Promise<void> {
    const now = input.now ?? new Date();
    const limit = await this.resolveLimit({ ...input, now });
    if (limit === UNLIMITED) return;
    const used = await this.monthlyUsage({ ...input, now });
    if (used + 1 > limit) {
      await this.recordReached(input, input.key, limit);
      throw new PlanLimitError(input.key, limit);
    }
  }

  async monthlyUsage(input: Scope & { key: MonthlyLimitKey; now?: Date }): Promise<number> {
    return this.repository.readUsage({
      tenantId: input.tenantId,
      companyId: input.companyId,
      featureKey: MONTHLY_COUNTER[input.key],
      ...monthPeriod(input.now ?? new Date()),
    });
  }

  /** Reserva os bytes de um arquivo até `expiresAt` (ou renova a reserva). 402 acima do limite. */
  async reserveStorage(input: Scope & { resourceKey: string; bytes: number; expiresAt: Date; now?: Date }): Promise<{ usedKib: number; limitGb: number }> {
    const now = input.now ?? new Date();
    const limitGb = await this.resolveLimit({ ...input, key: 'storageGb', now });
    const result = await this.repository.reserveStorage({
      tenantId: input.tenantId,
      companyId: input.companyId,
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
    const limitGb = input.force ? -1 : await this.resolveLimit({ ...input, key: 'storageGb', now });
    const result = await this.repository.confirmStorage({
      tenantId: input.tenantId,
      companyId: input.companyId,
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
    return this.repository.releaseStorage({
      tenantId: input.tenantId,
      companyId: input.companyId,
      resourceKey: input.resourceKey,
      now: input.now ?? new Date(),
      ...(input.unless ? { unless: input.unless } : {}),
    });
  }

  async storageUsageKib(input: Scope & { now?: Date }): Promise<number> {
    return this.repository.storageUsage({ tenantId: input.tenantId, companyId: input.companyId, now: input.now ?? new Date() });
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
