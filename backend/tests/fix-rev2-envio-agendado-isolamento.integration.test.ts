import { randomInt, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DatabaseAccessRepository } from '../api/src/access-control/access.repository.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { postgresReportReadExecutor, reportScopeOf } from '../api/src/reports/engine/index.js';
import { postgresReportExportBackend } from '../api/src/reports/export/export.repository.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { postgresRequesterAccess } from '../api/src/reports/export/requester-access.js';
import { REPORTS_LIBRARY } from '../api/src/reports/library/index.js';
import { ScheduledDeliveryRunner } from '../api/src/reports/schedules/delivery.job.js';
import { createReportEmailResolver } from '../api/src/reports/schedules/report-email.js';
import { readReportsEmailEnv } from '../api/src/reports/schedules/schedule-env.js';
import { postgresReportScheduleBackend } from '../api/src/reports/schedules/schedule.repository.js';
import { ReportScheduleService } from '../api/src/reports/schedules/schedule.service.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { startMessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';
import { lerEntradasDoZip, lerXlsx } from '../scripts/tabelas-fiscais/b2-xlsx.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { MessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-REV2 (lacuna de prova da segunda revisão da F6): isolamento do ENVIO AGENDADO de DRE, fluxo de caixa e vendas por canal, no Postgres
 * REAL (dz23_app, RLS forçado), entre duas empresas do MESMO inquilino (o caso mais difícil: só o filtro de empresa as separa).
 *
 *   - cada empresa tem o mesmo cenário, com nomes, ids e valores próprios (receita: A R$ 1.234,56; B R$ 9.876,54), em novembro de 2026;
 *   - para cada uma são agendados, autorizados e executados pela rotina os três relatórios, em CSV e em planilha (vendas também por cliente
 *     e por item, onde os nomes aparecem), para o dono e para uma pessoa ("ponte") que é dona nas DUAS empresas;
 *   - os arquivos gerados são abertos e lidos: o dinheiro da tabela é EXATAMENTE o da empresa, e nada da outra aparece em parte nenhuma do
 *     arquivo (na planilha, em todas as partes do ZIP), do e-mail (só simulador) nem do caminho do arquivo;
 *   - o mesmo detector, com as marcas da própria empresa, tem de acusar todo arquivo: se fosse cego, o teste reprovaria.
 * O e-mail não leva anexo, por desenho: leva o link para o arquivo dentro do DZ23. Dados SINTETICOS, apagados no fim.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const TZ = 'America/Sao_Paulo';
const DOMINGO = new Date('2026-12-20T15:00:00.000Z');
const SEGUNDA = new Date('2026-12-21T11:01:00.000Z');
const FORMATOS = ['csv', 'xlsx'] as const;
const PEDIDOS = [
  { nome: 'DRE', reportKey: 'dre_gerencial', filters: {} },
  { nome: 'Fluxo de caixa', reportKey: 'fluxo_caixa', filters: {} },
  { nome: 'Vendas por canal', reportKey: 'vendas', filters: { agruparPor: 'canal' } },
  { nome: 'Vendas por cliente', reportKey: 'vendas', filters: { agruparPor: 'cliente' } },
  { nome: 'Vendas por item', reportKey: 'vendas', filters: { agruparPor: 'item' } },
] as const;

type Empresa = {
  marca: string; receita: number; despesa: number; caixa: number; scope: EstoqueScope; dono: string;
  ids: { cliente: string; produto: string; conta: string };
};
const nova = (marca: string, receita: number, despesa: number, caixa: number): Empresa => ({
  marca, receita, despesa, caixa, scope: { tenantId: '', companyId: '' }, dono: randomUUID(), ids: { cliente: randomUUID(), produto: '', conta: '' },
});

/** Os valores do cenário, em centavos: receita, despesa, resultado (e saldo), caixa e total de vendas. */
const valoresDe = (empresa: Empresa): number[] => [empresa.receita, empresa.despesa, empresa.receita - empresa.despesa, empresa.caixa, empresa.receita + empresa.caixa];
/** O dinheiro (sem zeros e sem sinal) que a TABELA de cada relatório tem de mostrar, e só ele. */
const dinheiroEsperado = (empresa: Empresa, reportKey: string): number[] => (reportKey === 'vendas'
  ? [empresa.receita, empresa.caixa]
  : [empresa.receita, empresa.despesa, empresa.receita - empresa.despesa]).sort((left, right) => left - right);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
/** Números do texto só com os dígitos: "1.234,56", "1234,56" e "1234.56" viram 123456. */
const numeros = (texto: string): Set<string> => new Set((texto.replace(UUID, ' ').match(/\d[\d.,]*\d/gu) ?? []).map((item) => item.replace(/\D/gu, '')));
/** O que há de `empresa` no texto: nome, ids e valores. Vazio = nada dela. */
function achados(texto: string, empresa: Empresa): string[] {
  const presentes = numeros(texto);
  return [
    ...[empresa.marca, empresa.scope.companyId, empresa.dono, ...Object.values(empresa.ids)].filter((marca) => texto.toLowerCase().includes(marca.toLowerCase())),
    ...valoresDe(empresa).map(String).filter((valor) => presentes.has(valor)),
  ];
}

/** Uma linha de CSV (`;`, aspas dobradas) em células. */
const celulasCsv = (linha: string): string[] => [...linha.matchAll(/(?:^|;)(?:"((?:[^"]|"")*)"|([^;]*))/gu)].map((celula) => celula[1]?.replace(/""/gu, '"') ?? celula[2] ?? '');

/** Abre o arquivo: o texto inteiro (na planilha, todas as partes do ZIP) e a tabela do relatório, com o cabeçalho na primeira linha. */
function abrir(formato: string, corpo: Uint8Array): { texto: string; tabela: string[][] } {
  if (formato === 'csv') {
    const texto = Buffer.from(corpo).toString('utf8');
    const [, cabecalho, ...resto] = texto.split('\r\n').map(celulasCsv);
    return { texto, tabela: [cabecalho!, ...resto.filter((linha) => linha.length === cabecalho!.length)] };
  }
  const entradas = lerEntradasDoZip(Buffer.from(corpo));
  const linhas = lerXlsx(corpo).find((aba) => aba.nome === 'Relatório')!.linhas;
  const colunas = Object.keys(linhas[0]!.celulas);
  return {
    texto: [...entradas].map(([nome, ler]) => `${nome}\n${ler().toString('utf8')}`).join('\n'),
    tabela: linhas.map((linha) => colunas.map((coluna) => linha.celulas[coluna] ?? '')),
  };
}

/** Os valores em dinheiro da tabela (duas casas), sem zeros, sem sinal e sem as colunas de percentual. */
function dinheiroDaTabela(tabela: string[][]): number[] {
  const [cabecalho, ...linhas] = tabela as [string[], ...string[][]];
  const valores = linhas.flatMap((linha) => linha.filter((celula, coluna) => cabecalho[coluna] !== 'Sobre a receita bruta' && /^-?\d+[.,]\d{2}$/u.test(celula)));
  return [...new Set(valores.map((celula) => Number(celula.replace(/\D/gu, ''))))].filter((valor) => valor !== 0).sort((left, right) => left - right);
}

describeWithDatabase('FIX-REV2: envio agendado de DRE, fluxo de caixa e vendas isolado entre duas empresas, no Postgres real', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const A = nova('Girassol', 123_456, 23_411, 31_407);
  const B = nova('Turmalina', 987_654, 87_613, 64_219);
  const ponte = randomUUID();
  const objetos = new Map<string, Uint8Array>();
  const relogio = { agora: DOMINGO };
  let tenantId = '';
  let database: DatabaseService;
  let simulador: MessagesSimulator;
  let trail: AuditTrailService;

  async function semear(empresa: Empresa, numero: number): Promise<void> {
    const { scope, marca } = empresa;
    const cliente = `Cliente ${marca} SINTETICO`;
    const produto = `Produto ${marca}`;
    await admin.query('UPDATE public.companies SET name = $2 WHERE id::text = $1', [scope.companyId, `Empresa ${marca} SINTETICO`]);
    for (const [id, nome] of [[empresa.dono, `Dono ${marca}`], [ponte, 'Ponte']] as const) {
      await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, 'active') ON CONFLICT (id) DO NOTHING", [id, `fixrev2-${id}@exemplo.test`, `${nome} SINTETICO`]);
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'company_owner', 'active')",
        [randomUUID(), scope.tenantId, scope.companyId, id]);
    }
    empresa.ids.produto = await createCatalogProduct(admin, scope, { name: produto });
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer', 'supplier']::text[], $4, 'cnpj', $5, 'dono', 'teste:fixrev2', 'teste:fixrev2')`,
    [empresa.ids.cliente, scope.tenantId, scope.companyId, cliente, `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`]);

    // Financeiro (DRE e fluxo de caixa): uma receita e uma despesa de novembro, pagas em novembro na conta da empresa (saldo inicial zero).
    const setup = new DrizzleFinanceSetupRepository();
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    const ator: FinanceActor = { actorId: empresa.dono, access: 'system', via: 'api' };
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    empresa.ids.conta = (await database.withTenantScope(scope, (tx) => setup.saveBankAccount(tx, scope,
      { name: `Conta ${marca} SINTETICO`, kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 0 }, empresa.dono))).id;
    for (const titulo of [
      { direction: 'receber', categoria: 'servicos', cents: empresa.receita, dia: '2026-11-10' },
      { direction: 'pagar', categoria: 'aluguel', cents: empresa.despesa, dia: '2026-11-12' },
    ] as const) {
      await database.withTenantScope(scope, (tx) => ledger.createDocument(tx, ator, scope, {
        direction: titulo.direction, partyId: empresa.ids.cliente, description: `Título ${marca} SINTETICO`, competenceDate: '2026-11-01', origin: 'manual', ownerId: empresa.dono,
        allocations: [{ categoryId: defaultCategoryId(scope, titulo.categoria), amountCents: titulo.cents }], installments: [{ dueDate: titulo.dia, amountCents: titulo.cents }],
        settleNow: { paidOn: titulo.dia, bankAccountId: empresa.ids.conta, method: 'pix' }, idempotencyKey: `fixrev2-${randomUUID()}`,
      }));
    }

    // Vendas: uma no canal Vendas e uma no caixa, com o espelho que a ponte do PDV grava em Vendas.
    const vendas = new DrizzleSalesRepository(database);
    for (const [indice, venda] of [{ cents: empresa.receita, origin: 'manual' }, { cents: empresa.caixa, origin: 'pdv' }].entries()) {
      await database.withTenantScope(scope, (tx) => vendas.create(tx, scope, {
        kind: 'venda', number: numero + indice, status: 'confirmada', partyId: empresa.ids.cliente, ownerId: empresa.dono, issueDate: '2026-11-06', origin: venda.origin,
        items: [{ itemId: empresa.ids.produto, description: produto, quantity: '1', unitPriceCents: venda.cents }],
      } as unknown as SalesDocumentDraft, 'teste:fixrev2'));
    }
    const [terminal, turno, venda] = [randomUUID(), randomUUID(), randomUUID()];
    const reais = (empresa.caixa / 100).toFixed(2);
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, $4, $5, 'teste:fixrev2', 'teste:fixrev2')`, [terminal, scope.tenantId, scope.companyId, `Caixa ${marca} SINTETICO`, `FR2-${numero}`]);
    await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
      VALUES ($1, $2, $3, NULL, $4, $5, 'fechado', 0, 0, '2026-11-06T11:00:00Z', $6)`, [turno, scope.tenantId, scope.companyId, terminal, `Operador ${marca} SINTETICO`, empresa.dono]);
    await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, vendor, discount, subtotal, total, status, discount_cents, subtotal_cents, total_cents,
        change_cents, created_at, created_by) VALUES ($1, $2, $3, NULL, $4, $5, NULL, 0, $6, $6, 'concluida', 0, $7, $7, 0, '2026-11-06T15:00:00Z', 'teste:fixrev2')`,
    [venda, scope.tenantId, scope.companyId, turno, terminal, reais, empresa.caixa]);
    await admin.query(`INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, quantity, unit_price, unit_price_cents, discount, discount_cents)
      VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, 0, 0)`, [randomUUID(), scope.tenantId, scope.companyId, venda, empresa.ids.produto, `${produto} SINTETICO`, reais, empresa.caixa]);
    await admin.query(`INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount, amount_cents) VALUES ($1, $2, $3, $4, 'dinheiro', $5, $6)`,
      [randomUUID(), scope.tenantId, scope.companyId, venda, reais, empresa.caixa]);
  }

  beforeAll(async () => {
    await admin.connect();
    simulador = await startMessagesSimulator();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const criado = await createTenantWithCompanies(admin, 'fix-rev2', 2);
    tenantId = criado.tenantId;
    [A.scope, B.scope] = criado.scopes as [EstoqueScope, EstoqueScope];
    await semear(A, 7101);
    await semear(B, 7201);
  }, 180_000);

  afterAll(async () => {
    if (tenantId) {
      const soInsercao = ['report_delivery_reservations', 'report_deliveries', 'report_schedule_events', 'report_schedule_recipients'];
      await admin.query('BEGIN');
      for (const tabela of soInsercao) await admin.query(`ALTER TABLE public.${tabela} DISABLE TRIGGER USER`);
      for (const { scope } of [A, B]) {
        await adminCompanyScope(admin, scope, true);
        for (const tabela of [...soInsercao, 'report_schedules', 'report_exports']) await admin.query(`DELETE FROM public.${tabela} WHERE tenant_id = $1 AND company_id = $2`, [tenantId, scope.companyId]);
      }
      for (const tabela of soInsercao) await admin.query(`ALTER TABLE public.${tabela} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
      await admin.query('DELETE FROM public.company_memberships WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.users WHERE id = ANY($1::uuid[])', [[A.dono, B.dono, ponte]]);
      await cleanupEstoqueTenant(admin, tenantId, [A.scope.companyId, B.scope.companyId]);
    }
    await database?.shutdown();
    await simulador?.close();
    await admin.end();
  }, 120_000);

  it('cada empresa recebe só os seus valores, nos arquivos (CSV e planilha) e no e-mail, e nada da outra', async () => {
    // As marcas das duas empresas não se confundem (senão o detector acusaria à toa ou ficaria cego).
    expect(valoresDe(A).filter((valor) => valoresDe(B).includes(valor))).toEqual([]);
    const audit = { sink: trail, request: { id: 'req-fix-rev2' } };
    const exportsBackend = postgresReportExportBackend(database);
    const requesterAccess = postgresRequesterAccess(exportsBackend, new AccessService(new DatabaseAccessRepository(database)));
    const backend = postgresReportScheduleBackend(database);
    const executor = postgresReportReadExecutor(database);
    const reports = REPORTS_LIBRARY;
    const envios = new ReportScheduleService<unknown>({ backend, reports, requesterAccess, clock: () => relogio.agora });

    for (const empresa of [A, B]) {
      const ctx = {
        audit, scope: reportScopeOf({ ...empresa.scope, actorId: empresa.dono, memberBusinessUnitIds: [], timeZone: TZ, now: relogio.agora,
          access: { profileId: 'preset:dono', profileName: PRESET_PROFILES.dono.name, isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } }),
      };
      for (const pedido of PEDIDOS) {
        for (const format of FORMATOS) {
          const { schedule } = await envios.create(ctx, {
            name: `${pedido.nome} ${format} ${empresa.marca}`, source: { kind: 'biblioteca', reportKey: pedido.reportKey }, format, filters: { preset: 'mes_anterior', ...pedido.filters },
            frequency: 'semanal', weekday: 1, localTime: '08:00', recipients: [empresa.dono, ponte],
          });
          const { previewHash } = await envios.authorizationPreview(ctx, schedule.id);
          await envios.authorize(ctx, schedule.id, { previewHash });
        }
      }
    }

    relogio.agora = SEGUNDA;
    const rotina = new ScheduledDeliveryRunner<unknown>({
      backend, reports, requesterAccess, publicBaseUrl: 'http://localhost:5173', clock: () => relogio.agora,
      exports: new ReportExportService<unknown>({
        backend: exportsBackend, executor, reports, clock: () => relogio.agora,
        storage: { async putObject(input) { objetos.set(input.key, input.body); }, async deleteObject(key) { objetos.delete(key); }, async createSignedDownloadUrl(input) { return `https://x.test/${input.key}`; } },
      }),
      email: createReportEmailResolver({ env: readReportsEmailEnv({ NODE_ENV: 'test', REPORTS_EMAIL_PROVIDER: 'simulador', MESSAGES_SIMULATOR_URL: simulador.url }) }),
    });

    const porEmpresa = PEDIDOS.length * FORMATOS.length * 2;
    for (const [empresa, outra] of [[A, B], [B, A]] as const) {
      const antes = simulador.requests.length;
      const rodada = await rotina.run({ scope: { ...empresa.scope, timeZone: TZ }, now: relogio.agora, audit });
      expect(rodada).toEqual({ sent: porEmpresa, skipped: 0, failed: 0, uncertain: 0, deferred: 0, suspended: 0, codes: [] });

      await adminCompanyScope(admin, empresa.scope);
      const { rows: entregas } = await admin.query<{ envio: string; pessoa: string; exportacao: string; objeto: string; formato: string; relatorio: string }>(`SELECT s.name AS envio, d.recipient_user_id AS pessoa,
          e.id::text AS exportacao, e.storage_key AS objeto, e.format AS formato, e.report_key AS relatorio
        FROM public.report_deliveries d JOIN public.report_exports e ON e.id = d.export_id JOIN public.report_schedules s ON s.id = d.schedule_id
        WHERE d.tenant_id = $1 AND d.company_id = $2 AND d.status = 'enviada' ORDER BY s.name, d.recipient_user_id`, [tenantId, empresa.scope.companyId]);
      expect(entregas).toHaveLength(porEmpresa);
      for (const pessoa of [empresa.dono, ponte]) expect(entregas.filter((entrega) => entrega.pessoa === pessoa)).toHaveLength(porEmpresa / 2);

      for (const entrega of entregas) {
        const { texto, tabela } = abrir(entrega.formato, objetos.get(entrega.objeto)!);
        const onde = `${empresa.marca}: ${entrega.envio}`;
        expect(achados(`${entrega.objeto}\n${texto}`, outra), `${onde}: marca da outra empresa no arquivo`).toEqual([]);
        expect(dinheiroDaTabela(tabela), `${onde}: dinheiro da tabela`).toEqual(dinheiroEsperado(empresa, entrega.relatorio));
        // O detector enxerga este arquivo: com as marcas da própria empresa ele acusa (o mesmo arquivo entregue à outra reprovaria).
        expect(achados(texto, empresa), `${onde}: detector`).toEqual(expect.arrayContaining(dinheiroEsperado(empresa, entrega.relatorio).map(String)));
        if (/por (cliente|item)/u.test(entrega.envio)) expect(texto, onde).toContain(entrega.envio.includes('cliente') ? `Cliente ${empresa.marca} SINTETICO` : `Produto ${empresa.marca} SINTETICO`);
      }

      const emails = simulador.requests.slice(antes).filter((pedido) => pedido.path === '/emails').map((pedido) => JSON.stringify(pedido.json));
      expect(emails).toHaveLength(porEmpresa);
      for (const entrega of entregas) {
        const email = emails.filter((corpo) => corpo.includes(entrega.exportacao));
        expect(email, `${entrega.envio}: um e-mail com o link deste arquivo`).toHaveLength(1);
        expect(email[0]).toContain(`fixrev2-${entrega.pessoa}@exemplo.test`);
        expect(email[0]).toContain(entrega.envio);
      }
      for (const email of emails) {
        expect(achados(email, outra), 'marca da outra empresa no e-mail').toEqual([]);
        // Por desenho, nenhum valor vai no corpo.
        expect(valoresDe(empresa).map(String).filter((valor) => numeros(email).has(valor))).toEqual([]);
      }
    }
  }, 240_000);
});
