import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runWithAuditOrigin } from '../api/src/audit-trail/audit-origin.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { RecordGuard, readRecords } from '../api/src/database/record-guard.js';
import { FiscalArchiveService, postgresFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { postgresFiscalEventQueue } from '../api/src/fiscal/events/event-sends.js';
import { createEventSendsJob } from '../api/src/fiscal/events/event-sends.job.js';
import { FiscalCancellationService, FiscalCorrectionLetterService, postgresCorrectionLetterBackend } from '../api/src/fiscal/events/index.js';
import { FiscalNumberVoidService, postgresNumberVoidBackend } from '../api/src/fiscal/events/void-numbers.index.js';
import { FISCAL_ISSUE_CARDS } from '../api/src/function-catalog/entries/fiscal-issue.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { FiscalManifestationService, FiscalReceivedService, RECEIVED_MIN_INTERVAL_MS, postgresFiscalManifestationBackend, postgresFiscalReceivedBackend } from '../api/src/fiscal/received/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import { companyRows } from './helpers/f7-api-v1-real.js';
import { wipeTenant } from './helpers/f7-consultas-dados.js';
import { MemoryArchiveStorage, SIMULATOR_MARK, bytes } from './helpers/fiscal-archive-fakes.js';
import { cancelRegistered, cancelRejected, cancelledConsult } from './helpers/fiscal-cancellation-fakes.js';
import { cceFakeProvider, cceProtocol, cceRejected } from './helpers/fiscal-correction-letter-fakes.js';
import { FakeFiscalProvider, SINTETICO_CNPJ, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { FakeManifestSender } from './helpers/fiscal-manifestation-fakes.js';
import { voidFakeProvider, voidRejected } from './helpers/fiscal-number-void-fakes.js';
import { FakeReceivedClient, fakeReceivedSource, receivedItem, supplierKey } from './helpers/fiscal-received-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { DrizzleOutsideSendsRepository } from '../api/src/outside-sends/outside-sends.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FiscalEventQueue } from '../api/src/fiscal/events/event-sends.js';
import type { EventSendContext, EventSendsRuntime } from '../api/src/fiscal/events/event-sends.job.js';
import type { FiscalProviderId, ProviderEventOutcome } from '../api/src/fiscal/providers/index.js';
import type { FiscalSendKind } from '../api/src/outside-sends/outside-sends.js';

/*
 * F7-FILA-EXTERNA, bloco b (PEND-268): cancelar, corrigir, inutilizar e manifestar, no Postgres (papel da aplicação, RLS forçado). O emissor é um dublê que
 * conta o que RECEBEU e o que REGISTROU. Dados SINTETICOS, nenhuma rede.
 *
 * Queda: quem mandava para de vez (a promessa nunca volta), a vez dele vence, e a rotina `eventos-de-nota` assume.
 *   antes     tinha a vez e não chamou o emissor;
 *   durante   o emissor recebeu e registrou, e a resposta se perdeu;
 *   depois    a resposta chegou, e o DZ23 caiu antes de gravar.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste
type Cut = 'antes' | 'durante' | 'depois';
interface Death { at: Cut; answered: boolean }
interface Fault { error: Error; /** O emissor registrou antes de a resposta se perder. */ done?: true; /** O erro só chega depois disto. */ after?: Promise<void>; times: number }
interface Process { ask: (key?: string) => Promise<unknown>; send: EventSendsRuntime['services'][FiscalSendKind] }
/** Um registro novo, com o emissor que o atende. */
interface World {
  /** Um processo do DZ23. Com `death`, ele para naquele ponto. */
  process: (death?: Death, queue?: FiscalEventQueue<DatabaseTransaction>) => Process;
  /** A rotina que reconsulta o que ficou pendente há mais de 2 minutos. */
  recheck?: () => Promise<unknown>;
  received: () => number;
  /** Quantas vezes a nota foi consultada no emissor. */
  asked?: () => number;
  registered: () => number;
  situation: () => Promise<string>;
  /** O que ficou escrito no histórico da nota recebida. */
  history?: () => Promise<string[]>;
  /** A autoridade recusa o próximo pedido, com este código. */
  refuse: (code?: string) => void;
  fault: (fault: Fault) => void;
  provider: (id: FiscalProviderId) => void;
  record: { table: string; id: string } | null;
}
const CUTS: Cut[] = ['antes', 'durante', 'depois'];
const JUST = 'Pedido SINTETICO refeito a pedido do cliente';
const KEY = () => `chave-SINTETICA-${randomUUID()}`;
const never = () => new Promise<never>(() => undefined);

/** `real` com a chamada `method` cortada onde o processo cai, ou com a falha do emissor. */
function outside<T extends object>(real: T, method: string, death: Death | undefined, fault: () => Fault | undefined): T {
  return new Proxy(real, { get(target, name) {
    const value = Reflect.get(target, name, target) as unknown;
    if (typeof value !== 'function') return value;
    const call = value.bind(target) as (...args: unknown[]) => Promise<unknown>;
    if (name !== method) return call;
    return async (...args: unknown[]) => {
      if (death?.at === 'antes') return never();
      const broken = fault();
      if (broken) broken.times -= 1;
      await broken?.after;
      if (broken && !broken.done) throw broken.error;
      const answer = await call(...args);
      if (broken) throw broken.error;
      if (death?.at === 'durante') return never();
      if (death) death.answered = true;
      return answer;
    };
  } });
}
const stopping = <T extends { transaction: (...args: never[]) => unknown }>(backend: T, death: Death | undefined): T => new Proxy(backend, { get(target, name) {
  const value = Reflect.get(target, name, target) as unknown;
  if (name !== 'transaction' || typeof value !== 'function') return value;
  const call = value.bind(target) as (...args: unknown[]) => unknown;
  return (...args: unknown[]) => (death?.answered ? never() : call(...args));
} });

const letterXml = (key: string, sequence: number) => bytes('<?xml version="1.0" encoding="UTF-8"?><procEventoNFe xmlns="http://www.portalfiscal.inf.br/nfe" versao="1.00">'
  + `<evento versao="1.00"><infEvento Id="ID110110${key}${String(sequence).padStart(2, '0')}"><tpAmb>2</tpAmb><CNPJ>${SINTETICO_CNPJ}</CNPJ><chNFe>${key}</chNFe><tpEvento>110110</tpEvento><nSeqEvento>${sequence}</nSeqEvento>`
  + `<detEvento versao="1.00"><descEvento>Carta de Correção</descEvento><xCorrecao>${SIMULATOR_MARK} SINTETICA</xCorrecao></detEvento></infEvento></evento>`
  + `<retEvento versao="1.00"><infEvento><tpAmb>2</tpAmb><cStat>135</cStat><chNFe>${key}</chNFe><tpEvento>110110</tpEvento><nSeqEvento>${sequence}</nSeqEvento><nProt>${cceProtocol('nfe', sequence)}</nProt></infEvento></retEvento></procEventoNFe>`);

describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL'])('F7-FILA-EXTERNA: a fila dos eventos de nota, no Postgres', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const tenantId = randomUUID();
  const scope = { tenantId, companyId: randomUUID() };
  const queue = postgresFiscalEventQueue('segredo-SINTETICO-da-fila-com-32-caracteres');
  const connectionId = randomUUID();
  let establishmentId = '';
  let database: DatabaseService;
  let number = 0;
  let receivedClock = new Date('2026-12-10T15:00:00.000Z');
  const receivedClient = new FakeReceivedClient();
  const trail: Json[] = [];

  const rows = (text: string, ...values: unknown[]) => companyRows(admin, scope, text, ...values) as Promise<Json[]>;
  const sendsNow = () => rows('SELECT id::text AS id, kind, record_id::text AS record_id, state, attempts, result_code, request::text AS guardado, requested_by, lease_token FROM public.outside_sends WHERE company_id = $1 ORDER BY created_at, id', scope.companyId);
  const audit: EventSendContext['audit'] = async (event) => { trail.push(event); };
  const person: EventSendContext = { ...scope, actorId: 'ana-SINTETICA', actorKind: 'pessoa', ownOnly: false, audit };
  /** Uma rodada da rotina, como o worker fiscal a chama. */
  const routine = (world: World) => {
    const { send } = world.process();
    return createEventSendsJob(() => ({ queue, services: { nota_cancelar: send, nota_corrigir: send, nota_inutilizar: send, nota_manifestar: send }, audit: async (_scope, event) => { trail.push(event); } }))
      .run({ now: new Date(), scope, timeZone: 'America/Sao_Paulo', today: '2026-12-26', database, logger: { info: () => undefined, warn: () => undefined, error: () => undefined }, checkpoint: async () => undefined });
  };
  /** O processo parou onde foi cortado; a vez dele vence. */
  const dies = async (work: Promise<unknown>) => {
    let ended = false;
    void work.then(() => { ended = true; }, () => { ended = true; });
    await new Promise((resolve) => { setTimeout(resolve, 1_200); });
    expect(ended, 'o processo cortado não podia terminar').toBe(false);
    await rows("UPDATE public.outside_sends SET lease_until = now() - interval '1 second' WHERE state = 'enviando' AND company_id = $1", scope.companyId);
  };
  const overdue = (sql: string) => rows(`UPDATE public.outside_sends SET ${sql} WHERE company_id = $1 AND state NOT IN ('enviado', 'nao_saiu')`, scope.companyId);
  const HASH = '0'.repeat(64);
  /** Um pedido de conexão em andamento, com o limite do dia já reservado. */
  const operationIn = async (): Promise<string> => {
    const id = randomUUID();
    await rows(`INSERT INTO public.agent_tool_operations (id, tenant_id, company_id, agent_id, connection_id, tool_name, function_key, requested_by, request_id, idempotency_key, approval_class, status, explanation,
      payload_hash, payload_envelope, preview_hash, preview_envelope, record_fingerprint, cost_units, created_at, expires_at)
      VALUES ($1::uuid, $2, $3, $4::uuid, $4::uuid, 'notas.prova', 'notas.prova', $5, $1::uuid::text, $1::uuid::text, 'human_required', 'pending_approval', 'SINTETICO', $6, '{}', $6, '{}', $6, 1, now(), now() + interval '10 minutes')`, id, tenantId, scope.companyId, connectionId, person.actorId, HASH);
    await rows("UPDATE public.agent_tool_operations SET status = 'running', started_at = now() WHERE id::text = $1", id);
    await rows(`INSERT INTO public.connection_daily_usage (operation_id, tenant_id, company_id, connection_id, business_date, function_key, amount_cents, invoices, messages, deletions, items)
      VALUES ($1, $2, $3, $4, current_date, 'notas.prova', 0, 1, 0, 0, 1)`, id, tenantId, scope.companyId, connectionId);
    return id;
  };
  let operation = '';
  const limit = async () => (await rows('SELECT status FROM public.connection_daily_usage WHERE operation_id::text = $1', operation))[0].status as string;
  /** O mesmo pedido, feito por uma IA: sob a guarda dos registros que a pessoa conferiu. */
  const byAssistant = async (world: World, work: () => Promise<unknown>) => {
    const seen = world.record ? await database.withTenantScope(scope, (tx) => readRecords(tx, scope, [world.record!])) : [];
    const guard = new RecordGuard(scope, seen, { sendsOut: true });
    operation = await operationIn();
    const answer = await runWithAuditOrigin(async (mark) => { mark({ connectionId, clientName: 'Assistente SINTETICO', functionKey: 'notas.prova', operationId: operation }, guard); return work(); });
    await rows("UPDATE public.connection_daily_usage SET status = 'concluida', settled_at = now() WHERE operation_id::text = $1", operation);
    return answer;
  };
  const codeOf = (work: Promise<unknown>) => work.then(() => 'sem erro', (error: { code?: string; message: string }) => error.code ?? error.message);

  const issued = async (provider: FakeFiscalProvider, origin: string = randomUUID()) => {
    provider.issueScript = (_reference, type) => authorizedOutcome(type, ++number, { authorizedAt: new Date().toISOString() });
    const composer = fakeComposer();
    const issuance = new FiscalIssuanceService({ backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(provider), quota: fakeQuota(), clock: { now: () => new Date() } });
    return (await issuance.issue(person, { origin: { kind: 'manual', id: origin }, type: 'nfe', establishmentId, previewHash: composer.previewHash(), idempotencyKey: KEY() })).document;
  };
  const clock = { now: () => new Date() };
  const later = { now: () => new Date(Date.now() + 10 * 60_000) };
  /** O processo que ficou mais de um minuto parado entre pegar a vez e chamar o emissor. */
  const stalled = new Proxy(queue, { get(target, name) {
    const value = Reflect.get(target, name, target) as unknown;
    if (typeof value !== 'function') return value;
    const call = value.bind(target) as (...args: unknown[]) => unknown;
    if (name !== 'put') return call;
    return async (...args: unknown[]) => { const put = await call(...args) as Json; return { ...put, turn: put.turn && { ...put.turn, askedAt: put.turn.askedAt - 61_000 } }; };
  } });
  /** O roteador com o emissor cortado, e o nome do provedor que o teste quiser. */
  const providersOf = (provider: FakeFiscalProvider, method: string, death: Death | undefined, fault: () => Fault | undefined, id: () => FiscalProviderId) => {
    const real = fakeResolver(outside(provider, method, death, fault));
    return { forIssue: async (...args: Parameters<typeof real.forIssue>) => ({ ...await real.forIssue(...args), providerId: id() }), forDocument: async (...args: Parameters<typeof real.forDocument>) => ({ ...await real.forDocument(...args), providerId: id() }) };
  };
  const faults = () => {
    let current: Fault | undefined;
    let id: FiscalProviderId = 'open_notas_br';
    return { fault: (fault: Fault) => { current = fault; }, now: () => (current && current.times > 0 ? current : undefined), provider: (next: FiscalProviderId) => { id = next; }, id: () => id };
  };

  const WORLDS: Record<FiscalSendKind, () => Promise<World>> = {
    nota_cancelar: async () => {
      const provider = new FakeFiscalProvider();
      const document = await issued(provider);
      let registered = 0;
      provider.cancelScript = (_reference, type) => { registered += 1; return cancelRegistered(type); };
      provider.consultScript = (_reference, type) => (registered > 0 ? cancelledConsult(type, 1) : authorizedOutcome(type, number));
      const state = faults();
      return {
        process: (death, line = queue) => {
          const service = new FiscalCancellationService({ backend: stopping(postgresFiscalIssuanceBackend(database), death), providers: providersOf(provider, 'cancel', death, state.now, state.id), clock, queue: line });
          return { ask: async (key = KEY()) => service.cancel(person, document.id, { justification: JUST, previewHash: (await service.preview(person, document.id)).previewHash, idempotencyKey: key }), send: (ctx, turn) => service.sendQueued(ctx, turn) };
        },
        recheck: () => new FiscalIssuanceService({ backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer: fakeComposer(), calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(provider), quota: fakeQuota(), clock: later }).recheckDue(scope, { audit: async () => undefined }),
        received: () => provider.cancelled.length, asked: () => provider.consulted.length, registered: () => registered,
        situation: async () => (await rows('SELECT canonical_status AS situacao FROM public.fiscal_documents WHERE id::text = $1', document.id))[0].situacao,
        refuse: (code) => { provider.cancelScript = () => cancelRejected(code); }, fault: state.fault, provider: state.provider, record: { table: 'fiscal_documents', id: document.id },
      };
    },
    nota_corrigir: async () => {
      const provider = cceFakeProvider();
      const document = await issued(provider);
      const registered = () => provider.authorityLetters.get(document.reference)?.length ?? 0;
      provider.xmlScript = (_reference, event) => (event && registered() >= event.sequence ? letterXml(document.accessKey!, event.sequence) : new ProviderError('FISCAL_PROVIDER_REJECTED'));
      const state = faults();
      const text = 'Corrigir o endereço de entrega: Rua SINTETICA, 100, bairro Centro';
      return {
        process: (death, line = queue) => {
          const service = new FiscalCorrectionLetterService({ backend: stopping(postgresCorrectionLetterBackend(database), death), providers: providersOf(provider, 'correctionLetter', death, state.now, state.id), clock, queue: line });
          return { ask: async (key = KEY()) => service.correct(person, document.id, { text, previewHash: (await service.preview(person, document.id, { text })).previewHash, idempotencyKey: key }), send: (ctx, turn) => service.sendQueued(ctx, turn) };
        },
        recheck: () => new FiscalCorrectionLetterService({ backend: postgresCorrectionLetterBackend(database), providers: providersOf(provider, 'correctionLetter', undefined, state.now, state.id), clock: later, queue }).reconcilePending(scope, { audit: async () => undefined }),
        received: () => provider.cceCalls.filter((call) => call.reference === document.reference).length, registered,
        situation: async () => (await rows('SELECT state AS situacao FROM public.fiscal_correction_letters WHERE document_id::text = $1', document.id)).map((row) => row.situacao).join(),
        refuse: (code) => { provider.cceScript = () => cceRejected(code); }, fault: state.fault, provider: state.provider, record: { table: 'fiscal_documents', id: document.id },
      };
    },
    nota_inutilizar: async () => {
      const provider = voidFakeProvider();
      const [from, to] = [(number += 10), number + 2];
      const state = faults();
      const request = { establishmentId, type: 'nfe' as const, series: '7', from, to };
      return {
        process: (death, line = queue) => {
          const service = new FiscalNumberVoidService({ backend: stopping(postgresNumberVoidBackend(database), death), providers: providersOf(provider, 'voidNumbers', death, state.now, state.id), clock, queue: line });
          return { ask: async (key = KEY()) => service.voidRange(person, { ...request, justification: JUST, previewHash: (await service.preview(person, request)).previewHash!, idempotencyKey: key }), send: (ctx, turn) => service.sendQueued(ctx, turn) };
        },
        recheck: () => new FiscalNumberVoidService({ backend: postgresNumberVoidBackend(database), providers: providersOf(provider, 'voidNumbers', undefined, state.now, state.id), clock: later, queue }).reconcilePending(scope, { audit: async () => undefined }),
        received: () => provider.voidCalls.filter((call) => call.from === from).length, registered: () => [...provider.authorityVoids.values()].filter((outcome) => outcome.status === 'registrado').length,
        situation: async () => (await rows('SELECT state AS situacao FROM public.fiscal_number_voids WHERE company_id = $1 AND number_from = $2', scope.companyId, from)).map((row) => row.situacao).join(),
        refuse: (code) => { provider.voidScript = () => voidRejected(code); }, fault: state.fault, provider: state.provider, record: null,
      };
    },
    nota_manifestar: async () => {
      const sequence = 100 + (number += 1);
      const receivedBackend = postgresFiscalReceivedBackend(database);
      const storage = new MemoryArchiveStorage(clock);
      const at = { now: () => new Date(receivedClock.getTime()) };
      const archive = new FiscalArchiveService({ backend: postgresFiscalArchiveBackend(database), storage, clock: at, received: receivedBackend.archivePort });
      const capture = new FiscalReceivedService({ backend: receivedBackend, source: fakeReceivedSource(receivedClient), archive, clock: at, storage });
      receivedClient.page(null, { items: [receivedItem(sequence)] });
      await capture.capture(person, establishmentId);
      receivedClock = new Date(receivedClock.getTime() + RECEIVED_MIN_INTERVAL_MS);
      const { id } = (await capture.list(person, { search: supplierKey(sequence) })).items[0]!;
      const sender = new FakeManifestSender();
      sender.withEventXml = false;
      // Como o Open Notas (`recebidos.py`, `_ja_aceita`): a mesma chave com o mesmo tipo devolve o registro que já existe.
      const authority = new Map<string, ProviderEventOutcome>();
      let calls = 0;
      const known = { send: async (...args: Parameters<FakeManifestSender['send']>) => {
        calls += 1;
        const key = `${args[1].accessKey}:${args[2].kind}`;
        const outcome = authority.get(key) ?? await sender.send(...args);
        if (outcome.status === 'registrado') authority.set(key, outcome);
        return outcome;
      }, eventXml: sender.eventXml.bind(sender) };
      const state = faults();
      return {
        process: (death, line = queue) => {
          const service = new FiscalManifestationService({ backend: stopping(postgresFiscalManifestationBackend(database), death), sender: outside(known, 'send', death, state.now), clock: at, storage, queue: line });
          return { ask: async (key = KEY()) => service.manifest(person, id, { kind: 'confirmacao', previewHash: (await service.preview(person, id, 'confirmacao')).previewHash, idempotencyKey: key }), send: (ctx, turn) => service.sendQueued(ctx, turn) };
        },
        received: () => calls, registered: () => authority.size,
        situation: async () => (await rows('SELECT manifestation_status AS situacao FROM public.fiscal_received_documents WHERE id::text = $1', id))[0].situacao,
        history: async () => (await rows('SELECT result FROM public.fiscal_received_manifestations WHERE received_id::text = $1 ORDER BY created_at', id)).map((row) => row.result),
        refuse: (code = '655') => { sender.script.push({ status: 'rejeitado', rejection: { code, message: 'Rejeição SINTETICO: evento fora do prazo' }, raw: { marca: 'SINTETICO' } }); }, fault: state.fault,
        provider: (next) => { void next; }, record: { table: 'fiscal_received_documents', id },
      };
    },
  };
  /** Situação de quem ainda espera o emissor, de quem deu certo e de quem não valeu. `asks`: o emissor deixa perguntar sem mandar de novo. */
  const ROUTES = [
    { kind: 'nota_cancelar', waiting: 'cancelamento_pendente', done: 'cancelada', back: 'autorizada', refused: 'autorizada', asks: true },
    { kind: 'nota_corrigir', waiting: 'pendente', done: 'registrada', back: 'nao_enviada', refused: 'rejeitada', asks: true },
    { kind: 'nota_inutilizar', waiting: 'pendente', done: 'homologada', back: 'nao_enviada', refused: 'rejeitada', asks: false },
    { kind: 'nota_manifestar', waiting: 'sem_manifestacao', done: 'confirmacao', back: 'sem_manifestacao', refused: 'sem_manifestacao', asks: false },
  ] as const satisfies readonly { kind: FiscalSendKind; waiting: string; done: string; back: string; refused: string; asks: boolean }[];

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '30000', DATABASE_STATEMENT_TIMEOUT: '30000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F7-FILA', 'active')", [tenantId, `tenant-f7fila-${tenantId}`]);
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F7-FILA', 'active')", [scope.companyId, tenantId, `company-f7fila-${scope.companyId}`]);
    establishmentId = (await admin.query<{ id: string }>(`INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste:f7-fila') RETURNING id::text AS id`, [tenantId, scope.companyId])).rows[0]!.id;
    await rows(`INSERT INTO public.developer_api_keys (id, tenant_id, company_id, name, environment, prefix, masked_token, token_digest, permissions, created_by, updated_by, created_at, updated_at, secret_held_by)
      VALUES ($1::uuid, $2, $3, 'Assistente SINTETICO', 'production', 'dz23_live_', 'SINTETICO', md5($1::uuid::text) || md5($1::uuid::text), '[]', $4, $4, now(), now(), $4)`, connectionId, tenantId, scope.companyId, person.actorId);
    await rows(`INSERT INTO public.connection_permissions (id, tenant_id, company_id, api_key_id, owner_id, allowed, catalog_version, created_by, updated_by)
      VALUES ($1, $2, $3, $1, $4, '{}', 1, $4, $4)`, connectionId, tenantId, scope.companyId, person.actorId);
  }, 120_000);
  beforeEach(async () => {
    trail.length = 0;
    await rows('DELETE FROM public.outside_sends WHERE company_id = $1', scope.companyId);
  });
  afterAll(async () => {
    const left = await wipeTenant(admin, [scope]);
    await database?.shutdown();
    await admin.end();
    expect(left).toEqual([]);
  }, 240_000);

  describe.each(ROUTES)('$kind', ({ kind, waiting, done, back, refused, asks }) => {
    it.each(CUTS)('pela tela: queda %s do envio, e a autoridade registra uma vez', async (at) => {
      const world = await WORLDS[kind]();
      await dies(world.process({ at, answered: false }).ask());
      expect(world.registered()).toBe(at === 'antes' ? 0 : 1);
      expect(await world.situation(), 'antes da resposta, ninguém diz que valeu').toBe(waiting);

      const report = await routine(world);
      expect(await world.situation()).toBe(done);
      expect(world.registered()).toBe(1);
      expect(world.received(), 'quem pode perguntar não manda de novo').toBe(at === 'antes' || asks ? 1 : 2);
      expect(report).toEqual({ processed: 1, failed: 0 });
      expect(await sendsNow()).toEqual([expect.objectContaining({ kind, state: 'enviado', attempts: 2, guardado: null, lease_token: null, requested_by: person.actorId })]);
      expect(await routine(world), 'nada mais a mandar').toEqual({ processed: 0, failed: 0 });
      expect(world.registered()).toBe(1);
    }, 60_000);

    it.each(CUTS)('por uma IA: só grava; a rotina manda, e cai %s do envio', async (at) => {
      const world = await WORLDS[kind]();
      await byAssistant(world, () => world.process().ask());
      expect(world.received(), 'a ação da IA não fala com o emissor').toBe(0);
      expect(await world.situation()).toBe(waiting);
      const [saved] = await sendsNow();
      expect(saved).toMatchObject({ kind, state: 'aguardando', attempts: 0, requested_by: person.actorId });
      expect(String(saved.guardado)).not.toMatch(/SINTETICO|refeito/u);

      await dies(routine({ ...world, process: () => world.process({ at, answered: false }) }));
      expect(await routine(world)).toEqual({ processed: 1, failed: 0 });
      expect(await world.situation()).toBe(done);
      expect(world.registered()).toBe(1);
      expect(world.received()).toBe(at === 'antes' || asks ? 1 : 2);
      expect(await sendsNow()).toEqual([expect.objectContaining({ state: 'enviado', guardado: null })]);
      expect(await limit()).toBe('concluida');
    }, 60_000);

    it('por uma IA: o limite volta quando nada saiu, e não volta na dúvida', async () => {
      const world = await WORLDS[kind]();
      await byAssistant(world, () => world.process().ask());
      world.refuse();
      await routine(world);
      expect((await sendsNow()).map((send) => send.state)).toEqual(['nao_saiu']);
      expect(await limit()).toBe('devolvida');
      await rows('DELETE FROM public.outside_sends WHERE company_id = $1', scope.companyId);

      const doubt = await WORLDS[kind]();
      doubt.fault({ error: new ProviderError('FISCAL_PROVIDER_TIMEOUT'), times: 99 });
      await byAssistant(doubt, () => doubt.process().ask());
      await routine(doubt);
      expect(await limit()).toBe('concluida');
      await overdue("next_attempt_at = now() - interval '1 second', created_at = now() - interval '73 hours'");
      await routine(doubt);
      expect((await sendsNow()).map((send) => send.state)).toEqual(['incerto']);
      expect(await limit()).toBe('concluida');
    }, 60_000);

    it('dois processos ao mesmo tempo: a mesma vez vale para a tela e para a rotina', async () => {
      const world = await WORLDS[kind]();
      await byAssistant(world, () => world.process().ask());
      await Promise.all([routine(world), routine(world), routine(world)]);
      expect(world.received()).toBe(1);
      expect(await world.situation()).toBe(done);
    }, 60_000);

    it('sem resposta: pergunta mais tarde, nunca dá por feito, e em 3 dias vira pendência de quem pediu', async () => {
      const world = await WORLDS[kind]();
      world.fault({ error: new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST'), times: 99 });
      await world.process().ask();
      expect(await world.situation()).toBe(waiting);
      expect(await sendsNow()).toEqual([expect.objectContaining({ state: 'aguardando', attempts: 1, result_code: 'FISCAL_PROVIDER_CONNECTION_LOST' })]);
      expect(await routine(world), 'ainda não está na hora').toEqual({ processed: 0, failed: 0 });

      await overdue("next_attempt_at = now() - interval '1 second', created_at = now() - interval '73 hours'");
      await routine(world);
      expect(await sendsNow()).toEqual([expect.objectContaining({ state: 'incerto', attempts: 2, requested_by: person.actorId, guardado: null })]);
      expect(await world.situation(), 'pendência não é confirmação').toBe(waiting);
      expect((await database.withTenantScope(scope, async (tx) => queue.sending(tx, scope, [(await sendsNow())[0].record_id]))).values().next().value).toMatchObject({ state: 'incerto', responsibleId: person.actorId });
    }, 60_000);

    it('a autoridade recusa, ou o pedido não sai: "não saiu", e a situação volta', async () => {
      const refusedWorld = await WORLDS[kind]();
      refusedWorld.refuse();
      expect(await codeOf(refusedWorld.process().ask())).toMatch(/_REJECTED$/u);
      expect(await refusedWorld.situation()).toBe(refused);
      expect(await sendsNow()).toEqual([expect.objectContaining({ state: 'nao_saiu', guardado: null })]);
      await rows('DELETE FROM public.outside_sends WHERE company_id = $1', scope.companyId);

      const world = await WORLDS[kind]();
      world.fault({ error: new ProviderError('FISCAL_PROVIDER_UNREACHABLE'), times: 1 });
      const key = KEY();
      expect(await codeOf(world.process().ask(key))).toMatch(/_NOT_SENT$/u);
      expect(await world.situation()).toBe(back);
      expect((await sendsNow()).map((send) => send.state)).toEqual(['nao_saiu']);
      // A mesma chave tenta de novo, e agora vai.
      await world.process().ask(key);
      expect(await world.situation()).toBe(done);
      expect(world.registered()).toBe(1);
      expect((await sendsNow()).map((send) => send.state)).toEqual(['nao_saiu', 'enviado']);
    }, 60_000);

    it('o processo atrasado volta enquanto outro tem a vez: não grava por cima', async () => {
      const world = await WORLDS[kind]();
      let comeBack = (): void => undefined;
      world.fault({ error: new ProviderError('FISCAL_PROVIDER_UNREACHABLE'), after: new Promise((resolve) => { comeBack = resolve; }), times: 1 });
      const late = world.process().ask();
      await dies(late);
      const other = await database.withTenantScope(scope, (tx) => queue.next(tx, scope, [kind]));
      expect(other).toMatchObject({ kind, attempts: 2 });
      comeBack();
      await late.catch(() => undefined);
      expect(await world.situation(), 'quem tem a vez é que grava').toBe(waiting);
      if (world.history) expect(await world.history(), 'o histórico também').toEqual([]);
      expect(await sendsNow()).toEqual([expect.objectContaining({ state: 'enviando', attempts: 2 })]);

      await overdue("lease_until = now() - interval '1 second'");
      await routine(world);
      expect(await world.situation()).toBe(done);
      if (world.history) expect(await world.history()).toEqual(['registrado']);
      expect(world.registered()).toBe(1);
    }, 60_000);

    it('parado mais de um minuto antes de chamar o emissor: desiste sem mandar', async () => {
      const world = await WORLDS[kind]();
      expect(await codeOf(world.process(undefined, stalled).ask())).toMatch(/_NOT_SENT$/u);
      expect(world.received()).toBe(0);
      expect(await world.situation()).toBe(back);
      expect(await sendsNow()).toEqual([expect.objectContaining({ state: 'nao_saiu', result_code: 'OUTSIDE_SEND_LATE' })]);
    }, 60_000);

    it('o primeiro ficou sem resposta, e a repetição é recusada porque ele já está lá: segue em dúvida, nunca "não saiu"', async () => {
      const world = await WORLDS[kind]();
      world.fault({ error: new ProviderError('FISCAL_PROVIDER_TIMEOUT'), times: 1 });
      await world.process().ask();
      expect(await world.situation()).toBe(waiting);
      world.refuse(kind === 'nota_inutilizar' ? '563' : '573');
      await overdue("next_attempt_at = now() - interval '1 second'");
      await routine(world);
      expect(world.received()).toBe(1);
      expect(await world.situation()).toBe(waiting);
      expect(await sendsNow()).toEqual([expect.objectContaining({ state: 'aguardando', attempts: 2 })]);
      await overdue("next_attempt_at = now() - interval '1 second', created_at = now() - interval '73 hours'");
      world.refuse(kind === 'nota_inutilizar' ? '563' : '573');
      await routine(world);
      expect(await sendsNow()).toEqual([expect.objectContaining({ state: 'incerto', attempts: 3, requested_by: person.actorId })]);
      expect(await world.situation()).toBe(waiting);
    }, 60_000);

    it('o primeiro ficou sem resposta, e a repetição nem chega ao emissor: segue em dúvida, nunca "não saiu"', async () => {
      const world = await WORLDS[kind]();
      world.fault({ error: new ProviderError('FISCAL_PROVIDER_TIMEOUT'), times: 1 });
      await world.process().ask();
      world.fault({ error: new ProviderError('FISCAL_PROVIDER_UNREACHABLE'), times: 1 });
      await overdue("next_attempt_at = now() - interval '1 second'");
      await routine(world);
      expect(await world.situation()).toBe(waiting);
      expect(await sendsNow()).toEqual([expect.objectContaining({ state: 'aguardando', attempts: 2, result_code: 'FISCAL_PROVIDER_UNREACHABLE' })]);
    }, 60_000);

    it('o primeiro ficou sem resposta, e o emissor que reconhece o pedido devolve a recusa dele: a recusa vale (no cancelamento, só quando a consulta a mostra)', async () => {
      const world = await WORLDS[kind]();
      world.fault({ error: new ProviderError('FISCAL_PROVIDER_TIMEOUT'), times: 1 });
      await world.process().ask();
      world.refuse(kind === 'nota_inutilizar' ? '241' : undefined);
      await overdue("next_attempt_at = now() - interval '1 second'");
      await routine(world);
      // A recusa da repetição de um cancelamento não prova que o primeiro não valeu: a nota fica em conferência.
      expect(await world.situation()).toBe(kind === 'nota_cancelar' ? waiting : refused);
      expect(await sendsNow()).toEqual([expect.objectContaining({ state: kind === 'nota_cancelar' ? 'aguardando' : 'nao_saiu', attempts: 2 })]);
    }, 60_000);
  });

  it.each(['nota_corrigir', 'nota_inutilizar'] as const)('%s pela reserva, que não reconhece o pedido repetido: a recusa da repetição não prova nada', async (kind) => {
    const world = await WORLDS[kind]();
    world.provider('focus_nfe');
    world.fault({ error: new ProviderError('FISCAL_PROVIDER_TIMEOUT'), times: 1 });
    await world.process().ask();
    world.refuse('241');
    await overdue("next_attempt_at = now() - interval '1 second'");
    await routine(world);
    expect(await world.situation()).toBe('pendente');
    expect(await sendsNow()).toEqual([expect.objectContaining({ state: 'aguardando', attempts: 2 })]);
  }, 60_000);

  it.each(['nota_corrigir', 'nota_inutilizar'] as const)('%s que está na fila: a rotina que reconsulta deixa para a fila', async (kind) => {
    const world = await WORLDS[kind]();
    await byAssistant(world, () => world.process().ask());
    await world.recheck!();
    expect(world.received()).toBe(0);
    expect(await world.situation()).toBe('pendente');
    expect(await sendsNow()).toEqual([expect.objectContaining({ state: 'aguardando', attempts: 0 })]);
  }, 60_000);

  it('o primeiro da fila falha ao começar: o segundo sai na mesma rodada', async () => {
    const broken = await WORLDS.nota_cancelar();
    await byAssistant(broken, () => broken.process().ask());
    const good = await WORLDS.nota_corrigir();
    await byAssistant(good, () => good.process().ask());
    const both = { ...good, process: () => ({ ...good.process(), send: async (ctx: EventSendContext, turn: Parameters<Process['send']>[1]) => {
      if (turn.kind === 'nota_cancelar') throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED');
      return good.process().send(ctx, turn);
    } }) };
    expect(await routine(both)).toEqual({ processed: 2, failed: 1 });
    expect(await good.situation()).toBe('registrada');
    expect(await sendsNow()).toEqual([expect.objectContaining({ kind: 'nota_cancelar', state: 'aguardando', attempts: 1 }), expect.objectContaining({ kind: 'nota_corrigir', state: 'enviado' })]);
  }, 60_000);

  it('a limpeza apaga o que deu certo e guarda a pendência', async () => {
    const world = await WORLDS.nota_manifestar();
    world.fault({ error: new ProviderError('FISCAL_PROVIDER_TIMEOUT'), times: 1 });
    await world.process().ask();
    await overdue("state = 'incerto', request = NULL, next_attempt_at = NULL, finished_at = now() - interval '400 days', updated_at = now() - interval '400 days', created_at = now() - interval '400 days', lease_token = NULL, lease_until = NULL");
    await database.withTenantScope(scope, (tx) => new DrizzleOutsideSendsRepository().purge(tx, scope, 30, 500));
    const [left] = await sendsNow();
    expect(left).toMatchObject({ state: 'incerto' });
    expect((await database.withTenantScope(scope, (tx) => queue.sending(tx, scope, [left.record_id]))).get(left.record_id)).toMatchObject({ state: 'incerto', responsibleId: person.actorId });
  }, 60_000);

  it.each(['nota_cancelar', 'nota_corrigir', 'nota_inutilizar'] as const)('%s pela reserva: a IA não pede; nada gravado, nada enviado', async (kind) => {
    const world = await WORLDS[kind]();
    world.provider('focus_nfe');
    expect(await codeOf(byAssistant(world, () => world.process().ask()))).toBe('FISCAL_SCREEN_ONLY');
    expect(world.received()).toBe(0);
    expect(await sendsNow()).toEqual([]);
  }, 60_000);

  it('a reconsulta da nota concluiu antes: a rotina só encerra o envio', async () => {
    const world = await WORLDS.nota_cancelar();
    await dies(world.process({ at: 'durante', answered: false }).ask());
    await world.recheck!();
    expect(await world.situation()).toBe('cancelada');
    const asked = world.asked!();
    expect(await routine(world)).toEqual({ processed: 1, failed: 0 });
    expect(world.asked!(), 'nada mais a perguntar ao emissor').toBe(asked);
    expect(world.received()).toBe(1);
    expect((await sendsNow()).map((send) => send.state)).toEqual(['enviado']);
  }, 60_000);

  it('as fichas de emissão, desligadas, acham no banco a nota que a emissão muda', async () => {
    const party = randomUUID();
    const [contract, terminal, register, item] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const own = (table: string, columns: Json) => { const all = { tenant_id: tenantId, company_id: scope.companyId, ...columns }; const names = Object.keys(all); return rows(`INSERT INTO public.${table} (${names.join(', ')}) VALUES (${names.map((_name, at) => `$${at + 1}`).join(', ')})`, ...Object.values(all)); };
    await own('parties', { id: party, kind: 'pf', roles: ['customer'], owner_id: person.actorId, name: 'SINTETICO', created_by: person.actorId, updated_by: person.actorId });
    await own('catalog_items', { id: item, type: 'servico', name: 'SINTETICO', sku: 'SINTETICO-FILA', owner_id: person.actorId });
    await own('sales_contracts', { id: contract, number: 1, party_id: party, start_date: '2026-12-01', owner_id: person.actorId });
    await own('pos_terminals', { id: terminal, name: 'SINTETICO', code: 'SINTETICO', created_by: person.actorId });
    await own('pos_cash_registers', { id: register, operator: person.actorId, status: 'aberto', initial_amount: 0, opened_at: new Date(), terminal_id: terminal, initial_amount_cents: 0 });
    let sequence = 0;
    const origins: Record<string, (id: string) => Promise<unknown>> = {
      sales_documents: (id) => rows(`WITH doc AS (INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id) VALUES ($1, $2, $3, 'orcamento', $4, 'rascunho', $5, '2026-12-10', 10, 10, $6) RETURNING id)
        INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total) SELECT $2, $3, doc.id, 1, $7::uuid, 'SINTETICO', 1, 10, 10 FROM doc`, id, tenantId, scope.companyId, (sequence += 1), party, person.actorId, item),
      pos_sales: (id) => own('pos_sales', { id, register_id: register, discount_cents: 0, subtotal_cents: 0, total_cents: 0, status: 'concluida' }),
      sales_contract_billings: (id) => own('sales_contract_billings', { id, contract_id: contract, competence: '2026-12', due_date: '2026-12-10', amount: 1 }),
    };
    const issuedFor = async (table?: string) => {
      const origin = randomUUID();
      if (table) await origins[table]!(origin);
      const document = await issued(new FakeFiscalProvider(), origin);
      return { note: document.id, origin };
    };
    const found = (key: string, table: string, id: string) => {
      const card = FISCAL_ISSUE_CARDS.find((item) => item.key === key)!;
      return database.withTenantScope(scope, async (tx) => (await readRecords(tx, scope, [{ table, id }], card.alsoUpdates)).filter(({ owner }) => !owner).map((row) => `${row.table}:${row.id}`));
    };
    const linked = async (kind: 'contrato_ciclo' | 'pdv') => {
      const { note } = await issuedFor();
      const [sale, other] = [randomUUID(), randomUUID()];
      await origins.sales_documents!(sale);
      await origins[kind === 'pdv' ? 'pos_sales' : 'sales_contract_billings']!(other);
      const [link] = await rows(`INSERT INTO public.fiscal_document_origins (tenant_id, company_id, fiscal_document_id, origin_kind, origin_id, sales_document_id, contract_id, contract_billing_id, pos_sale_id, total_cents, created_by)
        SELECT tenant_id, company_id, id, $3, 'origem-SINTETICA', $4::uuid, $5::uuid, $5::uuid, $6::uuid, 100, 'SINTETICO' FROM public.fiscal_documents WHERE company_id = $1 AND id::text = $2 RETURNING id::text AS id`,
      scope.companyId, note, kind, sale, kind === 'pdv' ? null : other, kind === 'pdv' ? other : null);
      return { note, other, link: link.id as string };
    };
    for (const [key, table] of [['notas.emitir_da_venda', 'sales_documents'], ['notas.emitir_do_caixa', 'pos_sales'], ['notas.emitir_pela_conversa', 'sales_documents']] as const) {
      const { note, origin } = await issuedFor(table);
      expect(await found(key, table, origin), key).toContain(`fiscal_documents:${note}`);
    }
    const month = await linked('contrato_ciclo');
    expect(await found('notas.emitir_do_contrato', 'sales_contract_billings', month.other)).toEqual(expect.arrayContaining([`fiscal_document_origins:${month.link}`, `fiscal_documents:${month.note}`]));
    const counter = await linked('pdv');
    expect(await found('notas.emitir_devolucao', 'fiscal_documents', counter.note)).toContain(`fiscal_document_origins:${counter.link}`);
    // As outras não dizem mudar mais nada: só o que o pedido cita.
    for (const key of ['notas.emitir_avulsa', 'notas.emitir_de_novo', 'notas.emitir_complementar', 'notas.emitir_devolucao_compra']) expect(await found(key, 'fiscal_documents', counter.note), key).toEqual([`fiscal_documents:${counter.note}`]);
  }, 60_000);

  /* ------------------------------------------------------------------------------------ a fila relê a situação antes de mandar */

  const timeout = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
  const due = () => overdue("next_attempt_at = now() - interval '1 second'");
  const sendingOf = async (recordId: string) => (await database.withTenantScope(scope, (tx) => queue.sending(tx, scope, [recordId]))).get(recordId);
  const LETTER = 'Corrigir o endereço de entrega: Rua SINTETICA, 100, bairro Centro';
  /** Uma nota só, com cancelamento e carta no mesmo emissor. `authority`: quantos cancelamentos valeram, e se a consulta já os mostra. */
  const oneNote = async () => {
    const provider = cceFakeProvider();
    const document = await issued(provider);
    const authority = { cancelled: 0, visible: true };
    provider.cancelScript = (_reference, type) => { authority.cancelled += 1; return cancelRegistered(type); };
    provider.consultScript = (_reference, type) => (authority.cancelled > 0 && authority.visible ? cancelledConsult(type, 1) : authorizedOutcome(type, Number(document.number)));
    const letters = () => provider.authorityLetters.get(document.reference)?.length ?? 0;
    provider.xmlScript = (_reference, event) => (event && letters() >= event.sequence ? letterXml(document.accessKey!, event.sequence) : new ProviderError('FISCAL_PROVIDER_REJECTED'));
    const [onCancel, onLetter] = [faults(), faults()];
    const cancels = new FiscalCancellationService({ backend: postgresFiscalIssuanceBackend(database), providers: providersOf(provider, 'cancel', undefined, onCancel.now, onCancel.id), clock, queue });
    const corrections = new FiscalCorrectionLetterService({ backend: postgresCorrectionLetterBackend(database), providers: providersOf(provider, 'correctionLetter', undefined, onLetter.now, onLetter.id), clock, queue });
    const cancel = async (key = KEY(), justification = JUST) => cancels.cancel(person, document.id, { justification, previewHash: (await cancels.preview(person, document.id)).previewHash, idempotencyKey: key });
    const correct = async () => corrections.correct(person, document.id, { text: LETTER, previewHash: (await corrections.preview(person, document.id, { text: LETTER })).previewHash, idempotencyKey: KEY() });
    const world = { record: { table: 'fiscal_documents', id: document.id }, process: () => ({ ask: async () => undefined, send: (ctx: EventSendContext, turn: Parameters<Process['send']>[1]) => (turn.kind === 'nota_cancelar' ? cancels.sendQueued(ctx, turn) : corrections.sendQueued(ctx, turn)) }) } as unknown as World;
    const recheck = () => new FiscalIssuanceService({ backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer: fakeComposer(), calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(provider), quota: fakeQuota(), clock: later }).recheckDue(scope, { audit: async () => undefined });
    return { provider, document, authority, onCancel, onLetter, cancel, correct, world, recheck, letters,
      status: async () => (await rows('SELECT canonical_status AS s FROM public.fiscal_documents WHERE id::text = $1', document.id))[0].s as string,
      letterStates: async () => (await rows('SELECT state FROM public.fiscal_correction_letters WHERE document_id::text = $1', document.id)).map((row) => row.state as string) };
  };

  it.each(['open_notas_br', 'focus_nfe'] as const)('%s: o cancelamento valeu sem resposta, e a repetição é recusada por prazo: em conferência até a consulta mostrar, nunca "autorizada"', async (id) => {
    const note = await oneNote();
    note.onCancel.provider(id);
    note.authority.visible = false;
    note.onCancel.fault({ error: timeout(), done: true, times: 1 });
    await note.cancel();
    note.provider.cancelScript = () => cancelRejected('501');
    await due();
    await routine(note.world);
    expect([await note.status(), (await sendsNow()).map((send) => send.state)]).toEqual(['cancelamento_pendente', ['aguardando']]);
    note.authority.visible = true;
    await due();
    await routine(note.world);
    expect([await note.status(), (await sendsNow()).map((send) => send.state)]).toEqual(['cancelada', ['enviado']]);
    expect(note.authority.cancelled).toBe(1);
  }, 60_000);

  it('a repetição é recusada por prazo, e a consulta logo depois já mostra o primeiro: cancelada na mesma rodada', async () => {
    const note = await oneNote();
    note.authority.visible = false;
    note.onCancel.fault({ error: timeout(), done: true, times: 1 });
    await note.cancel();
    note.provider.cancelScript = () => { note.authority.visible = true; return cancelRejected('501'); };
    await due();
    await routine(note.world);
    expect([await note.status(), (await sendsNow()).map((send) => send.state)]).toEqual(['cancelada', ['enviado']]);
  }, 60_000);

  it('a repetição é recusada por prazo e o primeiro não chegou: segue em conferência, e a recusa que o emissor guardou deste pedido devolve a nota', async () => {
    const note = await oneNote();
    note.onCancel.fault({ error: timeout(), times: 1 });
    await note.cancel();
    note.provider.cancelScript = () => cancelRejected('501');
    await due();
    await routine(note.world);
    expect([await note.status(), (await sendsNow()).map((send) => send.state)]).toEqual(['cancelamento_pendente', ['aguardando']]);
    const [{ eventKey }] = note.provider.cancelled as unknown as [{ eventKey?: string }];
    expect(eventKey).toMatch(/^canc-/u);
    Object.assign(note.provider, { cancellationEvent: async (_ctx: unknown, req: { eventKey?: string }) => (req.eventKey === eventKey ? cancelRejected('501') : null) });
    await note.recheck();
    expect(await note.status()).toBe('autorizada');
  }, 60_000);

  it('passados 3 dias sem confirmação, a consulta prova o cancelamento: o aviso de "não confirmou" some', async () => {
    const note = await oneNote();
    note.authority.visible = false;
    note.onCancel.fault({ error: timeout(), done: true, times: 1 });
    await note.cancel();
    note.onCancel.fault({ error: timeout(), times: 9 });
    await overdue("next_attempt_at = now() - interval '1 second', created_at = now() - interval '73 hours'");
    await routine(note.world);
    expect(await sendingOf(note.document.id)).toMatchObject({ action: 'cancelar', state: 'incerto' });
    note.authority.visible = true;
    await note.recheck();
    expect(await note.status()).toBe('cancelada');
    expect(await sendingOf(note.document.id)).toMatchObject({ action: 'cancelar', state: 'enviado', code: null });
  }, 60_000);

  it('pedir de novo um cancelamento em conferência: a resposta diz que já havia um pedido, e nada é mandado', async () => {
    const note = await oneNote();
    note.onCancel.fault({ error: timeout(), times: 1 });
    const key = KEY();
    expect(await note.cancel(key)).toMatchObject({ status: 'cancelamento_pendente' });
    expect(await note.cancel(key)).toMatchObject({ status: 'cancelamento_pendente', cancellationAlreadyRequested: true });
    await overdue("state = 'incerto', request = NULL, next_attempt_at = NULL, finished_at = now(), lease_token = NULL, lease_until = NULL");
    expect(await note.cancel()).toMatchObject({ status: 'cancelamento_pendente', cancellationAlreadyRequested: true });
    expect(await codeOf(note.cancel(KEY(), 'Outro motivo SINTETICO para o mesmo pedido'))).toBe('FISCAL_CANCEL_IDEMPOTENCY_CONFLICT');
    expect(note.provider.cancelled).toHaveLength(0);
    expect(await sendsNow()).toHaveLength(1);
    // O primeiro pedido não leva o aviso; e, já cancelada, a repetição só devolve a nota.
    const done = await oneNote();
    const another = KEY();
    expect(await done.cancel(another)).not.toHaveProperty('cancellationAlreadyRequested');
    expect(await done.cancel(another)).toMatchObject({ status: 'cancelada' });
    expect(await done.cancel(another)).not.toHaveProperty('cancellationAlreadyRequested');
  }, 60_000);

  it('carta na fila, e a nota é cancelada antes: a carta não sai, e o motivo diz por quê', async () => {
    const note = await oneNote();
    await byAssistant(note.world, () => note.correct());
    await note.cancel();
    expect(await note.status()).toBe('cancelada');
    await routine(note.world);
    expect([note.provider.cceCalls.length, note.letters(), await note.letterStates()]).toEqual([0, 0, ['nao_enviada']]);
    expect((await sendsNow()).find((send) => send.kind === 'nota_corrigir')).toMatchObject({ state: 'nao_saiu', result_code: 'FISCAL_CCE_NOT_ALLOWED', guardado: null });
    expect(await limit(), 'nada saiu: o limite volta').toBe('devolvida');
  }, 60_000);

  it.each([true, false])('carta sem resposta, e a nota é cancelada depois: não é mandada de novo, e vale o que a consulta mostrar (registrada: %s)', async (arrived) => {
    const note = await oneNote();
    note.onLetter.fault({ error: timeout(), times: 1, ...(arrived ? { done: true as const } : {}) });
    await note.correct();
    await note.cancel();
    const before = note.provider.cceCalls.length;
    await due();
    await routine(note.world);
    expect(note.provider.cceCalls).toHaveLength(before);
    expect(await note.letterStates()).toEqual([arrived ? 'registrada' : 'pendente']);
    expect((await sendsNow()).find((send) => send.kind === 'nota_corrigir')).toMatchObject({ state: arrived ? 'enviado' : 'aguardando' });
    if (arrived) return;
    await overdue("next_attempt_at = now() - interval '1 second', created_at = now() - interval '73 hours'");
    await routine(note.world);
    expect((await sendsNow()).find((send) => send.kind === 'nota_corrigir')).toMatchObject({ state: 'incerto', result_code: 'FISCAL_CCE_NOT_ALLOWED' });
    expect(note.provider.cceCalls).toHaveLength(before);
  }, 60_000);

  it.each(['na fila', 'sem resposta'] as const)('inutilização %s, e o número vira nota: não é mandada, e termina com o motivo', async (how) => {
    const provider = voidFakeProvider();
    const from = 50_000 + (number += 5);
    const state = faults();
    const request = { establishmentId, type: 'nfe' as const, series: '1', from, to: from };
    const service = new FiscalNumberVoidService({ backend: postgresNumberVoidBackend(database), providers: providersOf(provider, 'voidNumbers', undefined, state.now, state.id), clock, queue });
    const ask = async () => service.voidRange(person, { ...request, justification: JUST, previewHash: (await service.preview(person, request)).previewHash!, idempotencyKey: KEY() });
    const world = { record: null, process: () => ({ ask, send: (ctx: EventSendContext, turn: Parameters<Process['send']>[1]) => service.sendQueued(ctx, turn) }) } as unknown as World;
    if (how === 'sem resposta') {
      state.fault({ error: timeout(), times: 1 });
      await ask();
    } else await byAssistant(world, ask);
    const keep = number;
    number = from - 1;
    expect(Number((await issued(new FakeFiscalProvider())).number)).toBe(from);
    number = keep;
    const before = provider.voidCalls.length;
    await due();
    await routine(world);
    expect(provider.voidCalls).toHaveLength(before);
    expect((await rows('SELECT state FROM public.fiscal_number_voids WHERE company_id = $1 AND number_from = $2', scope.companyId, from)).map((row) => row.state)).toEqual(['nao_enviada']);
    expect(await sendsNow()).toEqual([expect.objectContaining({ state: 'nao_saiu', result_code: 'FISCAL_VOID_RANGE_HAS_DOCUMENT', guardado: null })]);
  }, 60_000);

  it('inutilização sem resposta, e a consulta do emissor diz que ela valeu: vale, mesmo com nota no número', async () => {
    const provider = voidFakeProvider();
    const from = 60_000 + (number += 5);
    const state = faults();
    const request = { establishmentId, type: 'nfe' as const, series: '1', from, to: from };
    const service = new FiscalNumberVoidService({ backend: postgresNumberVoidBackend(database), providers: providersOf(provider, 'voidNumbers', undefined, state.now, state.id), clock, queue });
    state.fault({ error: timeout(), done: true, times: 1 });
    await service.voidRange(person, { ...request, justification: JUST, previewHash: (await service.preview(person, request)).previewHash!, idempotencyKey: KEY() });
    Object.assign(provider, { consultVoidNumbers: async () => [...provider.authorityVoids.values()][0] ?? null });
    const keep = number;
    number = from - 1;
    await issued(new FakeFiscalProvider());
    number = keep;
    await due();
    await routine({ record: null, process: () => ({ ask: async () => undefined, send: (ctx: EventSendContext, turn: Parameters<Process['send']>[1]) => service.sendQueued(ctx, turn) }) } as unknown as World);
    expect(provider.voidCalls).toHaveLength(1);
    expect((await rows('SELECT state FROM public.fiscal_number_voids WHERE company_id = $1 AND number_from = $2', scope.companyId, from)).map((row) => row.state)).toEqual(['homologada']);
  }, 60_000);

  it('a trilha da rotina diz quem pediu', async () => {
    const world = await WORLDS.nota_cancelar();
    await byAssistant(world, () => world.process().ask());
    trail.length = 0;
    await routine(world);
    expect(trail).toEqual([expect.objectContaining({ action: 'fiscal.cancel.result', after: expect.objectContaining({ status: 'cancelada', requestedBy: person.actorId }) })]);
  }, 60_000);
});