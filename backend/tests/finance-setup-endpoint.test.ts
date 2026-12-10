import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { financeSetupRouteAccess } from '../api/src/access-control/route-inventory/f3-cadastros-financeiros.js';
import { defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { inMemoryFinanceSetupBackend } from '../api/src/finance/setup/setup.service.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { FinanceSetupPluginDependencies } from '../api/src/plugins/finance-setup.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F3-B4: API dos cadastros financeiros (categorias, centros de custo, contas e configurações) no app
 * de teste sem banco (repositório em memória da B1; o Postgres real está em
 * finance-setup.integration.test.ts). Pipeline: sessão (JWT) → empresa da sessão → RBAC → perfil
 * (403 ANTES do corpo) → zod (400) → serviço numa transação com a trilha → resposta.
 *   - categorias e centros: ler com qualquer visão de título (ou do financeiro); gravar com
 *     finance_setup.edit;
 *   - contas: bank_accounts.view|create|edit|delete, filtradas pelo escopo do perfil (fora → 404);
 *   - desativar conta com saldo → 409 BANK_ACCOUNT_HAS_BALANCE; abertura depois do 1º lançamento → 409.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };

type Member = AccessTestMember;

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { empty?: boolean; access?: Partial<Record<string, EffectiveAccess>>; audit?: AuditSink } = {}) {
  const backend = inMemoryFinanceSetupBackend({ now: () => new Date('2026-12-10T15:00:00.000Z') });
  await backend.memory.repository.provisionDefaults(SCOPE);
  await backend.memory.repository.provisionDefaults(OTHER);
  const events: AuditEvent[] = [];
  const audit: AuditSink = options.audit ?? {
    record: async (_request, event) => { events.push(event); },
  };
  const financeSetup: FinanceSetupPluginDependencies = { backend, audit, today: () => '2026-12-10' };
  const context = await buildTestApp({}, { ...accessTestMemberData(), financeSetup });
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
  const send = (actor: Member, method: HttpMethod, url: string, payload?: unknown) => sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, backend, events, send };
}

let keySeq = 0;
const key = () => `chave-b4-${++keySeq}-${Date.now()}`;
const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F3-B4: inventário de acesso', () => {
  it('toda rota do plugin tem decisão no fragmento f3-cadastros-financeiros e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(financeSetupRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      // Os extratos da D1 (/bank-accounts/:id/statements) e do PDF (F3-PDF: .../statements/pdf...) são do fragmento f3-extratos;
      // F3-FIX11: o extrato do razão da conta (/bank-accounts/:id/ledger) é do fragmento f3-fluxo.
      .filter((route) => route.method !== 'HEAD' && /^\/api\/finance\/(categories|cost-centers|bank-accounts|settings)/u.test(route.path) && !/\/statements(\/|$)/u.test(route.path)
        && !route.path.endsWith('/ledger'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toHaveLength(17);
  });

  it('perfil vazio: toda rota do fragmento nega com 403 ACCESS_* antes do corpo', async () => {
    const { send } = await buildFixture({ empty: true });
    const problems: string[] = [];
    for (const route of Object.keys(financeSetupRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = path.replace(':id', '44444444-4444-4444-8444-444444444444');
      const response = await send('admin-1', method, url, method === 'GET' ? undefined : { campoQueNaoExiste: true });
      const code = errorCode(response.body) ?? '';
      if (response.statusCode !== 403 || !code.startsWith('ACCESS_')) problems.push(`${route} → ${response.statusCode} ${code}`);
    }
    expect(problems).toEqual([]);
  });
});

describe('F3-B4: categorias', () => {
  it('financeiro cria categoria filha (herda tipo e grupo da mãe); repetir a chave devolve a mesma; trilha grava', async () => {
    const { send, events } = await buildFixture();
    const root = await send('financeiro-1', 'POST', '/api/finance/categories', { idempotencyKey: key(), name: 'Eventos', kind: 'receita', dreGroup: 'receita_bruta' });
    expect(root.statusCode, root.body).toBe(201);
    const parentId = data(root).category.id;
    const payload = { idempotencyKey: key(), name: 'Ingressos', parentId };
    const child = await send('financeiro-1', 'POST', '/api/finance/categories', payload);
    expect(child.statusCode, child.body).toBe(201);
    expect(data(child).category).toMatchObject({ name: 'Ingressos', parentId, kind: 'receita', dreGroup: 'receita_bruta', active: true, systemKey: null });
    const again = await send('financeiro-1', 'POST', '/api/finance/categories', payload);
    expect(again.statusCode).toBe(200);
    expect(data(again).category.id).toBe(data(child).category.id);
    expect(events.filter((event) => event.action === 'finance.category.create')).toHaveLength(2);

    const list = await send('financeiro-1', 'GET', '/api/finance/categories?kind=receita');
    expect(list.statusCode).toBe(200);
    const names = data(list).items.map((item: { name: string }) => item.name);
    expect(names).toEqual(expect.arrayContaining(['Eventos', 'Ingressos', 'Vendas de produtos']));
    expect(data(list).items.every((item: { kind: string }) => item.kind === 'receita')).toBe(true);
  });

  it('vendedor lê (vê títulos) mas não grava (403); atendente nem lê (403)', async () => {
    const { send } = await buildFixture();
    expect((await send('vendedor-1', 'GET', '/api/finance/categories')).statusCode).toBe(200);
    expect((await send('vendedor-1', 'GET', '/api/finance/cost-centers')).statusCode).toBe(200);
    const denied = await send('vendedor-1', 'POST', '/api/finance/categories', { idempotencyKey: key(), name: 'Nova', kind: 'despesa', dreGroup: 'custos' });
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied.body)).toBe('ACCESS_ACTION_DENIED');
    expect((await send('atendente-1', 'GET', '/api/finance/categories')).statusCode).toBe(403);
    expect((await send('contador-1', 'GET', '/api/finance/categories')).statusCode).toBe(200);
    expect((await send('contador-1', 'PATCH', `/api/finance/categories/${defaultCategoryId(SCOPE, 'aluguel')}`, { name: 'Aluguel e condomínio' })).statusCode).toBe(403);
  });

  it('renomeia, desativa e recusa: categoria de sistema não desativa (409), campo desconhecido (400), mãe de outro tipo (422)', async () => {
    const { send, events } = await buildFixture();
    const rent = defaultCategoryId(SCOPE, 'aluguel');
    const renamed = await send('financeiro-1', 'PATCH', `/api/finance/categories/${rent}`, { name: 'Aluguel e condomínio' });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(data(renamed).category.name).toBe('Aluguel e condomínio');
    const off = await send('financeiro-1', 'POST', `/api/finance/categories/${rent}/deactivate`, {});
    expect(off.statusCode, off.body).toBe(200);
    expect(data(off).category.active).toBe(false);
    expect(events.map((event) => event.action)).toEqual(['finance.category.update', 'finance.category.deactivate']);

    const system = await send('financeiro-1', 'POST', `/api/finance/categories/${defaultCategoryId(SCOPE, 'juros_recebidos')}/deactivate`, {});
    expect(system.statusCode).toBe(409);
    expect(errorCode(system.body)).toBe('FINANCE_SYSTEM_CATEGORY_LOCKED');
    const unknown = await send('financeiro-1', 'PATCH', `/api/finance/categories/${rent}`, { nome: 'x' });
    expect(unknown.statusCode).toBe(400);
    const mismatch = await send('financeiro-1', 'POST', '/api/finance/categories', {
      idempotencyKey: key(), name: 'Despesa dentro de receita', kind: 'despesa', dreGroup: 'custos', parentId: defaultCategoryId(SCOPE, 'servicos'),
    });
    expect(mismatch.statusCode).toBe(422);
    expect(errorCode(mismatch.body)).toBe('FINANCE_CATEGORY_KIND_MISMATCH');
    const empty = await send('financeiro-1', 'PATCH', `/api/finance/categories/${rent}`, {});
    expect(empty.statusCode).toBe(400);
    expect(errorCode(empty.body)).toBe('FINANCE_SETUP_PATCH_EMPTY');
  });

  it('nada de outra empresa: lista sem as categorias da empresa 2 e o id dela → 404', async () => {
    const { send } = await buildFixture();
    const list = await send('financeiro-1', 'GET', '/api/finance/categories');
    const ids = data(list).items.map((item: { id: string }) => item.id);
    expect(ids).toContain(defaultCategoryId(SCOPE, 'aluguel'));
    expect(ids).not.toContain(defaultCategoryId(OTHER, 'aluguel'));
    const foreign = await send('financeiro-1', 'GET', `/api/finance/categories/${defaultCategoryId(OTHER, 'aluguel')}`);
    expect(foreign.statusCode).toBe(404);
    expect(errorCode(foreign.body)).toBe('FINANCE_CATEGORY_NOT_FOUND');
    expect((await send('financeiro-1', 'PATCH', `/api/finance/categories/${defaultCategoryId(OTHER, 'aluguel')}`, { name: 'x' })).statusCode).toBe(404);
  });
});

describe('F3-B4: categoria com uso (gatilho da B2 em fin_categories)', () => {
  it('trocar o tipo de categoria já usada → 409 FINANCE_CATEGORY_IN_USE (recusa do banco traduzida) e nada auditado', async () => {
    const { send, backend, events } = await buildFixture();
    const created = await send('financeiro-1', 'POST', '/api/finance/categories', { idempotencyKey: key(), name: 'Receita usada', kind: 'receita', dreGroup: 'receita_bruta' });
    expect(created.statusCode, created.body).toBe(201);
    const id = data(created).category.id as string;
    // O repositório em memória não conhece o razão: simula a recusa do gatilho fin_category_in_use_guard
    // (mesmo SQLSTATE, mensagem e HINT da migração 20261203000300) para a troca de tipo desta categoria.
    const original = backend.memory.repository.saveCategory.bind(backend.memory.repository);
    vi.spyOn(backend.memory.repository, 'saveCategory').mockImplementation(async (tx, scope, values, actorId) => {
      if (values.id === id && values.kind !== undefined && values.kind !== 'receita') {
        throw Object.assign(new Error('FINANCE_CATEGORY_IN_USE'), { code: '23514', hint: 'DZ23_FINANCE_CATEGORY_IN_USE' });
      }
      return original(tx, scope, values, actorId);
    });
    const before = events.length;
    const flipped = await send('financeiro-1', 'PATCH', `/api/finance/categories/${id}`, { kind: 'despesa', dreGroup: 'despesas_operacionais' });
    expect(flipped.statusCode, flipped.body).toBe(409);
    expect(errorCode(flipped.body)).toBe('FINANCE_CATEGORY_IN_USE');
    expect(events).toHaveLength(before);
    // Renomear a mesma categoria continua valendo.
    expect((await send('financeiro-1', 'PATCH', `/api/finance/categories/${id}`, { name: 'Receita usada 2' })).statusCode).toBe(200);
  });
});

describe('F3-B4: centros de custo', () => {
  it('cria, lista, renomeia e desativa; nome repetido → 409; perfil restrito a um centro vê só ele', async () => {
    const restricted: EffectiveAccess = { ...preset('financeiro-1'), profileId: 'restrito', scopes: { bankAccountIds: 'all', costCenterIds: [] } };
    const { send } = await buildFixture({ access: { 'admin-1': restricted } });
    const loja = await send('financeiro-1', 'POST', '/api/finance/cost-centers', { idempotencyKey: key(), name: 'Loja', code: 'LJ' });
    expect(loja.statusCode, loja.body).toBe(201);
    const fabrica = await send('financeiro-1', 'POST', '/api/finance/cost-centers', { idempotencyKey: key(), name: 'Fábrica' });
    expect(fabrica.statusCode).toBe(201);
    const twin = await send('financeiro-1', 'POST', '/api/finance/cost-centers', { idempotencyKey: key(), name: 'loja' });
    expect(twin.statusCode).toBe(409);
    expect(errorCode(twin.body)).toBe('FINANCE_COST_CENTER_NAME_DUPLICATE');
    const lojaId = data(loja).costCenter.id as string;
    const fabricaId = data(fabrica).costCenter.id as string;

    (restricted.scopes as { costCenterIds: string[] }).costCenterIds = [lojaId];
    const seen = await send('admin-1', 'GET', '/api/finance/cost-centers');
    expect(data(seen).items.map((item: { id: string }) => item.id)).toEqual([lojaId]);
    expect((await send('admin-1', 'GET', `/api/finance/cost-centers/${fabricaId}`)).statusCode).toBe(404);
    expect((await send('admin-1', 'PATCH', `/api/finance/cost-centers/${fabricaId}`, { name: 'Fábrica 2' })).statusCode).toBe(404);

    const off = await send('financeiro-1', 'POST', `/api/finance/cost-centers/${fabricaId}/deactivate`, {});
    expect(off.statusCode).toBe(200);
    expect(data(off).costCenter.active).toBe(false);
    const active = await send('financeiro-1', 'GET', '/api/finance/cost-centers?active=true');
    expect(data(active).items.map((item: { id: string }) => item.id)).toEqual([lojaId]);
  });
});

describe('F3-B4: contas bancárias', () => {
  it('perfil restrito à conta X lista só X; a conta Y → 404 em ler, alterar e desativar', async () => {
    const restricted: EffectiveAccess = { ...preset('financeiro-1'), profileId: 'restrito', scopes: { bankAccountIds: [], costCenterIds: 'all' } };
    const { send } = await buildFixture({ access: { 'admin-1': restricted } });
    const x = await send('financeiro-1', 'POST', '/api/finance/bank-accounts', { idempotencyKey: key(), name: 'Banco X', kind: 'corrente', bankCode: '341', openingDate: '2026-12-01' });
    expect(x.statusCode, x.body).toBe(201);
    const y = await send('financeiro-1', 'POST', '/api/finance/bank-accounts', { idempotencyKey: key(), name: 'Banco Y', kind: 'corrente' });
    expect(y.statusCode, y.body).toBe(201);
    expect(data(y).bankAccount.openingDate).toBe('2026-12-10');
    const xId = data(x).bankAccount.id as string;
    const yId = data(y).bankAccount.id as string;
    (restricted.scopes as { bankAccountIds: string[] }).bankAccountIds = [xId];

    const list = await send('admin-1', 'GET', '/api/finance/bank-accounts');
    expect(list.statusCode).toBe(200);
    expect(data(list).items.map((item: { id: string }) => item.id)).toEqual([xId]);
    expect((await send('admin-1', 'GET', `/api/finance/bank-accounts/${xId}`)).statusCode).toBe(200);
    const hidden = await send('admin-1', 'GET', `/api/finance/bank-accounts/${yId}`);
    expect(hidden.statusCode).toBe(404);
    expect(errorCode(hidden.body)).toBe('FINANCE_BANK_ACCOUNT_NOT_FOUND');
    expect((await send('admin-1', 'PATCH', `/api/finance/bank-accounts/${yId}`, { name: 'Outro' })).statusCode).toBe(404);
    expect((await send('admin-1', 'POST', `/api/finance/bank-accounts/${yId}/deactivate`, {})).statusCode).toBe(404);
    // Sem escopo: vê as três (com a "Caixa da empresa").
    expect(data(await send('financeiro-1', 'GET', '/api/finance/bank-accounts')).items).toHaveLength(3);
  });

  it('acesso pelo perfil: vendedor e atendente sem bank_accounts → 403; contador lê mas não cria nem desativa', async () => {
    const { send } = await buildFixture();
    expect((await send('vendedor-1', 'GET', '/api/finance/bank-accounts')).statusCode).toBe(403);
    expect((await send('contador-1', 'GET', '/api/finance/bank-accounts')).statusCode).toBe(200);
    const denied = await send('contador-1', 'POST', '/api/finance/bank-accounts', { idempotencyKey: key(), name: 'Conta', kind: 'corrente' });
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied.body)).toBe('ACCESS_ACTION_DENIED');
    expect((await send('contador-1', 'POST', `/api/finance/bank-accounts/${defaultBankAccountId(SCOPE)}/deactivate`, {})).statusCode).toBe(403);
    expect((await send('atendente-1', 'GET', '/api/finance/bank-accounts')).statusCode).toBe(403);
  });

  it('desativar: com saldo → 409 BANK_ACCOUNT_HAS_BALANCE (abertura e razão); saldo zero → desativa; conta padrão não desativa', async () => {
    const { send, backend, events } = await buildFixture();
    const created = await send('financeiro-1', 'POST', '/api/finance/bank-accounts', {
      idempotencyKey: key(), name: 'Poupança', kind: 'poupanca', openingBalanceCents: 100_000, openingDate: '2026-11-01',
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = data(created).bankAccount.id as string;
    const blocked = await send('financeiro-1', 'POST', `/api/finance/bank-accounts/${id}/deactivate`, {});
    expect(blocked.statusCode).toBe(409);
    expect(errorCode(blocked.body)).toBe('BANK_ACCOUNT_HAS_BALANCE');
    expect(JSON.parse(blocked.body).error.details).toEqual({ balanceCents: 100_000 });
    // PATCH active:false passa pela mesma regra (não é atalho).
    expect((await send('financeiro-1', 'PATCH', `/api/finance/bank-accounts/${id}`, { active: false })).statusCode).toBe(409);

    backend.memory.ledger.addCashEntry(SCOPE, id, '2026-11-20', -100_000);
    const off = await send('financeiro-1', 'POST', `/api/finance/bank-accounts/${id}/deactivate`, {});
    expect(off.statusCode, off.body).toBe(200);
    expect(data(off).bankAccount.active).toBe(false);
    expect(events.at(-1)).toMatchObject({ action: 'finance.bank_account.deactivate', resource: 'fin_bank_accounts', recordId: id });

    const caixa = await send('financeiro-1', 'POST', `/api/finance/bank-accounts/${defaultBankAccountId(SCOPE)}/deactivate`, {});
    expect(caixa.statusCode).toBe(409);
    expect(errorCode(caixa.body)).toBe('FINANCE_BANK_ACCOUNT_DEFAULT_INACTIVE');
  });

  it('abertura: com lançamento antes da nova data de abertura → 409 e nada muda; data antes do lançamento → muda', async () => {
    const { send, backend } = await buildFixture();
    const created = await send('financeiro-1', 'POST', '/api/finance/bank-accounts', { idempotencyKey: key(), name: 'Nubank', kind: 'pagamento', openingDate: '2026-11-01' });
    const id = data(created).bankAccount.id as string;
    backend.memory.ledger.addCashEntry(SCOPE, id, '2026-11-15', 5_000);
    const late = await send('financeiro-1', 'PATCH', `/api/finance/bank-accounts/${id}`, { name: 'Nu PJ', openingBalanceCents: 1_000, openingDate: '2026-11-20' });
    expect(late.statusCode).toBe(409);
    expect(errorCode(late.body)).toBe('BANK_ACCOUNT_OPENING_AFTER_ENTRIES');
    expect(data(await send('financeiro-1', 'GET', `/api/finance/bank-accounts/${id}`)).bankAccount).toMatchObject({ name: 'Nubank', openingBalanceCents: 0, openingDate: '2026-11-01' });
    const ok = await send('financeiro-1', 'PATCH', `/api/finance/bank-accounts/${id}`, { name: 'Nu PJ', openingBalanceCents: 1_000, openingDate: '2026-11-15' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(data(ok).bankAccount).toMatchObject({ name: 'Nu PJ', openingBalanceCents: 1_000, openingDate: '2026-11-15' });
  });

  it('nova conta padrão tira a anterior; dados inválidos → 400/422', async () => {
    const { send } = await buildFixture();
    const created = await send('financeiro-1', 'POST', '/api/finance/bank-accounts', { idempotencyKey: key(), name: 'Itaú', kind: 'corrente', isDefault: true });
    expect(created.statusCode, created.body).toBe(201);
    const list = data(await send('financeiro-1', 'GET', '/api/finance/bank-accounts')).items as Array<{ id: string; isDefault: boolean }>;
    expect(list.filter((account) => account.isDefault).map((account) => account.id)).toEqual([data(created).bankAccount.id]);
    expect((await send('financeiro-1', 'POST', '/api/finance/bank-accounts', { idempotencyKey: key(), name: 'X', kind: 'corrente', bankCode: '12' })).statusCode).toBe(422);
    expect((await send('financeiro-1', 'POST', '/api/finance/bank-accounts', { idempotencyKey: key(), name: 'X', kind: 'cofre' })).statusCode).toBe(400);
    expect((await send('financeiro-1', 'POST', '/api/finance/bank-accounts', { name: 'Sem chave', kind: 'corrente' })).statusCode).toBe(400);
    expect((await send('financeiro-1', 'POST', '/api/finance/bank-accounts', { idempotencyKey: key(), name: 'X', kind: 'corrente', openingBalanceCents: 1.5 })).statusCode).toBe(400);
  });
});

describe('F3-B4: configurações do financeiro', () => {
  it('lê com visão de título; grava com finance_setup.edit; conta de outra empresa → 422; teto de 10%', async () => {
    const { send, events } = await buildFixture();
    const read = await send('vendedor-1', 'GET', '/api/finance/settings');
    expect(read.statusCode).toBe(200);
    expect(data(read).settings).toMatchObject({ defaultFineBp: 200, defaultInterestMonthlyBp: 100, chargesAccountId: null });
    expect((await send('vendedor-1', 'PATCH', '/api/finance/settings', { defaultFineBp: 100 })).statusCode).toBe(403);
    const saved = await send('financeiro-1', 'PATCH', '/api/finance/settings', { defaultFineBp: 150, chargesAccountId: defaultBankAccountId(SCOPE) });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(data(saved).settings).toMatchObject({ defaultFineBp: 150, chargesAccountId: defaultBankAccountId(SCOPE) });
    expect(events.at(-1)).toMatchObject({ action: 'finance.settings.update', resource: 'fin_settings' });
    const foreign = await send('financeiro-1', 'PATCH', '/api/finance/settings', { posCashAccountId: defaultBankAccountId(OTHER) });
    expect(foreign.statusCode).toBe(422);
    expect(errorCode(foreign.body)).toBe('FINANCE_SETTINGS_ACCOUNT_INVALID');
    expect((await send('financeiro-1', 'PATCH', '/api/finance/settings', { defaultFineBp: 1001 })).statusCode).toBe(400);
    expect((await send('financeiro-1', 'PATCH', '/api/finance/settings', {})).statusCode).toBe(400);
  });

  it('trilha fora do ar → 503 AUDIT_WRITE_FAILED (no Postgres, nada gravado: ver a integração)', async () => {
    const failing: AuditSink = { record: async () => { throw new Error('trilha fora do ar'); } };
    const { send } = await buildFixture({ audit: failing });
    const response = await send('financeiro-1', 'PATCH', '/api/finance/settings', { defaultFineBp: 150 });
    expect(response.statusCode).toBe(503);
    expect(errorCode(response.body)).toBe('AUDIT_WRITE_FAILED');
  });
});
