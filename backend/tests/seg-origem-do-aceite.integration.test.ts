import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConsentOriginRecorder, DrizzleConsentOriginRepository } from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { RETENTION_POLICIES, retentionUntil } from '../api/src/privacy/retention/retention-policy.js';
import { ensureBillingPlansAsMigrator } from './helpers/billing-plans-migrator.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/** Origem do aceite dos termos no Postgres real: mínimo de dado, prova que não se altera e prazo de guarda cumprido. */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const run = `seg-aceite-${randomUUID().slice(0, 8)}`;
const IP = '203.0.113.77';
const AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

describeWithDatabase('origem do aceite dos termos', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let recorder: ConsentOriginRecorder;
  let planId = '';

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    recorder = new ConsentOriginRecorder(new DrizzleConsentOriginRepository(database), 'chave-de-teste-com-mais-de-32-caracteres');
    await ensureBillingPlansAsMigrator(migrationUrl!, ['starter']);
    planId = (await admin.query<{ id: string }>("SELECT id::text FROM public.plans WHERE code = 'starter' LIMIT 1")).rows[0]!.id;
  });

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    await admin.query('DELETE FROM public.billing_consent_origins WHERE checkout_session_id LIKE $1', [`${run}%`]);
    await database?.shutdown();
    await admin.end();
  });

  const record = (session: string, receivedAt = new Date()) => recorder.record({
    checkoutSessionId: `${run}-${session}`, termsVersion: '2026-07-28', privacyVersion: '2026-07-28',
    acceptedAt: receivedAt.toISOString(), receivedAt: receivedAt.toISOString(), ip: IP, userAgent: AGENT,
  });
  /** Aceite de outro dia, posto pela administração (o relógio da aplicação não anda para trás). */
  const old = async (session: string, receivedAt: Date) => admin.query(`INSERT INTO public.billing_consent_origins
    (checkout_session_id, terms_version, privacy_version, accepted_at, received_at, ip_hmac, browser) VALUES ($1, 'v', 'v', $2, $2, NULL, 'Firefox 130 no Linux')`, [`${run}-${session}`, receivedAt]);
  const kept = async () => (await admin.query<{ id: string }>('SELECT checkout_session_id AS id FROM public.billing_consent_origins WHERE checkout_session_id LIKE $1 ORDER BY 1', [`${run}%`]))
    .rows.map((row) => row.id.slice(run.length + 1));
  const yearsAgo = (years: number) => new Date(Date.now() - years * 366 * 86_400_000);

  it('guarda o endereço só em HMAC e o navegador resumido; o texto recebido não fica em coluna nenhuma', async () => {
    await record('novo');
    const row = (await admin.query('SELECT * FROM public.billing_consent_origins WHERE checkout_session_id = $1', [`${run}-novo`])).rows[0];
    expect(row).toMatchObject({ terms_version: '2026-07-28', privacy_version: '2026-07-28', browser: 'Chrome 131 no Windows', ip_hmac: recorder.hashAddress(IP) });
    expect(JSON.stringify(row)).not.toMatch(/203\.0\.113|Mozilla|AppleWebKit/u);
    expect(Object.keys(row).sort()).toEqual(['accepted_at', 'browser', 'checkout_session_id', 'ip_hmac', 'privacy_version', 'received_at', 'terms_version']);
  });

  it('a aplicação só insere: não lê, não muda, não apaga, e não troca a origem de uma sessão já gravada', async () => {
    for (const text of ['SELECT 1 FROM public.billing_consent_origins', "UPDATE public.billing_consent_origins SET browser = 'x'", 'DELETE FROM public.billing_consent_origins']) {
      await expect(database.withRlsContext({ keys: { 'dz23.checkout_session_id': `${run}-novo` } }, async (tx) => tx.execute(text))).rejects.toThrow();
    }
    await expect(record('novo')).rejects.toThrow();
  });

  it('a classe da matriz é a do catálogo, e o prazo do banco é o da conta do TypeScript', async () => {
    const policy = RETENTION_POLICIES.find((entry) => entry.policyClass === 'aceite_termos')!;
    const row = (await admin.query("SELECT class_number, version, title, reference_fact, rule, amount, legal_basis, after_period FROM public.privacy_retention_policies WHERE policy_class = 'aceite_termos'")).rows;
    expect(row).toEqual([{ class_number: policy.classNumber, version: policy.version, title: policy.title, reference_fact: policy.referenceFact, rule: policy.rule, amount: policy.amount, legal_basis: policy.legalBasis, after_period: policy.afterPeriod }]);
    const until = (await admin.query<{ d: string }>("SELECT dz23_private.privacy_retention_until('aceite_termos', DATE '2026-05-10')::text AS d")).rows[0]!.d;
    expect(until).toBe(retentionUntil('aceite_termos', { factDate: '2026-05-10' }).until);
  });

  it('contratação não concluída sai em 90 dias; a do cliente fica enquanto houver assinatura e até o fim da guarda', async () => {
    const day = 86_400_000;
    const client = async (session: string, ends: ReadonlyArray<Date | null>) => {
      const tenant = `${run}-t-${session}`;
      await old(session, yearsAgo(9));
      await admin.query(`INSERT INTO public.billing_onboarding_requests (id, checkout_session_id, owner_email, owner_name, company_name, tenant_slug, company_slug, plan_code, "interval", status, tenant_id, company_id)
        VALUES ($1, $2, $3, 'Pessoa', 'Empresa', $4, $4, 'starter', 'monthly', 'completed', $4, 'c1')`, [randomUUID(), `${run}-${session}`, `${session}@exemplo.test`, tenant]);
      for (const [index, end] of ends.entries()) {
        const company = `c${index + 1}`;
        await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [tenant, company]);
        const customer = randomUUID();
        await admin.query("INSERT INTO public.billing_customers (id, tenant_id, company_id, status) VALUES ($1, $2, $3, 'active')", [customer, tenant, company]);
        await admin.query(`INSERT INTO public.subscriptions (id, tenant_id, company_id, billing_customer_id, plan_id, status, "interval", canceled_at)
          VALUES ($1, $2, $3, $4, $5, $6, 'monthly', $7)`, [randomUUID(), tenant, company, customer, planId, end ? 'canceled' : 'active', end]);
      }
    };
    await admin.query('BEGIN');
    try {
      await client('ativo', [null]);
      await client('um-encerrado', [yearsAgo(8), null]);
      await client('recente', [yearsAgo(2)]);
      await client('antigo', [yearsAgo(8)]);
      await old('parado', new Date(Date.now() - 91 * day));
      await old('aberto', new Date(Date.now() - 89 * day));
      expect(await kept()).toHaveLength(7);
      await admin.query('SELECT public.billing_consent_origins_purge()');
      expect(await kept()).toEqual(['aberto', 'ativo', 'novo', 'recente', 'um-encerrado']);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('cada contratação nova tira o que já venceu', async () => {
    await old('vencido', new Date(Date.now() - 91 * 86_400_000));
    await record('outra');
    expect(await kept()).toEqual(['novo', 'outra']);
  });

  it('a volta da migração é recusada enquanto houver aceite gravado', async () => {
    const down = readFileSync(new URL('../api/src/database/migration/scripts/down/20261229000760_seg_origem_do_aceite.sql', import.meta.url), 'utf8');
    await admin.query('BEGIN');
    try {
      await expect(admin.query(down)).rejects.toThrow('DZ23_SEG_ACEITE_DOWN_DATA');
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await kept()).toContain('novo');
  });
});
