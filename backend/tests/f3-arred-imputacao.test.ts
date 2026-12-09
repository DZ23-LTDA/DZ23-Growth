import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InMemoryAccountingEventStore } from '../api/src/accounting-events/index.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { splitPayment } from '../api/src/payments/webhooks/index.js';
import { f3ArredImputationContract } from './f3-arred-contract.js';

import type { AmountDue } from '../shared/src/finance.js';
import type { F3ArredHarness } from './f3-arred-contract.js';

/*
 * F3-ARRED (PEND-13, Código Civil art. 354): ordem de imputação do pagamento a menor — juros → multa → principal.
 * Tabela da repartição (`splitPayment`, usada pelo aviso do provedor e pela pendência "aplicar em outra parcela")
 * e o contrato em memória (f3-arred-contract.ts; o mesmo roda no Postgres em f3-arred.integration.test.ts).
 */
const due = (over: Partial<AmountDue> = {}): AmountDue => {
  const base = { principalCents: 40_000, fineCents: 800, interestCents: 400, discountCents: 0, lateDays: 30, ...over };
  return { ...base, totalCents: base.principalCents + base.fineCents + base.interestCents - base.discountCents, ...over };
};

describe('F3-ARRED: repartição do pagamento (juros → multa → principal)', () => {
  it.each([
    // [pago, esperado]
    ['pago o devido: tudo quitado', 41_200, { principalCents: 40_000, fineCents: 800, interestCents: 400, discountCents: 0, excessCents: 0 }],
    ['pago a mais: o excedente vira pagamento sem título', 42_000, { principalCents: 40_000, fineCents: 800, interestCents: 400, discountCents: 0, excessCents: 800 }],
    ['pago a menor (R$ 300,00): juros 4,00, multa 8,00, principal 288,00', 30_000, { principalCents: 28_800, fineCents: 800, interestCents: 400, discountCents: 0, excessCents: 0 }],
    ['pago a menor que juros + multa (R$ 10,00): juros 4,00 e multa 6,00; principal 0', 1000, { principalCents: 0, fineCents: 600, interestCents: 400, discountCents: 0, excessCents: 0 }],
    ['pago a menor que os juros (R$ 3,00): só juros', 300, { principalCents: 0, fineCents: 0, interestCents: 300, discountCents: 0, excessCents: 0 }],
    ['pago exatamente juros + multa: principal 0', 1200, { principalCents: 0, fineCents: 800, interestCents: 400, discountCents: 0, excessCents: 0 }],
    ['pago juros + multa + 1 centavo: principal 1', 1201, { principalCents: 1, fineCents: 800, interestCents: 400, discountCents: 0, excessCents: 0 }],
  ] as const)('%s', (_label, paid, expected) => {
    const split = splitPayment(paid, 40_000, due());
    expect(split).toEqual(expected);
    expect(split.principalCents + split.fineCents + split.interestCents - split.discountCents + split.excessCents).toBe(paid);
  });

  it('em dia (sem encargos), o pago a menor vai todo para o principal', () => {
    expect(splitPayment(15_000, 40_000, due({ fineCents: 0, interestCents: 0, lateDays: 0 })))
      .toEqual({ principalCents: 15_000, fineCents: 0, interestCents: 0, discountCents: 0, excessCents: 0 });
  });

  it('o desconto só vale no pagamento integral (pago a menor perde o desconto)', () => {
    const withDiscount = due({ fineCents: 0, interestCents: 0, discountCents: 1000, lateDays: 0 });
    expect(splitPayment(39_000, 40_000, withDiscount)).toEqual({ principalCents: 40_000, fineCents: 0, interestCents: 0, discountCents: 1000, excessCents: 0 });
    expect(splitPayment(38_000, 40_000, withDiscount)).toEqual({ principalCents: 38_000, fineCents: 0, interestCents: 0, discountCents: 0, excessCents: 0 });
  });
});

describe('F3-ARRED: imputação com razão e evento contábil (memória)', () => {
  const now = () => new Date('2027-03-12T15:00:00Z');
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const events = new InMemoryAccountingEventStore(now);
  const tenant = randomUUID();
  const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties, now, events, audit: async () => undefined }));
  const harness: F3ArredHarness = {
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
  };

  f3ArredImputationContract(() => harness);
});
