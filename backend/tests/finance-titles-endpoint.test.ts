import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { financeTitlesRouteAccess } from '../api/src/access-control/route-inventory/f3-titulos.js';
import { InMemoryFinancePartyReader } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { inMemoryFinanceSetupBackend } from '../api/src/finance/setup/setup.service.js';
import { InMemoryFinanceAttachmentStore, inMemoryFinanceTitlesBackend, registerFinanceTitlesRoutes } from '../api/src/plugins/finance-titles.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  accessTestToken,
  errorCode,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { FinanceTitlesPluginDependencies, InstallmentChargeCanceller } from '../api/src/plugins/finance-titles.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F3-B5: API de títulos (lançar, listar, baixar, estornar, cancelar, reprogramar, renegociar,
 * transferir, anexar) no app de teste sem banco (razão e cadastros em memória; o Postgres real está em
 * finance-titles.integration.test.ts). Pipeline: sessão → empresa → RBAC → perfil (403 antes do corpo)
 * → zod (400) → serviço do razão POR REQUISIÇÃO (trilha presa à requisição, na mesma transação) →
 * resposta. Visibilidade (title-visibility.ts): "só os seus", escopo de centro (todo o rateio) e de conta.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const NOW = new Date('2026-12-10T15:00:00.000Z'); // quinta, 12h em Brasília
const TODAY = '2026-12-10';
const CAIXA = defaultBankAccountId(SCOPE);
const ALUGUEL = defaultCategoryId(SCOPE, 'aluguel');
const MARKETING = defaultCategoryId(SCOPE, 'marketing');
const VENDAS = defaultCategoryId(SCOPE, 'vendas_produtos');
const SERVICOS = defaultCategoryId(SCOPE, 'servicos');
const CLIENTE = '77777777-7777-4777-8777-777777777777';
const FORNECEDOR = '88888888-8888-4888-8888-888888888888';
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(200, 0x20), Buffer.from('\n%%EOF')]);
const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 0x90)]);

function preset(member: AccessTestMember, scopes: EffectiveAccess['scopes'] = { bankAccountIds: 'all', costCenterIds: 'all' }): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes,
  };
}

type Fixture = Awaited<ReturnType<typeof buildFixture>>;

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { empty?: boolean; access?: Partial<Record<string, EffectiveAccess>>; charges?: InstallmentChargeCanceller | null } = {}) {
  const setupBackend = inMemoryFinanceSetupBackend({ now: () => NOW });
  await setupBackend.memory.repository.provisionDefaults(SCOPE);
  const repo = setupBackend.memory.repository;
  const comercial = (await repo.saveCostCenter(undefined, SCOPE, { name: 'Comercial' }, 'teste')).id;
  const operacoes = (await repo.saveCostCenter(undefined, SCOPE, { name: 'Operações' }, 'teste')).id;
  const banco = (await repo.saveBankAccount(undefined, SCOPE, { name: 'Banco X', kind: 'corrente', openingDate: '2026-12-01' }, 'teste')).id;
  const parties = new InMemoryFinancePartyReader();
  parties.add(SCOPE, { id: CLIENTE, kind: 'pf', documentKind: 'cpf' });
  parties.add(SCOPE, { id: FORNECEDOR, kind: 'pj', documentKind: 'cnpj' });
  const backend = inMemoryFinanceTitlesBackend({ setup: repo, parties, now: () => NOW });
  const events: Array<{ event: AuditEvent; requestId: string }> = [];
  const audit: AuditSink = { record: async (request: FastifyRequest, event) => { events.push({ event, requestId: request.id }); } };
  const cancelled: Array<{ installmentId: string; reason: string; actorId: string }> = [];
  const charges: InstallmentChargeCanceller | null = options.charges === undefined
    ? { cancelForInstallment: async (context, _scope, input) => { cancelled.push({ ...input, actorId: context.actorId }); return null; } }
    : options.charges;
  const attachments = new InMemoryFinanceAttachmentStore();
  const financeTitles: FinanceTitlesPluginDependencies = { backend, audit, charges, attachments, now: () => NOW };
  const context = await buildTestApp({}, {
    ...accessTestMemberData(), financeSetup: { backend: setupBackend, audit, today: () => TODAY }, financeTitles,
  } as Parameters<typeof buildTestApp>[1]);
  // Até a junção do app.ts, o teste registra o plugin; depois, o app de teste já traz as mesmas dependências.
  if (!context.app.hasRoute({ method: 'GET', url: '/api/finance/titles' })) await registerFinanceTitlesRoutes(context.app, financeTitles);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    const custom = options.access?.[id];
    if (custom) return custom;
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) => sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, backend, events, send, cancelled, attachments, comercial, operacoes, banco };
}

let keySeq = 0;
const key = () => `chave-b5-${++keySeq}-${Date.now()}`;
const data = (response: { body: string }) => JSON.parse(response.body).data;

const receivable = (overrides: Record<string, unknown> = {}) => ({
  idempotencyKey: key(), direction: 'receber', partyId: CLIENTE, description: 'Venda de balcão', competenceDate: TODAY,
  allocations: [{ categoryId: VENDAS, amountCents: 120_000 }], installments: { count: 3, firstDueDate: '2026-12-15', every: 'mes' }, ...overrides,
});
const payable = (overrides: Record<string, unknown> = {}) => ({
  idempotencyKey: key(), direction: 'pagar', partyId: FORNECEDOR, description: 'Aluguel de dezembro', competenceDate: TODAY,
  allocations: [{ categoryId: ALUGUEL, amountCents: 35_000 }], installments: [{ dueDate: '2026-12-15', amountCents: 35_000 }], ...overrides,
});

async function create(f: Fixture, actor: AccessTestMember, body: Record<string, unknown>) {
  const response = await f.send(actor, 'POST', '/api/finance/documents', body);
  expect(response.statusCode, response.body).toBe(201);
  return data(response).document as { document: { id: string }; installments: Array<{ id: string; number: number; amountCents: number }> };
}

function multipart(fileName: string, content: Buffer, contentType = 'application/pdf') {
  const boundary = '----dz23b5';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: ${contentType}\r\n\r\n`),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

async function upload(f: Fixture, actor: AccessTestMember, documentId: string, fileName: string, content: Buffer) {
  const form = multipart(fileName, content);
  return f.app.inject({ method: 'POST', url: `/api/finance/documents/${documentId}/attachments`, payload: form.body,
    headers: { authorization: `Bearer ${await accessTestToken(actor)}`, 'content-type': form.contentType } });
}

// O primeiro app de teste do arquivo carrega todos os módulos (frio): prazo maior só aqui.
describe('F3-B5: inventário de acesso', { timeout: 90_000 }, () => {
  it('toda rota do plugin tem decisão no fragmento f3-titulos e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(financeTitlesRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && /^\/api\/finance\/(titles|documents|installments|settlements|renegotiations|transfers|suggestions|parties)/u.test(route.path)
        // F3-E7: /installments/:id/dunning* é do fragmento f3-regua.
        && !route.path.endsWith('/charges') && !route.path.includes('/dunning'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toHaveLength(19); // F3-FIX11: +GET /api/finance/transfers
  });

  it('perfil vazio: toda rota do fragmento nega com 403 ACCESS_* antes do corpo', async () => {
    const { send } = await buildFixture({ empty: true });
    const problems: string[] = [];
    for (const route of Object.keys(financeTitlesRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = path.replace(/:[a-zA-Z]+/gu, '44444444-4444-4444-8444-444444444444');
      const response = await send('admin-1', method, url, method === 'GET' || method === 'DELETE' ? undefined : { campoQueNaoExiste: true });
      const code = errorCode(response.body) ?? '';
      if (response.statusCode !== 403 || !code.startsWith('ACCESS_')) problems.push(`${route} → ${response.statusCode} ${code}`);
    }
    expect(problems).toEqual([]);
  });
});

describe('F3-B5: lançar e baixar', () => {
  it('lançar despesa paga com settleNow cria a baixa e o caixa; trilha presa à requisição', async () => {
    const f = await buildFixture();
    const body = payable({ settleNow: { paidOn: TODAY, bankAccountId: CAIXA, method: 'pix' } });
    const response = await f.send('financeiro-1', 'POST', '/api/finance/documents', body);
    expect(response.statusCode, response.body).toBe(201);
    const view = data(response).document;
    expect(view.document).toMatchObject({ direction: 'pagar', origin: 'manual', totalCents: 35_000 });
    expect(view.installments[0]).toMatchObject({ status: 'paga', paidCents: 35_000, openCents: 0 });
    expect(view.settlements).toHaveLength(1);
    expect(view.settlements[0]).toMatchObject({ kind: 'baixa', bankAccountId: CAIXA, principalCents: 35_000, method: 'pix', source: 'manual' });
    const entries = await f.backend.ledger.listEntries(undefined, SCOPE, { documentId: view.document.id });
    expect(entries.filter((entry) => entry.basis === 'caixa').map((entry) => entry.amountCents)).toEqual([-35_000]);
    const requestId = JSON.parse(response.body).requestId;
    const actions = f.events.filter((item) => item.requestId === requestId).map((item) => item.event.action);
    expect(actions).toEqual(['finance.document.create', 'finance.settlement.create']);

    const again = await f.send('financeiro-1', 'POST', '/api/finance/documents', body);
    expect(again.statusCode).toBe(200);
    expect(data(again).document.document.id).toBe(view.document.id);
  });

  it('a origem é sempre manual pela API (campo origin recusado) e o dono padrão é quem lança', async () => {
    const f = await buildFixture();
    expect((await f.send('financeiro-1', 'POST', '/api/finance/documents', receivable({ origin: 'venda' }))).statusCode).toBe(400);
    const view = await create(f, 'financeiro-1', receivable());
    expect(view.installments.map((row) => row.amountCents)).toEqual([40_000, 40_000, 40_000]);
    const detail = data(await f.send('financeiro-1', 'GET', `/api/finance/documents/${view.document.id}`)).document;
    expect(detail.document).toMatchObject({ origin: 'manual', ownerId: 'financeiro-1' });
    expect(detail.originLabel).toBe('Lançamento manual');
    expect(detail.historyPath).toBe(`/api/audit/records/fin_documents/${view.document.id}`);
  });

  it('baixa repetida com a mesma chave devolve a mesma baixa; corpo diferente → 422; amount-due = o que a baixa grava', async () => {
    const f = await buildFixture();
    const view = await create(f, 'financeiro-1', receivable({ installments: [{ dueDate: '2026-12-08', amountCents: 120_000 }] }));
    const installmentId = view.installments[0]!.id;
    const due = await f.send('financeiro-1', 'GET', `/api/finance/installments/${installmentId}/amount-due?payDate=${TODAY}`);
    expect(due.statusCode, due.body).toBe(200);
    const amount = data(due).amountDue;
    expect(amount.fineCents).toBeGreaterThan(0);
    const settle = { paidOn: TODAY, bankAccountId: CAIXA, method: 'pix', idempotencyKey: key() };
    const first = await f.send('financeiro-1', 'POST', `/api/finance/installments/${installmentId}/settle`, settle);
    expect(first.statusCode, first.body).toBe(201);
    const settlement = data(first).settlement;
    expect(settlement).toMatchObject({ principalCents: amount.principalCents, fineCents: amount.fineCents, interestCents: amount.interestCents,
      discountCents: amount.discountCents, totalCents: amount.totalCents });
    const repeat = await f.send('financeiro-1', 'POST', `/api/finance/installments/${installmentId}/settle`, settle);
    expect(repeat.statusCode).toBe(200);
    expect(data(repeat).settlement.id).toBe(settlement.id);
    const other = await f.send('financeiro-1', 'POST', `/api/finance/installments/${installmentId}/settle`, { ...settle, method: 'dinheiro' });
    expect(other.statusCode).toBe(422);
    expect(errorCode(other.body)).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('estorno: sem finance_receivables.approve → 403; com → 201 e a parcela volta para aberta', async () => {
    const f = await buildFixture({ access: { 'contador-1': { ...preset('financeiro-1'), grants: [
      { resource: 'finance_receivables', actions: ['view', 'create', 'edit'], ownOnly: false },
    ] } } });
    const view = await create(f, 'financeiro-1', receivable());
    const installmentId = view.installments[0]!.id;
    const settled = await f.send('financeiro-1', 'POST', `/api/finance/installments/${installmentId}/settle`, { paidOn: TODAY, bankAccountId: CAIXA, method: 'pix', idempotencyKey: key() });
    const settlementId = data(settled).settlement.id;
    const denied = await f.send('contador-1', 'POST', `/api/finance/settlements/${settlementId}/reverse`, { reason: 'Pix devolvido', idempotencyKey: key() });
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied.body)).toBe('ACCESS_ACTION_DENIED');
    const reversed = await f.send('financeiro-1', 'POST', `/api/finance/settlements/${settlementId}/reverse`, { reason: 'Pix devolvido', idempotencyKey: key() });
    expect(reversed.statusCode, reversed.body).toBe(201);
    expect(data(reversed).installment.status).toBe('aberta');
  });
});

describe('F3-FIX12: data do pagamento e da criação na lista', () => {
  it('GET /api/finance/titles: paidOn só na parcela quitada (última baixa ativa; mês trocado), null na parcial/estornada; createdAt do título', async () => {
    const f = await buildFixture();
    const view = await create(f, 'financeiro-1', receivable({ competenceDate: '2026-11-01',
      installments: [{ dueDate: '2026-11-25', amountCents: 40_000 }, { dueDate: '2026-12-05', amountCents: 40_000 }, { dueDate: '2026-12-06', amountCents: 40_000 }] }));
    const [nov, partial, reversed] = view.installments.map((row) => row.id) as [string, string, string];
    const settle = (installmentId: string, body: Record<string, unknown>) =>
      f.send('financeiro-1', 'POST', `/api/finance/installments/${installmentId}/settle`, { bankAccountId: f.banco, method: 'pix', idempotencyKey: key(), ...body });
    const paid = await settle(nov, { paidOn: '2026-12-02', principalCents: 40_000 });
    expect(paid.statusCode, paid.body).toBe(201);
    expect((await settle(partial, { paidOn: '2026-12-03', principalCents: 10_000 })).statusCode).toBe(201);
    const undone = await settle(reversed, { paidOn: '2026-12-04', principalCents: 40_000 });
    expect(undone.statusCode, undone.body).toBe(201);
    const back = await f.send('financeiro-1', 'POST', `/api/finance/settlements/${data(undone).settlement.id}/reverse`, { reason: 'Pix devolvido', idempotencyKey: key() });
    expect(back.statusCode, back.body).toBe(201);

    const list = await f.send('financeiro-1', 'GET', "/api/finance/titles?direction=receber");
    expect(list.statusCode, list.body).toBe(200);
    const items = data(list).items as Array<{ installmentId: string; status: string; dueDate: string; paidOn: string | null; createdAt: string }>;
    const byId = new Map(items.map((item) => [item.installmentId, item]));
    expect([nov, partial, reversed].map((id) => [byId.get(id)!.status, byId.get(id)!.paidOn])).toEqual([
      ['paga', '2026-12-02'],
      ['parcial', null],
      ['aberta', null],
    ]);
    expect(byId.get(nov)!.dueDate.slice(0, 7)).not.toBe(byId.get(nov)!.paidOn!.slice(0, 7));
    for (const item of items) expect(new Date(item.createdAt).toISOString()).toBe(item.createdAt);
  });
});

describe('F3-B5: visibilidade', () => {
  it('vendedor ("só os seus") não vê título de colega na lista, no detalhe (404), nos totais nem pela pessoa', async () => {
    const f = await buildFixture();
    const mine = await create(f, 'financeiro-1', receivable({ ownerId: 'vendedor-1', description: 'Venda do vendedor' }));
    const colleague = await create(f, 'financeiro-1', receivable({ ownerId: 'admin-1', description: 'Venda do colega' }));
    const list = await f.send('vendedor-1', 'GET', '/api/finance/titles');
    expect(list.statusCode, list.body).toBe(200);
    const body = data(list);
    expect(new Set(body.items.map((item: { documentId: string }) => item.documentId))).toEqual(new Set([mine.document.id]));
    expect(body.totals).toMatchObject({ amountCents: 120_000, openCents: 120_000 });
    expect(body.total).toBe(3);
    expect((await f.send('vendedor-1', 'GET', `/api/finance/documents/${colleague.document.id}`)).statusCode).toBe(404);
    expect((await f.send('vendedor-1', 'GET', `/api/finance/documents/${mine.document.id}`)).statusCode).toBe(200);
    const byParty = data(await f.send('vendedor-1', 'GET', `/api/finance/titles?partyId=${CLIENTE}`));
    expect(byParty.items.every((item: { ownerId: string }) => item.ownerId === 'vendedor-1')).toBe(true);
    const partyTitles = await f.send('vendedor-1', 'GET', `/api/finance/parties/${CLIENTE}/titles`);
    expect(partyTitles.statusCode, partyTitles.body).toBe(200);
    expect(data(partyTitles).items.map((item: { documentId: string })=> item.documentId)).not.toContain(colleague.document.id);
    // A pagar: o vendedor não tem → 403 antes de ler.
    expect((await f.send('vendedor-1', 'GET', '/api/finance/titles?direction=pagar')).statusCode).toBe(403);
    expect((await f.send('vendedor-1', 'GET', `/api/finance/installments/${colleague.installments[0]!.id}/amount-due?payDate=${TODAY}`)).statusCode).toBe(404);
  });

  it('perfil restrito ao centro "Comercial" não vê título rateado 60/40 com "Operações" (lista, detalhe, totais) nem age nele', async () => {
    const f = await buildFixture();
    const restricted = preset('financeiro-1', { bankAccountIds: 'all', costCenterIds: [f.comercial] });
    const scopedFixture = f;
    vi.mocked(scopedFixture.app.access.forRequest).mockImplementation(async (request) => {
      const id = request.actor?.id ?? '';
      return id === 'contador-1' ? restricted : preset(id as AccessTestMember);
    });
    const split = await create(f, 'financeiro-1', payable({ allocations: [
      { categoryId: ALUGUEL, costCenterId: f.comercial, amountCents: 21_000 }, { categoryId: MARKETING, costCenterId: f.operacoes, amountCents: 14_000 },
    ] }));
    const own = await create(f, 'financeiro-1', payable({ description: 'Só comercial', allocations: [{ categoryId: ALUGUEL, costCenterId: f.comercial, amountCents: 10_000 }],
      installments: [{ dueDate: '2026-12-20', amountCents: 10_000 }] }));
    const list = data(await f.send('contador-1', 'GET', '/api/finance/titles?direction=pagar'));
    expect(list.items.map((item: { documentId: string }) => item.documentId)).toEqual([own.document.id]);
    expect(list.totals.amountCents).toBe(10_000);
    expect((await f.send('contador-1', 'GET', `/api/finance/documents/${split.document.id}`)).statusCode).toBe(404);
    const settle = await f.send('contador-1', 'POST', `/api/finance/installments/${split.installments[0]!.id}/settle`,
      { paidOn: TODAY, bankAccountId: CAIXA, method: 'pix', idempotencyKey: key() });
    expect(settle.statusCode).toBe(404);
    const detail = data(await f.send('financeiro-1', 'GET', `/api/finance/documents/${split.document.id}`)).document;
    expect(detail.allocations.map((row: { costCenterName: string }) => row.costCenterName)).toEqual(['Comercial', 'Operações']);
  });

  it('escopo de conta: baixa em conta fora some do detalhe e estornar dá 403', async () => {
    const f = await buildFixture();
    const view = await create(f, 'financeiro-1', receivable({ installments: [{ dueDate: '2026-12-15', amountCents: 120_000 }] }));
    const settled = await f.send('financeiro-1', 'POST', `/api/finance/installments/${view.installments[0]!.id}/settle`,
      { paidOn: TODAY, bankAccountId: f.banco, method: 'ted', idempotencyKey: key() });
    expect(settled.statusCode, settled.body).toBe(201);
    vi.mocked(f.app.access.forRequest).mockImplementation(async (request) => {
      const id = request.actor?.id ?? '';
      return id === 'contador-1' ? preset('financeiro-1', { bankAccountIds: [CAIXA], costCenterIds: 'all' }) : preset(id as AccessTestMember);
    });
    const detail = data(await f.send('contador-1', 'GET', `/api/finance/documents/${view.document.id}`)).document;
    expect(detail.settlements).toEqual([]);
    const reverse = await f.send('contador-1', 'POST', `/api/finance/settlements/${data(settled).settlement.id}/reverse`, { reason: 'erro', idempotencyKey: key() });
    expect(reverse.statusCode).toBe(403);
    expect(errorCode(reverse.body)).toBe('FINANCE_SCOPE_DENIED');
  });
});

describe('F3-B5: parcelas, renegociação e cobrança viva', () => {
  it('reprogramar e cancelar parcela a receber cancelam a cobrança viva dela (fora da transação); a pagar não', async () => {
    const f = await buildFixture();
    const view = await create(f, 'financeiro-1', receivable());
    const [first, second] = view.installments;
    const moved = await f.send('financeiro-1', 'POST', `/api/finance/installments/${first!.id}/reschedule`, { dueDate: '2027-01-20', reason: 'Cliente pediu' });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(data(moved).installment.dueDate).toBe('2027-01-20');
    const cancelled = await f.send('financeiro-1', 'POST', '/api/finance/installments/cancel', { installmentIds: [second!.id], reason: 'Desistência' });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(data(cancelled).cancelled).toBe(1);
    expect(f.cancelled).toEqual([
      { installmentId: first!.id, reason: 'Parcela reprogramada para 20/01/2027: Cliente pediu', actorId: 'financeiro-1' },
      { installmentId: second!.id, reason: 'Parcela cancelada: Desistência', actorId: 'financeiro-1' },
    ]);
    const despesa = await create(f, 'financeiro-1', payable());
    await f.send('financeiro-1', 'POST', `/api/finance/installments/${despesa.installments[0]!.id}/reschedule`, { dueDate: '2027-01-20', reason: 'Combinado' });
    expect(f.cancelled).toHaveLength(2);
  });

  it('falha ao cancelar a cobrança não desfaz o cancelamento da parcela: a resposta avisa', async () => {
    const f = await buildFixture({ charges: { cancelForInstallment: async () => { throw Object.assign(new Error('O parceiro está fora do ar agora.'), { code: 'CHARGE_PROVIDER_ERROR', statusCode: 503 }); } } });
    const view = await create(f, 'financeiro-1', receivable());
    const response = await f.send('financeiro-1', 'POST', '/api/finance/installments/cancel', { installmentIds: [view.installments[2]!.id], reason: 'Desistência' });
    expect(response.statusCode, response.body).toBe(200);
    expect(data(response).cancelled).toBe(1);
    expect(data(response).charges).toEqual([{ installmentId: view.installments[2]!.id, status: 'falhou', code: 'CHARGE_PROVIDER_ERROR',
      message: expect.stringContaining('cobrança continua ativa') }]);
  });

  it('cancelar parcela baixada → 409; renegociar 2 parcelas cancela as cobranças delas e lança só o acréscimo', async () => {
    const f = await buildFixture();
    const view = await create(f, 'financeiro-1', receivable());
    const [first, second, third] = view.installments;
    await f.send('financeiro-1', 'POST', `/api/finance/installments/${first!.id}/settle`, { paidOn: TODAY, bankAccountId: CAIXA, method: 'pix', idempotencyKey: key() });
    const refused = await f.send('financeiro-1', 'POST', '/api/finance/installments/cancel', { installmentIds: [first!.id], reason: 'Desistência' });
    expect(refused.statusCode).toBe(409);
    expect(errorCode(refused.body)).toBe('INSTALLMENT_HAS_SETTLEMENTS');
    const body = { installmentIds: [second!.id, third!.id], adjustmentCents: 5_000, reason: 'Acordo', installments: { count: 2, firstDueDate: '2027-01-15', every: 'mes' }, idempotencyKey: key() };
    const reneg = await f.send('financeiro-1', 'POST', '/api/finance/renegotiations', body);
    expect(reneg.statusCode, reneg.body).toBe(201);
    expect(data(reneg).document.document).toMatchObject({ origin: 'renegociacao', totalCents: 85_000 });
    expect(f.cancelled.map((item) => item.installmentId)).toEqual([second!.id, third!.id]);
    expect((await f.send('financeiro-1', 'POST', '/api/finance/renegotiations', body)).statusCode).toBe(200);
  });
});

describe('F3-B5: anexos', () => {
  it('PDF entra e baixa igual; .exe renomeado para .pdf → 415; apagar só antes da baixa', async () => {
    const f = await buildFixture();
    const view = await create(f, 'financeiro-1', payable());
    const exe = await upload(f, 'financeiro-1', view.document.id, 'boleto.pdf', EXE);
    expect(exe.statusCode, exe.body).toBe(415);
    expect(errorCode(exe.body)).toBe('FINANCE_ATTACHMENT_TYPE_NOT_ALLOWED');
    const ok = await upload(f, 'financeiro-1', view.document.id, 'boleto.pdf', PDF);
    expect(ok.statusCode, ok.body).toBe(201);
    const attachment = data(ok).attachment;
    expect(attachment).toMatchObject({ fileName: 'boleto.pdf', mime: 'application/pdf', sizeBytes: PDF.length });
    const download = await f.app.inject({ method: 'GET', url: `/api/finance/documents/${view.document.id}/attachments/${attachment.id}`,
      headers: { authorization: `Bearer ${await accessTestToken('financeiro-1')}` } });
    expect(download.statusCode).toBe(200);
    expect(download.headers['content-type']).toBe('application/pdf');
    expect(download.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.compare(download.rawPayload, PDF)).toBe(0);
    // vendedor não vê título a pagar → 404 (como inexistente; o perfil dele passa só pelo "ver a receber").
    expect((await f.send('vendedor-1', 'GET', `/api/finance/documents/${view.document.id}/attachments/${attachment.id}`)).statusCode).toBe(404);
    expect((await f.send('atendente-1', 'GET', `/api/finance/documents/${view.document.id}/attachments/${attachment.id}`)).statusCode).toBe(403);

    const second = data(await upload(f, 'financeiro-1', view.document.id, 'nota.pdf', PDF)).attachment;
    const removed = await f.send('financeiro-1', 'DELETE', `/api/finance/documents/${view.document.id}/attachments/${second.id}`);
    expect(removed.statusCode, removed.body).toBe(200);
    expect(f.attachments.size()).toBe(1);
    await f.send('financeiro-1', 'POST', `/api/finance/installments/${view.installments[0]!.id}/settle`, { paidOn: TODAY, bankAccountId: CAIXA, method: 'pix', idempotencyKey: key() });
    const locked = await f.send('financeiro-1', 'DELETE', `/api/finance/documents/${view.document.id}/attachments/${attachment.id}`);
    expect(locked.statusCode).toBe(409);
    expect(errorCode(locked.body)).toBe('FINANCE_ATTACHMENT_LOCKED');
    expect(f.attachments.size()).toBe(1);
    expect(f.events.map((item) => item.event.action)).toEqual(expect.arrayContaining(['finance.attachment.create', 'finance.attachment.delete']));
  });
});

describe('F3-B5: transferências, sugestão e rascunho', () => {
  it('transferência entre contas e estorno (bank_accounts: criar e aprovar)', async () => {
    const f = await buildFixture();
    const body = { fromAccountId: f.banco, toAccountId: CAIXA, amountCents: 10_000, transferDate: TODAY, description: 'Suprimento do caixa', idempotencyKey: key() };
    const created = await f.send('financeiro-1', 'POST', '/api/finance/transfers', body);
    expect(created.statusCode, created.body).toBe(201);
    expect((await f.send('financeiro-1', 'POST', '/api/finance/transfers', body)).statusCode).toBe(200);
    expect((await f.send('vendedor-1', 'POST', '/api/finance/transfers', { ...body, idempotencyKey: key() })).statusCode).toBe(403);
    const reversed = await f.send('financeiro-1', 'POST', `/api/finance/transfers/${data(created).transfer.id}/reverse`, { reason: 'Conta errada' });
    expect(reversed.statusCode, reversed.body).toBe(201);
    expect(data(reversed).transfer.reversalOf).toBe(data(created).transfer.id);
  });

  it('sugestão: a categoria mais usada com a pessoa; sem histórico, nada; rascunho para "criar outro igual"', async () => {
    const f = await buildFixture();
    await create(f, 'financeiro-1', receivable({ allocations: [{ categoryId: SERVICOS, amountCents: 1_000 }], installments: [{ dueDate: '2026-12-15', amountCents: 1_000 }] }));
    const doc = await create(f, 'financeiro-1', receivable({ allocations: [{ categoryId: SERVICOS, amountCents: 2_000 }], installments: [{ dueDate: '2026-12-16', amountCents: 2_000 }] }));
    await create(f, 'financeiro-1', receivable());
    const suggestion = await f.send('financeiro-1', 'GET', `/api/finance/suggestions/category?direction=receber&partyId=${CLIENTE}`);
    expect(suggestion.statusCode, suggestion.body).toBe(200);
    expect(data(suggestion).suggestion).toMatchObject({ categoryId: SERVICOS, source: 'historico', uses: 2 });
    expect(data(await f.send('financeiro-1', 'GET', `/api/finance/suggestions/category?direction=pagar&partyId=${FORNECEDOR}`)).suggestion).toBeNull();
    const clone = await f.send('financeiro-1', 'POST', `/api/finance/documents/${doc.document.id}/clone`, {});
    expect(clone.statusCode, clone.body).toBe(200);
    expect(data(clone).draft).toMatchObject({ direction: 'receber', partyId: CLIENTE, allocations: [{ categoryId: SERVICOS, amountCents: 2_000 }],
      installments: [{ dueDate: '2026-12-16', amountCents: 2_000 }] });
    expect(data(clone).draft.idempotencyKey).toBeUndefined();
  });
});

/* F3-FIX11 item 4 (FIX10 §6.1): lista de transferências para "Desfazer transferência" na tela de Bancos. */
describe('F3-FIX11: GET /api/finance/transfers', () => {
  async function seeded() {
    const f = await buildFixture();
    const move = async (description: string, amountCents: number, transferDate = TODAY) => {
      const response = await f.send('financeiro-1', 'POST', '/api/finance/transfers',
        { fromAccountId: f.banco, toAccountId: CAIXA, amountCents, transferDate, description, idempotencyKey: key() });
      expect(response.statusCode, response.body).toBe(201);
      return data(response).transfer as { id: string };
    };
    const first = await move('Suprimento do caixa', 10_000);
    const second = await move('Troco da semana', 5_000);
    const reversed = await f.send('financeiro-1', 'POST', `/api/finance/transfers/${first.id}/reverse`, { reason: 'Conta errada' });
    expect(reversed.statusCode, reversed.body).toBe(201);
    return { f, first, second };
  }

  it('lista as originais (mais nova primeiro) com situação, estorno e nome de quem fez; filtros por situação, conta e período', async () => {
    const { f, first, second } = await seeded();
    const all = await f.send('contador-1', 'GET', '/api/finance/transfers');
    expect(all.statusCode, all.body).toBe(200);
    const body = data(all);
    expect(body).toMatchObject({ total: 2, page: 1, pageSize: 50, partial: false });
    expect(body.items.map((item: { id: string }) => item.id)).toEqual([second.id, first.id]);
    expect(body.items[0]).toMatchObject({ id: second.id, fromAccountId: f.banco, toAccountId: CAIXA, amountCents: 5_000, on: TODAY, description: 'Troco da semana',
      status: 'ativa', createdBy: 'financeiro-1', reversal: null });
    expect(body.items[0]).toHaveProperty('byName');
    expect(body.items[1]).toMatchObject({ id: first.id, status: 'desfeita', on: TODAY, reversal: { reason: 'Conta errada', by: 'financeiro-1', on: TODAY } });
    const ativas = data(await f.send('contador-1', 'GET', '/api/finance/transfers?status=ativa'));
    expect(ativas.items.map((item: { id: string }) => item.id)).toEqual([second.id]);
    const desfeitas = data(await f.send('contador-1', 'GET', '/api/finance/transfers?status=desfeita'));
    expect(desfeitas.items.map((item: { id: string }) => item.id)).toEqual([first.id]);
    expect(data(await f.send('contador-1', 'GET', `/api/finance/transfers?bankAccountId=${CAIXA}&from=${TODAY}&to=${TODAY}`)).total).toBe(2);
    expect(data(await f.send('contador-1', 'GET', `/api/finance/transfers?bankAccountId=${CAIXA}&from=2026-12-11`)).total).toBe(0);
    expect(data(await f.send('contador-1', 'GET', '/api/finance/transfers?page=2&pageSize=1')).items.map((item: { id: string }) => item.id)).toEqual([first.id]);
  });

  it('escopo de conta: com UMA ponta fora do perfil a transferência não aparece (partial); conta pedida fora → 404', async () => {
    // O perfil é lido a cada pedido: o escopo (só a conta "Banco X") entra depois que a conta existe.
    const restricted: EffectiveAccess = { ...preset('contador-1'), scopes: { bankAccountIds: [], costCenterIds: 'all' } };
    const f = await buildFixture({ access: { 'contador-1': restricted } });
    restricted.scopes = { bankAccountIds: [f.banco], costCenterIds: 'all' };
    const created = await f.send('financeiro-1', 'POST', '/api/finance/transfers', { fromAccountId: f.banco, toAccountId: CAIXA, amountCents: 1_000, transferDate: TODAY,
      description: 'Para o caixa', idempotencyKey: key() });
    expect(created.statusCode, created.body).toBe(201);
    expect(data(await f.send('financeiro-1', 'GET', '/api/finance/transfers')).total).toBe(1);
    expect(data(await f.send('contador-1', 'GET', '/api/finance/transfers'))).toMatchObject({ items: [], total: 0, partial: true });
    const outside = await f.send('contador-1', 'GET', `/api/finance/transfers?bankAccountId=${CAIXA}`);
    expect(outside.statusCode).toBe(404);
    expect(errorCode(outside.body)).toBe('FINANCE_BANK_ACCOUNT_NOT_FOUND');
    expect(data(await f.send('contador-1', 'GET', `/api/finance/transfers?bankAccountId=${f.banco}`))).toMatchObject({ items: [], partial: true });
  });

  it('acesso: bank_accounts.view antes da consulta (vendedor/perfil vazio → 403); filtro inválido → 400', async () => {
    const { f } = await seeded();
    const seller = await f.send('vendedor-1', 'GET', '/api/finance/transfers');
    expect(seller.statusCode).toBe(403);
    expect(errorCode(seller.body)).toMatch(/^ACCESS_/u);
    expect((await f.send('contador-1', 'GET', '/api/finance/transfers?status=talvez')).statusCode).toBe(400);
    expect((await f.send('contador-1', 'GET', '/api/finance/transfers?from=05/12/2026')).statusCode).toBe(400);
    const empty = await buildFixture({ empty: true });
    expect((await empty.send('financeiro-1', 'GET', '/api/finance/transfers')).statusCode).toBe(403);
  });
});
