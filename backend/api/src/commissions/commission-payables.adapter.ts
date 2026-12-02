import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { formatBRL } from '../../../shared/src/money.js';
import { centsToDecimal } from '../pricing/index.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { CommissionScope } from './commission.types.js';

/**
 * F2-C6: título a pagar do pagamento de comissão. Na F2 ele mora no recurso `finance`
 * (workspace_records), que o Financeiro já mostra, com `direction: 'pagar'` e `origin: 'comissao'`
 * (mesmo padrão do PDV e dos recebíveis da venda); a F3 troca este adaptador pelo razão sem tocar
 * nas comissões. Tudo na transação do pagamento: o título entra ou sai junto com as entradas pagas
 * e a auditoria.
 */
export type CommissionPayableStatus = 'aberta' | 'paga' | 'cancelada' | 'outro';

/**
 * F2-FIX1 (achado 1): `statusOf` distingue o título apagado no Financeiro (`'removida'`) do que nunca
 * existiu (`null`). Os dois são falha FECHADA no cancelamento do pagamento: sem o título não dá para
 * saber se a comissão foi paga, então o pagamento não é desfeito (e a comissão não fica a pagar de novo).
 * O título já não pode ser excluído pela API de registros (`assertFinanceRecordChange`).
 */
export type CommissionPayableLookup = CommissionPayableStatus | 'removida' | 'parcial';

/**
 * F2-FIX3 (achado 2): estado do título para cancelar o pagamento. Qualquer valor pago no título
 * (`paidAmountCents` ou `paidAmount` diferente de zero) que não seja a baixa total vira `'parcial'`: o
 * dinheiro já saiu, então o pagamento não é desfeito (senão a comissão voltaria a "não paga" e seria
 * paga de novo). Valor pago ilegível também conta como pago (falha fechada).
 */
export function commissionPayableLookup(data: Record<string, unknown>, deleted: boolean): CommissionPayableLookup {
  if (deleted) return 'removida';
  const status = normalizeStatus(typeof data.status === 'string' ? data.status.trim().toLowerCase() : data.status);
  if (status === 'paga') return 'paga';
  return hasPaidValue(data) ? 'parcial' : status;
}

function hasPaidValue(data: Record<string, unknown>): boolean {
  return [data.paidAmountCents, data.paidAmount].some((value) => {
    if (value === undefined || value === null) return false;
    if (typeof value === 'number') return !Number.isFinite(value) || value !== 0;
    if (typeof value !== 'string') return true;
    const text = value.trim();
    if (text === '') return false;
    const parsed = Number(text.replace(',', '.'));
    return !Number.isFinite(parsed) || parsed !== 0;
  });
}

export interface CommissionPayableInput {
  payoutId: string;
  salespersonId: string;
  salespersonName: string;
  totalCents: number;
  dueDate: string;
  periodFrom: string;
  periodTo: string;
  ownerId: string;
  actorId: string;
}

export interface CommissionPayablesPort<Tx = DatabaseTransaction> {
  createForPayout(tx: Tx, scope: CommissionScope, input: CommissionPayableInput): Promise<{ recordId: string }>;
  /** Estado do título (travado até o fim da transação); `'removida'` se foi apagado, `null` se não existe. */
  statusOf(tx: Tx, scope: CommissionScope, recordId: string): Promise<CommissionPayableLookup | null>;
  cancel(tx: Tx, scope: CommissionScope, recordId: string, input: { reason: string; actorId: string }): Promise<void>;
}

/** Dados do título no formato do Financeiro (valor em reais para a tela antiga e em centavos). */
export function commissionPayableData(input: CommissionPayableInput, now: Date): Record<string, unknown> {
  const reais = Number(centsToDecimal(input.totalCents));
  return {
    direction: 'pagar',
    customer: input.salespersonName,
    description: `Comissão de ${input.salespersonName} · ${brDate(input.periodFrom)} a ${brDate(input.periodTo)}`,
    amount: reais,
    amountCents: input.totalCents,
    dueAt: input.dueDate,
    status: 'aberta',
    origin: 'comissao',
    payoutId: input.payoutId,
    salespersonId: input.salespersonId,
    ownerId: input.ownerId,
    effectKey: `commission-payout:${input.payoutId}`,
    createdAt: now.toISOString(),
    events: [{ at: now.toISOString(), kind: 'created', message: `Pagamento de comissão de ${formatBRL(input.totalCents)} criado` }],
  };
}

function brDate(value: string): string {
  const [year, month, day] = value.split('-');
  return `${day}/${month}/${year}`;
}

function normalizeStatus(value: unknown): CommissionPayableStatus {
  if (value === 'aberta' || value === 'vencida' || value === 'pendente') return 'aberta';
  if (value === 'paga' || value === 'pago') return 'paga';
  if (value === 'cancelada' || value === 'cancelado') return 'cancelada';
  return 'outro';
}

export class DrizzleCommissionPayables implements CommissionPayablesPort<DatabaseTransaction> {
  async createForPayout(tx: DatabaseTransaction, scope: CommissionScope, input: CommissionPayableInput): Promise<{ recordId: string }> {
    const recordId = randomUUID();
    const now = new Date();
    await tx.execute(sql`
      INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at)
      VALUES (${recordId}::uuid, ${scope.tenantId}, ${scope.companyId}, 'finance', ${JSON.stringify(commissionPayableData(input, now))}::jsonb,
        ${input.actorId}, ${input.actorId}, ${now}, ${now})
    `);
    return { recordId };
  }

  async statusOf(tx: DatabaseTransaction, scope: CommissionScope, recordId: string): Promise<CommissionPayableLookup | null> {
    const result = await tx.execute(sql`
      SELECT data, (deleted_at IS NOT NULL) AS deleted FROM public.workspace_records
      WHERE id = ${recordId}::uuid AND tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
        AND resource = 'finance'
      FOR UPDATE
    `);
    const row = result.rows[0] as { data?: unknown; deleted?: unknown } | undefined;
    if (!row) return null;
    return commissionPayableLookup(asRecord(row.data), row.deleted === true);
  }

  async cancel(tx: DatabaseTransaction, scope: CommissionScope, recordId: string, input: { reason: string; actorId: string }): Promise<void> {
    const now = new Date();
    const event = [{ at: now.toISOString(), kind: 'status', message: `Pagamento de comissão cancelado: ${input.reason}` }];
    await tx.execute(sql`
      UPDATE public.workspace_records
      SET data = jsonb_set(
        jsonb_set(data, '{status}', '"cancelada"'::jsonb, true),
        '{events}', COALESCE(data->'events', '[]'::jsonb) || ${JSON.stringify(event)}::jsonb, true
      ), updated_by = ${input.actorId}, updated_at = ${now}
      WHERE id = ${recordId}::uuid AND tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
        AND resource = 'finance' AND deleted_at IS NULL
    `);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

type StoredPayable = { id: string; scope: CommissionScope; status: CommissionPayableStatus; data: Record<string, unknown>; deleted?: boolean };

/** Financeiro em memória (app de teste). `markPaid` simula a baixa feita no Financeiro. */
export class InMemoryCommissionPayables implements CommissionPayablesPort<unknown> {
  private stored: StoredPayable[] = [];

  async createForPayout(_tx: unknown, scope: CommissionScope, input: CommissionPayableInput): Promise<{ recordId: string }> {
    const id = randomUUID();
    this.stored.push({ id, scope, status: 'aberta', data: commissionPayableData(input, new Date()) });
    return { recordId: id };
  }

  async statusOf(_tx: unknown, scope: CommissionScope, recordId: string): Promise<CommissionPayableLookup | null> {
    const found = this.find(scope, recordId);
    if (!found) return null;
    return commissionPayableLookup(found.data, found.deleted === true);
  }

  async cancel(_tx: unknown, scope: CommissionScope, recordId: string): Promise<void> {
    const found = this.find(scope, recordId);
    if (found && found.deleted !== true) {
      found.status = 'cancelada';
      found.data = { ...found.data, status: 'cancelada' };
    }
  }

  markPaid(recordId: string): void {
    const found = this.stored.find((record) => record.id === recordId);
    if (!found) throw new Error(`título ${recordId} não existe`);
    found.status = 'paga';
    found.data = { ...found.data, status: 'paga' };
  }

  /** Simula uma edição do título no Financeiro (baixa parcial etc.); `undefined` remove o campo. */
  patchData(recordId: string, patch: Record<string, unknown>): void {
    const found = this.stored.find((record) => record.id === recordId);
    if (!found) throw new Error(`título ${recordId} não existe`);
    const data = { ...found.data };
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined) delete data[field];
      else data[field] = value;
    }
    found.data = data;
    found.status = normalizeStatus(data.status);
  }

  /** Simula o título apagado no Financeiro (exclusão lógica, como `deleted_at`). */
  markDeleted(recordId: string): void {
    const found = this.stored.find((record) => record.id === recordId);
    if (!found) throw new Error(`título ${recordId} não existe`);
    found.deleted = true;
  }

  records(): Array<{ id: string; status: CommissionPayableStatus; data: Record<string, unknown> }> {
    return this.stored.map(({ id, status, data }) => ({ id, status, data: structuredClone(data) }));
  }

  /** Para a unidade de trabalho em memória desfazer junto. */
  snapshot(): StoredPayable[] {
    return structuredClone(this.stored);
  }

  restore(state: StoredPayable[]): void {
    this.stored = state;
  }

  private find(scope: CommissionScope, recordId: string): StoredPayable | undefined {
    return this.stored.find((record) => record.id === recordId && record.scope.tenantId === scope.tenantId && record.scope.companyId === scope.companyId);
  }
}
