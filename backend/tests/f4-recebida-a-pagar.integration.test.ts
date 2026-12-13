import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { ReceivedPayableService, postgresFiscalReceivedBackend, postgresReceivedPayableBackend } from '../api/src/fiscal/received/index.js';
import { validEnv } from './helpers/env.js';
import { FORNECEDOR_A, supplierKey } from './helpers/fiscal-received-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ReceivedPayableContext } from '../api/src/fiscal/received/index.js';

/*
 * F4-F3 no Postgres real (banco descartável dz23_f4_f3h4, migrações até a 20261210001371), como dz23_app: a nota recebida
 * vira título A PAGAR pelo razão da F3 (origem nota_recebida, evento finance.document.created), o fornecedor é cadastrado pelo
 * repositório da F2 (papel supplier), a nota fica ligada à conta (payable_document_id, que o banco não deixa trocar) e o índice
 * único recusa a segunda conta da mesma nota; trilha fiscal_received.payable.create e finance.document.create na transação.
 * Sem XML guardado: uma parcela pelo valor da nota na data da emissão. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const auditRequest = { id: 'req-f4-f3', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

describeWithDatabase('F4-F3: nota recebida → conta a pagar no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let audit: AuditTrailService;
  let service: ReceivedPayableService<DatabaseTransaction>;
  let scope: { tenantId: string; companyId: string };
  let other: { tenantId: string; companyId: string };
  let establishmentId: string;
  let seq = 20;

  async function company(cnpj: string) {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-F3', 'active')",
      [companyId, tenantId, `company-f4f3-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f4-f3') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    const created = { tenantId, companyId };
    await database.withTenantScope(created, (tx) => provisionFinanceDefaults(tx, created));
    return { scope: created, establishmentId: establishment.rows[0]!.id };
  }

  async function received(input: { manifestation?: string; environment?: string } = {}): Promise<string> {
    const id = randomUUID();
    seq += 1;
    await admin.query(`INSERT INTO fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj,
        issuer_name, total_cents, issued_at, provider_status, payload_kind, manifestation_status, created_by)
      VALUES ($1, $2, $3, $4, 'open_notas_br', $8, 'nfe', $5, $6, 'Fornecedor SINTETICO Ltda', 25000, '2026-12-08T12:00:00Z', 'autorizada', 'resumo', $7, 'teste:f4-f3')`,
    [id, scope.tenantId, scope.companyId, establishmentId, supplierKey(seq), FORNECEDOR_A, input.manifestation ?? 'ciencia', input.environment ?? 'simulacao']);
    return id;
  }

  const ctx = (actorId = 'comprador-SINTETICO'): ReceivedPayableContext => ({
    ...scope, actorId, access: 'system', requestId: 'req-f4-f3',
    audit: async (event, tx) => { await audit.recordInTransaction(auditRequest, { ...event, actorId }, tx!); },
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    service = new ReceivedPayableService({ backend: postgresReceivedPayableBackend(database) });
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-F3', 'active')", [tenantId, `tenant-f4f3-${tenantId}`]);
    const a = await company('12345678000195');
    scope = a.scope;
    establishmentId = a.establishmentId;
    other = (await company('11222333000181')).scope;
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('lança a conta a pagar (origem nota_recebida), cadastra o fornecedor e liga a nota; repetir com outra chave → 409', async () => {
    const id = await received();
    const suggestion = await service.suggestPayable(ctx(), id);
    expect(suggestion).toMatchObject({ source: 'total', totalCents: 25_000, competenceDate: '2026-12-08', supplier: { willCreate: true, partyId: null },
      installments: [{ dueDate: '2026-12-08', amountCents: 25_000 }] });
    const body = { categoryId: defaultCategoryId(scope, 'fornecedores_insumos'), idempotencyKey: `conta-f4f3-${id}` };
    const created = await service.createPayable(ctx(), id, body);
    expect(created).toMatchObject({ replayed: false, supplier: { created: true }, payable: { origin: 'nota_recebida', originRef: id, totalCents: 25_000 } });
    const doc = await admin.query('SELECT direction, origin, origin_ref, party_id::text AS party FROM fin_documents WHERE id = $1', [created.payable.documentId]);
    expect(doc.rows).toEqual([{ direction: 'pagar', origin: 'nota_recebida', origin_ref: id, party: created.supplier.partyId }]);
    const party = await admin.query('SELECT kind, roles, document_kind, document_value FROM parties WHERE id = $1', [created.supplier.partyId]);
    expect(party.rows).toEqual([{ kind: 'pj', roles: ['supplier'], document_kind: 'cnpj', document_value: FORNECEDOR_A }]);
    const link = await admin.query('SELECT payable_document_id::text AS payable FROM fiscal_received_documents WHERE id = $1', [id]);
    expect(link.rows).toEqual([{ payable: created.payable.documentId }]);
    const actions = await admin.query('SELECT action FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 ORDER BY occurred_at, id', [scope.tenantId, scope.companyId]);
    expect(actions.rows.map((row: { action: string }) => row.action)).toEqual(expect.arrayContaining(['finance.document.create', 'fiscal_received.payable.create']));
    const event = await admin.query(`SELECT count(*)::int AS total FROM accounting_events WHERE tenant_id = $1 AND company_id = $2 AND event_type = 'finance.document.created'
      AND source_entity_id = $3`, [scope.tenantId, scope.companyId, created.payable.documentId]);
    expect(event.rows).toEqual([{ total: 1 }]);

    expect(await service.createPayable(ctx(), id, body)).toMatchObject({ replayed: true, payable: { documentId: created.payable.documentId } });
    await expect(service.createPayable(ctx(), id, { ...body, idempotencyKey: `conta-f4f3-outra-${id}` })).rejects.toMatchObject({ code: 'PAYABLE_ALREADY_CREATED' });
    // Segunda nota do mesmo fornecedor: usa o cadastro (não duplica a pessoa).
    const second = await service.createPayable(ctx(), await received(), { ...body, idempotencyKey: `conta-f4f3-segunda-${id}` });
    expect(second.supplier).toEqual({ partyId: created.supplier.partyId, created: false });
  });

  it('o banco não deixa trocar a conta da nota nem lançar outra conta com a mesma nota', async () => {
    const id = await received();
    const created = await service.createPayable(ctx(), id, { categoryId: defaultCategoryId(scope, 'fornecedores_insumos'), idempotencyKey: `conta-f4f3-${id}` });
    const swap = await admin.query(`SELECT 1`).then(async () => {
      try {
        await database.withTenantScope(scope, async (tx) => tx.execute(sql`UPDATE public.fiscal_received_documents SET payable_document_id = NULL WHERE id = ${id}::uuid`));
        return 'ok';
      } catch (error) {
        return (error as { cause?: { code?: string }; code?: string }).cause?.code ?? (error as { code?: string }).code;
      }
    });
    expect(swap).toBe('23514');
    const duplicate = await admin.query(`INSERT INTO fin_documents (id, tenant_id, company_id, direction, description, competence_date, origin, origin_ref, total_cents,
        installments_count, owner_id, created_by)
      SELECT gen_random_uuid(), tenant_id, company_id, direction, description, competence_date, origin, origin_ref, total_cents, installments_count, owner_id, 'teste'
        FROM fin_documents WHERE id = $1`, [created.payable.documentId]).then(() => 'ok', (error: { code?: string; constraint?: string }) => `${error.code}:${error.constraint}`);
    expect(duplicate).toBe('23505:fin_documents_received_payable_key');
  });

  it('RLS: a outra empresa não acha a nota nem lança conta para ela', async () => {
    const id = await received();
    await expect(service.suggestPayable({ ...ctx(), ...other }, id)).rejects.toMatchObject({ code: 'FISCAL_RECEIVED_NOT_FOUND' });
    await expect(service.createPayable({ ...ctx(), ...other }, id, { categoryId: defaultCategoryId(other, 'fornecedores_insumos'), idempotencyKey: `conta-f4f3-rls-${id}` }))
      .rejects.toMatchObject({ code: 'FISCAL_RECEIVED_NOT_FOUND' });
  });

  it('lista das recebidas: filtro "sem conta a pagar" esconde a nota depois de lançada (e "com" mostra só as lançadas)', async () => {
    const pending = await received();
    const launched = await received();
    await service.createPayable(ctx(), launched, { categoryId: defaultCategoryId(scope, 'fornecedores_insumos'), idempotencyKey: `conta-f4f3-{launched}` });
    const repository = postgresFiscalReceivedBackend(database).repository;
    const list = (payable: 'com' | 'sem') => database.withTenantScope(scope, async (tx) => (await repository.list(tx, scope, { payable, limit: 100 }, new Date().toISOString())).items
      .map((item) => item.id));
    expect(await list('sem')).toContain(pending);
    expect(await list('sem')).not.toContain(launched);
    expect(await list('com')).toContain(launched);
    expect(await list('com')).not.toContain(pending);
  });

  it('FIX-O8 item 3 (R-F4-18): nota recebida em homologação (coluna environment da própria nota) não vira conta; em produção vira', async () => {
    const homolog = await received({ environment: 'homologacao' });
    await expect(service.createPayable(ctx(), homolog, { categoryId: defaultCategoryId(scope, 'fornecedores_insumos'), idempotencyKey: `conta-f4f3-${homolog}` }))
      .rejects.toMatchObject({ code: 'FISCAL_RECEIVED_PAYABLE_HOMOLOGATION', statusCode: 409 });
    const link = await admin.query('SELECT payable_document_id FROM fiscal_received_documents WHERE id = $1', [homolog]);
    expect(link.rows).toEqual([{ payable_document_id: null }]);
    const production = await received({ environment: 'producao' });
    expect(await service.createPayable(ctx(), production, { categoryId: defaultCategoryId(scope, 'fornecedores_insumos'), idempotencyKey: `conta-f4f3-${production}` }))
      .toMatchObject({ replayed: false, payable: { totalCents: 25_000 } });
  });

  it('FIX-O8 item 5: fornecedor excluído ou anonimizado não é usado (a sugestão cadastra outro)', async () => {
    const fresh = await company('34028316000103');
    const previous = { scope, establishmentId };
    scope = fresh.scope;
    establishmentId = fresh.establishmentId;
    try {
      // Cadastro antigo do mesmo CNPJ, excluído; parties tem RLS forçada: grava no escopo da empresa (dz23_app).
      await database.withTenantScope(scope, (tx) => tx.execute(sql`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value,
          owner_id, created_by, updated_by, deleted_at)
        VALUES (pg_catalog.gen_random_uuid(), ${scope.tenantId}, ${scope.companyId}, 'pj', ARRAY['supplier']::text[], 'Fornecedor excluído SINTETICO', 'cnpj', ${FORNECEDOR_A},
          'teste', 'teste', 'teste', pg_catalog.now())`));
      const id = await received();
      expect(await service.suggestPayable(ctx(), id)).toMatchObject({ supplier: { partyId: null, willCreate: true, name: 'Fornecedor SINTETICO Ltda' } });
    } finally {
      scope = previous.scope;
      establishmentId = previous.establishmentId;
    }
  });

  it('nota desconhecida não vira conta', async () => {
    const id = await received({ manifestation: 'desconhecimento' });
    await expect(service.createPayable(ctx(), id, { categoryId: defaultCategoryId(scope, 'fornecedores_insumos'), idempotencyKey: `conta-f4f3-${id}` }))
      .rejects.toMatchObject({ code: 'FISCAL_RECEIVED_PAYABLE_NOT_ALLOWED' });
  });
});
