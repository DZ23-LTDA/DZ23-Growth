import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalCancellationService } from '../api/src/fiscal/events/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import { cancelledConsult } from './helpers/fiscal-cancellation-fakes.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, syntheticOriginKind } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { eventoPublico } from './helpers/open-notas-contrato.js';
import { gatesBeforeReform } from './helpers/trava-antes-da-reforma.js';

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { DocumentKind, ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * F4-FIX-O22 (P1) no Postgres REAL (banco descartável dz23_fixo22, todas as migrações): a chave do evento de cancelamento que a
 * reconsulta reconstrói da nota gravada (`cancel_request_hash` + `pending_since`) é IDÊNTICA à que foi no POST do evento ao emissor.
 * O pedido e a leitura da lista passam pelo `OpenNotasV2Adapter` de verdade, contra um servidor HTTP de teste que GUARDA a chave
 * recebida no cabeçalho `idempotency-key` do POST e a chave pedida na leitura. A consulta do documento é a do provedor falso.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const JUST_1 = 'Primeiro pedido SINTETICO: MDF-e vinculado ainda aberto';
const JUST_2 = 'Segundo pedido SINTETICO: cancelar a nota de vez';
type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('F4-FIX-O22: chave do evento de cancelamento no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let scope: Scope;
  let server: Server;
  let url = '';
  /** O que o emissor de teste recebeu: a chave de cada POST de evento (na ordem). */
  const posted: string[] = [];
  /** Resposta do POST do evento (padrão: "processando" — sem prova, a nota fica pendente). */
  let postReply: Record<string, unknown> = { tipo: 'cancelamento', estado: 'processando' };
  let eventos: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO FIX-O22', 'active')", [tenantId, `tenant-fixo22-${tenantId}`]);
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO FIX-O22', 'active')",
      [companyId, tenantId, `company-fixo22-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste:fix-o22') RETURNING id::text AS id`, [tenantId, companyId]);
    scope = { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
    server = createServer((request, response) => {
      const path = request.url ?? '';
      response.setHeader('content-type', 'application/json');
      if (request.method === 'POST' && /\/v2\/nfe\/documentos\/[^/]+\/eventos$/u.test(path)) {
        posted.push(String(request.headers['idempotency-key'] ?? ''));
        request.resume();
        request.on('end', () => { response.writeHead(201); response.end(JSON.stringify(postReply)); });
        return;
      }
      if (request.method === 'GET' && /\/v2\/nfe\/documentos\/[^/]+\/eventos$/u.test(path)) {
        response.writeHead(200);
        // R27-B0: no contrato publicado a lista é um arranjo puro de eventos.
        response.end(JSON.stringify(eventos.map(eventoPublico)));
        return;
      }
      if (request.method === 'GET' && /\/v2\/nfe\/documentos\/[^/]+$/u.test(path)) {
        response.writeHead(200);
        response.end(JSON.stringify({ estado: 'autorizado', ambiente: 'simulacao' }));
        return;
      }
      response.writeHead(404);
      response.end('{}');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  function setup() {
    let now = new Date();
    const clock = { now: () => new Date(now.getTime()) };
    const provider = new FakeFiscalProvider();
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: url });
    const toServer = (ctx: ProviderContext): ProviderContext => ({ ...ctx, credential: { ...ctx.credential, baseUrl: url } });
    /** As chaves que a reconsulta pediu ao ler a lista de eventos. */
    const read: Array<string | undefined> = [];
    // O pedido e a leitura da lista: o adaptador v2 de verdade, falando HTTP com o emissor de teste.
    provider.cancel = (ctx: ProviderContext, req: { type: DocumentKind; reference: string; justification: string; eventKey?: string }) => adapter.cancel(toServer(ctx), req);
    (provider as FakeFiscalProvider & { cancellationEvent?: unknown }).cancellationEvent = (ctx: ProviderContext, req: { type: DocumentKind; reference: string; eventKey?: string }) => {
      read.push(req.eventKey);
      return adapter.cancellationEvent(toServer(ctx), req);
    };
    provider.consultScript = (_reference, kind) => authorizedOutcome(kind);
    const composer = fakeComposer();
    const backend = postgresFiscalIssuanceBackend(database);
    const providers = fakeResolver(provider);
    const issuance = new FiscalIssuanceService({ releaseGates: gatesBeforeReform,
      backend, origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(), providers, quota: fakeQuota(), clock,
    });
    const service = new FiscalCancellationService({ backend, providers, clock });
    const actor = (): FiscalActorContext => ({ ...scope, actorId: 'dono-o22', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });
    const issue = async () => {
      provider.issueScript = (_reference, kind) => authorizedOutcome(kind, 1, { authorizedAt: new Date(now.getTime()).toISOString() });
      return (await issuance.issue(actor(), {
        origin: { kind: syntheticOriginKind('nfe'), id: randomUUID() }, type: 'nfe', establishmentId: scope.establishmentId, previewHash: composer.previewHash(),
        idempotencyKey: `chave-o22-emissao-${randomUUID()}`,
      })).document;
    };
    const cancel = async (documentId: string, justification: string) => {
      const preview = await service.preview(actor(), documentId);
      return service.cancel(actor(), documentId, { justification, previewHash: preview.previewHash, idempotencyKey: `chave-o22-cancelamento-${randomUUID()}` });
    };
    const refresh = (documentId: string) => issuance.refresh(actor(), documentId);
    const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
    return { provider, issue, cancel, refresh, advance, read };
  }

  const stored = async (id: string) => (await admin.query<{ canonical_status: string; cancel_request_hash: string | null; pending_since: Date | null }>(
    'SELECT canonical_status, cancel_request_hash, pending_since FROM fiscal_documents WHERE id = $1', [id])).rows[0]!;
  const refusal = (nSeqEvento: number, idempotencia: string) => ({
    tipo: 'cancelamento', estado: 'rejeitado', nSeqEvento, idempotencia, rejeicao: { cStat: '218', xMotivo: 'Rejeição SINTETICA: NF-e com MDF-e vinculado' },
  });

  it('(1)(2) a chave lida na reconsulta é a que foi no POST; a recusa com ela devolve a autorizada e limpa o pedido', async () => {
    const env = setup();
    const document = await env.issue();
    postReply = { tipo: 'cancelamento', estado: 'processando' };
    expect((await env.cancel(document.id, JUST_1)).status).toBe('cancelamento_pendente');
    const sent = posted.at(-1)!;
    expect(sent).toMatch(/^canc-[0-9a-f]{32}$/u);
    expect((await stored(document.id)).pending_since).not.toBeNull();
    eventos = [refusal(1, sent)];
    const after = await env.refresh(document.id);
    expect(env.read.at(-1)).toBe(sent);
    expect(after.status).toBe('autorizada');
    expect(await stored(document.id)).toMatchObject({ canonical_status: 'autorizada', cancel_request_hash: null });
  }, 30_000);

  it('(3) recusa de OUTRA chave na lista → continua pendente (a reconsulta leu com a chave enviada)', async () => {
    const env = setup();
    const document = await env.issue();
    postReply = { tipo: 'cancelamento', estado: 'processando' };
    await env.cancel(document.id, JUST_1);
    const sent = posted.at(-1)!;
    eventos = [refusal(1, 'canc-0000000000000000000000000000beef')];
    const after = await env.refresh(document.id);
    expect(env.read.at(-1)).toBe(sent);
    expect(after.status).toBe('cancelamento_pendente');
    expect((await stored(document.id)).canonical_status).toBe('cancelamento_pendente');
  }, 30_000);

  it('(4) recusa nº 1 + novo pedido com a MESMA justificativa → chave diferente; a recusa antiga não vale', async () => {
    const env = setup();
    const document = await env.issue();
    postReply = { tipo: 'cancelamento', estado: 'rejeitado', nSeqEvento: 1, rejeicao: { cStat: '218', xMotivo: 'Rejeição SINTETICA: NF-e com MDF-e vinculado' } };
    await expect(env.cancel(document.id, JUST_1)).rejects.toMatchObject({ code: 'FISCAL_CANCEL_REJECTED' });
    const first = posted.at(-1)!;
    expect((await stored(document.id)).canonical_status).toBe('autorizada');
    env.advance(60_000);
    postReply = { tipo: 'cancelamento', estado: 'processando' };
    expect((await env.cancel(document.id, JUST_1)).status).toBe('cancelamento_pendente');
    const second = posted.at(-1)!;
    expect(second).not.toBe(first);
    eventos = [refusal(1, first)];
    expect((await env.refresh(document.id)).status).toBe('cancelamento_pendente');
    expect(env.read.at(-1)).toBe(second);
    eventos = [refusal(1, first), refusal(2, second)];
    expect((await env.refresh(document.id)).status).toBe('autorizada');
  }, 30_000);

  it('(5) cancelamento registrado com a prova conclui cancelada, qualquer que seja a chave', async () => {
    const env = setup();
    const document = await env.issue();
    postReply = { tipo: 'cancelamento', estado: 'processando' };
    await env.cancel(document.id, JUST_2);
    eventos = [refusal(1, 'canc-0000000000000000000000000000beef')];
    env.provider.consultScript = (_reference, kind) => cancelledConsult(kind);
    const done = await env.refresh(document.id);
    expect(done.status).toBe('cancelada');
    expect((await stored(document.id)).canonical_status).toBe('cancelada');
  }, 30_000);
});
