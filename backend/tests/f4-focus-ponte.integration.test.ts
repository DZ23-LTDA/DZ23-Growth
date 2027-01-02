import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { businessDateOf } from '../shared/src/business-date.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresEstablishmentBackend } from '../api/src/establishments/establishment.service.js';
import { FiscalCancellationService } from '../api/src/fiscal/events/cancellation.service.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { FiscalProfileService, postgresFiscalProfileBackend } from '../api/src/fiscal/profile/index.js';
import { FocusProviderAdapter, type FocusCityNames } from '../api/src/fiscal/providers/focus/index.js';
import { createFiscalProviderRouter } from '../api/src/fiscal/providers/router.js';
import { establishmentsFromBackend, profilesFromService, type EstablishmentRowsSource } from '../api/src/fiscal/providers/routing-sources.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { FOCUS_SIMULATOR_DEFAULT_TOKEN, startFocusNfeSimulator, type FocusNfeSimulator } from '../scripts/simuladores/focus-nfe-simulador.js';
import { validEnv } from './helpers/env.js';
import { FakeFiscalProvider, fakeComposer, fakeOrigins, fakeQuota, syntheticOriginKind, emissionClock } from './helpers/fiscal-issuance-fakes.js';
import {
  FOCUS_TEST_CITIES,
  cteEnvelope,
  dceEnvelope,
  mdfeEnvelope,
  nfcomEnvelope,
  nfgasEnvelope,
  nfseNacionalEnvelope,
} from './helpers/focus-ponte-envelopes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FiscalActorContext, FiscalDocumentComposer } from '../api/src/fiscal/issuance/index.js';
import type { FiscalProfileActorContext } from '../api/src/fiscal/profile/index.js';
import type { DocumentKind, ProviderDocument } from '../api/src/fiscal/providers/fiscal-provider.port.js';

/*
 * F4-FOCUS-PONTE no Postgres real (banco descartável dz23_f4_focus, todas as migrações até a 20261210001200): a emissão v2
 * da D4 pelo roteador da D5, com o perfil fiscal REAL (C2) escolhendo a Focus por estabelecimento e por modelo e a Focus
 * REAL (adaptador + tradutores) falando com o simulador local; o open_notas_br é um provedor falso SINTETICO.
 *   (a) sem escolha, tudo no open_notas_br; (b) Focus escolhida para os modelos dela → emissão de ponta a ponta autorizada
 *   pela Focus, cada modelo com o corpo que os compositores montam; (c) voltar ao open_notas_br é só uma versão nova do
 *   perfil, e a nota emitida pela Focus continua consultada e cancelada na Focus; (d) modelo fora da lista segue no padrão.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyId = randomUUID();
const scope = { tenantId, companyId };
const cityNames: FocusCityNames = { nameOf: async (_scope, city) => FOCUS_TEST_CITIES[city] ?? null };
const BRIDGE: DocumentKind[] = ['cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas', 'nfse_nacional'];

function emitterOf(doc: ProviderDocument): string {
  const emitente = (doc as { emitente: { CNPJ?: string } }).emitente;
  return emitente.CNPJ!;
}

describeWithDatabase('F4-FOCUS-PONTE: Focus por estabelecimento e por modelo na emissão v2 (PostgreSQL + simulador)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let simulator: FocusNfeSimulator;
  const documents = new Map<DocumentKind, ProviderDocument>();
  const establishments = new Map<string, string>();
  // O banco carimba as versões do perfil com o instante real (gatilho da C2): o relógio do teste é o real.
  const clock = { now: () => new Date() };
  const today = businessDateOf(new Date(), 'America/Sao_Paulo');
  const open = new FakeFiscalProvider();
  let issuance: FiscalIssuanceService;
  let cancellation: FiscalCancellationService;
  let profiles: FiscalProfileService;
  const actor: FiscalActorContext = { tenantId, companyId, actorId: 'dono-focus-ponte', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
  const profileActor: FiscalProfileActorContext = { scope, actorId: 'dono-focus-ponte', audit: async () => undefined };
  let sequence = 0;

  async function establishmentFor(cnpj: string): Promise<string> {
    const known = establishments.get(cnpj);
    if (known) return known;
    const row = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, $3, 'Estabelecimento SINTETICO', $4, 'America/Sao_Paulo', 'teste:focus-ponte') RETURNING id::text AS id`,
      [tenantId, companyId, establishments.size === 0, cnpj]);
    const id = row.rows[0]!.id;
    establishments.set(cnpj, id);
    await profiles.changeRegime(profileActor, id, { regime: 'lucro_presumido', validFrom: '2026-01-01', reason: 'Abertura SINTETICA' }, `regime-focus-ponte-${randomUUID()}`);
    return id;
  }

  async function choose(establishmentId: string, input: { fiscalProviderOverride: 'focus_nfe' | null; fiscalProviderModels?: DocumentKind[] | null }) {
    const request = { ...input, validFrom: today, reason: 'Ponte Focus SINTETICA' };
    const preview = await profiles.previewActivation(scope, establishmentId, request);
    return profiles.activate(profileActor, establishmentId, { ...request, previewHash: preview.previewHash }, `ativa-focus-ponte-${randomUUID()}`);
  }

  async function issue(type: DocumentKind) {
    const document = documents.get(type)!;
    const establishmentId = establishments.get(emitterOf(document))!;
    const issued = await issuance.issue(actor, {
      origin: { kind: syntheticOriginKind(type), id: randomUUID() }, type, establishmentId, previewHash: composer.previewHash(), idempotencyKey: `focus-ponte-${type}-${++sequence}-SINTETICO`,
    });
    return issued.document.status === 'processando' ? issuance.refresh(actor, issued.document.id) : issued.document;
  }

  const base = fakeComposer();
  const composer: FiscalDocumentComposer & { previewHash(): string } = {
    previewHash: base.previewHash,
    async compose(tx, input) {
      return { ...(await base.compose(tx, input)), document: documents.get(input.type)! };
    },
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    simulator = await startFocusNfeSimulator();
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO Focus ponte', 'active')", [tenantId, `tenant-focus-ponte-${tenantId}`]);
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICA Focus ponte', 'active')", [companyId, tenantId, `company-focus-ponte-${companyId}`]);

    profiles = new FiscalProfileService({ backend: postgresFiscalProfileBackend(database), clock });
    const establishmentSource = establishmentsFromBackend(postgresEstablishmentBackend(database) as unknown as EstablishmentRowsSource);
    const focus = new FocusProviderAdapter({ simulatorUrl: simulator.url, nodeEnv: 'test', cityNames });
    const router = createFiscalProviderRouter({
      providers: { get: (id) => (id === 'focus_nfe' ? focus : open), isSimulator: () => true },
      connections: {
        credential: async (_scope, id) => (id === 'focus_nfe'
          ? { apiKey: FOCUS_SIMULATOR_DEFAULT_TOKEN, registrations: { rntrc: '12345678' } }
          : { apiKey: 'chave-SINTETICA-open-notas' }),
      },
      establishments: establishmentSource,
      profiles: profilesFromService(profiles, establishmentSource, clock),
    });
    issuance = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(),
      providers: router, quota: fakeQuota(), clock: emissionClock,
    });
    cancellation = new FiscalCancellationService({ backend: postgresFiscalIssuanceBackend(database), providers: router, clock });

    documents.set('cte', await cteEnvelope('cte'));
    documents.set('cteos', await cteEnvelope('cteos'));
    documents.set('cte_simplificado', await cteEnvelope('cte_simplificado'));
    documents.set('mdfe', await mdfeEnvelope());
    documents.set('dce', dceEnvelope());
    documents.set('nfcom', nfcomEnvelope() as unknown as ProviderDocument);
    documents.set('nfgas', nfgasEnvelope() as unknown as ProviderDocument);
    documents.set('nfse_nacional', nfseNacionalEnvelope() as unknown as ProviderDocument);
    for (const document of documents.values()) await establishmentFor(emitterOf(document));
  }, 60_000);

  afterAll(async () => {
    try {
      await admin.query('BEGIN');
      const tables = ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events', 'fiscal_profile_versions'];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of ['fiscal_document_events', 'fiscal_audit_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_profile_versions']) {
        await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      }
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await simulator?.close();
    await database?.shutdown();
    await admin.end();
  });

  it('(a) sem escolha no perfil, todo modelo sai pelo open_notas_br (padrão)', async () => {
    const before = open.issued.length;
    const document = await issue('cte');
    expect(document).toMatchObject({ providerId: 'open_notas_br', status: 'autorizada' });
    expect(open.issued.length).toBe(before + 1);
  });

  it('(b) Focus escolhida para os modelos dela: emissão de ponta a ponta autorizada pela Focus, com a prova do modelo, em cada modelo', async () => {
    for (const id of new Set(establishments.values())) await choose(id, { fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: BRIDGE });
    for (const type of BRIDGE) {
      const document = await issue(type);
      expect(document, type).toMatchObject({ providerId: 'focus_nfe', environment: 'simulacao', authority: 'simulador', status: 'autorizada', type });
      expect(document.accessKey, type).toBeTruthy();
      const row = (await admin.query<{ provider_id: string; protocol: string | null }>('SELECT provider_id, protocol FROM fiscal_documents WHERE id = $1', [document.id])).rows[0]!;
      expect(row.provider_id).toBe('focus_nfe');
      if (type !== 'nfse_nacional') expect(row.protocol, type).toMatch(/^\d{15,16}$/u);
    }
  }, 60_000);

  it('(c) voltar ao open_notas_br é só configuração; a nota da Focus segue consultada e cancelada na Focus', async () => {
    const cteEstablishment = establishments.get(emitterOf(documents.get('cte')!))!;
    await choose(cteEstablishment, { fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: ['cte'] });
    const byFocus = await issue('cte');
    expect(byFocus.providerId).toBe('focus_nfe');

    const back = await choose(cteEstablishment, { fiscalProviderOverride: null });
    expect(back).toMatchObject({ fiscalProviderOverride: null, fiscalProviderModels: null });
    const byDefault = await issue('cte');
    expect(byDefault.providerId).toBe('open_notas_br');

    const refreshed = await issuance.refresh(actor, byFocus.id);
    expect(refreshed).toMatchObject({ providerId: 'focus_nfe', status: 'autorizada' });
    const preview = await cancellation.preview(actor, byFocus.id);
    const cancelled = await cancellation.cancel(actor, byFocus.id, {
      justification: 'Cancelamento SINTETICO depois de voltar ao padrao', previewHash: preview.previewHash, idempotencyKey: `cancela-focus-ponte-${randomUUID()}`,
    });
    expect(cancelled).toMatchObject({ providerId: 'focus_nfe', status: 'cancelada' });
    expect(simulator.requests.some((request) => request.method === 'DELETE' && request.path.endsWith(`/${byFocus.reference}`))).toBe(true);
  }, 60_000);

  it('(d) Focus escolhida só para MDF-e: os outros modelos do mesmo estabelecimento seguem no open_notas_br', async () => {
    const mdfeEstablishment = establishments.get(emitterOf(documents.get('mdfe')!))!;
    const cteEstablishment = establishments.get(emitterOf(documents.get('cte')!))!;
    expect(mdfeEstablishment).toBe(cteEstablishment);
    await choose(mdfeEstablishment, { fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: ['mdfe'] });
    expect((await issue('mdfe')).providerId).toBe('focus_nfe');
    expect((await issue('cteos')).providerId).toBe('open_notas_br');
  }, 60_000);
});
