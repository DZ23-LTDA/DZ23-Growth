import { afterEach, describe, expect, it, vi } from 'vitest';

import { openFinanceStatementImport } from '../api/src/banking/connections/open-finance-sync.job.js';
import { DrizzleReconciliationRepository, ReconciliationService, RuleCategorySuggester } from '../api/src/banking/reconciliation/index.js';
import { defaultFinanceTitlesBackend } from '../api/src/plugins/finance-titles.js';

import type { DatabaseService, DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceLedgerAuditWriter } from '../api/src/finance/ledger/ledger.service.js';

/*
 * F3 onda 5 (integrador): os dois itens obrigatórios da D4 fora da lista de junção.
 * 1. O worker do Open Finance passa o gancho da conciliação ao StatementImportService: as linhas novas da
 *    sincronização vão para `ReconciliationService.autoReconcile`, na MESMA transação.
 * 2. A API de títulos (padrão Postgres) sugere categoria pela regra de conciliação (`RuleCategorySuggester`
 *    sobre `DrizzleReconciliationRepository`).
 */

const scope = { tenantId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222' };
const fakeDatabase = { withTenantScope: async () => undefined } as unknown as DatabaseService;
const audit: FinanceLedgerAuditWriter<DatabaseTransaction> = async () => undefined;

afterEach(() => vi.restoreAllMocks());

describe('F3-D4 ligada no worker do Open Finance', () => {
  it('o extrato do worker chama a conciliação automática com os ids novos, na transação da gravação', async () => {
    const auto = vi.spyOn(ReconciliationService.prototype, 'autoReconcile').mockResolvedValue({ reconciled: 1 });
    const { hooks } = openFinanceStatementImport(fakeDatabase, audit);
    const tx = { marker: 'tx-da-importacao' } as unknown as DatabaseTransaction;

    expect(hooks.onNewTransactions).toBeTypeOf('function');
    await hooks.onNewTransactions!(tx, scope, ['a', 'b']);

    expect(auto).toHaveBeenCalledTimes(1);
    expect(auto).toHaveBeenCalledWith(tx, scope, ['a', 'b']);
  });
});

describe('F3-D4 ligada na API de títulos (padrão Postgres)', () => {
  it('o backend padrão traz o RuleCategorySuggester sobre o repositório Drizzle da conciliação', async () => {
    const backend = defaultFinanceTitlesBackend(fakeDatabase);
    expect(backend.rules).toBeInstanceOf(RuleCategorySuggester);

    const listRules = vi.spyOn(DrizzleReconciliationRepository.prototype, 'listRules').mockResolvedValue([]);
    const tx = {} as DatabaseTransaction;
    await expect(backend.rules!.categoryFor(tx, scope, { direction: 'pagar', description: 'tarifa pacote' })).resolves.toBeNull();
    expect(listRules).toHaveBeenCalledWith(tx, scope);
  });
});
