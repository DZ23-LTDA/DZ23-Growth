import { describe, expect, it } from 'vitest';

import { PartiesService, inMemoryPartiesStore } from '../api/src/parties/index.js';

import type { Party, PartyWriteContext } from '../api/src/parties/index.js';

/*
 * F2-FIX2 item 6 (auditoria DeepSeek da onda 2): a troca de papéis (`POST /api/parties/:id/roles`)
 * calculava os papéis novos sobre a pessoa lida ANTES da transação. Se outra alteração mudou os
 * papéis no meio, a gravação apagava o que a outra fez. Agora o cálculo é sobre a linha travada.
 */
const SCOPE = { tenantId: 'tenant-fix2', companyId: 'company-fix2' };

function context(): PartyWriteContext {
  return { scope: SCOPE, actorId: 'user-fix2', audit: async () => undefined, canSee: () => true, canSeeDocument: () => true };
}

describe('F2-FIX2: troca de papéis calculada sobre a linha travada', () => {
  it('papel ganho por outra alteração no meio não se perde (cálculo sobre o estado travado, não o lido antes)', async () => {
    const service = new PartiesService(inMemoryPartiesStore());
    const { party: stale } = await service.create(context(), 'chave-fix2-papeis-1', { kind: 'pj', roles: ['customer'], name: 'Pessoa Concorrida' });
    // Outra requisição dá o papel de fornecedor (a primeira ainda tem o retrato antigo, só cliente).
    await service.changeRoles(context(), stale.id, stale, { add: ['supplier'] }, () => undefined);

    const seen: Party[] = [];
    const after = await service.changeRoles(context(), stale.id, stale, { add: ['carrier'] }, (locked) => { seen.push(locked); });
    expect(after.roles).toEqual(['customer', 'supplier', 'carrier']);
    // A permissão foi reconferida com o estado travado (já com fornecedor).
    expect(seen.map((party) => party.roles)).toEqual([['customer', 'supplier']]);
  });

  it('tirar o último papel do estado travado continua 422 PARTY_ROLE_REQUIRED, sem gravar', async () => {
    const service = new PartiesService(inMemoryPartiesStore());
    const { party: stale } = await service.create(context(), 'chave-fix2-papeis-2', { kind: 'pj', roles: ['customer', 'supplier'], name: 'Pessoa Dois Papéis' });
    await service.changeRoles(context(), stale.id, stale, { remove: ['supplier'] }, () => undefined);
    // Pelo retrato antigo sobraria "fornecedor"; pelo travado não sobra nada.
    await expect(service.changeRoles(context(), stale.id, stale, { remove: ['customer'] }, () => undefined))
      .rejects.toMatchObject({ code: 'PARTY_ROLE_REQUIRED', statusCode: 422 });
    expect((await service.get(SCOPE, stale.id))?.roles).toEqual(['customer']);
  });
});
