import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { STRIPE_API_VERSION } from '../api/src/billing/index.js';
import { DrizzleBillingPersistenceClient } from '../api/src/billing/repositories/billing.database-client.js';
import { DrizzleBillingRepository } from '../api/src/billing/repositories/billing.persistence.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { StoppedWorkService } from '../api/src/routes/platform/stopped-work.service.js';
import { estorno, segBilling } from './helpers/billing-stripe-events.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { StoppedQueue } from '../api/src/routes/platform/stopped-work.service.js';

/*
 * O lugar único do que parou, no Postgres real: cada fila mostra só código, data e empresa; repetir devolve a MESMA linha à fila uma vez; sem o
 * ator da plataforma nada responde; o registro de repetições não muda nem some; a migração desce e sobe. Dados SINTÉTICOS.
 */
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_MIGRATION_DATABASE_INTEGRATION_URL', 'RLS_DATABASE_INTEGRATION_URL']);
const NOME = '20261229000730_plataforma_trabalho_parado.sql';
const script = (folder: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${folder}${NOME}`, import.meta.url), 'utf8');

describeWithDatabase('o que parou nas filas (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const run = randomUUID().slice(0, 8);
  const [tenant, company, doc] = [randomUUID(), randomUUID(), randomUUID()];
  const hash = (value: string) => createHash('sha256').update(`${run}${value}`).digest('hex');
  const ids: Partial<Record<StoppedQueue, string>> = {};
  /** Texto livre, nome solto e nome com cara de código. */
  const FORA_DA_LISTA = ['Maria Cliente 123.456.789-09', 'Maria', 'MARIA_SILVA'];
  let database: DatabaseService;
  let service: StoppedWorkService;
  const aviso = (id: string) => ({ ...estorno({ id, intent: `pi_${run}`, charge: `ch_${run}` }), api_version: STRIPE_API_VERSION });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl })));
    const repository = new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(database));
    service = new StoppedWorkService(database, segBilling({
      repository, avisos: async (id) => aviso(id), payments: { [`pi_${run}`]: { stripeSubscriptionId: `sub_par_${run}`, invoiceId: `in_${run}` } },
    }).billing.webhooks);
    await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [tenant, company]);
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino', 'active')", [tenant, `par-${run}`]);
    await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa', 'active')", [company, tenant, `par-e-${run}`]);
    const one = async (queue: StoppedQueue, text: string, values: unknown[]) => { ids[queue] = (await admin.query<{ id: string }>(text, values)).rows[0]!.id; };
    await one('relatorios', `INSERT INTO public.report_exports (tenant_id, company_id, requested_by, source_kind, filters_hash, format, created_by, status, attempts, error_code, finished_at, filters, access_scope, report_key)
      VALUES ($1, $2, 'dona', 'biblioteca', $3, 'csv', 'dona', 'falhou', 3, $4, now() - interval '2 hours', '{}', '{}', 'dre') RETURNING id::text`, [tenant, company, hash('f'), 'REPORT_TIMEOUT']);
    await one('apagamentos', `INSERT INTO public.privacy_erase_jobs (tenant_id, company_id, memory_pending, created_by, status, attempts, last_error_code, next_attempt_at, updated_at)
      VALUES ($1, $2, true, 'dona', 'incompleto', 4, 'MEMORY_DOWN', now() + interval '1 day', now() - interval '1 hour') RETURNING id::text`, [tenant, company]);
    await one('emails', `INSERT INTO public.email_delivery_operations (id, tenant_id, company_id, provider_id, idempotency_key_hash, payload_hash, status, actor_id, request_id, error_code, completed_at, created_at, updated_at)
      VALUES ($1, $2, $3, 'smtp', $4, $4, 'unknown', 'dona', 'req', 'SMTP_TIMEOUT', now(), now(), now()) RETURNING id::text`, [randomUUID(), tenant, company, hash('m')]);
    await one('avisos_de_pagamento', `INSERT INTO public.provider_webhook_events (provider, event_id, payload_sha256, status, error_code, received_at, processed_at)
      VALUES ('asaas', $1, $2, 'falhou', $3, now(), now()) RETURNING id::text`, [`evt-${run}`, hash('p'), 'PAYMENT_TIMEOUT']);
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE public.fiscal_documents DISABLE TRIGGER USER');
    await admin.query(`INSERT INTO public.fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash, issue_request_hash, provider_status, canonical_status, provider_http_status,
        provider_response, created_by, created_at, updated_at) VALUES ($1, $2, $3, 'nfe', $4, $5, $6, 'erro_autorizacao', 'rejeitada', 200, '{}', 'dona', now(), now())`, [doc, tenant, company, `REFPAR${run}`, hash('k'), hash('r')]);
    await admin.query('ALTER TABLE public.fiscal_documents ENABLE TRIGGER USER');
    await admin.query('COMMIT');
    await one('arquivos_fiscais', `INSERT INTO public.fiscal_archive_attempts (tenant_id, company_id, document_id, file_kind, attempts, next_attempt_at, unavailable, last_error_code, updated_at)
      VALUES ($1, $2, $3, 'pdf', 10, now() + interval '1 day', true, 'FILE_NOT_FOUND', now()) RETURNING id::text`, [tenant, company, doc]);
    await one('devolucoes_de_cota', `INSERT INTO public.fiscal_quota_refunds (tenant_id, company_id, document_id, consumption_key, reason, attempts, next_attempt_at, created_at, created_by, updated_at, last_error_code)
      VALUES ($1, $2, $3, $4, 'nao_enviada', 5, now() + interval '1 hour', now(), 'dona', now() - interval '1 hour', 'BILLING_UNAVAILABLE') RETURNING id::text`, [tenant, company, doc, `cota-${run}`]);
    ids.avisos_da_stripe = `evt_par_${run}`;
    await admin.query(`INSERT INTO public.webhook_events (id, stripe_event_id, event_type, status, payload_hash, error_code, created_at)
      VALUES (gen_random_uuid(), $1, 'charge.refunded', 'received', 'x', $2, now() - interval '2 hours')`, [ids.avisos_da_stripe, FORA_DA_LISTA[0]]);
    for (const [indice, motivo] of FORA_DA_LISTA.slice(1).entries()) {
      await admin.query(`INSERT INTO public.webhook_events (id, stripe_event_id, event_type, status, payload_hash, error_code, created_at)
        VALUES (gen_random_uuid(), $1, 'charge.refunded', 'received', 'x', $2, now() - interval '2 hours')`, [`evt_nome${indice}_${run}`, motivo]);
    }
    await admin.query(`INSERT INTO public.webhook_events (id, stripe_event_id, event_type, status, payload_hash, error_code, created_at)
      VALUES (gen_random_uuid(), $1, 'checkout.session.completed', 'received', 'x', NULL, now() - interval '2 hours')`, [`evt_pago_${run}`]);
    // Cada conferência registra de novo; na lista a assinatura aparece uma vez.
    ids.assinaturas_desconhecidas = `sub_desconhecida_${run}`;
    for (const horas of [5, 3]) {
      await admin.query(`INSERT INTO public.billing_events (id, tenant_id, company_id, event_type, status, reason_code, metadata, created_at)
        VALUES (gen_random_uuid(), $1, $2, 'subscription_unknown_at_provider', 'recorded', 'STRIPE_SUBSCRIPTION_UNKNOWN', jsonb_build_object('stripeSubscriptionId', $3::text), now() - make_interval(hours => $4))`,
      [tenant, company, ids.assinaturas_desconhecidas, horas]);
    }
    const [loja, conta] = [randomUUID(), randomUUID()];
    await admin.query("INSERT INTO public.company_establishments (id, tenant_id, company_id, name, cnpj, time_zone, created_by) VALUES ($1, $2, $3, 'Filial', '11222333000181', 'America/Sao_Paulo', 'dona')", [loja, tenant, company]);
    await admin.query(`INSERT INTO public.fiscal_tax_calculations (id, tenant_id, company_id, establishment_id, input_sha256, fact_date, known_at, engine_version, rounding_rule, rules, result, total_cents, created_by)
      VALUES ($1, $2, $3, $4, $5, current_date, date_trunc('milliseconds', now()), 'fiscal-engine:v1', 'nbr5891-half-even-v1', '[]', '{"items":[],"totals":{}}', 0, 'dona')`, [conta, tenant, company, loja, hash('conta')]);
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE public.fiscal_documents DISABLE TRIGGER USER');
    await one('notas_em_duvida', `INSERT INTO public.fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash, issue_request_hash, provider_status, canonical_status, provider_http_status,
        provider_response, created_by, created_at, updated_at, model_version, pending_since, next_check_at, last_checked_at, check_count,
        establishment_id, environment, authority, purpose, origin_kind, origin_id, origin_owner_id, attempt, fact_date, calculation_id, document_cents, withheld_cents, expected_net_cents, preview_hash)
      VALUES ($1, $2, $3, 'nfe', $4, $5, $6, 'sem_resposta', 'situacao_incerta', 0, '{}', 'dona', now() - interval '3 hours', now(), 2, now() - interval '3 hours', now() + interval '6 hours', now() - interval '2 hours', 9,
        $7, 'simulacao', 'simulador', 'normal', 'manual', 'origem', 'dona', 1, current_date, $8, 100, 0, 100, $6)
      RETURNING id::text`, [randomUUID(), tenant, company, `REFDUV${run}`, hash('dk'), hash('dr'), loja, conta]);
    await admin.query('ALTER TABLE public.fiscal_documents ENABLE TRIGGER USER');
    await admin.query('COMMIT');
  }, 60_000);
  afterAll(async () => { await database?.shutdown(); await admin.end(); });

  /** Acha o item pelas páginas: o banco do CI tem sobra de outros testes. */
  const achar = async (queue: StoppedQueue, id = ids[queue]) => {
    for (let offset = 0; offset < 5_000; offset += 100) {
      const [found] = await service.list('master', { queue, limit: 100, offset });
      const item = found!.items.find((one) => one.id === id);
      if (item || found!.items.length === 0) return item;
    }
    return undefined;
  };

  it('cada fila mostra o item com código, data e empresa, e texto livre não sai', async () => {
    for (const queue of Object.keys(ids) as StoppedQueue[]) expect(await achar(queue), queue).toMatchObject({ queue, stoppedAt: expect.any(String), lastRetry: null });
    for (const id of [ids.avisos_da_stripe, `evt_nome0_${run}`, `evt_nome1_${run}`]) expect(await achar('avisos_da_stripe', id), id).toMatchObject({ reason: 'DESCONHECIDO' });
    expect(await achar('notas_em_duvida')).toMatchObject({ reason: 'sem_resposta', waiting: false });
    expect(await achar('relatorios')).toMatchObject({ reason: 'REPORT_TIMEOUT' });
    expect(await achar('assinaturas_desconhecidas')).toMatchObject({ reason: 'STRIPE_SUBSCRIPTION_UNKNOWN', companyId: company });
    const desconhecidas = (await service.list('master', { queue: 'assinaturas_desconhecidas', limit: 100, offset: 0 }))[0]!;
    expect(desconhecidas).toMatchObject({ retryable: false });
    expect(desconhecidas.items.filter(({ id }) => id === ids.assinaturas_desconhecidas)).toHaveLength(1);
    await expect(service.retry('master', 'assinaturas_desconhecidas', ids.assinaturas_desconhecidas!)).rejects.toMatchObject({ statusCode: 404 });
    // O pagamento sem acesso fica na lista própria dele.
    expect(await achar('avisos_da_stripe', `evt_pago_${run}`)).toBeUndefined();
    await expect(service.retry('master', 'avisos_da_stripe', `evt_pago_${run}`)).rejects.toMatchObject({ statusCode: 404 });
    const tudo = await service.list('master', { limit: 100, offset: 0 });
    expect(tudo).toHaveLength(14);
    expect(JSON.stringify(tudo)).not.toMatch(/maria/iu);
  });

  it('repetir ao mesmo tempo devolve a mesma linha à fila uma vez só; depois disso não está mais parado', async () => {
    const versaoDaNota = (await admin.query<{ versao: number }>('SELECT row_version::int AS versao FROM public.fiscal_documents WHERE id = $1', [ids.notas_em_duvida])).rows[0]!.versao;
    for (const queue of ['relatorios', 'arquivos_fiscais', 'devolucoes_de_cota', 'apagamentos', 'notas_em_duvida'] as const) {
      const saidas = await Promise.allSettled([1, 2, 3].map(() => service.retry('master', queue, ids[queue]!)));
      expect(saidas.filter((one) => one.status === 'fulfilled'), queue).toHaveLength(1);
      for (const one of saidas) if (one.status === 'rejected') expect(one.reason).toMatchObject({ statusCode: 404 });
      const gravadas = await admin.query('SELECT actor_id, outcome FROM public.platform_stopped_work_retries WHERE queue = $1 AND item_id = $2', [queue, ids[queue]]);
      expect(gravadas.rows, queue).toEqual([{ actor_id: 'master', outcome: 'requeued' }]);
    }
    expect((await admin.query('SELECT status, attempts, error_code FROM public.report_exports WHERE id = $1', [ids.relatorios])).rows).toEqual([{ status: 'pendente', attempts: 0, error_code: null }]);
    expect((await admin.query('SELECT unavailable, next_attempt_at <= now() AS vez FROM public.fiscal_archive_attempts WHERE id = $1', [ids.arquivos_fiscais])).rows).toEqual([{ unavailable: false, vez: true }]);
    expect((await admin.query('SELECT row_version::int AS versao, next_check_at <= now() AS vez FROM public.fiscal_documents WHERE id = $1', [ids.notas_em_duvida])).rows).toEqual([{ versao: versaoDaNota + 1, vez: true }]);
    // A fila que ainda não terminou continua na lista, avisando que já está na vez e o que a repetição deu.
    expect(await achar('apagamentos')).toMatchObject({ waiting: true, lastRetry: { outcome: 'requeued' } });
  });

  it('aviso da Stripe: repetições ao mesmo tempo concluem o mesmo aviso uma vez, e ele sai da lista', async () => {
    const id = ids.avisos_da_stripe!;
    const saidas = await Promise.allSettled([1, 2, 3].map(() => service.retry('master', 'avisos_da_stripe', id)));
    expect(saidas.some((one) => one.status === 'fulfilled' && one.value.ok)).toBe(true);
    for (const one of saidas) if (one.status === 'rejected') expect([404, 409]).toContain((one.reason as { statusCode: number }).statusCode);
    expect((await admin.query("SELECT status FROM public.webhook_events WHERE stripe_event_id = $1", [id])).rows).toEqual([{ status: 'processed' }]);
    expect(await achar('avisos_da_stripe')).toBeUndefined();
    const trilha = (await admin.query<{ outcome: string }>("SELECT outcome FROM public.platform_stopped_work_retries WHERE queue = 'avisos_da_stripe' AND item_id = $1", [id])).rows.map((linha) => linha.outcome);
    expect(trilha.filter((outcome) => outcome === 'requested').length).toBe(trilha.length / 2);
    await expect(service.retry('master', 'avisos_da_stripe', id)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('e-mail que pode ter saído não se repete, e a linha não muda', async () => {
    await expect(service.retry('master', 'emails', ids.emails!)).rejects.toMatchObject({ statusCode: 404 });
    const direto = await database.withPlatformScope('master', (tx) => tx.execute(`SELECT dz23_api.retry_platform_stopped_work('emails', '${ids.emails}'::uuid) AS r`));
    expect(direto.rows).toEqual([{ r: 'not_retryable' }]);
  });

  it('sem o ator da plataforma nada responde; o registro é só do próprio ator e não muda nem some', async () => {
    const empresa = { tenantId: tenant, companyId: company };
    await expect(database.withTenantScope(empresa, (tx) => tx.execute('SELECT * FROM dz23_api.list_platform_stopped_work(NULL, 1, 0)'))).rejects.toThrow();
    await expect(database.withTenantScope(empresa, (tx) => tx.execute(`SELECT dz23_api.retry_platform_stopped_work('relatorios', '${ids.relatorios}'::uuid)`))).rejects.toThrow();
    expect((await database.withTenantScope(empresa, (tx) => tx.execute('SELECT id FROM public.platform_stopped_work_retries'))).rows).toEqual([]);
    await expect(database.withPlatformScope('master', (tx) => tx.execute("INSERT INTO public.platform_stopped_work_retries (queue, item_id, actor_id, outcome) VALUES ('emails', 'x', 'outra', 'requeued')"))).rejects.toThrow();
    await expect(database.withPlatformScope('master', (tx) => tx.execute('DELETE FROM public.platform_stopped_work_retries'))).rejects.toThrow();
    for (const mudanca of ["UPDATE public.platform_stopped_work_retries SET outcome = 'x'", 'DELETE FROM public.platform_stopped_work_retries', 'TRUNCATE public.platform_stopped_work_retries']) {
      await expect(admin.query(mudanca)).rejects.toThrow(/APPEND_ONLY/u);
    }
  });

  it('a migração recusa descer com histórico, desce sem ele e sobe de novo', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT antes');
      await expect(admin.query(script('down/'))).rejects.toThrow(/DZ23_STOPPED_WORK_DOWN_DATA/u);
      await admin.query('ROLLBACK TO SAVEPOINT antes');
      await admin.query('ALTER TABLE public.platform_stopped_work_retries DISABLE TRIGGER USER');
      await admin.query('DELETE FROM public.platform_stopped_work_retries');
      await admin.query(script('down/'));
      const tem = async () => (await admin.query("SELECT to_regclass('public.platform_stopped_work_retries') IS NOT NULL AS tabela, EXISTS (SELECT 1 FROM pg_policy WHERE polname = 'email_delivery_operations_migrator') AS politica")).rows[0];
      expect(await tem()).toEqual({ tabela: false, politica: false });
      await admin.query(script(''));
      expect(await tem()).toEqual({ tabela: true, politica: true });
    } finally {
      await admin.query('ROLLBACK');
    }
  }, 60_000);
});
