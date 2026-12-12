import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalCertificateService, postgresCertificateStore, scanCertificateExpiry, withCertificateRemovalGuard } from '../api/src/fiscal/certificates/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { IntegrationCredentialCrypto } from '../api/src/integration-connections/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { gerarA1Sintetico } from './fixtures/certificados/a1-autoassinado-SINTETICO.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { CertificateActorContext, CertificateProviderGateway } from '../api/src/fiscal/certificates/index.js';
import type { FiscalProviderResolver } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-D6 no Postgres real (banco descartável dz23_f4_d6, migrações até a 20261210000560):
 *   - o serviço com o armazenamento Postgres guarda SÓ metadados: varredura de todas as colunas das três tabelas
 *     (e de fiscal_audit_events) sem a senha, o arquivo (base64/hex) nem o CSC;
 *   - RLS: a empresa B não lê metadados, alertas nem o CSC da A como dz23_app (e o serviço da B não acha);
 *   - só inserção: certificado e alerta não mudam nem saem; alerta único por limiar; DELETE recusado no segredo;
 *   - CSC cifrado (envelope AES-256-GCM) que só a chave do cofre abre;
 *   - down/ recusa com dado.
 * Dados SINTETICOS (empresas A e B sintéticas; A1 autoassinado gerado no teste).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const MIGRATION = '20261210000560';
const down = readFileSync(new URL(`../api/src/database/migration/scripts/down/${MIGRATION}_f4_certificados_e_segredos.sql`, import.meta.url), 'utf8');
const NOW = new Date('2026-12-10T15:00:00.000Z');
const DAY = 86_400_000;
const CSC = 'CSCSINTETICOd6INTEGRACAO012345';

describeWithDatabase('F4-D6: certificados e segredos fiscais no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  const crypto = new IntegrationCredentialCrypto({ secret: 'k'.repeat(48), keyId: 'integration-v1' });
  let uploads = 0;
  const gateway: CertificateProviderGateway = {
    providerId: 'open_notas_br',
    async uploadCertificate(input) { uploads += 1; return { providerCertificateRef: `onb-${uploads}`, sha256Fingerprint: input.sha256Fingerprint }; },
    async setNfceCsc() { /* só escrita */ },
  };

  type Scope = { tenantId: string; companyId: string };
  let a: Scope;
  let b: Scope;
  let matrizA: string;
  let matrizB: string;

  async function company(cnpj: string): Promise<{ scope: Scope; establishmentId: string }> {
    const scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-D6', 'active')",
      [scope.companyId, scope.tenantId, `company-f4d6-${scope.companyId}`]);
    const { rows } = await admin.query(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, uf, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'SP', 'America/Sao_Paulo', 'teste:f4-d6') RETURNING id::text AS id`,
      [scope.tenantId, scope.companyId, cnpj],
    );
    return { scope, establishmentId: rows[0].id as string };
  }

  function service(now = () => NOW) {
    return new FiscalCertificateService({ store: postgresCertificateStore(database), providers: async () => gateway, crypto, now, allowSelfSigned: true });
  }

  const events: AuditEvent[] = [];
  const ctx = (scope: Scope): CertificateActorContext => ({ scope, actorId: 'contador-sintetico', requestId: 'req-d6-int', audit: async (event) => { events.push(event); } });

  async function asApp<T>(scope: Scope, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null, (failure: { code?: string; constraint?: string }) => ({ code: failure.code, constraint: failure.constraint }));

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-D6', 'active')", [tenantId, `tenant-f4d6-${tenantId}`]);
    ({ scope: a, establishmentId: matrizA } = await company('12345678000195'));
    ({ scope: b, establishmentId: matrizB } = await company('98765432000198'));
  }, 60_000);

  afterAll(async () => {
    await admin.query('BEGIN');
    try {
      const { rows } = await admin.query<{ target: string; trigger: string }>(`
        SELECT format('%I.%I', n.nspname, c.relname) AS target, quote_ident(t.tgname) AS trigger
          FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_proc p ON p.oid = t.tgfoid
         WHERE p.proname IN ('reject_audit_mutation', 'f4_certificates_reject_mutation') AND NOT t.tgisinternal
           AND c.relname IN ('fiscal_audit_events', 'fiscal_certificates', 'fiscal_certificate_expiry_alerts')`);
      for (const row of rows) await admin.query(`ALTER TABLE ${row.target} DISABLE TRIGGER ${row.trigger}`);
      // F4-FIX-O8 (item 7): intenção e conclusão da remoção (só-inserção) saem antes do certificado (FK).
      for (const table of ['fiscal_certificate_removal_intents', 'fiscal_certificate_removals']) {
        await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
        await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      }
      await admin.query('DELETE FROM fiscal_certificate_expiry_alerts WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_establishment_secrets WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_certificates WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_audit_events WHERE tenant_id = $1::uuid', [tenantId]);
      for (const row of rows) await admin.query(`ALTER TABLE ${row.target} ENABLE TRIGGER ${row.trigger}`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  it('guarda só metadados e nunca a senha nem o PFX (varredura das tabelas)', async () => {
    const a1 = gerarA1Sintetico({ cnpj: '12345678000195', notBefore: new Date(NOW.getTime() - DAY), notAfter: new Date(NOW.getTime() + 25 * DAY) });
    const result = await service().upload(ctx(a), { establishmentId: matrizA, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-int-d6-00000001' });
    expect(result.certificate).toMatchObject({ establishmentId: matrizA, cnpj: '12345678000195', sha256Fingerprint: a1.sha256Fingerprint, providerId: 'open_notas_br' });
    await service().setNfceCsc(ctx(a), { establishmentId: matrizA, cscId: '1', csc: CSC });
    expect((await scanCertificateExpiry(postgresCertificateStore(database), a, NOW)).created).toBe(1);

    const scan = await admin.query<{ dump: string }>(`
      SELECT string_agg(t.dump, E'\\n') AS dump FROM (
        SELECT row_to_json(c)::text AS dump FROM fiscal_certificates c WHERE tenant_id = $1
        UNION ALL SELECT row_to_json(x)::text FROM fiscal_certificate_expiry_alerts x WHERE tenant_id = $1
        UNION ALL SELECT row_to_json(s)::text FROM fiscal_establishment_secrets s WHERE tenant_id = $1
        UNION ALL SELECT row_to_json(f)::text FROM fiscal_audit_events f WHERE tenant_id = $1::uuid
        UNION ALL SELECT row_to_json(t2)::text FROM audit_trail t2 WHERE tenant_id = $1) AS t`, [tenantId]);
    const dump = scan.rows[0]!.dump;
    expect(dump.includes(result.certificate.id)).toBe(true);
    for (const secret of [a1.password, a1.pfx.toString('base64'), a1.pfx.toString('base64').slice(100, 180), a1.pfx.toString('hex').slice(0, 120), CSC]) {
      expect(dump.includes(secret)).toBe(false);
    }
    const calls = await admin.query("SELECT operation, outcome, provider_id FROM fiscal_audit_events WHERE tenant_id = $1::uuid", [tenantId]);
    expect(calls.rows).toEqual([{ operation: 'certificate_upload', outcome: 'success', provider_id: 'open_notas_br' }]);
  });

  it('FIX-DS-B (B-05): corrida de dois processos com a mesma chave → o perdedor bate no 23505, relê e devolve replayed: true', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow: CertificateProviderGateway = {
      providerId: 'open_notas_br',
      async uploadCertificate(input) { await gate; return { providerCertificateRef: 'onb-corrida', sha256Fingerprint: input.sha256Fingerprint }; },
      async setNfceCsc() { /* só escrita */ },
    };
    const instance = () => new FiscalCertificateService({ store: postgresCertificateStore(database), providers: async () => slow, crypto, now: () => NOW, allowSelfSigned: true });
    const a1 = gerarA1Sintetico({ cnpj: '98765432000198', notBefore: new Date(NOW.getTime() - DAY), notAfter: new Date(NOW.getTime() + 200 * DAY) });
    const input = { establishmentId: matrizB, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-int-d6-corrida-01' };
    const pending = [instance().upload(ctx(b), input), instance().upload(ctx(b), input)];
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const results = await Promise.all(pending);
    expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
    expect(results[0]!.certificate.id).toBe(results[1]!.certificate.id);
    const rows = await asApp(b, () => app.query('SELECT count(*)::int AS n FROM public.fiscal_certificates WHERE id = $1', [results[0]!.certificate.id]));
    expect(rows.rows[0].n).toBe(1);
  });

  it('CSC cifrado: só a chave do cofre abre; o banco guarda o envelope', async () => {
    const { rows } = await admin.query('SELECT id::text AS id, public_ref, credential_envelope, key_id FROM fiscal_establishment_secrets WHERE tenant_id = $1 AND company_id = $2', [a.tenantId, a.companyId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ public_ref: '000001', key_id: 'integration-v1', credential_envelope: { version: 1, algorithm: 'AES-256-GCM' } });
    expect(crypto.decryptCredentialSet(rows[0].credential_envelope, { ...a, providerId: 'fiscal_nfce_csc', connectionId: rows[0].id })).toEqual({ csc: CSC, cscId: '000001' });
    const otherKey = new IntegrationCredentialCrypto({ secret: 'z'.repeat(48), keyId: 'integration-v1' });
    expect(() => otherKey.decryptCredentialSet(rows[0].credential_envelope, { ...a, providerId: 'fiscal_nfce_csc', connectionId: rows[0].id })).toThrow();
    expect(await service().runtimeNfceCsc(a, matrizA)).toEqual({ cscId: '000001', csc: CSC });
    // Envelope sem os campos do cofre é recusado pelo banco.
    expect(await pgFailure(admin.query(
      `INSERT INTO fiscal_establishment_secrets (id, tenant_id, company_id, establishment_id, kind, public_ref, credential_envelope, key_id, created_by, updated_by)
       VALUES ($4, $1, $2, $3, 'nfce_csc', '000002', '{"csc":"em claro"}'::jsonb, 'integration-v1', 'teste', 'teste')`, [b.tenantId, b.companyId, matrizB, randomUUID()])))
      .toMatchObject({ code: '23514' });
  });

  it('B não lê metadados da A (RLS como dz23_app e serviço)', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    await asApp(b, async () => {
      for (const table of ['fiscal_certificates', 'fiscal_certificate_expiry_alerts', 'fiscal_establishment_secrets']) {
        expect((await app.query(`SELECT count(*)::int AS n FROM ${table} WHERE company_id = $1`, [a.companyId])).rows[0].n, table).toBe(0);
      }
      expect((await app.query("UPDATE fiscal_establishment_secrets SET public_ref = '000009' WHERE company_id = $1", [a.companyId])).rowCount).toBe(0);
    });
    await asApp(a, async () => {
      expect((await app.query('SELECT count(*)::int AS n FROM fiscal_certificates WHERE company_id = $1', [a.companyId])).rows[0].n).toBe(1);
    });
    expect(await service().current(b, matrizA)).toBeNull();
    expect(await service().runtimeNfceCsc(b, matrizA)).toBeNull();
    expect((await service().current(a, matrizA))?.cnpj).toBe('12345678000195');
    // B grava na A? RLS recusa.
    const certificateA = (await admin.query('SELECT id::text AS id FROM fiscal_certificates WHERE company_id = $1', [a.companyId])).rows[0].id as string;
    expect(await asApp(b, () => pgFailure(app.query(
      `INSERT INTO fiscal_certificate_expiry_alerts (tenant_id, company_id, certificate_id, establishment_id, threshold_days, not_after, created_by)
       VALUES ($1, $2, $3, $4, 7, now(), 'teste')`, [a.tenantId, a.companyId, certificateA, matrizA]))))
      .toMatchObject({ code: '42501' });
  });

  it('só inserção: certificado e alerta não mudam nem saem; alerta repetido recusado; segredo sem DELETE', async () => {
    const id = (await admin.query('SELECT id::text AS id FROM fiscal_certificates WHERE company_id = $1', [a.companyId])).rows[0].id as string;
    // Cada recusa na sua transação (depois de um erro a transação fica abortada).
    for (const [statement, params] of [
      ["UPDATE fiscal_certificates SET cnpj = '98765432000198' WHERE id = $1", [id]],
      ['DELETE FROM fiscal_certificates WHERE id = $1', [id]],
      ['DELETE FROM fiscal_certificate_expiry_alerts WHERE certificate_id = $1', [id]],
      ['DELETE FROM fiscal_establishment_secrets WHERE company_id = $1', [a.companyId]],
      ["UPDATE fiscal_establishment_secrets SET kind = 'outro' WHERE company_id = $1", [a.companyId]],
    ] as const) {
      expect(await asApp(a, () => pgFailure(app.query(statement, [...params]))), statement).toMatchObject({ code: '42501' });
    }
    // Nem o dono da tabela altera (gatilho de só inserção).
    expect(await pgFailure(admin.query("UPDATE fiscal_certificates SET subject = 'outro' WHERE id = $1", [id]))).toMatchObject({ code: '42501' });
    expect(await pgFailure(admin.query(
      `INSERT INTO fiscal_certificate_expiry_alerts (tenant_id, company_id, certificate_id, establishment_id, threshold_days, not_after, created_by)
       SELECT tenant_id, company_id, id, establishment_id, 30, not_after, 'teste' FROM fiscal_certificates WHERE id = $1`, [id])))
      .toMatchObject({ code: '23505', constraint: 'fiscal_certificate_expiry_alerts_once_key' });
    expect(await pgFailure(admin.query(
      `INSERT INTO fiscal_certificate_expiry_alerts (tenant_id, company_id, certificate_id, establishment_id, threshold_days, not_after, created_by)
       SELECT tenant_id, company_id, id, establishment_id, 20, not_after, 'teste' FROM fiscal_certificates WHERE id = $1`, [id])))
      .toMatchObject({ code: '23514' });
    // Rotina de novo no mesmo dia: nada novo.
    expect((await scanCertificateExpiry(postgresCertificateStore(database), a, NOW)).created).toBe(0);
    expect((await scanCertificateExpiry(postgresCertificateStore(database), a, new Date(NOW.getTime() + 11 * DAY))).created).toBe(1);
  });

  it('o banco recusa CNPJ inválido, impressão digital fora do formato e validade invertida', async () => {
    const base = {
      provider_id: 'open_notas_br', cnpj: '12345678000195', subject: 'CN=SINTETICO', issuer: 'CN=SINTETICO', serial_number: '01AB',
      not_before: NOW.toISOString(), not_after: new Date(NOW.getTime() + DAY).toISOString(), sha256_fingerprint: 'a'.repeat(64),
      chain_status: 'autoassinado', chain_length: 1, request_sha256: 'b'.repeat(64), created_by: 'teste:f4-d6',
    };
    const insert = (values: Record<string, unknown>) => {
      const row = { ...base, ...values };
      const columns = Object.keys(row);
      return admin.query(`INSERT INTO fiscal_certificates (id, tenant_id, company_id, establishment_id, ${columns.join(', ')})
        VALUES ($1, $2, $3, $4, ${columns.map((_, index) => `$${index + 5}`).join(', ')})`, [randomUUID(), a.tenantId, a.companyId, matrizA, ...Object.values(row)]);
    };
    expect(await pgFailure(insert({ cnpj: '12345678000196' }))).toMatchObject({ code: '23514' });
    expect(await pgFailure(insert({ sha256_fingerprint: 'XYZ' }))).toMatchObject({ code: '23514' });
    expect(await pgFailure(insert({ not_after: NOW.toISOString(), not_before: new Date(NOW.getTime() + DAY).toISOString() }))).toMatchObject({ code: '23514' });
    expect(await pgFailure(insert({ provider_id: 'outro' }))).toMatchObject({ code: '23514' });
    // Estabelecimento de outra empresa: a FK composta recusa.
    expect(await pgFailure(admin.query(`INSERT INTO fiscal_certificates (id, tenant_id, company_id, establishment_id, provider_id, cnpj, subject, issuer,
        serial_number, not_before, not_after, sha256_fingerprint, chain_status, chain_length, request_sha256, created_by)
      VALUES ($1, $2, $3, $4, 'open_notas_br', '12345678000195', 'CN=X', 'CN=X', '01', $5, $6, $7, 'autoassinado', 1, $7, 'teste')`,
    [randomUUID(), a.tenantId, a.companyId, matrizB, NOW.toISOString(), new Date(NOW.getTime() + DAY).toISOString(), 'c'.repeat(64)])))
      .toMatchObject({ code: '23503' });
  });

  it('down/ recusa (e não muda nada) enquanto houver certificado, alerta ou segredo guardado', async () => {
    await admin.query('BEGIN');
    try {
      const failure = await admin.query(down).then(() => null, (error: { message?: string }) => error.message ?? 'erro sem mensagem');
      expect(failure).toContain('DZ23_F4_CERTIFICADOS_DOWN_HAS_ROWS');
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await admin.query("SELECT to_regclass('public.fiscal_certificates') IS NOT NULL AS present").then((result) => result.rows[0].present)).toBe(true);
  });

  /*
   * F4-FIX-O8 (item 7): a intenção pendente é gravada ANTES de o emissor apagar o PFX; sem a conclusão, a emissão falha
   * fechada; uma nova chamada conclui. Só-inserção, RLS e o down/ da 20261210001410 no banco real.
   */
  it('FIX-O8 item 7: remoção com intenção gravada antes do emissor; pendente bloqueia a emissão; nova chamada conclui', async () => {
    const { scope: c, establishmentId: matrizC } = await company('11222333000181');
    const store = postgresCertificateStore(database);
    const behavior = { fails: true, intentsSeen: [] as number[] };
    const removing: CertificateProviderGateway = {
      providerId: 'open_notas_br',
      async uploadCertificate(input) { return { providerCertificateRef: 'onb-o8-remocao', sha256Fingerprint: input.sha256Fingerprint }; },
      async removeCertificate() {
        const seen = await admin.query('SELECT count(*)::int AS n FROM public.fiscal_certificate_removal_intents WHERE company_id = $1', [c.companyId]);
        behavior.intentsSeen.push(seen.rows[0].n as number);
        if (behavior.fails) throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
        return { removed: true };
      },
    };
    const withStore = (certificates: typeof store) =>
      new FiscalCertificateService({ store: certificates, providers: async () => removing, crypto, now: () => NOW, allowSelfSigned: true });
    const a1 = gerarA1Sintetico({ cnpj: '11222333000181', notBefore: new Date(NOW.getTime() - DAY), notAfter: new Date(NOW.getTime() + 200 * DAY) });
    const uploaded = await withStore(store).upload(ctx(c), { establishmentId: matrizC, pfx: a1.pfx, password: a1.password, idempotencyKey: 'chave-int-o8-remocao-01' });
    const inner: FiscalProviderResolver = {
      forIssue: async () => ({}) as Awaited<ReturnType<FiscalProviderResolver['forIssue']>>,
      forDocument: async () => ({}) as Awaited<ReturnType<FiscalProviderResolver['forDocument']>>,
    };
    const guard = withCertificateRemovalGuard(inner, store);
    const issueError = () => guard.forIssue(c, { type: 'nfe', establishmentId: matrizC, cityIbge: null }).then(() => null, (failure: { providerCode?: string }) => failure.providerCode ?? 'sem-codigo');
    const state = () => store.transaction(c, (tx) => store.certificateState(tx, c, matrizC));

    // 1) Emissor fora do ar: a intenção já estava gravada quando o emissor foi chamado; fica pendente e bloqueia a emissão.
    await expect(withStore(store).remove(ctx(c), { establishmentId: matrizC, reason: 'Troca SINTETICA O8.' })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_UNREACHABLE' });
    expect(behavior.intentsSeen).toEqual([1]);
    expect(await state()).toBe('removal_pending');
    expect(await issueError()).toBe('CERTIFICADO_REMOCAO_PENDENTE');
    expect((await admin.query('SELECT count(*)::int AS n FROM public.fiscal_certificate_removals WHERE company_id = $1', [c.companyId])).rows[0].n).toBe(0);

    // 2) O emissor apaga, mas a conclusão falha no banco: o DZ23 NÃO volta a tratar o certificado como atual.
    behavior.fails = false;
    const broken = Object.create(store) as typeof store;
    broken.insertRemoval = async () => { throw new Error('falha SINTETICA na gravação da conclusão'); };
    await expect(withStore(broken).remove(ctx(c), { establishmentId: matrizC, reason: 'Troca SINTETICA O8.' })).rejects.toThrow(/falha SINTETICA/u);
    expect(await state()).toBe('removal_pending');
    expect(await issueError()).toBe('CERTIFICADO_REMOCAO_PENDENTE');

    // 3) Nova chamada: o 204/404 do emissor conclui; a conclusão leva o motivo da intenção.
    const done = await withStore(store).remove(ctx(c), { establishmentId: matrizC, reason: 'Outro motivo SINTETICO.' });
    expect(done).toMatchObject({ establishmentId: matrizC, certificateId: uploaded.certificate.id, replayed: false });
    expect(await state()).toBe('removed');
    expect(await issueError()).toBe('CERTIFICADO_AUSENTE');
    const rows = await admin.query(`SELECT i.reason AS intent_reason, r.reason AS removal_reason, i.requested_by, i.requested_at <= r.removed_at AS ordered
        FROM public.fiscal_certificate_removal_intents i JOIN public.fiscal_certificate_removals r USING (tenant_id, company_id, certificate_id)
       WHERE i.company_id = $1`, [c.companyId]);
    expect(rows.rows).toEqual([{ intent_reason: 'Troca SINTETICA O8.', removal_reason: 'Troca SINTETICA O8.', requested_by: 'contador-sintetico', ordered: true }]);

    // 4) Só-inserção e RLS: o app não muda nem apaga; o migrador esbarra no gatilho; a empresa A não vê a intenção da C;
    //    intenção de certificado de outro estabelecimento é recusada pelo gatilho.
    for (const statement of ["UPDATE public.fiscal_certificate_removal_intents SET reason = 'trocado SINTETICO' WHERE company_id = $1",
      'DELETE FROM public.fiscal_certificate_removal_intents WHERE company_id = $1']) {
      expect(await asApp(c, () => pgFailure(app.query(statement, [c.companyId]))), statement).toMatchObject({ code: '42501' });
    }
    const appendOnly = await admin.query('DELETE FROM public.fiscal_certificate_removal_intents WHERE company_id = $1', [c.companyId])
      .then(() => null, (failure: { hint?: string }) => failure.hint);
    expect(appendOnly).toBe('DZ23_FISCAL_APPEND_ONLY');
    expect(await asApp(a, async () => (await app.query('SELECT count(*)::int AS n FROM public.fiscal_certificate_removal_intents WHERE company_id = $1', [c.companyId])).rows[0].n)).toBe(0);
    const certificateA = (await admin.query('SELECT id::text AS id FROM fiscal_certificates WHERE company_id = $1 LIMIT 1', [a.companyId])).rows[0].id as string;
    const mismatch = await admin.query(`INSERT INTO public.fiscal_certificate_removal_intents (tenant_id, company_id, certificate_id, establishment_id, reason, requested_by)
        VALUES ($1, $2, $3, $4, 'Troca SINTETICA', 'teste')`, [a.tenantId, a.companyId, certificateA, matrizB])
      .then(() => null, (failure: { code?: string; hint?: string }) => ({ code: failure.code, hint: failure.hint }));
    expect(mismatch).toMatchObject({ code: expect.stringMatching(/^23/u) });

    // 5) down/ da 20261210001410 recusa com intenção gravada e não muda nada.
    const intentDown = readFileSync(new URL('../api/src/database/migration/scripts/down/20261210001410_f4_intencao_remocao_certificado.sql', import.meta.url), 'utf8');
    await admin.query('BEGIN');
    try {
      const failure = await admin.query(intentDown).then(() => null, (error: { message?: string }) => error.message ?? 'erro sem mensagem');
      expect(failure).toContain('DZ23_F4_INTENCAO_REMOCAO_DOWN_HAS_ROWS');
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await admin.query("SELECT to_regclass('public.fiscal_certificate_removal_intents') IS NOT NULL AS present").then((result) => result.rows[0].present)).toBe(true);
  });
});
