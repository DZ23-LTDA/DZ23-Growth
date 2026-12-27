import { randomUUID } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { InMemoryAccountingEventStore, buildAccountingEvent, validateAccountingEvent } from '../api/src/accounting-events/index.js';
import { suggest } from '../api/src/banking/reconciliation/index.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { chargesCredit } from '../api/src/finance/ledger/settlement-imputation.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { accumulatePercents } from '../api/src/integrations/index-rates/index-rate.port.js';
import { PAYMENT_RECHECK_MAX_AGE_MS } from '../api/src/payments/webhooks/payment-webhook.service.js';
import { resolveUnitPrice } from '../api/src/pricing/resolve-price.js';
import { isRetentionExpired, retentionUntil } from '../api/src/privacy/retention/retention-policy.js';
import { PRIVACY_PURGE_JOB, createPrivacyPurgeJob, privacyPurgeFinanceJob, privacyPurgeModeFrom, privacyPurgeModeOf } from '../api/src/privacy/retention/retention-purge.job.js';
import { accumulate } from '../api/src/recurring-contracts/adjustment.js';
import { adjustedPriceCents, applyRounding } from '../api/src/routes/catalog/price-adjustment.js';
import { divideCentsNbr5891 } from '../api/src/sales-reports/sales-report.service.js';
import { LEGACY_ROUNDING_RULE_VERSION, MONEY_ROUNDING_RULE_VERSION, divideRoundHalfEven } from '../shared/src/rounding.js';
import { f3Fix9Contract } from './f3-fix9-contract.js';
import { buildWebhookHarness, goodHeaders, webhookBody, WEBHOOK_NOW } from './helpers/payment-webhooks-fixtures.js';

import type { AccountingEventDraft } from '../api/src/accounting-events/index.js';
import type { BankTransactionView, InstallmentCandidate } from '../api/src/banking/reconciliation/index.js';
import type { ImputationSettlement } from '../api/src/finance/ledger/settlement-imputation.js';
import type { PaymentWebhookEvent } from '../api/src/payments/payment-provider.port.js';
import type { PriceList, PricingCatalogItem } from '../api/src/pricing/pricing.types.js';
import type { F3Fix9Harness } from './f3-fix9-contract.js';

/*
 * F3-FIX9 (lotes 8–11), sem banco. O contrato dos itens 1 e 2 roda também no Postgres (f3-fix9.integration.test.ts).
 *   1. AccountingEvent.timezone = fuso da empresa;
 *   2. snapshot dos encargos por baixa; baixa legada sem snapshot = cálculo de antes com half-away-v1;
 *   3. L-11: preço "inteiro", ticket médio e acumulado do índice pela NBR 5891; reajuste do catálogo e lista
 *      percentual arredondam o MESMO valor (o final);
 *   4. (b) sugestão da conciliação com o crédito de encargos;
 *   6. reconsulta: falha ao gravar vai para o log (só campos fixos) e a expiração grava as tentativas que a trilha diz;
 *  11. rotina lgpd-expurgo-guarda uma vez por dia de negócio.
 */

describe('F3-FIX9 itens 1 e 2: contrato em memória', () => {
  const now = () => new Date('2027-03-12T15:00:00Z');
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const events = new InMemoryAccountingEventStore(now);
  const tenant = randomUUID();
  const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties, now, events, audit: async () => undefined }));
  const harness: F3Fix9Harness = {
    service,
    ledger,
    setup,
    events,
    run: (_scope, work) => work('tx-memoria'),
    freshScope: async () => {
      const scope = { tenantId: tenant, companyId: randomUUID() };
      await setup.provisionDefaults(scope);
      return scope;
    },
    addParty: async (scope, kind) => {
      const id = randomUUID();
      parties.add(scope, { id, kind, documentKind: kind === 'pf' ? 'cpf' : 'cnpj' });
      return id;
    },
    auditActions: async () => [],
    setTimeZone: async (scope, timeZone) => setup.setBusinessTimeZone(scope, timeZone),
  };
  f3Fix9Contract(() => harness);
});

describe('F3-FIX9 item 1: fuso no contrato do AccountingEvent', () => {
  const scope = { tenantId: randomUUID(), companyId: randomUUID() };
  const draft = (over: Partial<AccountingEventDraft> = {}): AccountingEventDraft => {
    const settlementId = randomUUID();
    return {
      type: 'finance.settlement.created', occurredOn: '2027-03-10', competence: '2027-03',
      source: { domain: 'finance', entity: 'fin_settlements', entityId: settlementId, eventId: settlementId }, direction: 'receber',
      lines: [{ role: 'principal', amountCents: 40_000, basis: 'caixa', categoryId: randomUUID(), costCenterId: null, bankAccountId: randomUUID(), ledgerEntryId: randomUUID() }],
      refs: { settlementId }, actor: { actorId: 'usuario', actorKind: 'user' }, auditAction: 'finance.settlement.create', ...over,
    };
  };

  it('o builder usa o fuso dado (empresa do Acre) e sem fuso segue America/Sao_Paulo', () => {
    expect(buildAccountingEvent(scope, draft({ timeZone: 'America/Rio_Branco' })).timezone).toBe('America/Rio_Branco');
    expect(buildAccountingEvent(scope, draft()).timezone).toBe('America/Sao_Paulo');
  });

  it('o contrato aceita qualquer fuso de negócio IANA e recusa abreviação, deslocamento e nome inventado', () => {
    const event = buildAccountingEvent(scope, draft({ timeZone: 'America/Manaus' }));
    expect(() => validateAccountingEvent({ ...event, timezone: 'America/Noronha' })).not.toThrow();
    for (const bad of ['BRT', '-03', 'UTC-3', 'America/Atlantida', '']) {
      expect(() => validateAccountingEvent({ ...event, timezone: bad }), bad).toThrow(/Fuso/u);
    }
    expect(() => buildAccountingEvent(scope, draft({ timeZone: 'BRT' }))).toThrow(/Fuso/u);
  });

  it('o mesmo fato repetido depois de a empresa trocar de fuso não vira conflito (vale o evento gravado)', async () => {
    const store = new InMemoryAccountingEventStore();
    const base = draft();
    expect(await store.record('tx', buildAccountingEvent(scope, { ...base, timeZone: 'America/Sao_Paulo' }))).toMatchObject({ inserted: true });
    expect(await store.record('tx', buildAccountingEvent(scope, { ...base, timeZone: 'America/Rio_Branco' }))).toMatchObject({ inserted: false });
    const page = await store.list('tx', scope);
    expect(page.items.map((item) => item.timezone)).toEqual(['America/Sao_Paulo']);
  });
});

describe('F3-FIX9 item 2: baixa legada (sem snapshot) refaz os encargos próprios com half-away-v1', () => {
  // 15,00 vencidos em 10/03, pagos em 11/03 (1 dia) a 1 % a.m.: juros = 0,5 centavo — o empate.
  const legacy: ImputationSettlement = { id: randomUUID(), kind: 'baixa', reversalOf: null, paidOn: '2027-03-11', createdAt: '2027-03-11T12:00:00.000Z',
    principalCents: 1500, fineCents: 0, interestCents: 1 };
  const installment = { dueDate: '2027-03-10', amountCents: 3000 };
  const terms = { fineBp: 0, interestMonthlyBp: 100 };

  it('as versões das regras: NBR 5891 nos fatos novos, half-away-v1 nos legados', () => {
    expect(MONEY_ROUNDING_RULE_VERSION).toBe('nbr5891-half-even-v1');
    expect(LEGACY_ROUNDING_RULE_VERSION).toBe('half-away-v1');
  });

  it('a baixa legada pagou 1 centavo de juros (meio para cima, a regra da época): crédito 0, não 1 centavo espúrio', () => {
    expect(chargesCredit([legacy], installment, terms)).toEqual({ fineCents: 0, interestCents: 0 });
  });

  it('com snapshot, o crédito sai do que foi gravado (sem refazer a conta)', () => {
    expect(chargesCredit([{ ...legacy, ownFineCents: 0, ownInterestCents: 0, chargesRoundingRule: MONEY_ROUNDING_RULE_VERSION }], installment, terms))
      .toEqual({ fineCents: 0, interestCents: 1 });
    expect(chargesCredit([{ ...legacy, ownFineCents: 0, ownInterestCents: 1, chargesRoundingRule: LEGACY_ROUNDING_RULE_VERSION }], installment, terms))
      .toEqual({ fineCents: 0, interestCents: 0 });
  });
});

describe('F3-FIX9 item 3 (L-11): arredondamentos restantes pela NBR 5891', () => {
  it('preço "inteiro" do catálogo: empate no real vai para o par (10,50 → 10,00; 11,50 → 12,00); fora do empate, o mais próximo', () => {
    expect(applyRounding(1050, 'inteiro')).toBe(1000);
    expect(applyRounding(1150, 'inteiro')).toBe(1200);
    expect(applyRounding(1049, 'inteiro')).toBe(1000);
    expect(applyRounding(1051, 'inteiro')).toBe(1100);
    // F3-FIX10 (decisão do coordenador): preço positivo nunca zera no `inteiro` — piso de R$ 1,00 (era 0).
    expect(applyRounding(50, 'inteiro')).toBe(100);
  });

  it('reajuste do catálogo e lista percentual arredondam o preço FINAL e dão o mesmo valor em todo empate (0 centavo de diferença)', () => {
    const item = (cents: number): PricingCatalogItem => ({ id: randomUUID(), type: 'produto', salePriceCents: cents, variants: [] } as unknown as PricingCatalogItem);
    const list = (bp: number): PriceList => ({ id: randomUUID(), name: 'Lista', kind: 'percentual', adjustmentBp: bp, active: true, appliesTo: 'todos', items: [] });
    // 3,00 + 50 % = 4,50 centavos de empate → 4 (par); 1 + 50 % = 1,5 → 2.
    expect(adjustedPriceCents(3, { mode: 'percentual', value: 5000, rounding: 'nenhum' })).toBe(4);
    expect(adjustedPriceCents(1, { mode: 'percentual', value: 5000, rounding: 'nenhum' })).toBe(2);
    for (const [base, bp] of [[3, 5000], [1, 5000], [5, 1000], [15, -5000], [25, 200], [1250, 40], [7, -7000]] as const) {
      const catalog = adjustedPriceCents(base, { mode: 'percentual', value: bp, rounding: 'nenhum' });
      const priced = resolveUnitPrice({ item: item(base), priceList: list(bp), on: '2027-03-10' }).unitPriceCents;
      expect(priced - catalog, `${base} ${bp}`).toBe(0);
      expect(catalog).toBe(Number(divideRoundHalfEven(BigInt(base) * BigInt(10_000 + bp), 10_000n)));
    }
  });

  it('ticket médio do relatório de vendas: empate → par (2,5 → 2; 3,5 → 4; −2,5 → −2), divisor 0 → 0', () => {
    expect(divideCentsNbr5891(5, 2)).toBe(2);
    expect(divideCentsNbr5891(7, 2)).toBe(4);
    expect(divideCentsNbr5891(-5, 2)).toBe(-2);
    expect(divideCentsNbr5891(10, 3)).toBe(3);
    expect(divideCentsNbr5891(10, 0)).toBe(0);
  });

  it('acumulado do índice na 6ª casa: 0,5 % e 0,0001 % → 0,5001005 % → 0,500100 (par), nos dois acumuladores', () => {
    expect(accumulate(['0.5', '0.0001'])).toBe('0.500100');
    expect(accumulate(['-0.5', '0.0001'])).toBe('-0.499900');
    expect(accumulatePercents(['0.5', '0.0001'])).toBe('0.500100');
    expect(accumulatePercents(['-0.5', '0.0001'])).toBe('-0.499900');
    expect(accumulate(['0.42', '0.37'])).toBe(accumulatePercents(['0.42', '0.37']));
  });
});

describe('F3-FIX9 item 4 (b): sugestão da conciliação com o crédito de encargos', () => {
  const account = randomUUID();
  const line: BankTransactionView = { id: randomUUID(), bankAccountId: account, postedOn: '2027-04-09', amountCents: 5276, description: 'PIX RECEBIDO ACME',
    counterpartyName: 'ACME', counterpartyDocument: '12345678000190', status: 'pendente', duplicateOf: null, twinId: null } as BankTransactionView;
  const installment: InstallmentCandidate = { installmentId: randomUUID(), documentId: randomUUID(), direction: 'receber', partyId: randomUUID(),
    partyDocument: '12345678000190', partyName: 'Acme', description: 'Consultoria', documentNumber: null, dueDate: '2027-03-10', amountCents: 10_000,
    paidCents: 4750, openCents: 5250, discountCents: 0, discountUntil: null, fineBp: 200, interestMonthlyBp: 100, ownerId: 'u', expectedBankAccountId: null,
    costCenterIds: [null], chargesCredit: { fineCents: 105, interestCents: 26 } };

  it('o resto de R$ 52,50 pago em 09/04 com R$ 52,76 (já sem a multa e os juros pagos antes) é sugerido com multa 0 e juros 0,26', () => {
    const result = suggest(line, { settlements: [], installments: [installment], transfers: [] }, []);
    expect(result[0]).toMatchObject({ kind: 'baixa_nova' });
    expect(result[0]!.installments).toEqual([{ installmentId: installment.installmentId, principalCents: 5250, fineCents: 0, interestCents: 26, discountCents: 0 }]);
  });
});

describe('F3-FIX9 item 6: reconsulta do pagamento', () => {
  const paidEvent = (providerChargeId: string): PaymentWebhookEvent => ({ eventId: 'evt_fix9_1', type: 'charge.paid', providerChargeId, paidCents: 40_000,
    paidAt: '2026-12-03T14:00:00.000Z' });

  async function pendingRecheck(clock: { now: Date }, logger?: { warn: (fields: Record<string, string>, message: string) => void }) {
    const h = await buildWebhookHarness({ now: () => clock.now, ...(logger ? { logger } : {}) });
    const [installmentId] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-10', amountCents: 40_000 }]);
    const charge = h.charge(h.scopes.a, installmentId!);
    h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'ativa' });
    await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), goodHeaders);
    h.provider.remote.delete(charge.providerChargeId);
    return { h, charge };
  }

  it('a expiração grava no registro o mesmo número de tentativas que a trilha diz', async () => {
    const clock = { now: WEBHOOK_NOW };
    const { h, charge } = await pendingRecheck(clock);
    clock.now = new Date(WEBHOOK_NOW.getTime() + 3600_000);
    await h.service.recheckPending(h.scopes.a);
    expect(h.repository.recheckState(h.scopes.a, charge.id)).toMatchObject({ attempts: 1, resolution: null });
    clock.now = new Date(WEBHOOK_NOW.getTime() + PAYMENT_RECHECK_MAX_AGE_MS + 3600_000);
    await h.service.recheckPending(h.scopes.a);
    const audit = h.audits.find((event) => event.action === 'charge.payment_recheck_expired');
    expect(audit?.after).toMatchObject({ attempts: 2 });
    expect(h.repository.recheckState(h.scopes.a, charge.id)).toMatchObject({ attempts: 2, resolution: 'prazo_esgotado', lastProviderStatus: 'sem_resposta' });
  });

  it('falha ao gravar a expiração vai para o log com campos fixos (sem id, corpo ou mensagem) e o item fica para a próxima rodada', async () => {
    const warn = vi.fn();
    const clock = { now: WEBHOOK_NOW };
    const { h, charge } = await pendingRecheck(clock, { warn });
    vi.spyOn(h.repository, 'updateRecheck').mockRejectedValueOnce(Object.assign(new Error(`valor ${charge.id} quebrou`), { code: '23514' }));
    clock.now = new Date(WEBHOOK_NOW.getTime() + PAYMENT_RECHECK_MAX_AGE_MS + 3600_000);
    expect(await h.service.recheckPending(h.scopes.a)).toMatchObject({ failed: 1 });
    expect(warn).toHaveBeenCalledTimes(1);
    const [fields, message] = warn.mock.calls[0]!;
    expect(fields).toEqual({ event: 'payment_webhook.recheck_update_failed', step: 'expirar', code: '23514' });
    expect(JSON.stringify([fields, message])).not.toContain(charge.id);
    expect(h.repository.recheckState(h.scopes.a, charge.id)).toMatchObject({ resolution: null });
    // A rodada seguinte (sem a falha) encerra.
    await h.service.recheckPending(h.scopes.a);
    expect(h.repository.recheckState(h.scopes.a, charge.id)).toMatchObject({ resolution: 'prazo_esgotado' });
  });
});

describe('F3-FIX9 item 11: rotina do expurgo uma vez por dia de negócio', () => {
  it('lgpd-expurgo-guarda roda uma vez por dia de negócio da empresa (como dda-sync e mandate-charges)', () => {
    expect(privacyPurgeFinanceJob).toMatchObject({ name: PRIVACY_PURGE_JOB, oncePerBusinessDay: true });
    expect(createPrivacyPurgeJob(() => { throw new Error('não monta'); })).toMatchObject({ oncePerBusinessDay: true });
  });
});

describe('F3-FIX9 item 13: "maior_ligado" sem nenhum vínculo não vence (falha fechada)', () => {
  it('cadastro e auditoria sem registro ligado: prazo nulo (não expira); com ligados, o maior', () => {
    for (const policyClass of ['cadastro', 'auditoria'] as const) {
      const alone = retentionUntil(policyClass, { factDate: '2026-12-10' });
      expect(alone.until, policyClass).toBeNull();
      expect(isRetentionExpired(alone, '2099-01-01')).toBe(false);
      expect(retentionUntil(policyClass, { factDate: '2026-12-10', linkedUntil: [] }).until).toBeNull();
      expect(retentionUntil(policyClass, { factDate: '2026-12-10', linkedUntil: ['2031-12-31'] }).until).toBe('2031-12-31');
    }
  });
});

describe('F3-FIX9 item 14: modo real do expurgo só com a segunda chave de ratificação', () => {
  it('real sem PRIVACY_RETENTION_MATRIX_RATIFIED=true cai em simular (e avisa); com ela, real', () => {
    expect(privacyPurgeModeFrom('real')).toBe('simular');
    expect(privacyPurgeModeFrom('real', 'false')).toBe('simular');
    expect(privacyPurgeModeFrom('real', 'TRUE')).toBe('simular');
    expect(privacyPurgeModeFrom('real', true)).toBe('real');
    expect(privacyPurgeModeFrom('real', 'true')).toBe('real');
    expect(privacyPurgeModeFrom('simular', true)).toBe('simular');
    expect(privacyPurgeModeOf({ PRIVACY_PURGE_MODE: 'real' })).toEqual({ mode: 'simular', realRefused: true });
    expect(privacyPurgeModeOf({ PRIVACY_PURGE_MODE: 'real', PRIVACY_RETENTION_MATRIX_RATIFIED: true })).toEqual({ mode: 'real', realRefused: false });
    expect(privacyPurgeModeOf({})).toEqual({ mode: 'simular', realRefused: false });
  });

  it('a rotina avisa no log quando o real foi pedido sem a ratificação', async () => {
    const warn = vi.fn();
    const job = createPrivacyPurgeJob(() => ({ mode: 'simular', realRefused: true,
      runtime: { transaction: async (_scope, work) => work('tx'), purgeDeletedRecords: async () => ({ runId: 'r', expired: 0, held: 0, eliminated: 0, remaining: 0 }), purgeBatch: async () => ({ runId: 'r', remaining: 0, ledgerPendingDecision: 0,
        retentionRecords: { expired: 0, eliminated: 0, held: 0 }, statementFiles: { expired: 0, eliminated: 0, held: 0 } }) as never, audit: async () => undefined } as never }));
    // F3-FIX10 (lote 12): sem `.catch` — se a rotina falhar, o teste falha (antes a falha era engolida).
    // (Ela engolia `TypeError: checkpoint is not a function`: o contexto do teste não tinha o `checkpoint` da rotina.)
    const result = await job.run({ scope: { tenantId: 't', companyId: 'c' }, logger: { info: () => undefined, warn, error: () => undefined },
      checkpoint: async () => undefined } as never);
    expect(result).toEqual({ processed: 0, failed: 0 });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ job: PRIVACY_PURGE_JOB, requested: 'real', mode: 'simular' }), expect.stringMatching(/RATIFIED/u));
  });
});
