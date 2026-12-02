import { describe, expect, it } from 'vitest';

import { InMemoryPartiesRepository, PartiesService, inMemoryPartiesStore } from '../api/src/parties/index.js';

import type { PartiesStore, PartyWriteContext } from '../api/src/parties/index.js';

/*
 * F2-FIX15 item 25: a conferência "pessoa em uso" da exclusão roda DENTRO da transação da exclusão,
 * depois de travar a pessoa. Antes, ela rodava antes de abrir a transação: uma venda gravada nesse
 * meio passava e a pessoa era excluída com venda. Aqui a venda "chega" no instante em que a transação
 * abre (como a venda concorrente que termina enquanto a exclusão espera a trava).
 */
const SCOPE = { tenantId: 'tenant-fix15', companyId: 'company-fix15' };

function context(): PartyWriteContext {
  return { scope: SCOPE, actorId: 'user-fix15', audit: async () => undefined, canSee: () => true, canSeeDocument: () => true };
}

describe('F2-FIX15: pessoa em uso conferida dentro da transação da exclusão', () => {
  it('venda gravada entre a leitura da tela e a transação da exclusão: 409 PARTY_IN_USE e a pessoa fica', async () => {
    const repository = new InMemoryPartiesRepository();
    const base = inMemoryPartiesStore(repository);
    let saleArrives: string | null = null;
    const store: PartiesStore<unknown> = {
      ...base,
      transaction: (scope, work) => {
        if (saleArrives) repository.setReferenced(scope, saleArrives);
        return base.transaction(scope, work);
      },
    };
    const service = new PartiesService(store);
    const { party } = await service.create(context(), 'chave-fix15-1', { kind: 'pj', roles: ['customer'], name: 'Cliente Corrida' });
    saleArrives = party.id;

    await expect(service.remove(context(), party, () => undefined)).rejects.toMatchObject({ code: 'PARTY_IN_USE', statusCode: 409 });
    expect(await service.get(SCOPE, party.id)).not.toBeNull();
  });

  it('a conferência recebe a transação da exclusão (não abre outra conexão fora dela)', async () => {
    const repository = new InMemoryPartiesRepository();
    const base = inMemoryPartiesStore(repository);
    const seen: unknown[] = [];
    const original = repository.isReferenced.bind(repository);
    repository.isReferenced = async (scope, id, tx) => { seen.push(tx); return original(scope, id, tx); };
    const service = new PartiesService(base);
    const { party } = await service.create(context(), 'chave-fix15-2', { kind: 'pj', roles: ['customer'], name: 'Cliente Sem Venda' });

    await service.remove(context(), party, () => undefined);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeDefined();
    expect(await service.get(SCOPE, party.id)).toBeNull();
  });

  it('pessoa já com venda: 409 PARTY_IN_USE com a orientação de inativar (mensagem de sempre)', async () => {
    const repository = new InMemoryPartiesRepository();
    const service = new PartiesService(inMemoryPartiesStore(repository));
    const { party } = await service.create(context(), 'chave-fix15-3', { kind: 'pj', roles: ['customer'], name: 'Cliente Com Venda' });
    repository.setReferenced(SCOPE, party.id);
    await expect(service.remove(context(), party, () => undefined))
      .rejects.toMatchObject({ code: 'PARTY_IN_USE', statusCode: 409, message: 'Esta pessoa tem vendas. Inative em vez de excluir.' });
  });
});
