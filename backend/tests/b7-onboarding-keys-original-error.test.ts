import { describe, expect, it } from 'vitest';

import { DrizzleBillingProvisioningRepository } from '../api/src/billing/provisioning/provisioning.repository.js';

import type { DatabaseClient } from '../api/src/database/connection/client.js';
import type { DatabaseService } from '../api/src/database/index.js';

/*
 * F0-B7 (auditoria Qwen da C4b): quando a busca falha dentro da transação do provisionamento, a
 * transação fica abortada e zerar as GUCs também falha ("current transaction is aborted"). O erro
 * que sobe tem de ser o ORIGINAL (a causa), não o da limpeza.
 */
function abortedTransactionClient() {
  let calls = 0;
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => { throw new Error('falha original no select'); },
  };
  return {
    execute: async () => {
      calls += 1;
      if (calls > 1) throw new Error('current transaction is aborted, commands ignored until end of transaction block');
      return { rows: [] };
    },
    select: () => chain,
  } as unknown as DatabaseClient;
}

describe('withOnboardingKeys preserva o erro original (F0-B7)', () => {
  it('a falha da limpeza das GUCs não esconde a falha da busca', async () => {
    const repository = new DrizzleBillingProvisioningRepository({} as DatabaseService, abortedTransactionClient());
    await expect(repository.getOnboardingByCheckoutSession('cs_b7')).rejects.toThrow('falha original no select');
  });

  it('sem falha na busca, uma falha ao limpar as GUCs continua subindo', async () => {
    let calls = 0;
    const chain = { from: () => chain, where: () => chain, limit: async () => [] };
    const client = {
      execute: async () => {
        calls += 1;
        if (calls > 1) throw new Error('falha ao limpar');
        return { rows: [] };
      },
      select: () => chain,
    } as unknown as DatabaseClient;
    const repository = new DrizzleBillingProvisioningRepository({} as DatabaseService, client);
    await expect(repository.getOnboardingByCheckoutSession('cs_b7')).rejects.toThrow('falha ao limpar');
  });
});
