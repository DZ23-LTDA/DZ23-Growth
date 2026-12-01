import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  DocumentSequenceError,
  DocumentSequenceService,
  DrizzleDocumentSequenceRepository,
} from '../api/src/sequences/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F2-A3 no Postgres real (migração 20261202000200_f2_sequencias_documentos.sql), banco descartável
 * dz23_f2_a3, como dz23_app:
 *   - 20 transações concorrentes recebem 1..20, sem repetir;
 *   - transação desfeita devolve o número (sem buraco), inclusive no meio de concorrência;
 *   - empresa B não lê, não altera e não cria linha de sequência da A;
 *   - o número nunca volta (serviço e gatilho), a chave é imutável e o app não apaga a linha.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-a3-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };

type PgError = { code?: string; message?: string; cause?: { code?: string; message?: string } };

describeWithDatabase('F2-A3: numeração sem buraco no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let service: DocumentSequenceService;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '25',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    service = new DocumentSequenceService(new DrizzleDocumentSequenceRepository());
    await cleanup();
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.document_sequences WHERE tenant_id = $1', [tenantId]);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  async function asApp<T>(companyId: string, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  async function storedNext(companyId: string, kind: string): Promise<number | null> {
    const { rows } = await admin.query<{ next_value: string }>(
      'SELECT next_value FROM public.document_sequences WHERE tenant_id = $1 AND company_id = $2 AND kind = $3',
      [tenantId, companyId, kind],
    );
    return rows[0] ? Number(rows[0].next_value) : null;
  }

  it('o app roda como dz23_app, sem DELETE, TRUNCATE nem UPDATE da chave', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    const { rows } = await admin.query(`
      SELECT has_table_privilege('dz23_app', 'public.document_sequences', 'SELECT') AS can_select,
             has_table_privilege('dz23_app', 'public.document_sequences', 'INSERT') AS can_insert,
             has_table_privilege('dz23_app', 'public.document_sequences', 'DELETE,TRUNCATE,REFERENCES,TRIGGER') AS can_destroy,
             has_column_privilege('dz23_app', 'public.document_sequences', 'next_value', 'UPDATE') AS can_update_value,
             has_column_privilege('dz23_app', 'public.document_sequences', 'kind', 'UPDATE') AS can_update_kind,
             has_column_privilege('dz23_app', 'public.document_sequences', 'company_id', 'UPDATE') AS can_update_company,
             has_table_privilege('dz23_scheduler', 'public.document_sequences', 'SELECT,INSERT,UPDATE,DELETE') AS scheduler_any,
             has_table_privilege('public', 'public.document_sequences', 'SELECT,INSERT,UPDATE,DELETE') AS public_any
    `);
    expect(rows[0]).toEqual({
      can_select: true,
      can_insert: true,
      can_destroy: false,
      can_update_value: true,
      can_update_kind: false,
      can_update_company: false,
      scheduler_any: false,
      public_any: false,
    });
  });

  it('20 transações concorrentes geram 1..20 sem repetir', async () => {
    const numbers = await Promise.all(Array.from({ length: 20 }, () => (
      database.withTenantScope(scopeA, (transaction) => service.next(transaction, scopeA, 'venda'))
    )));
    expect([...numbers].sort((left, right) => left - right)).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
    expect(await storedNext(companyA, 'venda')).toBe(21);
  });

  it('transação desfeita não deixa buraco', async () => {
    const failure = await errorOf(database.withTenantScope(scopeA, async (transaction) => {
      expect(await service.next(transaction, scopeA, 'pedido')).toBe(1);
      throw new Error('falha ao gravar o pedido');
    }));
    expect(failure.message).toBe('falha ao gravar o pedido');
    expect(await storedNext(companyA, 'pedido')).toBeNull();
    expect(await database.withTenantScope(scopeA, (transaction) => service.next(transaction, scopeA, 'pedido'))).toBe(1);
    expect(await database.withTenantScope(scopeA, (transaction) => service.next(transaction, scopeA, 'pedido'))).toBe(2);
  });

  it('com concorrência e metade desfeita, os números confirmados são 1..10 contíguos', async () => {
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, index) => (
      database.withTenantScope(scopeA, async (transaction) => {
        const number = await service.next(transaction, scopeA, 'orcamento');
        if (index % 2 === 1) throw new Error('desfaz');
        return number;
      })
    )));
    const committed = results
      .filter((result): result is PromiseFulfilledResult<number> => result.status === 'fulfilled')
      .map((result) => result.value)
      .sort((left, right) => left - right);
    expect(committed).toEqual(Array.from({ length: 10 }, (_, index) => index + 1));
    expect(await storedNext(companyA, 'orcamento')).toBe(11);
  });

  it('empresa B não lê, não altera e não cria sequência da A; a dela começa do 1', async () => {
    await database.withTenantScope(scopeA, (transaction) => service.next(transaction, scopeA, 'contrato'));
    const seen = await asApp(companyB, () => app.query(
      'SELECT count(*)::int AS total FROM public.document_sequences WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA],
    ));
    expect(seen.rows).toEqual([{ total: 0 }]);
    const updated = await asApp(companyB, () => app.query(
      "UPDATE public.document_sequences SET next_value = next_value + 100 WHERE tenant_id = $1 AND company_id = $2 AND kind = 'contrato'",
      [tenantId, companyA],
    ));
    expect(updated.rowCount).toBe(0);
    const forged = await asApp(companyB, () => errorOf(app.query(
      "INSERT INTO public.document_sequences (tenant_id, company_id, kind, next_value) VALUES ($1, $2, 'venda', 999)",
      [tenantId, companyA],
    )));
    expect(forged.code).toBe('42501');
    expect(await database.withTenantScope(scopeB, (transaction) => service.next(transaction, scopeB, 'contrato'))).toBe(1);
    expect(await storedNext(companyA, 'contrato')).toBe(2);
    expect(await storedNext(companyB, 'contrato')).toBe(2);
  });

  it('o escopo da transação manda: next() da A dentro de transação da B é recusado pelo RLS', async () => {
    const failure = await errorOf(database.withTenantScope(scopeB, (transaction) => service.next(transaction, scopeA, 'venda')));
    // O Drizzle embrulha o erro do pg; o motivo fica em cause.
    expect(failure.cause?.code ?? failure.code).toBe('42501');
    expect(failure.cause?.message ?? failure.message).toContain('row-level security');
    expect(await storedNext(companyA, 'venda')).toBe(21);
  });

  it('sem escopo na transação nada é lido nem gravado', async () => {
    await app.query('BEGIN');
    try {
      expect((await app.query('SELECT count(*)::int AS total FROM public.document_sequences')).rows).toEqual([{ total: 0 }]);
      const failure = await errorOf(app.query(
        "INSERT INTO public.document_sequences (tenant_id, company_id, kind) VALUES ($1, $2, 'venda')", [tenantId, companyA],
      ));
      expect(failure.code).toBe('42501');
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('setNext só para cima: o serviço recusa, e o gatilho recusa até UPDATE direto', async () => {
    const failure = await errorOf(database.withTenantScope(scopeA, (transaction) => service.setNext(transaction, scopeA, 'venda', 5)));
    expect(failure).toBeInstanceOf(DocumentSequenceError);
    expect((failure as DocumentSequenceError).code).toBe('SEQUENCE_CANNOT_GO_BACK');
    const direct = await asApp(companyA, () => errorOf(app.query(
      "UPDATE public.document_sequences SET next_value = 1 WHERE tenant_id = $1 AND company_id = $2 AND kind = 'venda'", [tenantId, companyA],
    )));
    expect(direct.message).toContain('SEQUENCE_CANNOT_GO_BACK');
    const viaMigrator = await errorOf(admin.query(
      "UPDATE public.document_sequences SET next_value = 1 WHERE tenant_id = $1 AND company_id = $2 AND kind = 'venda'", [tenantId, companyA],
    ));
    expect(viaMigrator.message).toContain('SEQUENCE_CANNOT_GO_BACK');
    await database.withTenantScope(scopeA, (transaction) => service.setNext(transaction, scopeA, 'venda', 1000));
    expect(await database.withTenantScope(scopeA, (transaction) => service.next(transaction, scopeA, 'venda'))).toBe(1000);
    // Primeira configuração de um tipo ainda sem número.
    const scopeFresh = { tenantId, companyId: companyB };
    await database.withTenantScope(scopeFresh, (transaction) => service.setNext(transaction, scopeFresh, 'pedido', 300));
    expect(await database.withTenantScope(scopeFresh, (transaction) => service.next(transaction, scopeFresh, 'pedido'))).toBe(300);
  });

  it('o app não muda a chave nem apaga a linha; o gatilho protege a chave até do migrador', async () => {
    const kind = await asApp(companyA, () => errorOf(app.query(
      "UPDATE public.document_sequences SET kind = 'pedido' WHERE tenant_id = $1 AND company_id = $2 AND kind = 'contrato'", [tenantId, companyA],
    )));
    expect(kind.code).toBe('42501');
    const removed = await asApp(companyA, () => errorOf(app.query(
      'DELETE FROM public.document_sequences WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA],
    )));
    expect(removed.code).toBe('42501');
    const key = await errorOf(admin.query(
      "UPDATE public.document_sequences SET company_id = $3 WHERE tenant_id = $1 AND company_id = $2 AND kind = 'contrato'", [tenantId, companyA, `${companyA}-x`],
    ));
    expect(key.message).toContain('SEQUENCE_KEY_IMMUTABLE');
    const kindCheck = await errorOf(admin.query(
      "INSERT INTO public.document_sequences (tenant_id, company_id, kind) VALUES ($1, $2, 'nota')", [tenantId, companyA],
    ));
    expect(kindCheck.code).toBe('23514');
    const zero = await errorOf(admin.query(
      "INSERT INTO public.document_sequences (tenant_id, company_id, kind, next_value) VALUES ($1, $2, 'pedido', 0)", [tenantId, companyA],
    ));
    expect(zero.code).toBe('23514');
  });
});
