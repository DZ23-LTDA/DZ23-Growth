import { describe, expect, it, vi } from 'vitest';

import { conversationMemoryId } from '../api/src/ai/sofia/memory/forget-record-memory.js';
import { SofiaEnterpriseActionsService, sofiaChatContextAccess } from '../api/src/ai/sofia/enterprise/sofia-enterprise.actions.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { SofiaChannelRoute } from '../api/src/ai/sofia/index.js';
import type { SofiaContextItem } from '../api/src/ai/sofia/memory/sofia-memory.types.js';

/* SEG-13: no chat da equipe, a Sofia não traz como se fosse da pessoa de hoje o que guardou de quem tinha o número antes. */
const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const route = { provider: 'web_chat', actorId: 'ana', ...scope } as unknown as SofiaChannelRoute;
const owner = { profileId: 'd', profileName: 'd', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as unknown as EffectiveAccess;
const item = (documentKey: string | undefined, metadata: Record<string, string> = {}): SofiaContextItem => ({
  content: 'texto', score: 1, source: { type: 'ai-memory', ...scope, module: 'support', scope: 'company' }, metadata: { audience: 'customer', requires: 'inbox', ...metadata }, ...(documentKey ? { documentKey } : {}),
} as unknown as SofiaContextItem);

describe('SEG-13: memória de quem tinha o número antes', () => {
  const service = (from: (target: typeof scope, id: string) => Promise<boolean>) => new SofiaEnterpriseActionsService(undefined, undefined, async () => sofiaChatContextAccess('ana', owner), undefined, undefined, undefined, from);

  it('fica fora a mensagem do dono anterior, a que não dá para conferir e a falha da conferência; a de hoje entra', async () => {
    const asked = vi.fn(async (_scope: typeof scope, id: string) => id === 'antiga');
    const actions = service(asked);
    for (const part of ['in', 'out', 'learning'] as const) {
      await expect(actions.currentMemoryItem(route, item(conversationMemoryId('evolution', 'antiga', part)))).resolves.toBeUndefined();
      await expect(actions.currentMemoryItem(route, item(conversationMemoryId('evolution', 'nova', part)))).resolves.toMatchObject({ content: 'texto', metadata: { audience: 'customer', requires: 'inbox' } });
    }
    expect(asked).toHaveBeenCalledWith(scope, 'antiga');
    await expect(actions.currentMemoryItem(route, item('ponto-sem-chave'))).resolves.toBeUndefined();
    await expect(actions.currentMemoryItem(route, item(undefined))).resolves.toBeUndefined();
    await expect(service(async () => { throw new Error('banco fora do ar'); }).currentMemoryItem(route, item(conversationMemoryId('evolution', 'nova', 'in')))).resolves.toBeUndefined();
  });

  it('a conversa interna da própria pessoa com a Sofia não depende de número; a que usou conversa e não diz qual fica fora', async () => {
    const asked = vi.fn(async () => true);
    const own = item(conversationMemoryId('web_chat', 'interna', 'in'), { audience: 'staff', ownerActorId: 'ana', requires: 'products' });
    await expect(service(asked).currentMemoryItem(route, own)).resolves.toMatchObject({ content: 'texto' });
    await expect(service(asked).currentMemoryItem(route, { ...own, metadata: { ...own.metadata, requires: 'inbox' } })).resolves.toBeUndefined();
    expect(asked).not.toHaveBeenCalled();
  });
});
