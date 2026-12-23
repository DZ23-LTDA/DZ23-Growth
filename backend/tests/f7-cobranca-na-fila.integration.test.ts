import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { MESSAGES_SIMULATOR_CREDENTIALS } from '../api/src/dunning/channels/channel.port.js';
import { DrizzleDunningRepository } from '../api/src/dunning/dunning.repository.js';
import { DunningService } from '../api/src/dunning/dunning.service.js';
import { DunningConsentService } from '../api/src/dunning/whatsapp-consent.js';
import { DrizzleDunningWhatsappQueue, dunningOutboundPolicy } from '../api/src/dunning/whatsapp-queue.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { transactionalFinanceAuditWriter } from '../api/src/finance/pos-finance-ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { CallbackChannelProvider, ChannelProviderRegistry, createOmnichannelOutboxProcessor, DrizzleOmnichannelRepository, OmnichannelOutboxWorker } from '../api/src/omnichannel/index.js';
import { dueOutboxScopes } from '../api/src/omnichannel/outbox-ticker.js';
import { startMessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';
import { MON_08, TUE_08 } from './helpers/dunning-fixtures.js';
import { validEnv } from './helpers/env.js';
import { createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { ledgerFixture, titleDraft } from './helpers/finance-ledger-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ChannelProvider } from '../api/src/omnichannel/index.js';
import type { LedgerFixture } from './helpers/finance-ledger-contract.js';

/*
 * F7-B7 no Postgres real (migração 20270101000800), como dz23_app. Relógio da régua: segunda 07/12/2026 08h00 de Brasília.
 *   1. migração: up → down → up, isolamento, privilégio e a função das empresas vencidas;
 *   2. a cobrança entra na conversa do cliente e volta à régua como enviada;
 *   3. parcela paga ou renegociada com a mensagem na fila: nada sai;
 *   4. virada: despacho antigo, enviado ou no meio, não repete;
 *   5. processo derrubado (SIGKILL) depois de o provedor aceitar: um envio, dia gasto, nenhuma repetição;
 *   6. três processos rodando a rotina de 1 minuto juntos: cada cobrança sai uma vez;
 *   7. prazo: aviso, virada sozinha e "cobrar à mão".
 * O provedor é o simulador nosso, no loopback: não prova a Meta. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const upSql = readFileSync(new URL('20270101000800_f7_cobranca_na_fila.sql', scripts), 'utf8');
const downSql = readFileSync(new URL('down/20270101000800_f7_cobranca_na_fila.sql', scripts), 'utf8');
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

type Scope = { tenantId: string; companyId: string };
type Row = Record<string, unknown>;
type PgError = { code?: string; message?: string; cause?: PgError };
const DAY_MS = 86_400_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeWithDatabase('F7-B7: cobrança por WhatsApp pela fila única no Postgres real', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const writer = transactionalFinanceAuditWriter();
  let database: DatabaseService;
  let repository: DrizzleDunningRepository;
  let sequence = 0;
  const number = () => `119${String(50_000_000 + Math.floor(Math.random() * 9_000_000) + (sequence += 1)).slice(-8)}`;

  const run = <T>(scope: Scope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  const rows = async (scope: Scope, text: string, ...values: unknown[]) => {
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = (await admin.query<Row>(text, values)).rows;
      await admin.query('COMMIT');
      return result;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  };
  const appError = (scope: Scope, statement: string) => run(scope, (tx) => tx.execute(statement)).then(() => 'sem erro', (error: PgError) => error.cause?.code ?? error.code);

  /** Empresa com modelo configurado; `transition` = quando a versão entrou (sem valor, é empresa nova). */
  async function company(transition: Date | null = MON_08): Promise<{ scope: Scope; fx: LedgerFixture }> {
    const scope = (await createTenantWithCompanies(admin, 'f7b7', 1)).scopes[0] as Scope;
    const fx = await ledgerFixture({ repository: new DrizzleFinanceLedgerRepository(), setup: new DrizzleFinanceSetupRepository(), run, provision: (target) => run(target, (tx) => provisionFinanceDefaults(tx, target)), freshScope: async () => scope }, scope);
    await rows(scope, "UPDATE public.fin_dunning_policies SET whatsapp_template_name = 'cobranca_atraso' WHERE company_id = $1", scope.companyId);
    if (transition) await rows(scope, "INSERT INTO public.messaging_dunning_consent (tenant_id, company_id, mode, created_at) VALUES ($1, $2, 'transicao', $3)", scope.tenantId, scope.companyId, transition.toISOString());
    return { scope, fx };
  }
  async function debtor(scope: Scope, fx: LedgerFixture) {
    const id = randomUUID();
    const phone = number();
    await rows(scope, `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, mobile, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer']::text[], 'Cliente SINTETICO', $4, 'dono', 'teste:f7b7', 'teste:f7b7')`, id, scope.tenantId, scope.companyId, phone);
    const draft = titleDraft(fx, { partyId: id, parts: [12_345], dueDates: ['2026-11-27'], ownerId: 'dono' }); // +10 dias: o passo com WhatsApp
    await run(scope, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scope, draft.doc, draft.allocations, draft.installments));
    return { id, phone: `55${phone}`, installmentId: draft.installments[0]!.id };
  }
  function regua(now: Date) {
    const systemAudit = async (scope: Scope, event: Record<string, unknown> & { actorId?: string }, tx: unknown) => {
      await writer({ ...event, scope } as Parameters<typeof writer>[0], tx as DatabaseTransaction, { actorId: event.actorId ?? 'sistema', access: 'system', via: 'api' });
    };
    return new DunningService<DatabaseTransaction>({
      backend: { repository, transaction: run },
      channels: { resolve: async (_scope, channel) => (channel === 'whatsapp' ? { queue: true, provider: 'meta_whatsapp' } : { skip: 'canal_sem_provedor' }) },
      tokenSecret: 'segredo-SINTETICO-da-b7-com-mais-de-32-bytes', publicBaseUrl: 'https://app.dz23.test', systemAudit,
      whatsappQueue: new DrizzleDunningWhatsappQueue({ database, repository, systemAudit, now: () => now }),
      whatsappPolicy: async (tx, scope, question) => (await import('../api/src/dunning/whatsapp-consent.js')).dunningConsentPolicy(() => now)(tx as DatabaseTransaction, scope, question),
      now: () => now,
    });
  }
  const queueUp = async (scope: Scope, now = MON_08) => {
    const service = regua(now);
    await run(scope, (tx) => service.plan(tx, scope, now));
    return service.send(scope, now);
  };
  const worker = (send: ChannelProvider['send'], now = MON_08) => {
    const inbox = new DrizzleOmnichannelRepository(database, undefined, dunningOutboundPolicy(repository, () => now));
    const providers = new ChannelProviderRegistry();
    providers.register(new CallbackChannelProvider('meta_whatsapp', async () => ({ state: 'healthy' }), async (input) => { await input.confirm?.(); return send(input); }));
    return new OmnichannelOutboxWorker(inbox, createOmnichannelOutboxProcessor(inbox, providers), { workerId: `f7b7-${randomUUID()}` });
  };
  const accepting = () => vi.fn<ChannelProvider['send']>(async () => ({ providerMessageId: `wamid.${randomUUID()}`, status: 'accepted' }));
  const charge = async (scope: Scope, partyId: string) => (await rows(scope, `SELECT f.status, f.skip_reason, f.error_code, d.status AS dispatch, m.delivery_status, m.reason_code, m.conversation_id
      FROM public.fin_dunning_messages f LEFT JOIN public.fin_dunning_dispatches d ON d.id = f.dispatch_id LEFT JOIN public.inbox_messages m ON m.id = d.inbox_message_id
     WHERE f.party_id = $1 AND f.channel = 'whatsapp'`, partyId))[0]!;
  const ledger = () => new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: writer }));
  const actor = { actorId: 'financeiro', access: 'system', via: 'api' } as const;
  const pay = (scope: Scope, fx: LedgerFixture, installmentId: string) => run(scope, (tx) => ledger().settle(tx, actor, scope, { installmentId, paidOn: '2026-12-07', bankAccountId: fx.accountId, method: 'pix', principalCents: 12_345,
    fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `baixa-b7-${installmentId}` }));
  const child = (scope: Scope, providerUrl: string, extra: Record<string, string> = {}) => {
    const process_ = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./helpers/f7-queda-processo.ts', import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, F7_QUEDA_DATABASE_URL: appUrl, F7_QUEDA_TENANT: scope.tenantId, F7_QUEDA_COMPANY: scope.companyId, F7_QUEDA_PROVIDER_URL: providerUrl, F7_QUEDA_RELOGIO: MON_08.toISOString(),
        F7_QUEDA_ACCESS_TOKEN: MESSAGES_SIMULATOR_CREDENTIALS.whatsappAccessToken, F7_QUEDA_PHONE_NUMBER_ID: MESSAGES_SIMULATOR_CREDENTIALS.whatsappPhoneNumberId, ...extra } });
    const state = { output: '', process: process_, exited: new Promise<NodeJS.Signals | number | null>((resolve) => process_.on('exit', (code, signal) => resolve(signal ?? code))) };
    for (const stream of [process_.stdout, process_.stderr]) stream.on('data', (chunk: Buffer) => { state.output += chunk.toString(); });
    return state;
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    repository = new DrizzleDunningRepository(database);
  });
  afterAll(async () => { await Promise.allSettled([admin.end(), database?.shutdown()]); });

  it('1. down recusa com cobrança na fila; sem ela, up → down → up; outra empresa não lê nem liga; a ligação não muda', async () => {
    const [a, b] = [await company(), await company()];
    const client = await debtor(a.scope, a.fx);
    expect(await queueUp(a.scope)).toMatchObject({ queued: 1, sent: 0 });
    const link = (await rows(a.scope, 'SELECT id, inbox_message_id FROM public.fin_dunning_dispatches WHERE party_id = $1', client.id))[0]!;

    const failure = (work: Promise<unknown>) => work.then(() => 'sem erro', (error: PgError) => error.message);
    await admin.query('BEGIN');
    expect(await failure(admin.query(downSql))).toContain('DZ23_F7_COBRANCA_NA_FILA_DOWN_COM_DADOS');
    await admin.query('ROLLBACK');
    await admin.query('BEGIN');
    try {
      const column = async () => (await admin.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'fin_dunning_dispatches' AND column_name = 'inbox_message_id'")).rows.length;
      for (const sql of ['ALTER TABLE public.fin_dunning_dispatches NO FORCE ROW LEVEL SECURITY', 'ALTER TABLE public.fin_dunning_dispatches DISABLE TRIGGER USER', 'UPDATE public.fin_dunning_dispatches SET inbox_message_id = NULL WHERE inbox_message_id IS NOT NULL',
        'SET CONSTRAINTS ALL IMMEDIATE', 'ALTER TABLE public.fin_dunning_dispatches ENABLE TRIGGER USER', 'ALTER TABLE public.fin_dunning_dispatches FORCE ROW LEVEL SECURITY']) await admin.query(sql);
      await admin.query(downSql);
      expect(await column()).toBe(0);
      await admin.query(upSql);
      expect(await column()).toBe(1);
    } finally { await admin.query('ROLLBACK'); }

    const seen = (scope: Scope) => run(scope, async (tx) => (await tx.execute(`SELECT 1 FROM public.fin_dunning_dispatches WHERE id = '${String(link.id)}'`)).rows.length);
    expect([await seen(a.scope), await seen(b.scope)]).toEqual([1, 0]);
    expect(await appError(a.scope, 'DELETE FROM public.fin_dunning_dispatches')).toBe('42501');
    expect(await appError(a.scope, 'UPDATE public.fin_dunning_dispatches SET inbox_message_id = NULL')).toBe('42501');
    // A chave leva a empresa junto: despacho da B não aponta para mensagem da A.
    const other = await debtor(b.scope, b.fx);
    expect(await appError(b.scope, `INSERT INTO public.fin_dunning_dispatches (id, tenant_id, company_id, party_id, channel, local_date, status, provider, attempted_at, created_by, updated_by, inbox_message_id)
      VALUES ('${randomUUID()}', '${b.scope.tenantId}', '${b.scope.companyId}', '${other.id}', 'whatsapp', '2026-12-07', 'enviando', 'meta_whatsapp', now(), 'teste', 'teste', '${String(link.inbox_message_id)}')`)).toBe('23503');
    const due = await dueOutboxScopes(database);
    expect(due).toContainEqual(a.scope);
    expect(due).not.toContainEqual(b.scope);
  });

  it('2. a cobrança aparece na conversa ligada ao cliente, sai uma vez e volta como enviada', async () => {
    const { scope, fx } = await company();
    const client = await debtor(scope, fx);
    expect(await queueUp(scope)).toMatchObject({ queued: 1 });
    expect(await queueUp(scope)).toMatchObject({ queued: 0, sent: 0 }); // repetir o ciclo não põe outra
    const waiting = await charge(scope, client.id);
    expect(waiting).toMatchObject({ status: 'agendada', dispatch: 'enviando', delivery_status: 'queued' });
    expect(await rows(scope, 'SELECT c.party_id, v.channel FROM public.inbox_conversations v JOIN public.inbox_contacts c ON c.id = v.contact_id WHERE v.id = $1', waiting.conversation_id)).toEqual([{ party_id: client.id, channel: 'meta_whatsapp' }]);

    const send = accepting();
    await worker(send).runOnce(scope);
    await worker(send).runOnce(scope);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ recipient: { phone: client.phone }, template: { name: 'cobranca_atraso', language: 'pt_BR' } });
    await regua(MON_08).send(scope, MON_08);
    expect(await charge(scope, client.id)).toMatchObject({ status: 'enviada', dispatch: 'enviada', delivery_status: 'accepted' });
  });

  it('3. parcela paga ou renegociada com a mensagem na fila: nada sai, e a régua cancela a cobrança', async () => {
    const { scope, fx } = await company();
    const [paid, renegotiated, open] = [await debtor(scope, fx), await debtor(scope, fx), await debtor(scope, fx)];
    expect(await queueUp(scope)).toMatchObject({ queued: 3 });
    await pay(scope, fx, paid.installmentId);
    await run(scope, (tx) => ledger().renegotiate(tx, actor, scope, { installmentIds: [renegotiated.installmentId], adjustmentCents: 0, reason: 'Acordo SINTETICO', installments: { count: 2, firstDueDate: '2027-01-10', every: 'mes' }, idempotencyKey: `acordo-b7-${randomUUID()}` }));
    const send = accepting();
    for (let round = 0; round < 3; round += 1) await worker(send).runOnce(scope);
    expect(send.mock.calls.map(([input]) => input.recipient.phone)).toEqual([open.phone]);
    for (const person of [paid, renegotiated]) expect(await charge(scope, person.id)).toMatchObject({ delivery_status: 'failed', reason_code: 'DUNNING_INSTALLMENT_CLOSED' });
    await regua(MON_08).send(scope, MON_08);
    for (const person of [paid, renegotiated]) expect((await charge(scope, person.id)).status).toBe('cancelada');
    await queueUp(scope, TUE_08);
    await worker(send, TUE_08).runOnce(scope);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('3. vencimento remarcado, saída do cliente ou dia vencido com a mensagem na fila: nada sai; reenvio pela conversa é recusado', async () => {
    const { scope, fx } = await company();
    const [moved, left, late] = [await debtor(scope, fx), await debtor(scope, fx), await debtor(scope, fx)];
    expect(await queueUp(scope)).toMatchObject({ queued: 3 });
    await run(scope, (tx) => ledger().reschedule(tx, actor, scope, { installmentId: moved.installmentId, dueDate: '2026-12-20', reason: 'Pedido SINTETICO' }));
    await run(scope, (tx) => repository.upsertPrefs(tx, scope, left.id, { optedOut: true, channels: null, reason: 'Pediu para sair SINTETICO', via: 'usuario' }, 'dono'));
    const [message] = await rows(scope, 'SELECT m.id, v.contact_id FROM public.inbox_messages m JOIN public.inbox_conversations v ON v.id = m.conversation_id JOIN public.fin_dunning_dispatches d ON d.inbox_message_id = m.id WHERE d.party_id = $1', late.id);
    await expect(run(scope, (tx) => dunningOutboundPolicy(repository, () => MON_08).decide(tx, scope, { contactId: String(message!.contact_id), channel: 'meta_whatsapp', message: { resendOfMessageId: String(message!.id) } })))
      .rejects.toMatchObject({ code: 'DUNNING_RESEND_NOT_ALLOWED' });
    const send = accepting();
    // A de late fica por último: a rodada do dia seguinte só a encontra se a de hoje não a levar.
    await rows(scope, `UPDATE public.inbox_channel_outbox SET next_attempt_at = now() + interval '1 hour' WHERE message_id = '${String(message!.id)}'`);
    await worker(send).runOnce(scope);
    await rows(scope, `UPDATE public.inbox_channel_outbox SET next_attempt_at = now() - interval '1 minute' WHERE message_id = '${String(message!.id)}'`);
    await worker(send, TUE_08).runOnce(scope);
    expect(send).not.toHaveBeenCalled();
    expect((await charge(scope, moved.id)).reason_code).toBe('DUNNING_CHARGE_CHANGED');
    expect((await charge(scope, left.id)).reason_code).toBe('MESSAGING_OPTED_OUT');
    expect((await charge(scope, late.id)).reason_code).toBe('DUNNING_QUEUE_EXPIRED');
  });

  it('4. virada: cobrança enviada ou no meio antes desta versão não repete, nem no dia seguinte', async () => {
    const { scope, fx } = await company();
    const [sent, stuck] = [await debtor(scope, fx), await debtor(scope, fx)];
    await run(scope, (tx) => regua(MON_08).plan(tx, scope, MON_08));
    for (const [person, status] of [[sent, 'enviada'], [stuck, 'enviando']] as const) {
      const id = randomUUID();
      await run(scope, async (tx) => {
        await repository.reserveDispatch(tx, scope, { id, partyId: person.id, channel: 'whatsapp', localDate: '2026-12-07', provider: 'meta_whatsapp', attemptedAt: new Date(MON_08.getTime() - 3_600_000).toISOString(), createdBy: 'versao-anterior' });
        const ids = (await repository.dueMessages(tx, scope, MON_08.toISOString(), 100)).filter((row) => row.partyId === person.id && row.channel === 'whatsapp').map((row) => row.id);
        await repository.updateMessages(tx, scope, ids, ['agendada'], { status: 'agendada', dispatchId: id, provider: 'meta_whatsapp', updatedBy: 'versao-anterior' });
        if (status === 'enviada') {
          await repository.finishDispatch(tx, scope, id, { status, providerMessageId: `wamid.${id}`, bodySha256: '0'.repeat(64), updatedBy: 'versao-anterior' });
          await repository.updateMessages(tx, scope, ids, ['agendada'], { status, sentAt: MON_08.toISOString(), providerMessageId: `wamid.${id}`, bodySha256: '0'.repeat(64), updatedBy: 'versao-anterior' });
        }
      });
    }
    expect(await queueUp(scope)).toMatchObject({ queued: 0 });
    expect(await queueUp(scope, TUE_08)).toMatchObject({ queued: 0 });
    expect(await rows(scope, 'SELECT 1 FROM public.inbox_messages WHERE company_id = $1', scope.companyId)).toEqual([]);
    expect(await charge(scope, stuck.id)).toMatchObject({ status: 'falhou', error_code: 'RESULTADO_INCERTO', dispatch: 'incerta' });
  });

  it('5. processo derrubado depois de o provedor aceitar: 1 envio, incerta, e nem a fila nem a régua repetem', async () => {
    const { scope, fx } = await company();
    const client = await debtor(scope, fx);
    expect(await queueUp(scope)).toMatchObject({ queued: 1 });
    const simulator = await startMessagesSimulator();
    let accepted: () => void = () => undefined;
    const afterAccept = new Promise<void>((resolve) => { accepted = resolve; });
    const proxy = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => void (async () => {
        const answer = await fetch(`${simulator.url}${request.url}`, { method: 'POST', headers: { authorization: request.headers.authorization ?? '', 'content-type': 'application/json' }, body: Buffer.concat(chunks) });
        if (answer.status === 200) accepted(); // aceita e segura a resposta: é a hora de derrubar
        response.on('error', () => undefined);
      })());
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const running = child(scope, `http://127.0.0.1:${(proxy.address() as { port: number }).port}`);
    try {
      await Promise.race([afterAccept, running.exited.then((code) => { throw new Error(`o processo terminou antes (${code}): ${running.output.slice(0, 800)}`); })]);
      running.process.kill('SIGKILL');
      expect(await running.exited).toBe('SIGKILL');
      expect(await charge(scope, client.id)).toMatchObject({ status: 'agendada', dispatch: 'enviando', delivery_status: 'queued' });
      await pause(1_200); // o lease do processo morto vence
      const send = accepting();
      for (let round = 0; round < 3; round += 1) { await worker(send).runOnce(scope); await queueUp(scope); }
      await queueUp(scope, TUE_08);
      await worker(send, TUE_08).runOnce(scope);
      expect(send).not.toHaveBeenCalled();
      expect(simulator.sent.whatsapp.filter((item) => item.to === client.phone)).toHaveLength(1);
      expect(await charge(scope, client.id)).toMatchObject({ status: 'falhou', error_code: 'RESULTADO_INCERTO', dispatch: 'incerta', delivery_status: 'uncertain' });
    } finally {
      running.process.kill('SIGKILL');
      proxy.closeAllConnections();
      await new Promise((resolve) => proxy.close(resolve));
      await simulator.close();
    }
  });

  it('6. três processos com a rotina de 1 minuto ao mesmo tempo, em duas empresas: cada cobrança sai uma vez', async () => {
    const companies = [await company(), await company()];
    const phones: string[] = [];
    for (const { scope, fx } of companies) {
      for (let index = 0; index < 10; index += 1) phones.push((await debtor(scope, fx)).phone);
      // Dois ciclos da régua juntos também não duplicam.
      const reports = await Promise.all([queueUp(scope), queueUp(scope)]);
      expect(reports[0]!.queued + reports[1]!.queued).toBe(10);
    }
    const simulator = await startMessagesSimulator();
    const running = [1, 2, 3].map(() => child(companies[0]!.scope, simulator.url, { F7_QUEDA_MODO: 'rotina' }));
    try {
      await vi.waitFor(() => { for (const item of running) expect(item.output).toContain('PRONTO'); }, { timeout: 60_000, interval: 50 });
      for (const item of running) item.process.stdin.write('ja\n');
      for (const item of running) expect(await item.exited, item.output.slice(0, 800)).toBe(0);
      const sent = simulator.sent.whatsapp.map((item) => item.to).filter((to) => phones.includes(to));
      expect([...sent].sort()).toEqual([...phones].sort());
      for (const { scope } of companies) {
        await regua(MON_08).send(scope, MON_08);
        expect(await rows(scope, "SELECT status, count(*)::int AS n FROM public.fin_dunning_messages WHERE company_id = $1 AND channel = 'whatsapp' GROUP BY status", scope.companyId)).toEqual([{ status: 'enviada', n: 10 }]);
      }
    } finally {
      for (const item of running) item.process.kill('SIGKILL');
      await simulator.close();
    }
  });

  it('7. empresa nova exige autorização; a que já cobrava avisa, vira sozinha no prazo e manda quem ficou para "cobrar à mão"', async () => {
    const fresh = await company(null);
    const stranger = await debtor(fresh.scope, fresh.fx);
    expect(await queueUp(fresh.scope)).toMatchObject({ queued: 0 });
    expect(await charge(fresh.scope, stranger.id)).toMatchObject({ status: 'pulada', skip_reason: 'whatsapp_sem_consentimento' });

    const { scope, fx } = await company(new Date(MON_08.getTime() - 23 * DAY_MS));
    const client = await debtor(scope, fx);
    const at = (days: number) => new DunningConsentService(run, () => new Date(MON_08.getTime() + days * DAY_MS));
    expect(await at(0).situation(scope)).toMatchObject({ mode: 'transicao', deadline: '2026-12-14', daysLeft: 7, withoutConsent: 1 });
    expect(await at(0).alerts(scope)).toEqual([{ id: 'whatsapp-autorizacao:2026-12-14:7', deadline: '2026-12-14', daysLeft: 7, withoutConsent: 1 }]);
    expect((await at(3).alerts(scope))[0]!.id).toBe('whatsapp-autorizacao:2026-12-14:7'); // mesmo aviso até o próximo marco
    expect((await at(6).alerts(scope))[0]!.id).toBe('whatsapp-autorizacao:2026-12-14:1');
    // Na fila quando o prazo vence: não sai.
    expect(await queueUp(scope)).toMatchObject({ queued: 1 });
    // A rotina atrasada não importa: no dia, o modo já é "exigida".
    expect(await at(7).situation(scope)).toMatchObject({ mode: 'exigida', deadline: null });
    expect(await at(7).alerts(scope)).toEqual([]);
    const audits: string[] = [];
    const audit = async (_tx: DatabaseTransaction, event: { action: string }) => { audits.push(event.action); };
    expect(await at(6).expireTransition(scope, audit)).toBe(false);
    const both = await Promise.all([at(7).expireTransition(scope, audit), at(7).expireTransition(scope, audit)]);
    expect([...both].sort()).toEqual([false, true]);
    expect(audits).toEqual(['dunning.whatsapp_consent.required']);
    expect(await rows(scope, 'SELECT mode, without_consent, activated_by FROM public.messaging_dunning_consent WHERE company_id = $1', scope.companyId)).toEqual([{ mode: 'exigida', without_consent: 1, activated_by: 'sistema:regua-cobranca-autorizacao' }]);

    const send = accepting();
    await worker(send).runOnce(scope);
    expect(send).not.toHaveBeenCalled();
    expect(await charge(scope, client.id)).toMatchObject({ delivery_status: 'failed', reason_code: 'MESSAGING_CONSENT_REQUIRED' });
    await regua(MON_08).send(scope, MON_08);
    expect(await charge(scope, client.id)).toMatchObject({ status: 'pulada', skip_reason: 'whatsapp_sem_consentimento' });
    expect(await at(7).manualCollection(scope, { costCenterIds: 'all', bankAccountIds: 'all' })).toMatchObject({ count: 1, items: [{ partyId: client.id, openCents: 12_345 }] });
  });
});