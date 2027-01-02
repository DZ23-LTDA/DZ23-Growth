import { createHash } from 'node:crypto';

import type { FinanceActor, FinanceLedgerService } from '../../finance/ledger/ledger.service.js';
import type { DocumentAggregate } from '../../finance/ledger/ledger.types.js';
import type { FinanceLedgerRepository } from '../../finance/ledger/ledger.repository.js';
import type { FinanceScope, FinanceSetupRepository } from '../../finance/setup/setup.repository.js';

/**
 * F3-TARIFA (ADR-0001 L-10; REQ-F3-048): a tarifa do provedor de cobrança como fato próprio.
 *
 * Quando o provedor informa o valor LÍQUIDO da liquidação (Asaas `netValue`), a tarifa = bruto − líquido vira, na MESMA
 * transação da baixa da cobrança:
 *   - um título A PAGAR, origem `cobranca`, referência `<provedor>:<id do pagamento>` (único no banco: migração 001802),
 *     rateio inteiro na categoria de sistema `tarifas` ("Tarifas bancárias", despesas financeiras do DRE);
 *   - baixado no mesmo dia e na mesma conta da baixa da cobrança (a conta do provedor), com `source: 'cobranca'` e
 *     `sourceRef: tarifa:<ref>` (também único) — o saldo da conta cai a tarifa e bate com o extrato do provedor;
 *   - o evento `payment.provider_fee.recorded` (fuso da empresa e regra de arredondamento vigente, pelo razão), com a
 *     linha `tarifa` INFORMATIVA (`basis: null`): o valor no razão vem dos eventos do título e da baixa da tarifa.
 * A baixa do título da venda continua pelo BRUTO (o cliente pagou o bruto).
 *
 * Devolução (estorno do pagamento): só quando o provedor informa a tarifa devolvida (`providerFeeRefundedCents`) e ela é
 * a tarifa INTEIRA registrada. A baixa da tarifa é estornada (espelho no razão, como todo estorno) e a parcela da tarifa
 * cancelada — a despesa some do DRE e do caixa —, com o evento positivo (`reason: tarifa_devolvida`). Devolução parcial
 * ou maior que a tarifa não é aplicada sozinha (a tarifa fica; a trilha pede conferência). Sem a informação, a tarifa
 * fica e a trilha registra. (A categoria `tarifas` é de despesa: título a receber nela é recusado pelo razão.)
 *
 * Idempotência: as chaves (título, baixa, evento) saem de (provedor, id do pagamento): repetir o aviso devolve o que já
 * existe (`replayed`), nunca duplica.
 */
export const PROVIDER_FEE_CATEGORY_KEY = 'tarifas';
export const PROVIDER_FEE_ACTOR = 'sistema:cobranca';
export const PROVIDER_FEE_METHOD = 'debito_automatico' as const;
const MAX_REF = 200;

/**
 * Tarifa em centavos = bruto − líquido, em BigInt (sem ponto flutuante). `undefined` (provedor não informa) → 0.
 * Líquido fora de 1..bruto, não inteiro ou fora do inteiro seguro → `null` (informação inválida: não registra tarifa).
 * F3-FIX10: líquido 0 (tarifa = bruto, o provedor teria ficado com tudo) é tratado como informação inválida.
 */
export function providerFeeCents(paidCents: number, netCents: number | undefined): number | null {
  if (netCents === undefined) return 0;
  if (!Number.isSafeInteger(paidCents) || paidCents < 0 || !Number.isSafeInteger(netCents) || netCents < 1) return null;
  const fee = BigInt(paidCents) - BigInt(netCents);
  if (fee < 0n) return null;
  return Number(fee);
}

/** Referência estável (provedor, id do pagamento) que cabe nos 200 caracteres do banco (id longo → SHA-256). */
export function providerFeeRef(provider: string, providerChargeId: string): string {
  const plain = `${provider}:${providerChargeId}`;
  if (plain.length <= MAX_REF) return plain;
  return `${provider.slice(0, 80)}:sha256:${createHash('sha256').update(providerChargeId, 'utf8').digest('hex')}`;
}

const bounded = (prefix: string, ref: string) => {
  const key = `${prefix}${ref}`;
  return key.length <= MAX_REF ? key : `${prefix}sha256:${createHash('sha256').update(ref, 'utf8').digest('hex')}`;
};

/** Chaves determinísticas do título, da baixa e da devolução da tarifa de (provedor, pagamento). */
export function providerFeeKeys(provider: string, providerChargeId: string) {
  const ref = providerFeeRef(provider, providerChargeId);
  return {
    ref,
    document: bounded('tarifa-provedor:', ref),
    settlement: bounded('tarifa-provedor-baixa:', ref),
    settlementSourceRef: bounded('tarifa:', ref),
    refundSettlement: bounded('tarifa-provedor-devolucao:', ref),
  };
}

/** Código seguro do provedor para o evento (`refs.origin`: minúsculas, dígitos e `_`). */
export const providerCode = (provider: string) => provider.toLowerCase().replace(/[^a-z0-9_]/gu, '_').slice(0, 80) || 'provedor';

export interface ProviderFeeInput {
  provider: string;
  providerChargeId: string;
  chargeId: string;
  grossCents: number;
  netCents: number;
  feeCents: number;
  /** Dia da liquidação (o mesmo da baixa da cobrança). */
  paidOn: string;
  /** Conta do provedor (a mesma da baixa da cobrança). */
  bankAccountId: string;
  /** Baixa da cobrança (null quando o dinheiro virou pagamento sem título). */
  chargeSettlementId: string | null;
}

export interface ProviderFeeRecord {
  documentId: string;
  installmentId: string;
  /** Baixa da tarifa (a original, mesmo depois de estornada). */
  settlementId: string;
  feeCents: number;
  bankAccountId: string;
  categoryId: string;
  /** Estorno da baixa da tarifa (devolução informada pelo provedor), ou null. */
  refundSettlementId: string | null;
  replayed: boolean;
}

export interface ProviderFeeRefundInput {
  provider: string;
  providerChargeId: string;
  chargeId: string;
  refundedCents: number;
  refundedOn: string;
}

export type ProviderFeeRefundResult =
  | { status: 'devolvida'; fee: ProviderFeeRecord; refundSettlementId: string; replayed: boolean }
  | { status: 'diferente_da_tarifa'; fee: ProviderFeeRecord };

/** O que a liquidação da cobrança usa do razão para a tarifa (implementado sobre o `FinanceLedgerService`). */
export interface ProviderFeePort<Tx> {
  recordProviderFee(tx: Tx, scope: FinanceScope, input: ProviderFeeInput): Promise<ProviderFeeRecord>;
  /** A tarifa já registrada de (provedor, pagamento), ou null. */
  findProviderFee(tx: Tx, scope: FinanceScope, provider: string, providerChargeId: string): Promise<ProviderFeeRecord | null>;
  /** Grava a devolução informada pelo provedor (uma vez só). Só chame quando `findProviderFee` achou a tarifa. */
  refundProviderFee(tx: Tx, scope: FinanceScope, input: ProviderFeeRefundInput): Promise<ProviderFeeRefundResult>;
}

const ACTOR: FinanceActor = { actorId: PROVIDER_FEE_ACTOR, access: 'system', via: 'cobranca' };

type Deps<Tx> = { service: FinanceLedgerService<Tx>; ledger: FinanceLedgerRepository<Tx>; setup: FinanceSetupRepository<Tx> };

async function findRecord<Tx>(deps: Pick<Deps<Tx>, 'ledger'>, tx: Tx, scope: FinanceScope, documentKey: string): Promise<ProviderFeeRecord | null> {
  const id = await deps.ledger.findByIdempotencyKey(tx, scope, 'document', documentKey);
  return id ? recordOf(await deps.ledger.findDocument(tx, scope, id)) : null;
}

function recordOf(aggregate: DocumentAggregate | null | undefined): ProviderFeeRecord | null {
  const installment = aggregate?.installments[0];
  const settlement = aggregate?.settlements.find((row) => row.kind === 'baixa');
  if (!aggregate || !installment || !settlement || settlement.bankAccountId === null) return null;
  const reversal = aggregate.settlements.find((row) => row.kind === 'estorno' && row.reversalOf === settlement.id);
  return { documentId: aggregate.document.id, installmentId: installment.id, settlementId: settlement.id, feeCents: aggregate.document.totalCents,
    bankAccountId: settlement.bankAccountId, categoryId: aggregate.allocations[0]!.categoryId, refundSettlementId: reversal?.id ?? null, replayed: true };
}

/**
 * Título a pagar da tarifa + baixa, idempotente pelas chaves dadas.
 * F3-FIX10: a categoria `tarifas` é procurada ANTES de qualquer gravação; sem ela, `FINANCE_SYSTEM_CATEGORY_MISSING` sai
 * daqui com a transação intacta e quem chama (o webhook) deixa a tarifa pendente na trilha sem derrubar a baixa do cliente.
 */
async function postFee<Tx>(deps: Deps<Tx>, tx: Tx, scope: FinanceScope, input: {
  direction: 'pagar'; description: string; notes: string; originRef: string; documentKey: string; settlementKey: string; sourceRef: string;
  amountCents: number; on: string; bankAccountId: string;
}): Promise<ProviderFeeRecord> {
  const category = await deps.setup.categoryBySystemKey(tx, scope, PROVIDER_FEE_CATEGORY_KEY);
  const document = await deps.service.createDocument(tx, ACTOR, scope, {
    direction: input.direction, description: input.description, competenceDate: input.on, origin: 'cobranca', originRef: input.originRef, ownerId: PROVIDER_FEE_ACTOR,
    allocations: [{ categoryId: category.id, amountCents: input.amountCents }], installments: [{ dueDate: input.on, amountCents: input.amountCents }],
    fineBp: 0, interestMonthlyBp: 0, expectedBankAccountId: input.bankAccountId, paymentMethod: PROVIDER_FEE_METHOD, notes: input.notes, idempotencyKey: input.documentKey,
  });
  const installment = document.installments[0]!;
  const settled = await deps.service.settle(tx, ACTOR, scope, {
    installmentId: installment.id, paidOn: input.on, bankAccountId: input.bankAccountId, method: PROVIDER_FEE_METHOD, principalCents: input.amountCents, fineCents: 0,
    interestCents: 0, discountCents: 0, source: 'cobranca', sourceRef: input.sourceRef, idempotencyKey: input.settlementKey,
  });
  return { documentId: document.document.id, installmentId: installment.id, settlementId: settled.settlement.id, feeCents: input.amountCents,
    bankAccountId: input.bankAccountId.toLowerCase(), categoryId: category.id.toLowerCase(), refundSettlementId: null, replayed: document.replayed && settled.replayed };
}

const brl = (cents: number) => `R$ ${(cents / 100).toFixed(2).replace('.', ',')}`;

/** Porta da tarifa sobre o razão (B3): título, baixa e evento contábil na transação de quem chama. */
export function ledgerProviderFeePort<Tx>(deps: Deps<Tx>): ProviderFeePort<Tx> {
  return {
    async recordProviderFee(tx, scope, input) {
      const keys = providerFeeKeys(input.provider, input.providerChargeId);
      const fee = await postFee(deps, tx, scope, {
        direction: 'pagar', description: 'Tarifa do provedor de cobrança', originRef: keys.ref, documentKey: keys.document, settlementKey: keys.settlement,
        sourceRef: keys.settlementSourceRef, amountCents: input.feeCents, on: input.paidOn, bankAccountId: input.bankAccountId,
        notes: `Tarifa descontada pelo provedor (${input.provider}) na liquidação da cobrança ${input.chargeId}: bruto ${brl(input.grossCents)}, líquido ${brl(input.netCents)}.`,
      });
      await deps.service.recordAccountingEvent(tx, scope, {
        type: 'payment.provider_fee.recorded', occurredOn: input.paidOn, competence: input.paidOn.slice(0, 7),
        source: { domain: 'payments', entity: 'fin_documents', entityId: fee.documentId, eventId: `${fee.documentId}:tarifa` }, direction: 'pagar',
        lines: [{ role: 'tarifa', amountCents: -input.feeCents, basis: null, categoryId: fee.categoryId, costCenterId: null, bankAccountId: fee.bankAccountId, ledgerEntryId: null }],
        refs: { chargeId: input.chargeId, documentId: fee.documentId, installmentIds: [fee.installmentId], settlementId: fee.settlementId,
          ...(input.chargeSettlementId ? { settlementIds: [input.chargeSettlementId] } : {}), origin: providerCode(input.provider), reason: 'tarifa_registrada' },
        correlation: { causationId: input.providerChargeId.slice(0, 200), idempotencyKey: keys.document },
        actor: { actorId: PROVIDER_FEE_ACTOR, actorKind: 'provider' }, auditAction: 'charge.provider_fee',
      });
      return fee;
    },

    findProviderFee: (tx, scope, provider, providerChargeId) => findRecord(deps, tx, scope, providerFeeKeys(provider, providerChargeId).document),

    async refundProviderFee(tx, scope, input) {
      const keys = providerFeeKeys(input.provider, input.providerChargeId);
      const fee = await findRecord(deps, tx, scope, keys.document);
      if (!fee) throw new Error('PROVIDER_FEE_NOT_FOUND');
      // Devolução já gravada (estorno avisado de novo, talvez com outro valor): vale a primeira, nada muda.
      if (fee.refundSettlementId) return { status: 'devolvida', fee, refundSettlementId: fee.refundSettlementId, replayed: true };
      if (input.refundedCents !== fee.feeCents) return { status: 'diferente_da_tarifa', fee };
      const reason = `Tarifa devolvida pelo provedor (${input.provider}) no estorno do pagamento da cobrança ${input.chargeId}`.slice(0, 500);
      const reversal = await deps.service.reverseSettlement(tx, ACTOR, scope, { settlementId: fee.settlementId, reason, idempotencyKey: keys.refundSettlement });
      await deps.service.cancelInstallments(tx, ACTOR, scope, { installmentIds: [fee.installmentId], reason });
      await deps.service.recordAccountingEvent(tx, scope, {
        type: 'payment.provider_fee.recorded', occurredOn: input.refundedOn, competence: input.refundedOn.slice(0, 7),
        source: { domain: 'payments', entity: 'fin_documents', entityId: fee.documentId, eventId: `${fee.documentId}:tarifa:devolvida` }, direction: 'pagar',
        lines: [{ role: 'tarifa', amountCents: fee.feeCents, basis: null, categoryId: fee.categoryId, costCenterId: null, bankAccountId: fee.bankAccountId, ledgerEntryId: null }],
        refs: { chargeId: input.chargeId, documentId: fee.documentId, installmentIds: [fee.installmentId], settlementId: reversal.settlement.id,
          settlementIds: [fee.settlementId], origin: providerCode(input.provider), reason: 'tarifa_devolvida' },
        correlation: { causationId: input.providerChargeId.slice(0, 200), idempotencyKey: keys.refundSettlement },
        actor: { actorId: PROVIDER_FEE_ACTOR, actorKind: 'provider' }, auditAction: 'charge.provider_fee.refunded',
      });
      return { status: 'devolvida', fee, refundSettlementId: reversal.settlement.id, replayed: reversal.replayed };
    },
  };
}

/**
 * F3-FIX11: só a leitura da tarifa registrada de (provedor, pagamento), para a vista da cobrança paga (tarifa e líquido).
 * A mesma chave do registro (`providerFeeKeys`); devolvida = a baixa da tarifa foi estornada.
 */
export function ledgerProviderFeeReader<Tx>(ledger: FinanceLedgerRepository<Tx>): {
  find(tx: Tx, scope: FinanceScope, charges: ReadonlyArray<{ provider: string; providerChargeId: string }>): Promise<Array<{ feeCents: number; refunded: boolean } | null>>;
} {
  return {
    async find(tx, scope, charges) {
      const keys = charges.map(({ provider, providerChargeId }) => providerFeeKeys(provider, providerChargeId).document);
      const ids = await ledger.findDocumentsByIdempotencyKey(tx, scope, keys);
      const documents = await ledger.findDocuments(tx, scope, [...ids.values()]);
      return keys.map((key) => {
        const fee = recordOf(documents.get((ids.get(key) ?? '').toLowerCase()));
        return fee ? { feeCents: fee.feeCents, refunded: fee.refundSettlementId !== null } : null;
      });
    },
  };
}
