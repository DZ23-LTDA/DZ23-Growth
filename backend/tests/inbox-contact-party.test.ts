import { describe, expect, it, vi } from 'vitest';

import { searchCommercialContext } from '../api/src/commercial-context/commercial-context.js';
import { InMemoryCrmRepository } from '../api/src/crm/in-memory-crm.repository.js';
import { InMemoryPartiesRepository } from '../api/src/parties/in-memory-parties.repository.js';
import { searchWorkspaceContext } from '../api/src/plugins/public-inbox.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { CommercialContextReaders } from '../api/src/commercial-context/commercial-context.js';

/**
 * F2-I2: o contexto comercial da caixa de entrada (domínio `sales` da análise da conversa) lê
 * clientes de `parties` e oportunidades do funil, nunca `workspace_records` (contacts/deals), e
 * respeita o perfil de quem pede: "só os seus", sem acesso e CPF de quem não pode ver inteiro.
 */
const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
const otherCompany = { tenantId: 'tenant-a', companyId: 'company-b' };
const ME = 'user-me';
const COLLEAGUE = 'user-colleague';

function access(grants: EffectiveAccess['grants'], isOwner = false): EffectiveAccess {
  return { profileId: 'p', profileName: 'Perfil', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as unknown as EffectiveAccess;
}

const everything = access([
  { resource: 'customers', actions: ['view'], ownOnly: false },
  { resource: 'sales', actions: ['view'], ownOnly: false },
]);
const ownOnly = access([
  { resource: 'customers', actions: ['view'], ownOnly: true },
  { resource: 'sales', actions: ['view'], ownOnly: true },
]);
const customersOnly = access([{ resource: 'customers', actions: ['view', 'edit'], ownOnly: false }]);

async function fixture(): Promise<CommercialContextReaders> {
  const parties = new InMemoryPartiesRepository();
  await parties.create(undefined, scope, { kind: 'pf', roles: ['customer'], name: 'Joana Silva', document: { kind: 'cpf', value: '52998224725' } }, ME);
  await parties.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Joana Comércio Ltda' }, COLLEAGUE);
  await parties.create(undefined, scope, { kind: 'pj', roles: ['supplier'], name: 'Joana Fornecedora' }, ME);
  await parties.create(undefined, otherCompany, { kind: 'pf', roles: ['customer'], name: 'Joana Outra Empresa' }, ME);

  const crm = new InMemoryCrmRepository();
  await crm.transaction(async (tx) => {
    for (const target of [scope, otherCompany]) {
      const pipelineId = target === scope ? '00000000-0000-4000-8000-000000000001' : '00000000-0000-4000-8000-000000000002';
      const stageId = target === scope ? '00000000-0000-4000-8000-000000000011' : '00000000-0000-4000-8000-000000000012';
      await crm.insertPipeline(tx, target, { id: pipelineId, name: 'Funil', isDefault: true, position: 0, stages: [
        { id: stageId, pipelineId, name: 'Novo', position: 0, probabilityBp: 1000, kind: 'aberta' },
      ] }, ME);
      await crm.insertOpportunity(tx, target, { id: target === scope ? '00000000-0000-4000-8000-0000000000a1' : '00000000-0000-4000-8000-0000000000b1', pipelineId, stageId, title: 'Joana - proposta', valueCents: 10_000, ownerId: ME, status: 'aberta', position: 0 }, ME);
      if (target === scope) {
        await crm.insertOpportunity(tx, target, { id: '00000000-0000-4000-8000-0000000000a2', pipelineId, stageId, title: 'Joana - colega', valueCents: 5_000, ownerId: COLLEAGUE, status: 'aberta', position: 1 }, COLLEAGUE);
      }
    }
  });
  return { parties, opportunities: crm };
}

describe('F2-I2 contexto comercial da caixa de entrada no domínio novo', () => {
  it('acha clientes em parties e oportunidades do funil da própria empresa', async () => {
    const items = await searchCommercialContext(await fixture(), { scope, actorId: ME, access: everything, kinds: ['customers', 'opportunities'], query: 'joana', limit: 5 });
    const labels = items.map((item) => `${item.kind}:${item.label}`).sort();
    expect(labels).toEqual([
      'customers:Joana Comércio Ltda',
      'customers:Joana Silva',
      'opportunities:Joana - colega',
      'opportunities:Joana - proposta',
    ]);
  });

  it('"só os seus" vê só os próprios clientes e oportunidades', async () => {
    const items = await searchCommercialContext(await fixture(), { scope, actorId: ME, access: ownOnly, kinds: ['customers', 'opportunities'], query: 'joana', limit: 5 });
    expect(items.map((item) => item.label).sort()).toEqual(['Joana - proposta', 'Joana Silva']);
  });

  it('sem acesso a vendas não lê o funil; fornecedor nunca entra como cliente', async () => {
    const readers = await fixture();
    const listOpportunities = vi.spyOn(readers.opportunities!, 'listOpportunities');
    const items = await searchCommercialContext(readers, { scope, actorId: ME, access: customersOnly, kinds: ['customers', 'opportunities'], query: 'joana', limit: 5 });
    expect(items.every((item) => item.kind === 'customers')).toBe(true);
    expect(items.map((item) => item.label)).not.toContain('Joana Fornecedora');
    expect(listOpportunities).not.toHaveBeenCalled();
  });

  it('CPF só acha a pessoa para quem edita o cadastro (LGPD, mesma regra das telas)', async () => {
    const readers = await fixture();
    const viewer = access([{ resource: 'customers', actions: ['view'], ownOnly: false }]);
    expect(await searchCommercialContext(readers, { scope, actorId: ME, access: viewer, kinds: ['customers'], query: '52998224725', limit: 5 })).toEqual([]);
    const editor = await searchCommercialContext(readers, { scope, actorId: ME, access: customersOnly, kinds: ['customers'], query: '52998224725', limit: 5 });
    expect(editor.map((item) => item.label)).toEqual(['Joana Silva']);
  });

  it('searchWorkspaceContext (domínio sales) não consulta workspace_records e usa o perfil da requisição', async () => {
    const readers = await fixture();
    const list = vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 5 }));
    const app = { workspaceRecords: { list } } as unknown as FastifyInstance;
    const request = {
      authenticated: true,
      actor: { id: ME },
      server: { access: { forRequest: async () => ownOnly } },
    } as unknown as FastifyRequest;

    const result = await searchWorkspaceContext(app, request, scope, 'joana', ['sales'], readers);

    expect(list).not.toHaveBeenCalled();
    expect(result.map((item) => item.label).sort()).toEqual(['Joana - proposta', 'Joana Silva']);
    expect(result.every((item) => item.domain === 'sales' && item.recordId.length > 0)).toBe(true);
  });
});
