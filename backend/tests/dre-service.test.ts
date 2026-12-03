import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DEFAULT_DRE_LINES, defaultDreLayoutId } from '../api/src/finance/dre/default-layout.js';
import { DreService, copyName, inMemoryDreBackend } from '../api/src/finance/dre/dre.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { ALL, dreServiceContract, j2Scenario } from './helpers/dre-service-contract.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { DreHarness } from './helpers/dre-service-contract.js';

/*
 * F3-B7: DRE e modelos sobre o razão em memória (app de teste), com o MESMO contrato do Postgres
 * (helpers/dre-service-contract.ts), mais o que só a memória mostra fácil: a trilha recebe a
 * transação da mudança.
 */
describe('F3-B7: DRE em memória', () => {
  const now = () => new Date('2027-03-31T15:00:00Z');
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const events: Array<{ scope: FinanceScope; action: string; tx: unknown }> = [];
  const record = async (event: AuditEvent, tx: unknown) => {
    events.push({ scope: event.scope as FinanceScope, action: event.action, tx });
  };
  const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties, now, audit: record }));
  const backend = inMemoryDreBackend({ setup, ledger, now });
  const dre = new DreService(backend);
  const tenant = randomUUID();
  const harness: DreHarness = {
    service,
    ledger,
    setup,
    dre,
    run: (_scope, work) => work('tx-memoria'),
    freshScope: async () => {
      const scope = { tenantId: tenant, companyId: randomUUID() };
      await setup.provisionDefaults(scope);
      backend.memory.repository.provisionDefault(scope);
      return scope;
    },
    addParty: async (scope, kind) => {
      const id = randomUUID();
      parties.add(scope, { id, kind, documentKind: kind === 'pf' ? 'cpf' : 'cnpj' });
      return id;
    },
    auditActions: async (scope) => events.filter((event) => event.scope.companyId === scope.companyId && event.scope.tenantId === scope.tenantId).map((event) => event.action),
    context: (scope) => ({ scope, actorId: 'usuario-b7', audit: record }),
  };

  dreServiceContract(() => harness);

  it('a trilha do modelo recebe o escopo da empresa e a transação da mudança', async () => {
    const scope = await harness.freshScope();
    const [padrao] = await dre.listLayouts(scope);
    await dre.duplicateLayout(harness.context(scope), padrao!.id, { idempotencyKey: `copia-${randomUUID()}` });
    expect(events.at(-1)).toMatchObject({ action: 'finance.dre_layout.duplicate', scope });
  });

  it('sem modelo gravado (empresa que não passou pelos padrões do DRE) o relatório usa o padrão do código', async () => {
    const scope = { tenantId: tenant, companyId: randomUUID() };
    await setup.provisionDefaults(scope);
    expect(await dre.listLayouts(scope)).toEqual([]);
    const report = await dre.report(scope, ALL, { from: '2027-03', to: '2027-03', basis: 'competencia' });
    expect(report.layoutId).toBe(defaultDreLayoutId(scope));
    expect(report.lines.map((line) => line.key)).toEqual(DEFAULT_DRE_LINES.map((line) => line.key));
    const { fx } = await j2Scenario(harness);
    expect((await dre.report(fx.scope, ALL, { from: '2027-03', to: '2027-03', basis: 'competencia' })).lines.find((line) => line.key === 'lucro_liquido')!.totalCents).toBe(85_827);
  });

  it('nome da cópia: "Cópia de X", depois "(2)", "(3)"; corta para caber em 120 caracteres', () => {
    expect(copyName('DRE', ['DRE'])).toBe('Cópia de DRE');
    expect(copyName('DRE', ['DRE', 'cópia de dre', 'Cópia de DRE (2)'])).toBe('Cópia de DRE (3)');
    const long = 'x'.repeat(120);
    expect(copyName(long, [long])).toHaveLength(120);
    expect(copyName(long, [long, `Cópia de ${long}`.slice(0, 120)])).toMatch(/ \(2\)$/u);
  });
});
