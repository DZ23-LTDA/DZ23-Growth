import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { normalizeError } from '../api/src/core/errors.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { dispatchFiscalOriginReaders } from '../api/src/fiscal/dce/index.js';
import { FiscalIssuanceService, manualFiscalOriginReader, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import {
  OriginFiscalService, PostgresFiscalOriginLinkRepository, postgresFiscalOriginSources, postgresOriginDraftDependencies, salesFiscalOriginReaders, withOriginDrafts,
} from '../api/src/fiscal/origins/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { ImportService, postgresImportBackend } from '../api/src/imports/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { createPostgresPosSalesBridge } from '../api/src/pos/pos-sales.bridge.js';
import { PosRepository } from '../api/src/pos/pos.repository.js';
import { SaleV2Service, postgresSaleV2Backend } from '../api/src/pos/sales-v2/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { REPORTS_LIBRARY } from '../api/src/reports/library/index.js';
import { businessToday } from '../shared/src/business-date.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { operationFor } from './helpers/fiscal-cenarios.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { maiorParada, pontosDeQueda, vigiarComandos } from './helpers/queda-no-meio.js';
import { gatesBeforeReform } from './helpers/trava-antes-da-reforma.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FiscalActorContext, FiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import type { FiscalOriginLinkRepository } from '../api/src/fiscal/origins/index.js';
import type { PosSaleV2Input, SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { PosActorContext } from '../api/src/pos/shifts/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * A conexão cai em CADA comando de uma venda, de uma nota e de um pagamento, e também com o COMMIT já feito e a resposta perdida. Em todos:
 *   - quem pediu recebe uma resposta em português, com código próprio e "tente de novo", sem nada do banco;
 *   - repetir com a mesma chave termina o trabalho, e ele existe uma vez só.
 * E as operações longas de verdade (importação, relatório, fechamento) cabem com folga nos limites; migração e cópia de segurança não os recebem.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const comBanco = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

/** Um sexagésimo do limite de fábrica (60 s): o que passa aqui tem sessenta vezes de folga. */
const PARADA_MS = 1_000;
const DONO: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

comBanco('queda no meio e operações longas, no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const usuario = decodeURIComponent(new URL(appUrl ?? 'postgresql://ninguem@localhost/x').username);
  const razao = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
  let database: DatabaseService;
  let sales: SaleV2Service<DatabaseTransaction>;
  let shifts: ShiftService<DatabaseTransaction>;
  let tenantId = '';
  let A: EstoqueScope;
  let produto = '';
  let terminal = '';
  let turno = '';
  const vendas: string[] = [];

  const caixa = (): SaleV2ActorContext => ({ scope: { ...A, businessUnitIds: [] }, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found', audit: async () => undefined });
  const caixaDoTurno = (): PosActorContext => ({ scope: { ...A, businessUnitIds: [] }, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found' });
  const venda = (): PosSaleV2Input => ({
    deviceId: randomUUID(), clientSaleId: randomUUID(), terminalId: terminal, shiftId: turno, items: [{ productId: produto, qtyMilli: 1_000, unitPriceCents: 1_000, discountCents: 0 }],
    discountCents: 0, payments: [{ method: 'dinheiro', amountCents: 1_000 }], changeCents: 0,
  });
  const contar = async (texto: string, valores: unknown[]): Promise<number> => {
    await adminCompanyScope(admin, A);
    return Number((await admin.query(`SELECT count(*)::int AS n FROM ${texto}`, valores)).rows[0].n);
  };

  /** Derruba em cada comando, um a um, até a operação passar inteira. Devolve quantos pontos foram provados. */
  async function emCadaComando<I>(novo: () => Promise<I>, fazer: (input: I) => Promise<unknown>, conferir: (input: I, ponto: string) => Promise<void>): Promise<number> {
    const modelo = await novo();
    const sem = vigiarComandos(usuario, null);
    try { await fazer(modelo); } finally { sem.parar(); }
    const comandos = [...sem.comandos()];
    const pontos = pontosDeQueda(comandos);
    for (const { comando, quando, texto } of pontos) {
      const ponto = `${quando} do comando ${comando} de ${comandos.length}: ${texto.replace(/\s+/gu, ' ').slice(0, 60)}`;
      const input = await novo();
      const queda = vigiarComandos(usuario, { comando, quando });
      const erro = await fazer(input).then(() => null, (falha: unknown) => falha).finally(() => queda.parar());
      expect(queda.houve(), `${ponto} (${queda.comandos().length} comandos; ${String(erro)})`).toBe(true);
      if (erro !== null) {
        const resposta = normalizeError(erro);
        expect([409, 503], `${ponto} -> ${resposta.code}`).toContain(resposta.statusCode);
        expect(resposta.message, ponto).toMatch(/de novo|novamente/u);
        expect(resposta.message, ponto).not.toMatch(/query|select|insert|connection|rollback/iu);
      }
      await fazer(input);
      await conferir(input, ponto);
    }
    return pontos.length;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl!, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '30000', DATABASE_IDLE_IN_TRANSACTION_TIMEOUT: String(PARADA_MS), DATABASE_LOCK_TIMEOUT: '5000',
    })));
    sales = new SaleV2Service(postgresSaleV2Backend(database), { tefRequired: false });
    shifts = new ShiftService(postgresShiftBackend(database));
    const criado = await createTenantWithCompanies(admin, 'queda', 1);
    tenantId = criado.tenantId;
    A = criado.scopes[0]!;
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    produto = await createCatalogProduct(admin, A, { name: 'Caneta', salePrice: '10.00', costPrice: '4.00' });
    await adminCompanyScope(admin, A);
    await admin.query("UPDATE public.catalog_items SET ncm = '96081000', origin = 0, unit = 'UN' WHERE id = $1", [produto]);
    await admin.query(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
      VALUES ($1, $2, true, 'Loja SINTETICA LTDA', '12345678000195', 'America/Sao_Paulo', 'teste:queda', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000')`, [A.tenantId, A.companyId]);
    terminal = randomUUID();
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, 'Terminal SINTETICO', $4, 'teste:queda', 'teste:queda')`, [terminal, A.tenantId, A.companyId, `Q-${terminal.slice(0, 6).toUpperCase()}`]);
    const estoque = new StockLedgerService(new PostgresStockLedgerRepository());
    await database.withTenantScope(A, async (tx) => {
      const local = await estoque.resolveDefaultSalesLocation(tx, A, 'estoquista-1', null);
      await estoque.post(tx, A, 'estoquista-1', [{
        kind: 'entry', productId: produto, locationId: local.id, lotId: null, qtyMilli: 1_000_000, valueCents: 400_000,
        origin: { kind: 'teste_queda', id: randomUUID(), lineId: produto }, effectKey: `queda-entrada:${randomUUID()}`, reason: 'Entrada SINTETICO',
      }]);
    });
    turno = (await shifts.open(caixaDoTurno(), { terminalId: terminal, initialAmountCents: 10_000, operator: 'Operador SINTETICO' }, `queda-abrir-${randomUUID()}`)).shift.id;
  }, 120_000);

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [A.companyId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it('venda: derrubada em cada comando, a repetição conclui e a venda, a baixa e o dinheiro existem uma vez', { timeout: 240_000 }, async () => {
    const pontos = await emCadaComando(async () => venda(), (input) => sales.finalize(caixa(), input), async (input, ponto) => {
      const gravada = await sales.finalize(caixa(), input);
      expect(gravada, ponto).toMatchObject({ replayed: true, totalCents: 1_000 });
      vendas.push(gravada.id);
      expect(await contar('public.pos_finalize_idempotency WHERE idempotency_key = $1', [`pos-v2:${input.deviceId}:${input.clientSaleId}`]), ponto).toBe(1);
      expect(await contar('public.inventory_stock_movements WHERE origin_id = $1', [gravada.id]), ponto).toBe(1);
      expect(await contar('public.pos_sale_payments WHERE sale_id = $1', [gravada.id]), ponto).toBe(1);
    });
    expect(pontos).toBeGreaterThan(20);
    // Nenhuma venda além das pedidas: a do modelo e uma por ponto.
    expect(await contar('public.pos_sales WHERE company_id = $1', [A.companyId])).toBe(pontos + 1);
  });

  it('pagamento: derrubado em cada comando, a repetição conclui e a baixa e o caixa existem uma vez', { timeout: 240_000 }, async () => {
    const ator = { actorId: 'teste:queda', access: 'system', via: 'api' } as const;
    const novo = async () => {
      const titulo = await database.withTenantScope(A, (tx) => razao.createDocument(tx, ator, A, {
        direction: 'receber', partyId: null, description: 'Conta SINTETICA', competenceDate: '2026-12-01', origin: 'manual', ownerId: 'teste:queda',
        allocations: [{ categoryId: defaultCategoryId(A, 'servicos'), costCenterId: null, amountCents: 500 }], installments: [{ dueDate: '2026-12-10', amountCents: 500 }], idempotencyKey: `queda-titulo-${randomUUID()}`,
      } as never));
      return { installmentId: titulo.installments[0]!.id, idempotencyKey: `queda-baixa-${randomUUID()}` };
    };
    const pontos = await emCadaComando(novo, (input) => database.withTenantScope(A, (tx) => razao.settle(tx, ator, A, {
      ...input, paidOn: businessToday(new Date()), bankAccountId: defaultBankAccountId(A), method: 'pix', principalCents: 500, fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual',
    } as never)), async (input, ponto) => {
      expect(await contar('public.fin_settlements WHERE installment_id = $1', [input.installmentId]), ponto).toBe(1);
      await adminCompanyScope(admin, A);
      const { rows } = await admin.query(`SELECT COALESCE(sum(e.amount_cents), 0)::int AS caixa FROM public.fin_ledger_entries AS e JOIN public.fin_settlements AS s ON s.id = e.settlement_id
        WHERE s.installment_id = $1 AND e.basis = 'caixa' AND e.bank_account_id IS NOT NULL`, [input.installmentId]);
      expect(Math.abs(rows[0].caixa), ponto).toBe(500);
    });
    expect(pontos).toBeGreaterThan(8);
  });

  it('nota: derrubada em cada comando, a repetição não emite duas vezes', { timeout: 240_000 }, async () => {
    const backend = postgresFiscalIssuanceBackend(database) as FiscalIssuanceBackend<unknown>;
    const origins = dispatchFiscalOriginReaders(salesFiscalOriginReaders(postgresFiscalOriginSources(database)), manualFiscalOriginReader());
    const clock = { now: () => new Date() };
    const drafts = { ...postgresOriginDraftDependencies(database, clock), operationRules: async () => [operationFor({ id: '0c5a0000-0000-4000-8000-00000000d3a1', documentType: 'nfce', name: 'Venda SINTETICO' })] };
    const composer = fakeComposer();
    const provider = new FakeFiscalProvider();
    let numero = 0;
    const porReferencia = new Map<string, number>();
    const provar = (reference: string, type: Parameters<typeof authorizedOutcome>[0]) => {
      if (!porReferencia.has(reference)) porReferencia.set(reference, (numero += 1));
      return authorizedOutcome(type, porReferencia.get(reference)!);
    };
    provider.issueScript = provar;
    provider.consultScript = provar;
    const issuance = new FiscalIssuanceService({ releaseGates: gatesBeforeReform, backend, origins, composer: withOriginDrafts(composer, drafts), calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(provider), quota: fakeQuota(), clock });
    const fiscal = new OriginFiscalService({ backend, origins, drafts, preview: { preview: async () => { throw new Error('prévia fora deste teste'); } }, issuance,
      links: new PostgresFiscalOriginLinkRepository() as unknown as FiscalOriginLinkRepository<unknown> });
    const quem: FiscalActorContext = { tenantId: A.tenantId, companyId: A.companyId, actorId: 'caixa-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    const [espelho, pdv] = [createPostgresPosSalesBridge(database), new PosRepository(database)];
    const novo = async () => {
      const { id } = await sales.finalize(caixa(), venda());
      await espelho.recordSale({ scope: A, sale: (await pdv.getSaleForSync(A, id))!, actorId: 'caixa-1', audit: async () => undefined });
      return { venda: id, idempotencyKey: `queda-nota-${randomUUID()}` };
    };
    const pontos = await emCadaComando(novo, (input) => fiscal.issue(quem, { kind: 'pdv', id: input.venda }, { type: 'nfce', previewHash: composer.previewHash(), idempotencyKey: input.idempotencyKey }),
      async (input, ponto) => {
        await adminCompanyScope(admin, A);
        const { rows } = await admin.query("SELECT id::text AS id, reference FROM public.fiscal_documents WHERE origin_kind = 'pdv' AND origin_id = $1", [input.venda]);
        expect(rows, ponto).toHaveLength(1);
        // Ao emissor, no máximo um pedido por referência: o que ficou em dúvida é consultado, nunca mandado de novo.
        expect(provider.issued.filter((pedido) => pedido.reference === rows[0].reference).length, ponto).toBeLessThanOrEqual(1);
        await issuance.refresh(quem, rows[0].id);
      });
    expect(pontos).toBeGreaterThan(15);
    expect(new Set(provider.issued.map((pedido) => pedido.reference)).size).toBe(provider.issued.length);
  });

  it('importação de 600 títulos, relatório sobre eles e fechamento do turno cabem no limite, com sessenta vezes de folga', { timeout: 240_000 }, async () => {
    const importacao = new ImportService(postgresImportBackend(database));
    const contexto = { scope: A, actorId: 'dono-1', access: DONO, audit: async () => undefined } as never;
    const linhas = Array.from({ length: 600 }, (_, indice) => `01/11/2026;20/12/2026;;${100 + indice},00;Vendas de produtos;Pedido ${indice + 1};;;;`);
    const planilha = Buffer.from(`${['Data de Competência;Data de Vencimento;Data de Pagamento;Valor;Categoria;Descrição;Cliente/Fornecedor;CNPJ/CPF Cliente/Fornecedor;Centro de custo;Observações', ...linhas].join('\r\n')}\r\n`, 'utf8');
    const importada = await maiorParada(usuario, async () => {
      const previa = await importacao.preview(contexto, { target: 'finance-titles', fileName: 'titulos.csv', content: planilha });
      expect(previa.counts).toMatchObject({ total: 600, valid: 600 });
      expect(await importacao.commit(contexto, previa.batchId, { duplicateMode: 'pular', idempotencyKey: `queda-importar-${randomUUID()}`, canUpdate: () => false })).toMatchObject({ status: 'concluida', created: 600 });
    });
    const agora = new Date();
    const escopo = reportScopeOf({ tenantId: A.tenantId, companyId: A.companyId, actorId: 'dono-1', access: DONO, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: agora });
    const relatorio = await maiorParada(usuario, () => Promise.all(['contas_do_periodo', 'vendas_do_caixa', 'dre_gerencial'].map((key) => runReport(
      REPORTS_LIBRARY.find((item) => item.key === key)!, escopo, { preset: 'personalizado', from: '2026-11-01', to: '2027-01-31' }, { executor: postgresReportReadExecutor(database), now: () => agora }))));
    const fechamento = await maiorParada(usuario, async () => {
      const previa = await shifts.closingPreview(caixaDoTurno(), turno);
      await shifts.close(caixaDoTurno(), turno, {
        informed: previa.lines.map((linha) => ({ method: linha.method, informedCents: linha.expectedCents ?? 0 })), previewHash: previa.previewHash, idempotencyKey: `queda-fechar-${randomUUID()}`,
      });
    });
    for (const medida of [importada, relatorio, fechamento]) {
      expect(medida.comandos).toBeGreaterThan(3);
      expect(medida.maiorMs).toBeLessThan(PARADA_MS);
    }
  });

  it('os limites são da conexão da aplicação, não do papel nem do banco: migração e cópia de segurança não os recebem', async () => {
    const limites = "SELECT pg_catalog.current_setting('idle_in_transaction_session_timeout') AS parada, pg_catalog.current_setting('lock_timeout') AS trava, pg_catalog.current_setting('statement_timeout') AS comando";
    expect((await admin.query(limites)).rows).toEqual([{ parada: '0', trava: '0', comando: '0' }]);
    expect((await database.withTenantScope(A, (tx) => tx.execute(sql.raw(limites)))).rows).toEqual([{ parada: '1s', trava: '5s', comando: '30s' }]);
    const { rows } = await admin.query(`SELECT s.setconfig::text AS config FROM pg_catalog.pg_db_role_setting AS s
      WHERE (s.setdatabase = 0 OR s.setdatabase = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())) AND s.setconfig::text ~ '(idle_in_transaction|lock_timeout|statement_timeout)'`);
    expect(rows).toEqual([]);
  });
});
