import { randomUUID } from 'node:crypto';

import { formatBRL } from '../../../shared/src/money.js';
import { centsToDecimal } from '../pricing/index.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { CommissionScope } from './commission.types.js';

/**
 * F2-C6: porta do título a pagar do pagamento de comissão. Tudo na transação do pagamento: o título entra
 * ou sai junto com as entradas pagas e a auditoria. Desde a F3-C2 o título mora no razão
 * (`LedgerCommissionPayables`, `ledger-commission-payables.adapter.ts`); F3-C5: o adaptador antigo (título
 * em JSON no `workspace_records`) foi removido. Aqui ficam a porta e o Financeiro em memória do app de teste.
 */
export type CommissionPayableStatus = 'aberta' | 'paga' | 'cancelada' | 'outro';

/**
 * F2-FIX1 (achado 1): `statusOf` distingue o título apagado no Financeiro (`'removida'`) do que nunca
 * existiu (`null`). Os dois são falha FECHADA no cancelamento do pagamento: sem o título não dá para
 * saber se a comissão foi paga, então o pagamento não é desfeito (e a comissão não fica a pagar de novo).
 * No razão o título da comissão é travado por origem (`finance/ledger/origin-locks.ts`).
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

/** Dados do título no Financeiro em memória (valor em reais e em centavos). */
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
