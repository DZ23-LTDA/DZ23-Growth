import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { gatesBeforeReform } from './helpers/trava-antes-da-reforma.js';

import type { FiscalActorContext, FiscalDocumentV2 } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-FIX-O7 (item 1) no Postgres real: a linha do tempo grava o nSeqEvento do emissor (`provider_sequence`) com o evento
 * registrado; a consulta da rotina `arquivo-fiscal-pendente` devolve o evento do MDF-e/CT-e registrado COM protocolo e sem
 * `xml_evento`, com o número do emissor (ou a ordem do registrado do mesmo tipo); evento sem protocolo não entra; a coluna
 * continua só-inserção; o down/ recusa enquanto houver número gravado. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const down = readFileSync(new URL('../api/src/database/migration/scripts/down/20261210001345_f4_fix_guarda_eventos.sql', import.meta.url), 'utf8');

const tenantId = randomUUID();
type Scope = { tenantId: string; companyId: string; establishmentId: string };
let keySeq = 700;

describeWithDatabase('F4-FIX-O7: guarda do XML de evento do MDF-e e do CT-e no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let scope: Scope;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-FIX-O7', 'active')", [tenantId, `tenant-f4o7-${tenantId}`]);
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-FIX-O7', 'active')", [companyId, tenantId, `company-f4o7-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste:f4-fix-o7') RETURNING id::text AS id`, [tenantId, companyId]);
    scope = { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
  });

  afterAll(async () => {
    const tables = ['fiscal_document_files', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
    await admin.query('BEGIN').catch(() => undefined);
    try {
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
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

  async function issue(): Promise<FiscalDocumentV2> {
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type, (keySeq += 1));
    const composer = fakeComposer();
    const issuance = new FiscalIssuanceService({ releaseGates: gatesBeforeReform,
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(),
      providers: fakeResolver(provider), quota: fakeQuota(), clock: { now: () => new Date() },
    });
    const actor: FiscalActorContext = { tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'pessoa-o7', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    return (await issuance.issue(actor, {
      origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId: scope.establishmentId, previewHash: composer.previewHash(),
      idempotencyKey: `chave-o7-integracao-${randomUUID()}`,
    })).document;
  }

  const event = (documentId: string, kind: 'encerramento' | 'inclusao_condutor' | 'comprovante_entrega', protocol: string | null, providerSequence: number | null) => ({
    documentId, kind, result: 'registrado' as const, statusBefore: 'autorizada' as const, statusAfter: 'autorizada' as const, protocol, providerStatus: 'registrado',
    httpStatus: null, errorCode: null, message: `${kind} SINTETICO`, actorId: 'pessoa-o7', actorKind: 'pessoa' as const, occurredAt: new Date().toISOString(), providerSequence,
  });

  it('o evento registrado grava o nSeqEvento do emissor e vira pendência da rotina (sem protocolo, não)', async () => {
    const document = await issue();
    const backend = postgresFiscalIssuanceBackend(database);
    const appended = await backend.transaction(scope, async (tx) => ({
      closing: await backend.repository.appendEvent(tx, scope, event(document.id, 'encerramento', '935260000000701', 1)),
      driverOne: await backend.repository.appendEvent(tx, scope, event(document.id, 'inclusao_condutor', '935260000000702', null)),
      driverTwo: await backend.repository.appendEvent(tx, scope, event(document.id, 'inclusao_condutor', '935260000000703', 7)),
      proofWithout: await backend.repository.appendEvent(tx, scope, event(document.id, 'comprovante_entrega', null, null)),
    }));
    expect(appended.closing).not.toHaveProperty('providerSequence');
    const stored = await admin.query<{ id: string; provider_sequence: number | null }>(
      'SELECT id::text AS id, provider_sequence FROM public.fiscal_document_events WHERE document_id = $1 ORDER BY kind, sequence', [document.id]);
    expect(new Map(stored.rows.map((row) => [row.id, row.provider_sequence])).get(appended.driverTwo.id)).toBe(7);

    const archive = postgresFiscalArchiveBackend(database);
    const pending = await archive.transaction(scope, (tx) => archive.repository.pending(tx, scope, 50, new Date().toISOString()));
    const events = pending.filter((item) => item.missing === 'xml_evento' && item.document.id === document.id).map((item) => (item as { event: unknown }).event);
    expect(events).toEqual(expect.arrayContaining([
      { id: appended.closing.id, kind: 'encerramento', sequence: 1 },
      { id: appended.driverOne.id, kind: 'inclusao_condutor', sequence: 1 },
      { id: appended.driverTwo.id, kind: 'inclusao_condutor', sequence: 7 },
    ]));
    expect(events).toHaveLength(3);
  });

  it('a coluna continua só-inserção (UPDATE recusado) e a CHECK limita o número', async () => {
    const row = await admin.query<{ id: string }>('SELECT id::text AS id FROM public.fiscal_document_events WHERE tenant_id = $1 AND provider_sequence IS NOT NULL LIMIT 1', [tenantId]);
    const update = await admin.query('UPDATE public.fiscal_document_events SET provider_sequence = 2 WHERE id = $1', [row.rows[0]!.id]).then(() => null, (error: Error) => error.message);
    expect(update).not.toBeNull();
    const constraint = await admin.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'fiscal_document_events_provider_sequence_check'");
    expect(constraint.rows[0]!.def).toMatch(/provider_sequence >= 1\) AND \(provider_sequence <= 1000/u);
  });

  it('down/ recusa (e não muda nada) enquanto houver número do emissor gravado', async () => {
    await admin.query('BEGIN');
    const failure = await admin.query(down).then(() => null, (error: Error) => error.message);
    await admin.query('ROLLBACK');
    expect(failure).toContain('DZ23_F4_FIX_GUARDA_EVENTOS_DOWN_HAS_ROWS');
    const column = await admin.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'fiscal_document_events' AND column_name = 'provider_sequence'");
    expect(column.rowCount).toBe(1);
  });
});
