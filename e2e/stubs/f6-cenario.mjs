// F6-J2 — cenário fechado do plano da F6 (seção 5), SINTETICO, gravado na empresa do teste.
//
// O que tem regra de negócio passa pelos serviços do próprio servidor compilado (razão de estoque, razão financeiro, vendas); o que
// é só um fato com data de dezembro (turno e venda do caixa, compra, contrato, funil) é gravado como nos testes de integração
// (`backend/tests/f6-*.integration.test.ts`). O razão grava o instante do relógio do banco, que é o real: `dateMovements` leva os
// movimentos e os eventos contábeis deles para o dia do cenário, com o gatilho de só-inserção desligado só naquela transação.
//
// Partes: `principal` (vendas, estoque, compras, contratos sem cobrança, títulos, funil), `contratos` (contratos com cobrança),
// `saude` (três clientes com a nota feita à mão), `cega` (contagem cega aberta no depósito principal), `devolucoes` (venda com variações,
// caixa e notas de devolução), `conversas` (caixa de entrada real e clientes com e sem ligação certa), `atendimentos` (120 conversas,
// três páginas da lista), `atendimentosNovos` (duas conversas que chegam com a lista aberta), `nota2027` (nota de entrada com conta)
// e `reajuste` (contrato que a rotina agendada propõe reajustar em 21/12 e cobra em 05/01).
import { createHash, randomInt, randomUUID } from 'node:crypto';

const ACTOR = 'teste:f6-j2';
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** Chave de acesso de NF-e SINTETICA (São Paulo, modelo 55, série 1) com o dígito verificador certo. */
const nfeKey = (cnpj, day) => {
  const head = `35${day.slice(2, 4)}${day.slice(5, 7)}${cnpj}55001${String(randomInt(1_000, 999_999)).padStart(9, '0')}1${String(randomInt(0, 99_999_999)).padStart(8, '0')}`;
  const rest = [...head].reverse().reduce((sum, digit, index) => sum + Number(digit) * (2 + (index % 8)), 0) % 11;
  return `${head}${rest < 2 ? 0 : 11 - rest}`;
};
const reais = (cents) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;

export async function seedScenario({ env, dist, backendRequire, company, part, options = {} }) {
  const parts = { principal: seedMain, contratos: seedContracts, saude: seedHealth, cega: openBlindCount, devolucoes: seedReturns, conversas: seedConversations, atendimentos: seedInbox, atendimentosNovos: seedInboxArrivals, nota2027: seedNoteWithPayable, reajuste: seedAdjustable };
  if (!Object.hasOwn(parts, part)) throw Object.assign(new Error('parte do cenário desconhecida'), { status: 400 });
  const { Client } = backendRequire('pg');
  const [{ ConfigService }, { DatabaseService }] = await Promise.all([import(dist('api/src/config/config.service.js')), import(dist('api/src/database/index.js'))]);
  const admin = new Client({ connectionString: env.DATABASE_MIGRATION_URL });
  const database = new DatabaseService(ConfigService.fromEnv(env));
  await admin.connect();
  try {
    const scope = { tenantId: company.tenantId, companyId: company.companyId };
    return await parts[part](await toolsFor({ admin, database, dist, scope, company }), options);
  } finally {
    await database.shutdown().catch(() => undefined);
    await admin.end();
  }
}

async function toolsFor({ admin, database, dist, scope, company }) {
  const [stockModule, salesModule, ledgerModule, setupModule, mirrorModule] = await Promise.all([
    import(dist('api/src/inventory/ledger/index.js')), import(dist('api/src/sales/index.js')), import(dist('api/src/finance/ledger/ledger.service.js')),
    import(dist('api/src/finance/setup/index.js')), import(dist('api/src/pos/pos-mirror-id.js')),
  ]);
  const base = [scope.tenantId, scope.companyId];
  const inCompany = (work) => database.withTenantScope(scope, work);
  const asCompany = (units = '', local = false) => admin.query(
    "SELECT set_config('dz23.tenant_id', $1, $4), set_config('dz23.company_id', $2, $4), set_config('dz23.business_unit_ids', $3, $4)", [...base, units, local]);
  const transaction = async (work, units = '') => {
    await admin.query('BEGIN');
    try {
      await asCompany(units, true);
      const result = await work();
      await admin.query('COMMIT');
      return result;
    } catch (error) {
      await admin.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  };
  const userId = async (key) => {
    if (!company.users[key]) return null;
    return (await admin.query('SELECT id::text AS id FROM public.users WHERE lower(email) = lower($1)', [company.users[key].email])).rows[0].id;
  };
  const stock = new stockModule.StockLedgerService(new stockModule.PostgresStockLedgerRepository(), { today: () => '2026-12-21' });
  // O estorno entra no dia em que é feito: no cenário, o dia do relógio do plano, nunca o do computador.
  const finance = new ledgerModule.FinanceLedgerService(ledgerModule.postgresFinanceLedgerDeps({ audit: async () => undefined, now: () => new Date('2026-12-21T11:00:00.000Z') }));
  const financeActor = { actorId: ACTOR, access: 'system', via: 'api' };
  let number = 9000;

  const product = async (name, type = 'produto') => {
    const id = randomUUID();
    await asCompany();
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, $4, $5, $6, '10.00', 'dono')`,
      [id, ...base, type, name, `SKU-${id.slice(0, 8)}`]);
    return id;
  };
  const party = async (name, { roles = ['customer'], createdAt = '2026-01-02T12:00:00Z', ownerId = 'dono' } = {}) => {
    const id = randomUUID();
    await asCompany();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_at, updated_at, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', $4, $5, 'cnpj', $6, $7, $8, $8, $9, $9)`, [id, ...base, roles, name, `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`, ownerId, createdAt, ACTOR]);
    return id;
  };
  const sale = (draft, cancel = false) => inCompany(async (tx) => {
    const repository = new salesModule.DrizzleSalesRepository(database);
    const created = await repository.create(tx, scope, { kind: 'venda', number: (number += 1), status: 'confirmada', ...draft }, ACTOR);
    if (cancel) await repository.transition(tx, scope, created.id, 'cancelada', ACTOR, 'Cancelada no cenário SINTETICO');
    return created.id;
  });

  /** Grava pelo razão e leva movimento e evento contábil para `at` (instante) — o banco grava com o relógio real dele. */
  const post = async (request, at) => {
    await asCompany();
    const before = (await admin.query('SELECT coalesce(max(seq), 0)::text AS seq FROM public.accounting_events WHERE tenant_id = $1 AND company_id = $2', base)).rows[0].seq;
    const [movement] = await inCompany((tx) => stock.post(tx, scope, ACTOR, [{ lotId: null, ...request, effectKey: `f6j2:${randomUUID()}`, reason: 'Cenário SINTETICO' }]));
    await transaction(async () => {
      await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER USER');
      await admin.query('ALTER TABLE public.accounting_events DISABLE TRIGGER USER');
      await admin.query('UPDATE public.inventory_stock_movements SET created_at = $4::timestamptz WHERE tenant_id = $1 AND company_id = $2 AND id = $3', [...base, movement.id, at]);
      await admin.query(`UPDATE public.accounting_events SET occurred_on = ($4::timestamptz AT TIME ZONE 'America/Sao_Paulo')::date,
          competence = to_char($4::timestamptz AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM'), recorded_at = $4::timestamptz
        WHERE tenant_id = $1 AND company_id = $2 AND source_domain = 'inventory' AND seq > $3::bigint`, [...base, before, at]);
      await admin.query('ALTER TABLE public.accounting_events ENABLE TRIGGER USER');
      await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER USER');
    });
    return movement;
  };
  const defaultLocation = async (unitId = null) => (await inCompany((tx) => stock.resolveDefaultSalesLocation(tx, scope, ACTOR, unitId))).id;

  const setupFinance = async () => {
    const setup = new setupModule.DrizzleFinanceSetupRepository();
    await inCompany((tx) => setupModule.provisionFinanceDefaults(tx, scope));
    const costCenter = async (name) => (await inCompany((tx) => setup.saveCostCenter(tx, scope, { name }, ACTOR))).id;
    const account = (await inCompany((tx) => setup.saveBankAccount(tx, scope, { name: 'Conta SINTETICO', kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 0 }, ACTOR))).id;
    return { cc1: await costCenter('CC1 SINTETICO'), cc2: await costCenter('CC2 SINTETICO'), account };
  };
  const title = async (setup, { direction, partyId, cents, competence, due, paidOn, undo = false, cancel = false, costCenterId }) => {
    const document = await inCompany((tx) => finance.createDocument(tx, financeActor, scope, {
      direction, partyId, description: `Título ${direction} SINTETICO`, competenceDate: competence, origin: 'manual', ownerId: ACTOR,
      allocations: [{ categoryId: setupModule.defaultCategoryId(scope, direction === 'receber' ? 'servicos' : 'aluguel'), ...(costCenterId ? { costCenterId } : {}), amountCents: cents }],
      installments: [{ dueDate: due, amountCents: cents }], idempotencyKey: `f6j2-titulo-${randomUUID()}`,
    }));
    const installmentId = document.installments[0].id;
    if (cancel) await inCompany((tx) => finance.cancelInstallments(tx, financeActor, scope, { installmentIds: [installmentId], reason: 'Cancelado no cenário SINTETICO' }));
    if (!paidOn) return installmentId;
    const settled = await inCompany((tx) => finance.settle(tx, financeActor, scope, { installmentId, paidOn, bankAccountId: setup.account, method: 'pix', source: 'manual', idempotencyKey: `f6j2-baixa-${randomUUID()}` }));
    if (undo) await inCompany((tx) => finance.reverseSettlement(tx, financeActor, scope, { settlementId: settled.settlement.id, reason: 'Estorno SINTETICO', idempotencyKey: `f6j2-estorno-${randomUUID()}` }));
    return installmentId;
  };

  const contract = async ({ partyId, itemId, frequency, status = 'ativo', startDate, price, endedOn = null }) => {
    const id = randomUUID();
    await asCompany();
    await admin.query(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, status, billing_frequency, billing_day, start_date, end_mode, payment_method, activated_at, ended_on,
        owner_id, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, 10, $8::date, 'sem_fim', 'pix', ($8 || 'T12:00:00Z')::timestamptz, $9::date, 'dono', $10, $10)`,
    [id, ...base, (number += 1), partyId, status, frequency, startDate, endedOn, ACTOR]);
    await admin.query(`INSERT INTO public.sales_contract_items (tenant_id, company_id, contract_id, line_number, item_id, description, quantity, unit_price)
      VALUES ($1, $2, $3, 1, $4, 'Mensalidade SINTETICO', 1, $5::numeric)`, [...base, id, itemId, reais(price)]);
    return id;
  };
  /** Contratos A, B, C e D do plano: receita recorrente de 71333 em dezembro e 68333 em novembro. */
  const fourContracts = async (itemId) => {
    const [first, second] = [await party('Cliente de contrato A SINTETICO'), await party('Cliente de contrato B SINTETICO')];
    const a = await contract({ partyId: first, itemId, frequency: 'mensal', startDate: '2026-01-01', price: 33_000 });
    await admin.query(`INSERT INTO public.sales_contract_adjustments (tenant_id, company_id, contract_id, competence, mode, accumulated_percent, before_amount, after_amount, status, decided_by, decided_at,
        created_by, updated_by) VALUES ($1, $2, $3, '2026-12', 'percentual_fixo', 10, 300.00, 330.00, 'aplicado', $4, '2026-11-25T12:00:00Z', $4, $4)`, [...base, a, ACTOR]);
    await contract({ partyId: second, itemId, frequency: 'trimestral', startDate: '2026-10-01', price: 90_000 });
    await contract({ partyId: first, itemId, frequency: 'mensal', status: 'encerrado', startDate: '2026-01-01', price: 20_000, endedOn: '2026-11-30' });
    await contract({ partyId: second, itemId, frequency: 'anual', startDate: '2026-03-01', price: 100_000 });
    return { first, a };
  };
  return { admin, base, scope, dist, database, finance, asCompany, transaction, userId, product, party, sale, post, defaultLocation, setupFinance, title, contract, fourContracts, next: () => (number += 1),
    mirrorId: (posSaleId) => mirrorModule.posMirrorSaleId(scope, posSaleId), inCompany, defaultCategoryId: (key) => setupModule.defaultCategoryId(scope, key) };
}

/** Venda concluída no caixa do Bruno às 12:00 do dia, com o espelho dela em Vendas, como o fechamento da venda grava. */
async function posSale(t, { customer, item, name, cents, day }) {
  const { admin, base } = t;
  const [terminal, register, id] = [randomUUID(), randomUUID(), randomUUID()];
  const mirror = t.mirrorId(id);
  await t.sale({ id: mirror, partyId: customer, ownerId: 'sistema:pdv', origin: 'pdv', issueDate: day, internalNotes: JSON.stringify({ pdvSaleId: id }), items: [{ itemId: item, description: name, quantity: '1', unitPriceCents: cents }] });
  await t.asCompany();
  await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, 'Caixa SINTETICO', 'CX-J2', $4, $4)`, [terminal, ...base, ACTOR]);
  await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
    VALUES ($1, $2, $3, $4, 'Bruno SINTETICO', 'fechado', 0, 0, $5, 'u-bruno')`, [register, ...base, terminal, `${day}T11:00:00Z`]);
  await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, terminal_id, discount, subtotal, total, status, discount_cents, subtotal_cents, total_cents, change_cents, created_at, created_by)
    VALUES ($1, $2, $3, $4, $5, 0, $6::numeric, $6::numeric, 'concluida', 0, $7, $7, 0, $8, 'u-bruno')`, [id, ...base, register, terminal, reais(cents), cents, `${day}T15:00:00Z`]);
  await admin.query(`INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, quantity, unit_price, unit_price_cents, discount, discount_cents)
    VALUES ($1, $2, $3, $4, $5, $6, '1.000', $7::numeric, $8, 0, 0)`, [randomUUID(), ...base, id, item, name, reais(cents), cents]);
  await admin.query(`INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount, amount_cents) VALUES ($1, $2, $3, $4, 'dinheiro', $5::numeric, $6)`, [randomUUID(), ...base, id, reais(cents), cents]);
  return { id, mirror };
}

async function seedMain(t) {
  const { admin, base } = t;
  const ana = await t.userId('ana') ?? 'u-ana';
  const unit = randomUUID();
  await t.asCompany();
  await admin.query(`INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at) VALUES ($1, $2, $3, 'U1', 'Unidade U1 SINTETICO', 'ACTIVE', $4, now(), now())`, [unit, ...base, ACTOR]);
  const [p1, p2, p, q, r, service] = [await t.product('Parafuso SINTETICO'), await t.product('=Porca SINTETICO'), await t.product('Produto P SINTETICO'), await t.product('Produto Q da U1 SINTETICO'),
    await t.product('Insumo comprado SINTETICO'), await t.product('Mensalidade SINTETICO', 'servico')];
  const customer = await t.party('Cliente SINTETICO');
  const supplier = await t.party('Fornecedor SINTETICO', { roles: ['supplier'] });

  // Vendas: V1 50000 da Ana, caixa 12000 do Bruno (com o espelho em Vendas), V2 cancelada, V0 40000 em novembro.
  const line = (itemId, description, quantity, unitPriceCents) => ({ itemId, description, quantity, unitPriceCents });
  await t.sale({ partyId: customer, ownerId: ana, issueDate: '2026-12-05', items: [line(p1, 'Parafuso SINTETICO', '2', 15_000), line(p2, '=Porca SINTETICO', '1', 20_000)] });
  await t.sale({ partyId: customer, ownerId: 'u-bruno', issueDate: '2026-12-07', items: [line(p2, '=Porca SINTETICO', '1', 20_000)] }, true);
  await t.sale({ partyId: customer, ownerId: 'u-bruno', issueDate: '2026-11-15', items: [line(p1, 'Parafuso SINTETICO', '1', 40_000)] });
  await posSale(t, { customer, item: p1, name: 'Parafuso SINTETICO', cents: 12_000, day: '2026-12-06' });
  // Estoque de P: 10 un a 10000 e 10 un a 12000; venda −5 (5500), caixa −1 (1100), estorno +5, OS −2 (2200) → CMV 3300, saldo 17 un e 18700.
  const main = await t.defaultLocation();
  const store = await t.defaultLocation(unit);
  const origin = (kind = 'venda') => ({ kind, id: randomUUID() });
  await t.post({ kind: 'entry', productId: p, locationId: main, qtyMilli: 10_000, valueCents: 10_000, origin: origin('teste') }, '2026-12-02T12:00:00Z');
  await t.post({ kind: 'entry', productId: p, locationId: main, qtyMilli: 10_000, valueCents: 12_000, origin: origin('teste') }, '2026-12-03T12:00:00Z');
  await t.post({ kind: 'entry', productId: q, locationId: store, qtyMilli: 5_000, valueCents: 5_000, origin: origin('teste') }, '2026-12-03T13:00:00Z');
  const out = await t.post({ kind: 'sale_output', productId: p, locationId: main, qtyMilli: 5_000, origin: origin() }, '2026-12-05T15:00:00Z');
  await t.post({ kind: 'pos_sale', productId: p, locationId: main, qtyMilli: 1_000, origin: origin() }, '2026-12-06T15:00:00Z');
  await t.post({ kind: 'sale_reversal', productId: p, locationId: main, qtyMilli: 5_000, reversesMovementId: out.id, origin: origin('venda_cancelada') }, '2026-12-07T15:00:00Z');
  await t.post({ kind: 'service_order_consume', productId: p, locationId: main, qtyMilli: 2_000, origin: origin() }, '2026-12-08T15:00:00Z');

  await seedPurchases(t, { supplier, product: r, location: main });
  await t.fourContracts(service);

  // Financeiro: recebidos em 10 e 40 dias, vencido 15000, a vencer 55000, estornado, adiantamento e cancelado; pagos em 15 e 45 dias.
  const setup = await t.setupFinance();
  const receber = (input) => t.title(setup, { direction: 'receber', partyId: customer, ...input });
  const pagar = (input) => t.title(setup, { direction: 'pagar', partyId: supplier, ...input });
  await receber({ cents: 30_000, competence: '2026-11-21', due: '2026-12-03', paidOn: '2026-12-01', costCenterId: setup.cc1 });
  await receber({ cents: 70_000, competence: '2026-11-01', due: '2026-11-30', paidOn: '2026-12-11', costCenterId: setup.cc2 });
  await receber({ cents: 15_000, competence: '2026-11-25', due: '2026-12-10', costCenterId: setup.cc1 });
  await receber({ cents: 55_000, competence: '2026-12-01', due: '2026-12-21', costCenterId: setup.cc2 });
  await receber({ cents: 5_000, competence: '2026-11-20', due: '2026-11-25', paidOn: '2026-12-02', undo: true, costCenterId: setup.cc2 });
  await receber({ cents: 8_000, competence: '2026-12-15', due: '2026-12-30', paidOn: '2026-12-10', costCenterId: setup.cc2 });
  await receber({ cents: 7_777, competence: '2026-12-01', due: '2026-12-09', cancel: true, costCenterId: setup.cc2 });
  await pagar({ cents: 20_000, competence: '2026-11-20', due: '2026-12-05', paidOn: '2026-12-05', costCenterId: setup.cc2 });
  await pagar({ cents: 20_000, competence: '2026-10-31', due: '2026-12-15', paidOn: '2026-12-15', costCenterId: setup.cc2 });

  await seedFunnel(t, customer);
  return { unidade: unit, produtoP: p, produtoQ: q, produto1: p1, produto2: p2, insumo: r, depositoPrincipal: main, depositoU1: store, cc1: setup.cc1, cc2: setup.cc2, cliente: customer };
}

/** Pedido 02/12 de 100000; metade recebida em 03/12 (50000); 10000 devolvidos em 10/12: líquido 40000, em aberto 50000. */
async function seedPurchases(t, { supplier, product, location }) {
  const { admin, base } = t;
  const [order, orderLine, receipt, receiptLine, giveBack, giveBackLine] = Array.from({ length: 6 }, () => randomUUID());
  const received = await t.post({ kind: 'purchase_receipt', productId: product, locationId: location, qtyMilli: 10_000, valueCents: 50_000, origin: { kind: 'purchase_receipt', id: receipt, lineId: receiptLine } }, '2026-12-03T14:00:00Z');
  const returned = await t.post({ kind: 'purchase_return', productId: product, locationId: location, qtyMilli: 2_000, returnsMovementId: received.id, origin: { kind: 'purchase_return', id: giveBack, lineId: giveBackLine } }, '2026-12-10T14:00:00Z');
  await t.asCompany();
  await admin.query(`INSERT INTO public.purchase_orders (id, tenant_id, company_id, number, sequence_number, status, supplier_party_id, location_id, payment_terms, goods_cents, total_cents, idempotency_key, request_fingerprint, version,
      submitted_at, submitted_by, approved_at, approved_by, created_at, created_by)
    VALUES ($1, $2, $3, 'PC-000901', 901, 'parcialmente_recebido', $4, $5, '[{"days":30,"percentPpm":1000000}]'::jsonb, 100000, 100000, $6, $7, 2, '2026-12-02T13:00:00Z', $8, '2026-12-02T14:00:00Z', $8, '2026-12-02T12:00:00Z', $8)`,
  [order, ...base, supplier, location, `f6j2-pedido-${order}`, sha(order), ACTOR]);
  await admin.query(`INSERT INTO public.purchase_order_lines (id, tenant_id, company_id, order_id, line_no, product_id, description, qty, purchase_unit, conversion_factor, unit_price_cents, line_total_cents, received_qty, created_by)
    VALUES ($1, $2, $3, $4, 1, $5, 'Insumo comprado SINTETICO', 20, 'UN', 1, 5000, 100000, 10, $6)`, [orderLine, ...base, order, product, ACTOR]);
  await admin.query(`INSERT INTO public.purchase_receipts (id, tenant_id, company_id, purchase_order_id, supplier_party_id, location_id, status, goods_cents, total_cost_cents, idempotency_key, request_fingerprint,
      confirm_idempotency_key, confirm_fingerprint, version, confirmed_at, confirmed_by, created_at, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, 'confirmado', 50000, 50000, $7, $8, $9, $8, 3, '2026-12-03T14:00:00Z', $10, '2026-12-03T13:00:00Z', $10)`,
  [receipt, ...base, order, supplier, location, `f6j2-receb-${receipt}`, sha(receipt), `f6j2-conf-${receipt}`, ACTOR]);
  await admin.query(`INSERT INTO public.purchase_receipt_lines (id, tenant_id, company_id, receipt_id, line_no, order_line_id, product_id, qty, purchase_unit, conversion_factor, stock_qty, unit_price_cents, product_cents, cost_cents,
      stock_movement_id, created_by) VALUES ($1, $2, $3, $4, 1, $5, $6, 10, 'UN', 1, 10, 5000, 50000, 50000, $7, $8)`, [receiptLine, ...base, receipt, orderLine, product, received.id, ACTOR]);
  await admin.query(`INSERT INTO public.purchase_returns (id, tenant_id, company_id, receipt_id, supplier_party_id, location_id, status, value_cents, finance_outcome, idempotency_key, request_fingerprint, confirmed_at, created_at, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, 'confirmada', 10000, 'sem_financeiro', $7, $8, '2026-12-10T14:00:00Z', '2026-12-10T14:00:00Z', $9)`, [giveBack, ...base, receipt, supplier, location, `f6j2-devol-${giveBack}`, sha(giveBack), ACTOR]);
  await admin.query(`INSERT INTO public.purchase_return_lines (id, tenant_id, company_id, return_id, line_no, receipt_line_id, product_id, qty, stock_movement_id, value_cents, created_by)
    VALUES ($1, $2, $3, $4, 1, $5, $6, 2, $7, 10000, $8)`, [giveBackLine, ...base, giveBack, receiptLine, product, returned.id, ACTOR]);
}

/** Funil: 2 ganhas e 1 perdida em dezembro → conversão de 66,67 %. */
async function seedFunnel(t, customer, deals = [['ganha', '2026-12-10T12:00:00Z'], ['ganha', '2026-12-15T12:00:00Z'], ['perdida', '2026-12-12T12:00:00Z']], ownerId = 'dono') {
  const { admin, base } = t;
  const pipeline = randomUUID();
  await t.asCompany();
  await admin.query(`INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name, created_by) VALUES ($1, $2, $3, 'Funil SINTETICO', $4)`, [pipeline, ...base, ACTOR]);
  const stages = {};
  for (const [position, kind] of ['aberta', 'ganha', 'perdida'].entries()) {
    stages[kind] = randomUUID();
    await admin.query(`INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, position, kind, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [stages[kind], ...base, pipeline, `Etapa ${kind} SINTETICO`, position, kind, ACTOR]);
  }
  for (const [status, at] of deals) {
    await admin.query(`INSERT INTO public.crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, party_id, title, value, owner_id, status, lost_reason, won_at, lost_at, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, 'Oportunidade SINTETICO', 100, $7, $8, $9, $10, $11, $12)`,
    [randomUUID(), ...base, pipeline, stages[status], customer, ownerId, status, status === 'perdida' ? 'Preço SINTETICO' : null, status === 'ganha' ? at : null, status === 'perdida' ? at : null, ACTOR]);
  }
}

/** Contrato mensal de 25000, reajuste fixo de 10 % em janeiro, próxima cobrança 10/01/2027 gerada 5 dias antes. Quem propõe e aplica é a rotina real. */
async function seedAdjustable(t) {
  const service = await t.product('Mensalidade SINTETICO', 'servico');
  await t.setupFinance();
  const id = await t.contract({ partyId: await t.party('Cliente de contrato SINTETICO'), itemId: service, frequency: 'mensal', startDate: '2026-01-01', price: 25_000 });
  await t.admin.query(`UPDATE public.sales_contracts SET adjustment_mode = 'percentual_fixo', adjustment_percent_bp = 1000, adjustment_month = 1, generate_days_before = 5,
      next_billing_date = '2027-01-10', billings_generated = 12, owner_id = $2 WHERE id = $1`, [id, await t.userId('dono')]);
  return { contrato: id };
}

/** Contratos com a cobrança de dezembro do contrato A, a venda e o título, como o gerador grava: faturado 33000. */
async function seedContracts(t) {
  const { admin, base } = t;
  const service = await t.product('Mensalidade SINTETICO', 'servico');
  await t.setupFinance();
  const { first, a } = await t.fourContracts(service);
  const [saleId, documentId] = [randomUUID(), randomUUID()];
  await t.transaction(async () => {
    await admin.query(`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, origin, contract_id, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'venda', $4, 'confirmada', $5, '2026-12-01', 330.00, 330.00, 'contrato', $6, 'dono', $7, $7)`, [saleId, ...base, t.next(), first, a, ACTOR]);
    await admin.query(`INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price, line_total, created_by)
      VALUES ($1, $2, $3, 1, $4, 'Mensalidade SINTETICO', 1, 330.00, 330.00, $5)`, [...base, saleId, service, ACTOR]);
    await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, origin, origin_ref, total_cents, installments_count, owner_id, created_by)
      VALUES ($1, $2, $3, 'receber', $4, 'Venda SINTETICO de contrato', '2026-12-01', 'contrato', $5, 33000, 1, 'dono', $6)`, [documentId, ...base, first, saleId, ACTOR]);
    await admin.query(`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by) VALUES ($1, $2, $3, 1, $4, 33000, $5)`, [...base, documentId, t.defaultCategoryId('servicos'), ACTOR]);
    await admin.query(`INSERT INTO public.fin_installments (tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by) VALUES ($1, $2, $3, 1, '2026-12-10', 33000, 'dono', $4)`, [...base, documentId, ACTOR]);
    await admin.query(`INSERT INTO public.sales_contract_billings (tenant_id, company_id, contract_id, competence, due_date, amount, sales_document_id, status, created_by, updated_by)
      VALUES ($1, $2, $3, '2026-12', '2026-12-10', 330.00, $4, 'gerada', $5, $5)`, [...base, a, saleId, ACTOR]);
  });
  return { contratoA: a, titulo: documentId };
}

/**
 * Saúde do cliente em 21/12/2026: Ávila 80 (relacionamento 100, financeiro 65, atendimento 85, recência 70), Bruna 50 (sem dado) e
 * Caio 58 (uma parcela vencida, cadastro de 10 dias).
 */
async function seedHealth(t) {
  const { admin, base } = t;
  const daysAgo = (days) => new Date(Date.parse('2026-12-21T15:00:00Z') - days * 86_400_000).toISOString();
  const [avila, bruna, caio] = [await t.party('Ávila SINTETICO', { createdAt: daysAgo(300) }), await t.party('Bruna SINTETICO', { createdAt: daysAgo(80) }), await t.party('Caio SINTETICO', { createdAt: daysAgo(10) })];
  await seedFunnel(t, avila, [['ganha', '2026-12-10T12:00:00Z']]);
  const record = async (resource, data, at) => {
    await t.asCompany();
    await admin.query('INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $7)',
      [randomUUID(), ...base, resource, JSON.stringify(data), ACTOR, at]);
  };
  await record('whatsapp', { recordType: 'inbox_thread', clientId: avila, status: 'Resolvida', ownerId: 'dono', slaDueAt: daysAgo(9) }, daysAgo(10));
  await record('tasks', { title: 'Tarefa SINTETICO', clientId: avila, status: 'Aberta', dueAt: '2026-12-20', ownerId: 'dono' }, daysAgo(0));
  const setup = await t.setupFinance();
  const parcel = (partyId, due, paid = false) => t.title(setup, { direction: 'receber', partyId, cents: 10_000, competence: '2026-11-01', due, ...(paid ? { paidOn: due } : {}) });
  await parcel(avila, '2026-11-05', true);
  await parcel(avila, '2026-11-06', true);
  await parcel(avila, '2026-11-20');
  await parcel(caio, '2026-12-01');
  await parcel(caio, '2026-12-28');
  return { avila, bruna, caio };
}

/**
 * Vendas com variação e devoluções (R-F6-61, R-F6-65): venda de 50000 em 05/12 (2 camisetas azul M a 10000, 1 azul G a 12000 e 1 boné a
 * 18000), caixa de 25000 em 06/12 (boné) e duas notas de devolução: 10000 em 15/12, da venda (abate o título aberto), e 5000 em 18/12, do
 * caixa (vira crédito do cliente). A nota entra pelo repositório do servidor e o lançamento no financeiro pelo código de produção
 * (`returnFinanceEffects`). Custo que saiu: 10000 + 5000; a mercadoria NÃO voltou ao estoque.
 */
async function seedReturns(t) {
  const { admin, base, scope, dist } = t;
  const [shirt, cap] = [await t.product('Camiseta SINTETICO'), await t.product('Boné SINTETICO')];
  const customer = await t.party('Cliente SINTETICO');
  const variant = async (attributes, sku) => (await admin.query(`INSERT INTO public.catalog_item_variants (tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING id::text AS id`,
    [...base, shirt, JSON.stringify(attributes), sku])).rows[0].id;
  const [medium, large] = [await variant({ cor: 'azul', tamanho: 'M' }, 'CAM-AZ-M'), await variant({ cor: 'azul', tamanho: 'G' }, 'CAM-AZ-G')];
  const line = (itemId, description, quantity, unitPriceCents, variantId) => ({ itemId, description, quantity, unitPriceCents, ...(variantId ? { variantId } : {}) });
  const sale = await t.sale({ partyId: customer, ownerId: 'dono', issueDate: '2026-12-05', items: [line(shirt, 'Camiseta SINTETICO', '2', 10_000, medium), line(shirt, 'Camiseta SINTETICO', '1', 12_000, large), line(cap, 'Boné SINTETICO', '1', 18_000)] });
  const counter = await posSale(t, { customer, item: cap, name: 'Boné SINTETICO', cents: 25_000, day: '2026-12-06' });

  const location = await t.defaultLocation();
  await t.post({ kind: 'entry', productId: cap, locationId: location, qtyMilli: 10_000, valueCents: 50_000, origin: { kind: 'teste', id: randomUUID() } }, '2026-12-02T12:00:00Z');
  await t.post({ kind: 'sale_output', productId: cap, locationId: location, qtyMilli: 2_000, origin: { kind: 'venda', id: sale } }, '2026-12-05T15:00:00Z');
  await t.post({ kind: 'pos_sale', productId: cap, locationId: location, qtyMilli: 1_000, posSaleId: counter.id, origin: { kind: 'venda', id: counter.id } }, '2026-12-06T15:00:00Z');

  await t.setupFinance();
  await t.inCompany((tx) => t.finance.createDocument(tx, { actorId: 'sistema:venda', access: 'system', via: 'venda' }, scope, {
    direction: 'receber', partyId: customer, description: 'Venda SINTETICO', competenceDate: '2026-12-05', origin: 'venda', originRef: sale, ownerId: 'dono',
    allocations: [{ categoryId: t.defaultCategoryId('servicos'), amountCents: 50_000 }], installments: [{ dueDate: '2027-01-10', amountCents: 50_000 }], idempotencyKey: `f6j2-venda-${sale}`,
  }));

  const establishmentId = (await admin.query(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
    VALUES ($1, $2, true, 'Matriz SINTETICO', '12345678000195', 'America/Sao_Paulo', $3) RETURNING id::text AS id`, [...base, ACTOR])).rows[0].id;
  const [{ postgresFiscalFinanceContract }, { returnFinanceEffects }] = await Promise.all([import(dist('api/src/fiscal/settlement/index.js')), import(dist('api/src/fiscal/events/returns/index.js'))]);
  const effects = returnFinanceEffects(postgresFiscalFinanceContract({ audit: async () => undefined, calculations: { get: async () => null } }).returns);
  const note = (input) => issueNote({ database: t.database, dist, scope, establishmentId, partyId: customer, ...input });
  const giveBack = async (link, cents, day) => {
    const original = await note({ cents: link.total, factDate: link.day });
    await admin.query(`INSERT INTO public.fiscal_document_origins (tenant_id, company_id, fiscal_document_id, origin_kind, origin_id, sales_document_id, pos_sale_id, total_cents, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [...base, original.id, link.pos ? 'pdv' : 'venda', link.pos ?? link.sale, link.sale, link.pos ?? null, link.total, ACTOR]);
    const returned = await note({ cents, factDate: day, originKind: 'devolucao', purpose: 'devolucao', referencedDocumentId: original.id });
    await t.inCompany((tx) => effects.onReturnAuthorized(tx, scope, returned));
  };
  await giveBack({ sale, total: 50_000, day: '2026-12-05' }, 10_000, '2026-12-15');
  await giveBack({ sale: counter.mirror, pos: counter.id, total: 25_000, day: '2026-12-06' }, 5_000, '2026-12-18');
  return { venda: sale, vendaCaixa: counter.id };
}

/** Nota SINTETICA (simulação) já autorizada às 12:00 do dia do fato (ou em `at`), gravada pelos repositórios do próprio servidor. */
export async function issueNote({ database, dist, scope, establishmentId, partyId, factDate, cents = 10_000, at = `${factDate}T15:00:00.000Z`, accessKey = nfeKey('12345678000195', factDate),
  originKind = 'manual', purpose = 'normal', referencedDocumentId = null }) {
  const [issuance, engine] = await Promise.all([import(dist('api/src/fiscal/issuance/index.js')), import(dist('api/src/fiscal/tax-engine/index.js'))]);
  const inTx = (work) => database.withTenantScope(scope, work);
  const documents = new issuance.PostgresFiscalDocumentRepository();
  const [id, taxCents] = [randomUUID(), Math.round(cents * 0.18)];
  const line = { taxKind: 'icms', cst: '00', baseCents: cents, ratePpm: 180_000, amountCents: taxCents, ruleId: 'regra-icms-sintetico', ruleVersion: 1, informative: false, withheld: false };
  const calculation = await inTx((tx) => new engine.PostgresTaxCalculationRepository().insert(tx, {
    ...scope, establishmentId, input: { marca: 'SINTETICO', id: randomUUID() }, factDate, knownAt: new Date(at), engineVersion: engine.FISCAL_ENGINE_VERSION,
    roundingRule: engine.FISCAL_ROUNDING_RULE, rules: [{ id: line.ruleId, version: 1 }], result: { items: [{ itemId: '1', taxes: [line] }], totals: { icms: { baseCents: cents, amountCents: taxCents } } },
    totalCents: taxCents, createdBy: ACTOR,
  }));
  await inTx((tx) => documents.insertReservation(tx, {
    id, ...scope, establishmentId, providerId: 'open_notas_br', environment: 'simulacao', authority: 'simulador', type: 'nfe', purpose,
    origin: { kind: originKind, id: randomUUID() }, originOwnerId: ACTOR, attempt: 1, reference: `F6F${randomUUID().replace(/-/gu, '').slice(0, 20)}`, replacesReference: null, replacesDocumentId: null,
    status: 'enviando', providerStatus: 'enviando', providerHttpStatus: 0, providerResponse: {}, accessKey: null, number: null, series: null, verificationCode: null, protocol: null, authorizedAt: null,
    processedAt: null, authorityStatusCode: null, authorityEnvironment: null, factDate, calculationId: calculation.id, previewHash: 'a'.repeat(64),
    totals: { documentCents: cents, withheldCents: 0, expectedNetCents: cents }, recipientPartyId: partyId, referencedDocumentId, standingApprovalId: null, rejection: null,
    recheck: { pendingSince: at, nextCheckAt: at, checkCount: 0, alertAt: null, lastCheckedAt: null }, issueIdempotencyKeyHash: `${randomUUID()}${randomUUID()}`.replace(/-/gu, ''),
    issueRequestHash: 'b'.repeat(64), rowVersion: 0, createdBy: ACTOR, createdAt: at, updatedAt: at, providerConnectionRef: null, providerRequest: null,
  }));
  const saved = await inTx((tx) => documents.findById(tx, scope, id));
  await inTx((tx) => documents.applyOutcome(tx, scope, id, saved.rowVersion, {
    status: 'autorizada', providerStatus: 'autorizado', providerHttpStatus: 200, providerResponse: { estado: 'autorizado' }, accessKey, number: String(Number(accessKey.slice(25, 34)) || 1), series: '1', verificationCode: null,
    protocol: '135260000000001', authorizedAt: at, processedAt: at, authorityStatusCode: '100', authorityEnvironment: '2', rejection: null, pendingSince: null, nextCheckAt: null, checkCount: 0, alertAt: null, lastCheckedAt: null,
  }, new Date(at)));
  return inTx((tx) => documents.findById(tx, scope, id));
}

/**
 * Saúde com a caixa de entrada REAL (`inbox_conversations`; R-F6-62), em 21/12/2026. Maria: telefone idêntico de um cadastro só, conversa
 * aberta há 2 dias e fora do prazo. Gêmeos: o mesmo telefone em dois cadastros, com conversa de ontem (sem ligação certa). Quieto:
 * telefone só dele e nenhuma conversa.
 */
async function seedConversations(t) {
  const { admin, base } = t;
  const daysAgo = (days) => new Date(Date.parse('2026-12-21T15:00:00Z') - days * 86_400_000).toISOString();
  const customer = async (name, phone, days) => {
    const id = await t.party(`${name} SINTETICO`, { createdAt: daysAgo(days) });
    await admin.query('UPDATE public.parties SET phone = $2 WHERE id = $1', [id, phone]);
    return id;
  };
  const insert = async (table, values) => {
    const row = { id: randomUUID(), tenant_id: base[0], company_id: base[1], ...values };
    const keys = Object.keys(row);
    await t.asCompany();
    await admin.query(`INSERT INTO public.${table} (${keys.join(', ')}) VALUES (${keys.map((_, index) => `$${index + 1}`).join(', ')})`, Object.values(row));
    return row.id;
  };
  const queue = await insert('inbox_queues', { name: 'Fila SINTETICO' });
  const talk = async (number, days, values = {}) => {
    const contact = await insert('inbox_contacts', { channel: 'meta_whatsapp', external_id: number });
    await insert('inbox_conversations', { contact_id: contact, queue_id: queue, channel: 'meta_whatsapp', provider_conversation_id: number, customer_name: 'Contato SINTETICO', status: 'resolved',
      assignee_actor_id: 'dono', created_at: daysAgo(days), updated_at: daysAgo(days), ...values });
  };
  const maria = await customer('Maria', '(11) 98765-4321', 300);
  await talk('5511987654321', 2, { status: 'open', first_response_due_at: daysAgo(1) });
  await customer('Gêmeo um', '(11) 96666-0001', 300);
  await customer('Gêmeo dois', '11 96666-0001', 300);
  await talk('5511966660001', 1);
  await customer('Quieto', '(61) 98222-0001', 100);
  return { maria };
}

/** Conversa SINTETICA direto na caixa de entrada, com a última atividade em `at`. */
async function inboxTalk({ admin, base }, queue, name, at, values = {}) {
  const row = { tenant_id: base[0], company_id: base[1], queue_id: queue, channel: 'web_chat', customer_name: `${name} SINTETICO`, assignee_actor_id: 'dono', created_at: at, updated_at: at, ...values };
  const keys = Object.keys(row);
  await admin.query(`INSERT INTO public.inbox_conversations (${keys.join(', ')}) VALUES (${keys.map((_, index) => `$${index + 1}`).join(', ')})`, Object.values(row));
}
/** Última atividade da conversa `index` (0 = a mais recente): de três em três no MESMO instante, para o corte da página cair num empate. */
const inboxAt = (index) => new Date(Date.parse('2026-12-20T15:00:00Z') - Math.floor(index / 3) * 3_600_000).toISOString();

/**
 * 120 conversas, 30 de cada situação: abertas com a primeira resposta vencida (30 fora do prazo); aguardando sem prazo nenhum (0);
 * em atendimento já respondidas, metade com a solução vencida (15) e metade não; resolvidas com prazo vencido, que não conta (0).
 */
async function seedInbox(t) {
  const { admin, base } = t;
  await t.asCompany();
  const { rows: [queue] } = await admin.query("INSERT INTO public.inbox_queues (tenant_id, company_id, name) VALUES ($1, $2, 'Fila SINTETICO') RETURNING id::text AS id", base);
  const [past, future] = ['2026-12-19T12:00:00Z', '2027-02-01T12:00:00Z'];
  for (let index = 0; index < 120; index += 1) {
    const answered = { first_response_due_at: past, first_responded_at: '2026-12-18T12:00:00Z' };
    const kind = [
      { status: 'open', first_response_due_at: past }, { status: 'pending' },
      { status: 'assigned', ...answered, resolution_due_at: index % 8 === 2 ? past : future }, { status: 'resolved', ...answered, resolution_due_at: past, resolved_at: past },
    ][index % 4];
    await inboxTalk(t, queue.id, `Conversa ${index + 1}`, inboxAt(index), kind);
  }
  return { fila: queue.id };
}

/** Chegam duas conversas: a mais recente de todas (cabe na página já vista) e uma entre as que ainda não foram vistas (no meio da segunda). */
async function seedInboxArrivals(t) {
  await t.asCompany();
  const { rows: [queue] } = await t.admin.query('SELECT id::text AS id FROM public.inbox_queues WHERE company_id = $1', [t.base[1]]);
  await inboxTalk(t, queue.id, 'Nova no topo', '2026-12-20T18:00:00Z');
  await inboxTalk(t, queue.id, 'Nova no meio', new Date(Date.parse(inboxAt(75)) + 60_000).toISOString());
  return { fila: queue.id };
}

/**
 * Nota de entrada de janeiro de 2027 que cobra 108610 (mercadoria de 100000, com CBS e IBS por fora), já lida, e a conta dela lançada antes
 * por `conta` centavos (null = sem conta), ligada à nota como a tela fiscal grava. O fornecedor e o estabelecimento vêm da tela.
 */
async function seedNoteWithPayable(t, { conta }) {
  const { admin, base, scope, dist } = t;
  await t.asCompany();
  const { rows: [supplier] } = await admin.query("SELECT id::text AS id, name, document_value AS cnpj FROM public.parties WHERE company_id::text = $1 AND 'supplier' = ANY (roles) ORDER BY created_at LIMIT 1", [base[1]]);
  const { rows: [establishment] } = await admin.query('SELECT id::text AS id FROM public.company_establishments WHERE company_id::text = $1 ORDER BY created_at LIMIT 1', [base[1]]);
  const key = nfeKey(supplier.cnpj, '2027-01-04');
  const id = randomUUID();
  await admin.query(`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj, issuer_name, total_cents, issued_at, provider_status,
      payload_kind, manifestation_status, created_by) VALUES ($1, $2, $3, $4, 'open_notas_br', 'producao', 'nfe', $5, $6, $7, 100000, '2027-01-04T10:00:00-03:00', 'autorizada', 'completo', 'ciencia', $8)`,
  [id, ...base, establishment.id, key, supplier.cnpj, supplier.name, ACTOR]);
  await admin.query("UPDATE public.fiscal_received_documents SET xml_downloaded = true, amount_due_source = 'vnftot', amount_due_cents = 108610 WHERE id = $1", [id]);
  if (conta === null) return { nota: id, chave: key, conta: null };
  const { postgresPayablesBackend } = await import(dist('api/src/purchases/payables/index.js'));
  const documentId = await t.inCompany(async (tx) => {
    const view = await t.finance.createDocument(tx, { actorId: ACTOR, access: 'system', via: 'fiscal' }, scope, {
      direction: 'pagar', partyId: supplier.id, description: 'Nota SINTETICO', competenceDate: '2027-01-04', origin: 'nota_recebida', originRef: id, ownerId: ACTOR,
      allocations: [{ categoryId: t.defaultCategoryId('fornecedores_insumos'), amountCents: conta }], installments: [{ dueDate: '2027-02-10', amountCents: conta }], idempotencyKey: `f6j2-nota-${id}`,
    });
    await postgresPayablesBackend().notes.setPayable(tx, scope, id, view.document.id, ACTOR);
    return view.document.id;
  });
  return { nota: id, chave: key, conta: documentId };
}

/** Abre uma contagem CEGA do depósito principal inteiro (o do cenário `principal`). */
async function openBlindCount(t) {
  const { admin, base } = t;
  const location = await t.defaultLocation();
  await t.asCompany();
  const { rows } = await admin.query(`INSERT INTO public.inventory_counts (tenant_id, company_id, location_id, blind, snapshot_mark, idempotency_key, request_sha256, created_by)
    VALUES ($1, $2, $3, true, pg_catalog.pg_current_snapshot(), $4, $5, $6) RETURNING id::text AS id`, [...base, location, `f6j2-${randomUUID()}`, 'a'.repeat(64), ACTOR]);
  return { contagem: rows[0].id, deposito: location };
}
