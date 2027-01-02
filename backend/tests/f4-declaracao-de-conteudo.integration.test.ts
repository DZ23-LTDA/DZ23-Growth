import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { staticDceRoleCapabilities } from '../api/src/fiscal/dce/dce-capabilities.js';
import { createDceFiscalDocumentComposer, environmentFromResolver } from '../api/src/fiscal/dce/dce-composer.js';
import { dceItemValueCents } from '../api/src/fiscal/dce/dce-document.builder.js';
import { createDceOriginReader } from '../api/src/fiscal/dce/dce-origin-reader.js';
import { DceDeclarationService } from '../api/src/fiscal/dce/dce-declaration.service.js';
import { fiscalReferenceMunicipalityNames, postgresDceBackend } from '../api/src/fiscal/dce/dce-data.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import { DCE_RECIPIENT_CPF, DCE_SENDER_CPF } from './helpers/dce-fixtures.js';
import { FakeFiscalProvider, fakeQuota, fakeResolver, emissionClock } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DceActorContext } from '../api/src/fiscal/dce/dce-declaration.service.js';
import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-M4 no Postgres real (banco descartável dz23_f4_m4, migrações até a 20261210000560 + a 000625):
 *   - serviço da declaração com o repositório Postgres: cria, lê, lista, troca itens, prévia; trilha sem CPF;
 *   - emissão da D4 pela origem `declaracao_conteudo` (leitor e compositor da M4, provedor falso): DC-e autorizada gravada;
 *   - depois do documento fiscal a declaração não muda (serviço 409 e GATILHO do banco, mesmo por SQL direto);
 *   - RLS: a empresa B não lê declaração nem itens da A; FK composta recusa pessoa e estabelecimento de outra empresa;
 *   - CHECKs: papel, remetente obrigatório, site do marketplace, limites de R$ 100.000.000,00, 999 itens, NCM, valor do
 *     item = quantidade × unitário, total e contagem = itens (gatilho adiado, no COMMIT); app sem DELETE na declaração.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
type Scope = { tenantId: string; companyId: string; establishmentId: string; sender: string; recipient: string; foreignParty?: string };

describeWithDatabase('F4-M4: declaração de conteúdo (DC-e) no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let companyB: Scope;

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; constraint?: string; message?: string }) => ({ code: failure.code, constraint: failure.constraint, message: failure.message }));

  async function party(scope: { tenantId: string; companyId: string }, name: string, cpf: string): Promise<string> {
    const created = await admin.query<{ id: string }>(
      `INSERT INTO parties (tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
       VALUES ($1, $2, 'pf', ARRAY['customer'], $3, 'cpf', $4, 'teste:f4-m4', 'teste:f4-m4', 'teste:f4-m4') RETURNING id::text AS id`, [scope.tenantId, scope.companyId, name, cpf]);
    const id = created.rows[0]!.id;
    await admin.query(
      `INSERT INTO party_addresses (tenant_id, company_id, party_id, kind, street, number, district, city, city_ibge, state, postal_code, country, created_by, updated_by)
       VALUES ($1, $2, $3, 'principal', 'Rua SINTETICA', '10', 'Centro', 'Goiânia', '5208707', 'GO', '74000000', 'BR', 'teste:f4-m4', 'teste:f4-m4')`, [scope.tenantId, scope.companyId, id]);
    return id;
  }

  async function company(cnpj: string, senderCpf: string, recipientCpf: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-M4', 'active')", [companyId, tenantId, `company-f4m4-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
       VALUES ($1, $2, true, 'Loja Virtual SINTETICA LTDA', $3, 'America/Sao_Paulo', 'teste:f4-m4', 'GO', '5208707', 'Rua SINTETICA', '100', 'Centro', '74000000')
       RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    const scope = { tenantId, companyId };
    return { ...scope, establishmentId: establishment.rows[0]!.id, sender: await party(scope, 'Remetente SINTETICO', senderCpf), recipient: await party(scope, 'Destinatario SINTETICO', recipientCpf) };
  }

  /** dz23_app no escopo da empresa, numa transação desfeita no fim (ou confirmada com `commit`). */
  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>, commit = false): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  function setup(scope: Scope) {
    const backend = postgresDceBackend(database, {
      valueOf: dceItemValueCents,
      municipalities: fiscalReferenceMunicipalityNames({ lookup: async (_scope, input) => ({ description: input.code === '5208707' ? 'Goiânia' : 'Outra' }) }),
    });
    const capabilities = staticDceRoleCapabilities(['marketplace', 'transportadora', 'proprio']);
    const clock = { now: () => new Date() };
    const service = new DceDeclarationService({ backend, clock, capabilities });
    const provider = new FakeFiscalProvider();
    const resolver = fakeResolver(provider, 'simulacao');
    const issuance = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(database),
      origins: createDceOriginReader({ backend }),
      composer: createDceFiscalDocumentComposer({ capabilities, environment: environmentFromResolver(resolver) }),
      calculations: new PostgresTaxCalculationRepository(),
      providers: resolver, quota: fakeQuota(), clock: emissionClock,
    });
    const audits: Array<{ action: string; summary: string; after?: unknown }> = [];
    const actor = (actorId = 'operador-1', ownOnly = false): DceActorContext => ({
      tenantId: scope.tenantId, companyId: scope.companyId, actorId, actorKind: 'pessoa', ownOnly, audit: async (event) => { audits.push(event); },
    });
    const issuer = (actorId = 'operador-1'): FiscalActorContext => ({
      tenantId: scope.tenantId, companyId: scope.companyId, actorId, actorKind: 'pessoa', ownOnly: false, audit: async () => undefined,
    });
    const input = (overrides: Record<string, unknown> = {}) => ({
      establishmentId: scope.establishmentId, emitterRole: 'marketplace' as const, senderPartyId: scope.sender, recipientPartyId: scope.recipient, factDate: '2026-12-10',
      items: [
        { description: 'Livro SINTETICO', ncm: '49019900', quantityDec: '2.0000', unitValueCents: 3000, additionalInfo: null },
        { description: 'Caneca SINTETICA', ncm: null, quantityDec: '0.5000', unitValueCents: 3333, additionalInfo: 'Embalagem frágil' },
      ],
      transport: { mode: 'correios' as const, carrierCnpj: null }, additionalInfo: null, marketplaceSite: 'https://loja.sintetica.example', ...overrides,
    });
    return { service, provider, issuance, audits, actor, issuer, input, backend };
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-M4', 'active')", [tenantId, `tenant-f4m4-${tenantId}`]);
    companyA = await company('12345678000195', DCE_SENDER_CPF, DCE_RECIPIENT_CPF);
    companyB = await company('11222333000181', DCE_SENDER_CPF, DCE_RECIPIENT_CPF);
  });

  afterAll(async () => {
    await admin.query('BEGIN').catch(() => undefined);
    try {
      const tables = ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query('DELETE FROM fiscal_document_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_audit_events WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_documents WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_tax_calculations WHERE tenant_id = $1', [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    // A declaração não se apaga pelo app nem pelo dono (gatilho); o teste só desliga os gatilhos DO PRÓPRIO banco descartável.
    await admin.query('BEGIN').catch(() => undefined);
    try {
      await admin.query('ALTER TABLE public.fiscal_content_declaration_items DISABLE TRIGGER USER');
      await admin.query('ALTER TABLE public.fiscal_content_declarations DISABLE TRIGGER USER');
      await admin.query('DELETE FROM fiscal_content_declaration_items WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_content_declarations WHERE tenant_id = $1', [tenantId]);
      await admin.query('ALTER TABLE public.fiscal_content_declarations ENABLE TRIGGER USER');
      await admin.query('ALTER TABLE public.fiscal_content_declaration_items ENABLE TRIGGER USER');
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    await admin.query('DELETE FROM party_addresses WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown();
    await app.end();
    await admin.end();
  });

  it('serviço no Postgres: cria, lê, lista, troca os itens e faz a prévia; trilha sem CPF', async () => {
    const env = setup(companyA);
    const created = await env.service.create(env.actor('vendedor-1'), env.input());
    expect(created).toMatchObject({ totalCents: 7666, createdBy: 'vendedor-1', locked: false, emitterRole: 'marketplace' });
    const read = await env.service.get(env.actor('financeiro-1'), created.id);
    expect(read.items.map((item) => [item.quantityDec, item.unitValueCents])).toEqual([['2.0000', 3000], ['0.5000', 3333]]);
    expect(read.createdAt).toMatch(/Z$/u);
    const replaced = await env.service.replace(env.actor('vendedor-1'), created.id, env.input({ items: [{ description: 'Livro SINTETICO', ncm: null, quantityDec: '3.0000', unitValueCents: 1000, additionalInfo: null }] }));
    expect(replaced).toMatchObject({ totalCents: 3000 });
    expect((await env.service.get(env.actor(), created.id)).items).toHaveLength(1);
    expect((await env.service.list(env.actor('vendedor-1', true), {})).rows.map((row) => row.id)).toContain(created.id);
    expect((await env.service.list(env.actor('vendedor-2', true), {})).rows.map((row) => row.id)).not.toContain(created.id);
    const preview = await env.service.preview(env.actor(), created.id);
    expect(preview).toMatchObject({ totalCents: 3000, canEmit: true, sender: { document: '529.***.***-25' } });
    expect(JSON.stringify(env.audits)).not.toMatch(/52998224725|11144477735|Remetente SINTETICO/u);
  });

  it('emissão pela origem declaracao_conteudo: DC-e autorizada gravada; depois a declaração não muda (serviço e gatilho do banco)', async () => {
    const env = setup(companyA);
    const created = await env.service.create(env.actor(), env.input());
    const preview = await env.service.preview(env.actor(), created.id);
    const { document } = await env.issuance.issue(env.issuer(), {
      origin: { kind: 'declaracao_conteudo', id: created.id }, type: 'dce', establishmentId: companyA.establishmentId, previewHash: preview.previewHash,
      idempotencyKey: `chave-dce-m4-integracao-${randomUUID()}`,
    });
    expect(document).toMatchObject({ type: 'dce', status: 'autorizada', origin: { kind: 'declaracao_conteudo', id: created.id }, totals: { documentCents: 7666 }, originOwnerId: 'operador-1' });
    expect(document.accessKey!.slice(20, 22)).toBe('99');
    const sent = env.provider.issued[0]!.document as { documento: { dest: { xNome: string } } };
    expect(sent.documento.dest.xNome).toBe('DCE EMITIDA EM AMBIENTE DE HOMOLOGACAO');

    expect((await env.service.get(env.actor(), created.id)).locked).toBe(true);
    const locked = await env.service.replace(env.actor(), created.id, env.input()).then(() => null, (failure: { code?: string }) => failure.code);
    expect(locked).toBe('DCE_DECLARATION_LOCKED');
    // O banco confere de novo, mesmo por SQL direto (corrida ou outro caminho).
    const update = await pgFailure(asApp(companyA, () => app.query("UPDATE fiscal_content_declarations SET additional_info = 'mudou' WHERE id = $1", [created.id])));
    expect(update).toMatchObject({ code: '23514' });
    expect(update?.message).toContain('DCE_DECLARATION_LOCKED');
    const item = await pgFailure(asApp(companyA, () => app.query('DELETE FROM fiscal_content_declaration_items WHERE declaration_id = $1', [created.id])));
    expect(item?.message).toContain('DCE_DECLARATION_LOCKED');
    const newItem = await pgFailure(asApp(companyA, () => app.query(
      `INSERT INTO fiscal_content_declaration_items (tenant_id, company_id, declaration_id, item_number, description, quantity_dec, unit_value_cents, line_value_cents)
       VALUES ($1, $2, $3, 3, 'Item novo', 1, 100, 100)`, [companyA.tenantId, companyA.companyId, created.id])));
    expect(newItem?.message).toContain('DCE_DECLARATION_LOCKED');
    // "Uma nota viva por origem": a segunda emissão da mesma declaração é recusada.
    const again = await env.issuance.issue(env.issuer(), {
      origin: { kind: 'declaracao_conteudo', id: created.id }, type: 'dce', establishmentId: companyA.establishmentId, previewHash: preview.previewHash,
      idempotencyKey: `chave-dce-m4-integracao-${randomUUID()}`,
    }).then(() => null, (failure: { code?: string }) => failure.code);
    expect(again).toBe('FISCAL_DOCUMENT_ALREADY_ISSUED');
  });

  it('RLS: a empresa B não lê a declaração nem os itens da A; e não liga pessoa nem estabelecimento da A (FK composta)', async () => {
    const envA = setup(companyA);
    const created = await envA.service.create(envA.actor(), envA.input());
    const envB = setup(companyB);
    const fromB = await envB.service.get(envB.actor(), created.id).then(() => null, (failure: { code?: string }) => failure.code);
    expect(fromB).toBe('DCE_DECLARATION_NOT_FOUND');
    const counts = await asApp(companyB, async () => ({
      declarations: (await app.query('SELECT count(*)::int AS n FROM fiscal_content_declarations WHERE id = $1', [created.id])).rows[0].n,
      items: (await app.query('SELECT count(*)::int AS n FROM fiscal_content_declaration_items WHERE declaration_id = $1', [created.id])).rows[0].n,
    }));
    expect(counts).toEqual({ declarations: 0, items: 0 });
    // B tenta gravar com a pessoa e o estabelecimento da A: RLS no WITH CHECK e FK composta recusam.
    const crossParty = await envB.service.create(envB.actor(), { ...envB.input(), senderPartyId: companyA.sender }).then(() => null, (failure: { code?: string }) => failure.code);
    expect(crossParty).toBe('DCE_PARTY_NOT_FOUND');
    const crossEstablishment = await envB.service.create(envB.actor(), { ...envB.input(), establishmentId: companyA.establishmentId }).then(() => null, (failure: { code?: string }) => failure.code);
    expect(crossEstablishment).toBe('DCE_ESTABLISHMENT_NOT_FOUND');
    const direct = await pgFailure(asApp(companyB, () => app.query(
      `INSERT INTO fiscal_content_declarations (tenant_id, company_id, establishment_id, emitter_role, sender_party_id, recipient_party_id, fact_date, transport_mode,
         marketplace_site, total_cents, item_count, created_by, updated_by)
       VALUES ($1, $2, $3, 'marketplace', $4, $5, '2026-12-10', 'correios', 'https://x.example', 0, 1, 'x', 'x')`,
      [companyB.tenantId, companyB.companyId, companyA.establishmentId, companyA.sender, companyA.recipient])));
    expect(direct).toMatchObject({ code: '23503' });
    const wrongScope = await pgFailure(asApp(companyB, () => app.query(
      `INSERT INTO fiscal_content_declarations (tenant_id, company_id, establishment_id, emitter_role, sender_party_id, recipient_party_id, fact_date, transport_mode,
         marketplace_site, total_cents, item_count, created_by, updated_by)
       VALUES ($1, $2, $3, 'marketplace', $4, $5, '2026-12-10', 'correios', 'https://x.example', 0, 1, 'x', 'x')`,
      [companyA.tenantId, companyA.companyId, companyA.establishmentId, companyA.sender, companyA.recipient])));
    expect(wrongScope).toMatchObject({ code: '42501' });
  });

  it('CHECKs do banco: papel, remetente, site, limites da fonte, NCM, valor do item e contagem', async () => {
    const insert = (set: { role?: string; sender?: string | null; site?: string | null; total?: number; count?: number; transport?: string; carrier?: string | null }) =>
      pgFailure(asApp(companyA, () => app.query(
        `INSERT INTO fiscal_content_declarations (tenant_id, company_id, establishment_id, emitter_role, sender_party_id, recipient_party_id, fact_date, transport_mode, carrier_cnpj,
           marketplace_site, total_cents, item_count, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, '2026-12-10', $7, $8, $9, $10, $11, 'x', 'x')`,
        [companyA.tenantId, companyA.companyId, companyA.establishmentId, set.role ?? 'marketplace', set.sender === undefined ? companyA.sender : set.sender, companyA.recipient,
          set.transport ?? 'correios', set.carrier ?? null, set.site === undefined ? 'https://x.example' : set.site, set.total ?? 0, set.count ?? 1])));
    expect((await insert({ role: 'fisco' }))?.constraint).toBe('fiscal_content_declarations_role_check');
    expect((await insert({ sender: null }))?.constraint).toBe('fiscal_content_declarations_sender_check');
    expect((await insert({ site: null }))?.constraint).toBe('fiscal_content_declarations_site_check');
    expect((await insert({ role: 'transportadora', site: 'https://x.example' }))?.constraint).toBe('fiscal_content_declarations_site_check');
    expect((await insert({ transport: 'aviao' }))?.constraint).toBe('fiscal_content_declarations_transport_check');
    expect((await insert({ carrier: '11222333000181' }))?.constraint).toBe('fiscal_content_declarations_carrier_check');
    expect((await insert({ transport: 'transportadora', carrier: '12ABC34501DE35' }))?.constraint).toBe('fiscal_content_declarations_carrier_check');
    expect((await insert({ total: 10_000_000_001 }))?.constraint).toBe('fiscal_content_declarations_total_check');
    expect((await insert({ count: 1000 }))?.constraint).toBe('fiscal_content_declarations_items_check');

    const withDeclaration = async (item: { ncm?: string | null; quantity?: string; unit?: number; line?: number; description?: string }) => {
      const id = randomUUID();
      return pgFailure(asApp(companyA, async () => {
        await app.query(
          `INSERT INTO fiscal_content_declarations (id, tenant_id, company_id, establishment_id, emitter_role, sender_party_id, recipient_party_id, fact_date, transport_mode,
             marketplace_site, total_cents, item_count, created_by, updated_by)
           VALUES ($1, $2, $3, $4, 'marketplace', $5, $6, '2026-12-10', 'correios', 'https://x.example', $7, 1, 'x', 'x')`,
          [id, companyA.tenantId, companyA.companyId, companyA.establishmentId, companyA.sender, companyA.recipient, item.line ?? 100]);
        await app.query(
          `INSERT INTO fiscal_content_declaration_items (tenant_id, company_id, declaration_id, item_number, description, ncm, quantity_dec, unit_value_cents, line_value_cents)
           VALUES ($1, $2, $3, 1, $4, $5, $6::numeric, $7, $8)`,
          [companyA.tenantId, companyA.companyId, id, item.description ?? 'Item', item.ncm ?? null, item.quantity ?? '1', item.unit ?? 100, item.line ?? 100]);
      }));
    };
    expect(await withDeclaration({})).toBeNull();
    expect((await withDeclaration({ ncm: '1234567' }))?.constraint).toBe('fiscal_content_declaration_items_ncm_check');
    expect((await withDeclaration({ quantity: '0' }))?.constraint).toBe('fiscal_content_declaration_items_quantity_check');
    expect((await withDeclaration({ description: '   ' }))?.constraint).toBe('fiscal_content_declaration_items_description_check');
    expect((await withDeclaration({ unit: 100, line: 101 }))?.constraint).toBe('fiscal_content_declaration_items_value_check');
    expect((await withDeclaration({ quantity: '0.5', unit: 3333, line: 1666 }))).toBeNull();
    expect((await withDeclaration({ quantity: '0.5', unit: 3333, line: 1667 }))).toBeNull();
    expect((await withDeclaration({ quantity: '0.5', unit: 3333, line: 1665 }))?.constraint).toBe('fiscal_content_declaration_items_value_check');
  });

  it('gatilho adiado: total e contagem da declaração diferentes dos itens recusam no COMMIT', async () => {
    const id = randomUUID();
    const mismatch = await pgFailure(asApp(companyA, async () => {
      await app.query(
        `INSERT INTO fiscal_content_declarations (id, tenant_id, company_id, establishment_id, emitter_role, sender_party_id, recipient_party_id, fact_date, transport_mode,
           marketplace_site, total_cents, item_count, created_by, updated_by)
         VALUES ($1, $2, $3, $4, 'marketplace', $5, $6, '2026-12-10', 'correios', 'https://x.example', 999, 1, 'x', 'x')`,
        [id, companyA.tenantId, companyA.companyId, companyA.establishmentId, companyA.sender, companyA.recipient]);
      await app.query(
        `INSERT INTO fiscal_content_declaration_items (tenant_id, company_id, declaration_id, item_number, description, quantity_dec, unit_value_cents, line_value_cents)
         VALUES ($1, $2, $3, 1, 'Item', 1, 100, 100)`, [companyA.tenantId, companyA.companyId, id]);
    }, true));
    expect(mismatch?.message).toContain('DCE_DECLARATION_TOTAL_MISMATCH');
    const none = await asApp(companyA, async () => (await app.query('SELECT count(*)::int AS n FROM fiscal_content_declarations WHERE id = $1', [id])).rows[0].n);
    expect(none).toBe(0);
  });

  it('o app não apaga declaração, nem troca id, empresa ou dono; TRUNCATE recusado até para o dono', async () => {
    const env = setup(companyA);
    const created = await env.service.create(env.actor('vendedor-1'), env.input());
    const del = await pgFailure(asApp(companyA, () => app.query('DELETE FROM fiscal_content_declarations WHERE id = $1', [created.id])));
    expect(del).toMatchObject({ code: '42501' });
    const owner = await pgFailure(asApp(companyA, () => app.query("UPDATE fiscal_content_declarations SET created_by = 'outro' WHERE id = $1", [created.id])));
    expect(owner?.message).toContain('DCE_DECLARATION_KEY_IMMUTABLE');
    const truncate = await pgFailure(admin.query('TRUNCATE public.fiscal_content_declaration_items'));
    expect(truncate).not.toBeNull();
  });
});
