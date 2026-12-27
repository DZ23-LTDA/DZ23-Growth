import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  issuerKeyContext, issuerSlug, issuerVaultVersion, issuerWaitFiscalJob, postgresIssuerQueue, prepareIssuerFiscalJob, usePrepareIssuer, postgresIssuerAccountStore, postgresIssuerNoticeSecrets, postgresIssuerSetupReader, postgresPrepareIssuerDeps, prepareIssuerAccount, type IssuerQueue, type IssuerScope, type PrepareIssuerDeps,
} from '../api/src/fiscal/issuer-account/index.js';
import {
  DrizzleIntegrationAuditRecorder, DrizzleIntegrationConnectionRepository, IntegrationConnectionService, IntegrationCredentialCrypto, IntegrationProviderRegistry,
} from '../api/src/integration-connections/index.js';
import { FiscalWorkerRuntime } from '../api/src/scheduler/fiscal-worker.runtime.js';
import { PostgresSchedulerLeaseStore, SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { validEnv } from './helpers/env.js';
import { asPreCutLegacy } from './helpers/fiscal-legacy-rows.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F7-ON-AUTO (DEC-79) no Postgres real (papel dz23_app, RLS), contra o simulador HTTP do emissor: empresas que já existiam e novas, repetição, corrida,
 * isolamento entre organizações com o mesmo CNPJ, conexão feita à mão, chave perdida e o down. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const schedulerUrl = process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'RLS_SCHEDULER_DATABASE_INTEGRATION_URL']);
const down = readFileSync(new URL('../api/src/database/migration/scripts/down/20270101001860_f7_emissor_automatico.sql', import.meta.url), 'utf8');
const CNPJ = '12345678000195';
const CONSUMER_KEY = 'nbc_SINTETICO-credencial-do-servidor-0001';

describeWithDatabase('F7-ON-AUTO: conta do emissor no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const crypto = new IntegrationCredentialCrypto({ secret: 'k'.repeat(48), keyId: 'integration-v1' });
  const tenants: string[] = [];
  let database: DatabaseService;
  let simulator: OpenNotasSimulator;
  let connections: IntegrationConnectionService;
  let actorId: string;

  async function company(options: { tenantId?: string; cnpj?: string } = {}): Promise<IssuerScope> {
    const scope = { tenantId: options.tenantId ?? randomUUID(), companyId: randomUUID() };
    if (!tenants.includes(scope.tenantId)) {
      tenants.push(scope.tenantId);
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Organização SINTETICO', 'active')", [scope.tenantId, `tenant-onauto-${scope.tenantId}`]);
    }
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO', 'active')",
      [scope.companyId, scope.tenantId, `company-onauto-${scope.companyId}`]);
    if (options.cnpj) await establishment(scope, options.cnpj, true);
    return scope;
  }
  const establishment = (scope: IssuerScope, cnpj: string, headOffice: boolean) => admin.query(
    `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, uf, time_zone, created_by)
     VALUES ($1, $2, $3, 'Estabelecimento SINTETICO', $4, 'SP', 'America/Sao_Paulo', 'teste:on-auto')`, [scope.tenantId, scope.companyId, headOffice, cnpj]);

  const deps = (force = false, extra: { fetch?: typeof fetch; crypto?: IntegrationCredentialCrypto; previousCrypto?: IntegrationCredentialCrypto } = {}): PrepareIssuerDeps => postgresPrepareIssuerDeps({
    env: { NODE_ENV: 'test', OPEN_NOTAS_BR_MODE: 'simulador', OPEN_NOTAS_BR_BASE_URL: simulator.url, OPEN_NOTAS_BR_CONSUMER_KEY: CONSUMER_KEY, API_PUBLIC_URL: 'https://api.exemplo.com.br' },
    database, crypto, tokens: { pathFor: (_provider, _scope, id) => `/aviso/${id}` }, force, ...extra,
  })!;
  const prepare = (scope: IssuerScope, force = false) => prepareIssuerAccount(deps(force), scope, new Date());
  const conta = (scope: IssuerScope) => simulator.consumidor.contas.filter((item) => item.slug.startsWith(issuerSlug(scope)));
  /** A linha da conexão e o que ela abre, direto do banco. */
  const connectionRow = async (scope: IssuerScope) => (await admin.query<{ id: string; status: string; dump: string; managed: boolean }>(
    `SELECT id::text, status, row_to_json(c)::text AS dump, managed_account_id IS NOT NULL AS managed FROM integration_connections c
      WHERE company_id = $1 AND provider_id = 'open_notas_br'`, [scope.companyId])).rows[0];
  const trail = async (scope: IssuerScope) => (await admin.query(
    `SELECT operation, outcome, connection_id::text, error_code FROM integration_connection_audit_events WHERE company_id = $1 ORDER BY occurred_at, id`, [scope.companyId])).rows;
  const byHand = async (scope: IssuerScope, status: 'connected' | 'error', apiKey = 'nb_SINTETICO-chave-da-pessoa-01', providerId = 'open_notas_br') => {
    const id = randomUUID();
    const envelope = crypto.encrypt(apiKey, { ...scope, providerId, connectionId: id });
    await admin.query(`INSERT INTO integration_connections (id, tenant_id, company_id, provider_id, credential_envelope, status, last_tested_at)
      VALUES ($1, $2, $3, $4, $5, $6, now())`, [id, scope.tenantId, scope.companyId, providerId, JSON.stringify(envelope), status]);
    return id;
  };
  const setupOf = (scope: IssuerScope) => postgresIssuerSetupReader(database, { NODE_ENV: 'test', OPEN_NOTAS_BR_MODE: 'simulador' })(scope);
  const asApp = async <T>(scope: IssuerScope, work: () => Promise<T>): Promise<T> => {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  };

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    simulator = await startOpenNotasSimulator({ consumerKey: CONSUMER_KEY });
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_SCHEDULER_URL: schedulerUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    connections = new IntegrationConnectionService({
      repository: new DrizzleIntegrationConnectionRepository(database), audit: new DrizzleIntegrationAuditRecorder(database), crypto, providers: new IntegrationProviderRegistry(),
    });
    actorId = randomUUID();
  }, 60_000);

  afterAll(async () => {
    for (const table of ['fiscal_documents', 'fiscal_issuer_accounts', 'integration_connections', 'company_establishments', 'companies']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = ANY($1)`, [tenants]).catch(() => undefined);
    }
    await admin.query('DELETE FROM public.tenants WHERE id::text = ANY($1)', [tenants]).catch(() => undefined);
    await simulator?.close();
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  it('liga a empresa que já existia e a nova, com e sem CNPJ, matriz e filial numa conta só; repetir não muda nada', async () => {
    const tenantId = randomUUID();
    const withHeadOffice = await company({ tenantId, cnpj: CNPJ });
    await establishment(withHeadOffice, '12345678000276', false);
    const withoutCnpj = await company({ tenantId });
    for (const scope of [withHeadOffice, withoutCnpj]) {
      expect(await prepare(scope)).toEqual({ outcome: 'pronto' });
      const before = await connections.resolveRuntimeCredential(scope, 'open_notas_br');
      expect(before!.apiKey).toBe(conta(scope)[0]!.tenant.apiKey);
      expect(await prepare(scope, true)).toEqual({ outcome: 'ja_estava' });
      expect(await connections.resolveRuntimeCredential(scope, 'open_notas_br')).toEqual(before);
      expect(conta(scope)).toHaveLength(1);
    }
    expect((await setupOf(withHeadOffice)).status).toBe('pronto');
  });

  it('duas rodadas ao mesmo tempo: uma conta e uma conexão', async () => {
    const scope = await company();
    const results = await Promise.all([prepare(scope), prepare(scope)]);
    expect(results.filter((item) => item.outcome === 'pronto').length).toBeGreaterThanOrEqual(1);
    expect(conta(scope)).toHaveLength(1);
    const { rows } = await admin.query('SELECT count(*)::int AS n FROM integration_connections WHERE company_id = $1', [scope.companyId]);
    expect(rows[0].n).toBe(1);
    expect(await prepare(scope, true)).toEqual({ outcome: 'ja_estava' });
    expect((await connections.resolveRuntimeCredential(scope, 'open_notas_br'))!.apiKey).toBe(conta(scope)[0]!.tenant.apiKey);
  });

  it('mesmo CNPJ em duas organizações: contas, chaves e avisos separados, e uma não lê a linha da outra', async () => {
    const a = await company({ cnpj: CNPJ });
    const b = await company({ cnpj: CNPJ });
    await prepare(a);
    await prepare(b);
    const [keyA, keyB] = [await connections.resolveRuntimeCredential(a, 'open_notas_br'), await connections.resolveRuntimeCredential(b, 'open_notas_br')];
    expect(keyA!.apiKey).not.toBe(keyB!.apiKey);
    expect(conta(a)[0]!.tenant.id).not.toBe(conta(b)[0]!.tenant.id);
    const secrets = postgresIssuerNoticeSecrets(database, crypto);
    expect(await secrets(a)).toBe(conta(a)[0]!.webhookSegredo);
    expect(await secrets(b)).not.toBe(await secrets(a));
    await asApp(a, async () => {
      for (const table of ['fiscal_issuer_accounts', 'integration_connections']) {
        const { rows } = await app.query(`SELECT company_id::text AS id FROM ${table}`);
        expect(rows.map((row) => row.id)).toEqual([a.companyId]);
      }
      expect((await app.query('UPDATE fiscal_issuer_accounts SET attempts = 9 WHERE company_id = $1', [b.companyId])).rowCount).toBe(0);
    });
    await expect(asApp(a, () => app.query("UPDATE fiscal_issuer_accounts SET slug = slug || '-2'"))).rejects.toMatchObject({ code: '42501' });
    await expect(asApp(a, () => app.query('DELETE FROM fiscal_issuer_accounts'))).rejects.toMatchObject({ code: '42501' });
    // A conta de uma empresa não entra na conexão de outra.
    await expect(admin.query('UPDATE integration_connections SET managed_account_id = $1 WHERE company_id = $2', [conta(a)[0]!.tenant.id, b.companyId])).rejects.toMatchObject({ code: '23505' });
  });

  it('nenhuma chave nem segredo em claro no banco; a pessoa não troca, testa nem remove', async () => {
    const scope = await company({ cnpj: CNPJ });
    await prepare(scope);
    const { rows } = await admin.query<{ dump: string }>(`SELECT string_agg(t.dump, E'\\n') AS dump FROM (
      SELECT row_to_json(a)::text AS dump FROM fiscal_issuer_accounts a WHERE company_id = $1::uuid
      UNION ALL SELECT row_to_json(c)::text FROM integration_connections c WHERE company_id = $1::uuid
      UNION ALL SELECT row_to_json(e)::text FROM integration_connection_audit_events e WHERE company_id = $1::uuid) AS t`, [scope.companyId]);
    expect(rows[0]!.dump).toContain('sistema:preparar-emissor');
    expect(rows[0]!.dump).not.toMatch(/nbc?_SINTETICO|whsec_SINTETICO/u);
    const actor = { ...scope, actorId };
    const refused = { code: 'INTEGRATION_CONNECTION_MANAGED' };
    await expect(connections.save(actor, 'open_notas_br', { apiKey: 'nb_SINTETICO-outra-chave-000' })).rejects.toMatchObject(refused);
    await expect(connections.test(actor, 'open_notas_br')).rejects.toMatchObject(refused);
    await expect(connections.disconnect(actor, 'open_notas_br')).rejects.toMatchObject(refused);
    // Mesmo sem passar pelo serviço, o repositório não apaga nem grava por cima da conexão do DZ23.
    const before = await connectionRow(scope);
    const events = await trail(scope);
    const repository = new DrizzleIntegrationConnectionRepository(database);
    expect(await repository.delete(scope, 'open_notas_br')).toBe(false);
    expect(await repository.delete(scope, 'open_notas_br', { ...actor, providerId: 'open_notas_br', operation: 'disconnect', outcome: 'success', occurredAt: new Date() })).toBe(false);
    const id = randomUUID();
    await expect(repository.upsert({ ...scope, id, providerId: 'open_notas_br', status: 'connected', lastTestedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
      credential: crypto.encrypt('nb_SINTETICO-outra-chave-000', { ...scope, providerId: 'open_notas_br', connectionId: id }) }))
      .rejects.toMatchObject({ code: 'INTEGRATION_CONNECTION_WRITE_FAILED', statusCode: 409 });
    expect(before).toMatchObject({ managed: true, status: 'connected' });
    expect(await connectionRow(scope)).toEqual(before);
    expect(await trail(scope)).toEqual(events);
    expect((await connections.resolveRuntimeCredential(scope, 'open_notas_br'))?.apiKey).toBe(conta(scope)[0]!.tenant.apiKey);
  });

  it('conexão feita à mão fica como está, e a conta automática não é criada', async () => {
    const scope = await company({ cnpj: CNPJ });
    const id = await byHand(scope, 'connected');
    // A chave SINTETICA não existe no emissor: a tela e quem opera ficam sabendo, e nada é criado nem trocado.
    expect(await prepare(scope)).toEqual({ outcome: 'atencao', code: 'CHAVE_RECUSADA', managed: false });
    expect(conta(scope)).toHaveLength(0);
    expect((await connections.resolveRuntimeCredential(scope, 'open_notas_br'))!.apiKey).toBe('nb_SINTETICO-chave-da-pessoa-01');
    expect(await connections.list(scope)).toEqual([expect.objectContaining({ id, managed: false })]);
  });

  it('conexão feita à mão em erro: 10 rodadas, nenhuma conta, nenhuma troca, a linha igual e a tela pedindo para conferir', async () => {
    const scope = await company({ cnpj: CNPJ });
    await byHand(scope, 'error');
    const before = await connectionRow(scope);
    const seen = simulator.requests.length;
    for (let round = 0; round < 10; round += 1) expect(await prepare(scope, true)).toEqual({ outcome: 'ja_estava' });
    expect(simulator.requests.length).toBe(seen);
    expect(conta(scope)).toHaveLength(0);
    expect(await connectionRow(scope)).toEqual(before);
    expect(await setupOf(scope)).toMatchObject({ status: 'atencao', attention: 'propria' });
  });

  it('a pessoa conecta enquanto o DZ23 prepara: a conexão dela fica, e a conta automática não a substitui nem depois', async () => {
    const scope = await company();
    let id = '';
    const racing: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (String(input).endsWith('/v1/me/rotacionar-chave')) id = await byHand(scope, 'connected');
      return response;
    };
    expect(await prepareIssuerAccount(deps(false, { fetch: racing }), scope, new Date())).toEqual({ outcome: 'pronto' });
    expect(await connectionRow(scope)).toMatchObject({ id, managed: false });
    expect((await connections.resolveRuntimeCredential(scope, 'open_notas_br'))?.apiKey).toBe('nb_SINTETICO-chave-da-pessoa-01');
    await prepare(scope, true);
    expect(await connectionRow(scope)).toMatchObject({ id, managed: false });
    expect(conta(scope)).toHaveLength(1);
  });

  it('desligar uma conexão devolve sucesso, remove a linha e registra na trilha; sem conexão, registra a recusa', async () => {
    const scope = await company();
    const actor = { ...scope, actorId };
    const id = await byHand(scope, 'connected', 'chave-SINTETICA-focus-0001', 'focus_nfe');
    await connections.disconnect(actor, 'focus_nfe');
    expect((await admin.query('SELECT 1 FROM integration_connections WHERE company_id = $1', [scope.companyId])).rowCount).toBe(0);
    expect(await trail(scope)).toEqual([{ operation: 'disconnect', outcome: 'success', connection_id: id, error_code: null }]);
    await expect(connections.disconnect(actor, 'focus_nfe')).rejects.toMatchObject({ statusCode: 404 });
    expect((await trail(scope)).slice(1)).toEqual([{ operation: 'disconnect', outcome: 'failure', connection_id: null, error_code: 'INTEGRATION_CONNECTION_NOT_FOUND' }]);
  });

  it('desligar é tudo ou nada: sem conseguir registrar na trilha, a conexão continua', async () => {
    const scope = await company();
    await byHand(scope, 'connected');
    const before = await connectionRow(scope);
    await expect(new DrizzleIntegrationConnectionRepository(database).delete(scope, 'open_notas_br', {
      ...scope, actorId, providerId: 'open_notas_br', operation: 'operacao-invalida' as never, outcome: 'success', occurredAt: new Date(),
    })).rejects.toThrow();
    expect(await connectionRow(scope)).toEqual(before);
  });

  it('segredo do servidor trocado: com o anterior informado, a mesma chave volta a abrir e fica na trilha', async () => {
    const scope = await company();
    await prepare(scope);
    const next = new IntegrationCredentialCrypto({ secret: 'n'.repeat(48), keyId: 'integration-v1' });
    expect(await prepareIssuerAccount(deps(true, { crypto: next }), scope, new Date())).toEqual({ outcome: 'atencao', code: 'CHAVE_ILEGIVEL', managed: true });
    expect(await setupOf(scope)).toMatchObject({ status: 'atencao', attention: 'dz23' });
    expect(await prepareIssuerAccount(deps(true, { crypto: next, previousCrypto: crypto }), scope, new Date())).toEqual({ outcome: 'ja_estava' });
    const state = await postgresIssuerAccountStore(database).load(scope);
    expect(next.decrypt(state.connection!.envelope, issuerKeyContext(scope, state.connection!.id))).toBe(conta(scope)[0]!.tenant.apiKey);
    expect(await postgresIssuerNoticeSecrets(database, next)(scope)).toBe(conta(scope)[0]!.webhookSegredo);
    expect((await setupOf(scope)).status).toBe('pronto');
    expect(conta(scope)).toHaveLength(1);
    expect((await trail(scope)).filter((event) => event.operation === 'save')).toHaveLength(2);
  });

  it('chave recusada: o procedimento de quem opera só abre outra conta em empresa sem nota nenhuma', async () => {
    const repair = async (scope: IssuerScope) => {
      await admin.query('BEGIN');
      await admin.query(`DELETE FROM public.integration_connections AS c
        USING public.fiscal_issuer_accounts AS a
        WHERE c.company_id = $1 AND c.provider_id = 'open_notas_br' AND c.managed_account_id IS NOT NULL
          AND a.company_id = c.company_id AND a.last_error_code IN ('CHAVE_RECUSADA', 'CHAVE_ILEGIVEL')
          AND NOT EXISTS (SELECT 1 FROM public.fiscal_documents AS d WHERE d.company_id = c.company_id)`, [scope.companyId]);
      const { rowCount } = await admin.query(`UPDATE public.fiscal_issuer_accounts AS a
        SET slug = a.slug || '-2', account_id = NULL, first_key_envelope = NULL, status = 'preparando', attempts = 0, last_error_code = NULL, next_attempt_at = now(),
            notice_base_url = NULL, notice_secret_envelope = NULL, notice_attempted_at = NULL, production = NULL, production_checked_at = NULL, key_checked_at = NULL, next_check_at = NULL, production_tried_at = NULL, vault_version = NULL, updated_at = now()
        WHERE a.company_id = $1 AND a.last_error_code IN ('CHAVE_RECUSADA', 'CHAVE_ILEGIVEL')
          AND NOT EXISTS (SELECT 1 FROM public.integration_connections AS c WHERE c.company_id = a.company_id AND c.provider_id = 'open_notas_br')`, [scope.companyId]);
      await admin.query('COMMIT');
      return rowCount;
    };
    const [clean, issued] = [await company(), await company()];
    for (const scope of [clean, issued]) {
      await prepare(scope);
      expect(await repair(scope)).toBe(0);
      simulator.consumidor.revogarChave(issuerSlug(scope));
      expect(await prepare(scope, true)).toEqual({ outcome: 'atencao', code: 'CHAVE_RECUSADA', managed: true });
    }
    await asPreCutLegacy(admin, () => admin.query(`INSERT INTO fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash, issue_request_hash, provider_status, provider_http_status, created_by, created_at, updated_at)
      VALUES ($1, $2, $3, 'nfe', $4, $5, $5, 'autorizado', 200, 'teste:on-auto', now(), now())`, [randomUUID(), issued.tenantId, issued.companyId, randomUUID().replaceAll('-', ''), 'a'.repeat(64)]));
    const before = await connectionRow(issued);
    expect(await repair(issued)).toBe(0);
    expect(await connectionRow(issued)).toEqual(before);
    expect(await repair(clean)).toBe(1);
    expect(await prepare(clean, true)).toEqual({ outcome: 'pronto' });
    expect(conta(clean)).toHaveLength(2);
    expect((await setupOf(clean)).status).toBe('pronto');
  });

  it('chave perdida: fica visível, e o procedimento de quem opera cria a segunda conta sem tocar na primeira', async () => {
    const scope = await company();
    simulator.consumidor.perderResposta('/v1/consumidor/tenants');
    await prepare(scope);
    expect(await prepare(scope, true)).toMatchObject({ outcome: 'falhou', code: 'CHAVE_PERDIDA', needsOperator: true });
    expect((await setupOf(scope)).status).toBe('falhou');
    const { rowCount } = await admin.query(`UPDATE public.fiscal_issuer_accounts AS a
        SET slug = a.slug || '-2', account_id = NULL, first_key_envelope = NULL, status = 'preparando', attempts = 0, last_error_code = NULL, next_attempt_at = now(), updated_at = now()
      WHERE a.company_id = $1 AND a.last_error_code = 'CHAVE_PERDIDA'
        AND NOT EXISTS (SELECT 1 FROM public.integration_connections AS c WHERE c.company_id = a.company_id AND c.provider_id = 'open_notas_br')`, [scope.companyId]);
    expect(rowCount).toBe(1);
    expect(await prepare(scope, true)).toEqual({ outcome: 'pronto' });
    expect(conta(scope).map((item) => item.slug)).toEqual([issuerSlug(scope), `${issuerSlug(scope)}-2`]);
  });

  it('empresa suspensa sai da rotina e nada é apagado', async () => {
    const scope = await company();
    await prepare(scope);
    // A lista de empresas do worker fiscal vem desta função do banco.
    const listed = async () => (await admin.query('SELECT 1 FROM dz23_private.finance_worker_company_zones() WHERE company_id::text = $1', [scope.companyId])).rowCount;
    expect(await listed()).toBe(1);
    await admin.query("UPDATE companies SET status = 'suspended' WHERE id = $1", [scope.companyId]);
    expect(await listed()).toBe(0);
    expect((await connections.resolveRuntimeCredential(scope, 'open_notas_br'))?.apiKey).toBe(conta(scope)[0]!.tenant.apiKey);
    expect((await postgresIssuerAccountStore(database).load(scope)).account?.status).toBe('pronto');
  });

  /* ------------------------------------------------------------------------------------------------ a fila */

  const queueOf = () => postgresIssuerQueue(() => database.getSchedulerClient());
  /**
   * A fila é uma só para o banco inteiro, e outros arquivos de teste usam o mesmo banco. Aqui ela roda numa transação desfeita no fim, em que só as
   * empresas de `mine` estão ativas: o que os outros deixaram não conta, e nada deles muda. Se outro arquivo mexe na mesma empresa ao mesmo tempo,
   * a transação recomeça antes de chamar `work`.
   */
  const alone = async <T>(mine: IssuerScope[], work: (queue: IssuerQueue) => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt += 1) {
      await admin.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      try {
        await admin.query("UPDATE companies SET status = 'suspended' WHERE status = 'active' AND id <> ALL($1::uuid[])", [mine.map((scope) => scope.companyId)]);
        break;
      } catch (error) {
        await admin.query('ROLLBACK');
        if (attempt === 10 || !['40001', '40P01'].includes((error as { code?: string }).code ?? '')) throw error;
      }
    }
    try {
      return await work(postgresIssuerQueue(() => drizzle(admin)));
    } finally {
      await admin.query('ROLLBACK');
    }
  };
  const mineIn = (scopes: Array<{ companyId: string }>, mine: IssuerScope[]) => scopes.map((scope) => scope.companyId).filter((id) => mine.some((scope) => scope.companyId === id));
  const setAccount = (scope: IssuerScope, sets: string, values: unknown[] = []) => admin.query(`UPDATE fiscal_issuer_accounts SET ${sets} WHERE company_id = $1`, [scope.companyId, ...values]);

  it('a fila entra pelo agendador: quem não tem emissor primeiro, da espera mais antiga para a mais nova; quem falhou depois; prontas da mais atrasada para a mais recente', async () => {
    const now = new Date();
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
    const [old, recent, failed, notYet, suspended] = [await company(), await company(), await company(), await company(), await company()];
    const [late, later, released, fresh, office, touched, broken] = [await company(), await company(), await company(), await company(), await company({ cnpj: CNPJ }), await company(), await company()];
    const ready = [late, later, released, fresh, office, touched];
    for (const scope of ready) await prepare(scope);
    await byHand(broken, 'error');
    const all = [old, recent, failed, notYet, suspended, ...ready, broken];
    await alone(all, async (queue) => {
      const next = async (input: Partial<Parameters<IssuerQueue['next']>[0]> = {}) => {
        const turns = await queue.next({ now, vault: null, checks: 1_000, force: false, ...input });
        return [mineIn(turns.waiting, all), mineIn(turns.ready, all)];
      };
      await next();
      const ids = (...scopes: IssuerScope[]) => scopes.map((scope) => scope.companyId);
      for (const [scope, minutes, attempts] of [[old, -30, 0], [recent, -10, 0], [failed, -40, 2], [notYet, 5, 1], [suspended, -50, 0]] as const) {
        await setAccount(scope, 'created_at = $2, next_attempt_at = $2, attempts = $3', [at(minutes), attempts]);
      }
      await admin.query("UPDATE companies SET status = 'suspended' WHERE id = $1", [suspended.companyId]);
      await setAccount(broken, "status = 'pronto'");
      for (const [scope, minutes] of [[late, -90], [later, -20], [released, 120], [fresh, 30], [office, 60], [touched, 60]] as const) await setAccount(scope, 'next_check_at = $2', [at(minutes)]);
      await setAccount(office, 'production_tried_at = NULL');
      await admin.query('UPDATE integration_connections SET updated_at = $2 WHERE company_id = $1', [touched.companyId, at(1)]);
      const [waiting, checks] = await next();
      expect(waiting).toEqual(ids(old, recent, failed));
      expect(new Set(checks!.slice(0, 2))).toEqual(new Set(ids(office, touched)));
      expect(checks!.slice(2)).toEqual(ids(late, later));

      // Conferida, a empresa sai da frente: quem reinicia continua dali.
      await setAccount(late, 'next_check_at = $2', [at(60)]);
      expect((await next())[1]!.slice(2)).toEqual(ids(later));
      // Cofre novo: todas as prontas voltam, antes das conferências, uma vez só.
      const vault = issuerVaultVersion('n'.repeat(48));
      expect(new Set((await next({ vault }))[1])).toEqual(new Set(ids(...ready)));
      for (const scope of ready) await setAccount(scope, 'vault_version = $2, next_check_at = $3, production_tried_at = now(), key_checked_at = $4', [vault, at(60), at(2)]);
      expect((await next({ vault }))[1]).toEqual([]);
      const forced = await next({ vault, force: true });
      expect([new Set(forced[0]), new Set(forced[1])]).toEqual([new Set(ids(old, recent, failed, notYet)), new Set(ids(...ready))]);
    });
  });

  it('espera de mais de 1 hora: só quem não tem emissor, uma vez por hora', async () => {
    const now = new Date();
    const [waiting, recent, ready] = [await company(), await company(), await company()];
    const all = [waiting, recent, ready];
    await prepare(ready);
    // As linhas que a fila cria para estas empresas, e só elas, ficam gravadas.
    const { rows: [queued] } = await alone(all, async (queue) => {
      await queue.next({ now, vault: null, checks: 1, force: false });
      return admin.query('SELECT jsonb_agg(to_jsonb(a)) AS accounts FROM fiscal_issuer_accounts a WHERE company_id = ANY($1::uuid[])', [[waiting.companyId, recent.companyId]]);
    });
    expect(queued.accounts).toHaveLength(2);
    await admin.query('INSERT INTO fiscal_issuer_accounts SELECT * FROM jsonb_populate_recordset(NULL::fiscal_issuer_accounts, $1::jsonb)', [JSON.stringify(queued.accounts)]);
    for (const scope of [waiting, ready]) await setAccount(scope, "created_at = now() - interval '61 minutes'");
    const late = (input: Partial<Parameters<IssuerQueue['late']>[0]> = {}) => alone(all, async (queue) => (await queue.late({ now, force: false, ...input })).map((scope) => scope.companyId));
    expect(await late()).toEqual([waiting.companyId]);
    expect(await setupOf(waiting)).toMatchObject({ status: 'demorando' });
    usePrepareIssuer(() => ({ ...deps(), queue: queueOf() }));
    try {
      await expect(issuerWaitFiscalJob.run({ now, scope: waiting, database })).rejects.toMatchObject({ code: 'EMISSOR_EM_ESPERA' });
      expect(await issuerWaitFiscalJob.run({ now, scope: ready, database })).toEqual({ processed: 0, failed: 0 });
    } finally {
      usePrepareIssuer(null);
    }
    expect(await late()).toEqual([]);
    expect(await late({ now: new Date(now.getTime() + 3_600_000) })).toContain(waiting.companyId);
  });

  it('a rotina de verdade, com a fila do banco: a empresa nova sai na primeira rodada, com 40 prontas na frente, e outro programa continua a volta', async () => {
    const tenantId = randomUUID();
    const ready: IssuerScope[] = [];
    for (let index = 0; index < 40; index += 1) ready.push(await company({ tenantId }));
    for (const scope of ready) await prepare(scope);
    await admin.query(`UPDATE fiscal_issuer_accounts SET next_check_at = now() - interval '1 hour', production_tried_at = now(), key_checked_at = now() + interval '1 day'
      WHERE tenant_id = $1`, [tenantId]);
    const last = await company();
    const round = async () => {
      const lease = new PostgresSchedulerLeaseStore(database);
      usePrepareIssuer(() => program);
      const program = { ...deps(), queue: { ...queueOf(), next: (input: Parameters<IssuerQueue['next']>[0]) => alone([...ready, last], (queue) => queue.next(input)) } };
      const report = await new FiscalWorkerRuntime({ jobs: [prepareIssuerFiscalJob], lease: new SchedulerLeaseCoordinator(lease, 60_000), slots: lease, database,
        listCompanies: async () => { throw new Error('a rotina usa a fila'); }, logger: { info: () => undefined, warn: () => undefined, error: () => undefined } }).tick();
      return report.ran.map((item) => item.companyId);
    };
    const pending = async () => (await admin.query("SELECT 1 FROM fiscal_issuer_accounts WHERE tenant_id = $1 AND next_check_at < now()", [tenantId])).rowCount;
    try {
      const first = await round();
      expect(first[0]).toBe(last.companyId);
      expect((await setupOf(last)).status).toBe('pronto');
      expect(await pending()).toBe(32);
      const second = await round();
      expect(second.filter((id) => first.includes(id))).toEqual([]);
      expect(await pending()).toBe(24);
    } finally {
      usePrepareIssuer(null);
    }
  }, 60_000);

  it('mais de 10 esperando: uma linha só, com o motivo mais comum, e todas ficam avisadas; até 10, nenhuma linha', async () => {
    const now = new Date(Date.now() + 40 * 24 * 60 * 60_000);
    const tenantId = randomUUID();
    const scopes: IssuerScope[] = [];
    for (let index = 0; index < 12; index += 1) scopes.push(await company({ tenantId }));
    const ids = scopes.map((scope) => scope.companyId).sort();
    await alone(scopes, async (queue) => {
      await queue.next({ now: new Date(now.getTime() - 2 * 60 * 60_000), vault: null, checks: 0, force: false });
      const reasonFor = (companies: string[], code: string | null) => admin.query('UPDATE fiscal_issuer_accounts SET last_error_code = $2 WHERE company_id = ANY($1::uuid[])', [companies, code]);
      await reasonFor(ids.slice(0, 7), 'MOTOR_FORA_DO_AR');
      expect(await queue.lateSummary({ now, force: false, above: 12 })).toBeNull();
      expect(await queue.lateSummary({ now, force: false, above: 10 })).toEqual({ total: 12, due: true, reason: 'MOTOR_FORA_DO_AR', reasonTotal: 7, companyIds: ids.slice(0, 10) });
      const marked = await admin.query('SELECT DISTINCT waiting_alert_at FROM fiscal_issuer_accounts WHERE company_id = ANY($1::uuid[])', [ids]);
      expect(marked.rows).toEqual([{ waiting_alert_at: now }]);
      const later = (minutes: number) => queue.lateSummary({ now: new Date(now.getTime() + minutes * 60_000), force: false, above: 10 });
      // A maioria nunca foi tentada: o motivo mais comum é vazio.
      await reasonFor(ids.slice(0, 3), null);
      expect(await later(59)).toMatchObject({ due: false, reason: null, reasonTotal: 8 });
      expect((await later(60))!.due).toBe(true);
    });
  });

  it('programa morto à força no meio de uma empresa: enquanto a reserva vale ninguém a pega; vencida, ela termina sozinha, com uma conta só', async () => {
    const worker = (scope: IssuerScope, call: typeof fetch) => {
      const leases = new PostgresSchedulerLeaseStore(database);
      usePrepareIssuer(() => deps(false, { fetch: call }));
      return new FiscalWorkerRuntime({ jobs: [prepareIssuerFiscalJob], lease: new SchedulerLeaseCoordinator(leases, 10 * 60_000), slots: leases, database,
        filter: scope, listCompanies: async () => [scope], logger: { info: () => undefined, warn: () => undefined, error: () => undefined } });
    };
    // O programa para no instante em que ia fazer a chamada: antes de criar, antes dos escopos e depois de pronta.
    for (const step of ['/v1/consumidor/tenants', '/v1/me/rotacionar-chave', '/v1/me']) {
      const scope = await company();
      let dead: () => void = () => undefined;
      const died = new Promise<void>((resolve) => { dead = resolve; });
      const silent: typeof fetch = (input, init) => (new URL(String(input)).pathname === step ? (dead(), new Promise<Response>(() => undefined)) : fetch(input, init));
      void worker(scope, silent).tick().catch(() => undefined);
      await died;
      expect((await worker(scope, fetch).tick()).skipped, step).toEqual([{ job: 'preparar-emissor', companyId: scope.companyId, reason: 'leased' }]);
      await admin.query("UPDATE scheduler_leases SET expires_at = clock_timestamp() - interval '1 second' WHERE lease_key LIKE '%' || $1", [scope.companyId]);
      const report = await worker(scope, fetch).tick();
      expect(report.ran, step).toMatchObject([{ companyId: scope.companyId, failed: 0 }]);
      expect(report.ran[0]!.error, step).toBeUndefined();
      expect(conta(scope), step).toHaveLength(1);
      expect((await setupOf(scope)).status, step).toBe('pronto');
      expect((await connections.resolveRuntimeCredential(scope, 'open_notas_br'))!.apiKey, step).toBe(conta(scope)[0]!.tenant.apiKey);
    }
    usePrepareIssuer(null);
  });

  it('a fila é só do agendador, só com ids e fuso; a aplicação não a executa', async () => {
    for (const call of ['fiscal_issuer_enqueue(now())', "fiscal_issuer_queue(now(), NULL, true, NULL, NULL, NULL)", 'fiscal_issuer_late(now(), true, 10)', 'fiscal_issuer_late_summary(now(), true, 10)']) {
      await expect(app.query(`SELECT * FROM dz23_private.${call}`)).rejects.toMatchObject({ code: '42501' });
    }
    await expect(database.getSchedulerClient().execute('SELECT 1 FROM public.fiscal_issuer_accounts')).rejects.toThrow();
    // Pelo papel do agendador, numa transação desfeita: a empresa nova entra na fila e nada fica gravado.
    const scope = await company();
    const undo = new Error('desfazer');
    await expect(database.getSchedulerClient().transaction(async (tx) => {
      await tx.execute(sql`SELECT dz23_private.fiscal_issuer_enqueue(now())`);
      const { rows } = await tx.execute(sql`SELECT * FROM dz23_private.fiscal_issuer_queue(now(), NULL, true, NULL, NULL, NULL)`);
      expect(Object.keys(rows[0] as object).sort()).toEqual(['company_id', 'tenant_id', 'timezone', 'waiting']);
      expect(rows.find((row) => (row as { company_id: string }).company_id === scope.companyId)).toMatchObject({ tenant_id: scope.tenantId, waiting: true });
      expect((await tx.execute(sql`SELECT * FROM dz23_private.fiscal_issuer_late_summary(now(), false, 2147483647)`)).rows).toEqual([]);
      throw undo;
    })).rejects.toBe(undo);
    expect((await admin.query('SELECT 1 FROM fiscal_issuer_accounts WHERE company_id = $1', [scope.companyId])).rowCount).toBe(0);
  });

  it('cifrar de novo: só se a chave ainda é a que foi lida, e o aviso antigo sai junto', async () => {
    const scope = await company();
    await prepare(scope);
    const store = postgresIssuerAccountStore(database);
    const read = await store.load(scope);
    expect(read.account).toMatchObject({ noticeBaseUrl: 'https://api.exemplo.com.br', noticeSecretEnvelope: expect.anything() });
    const again = (key: string) => crypto.encrypt(key, issuerKeyContext(scope, read.connection!.id));
    // Outro processo já cifrou de novo: o que leu antes não grava por cima.
    await store.reseal(scope, { connection: read.connection!, envelope: again('nb_SINTETICO-primeira-000000'), now: new Date() });
    const after = await store.load(scope);
    expect(after.account).toMatchObject({ noticeBaseUrl: null, noticeSecretEnvelope: null, noticeAttemptedAt: null });
    const events = (await trail(scope)).length;
    await store.reseal(scope, { connection: read.connection!, envelope: again('nb_SINTETICO-segunda-0000000'), now: new Date() });
    const kept = await store.load(scope);
    expect(crypto.decrypt(kept.connection!.envelope, issuerKeyContext(scope, kept.connection!.id))).toBe('nb_SINTETICO-primeira-000000');
    expect((await trail(scope)).length).toBe(events);
  });

  it('o down recusa enquanto houver conta de empresa', async () => {
    await admin.query('BEGIN');
    try {
      await expect(admin.query(down)).rejects.toThrow(/DZ23_F7_EMISSOR_AUTOMATICO_DOWN_COM_DADOS:contas=[1-9]/u);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
