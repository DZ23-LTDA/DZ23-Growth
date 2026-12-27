import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { buildApp } from '../api/src/app.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultCategoryId, DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { KEYED_ROUTES } from '../api/src/function-catalog/keyed-routes.js';
import { DrizzleFinanceLedgerRepository, FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/index.js';
import { DrizzleWebhookEventsRepository } from '../api/src/integrations/webhook-events/index.js';
import { DrizzleOutsideSendsRepository } from '../api/src/outside-sends/outside-sends.js';
import { ChargesService, DrizzleChargesRepository } from '../api/src/payments/charges/index.js';
import { NO_PAYMENT_CONNECTIONS } from '../api/src/payments/payment-connections.js';
import { PaymentProviderError } from '../api/src/payments/payment-provider.port.js';
import { createPaymentProviderRouter } from '../api/src/payments/payment-router.js';
import { runLeftoverSweep } from '../api/src/payments/webhooks/payment-recheck.job.js';
import { runChargeCancelRetry } from '../api/src/payments/webhooks/charge-cancel-retry.job.js';
import { DrizzlePaymentWebhookOwners, DrizzlePaymentWebhookRepository, ledgerSettlementPort, PaymentWebhookService } from '../api/src/payments/webhooks/index.js';
import { routerWebhookProviders } from '../api/src/plugins/payment-webhooks.js';
import { chargesServiceOptions } from '../api/src/plugins/payments-charges.js';
import { startPartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import { businessToday } from '../shared/src/finance.js';
import { validEnv } from './helpers/env.js';
import { createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { companyRows, seedPeopleAndPlan } from './helpers/f7-api-v1-real.js';
import { wipeTenant } from './helpers/f7-consultas-dados.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance } from 'fastify';
import type { ConnectionOperations } from '../api/src/function-catalog/confirm.service.js';
import type { DispatchPrincipal } from '../api/src/function-catalog/dispatcher.js';
import type * as KeyedRoutes from '../api/src/function-catalog/keyed-routes.js';
import type { OperationView } from '../api/src/function-catalog/outcome.service.js';
import type { FunctionCard } from '../api/src/function-catalog/types.js';
import type { ChargeContext } from '../api/src/payments/charges/index.js';
import type { PaymentProviderRouter, ResolvedPaymentProvider } from '../api/src/payments/payment-router.js';
import type { PartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F7-FILA-EXTERNA, bloco a (PEND-268, R-F7-88): o app inteiro sobre o Postgres (papel da aplicação, RLS forçado) e o adaptador do parceiro falando HTTP com o
 * simulador local, que conta o que recebeu. Fichas só do teste, dados SINTETICOS, nenhuma rede externa.
 *
 * Queda: quem mandava para de vez (a promessa nunca volta), a vez dele vence, e a rotina assume.
 *   antes     tinha a vez e não chamou o parceiro;
 *   durante   o parceiro recebeu e fez, e a resposta se perdeu;
 *   depois    a resposta chegou, e o DZ23 caiu antes de gravar.
 */
const KEYED = ['POST /api/finance/installments/:id/charges', 'POST /api/finance/charges/:id/reissue'];
vi.mock('../api/src/function-catalog/keyed-routes.js', async (original) => {
  const actual = await original<typeof KeyedRoutes>();
  return { KEYED_ROUTES: { ...actual.KEYED_ROUTES, 'POST /api/finance/installments/:id/charges': 'idempotencyKey', 'POST /api/finance/charges/:id/reissue': 'idempotencyKey' } };
});
vi.setConfig({ testTimeout: 120_000, hookTimeout: 240_000 });
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste
type Cut = 'antes' | 'durante' | 'depois';
interface Death { at: Cut; answered: boolean; method: string; onAnswer?: () => void }
const CUTS: Cut[] = ['antes', 'durante', 'depois'];
const never = () => new Promise<never>(() => undefined);

const id = z.strictObject({ id: z.uuid() });
const field = (label: string, as: string, more: object = {}) => ({ label, as, ...more });
const base = { keywords: [], foreignText: false, countItems: 'um', directory: false, since: 1, version: 1, writesOnce: true, groups: ['vender_cobrar'], area: 'financeiro', risk: 'medio', amountCents: 'sem_valor', description: 'Prova.' };
const describeIt = (summary: string) => () => ({ summary, effects: ['O provedor da cobrança recebe o pedido.'], reversible: false });
const onCharge = { input: {}, records: (input: Json) => [{ table: 'fin_charges', id: input.params.id }], preview: { kind: 'registro', route: 'GET /api/finance/charges/:id' }, sendsOut: 'o provedor da cobrança' };
const COBRAR = { ...base, key: 'financeiro.prova_cobrar', title: 'Gerar cobrança', route: KEYED[0], retry: { kind: 'chave', field: 'idempotencyKey' }, sendsOut: 'o provedor da cobrança',
  input: { params: id, body: z.strictObject({ kind: z.string(), idempotencyKey: z.string() }) }, fields: { kind: field('Tipo', 'texto'), idempotencyKey: 'servidor' }, records: (input: Json) => [{ table: 'fin_installments', id: input.params.id }],
  preview: { kind: 'registro', route: 'GET /api/finance/installments/:id/amount-due', query: z.object({ payDate: z.string() }), input: (input: Json) => ({ params: input.params, query: { payDate: '2026-12-26' } }) },
  amountCents: () => 40_000, describe: () => ({ ...describeIt('Gerar a cobrança.')(), amountCents: 40_000 }) } as unknown as FunctionCard;
const REEMITIR = { ...base, ...onCharge, key: 'financeiro.prova_reemitir', title: 'Mudar o vencimento', route: KEYED[1], retry: { kind: 'chave', field: 'idempotencyKey' },
  input: { params: id, body: z.strictObject({ dueDate: z.string(), idempotencyKey: z.string() }) }, fields: { dueDate: field('Vencimento', 'data'), idempotencyKey: 'servidor' }, describe: describeIt('Mudar o vencimento.') } as unknown as FunctionCard;
const CANCELAR = { ...base, ...onCharge, key: 'financeiro.prova_cancelar', title: 'Cancelar cobrança', route: 'POST /api/finance/charges/:id/cancel', retry: { kind: 'unica' }, risk: 'tela',
  input: { params: id, body: z.strictObject({ reason: z.string() }) }, fields: { reason: field('Motivo', 'texto') }, describe: describeIt('Cancelar a cobrança.') } as unknown as FunctionCard;
const ATUALIZAR = { ...base, ...onCharge, key: 'financeiro.prova_atualizar', title: 'Atualizar cobrança', route: 'POST /api/finance/charges/:id/refresh', retry: { kind: 'unica' }, risk: 'tela',
  input: { params: id }, noBody: true, fields: {}, describe: describeIt('Perguntar a situação.') } as unknown as FunctionCard;
const CARDS = new Map([COBRAR, REEMITIR, CANCELAR, ATUALIZAR].map((card) => [card.key, card]));

describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL'])('F7-FILA-EXTERNA: a fila da cobrança, no Postgres', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const asApp = new Client({ connectionString: process.env.TENANT_DATABASE_INTEGRATION_URL });
  const sends = new DrizzleOutsideSendsRepository();
  let database: DatabaseService;
  let app: FastifyInstance;
  let operations: ConnectionOperations;
  let simulator: PartnerSimulator;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let ana = '';
  let session = '';
  let connectionId = '';
  let customer = '';
  let account = '';
  let conversation = '';
  /** Vale para todos: o parceiro responde com este erro (antes ou depois de fazer). */
  let failure: { error: PaymentProviderError; done?: true; /** As perguntas falham também. */ asks?: true; times: number } | undefined;
  /** Roda uma vez, entre o parceiro criar e a resposta chegar ao DZ23. */
  let whileCreating: (() => Promise<unknown>) | undefined;

  const rows = (text: string, ...values: unknown[]) => companyRows(admin, A, text, ...values) as Promise<Json[]>;
  /** O provedor de verdade, com o corte de quem está chamando. */
  const routed = (real: PaymentProviderRouter, cutOf: () => Death | undefined = () => undefined): PaymentProviderRouter => {
    const wrap = (resolved: ResolvedPaymentProvider): ResolvedPaymentProvider => ({ ...resolved, provider: new Proxy(resolved.provider, { get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== 'function') return value;
      const call = value.bind(target) as (...args: unknown[]) => Promise<unknown>;
      const asks = name === 'getCharge' || name === 'findCharge';
      if (name !== 'createCharge' && name !== 'cancelCharge' && !asks) return call;
      return async (...args: unknown[]) => {
        const cut = cutOf();
        const mine = cut && cut.method === name && !cut.answered ? cut : undefined;
        if (mine?.at === 'antes') return never();
        const fail = failure && failure.times > 0 && (!asks || failure.asks) ? failure : undefined;
        if (fail) fail.times -= 1;
        if (fail && !fail.done) throw fail.error;
        const answer = await call(...args);
        if (fail) throw fail.error;
        if (name === 'createCharge' && whileCreating) {
          const work = whileCreating;
          whileCreating = undefined;
          await work();
        }
        if (mine?.at === 'durante') return never();
        if (mine) {
          mine.answered = true;
          mine.onAnswer?.();
        }
        return answer;
      };
    } }) });
    return new Proxy(real, { get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== 'function') return value;
      const call = value.bind(target) as (...args: unknown[]) => Promise<unknown>;
      return name === 'resolve' || name === 'resolveByKey' ? async (...args: unknown[]) => wrap(await call(...args) as ResolvedPaymentProvider) : call;
    } });
  };
  let router: PaymentProviderRouter;
  /** O mesmo corte, para uma rota chamada por HTTP. */
  let appDeath: Death | undefined;
  /** Um processo do DZ23. Com `cut`, ele morre naquele ponto da chamada `method`. `minutes`: quanto o relógio dele está adiantado (ou, negativo, atrasado). */
  const processOf = (at?: Cut, method = 'createCharge', minutes = 0) => {
    const cut = at ? { at, answered: false, method } : undefined;
    const options = chargesServiceOptions(app, { router: routed(router, () => cut) });
    const { backend } = options;
    return new ChargesService<unknown>({ ...options, now: () => new Date(Date.now() + minutes * 60_000), backend: { ...backend, repository: backend.repository, publicScope: backend.publicScope, transaction: (scope, work) => (cut?.answered ? never() : backend.transaction(scope, work)) } });
  };
  const trail: Json[] = [];
  const audit: ChargeContext['audit'] = async (event) => { trail.push(event); };
  const person = (): ChargeContext => ({ actorId: ana, audit, authorize: () => undefined });
  const routine = (service = processOf()) => service.sendDue(A, { audit, checkpoint: async () => undefined, limit: 20 });
  /** Deixa o processo parar onde foi cortado e vence a vez dele. */
  const dies = async (work: Promise<unknown>) => {
    let ended = false;
    void work.then(() => { ended = true; }, () => { ended = true; });
    await new Promise((resolve) => { setTimeout(resolve, 1_200); });
    expect(ended, 'o processo cortado não podia terminar').toBe(false);
    expect((await rows("UPDATE public.outside_sends SET lease_until = now() - interval '1 second' WHERE state = 'enviando' AND company_id = $1 RETURNING id", A.companyId)).length).toBe(1);
  };
  const received = (method: string) => simulator.requests.filter((request) => request.method === method && /^\/v3\/payments(?:\/[^/]+)?$/u.test(request.path)).length;
  const since = () => { const [posts, deletes] = [received('POST'), received('DELETE')]; return () => ({ criou: received('POST') - posts, cancelou: received('DELETE') - deletes }); };
  const chargesOf = (installmentId: string) => rows('SELECT id::text AS id, status, outcome_uncertain, replaces_charge_id::text AS replaces, provider_charge_id FROM public.fin_charges WHERE installment_id::text = $1 ORDER BY created_at, id', installmentId);
  const sendsOf = (recordId: string) => rows('SELECT id::text AS id, kind, state, attempts, result_code, request IS NULL AS vazio, requested_by, lease_token, operation_id::text AS operation_id FROM public.outside_sends WHERE record_id::text = $1 ORDER BY created_at', recordId);

  const screen = (method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, headers: { authorization: `Bearer ${session}` }, ...(payload ? { payload } : {}) });
  /** Entra de novo. O limite de pedidos por minuto é de cada sessão: uma por caso, e nenhum caso gasta o limite do outro. */
  const signIn = async () => {
    const opened = await app.sessions.createSession({ userId: ana, tenantId: A.tenantId, companyIds: [A.companyId], allowedBusinessUnitIds: [], role: 'tenant_owner', metadata: {}, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    session = await new SignJWT({ tenantId: A.tenantId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [A], sessionId: opened.id })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(ana).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  };
  const create = async (url: string, payload: object): Promise<Json> => {
    const answer = await screen('POST', url, { idempotencyKey: `fila-${randomUUID()}`, ...payload });
    expect(answer.statusCode, `${url}: ${answer.body}`).toBeLessThan(300);
    return answer.json().data;
  };
  const installment = async (): Promise<string> => {
    await create('/api/finance/documents', { direction: 'receber', partyId: customer, description: 'Título SINTETICO', competenceDate: '2026-12-01', expectedBankAccountId: account, allocations: [{ categoryId: defaultCategoryId(A, 'vendas_produtos'), amountCents: 40_000 }], installments: [{ dueDate: '2027-12-20', amountCents: 40_000 }] });
    return (await rows('SELECT i.id::text AS id FROM public.fin_installments i JOIN public.fin_documents d ON d.id = i.document_id WHERE d.company_id = $1 ORDER BY d.created_at DESC LIMIT 1', A.companyId))[0].id;
  };
  const charged = async (): Promise<{ installmentId: string; chargeId: string }> => {
    const installmentId = await installment();
    const answer = await screen('POST', `/api/finance/installments/${installmentId}/charges`, { kind: 'boleto_pix', idempotencyKey: `fila-${randomUUID()}` });
    expect(answer.json().data?.charge, answer.body).toMatchObject({ status: 'ativa', sending: { state: 'enviado' } });
    return { installmentId, chargeId: answer.json().data.charge.id };
  };

  const principal = (): DispatchPrincipal => ({
    tokenId: 'token-SINTETICO', grantId: connectionId, clientId: `api-key:${connectionId}`, scopes: ['consultar', 'cadastrar', 'vender_cobrar', 'fiscal', 'financeiro', 'mensagens', 'configuracoes'].map((group) => `grupo:${group}`) as never, resource: 'http://localhost:3333/api/v1',
    expiresAt: new Date(Date.now() + 600_000), actor: { id: ana } as never, membershipContext: { ...A } as never,
  });
  const settled = (work: Promise<OperationView>): Promise<Json> => work.catch((error: { code?: string; message: string }) => ({ code: error.code, message: error.message }));
  /** A ação de uma IA, inteira: prévia, confirmação (pela conexão ou com o toque da pessoa, conforme a ficha) e rota, sob a guarda. */
  const action = async (card: FunctionCard, input: object): Promise<Json> => {
    const view = await settled(operations.prepare(principal(), card.key, input, `chave-${randomUUID()}`, { requestId: `pedido-${randomUUID()}` }));
    expect(view, JSON.stringify(view)).toMatchObject({ situacao: card.risk === 'tela' ? 'precisa_toque' : 'aguardando' });
    const { pedido, resumo, valorCents, previewHash } = view;
    if (card.risk !== 'tela') return settled(operations.confirm(principal(), { pedido, resumo, valorCents, previewHash }, { requestId: `confirma-${randomUUID()}` }));
    const answer = await screen('POST', `/api/connection-operations/${pedido}/confirm`, { resumo, valorCents, previewHash });
    return answer.json().data ?? answer.json();
  };
  const spent = async (pedido: string) => (await rows('SELECT status FROM public.connection_daily_usage WHERE operation_id::text = $1', pedido))[0]?.status;

  beforeAll(async () => {
    await admin.connect();
    await asApp.connect();
    [A, B] = (await createTenantWithCompanies(admin, 'f7-fila', 2)).scopes as [EstoqueScope, EstoqueScope];
    ({ ana } = await seedPeopleAndPlan(admin, A, B));
    simulator = await startPartnerSimulator();
    router = createPaymentProviderRouter({ connections: NO_PAYMENT_CONNECTIONS, env: { NODE_ENV: 'test', APP_PUBLIC_URL: 'https://app.dz23.test', PAYMENT_PIX_PROVIDER: 'none', PIX_SIMULATOR_URL: 'http://127.0.0.1:4630', PAYMENT_BOLETO_PROVIDER: 'simulador', PARTNER_SIMULATOR_URL: simulator.url, PAYMENT_CARD_PROVIDER: 'none' } });
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'development', DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL!, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '60000', DATABASE_STATEMENT_TIMEOUT: '30000', RATE_LIMIT_MAX: '100000' }));
    database = new DatabaseService(config);
    // As dependências de `buildApp` são por posição: o provedor das cobranças é a 43a.
    const extras: unknown[] = Array.from({ length: 41 });
    extras[40] = { router: routed(router, () => appDeath) };
    app = await (buildApp as (...args: unknown[]) => ReturnType<typeof buildApp>)(config, database, ...extras);
    const real = app.getFunctionCatalog.bind(app);
    Object.assign(app, { getFunctionCatalog: () => { const catalog = real(); return { ...catalog, get: (key: string) => CARDS.get(key) ?? catalog.get(key) }; } });
    await app.ready();
    operations = app.connectionOperations;
    await rows('SELECT dz23_private.provision_company_access_presets($1, $2)', A.tenantId, A.companyId);
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    await signIn();
    customer = (await create('/api/parties', { kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO', document: '11222333000181', email: 'cliente@sintetico.test',
      addresses: [{ kind: 'principal', street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', cityIbge: '3550308', state: 'SP', postalCode: '01001000' }] })).id;
    account = (await create('/api/finance/bank-accounts', { name: 'Banco SINTETICO', kind: 'corrente', openingDate: '2026-11-01', openingBalanceCents: 100_000 })).bankAccount.id;
    const [queue, contact] = [randomUUID(), randomUUID()];
    conversation = randomUUID();
    await rows("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name, routing_mode, max_concurrent_per_agent, timezone, active) VALUES ($1, $2, $3, 'Fila SINTETICO', 'manual', 5, 'UTC', true)", queue, A.tenantId, A.companyId);
    await rows(`INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, phone, display_name, party_id, party_link_status, party_linked_by, party_linked_at, created_at, updated_at)
      VALUES ($1, $2, $3, 'meta_whatsapp', '5511988887777', '5511988887777', 'Pessoa SINTETICA', $4, 'confirmado', $5, now(), now(), now())`, contact, A.tenantId, A.companyId, customer, ana);
    await rows(`INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, customer_name, channel, status, priority, version, unread_count, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, 'SINTETICO', 'meta_whatsapp', 'open', 'normal', 1, 0, now(), now())`, conversation, A.tenantId, A.companyId, contact, queue);
  });
  beforeEach(async () => {
    failure = undefined;
    whileCreating = undefined;
    appDeath = undefined;
    trail.length = 0;
    await signIn();
    await rows('DELETE FROM public.outside_sends WHERE company_id = $1', A.companyId);
    await rows('DELETE FROM public.function_card_incidents WHERE tenant_id = $1', A.tenantId);
    const { record } = await app.developerApiKeys.create({ ...A, actorId: ana, requestId: 'semente', name: 'Assistente SINTETICO', environment: 'production', permissions: ['sales:read', 'sales:write'], ipAllowlist: [] });
    await rows(`INSERT INTO public.connection_permissions (id, tenant_id, company_id, api_key_id, owner_id, allowed, catalog_version, created_by, updated_by) VALUES ($1, $2, $3, $1, $4, $5, 1, $4, $4)
      ON CONFLICT (id) DO UPDATE SET allowed = EXCLUDED.allowed`, record.id, A.tenantId, A.companyId, ana, ['consultar.atendimento', 'consultar.financeiro', 'vender_cobrar.atendimento', 'vender_cobrar.financeiro']);
    connectionId = record.id;
  });
  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await simulator?.close().catch(() => undefined);
    const left = A ? await wipeTenant(admin, [A, B]) : [];
    await database?.shutdown().catch(() => undefined);
    await asApp.end();
    await admin.end();
    expect(left).toEqual([]);
  });

  /* ------------------------------------------------------------------------------------ a ação de uma IA: grava e a rotina manda */

  it('IA, gerar: a rota só grava; queda antes, durante e depois do envio, e o parceiro cria uma vez', async () => {
    for (const cut of CUTS) {
      const installmentId = await installment();
      const count = since();
      const answer = await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
      expect(answer, JSON.stringify(answer)).toMatchObject({ situacao: 'concluida' });
      const [charge] = await chargesOf(installmentId);
      expect(charge, cut).toMatchObject({ status: 'criando', provider_charge_id: null });
      expect(count(), `${cut}: a ação não fala com o parceiro`).toEqual({ criou: 0, cancelou: 0 });
      expect(await sendsOf(charge.id)).toEqual([expect.objectContaining({ kind: 'cobranca_gerar', state: 'aguardando', attempts: 0, requested_by: ana, operation_id: answer.pedido })]);
      expect((await screen('GET', `/api/finance/charges/${charge.id}`)).json().data.charge).toMatchObject({ status: 'criando', sending: { action: 'gerar', state: 'enviando', code: null } });

      await dies(routine(processOf(cut)));
      await longAgo(installmentId);
      expect(await routine(), cut).toEqual({ processed: 1, failed: 0, errors: [] });
      expect(count(), cut).toEqual({ criou: 1, cancelou: 0 });
      expect(await chargesOf(installmentId), cut).toEqual([expect.objectContaining({ id: charge.id, status: 'ativa' })]);
      expect(await sendsOf(charge.id), cut).toEqual([expect.objectContaining({ state: 'enviado', attempts: 2, vazio: true, lease_token: null })]);
      expect(await spent(answer.pedido), cut).toBe('concluida');
      expect(await routine(), `${cut}: nada mais a mandar`).toEqual({ processed: 0, failed: 0, errors: [] });
      expect(count(), cut).toEqual({ criou: 1, cancelou: 0 });
    }
  });

  it('IA, cancelar: queda antes, durante e depois, e o parceiro cancela uma vez', async () => {
    for (const cut of CUTS) {
      const { installmentId, chargeId } = await charged();
      const count = since();
      const answer = await action(CANCELAR, { params: { id: chargeId }, body: { reason: 'SINTETICO: desistiu' } });
      expect(answer, JSON.stringify(answer)).toMatchObject({ situacao: 'concluida' });
      expect(count()).toEqual({ criou: 0, cancelou: 0 });
      expect((await sendsOf(chargeId)).at(-1)).toMatchObject({ kind: 'cobranca_cancelar', state: 'aguardando', vazio: false });
      const [{ guardado }] = await rows("SELECT request::text AS guardado FROM public.outside_sends WHERE record_id::text = $1 AND kind = 'cobranca_cancelar'", chargeId);
      expect(guardado).not.toContain('desistiu');

      await dies(routine(processOf(cut, 'cancelCharge')));
      expect(await routine(), cut).toEqual({ processed: 1, failed: 0, errors: [] });
      expect(count(), cut).toEqual({ criou: 0, cancelou: 1 });
      expect(await chargesOf(installmentId)).toEqual([expect.objectContaining({ status: 'cancelada' })]);
      expect((await rows('SELECT cancel_reason, cancelled_by FROM public.fin_charges WHERE id::text = $1', chargeId))[0]).toEqual({ cancel_reason: 'SINTETICO: desistiu', cancelled_by: ana });
      expect((await sendsOf(chargeId)).at(-1)).toMatchObject({ state: 'enviado', vazio: true });
      expect(trail.filter((event) => event.action === 'charge.cancel')).toHaveLength(CUTS.indexOf(cut) + 1);
    }
  });

  it('IA, reemitir: queda antes, durante e depois do cancelamento, e ao gerar a nova; um cancelamento e uma cobrança nova', async () => {
    for (const [cut, method] of [...CUTS.map((at) => [at, 'cancelCharge'] as const), ...CUTS.map((at) => [at, 'createCharge'] as const)]) {
      const { installmentId, chargeId } = await charged();
      const count = since();
      const answer = await action(REEMITIR, { params: { id: chargeId }, body: { dueDate: '2027-12-27' } });
      expect(answer, JSON.stringify(answer)).toMatchObject({ situacao: 'concluida' });
      expect(count()).toEqual({ criou: 0, cancelou: 0 });
      expect(await chargesOf(installmentId)).toHaveLength(1);

      const name = `${method} ${cut}`;
      await dies(routine(processOf(cut, method)));
      if (method === 'createCharge') await longAgo(installmentId);
      expect(await routine(), name).toEqual({ processed: 1, failed: 0, errors: [] });
      expect(count(), name).toEqual({ criou: 1, cancelou: 1 });
      const [old, fresh, ...rest] = await chargesOf(installmentId);
      expect([old, fresh, rest], name).toEqual([expect.objectContaining({ id: chargeId, status: 'cancelada' }), expect.objectContaining({ status: 'ativa', replaces: chargeId }), []]);
    }
  });

  it('IA, atualizar: a pergunta vai para a fila; queda antes, durante e depois não cria nem cancela nada', async () => {
    for (const cut of CUTS) {
      const { chargeId } = await charged();
      const count = since();
      const asked = simulator.requests.length;
      expect(await action(ATUALIZAR, { params: { id: chargeId } })).toMatchObject({ situacao: 'concluida' });
      expect(simulator.requests.length, 'a ação não fala com o parceiro').toBe(asked);
      await dies(routine(processOf(cut, 'getCharge')));
      expect(await routine(), cut).toEqual({ processed: 1, failed: 0, errors: [] });
      expect(count(), cut).toEqual({ criou: 0, cancelou: 0 });
      expect((await sendsOf(chargeId)).at(-1)).toMatchObject({ kind: 'cobranca_consultar', state: 'enviado', attempts: 2 });
      // A pergunta não aparece como "último envio" da cobrança.
      expect((await screen('GET', `/api/finance/charges/${chargeId}`)).json().data.charge.sending).toMatchObject({ action: 'gerar', state: 'enviado' });
    }
  });

  /* ------------------------------------------------------------------------------------ a tela: a mesma fila, na hora */

  it('tela, gerar: a resposta já traz a cobrança pronta; queda antes, durante e depois, e a rotina termina sem repetir', async () => {
    for (const cut of CUTS) {
      const installmentId = await installment();
      const count = since();
      await dies(processOf(cut).create(person(), A, { installmentId, kind: 'boleto_pix', idempotencyKey: `tela-${randomUUID()}` }));
      await longAgo(installmentId);
      expect(await routine(), cut).toMatchObject({ processed: 1, failed: 0 });
      expect(count(), cut).toEqual({ criou: 1, cancelou: 0 });
      expect(await chargesOf(installmentId), cut).toEqual([expect.objectContaining({ status: 'ativa' })]);
    }
  });

  it('tela, cobrar pela conversa: a mesma fila; queda antes, durante e depois, e a rotina termina sem repetir', async () => {
    for (const cut of CUTS) {
      const installmentId = await installment();
      const count = since();
      // No corte "depois", o processo volta quando a rotina já terminou, e não pode gravar por cima.
      let comesBack: (() => void) | undefined;
      const stopBeforeSaving = () => {
        vi.spyOn(DrizzleOutsideSendsRepository.prototype, 'finish').mockImplementationOnce(() => new Promise((_resolve, reject) => { comesBack = () => { reject(new Error('queda SINTETICA')); }; }));
      };
      const panel = (await screen('GET', `/api/inbox/v2/conversations/${conversation}/panel`)).json().data;
      appDeath = { at: cut, answered: false, method: 'createCharge', onAnswer: stopBeforeSaving };
      const answer = app.inject({ method: 'POST', url: `/api/inbox/v2/conversations/${conversation}/actions/charge`, payload: { installmentId, kind: 'boleto_pix' },
        headers: { authorization: `Bearer ${session}`, 'idempotency-key': panel.actions.charge.key } });
      await dies(Promise.resolve(answer));
      appDeath = undefined;
      await longAgo(installmentId);
      expect(await routine(), cut).toMatchObject({ processed: 1, failed: 0 });
      comesBack?.();
      if (cut === 'depois') expect((await answer).statusCode).toBeGreaterThanOrEqual(500);
      expect(count(), cut).toEqual({ criou: 1, cancelou: 0 });
      const [charge, ...others] = await chargesOf(installmentId);
      expect([charge, others], cut).toEqual([expect.objectContaining({ status: 'ativa' }), []]);
      expect(await rows('SELECT kind FROM public.inbox_conversation_links WHERE target_id::text = $1', charge.id), cut).toHaveLength(1);
      vi.restoreAllMocks();
    }
  });

  it('tela, cancelar e reemitir: queda antes, durante e depois, e a rotina termina sem repetir', async () => {
    for (const cut of CUTS) {
      const first = await charged();
      let count = since();
      await dies(processOf(cut, 'cancelCharge').cancel(person(), A, { chargeId: first.chargeId, reason: 'SINTETICO' }));
      expect(await routine(), cut).toMatchObject({ processed: 1, failed: 0 });
      expect(count(), `cancelar ${cut}`).toEqual({ criou: 0, cancelou: 1 });

      const second = await charged();
      count = since();
      await dies(processOf(cut, 'cancelCharge').reissue(person(), A, { chargeId: second.chargeId, dueDate: '2027-12-27', idempotencyKey: `tela-${randomUUID()}` }));
      expect(await routine(), cut).toMatchObject({ processed: 1, failed: 0 });
      expect(count(), `reemitir ${cut}`).toEqual({ criou: 1, cancelou: 1 });
      expect((await chargesOf(second.installmentId)).map(({ status }) => status)).toEqual(['cancelada', 'ativa']);
    }
  });

  it('a mesma vez para os dois: com a tela enviando, a rotina e um segundo clique não mandam', async () => {
    const installmentId = await installment();
    const count = since();
    const key = `tela-${randomUUID()}`;
    const input = { installmentId, kind: 'boleto_pix', idempotencyKey: key } as const;
    const slow = processOf('durante').create(person(), A, input);
    void slow.catch(() => undefined);
    await vi.waitFor(() => { expect(count().criou).toBe(1); }, { timeout: 10_000 });
    expect(await routine()).toEqual({ processed: 0, failed: 0, errors: [] });
    expect(await processOf().create(person(), A, input).then(({ charge }) => charge.status, (error: { code: string }) => error.code)).toMatch(/^(?:criando|CHARGE_CREATION_IN_PROGRESS)$/u);
    expect(count()).toEqual({ criou: 1, cancelou: 0 });
  });

  it('duas rotinas ao mesmo tempo: cada envio sai uma vez', async () => {
    const ids = [await installment(), await installment(), await installment()];
    for (const installmentId of ids) await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    const count = since();
    const reports = await Promise.all([routine(), routine(), routine()]);
    expect(reports.reduce((sum, report) => sum + report.processed, 0)).toBe(3);
    expect(count()).toEqual({ criou: 3, cancelou: 0 });
  });

  /* ------------------------------------------------------------------------------------ falha, dúvida e limite */

  it('o parceiro recusa: não saiu, vira pendência de quem pediu, e o limite da conexão volta', async () => {
    const installmentId = await installment();
    const answer = await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    expect(await spent(answer.pedido)).toBe('concluida');
    failure = { error: new PaymentProviderError('PAYMENT_PROVIDER_REJECTED', 422, 'O parceiro recusou: SINTETICO.'), times: 1 };
    expect(await routine()).toEqual({ processed: 0, failed: 1, errors: ['PAYMENT_PROVIDER_REJECTED'] });
    const [charge] = await chargesOf(installmentId);
    expect(charge).toMatchObject({ status: 'falhou', outcome_uncertain: false });
    expect(await spent(answer.pedido)).toBe('devolvida');
    const listed = (await screen('GET', `/api/finance/charges?installmentId=${installmentId}`)).json().data.items;
    expect(listed).toEqual([expect.objectContaining({ needsAction: true, sending: expect.objectContaining({ action: 'gerar', state: 'nao_saiu', code: 'PAYMENT_PROVIDER_REJECTED', responsibleId: ana }) })]);
    expect(await routine()).toEqual({ processed: 0, failed: 0, errors: [] });

    // Cobrou de novo e deu certo: a pendência some.
    expect((await screen('POST', `/api/finance/installments/${installmentId}/charges`, { kind: 'boleto_pix', idempotencyKey: `fila-${randomUUID()}` })).json().data.charge.status).toBe('ativa');
    expect((await screen('GET', `/api/finance/charges?installmentId=${installmentId}`)).json().data.items.map((item: Json) => item.needsAction)).toEqual([false, false]);
  });

  it('sem resposta ao gerar: incerto, o valor continua reservado, e gerar de novo reconhece a que já existe', async () => {
    const installmentId = await installment();
    const count = since();
    const answer = await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    failure = { error: new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'Sem resposta.'), done: true, times: 1 };
    expect(await routine()).toMatchObject({ processed: 0, failed: 1 });
    const [charge] = await chargesOf(installmentId);
    expect(charge).toMatchObject({ status: 'falhou', outcome_uncertain: true });
    expect(await sendsOf(charge.id)).toEqual([expect.objectContaining({ state: 'incerto', vazio: true })]);
    expect(await spent(answer.pedido)).toBe('concluida');
    await screen('POST', `/api/finance/installments/${installmentId}/charges`, { kind: 'boleto_pix', idempotencyKey: `fila-${randomUUID()}` });
    expect((await chargesOf(installmentId)).filter(({ status }) => status === 'ativa')).toHaveLength(1);
    // Nunca duas abertas no parceiro: o que ele criou e ninguém viu foi achado antes de criar outra.
    expect(count().criou - count().cancelou).toBe(1);
  });

  it('sem resposta ao cancelar: a tela mostra o erro, a rotina pergunta antes de repetir, e o limite só volta se nada saiu', async () => {
    const { chargeId } = await charged();
    const count = since();
    failure = { error: new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'Sem resposta.'), done: true, times: 1 };
    const answer = await screen('POST', `/api/finance/charges/${chargeId}/cancel`, { reason: 'SINTETICO' });
    expect(answer.statusCode, answer.body).toBe(503);
    expect((await sendsOf(chargeId)).at(-1)).toMatchObject({ state: 'aguardando', attempts: 1, vazio: false, result_code: 'PAYMENT_PROVIDER_UNAVAILABLE' });
    expect((await screen('GET', `/api/finance/charges/${chargeId}`)).json().data.charge).toMatchObject({ status: 'ativa', sending: { action: 'cancelar', state: 'enviando' } });
    expect(await routine(), 'ainda não é hora').toEqual({ processed: 0, failed: 0, errors: [] });
    await rows("UPDATE public.outside_sends SET next_attempt_at = now() WHERE state = 'aguardando' AND company_id = $1", A.companyId);
    expect(await routine()).toEqual({ processed: 1, failed: 0, errors: [] });
    expect(count()).toEqual({ criou: 0, cancelou: 1 });
    expect((await chargesOf((await rows('SELECT installment_id::text AS id FROM public.fin_charges WHERE id::text = $1', chargeId))[0].id))[0].status).toBe('cancelada');
  });

  it('cancelamento sem resposta seis vezes: vira pendência, sem nunca dizer que cancelou', async () => {
    const { chargeId } = await charged();
    await action(CANCELAR, { params: { id: chargeId }, body: { reason: 'SINTETICO' } });
    failure = { error: new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'Sem resposta.'), times: 99 };
    for (let round = 1; round <= 6; round += 1) {
      expect(await routine()).toMatchObject({ processed: 0, failed: 1 });
      await rows("UPDATE public.outside_sends SET next_attempt_at = now() WHERE state = 'aguardando' AND company_id = $1", A.companyId);
    }
    expect(await routine()).toEqual({ processed: 0, failed: 0, errors: [] });
    expect((await sendsOf(chargeId)).at(-1)).toMatchObject({ state: 'incerto', attempts: 6, vazio: true });
    const [item] = (await screen('GET', '/api/finance/charges')).json().data.items.filter((found: Json) => found.id === chargeId);
    expect(item).toMatchObject({ status: 'ativa', needsAction: true, sending: { action: 'cancelar', state: 'incerto', responsibleId: ana } });
  });

  it('quem voltou depois de perder a vez não grava por cima de quem assumiu', async () => {
    const installmentId = await installment();
    await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    const [{ id: sendId }] = await rows("SELECT id::text AS id FROM public.outside_sends WHERE state = 'aguardando' AND company_id = $1", A.companyId);
    const old = (await database.withTenantScope(A, (tx) => sends.claim(tx, A, sendId, ['cobranca_gerar'])))!;
    await rows("UPDATE public.outside_sends SET lease_until = now() - interval '1 second' WHERE id::text = $1", sendId);
    expect(await database.withTenantScope(A, (tx) => sends.finish(tx, A, old, { state: 'nao_saiu', code: 'ATRASADO' })), 'vez vencida').toBe(false);
    await longAgo(installmentId);
    expect(await routine()).toMatchObject({ processed: 1 });
    expect(await database.withTenantScope(A, (tx) => sends.finish(tx, A, old, { state: 'nao_saiu', code: 'ATRASADO' })), 'vez de outro').toBe(false);
    expect((await sendsOf((await chargesOf(installmentId))[0].id))[0]).toMatchObject({ state: 'enviado', result_code: null });
  });

  /* ------------------------------------------------------------------------------------ o que pode ter saído uma vez nunca vira "não saiu" (R-F7-89) */

  const refused = () => new PaymentProviderError('PAYMENT_PROVIDER_AUTH', 502, 'Chave recusada SINTETICA.');
  const again = (installmentId: string) => screen('POST', `/api/finance/installments/${installmentId}/charges`, { kind: 'boleto_pix', idempotencyKey: `fila-${randomUUID()}` });
  /** Muda uma linha por fora das guardas: o tempo que passou, ou uma mudança que não vem desta tela. Numa transação só: para os outros testes a guarda nunca sai. */
  const force = async (table: 'fin_charges' | 'fin_installments', text: string, recordId: string) => {
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId]);
      await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      expect((await admin.query(text, [recordId])).rowCount).toBe(1);
      await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  };
  /** O último pedido desta parcela saiu há mais de 10 minutos, e a hora de conferir chegou. */
  const longAgo = async (installmentId: string) => {
    await force('fin_charges', `UPDATE public.fin_charges SET attempted_at = now() - interval '11 minutes'
      WHERE id = (SELECT id FROM public.fin_charges WHERE installment_id::text = $1 ORDER BY created_at DESC, id LIMIT 1)`, installmentId);
    await rows("UPDATE public.outside_sends SET next_attempt_at = now() WHERE state = 'aguardando' AND company_id = $1", A.companyId);
  };
  const settle = async (installmentId: string, principalCents?: number) => {
    const answer = await screen('POST', `/api/finance/installments/${installmentId}/settle`, { paidOn: businessToday(), bankAccountId: account, method: 'pix', ...(principalCents ? { principalCents } : {}), idempotencyKey: `baixa-${randomUUID()}` });
    expect(answer.statusCode, answer.body).toBeLessThan(300);
  };
  const giveUp = (installmentId: string) => screen('POST', '/api/finance/installments/cancel', { installmentIds: [installmentId], reason: 'SINTETICO: desistiu' });
  const listed = async (installmentId: string): Promise<Json[]> => (await screen('GET', `/api/finance/charges?installmentId=${installmentId}`)).json().data.items;

  it('gerar: caiu com a cobrança já criada lá, e a repetição é recusada: fica incerto, o limite não volta e nenhuma outra sai', async () => {
    for (const cut of ['durante', 'depois'] as const) {
      const installmentId = await installment();
      const count = since();
      const answer = await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
      await dies(routine(processOf(cut)));
      await longAgo(installmentId);
      failure = { error: refused(), asks: true, times: 99 };
      expect(await routine(), cut).toEqual({ processed: 0, failed: 1, errors: ['PAYMENT_PROVIDER_AUTH'] });
      const [charge] = await chargesOf(installmentId);
      expect(charge, cut).toMatchObject({ status: 'falhou', outcome_uncertain: true });
      expect(await sendsOf(charge.id), cut).toEqual([expect.objectContaining({ state: 'incerto', attempts: 2 })]);
      expect(await spent(answer.pedido), cut).toBe('concluida');
      // A chave continua recusada: a pessoa pede outra, e nada novo nasce. A recusa não prova que a primeira não existe.
      const second = await again(installmentId);
      expect([second.statusCode, second.json().error?.code], second.body).toEqual([503, 'CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED']);
      expect(count(), cut).toEqual({ criou: 1, cancelou: 0 });
      expect((await chargesOf(installmentId))[0]).toMatchObject({ outcome_uncertain: true });
      // O parceiro voltou a responder: a primeira é achada e cancelada antes de a outra nascer.
      failure = undefined;
      expect((await again(installmentId)).json().data?.charge?.status, cut).toBe('ativa');
      expect(count(), cut).toEqual({ criou: 2, cancelou: 1 });
    }
  });

  it('gerar: recusada na repetição, mas o parceiro diz que a cobrança existe: vale a que ele criou', async () => {
    const installmentId = await installment();
    const count = since();
    const answer = await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    await dies(routine(processOf('depois')));
    await longAgo(installmentId);
    failure = { error: refused(), times: 1 };
    expect(await routine()).toEqual({ processed: 1, failed: 0, errors: [] });
    expect(await chargesOf(installmentId)).toEqual([expect.objectContaining({ status: 'ativa', provider_charge_id: expect.any(String) })]);
    expect([count(), await spent(answer.pedido)]).toEqual([{ criou: 1, cancelou: 0 }, 'concluida']);
  });

  it('gerar: recusada na repetição, e o parceiro diz que ela não existe: aí sim não saiu, e o limite volta', async () => {
    const installmentId = await installment();
    const answer = await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    await dies(routine(processOf('antes')));
    await longAgo(installmentId);
    failure = { error: refused(), times: 1 };
    expect(await routine()).toMatchObject({ processed: 0, failed: 1 });
    const [charge] = await chargesOf(installmentId);
    expect(charge).toMatchObject({ status: 'falhou', outcome_uncertain: false });
    expect((await sendsOf(charge.id))[0]).toMatchObject({ state: 'nao_saiu' });
    expect(await spent(answer.pedido)).toBe('devolvida');
  });

  it('tela, gerar: igual, com a queda no meio; conferir no banco desfaz a dúvida', async () => {
    const installmentId = await installment();
    const count = since();
    await dies(processOf('durante').create(person(), A, { installmentId, kind: 'boleto_pix', idempotencyKey: `tela-${randomUUID()}` }));
    await longAgo(installmentId);
    failure = { error: refused(), asks: true, times: 2 };
    await routine();
    const [charge] = await chargesOf(installmentId);
    expect(charge).toMatchObject({ status: 'falhou', outcome_uncertain: true });
    failure = undefined;
    // "Conferir no banco": a tentativa existia, é cancelada lá, e a pessoa decide gerar de novo.
    const checked = (await screen('POST', `/api/finance/charges/${charge.id}/refresh`)).json().data.charge;
    expect(checked).toMatchObject({ status: 'falhou', outcomeUncertain: false });
    expect(count()).toEqual({ criou: 1, cancelou: 1 });
    expect(await listed(installmentId)).toEqual([expect.objectContaining({ needsAction: true, sending: expect.objectContaining({ action: 'gerar', state: 'nao_saiu' }) })]);
    expect((await again(installmentId)).json().data.charge.status).toBe('ativa');
  });

  it('cancelar: sem resposta antes, recusado agora e sem como perguntar: incerto, nunca "não saiu"', async () => {
    const { chargeId } = await charged();
    await action(CANCELAR, { params: { id: chargeId }, body: { reason: 'SINTETICO' } });
    failure = { error: new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'Sem resposta.'), done: true, times: 1 };
    await routine();
    await rows("UPDATE public.outside_sends SET next_attempt_at = now() WHERE state = 'aguardando' AND company_id = $1", A.companyId);
    failure = { error: refused(), asks: true, times: 99 };
    await routine();
    expect((await sendsOf(chargeId)).at(-1)).toMatchObject({ state: 'incerto', attempts: 2 });
  });

  it('cancelar: cancelada lá sem ninguém saber, e a pessoa cancela de novo com o parceiro recusando: vale a situação de lá', async () => {
    const { installmentId, chargeId } = await charged();
    failure = { error: new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'SINTETICO'), done: true, times: 1 };
    await screen('POST', `/api/finance/charges/${chargeId}/cancel`, { reason: 'SINTETICO' });
    const expire = async () => {
      await rows("UPDATE public.outside_sends SET created_at = now() - interval '8 days' WHERE state = 'aguardando' AND company_id = $1", A.companyId);
      await database.withTenantScope(A, (tx) => sends.purge(tx, A, 90, 100));
    };
    await expire();
    const gone = () => new PaymentProviderError('PAYMENT_PROVIDER_REJECTED', 404, 'Não encontrada SINTETICO');
    // Nem a pergunta passa: houve dúvida antes, então segue sem confirmação. Nunca "continua valendo".
    failure = { error: gone(), asks: true, times: 2 };
    await screen('POST', `/api/finance/charges/${chargeId}/cancel`, { reason: 'SINTETICO' });
    expect((await listed(installmentId))[0]).toMatchObject({ status: 'ativa', needsAction: true, sending: { action: 'cancelar', state: 'incerto' } });
    failure = { error: gone(), times: 1 };
    const answer = await screen('POST', `/api/finance/charges/${chargeId}/cancel`, { reason: 'SINTETICO' });
    expect(answer.statusCode, answer.body).toBe(200);
    expect((await listed(installmentId))[0]).toMatchObject({ status: 'cancelada', needsAction: false });
  });

  it('cancelar: na volta, o parceiro diz que a cobrança foi paga: não cancela', async () => {
    const { chargeId } = await charged();
    const count = since();
    await dies(processOf('antes', 'cancelCharge').cancel(person(), A, { chargeId, reason: 'SINTETICO' }));
    const [{ pid }] = await rows('SELECT provider_charge_id AS pid FROM public.fin_charges WHERE id::text = $1', chargeId);
    await fetch(`${simulator.url}/__sim/boletos/${pid}/pagar`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(await routine()).toEqual({ processed: 0, failed: 1, errors: ['CHARGE_ALREADY_PAID'] });
    expect(count()).toEqual({ criou: 0, cancelou: 0 });
    expect((await sendsOf(chargeId)).at(-1)).toMatchObject({ state: 'nao_saiu', result_code: 'CHARGE_ALREADY_PAID' });
  });

  it('reemitir por IA: a antiga foi cancelada lá e a nova não pode mais: algo saiu, e o limite não volta', async () => {
    const { installmentId, chargeId } = await charged();
    const count = since();
    const answer = await action(REEMITIR, { params: { id: chargeId }, body: { dueDate: '2027-12-27' } });
    await settle(installmentId);
    expect(await routine()).toEqual({ processed: 0, failed: 1, errors: ['INSTALLMENT_NOT_CHARGEABLE'] });
    expect(count()).toEqual({ criou: 0, cancelou: 1 });
    expect(await spent(answer.pedido)).toBe('concluida');
    expect((await listed(installmentId))[0]).toMatchObject({ status: 'cancelada', sending: { action: 'reemitir', state: 'nao_saiu', code: 'INSTALLMENT_NOT_CHARGEABLE' } });
  });

  /* ------------------------------------------------------------------------------------ a parcela mudou entre o pedido e o envio */

  it('paga, cancelada ou baixada em parte com a cobrança na fila: não sai nada, quem pediu fica sabendo, e o limite volta', async () => {
    for (const [change, code] of [['paga', 'INSTALLMENT_NOT_CHARGEABLE'], ['cancelada', 'INSTALLMENT_NOT_CHARGEABLE'], ['parcial', 'INSTALLMENT_CHANGED']] as const) {
      const installmentId = await installment();
      const count = since();
      const answer = await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
      if (change === 'cancelada') {
        // A resposta de quem cancelou a parcela já diz o que houve com a cobrança que estava na fila.
        const cancelled = await giveUp(installmentId);
        expect(cancelled.json().data.charges, cancelled.body).toEqual([expect.objectContaining({ installmentId, status: 'encerrada', chargeId: expect.any(String) })]);
      } else {
        await settle(installmentId, change === 'parcial' ? 30_000 : undefined);
        expect(await routine(), change).toEqual({ processed: 0, failed: 1, errors: [code] });
      }
      expect(await routine(), change).toEqual({ processed: 0, failed: 0, errors: [] });
      expect(count(), change).toEqual({ criou: 0, cancelou: 0 });
      expect(await listed(installmentId), change).toEqual([expect.objectContaining({ status: 'falhou', outcomeUncertain: false, needsAction: change === 'parcial',
        sending: expect.objectContaining({ action: 'gerar', state: 'nao_saiu', code, responsibleId: ana }) })]);
      expect(await spent(answer.pedido), change).toBe('devolvida');
      if (change !== 'parcial') continue;
      expect((await again(installmentId)).json().data.charge).toMatchObject({ status: 'ativa', amountCents: 10_000 });
    }
  });

  it('a parcela mudou, e o primeiro envio caiu no meio: nada novo nasce; o que já existia lá é cancelado', async () => {
    for (const cut of CUTS) {
      const installmentId = await installment();
      const count = since();
      const answer = await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
      await dies(routine(processOf(cut)));
      await longAgo(installmentId);
      await settle(installmentId);
      await routine();
      expect(count(), cut).toEqual(cut === 'antes' ? { criou: 0, cancelou: 0 } : { criou: 1, cancelou: 1 });
      expect((await chargesOf(installmentId))[0].status, cut).toBe(cut === 'antes' ? 'falhou' : 'cancelada');
      expect(await spent(answer.pedido), cut).toBe(cut === 'antes' ? 'devolvida' : 'concluida');
    }
  });

  it('a parcela foi paga e ninguém sabe se a cobrança saiu: segue como pendência até conferir no banco', async () => {
    const installmentId = await installment();
    const count = since();
    const answer = await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    await dies(routine(processOf('depois')));
    await settle(installmentId);
    failure = { error: refused(), asks: true, times: 1 };
    await routine();
    const [item] = await listed(installmentId);
    expect(item).toMatchObject({ status: 'falhou', outcomeUncertain: true, needsAction: true, sending: { action: 'gerar', state: 'incerto', code: 'CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED' } });
    expect(await spent(answer.pedido)).toBe('concluida');
    failure = undefined;
    expect((await screen('POST', `/api/finance/charges/${item.id}/refresh`)).statusCode).toBe(200);
    expect(count()).toEqual({ criou: 1, cancelou: 1 });
    expect((await listed(installmentId))[0]).toMatchObject({ outcomeUncertain: false, needsAction: false });
  });

  it('a baixa entra enquanto o parceiro cria: a cobrança que saiu é cancelada, com o motivo', async () => {
    for (const change of ['paga', 'parcial', 'cancelada'] as const) {
      const installmentId = await installment();
      const count = since();
      let warned: Json;
      whileCreating = async () => {
        if (change === 'cancelada') warned = (await giveUp(installmentId)).json().data.charges;
        else await settle(installmentId, change === 'parcial' ? 30_000 : undefined);
      };
      await processOf().create(person(), A, { installmentId, kind: 'boleto_pix', idempotencyKey: `tela-${randomUUID()}` });
      if (change === 'cancelada') expect(warned).toEqual([expect.objectContaining({ installmentId, code: 'CHARGE_BEING_SENT' })]);
      await routine();
      expect(count(), change).toEqual({ criou: 1, cancelou: 1 });
      const [charge] = await chargesOf(installmentId);
      expect(charge, change).toMatchObject({ status: 'cancelada' });
      expect((await rows('SELECT cancel_reason FROM public.fin_charges WHERE id::text = $1', charge.id))[0].cancel_reason, change).toMatch(/parcela/iu);
    }
  });

  /* ------------------------------------------------------------------------------------ conferir nunca cria cobrança, e "não existe" cedo demais não vale */

  const lost = () => new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'Sem resposta SINTETICA.');
  const look = async (chargeId: string) => { const answer = await screen('POST', `/api/finance/charges/${chargeId}/refresh`); return { code: answer.statusCode, body: answer.json() as Json }; };
  const unresolvedFor = (minutes: number) => ({ code: 503, body: { error: { code: 'CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED', message: `Ainda não sabemos se a cobrança foi criada. Confira de novo em ${minutes} minutos.` } } });
  const UNRESOLVED = unresolvedFor(10);
  /** Gerar pela tela, sem resposta. `arrived`: o parceiro criou. */
  const doubt = async (installmentId: string, arrived = false): Promise<string> => {
    failure = { error: lost(), times: 1, ...(arrived ? { done: true as const } : {}) };
    await again(installmentId);
    failure = undefined;
    const [charge] = await chargesOf(installmentId);
    expect(charge).toMatchObject({ status: 'falhou', outcome_uncertain: true });
    return charge.id;
  };
  const partner = async () => (await router.resolveByKey(A, 'parceiro_asaas', { chargePublicUrl: 'https://app.dz23.test/x' })).provider;
  /** O pedido que estava a caminho chega ao parceiro agora. */
  const lands = async (chargeId: string, amountCents = 40_000) => (await partner()).createCharge({ chargeId, kind: 'boleto_pix', amountCents, dueDate: '2027-12-20', description: 'SINTETICO',
    payer: { name: 'Cliente SINTETICO', document: { kind: 'cnpj', value: '11222333000181' }, email: null, phone: null, address: { street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', uf: 'SP', cep: '01001000' } },
    terms: { fineBp: 0, interestMonthlyBp: 0, discountCents: 0, discountUntil: null, graceDays: 0 } } as never);
  const alive = async (installmentId: string) => {
    const [provider, charges] = [await partner(), await chargesOf(installmentId)];
    return (await Promise.all(charges.map((charge) => provider.findCharge!(charge.id)))).filter((found) => found?.status === 'ativa').length;
  };
  /** O parceiro ainda não mostra a referência a quem procura. */
  const unseen = async <T>(work: () => Promise<T>): Promise<T> => {
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => (String(input).includes('externalReference=') && (init?.method ?? 'GET') === 'GET'
      ? Response.json({ object: 'list', hasMore: false, totalCount: 0, limit: 10, offset: 0, data: [] }) : real(input, init)));
    try { return await work(); } finally { spy.mockRestore(); }
  };

  it('conferir logo depois, com o pedido ainda a caminho: nada é criado, a dúvida fica com a hora de conferir de novo, e só uma vale no fim', async () => {
    const installmentId = await installment();
    const count = since();
    const chargeId = await doubt(installmentId);
    expect(await look(chargeId)).toMatchObject(UNRESOLVED);
    expect((await again(installmentId)).json().error?.code).toBe('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED');
    expect(count()).toEqual({ criou: 0, cancelou: 0 });
    expect((await listed(installmentId))[0]).toMatchObject({ outcomeUncertain: true, needsAction: true });
    await lands(chargeId);
    expect((await again(installmentId)).json().data.charge.status).toBe('ativa');
    expect([count(), await alive(installmentId)]).toEqual([{ criou: 2, cancelou: 1 }, 1]);
  });

  it('a cobrança foi criada e a busca ainda não a mostra: conferir e gerar de novo não criam outra', async () => {
    const installmentId = await installment();
    const count = since();
    const chargeId = await doubt(installmentId, true);
    await unseen(async () => {
      expect(await look(chargeId)).toMatchObject(UNRESOLVED);
      expect((await again(installmentId)).statusCode).toBe(503);
    });
    expect(count()).toEqual({ criou: 1, cancelou: 0 });
    expect((await again(installmentId)).json().data.charge.status).toBe('ativa');
    expect([count(), await alive(installmentId)]).toEqual([{ criou: 2, cancelou: 1 }, 1]);
  });

  it('passados 10 minutos, "não existe" encerra a dúvida sem criar nada', async () => {
    const installmentId = await installment();
    const count = since();
    const chargeId = await doubt(installmentId);
    await longAgo(installmentId);
    expect(await look(chargeId)).toMatchObject({ code: 200, body: { data: { charge: { status: 'falhou', outcomeUncertain: false } } } });
    expect(count()).toEqual({ criou: 0, cancelou: 0 });
  });

  it('parcela paga ou cancelada com a dúvida aberta: conferir, com ou sem resposta, nunca cria cobrança para ela', async () => {
    for (const change of ['paga', 'cancelada'] as const) {
      const installmentId = await installment();
      const count = since();
      const chargeId = await doubt(installmentId);
      if (change === 'paga') await settle(installmentId);
      else {
        const [told] = (await giveUp(installmentId)).json().data.charges;
        expect(told).toMatchObject({ code: 'CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED', message: expect.stringMatching(/^A parcela foi alterada\. Ainda não sabemos se a cobrança foi criada/u) });
      }
      expect(await look(chargeId), change).toMatchObject(UNRESOLVED);
      await longAgo(installmentId);
      failure = { error: lost(), asks: true, times: 1 };
      expect(await look(chargeId), change).toMatchObject(unresolvedFor(2));
      failure = undefined;
      expect((await look(chargeId)).code, change).toBe(200);
      expect([count(), await alive(installmentId)], change).toEqual([{ criou: 0, cancelou: 0 }, 0]);
    }
  });

  it('gerar: caiu com a cobrança criada e a busca ainda não a mostra: nada sai de novo, e uma só vale no fim', async () => {
    const installmentId = await installment();
    const answer = await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    await dies(routine(processOf('durante')));
    const count = since();
    expect(await unseen(routine)).toEqual({ processed: 1, failed: 0, errors: [] });
    expect((await listed(installmentId))[0]).toMatchObject({ status: 'criando', needsAction: false, sending: { state: 'enviando', code: 'CHARGE_AWAITING_CHECK' } });
    await longAgo(installmentId);
    expect(await routine()).toEqual({ processed: 1, failed: 0, errors: [] });
    expect(await spent(answer.pedido)).toBe('concluida');
    expect([count(), (await listed(installmentId))[0].status, await alive(installmentId)]).toEqual([{ criou: 0, cancelou: 0 }, 'ativa', 1]);
  });

  /* ------------------------------------------------------------------------------------ o pedido sem resposta espera 10 minutos, e só ele */

  const waitingOf = async (chargeId: string) => (await rows(`SELECT state, result_code AS code, round(extract(epoch FROM next_attempt_at - now()))::int AS seconds, next_attempt_at AS at,
    (SELECT round(extract(epoch FROM now() - attempted_at))::int FROM public.fin_charges WHERE id = record_id) AS left_ago FROM public.outside_sends WHERE record_id::text = $1 AND kind = 'cobranca_gerar'`, chargeId))[0];

  it('caiu com o pedido a caminho, e ele chega ao parceiro 150 segundos depois: a volta confere, espera, e uma cobrança só nasce', async () => {
    const installmentId = await installment();
    const answer = await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    const count = since();
    await dies(routine(processOf('antes')));
    const [{ id: chargeId }] = await chargesOf(installmentId);
    // Passados 130 segundos, a vez do pedido venceu, e ele ainda não chegou.
    await force('fin_charges', "UPDATE public.fin_charges SET attempted_at = now() - interval '130 seconds' WHERE id::text = $1", chargeId);
    expect(await routine()).toEqual({ processed: 1, failed: 0, errors: [] });
    expect(await routine(), 'antes da hora, a rotina não volta a ele').toEqual({ processed: 0, failed: 0, errors: [] });
    expect([count(), (await chargesOf(installmentId))[0].status]).toEqual([{ criou: 0, cancelou: 0 }, 'criando']);
    await lands(chargeId);
    await longAgo(installmentId);
    expect(await routine()).toEqual({ processed: 1, failed: 0, errors: [] });
    expect(count()).toEqual({ criou: 1, cancelou: 0 });
    expect([await alive(installmentId), await chargesOf(installmentId)]).toEqual([1, [expect.objectContaining({ id: chargeId, status: 'ativa' })]]);
    expect(await sweep()).toEqual({ received: 0, errors: [] });
    expect(await spent(answer.pedido)).toBe('concluida');
  });

  it('nunca chegou: passados os 10 minutos, contados da saída, confere de novo e manda uma vez', async () => {
    const installmentId = await installment();
    const count = since();
    await dies(processOf('antes').create(person(), A, { installmentId, kind: 'boleto_pix', idempotencyKey: `tela-${randomUUID()}` }));
    const [{ id: chargeId }] = await chargesOf(installmentId);
    await force('fin_charges', "UPDATE public.fin_charges SET attempted_at = now() - interval '4 minutes' WHERE id::text = $1", chargeId);
    await routine();
    const waiting = await waitingOf(chargeId);
    expect(waiting).toMatchObject({ state: 'aguardando', code: 'CHARGE_AWAITING_CHECK' });
    // Faltam 6 minutos, e conferir não recomeça a contagem.
    for (const left of [waiting.seconds, 600 - waiting.left_ago]) expect(Math.abs(left - 360), JSON.stringify(waiting)).toBeLessThan(20);
    expect(count()).toEqual({ criou: 0, cancelou: 0 });
    await longAgo(installmentId);
    const asked = simulator.requests.length;
    expect(await routine()).toEqual({ processed: 1, failed: 0, errors: [] });
    const [before] = simulator.requests.slice(asked).filter((request) => request.path === '/v3/payments' && (request.method === 'POST' || JSON.stringify(request).includes('externalReference')));
    expect(before?.method, 'pergunta antes de mandar').toBe('GET');
    expect([count(), await alive(installmentId)]).toEqual([{ criou: 1, cancelou: 0 }, 1]);
  });

  it('a espera é só daquele pedido: os outros da empresa saem na mesma rodada', async () => {
    const stuck = await installment();
    await dies(processOf('antes').create(person(), A, { installmentId: stuck, kind: 'boleto_pix', idempotencyKey: `tela-${randomUUID()}` }));
    const others = [await installment(), await installment()];
    for (const installmentId of others) await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    expect(await routine()).toEqual({ processed: 3, failed: 0, errors: [] });
    expect((await chargesOf(stuck))[0].status).toBe('criando');
    for (const installmentId of others) expect((await chargesOf(installmentId))[0].status).toBe('ativa');
  });

  it('a tela diz a hora da próxima conferência; atualizar só confere, e gerar outra não passa', async () => {
    const installmentId = await installment();
    const count = since();
    await dies(processOf('antes').create(person(), A, { installmentId, kind: 'boleto_pix', idempotencyKey: `tela-${randomUUID()}` }));
    const [{ id: chargeId }] = await chargesOf(installmentId);
    await force('fin_charges', "UPDATE public.fin_charges SET attempted_at = now() - interval '3 minutes' WHERE id::text = $1", chargeId);
    await routine();
    const next = new Date((await waitingOf(chargeId)).at).toISOString();
    const sending = { action: 'gerar', state: 'enviando', code: 'CHARGE_AWAITING_CHECK', nextCheckAt: next };
    expect((await listed(installmentId))[0]).toMatchObject({ status: 'criando', needsAction: false, sending });
    expect((await screen('GET', `/api/finance/charges/${chargeId}`)).json().data.charge).toMatchObject({ status: 'criando', sending });
    const looked = (await look(chargeId)).body.data.charge;
    expect(looked).toMatchObject({ status: 'criando', sending: { ...sending, nextCheckAt: expect.any(String) } });
    expect(Math.abs(Date.parse(looked.sending.nextCheckAt) - Date.parse(next)), 'a hora é a mesma').toBeLessThan(5_000);
    // Quem tenta gerar outra, ou cancelar, recebe a mesma hora.
    for (const answer of [await again(installmentId), await screen('POST', `/api/finance/charges/${chargeId}/cancel`, { reason: 'SINTETICO' })]) {
      const { code, message, details } = answer.json().error;
      expect([answer.statusCode, code], answer.body).toEqual([409, 'CHARGE_CREATION_IN_PROGRESS']);
      expect(Math.abs(Date.parse(details.nextCheckAt) - Date.parse(next)), answer.body).toBeLessThan(5_000);
      expect(message).toContain(new Intl.DateTimeFormat('pt-BR', { timeStyle: 'short', timeZone: 'America/Sao_Paulo' }).format(new Date(details.nextCheckAt)));
    }
    expect(count()).toEqual({ criou: 0, cancelou: 0 });
    // O pedido chegou: quem atualiza a tela já a recebe pronta, sem esperar a hora.
    await lands(chargeId);
    expect((await look(chargeId)).body.data.charge).toMatchObject({ status: 'ativa' });
    expect([await alive(installmentId), await routine()]).toEqual([1, { processed: 0, failed: 0, errors: [] }]);
  });

  it('o pedido que acabou de entrar na fila está sendo enviado: a tela não recebe hora de conferência, porque ninguém deixou de responder', async () => {
    const installmentId = await installment();
    await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    const [{ id: chargeId }] = await chargesOf(installmentId);
    const shown = [(await listed(installmentId))[0], (await screen('GET', `/api/finance/charges/${chargeId}`)).json().data.charge, (await look(chargeId)).body.data.charge];
    for (const { status, sending } of shown) {
      expect({ status, sending }).toMatchObject({ status: 'criando', sending: { action: 'gerar', state: 'enviando', code: null } });
      expect(sending).not.toHaveProperty('nextCheckAt');
    }
    expect((await again(installmentId)).json().error.message).toBe('A cobrança desta parcela está sendo gerada agora. Aguarde alguns segundos e atualize.');
  });

  // O relógio de quem mandou e o de quem confere, em minutos fora da hora certa.
  it.each([[0, 9], [0, -9], [9, 0], [-9, 0], [-9, 9], [9, -9]])('os 10 minutos são os do banco: quem mandou com o relógio em %i min e quem confere em %i min, e o pedido não sai antes nem duas vezes', async (sender, checker) => {
    const installmentId = await installment();
    const count = since();
    await dies(processOf('antes', 'createCharge', sender).create(person(), A, { installmentId, kind: 'boleto_pix', idempotencyKey: `tela-${randomUUID()}` }));
    const [{ id: chargeId }] = await chargesOf(installmentId);
    const pass = async (seconds: number) => {
      await force('fin_charges', `UPDATE public.fin_charges SET attempted_at = attempted_at - interval '${seconds} seconds' WHERE id::text = $1`, chargeId);
      await rows(`UPDATE public.outside_sends SET next_attempt_at = next_attempt_at - interval '${seconds} seconds' WHERE state = 'aguardando' AND company_id = $1`, A.companyId);
    };
    await pass(130);
    expect(await routine(processOf(undefined, undefined, checker))).toEqual({ processed: 1, failed: 0, errors: [] });
    expect(count(), 'com 130 segundos ainda não sai').toEqual({ criou: 0, cancelou: 0 });
    const waiting = await waitingOf(chargeId);
    expect(waiting).toMatchObject({ state: 'aguardando', code: 'CHARGE_AWAITING_CHECK' });
    expect(Math.abs(waiting.seconds - 470), JSON.stringify(waiting)).toBeLessThan(20);
    await pass(waiting.seconds + 2);
    expect(await routine(processOf(undefined, undefined, checker))).toEqual({ processed: 1, failed: 0, errors: [] });
    expect([count(), await alive(installmentId)]).toEqual([{ criou: 1, cancelou: 0 }, 1]);
  });

  it.each([9, -9])('conferir uma dúvida também usa a hora do banco: com o relógio do programa em %i min, "não existe" só vale depois dos 10 minutos', async (minutes) => {
    const installmentId = await installment();
    const chargeId = await doubt(installmentId);
    const checker = processOf(undefined, undefined, minutes);
    await force('fin_charges', "UPDATE public.fin_charges SET attempted_at = now() - interval '130 seconds' WHERE id::text = $1", chargeId);
    await expect(checker.refresh(person(), A, chargeId)).rejects.toMatchObject({ code: 'CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED', message: 'Ainda não sabemos se a cobrança foi criada. Confira de novo em 8 minutos.' });
    await longAgo(installmentId);
    expect(await checker.refresh(person(), A, chargeId)).toMatchObject({ status: 'falhou', outcomeUncertain: false });
  });

  it('o parceiro não responde à conferência: também espera, sem mandar outra vez', async () => {
    const installmentId = await installment();
    const count = since();
    await dies(processOf('antes').create(person(), A, { installmentId, kind: 'boleto_pix', idempotencyKey: `tela-${randomUUID()}` }));
    failure = { error: lost(), asks: true, times: 1 };
    expect(await routine()).toEqual({ processed: 1, failed: 0, errors: [] });
    const [{ id: chargeId, status }] = await chargesOf(installmentId);
    expect([status, count(), (await waitingOf(chargeId)).code]).toEqual(['criando', { criou: 0, cancelou: 0 }, 'CHARGE_AWAITING_CHECK']);
  });

  it('a cobrança achada no parceiro tem outro valor: fica em dúvida com os dois valores, e conferir a cancela lá', async () => {
    const installmentId = await installment();
    await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    await dies(routine(processOf('antes')));
    const [{ id: chargeId }] = await chargesOf(installmentId);
    await lands(chargeId, 99_900);
    expect(await routine()).toMatchObject({ processed: 0, failed: 1 });
    const [item] = await listed(installmentId);
    expect(item).toMatchObject({ status: 'falhou', outcomeUncertain: true, needsAction: true, linhaDigitavel: null, sending: { state: 'incerto', code: 'CHARGE_AMOUNT_MISMATCH' } });
    expect(item.failureMessage).toContain('R$ 999,00');
    expect(item.failureMessage).toContain('R$ 400,00');
    expect((await look(chargeId)).body.data.charge).toMatchObject({ status: 'falhou', outcomeUncertain: false });
    expect(await alive(installmentId)).toBe(0);
  });

  /** O aviso e a rotina que confirma o pagamento, com a baixa no Postgres. */
  const ledger = () => ledgerSettlementPort({ service: new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined })), ledger: new DrizzleFinanceLedgerRepository(), setup: new DrizzleFinanceSetupRepository() });
  const notices = () => new PaymentWebhookService({ repository: new DrizzlePaymentWebhookRepository(), owners: new DrizzlePaymentWebhookOwners(database), transaction: (scope, work) => database.withTenantScope(scope, work),
    events: new DrizzleWebhookEventsRepository(database), ledger: ledger(), audit: async () => undefined,
    providers: routerWebhookProviders({ NODE_ENV: 'test', APP_PUBLIC_URL: 'https://app.dz23.test', PAYMENT_PIX_PROVIDER: 'none', PIX_SIMULATOR_URL: 'http://127.0.0.1:4630', PAYMENT_BOLETO_PROVIDER: 'simulador', PARTNER_SIMULATOR_URL: simulator.url, PAYMENT_CARD_PROVIDER: 'none' }, router) });
  const unapplied = (chargeId: string) => rows('SELECT id::text AS id, status, amount_cents::int AS cents FROM public.fin_unapplied_payments WHERE charge_id::text = $1', chargeId);

  it('a cobrança em dúvida foi paga: vai para a conferência uma vez, nada novo nasce, e a dúvida some quando o pagamento tem destino', async () => {
    const installmentId = await installment();
    const count = since();
    const chargeId = await doubt(installmentId, true);
    const paid = await simulator.payBoleto((await (await partner()).findCharge!(chargeId))!.providerChargeId);
    for (let round = 0; round < 2; round += 1) {
      expect(await look(chargeId)).toMatchObject({ code: 200, body: { data: { charge: { status: 'falhou', outcomeUncertain: true, providerStatus: 'paga', sending: { state: 'incerto', code: 'CHARGE_PAID_IN_REVIEW' } } } } });
    }
    expect([(await again(installmentId)).statusCode, (await again(installmentId)).json().error?.code]).toEqual([409, 'CHARGE_PAID_IN_REVIEW']);
    expect(await unapplied(chargeId)).toEqual([]);
    // A rotina confirma no parceiro e guarda o dinheiro à espera de destino; o aviso que chega depois não o conta outra vez. Nada é baixado sozinho.
    expect(await notices().recheckPending(A)).toMatchObject({ settled: 1, failed: 0 });
    expect((await notices().handle('parceiro', Buffer.from(paid.body), paid.headers)).status).toBe('duplicado');
    const [money, ...more] = await unapplied(chargeId);
    expect([money, more]).toEqual([expect.objectContaining({ status: 'pendente', cents: 40_000 }), []]);
    expect((await rows('SELECT status FROM public.fin_installments WHERE id::text = $1', installmentId))[0].status).toBe('aberta');
    expect((await listed(installmentId))[0]).toMatchObject({ needsAction: true, sending: { code: 'CHARGE_PAID_IN_REVIEW' } });
    const resolved = await screen('POST', `/api/finance/unapplied-payments/${money.id}/resolve`, { resolution: 'aplicar_em_outra_parcela', installmentId });
    expect(resolved.statusCode, resolved.body).toBe(200);
    expect((await listed(installmentId))[0]).toMatchObject({ outcomeUncertain: false, needsAction: false, sending: { state: 'enviado', code: null } });
    expect((await rows('SELECT status FROM public.fin_installments WHERE id::text = $1', installmentId))[0].status).toBe('paga');
    expect(count()).toEqual({ criou: 1, cancelou: 0 });
  });

  it('o aviso de pagamento chega antes de alguém conferir: também leva à conferência, e devolver ao cliente encerra a dúvida', async () => {
    const installmentId = await installment();
    await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    await dies(routine(processOf('antes')));
    const [{ id: chargeId }] = await chargesOf(installmentId);
    const { providerChargeId } = await lands(chargeId, 99_900);
    await routine();
    const paid = await simulator.payBoleto(providerChargeId);
    expect((await notices().handle('parceiro', Buffer.from(paid.body), paid.headers)).status).toBe('processado');
    expect((await listed(installmentId))[0]).toMatchObject({ needsAction: true, sending: { code: 'CHARGE_PAID_IN_REVIEW' } });
    expect((await again(installmentId)).json().error?.code).toBe('CHARGE_PAID_IN_REVIEW');
    const [money] = await unapplied(chargeId);
    expect(money).toMatchObject({ status: 'pendente', cents: 99_900 });
    expect((await screen('POST', `/api/finance/unapplied-payments/${money.id}/resolve`, { resolution: 'devolvido_ao_cliente' })).statusCode).toBe(200);
    expect((await listed(installmentId))[0]).toMatchObject({ outcomeUncertain: false, needsAction: false });
    expect((await again(installmentId)).json().data.charge.status).toBe('ativa');
  });

  /* ------------------------------------------------------------------------------------ a segunda cobrança da mesma parcela, que chegou atrasada */

  /** O pedido em dúvida chega ao parceiro depois de encerrada a dúvida e gerada outra: `extra` é a que sobra, com a referência de `first`. */
  const twoAlive = async () => {
    const installmentId = await installment();
    const first = await doubt(installmentId);
    await longAgo(installmentId);
    expect((await look(first)).code).toBe(200);
    const kept = (await again(installmentId)).json().data.charge;
    expect(kept.status).toBe('ativa');
    const extra = (await lands(first)).providerChargeId;
    expect(await alive(installmentId)).toBe(2);
    return { installmentId, first, kept: kept.id as string, extra };
  };
  /** A parte da rotina de reconsulta que procura a segunda cobrança. */
  const sweep = () => runLeftoverSweep({ service: notices(), leftovers: { charges: processOf(), audit: async (_scope, event) => { trail.push(event); } } }, A, async () => undefined);
  const drop = (chargeId: string, leftoverId: string) => screen('POST', `/api/finance/charges/${chargeId}/cancel`, { reason: 'SINTETICO: sobrou', leftoverId });
  const at = async (providerChargeId: string) => (await partner()).getCharge(providerChargeId);
  const owes = async (installmentId: string) => (await rows('SELECT status FROM public.fin_installments WHERE id::text = $1', installmentId))[0].status;

  /* ------------------------------------------------------------------------------------ todo pagamento avisado termina em exatamente um lugar */

  /** Gerada pela tela, com outra igual no parceiro: as duas com a referência dela. `kept`: a que vale aqui. */
  const twins = async () => {
    const { installmentId, chargeId } = await charged();
    const [body] = simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v3/payments').slice(-1);
    const twin = await (await fetch(`${simulator.url}/v3/payments`, { method: 'POST', headers: { 'content-type': 'application/json', access_token: body!.headers.access_token as string }, body: typeof body!.body === 'string' ? body!.body : JSON.stringify(body!.body) })).json() as Json;
    await rows("UPDATE public.outside_sends SET attempts = 2 WHERE record_id::text = $1 AND kind = 'cobranca_gerar'", chargeId);
    return { installmentId, chargeId, kept: (await chargesOf(installmentId))[0].provider_charge_id as string, extra: twin.id as string };
  };
  /** O pagamento ainda não compensou: o parceiro avisa, e a consulta dele diz "pendente". */
  const uncleared = () => {
    const waiting = new Set<string>();
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const answer = await real(input, init);
      if ((init?.method ?? 'GET') !== 'GET' || ![...waiting].some((paymentId) => String(input).endsWith(`/v3/payments/${paymentId}`))) return answer;
      return Response.json({ ...await answer.json() as Json, status: 'PENDING', paymentDate: null, clientPaymentDate: null, confirmedDate: null });
    });
    return { waiting, end: () => { spy.mockRestore(); } };
  };
  const warn = async (paid: { body: unknown; headers: Json }) => {
    const body = JSON.stringify({ ...JSON.parse(String(paid.body)) as Json, id: `evt_${randomUUID()}` });
    return (await notices().handle('parceiro', Buffer.from(body), paid.headers as never)).status;
  };
  const recheck = async () => {
    await rows("UPDATE public.fin_charge_payment_rechecks SET next_check_at = now() - interval '1 minute' WHERE company_id = $1 AND resolved_at IS NULL", A.companyId);
    return notices().recheckPending(A);
  };
  /** Onde está cada pagamento: baixado na parcela, ou em "pagamentos sem título". */
  const placesOf = async (installmentId: string, paymentIds: readonly string[]) => {
    const settledHere = await rows("SELECT provider_charge_id AS pid FROM public.fin_charges WHERE installment_id::text = $1 AND status = 'paga'", installmentId);
    const untitled = await rows('SELECT provider_charge_id AS pid, amount_cents::int AS cents FROM public.fin_unapplied_payments WHERE installment_id::text = $1', installmentId);
    const [{ pago, baixas }] = await rows('SELECT i.paid_cents::int AS pago, (SELECT count(*)::int FROM public.fin_settlements s WHERE s.installment_id = i.id) AS baixas FROM public.fin_installments i WHERE i.id::text = $1', installmentId);
    expect([pago, baixas], 'a baixa e a cobrança paga andam juntas').toEqual([settledHere.length * 40_000, settledHere.length]);
    expect([...settledHere, ...untitled].filter(({ pid }) => !paymentIds.includes(pid)), 'dinheiro que ninguém pagou').toEqual([]);
    expect(untitled.filter(({ cents }) => cents !== 40_000)).toEqual([]);
    return paymentIds.map((paymentId) => [settledHere, untitled].flatMap((place, index) => place.filter(({ pid }) => pid === paymentId).map(() => (index === 0 ? 'parcela' : 'sem título'))));
  };

  it.each(['uma de cada vez', 'as duas juntas'])('as duas pagas, com os dois avisos antes da compensação (%s): uma dá baixa, a outra fica sem título', async (how) => {
    const { installmentId, chargeId, kept, extra } = await twins();
    const [other, own] = [await simulator.payBoleto(extra), await simulator.payBoleto(kept)];
    const bank = uncleared();
    try {
      for (const paymentId of [kept, extra]) bank.waiting.add(paymentId);
      expect(await warn(other as never)).toBe('ignorado');
      if (how === 'uma de cada vez') {
        bank.waiting.delete(extra);
        await recheck();
      }
      expect(await warn(own as never)).toBe('ignorado');
      expect(await rows('SELECT provider_charge_id FROM public.fin_charge_payment_rechecks WHERE charge_id::text = $1', chargeId), 'uma reconsulta por pagamento').toHaveLength(2);
      bank.waiting.clear();
      await recheck();
    } finally { bank.end(); }
    expect(await placesOf(installmentId, [kept, extra])).toEqual([['parcela'], ['sem título']]);
    expect(await recheck()).toMatchObject({ checked: 0 });
  });

  it('a volta da migração recusa com dois pagamentos à espera na mesma cobrança; terminados, volta e sobe de novo', async () => {
    const script = (path: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${path}20270101001870_f7_reconsulta_por_pagamento.sql`, import.meta.url), 'utf8');
    const { chargeId, kept, extra } = await twins();
    const bank = uncleared();
    const left = async () => (await admin.query('SELECT provider_charge_id AS pid, resolved_at IS NULL AS aberta FROM public.fin_charge_payment_rechecks WHERE charge_id::text = $1 ORDER BY created_at', [chargeId])).rows as Json[];
    const undone = async (work: () => Promise<void>) => {
      await admin.query('BEGIN');
      try { await work(); } finally { await admin.query('ROLLBACK'); }
    };
    try {
      const [other, own] = [await simulator.payBoleto(extra), await simulator.payBoleto(kept)];
      for (const paymentId of [kept, extra]) bank.waiting.add(paymentId);
      await warn(other as never);
      await warn(own as never);
      await undone(async () => { await expect(admin.query(script('down/'))).rejects.toThrow(/DZ23_F7_RECONSULTA_DOWN_COM_DADOS/u); });
      expect(await left()).toHaveLength(2);
      // Uma terminou: fica a que ainda espera.
      bank.waiting.delete(extra);
      await recheck();
      await undone(async () => {
        await admin.query(script('down/'));
        expect(await left()).toEqual([{ pid: kept, aberta: true }]);
        await admin.query(script(''));
        expect(await left()).toEqual([{ pid: kept, aberta: true }]);
      });
      bank.waiting.clear();
      await recheck();
      await undone(async () => {
        await admin.query(script('down/'));
        expect(await left()).toHaveLength(1);
        await admin.query(script(''));
      });
    } finally { bank.end(); }
    expect(await left()).toHaveLength(2);
    // O programa não troca o pagamento de uma reconsulta, nem a apaga.
    for (const text of ["UPDATE public.fin_charge_payment_rechecks SET provider_charge_id = 'pay_outra'", 'DELETE FROM public.fin_charge_payment_rechecks']) {
      await asApp.query('BEGIN');
      try { await expect(asApp.query(text)).rejects.toMatchObject({ code: '42501' }); } finally { await asApp.query('ROLLBACK'); }
    }
  });

  /** Sorteio que se repete com a mesma semente. */
  const drawOf = (seed: number) => {
    let state = seed;
    return (below: number) => {
      state = (state + 0x6d2b79f5) | 0;
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
    };
  };
  const SITUATIONS = ['ativa', 'cancelada', 'expirada', 'em dúvida', 'gerando', 'duas cobranças'] as const;

  it.each(SITUATIONS)('sorteio de ordem, repetição e compensação, com a cobrança %s aqui: cada pagamento avisado termina em exatamente um lugar', async (situation) => {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const draw = drawOf(seed * 7919 + SITUATIONS.indexOf(situation));
      const steps: string[] = [];
      let installmentId: string;
      let paymentIds: string[];
      if (situation === 'duas cobranças') {
        const two = await twoAlive();
        installmentId = two.installmentId;
        paymentIds = [(await chargesOf(installmentId)).find((charge) => charge.id === two.kept).provider_charge_id, two.extra];
      } else if (situation === 'em dúvida' || situation === 'gerando') {
        installmentId = await installment();
        let chargeId: string;
        if (situation === 'em dúvida') chargeId = await doubt(installmentId, true);
        else {
          await dies(processOf('durante').create(person(), A, { installmentId, kind: 'boleto_pix', idempotencyKey: `tela-${randomUUID()}` }));
          chargeId = (await chargesOf(installmentId))[0].id;
        }
        paymentIds = [(await (await partner()).findCharge!(chargeId))!.providerChargeId];
      } else {
        const pair = await twins();
        installmentId = pair.installmentId;
        paymentIds = [pair.kept, pair.extra];
        if (situation === 'cancelada') await force('fin_charges', "UPDATE public.fin_charges SET status = 'cancelada', cancel_reason = 'SINTETICO', cancelled_at = now(), cancelled_by = 'SINTETICO' WHERE id::text = $1", pair.chargeId);
        if (situation === 'expirada') await force('fin_charges', "UPDATE public.fin_charges SET status = 'expirada' WHERE id::text = $1", pair.chargeId);
      }
      const paid = await Promise.all(paymentIds.map((paymentId) => simulator.payBoleto(paymentId)));
      const bank = uncleared();
      /** O parceiro repete o aviso que não foi aceito. */
      const refusedNotices: number[] = [];
      const say = async (index: number) => { await warn(paid[index] as never).then((status) => { steps.push(`aviso ${index}: ${status}`); }, (error: { code?: string }) => { steps.push(`aviso ${index}: ${error.code}`); refusedNotices.push(index); }); };
      try {
        for (const paymentId of paymentIds) if (draw(4) > 0) bank.waiting.add(paymentId);
        const work: Array<() => Promise<unknown>> = [];
        for (const [index, paymentId] of paymentIds.entries()) {
          for (let times = 1 + draw(3); times > 0; times -= 1) work.push(() => say(index));
          work.push(async () => { bank.waiting.delete(paymentId); steps.push(`compensou ${index}`); });
        }
        for (let times = 1 + draw(3); times > 0; times -= 1) work.push(async () => { steps.push('reconsulta'); await recheck(); });
        work.push(async () => { steps.push('procura'); await sweep(); }, async () => { steps.push('fila'); await routine(); });
        while (work.length > 0) {
          const [next] = work.splice(draw(work.length), 1);
          // Às vezes dois ao mesmo tempo.
          if (work.length > 0 && draw(4) === 0) await Promise.all([next!(), work.splice(draw(work.length), 1)[0]!()]);
          else await next!();
          for (const places of await placesOf(installmentId, paymentIds)) expect(places.length, `semente ${seed}: ${steps.join('; ')}`).toBeLessThan(2);
        }
        bank.waiting.clear();
        await longAgo(installmentId);
        await routine();
        for (const index of refusedNotices.splice(0)) await say(index);
        for (let round = 0; round < 2; round += 1) await recheck();
      } finally { bank.end(); }
      const places = await placesOf(installmentId, paymentIds);
      expect(places.map((place) => place.length), `semente ${seed}: ${steps.join('; ')}`).toEqual(paymentIds.map(() => 1));
      // Só a que vale aqui dá baixa sozinha.
      expect(places[0], `semente ${seed}: ${steps.join('; ')}`).toEqual([['ativa', 'gerando', 'duas cobranças'].includes(situation) ? 'parcela' : 'sem título']);
      for (const place of places.slice(1)) expect(place).toEqual(['sem título']);
    }
  }, 180_000);

  it.each(['a conferência da tela', 'a rotina'])('duas vivas: %s acha, avisa na lista e no detalhe, e nada é cancelado sozinho', async (who) => {
    const { installmentId, first, kept, extra } = await twoAlive();
    const count = since();
    expect((await listed(installmentId)).some((item) => item.needsAction)).toBe(false);
    for (let round = 0; round < 2; round += 1) {
      if (who === 'a rotina') expect(await sweep()).toEqual({ received: 0, errors: [] });
      else expect((await look(kept)).body.data.charge.leftovers).toEqual([expect.objectContaining({ chargeId: first, providerChargeId: extra, state: 'viva', code: null })]);
    }
    const items = await listed(installmentId);
    expect(items.find((item) => item.id === first)).toMatchObject({ status: 'falhou', needsAction: true, leftovers: [expect.objectContaining({ chargeId: first, providerChargeId: extra, state: 'viva', code: null })] });
    expect(items.find((item) => item.id === kept)).toMatchObject({ status: 'ativa', needsAction: false, leftovers: [] });
    // No detalhe das duas, para a pessoa ver por onde entrar.
    for (const id of [first, kept]) expect((await screen('GET', `/api/finance/charges/${id}`)).json().data.charge.leftovers).toHaveLength(1);
    expect(trail.filter((event) => event.action === 'charge.leftover_found' && event.recordId === first)).toHaveLength(who === 'a rotina' ? 1 : 0);
    expect([count(), await alive(installmentId)]).toEqual([{ criou: 0, cancelou: 0 }, 2]);
  });

  it('o botão cancela só a que sobra; a que vale continua, e a lista fica em dia', async () => {
    const { installmentId, first, kept, extra } = await twoAlive();
    await look(first);
    const count = since();
    const answer = await drop(first, extra);
    expect([answer.statusCode, answer.json().data?.charge?.leftovers], answer.body).toEqual([200, []]);
    expect(count()).toEqual({ criou: 0, cancelou: 1 });
    expect((await listed(installmentId)).map((item) => [item.id, item.status, item.needsAction, item.leftovers])).toEqual(expect.arrayContaining([[first, 'falhou', false, []], [kept, 'ativa', false, []]]));
    expect(await alive(installmentId)).toBe(1);
    expect([(await drop(first, extra)).statusCode, (await drop(first, extra)).json().error.code, count().cancelou]).toEqual([409, 'CHARGE_LEFTOVER_NOT_FOUND', 1]);
    expect(await sweep()).toEqual({ received: 0, errors: [] });
    expect((await listed(installmentId)).some((item) => item.needsAction)).toBe(false);
  });

  it('o botão não cancela a que vale, a de outra parcela, nem uma que ninguém achou', async () => {
    const { first, kept, extra } = await twoAlive();
    const [{ pid }] = await rows('SELECT provider_charge_id AS pid FROM public.fin_charges WHERE id::text = $1', kept);
    const outra = await twoAlive();
    const count = since();
    expect((await drop(first, extra)).json().error.code, 'ainda não achada').toBe('CHARGE_LEFTOVER_NOT_FOUND');
    await look(first);
    await look(outra.first);
    for (const [chargeId, leftoverId] of [[first, pid], [kept, pid], [kept, extra], [first, outra.extra], [first, 'pay_inventada']] as const) {
      expect((await drop(chargeId, leftoverId)).json().error?.code, leftoverId).toBe('CHARGE_LEFTOVER_NOT_FOUND');
    }
    expect((await drop(first, '../customers')).statusCode).toBe(400);
    expect(count()).toEqual({ criou: 0, cancelou: 0 });
  });

  it('a que sobra foi paga: o botão não a cancela, e o dinheiro aparece sem título, ligado à parcela, sem baixa', async () => {
    const { installmentId, first, kept, extra } = await twoAlive();
    await look(first);
    const count = since();
    const paid = await simulator.payBoleto(extra);
    const refusedDrop = await drop(first, extra);
    expect([refusedDrop.statusCode, refusedDrop.json().error.code]).toEqual([409, 'CHARGE_LEFTOVER_PAID']);
    expect((await listed(installmentId)).find((item) => item.id === first)).toMatchObject({ needsAction: true, leftovers: [expect.objectContaining({ state: 'paga' })] });
    expect((await drop(first, extra)).json().error.code).toBe('CHARGE_LEFTOVER_PAID');
    expect([count(), (await at(extra)).status]).toEqual([{ criou: 0, cancelou: 0 }, 'paga']);
    expect((await notices().handle('parceiro', Buffer.from(paid.body), paid.headers)).status).toBe('processado');
    expect((await notices().handle('parceiro', Buffer.from(paid.body), paid.headers)).status).toBe('duplicado');
    // O dinheiro já é tratado em "pagamentos sem título": a lista deixa de pedir ação, antes mesmo da rotina.
    expect((await listed(installmentId)).find((item) => item.id === first)).toMatchObject({ leftovers: [] });
    expect(await sweep()).toMatchObject({ errors: [] });
    const [money, ...more] = await rows('SELECT id::text AS id, status, reason, provider_charge_id, installment_id::text AS installment_id, amount_cents::int AS cents FROM public.fin_unapplied_payments WHERE charge_id::text = $1', first);
    expect([money, more]).toEqual([expect.objectContaining({ status: 'pendente', reason: 'cobranca_encerrada', provider_charge_id: extra, installment_id: installmentId, cents: 40_000 }), []]);
    expect([await owes(installmentId), (await chargesOf(installmentId)).find((charge) => charge.id === kept).status]).toEqual(['aberta', 'ativa']);
    expect((await listed(installmentId)).find((item) => item.id === first)).toMatchObject({ leftovers: [] });
    // A pessoa aplica na parcela sugerida: aí sim há a baixa.
    expect((await screen('POST', `/api/finance/unapplied-payments/${money.id}/resolve`, { resolution: 'aplicar_em_outra_parcela', installmentId })).statusCode).toBe(200);
    expect(await owes(installmentId)).toBe('paga');
  });

  it('a que sobra foi paga e o aviso não veio: a rotina leva o dinheiro à conferência, uma vez', async () => {
    const { installmentId, first, extra } = await twoAlive();
    const paid = await simulator.payBoleto(extra);
    expect(await sweep()).toEqual({ received: 1, errors: [] });
    expect(await sweep()).toEqual({ received: 0, errors: [] });
    expect((await notices().handle('parceiro', Buffer.from(paid.body), paid.headers)).status).toBe('duplicado');
    expect(await unapplied(first)).toEqual([expect.objectContaining({ status: 'pendente', cents: 40_000 })]);
    expect(await owes(installmentId)).toBe('aberta');
  });

  it.each(['a rotina', 'quem pede de novo'])('cancelar a que sobra sem resposta: a tela diz que está a caminho; %s pergunta antes e termina, sem cancelar outra vez', async (who) => {
    const { installmentId, first, extra } = await twoAlive();
    await look(first);
    const count = since();
    failure = { error: lost(), done: true, times: 1 };
    expect((await drop(first, extra)).statusCode).toBe(503);
    failure = undefined;
    expect((await listed(installmentId)).find((item) => item.id === first)).toMatchObject({ needsAction: true, leftovers: [expect.objectContaining({ state: 'cancelando' })] });
    // Procurar de novo com o cancelamento a caminho não o desfaz.
    expect(await sweep()).toEqual({ received: 0, errors: [] });
    expect(await rows("SELECT state FROM public.outside_sends WHERE state = 'aguardando' AND company_id = $1", A.companyId)).toHaveLength(1);
    if (who === 'a rotina') {
      await rows("UPDATE public.outside_sends SET next_attempt_at = now() WHERE state = 'aguardando' AND company_id = $1", A.companyId);
      await routine();
    } else expect((await drop(first, extra)).statusCode).toBe(200);
    expect((await listed(installmentId)).find((item) => item.id === first)).toMatchObject({ needsAction: false, leftovers: [] });
    expect([count(), await alive(installmentId)]).toEqual([{ criou: 0, cancelou: 1 }, 1]);
  });

  it('cancelar a que sobra é recusado: ela continua na lista, com o motivo, e dá para tentar de novo', async () => {
    const { installmentId, first, extra } = await twoAlive();
    await look(first);
    failure = { error: refused(), times: 1 };
    expect((await drop(first, extra)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await listed(installmentId)).find((item) => item.id === first)).toMatchObject({ needsAction: true, leftovers: [expect.objectContaining({ state: 'viva', code: 'PAYMENT_PROVIDER_AUTH' })] });
    expect((await drop(first, extra)).statusCode).toBe(200);
    expect(await alive(installmentId)).toBe(1);
  });

  it('dois pedidos em dúvida que chegaram: antes de gerar outra, os dois são cancelados', async () => {
    const installmentId = await installment();
    const first = await doubt(installmentId, true);
    // O parceiro não reconhece pedido repetido: a segunda vai direto a ele.
    const [body] = simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v3/payments').slice(-1);
    const twin = await (await fetch(`${simulator.url}/v3/payments`, { method: 'POST', headers: { 'content-type': 'application/json', access_token: body!.headers.access_token as string }, body: typeof body!.body === 'string' ? body!.body : JSON.stringify(body!.body) })).json() as Json;
    const count = since();
    expect((await again(installmentId)).json().data.charge.status).toBe('ativa');
    expect(count()).toEqual({ criou: 1, cancelou: 2 });
    expect([(await chargesOf(installmentId)).find((charge) => charge.id === first).status, await at(twin.id).then((found) => found.status)]).toEqual(['falhou', 'cancelada']);
  });

  it('a que sobra foi cancelada direto no banco: o aviso acaba sozinho', async () => {
    const { installmentId, first, extra } = await twoAlive();
    await sweep();
    expect((await listed(installmentId)).find((item) => item.id === first)).toMatchObject({ needsAction: true });
    await (await partner()).cancelCharge(extra);
    await sweep();
    expect((await listed(installmentId)).find((item) => item.id === first)).toMatchObject({ needsAction: false, leftovers: [] });
  });

  it('gerada só na segunda tentativa: a própria, que ficou valendo, não é a que sobra', async () => {
    const installmentId = await installment();
    await dies(processOf(CUTS.at(-1)).create(person(), A, { installmentId, kind: 'boleto_pix', idempotencyKey: `tela-${randomUUID()}` }));
    expect(await routine()).toMatchObject({ processed: 1, failed: 0 });
    const [{ id: first }] = await chargesOf(installmentId);
    const asked = simulator.requests.length;
    expect((await look(first)).body.data.charge).toMatchObject({ status: 'ativa', leftovers: [] });
    expect(await sweep()).toEqual({ received: 0, errors: [] });
    expect(simulator.requests.slice(asked).filter((request) => JSON.stringify(request).includes('externalReference')), 'as duas procuraram').not.toHaveLength(0);
    expect((await listed(installmentId)).find((item) => item.id === first)).toMatchObject({ needsAction: false, leftovers: [] });
  });

  it('a rotina só procura a que sobra de quem teve dúvida ao gerar, por 3 dias; a pessoa procura quando quiser', async () => {
    expect((await again(await installment())).json().data.charge.status).toBe('ativa');
    let asked = simulator.requests.length;
    expect(await sweep()).toEqual({ received: 0, errors: [] });
    expect(simulator.requests).toHaveLength(asked);
    const { kept, extra } = await twoAlive();
    await rows("UPDATE public.outside_sends SET created_at = now() - interval '73 hours' WHERE company_id = $1", A.companyId);
    asked = simulator.requests.length;
    expect(await sweep()).toEqual({ received: 0, errors: [] });
    expect(simulator.requests).toHaveLength(asked);
    expect((await look(kept)).body.data.charge.leftovers).toEqual([expect.objectContaining({ providerChargeId: extra, state: 'viva' })]);
  });

  it('o parceiro não responde à procura: nada muda, e a rotina diz o erro', async () => {
    const { installmentId, first, extra } = await twoAlive();
    await look(first);
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => (String(input).includes('externalReference=') ? new Response('{}', { status: 503 }) : real(input, init)));
    try {
      expect((await sweep()).errors).toContain('PAYMENT_PROVIDER_UNAVAILABLE');
    } finally { spy.mockRestore(); }
    expect((await listed(installmentId)).find((item) => item.id === first)).toMatchObject({ needsAction: true, leftovers: [expect.objectContaining({ providerChargeId: extra, state: 'viva' })] });
  });

  it('a empresa B não vê a sobra da A, não a cancela, e a rotina dela não a procura', async () => {
    const { first, extra } = await twoAlive();
    await look(first);
    const count = since();
    const asked = simulator.requests.length;
    expect(await processOf().sweepLeftovers(person(), B)).toEqual({ paid: [], errors: [] });
    expect(simulator.requests).toHaveLength(asked);
    await expect(processOf().cancel(person(), B, { chargeId: first, reason: 'SINTETICO', leftoverId: extra })).rejects.toMatchObject({ code: 'CHARGE_NOT_FOUND' });
    expect(await database.withTenantScope(B, (tx) => sends.lastLooks(tx, B, [first], 'sobra:'))).toEqual([]);
    expect(count()).toEqual({ criou: 0, cancelou: 0 });
  });

  it('débito automático de outro valor: a rotina tenta cancelar de novo até sair, e enquanto isso a pendência aparece', async () => {
    const { installmentId, chargeId } = await charged();
    await force('fin_charges', "UPDATE public.fin_charges SET kind = 'pix_automatico' WHERE id::text = $1", chargeId);
    await force('fin_installments', "UPDATE public.fin_installments SET paid_cents = 10000, status = 'parcial' WHERE id::text = $1", installmentId);
    const pending = new DrizzlePaymentWebhookRepository();
    // Só a desta prova: os outros casos deixam as suas.
    const repository = { listCancelPending: async (...args: Parameters<typeof pending.listCancelPending>) => (await pending.listCancelPending(...args)).filter((row) => row.installmentId === installmentId) };
    const retry = () => runChargeCancelRetry({ repository, transaction: (scope, work) => database.withTenantScope(scope, work), charges: processOf(), audit: async (_scope, event) => { trail.push(event); } }, A, async () => undefined);
    failure = { error: refused(), times: 1 };
    expect(await retry()).toMatchObject({ processed: 0, failed: 1 });
    expect((await listed(installmentId))[0]).toMatchObject({ status: 'ativa', needsAction: true, sending: { action: 'cancelar', state: 'nao_saiu' } });
    expect(await retry()).toEqual({ processed: 1, failed: 0, errors: [] });
    expect((await listed(installmentId))[0]).toMatchObject({ status: 'cancelada', cancelReason: expect.stringMatching(/valor da parcela mudou/u) });
    expect([await alive(installmentId), await retry()]).toEqual([0, { processed: 0, failed: 0, errors: [] }]);
  });

  it('a baixa está sendo gravada quando chega a vez de enviar: o envio espera por ela, e nada sai', async () => {
    const installmentId = await installment();
    const count = since();
    await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    let written!: () => void;
    let commit!: () => void;
    const holding = new Promise<void>((resolve) => { written = resolve; });
    const free = new Promise<void>((resolve) => { commit = resolve; });
    const settling = database.withTenantScope(A, async (tx) => {
      await ledger().settle(tx, A, { actorId: ana, access: 'system', via: 'cobranca' }, { installmentId, paidOn: businessToday(), bankAccountId: account, method: 'pix',
        principalCents: 40_000, fineCents: 0, interestCents: 0, discountCents: 0, source: 'cobranca', sourceRef: `prova:${installmentId}`, idempotencyKey: `prova:${installmentId}` });
      written();
      await free;
    });
    await holding;
    const sending = routine();
    await new Promise((resolve) => { setTimeout(resolve, 1_500); });
    commit();
    await settling;
    expect(await sending).toEqual({ processed: 0, failed: 1, errors: ['INSTALLMENT_NOT_CHARGEABLE'] });
    expect(count()).toEqual({ criou: 0, cancelou: 0 });
  });

  it('o vencimento da parcela muda com a cobrança na fila: a do vencimento antigo não sai', async () => {
    const installmentId = await installment();
    const count = since();
    await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    await force('fin_installments', "UPDATE public.fin_installments SET due_date = '2028-01-20' WHERE id::text = $1", installmentId);
    expect(await routine()).toEqual({ processed: 0, failed: 1, errors: ['INSTALLMENT_CHANGED'] });
    expect(count()).toEqual({ criou: 0, cancelou: 0 });
  });

  it('conferir no banco pede a permissão de gerar: quem só vê não pergunta nem muda nada', async () => {
    const installmentId = await installment();
    const chargeId = await doubt(installmentId, true);
    const before = simulator.requests.length;
    const viewer: ChargeContext = { actorId: ana, audit, authorize: (_installment, act) => { if (act !== 'view') throw new Error('SEM_PERMISSAO'); } };
    await expect(processOf().refresh(viewer, A, chargeId)).rejects.toThrow('SEM_PERMISSAO');
    expect(simulator.requests).toHaveLength(before);
    expect((await chargesOf(installmentId))[0]).toMatchObject({ outcome_uncertain: true });
  });

  it('a parcela pede para retirar a cobrança que está na fila: ela não sai, mesmo com a parcela ainda em aberto', async () => {
    const installmentId = await installment();
    const count = since();
    await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    expect(await processOf().cancelForInstallment(person(), A, { installmentId, reason: 'SINTETICO: reprogramada' })).toMatchObject({ status: 'falhou', outcomeUncertain: false });
    expect(await routine()).toEqual({ processed: 0, failed: 0, errors: [] });
    expect(count()).toEqual({ criou: 0, cancelou: 0 });
  });

  /* ------------------------------------------------------------------------------------ a pendência não some, e um não segura os outros */

  it('gerar vencido em 7 dias: a cobrança aparece como pendência, e dá para resolver', async () => {
    const installmentId = await installment();
    const count = since();
    await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    await rows("UPDATE public.outside_sends SET created_at = now() - interval '8 days' WHERE state = 'aguardando' AND company_id = $1", A.companyId);
    await database.withTenantScope(A, (tx) => sends.purge(tx, A, 90, 100));
    const [item] = await listed(installmentId);
    expect(item).toMatchObject({ status: 'criando', needsAction: true, sending: { action: 'gerar', state: 'incerto', code: 'OUTSIDE_SEND_EXPIRED' } });
    // Dias depois, quem abre a tela atualiza a situação: o mesmo pedido volta à fila e sai uma vez.
    await force('fin_charges', "UPDATE public.fin_charges SET created_at = now() - interval '8 days' WHERE id::text = $1", item.id);
    expect(await processOf().refresh(person(), A, item.id)).toMatchObject({ status: 'ativa' });
    expect(count()).toEqual({ criou: 1, cancelou: 0 });
  });

  it('cancelamento que não saiu há mais de 90 dias, com a cobrança ainda viva: a pendência continua na tela', async () => {
    const { installmentId, chargeId } = await charged();
    await action(CANCELAR, { params: { id: chargeId }, body: { reason: 'SINTETICO' } });
    failure = { error: refused(), times: 1 };
    await routine();
    const age = () => rows("UPDATE public.outside_sends SET finished_at = now() - interval '91 days' WHERE company_id = $1 AND finished_at IS NOT NULL", A.companyId);
    await age();
    expect(await database.withTenantScope(A, (tx) => sends.purge(tx, A, 90, 100)), 'só o "gerar" que deu certo').toBe(1);
    expect((await listed(installmentId))[0]).toMatchObject({ status: 'ativa', needsAction: true, sending: { action: 'cancelar', state: 'nao_saiu' } });
    // Resolvida, pode sair.
    expect((await screen('POST', `/api/finance/charges/${chargeId}/cancel`, { reason: 'SINTETICO' })).statusCode).toBe(200);
    await age();
    expect(await database.withTenantScope(A, (tx) => sends.purge(tx, A, 90, 100))).toBe(2);
  });

  it('um pedido que falha ao começar não segura os outros da empresa', async () => {
    const [one, two] = [await installment(), await installment()];
    for (const installmentId of [one, two]) await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    const lost = randomUUID();
    await rows("UPDATE public.outside_sends SET record_id = $2, next_attempt_at = now() - interval '1 hour' WHERE record_id::text = $1", (await chargesOf(one))[0].id, lost);
    expect(await routine()).toEqual({ processed: 1, failed: 1, errors: ['CHARGE_NOT_FOUND'] });
    expect((await chargesOf(two))[0].status).toBe('ativa');
    expect((await sendsOf(lost))[0]).toMatchObject({ state: 'aguardando', attempts: 1, result_code: 'CHARGE_NOT_FOUND' });
  });

  /* ------------------------------------------------------------------------------------ o processo atrasado */

  it.each(['enquanto outro envia', 'depois que a rotina já gerou'])('o atrasado volta com um erro %s: não grava a falha por cima', async (when) => {
    const installmentId = await installment();
    const count = since();
    let comeBack = (): void => undefined;
    const slow = processOf();
    const real = routed(router);
    const held = new ChargesService<unknown>({ ...chargesServiceOptions(app, { router: new Proxy(real, { get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (name !== 'resolve') return typeof value === 'function' ? value.bind(target) : value;
      return async (...args: Parameters<PaymentProviderRouter['resolve']>) => {
        const resolved = await target.resolve(...args);
        return { ...resolved, provider: new Proxy(resolved.provider, { get(provider, method) {
          const call = Reflect.get(provider, method, provider) as unknown;
          if (method !== 'createCharge') return typeof call === 'function' ? call.bind(provider) : call;
          return () => new Promise((_resolve, reject) => { comeBack = () => { reject(new PaymentProviderError('PAYMENT_PROVIDER_REJECTED', 422, 'Atrasado SINTETICO.')); }; });
        } }) };
      };
    } }) }) });
    const late = held.create(person(), A, { installmentId, kind: 'boleto_pix', idempotencyKey: `tela-${randomUUID()}` });
    await dies(late);
    if (when === 'enquanto outro envia') {
      const [{ id: sendId }] = await rows("SELECT id::text AS id FROM public.outside_sends WHERE state = 'enviando' AND company_id = $1", A.companyId);
      expect(await database.withTenantScope(A, (tx) => sends.claim(tx, A, sendId, ['cobranca_gerar']))).toMatchObject({ attempts: 2 });
      comeBack();
      expect((await late).charge).toMatchObject({ status: 'criando' });
      await rows("UPDATE public.outside_sends SET lease_until = now() - interval '1 second' WHERE id::text = $1", sendId);
    }
    await longAgo(installmentId);
    expect(await routine(slow)).toEqual({ processed: 1, failed: 0, errors: [] });
    comeBack();
    expect((await late).charge.status).toBe(when === 'enquanto outro envia' ? 'criando' : 'ativa');
    const [charge] = await chargesOf(installmentId);
    expect(charge).toMatchObject({ status: 'ativa', outcome_uncertain: false });
    expect(await sendsOf(charge.id)).toEqual([expect.objectContaining({ state: 'enviado', attempts: when === 'enquanto outro envia' ? 3 : 2, result_code: null })]);
    expect([count(), trail.filter((event) => event.action === 'charge.fail')]).toEqual([{ criou: 1, cancelou: 0 }, []]);
  });

  it('o atrasado volta depois que a rotina já cancelou: não grava de novo, e recebe que há um pedido a caminho', async () => {
    const { chargeId } = await charged();
    let comeBack = (): void => undefined;
    const options = chargesServiceOptions(app, { router: routed(router) });
    let calls = 0;
    const held = new ChargesService<unknown>({ ...options, backend: { ...options.backend, repository: options.backend.repository, publicScope: options.backend.publicScope,
      // A primeira transação pega a vez; a segunda gravaria o resultado.
      transaction: async (scope, work) => { calls += 1; if (calls === 2) await new Promise<void>((resolve) => { comeBack = resolve; }); return options.backend.transaction(scope, work); } } });
    const late = held.cancel(person(), A, { chargeId, reason: 'SINTETICO: atrasado' });
    await dies(late);
    expect(await routine()).toEqual({ processed: 1, failed: 0, errors: [] });
    comeBack();
    await expect(late).rejects.toMatchObject({ code: 'CHARGE_SEND_IN_PROGRESS' });
    expect(trail.filter((event) => event.action === 'charge.cancel')).toHaveLength(1);
  });

  it('parado mais de um minuto entre pegar a vez e mandar: desiste, e a rotina manda uma vez', async () => {
    const installmentId = await installment();
    const count = since();
    await action(COBRAR, { params: { id: installmentId }, body: { kind: 'boleto_pix' } });
    const clock = Date.now.bind(Date);
    let jump = 0;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock() + jump);
    const options = chargesServiceOptions(app, { router: routed(router) });
    const stuck = new ChargesService<unknown>({ ...options, backend: { ...options.backend, repository: options.backend.repository, publicScope: options.backend.publicScope,
      transaction: async (scope, work) => { const done = await options.backend.transaction(scope, work); jump = 61_000; return done; } } });
    await stuck.sendDue(A, { audit, checkpoint: async () => undefined, limit: 1 });
    spy.mockRestore();
    expect(count()).toEqual({ criou: 0, cancelou: 0 });
    expect((await sendsOf((await chargesOf(installmentId))[0].id))[0]).toMatchObject({ state: 'enviando', attempts: 1 });
    await rows("UPDATE public.outside_sends SET lease_until = now() - interval '1 second' WHERE state = 'enviando' AND company_id = $1", A.companyId);
    await longAgo(installmentId);
    expect(await routine()).toEqual({ processed: 1, failed: 0, errors: [] });
    expect(count()).toEqual({ criou: 1, cancelou: 0 });
  });

  /* ------------------------------------------------------------------------------------ as cinco condições da decisão R-F7-88 */

  const inCompany = async <T>(scope: EstoqueScope | null, work: () => Promise<T>): Promise<T> => {
    await asApp.query('BEGIN');
    try {
      if (scope) await asApp.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally { await asApp.query('ROLLBACK'); }
  };
  const codeOf = async (scope: EstoqueScope | null, text: string, values: unknown[] = []): Promise<string> => inCompany(scope, () => asApp.query(text, values).then(() => 'passou', (error: { code: string }) => error.code));
  const waiting = async (): Promise<string> => {
    await action(COBRAR, { params: { id: await installment() }, body: { kind: 'boleto_pix' } });
    return (await rows("SELECT id::text AS id FROM public.outside_sends WHERE state = 'aguardando' AND company_id = $1", A.companyId))[0].id;
  };

  it('condição 1: o app só insere e lê, e não lê o pedido cifrado nem a ficha da vez', async () => {
    await waiting();
    for (const text of ["UPDATE public.outside_sends SET state = 'enviado'", 'DELETE FROM public.outside_sends', 'TRUNCATE public.outside_sends', 'SELECT request FROM public.outside_sends', 'SELECT lease_token FROM public.outside_sends', 'SELECT * FROM public.outside_sends']) {
      expect(await codeOf(A, text), text).toBe('42501');
    }
    expect(await codeOf(A, 'SELECT id, state, xmin FROM public.outside_sends')).toBe('passou');
  });

  it('condição 2: as funções têm dono, caminho fixo e nenhum acesso geral; a empresa vem da transação; só a vez vigente conclui', async () => {
    const found = (await admin.query(`SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config, pg_get_userbyid(p.proowner) AS owner, pg_get_function_arguments(p.oid) AS args,
      EXISTS (SELECT 1 FROM aclexplode(p.proacl) AS acl WHERE acl.grantee = 0) AS publica, has_function_privilege('dz23_app', p.oid, 'EXECUTE') AS app
      FROM pg_proc p WHERE p.pronamespace = 'dz23_private'::regnamespace AND p.proname IN ('outside_send_claim', 'outside_send_finish', 'outside_send_purge') ORDER BY 1`)).rows as Json[];
    expect(found).toHaveLength(3);
    for (const item of found) {
      expect(item).toMatchObject({ definer: true, config: ['search_path=pg_catalog'], owner: 'dz23_migrator', publica: false, app: true });
      expect(item.args).not.toMatch(/tenant|company/u);
    }
    const sendId = await waiting();
    const claim = 'SELECT * FROM dz23_private.outside_send_claim($1::uuid, $2::text[])';
    expect(await codeOf(null, claim, [sendId, ['cobranca_gerar']]), 'sem empresa na transação').toBe('42501');
    expect(await inCompany(B, async () => (await asApp.query(claim, [sendId, ['cobranca_gerar']])).rows), 'outra empresa do mesmo inquilino').toEqual([]);
    expect(await inCompany(B, async () => (await asApp.query('SELECT id FROM public.outside_sends')).rows)).toEqual([]);
    const turn = (await database.withTenantScope(A, (tx) => sends.claim(tx, A, sendId, ['cobranca_gerar'])))!;
    expect(await database.withTenantScope(A, (tx) => sends.claim(tx, A, sendId, ['cobranca_gerar'])), 'a vez é de um só').toBeNull();
    expect(await database.withTenantScope(A, (tx) => sends.finish(tx, A, { ...turn, token: randomUUID() }, { state: 'enviado' })), 'ficha de outro').toBe(false);
    expect(await database.withTenantScope(B, (tx) => sends.finish(tx, B, turn, { state: 'enviado' })), 'empresa B com a ficha da A').toBe(false);
    expect(await database.withTenantScope(A, (tx) => sends.finish(tx, A, turn, { state: 'nao_saiu', code: 'SINTETICO' }))).toBe(true);
    expect(await database.withTenantScope(A, (tx) => sends.finish(tx, A, turn, { state: 'enviado' })), 'concluir de novo').toBe(false);
  });

  it('condições 3 e 5: agendador, verificador e trabalhador de mensagens não leem, não gravam e não executam nada da fila', async () => {
    for (const role of ['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker']) {
      const [held] = (await admin.query(`SELECT has_any_column_privilege($1, 'public.outside_sends', 'SELECT, INSERT, UPDATE') OR has_table_privilege($1, 'public.outside_sends', 'DELETE, TRUNCATE') AS tabela,
        has_function_privilege($1, 'dz23_private.outside_send_claim(uuid, text[])', 'EXECUTE') OR has_function_privilege($1, 'dz23_private.outside_send_finish(uuid, uuid, text, text, integer)', 'EXECUTE')
        OR has_function_privilege($1, 'dz23_private.outside_send_purge(integer, integer)', 'EXECUTE') AS funcoes`, [role])).rows as Json[];
      expect(held, role).toEqual({ tabela: false, funcoes: false });
    }
  });

  it('condição 4: a linha nasce aguardando, com zero tentativas; ninguém insere uma já enviada nem com a vez tomada', async () => {
    const values = [randomUUID(), A.tenantId, A.companyId, randomUUID()];
    const insert = (columns = '', extra = '') => `INSERT INTO public.outside_sends (id, tenant_id, company_id, kind, record_id, send_key, requested_by${columns}) VALUES ($1, $2, $3, 'cobranca_gerar', $4, 'k', 'ana'${extra})`;
    expect(await inCompany(A, async () => { await asApp.query(insert(), values); return (await asApp.query('SELECT state, attempts, lease_until, finished_at FROM public.outside_sends WHERE id = $1', [values[0]])).rows; }))
      .toEqual([{ state: 'aguardando', attempts: 0, lease_until: null, finished_at: null }]);
    for (const [column, value] of [['state', "'enviado'"], ['attempts', '1'], ['lease_token', 'gen_random_uuid()'], ['lease_until', 'now()'], ['finished_at', 'now()'], ['result_code', "'X'"], ['next_attempt_at', 'now()'], ['created_at', 'now()']]) {
      expect(await codeOf(A, insert(`, ${column}`, `, ${value}`), values), column).toBe('42501');
    }
    expect(await codeOf(B, insert(), values), 'na empresa de outro').toBe('42501');
  });

  it('limpeza: terminado antigo some, pedido aberto há mais de 7 dias vira incerto e perde o conteúdo, e o prazo tem piso', async () => {
    const { chargeId } = await charged();
    await action(CANCELAR, { params: { id: chargeId }, body: { reason: 'SINTETICO' } });
    await rows("UPDATE public.outside_sends SET created_at = now() - interval '8 days' WHERE state = 'aguardando' AND company_id = $1", A.companyId);
    await rows("UPDATE public.outside_sends SET finished_at = now() - interval '91 days' WHERE state = 'enviado' AND company_id = $1", A.companyId);
    expect(await database.withTenantScope(A, (tx) => sends.purge(tx, A, 90, 100))).toBe(1);
    expect(await sendsOf(chargeId)).toEqual([expect.objectContaining({ kind: 'cobranca_cancelar', state: 'incerto', result_code: 'OUTSIDE_SEND_EXPIRED', vazio: true })]);
    expect(await codeOf(A, 'SELECT dz23_private.outside_send_purge(1, 100)')).toBe('22023');
  });

  it('o limite: concluída só volta com prova de que nada saiu, e a resposta que chega depois da falha não conta de novo', async () => {
    const answer = await action(COBRAR, { params: { id: await installment() }, body: { kind: 'boleto_pix' } });
    expect(await codeOf(A, "UPDATE public.connection_daily_usage SET status = 'devolvida' WHERE operation_id = $1", [answer.pedido])).toBe('23514');
    failure = { error: new PaymentProviderError('PAYMENT_PROVIDER_REJECTED', 422, 'SINTETICO'), times: 1 };
    await routine();
    expect(await spent(answer.pedido)).toBe('devolvida');
    await inCompany(A, async () => {
      await asApp.query("UPDATE public.connection_daily_usage SET status = 'concluida' WHERE operation_id = $1", [answer.pedido]);
      expect((await asApp.query('SELECT status FROM public.connection_daily_usage WHERE operation_id = $1', [answer.pedido])).rows).toEqual([{ status: 'devolvida' }]);
    });
  });

  it('desfeita a gravação da cobrança, o envio some junto', async () => {
    const installmentId = await installment();
    const service = new ChargesService<unknown>({ ...chargesServiceOptions(app, { router: routed(router) }) });
    const count = since();
    await expect(service.create({ ...person(), audit: async () => { throw new Error('trilha SINTETICA fora do ar'); } }, A, { installmentId, kind: 'boleto_pix', idempotencyKey: `tela-${randomUUID()}` })).rejects.toThrow('trilha');
    expect([await chargesOf(installmentId), await rows('SELECT id FROM public.outside_sends WHERE company_id = $1', A.companyId), count()]).toEqual([[], [], { criou: 0, cancelou: 0 }]);
  });

  it('as rotas provadas aqui são as que a tabela de garantias diz', () => {
    expect(new DrizzleChargesRepository(database).sends).toBeInstanceOf(DrizzleOutsideSendsRepository);
    expect(Object.keys(KEYED_ROUTES)).toEqual(expect.arrayContaining(KEYED));
  });
});
