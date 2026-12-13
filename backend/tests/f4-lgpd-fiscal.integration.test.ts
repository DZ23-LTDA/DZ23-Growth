import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresFiscalDocumentRepository, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/fiscal-document.repository.js';
import { purgeStaleProviderRequests } from '../api/src/fiscal/issuance/provider-request-retention.job.js';
import { FISCAL_ENGINE_VERSION, FISCAL_ROUNDING_RULE, PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { DrizzlePrivacySubjectsStore, PrivacySubjectsService } from '../api/src/privacy/subject-requests/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FiscalDocumentRow } from '../api/src/fiscal/issuance/index.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';

/*
 * F4-H5 (REQ-F4-081) no Postgres real (banco descartável dz23_f4_h5h6, todas as migrações), como dz23_app com RLS. Dados
 * SINTETICOS (CPF de teste, nomes inventados):
 *   - exportação: a pessoa da empresa A vê as notas DELA (destinatária) e o envio mascarado; nada da empresa B (o titular da A
 *     não vê nada da B, mesmo com o mesmo CPF lá);
 *   - anonimização com nota em trânsito: 409 PARTY_HAS_PENDING_FISCAL e nada muda;
 *   - anonimização: a nota fiscal fica IDÊNTICA (tirando o corpo cifrado da 1ª transmissão, apagado), o gatilho de guarda
 *     continua recusando mexer na nota, o envio ao cliente perde o e-mail mascarado, a pendência da emissão automática perde o
 *     nome e o CPF, a resposta do pedido registra o motivo legal e o cadastro fica guardado até o fim da guarda da nota;
 *   - a função do fiscal não roda fora da anonimização (pessoa não anonimizada);
 *   - prazo máximo do corpo cifrado: a rotina apaga o corpo de nota presa há mais de 30 dias e deixa o recente.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Company = { tenantId: string; companyId: string; establishmentId: string };
const actor = 'pessoa-sintetica-h5';
const CPF = '52998224725';
const NAME = 'Pessoa SINTETICA H5';
/** Chave de acesso SINTETICA da NF-e (44 posições, DV módulo 11), como em f4-pend-srv.integration.test.ts. */
function accessKey(cnpj: string, number: number): string {
  const base = `352612${cnpj}55001${String(number).padStart(9, '0')}1${String(number).padStart(8, '0')}`;
  let sum = 0;
  let weight = 2;
  for (let index = base.length - 1; index >= 0; index -= 1) {
    sum += Number(base[index]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const remainder = sum % 11;
  return `${base}${remainder < 2 ? 0 : 11 - remainder}`;
}
const SEALED = { algorithm: 'AES-256-GCM', version: 1, keyId: 'provider-request-v1', salt: 'c2FsdA==', iv: 'aXY=', ciphertext: 'Y29ycG8=', authTag: 'dGFn' };

describeWithDatabase('F4-H5: LGPD do titular no fiscal (Postgres)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const appClient = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Company;
  let companyB: Company;
  const documents = new PostgresFiscalDocumentRepository();
  const calculations = new PostgresTaxCalculationRepository();
  const ids: Record<string, string> = {};

  async function asApp<T extends Record<string, unknown>>(company: Company, text: string, values: unknown[]): Promise<T[]> {
    await appClient.query('BEGIN');
    try {
      await appClient.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [company.tenantId, company.companyId]);
      const { rows } = await appClient.query<T>(text, values);
      await appClient.query('COMMIT');
      return rows;
    } catch (error) {
      await appClient.query('ROLLBACK');
      throw error;
    }
  }

  async function createCompany(cnpj: string): Promise<Company> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICA H5', 'active')", [companyId, tenantId, `h5-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
       VALUES ($1, $2, true, 'Matriz SINTETICA LTDA', $3, 'America/Sao_Paulo', 'teste:h5', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000')
       RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
  }

  async function party(company: Company): Promise<string> {
    const id = randomUUID();
    await admin.query(`INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, email, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, 'cpf', $5, 'pessoa.h5@exemplo.test', $6, 'teste-h5', 'teste-h5')`, [id, tenantId, company.companyId, NAME, CPF, actor]);
    return id;
  }

  async function calculation(company: Company): Promise<string> {
    const line = { taxKind: 'icms' as const, cst: '00', baseCents: 10_000, ratePpm: 180_000, amountCents: 1_800, ruleId: 'regra-icms-sintetico', ruleVersion: 1, informative: false, withheld: false };
    const result = await database.withTenantScope(company, (tx) => calculations.insert(tx as DatabaseTransaction, {
      tenantId: company.tenantId, companyId: company.companyId, establishmentId: company.establishmentId, input: { marca: 'SINTETICO', id: randomUUID() },
      factDate: '2026-12-05', knownAt: new Date('2026-12-05T12:00:00.000Z'), engineVersion: FISCAL_ENGINE_VERSION, roundingRule: FISCAL_ROUNDING_RULE,
      rules: [{ id: line.ruleId, version: 1 }], result: { items: [{ itemId: '1', taxes: [line] }], totals: { icms: { baseCents: 10_000, amountCents: 1_800 } } },
      totalCents: 1_800, createdBy: actor,
    }));
    return result.id;
  }

  let seq = 0;
  async function reserve(company: Company, recipientPartyId: string | null, providerRequest: Record<string, unknown> | null = null): Promise<FiscalDocumentRow> {
    seq += 1;
    const row = {
      id: randomUUID(), tenantId: company.tenantId, companyId: company.companyId, establishmentId: company.establishmentId, providerId: 'open_notas_br',
      environment: 'simulacao', authority: 'simulador', type: 'nfe', purpose: 'normal', origin: { kind: 'manual', id: randomUUID() }, originOwnerId: actor, attempt: 1,
      reference: `H5LG${String(seq).padStart(12, '0')}${randomUUID().replace(/-/gu, '').slice(0, 16)}`, replacesReference: null, replacesDocumentId: null, status: 'enviando',
      providerStatus: 'enviando', providerHttpStatus: 0, providerResponse: {}, accessKey: null, number: null, series: null, verificationCode: null, protocol: null,
      authorizedAt: null, processedAt: null, authorityStatusCode: null, authorityEnvironment: null, factDate: '2026-12-05',
      calculationId: await calculation(company), previewHash: 'a'.repeat(64),
      totals: { documentCents: 10_000, withheldCents: 0, expectedNetCents: 10_000 }, recipientPartyId, referencedDocumentId: null, standingApprovalId: null, rejection: null,
      recheck: { pendingSince: '2026-12-05T12:00:00.000Z', nextCheckAt: '2026-12-05T12:05:00.000Z', checkCount: 0, alertAt: null, lastCheckedAt: null },
      issueIdempotencyKeyHash: randomUUID().replace(/-/gu, '') + randomUUID().replace(/-/gu, ''), issueRequestHash: 'b'.repeat(64), rowVersion: 0,
      createdBy: actor, createdAt: '2026-12-05T12:00:00.000Z', updatedAt: '2026-12-05T12:00:00.000Z', providerConnectionRef: null, providerRequest,
    } as FiscalDocumentRow;
    expect(await database.withTenantScope(company, (tx) => documents.insertReservation(tx as DatabaseTransaction, row))).toBe(true);
    return (await database.withTenantScope(company, (tx) => documents.findById(tx as DatabaseTransaction, company, row.id)))!;
  }

  async function outcome(company: Company, row: FiscalDocumentRow, status: 'autorizada' | 'erro_envio', number = 1): Promise<FiscalDocumentRow> {
    const authorized = status === 'autorizada';
    const updated = await database.withTenantScope(company, (tx) => documents.applyOutcome(tx as DatabaseTransaction, company, row.id, row.rowVersion, {
      status, providerStatus: authorized ? 'autorizado' : 'nao_localizada', providerHttpStatus: authorized ? 200 : 404, providerResponse: authorized ? { estado: 'autorizado' } : {},
      accessKey: authorized ? accessKey(company === companyA ? '12345678000195' : '98765432000198', number) : null,
      number: authorized ? String(number) : null, series: authorized ? '1' : null, verificationCode: null, protocol: authorized ? '135260000000001' : null,
      authorizedAt: authorized ? '2026-12-05T12:01:00.000Z' : null, processedAt: authorized ? '2026-12-05T12:01:00.000Z' : null,
      authorityStatusCode: authorized ? '100' : null, authorityEnvironment: authorized ? '2' : null, rejection: null, pendingSince: null, nextCheckAt: null, checkCount: 0,
      alertAt: null, lastCheckedAt: null,
      // Como o serviço: a nota autorizada sai da incerteza sem o corpo cifrado.
      ...(authorized && row.providerRequestStored === true ? { clearProviderRequest: true } : {}),
    }, new Date('2026-12-05T12:01:00.000Z')));
    expect(updated, `${status} ${row.id}`).not.toBeNull();
    return updated!;
  }

  const snapshot = async (id: string) => (await admin.query<{ row: Record<string, unknown> }>(
    "SELECT to_jsonb(d) - ARRAY['provider_request', 'row_version', 'updated_at', 'search_text'] AS row FROM fiscal_documents d WHERE id = $1", [id])).rows[0]!.row;

  const privacy = () => new PrivacySubjectsService(new DrizzlePrivacySubjectsStore(database), () => new Date('2026-12-11T15:00:00.000Z'));
  const context = (company: Company): PrivacyContext => ({
    scope: { tenantId: company.tenantId, companyId: company.companyId }, actorId: actor, audit: async () => undefined, authorizeParty: () => undefined,
  });

  beforeAll(async () => {
    await admin.connect();
    await appClient.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO H5', 'active')", [tenantId, `h5-${tenantId}`]);
    companyA = await createCompany('12345678000195');
    companyB = await createCompany('98765432000198');
    ids.pessoaA = await party(companyA);
    ids.pessoaB = await party(companyB);

    // A1 autorizada, com envio ao cliente e pendência da emissão automática resolvida citando nome e CPF.
    ids.a1 = (await outcome(companyA, await reserve(companyA, ids.pessoaA), 'autorizada', 11)).id;
    // A2 erro de envio que o emissor disse não ter: o corpo cifrado fica guardado (reenvio com a mesma referência).
    ids.a2 = (await outcome(companyA, await reserve(companyA, ids.pessoaA, SEALED), 'erro_envio')).id;
    // A3 ainda enviando (em trânsito).
    ids.a3 = (await reserve(companyA, ids.pessoaA, SEALED)).id;
    // B1 da outra empresa, mesma pessoa (mesmo CPF), outro cadastro.
    ids.b1 = (await outcome(companyB, await reserve(companyB, ids.pessoaB), 'autorizada', 21)).id;

    await asApp(companyA, `INSERT INTO fiscal_deliveries (id, tenant_id, company_id, document_id, establishment_id, recipient_kind, recipient_mask, recipient_hash, trigger,
        idempotency_key, outcome, provider_message_id, channel_provider, environment, legally_valid, link_expires_at, requested_by)
      VALUES ($1, $2, $3, $4, $5, 'cliente', 'p***@exemplo.test', $6, 'manual', 'h5-envio-1', 'enviado', 'msg-h5-1', 'simulado', 'simulacao', false, now() + interval '1 day', $7)`,
    [randomUUID(), tenantId, companyA.companyId, ids.a1, companyA.establishmentId, 'c'.repeat(64), actor]);
    ids.pendencia = randomUUID();
    await asApp(companyA, `INSERT INTO fiscal_auto_issue_pendings (id, tenant_id, company_id, establishment_id, event_id, event_seq, dedupe_key, kind, reason_code, message,
        fiscal_document_id, created_by)
      VALUES ($1, $2, $3, $4, $5, 1, 'h5', 'nao_emitida', 'H5_TESTE', $6, $7, $8)`,
    [ids.pendencia, tenantId, companyA.companyId, companyA.establishmentId, randomUUID(), `Nota não emitida automaticamente: cadastro de ${NAME} sem endereço.`, ids.a1, actor]);
    await asApp(companyA, "UPDATE fiscal_auto_issue_pendings SET status = 'resolvida', resolution = $1, resolved_by = $2 WHERE id = $3",
      [`Falei com ${NAME.toUpperCase()} (CPF 529.982.247-25) e emiti à mão.`, actor, ids.pendencia]);
  });

  afterAll(async () => {
    await admin.query('BEGIN').catch(() => undefined);
    try {
      const tables = ['fiscal_auto_issue_pendings', 'fiscal_deliveries', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM ${table} WHERE tenant_id::text = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    for (const table of ['privacy_retention_records', 'privacy_subject_requests', 'audit_trail', 'party_addresses', 'parties', 'company_establishments', 'companies']) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id::text = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await appClient.end();
    await admin.end();
    await database?.shutdown();
  });

  it('exportação: as notas da pessoa (só da empresa A) e o envio mascarado; a pessoa da B não aparece na A', async () => {
    const exported = await privacy().exportPersonalData(context(companyA), ids.pessoaA!);
    expect(exported.fiscal.documents.map((item) => item.id).sort()).toEqual([ids.a1, ids.a2, ids.a3].sort());
    expect(exported.fiscal.documents.find((item) => item.id === ids.a1)).toMatchObject({ status: 'autorizada', number: '11', totalCents: 10_000, factDate: '2026-12-05' });
    expect(exported.fiscal.deliveries).toEqual([expect.objectContaining({ documentId: ids.a1, recipientMask: 'p***@exemplo.test', outcome: 'enviado' })]);
    expect(JSON.stringify(exported)).not.toContain(ids.b1!);
    // O corpo enviado ao emissor nunca sai na exportação.
    expect(JSON.stringify(exported)).not.toContain(SEALED.ciphertext);
    await expect(privacy().exportPersonalData(context(companyA), ids.pessoaB!)).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND' });
  });

  it('a função do fiscal não roda fora da anonimização (pessoa não anonimizada)', async () => {
    await expect(asApp(companyA, 'SELECT dz23_private.f4_anonymize_party_fiscal($1, $2, $3, $4, $5, $6) AS counts',
      [tenantId, companyA.companyId, ids.pessoaA, 'LGPD-2026-000001', NAME, CPF])).rejects.toThrow(/PRIVACY_PARTY_NOT_ANONYMIZED/u);
  });

  it('anonimização com nota em trânsito: 409 PARTY_HAS_PENDING_FISCAL e nada muda', async () => {
    const { request } = await privacy().open(context(companyA), { requesterName: 'Titular SINTETICO', channel: 'email', type: 'anonimizacao', partyId: ids.pessoaA! });
    ids.pedido = request.id;
    await expect(privacy().anonymize(context(companyA), ids.pessoaA!, { requestId: request.id, confirm: true }))
      .rejects.toMatchObject({ statusCode: 409, code: 'PARTY_HAS_PENDING_FISCAL', details: { pendingDocuments: 1 } });
    expect((await admin.query('SELECT name, anonymized_at FROM parties WHERE id = $1', [ids.pessoaA])).rows[0]).toMatchObject({ name: NAME, anonymized_at: null });
  });

  it('anonimização: nota e XML intactos (só o corpo cifrado sai), envio e pendência sem dado pessoal, motivo legal registrado', async () => {
    // A autoridade respondeu: a nota sai do trânsito.
    const a3 = await database.withTenantScope(companyA, (tx) => documents.findById(tx as DatabaseTransaction, companyA, ids.a3!));
    await outcome(companyA, a3!, 'autorizada', 13);
    const before = { a1: await snapshot(ids.a1!), a2: await snapshot(ids.a2!), a3: await snapshot(ids.a3!), b1: await snapshot(ids.b1!) };
    expect((await admin.query('SELECT provider_request IS NOT NULL AS stored FROM fiscal_documents WHERE id = $1', [ids.a2])).rows[0].stored).toBe(true);

    const result = await privacy().anonymize(context(companyA), ids.pessoaA!, { requestId: ids.pedido!, confirm: true });
    expect(result.cleared.fiscal).toEqual({ documents: 3, providerRequests: 1, deliveries: 1, autoIssuePendings: 1 });
    expect(result.request.response).toMatch(/3 nota\(s\) fiscal\(is\) em que a pessoa é destinatária, com o XML, sem nenhuma alteração \(obrigação de guarda fiscal: LGPD art\. 16, I/u);
    expect(result.party.retentionUntil! >= '2031-12-31').toBe(true);

    // A nota fiscal fica idêntica (destinatário, valores, prova, chave); o corpo cifrado sumiu.
    for (const key of ['a1', 'a2', 'a3', 'b1'] as const) expect(await snapshot(ids[key]!), key).toEqual(before[key]);
    expect((await admin.query('SELECT count(*)::int AS n FROM fiscal_documents WHERE recipient_party_id = $1 AND provider_request IS NOT NULL', [ids.pessoaA])).rows[0].n).toBe(0);
    // Envio e pendência.
    expect((await admin.query('SELECT recipient_mask FROM fiscal_deliveries WHERE document_id = $1', [ids.a1])).rows[0].recipient_mask).toBe('removido (LGPD)');
    const pending = (await admin.query<{ message: string; resolution: string }>('SELECT message, resolution FROM fiscal_auto_issue_pendings WHERE id = $1', [ids.pendencia])).rows[0]!;
    expect(`${pending.message} ${pending.resolution}`).not.toMatch(/Pessoa SINTETICA H5|529\.982\.247-25|52998224725/iu);
    expect(pending.message).toMatch(/^Nota não emitida automaticamente: /u);
    expect(pending.resolution).toContain('Titular anonimizado LGPD-');
  });

  it('o gatilho de guarda da nota continua valendo depois da LGPD (nem o app nem o migrador sem a função mexem no envio)', async () => {
    await expect(asApp(companyA, 'UPDATE fiscal_documents SET recipient_party_id = NULL, row_version = row_version + 1 WHERE id = $1', [ids.a1]))
      .rejects.toThrow(/FISCAL_DOCUMENT_IMMUTABLE|FISCAL_DOCUMENT_FINAL|FISCAL_AUTHORIZATION/u);
    await expect(asApp(companyA, "UPDATE fiscal_deliveries SET recipient_mask = 'x' WHERE document_id = $1", [ids.a1])).rejects.toThrow(/permission denied|permissão negada/iu);
    await expect(admin.query("UPDATE fiscal_deliveries SET recipient_mask = 'outro' WHERE document_id = $1", [ids.a1])).rejects.toThrow(/DZ23_FISCAL_APPEND_ONLY/u);
  });

  it('prazo máximo do corpo cifrado: a rotina apaga o de nota presa há mais de 30 dias e deixa o recente', async () => {
    const old = await reserve(companyA, null, SEALED);
    const recent = await reserve(companyA, null, SEALED);
    // Reserva de 40 dias atrás (o banco carimba created_at; só para o teste, sem os gatilhos, numa transação).
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE public.fiscal_documents DISABLE TRIGGER USER');
    await admin.query("UPDATE fiscal_documents SET created_at = now() - interval '40 days' WHERE id = $1", [old.id]);
    await admin.query('ALTER TABLE public.fiscal_documents ENABLE TRIGGER USER');
    await admin.query('COMMIT');
    const report = await purgeStaleProviderRequests(postgresFiscalIssuanceBackend(database), companyA, new Date());
    expect(report).toEqual({ processed: 1, failed: 0 });
    const rows = (await admin.query<{ id: string; stored: boolean; canonical_status: string }>(
      'SELECT id::text AS id, provider_request IS NOT NULL AS stored, canonical_status FROM fiscal_documents WHERE id = ANY($1::uuid[])', [[old.id, recent.id]])).rows;
    expect(Object.fromEntries(rows.map((row) => [row.id, [row.stored, row.canonical_status]]))).toEqual({ [old.id]: [false, 'enviando'], [recent.id]: [true, 'enviando'] });
  });
});
