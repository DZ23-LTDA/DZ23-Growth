import { afterEach, describe, expect, it } from 'vitest';

import { actorId, buildReconciliationFixture } from './helpers/reconciliation-api-fixture.js';

/*
 * F3-FIX10 item 7 (pendência da I3): a trilha da conciliação traz o NOME de quem conciliou/desfez (`byName`), não só o id.
 * Nome de exibição do perfil (nunca e-mail); ator do sistema ou sem nome → null (a tela diz "o DZ23, sozinho").
 */
type Fixture = Awaited<ReturnType<typeof buildReconciliationFixture>>;
const fixtures: Fixture[] = [];
afterEach(async () => {
  while (fixtures.length) await fixtures.pop()!.app.close();
});

describe('F3-FIX10: nome de quem conciliou na trilha', () => {
  it('lista com status=ignorada → trail[0].byName = nome de exibição; id desconhecido → null', async () => {
    const names = new Map<string, string | null>([[actorId('financeiro'), 'Fernanda do Financeiro']]);
    const built = await buildReconciliationFixture({ actorNames: async (ids) => new Map(ids.map((id) => [id, names.get(id) ?? null])) });
    fixtures.push(built);
    const { request, accountA, addLine } = built;
    const line = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-10', amountCents: -1590, description: 'TARIFA PACOTE' });
    expect((await request('financeiro', 'POST', '/api/finance/reconciliation/ignore', { transactionId: line, reason: 'não é nosso' })).status).toBe(201);
    const list = await request('financeiro', 'GET', '/api/finance/reconciliation?status=ignorada');
    expect(list.status).toBe(200);
    expect(list.body.data.items[0].trail[0]).toMatchObject({ kind: 'ignorada', by: actorId('financeiro'), byName: 'Fernanda do Financeiro' });
  });
});