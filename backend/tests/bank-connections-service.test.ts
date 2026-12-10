import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  BankConnectionsService,
  CONSENT_EXPIRING_NOTICE_DAYS,
  InMemoryBankConnectionsRepository,
  SYNC_MAX_PAGES,
  connectStateKey,
  signConnectState,
} from '../api/src/banking/connections/index.js';
import { bankConnectionsHealthEntry } from '../api/src/banking/connections/connections.health.js';
import { OPEN_FINANCE_SYNC_EVERY_MS, createOpenFinanceSyncJob } from '../api/src/banking/connections/open-finance-sync.job.js';
import { BankingProviderError, SimulatorBankingAdapter } from '../api/src/banking/open-finance/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FINANCE_JOB_MAX_EVERY_MS, FINANCE_JOB_MIN_EVERY_MS } from '../api/src/scheduler/finance-worker.runtime.js';
import { validEnv } from './helpers/env.js';
import { InMemoryStatementsRepository, StatementImportService } from '../api/src/banking/statements/index.js';
import { startOpenFinanceSimulator } from '../scripts/simuladores/open-finance-simulador.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { BankConnectionsActor } from '../api/src/banking/connections/index.js';
import type { BankConnectionsHealthDeps } from '../api/src/banking/connections/connections.health.js';
import type { ProviderHealthDeps, ProviderHealthEnv } from '../api/src/integrations/health/index.js';
import type { OpenFinanceSimulator } from '../scripts/simuladores/open-finance-simulador.js';

/*
 * F3-D3: conexões de Open Finance (serviço + repositórios em memória) contra o SIMULADOR local de
 * verdade (HTTP em 127.0.0.1, mesmo contrato do adaptador). Nenhuma chamada sai da máquina.
 *   - fluxo completo: começar → o cliente autoriza no "banco" → retorno com o state → 2 contas ligadas
 *     (uma existente, uma nova) → sincronizar importa as transações; de novo não duplica;
 *   - state adulterado, vencido, de outra empresa ou de outra pessoa → 403 e nada ligado; state usado
 *     duas vezes → 403;
 *   - consentimento guardado (quem, quando, até quando); consentimento vencido no banco → 'expirada'
 *     com "Reconecte"; revogar → 'revogada' e contas desligadas;
 *   - empresa B não vê nem sincroniza conexão da A.
 */
const scopeA = { tenantId: 'tenant-d3', companyId: 'company-a' };
const scopeB = { tenantId: 'tenant-d3', companyId: 'company-b' };
const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_A2 = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_B = '33333333-3333-4333-8333-333333333333';
const SECRET = 'segredo-do-servidor-de-teste-com-32-caracteres-ou-mais';
const NOW = new Date('2027-01-31T15:00:00.000Z');

let simulator: OpenFinanceSimulator;
let adapter: SimulatorBankingAdapter;

beforeAll(async () => {
  simulator = await startOpenFinanceSimulator({ transactionsPageSize: 2, now: () => NOW });
  adapter = new SimulatorBankingAdapter({ baseUrl: simulator.url, clientId: 'dz23-simulador-open-finance', clientSecret: 'segredo-do-simulador-open-finance', webhookSecret: 'segredo-de-aviso-do-simulador-open-finance', now: () => NOW });
});
afterAll(async () => {
  await simulator?.close();
});

function setup(options: { provider?: SimulatorBankingAdapter | null; now?: () => Date } = {}) {
  const now = options.now ?? (() => NOW);
  const statementsRepository = new InMemoryStatementsRepository({
    accounts: [
      { scope: scopeA, id: ACCOUNT_A, bankCode: '999', branch: '0001', accountNumber: '123456-7', active: true },
      { scope: scopeA, id: ACCOUNT_A2, bankCode: null, branch: null, accountNumber: null, active: true },
      { scope: scopeB, id: ACCOUNT_B, bankCode: null, branch: null, accountNumber: null, active: true },
    ],
  });
  const repository = new InMemoryBankConnectionsRepository({
    now,
    accounts: [
      { scope: scopeA, id: ACCOUNT_A, active: true },
      { scope: scopeA, id: ACCOUNT_A2, active: true },
      { scope: scopeB, id: ACCOUNT_B, active: true },
    ],
    onAccountCreated: (scope, account) => statementsRepository.putAccount({ scope, id: account.id, bankCode: account.bankCode, branch: account.branch, accountNumber: account.accountNumber, active: true }),
  });
  const events: AuditEvent[] = [];
  const actor = (actorId: string): BankConnectionsActor => ({ actorId, audit: async (event) => { events.push(event); } });
  const service = new BankConnectionsService({
    repository,
    statements: new StatementImportService(statementsRepository),
    provider: () => (options.provider === undefined ? adapter : options.provider),
    stateKey: connectStateKey(SECRET),
    redirectUrl: 'http://127.0.0.1:5173/dashboard/bancos/retorno',
    now,
  });
  return { service, repository, statementsRepository, events, actor };
}

async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; message?: string }> {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; statusCode?: number; message?: string };
  }
  return { code: 'NO_ERROR' };
}

/** Começa a conexão como `user-a` na empresa A e faz o cliente autorizar no banco simulado. */
async function authorize(service: BankConnectionsService<unknown>, actor: BankConnectionsActor, bank = 'banco-simulado') {
  const started = await service.start(actor, scopeA, {});
  const approval = await simulator.approve(started.url, { bank });
  const redirect = new URL(approval.redirectTo);
  return { started, approval, state: redirect.searchParams.get('state')!, code: redirect.searchParams.get('code')! };
}

describe('F3-D3: BankConnectionsService', () => {
  it('começar: conexão pendente da empresa, state amarrado a empresa+usuário (só o hash do nonce fica), link do provedor e auditoria', async () => {
    const { service, repository, events, actor } = setup();
    const started = await service.start(actor('user-a'), scopeA, {});
    expect(started.url.startsWith(`${simulator.url}/__sim/authorize?state=`)).toBe(true);
    const state = new URL(started.url).searchParams.get('state')!;
    const [body] = state.split('.') as [string];
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { t: string; c: string; u: string; n: string; e: number };
    expect(claims).toMatchObject({ t: scopeA.tenantId, c: scopeA.companyId, u: 'user-a' });
    expect(claims.e).toBe(NOW.getTime() + 10 * 60 * 1000);
    const pending = await repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, started.connectionId));
    expect(pending).toMatchObject({ status: 'pendente', provider: 'simulador', providerItemId: null, connectNonceSha256: createHash('sha256').update(claims.n).digest('hex') });
    expect(JSON.stringify(pending)).not.toContain(claims.n);
    expect(events.map((event) => event.action)).toEqual(['bank.connection_started']);
  });

  it('fluxo completo: retorno liga a conexão (consentimento guardado), 2 contas (existente + nova) e a sincronização importa sem duplicar', async () => {
    const { service, repository, statementsRepository, events, actor } = setup();
    const { started, approval, state, code } = await authorize(service, actor('user-a'));
    const completed = await service.complete(actor('user-a'), scopeA, { state, code });
    expect(completed.connectionId).toBe(started.connectionId);
    expect(completed.accounts.map((account) => account.providerAccountId)).toEqual([`${approval.itemId}-cc`, `${approval.itemId}-pp`]);
    const active = await repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, started.connectionId));
    expect(active).toMatchObject({
      status: 'ativa', providerItemId: approval.itemId, institutionName: 'Banco Simulado S.A.', connectNonceSha256: null,
      consentGrantedAt: NOW.toISOString(), consentGrantedBy: 'user-a', consentExpiresAt: new Date(NOW.getTime() + 365 * 86_400_000).toISOString(),
    });
    expect(active!.providerAccounts).toHaveLength(2);
    expect(JSON.stringify(active!.providerAccounts)).not.toMatch(/balance/u);

    await service.linkAccounts(actor('user-a'), scopeA, { connectionId: started.connectionId, links: [
      { providerAccountId: `${approval.itemId}-cc`, bankAccountId: ACCOUNT_A },
      { providerAccountId: `${approval.itemId}-pp`, bankAccountId: 'nova' },
    ], visibleAccounts: 'all', canCreateAccounts: true });
    const linked = await repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, started.connectionId));
    expect(linked!.accounts).toHaveLength(2);
    const newAccount = linked!.accounts.find((account) => account.providerAccountId.endsWith('-pp'))!.bankAccountId;
    expect(newAccount).not.toBe(ACCOUNT_A);

    const first = await service.sync(scopeA, started.connectionId, { actor: actor('user-a') });
    expect(first).toEqual({ inserted: 4, duplicates: 0, probableDuplicates: 0 });
    // Incremental: a 2ª só olha desde o cursor (menos 3 dias); com a janela inteira de novo, nada duplica.
    const second = await service.sync(scopeA, started.connectionId, { actor: actor('user-a') });
    expect(second).toEqual({ inserted: 0, duplicates: 0, probableDuplicates: 0 });
    expect(simulator.requests.filter((request) => request.path.endsWith('/transactions')).at(-1)?.query.fromDate).toBe('2027-01-28');
    const full = await service.sync(scopeA, started.connectionId, { actor: actor('user-a'), from: '2026-11-01' });
    expect(full).toEqual({ inserted: 0, duplicates: 4, probableDuplicates: 0 });
    const lines = await statementsRepository.transaction(scopeA, (tx) => statementsRepository.listTransactions(tx, scopeA, { bankAccountIds: 'all', page: 1, pageSize: 50 }));
    expect(lines.total).toBe(4);
    expect(lines.items.every((line) => line.bankAccountId === ACCOUNT_A && line.connectionId === started.connectionId && line.dedupeKey.startsWith('provider:'))).toBe(true);
    const synced = await repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, started.connectionId));
    expect(synced).toMatchObject({ status: 'ativa', lastSyncAt: NOW.toISOString(), lastSuccessAt: NOW.toISOString(), lastErrorCode: null });
    expect(synced!.syncCursor).toEqual({ [`${approval.itemId}-cc`]: '2027-01-31', [`${approval.itemId}-pp`]: '2027-01-31' });
    expect(events.map((event) => event.action)).toEqual(['bank.connection_started', 'bank.connection_authorized', 'bank.connection_accounts_linked', 'bank.connection_synced', 'bank.connection_synced', 'bank.connection_synced']);
    expect(JSON.stringify(events)).not.toMatch(/PIX RECEBIDO|CLIENTE SINTETICO|11222333000181/u);
  });

  it('state adulterado, vencido, de outra empresa ou de outra pessoa → 403 CONNECT_STATE_INVALID / sessão; nada ligado', async () => {
    const { service, repository, actor } = setup();
    const { started, state, code } = await authorize(service, actor('user-a'));
    const [body, signature] = state.split('.') as [string, string];
    const forgedBody = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString('utf8')), c: scopeB.companyId })).toString('base64url');
    expect(await errorOf(service.complete(actor('user-a'), scopeB, { state: `${forgedBody}.${signature}`, code }))).toMatchObject({ code: 'CONNECT_STATE_INVALID', statusCode: 403 });
    // Sessão de outra empresa com o state certo (empresa do state ≠ da sessão).
    expect(await errorOf(service.complete(actor('user-a'), scopeB, { state, code }))).toMatchObject({ code: 'BANK_CONNECTION_SESSION_MISMATCH', statusCode: 403 });
    // Outra pessoa da mesma empresa.
    expect(await errorOf(service.complete(actor('user-outro'), scopeA, { state, code }))).toMatchObject({ code: 'BANK_CONNECTION_SESSION_MISMATCH', statusCode: 403 });
    // Vencido (11 minutos depois).
    const late = setup({ now: () => new Date(NOW.getTime() + 11 * 60 * 1000) });
    expect(await errorOf(late.service.complete(actor('user-a'), scopeA, { state, code }))).toMatchObject({ code: 'CONNECT_STATE_INVALID', statusCode: 403 });
    // Assinado com a chave certa, mas sem conexão pendente com esse nonce (outra instância).
    const stranger = signConnectState({ ...scopeA, userId: 'user-a', nonce: 'nonce-que-nao-existe-123', expiresAt: NOW.getTime() + 60_000 }, connectStateKey(SECRET));
    expect(await errorOf(service.complete(actor('user-a'), scopeA, { state: stranger, code }))).toMatchObject({ code: 'CONNECT_STATE_INVALID', statusCode: 403 });
    const still = await repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, started.connectionId));
    expect(still).toMatchObject({ status: 'pendente', providerItemId: null, accounts: [] });
    // O dono certo conclui; usar o mesmo state de novo → 403 (uso único).
    await service.complete(actor('user-a'), scopeA, { state, code });
    expect(await errorOf(service.complete(actor('user-a'), scopeA, { state, code }))).toMatchObject({ code: 'CONNECT_STATE_INVALID', statusCode: 403 });
  });

  it('ligar contas: conta de outra empresa → 404; conta fora do escopo → 404; "nova" sem ver todas as contas → 403; conta do provedor estranha → 422; conta já ligada → 409', async () => {
    const { service, actor } = setup();
    const { approval, state, code, started } = await authorize(service, actor('user-a'));
    await service.complete(actor('user-a'), scopeA, { state, code });
    const link = (bankAccountId: string, providerAccountId = `${approval.itemId}-cc`, visibleAccounts: 'all' | string[] = 'all', canCreateAccounts = true) =>
      service.linkAccounts(actor('user-a'), scopeA, { connectionId: started.connectionId, links: [{ providerAccountId, bankAccountId }], visibleAccounts, canCreateAccounts });
    expect(await errorOf(link(ACCOUNT_B))).toMatchObject({ code: 'FINANCE_BANK_ACCOUNT_NOT_FOUND', statusCode: 404 });
    expect(await errorOf(link(ACCOUNT_A, undefined, [ACCOUNT_A2]))).toMatchObject({ code: 'FINANCE_BANK_ACCOUNT_NOT_FOUND', statusCode: 404 });
    expect(await errorOf(link('nova', undefined, [ACCOUNT_A]))).toMatchObject({ code: 'BANK_CONNECTION_NEW_ACCOUNT_SCOPE', statusCode: 403 });
    expect(await errorOf(link('nova', undefined, 'all', false))).toMatchObject({ code: 'ACCESS_ACTION_DENIED', statusCode: 403 });
    expect(await errorOf(link(ACCOUNT_A, 'conta-de-outro-item'))).toMatchObject({ code: 'BANK_CONNECTION_ACCOUNT_UNKNOWN', statusCode: 422 });
    await link(ACCOUNT_A);
    // A mesma conta do cadastro em outra conta do provedor (ou em outra conexão) → 409.
    expect(await errorOf(link(ACCOUNT_A, `${approval.itemId}-pp`))).toMatchObject({ code: 'BANK_CONNECTION_ACCOUNT_IN_USE', statusCode: 409 });
    // Repetir a mesma ligação não muda nada.
    await link(ACCOUNT_A);
  });

  it('consentimento vencido no banco → conexão "expirada" com "Reconecte"; a rotina não tenta mais até reconectar', async () => {
    const { service, repository, actor } = setup();
    const { approval, state, code, started } = await authorize(service, actor('user-a'));
    await service.complete(actor('user-a'), scopeA, { state, code });
    await service.linkAccounts(actor('user-a'), scopeA, { connectionId: started.connectionId, links: [{ providerAccountId: `${approval.itemId}-cc`, bankAccountId: ACCOUNT_A }], visibleAccounts: 'all', canCreateAccounts: false });
    await adapter.revoke(approval.itemId); // o consentimento cai do lado do banco
    const error = await errorOf(service.sync(scopeA, started.connectionId, { actor: actor('user-a') }));
    expect(error).toMatchObject({ code: 'BANKING_CONSENT_EXPIRED', statusCode: 409 });
    expect(error.message).toMatch(/Reconecte/u);
    const expired = await repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, started.connectionId));
    expect(expired).toMatchObject({ status: 'expirada', lastErrorCode: 'BANKING_CONSENT_EXPIRED', lastErrorAt: NOW.toISOString() });
    const [view] = await service.list(scopeA);
    expect(view).toMatchObject({ status: 'expirada', nextAction: expect.stringMatching(/Reconecte o banco/u) });
    expect(await repository.transaction(scopeA, (tx) => repository.listDue(tx, scopeA, NOW.toISOString()))).toEqual([]);
    expect(await errorOf(service.sync(scopeA, started.connectionId, { actor: actor('user-a') }))).toMatchObject({ code: 'BANKING_CONSENT_EXPIRED', statusCode: 409 });
  });

  it('falha passageira do banco → conexão "erro" com o código; a próxima sincronização boa volta a "ativa"', async () => {
    let failing = true;
    const flaky = Object.create(adapter) as SimulatorBankingAdapter;
    flaky.listTransactions = async (input) => {
      if (failing) throw new BankingProviderError('BANKING_UNAVAILABLE');
      return adapter.listTransactions(input);
    };
    const { service, repository, actor } = setup({ provider: flaky });
    const { approval, state, code, started } = await authorize(service, actor('user-a'));
    await service.complete(actor('user-a'), scopeA, { state, code });
    await service.linkAccounts(actor('user-a'), scopeA, { connectionId: started.connectionId, links: [{ providerAccountId: `${approval.itemId}-cc`, bankAccountId: ACCOUNT_A }], visibleAccounts: 'all', canCreateAccounts: false });
    expect(await errorOf(service.sync(scopeA, started.connectionId, { actor: actor('user-a') }))).toMatchObject({ code: 'BANKING_UNAVAILABLE', statusCode: 503 });
    expect(await repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, started.connectionId))).toMatchObject({ status: 'erro', lastErrorCode: 'BANKING_UNAVAILABLE' });
    failing = false;
    expect(await service.sync(scopeA, started.connectionId, { actor: actor('user-a') })).toMatchObject({ inserted: 4 });
    expect(await repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, started.connectionId))).toMatchObject({ status: 'ativa', lastErrorCode: null });
  });

  it('FIX2: passou de 200 páginas → o cursor fica no dia até onde chegou (não "hoje") e a conexão fica marcada para buscar o resto', async () => {
    // Provedor sem fim: cada página traz 1 lançamento, um dia por página a partir do início pedido, e sempre há próxima.
    const endless = Object.create(adapter) as SimulatorBankingAdapter;
    const asked: Array<{ from: string; cursor?: string }> = [];
    endless.listTransactions = async (input) => {
      asked.push({ from: input.from, ...(input.cursor ? { cursor: input.cursor } : {}) });
      const page = input.cursor ? Number(input.cursor) : 0;
      const day = new Date(Date.parse(`${input.from}T12:00:00Z`) + Math.floor(page / 4) * 86_400_000).toISOString().slice(0, 10);
      return { transactions: [{ providerTxId: `sem-fim-${input.from}-${page}`, postedOn: day, amountCents: 100 + page, description: 'PIX SEM FIM', counterpartyName: null, counterpartyDocument: null }],
        nextCursor: String(page + 1) };
    };
    const { service, repository, events, actor } = setup({ provider: endless });
    const { approval, state, code, started } = await authorize(service, actor('user-a'));
    await service.complete(actor('user-a'), scopeA, { state, code });
    await service.linkAccounts(actor('user-a'), scopeA, { connectionId: started.connectionId, links: [{ providerAccountId: `${approval.itemId}-cc`, bankAccountId: ACCOUNT_A }], visibleAccounts: 'all', canCreateAccounts: false });
    const result = await service.sync(scopeA, started.connectionId, { actor: actor('user-a') });
    expect(result.inserted).toBe(SYNC_MAX_PAGES);
    expect(asked).toHaveLength(SYNC_MAX_PAGES);
    // Começo: 90 dias antes de 31/01/2027 = 02/11/2026; 200 páginas, 4 por dia → chegou em 21/12/2026.
    const after = await repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, started.connectionId));
    expect(after!.syncCursor).toEqual({ [`${approval.itemId}-cc`]: '2026-12-21' });
    expect(after!.syncRequestedAt).toBe(NOW.toISOString());
    expect(after!.lastSuccessAt).toBe(NOW.toISOString());
    expect(events.filter((event) => event.action === 'bank.connection_synced').at(-1)?.after).toMatchObject({ more: true });
    // A próxima rodada continua de lá (menos os 3 dias de sobreposição), não de hoje.
    asked.length = 0;
    await service.sync(scopeA, started.connectionId, { actor: actor('user-a') });
    expect(asked[0]!.from).toBe('2026-12-18');
  });

  it('revogar: avisa o provedor, guarda quem e quando, desliga as contas; conexão revogada não sincroniza', async () => {
    const { service, repository, events, actor } = setup();
    const { approval, state, code, started } = await authorize(service, actor('user-a'));
    await service.complete(actor('user-a'), scopeA, { state, code });
    await service.linkAccounts(actor('user-a'), scopeA, { connectionId: started.connectionId, links: [{ providerAccountId: `${approval.itemId}-cc`, bankAccountId: ACCOUNT_A }], visibleAccounts: 'all', canCreateAccounts: false });
    await service.revoke(actor('user-dono'), scopeA, started.connectionId);
    const revoked = await repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, started.connectionId));
    expect(revoked).toMatchObject({ status: 'revogada', consentRevokedAt: NOW.toISOString(), consentRevokedBy: 'user-dono', accounts: [] });
    expect(simulator.requests.some((request) => request.method === 'DELETE' && request.path === `/v1/items/${approval.itemId}`)).toBe(true);
    expect(events.at(-1)?.action).toBe('bank.connection_revoked');
    expect(await errorOf(service.sync(scopeA, started.connectionId, { actor: actor('user-a') }))).toMatchObject({ code: 'BANK_CONNECTION_NOT_ACTIVE', statusCode: 409 });
    // A conta do cadastro fica livre para outra conexão.
    const again = await authorize(service, actor('user-a'));
    await service.complete(actor('user-a'), scopeA, { state: again.state, code: again.code });
    await service.linkAccounts(actor('user-a'), scopeA, { connectionId: again.started.connectionId, links: [{ providerAccountId: `${again.approval.itemId}-cc`, bankAccountId: ACCOUNT_A }], visibleAccounts: 'all', canCreateAccounts: false });
  });

  it('empresa B não vê nem sincroniza nem revoga a conexão da A (404)', async () => {
    const { service, actor } = setup();
    const { state, code, started } = await authorize(service, actor('user-a'));
    await service.complete(actor('user-a'), scopeA, { state, code });
    expect(await service.list(scopeB)).toEqual([]);
    expect(await errorOf(service.sync(scopeB, started.connectionId, { actor: actor('user-b') }))).toMatchObject({ code: 'BANK_CONNECTION_NOT_FOUND', statusCode: 404 });
    expect(await errorOf(service.revoke(actor('user-b'), scopeB, started.connectionId))).toMatchObject({ code: 'BANK_CONNECTION_NOT_FOUND', statusCode: 404 });
  });

  it('aviso do provedor: transações novas → pede sincronização; consentimento vencendo → aviso guardado; item desconhecido → nenhum alvo', async () => {
    const { service, repository, events, actor } = setup();
    const { approval, state, code, started } = await authorize(service, actor('user-a'));
    await service.complete(actor('user-a'), scopeA, { state, code });
    const finished: string[] = [];
    const hooks = { audit: async (event: AuditEvent) => { events.push(event); }, finish: async (_tx: unknown, scope: { companyId: string }) => { finished.push(scope.companyId); } };
    const result = await service.processWebhook('simulador', { eventId: 'ev-1', type: 'transactions.created', itemId: approval.itemId, providerAccountId: null, occurredAt: NOW.toISOString() }, hooks);
    expect(result).toEqual({ targets: 1 });
    expect(finished).toEqual(['company-a']);
    expect(await repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, started.connectionId))).toMatchObject({ syncRequestedAt: NOW.toISOString() });
    await service.processWebhook('simulador', { eventId: 'ev-2', type: 'item.consent_expiring', itemId: approval.itemId, providerAccountId: null, occurredAt: NOW.toISOString() }, hooks);
    expect(await repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, started.connectionId))).toMatchObject({ consentExpiringNotifiedAt: NOW.toISOString() });
    expect(events.map((event) => event.action).slice(-2)).toEqual(['bank.connection_sync_requested', 'bank.connection_consent_expiring']);
    expect(await service.processWebhook('simulador', { eventId: 'ev-3', type: 'transactions.created', itemId: 'item-que-nao-existe', providerAccountId: null, occurredAt: NOW.toISOString() }, hooks)).toEqual({ targets: 0 });
    // Polp: o aviso traz só a conta do provedor (itemId null).
    await service.linkAccounts(actor('user-a'), scopeA, { connectionId: started.connectionId, links: [{ providerAccountId: `${approval.itemId}-cc`, bankAccountId: ACCOUNT_A }], visibleAccounts: 'all', canCreateAccounts: false });
    expect(await service.processWebhook('simulador', { eventId: 'ev-4', type: 'transactions.created', itemId: null, providerAccountId: `${approval.itemId}-cc`, occurredAt: NOW.toISOString() }, hooks)).toEqual({ targets: 1 });
  });

  it('rotina: sincroniza as conexões vencidas ou pedidas e marca o aviso de consentimento perto de vencer', async () => {
    const later = new Date(NOW.getTime() + (365 - CONSENT_EXPIRING_NOTICE_DAYS + 1) * 86_400_000);
    let clock = NOW;
    const { service, repository, events, actor } = setup({ now: () => clock });
    const { approval, state, code, started } = await authorize(service, actor('user-a'));
    await service.complete(actor('user-a'), scopeA, { state, code });
    await service.linkAccounts(actor('user-a'), scopeA, { connectionId: started.connectionId, links: [{ providerAccountId: `${approval.itemId}-cc`, bankAccountId: ACCOUNT_A }], visibleAccounts: 'all', canCreateAccounts: false });
    expect(await service.runDue(scopeA, actor('sistema:open-finance'))).toEqual({ processed: 1, failed: 0 });
    expect(await service.runDue(scopeA, actor('sistema:open-finance'))).toEqual({ processed: 0, failed: 0 }); // sincronizada agora
    clock = later;
    expect(await service.runDue(scopeA, actor('sistema:open-finance'))).toEqual({ processed: 1, failed: 0 });
    expect(await repository.transaction(scopeA, (tx) => repository.find(tx, scopeA, started.connectionId))).toMatchObject({ consentExpiringNotifiedAt: later.toISOString() });
    expect(events.filter((event) => event.action === 'bank.connection_consent_expiring')).toHaveLength(1);
  });

  it('sem provedor configurado → 503 BANKING_NOT_CONFIGURED antes de gravar', async () => {
    const { service, repository, actor } = setup({ provider: null });
    expect(await errorOf(service.start(actor('user-a'), scopeA, {}))).toMatchObject({ code: 'BANKING_NOT_CONFIGURED', statusCode: 503 });
    expect(await repository.transaction(scopeA, (tx) => repository.list(tx, scopeA))).toEqual([]);
  });

  it('rotina do worker: nome open-finance-sync a cada 5 min (dentro dos limites do runtime), roda runDue da empresa; sem provedor não faz nada', async () => {
    const { service, actor } = setup();
    const job = createOpenFinanceSyncJob(() => ({ service, actor: actor('sistema:open-finance') }));
    expect(job.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
    expect(job.name).toBe('open-finance-sync');
    expect(job.everyMs).toBe(OPEN_FINANCE_SYNC_EVERY_MS);
    expect(job.everyMs).toBeGreaterThanOrEqual(FINANCE_JOB_MIN_EVERY_MS);
    expect(job.everyMs).toBeLessThanOrEqual(FINANCE_JOB_MAX_EVERY_MS);
    const ctx = { now: NOW, scope: scopeA, database: new DatabaseService(ConfigService.fromEnv(validEnv())), logger: console, checkpoint: async () => undefined };
    expect(await job.run(ctx)).toEqual({ processed: 0, failed: 0 });
    expect(await createOpenFinanceSyncJob(() => null).run(ctx)).toEqual({ processed: 0, failed: 0 });
  });

  it('cartão de saúde "Bancos conectados": sem conexão → nao_configurado; com expirada → degradado com "Reconecte"; todas ativas → ok (sem rede)', async () => {
    const env: ProviderHealthEnv = {
      APP_PUBLIC_URL: 'http://127.0.0.1:5173', INDEX_RATES_PROVIDER: 'none', BCB_SGS_BASE_URL: 'http://127.0.0.1:1', CREDIT_PROVIDER: 'none',
      SERASA_BASE_URL: 'http://127.0.0.1:1', OPEN_FINANCE_PROVIDER: 'simulador', PAYMENT_PIX_PROVIDER: 'none', PIX_SIMULATOR_URL: 'http://127.0.0.1:1', PAYMENT_BOLETO_PROVIDER: 'none',
    };
    let rows: Array<{ status: 'ativa' | 'expirada' | 'erro' }> = [];
    const deps: ProviderHealthDeps & BankConnectionsHealthDeps = { env, now: () => NOW, bankConnections: async () => rows };
    const entry = bankConnectionsHealthEntry(deps);
    expect(entry.id).toBe('open-finance-conexoes');
    expect(await entry.mode(scopeA)).toBe('simulador');
    expect(await entry.check(scopeA)).toMatchObject({ status: 'nao_configurado' });
    rows = [{ status: 'ativa' }, { status: 'expirada' }];
    const degraded = await entry.check(scopeA);
    expect(degraded).toMatchObject({ status: 'degradado', message: expect.stringMatching(/1 de 2/u) });
    expect(entry.nextAction?.('simulador', degraded)).toMatch(/Reconecte o banco/u);
    rows = [{ status: 'ativa' }];
    expect(await entry.check(scopeA)).toMatchObject({ status: 'ok' });
    expect(await bankConnectionsHealthEntry({ env }).check(scopeA)).toMatchObject({ status: 'nao_configurado' });
  });
});
