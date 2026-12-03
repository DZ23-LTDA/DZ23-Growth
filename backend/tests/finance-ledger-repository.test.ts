import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InMemoryFinanceLedgerRepository, FinanceLedgerError, overdueCutoff, validateNewDocument } from '../api/src/finance/ledger/index.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { financeLedgerContract, ledgerFixture, titleDraft } from './helpers/finance-ledger-contract.js';

import type { FinanceLedgerHarness } from './helpers/finance-ledger-contract.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * F3-B2: o repositório do razão em memória (app de teste e testes de unidade) com o MESMO contrato do
 * repositório do Postgres (helpers/finance-ledger-contract.ts), mais as funções puras de conferência.
 */
describe('F3-B2: repositório de títulos e razão em memória', () => {
  const setup = new InMemoryFinanceSetupRepository({ now: () => new Date('2026-12-02T12:00:00Z') });
  const repository = new InMemoryFinanceLedgerRepository({ setup });
  const tenant = randomUUID();
  const scopes: { a: FinanceScope; b: FinanceScope } = { a: { tenantId: tenant, companyId: randomUUID() }, b: { tenantId: randomUUID(), companyId: randomUUID() } };
  const harness: FinanceLedgerHarness = {
    repository,
    setup,
    run: (_scope, work) => work(null),
    provision: (scope) => setup.provisionDefaults(scope),
    freshScope: async () => ({ tenantId: tenant, companyId: randomUUID() }),
  };

  financeLedgerContract(() => harness, () => scopes);

  it('devolve cópias: mexer no resultado não muda o que está guardado', async () => {
    const fx = await ledgerFixture(harness, scopes.a);
    const draft = titleDraft(fx);
    await repository.insertDocument(null, fx.scope, draft.doc, draft.allocations, draft.installments);
    const first = await repository.findDocument(null, fx.scope, draft.doc.id);
    first!.document.description = 'mexido';
    first!.installments[0]!.amountCents = 1;
    const again = await repository.findDocument(null, fx.scope, draft.doc.id);
    expect(again!.document.description).toBe('Consultoria de março');
    expect(again!.installments[0]!.amountCents).toBe(40_000);
  });
});

describe('F3-B2: conferências puras', () => {
  it('validateNewDocument: ids, datas, faixas e textos; erros com código estável', () => {
    const fx = { scope: { tenantId: 't', companyId: 'c' }, accountId: randomUUID(), otherAccountId: randomUUID(), income: randomUUID(), incomeOther: randomUUID(),
      expense: randomUUID(), centerA: randomUUID(), centerB: randomUUID() };
    const ok = titleDraft(fx);
    expect(() => validateNewDocument(ok.doc, ok.allocations, ok.installments)).not.toThrow();
    const cases: Array<[string, (draft: ReturnType<typeof titleDraft>) => void, string]> = [
      ['id inválido', (draft) => { draft.doc.id = 'x'; }, 'FINANCE_LEDGER_INVALID'],
      ['competência inválida', (draft) => { draft.doc.competenceDate = '2026-02-30'; }, 'FINANCE_LEDGER_INVALID'],
      ['multa acima de 10 %', (draft) => { draft.doc.fineBp = 1001; }, 'FINANCE_LEDGER_INVALID'],
      ['descrição vazia', (draft) => { draft.doc.description = '  '; }, 'FINANCE_LEDGER_INVALID'],
      ['origem desconhecida', (draft) => { (draft.doc as { origin: string }).origin = 'x'; }, 'FINANCE_LEDGER_INVALID'],
      ['valor fracionado', (draft) => { draft.installments[0]!.amountCents = 0.5; }, 'FINANCE_LEDGER_INVALID'],
      ['vencimento inválido', (draft) => { draft.installments[0]!.dueDate = '10/03/2026'; }, 'FINANCE_LEDGER_INVALID'],
      ['numeração com buraco', (draft) => { draft.installments[2]!.number = 4; }, 'FINANCE_INSTALLMENT_SUM_MISMATCH'],
      ['desconto maior que a parcela', (draft) => { draft.installments[0]!.discountCents = 40_001; }, 'FINANCE_LEDGER_INVALID'],
      ['rateio sem linha', (draft) => { draft.allocations = []; }, 'FINANCE_ALLOCATION_SUM_MISMATCH'],
      ['linha de rateio repetida', (draft) => { draft.allocations = [{ ...draft.allocations[0]!, amountCents: 60_000 }, { ...draft.allocations[0]!, amountCents: 60_000 }]; },
        'FINANCE_LEDGER_INVALID'],
    ];
    for (const [label, mutate, code] of cases) {
      const draft = titleDraft(fx);
      mutate(draft);
      let error: unknown;
      try {
        validateNewDocument(draft.doc, draft.allocations, draft.installments);
      } catch (caught) {
        error = caught;
      }
      expect(error, label).toBeInstanceOf(FinanceLedgerError);
      expect((error as FinanceLedgerError).code, label).toBe(code);
      expect((error as FinanceLedgerError).statusCode, label).toBeGreaterThanOrEqual(400);
    }
  });

  it('overdueCutoff: vencida só depois do próximo dia útil (fim de semana e feriado bancário não atrasam)', () => {
    // 2026-03-07 é sábado: vence no sábado, paga na segunda 09 sem atraso; na terça 10 já está vencida.
    expect(overdueCutoff('2026-03-09')).toBe('2026-03-06');
    expect(overdueCutoff('2026-03-10')).toBe('2026-03-09');
    // 2026-04-03 (sexta-feira santa) é feriado bancário: vencida a partir de 07/04 só a de 06/04 para trás.
    expect(overdueCutoff('2026-04-06')).toBe('2026-04-02');
    expect(overdueCutoff('2026-04-07')).toBe('2026-04-06');
  });
});
