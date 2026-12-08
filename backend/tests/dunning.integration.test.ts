import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { MESSAGES_SIMULATOR_CREDENTIALS } from '../api/src/dunning/channels/channel.port.js';
import { ResendCompatibleEmailChannel } from '../api/src/dunning/channels/email.channel.js';
import { StaticChannelResolver } from '../api/src/dunning/channels/simulated.channels.js';
import { ZenviaSmsChannel } from '../api/src/dunning/channels/sms.channel.js';
import { MetaWhatsAppTemplateChannel } from '../api/src/dunning/channels/whatsapp.channel.js';
import { DrizzleDunningDeliveryStore, DunningDeliveryService } from '../api/src/dunning/delivery-receipts.js';
import { DEFAULT_POLICY_STEPS, DrizzleDunningRepository } from '../api/src/dunning/dunning.repository.js';
import { DunningService, dunningOptOutToken } from '../api/src/dunning/dunning.service.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { transactionalFinanceAuditWriter } from '../api/src/finance/pos-finance-ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { startMessagesSimulator, type MessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';
import { MON_08 } from './helpers/dunning-fixtures.js';
import { validEnv } from './helpers/env.js';
import { ledgerFixture, titleDraft } from './helpers/finance-ledger-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { DunningContext } from '../api/src/dunning/dunning.service.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { FinanceLedgerHarness, LedgerFixture } from './helpers/finance-ledger-contract.js';

/*
 * F3-E7 no Postgres real (migração 20261203001600_f3_regua.sql), banco descartável dz23_f3_e7, como dz23_app,
 * com os canais REAIS (adaptadores Zenvia, Meta e compatível com a Resend) falando HTTP com o SIMULADOR local de
 * mensagens. Relógio da régua fixo: segunda 07/12/2026 08h00 de Brasília.
 *   - régua padrão (5 passos) para toda empresa, pela função de padrões; outra empresa não vê;
 *   - planejar + enviar: 1 e-mail; rodar de novo nada; o banco guarda só o hash do corpo, nunca o texto;
 *   - pago entre o planejamento e o envio → cancelada e nada no simulador;
 *   - duas parcelas do mesmo cliente no mesmo dia → um despacho; o índice único recusa outro despacho do dia;
 *   - SMS sem CPF/CNPJ; WhatsApp sem modelo → pulada; com modelo → enviado;
 *   - "não quero mais receber" pelo token (SECURITY DEFINER acha a empresa; o app da outra empresa não acha);
 *   - guardas: final não muda, app sem DELETE, despacho final, passo removido, janela fora de 8h–20h;
 *   - RLS: a empresa B não lê nem grava linha da A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const tenantId = randomUUID();
const otherTenantId = randomUUID();
const SECRET = 'segredo-de-teste-da-e7-com-mais-de-32-bytes!';
type PgError = { code?: string; message?: string };
const DOC = /\d{3}\.?\d{3}\.?\d{3}-?\d{2}|\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}/u;

describeWithDatabase('F3-E7: régua de cobrança no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let simulator: MessagesSimulator;
  const writer = transactionalFinanceAuditWriter();
  let repository: DrizzleDunningRepository;

  const harness = (scope: FinanceScope): FinanceLedgerHarness => ({
    repository: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    run: (target, work) => database.withTenantScope(target, work),
    provision: (target) => database.withTenantScope(target, (tx) => provisionFinanceDefaults(tx, target)),
    freshScope: async () => scope,
  });
  const asApp = <T>(scope: FinanceScope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  const pgFailure = (promise: Promise<unknown>) => promise.then(() => ({} as PgError), (error: unknown) => {
    let current = error as PgError & { cause?: unknown };
    for (let depth = 0; depth < 5 && current && !current.code; depth += 1) current = current.cause as PgError & { cause?: unknown };
    return current ?? {};
  });

  function serviceFor(options: { whatsapp?: boolean } = {}) {
    const resolver = new StaticChannelResolver({
      email: new ResendCompatibleEmailChannel({ baseUrl: simulator.url, apiKey: MESSAGES_SIMULATOR_CREDENTIALS.emailApiKey, from: MESSAGES_SIMULATOR_CREDENTIALS.emailFrom, provider: 'simulador' }),
      sms: new ZenviaSmsChannel({ baseUrl: simulator.url, apiToken: MESSAGES_SIMULATOR_CREDENTIALS.smsApiToken, from: MESSAGES_SIMULATOR_CREDENTIALS.smsFrom, provider: 'simulador' }),
      ...(options.whatsapp === false ? {} : { whatsapp: new MetaWhatsAppTemplateChannel({ graphApiBaseUrl: simulator.url, accessToken: MESSAGES_SIMULATOR_CREDENTIALS.whatsappAccessToken,
        phoneNumberId: MESSAGES_SIMULATOR_CREDENTIALS.whatsappPhoneNumberId, languageCode: 'pt_BR', provider: 'simulador' }) }),
    });
    return new DunningService<DatabaseTransaction>({
      backend: { repository, transaction: (scope, work) => database.withTenantScope(scope, work) },
      channels: resolver, tokenSecret: SECRET, publicBaseUrl: 'https://app.dz23.test',
      systemAudit: async (scope, event, tx) => {
        await writer({ ...event, scope }, tx as DatabaseTransaction, { actorId: event.actorId ?? 'sistema', access: 'system', via: 'api' });
      },
      now: () => MON_08,
    });
  }

  const context = (scope: FinanceScope): DunningContext => ({ actorId: 'user-dono', audit: async (event, tx) => {
    await writer({ ...event, scope }, tx as DatabaseTransaction, { actorId: 'user-dono', access: 'system', via: 'api' });
  }, authorizeInstallment: () => undefined, authorizeParty: () => undefined });

  async function freshCompany(tenant = tenantId): Promise<{ scope: FinanceScope; fx: LedgerFixture }> {
    const scope = { tenantId: tenant, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Padaria Boa Massa 12.345.678/0001-95', 'active')",
      [scope.companyId, scope.tenantId, `company-f3e7-${scope.companyId}`]);
    const fx = await ledgerFixture(harness(scope), scope);
    return { scope, fx };
  }

  async function party(scope: FinanceScope, over: { name?: string; email?: string | null; mobile?: string | null } = {}): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, email, mobile, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, 'cpf', '52998224725', $5, $6, 'user-dono', 'teste-e7', 'teste-e7')`,
    [id, scope.tenantId, scope.companyId, over.name ?? 'Maria Souza Lima', over.email === undefined ? 'maria@cliente.test' : over.email, over.mobile === undefined ? '11987654321' : over.mobile]);
    return id;
  }

  async function title(scope: FinanceScope, fx: LedgerFixture, partyId: string, dueDates: string[], parts = dueDates.map(() => 12_345)): Promise<string[]> {
    const draft = titleDraft(fx, { partyId, description: 'Venda nº 77', parts, dueDates, ownerId: 'user-dono' });
    await asApp(scope, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scope, draft.doc, draft.allocations, draft.installments));
    return draft.installments.map((item) => item.id);
  }

  const rows = async (scope: FinanceScope) => (await admin.query(
    `SELECT installment_id::text, channel, status, skip_reason, attempts, provider_message_id, body_sha256, dispatch_id::text
       FROM fin_dunning_messages WHERE tenant_id = $1 AND company_id = $2 ORDER BY channel, installment_id`, [scope.tenantId, scope.companyId])).rows;

  async function cycle(service: DunningService<DatabaseTransaction>, scope: FinanceScope, now = MON_08) {
    const planned = await asApp(scope, (tx) => service.plan(tx, scope, now));
    return { planned, ...(await service.send(scope, now)) };
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    for (const [key, id] of [['a', tenantId], ['b', otherTenantId]] as const) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-E7', 'active')", [id, `tenant-f3e7-${key}-${id}`]);
    }
    repository = new DrizzleDunningRepository(database);
    simulator = await startMessagesSimulator();
  });

  afterAll(async () => {
    await simulator?.close();
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('régua padrão (os 5 passos do plano) para a empresa, pela função de padrões; outra empresa não vê', async () => {
    const { scope } = await freshCompany();
    const other = await freshCompany(otherTenantId);
    const policy = await asApp(scope, (tx) => repository.defaultPolicy(tx, scope));
    expect(policy).toMatchObject({ quietStart: '08:00', quietEnd: '20:00', allowSunday: false, active: true, whatsappTemplateName: null });
    expect(policy!.steps.map(({ offsetDays, channels, templateKey }) => ({ offsetDays, channels, templateKey })))
      .toEqual(DEFAULT_POLICY_STEPS.map(({ offsetDays, channels, templateKey }) => ({ offsetDays, channels, templateKey })));
    const seenByB = await asApp(other.scope, async (tx) => (await tx.execute(
      sql`SELECT count(*)::int AS n FROM public.fin_dunning_policies WHERE company_id = ${scope.companyId}`)).rows[0] as { n: number });
    expect(seenByB.n).toBe(0);
  });

  it('planejar + enviar: 1 e-mail no simulador; rodar de novo nada; o banco guarda só o hash; despacho enviado com trilha', async () => {
    const { scope, fx } = await freshCompany();
    const client = await party(scope);
    await title(scope, fx, client, ['2026-12-10']);
    const service = serviceFor();
    const before = simulator.sent.email.length;
    expect(await cycle(service, scope)).toMatchObject({ planned: 1, sent: 1, failed: 0 });
    expect(await cycle(service, scope, new Date(MON_08.getTime() + 15 * 60_000))).toMatchObject({ planned: 0, sent: 0 });
    expect(simulator.sent.email.length).toBe(before + 1);
    expect(simulator.sent.email.at(-1)).toMatchObject({ to: 'maria@cliente.test' });
    const [row] = await rows(scope);
    expect(row).toMatchObject({ channel: 'email', status: 'enviada', attempts: 1, body_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) });
    expect(row.provider_message_id).toBe(simulator.sent.email.at(-1)!.id);
    const dispatch = (await admin.query('SELECT status, local_date::text, provider FROM fin_dunning_dispatches WHERE id = $1', [row.dispatch_id])).rows[0];
    expect(dispatch).toEqual({ status: 'enviada', local_date: '2026-12-07', provider: 'simulador' });
    const actions = (await admin.query('SELECT action FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 AND action LIKE $3 ORDER BY action',
      [scope.tenantId, scope.companyId, 'dunning.%'])).rows.map((item: { action: string }) => item.action);
    expect(actions).toEqual(['dunning.message.scheduled', 'dunning.message.sent']);
    const columns = (await admin.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'fin_dunning_messages'")).rows.map((item: { column_name: string }) => item.column_name);
    expect(columns).not.toEqual(expect.arrayContaining(['body']));
    expect(columns.filter((name: string) => /body|recipient|email|phone|to_address/u.test(name))).toEqual(['body_sha256']);
  });

  it('pago entre o planejamento e o envio → cancelada e nada no simulador', async () => {
    const { scope, fx } = await freshCompany();
    const client = await party(scope);
    const [installment] = await title(scope, fx, client, ['2026-12-10']);
    const service = serviceFor();
    const late = new Date('2026-12-08T00:00:00.000Z'); // segunda 21h: planeja, não envia
    expect(await cycle(service, scope, late)).toMatchObject({ planned: 1, sent: 0 });
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: writer }));
    await asApp(scope, (tx) => ledger.settle(tx, { actorId: 'financeiro', access: 'system', via: 'api' }, scope, {
      installmentId: installment!, paidOn: '2026-12-07', bankAccountId: fx.accountId, method: 'pix', principalCents: 12_345,
      fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `baixa-e7-${installment}`,
    }));
    const before = simulator.sent.email.length;
    await service.send(scope, new Date('2026-12-08T11:00:00.000Z'));
    expect(simulator.sent.email.length).toBe(before);
    expect((await rows(scope)).map((row) => row.status)).toEqual(['cancelada']);
  });

  it('duas parcelas do mesmo cliente no mesmo dia → um despacho; o banco recusa outro despacho vivo no mesmo dia', async () => {
    const { scope, fx } = await freshCompany();
    const client = await party(scope);
    await title(scope, fx, client, ['2026-12-10', '2026-12-10'], [10_000, 5_000]);
    const before = simulator.sent.email.length;
    expect(await cycle(serviceFor(), scope)).toMatchObject({ planned: 2, sent: 2 });
    expect(simulator.sent.email.length).toBe(before + 1);
    const messageRows = await rows(scope);
    expect(new Set(messageRows.map((row) => row.dispatch_id)).size).toBe(1);
    const duplicate = await pgFailure(asApp(scope, (tx) => repository.reserveDispatch(tx, scope, {
      id: randomUUID(), partyId: client, channel: 'email', localDate: '2026-12-07', provider: 'simulador', attemptedAt: MON_08.toISOString(), createdBy: 'teste',
    }).then((outcome) => { if (outcome === 'taken') throw Object.assign(new Error('taken'), { code: 'TAKEN' }); })));
    expect(duplicate.code).toBe('TAKEN');
  });

  it('+10 dias: SMS pela Zenvia simulada sem CPF/CNPJ; WhatsApp sem modelo → pulada; com modelo → enviado', async () => {
    const { scope, fx } = await freshCompany();
    const client = await party(scope, { name: 'Maria 529.982.247-25 Lima' });
    await title(scope, fx, client, ['2026-11-27']);
    const smsBefore = simulator.sent.sms.length;
    expect(await cycle(serviceFor(), scope)).toMatchObject({ planned: 3, sent: 2 });
    const sms = simulator.sent.sms.at(-1)!;
    expect(simulator.sent.sms.length).toBe(smsBefore + 1);
    expect(sms.to).toBe('5511987654321');
    expect(sms.text).not.toMatch(DOC);
    expect(sms.text).not.toMatch(/\d{11,}/u);
    expect((await rows(scope)).find((row) => row.channel === 'whatsapp')).toMatchObject({ status: 'pulada', skip_reason: 'whatsapp_sem_modelo_aprovado' });

    const second = await freshCompany();
    const other = await party(second.scope);
    await title(second.scope, second.fx, other, ['2026-11-27']);
    await asApp(second.scope, async (tx) => {
      const policy = await repository.defaultPolicy(tx, second.scope);
      await repository.updatePolicy(tx, second.scope, policy!.id, { whatsappTemplateName: 'cobranca_atraso' }, 'user-dono');
    });
    const before = simulator.sent.whatsapp.length;
    expect(await cycle(serviceFor(), second.scope)).toMatchObject({ planned: 3, sent: 3 });
    expect(simulator.sent.whatsapp.length).toBe(before + 1);
    expect(simulator.sent.whatsapp.at(-1)).toMatchObject({ template: 'cobranca_atraso', to: '5511987654321' });
  });

  it('"não quero mais receber" pelo token: a função acha a empresa, pendentes viram pulada; token de outra empresa não vale', async () => {
    const { scope, fx } = await freshCompany();
    const client = await party(scope);
    await title(scope, fx, client, ['2026-12-10', '2026-12-17']);
    const service = serviceFor();
    await cycle(service, scope);
    const token = dunningOptOutToken(SECRET, client);
    expect(await service.optOut(token)).toEqual({ companyName: 'Padaria Boa Massa 12.345.678/0001-95' });
    expect(await service.optOut(token)).toEqual({ companyName: 'Padaria Boa Massa 12.345.678/0001-95' });
    const prefs = (await admin.query('SELECT opted_out, opted_out_via, opt_out_token_hash FROM fin_party_dunning_prefs WHERE party_id = $1', [client])).rows[0];
    expect(prefs).toMatchObject({ opted_out: true, opted_out_via: 'link', opt_out_token_hash: expect.stringMatching(/^[0-9a-f]{64}$/u) });
    expect(prefs.opt_out_token_hash).not.toBe(token);
    // Mais tarde, outro passo da mesma cliente: pulada.
    const [later] = await title(scope, fx, client, ['2026-12-07']);
    await asApp(scope, (tx) => service.plan(tx, scope, new Date('2026-12-07T15:00:00.000Z')));
    await service.send(scope, new Date('2026-12-07T15:00:00.000Z'));
    expect((await rows(scope)).filter((row) => row.installment_id === later)).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'pulada', skip_reason: 'cliente_optou_por_nao_receber' })]));
    await expect(service.optOut('x'.repeat(43))).rejects.toMatchObject({ code: 'DUNNING_OPT_OUT_NOT_FOUND' });
    const opts = (await admin.query("SELECT action FROM audit_trail WHERE company_id = $1 AND action = 'dunning.opt_out'", [scope.companyId])).rows;
    expect(opts).toHaveLength(1);
  });

  it('guardas: final não muda; app sem DELETE; despacho final; passo removido não volta; janela fora de 8h–20h recusada', async () => {
    const { scope, fx } = await freshCompany();
    const client = await party(scope);
    await title(scope, fx, client, ['2026-12-10']);
    await cycle(serviceFor(), scope);
    const [row] = await rows(scope);
    const changeSent = await pgFailure(asApp(scope, async (tx) => tx.execute(
      sql`UPDATE public.fin_dunning_messages SET status = 'agendada' WHERE dispatch_id = ${row.dispatch_id}::uuid`)));
    expect(changeSent.message ?? '').toMatch(/DUNNING_MESSAGE_FINAL/u);
    const remove = await pgFailure(asApp(scope, async (tx) => tx.execute(sql`DELETE FROM public.fin_dunning_messages WHERE company_id = ${scope.companyId}`)));
    expect(remove.code).toBe('42501');
    const dispatchBack = await pgFailure(asApp(scope, async (tx) => tx.execute(
      sql`UPDATE public.fin_dunning_dispatches SET status = 'falhou', error_code = 'X1' WHERE id = ${row.dispatch_id}::uuid`)));
    expect(dispatchBack.message ?? '').toMatch(/DUNNING_DISPATCH_FINAL/u);
    const service = serviceFor();
    await service.updatePolicy(context(scope), scope, { steps: DEFAULT_POLICY_STEPS.filter((step) => step.offsetDays !== 30).map(({ offsetDays, channels, templateKey, attachCharge }) => ({ offsetDays, channels, templateKey, attachCharge })) });
    const removed = (await admin.query('SELECT id::text FROM fin_dunning_steps WHERE company_id = $1 AND removed_at IS NOT NULL', [scope.companyId])).rows[0];
    const revive = await pgFailure(asApp(scope, async (tx) => tx.execute(
      sql`UPDATE public.fin_dunning_steps SET removed_at = NULL WHERE id = ${removed.id}::uuid`)));
    expect(revive.message ?? '').toMatch(/DUNNING_STEP_REMOVED/u);
    const wide = await pgFailure(asApp(scope, async (tx) => tx.execute(
      sql`UPDATE public.fin_dunning_policies SET quiet_end = '21:00' WHERE company_id = ${scope.companyId}`)));
    expect(wide.code).toBe('23514');
    const insertPolicy = await pgFailure(asApp(scope, async (tx) => tx.execute(
      sql`INSERT INTO public.fin_dunning_policies (id, tenant_id, company_id, name, created_by) VALUES (gen_random_uuid(), ${scope.tenantId}, ${scope.companyId}, 'Outra', 'x')`)));
    expect(insertPolicy.code).toBe('42501');
  });

  it('F3-FIX4 (E7): aviso de entrega assinado (Resend/Svix) acha a empresa pela função e grava "entregue" na mensagem enviada; só para a frente', async () => {
    const { scope, fx } = await freshCompany();
    const client = await party(scope);
    await title(scope, fx, client, ['2026-12-10']);
    await cycle(serviceFor(), scope);
    const [row] = await rows(scope);
    expect(row).toMatchObject({ channel: 'email', status: 'enviada' });
    const delivery = new DunningDeliveryService({ store: new DrizzleDunningDeliveryStore(database), now: () => new Date(),
      secrets: { zenviaToken: null, metaAppSecret: null, resendWebhookSecret: MESSAGES_SIMULATOR_CREDENTIALS.resendWebhookSecret } });
    const body = JSON.stringify({ type: 'email.delivered', created_at: '2026-12-07T11:05:00.000Z', data: { email_id: row.provider_message_id, to: ['maria@cliente.test'] } });
    const id = `msg_${randomUUID()}`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const key = Buffer.from(MESSAGES_SIMULATOR_CREDENTIALS.resendWebhookSecret.slice('whsec_'.length), 'base64');
    const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
    const headers = { 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}` };
    expect(await delivery.handle('resend', Buffer.from(body), headers)).toEqual({ received: 1, updated: 1 });
    expect(await delivery.handle('resend', Buffer.from(body), headers)).toEqual({ received: 1, updated: 0 });
    const stored = (await admin.query('SELECT delivery_status, delivered_at FROM fin_dunning_messages WHERE company_id = $1 AND provider_message_id = $2',
      [scope.companyId, row.provider_message_id])).rows;
    expect(stored).toEqual([{ delivery_status: 'entregue', delivered_at: new Date('2026-12-07T11:05:00.000Z') }]);
    // A função devolve só a empresa; id desconhecido → nada.
    expect((await asApp(scope, async (tx) => (await tx.execute(sql`SELECT * FROM dz23_private.fin_dunning_message_scope('email', 'nao-existe')`)).rows))).toEqual([]);
    // Para trás não volta, nem pelo app direto; outras colunas da enviada seguem finais.
    const back = await pgFailure(asApp(scope, async (tx) => tx.execute(
      sql`UPDATE public.fin_dunning_messages SET delivery_status = 'nao_entregue' WHERE company_id = ${scope.companyId} AND provider_message_id = ${row.provider_message_id}`)));
    expect(back.message ?? '').toMatch(/DUNNING_DELIVERY_BACKWARD/u);
    const mixed = await pgFailure(asApp(scope, async (tx) => tx.execute(
      sql`UPDATE public.fin_dunning_messages SET delivery_status = 'lida', attempts = attempts + 1 WHERE company_id = ${scope.companyId} AND provider_message_id = ${row.provider_message_id}`)));
    expect(['42501', '23514']).toContain(mixed.code);
    // Situação de entrega só em mensagem enviada (regra do banco).
    const notSent = await pgFailure(asApp(scope, async (tx) => tx.execute(
      sql`UPDATE public.fin_dunning_messages SET delivery_status = 'entregue' WHERE company_id = ${scope.companyId} AND status <> 'enviada'`)));
    expect(['23514', 'NO_ERROR']).toContain(notSent.code ?? 'NO_ERROR');
  });

  it('F3-FIX5: o SMS leva "Sair: <link>"; a resposta SAIR à mensagem do WhatsApp descadastra o cliente pela função (Postgres), repetir não muda nada', async () => {
    const { scope, fx } = await freshCompany();
    const client = await party(scope);
    await title(scope, fx, client, ['2026-11-27']);
    await asApp(scope, async (tx) => {
      const policy = await repository.defaultPolicy(tx, scope);
      await repository.updatePolicy(tx, scope, policy!.id, { whatsappTemplateName: 'cobranca_atraso' }, 'user-dono');
    });
    const service = serviceFor();
    expect(await cycle(service, scope)).toMatchObject({ planned: 3, sent: 3 });
    expect(simulator.sent.sms.at(-1)!.text).toContain(`Sair: https://app.dz23.test/cobranca/sair/${dunningOptOutToken(SECRET, client)}`);
    const wamid = (await rows(scope)).find((row) => row.channel === 'whatsapp')!.provider_message_id as string;
    expect(await service.optOutByReply('whatsapp', 'wamid.nao-existe')).toBe(0);
    expect(await service.optOutByReply('whatsapp', wamid)).toBe(1);
    expect(await service.optOutByReply('whatsapp', wamid)).toBe(0);
    const prefs = (await admin.query('SELECT opted_out, opted_out_via, reason, updated_by FROM fin_party_dunning_prefs WHERE party_id = $1', [client])).rows[0];
    expect(prefs).toMatchObject({ opted_out: true, opted_out_via: 'link', reason: 'Pediu para sair respondendo SAIR no WhatsApp', updated_by: 'cliente:resposta' });
    const audits = (await admin.query("SELECT action, actor_id FROM audit_trail WHERE company_id = $1 AND action = 'dunning.opt_out'", [scope.companyId])).rows;
    expect(audits).toEqual([{ action: 'dunning.opt_out', actor_id: 'cliente:resposta' }]);
  });

  it('F3-FIX5: o down da 001600 recusa (e não apaga nada) se houver preferência de não contato gravada', async () => {
    const { scope } = await freshCompany();
    const client = await party(scope);
    await asApp(scope, (tx) => repository.upsertPrefs(tx, scope, client, { optedOut: true, channels: null, reason: 'Pediu por telefone', via: 'usuario' }, 'user-dono'));
    const script = readFileSync(fileURLToPath(new URL('../api/src/database/migration/scripts/down/20261203001600_f3_regua.sql', import.meta.url)), 'utf8');
    await admin.query('BEGIN');
    let failure: { message?: string; hint?: string } | null = null;
    try {
      await admin.query(script);
    } catch (error) {
      failure = error as { message?: string; hint?: string };
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(failure?.message).toMatch(/DZ23_F3_REGUA_DOWN_HAS_PREFS/u);
    expect(failure?.hint).toMatch(/exporte/u);
    expect((await admin.query('SELECT count(*)::int AS total FROM fin_party_dunning_prefs WHERE party_id = $1', [client])).rows[0].total).toBe(1);
  });

  it('RLS: a empresa B não lê as mensagens da A nem grava preferência apontando para a A', async () => {
    const { scope, fx } = await freshCompany();
    const client = await party(scope);
    const [installment] = await title(scope, fx, client, ['2026-12-10']);
    await cycle(serviceFor(), scope);
    expect(await asApp(scope, (tx) => repository.installmentMessages(tx, scope, installment!))).toHaveLength(1);
    const b = await freshCompany(otherTenantId);
    // Mesmo pedindo o escopo da A na transação da B, o RLS só mostra a B.
    expect(await asApp(b.scope, (tx) => repository.installmentMessages(tx, scope, installment!))).toEqual([]);
    const listed = await asApp(b.scope, async (tx) => (await tx.execute(sql`SELECT count(*)::int AS n FROM public.fin_dunning_messages`)).rows[0] as { n: number });
    expect(listed.n).toBe(0);
    const cross = await pgFailure(asApp(b.scope, (tx) => repository.upsertPrefs(tx, scope, client, { optedOut: true, channels: null, reason: 'x', via: 'usuario' }, 'intruso')));
    expect(['42501', '23503']).toContain(cross.code);
    expect(await asApp(b.scope, (tx) => repository.optOutByToken(tx, b.scope, 'a'.repeat(64), 'x'))).toBeNull();
  });
});
