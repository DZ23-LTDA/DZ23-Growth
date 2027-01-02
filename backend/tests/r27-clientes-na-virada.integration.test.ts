import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleCatalogRepository } from '../api/src/catalog/catalog.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createBuyersLookupJob, watchLookup } from '../api/src/fiscal/alerts/buyers-to-identify.job.js';
import { postgresBuyersToIdentify, readBuyersToIdentify } from '../api/src/fiscal/alerts/buyers-to-identify.js';
import { postgresBuyerNature } from '../api/src/fiscal/origins/buyer-nature.js';
import { postgresOriginDraftDependencies } from '../api/src/fiscal/origins/origin-drafts.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { DrizzlePartiesRepository } from '../api/src/parties/index.js';
import { postgresFiscalPreviewContext } from '../api/src/plugins/fiscal-preview.js';
import { CnpjLookupError } from '../api/src/public-lookups/cnpj.lookup.js';
import { validEnv } from './helpers/env.js';
import { cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * R27 (REV-B6, achado 5) no Postgres real, como dz23_app com RLS: a lista de dezembro dos clientes com CNPJ que ninguém identificou e que têm
 * algo em aberto, e a consulta em lote que responde sozinha o que a natureza jurídica decide. A cobrança do contrato está em
 * r27-contrato-os.integration, e a conversão do orçamento em r27-venda-orcamento.integration. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const DEZEMBRO = '2026-12-05';
/** Natureza jurídica que a base SINTETICA responde para cada CNPJ. */
const NATUREZAS: Record<string, string> = { '11222333000181': 'Autarquia Municipal', '11444777000161': 'Sociedade Empresária Limitada', '12345678000195': 'Natureza Nova' };

describeWithDatabase('R27: clientes a identificar antes da virada, no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let parties: DrizzlePartiesRepository;
  let tenantId = '';
  let regular: EstoqueScope;
  let guiaUnica: EstoqueScope;
  let semPerfil: EstoqueScope;
  let numero = 0;
  const nomes = new Map<string, string>();
  const clock = { now: () => new Date(`${DEZEMBRO}T15:00:00.000Z`) };

  const cliente = async (scope: EstoqueScope, name: string, extra: Record<string, unknown> = {}) => {
    const { id } = await database.withTenantScope(scope, (tx) => parties.create(tx, scope, { kind: 'pj', roles: ['customer'], name, ...extra } as never, 'dono'));
    nomes.set(id, name);
    return id;
  };
  const cnpj = (value: string) => ({ document: { kind: 'cnpj', value } });
  const escopo = (scope: EstoqueScope) => admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [scope.tenantId, scope.companyId]);
  const contrato = async (scope: EstoqueScope, partyId: string, status = 'ativo') => {
    await escopo(scope);
    await admin.query(`INSERT INTO public.sales_contracts (tenant_id, company_id, number, party_id, status, billing_day, start_date, owner_id, created_by)
      VALUES ($1, $2, $3, $4, $5, 10, '2026-01-10', 'dono', 'dono')`, [scope.tenantId, scope.companyId, (numero += 1), partyId, status]);
  };
  const itens = new Map<string, string>();
  const item = async (scope: EstoqueScope) => {
    const found = itens.get(scope.companyId) ?? (await database.withTenantScope(scope, (tx) => new DrizzleCatalogRepository(database).create(tx, scope, { type: 'produto', format: 'simples', name: 'Item SINTETICO', sku: 'ITEM-VIR', unit: 'UN', salePriceCents: 10_000 }, 'dono'))).id;
    itens.set(scope.companyId, found);
    return found;
  };
  const documento = async (scope: EstoqueScope, partyId: string, kind: 'orcamento' | 'pedido', status: string) => {
    await escopo(scope);
    const documentId = randomUUID();
    // Documento e linha na mesma transação: o banco confere os totais no fim dela.
    await admin.query('BEGIN');
    await admin.query(`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, origin, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, '2026-12-01', 100, 100, 'manual', 'dono', 'dono', 'dono')`, [documentId, scope.tenantId, scope.companyId, kind, (numero += 1), status, partyId]);
    await admin.query(`INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total)
      VALUES ($1, $2, $3, 1, $4, 'Item SINTETICO', 1, 100, 100)`, [scope.tenantId, scope.companyId, documentId, await item(scope)]);
    await admin.query('COMMIT');
  };
  const ordem = async (scope: EstoqueScope, partyId: string, status: string) => {
    await escopo(scope);
    numero += 1;
    await admin.query(`INSERT INTO public.service_orders (id, tenant_id, company_id, number, sequence_number, customer_party_id, status, reported_issue, cancel_reason, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'Defeito SINTETICO', $8, 'dono')`, [randomUUID(), scope.tenantId, scope.companyId, `OS-${String(numero).padStart(6, '0')}`, numero, partyId, status, status === 'cancelada' ? 'Desistiu SINTETICO' : null]);
  };
  const perfil = async (scope: EstoqueScope, valores: readonly [string, string, string, string], documentoDaEmpresa: string) => {
    const matriz = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
      VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:r27', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000') RETURNING id::text AS id`, [scope.tenantId, scope.companyId, documentoDaEmpresa])).rows[0]!.id;
    // O gatilho grava o instante de hoje; o relógio deste teste está em dezembro, e o perfil precisa já ser conhecido nele.
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE public.fiscal_profile_versions DISABLE TRIGGER USER');
    await admin.query(`INSERT INTO public.fiscal_profile_versions (tenant_id, company_id, establishment_id, regime, crt, pis_cofins_regime, ibs_cbs_regime, valid_from, recorded_at, reason, created_by)
      VALUES ($1, $2, $3::uuid, $4, $5, $6, $7, '2026-01-01', '2026-01-02T12:00:00Z', 'SINTETICO', 'teste:r27')`, [scope.tenantId, scope.companyId, matriz, ...valores]);
    await admin.query('ALTER TABLE public.fiscal_profile_versions ENABLE TRIGGER USER');
    await admin.query('COMMIT');
  };
  const fonte = () => {
    const perfis = postgresFiscalPreviewContext({ database }, clock);
    return postgresBuyersToIdentify(database, { headOffice: (scope) => postgresOriginDraftDependencies(database, clock).headOffice(scope), profileAt: (scope, id, on, asOf) => perfis.profileAt(scope, id, on, asOf) }, clock);
  };
  const ler = (scope: EstoqueScope) => readBuyersToIdentify({ source: fonte(), gates: productionReleaseGates, clock }, scope, { limit: 50, offset: 0 });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl!, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    parties = new DrizzlePartiesRepository(database);
    const created = await createTenantWithCompanies(admin, 'r27vir', 3);
    tenantId = created.tenantId;
    [regular, guiaUnica, semPerfil] = created.scopes as [EstoqueScope, EstoqueScope, EstoqueScope];
    await perfil(regular, ['lucro_presumido', '3', 'cumulativo', 'regular'], '45997418000153');
    await perfil(guiaUnica, ['simples_nacional', '1', 'simples', 'simples'], '98765432000198');

    const hospital = await cliente(regular, 'Hospital SINTETICO', cnpj('11222333000181'));
    await contrato(regular, hospital);
    await contrato(regular, hospital, 'suspenso');
    await documento(regular, hospital, 'orcamento', 'enviado');
    const mercado = await cliente(regular, 'Mercado SINTETICO', cnpj('11444777000161'));
    await documento(regular, mercado, 'pedido', 'aberto');
    const instituto = await cliente(regular, 'Instituto SINTETICO', cnpj('12345678000195'));
    await ordem(regular, instituto, 'concluida');
    await contrato(regular, await cliente(regular, 'Prefeitura SINTETICO', { buyerType: 'municipio' }));
    await documento(regular, await cliente(regular, 'Clube SINTETICO'), 'orcamento', 'rascunho');
    // Fora da lista: pessoa física, já respondido, firma que já diz, e quem não tem nada em aberto.
    await contrato(regular, await cliente(regular, 'Maria SINTETICO', { kind: 'pf', document: { kind: 'cpf', value: '52998224725' } }));
    await contrato(regular, await cliente(regular, 'Respondida SINTETICO', { buyerType: 'particular' }));
    await contrato(regular, await cliente(regular, 'Padaria SINTETICO Ltda'));
    const parado = await cliente(regular, 'Parado SINTETICO');
    await contrato(regular, parado, 'encerrado');
    await documento(regular, parado, 'orcamento', 'recusado');
    await ordem(regular, parado, 'cancelada');
    for (const scope of [guiaUnica, semPerfil]) await contrato(scope, await cliente(scope, 'Escola SINTETICO'));
    await admin.query("SELECT set_config('dz23.tenant_id', '', false), set_config('dz23.company_id', '', false)");
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      for (const scope of [regular, guiaUnica, semPerfil]) {
        await escopo(scope).catch(() => undefined);
        for (const table of ['service_orders', 'sales_contracts']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [tenantId, scope.companyId]).catch(() => undefined);
      }
      await admin.query('BEGIN');
      await admin.query('ALTER TABLE public.fiscal_profile_versions DISABLE TRIGGER USER');
      await admin.query('DELETE FROM public.fiscal_profile_versions WHERE tenant_id = $1', [tenantId]);
      await admin.query('ALTER TABLE public.fiscal_profile_versions ENABLE TRIGGER USER');
      await admin.query('COMMIT');
      await cleanupEstoqueTenant(admin, tenantId, [regular, guiaUnica, semPerfil].map((scope) => scope.companyId)).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  const resumo = async (scope: EstoqueScope) => (await ler(scope)).items.map((item) => [nomes.get(item.partyId), item.situation, item.contracts, item.quotes, item.serviceOrders]);

  it('em dezembro lista quem tem contrato, orçamento, pedido ou ordem em aberto; quem tem contrato vem antes; o resto fica de fora', async () => {
    expect(await ler(regular)).toMatchObject({ today: DEZEMBRO, startsOn: '2027-01-01', notify: true, started: false, unanswered: 4, publicBodies: 1, total: 5 });
    expect(await resumo(regular)).toEqual([
      ['Hospital SINTETICO', 'sem_resposta', 2, 1, 0], ['Clube SINTETICO', 'sem_resposta', 0, 1, 0], ['Instituto SINTETICO', 'sem_resposta', 0, 0, 1],
      ['Mercado SINTETICO', 'sem_resposta', 0, 1, 0], ['Prefeitura SINTETICO', 'orgao_publico', 1, 0, 0],
    ]);
  });

  it('empresa na guia única ou sem configuração fiscal não é perguntada; nenhuma empresa lê os clientes da outra', async () => {
    for (const scope of [guiaUnica, semPerfil]) expect(await ler(scope)).toMatchObject({ notify: false, total: 0, items: [] });
    expect((await fonte().open(guiaUnica)).map((item) => item.name)).toEqual(['Escola SINTETICO']);
  });

  it('base que limita ou cai: a rotina para até o dia seguinte, ninguém fica marcado e nada vai para a trilha', async () => {
    for (const [code, consultasFeitas] of [['CNPJ_RATE_LIMITED', 1], ['CNPJ_PROVIDER_UNAVAILABLE', 3]] as const) {
      let consultas = 0;
      let eventos = 0;
      const { lookup, isDown } = watchLookup(async () => { consultas += 1; throw new CnpjLookupError(code, 'SINTETICO', 503); });
      const natureza = postgresBuyerNature(database, () => lookup, { record: async () => { eventos += 1; }, recordInTransaction: async () => { eventos += 1; } } as never);
      const job = createBuyersLookupJob(() => ({ source: fonte(), gates: productionReleaseGates, learn: (scope, id) => natureza.learn(scope, id), isDown }));
      expect(await job.run({ now: clock.now(), scope: regular, today: DEZEMBRO, checkpoint: async () => undefined } as unknown as FinanceJobContext)).toEqual({ processed: 0, failed: 1 });
      expect([consultas, eventos]).toEqual([consultasFeitas, 0]);
      expect(await ler(regular)).toMatchObject({ unanswered: 4, publicBodies: 1 });
    }
  });

  it('a consulta em lote responde sozinha o que a natureza decide, com trilha; sobra para a pessoa só o que ela não decide', async () => {
    const eventos: AuditEvent[] = [];
    const consultas: string[] = [];
    const trilha = { record: async () => { throw new Error('fora da transação'); }, recordInTransaction: async (_request: unknown, event: AuditEvent) => { eventos.push(event); } };
    const { lookup, isDown } = watchLookup(async (value) => { consultas.push(value); return { legalNature: NATUREZAS[value]!, address: { state: 'SP' } }; });
    const natureza = postgresBuyerNature(database, () => lookup, trilha as never);
    const job = createBuyersLookupJob(() => ({ source: fonte(), gates: productionReleaseGates, learn: (scope, id) => natureza.learn(scope, id), isDown }));
    const rodar = (scope: EstoqueScope) => job.run({ now: clock.now(), scope, today: DEZEMBRO, checkpoint: async () => undefined } as unknown as FinanceJobContext);

    expect(await rodar(regular)).toEqual({ processed: 2, failed: 0 });
    expect(consultas.sort()).toEqual(['11222333000181', '11444777000161', '12345678000195']);
    expect(eventos.map((event) => [nomes.get(event.recordId as string), event.actorKind, event.after]).sort()).toEqual([
      ['Hospital SINTETICO', 'system', { buyerType: 'municipio' }], ['Mercado SINTETICO', 'system', { buyerType: 'particular' }],
    ]);
    expect(await resumo(regular)).toEqual([
      ['Clube SINTETICO', 'sem_resposta', 0, 1, 0], ['Instituto SINTETICO', 'sem_resposta', 0, 0, 1], ['Hospital SINTETICO', 'orgao_publico', 2, 1, 0], ['Prefeitura SINTETICO', 'orgao_publico', 1, 0, 0],
    ]);
    // De novo: só pergunta por quem continua sem resposta, e não grava nada.
    expect(await rodar(regular)).toEqual({ processed: 0, failed: 0 });
    expect(consultas).toHaveLength(4);
    expect(eventos).toHaveLength(2);
    expect(await rodar(guiaUnica)).toEqual({ processed: 0, failed: 0 });
    expect(consultas).toHaveLength(4);
  });

  it('a pessoa responde no cadastro e o cliente sai da lista', async () => {
    const instituto = [...nomes].find(([, name]) => name === 'Instituto SINTETICO')![0];
    await database.withTenantScope(regular, (tx) => parties.update(tx, regular, instituto, { buyerType: 'particular' }, 'dono'));
    expect((await resumo(regular)).map(([name]) => name)).toEqual(['Clube SINTETICO', 'Hospital SINTETICO', 'Prefeitura SINTETICO']);
  });
});
