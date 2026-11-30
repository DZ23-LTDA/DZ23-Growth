import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { DrizzleBillingProvisioningRepository } from '../api/src/billing/provisioning/provisioning.repository.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseClient } from '../api/src/database/connection/client.js';
import type { DatabaseService } from '../api/src/database/index.js';

/*
 * F0-C4b item 7: dentro da transação do provisionamento (transactionClient), as chaves de busca
 * do cadastro do checkout ficam na transação inteira se ninguém as limpar. Ao fim de cada uso,
 * withOnboardingKeys volta as três GUCs para '' — inclusive quando o handler falha.
 */
const dialect = new PgDialect();

function fakeTransactionClient(options: { failSelect?: boolean } = {}) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => {
      statements.push({ sql: 'select-onboarding', params: [] });
      if (options.failSelect) throw new Error('falha no select');
      return [];
    },
  };
  const client = {
    execute: async (query: SQL) => {
      const rendered = dialect.sqlToQuery(query);
      statements.push({ sql: rendered.sql.replace(/\s+/gu, ' ').trim(), params: rendered.params });
      return { rows: [] };
    },
    select: () => chain,
  } as unknown as DatabaseClient;
  return { client, statements };
}

const setKeys = "SELECT set_config('dz23.onboarding_checkout_session_id', $1, true), set_config('dz23.onboarding_setup_token_hash', $2, true), set_config('dz23.onboarding_owner_email', $3, true)";

describe('withOnboardingKeys limpa as chaves ao fim do uso (F0-C4b item 7)', () => {
  it('grava a chave, roda a busca e zera as três GUCs na mesma transação', async () => {
    const { client, statements } = fakeTransactionClient();
    const repository = new DrizzleBillingProvisioningRepository({} as DatabaseService, client);

    await expect(repository.getOnboardingByCheckoutSession('cs_test_1')).resolves.toBeUndefined();

    expect(statements).toEqual([
      { sql: setKeys, params: ['cs_test_1', '', ''] },
      { sql: 'select-onboarding', params: [] },
      { sql: setKeys, params: ['', '', ''] },
    ]);
  });

  it('zera as GUCs mesmo quando a busca falha', async () => {
    const { client, statements } = fakeTransactionClient({ failSelect: true });
    const repository = new DrizzleBillingProvisioningRepository({} as DatabaseService, client);

    await expect(repository.getOnboardingBySetupTokenHash('hash-1')).rejects.toThrow('falha no select');

    expect(statements.at(-1)).toEqual({ sql: setKeys, params: ['', '', ''] });
  });
});
