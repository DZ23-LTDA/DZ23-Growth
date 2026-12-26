import { describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { InMemoryCatalogRepository } from '../api/src/catalog/in-memory-catalog.repository.js';
import { InMemoryPartiesRepository } from '../api/src/parties/in-memory-parties.repository.js';
import type { CommercialContextReaders } from '../api/src/commercial-context/commercial-context.js';
import { SofiaEnterpriseActionsService, SofiaEnterpriseService as SofiaEnterpriseServiceReal } from '../api/src/ai/sofia/index.js';
import {
  allowedSofiaMemoryModules,
  SOFIA_CONTEXT_ACCESS,
  sofiaChatContextAccess,
} from '../api/src/ai/sofia/enterprise/sofia-enterprise.actions.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { SofiaChannelRoute, SofiaMemorySearchInput, SofiaOrchestratorService } from '../api/src/ai/sofia/index.js';
import type { SofiaMemoryEngine } from '../api/src/ai/sofia/index.js';
import type { NormalizedWhatsAppInboundEvent } from '../api/src/whatsapp/index.js';
import type { WorkspaceRecordData, WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';

/*
 * F1-FIX14: a resposta da Sofia não traz dado de recurso que o perfil não vê.
 *   - No chat autenticado (/api/sofia/chat), o contexto que a Sofia monta (registros e memória)
 *     sai do acesso de atendimento da Sofia CRUZADO com o perfil de quem pergunta: nada que o
 *     perfil não veja entra no prompt nem volta em `context` na resposta.
 *   - A memória (Qdrant) segue o mesmo acesso em todo canal: módulo cujo recurso o acesso não vê
 *     (financeiro, contratos, documentos) não é consultado.
 */
class SofiaEnterpriseService extends SofiaEnterpriseServiceReal {
  constructor(...args: ConstructorParameters<typeof SofiaEnterpriseServiceReal>) {
    const [config, orchestrator, memory, llm, multimodal, actions, options] = args;
    super(config, orchestrator, memory, llm, multimodal, actions, { allowWithoutBillingInTest: true, ...options });
  }
}

function presetAccess(key: PresetProfileKey): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const route: SofiaChannelRoute = {
  id: 'web_chat:company-1', provider: 'web_chat', channelKey: 'company-1', displayName: 'DZ23 Web Chat',
  tenantId: 'tenant_1', companyId: 'company-1', project: 'dz23-web', qdrantCollection: 'dz23_tenant_1_company-1',
  autoReplyEnabled: true, status: 'active', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  actorId: 'financeiro-1',
};

function viewable(access: EffectiveAccess): string[] {
  return access.grants.filter((grant) => grant.actions.includes('view')).map((grant) => grant.resource).sort();
}

describe('F1-FIX14: contexto da Sofia cruzado com o perfil de quem pergunta', () => {
  it('o acesso do chat é o de atendimento da Sofia cruzado com o perfil (nunca mais que nenhum dos dois)', () => {
    expect(viewable(sofiaChatContextAccess('dono-1', presetAccess('dono')))).toEqual(viewable(SOFIA_CONTEXT_ACCESS));
    // Financeiro: dos recursos de atendimento, só clientes. Vendas "só as suas" ficam fora (falha fechada).
    // F5-A1: o financeiro passou a ver o estoque (que é recurso de atendimento da Sofia).
    expect(viewable(sofiaChatContextAccess('financeiro-1', presetAccess('financeiro')))).toEqual(['customers', 'inventory']);
    // F5-A1: a agenda do vendedor passou a ser "só os seus" e fica fora pela mesma regra (falha fechada); o estoque (ver)
    // entrou.
    expect(viewable(sofiaChatContextAccess('vendedor-1', presetAccess('vendedor')))).toEqual(['customers', 'inbox', 'inventory', 'products', 'tasks']);
    // Nunca vira dono, nem ganha recurso fora do acesso de atendimento (financeiro, contratos).
    const owner = sofiaChatContextAccess('dono-1', presetAccess('dono'));
    expect(owner.isOwner).toBe(false);
    expect(viewable(owner)).not.toContain('finance_receivables');
    // Perfil malformado: nada.
    expect(viewable(sofiaChatContextAccess('x', {} as EffectiveAccess))).toEqual([]);
  });

  it('memória: só os módulos cujo recurso o acesso vê', () => {
    expect([...allowedSofiaMemoryModules(SOFIA_CONTEXT_ACCESS)].sort()).toEqual(['appointments', 'customers', 'products', 'support']);
    expect([...allowedSofiaMemoryModules(sofiaChatContextAccess('financeiro-1', presetAccess('financeiro')))]).toEqual(['customers']);
    expect([...allowedSofiaMemoryModules(presetAccess('dono'))].sort()).toEqual(['appointments', 'contracts', 'customers', 'documents', 'financial', 'products', 'support']);
  });

  it('a Sofia não consulta memória nem registros fora do acesso, e a resposta não os devolve', async () => {
    // F2-I2: cliente e produto vêm do domínio novo (pessoas e catálogo); o recurso antigo não é lido.
    const records: Record<string, WorkspaceRecordData[]> = {
      contacts: [{ id: 'c1', resource: 'contacts', name: 'Cliente antigo' } as unknown as WorkspaceRecordData],
      products: [{ id: 'p1', resource: 'products', name: 'Produto antigo' } as unknown as WorkspaceRecordData],
      finance: [{ id: 'f1', resource: 'finance', description: 'Cobrança secreta', direction: 'receber' } as unknown as WorkspaceRecordData],
    };
    const workspace = {
      list: vi.fn(async (input: { resource: string; page: number; pageSize: number }) => ({ items: records[input.resource] ?? [], total: 0, page: 1, pageSize: 3 })),
    } as unknown as WorkspaceRecordsRepository;
    const searched: string[] = [];
    const memory = {
      async search(input: SofiaMemorySearchInput) {
        searched.push(input.module);
        return [{ memoryDocumentId: `m-${input.module}`, content: `Memória do módulo ${input.module}`, score: 0.95, source: { type: 'ai-memory', tenantId: route.tenantId, companyId: route.companyId, module: input.module, scope: 'company' }, metadata: { audience: 'staff', ownerActorId: 'financeiro-1', requires: 'customers' } }];
      },
      async remember() { return { memoryDocumentId: 'm', source: { type: 'ai-memory', tenantId: route.tenantId, module: 'conversations', scope: 'conversation' }, metadata: {} }; },
    } as unknown as SofiaMemoryEngine;
    const prompts: string[] = [];
    const orchestrator = {
      async resolveRoute() { return route; },
      async hasConversationLog() { return false; },
      async logConversation(input: Record<string, unknown>) { return { ...input, id: 'log', createdAt: '', updatedAt: '' }; },
      async enqueueHuman(input: Record<string, unknown>) { return { ...input, id: 'q', createdAt: '', updatedAt: '' }; },
    } as unknown as SofiaOrchestratorService;
    const access = sofiaChatContextAccess('financeiro-1', presetAccess('financeiro'));
    const service = new SofiaEnterpriseService(
      ConfigService.fromEnv(validEnv()), orchestrator, memory,
      { async generate(input) { prompts.push(JSON.stringify(input.messages)); return { provider: 'deepseek', text: 'Resposta.' }; } },
      undefined,
      new SofiaEnterpriseActionsService(workspace, undefined, async () => access, undefined, await commercialReaders()),
    );
    const event: NormalizedWhatsAppInboundEvent = {
      provider: 'web_chat' as never, channel: 'web' as never, channelKey: 'company-1', contactWaId: 'financeiro-1',
      messages: [{ messageId: 'msg-1', from: 'financeiro-1', type: 'text', text: 'Quais cobranças e clientes alfa temos?' }],
      statuses: [], rawEventHash: 'a'.repeat(64), resolvedRoute: route,
    } as NormalizedWhatsAppInboundEvent;
    const decision = await service.process({ event, message: event.messages[0]! });
    expect(searched).toEqual(['customers']);
    const visible = JSON.stringify(decision) + prompts.join('\n');
    expect(visible).not.toMatch(/Memória do módulo (financial|contracts|documents|support|products|appointments)|Cobrança secreta/u);
    expect(visible).toContain('Memória do módulo customers');
    expect(visible).toContain('Cliente Alfa');
    expect(visible).not.toContain('Produto Alfa');
    expect(visible).not.toContain('antigo');
  });
});

describe('F3-C4: o financeiro do contexto da Sofia vem do razão, nunca do JSON antigo', () => {
  it('intenção financeira: títulos do razão com a visibilidade da API de títulos; workspace_records do financeiro antigo não é lido', async () => {
    const scope = { tenantId: route.tenantId, companyId: route.companyId ?? '' };
    const setup = new InMemoryFinanceSetupRepository();
    await setup.provisionDefaults(scope);
    const ledger = new InMemoryFinanceLedgerRepository({ setup });
    const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties: new InMemoryFinancePartyReader(), audit: async () => undefined }));
    const actor = { actorId: 'dono', access: 'system' as const, via: 'api' as const };
    const create = (direction: 'receber' | 'pagar', description: string, category: string, ownerId: string) => service.createDocument(undefined, actor, scope, {
      direction, description, competenceDate: '2027-03-01', origin: 'manual', ownerId,
      allocations: [{ categoryId: defaultCategoryId(scope, category), amountCents: 12_345 }],
      installments: [{ dueDate: '2027-03-10', amountCents: 12_345 }], idempotencyKey: `sofia-${description}`,
    });
    await create('receber', 'Mensalidade de março', 'servicos', SOFIA_SELLER);
    await create('receber', 'Mensalidade do colega', 'servicos', 'colega');
    await create('pagar', 'Aluguel de março', 'aluguel', 'dono');
    const asked: string[] = [];
    const workspace = {
      list: vi.fn(async (input: { resource: string }) => { asked.push(input.resource); return { items: [{ id: 'f1', description: 'Cobrança secreta do JSON antigo', direction: 'receber' }], total: 1, page: 1, pageSize: 3 }; }),
    } as unknown as WorkspaceRecordsRepository;
    // Acesso hipotético com contas a receber "só as suas" (o de atendimento da Sofia não vê financeiro nenhum).
    const access: EffectiveAccess = { profileId: 'p', profileName: 'Teste', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
      grants: [{ resource: 'finance_receivables', actions: ['view'], ownOnly: true }] };
    const actions = new SofiaEnterpriseActionsService(workspace, undefined, async () => access, undefined, undefined, { ledger, transaction: (_scope, work) => work(undefined) });
    const items = await actions.collectContext({ route: { ...route }, intent: 'finance', query: 'mensalidade' });
    expect(asked).not.toContain('finance');
    const text = JSON.stringify(items);
    expect(text).not.toContain('Cobrança secreta');
    // "Só os seus" vale com o ator de contexto da Sofia: nenhum título é dele.
    expect(items.filter((item) => item.metadata?.origin === 'finance-ledger')).toEqual([]);

    const owner = new SofiaEnterpriseActionsService(workspace, undefined, async () => presetAccess('dono'), undefined, undefined, { ledger, transaction: (_scope, work) => work(undefined) });
    const ownerItems = (await owner.collectContext({ route: { ...route }, intent: 'billing', query: 'mensalidade' })).filter((item) => item.metadata?.origin === 'finance-ledger');
    expect(ownerItems.map((item) => item.content).join('\n')).toContain('Mensalidade de março');
    expect(ownerItems.map((item) => item.content).join('\n')).not.toContain('Aluguel');
    expect(ownerItems[0]).toMatchObject({ source: { module: 'financial' }, metadata: { origin: 'finance-ledger', resource: 'fin_installments' } });
    // Canal sem o razão ligado: nada do financeiro (falha fechada).
    const without = new SofiaEnterpriseActionsService(workspace, undefined, async () => presetAccess('dono'));
    expect((await without.collectContext({ route: { ...route }, intent: 'finance', query: 'mensalidade' })).filter((item) => item.metadata?.origin === 'finance-ledger')).toEqual([]);
  });
});

const SOFIA_SELLER = 'vendedor-sofia';

/** F2-I2: pessoas e catálogo em memória (a pergunta inteira vira busca; aqui a busca é ignorada). */
async function commercialReaders(): Promise<CommercialContextReaders> {
  const scope = { tenantId: route.tenantId, companyId: route.companyId ?? '' };
  const parties = new InMemoryPartiesRepository();
  await parties.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Alfa' }, 'dono');
  const catalog = new InMemoryCatalogRepository();
  await catalog.transaction((tx) => catalog.create(tx, scope, { type: 'produto', format: 'simples', name: 'Produto Alfa', sku: 'ALFA-1', unit: 'UN', salePriceCents: 1000 }, 'dono'));
  return {
    parties: { list: (target, query) => parties.list(target, { ...query, search: undefined }) },
    catalog: { list: (target, query) => catalog.list(target, { ...query, search: undefined }) },
  };
}

describe('F1-FIX14: /api/sofia/chat exige ver a Sofia', () => {
  it('vendedor, financeiro e contador (sem a Sofia) recebem 403; o dono passa', async () => {
    const context = await buildTestApp({}, {
      billing: cobrancaComPlano('business', 'tenant_1', 'company-1'),
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      ...accessTestMemberData(),
    });
    try {
      for (const member of ['vendedor-1', 'financeiro-1', 'contador-1', 'atendente-1'] as const) {
        const response = await sendAs(context.app, member, { method: 'POST', url: '/api/sofia/chat', payload: { type: 'text', text: 'Oi' } });
        expect(response.statusCode, `${member}: ${response.body}`).toBe(403);
        expect(errorCode(response.body)).toBe('ACCESS_ACTION_DENIED');
      }
      const owner = await sendAs(context.app, 'dono-1', { method: 'POST', url: '/api/sofia/chat', payload: { type: 'text', text: 'Oi' } });
      expect(owner.statusCode, owner.body).toBe(200);
    } finally {
      await context.close();
    }
  });
});
