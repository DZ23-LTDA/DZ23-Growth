import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { dhEmiFor } from '../api/src/fiscal/dh-emi.js';
import { FiscalIssuanceService, PostgresFiscalDocumentRepository, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import {
  FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, outcome, syntheticRequestVault,
} from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FiscalActorContext, FiscalDocumentType } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-E5 no Postgres real (banco descartável dz23_f4_e5, todas as migrações até a 20261210001320):
 *   - a reserva grava o corpo exato da 1ª transmissão (provider_request), imutável depois;
 *   - incerta + "não encontrado" → erro_envio → a reemissão volta ESTA nota a enviando (gatilho aceita erro_envio > enviando)
 *     e manda a MESMA referência e o mesmo corpo; o gatilho recusa o mesmo par sem o "não tenho" do emissor ou sem o corpo;
 *   - contingência informada pelo emissor: em_contingencia → autorizada, com os eventos `contingencia` de entrada e saída;
 *   - a empresa B não lê o corpo guardado da A (RLS).
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyId = randomUUID();
const companyB = randomUUID();

describeWithDatabase('F4-E5: contingência e saída da situação incerta (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let establishmentId: string;
  /** Relógio da emissão, no dia da operação SINTETICA (10/12/2026): a trava da Reforma olha as duas datas, e o teste não depende do dia em que roda. */
  let agora = '2026-12-10T15:00:00.000Z';
  const clock = { now: () => new Date(agora) };
  const provider = new FakeFiscalProvider();
  const composer = fakeComposer();
  let issuance: FiscalIssuanceService;
  const actor: FiscalActorContext = { tenantId, companyId, actorId: 'dono-e5', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
  let sequence = 0;
  const issue = (originId: string, type: FiscalDocumentType = 'nfe') => issuance.issue(actor, {
    origin: { kind: 'manual', id: originId }, type, establishmentId, previewHash: composer.previewHash(), idempotencyKey: `e5-contingencia-${++sequence}-SINTETICO`,
  });
  const stored = async (id: string) => (await admin.query<{ canonical_status: string; provider_request: unknown; reference: string; attempt: number }>(
    'SELECT canonical_status, provider_request, reference, attempt FROM fiscal_documents WHERE id = $1', [id])).rows[0]!;
  const forceUpdate = (id: string, set: string) => admin.query(`UPDATE fiscal_documents SET ${set}, row_version = row_version + 1 WHERE id = $1`, [id])
    .then(() => null, (error: { hint?: string }) => error.hint ?? 'outro');

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO E5', 'active')", [tenantId, `tenant-e5-${tenantId}`]);
    for (const [id, label] of [[companyId, 'A'], [companyB, 'B']] as const) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [id, tenantId, `company-e5-${id}`, `Empresa SINTETICA E5 ${label}`]);
    }
    const row = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Estabelecimento SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste:e5') RETURNING id::text AS id`,
      [tenantId, companyId]);
    establishmentId = row.rows[0]!.id;
    issuance = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(),
      providers: fakeResolver(provider), quota: fakeQuota(), clock, requestVault: syntheticRequestVault(),
    });
  }, 60_000);

  afterAll(async () => {
    try {
      await admin.query('BEGIN');
      const tables = ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown();
    await admin.end();
  });

  it('incerta + "não encontrado" → erro_envio → reemissão com a MESMA referência e o mesmo corpo, no banco', async () => {
    provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document } = await issue(randomUUID());
    const first = await stored(document.id);
    expect(first.canonical_status).toBe('situacao_incerta');
    // Guardado CIFRADO: o envelope AES-256-GCM, nunca o corpo em claro.
    expect(first.provider_request).toMatchObject({ version: 1, algorithm: 'AES-256-GCM', keyId: 'fiscal-provider-request-v1' });
    expect(JSON.stringify(first.provider_request)).not.toContain('SINTETICO');
    expect(JSON.stringify(first.provider_request)).not.toContain('icms_cents');

    provider.consultScript = () => outcome('erro_envio', {
      providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada', message: 'O envio não chegou (SINTETICO).' },
    });
    expect((await issuance.refresh(actor, document.id)).status).toBe('erro_envio');

    provider.issueScript = (_reference, type) => authorizedOutcome(type, 7);
    const again = await issuance.retryAfterRejection(actor, document.id, { previewHash: composer.previewHash(), idempotencyKey: `e5-contingencia-${++sequence}-SINTETICO` });
    expect(again.document).toMatchObject({ id: document.id, reference: document.reference, attempt: 1, status: 'autorizada' });
    expect(provider.issued.at(-1)).toMatchObject({ reference: document.reference });
    expect(provider.issued.at(-1)!.document).toEqual(provider.issued.at(-2)!.document);
    const after = await stored(document.id);
    expect(after).toMatchObject({ canonical_status: 'autorizada', reference: document.reference, attempt: 1 });
    // Retenção (LGPD): autorizada, o corpo guardado saiu na mesma gravação.
    expect(after.provider_request).toBeNull();
    const events = await admin.query<{ kind: string; status_before: string; status_after: string }>(
      "SELECT kind, status_before, status_after FROM fiscal_document_events WHERE document_id = $1 AND kind = 'reenvio'", [document.id]);
    expect(events.rows).toEqual([{ kind: 'reenvio', status_before: 'erro_envio', status_after: 'enviando' }]);
  });

  it('o gatilho só deixa erro_envio > enviando com o "não tenho" do emissor e o corpo guardado; o corpo é imutável', async () => {
    // erro_envio comum (o pedido não saiu do DZ23): final de verdade.
    provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    const { document: unreached } = await issue(randomUUID());
    expect(unreached.status).toBe('erro_envio');
    expect(await forceUpdate(unreached.id, "canonical_status = 'enviando'")).toBe('DZ23_FISCAL_DOCUMENT_FINAL');

    // "não encontrado" mas sem o corpo guardado (nota anterior à coluna): final.
    provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document: uncertain } = await issue(randomUUID());
    expect(await forceUpdate(uncertain.id, "provider_request = '{\"outro\": true}'::jsonb")).toBe('DZ23_FISCAL_DOCUMENT_IMMUTABLE');
    provider.consultScript = () => outcome('erro_envio', { providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada', message: 'SINTETICO' } });
    await issuance.refresh(actor, uncertain.id);
    expect((await stored(uncertain.id)).canonical_status).toBe('erro_envio');
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE public.fiscal_documents DISABLE TRIGGER trg_fiscal_documents_v2_guard');
    await admin.query('UPDATE fiscal_documents SET provider_request = NULL WHERE id = $1', [uncertain.id]);
    await admin.query('ALTER TABLE public.fiscal_documents ENABLE TRIGGER trg_fiscal_documents_v2_guard');
    await admin.query('COMMIT');
    expect(await forceUpdate(uncertain.id, "canonical_status = 'enviando'")).toBe('DZ23_FISCAL_DOCUMENT_FINAL');
    // E a reemissão vira tentativa nova (referência nova com substitui_referencia), sem tocar a nota antiga.
    provider.issueScript = (_reference, type) => outcome('processando', { providerStatus: `processando-${type}` });
    const retry = await issuance.retryAfterRejection(actor, uncertain.id, { previewHash: composer.previewHash(), idempotencyKey: `e5-contingencia-${++sequence}-SINTETICO` });
    expect(retry.document).toMatchObject({ attempt: 2, replacesReference: uncertain.reference });
  });

  it('o banco recusa corpo em claro e corpo guardado numa nota que já saiu da incerteza', async () => {
    provider.issueScript = () => outcome('processando');
    const { document } = await issue(randomUUID());
    const envelope = JSON.stringify((await stored(document.id)).provider_request);
    const refusedWith = async (id: string, value: string) => {
      await admin.query('BEGIN');
      await admin.query('ALTER TABLE public.fiscal_documents DISABLE TRIGGER trg_fiscal_documents_v2_guard');
      const refused = await admin.query('UPDATE fiscal_documents SET provider_request = $2::jsonb WHERE id = $1', [id, value])
        .then(() => null, (error: { constraint?: string }) => error.constraint ?? 'outro');
      await admin.query('ROLLBACK');
      return refused;
    };
    expect(await refusedWith(document.id, '[1, 2]')).toBe('fiscal_documents_provider_request_check');
    expect(await refusedWith(document.id, '{"destinatario": {"CPF": "52998224725"}}')).toBe('fiscal_documents_provider_request_check');
    provider.issueScript = (_reference, type) => authorizedOutcome(type, 9);
    const { document: authorized } = await issue(randomUUID());
    expect((await stored(authorized.id)).provider_request).toBeNull();
    expect(await refusedWith(authorized.id, envelope)).toBe('fiscal_documents_provider_request_retention_check');
  });

  it('a tentativa nova apaga o corpo guardado da tentativa substituída (nota final: só o corpo muda)', async () => {
    provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document } = await issue(randomUUID());
    provider.consultScript = () => outcome('erro_envio', { providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada', message: 'SINTETICO' } });
    await issuance.refresh(actor, document.id);
    expect((await stored(document.id)).provider_request).not.toBeNull();
    // A operação mudou (prévia nova): a reemissão é tentativa nova, e a tentativa 1 não será mais reenviada.
    composer.state.version += 1;
    provider.issueScript = () => outcome('processando');
    const retry = await issuance.retryAfterRejection(actor, document.id, { previewHash: composer.previewHash(), idempotencyKey: `e5-contingencia-${++sequence}-SINTETICO` });
    expect(retry.document).toMatchObject({ attempt: 2, replacesReference: document.reference });
    expect(await stored(document.id)).toMatchObject({ canonical_status: 'erro_envio', provider_request: null });
    composer.state.version -= 1;
  });

  it('contingência informada pelo emissor: em_contingencia → autorizada, com a entrada e a saída na linha do tempo', async () => {
    provider.issueScript = () => outcome('em_contingencia', {
      providerStatus: 'em_contingencia', raw: { estado: 'em_contingencia', contingencia: { modalidade: 'offline', dhCont: '2026-12-10T12:00:00-03:00', xJust: 'SINTETICO' } },
    });
    const { document } = await issue(randomUUID(), 'nfce');
    expect((await stored(document.id)).canonical_status).toBe('em_contingencia');
    provider.consultScript = (_reference, type) => authorizedOutcome(type, 8);
    expect((await issuance.refresh(actor, document.id)).status).toBe('autorizada');
    const events = await admin.query<{ result: string; status_before: string; status_after: string }>(
      "SELECT result, status_before, status_after FROM fiscal_document_events WHERE document_id = $1 AND kind = 'contingencia' ORDER BY sequence", [document.id]);
    expect(events.rows).toEqual([
      { result: 'registrado', status_before: 'enviando', status_after: 'em_contingencia' },
      { result: 'sucesso', status_before: 'em_contingencia', status_after: 'autorizada' },
    ]);
  });

  it('o reenvio que atravessa a virada do ano sai com a mesma referência e o corpo de 2026, no banco', async () => {
    const compose = composer.compose.bind(composer);
    composer.compose = async (tx, input) => {
      const made = await compose(tx, input);
      return { ...made, document: { ...made.document, identificacao: { dhEmi: dhEmiFor(input.knownAt, 'America/Sao_Paulo'), presenca: 'presencial' } } };
    };
    try {
      agora = '2027-01-01T02:30:00.000Z';
      provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
      const { document } = await issue(randomUUID(), 'nfce');
      provider.consultScript = () => outcome('erro_envio', { providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada', message: 'SINTETICO' } });
      agora = '2027-01-01T03:40:00.000Z';
      await issuance.refresh(actor, document.id);
      provider.issueScript = (_reference, type) => authorizedOutcome(type, 12);
      const again = await issuance.retryAfterRejection(actor, document.id, { previewHash: composer.previewHash(), idempotencyKey: `e5-contingencia-${++sequence}-SINTETICO` });
      expect(again.document).toMatchObject({ id: document.id, reference: document.reference, attempt: 1, status: 'autorizada' });
      expect(provider.issued.at(-1)!.document).toMatchObject({ identificacao: { dhEmi: '2026-12-31T23:30:00-03:00' } });
      expect(provider.issued.at(-1)!.document).toEqual(provider.issued.at(-2)!.document);
      // Nota nova da mesma operação, já em 2027: a trava responde.
      await expect(issue(randomUUID(), 'nfce')).rejects.toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED' });
    } finally {
      composer.compose = compose;
      agora = '2026-12-10T15:00:00.000Z';
    }
  });

  it('a empresa B não lê o corpo guardado da A (RLS como dz23_app)', async () => {
    provider.issueScript = () => outcome('processando');
    const { document } = await issue(randomUUID());
    const repository = new PostgresFiscalDocumentRepository();
    const own = await database.withTenantScope({ tenantId, companyId }, (tx) => repository.findProviderRequest(tx as DatabaseTransaction, { tenantId, companyId }, document.id));
    expect(own).not.toBeNull();
    const other = await database.withTenantScope({ tenantId, companyId: companyB }, (tx) => repository.findProviderRequest(tx as DatabaseTransaction, { tenantId, companyId }, document.id));
    expect(other).toBeNull();
  });
});
