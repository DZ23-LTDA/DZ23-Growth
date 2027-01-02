import { readFileSync, readdirSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { ledgerAgentReceivables } from '../api/src/agent-executions/agent-finance.js';
import { createBuiltinAgentToolRegistry } from '../api/src/agent-executions/builtin-agent-tools.js';
import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { InMemoryFinancePartyReader } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { TransportServiceService } from '../api/src/fiscal/transport/index.js';
import { ImportService, inMemoryImportBackend } from '../api/src/imports/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { partyReach } from '../api/src/parties/party-reach.js';
import { posConsumerPartyId } from '../api/src/pos/pos-consumer.js';
import { SaleV2Service } from '../api/src/pos/sales-v2/index.js';
import { CONTRATANTE, PROPRIETARIO_CPF, carregamentoPosteriorInput, manifestCtx, mdfeHarness, seedFleet } from './helpers/manifest-fixtures.js';
import { fakeOfflineSync } from './helpers/pos-offline-sync-fake.js';
import { CLIENTE } from './helpers/pos-sale-v2-fake.js';
import { PERSON_DOORS, PERSON_FIELD, PERSON_FILES } from './helpers/rotas-com-pessoa.js';
import { REMETENTE, actor as transportActor, osInput, transportBackend } from './helpers/transport-fixtures.js';

import type { AccessGrant, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AgentToolContext } from '../api/src/agent-executions/agent-tool.types.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { PartyRole } from '../api/src/parties/parties.types.js';

/*
 * Pessoa escolhida em documento novo: com "só os seus" em clientes ou fornecedores, a de um colega responde como a que não existe.
 * As rotas estão em seg-rotas-com-registro.integration; aqui ficam a regra, o caixa, a importação e a Sofia.
 */
const scope = { tenantId: 'tenant-pessoa', companyId: 'empresa-pessoa' };
const grant = (resource: AccessGrant['resource'], ownOnly: boolean, actions: AccessGrant['actions'] = ['view', 'create', 'edit']): AccessGrant => ({ resource, actions, ownOnly });
const access = (grants: AccessGrant[], isOwner = false): EffectiveAccess => ({ profileId: 'p', profileName: 'Perfil', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
const portfolio = access([grant('customers', true), grant('suppliers', true), ...(['finance_receivables', 'finance_payables', 'bank_accounts', 'data_imports', 'contracts'] as const).map((resource) => grant(resource, false))]);
const MISSING = '00000000-0000-4000-8000-0000000000ff';
const failure = (work: Promise<unknown>) => work.then(() => { throw new Error('esperava recusa'); }, (error: { code?: string; statusCode?: number; message?: string }) => ({ code: error.code, statusCode: error.statusCode, message: error.message }));

describe('alcance sobre a pessoa escolhida', () => {
  it('segue a concessão de ver clientes e fornecedores, em todas as combinações', () => {
    const states = { nada: [], todos: [false], seus: [true], 'seus e todos': [true, false] } as const;
    for (const [customers, c] of Object.entries(states)) for (const [suppliers, s] of Object.entries(states)) {
      const profile = access([...c.map((own) => grant('customers', own)), ...s.map((own) => grant('suppliers', own))]);
      for (const roles of [['customer'], ['supplier'], ['customer', 'supplier'], ['carrier']] as PartyRole[][]) for (const ownerId of ['eu', 'colega']) {
        const used = [roles.includes('customer') ? c : null, roles.some((role) => role !== 'customer') ? s : null].filter((item) => item !== null);
        const limited = used.some((item) => (item as readonly boolean[]).includes(true));
        const sees = used.some((item) => (item as readonly boolean[]).includes(false));
        const expected = ownerId === 'eu' || !limited || sees;
        expect(partyReach('eu', profile, scope)({ id: MISSING, roles, ownerId }), `clientes ${customers}, fornecedores ${suppliers}, papéis ${roles.join('+')}, dono ${ownerId}`).toBe(expected);
      }
    }
  });

  it('dono da empresa e "Consumidor final" sempre passam; pessoa sem dono registrado e perfil sem concessões legíveis não', () => {
    const other = { id: MISSING, roles: ['customer'] as PartyRole[], ownerId: 'colega' };
    expect(partyReach('eu', access([], true), scope)(other)).toBe(true);
    expect(partyReach('eu', portfolio, scope)({ ...other, id: posConsumerPartyId(scope).toUpperCase() })).toBe(true);
    expect(partyReach('eu', portfolio, scope)({ id: MISSING })).toBe(false);
    expect(partyReach('eu', { ...portfolio, grants: undefined } as never, scope)(other)).toBe(false);
  });

  it('todo arquivo de rota que recebe pessoa tem prova ou motivo', () => {
    const root = new URL('../api/src/', import.meta.url);
    const found = ['plugins', 'routes', 'workspace-records'].flatMap((folder) => (readdirSync(new URL(`${folder}/`, root), { recursive: true }) as string[]).map((file) => `${folder}/${file.replaceAll('\\', '/')}`))
      .filter((file) => file.endsWith('.ts') && readFileSync(new URL(file, root), 'utf8').split('\n').some((line) => PERSON_FIELD.test(line)));
    expect(found.sort()).toEqual(Object.keys(PERSON_FILES).sort());
    expect(new Set(PERSON_DOORS.map((door) => door.route)).size).toBe(PERSON_DOORS.length);
  });
});

describe('pessoa já gravada na prestação e no manifesto', () => {
  const closed = { reachesParty: () => false };
  let seq = 0;
  const key = () => `chave-pessoa-gravada-${++seq}-SINTETICO`;

  it('prestação: quem fez muda o resto e mantém as partes; parte nova fora do alcance responde como inexistente', async () => {
    const service = new TransportServiceService({ backend: transportBackend(), clock: { now: () => new Date('2026-12-10T15:00:00.000Z') } });
    const created = (await service.create(transportActor(), { ...osInput(), idempotencyKey: key() })).service;
    const ctx = { ...transportActor(), ...closed };
    const changed = await service.update(ctx, created.id, { serviceValueCents: 1_000, receivableCents: 1_000, parties: created.parties, expectedRowVersion: 1 }, key());
    expect(changed.rowVersion).toBe(2);
    const choose = (partyId: string, who = ctx) => failure(service.update(who, created.id, { parties: [{ partyId, role: 'tomador_outro' }], expectedRowVersion: 2 }, key()));
    expect(await choose(REMETENTE)).toEqual(await choose(MISSING));
    expect(await failure(service.create(ctx, { ...osInput(), idempotencyKey: key() }))).toEqual(await choose(MISSING));
    expect((await service.update({ ...ctx, reachesParty: () => true }, created.id, { parties: [{ partyId: REMETENTE, role: 'tomador_outro' }], expectedRowVersion: 2 }, key())).rowVersion).toBe(3);
  });

  it('manifesto: quem fez muda o resto e mantém os contratantes; contratante novo fora do alcance responde como inexistente', async () => {
    const harness = mdfeHarness();
    const fleet = await seedFleet(harness.manifests, []);
    const input = (contractorPartyIds: string[]) => carregamentoPosteriorInput({ tractor: fleet.tractor.id, driver: fleet.driver1.id }, { contractorPartyIds });
    const created = (await harness.service.create(manifestCtx(), { ...input([CONTRATANTE]), idempotencyKey: key() })).manifest;
    const ctx = { ...manifestCtx(), ...closed };
    expect((await harness.service.update(ctx, created.id, { factDate: '2026-12-11', expectedRowVersion: 1 }, key())).rowVersion).toBe(2);
    const choose = (id: string) => failure(harness.service.update(ctx, created.id, { contractorPartyIds: [CONTRATANTE, id], expectedRowVersion: 2 }, key()));
    expect(await choose(PROPRIETARIO_CPF)).toEqual(await choose(MISSING));
    expect(await failure(harness.service.create(ctx, { ...input([CONTRATANTE]), idempotencyKey: key() }))).toEqual(await choose(MISSING));
    expect((await harness.service.update({ ...ctx, reachesParty: () => true }, created.id, { contractorPartyIds: [PROPRIETARIO_CPF], expectedRowVersion: 2 }, key())).rowVersion).toBe(3);
  });
});

describe('caixa', () => {
  const reachesParty = partyReach('caixa-1', portfolio, scope);
  it('venda com internet: o cliente de um colega recebe a recusa do cliente inexistente', async () => {
    const env = fakeOfflineSync();
    const sell = (clientId: string, reaches = reachesParty) => {
      const { offline: _offline, ...online } = env.sale({ clientId });
      return new SaleV2Service(env.backend.sales).finalize({ ...env.ctx(), reachesParty: reaches }, { ...online, items: online.items.map(({ name: _name, ...item }) => item) });
    };
    const answer = await failure(sell(CLIENTE));
    expect(answer).toMatchObject({ code: 'POS_SALE_INVALID', statusCode: 422 });
    expect(answer).toEqual(await failure(sell(MISSING)));
    expect(env.sales.size).toBe(0);
    expect(env.sales.get((await sell(CLIENTE, partyReach('caixa-1', access([]), scope))).id)!.clientId).toBe(CLIENTE);
  });

  it('venda sem internet: já paga, entra sem cliente e com o mesmo aviso', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const submit = async (clientId: string) => env.service.submit({ ...env.ctx(), reachesParty }, env.deviceId, env.sale({ clientId }));
    for (const clientId of [CLIENTE, MISSING]) {
      const result = await submit(clientId);
      expect(result).toMatchObject({ state: 'aceita', conflicts: [{ kind: 'cliente_removido' }] });
      expect(env.sales.get(result.saleId!)!.clientId).toBeNull();
    }
    expect(JSON.stringify([...env.offline.values()])).not.toContain(CLIENTE);
  });
});

it('importação de títulos: o cliente de um colega, pelo nome ou pelo documento, responde como o que não está no cadastro', async () => {
  const now = () => new Date('2026-12-03T15:00:00Z');
  const parties = new InMemoryPartiesRepository();
  const setup = new InMemoryFinanceSetupRepository({ now });
  await setup.provisionDefaults(scope);
  const service = new ImportService(inMemoryImportBackend({ parties, catalog: new InMemoryCatalogRepository(), finance: { ledger: new InMemoryFinanceLedgerRepository({ setup, now }), setup, now } }), { now: () => now().getTime() });
  await parties.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Alheio', document: { kind: 'cnpj', value: '11222333000181' } }, 'colega');
  await parties.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Próprio' }, 'eu');
  const preview = async (name: string, document: string, profile = portfolio) => {
    const lines = ['Data de Competência;Data de Vencimento;Data de Pagamento;Valor;Categoria;Descrição;Cliente/Fornecedor;CNPJ/CPF Cliente/Fornecedor;Centro de custo;Observações', `01/11/2026;20/12/2026;;800,00;Vendas de produtos;Pedido;${name};${document};;`];
    const result = await service.preview({ scope, actorId: 'eu', access: profile, audit: async () => undefined }, { target: 'finance-titles', fileName: 'titulos.csv', content: Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8') });
    return JSON.stringify(result.sampleErrors);
  };
  const named = await preview('Cliente Alheio', '');
  expect(named).toContain('Cliente Alheio');
  expect(named).toBe((await preview('Cliente Ausente', '')).replaceAll('Cliente Ausente', 'Cliente Alheio'));
  const documented = await preview('', '11.222.333/0001-81');
  expect(documented).not.toBe('[]');
  expect(documented).toBe((await preview('', '11.444.777/0001-61')).replaceAll('11.444.777/0001-61', '11.222.333/0001-81').replaceAll('11444777000161', '11222333000181'));
  expect(await preview('Cliente Próprio', '')).toBe('[]');
  expect(await preview('Cliente Alheio', '', access([], true))).toBe('[]');
});

describe('Sofia', () => {
  const context = (profile?: EffectiveAccess) => ({ ...scope, agentId: 'agente', actorId: 'eu', requestId: 'r', executionId: 'x', idempotencyKey: 'chave-1', signal: new AbortController().signal, ...(profile ? { access: profile } : {}) }) as AgentToolContext;
  const OTHER = '00000000-0000-4000-8000-0000000000c1';

  it('título a receber: o cliente de um colega recebe a recusa do cliente inexistente e nada é lançado', async () => {
    const setup = new InMemoryFinanceSetupRepository();
    const parties = new InMemoryFinancePartyReader();
    parties.add(scope, { id: OTHER, kind: 'pj', documentKind: 'cnpj', ownerId: 'colega', roles: ['customer'] });
    const ledger = vi.fn();
    const finance = ledgerAgentReceivables({ ledger, setup, parties, transaction: (_scope, work) => work(undefined), provision: async (_tx, target) => setup.provisionDefaults(target) });
    const create = (customerId: string) => finance.create(context(portfolio), { customerId, customerName: 'Cliente', amount: 10, dueDate: '2026-12-20', description: 'Mensalidade' });
    const answer = await failure(create(OTHER));
    expect(answer).toMatchObject({ code: 'AGENT_TOOL_CUSTOMER_NOT_FOUND', statusCode: 404 });
    expect(answer).toEqual(await failure(create(MISSING)));
    expect(ledger).not.toHaveBeenCalled();
  });

  it('minuta de contrato: idem, e sem perfil de acesso também', async () => {
    const create = vi.fn();
    const records = { create, list: async () => ({ items: [], total: 0 }), get: async () => undefined };
    const app = { billing: { features: { requireFeature: async () => ({}) } } } as never;
    const registry = createBuiltinAgentToolRegistry(app, {} as DatabaseService, { parties: { get: async (_scope: unknown, id: string) => (id === OTHER ? { id, roles: ['customer'], ownerId: 'colega' } : null) }, records } as never);
    const draft = (customerId: string, profile?: EffectiveAccess) => registry.get('contracts.create_draft').execute(context(profile), { title: 'Minuta', customerId, content: 'Conteúdo sintético da minuta' });
    const answer = await failure(draft(OTHER, portfolio));
    expect(answer).toMatchObject({ code: 'AGENT_TOOL_CUSTOMER_NOT_FOUND', statusCode: 404 });
    expect(answer).toEqual(await failure(draft(MISSING, portfolio)));
    expect(await failure(draft(OTHER))).toEqual(answer);
    expect(create).not.toHaveBeenCalled();
  });
});
