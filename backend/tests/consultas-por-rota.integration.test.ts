import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { buildApp } from '../api/src/app.js';
import { BillingRepositoryFactory, createBillingPlanFeatures } from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { RedisService } from '../api/src/redis/index.js';
import { REPORTS_LIBRARY } from '../api/src/reports/library/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { StorageService } from '../api/src/storage/index.js';
import { businessToday } from '../shared/src/business-date.js';
import { ensureBillingPlansAsMigrator } from './helpers/billing-plans-migrator.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { ObjectStorageClient, SignedUrlService } from '../api/src/storage/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * Consultas por rota: cada rota de leitura (lista e detalhe) responde a duas empresas iguais, uma com 1 registro de cada tipo e outra com 30
 * (e 30 linhas no registro aberto em detalhe). O número de consultas ao banco não pode crescer com os registros, nem passar do limite gravado
 * em `consultas-por-rota.json`.
 *
 *   limites:       rota → máximo de consultas de um pedido (o medido, com até 2 de folga; o que o app pergunta de tempo em tempo não conta);
 *   excecoes:      rota que cresce → máximo com 30 registros e o motivo;
 *   semMedida:     rotas em que os registros deste cenário não aparecem, com o motivo (o limite vale assim mesmo quando ela responde);
 *   repetidas:     rota que repete a MESMA consulta mais de 3 vezes num pedido, com qualquer número de registros → máximo e motivo;
 *   listasAbertas: rotas que leem uma linha por registro sem LIMIT, com o motivo de a lista ser curta ou precisar vir inteira.
 *
 * Além do total, conta cada consulta pelo texto: nenhuma pode sair 2 vezes a mais por haver mais registros (a folga do total não esconde a
 * repetição curta).
 *
 * CONSULTAS_PARTE=1/3 mede um terço das rotas (1, 2 e 3 juntas medem todas); sem ela, mede todas.
 * As rotas saem do inventário de acesso: rota nova sem medida e sem motivo reprova. Medir de novo: CONSULTAS_MEDIDAS=<arquivo> grava as medidas.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const MUITOS = 30;
/** O mesmo pedido varia até 2 consultas, para mais e para menos, com 1 ou com 30 registros; a repetição por registro soma dezenas. */
const FOLGA = 2;
/** Por texto: a renovação do que o app guarda repete uma consulta no máximo uma vez. */
const FOLGA_DO_TEXTO = 1;
const MESMA_CONSULTA_MAX = 3;
const [PARTE, PARTES] = (process.env.CONSULTAS_PARTE ?? '1/1').split('/').map(Number) as [number, number];

type ComMotivo = { motivo: string; rotas: string[] };
type Arquivo = { limites: Record<string, number>; excecoes: Record<string, { maximo: number; motivo: string }>; repetidas: Record<string, { maximo: number; motivo: string }>; semMedida: ComMotivo[]; listasAbertas: ComMotivo[] };
const arquivo = JSON.parse(readFileSync(new URL('./consultas-por-rota.json', import.meta.url), 'utf8')) as Arquivo;
const rotasDe = (grupos: readonly ComMotivo[]) => new Set(grupos.flatMap(({ rotas }) => rotas));
const semMedida = rotasDe(arquivo.semMedida);
const listasAbertas = rotasDe(arquivo.listasAbertas);

type Medida = { status: number; consultas: number; itens: number; textos: string[]; abertas: string[] };
type Consulta = { texto: string; linhas: number };
type Empresa = { escopo: EstoqueScope; quantos: number; token: string; ids: Record<string, string> };

/** Os direitos do perfil de quem pede: uma linha por área do sistema, lidas em todo pedido. Não crescem com a empresa. */
const DIREITOS = 'FROM public.access_profile_grants WHERE profile_id';

/** CNPJ sintético com dígitos certos. */
function cnpjDe(i: number): string {
  let base = `99${String(i).padStart(6, '0')}0001`;
  for (const pesos of [[5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2], [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]]) {
    const resto = pesos.reduce((soma, peso, posicao) => soma + peso * Number(base[posicao]), 0) % 11;
    base += String(resto < 2 ? 0 : 11 - resto);
  }
  return base;
}

/**
 * O que o app pergunta ao banco de tempo em tempo, para todos, no primeiro pedido que passar: não é da rota. Consulta → de quanto em quanto
 * tempo. Desconta só o que cabe na duração do pedido; a que sair a mais continua contando.
 */
const DE_TEMPO_EM_TEMPO: Readonly<Record<string, number>> = {
  'select 1': 1_000,
  'SELECT public.second_factor_enforced_since() AS since': 60_000,
};
function soDaRota(feitas: readonly Consulta[], duracaoMs: number): Consulta[] {
  const descontadas = new Map<string, number>();
  return feitas.filter(({ texto }) => {
    const prazo = DE_TEMPO_EM_TEMPO[texto];
    const vezes = (descontadas.get(texto) ?? 0) + 1;
    descontadas.set(texto, vezes);
    return prazo === undefined || vezes > 1 + Math.floor(duracaoMs / prazo);
  });
}

/** Quantas vezes cada consulta saiu. A abertura da transação e o escopo da empresa saem uma vez por transação e ficam no total. */
function porTexto(textos: readonly string[]): Map<string, number> {
  const vezes = new Map<string, number>();
  for (const texto of textos) if (!/^(begin|commit|rollback|savepoint|release|set )|set_config\(/iu.test(texto)) vezes.set(texto, (vezes.get(texto) ?? 0) + 1);
  return vezes;
}
/** A consulta que mais cresceu de uma empresa para a outra. */
function maisCresceu(menor: Medida, maior: Medida): { texto: string; de: number; para: number } {
  const antes = porTexto(menor.textos);
  return [...porTexto(maior.textos)].map(([texto, para]) => ({ texto, de: antes.get(texto) ?? 0, para })).sort((a, b) => (b.para - b.de) - (a.para - a.de))[0] ?? { texto: '', de: 0, para: 0 };
}
/** A maior lista da resposta: quantos registros a rota devolveu. */
function maiorLista(valor: unknown): number {
  if (Array.isArray(valor)) return Math.max(valor.length, ...valor.map(maiorLista));
  return valor !== null && typeof valor === 'object' ? Math.max(0, ...Object.values(valor).map(maiorLista)) : 0;
}
/** O id do primeiro registro de uma lista. */
function primeiroId(valor: unknown): string | null {
  if (Array.isArray(valor)) return valor.length > 0 && typeof (valor[0] as { id?: unknown })?.id === 'string' ? (valor[0] as { id: string }).id : null;
  if (valor === null || typeof valor !== 'object') return null;
  for (const dentro of Object.values(valor)) {
    const id = primeiroId(dentro);
    if (id) return id;
  }
  return null;
}

describeWithDatabase('consultas ao banco por rota', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const hoje = businessToday(new Date());
  const sha = (texto: string) => createHash('sha256').update(texto).digest('hex');
  const arquivos = {
    connect: async () => undefined, disconnect: async () => undefined, bucketExists: async () => true, putObject: async () => undefined,
    getObject: async (_bucket: string, key: string) => ({ key, body: new Uint8Array() }), deleteObject: async () => undefined, listObjects: async () => [],
    createSignedUploadUrl: async () => 'https://armazenamento.sintetico.test/envio', createSignedDownloadUrl: async () => 'https://armazenamento.sintetico.test/baixa',
  } as unknown as ObjectStorageClient & SignedUrlService;
  let database: DatabaseService;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let uma: Empresa;
  let cheia: Empresa;
  let numero = 0;
  const original = Client.prototype.query;
  let gravando: Consulta[] | null = null;

  async function inserir(empresa: Empresa, tabela: string, campos: Record<string, unknown>, comId = true): Promise<string> {
    const linha: Record<string, unknown> = { ...(comId ? { id: randomUUID() } : {}), tenant_id: empresa.escopo.tenantId, company_id: empresa.escopo.companyId, ...campos };
    await adminCompanyScope(admin, empresa.escopo);
    await admin.query(`INSERT INTO public.${tabela} (${Object.keys(linha).map((nome) => `"${nome}"`).join(', ')}) VALUES (${Object.keys(linha).map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(linha));
    return String(linha.id ?? '');
  }

  /** `quantos` registros de cada tipo, cada um com pessoa, produto, vendedor e dono próprios; o primeiro tem `quantos` linhas. */
  async function semear(empresa: Empresa): Promise<void> {
    const { escopo, quantos, ids } = empresa;
    const { tenantId, companyId } = escopo;
    const cada = <T>(fazer: (i: number) => Promise<T>, total = quantos) => Array.from({ length: total }).reduce<Promise<T[]>>(
      async (antes, _vazio, i) => [...await antes, await fazer(i)], Promise.resolve([]));
    const no = <T>(fazer: Parameters<typeof database.withTenantScope<T>>[1]) => database.withTenantScope(escopo, fazer);
    const teste = { created_by: 'teste:consultas' };

    await admin.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, companyId]);
    await no((tx) => provisionFinanceDefaults(tx, escopo));
    const perfil = (await admin.query<{ id: string }>("SELECT id::text AS id FROM public.access_profiles WHERE tenant_id = $1 AND company_id = $2 AND preset_key = 'dono'", [tenantId, companyId])).rows[0]!.id;
    const pessoas = await cada(async (i) => {
      const id = randomUUID();
      await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [id, `consultas-${id}@exemplo.test`, `Pessoa SINTETICA ${i}`]);
      await adminCompanyScope(admin, escopo);
      await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'active')", [randomUUID(), tenantId, id, i === 0 ? 'tenant_owner' : 'operator']);
      await inserir(empresa, 'company_memberships', { user_id: id, role: i === 0 ? 'company_owner' : 'manager', status: 'active', access_profile_id: perfil });
      return id;
    });
    const dono = pessoas[0]!;
    const agora = Math.floor(Date.now() / 1_000);
    empresa.token = await new SignJWT({ tenantId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [escopo] })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(dono).setIssuedAt(agora).setExpirationTime(agora + 7_200)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));

    const clientes = await cada((i) => inserir(empresa, 'parties', { kind: 'pj', roles: ['customer', 'supplier'], name: `Cliente SINTETICO ${i}`, document_kind: 'cnpj',
      document_value: `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`, owner_id: pessoas[i]!, ...teste, updated_by: 'teste:consultas' }));
    await cada((i) => inserir(empresa, 'party_addresses', { party_id: clientes[0], kind: 'entrega', street: 'Rua SINTETICA', position: i, ...teste, updated_by: 'teste:consultas' }));
    const produtos = await cada((i) => createCatalogProduct(admin, escopo, { name: `Produto SINTETICO ${i}`, salePrice: '10.00' }));
    const servicos = await cada((i) => createCatalogProduct(admin, escopo, { name: `Serviço SINTETICO ${i}`, type: 'servico' }));
    const vendedores = await cada((i) => inserir(empresa, 'salespeople', { name: `Vendedor SINTETICO ${i}`, ...teste }));
    const tabelas = await cada((i) => inserir(empresa, 'price_lists', { name: `Tabela SINTETICA ${i}`, kind: 'fixa', ...teste }));
    await cada((i) => inserir(empresa, 'price_list_items', { price_list_id: tabelas[0], item_id: produtos[i], price: '9.00', ...teste }));
    await cada((i) => inserir(empresa, 'commission_rules', { scope: 'geral', salesperson_id: vendedores[i], percent_bp: 500, ...teste }));

    const vendas = new DrizzleSalesRepository(database);
    const documento = (kind: 'orcamento' | 'pedido' | 'venda', status: string, origin = 'manual') => cada(async (i) => (await no((tx) => vendas.create(tx, escopo, {
      kind, number: (numero += 1), status, partyId: clientes[i]!, ownerId: pessoas[i]!, salespersonId: vendedores[i]!, issueDate: hoje, origin,
      ...(kind === 'orcamento' ? { validUntil: '2099-12-31' } : {}),
      items: produtos.slice(0, i === 0 ? quantos : 1).map((itemId) => ({ itemId, description: 'Item SINTETICO', quantity: '1', unitPriceCents: 1_000 })),
      installments: [{ number: 1, dueDate: hoje, amountCents: (i === 0 ? quantos : 1) * 1_000, method: 'pix' }],
    } as unknown as SalesDocumentDraft, 'teste:consultas'))).id);
    await documento('orcamento', 'enviado');
    await documento('pedido', 'aberto');
    const vendidas = await documento('venda', 'confirmada');
    ids.orcamentoDoCaixa = (await documento('orcamento', 'enviado', 'pdv'))[0]!;
    ids.venda = vendidas[0]!;

    const razao = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    const ator = { actorId: dono, access: 'system', via: 'api' } as const;
    const cadastro = new DrizzleFinanceSetupRepository();
    const contas = await cada(async (i) => (await no((tx) => cadastro.saveBankAccount(tx, escopo, { name: `Conta SINTETICA ${i}`, kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 0 }, 'teste:consultas'))).id);
    const centros = await cada(async (i) => (await no((tx) => cadastro.saveCostCenter(tx, escopo, { name: `Centro SINTETICO ${i}` }, 'teste:consultas'))).id);
    const titulo = (direction: 'receber' | 'pagar', i: number, parcelas = 1, venda?: string) => no((tx) => razao.createDocument(tx, venda ? { ...ator, via: 'venda' } : ator, escopo, {
      direction, partyId: clientes[i]!, description: `Título SINTETICO ${i}`, competenceDate: hoje, ...(venda ? { origin: 'venda', originRef: venda } as const : { origin: 'manual' } as const), ownerId: pessoas[i]!,
      allocations: [{ categoryId: defaultCategoryId(escopo, direction === 'receber' ? 'servicos' : 'aluguel'), costCenterId: centros[i]!, amountCents: 1_000 * parcelas }],
      installments: Array.from({ length: parcelas }, () => ({ dueDate: hoje, amountCents: 1_000 })), idempotencyKey: `consultas-${randomUUID()}` }));
    const receber = await cada((i) => titulo('receber', i, i === 0 ? quantos : 1, vendidas[i]!));
    const pagar = await cada((i) => titulo('pagar', i));
    const pagos = await cada((i) => titulo('receber', i));
    await cada((i) => no((tx) => razao.settle(tx, ator, escopo, { installmentId: pagos[i]!.installments[0]!.id, paidOn: hoje, bankAccountId: contas[0]!, method: 'pix', source: 'manual', idempotencyKey: `consultas-${randomUUID()}` })));
    Object.assign(ids, { documento: receber[0]!.document.id, conta: contas[0]!, cliente: clientes[0]! });
    await cada((i) => inserir(empresa, 'sales_receivable_links', { sale_id: vendidas[i], installment: 1, fin_installment_id: receber[i]!.installments[0]!.id, effect_key: `venda:${vendidas[i]}:1`, ...teste }, false));
    await cada((i) => inserir(empresa, 'commission_entries', { sale_id: vendidas[i], sale_number: i + 1, sale_issue_date: hoje, sale_item_id: randomUUID(), item_id: produtos[0], salesperson_id: vendedores[i],
      kind: 'comissao', base_mode: 'recebimento', base: '10.00', percent_bp: 500, amount: '0.50', owner_id: pessoas[i] }));
    const extratos = await cada(() => inserir(empresa, 'fin_statement_imports', { bank_account_id: contas[0], source: 'open_finance', period_from: hoje, period_to: hoje, total_lines: 1, new_lines: 1, duplicate_lines: 0, ...teste }));
    await cada((i) => inserir(empresa, 'fin_bank_transactions', { bank_account_id: contas[0], import_id: extratos[i], posted_on: hoje, amount_cents: 1_000 + i, description: `Linha SINTETICA ${i}`, dedupe_key: `hash:${sha(`${companyId}:${i}`)}`, ...teste }));
    const lotes = await cada((i) => inserir(empresa, 'fin_payment_batches', { number: i + 1, bank_account_id: contas[i], scheduled_for: '2099-01-05', status: 'rascunho', total_cents: 1_000 * (i === 0 ? quantos : 1),
      items_count: i === 0 ? quantos : 1, items_hash: sha(`lote${i}`), required_approvals: 1, items_updated_by: pessoas[i], idempotency_key: `consultas-lote-${randomUUID()}`, ...teste, created_by: pessoas[i] }));
    await cada((i) => inserir(empresa, 'fin_payment_batch_items', { batch_id: lotes[0], line: i + 1, installment_id: pagar[i]!.installments[0]!.id, amount_cents: 1_000, method: 'pix_chave', target: 'chave-sintetica', ...teste }));
    await cada((i) => inserir(empresa, 'fin_dda_boletos', { provider: 'parceiro_teste', provider_boleto_id: `boleto-${i}`, beneficiary_name: `Cliente SINTETICO ${i}`, beneficiary_document: '', amount_cents: 1_000,
      due_date: hoje, linha_digitavel: '', linha_valida: false, ...teste }));
    await cada(async (i) => {
      const cobranca = await inserir(empresa, 'fin_charges', { installment_id: receber[i]!.installments[0]!.id, kind: 'pix', provider: 'parceiro_teste', status: 'criando', simulated: true,
      amount_cents: 1_000, description: `Cobrança SINTETICA ${i}`, terms: '{}', payer: '{}', public_token_hash: sha(randomUUID()), idempotency_key: `consultas-${randomUUID()}`, ...teste });
      await admin.query("UPDATE public.fin_charges SET status = 'ativa', provider_charge_id = $2 WHERE id = $1", [cobranca, `cobranca-${cobranca}`]);
    });
    await cada((i) => inserir(empresa, 'credit_checks', { party_id: clientes[0], provider: 'simulador', protocol: `protocolo-${i}`, checked_at: new Date(), risk_band: 'baixo', negative_count: 0, negative_total: 0, protest_count: 0,
      protest_total: 0, recommendation: 'aprovar', requested_by: pessoas[i], idempotency_key: `consultas-${randomUUID()}`, ...teste, updated_by: 'teste:consultas' }));

    const estoque = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => hoje });
    ids.deposito = (await no((tx) => estoque.resolveDefaultSalesLocation(tx, escopo, 'teste:consultas', null))).id;
    await cada((i) => no((tx) => estoque.post(tx, escopo, 'teste:consultas', [{ kind: 'entry', productId: produtos[i]!, locationId: ids.deposito!, qtyMilli: 5_000, valueCents: 2_000,
      origin: { kind: 'teste', id: randomUUID() }, lotId: null, effectKey: `consultas:${randomUUID()}`, reason: 'Entrada SINTETICA' }])));
    const pedidos = await cada((i) => inserir(empresa, 'purchase_orders', { number: `PC-${String(i + 1).padStart(6, '0')}`, sequence_number: i + 1, status: 'rascunho', supplier_party_id: clientes[i], location_id: ids.deposito,
      payment_terms: '[{"days":30,"percentPpm":1000000}]', goods_cents: 1_000, total_cents: 1_000, idempotency_key: `consultas-${randomUUID()}`, request_fingerprint: sha(randomUUID()), version: 1, ...teste, created_by: pessoas[i] }));
    await cada((i) => inserir(empresa, 'purchase_order_lines', { order_id: pedidos[0], line_no: i + 1, product_id: produtos[i], description: 'Insumo SINTETICO', qty: 1, purchase_unit: 'UN', conversion_factor: 1, unit_price_cents: 1_000, line_total_cents: 1_000, ...teste }));
    const cotacoes = await cada(() => inserir(empresa, 'purchase_quotations', { due_on: '2099-01-05', idempotency_key: `consultas-${randomUUID()}`, request_fingerprint: sha(randomUUID()), ...teste }));
    await cada((i) => inserir(empresa, 'purchase_quotation_items', { quotation_id: cotacoes[0], line_no: i + 1, product_id: produtos[i], qty: 1, ...teste }, false));
    const ordens = await cada((i) => inserir(empresa, 'service_orders', { number: `OS-${String(i + 1).padStart(6, '0')}`, sequence_number: i + 1, customer_party_id: clientes[i], reported_issue: 'Defeito SINTETICO', technician_member_id: pessoas[i], ...teste, created_by: pessoas[i] }));
    await cada((i) => inserir(empresa, 'service_order_items', { service_order_id: ordens[0], position: i, kind: 'servico', product_id: servicos[i], description: 'Serviço SINTETICO', qty: 1, unit_price_cents: 0, total_cents: 0, ...teste }));
    await cada((i) => inserir(empresa, 'appointments', { professional_member_id: pessoas[i], starts_at: `${hoje}T12:00:00Z`, ends_at: `${hoje}T13:00:00Z`, title: `Horário SINTETICO ${i}`, customer_party_id: clientes[i], ...teste }));
    Object.assign(ids, { lote: lotes[0]!, pedidoDeCompra: pedidos[0]!, cotacao: cotacoes[0]!, ordem: ordens[0]!, tabelaDePreco: tabelas[0]! });

    const contratos = await cada((i) => inserir(empresa, 'sales_contracts', { number: i + 1, party_id: clientes[i], status: 'ativo', billing_frequency: 'mensal', billing_day: 10, start_date: '2026-01-01', end_mode: 'sem_fim', payment_method: 'pix',
      activated_at: '2026-01-01T12:00:00Z', owner_id: pessoas[i], ...teste, updated_by: 'teste:consultas' }));
    await cada((i) => inserir(empresa, 'sales_contract_items', { contract_id: contratos[i], line_number: 1, item_id: servicos[i], description: 'Mensalidade SINTETICA', quantity: 1, unit_price: '10.00' }, false));
    await cada((i) => (i === 0 ? Promise.resolve('') : inserir(empresa, 'sales_contract_items', { contract_id: contratos[0], line_number: i + 1, item_id: servicos[i], description: 'Mensalidade SINTETICA', quantity: 1, unit_price: '10.00' }, false)));
    ids.contrato = contratos[0]!;
    const funil = await inserir(empresa, 'crm_pipelines', { name: 'Funil SINTETICO', ...teste });
    const etapas = await cada((i) => inserir(empresa, 'crm_stages', { pipeline_id: funil, name: `Etapa SINTETICA ${i}`, position: i, kind: 'aberta', ...teste }));
    await cada((i) => inserir(empresa, 'crm_opportunities', { pipeline_id: funil, stage_id: etapas[0], title: `Obra SINTETICA ${i}`, contact_name: 'Contato SINTETICO', value: '10.00', owner_id: pessoas[i], status: 'aberta' }));
    const filas = await cada((i) => inserir(empresa, 'inbox_queues', { name: `Fila SINTETICA ${i}` }));
    await cada((i) => inserir(empresa, 'inbox_conversations', { queue_id: filas[i], channel: 'web_chat', customer_name: `Contato SINTETICO ${i}`, status: 'open', assignee_actor_id: pessoas[i] }));
    const turnos = await cada(async (i) => {
      await admin.query("SELECT set_config('dz23.business_unit_ids', '', false)");
      const terminal = await inserir(empresa, 'pos_terminals', { name: `Terminal SINTETICO ${i}`, code: randomBytes(4).toString('hex').toUpperCase(), ...teste, updated_by: 'teste:consultas' });
      return { terminal, turno: await inserir(empresa, 'pos_cash_registers', { terminal_id: terminal, operator: `Operador SINTETICO ${i}`, status: 'fechado', initial_amount: 0, initial_amount_cents: 0, opened_at: new Date(), created_by: pessoas[i] }) };
    });
    const doCaixa = await cada((i) => inserir(empresa, 'pos_sales', { register_id: turnos[i]!.turno, terminal_id: turnos[i]!.terminal, client_id: clientes[i], discount: 0, subtotal: '10.00', total: '10.00', status: 'concluida', discount_cents: 0,
      subtotal_cents: 1_000, total_cents: 1_000, change_cents: 0, created_at: new Date(), created_by: pessoas[i] }));
    await cada((i) => inserir(empresa, 'pos_sale_items', { sale_id: doCaixa[0], product_id: produtos[i], name: 'Item SINTETICO', quantity: '1.000', unit_price: '10.00', unit_price_cents: 1_000, discount: 0, discount_cents: 0 }));
    Object.assign(ids, { vendaDoCaixa: doCaixa[0]!, turno: turnos[0]!.turno });
    for (const recurso of ['tasks', 'contacts', 'deals', 'projects', 'documents', 'knowledge', 'calendar', 'finance', 'automations', 'agents', 'contracts', 'purchases', 'inventory', 'whatsapp', 'financial-documents', 'products', 'reports']) {
      await cada((i) => inserir(empresa, 'workspace_records', { resource: recurso, data: JSON.stringify({ title: `Registro SINTETICO ${i}`, name: `Registro SINTETICO ${i}`, status: 'Pendente', ownerId: pessoas[i], dueAt: hoje, ...(recurso === 'reports' ? { recordType: 'report' } : {}) }) }));
    }
    await cada((i) => inserir(empresa, 'business_units', { code: `U${i}`, name: `Unidade SINTETICA ${i}`, status: 'ACTIVE', ...teste, created_at: new Date(), updated_at: new Date() }));
    await cada((i) => inserir(empresa, 'catalog_categories', { name: `Categoria SINTETICA ${i}` }));
    const estabelecimentos = await cada((i) => inserir(empresa, 'company_establishments', { name: `Estabelecimento SINTETICO ${i}`, cnpj: cnpjDe(i), time_zone: 'America/Sao_Paulo', ...teste }));
    await cada((i) => inserir(empresa, 'fiscal_received_documents', { establishment_id: estabelecimentos[0], provider_id: 'open_notas_br', environment: 'simulacao', model: 'nfe', access_key: `35${String(randomInt(1_000_000_000)).padStart(42, '0')}`, issuer_cnpj: cnpjDe(i),
      issuer_name: `Fornecedor SINTETICO ${i}`, provider_status: 'autorizada', payload_kind: 'resumo', total_cents: 1_000, ...teste }));
    const calculos = await cada(() => inserir(empresa, 'fiscal_tax_calculations', { establishment_id: estabelecimentos[0], input_sha256: sha(randomUUID()), fact_date: hoje, known_at: new Date(), engine_version: 'fiscal-engine:v1',
      rounding_rule: 'nbr5891-half-even-v1', rules: '[]', result: '{"items":[],"totals":{}}', total_cents: 0, ...teste }));
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE public.fiscal_documents DISABLE TRIGGER USER');
    const notas = await cada((i) => inserir(empresa, 'fiscal_documents', { type: 'nfe', reference: `CONSULTAS${randomBytes(8).toString('hex')}`, issue_idempotency_key_hash: sha(randomUUID()), issue_request_hash: sha(randomUUID()), provider_status: 'erro_autorizacao', canonical_status: 'rejeitada',
      model_version: 2, establishment_id: estabelecimentos[0], environment: 'simulacao', authority: 'simulador', purpose: 'normal', origin_kind: 'manual', origin_id: `consultas-${i}`, origin_owner_id: pessoas[i], attempt: 1, fact_date: hoje,
      calculation_id: calculos[i], document_cents: 1_000, withheld_cents: 0, expected_net_cents: 1_000, preview_hash: sha(randomUUID()), provider_id: 'open_notas_br',
      provider_http_status: 200, provider_response: '{}', created_by: pessoas[i], created_at: new Date(), updated_at: new Date() }));
    await admin.query('ALTER TABLE public.fiscal_documents ENABLE TRIGGER USER');
    await admin.query('COMMIT');
    const destinos = await cada((i) => inserir(empresa, 'inventory_locations', { code: `DESTINO${i}`, name: `Depósito SINTETICO ${i}`, ...teste }));
    await cada((i) => inserir(empresa, 'inventory_transfers', { from_location_id: ids.deposito, to_location_id: destinos[i], idempotency_key: `consultas-${randomUUID()}`, request_sha256: sha(randomUUID()), ...teste, created_by: pessoas[i] }));
    await cada((i) => inserir(empresa, 'inventory_counts', { location_id: destinos[i], blind: false, snapshot_mark: '1:1:', idempotency_key: `consultas-${randomUUID()}`, request_sha256: sha(randomUUID()), ...teste, created_by: pessoas[i] }));
    await cada((i) => inserir(empresa, 'inventory_reservations', { location_id: ids.deposito, product_id: produtos[i], quantity: 1, owner_kind: 'manual', owner_id: `reserva-${i}`, owner_line_id: '1', ...teste, created_by: pessoas[i] }));
    await cada((i) => inserir(empresa, 'purchase_receipts', { supplier_party_id: clientes[i], location_id: ids.deposito, idempotency_key: `consultas-${randomUUID()}`, request_fingerprint: sha(randomUUID()), ...teste, created_by: pessoas[i] }));
    const poupanca = (await no((tx) => cadastro.saveBankAccount(tx, escopo, { name: 'Conta SINTETICA de destino', kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 0 }, 'teste:consultas'))).id;
    await cada((i) => inserir(empresa, 'fin_transfers', { from_account_id: contas[0], to_account_id: poupanca, amount_cents: 1_000, transfer_date: hoje, description: `Transferência SINTETICA ${i}`, ...teste }));
    await cada((i) => inserir(empresa, 'fin_recurrences', { direction: 'pagar', description: `Mensalidade SINTETICA ${i}`, frequency: 'mensal', day_of_month: 10, start_date: '2099-01-10', next_date: '2099-01-10', end_mode: 'sem_fim', owner_id: pessoas[i],
      template: JSON.stringify({ allocations: [{ categoryId: defaultCategoryId(escopo, 'aluguel'), costCenterId: null, amountCents: 1_000 }] }), idempotency_key: `consultas-${randomUUID()}`, ...teste }));
    Object.assign(ids, { estabelecimento: estabelecimentos[0]!, parcela: receber[0]!.installments[0]!.id, nota: notas[0]!, pessoa: dono });

    const definicao = JSON.stringify({ dimensions: [], sort: [], comparison: 'nenhuma', metrics: ['valor_total'], filters: [] });
    await cada(async (i) => {
      const id = await inserir(empresa, 'report_definitions', { owner_id: pessoas[i], name: `Relatório SINTETICO ${i}`, dataset_key: 'titulos_financeiros', definition: definicao, visibility: 'empresa', created_by: pessoas[i] });
      await inserir(empresa, 'report_definition_versions', { definition_id: id, version: 1, dataset_key: 'titulos_financeiros', definition: definicao, created_by: pessoas[i] });
    });
    await cada((i) => inserir(empresa, 'report_saved_views', { owner_id: dono, name: `Visão SINTETICA ${i}`, target_kind: 'biblioteca', report_key: 'indicadores', filters: '{"preset":"mes_atual"}', visibility: 'privada', created_by: dono }));
    await cada(async (i) => {
      const id = await inserir(empresa, 'report_schedules', { owner_id: dono, name: `Envio SINTETICO ${i}`, source_kind: 'biblioteca', report_key: 'indicadores', filters: '{"granularity":"dia","preset":"mes_atual"}', format: 'csv', frequency: 'diaria', local_time: '08:00', time_zone: 'America/Sao_Paulo', created_by: dono });
      await inserir(empresa, 'report_schedule_recipients', { schedule_id: id, schedule_version: 1, user_id: pessoas[i], created_by: dono });
    });
    await cada((i) => inserir(empresa, 'report_exports', { requested_by: dono, source_kind: 'biblioteca', report_key: 'indicadores', filters: '{"preset":"mes_atual"}', filters_hash: sha('x'), format: 'csv', status: 'falhou', error_code: 'REPORT_FAILED', finished_at: new Date(), created_by: dono,
      access_scope: JSON.stringify({ version: 1, isOwner: true, actions: ['reports:view'], ownOnly: [], businessUnitIds: [], costCenterIds: [], bankAccountIds: [] }), expires_at: new Date(Date.now() + 86_400_000 + i) }));
    await cada((i) => inserir(empresa, 'audit_trail', { actor_id: pessoas[i], actor_kind: 'user', action: 'update', resource: 'parties', record_id: clientes[0], summary: 'Mudança SINTETICA' }));
  }

  /** O id de cada registro aberto em detalhe: o que tem muitas linhas; sem escolha, o primeiro da lista da rota de cima. */
  const PRINCIPAL: Record<string, string> = {
    '/api/sales/documents': 'venda', '/api/finance/documents': 'documento', '/api/finance/payment-batches': 'lote', '/api/purchases/orders': 'pedidoDeCompra', '/api/purchases/quotations': 'cotacao',
    '/api/service-orders': 'ordem', '/api/price-lists': 'tabelaDePreco', '/api/sales/contracts': 'contrato', '/api/parties': 'cliente', '/api/finance/parties': 'cliente', '/api/finance/bank-accounts': 'conta',
    '/api/pos/v2/sales': 'vendaDoCaixa', '/api/pos/sales': 'vendaDoCaixa', '/api/pos/v2/shifts': 'turno', '/api/pos-quotes': 'orcamentoDoCaixa', '/api/sales': 'venda', '/api/finance/installments': 'parcela', '/api/fiscal/v2/documents': 'nota', '/api/appointments/professionals': 'pessoa',
  };
  const POR_NOME: Record<string, string> = { ':establishmentId': 'estabelecimento' };
  const PARAMETROS: Record<string, string> = {
    '/api/parties': '?role=customer', '/api/commissions': '?pageSize=100', '/api/commissions/summary': `?from=${hoje}&to=${hoje}`, '/api/sales/reports/summary': '?groupBy=item', '/api/search': '?q=SINTETICO',
    '/api/appointments': `?from=${hoje}T00:00:00.000Z&to=${hoje}T23:59:59.000Z`, '/api/appointments/professionals/:memberId/time-off': `?from=${hoje}T00:00:00.000Z&to=${hoje}T23:59:59.000Z`,
    '/api/finance/cash-flow': `?from=${hoje}&to=${hoje}&granularity=dia`, '/api/finance/dre': `?from=${hoje.slice(0, 7)}&to=${hoje.slice(0, 7)}`, '/api/pos/v2/reports/sales.csv': `?from=${hoje}&to=${hoje}`, '/api/pos/v2/reports/sales': `?from=${hoje}&to=${hoje}`,
  };

  async function pedir(empresa: Empresa, url: string): Promise<{ status: number; corpo: unknown }> {
    const resposta = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${empresa.token}` } });
    let corpo: unknown = null;
    try { corpo = JSON.parse(resposta.body); } catch { /* arquivo */ }
    return { status: resposta.statusCode, corpo };
  }

  async function enderecoDe(empresa: Empresa, rota: string): Promise<string | null> {
    const partes = rota.split('/');
    for (let i = 0; i < partes.length; i += 1) {
      if (!partes[i]!.startsWith(':')) continue;
      const acima = partes.slice(0, i).join('/');
      const id = PRINCIPAL[acima] ?? POR_NOME[partes[i]!] ? empresa.ids[(PRINCIPAL[acima] ?? POR_NOME[partes[i]!])!] : primeiroId((await pedir(empresa, acima)).corpo);
      if (!id) return null;
      partes[i] = id;
    }
    return `${partes.join('/')}${PARAMETROS[rota] ?? ''}`;
  }

  /** O segundo pedido é o medido: o primeiro enche o que o app guarda entre pedidos (plano, módulos, perfil). */
  async function medir(empresa: Empresa, rota: string, depoisDeAquecer?: () => void): Promise<Medida | null> {
    const url = await enderecoDe(empresa, rota);
    if (url === null) return null;
    await pedir(empresa, url);
    depoisDeAquecer?.();
    gravando = [];
    const inicio = performance.now();
    const { status, corpo } = await pedir(empresa, url);
    const feitas = soDaRota(gravando, performance.now() - inicio);
    gravando = null;
    // Leitura que trouxe uma linha por registro sem LIMIT e sem uma lista fechada de ids: cresce com a empresa.
    const abertas = feitas.filter(({ texto, linhas }) => linhas >= MUITOS && /^(select|with)/iu.test(texto) && !/\blimit\b|= any ?\(| in \(\$/iu.test(texto) && !texto.includes(DIREITOS));
    return { status, consultas: feitas.length, itens: maiorLista(corpo), textos: feitas.map(({ texto }) => texto), abertas: abertas.map(({ texto }) => texto) };
  }

  beforeAll(async () => {
    for (const [nome, conteudo] of Object.entries(validEnv())) vi.stubEnv(nome, conteudo);
    await admin.connect();
    const config = ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000', RATE_LIMIT_MAX: '1000000', QDRANT_URL: 'http://127.0.0.1:1', QDRANT_INTERNAL_URL: 'http://127.0.0.1:1' }));
    database = new DatabaseService(config);
    [uma, cheia] = await Promise.all([1, MUITOS].map(async (quantos) => ({ escopo: (await createTenantWithCompanies(admin, 'consultas', 1)).scopes[0]!, quantos, token: '', ids: {} }))) as [Empresa, Empresa];
    await ensureBillingPlansAsMigrator(migrationUrl!, ['enterprise']);
    const migrador = ConfigService.fromEnv(validEnv({ DATABASE_URL: migrationUrl, DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' }));
    const bancoDoMigrador = new DatabaseService(migrador);
    const planos = (await new BillingRepositoryFactory(migrador, bancoDoMigrador).create()).repository;
    for (const direito of createBillingPlanFeatures((await planos.getPlanByCode('enterprise'))!)) await planos.upsertPlanFeature(direito);
    await bancoDoMigrador.shutdown();
    const cobranca = (await new BillingRepositoryFactory(config, database).create()).repository;
    const plano = (await cobranca.getPlanByCode('enterprise'))!;
    const agora = new Date().toISOString();
    for (const empresa of [uma, cheia]) {
      const cliente = await cobranca.saveCustomer({ id: randomUUID(), ...empresa.escopo, email: 'consultas@exemplo.test', name: 'Assinante SINTETICO', status: 'active', metadata: {}, createdAt: agora, updatedAt: agora });
      await cobranca.saveSubscription({ id: randomUUID(), ...empresa.escopo, billingCustomerId: cliente.id, planId: plano.id, status: 'active', interval: 'yearly', currentPeriodStart: agora,
        currentPeriodEnd: new Date(Date.now() + 300 * 86_400_000).toISOString(), cancelAtPeriodEnd: false, createdAt: agora, updatedAt: agora });
      await semear(empresa);
    }
    app = await buildApp(config, database, new RedisService(config), new StorageService(config, arquivos, arquivos));
    await app.ready();
    Client.prototype.query = new Proxy(original, { apply: (alvo, isto, argumentos) => {
      const resposta: unknown = Reflect.apply(alvo, isto, argumentos);
      if (!gravando || isto === admin) return resposta;
      const consulta = { texto: (typeof argumentos[0] === 'string' ? argumentos[0] : String(argumentos[0]?.text)).replace(/\s+/gu, ' ').trim(), linhas: 0 };
      gravando.push(consulta);
      return resposta instanceof Promise ? resposta.then((saida: { rowCount?: number | null }) => { consulta.linhas = saida?.rowCount ?? 0; return saida; }) : resposta;
    } });
  }, 300_000);

  afterAll(async () => {
    Client.prototype.query = original;
    await app?.close();
    await database?.shutdown();
    await admin.end();
    vi.unstubAllEnvs();
  });

  it('o que o app pergunta ao banco de tempo em tempo não entra na conta da rota; a repetição dentro do pedido entra', async () => {
    const rota = '/api/reports/library/vendas';
    const antes = await medir(cheia, rota);
    const depois = await medir(cheia, rota, () => {
      Object.assign(database, { healthCache: undefined });
      Object.assign(app.secondFactorPolicy, { checkedAt: 0, enforcedSince: undefined });
    });
    expect(antes?.status).toBe(200);
    expect(depois?.textos).toEqual(antes?.textos);
    const conferencia = { texto: 'select 1', linhas: 1 };
    expect([soDaRota([conferencia], 20), soDaRota([conferencia, conferencia], 20), soDaRota([conferencia, conferencia], 1_020)].map((lista) => lista.length)).toEqual([0, 1, 0]);
  }, 60_000);

  it('nenhuma rota de leitura consulta mais o banco por ter mais registros, e nenhuma passa do próprio limite', async () => {
    const rotas = Object.keys(ROUTE_ACCESS_INVENTORY).filter((rota) => rota.startsWith('GET /api/')).map((rota) => rota.slice(4)).sort();
    // Cada relatório da biblioteca é uma rota medida por si: a soma de um não diz nada do outro.
    const alvos = rotas.flatMap((rota) => (rota === '/api/reports/library/:key' ? REPORTS_LIBRARY.map(({ key }) => `/api/reports/library/${key}`) : [rota]))
      .filter((_, indice) => indice % PARTES === PARTE - 1);
    expect(alvos.length).toBeGreaterThan(100 / PARTES);
    const erros: string[] = [];
    const cresceuNoTexto = (menor: Medida, maior: Medida) => { const { de, para } = maisCresceu(menor, maior); return de > 0 && para > de + FOLGA_DO_TEXTO; };
    const medidas: Record<string, { uma: number; cheia: number; itens: number; antes: number; status: number; repetidas?: string[]; abertas?: string[] }> = {};
    const limites: Record<string, number> = {};
    const entrada = await pedir(cheia, '/api/catalog/items');
    expect(entrada, JSON.stringify(entrada.corpo)).toMatchObject({ status: 200 });
    for (const rota of alvos) {
      let [aMenor, aMaior] = [await medir(uma, rota), await medir(cheia, rota)];
      for (let vez = 0; vez < 2 && aMenor && aMaior && (aMaior.consultas > aMenor.consultas + FOLGA || cresceuNoTexto(aMenor, aMaior)); vez += 1) {
        const [outraMenor, outraMaior] = [await medir(uma, rota), await medir(cheia, rota)];
        if (outraMenor && outraMenor.consultas < aMenor.consultas) aMenor = outraMenor;
        if (outraMaior && outraMaior.consultas < aMaior.consultas) aMaior = outraMaior;
      }
      const [menor, maior] = [aMenor, aMaior];
      const vezes = porTexto(maior?.textos ?? []);
      const [maisRepetida, repeticoes] = [...vezes].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
      medidas[rota] = { uma: menor?.consultas ?? -1, cheia: maior?.consultas ?? -1, itens: maior?.itens ?? -1, status: maior?.status ?? 0, antes: menor?.itens ?? -1,
        ...(maior?.abertas.length ? { abertas: maior.abertas.map((texto) => texto.slice(0, 400)) } : {}),
        ...(repeticoes > MESMA_CONSULTA_MAX ? { mesma: repeticoes } : {}),
        ...(menor && maior && (repeticoes > MESMA_CONSULTA_MAX || cresceuNoTexto(menor, maior)) ? { repetidas: [...vezes].filter(([, n]) => n > 1).map(([texto, n]) => `${n}x ${texto.slice(0, 160)}`) } : {}) };
      const encheu = menor !== null && maior !== null && menor.status === 200 && maior.status === 200 && maior.itens > menor.itens;
      if (!encheu && !semMedida.has(rota)) erros.push(`${rota}: o cenário não a enche (status ${menor?.status}/${maior?.status}, registros ${menor?.itens}/${maior?.itens}); encha ou escreva o motivo em semMedida`);
      if (menor?.status !== 200 || maior?.status !== 200) continue;
      limites[rota] = maior.consultas;
      const excecao = arquivo.excecoes[rota];
      if (maior.consultas > menor.consultas + FOLGA && !excecao) erros.push(`${rota}: ${menor.consultas} consultas com 1 registro e ${maior.consultas} com ${MUITOS}`);
      if (!excecao && cresceuNoTexto(menor, maior)) {
        const { texto, de, para } = maisCresceu(menor, maior);
        erros.push(`${rota}: a mesma consulta sai ${de} vez(es) com 1 registro e ${para} com ${MUITOS} (${texto.slice(0, 160)})`);
      }
      const repete = arquivo.repetidas[rota]?.maximo ?? excecao?.maximo ?? MESMA_CONSULTA_MAX;
      if (repeticoes > repete) erros.push(`${rota}: a mesma consulta sai ${repeticoes} vezes num pedido, limite ${repete} (${maisRepetida.slice(0, 160)})`);
      const limite = excecao?.maximo ?? arquivo.limites[rota];
      if (limite === undefined) erros.push(`${rota}: sem limite gravado (medido: ${maior.consultas})`);
      else if (maior.consultas > limite) erros.push(`${rota}: ${maior.consultas} consultas, limite ${limite}`);
      if (maior.abertas.length > 0 && !listasAbertas.has(rota)) erros.push(`${rota}: lê uma linha por registro sem limite; ponha limite e página ou escreva o motivo em listasAbertas (${maior.abertas[0]!.slice(0, 160)})`);
    }
    if (process.env.CONSULTAS_MEDIDAS) writeFileSync(process.env.CONSULTAS_MEDIDAS, JSON.stringify({ medidas, limites }, null, 1));
    expect(erros).toEqual([]);
  }, 900_000);

  it('o arquivo de limites só fala de rota que existe, e toda exceção e toda rota sem medida tem motivo', () => {
    const conhecidas = new Set([...Object.keys(ROUTE_ACCESS_INVENTORY).map((rota) => rota.split(' ')[1]!), ...REPORTS_LIBRARY.map(({ key }) => `/api/reports/library/${key}`)]);
    expect([...Object.keys(arquivo.limites), ...Object.keys(arquivo.excecoes), ...Object.keys(arquivo.repetidas), ...semMedida, ...listasAbertas].filter((rota) => !conhecidas.has(rota))).toEqual([]);
    for (const { motivo } of [...Object.values(arquivo.excecoes), ...Object.values(arquivo.repetidas), ...arquivo.semMedida, ...arquivo.listasAbertas]) expect(motivo.trim().length).toBeGreaterThan(20);
  });
});
