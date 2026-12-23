/**
 * F6-H2 (REQ-F6-031): volume SINTETICO para medir os relatórios, sempre igual (semente fixa).
 *
 * Empresa `SINTETICO-VOLUME`, 24 meses (01/04/2025 a 31/03/2027, para haver recebimento com imposto de 2027), em escala 1:
 *   - 100.000 vendas com 300.000 itens: 40.000 espelhos do caixa e 60.000 de Vendas (avulsas e de contrato);
 *   - 40.000 vendas do caixa (1 em 20 feita sem internet e recebida depois);
 *   - 300.000 movimentos de estoque com o evento contábil de cada operação;
 *   - 200.000 lançamentos do razão financeiro (títulos, parcelas, baixas, juros e transferências);
 *   - 20.000 pedidos de compra, 18.000 recebidos, 900 devoluções; 2.000 contratos; CRM, tarefas e atendimentos (parte ligada ao cliente pelo telefone);
 *   - nota fiscal (simulada) de cada venda avulsa e do caixa e cerca de 1.000 notas de devolução, que viram crédito do cliente;
 *   - 2.000 itens de estoque, 800 deles variações (cor e tamanho); 3 em 10 vendas do caixa com desconto.
 *
 * Os números fecham entre si: a conferência diária da F6-H1 roda sobre este volume sem divergência.
 *
 * SÓ PARA BANCO DESCARTÁVEL DE TESTE. Grava direto nas tabelas, com os gatilhos de usuário desligados dentro da transação (chaves
 * estrangeiras e CHECKs continuam valendo). Recusa servidor que não seja desta máquina e banco que não seja de teste pelo NOME
 * (`dz23_test`, o do CI, ou `dz23_f6_<tarefa>`), também quando chamado por um teste, e exige `--confirmar`.
 *
 *   DATABASE_MIGRATION_URL=... npx tsx scripts/relatorios/gerar-volume-sintetico.ts --confirmar [--escala 1]
 *
 * A estatística sai atualizada; `updateStatistics: false` deixa como estava (o caso "logo depois de uma importação").
 */
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';

import { defaultCategoryId } from '../../api/src/finance/setup/default-chart.js';
import { provisionFinanceDefaults } from '../../api/src/finance/setup/setup.repository.js';
import { posMirrorSaleId } from '../../api/src/pos/pos-mirror-id.js';

export const VOLUME_FROM = '2025-04-01';
export const VOLUME_TO = '2027-03-31';
/** Relógio de quem lê: o dia seguinte ao último dia com dado. */
export const VOLUME_NOW = new Date('2027-04-01T15:00:00.000Z');
/** Os 12 meses fechados que os relatórios medem. */
export const VOLUME_PERIOD = { from: '2026-04-01', to: '2027-03-31' } as const;
export const VOLUME_TIME_ZONE = 'America/Sao_Paulo';

const SEED = 'dz23-f6-h2-v1';
const DAYS = 730;
const ACTOR = 'sintetico:volume';

export interface VolumeOptions {
  /** 1 = volume cheio; frações para conferir o gerador depressa. */
  scale?: number;
  /** Separa um volume do outro no mesmo banco. */
  label?: string;
  /** `false` = não atualiza a estatística do Postgres: o estado logo depois de uma importação grande (use escala pequena). */
  updateStatistics?: boolean;
}

export interface VolumeResult {
  tenantId: string;
  companyId: string;
  counts: Record<string, number>;
  durationMs: number;
}

/** O mesmo id que `md5(chave)::uuid` dá no banco. */
export function volumeId(label: string, key: string): string {
  const hex = createHash('md5').update(`${SEED}:${label}:${key}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Tabelas que têm os gatilhos de usuário desligados durante a carga (só dentro da transação). */
const BULK_TABLES = [
  'catalog_items', 'catalog_item_variants', 'parties', 'sales_documents', 'sales_document_items', 'sales_contracts', 'sales_contract_items', 'sales_contract_billings',
  'pos_terminals', 'pos_cash_registers', 'pos_sales', 'pos_sale_items', 'pos_sale_payments', 'pos_offline_sales', 'inventory_locations',
  'inventory_stock_movements', 'inventory_item_stock', 'inventory_location_balances', 'accounting_events', 'purchase_orders', 'purchase_order_lines',
  'purchase_receipts', 'purchase_receipt_lines', 'purchase_receipt_line_reform_taxes', 'purchase_returns', 'purchase_return_lines', 'fin_bank_accounts',
  'fin_documents', 'fin_installments', 'fin_allocations', 'fin_settlements', 'fin_transfers', 'fin_ledger_entries', 'crm_opportunities',
  'inbox_contacts', 'inbox_conversations', 'workspace_records', 'fiscal_documents', 'fiscal_document_origins',
] as const;

const COUNTED = [
  'sales_documents', 'sales_document_items', 'pos_sales', 'pos_offline_sales', 'inventory_stock_movements', 'accounting_events', 'fin_ledger_entries',
  'fin_documents', 'fin_installments', 'fin_settlements', 'purchase_orders', 'purchase_receipts', 'purchase_receipt_line_reform_taxes', 'purchase_returns',
  'sales_contracts', 'sales_contract_billings', 'parties', 'catalog_items', 'catalog_item_variants', 'crm_opportunities', 'inbox_contacts', 'inbox_conversations', 'workspace_records',
  'fiscal_documents', 'fiscal_document_origins',
] as const;

export async function generateReportsVolume(client: Client, options: VolumeOptions = {}): Promise<VolumeResult> {
  const startedAt = Date.now();
  const scale = options.scale ?? 1;
  if (!(scale > 0 && scale <= 5)) throw new Error('VOLUME_SCALE_INVALID');
  const label = options.label ?? 'padrao';
  if (!/^[a-z0-9-]{1,40}$/u.test(label)) throw new Error('VOLUME_LABEL_INVALID');
  const n = (full: number): number => Math.max(1, Math.round(full * scale));
  const id = (key: string): string => volumeId(label, key);
  await assertDisposableConnection(client);

  const tenantId = id('tenant');
  const companyId = id('company');
  const scope = { tenantId, companyId };
  // Só valores deste arquivo entram no texto (ids derivados da semente e números): nada vem de fora.
  const T = `'${tenantId}', '${companyId}'`;
  const by = `'${ACTOR}'`;
  const cat = (key: string): string => `'${defaultCategoryId(scope, key)}'::uuid`;
  /** Depois de cada carga atualiza a estatística da tabela: sem ela, a conferência das chaves estrangeiras lê a empresa inteira por linha. */
  const run = async (text: string): Promise<void> => {
    await client.query(text);
    const loaded = /^\s*INSERT INTO (public\.[a-z_]+) /u.exec(text)?.[1];
    if (loaded && options.updateStatistics !== false) await client.query(`ANALYZE ${loaded}`);
  };

  const sales = n(100_000);
  const posSales = n(40_000);
  const products = n(2_000);
  const services = 20;
  const customers = n(4_500);
  const suppliers = n(500);
  const contracts = n(2_000);
  const orders = n(20_000);
  const receipts = n(18_000);
  const returns = n(900);
  const transfers = n(200);
  const penalties = n(1_000);
  const expenses = n(8_000);
  const contacts = n(6_000);
  /** Celular SINTETICO do número da sequência, com país e DDD. */
  const phone = (sequence: string): string => `'55119' || (70000000 + ${sequence})`;

  await run('BEGIN');
  try {
    await client.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino de volume SINTETICO', 'active')", [tenantId, `volume-${tenantId}`]);
    await client.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'SINTETICO-VOLUME', 'active')", [companyId, tenantId, `volume-${companyId}`]);
    await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', '', true)", [tenantId, companyId]);
    await provisionFinanceDefaults(drizzle(client), scope);
    // Adiados do plano de contas rodam já: o ALTER TABLE recusa tabela com gatilho pendente.
    await run('SET CONSTRAINTS ALL IMMEDIATE');
    for (const table of BULK_TABLES) await run(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);

    // h(chave) = número fixo em [0, 1); u(chave) = id fixo.
    await run(`CREATE FUNCTION pg_temp.h(k text) RETURNS float8 LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
      $f$ SELECT ('x' || substr(md5('${SEED}:' || k), 1, 8))::bit(32)::bigint / 4294967296.0::float8 $f$`);
    await run(`CREATE FUNCTION pg_temp.u(k text) RETURNS uuid LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $f$ SELECT md5('${SEED}:${label}:' || k)::uuid $f$`);
    await run(`CREATE FUNCTION pg_temp.sha(k text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $f$ SELECT encode(sha256(convert_to(k, 'UTF8')), 'hex') $f$`);
    await run(`CREATE FUNCTION pg_temp.at(d date, f float8) RETURNS timestamptz LANGUAGE sql STABLE AS
      $f$ SELECT (d::timestamp + interval '8 hours' + f * interval '12 hours') AT TIME ZONE '${VOLUME_TIME_ZONE}' $f$`);

    await cadastros();
    await run('ANALYZE pg_temp.prod');
    await vendas();
    await compras();
    await estoque();
    await notas();
    await financeiro();
    await relacionamento();

    await run('SET CONSTRAINTS ALL IMMEDIATE');
    for (const table of BULK_TABLES) await run(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
    const counts: Record<string, number> = {};
    for (const table of COUNTED) {
      counts[table] = Number((await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyId])).rows[0]!.n);
    }
    for (const temporary of ['prod', 'sale', 'sale_item', 'pos', 'mirror', 'buy', 'mov', 'title', 'parcel', 'paid', 'note']) await run(`DROP TABLE pg_temp.${temporary}`);
    for (const fn of ['h(text)', 'u(text)', 'sha(text)', 'at(date, float8)', 'check_digit(text)']) await run(`DROP FUNCTION pg_temp.${fn}`);
    await run('COMMIT');
    return { tenantId, companyId, counts, durationMs: Date.now() - startedAt };
  } catch (error) {
    await run('ROLLBACK').catch(() => undefined);
    throw error;
  }

  async function cadastros(): Promise<void> {
    await run(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, email, mobile, owner_id, search_text, created_by, updated_by, created_at, updated_at)
      SELECT pg_temp.u('cliente:' || i), ${T}, 'pj', ARRAY['customer']::text[], 'Cliente ' || i || ' SINTETICO', 'cliente' || i || '@exemplo.invalid', CASE WHEN i % 10 > 0 THEN ${phone('i')} END,
             'u-' || (i % 8), 'cliente ' || i || ' sintetico', ${by}, ${by}, t.at, t.at
        FROM generate_series(1, ${customers}) AS i, LATERAL (SELECT pg_temp.at('${VOLUME_FROM}'::date + (pg_temp.h('pc' || i) * 700)::int, 0) AS at) AS t`);
    await run(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, search_text, created_by, updated_by, created_at, updated_at)
      SELECT pg_temp.u('fornecedor:' || i), ${T}, 'pj', ARRAY['supplier']::text[], 'Fornecedor ' || i || ' SINTETICO', 'u-1', 'fornecedor ' || i || ' sintetico',
             ${by}, ${by}, '${VOLUME_FROM}', '${VOLUME_FROM}' FROM generate_series(1, ${suppliers}) AS i`);
    await run(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, user_id, created_by)
      SELECT pg_temp.u('vendedor:' || i), ${T}, 'Vendedor ' || i || ' SINTETICO', 'u-' || i, ${by} FROM generate_series(0, 7) AS i`);
    // Em cada cinco itens de estoque, o 4º e o 5º são variações do 3º: vendem e movimentam com o id da variação, como no sistema.
    await run(`CREATE TEMP TABLE prod AS SELECT i, pg_temp.u('produto:' || i) AS id, i > ${products} AS service,
        pg_temp.u('produto:' || (i - CASE WHEN i > ${products} THEN 0 WHEN i % 5 = 4 THEN 1 WHEN i % 5 = 0 THEN 2 ELSE 0 END)) AS item,
        CASE WHEN i <= ${products} AND i % 5 IN (0, 4) THEN pg_temp.u('produto:' || i) END AS variant,
        1000 + (pg_temp.h('preco' || i) * 20000)::int AS price, 500 + (pg_temp.h('custo' || i) * 6000)::int AS cost FROM generate_series(1, ${products + services}) AS i`);
    await run(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, unit, sale_price, cost_price, owner_id, search_text, created_by, created_at, updated_at)
      SELECT id, ${T}, CASE WHEN service THEN 'servico' ELSE 'produto' END, CASE WHEN service THEN 'Serviço ' ELSE 'Produto ' END || i || ' SINTETICO',
             'SKU-' || i, 'UN', price / 100.0, cost / 100.0, 'u-1', 'item ' || i || ' sintetico', ${by}, '${VOLUME_FROM}', '${VOLUME_FROM}' FROM prod WHERE variant IS NULL`);
    await run(`INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku, sale_price, cost_price, "position", created_by, created_at, updated_at)
      SELECT variant, ${T}, item, jsonb_build_object('cor', CASE WHEN i % 5 = 4 THEN 'azul' ELSE 'verde' END, 'tamanho', 'M'), 'SKU-' || i, price / 100.0, cost / 100.0, i % 5, ${by}, '${VOLUME_FROM}', '${VOLUME_FROM}'
        FROM prod WHERE variant IS NOT NULL`);
    await run(`INSERT INTO public.inventory_locations (id, tenant_id, company_id, code, name, is_default_for_sales, created_by)
      SELECT pg_temp.u('deposito:' || i), ${T}, 'VOL-' || i, 'Depósito ' || i || ' SINTETICO', i = 0, ${by} FROM generate_series(0, 1) AS i`);
    await run(`INSERT INTO public.fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_balance_cents, opening_date, created_by)
      SELECT pg_temp.u('conta:' || i), ${T}, 'Conta ' || i || ' SINTETICO', 'corrente', 5000000, '${VOLUME_FROM}', ${by} FROM generate_series(0, 2) AS i`);
    await run(`INSERT INTO public.fin_cost_centers (id, tenant_id, company_id, name, created_by)
      SELECT pg_temp.u('centro:' || i), ${T}, 'Centro ' || i || ' SINTETICO', ${by} FROM generate_series(0, 3) AS i`);
  }

  async function vendas(): Promise<void> {
    // Contratos: 1 em 4 mensal, os outros trimestrais; 1 em 10 encerrado seis meses depois do começo.
    await run(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, salesperson_id, status, billing_frequency, billing_day, start_date, end_mode, payment_method,
        activated_at, ended_on, owner_id, search_text, created_by, updated_by, created_at, updated_at)
      SELECT pg_temp.u('contrato:' || i), ${T}, i, pg_temp.u('cliente:' || (1 + (pg_temp.h('cc' || i) * ${customers - 1})::int)), pg_temp.u('vendedor:' || (i % 8)),
             CASE WHEN f.ended IS NULL THEN 'ativo' ELSE 'encerrado' END, CASE WHEN i % 4 = 0 THEN 'mensal' ELSE 'trimestral' END, 10, f.start, 'sem_fim', 'pix',
             pg_temp.at(f.start, 0), f.ended, 'u-' || (i % 8), 'contrato ' || i, ${by}, ${by}, pg_temp.at(f.start, 0), pg_temp.at(f.start, 0)
        FROM generate_series(1, ${contracts}) AS i
       CROSS JOIN LATERAL (SELECT ('${VOLUME_FROM}'::date + floor(pg_temp.h('ci' || i) * 23)::int * interval '1 month')::date AS start) AS s
       CROSS JOIN LATERAL (SELECT s.start, CASE WHEN i % 10 = 0 AND s.start + interval '6 months' <= '${VOLUME_TO}'::date THEN (s.start + interval '6 months')::date END AS ended) AS f`);
    await run(`INSERT INTO public.sales_contract_items (tenant_id, company_id, contract_id, line_number, item_id, description, quantity, unit_price, created_by)
      SELECT ${T}, pg_temp.u('contrato:' || c.n), l, p.id, 'Mensalidade SINTETICO', 1, p.price / 100.0, ${by}
        FROM generate_series(1, ${contracts}) AS c(n) CROSS JOIN generate_series(1, 3) AS l JOIN prod AS p ON p.i = ${products} + 1 + (c.n + l) % ${services}`);

    // Fatos de venda: caixa, contrato e avulsa, cada uma com três itens.
    await run(`CREATE TEMP TABLE pos AS SELECT i, pg_temp.u('caixa:' || i) AS id, f.day, pg_temp.at(f.day, pg_temp.h('xh' || i)) AS at, i % 40 = 0 AS cancelled, i % 20 = 1 AS offline,
             CASE WHEN i % 10 < 3 THEN 50 + i % 400 ELSE 0 END AS header
        FROM generate_series(1, ${posSales}) AS i CROSS JOIN LATERAL (SELECT '${VOLUME_FROM}'::date + floor(pg_temp.h('xd' || i) * ${DAYS})::int AS day) AS f`);
    await run('CREATE TEMP TABLE mirror (i int PRIMARY KEY, id uuid NOT NULL)');
    for (let first = 1; first <= posSales; first += 5_000) {
      const indexes = Array.from({ length: Math.min(5_000, posSales - first + 1) }, (_, offset) => first + offset);
      await client.query('INSERT INTO mirror SELECT * FROM unnest($1::int[], $2::uuid[])', [indexes, indexes.map((i) => posMirrorSaleId(scope, id(`caixa:${i}`)))]);
    }
    await run(`CREATE TEMP TABLE sale AS
      SELECT 'pdv'::text AS kind, x.i, m.id, x.day, x.at, x.cancelled, NULL::uuid AS contract, 1 + (pg_temp.h('xc' || x.i) * ${customers - 1})::int AS customer
        FROM pos AS x JOIN mirror AS m ON m.i = x.i
      UNION ALL
      SELECT 'contrato', (row_number() OVER (ORDER BY c.number, g.month))::int, pg_temp.u('faturamento:' || c.number || ':' || to_char(g.month, 'YYYY-MM')), (g.month + interval '9 days')::date,
             pg_temp.at((g.month + interval '9 days')::date, 0), false, c.id, 0
        FROM public.sales_contracts AS c
       CROSS JOIN LATERAL generate_series(c.start_date::timestamp, COALESCE(c.ended_on - 1, '${VOLUME_TO}'::date)::timestamp, CASE c.billing_frequency WHEN 'mensal' THEN interval '1 month' ELSE interval '3 months' END) AS g(month)
       WHERE c.tenant_id = '${tenantId}' AND c.company_id = '${companyId}'`);
    await run(`INSERT INTO sale SELECT 'manual', i, pg_temp.u('venda:' || i), f.day, pg_temp.at(f.day, pg_temp.h('vh' || i)), i % 50 = 0, NULL, 1 + (pg_temp.h('vc' || i) * ${customers - 1})::int
        FROM generate_series(1, ${sales} - (SELECT count(*)::int FROM sale)) AS i
       CROSS JOIN LATERAL (SELECT '${VOLUME_FROM}'::date + floor(pg_temp.h('vd' || i) * ${DAYS})::int AS day) AS f`);
    await run(`CREATE TEMP TABLE sale_item AS
      SELECT f.*, CASE WHEN f.kind = 'manual' AND f.i % 10 = 0 THEN f.gross / 20 ELSE 0 END AS discount
        FROM (SELECT s.kind, s.i, s.id AS sale_id, l AS line, p.i AS prod, p.id AS item_id, p.price, q.qty, q.qty * p.price AS gross
                FROM sale AS s LEFT JOIN public.sales_contracts AS c ON c.tenant_id = '${tenantId}' AND c.company_id = '${companyId}' AND c.id = s.contract
               CROSS JOIN generate_series(1, 3) AS l
               CROSS JOIN LATERAL (SELECT CASE WHEN s.kind = 'contrato' THEN 1 ELSE 1 + floor(pg_temp.h('q' || s.kind || s.i || ':' || l) * 3)::int END AS qty,
                                          CASE WHEN s.kind = 'contrato' THEN ${products} + 1 + (c.number + l) % ${services}
                                               ELSE 1 + floor(power(pg_temp.h('p' || s.kind || s.i || ':' || l), 1.5) * ${products})::int END AS pi) AS q
                JOIN prod AS p ON p.i = q.pi) AS f`);
    // Desconto do caixa: da linha (1 venda em 7) e da venda (3 em 10), este rateado pelo maior resto, como `computeSaleTotals`.
    await run('ALTER TABLE sale_item ADD COLUMN line_discount bigint NOT NULL DEFAULT 0');
    await run("UPDATE sale_item SET line_discount = gross / 20 WHERE kind = 'pdv' AND line = 1 AND i % 7 = 0");
    await run(`UPDATE sale_item AS t SET discount = t.line_discount + r.floor_share + CASE WHEN r.place <= r.header - r.shared THEN 1 ELSE 0 END
        FROM (SELECT f.*, sum(f.floor_share) OVER (PARTITION BY f.sale_id) AS shared, row_number() OVER (PARTITION BY f.sale_id ORDER BY f.rest DESC, f.line) AS place
                FROM (SELECT n.sale_id, n.line, n.header, n.header * n.net / n.total AS floor_share, n.header * n.net % n.total AS rest
                        FROM (SELECT i.sale_id, i.line, x.header::bigint AS header, i.gross - i.line_discount AS net, (sum(i.gross - i.line_discount) OVER (PARTITION BY i.sale_id))::bigint AS total
                                FROM sale_item AS i JOIN pos AS x ON x.i = i.i WHERE i.kind = 'pdv') AS n) AS f) AS r
       WHERE r.sale_id = t.sale_id AND r.line = t.line`);
    await run('ALTER TABLE sale ADD COLUMN items_cents bigint, ADD COLUMN discount bigint, ADD COLUMN cents bigint');
    await run(`UPDATE sale AS s SET items_cents = t.gross, discount = t.discount, cents = t.gross - t.discount
        FROM (SELECT sale_id, sum(gross) AS gross, sum(discount) AS discount FROM sale_item GROUP BY 1) AS t WHERE t.sale_id = s.id`);
    await run(`UPDATE sale AS s SET customer = 0 WHERE s.kind = 'contrato'`);

    for (const table of ['pos', 'mirror', 'sale', 'sale_item']) await run(`ANALYZE pg_temp.${table}`);
    await run(`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, salesperson_id, issue_date, items_total, discount, total, origin, contract_id, owner_id,
        search_text, created_by, updated_by, created_at, updated_at)
      SELECT s.id, ${T}, 'venda', row_number() OVER (ORDER BY s.at, s.id), CASE WHEN s.cancelled THEN 'cancelada' ELSE 'confirmada' END, COALESCE(c.party_id, pg_temp.u('cliente:' || s.customer)),
             pg_temp.u('vendedor:' || (s.i % 8)), s.day, s.items_cents / 100.0, s.discount / 100.0, s.cents / 100.0, s.kind, s.contract, 'u-' || (s.i % 8), 'venda sintetico', ${by}, ${by}, s.at, s.at
        FROM sale AS s LEFT JOIN public.sales_contracts AS c ON c.tenant_id = '${tenantId}' AND c.company_id = '${companyId}' AND c.id = s.contract ORDER BY s.at, s.id`);
    await run(`INSERT INTO public.sales_document_items (id, tenant_id, company_id, document_id, "position", item_id, variant_id, description, quantity, unit_price, cost, line_total, allocated_discount, created_by)
      SELECT pg_temp.u('item:' || i.sale_id || ':' || i.line), ${T}, i.sale_id, i.line, p.item, p.variant, 'Item ' || i.prod || ' SINTETICO', i.qty, i.price / 100.0, p.cost / 100.0, i.gross / 100.0, i.discount / 100.0, ${by}
        FROM sale_item AS i JOIN prod AS p ON p.i = i.prod JOIN sale AS s ON s.id = i.sale_id ORDER BY s.at, s.id, i.line`);
    await run(`INSERT INTO public.sales_contract_billings (tenant_id, company_id, contract_id, competence, due_date, amount, sales_document_id, status, created_by, updated_by)
      SELECT ${T}, contract, to_char(day, 'YYYY-MM'), day, cents / 100.0, id, 'gerada', ${by}, ${by} FROM sale WHERE kind = 'contrato'`);

    // Caixa: três terminais, um turno por mês.
    await run(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by) SELECT pg_temp.u('terminal:' || i), ${T}, 'Caixa ' || i || ' SINTETICO', 'VOL-' || i, ${by} FROM generate_series(0, 2) AS i`);
    await run(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, closed_at, created_by)
      SELECT pg_temp.u('turno:' || i || ':' || to_char(g, 'YYYY-MM')), ${T}, pg_temp.u('terminal:' || i), 'Operador ' || i || ' SINTETICO', 'fechado', 0, 0, pg_temp.at(g::date, 0),
             pg_temp.at((g + interval '1 month')::date - 1, 1), ${by} FROM generate_series(0, 2) AS i, generate_series('${VOLUME_FROM}'::timestamp, '${VOLUME_TO}'::timestamp, interval '1 month') AS g`);
    await run(`INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, terminal_id, client_id, vendor, discount, subtotal, total, status, cancel_reason, canceled_at, canceled_by,
        discount_cents, subtotal_cents, total_cents, change_cents, sold_at, business_date, created_at, updated_at, created_by)
      SELECT x.id, ${T}, pg_temp.u('turno:' || (x.i % 3) || ':' || to_char(x.day, 'YYYY-MM')), pg_temp.u('terminal:' || (x.i % 3)), CASE WHEN x.i % 3 = 0 THEN pg_temp.u('cliente:' || s.customer)::text END,
             'u-' || (x.i % 8), x.header / 100.0, (s.cents + x.header) / 100.0, s.cents / 100.0, CASE WHEN x.cancelled THEN 'cancelada' ELSE 'concluida' END, CASE WHEN x.cancelled THEN 'Desistência SINTETICO' END,
             CASE WHEN x.cancelled THEN x.at + interval '1 hour' END, CASE WHEN x.cancelled THEN ${by} END, x.header, s.cents + x.header, s.cents, 0,
             CASE WHEN x.offline THEN x.at - interval '20 hours' END, x.day, x.at, x.at, 'u-' || (x.i % 8)
        FROM pos AS x JOIN mirror AS m ON m.i = x.i JOIN sale AS s ON s.id = m.id ORDER BY x.at, x.id`);
    await run(`INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, quantity, unit_price, unit_price_cents, discount, discount_cents, created_at)
      SELECT pg_temp.u('caixa-item:' || x.i || ':' || t.line), ${T}, x.id, t.item_id::text, 'Item ' || t.prod || ' SINTETICO', t.qty, t.price / 100.0, t.price, t.line_discount / 100.0, t.line_discount, x.at
        FROM pos AS x JOIN sale_item AS t ON t.kind = 'pdv' AND t.i = x.i ORDER BY x.at, x.id, t.line`);
    await run(`INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount, amount_cents, created_at)
      SELECT pg_temp.u('caixa-pago:' || x.i), ${T}, x.id, (ARRAY['dinheiro', 'pix', 'debito', 'credito'])[1 + x.i % 4], s.cents / 100.0, s.cents, x.at
        FROM pos AS x JOIN mirror AS m ON m.i = x.i JOIN sale AS s ON s.id = m.id ORDER BY x.at, x.id`);
    await run(`INSERT INTO public.pos_offline_sales (id, tenant_id, company_id, device_id, client_sale_id, terminal_id, register_id, sale_id, fingerprint, sold_at, received_at, state, late_sync, payload, created_by, created_at)
      SELECT pg_temp.u('offline:' || x.i), ${T}, pg_temp.u('aparelho:' || (x.i % 3)), pg_temp.u('offline-cliente:' || x.i), pg_temp.u('terminal:' || (x.i % 3)),
             pg_temp.u('turno:' || (x.i % 3) || ':' || to_char(x.day, 'YYYY-MM')), x.id, pg_temp.sha('offline:' || x.i), x.at - interval '20 hours', x.at, 'aceita', true, '{"sintetico":true}'::jsonb, ${by}, x.at
        FROM pos AS x WHERE x.offline`);
  }

  async function compras(): Promise<void> {
    await run(`CREATE TEMP TABLE buy AS
      SELECT o.i, f.day, p.i AS prod, p.id AS product_id, q.qty, p.cost AS price, q.qty * p.cost AS goods, o.i <= ${receipts} AS received, o.i <= ${returns} AS returned, 1 + o.i % ${suppliers} AS supplier,
             LEAST(f.day + 5, '${VOLUME_TO}'::date) AS received_on
        FROM generate_series(1, ${orders}) AS o(i)
       CROSS JOIN LATERAL (SELECT '${VOLUME_FROM}'::date + floor(pg_temp.h('od' || o.i) * ${DAYS - 10})::int AS day) AS f
       CROSS JOIN LATERAL (SELECT 10 + floor(pg_temp.h('oq' || o.i) * 90)::int AS qty) AS q
       CROSS JOIN LATERAL (SELECT 1 + floor(pg_temp.h('op' || o.i) * ${products})::int AS drawn) AS d
        JOIN prod AS p ON p.i = d.drawn - CASE d.drawn % 5 WHEN 4 THEN 1 WHEN 0 THEN 2 ELSE 0 END`); // compra é do produto, não da variação
    // Nota emitida em 2027: 9 em 10 com crédito a confirmar; 1 em 10 com o imposto dentro do custo.
    await run(`ALTER TABLE buy ADD COLUMN cbs bigint NOT NULL DEFAULT 0, ADD COLUMN ibs bigint NOT NULL DEFAULT 0, ADD COLUMN cost bigint`);
    await run(`UPDATE buy SET cbs = GREATEST(goods * 88 / 1000, 1), ibs = GREATEST(goods / 1000, 1) WHERE received AND received_on >= '2027-01-01'`);
    await run('UPDATE buy SET cost = goods + CASE WHEN i % 10 = 0 THEN cbs + ibs ELSE 0 END');
    for (const table of ['buy']) await run(`ANALYZE pg_temp.${table}`);
    await run(`INSERT INTO public.purchase_orders (id, tenant_id, company_id, number, sequence_number, status, supplier_party_id, location_id, payment_terms, goods_cents, total_cents, idempotency_key,
        request_fingerprint, version, submitted_at, submitted_by, approved_at, approved_by, created_at, created_by)
      SELECT pg_temp.u('pedido:' || i), ${T}, 'PC-' || lpad(i::text, 6, '0'), i, CASE WHEN received THEN 'recebido' ELSE 'aprovado' END, pg_temp.u('fornecedor:' || supplier), pg_temp.u('deposito:' || (i % 2)),
             '[{"days":30,"percentPpm":1000000}]'::jsonb, goods, goods, 'volume-pedido-' || lpad(i::text, 8, '0'), pg_temp.sha('pedido:' || i), 2, pg_temp.at(day, 0), 'u-1', pg_temp.at(day, 0.5), 'u-2', pg_temp.at(day, 0), ${by} FROM buy`);
    await run(`INSERT INTO public.purchase_order_lines (id, tenant_id, company_id, order_id, line_no, product_id, description, qty, purchase_unit, conversion_factor, unit_price_cents, line_total_cents, received_qty, created_by)
      SELECT pg_temp.u('pedido-linha:' || i), ${T}, pg_temp.u('pedido:' || i), 1, product_id, 'Item SINTETICO', qty, 'UN', 1, price, goods, CASE WHEN received THEN qty ELSE 0 END, ${by} FROM buy`);
    await run(`INSERT INTO public.purchase_receipts (id, tenant_id, company_id, purchase_order_id, supplier_party_id, location_id, status, goods_cents, total_cost_cents, idempotency_key, request_fingerprint,
        confirm_idempotency_key, confirm_fingerprint, version, confirmed_at, confirmed_by, created_at, created_by)
      SELECT pg_temp.u('receb:' || i), ${T}, pg_temp.u('pedido:' || i), pg_temp.u('fornecedor:' || supplier), pg_temp.u('deposito:' || (i % 2)), 'confirmado', goods, cost, 'volume-receb-' || lpad(i::text, 8, '0'),
             pg_temp.sha('receb:' || i), 'volume-confirma-' || lpad(i::text, 8, '0'), pg_temp.sha('receb:' || i), 3, pg_temp.at(received_on, 0.4), 'u-1', pg_temp.at(received_on, 0.3), ${by} FROM buy WHERE received`);
    await run(`INSERT INTO public.purchase_receipt_lines (id, tenant_id, company_id, receipt_id, line_no, order_line_id, product_id, qty, purchase_unit, conversion_factor, stock_qty, unit_price_cents, product_cents,
        cost_cents, stock_movement_id, created_by)
      SELECT pg_temp.u('receb-linha:' || i), ${T}, pg_temp.u('receb:' || i), 1, pg_temp.u('pedido-linha:' || i), product_id, qty, 'UN', 1, qty, price, goods, cost, pg_temp.u('mov:receb:' || i), ${by} FROM buy WHERE received`);
    await run(`INSERT INTO public.purchase_receipt_line_reform_taxes (tenant_id, company_id, receipt_id, receipt_line_id, issued_on, treatment, cbs_cents, ibs_cents, mono_cbs_cents, mono_ibs_cents, selective_cents,
        added_to_cost_cents, cbs_credit_cents, ibs_credit_cents, credit_status, payable_cents, amount_due_source, created_by)
      SELECT ${T}, pg_temp.u('receb:' || i), pg_temp.u('receb-linha:' || i), GREATEST(day, '2027-01-01'::date), CASE WHEN k THEN 'soma_ao_custo' ELSE 'credito_a_confirmar' END, cbs, ibs, 0, 0, 0,
             CASE WHEN k THEN cbs + ibs ELSE 0 END, CASE WHEN k THEN 0 ELSE cbs END, CASE WHEN k THEN 0 ELSE ibs END, CASE WHEN k THEN 'sem_credito' ELSE 'a_confirmar' END, goods + cbs + ibs, 'calculado', ${by}
        FROM buy CROSS JOIN LATERAL (SELECT i % 10 = 0 AS k) AS t WHERE cbs > 0`);
    await run(`INSERT INTO public.purchase_returns (id, tenant_id, company_id, receipt_id, supplier_party_id, location_id, status, value_cents, finance_outcome, idempotency_key, request_fingerprint, confirmed_at, created_at, created_by)
      SELECT pg_temp.u('devol:' || i), ${T}, pg_temp.u('receb:' || i), pg_temp.u('fornecedor:' || supplier), pg_temp.u('deposito:' || (i % 2)), 'confirmada', 2 * price, 'sem_financeiro', 'volume-devol-' || lpad(i::text, 8, '0'),
             pg_temp.sha('devol:' || i), pg_temp.at(received_on, 0.9), pg_temp.at(received_on, 0.9), ${by} FROM buy WHERE returned`);
  }

  async function estoque(): Promise<void> {
    await run(`CREATE TEMP TABLE mov AS
      SELECT 'pdv:' || x.i || ':' || t.line AS key, t.prod, x.i % 2 AS loc, 'pos_sale' AS type, -t.qty AS qty, NULL::bigint AS value, x.at, 'pdv' AS origin, x.id::text AS origin_id, x.id AS sale_id, NULL::text AS reverses,
             'cogs.posted' AS event, 'pdv:' || x.i AS fact
        FROM pos AS x JOIN sale_item AS t ON t.kind = 'pdv' AND t.i = x.i
      UNION ALL SELECT 'pdv-volta:' || x.i || ':' || t.line, t.prod, x.i % 2, 'pos_reversal', t.qty, NULL, x.at + interval '1 hour', 'pdv', x.id::text, x.id, 'pdv:' || x.i || ':' || t.line, 'movement.reversed', 'pdv-volta:' || x.i
        FROM pos AS x JOIN sale_item AS t ON t.kind = 'pdv' AND t.i = x.i WHERE x.cancelled
      UNION ALL SELECT 'venda:' || s.i || ':' || t.line, t.prod, s.i % 2, 'sale_output', -t.qty, NULL, s.at, 'venda', s.id::text, NULL, NULL, 'cogs.posted', 'venda:' || s.i
        FROM sale AS s JOIN sale_item AS t ON t.sale_id = s.id WHERE s.kind = 'manual'
      UNION ALL SELECT 'venda-volta:' || s.i || ':' || t.line, t.prod, s.i % 2, 'sale_reversal', t.qty, NULL, s.at + interval '1 hour', 'venda', s.id::text, NULL, 'venda:' || s.i || ':' || t.line, 'movement.reversed', 'venda-volta:' || s.i
        FROM sale AS s JOIN sale_item AS t ON t.sale_id = s.id WHERE s.kind = 'manual' AND s.cancelled
      UNION ALL SELECT 'receb:' || i, prod, i % 2, 'purchase_receipt', qty, cost, pg_temp.at(received_on, 0.4), 'purchase_receipt', pg_temp.u('receb:' || i)::text, NULL, NULL, 'receipt.posted', 'receb:' || i FROM buy WHERE received
      UNION ALL SELECT 'devol:' || i, prod, i % 2, 'purchase_return', -2, NULL, pg_temp.at(received_on, 0.9), 'purchase_return', pg_temp.u('devol:' || i)::text, NULL, NULL, 'purchase_return.posted', 'devol:' || i FROM buy WHERE returned
      UNION ALL SELECT 'abertura:' || p.i || ':' || l, p.i, l, 'opening_balance', 20000, NULL, pg_temp.at('${VOLUME_FROM}'::date, 0) - interval '1 hour', 'abertura', p.id::text, NULL, NULL, NULL, NULL
        FROM prod AS p CROSS JOIN generate_series(0, 1) AS l WHERE NOT p.service`);
    // Peças de ordem de serviço e ajustes completam o total combinado.
    await run(`INSERT INTO mov SELECT CASE WHEN os THEN 'os:' ELSE 'ajuste:' END || i, 1 + floor(pg_temp.h('ap' || i) * ${products})::int, i % 2, CASE WHEN os THEN 'service_order_consume' ELSE 'adjustment' END,
             CASE WHEN os OR i % 3 = 0 THEN -1 ELSE 1 END, NULL, pg_temp.at('${VOLUME_FROM}'::date + floor(pg_temp.h('ad' || i) * ${DAYS})::int, pg_temp.h('ah' || i)), CASE WHEN os THEN 'ordem_servico' ELSE 'ajuste' END,
             pg_temp.u('outro:' || i)::text, NULL, NULL, CASE WHEN os THEN 'service_order.consumed' ELSE 'adjustment.posted' END, 'outro:' || i
        FROM generate_series(1, GREATEST(${n(300_000)} - (SELECT count(*)::int FROM mov), 2)) AS i CROSS JOIN LATERAL (SELECT i % 2 = 0 AS os) AS t`);
    await run('UPDATE mov AS m SET value = m.qty * p.cost FROM prod AS p WHERE p.i = m.prod AND m.value IS NULL');
    for (const table of ['mov']) await run(`ANALYZE pg_temp.${table}`);
    await run(`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, sale_id, movement_type, quantity, previous_stock, resulting_stock, reason, effect_key, created_by, created_at, location_id,
        value_cents, previous_value_cents, resulting_value_cents, origin_kind, origin_id, reverses_movement_id, returned_movement_id, fingerprint)
      SELECT pg_temp.u('mov:' || c.key), ${T}, p.id, c.sale_id, c.type, c.qty, c.stock - c.qty, c.stock, 'SINTETICO', 'volume:' || c.key, ${by}, c.at, pg_temp.u('deposito:' || c.loc), c.value, c.worth - c.value, c.worth,
             c.origin, c.origin_id, pg_temp.u('mov:' || c.reverses), CASE WHEN c.type = 'purchase_return' THEN pg_temp.u('mov:receb:' || split_part(c.key, ':', 2)) END, pg_temp.sha(c.key)
        FROM (SELECT m.*, sum(m.qty) OVER w AS stock, sum(m.value) OVER w AS worth FROM mov AS m WINDOW w AS (PARTITION BY m.prod ORDER BY m.at, m.key ROWS UNBOUNDED PRECEDING)) AS c
        JOIN prod AS p ON p.i = c.prod ORDER BY c.at, c.key`);
    await run(`INSERT INTO public.inventory_item_stock (tenant_id, company_id, product_id, item_id, variant_id, stock, stock_value_cents, created_by)
      SELECT ${T}, p.id, p.item, p.variant, sum(m.qty), sum(m.value), ${by} FROM mov AS m JOIN prod AS p ON p.i = m.prod GROUP BY p.id, p.item, p.variant`);
    await run(`INSERT INTO public.inventory_location_balances (tenant_id, company_id, location_id, product_id, on_hand, created_by)
      SELECT ${T}, pg_temp.u('deposito:' || m.loc), p.id, sum(m.qty), ${by} FROM mov AS m JOIN prod AS p ON p.i = m.prod GROUP BY p.id, m.loc`);
    await run(`INSERT INTO public.purchase_return_lines (id, tenant_id, company_id, return_id, line_no, receipt_line_id, product_id, qty, stock_movement_id, value_cents, created_by)
      SELECT pg_temp.u('devol-linha:' || i), ${T}, pg_temp.u('devol:' || i), 1, pg_temp.u('receb-linha:' || i), product_id, 2, pg_temp.u('mov:devol:' || i), 2 * price, ${by} FROM buy WHERE returned`);
    // Um evento contábil por operação, com uma linha por movimento. As saídas entram antes dos estornos que apontam para elas.
    await run(`INSERT INTO public.accounting_events (id, tenant_id, company_id, event_type, type_version, schema_version, occurred_on, competence, recorded_at, timezone, source_domain, source_entity, source_entity_id, source_event_id,
        currency, total_cents, payload, payload_sha256, reversal_of, actor_id, actor_kind, created_by)
      SELECT pg_temp.u('evento:' || f.fact), ${T}, 'inventory.' || f.event, 1, 1, f.day, to_char(f.day, 'YYYY-MM'), f.at, '${VOLUME_TIME_ZONE}', 'inventory', 'inventory_stock_movements', f.origin || ':' || f.origin_id,
             'inventory.' || f.event || ':' || pg_temp.u('evento:' || f.fact), 'BRL', f.total, jsonb_build_object('type', 'inventory.' || f.event, 'lines', f.lines, 'totalCents', f.total, 'currency', 'BRL'),
             pg_temp.sha(f.fact), CASE WHEN f.event = 'movement.reversed' THEN pg_temp.u('evento:' || replace(f.fact, '-volta', '')) END, ${by}, 'system', ${by}
        FROM (SELECT m.fact, m.event, m.origin, m.origin_id, min(m.at) AS at, (min(m.at) AT TIME ZONE '${VOLUME_TIME_ZONE}')::date AS day, sum(m.value) AS total,
                     jsonb_agg(jsonb_build_object('role', 'valor_estoque', 'basis', NULL, 'productId', p.id, 'categoryId', NULL, 'locationId', pg_temp.u('deposito:' || m.loc), 'movementId', pg_temp.u('mov:' || m.key),
                       'amountCents', m.value, 'costCenterId', NULL, 'bankAccountId', NULL, 'ledgerEntryId', NULL) ORDER BY m.key) AS lines
                FROM mov AS m JOIN prod AS p ON p.i = m.prod WHERE m.event IS NOT NULL GROUP BY m.fact, m.event, m.origin, m.origin_id) AS f
       ORDER BY f.at, f.fact`);
  }

  async function notas(): Promise<void> {
    await run(`CREATE FUNCTION pg_temp.check_digit(k text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
      $f$ SELECT CASE WHEN sum(substr(k, 44 - i, 1)::int * (2 + (i - 1) % 8)) % 11 < 2 THEN '0' ELSE (11 - sum(substr(k, 44 - i, 1)::int * (2 + (i - 1) % 8)) % 11)::text END FROM generate_series(1, 43) AS i $f$`);
    await run(`CREATE TEMP TABLE note AS SELECT q.*, LEAST(q.day + 10, '${VOLUME_TO}'::date) AS returned_on, GREATEST(q.cents / 3, 1) AS returned_cents,
             pg_temp.u('nota:' || q.n) AS id, CASE WHEN q.n % 85 = 0 THEN pg_temp.u('nota-devolucao:' || q.n) END AS return_id
        FROM (SELECT row_number() OVER (ORDER BY s.at, s.id) AS n, s.id AS sale_id, x.id AS pos_id, s.customer, s.day, s.at, s.cents, s.kind = 'pdv' AS pdv
                FROM sale AS s LEFT JOIN pos AS x ON s.kind = 'pdv' AND x.i = s.i WHERE NOT s.cancelled AND s.kind <> 'contrato') AS q`);
    await run('ANALYZE pg_temp.note');
    const columns = `INSERT INTO public.fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash, issue_request_hash, provider_status, provider_http_status, canonical_status, environment, authority, purpose,
        origin_kind, origin_id, fact_date, document_cents, referenced_document_id, access_key, protocol, number, series, processed_at, created_by, created_at, updated_at)`;
    const fields = (key: string, purpose: 'normal' | 'devolucao'): string => `${T}, 'nfe', md5(${key}), pg_temp.sha(${key}), pg_temp.sha(${key}), 'autorizado', 200, 'autorizada', 'simulacao', 'simulador', '${purpose}'`;
    const proof = (number: string): string => `k.head || pg_temp.check_digit(k.head), lpad((${number})::text, 15, '0'), (${number})::text, '1'`;
    const head = (day: string, number: string): string => `CROSS JOIN LATERAL (SELECT '35' || to_char(${day}, 'YYMM') || '12345678000195' || '55' || '001' || lpad((${number})::text, 9, '0') || '1' || lpad((${number})::text, 8, '0') AS head) AS k`;
    await run(`${columns} SELECT id, ${fields("'nota:' || id", 'normal')}, CASE WHEN pdv THEN 'pdv' ELSE 'venda' END, COALESCE(pos_id, sale_id)::text, day, cents, NULL, ${proof('n')}, at, ${by}, at, at
        FROM note ${head('day', 'n')} ORDER BY at, id`);
    await run(`INSERT INTO public.fiscal_document_origins (id, tenant_id, company_id, fiscal_document_id, origin_kind, origin_id, sales_document_id, pos_sale_id, total_cents, created_at, created_by)
      SELECT pg_temp.u('nota-origem:' || n), ${T}, id, CASE WHEN pdv THEN 'pdv' ELSE 'venda' END, COALESCE(pos_id, sale_id)::text, sale_id, pos_id, cents, at, ${by} FROM note ORDER BY at, id`);
    await run(`${columns} SELECT return_id, ${fields("'devolucao:' || id", 'devolucao')}, 'devolucao', id::text, returned_on, returned_cents, id, ${proof('50000000 + n')}, r.at, ${by}, r.at, r.at
        FROM note ${head('returned_on', '50000000 + n')} CROSS JOIN LATERAL (SELECT pg_temp.at(returned_on, 0.5) AS at) AS r WHERE return_id IS NOT NULL`);
  }

  async function financeiro(): Promise<void> {    await run(`CREATE TEMP TABLE title AS
      SELECT s.kind || ':' || s.i AS key, 'receber' AS direction, COALESCE(c.party_id, pg_temp.u('cliente:' || s.customer)) AS party_id, CASE s.kind WHEN 'manual' THEN 'venda' ELSE s.kind END AS origin,
             CASE WHEN s.kind = 'pdv' THEN x.id ELSE s.id END::text AS origin_ref, s.day, s.at, s.cents,
             CASE WHEN s.kind = 'manual' AND s.i % 5 = 0 THEN 3 ELSE 1 END AS parts, CASE s.kind WHEN 'contrato' THEN ${cat('servicos')} ELSE ${cat('vendas_produtos')} END AS category_id
        FROM sale AS s LEFT JOIN public.sales_contracts AS c ON c.tenant_id = '${tenantId}' AND c.company_id = '${companyId}' AND c.id = s.contract
        LEFT JOIN pos AS x ON s.kind = 'pdv' AND x.i = s.i
       WHERE NOT s.cancelled AND (s.kind <> 'pdv' OR s.i % 2 = 1)
      UNION ALL SELECT 'compra:' || i, 'pagar', pg_temp.u('fornecedor:' || supplier), 'compra', pg_temp.u('receb:' || i)::text, received_on, pg_temp.at(received_on, 0.4), goods, 1, ${cat('fornecedores_insumos')} FROM buy WHERE received
      UNION ALL SELECT 'despesa:' || i, 'pagar', pg_temp.u('fornecedor:' || (1 + i % ${suppliers})), 'manual', NULL, f.day, pg_temp.at(f.day, 0.2), 5000 + (pg_temp.h('dv' || i) * 300000)::int, 1,
             (ARRAY[${cat('aluguel')}, ${cat('marketing')}, ${cat('salarios_encargos')}, ${cat('sistemas_assinaturas')}])[1 + i % 4]
        FROM generate_series(1, ${expenses}) AS i CROSS JOIN LATERAL (SELECT '${VOLUME_FROM}'::date + floor(pg_temp.h('dd' || i) * ${DAYS})::int AS day) AS f`);
    for (const table of ['title']) await run(`ANALYZE pg_temp.${table}`);
    await run(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, origin, origin_ref, total_cents, installments_count, owner_id, search_text, created_at, updated_at, created_by)
      SELECT pg_temp.u('titulo:' || key), ${T}, direction, party_id, 'Título ' || key || ' SINTETICO', day, origin, origin_ref, cents, parts, 'u-' || (abs(hashtext(key)) % 8), 'titulo sintetico', at, at, ${by} FROM title ORDER BY at, key`);
    await run(`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, cost_center_id, amount_cents, created_by)
      SELECT ${T}, pg_temp.u('titulo:' || key), 1, category_id, pg_temp.u('centro:' || (abs(hashtext(key)) % 4)), cents, ${by} FROM title`);
    await run(`CREATE TEMP TABLE parcel AS SELECT t.key || ':' || k AS key, t.key AS title, t.direction, t.party_id, t.category_id, t.at, k, t.day + 30 * k AS due,
             CASE WHEN k = t.parts THEN t.cents - (t.cents / t.parts) * (t.parts - 1) ELSE t.cents / t.parts END AS cents, t.day + 30 * k + floor(pg_temp.h('pg' || t.key || k) * 12)::int - 4 AS pays
        FROM title AS t CROSS JOIN LATERAL generate_series(1, t.parts) AS k`);
    // Pagas primeiro as que vencem antes: o que está em aberto fica no fim da linha do tempo, mais 1 em 40 esquecida.
    await run(`CREATE TEMP TABLE paid AS SELECT p.*, row_number() OVER (ORDER BY abs(hashtext(p.key)) % 40 = 0, p.pays, p.key) AS r, abs(hashtext(p.key)) % 3 AS account FROM parcel AS p WHERE p.pays <= '${VOLUME_TO}'::date`);
    await run(`DELETE FROM paid WHERE r > ${n(200_000)} - (SELECT count(*) FROM title) - ${2 * transfers} - ${2 * penalties} - (SELECT count(return_id) FROM note)`);
    await run('ALTER TABLE paid ADD COLUMN interest bigint NOT NULL DEFAULT 0');
    await run(`UPDATE paid SET interest = 1 + cents / 100 WHERE key IN (SELECT key FROM paid WHERE direction = 'receber' ORDER BY md5(key) LIMIT ${penalties})`);
    for (const table of ['parcel', 'paid']) await run(`ANALYZE pg_temp.${table}`);
    await run(`INSERT INTO public.fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, status, paid_cents, owner_id, created_at, updated_at, created_by)
      SELECT pg_temp.u('parcela:' || p.key), ${T}, pg_temp.u('titulo:' || p.title), p.k, p.due, p.cents, CASE WHEN d.key IS NULL THEN 'aberta' ELSE 'paga' END, CASE WHEN d.key IS NULL THEN 0 ELSE p.cents END,
             'u-' || (abs(hashtext(p.title)) % 8), p.at, p.at, ${by} FROM parcel AS p LEFT JOIN paid AS d ON d.key = p.key ORDER BY p.at, p.key`);
    await run(`INSERT INTO public.fin_settlements (id, tenant_id, company_id, installment_id, kind, paid_on, bank_account_id, principal_cents, interest_cents, total_cents, fine_cents, discount_cents, method, source, idempotency_key, created_at, created_by)
      SELECT pg_temp.u('baixa:' || key), ${T}, pg_temp.u('parcela:' || key), 'baixa', pays, pg_temp.u('conta:' || account), cents, interest, cents + interest, 0, 0, 'pix', 'manual', 'volume-baixa-' || key, pg_temp.at(pays, 0.5), ${by}
        FROM paid ORDER BY pays, key`);
    await run(`INSERT INTO public.fin_transfers (id, tenant_id, company_id, from_account_id, to_account_id, amount_cents, transfer_date, description, created_by)
      SELECT pg_temp.u('transf:' || i), ${T}, pg_temp.u('conta:' || (i % 3)), pg_temp.u('conta:' || ((i + 1) % 3)), 10000 + i, '${VOLUME_FROM}'::date + (i * 7) % ${DAYS}, 'Transferência SINTETICO', ${by} FROM generate_series(1, ${transfers}) AS i`);
    const entry = `INSERT INTO public.fin_ledger_entries (id, tenant_id, company_id, basis, entry_date, amount_cents, category_id, cost_center_id, bank_account_id, party_id, document_id, installment_id, settlement_id, transfer_id,
      source_kind, description, created_at, created_by)`;
    const sign = "CASE WHEN direction = 'receber' THEN 1 ELSE -1 END";
    const center = (key: string) => `pg_temp.u('centro:' || (abs(hashtext(${key})) % 4))`;
    await run(`${entry} SELECT pg_temp.u('razao:titulo:' || key), ${T}, 'competencia', day, ${sign} * cents, category_id, ${center('key')}, NULL, party_id, pg_temp.u('titulo:' || key), NULL, NULL, NULL, 'documento', 'Título SINTETICO', at, ${by}
        FROM title ORDER BY at, key`);
    await run(`${entry} SELECT pg_temp.u('razao:baixa:' || key), ${T}, 'caixa', pays, ${sign} * cents, category_id, ${center('title')}, pg_temp.u('conta:' || account), party_id, pg_temp.u('titulo:' || title), pg_temp.u('parcela:' || key),
             pg_temp.u('baixa:' || key), NULL, 'baixa_principal', 'Baixa SINTETICO', pg_temp.at(pays, 0.5), ${by} FROM paid ORDER BY pays, key`);
    await run(`${entry} SELECT pg_temp.u('razao:juros:' || b || ':' || key), ${T}, b, pays, interest, ${cat('juros_recebidos')}, ${center('title')}, CASE WHEN b = 'caixa' THEN pg_temp.u('conta:' || account) END, party_id, pg_temp.u('titulo:' || title),
             pg_temp.u('parcela:' || key), pg_temp.u('baixa:' || key), NULL, 'baixa_juros', 'Juros SINTETICO', pg_temp.at(pays, 0.5), ${by} FROM paid CROSS JOIN unnest(ARRAY['caixa', 'competencia']) AS b WHERE interest > 0`);
    await run(`${entry} SELECT pg_temp.u('razao:transf:' || i || ':' || s), ${T}, 'caixa', '${VOLUME_FROM}'::date + (i * 7) % ${DAYS}, s * (10000 + i), NULL, NULL, pg_temp.u('conta:' || ((i + (s + 1) / 2) % 3)), NULL, NULL, NULL, NULL,
             pg_temp.u('transf:' || i), 'transferencia', 'Transferência SINTETICO', '${VOLUME_FROM}', ${by} FROM generate_series(1, ${transfers}) AS i CROSS JOIN unnest(ARRAY[-1, 1]) AS s`);
    // Devolução de venda: crédito do cliente em aberto, como `finance/returns/return.service.ts` grava quando não há título aberto.
    const credit = `FROM note WHERE return_id IS NOT NULL`;
    await run(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, origin, origin_ref, total_cents, installments_count, owner_id, search_text, created_at, updated_at, created_by)
      SELECT pg_temp.u('credito:' || n), ${T}, 'pagar', pg_temp.u('cliente:' || customer), 'Crédito do cliente por devolução SINTETICO', returned_on, 'nota_fiscal', return_id::text, returned_cents, 1, 'u-1', 'titulo sintetico',
             pg_temp.at(returned_on, 0.5), pg_temp.at(returned_on, 0.5), ${by} ${credit}`);
    await run(`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by)
      SELECT ${T}, pg_temp.u('credito:' || n), 1, ${cat('devolucoes')}, returned_cents, ${by} ${credit}`);
    await run(`INSERT INTO public.fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, status, paid_cents, owner_id, created_at, updated_at, created_by)
      SELECT pg_temp.u('parcela-credito:' || n), ${T}, pg_temp.u('credito:' || n), 1, returned_on, returned_cents, 'aberta', 0, 'u-1', pg_temp.at(returned_on, 0.5), pg_temp.at(returned_on, 0.5), ${by} ${credit}`);
    await run(`${entry} SELECT pg_temp.u('razao:credito:' || n), ${T}, 'competencia', returned_on, -returned_cents, ${cat('devolucoes')}, NULL, NULL, pg_temp.u('cliente:' || customer), pg_temp.u('credito:' || n), NULL, NULL, NULL, 'documento',
             'Devolução SINTETICO', pg_temp.at(returned_on, 0.5), ${by} ${credit}`);
  }

  async function relacionamento(): Promise<void> {
    await run(`INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name, created_by) VALUES (pg_temp.u('funil'), ${T}, 'Funil SINTETICO', ${by})`);
    await run(`INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, "position", kind, created_by)
      SELECT pg_temp.u('etapa:' || k), ${T}, pg_temp.u('funil'), 'Etapa ' || k || ' SINTETICO', o, k, ${by} FROM unnest(ARRAY['aberta', 'ganha', 'perdida']) WITH ORDINALITY AS s(k, o)`);
    await run(`INSERT INTO public.crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, party_id, title, value, owner_id, status, lost_reason, won_at, lost_at, search_text, created_at, updated_at, created_by)
      SELECT pg_temp.u('oport:' || i), ${T}, pg_temp.u('funil'), pg_temp.u('etapa:' || f.st), pg_temp.u('cliente:' || (1 + i % ${customers})), 'Oportunidade ' || i || ' SINTETICO', 100 + i % 5000, 'u-' || (i % 8), f.st,
             CASE WHEN f.st = 'perdida' THEN 'Preço' END, CASE WHEN f.st = 'ganha' THEN f.at + interval '5 days' END, CASE WHEN f.st = 'perdida' THEN f.at + interval '5 days' END, 'oportunidade ' || i, f.at, f.at, ${by}
        FROM generate_series(1, ${n(20_000)}) AS i
       CROSS JOIN LATERAL (SELECT (ARRAY['aberta', 'ganha', 'perdida'])[1 + i % 3] AS st, pg_temp.at('${VOLUME_FROM}'::date + floor(pg_temp.h('cr' || i) * ${DAYS - 6})::int, 0.1) AS at) AS f`);
    await run(`INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES (pg_temp.u('fila'), ${T}, 'Fila SINTETICO')`);
    // Contatos do WhatsApp: os primeiros têm o telefone de um cliente; o resto não é de ninguém.
    await run(`INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, phone, created_at, updated_at)
      SELECT pg_temp.u('contato:' || i), ${T}, 'meta_whatsapp', ${phone('i')}, 'Contato ' || i || ' SINTETICO', '+' || ${phone('i')}, '${VOLUME_FROM}', '${VOLUME_FROM}' FROM generate_series(1, ${contacts}) AS i`);
    await run(`INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, channel, status, customer_name, search_text, created_at, updated_at)
      SELECT pg_temp.u('conversa:' || i), ${T}, CASE WHEN i % 4 > 0 THEN pg_temp.u('contato:' || (1 + i % ${contacts})) END, pg_temp.u('fila'), CASE WHEN i % 4 > 0 THEN 'meta_whatsapp' ELSE 'web_chat' END, (ARRAY['open', 'pending', 'resolved', 'resolved'])[1 + i % 4], 'Cliente ' || i || ' SINTETICO', 'cliente ' || i, f.at, f.at
        FROM generate_series(1, ${n(20_000)}) AS i CROSS JOIN LATERAL (SELECT pg_temp.at('${VOLUME_FROM}'::date + floor(pg_temp.h('cv' || i) * ${DAYS})::int, 0.2) AS at) AS f`);
    await run(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, search_text, created_at, updated_at, created_by, updated_by)
      SELECT pg_temp.u('registro:' || r || i), ${T}, r, jsonb_build_object('title', 'Registro ' || i || ' SINTETICO', 'status', CASE WHEN r = 'tasks' THEN (ARRAY['done', 'Pendente'])[1 + i % 2] ELSE (ARRAY['resolvido', 'aberto'])[1 + i % 2] END,
             'priority', 'Alta', 'ownerId', 'u-' || (i % 8), 'clientId', pg_temp.u('cliente:' || (1 + i % ${customers})), 'dueAt', to_char(f.day, 'YYYY-MM-DD')), 'registro ' || i, pg_temp.at(f.day, 0), pg_temp.at(f.day, 0), 'u-1', 'u-1'
        FROM unnest(ARRAY['tasks', 'whatsapp']) AS r CROSS JOIN generate_series(1, ${n(10_000)}) AS i
       CROSS JOIN LATERAL (SELECT '${VOLUME_FROM}'::date + floor(pg_temp.h('rg' || r || i) * ${DAYS})::int AS day) AS f`);
  }
}

const LOCAL_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '::1', '[::1]'];
/** `dz23_test` é o banco do CI; `dz23_f6_<tarefa>`, o descartável de cada tarefa. Qualquer outro nome é recusado. */
const DISPOSABLE_DATABASE = /^dz23_(?:test|f6_[a-z0-9_]+)$/u;

function assertDisposableTarget(host: unknown, database: unknown, environment: string | undefined): void {
  if (environment === 'production' || typeof host !== 'string' || !LOCAL_HOSTS.includes(host)) throw new Error('VOLUME_DATABASE_NOT_LOCAL');
  if (typeof database !== 'string' || !DISPOSABLE_DATABASE.test(database)) throw new Error('VOLUME_DATABASE_NOT_DISPOSABLE');
}

/** Só esta máquina, só banco de teste pelo nome e nunca produção: o gerador desliga gatilhos de proteção durante a carga. */
export function assertDisposableDatabase(url: string, environment: string | undefined): void {
  const target = new URL(url);
  // Parâmetro na URL (`?host=`) troca o servidor de verdade: não é aceito.
  if (target.search !== '') throw new Error('VOLUME_DATABASE_NOT_LOCAL');
  assertDisposableTarget(target.hostname, target.pathname.slice(1), environment);
}

/** A mesma regra na conexão já aberta, com o nome que o próprio banco responde: cobre quem chama o gerador sem passar pela linha de comando. */
async function assertDisposableConnection(client: Client): Promise<void> {
  const { rows } = await client.query<{ name: string }>('SELECT current_database()::text AS name');
  assertDisposableTarget(client.host, rows[0]?.name, process.env.NODE_ENV);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const url = process.env.DATABASE_MIGRATION_URL?.trim();
  if (!url || !args.includes('--confirmar')) {
    console.error('Uso: DATABASE_MIGRATION_URL=<banco descartável local> npx tsx scripts/relatorios/gerar-volume-sintetico.ts --confirmar [--escala 1]');
    process.exitCode = 1;
    return;
  }
  assertDisposableDatabase(url, process.env.NODE_ENV);
  const at = args.indexOf('--escala');
  const client = new Client({ connectionString: url, application_name: 'dz23-volume-sintetico' });
  await client.connect();
  try {
    console.log(JSON.stringify(await generateReportsVolume(client, at >= 0 ? { scale: Number(args[at + 1]) } : {}), null, 2));
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const failure = error as { message?: string; code?: string; detail?: string; constraint?: string };
    console.error(JSON.stringify({ ok: false, message: failure.message, code: failure.code, constraint: failure.constraint, detail: failure.detail }));
    process.exitCode = 1;
  });
}
