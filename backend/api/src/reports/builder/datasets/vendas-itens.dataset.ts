import { sql } from 'drizzle-orm';

import { SALES_ORIGINS } from '../../../../../shared/src/sales.js';
import { decideAccess } from '../../../access-control/access-policy.js';
import { salesBaseExcludingMirrors } from '../../library/sales-channel.reader.js';
import { SALE_ITEM_NET, collectedTaxJoin, posItemTaxes, saleItemTaxJoin } from '../../library/sales-channel.sql.js';
import { accessWithOwnerFilter, isOwnOnly, milliHalfEven, textContainsFilter, textInFilter, unitScopeCondition, uuidInFilter } from '../compile.js';
import { productOrVariantFilter, variantNameJoin } from './variant-name.js';

import type { SQL } from 'drizzle-orm';
import type { Period } from '../../../../../shared/src/report-period.js';
import type { Dataset, DatasetDimension, DatasetFilter, DatasetMeasure, DatasetScope, DatasetSelection } from '../dataset.types.js';

/*
 * F6-B3 → F6-D1 — conjunto `vendas_itens` (REQ-F6-010, REQ-F6-036; ADR-0009 §2.7): itens das vendas, com a MESMA regra de
 * contagem única do relatório de vendas por canal da biblioteca (C5, `library/sales.report.ts`). Na onda 4 a D1 passou a ser
 * dona deste arquivo e trocou a base (antes: só `sales_documents`, com a venda do PDV entrando pelo espelho):
 *   - canal Vendas = itens das vendas confirmadas de Vendas pela data de emissão SEM os espelhos do PDV
 *     (`salesBaseExcludingMirrors` da C5): cancelada não entra; valor do item líquido de desconto (o da linha e o rateado do
 *     cabeçalho), sem frete nem outros custos — a regra da F2-C8 por item;
 *   - canal PDV = itens das vendas CONCLUÍDAS do caixa (`pos_sales`/`pos_sale_items`), pelo dia da venda no fuso da empresa (a regra
 *     do relatório do caixa, F5-R1; R27-B6: sem CBS, IBS, IPI e ICMS-ST cobrados, pela composição da venda, nos dois canais); valor do item = arredondamento NBR 5891 de quantidade × preço − desconto do item − a
 *     parte do desconto da venda, rateado pelo MAIOR RESTO na ordem dos itens (o mesmo `allocateProportionally` do relatório
 *     do caixa, aqui em SQL). A venda do PDV conta UMA vez, aqui; o espelho dela em Vendas fica fora.
 * Assim a soma do construtor por produto é o faturamento consolidado da biblioteca (prova no Postgres em
 * `f6-construtor.integration.test.ts`: 62000 = P1 42000 + P2 20000).
 *
 * Acesso = o da fonte, por canal (o mesmo do relatório de vendas por canal):
 *   - o conjunto exige `sales.view`; "só os seus" de vendas → só as vendas de que a pessoa é dona (`s.owner_id`);
 *   - o canal PDV exige também `pos.view` (sem ele o canal fica de fora e o resultado sai "parcial"); "só os seus" do caixa →
 *     só as vendas dos turnos que a pessoa abriu (`r.created_by`); unidade do caixa: o dono vê todas, os demais SEMPRE a lista
 *     (vazia = só vendas sem unidade).
 *
 * Forma (sem SQL do usuário): `public.companies` ancora a empresa da leitura (o RLS de `companies` também confere) e os dois
 * canais entram como uma união em subconsulta — `s`, um registro por item, com as colunas da venda dele — com as mesmas
 * colunas nos dois lados; dimensões, medidas e filtros só usam as colunas de `s` e dos cadastros (`p`, `pa`, `sp`). O
 * fuso da empresa entra como PARÂMETRO, dentro da base; as dimensões ficam sem parâmetro.
 */

/**
 * Id do cadastro guardado como texto pelo caixa → uuid; qualquer outro texto → nulo. O molde (36 letras, traços nos lugares certos) mais a
 * validação do próprio Postgres aceitam os mesmos textos que a expressão regular de antes, seis vezes mais rápido (FIX-PERF-2).
 */
const uuidOf = (column: SQL): SQL => sql`CASE WHEN ${column} LIKE '________-____-____-____-____________' AND pg_catalog.pg_input_is_valid(${column}, 'uuid') THEN ${column}::uuid END`;

/** O caixa (canal PDV) entra para quem vê: `pos.view` (o dono sempre). */
const posVisible = (scope: DatasetScope): boolean => decideAccess(scope.actorId, scope.access, { resource: 'pos', action: 'view' }).allowed;

/** As colunas da venda e do item que a definição usa (dimensões, filtros e contagem de vendas). */
function usedColumns(selection: DatasetSelection | undefined): { columns: SQL; byItem: boolean; seller: boolean } {
  const asks = (key: string): boolean => !selection || selection.dimensions.includes(key) || selection.filters.some((filter) => filter.key === key);
  const used: Array<[boolean, SQL]> = [
    [!selection || selection.measures.includes('vendas_quantidade'), sql`l.id`],
    [asks('origem'), sql`l.origin`],
    [asks('cliente'), sql`l.party_id, l.cliente_rotulo`],
    [asks('vendedor'), sql`l.salesperson_id, l.vendedor_rotulo`],
    [asks('produto'), sql`l.item_id, l.nome_item`],
    [asks('descricao'), sql`l.description`],
  ];
  return {
    columns: sql.join([sql`l.tenant_id, l.company_id, l.canal, l.issue_date`, ...used.filter(([wanted]) => wanted).map(([, column]) => column)], sql`, `),
    // Sem dimensão (o total) somar antes não adianta: sai uma linha só.
    byItem: asks('produto') || asks('descricao') || selection?.dimensions.length === 0, seller: asks('vendedor'),
  };
}

/**
 * Os itens dos dois canais, cada linha já com a venda dela, no escopo de quem vê em cada canal e no período. F6-H2: venda e item saem
 * JUNTOS de cada canal. Em dois blocos ligados depois (`s` × `i`), o banco não estimava a ligação e, com LIMIT, comparava cada venda
 * com todos os itens (mais de 15 s em "dia + produto" com 100 mil vendas).
 * PDV: valor do item pela regra do relatório do caixa — `round_half_even(qtd_milésimos × preço ÷ 1000)
 * − desconto do item − parte do desconto da venda`; o desconto da venda é rateado pelo MAIOR RESTO (piso de cada parte;
 * o que sobra, um centavo por vez, para os maiores restos; empate → o item que veio antes), só quando há desconto e algum
 * item positivo. O rateio é por venda, então deixar uma venda inteira de fora não muda nenhuma parte das outras.
 * Quantidade `numeric(12,3)` × 1000 é exata. `item_id` = a variação, quando há (o caixa já grava o id dela).
 * FIX-PERF-2: venda do caixa sem desconto (a maioria) não passa pelo rateio, que ordena linha por linha; e, quando a definição não olha o
 * item, cada bloco já sai somado só pelas colunas que ela usa (o banco soma em paralelo e a contagem de vendas continua por `id`).
 */
function soldItems(scope: DatasetScope, period: Period, selection?: DatasetSelection): SQL {
  const { columns, byItem, seller } = usedColumns(selection);
  const block = (lines: SQL): SQL => (byItem
    ? sql`SELECT ${columns}, l.quantidade_milli, l.valor_cents FROM (${lines}) AS l`
    : sql`SELECT ${columns}, SUM(l.quantidade_milli)::bigint AS quantidade_milli, SUM(l.valor_cents)::bigint AS valor_cents FROM (${lines}) AS l GROUP BY ${columns}`);

  const salesConditions: SQL[] = [salesBaseExcludingMirrors(scope, 'd'), sql`d.issue_date BETWEEN ${period.from}::date AND ${period.to}::date`];
  if (isOwnOnly(scope.access, 'sales')) salesConditions.push(sql`d.owner_id = ${scope.actorId}`);
  const sales = block(sql`SELECT d.tenant_id, d.company_id, d.id, 'vendas'::text AS canal, d.origin, d.party_id, 'Cliente sem cadastro'::text AS cliente_rotulo,
      d.salesperson_id, 'Sem vendedor'::text AS vendedor_rotulo, d.issue_date,
      COALESCE(i.variant_id, i.item_id) AS item_id, i.description, NULL::text AS nome_item, ${milliHalfEven(sql`i.quantity`)} AS quantidade_milli,
      (${SALE_ITEM_NET} * 100)::bigint AS valor_cents
    FROM public.sales_documents AS d
    JOIN public.sales_document_items AS i ON i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id
    ${collectedTaxJoin(scope, 'vendas', sql`d.id`)} ${saleItemTaxJoin(scope)}
    WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND ${sql.join(salesConditions, sql` AND `)}`);
  if (!posVisible(scope)) return sales;

  const posConditions: SQL[] = [
    sql`ps.tenant_id = ${scope.tenantId}`, sql`ps.company_id = ${scope.companyId}`, sql`ps.deleted_at IS NULL`, sql`ps.status = 'concluida'`,
    sql`ps.business_date BETWEEN ${period.from}::date AND ${period.to}::date`,
  ];
  const units = unitScopeCondition(sql`ps.business_unit_id`, scope);
  if (units) posConditions.push(units);
  const ownOnly = isOwnOnly(scope.access, 'pos');
  if (ownOnly) posConditions.push(sql`r.created_by = ${scope.actorId}`);
  // O turno do caixa só entra para dar o nome do operador ou para o "só os seus".
  const register = seller || ownOnly
    ? sql`LEFT JOIN public.pos_cash_registers AS r ON r.tenant_id = ps.tenant_id AND r.company_id = ps.company_id AND r.id = ps.register_id` : sql``;
  const gross = sql`((pi.quantity * 1000)::bigint * pi.unit_price_cents)`;
  /** As linhas do caixa das vendas que passam em `which`, com o valor antes do desconto da venda. */
  const posLines = (which: SQL): SQL => sql`SELECT ps.tenant_id, ps.company_id, pi.sale_id AS id, 'pdv'::text AS canal, 'pdv'::text AS origin, ${uuidOf(sql`ps.client_id`)} AS party_id,
      CASE WHEN ps.client_id IS NULL THEN 'Sem cliente informado' ELSE 'Cliente do caixa sem cadastro' END AS cliente_rotulo,
      NULL::uuid AS salesperson_id, ${seller ? sql`COALESCE('Caixa: ' || r.operator, 'Caixa sem operador')` : sql`NULL::text`} AS vendedor_rotulo, ps.business_date AS issue_date,
      ${uuidOf(sql`pi.product_id`)} AS item_id, pi.name AS description, pi.name AS nome_item, (pi.quantity * 1000)::bigint AS quantidade_milli,
      ps.discount_cents AS desconto_venda, pi.created_at, pi.id AS item,
      CASE WHEN pi.quantity = 1 THEN pi.unit_price_cents
           ELSE ${gross} / 1000 + CASE WHEN ${gross} % 1000 > 500 OR (${gross} % 1000 = 500 AND (${gross} / 1000) % 2 = 1) THEN 1 ELSE 0 END END - pi.discount_cents AS valor_cents
    FROM public.pos_sale_items AS pi
    JOIN public.pos_sales AS ps ON ps.tenant_id = pi.tenant_id AND ps.company_id = pi.company_id AND ps.id = pi.sale_id
    ${register}
   WHERE pi.tenant_id = ${scope.tenantId} AND pi.company_id = ${scope.companyId} AND ${sql.join(posConditions, sql` AND `)} AND ${which}`;
  const whole = block(posLines(sql`ps.discount_cents <= 0`));
  const shared = block(sql`SELECT k.tenant_id, k.company_id, k.id, k.canal, k.origin, k.party_id, k.cliente_rotulo, k.salesperson_id, k.vendedor_rotulo, k.issue_date, k.item_id, k.description, k.nome_item, k.quantidade_milli,
      k.linha_cents - k.parte_piso - CASE WHEN k.posicao_resto <= k.sobra THEN 1 ELSE 0 END AS valor_cents
    FROM (
      SELECT w.*, ROW_NUMBER() OVER (PARTITION BY w.id ORDER BY w.resto DESC, w.created_at, w.item) AS posicao_resto,
             w.desconto_rateado - (SUM(w.parte_piso) OVER (PARTITION BY w.id))::bigint AS sobra
        FROM (
          SELECT b.*,
                 CASE WHEN b.soma_linhas > 0 THEN (b.desconto_venda * b.linha_cents) / b.soma_linhas ELSE 0 END AS parte_piso,
                 CASE WHEN b.soma_linhas > 0 THEN (b.desconto_venda * b.linha_cents) % b.soma_linhas ELSE 0 END AS resto,
                 CASE WHEN b.soma_linhas > 0 THEN b.desconto_venda ELSE 0 END AS desconto_rateado
            FROM (SELECT p.*, p.valor_cents AS linha_cents, (SUM(p.valor_cents) OVER (PARTITION BY p.id))::bigint AS soma_linhas FROM (${posLines(sql`ps.discount_cents > 0`)}) AS p) AS b
        ) AS w
    ) AS k`);
  // R27-B6: o imposto cobrado sai do valor do item numa linha sem quantidade, presa à primeira linha do mesmo produto na venda.
  const taxes = block(sql`SELECT DISTINCT ON (x.id, t.product_id) x.tenant_id, x.company_id, x.id, x.canal, x.origin, x.party_id, x.cliente_rotulo, x.salesperson_id, x.vendedor_rotulo, x.issue_date,
      x.item_id, x.description, x.nome_item, 0::bigint AS quantidade_milli, -t.cents AS valor_cents
    FROM (${posLines(sql`TRUE`)}) AS x JOIN (${posItemTaxes(scope)}) AS t ON t.sale_id = x.id AND t.product_id = x.item_id::text
   ORDER BY x.id, t.product_id, x.created_at, x.item`);
  return sql`${sales} UNION ALL ${whole} UNION ALL ${shared} UNION ALL ${taxes}`;
}

export const VENDAS_ITENS_DATASET: Dataset = Object.freeze<Dataset>({
  key: 'vendas_itens',
  label: 'Vendas por item',
  module: 'vendas',
  access: (actorId, access) => accessWithOwnerFilter(actorId, access, 'sales'),
  base(scope, period, selection) {
    // FIX-PERF-2: só entra o cadastro que a definição usa. Cada junção acha no máximo uma linha, então tirar uma não muda linha nem soma.
    const uses = (...keys: string[]) => !selection || keys.some((key) => selection.dimensions.includes(key));
    const products = uses('produto');
    const variants = products || selection?.filters.some((filter) => filter.key === 'produto') === true;
    return sql`FROM public.companies AS emp
    JOIN (${soldItems(scope, period, selection)}) AS s ON TRUE
    ${products ? sql`LEFT JOIN public.catalog_items AS p ON p.tenant_id = s.tenant_id AND p.company_id = s.company_id AND p.id = s.item_id` : sql``}
    ${variants ? variantNameJoin(scope, sql`s.item_id`) : sql``}
    ${uses('cliente') ? sql`LEFT JOIN public.parties AS pa ON pa.tenant_id = s.tenant_id AND pa.company_id = s.company_id AND pa.id = s.party_id` : sql``}
    ${uses('vendedor') ? sql`LEFT JOIN public.salespeople AS sp ON sp.tenant_id = s.tenant_id AND sp.company_id = s.company_id AND sp.id = s.salesperson_id` : sql``}
    WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND emp.tenant_id = ${scope.tenantId} AND emp.id::text = ${scope.companyId}`;
  },
  periodColumn: () => sql`s.issue_date`,
  periodGrain: 'dia',
  periodBasis: 'emissao',
  dimensions: Object.freeze<DatasetDimension[]>([
    { key: 'produto', label: 'Produto', kind: 'texto', sql: sql`COALESCE(p.name, pv.nome, s.nome_item, 'Produto sem cadastro')`, groupKey: sql`s.item_id` },
    { key: 'cliente', label: 'Cliente', kind: 'texto', sql: sql`COALESCE(pa.name, s.cliente_rotulo)`, groupKey: sql`s.party_id` },
    { key: 'vendedor', label: 'Vendedor', kind: 'texto', sql: sql`COALESCE(sp.name, s.vendedor_rotulo)`, groupKey: sql`s.salesperson_id` },
    { key: 'canal', label: 'Canal', kind: 'texto', sql: sql`s.canal` },
    { key: 'origem', label: 'Origem da venda', kind: 'texto', sql: sql`s.origin` },
    { key: 'dia', label: 'Dia da emissão', kind: 'data', sql: sql`to_char(s.issue_date, 'YYYY-MM-DD')`, sortKey: sql`s.issue_date` },
    { key: 'mes', label: 'Mês da emissão', kind: 'mes', sql: sql`to_char(date_trunc('month', s.issue_date::timestamp), 'YYYY-MM')`, sortKey: sql`date_trunc('month', s.issue_date::timestamp)` },
  ]),
  measures: Object.freeze<DatasetMeasure[]>([
    { key: 'faturamento_liquido', metricKey: 'vendas_itens_faturamento', label: 'Faturamento após descontos', kind: 'centavos', aggregate: { fn: 'sum', expr: sql`s.valor_cents` } },
    { key: 'vendas_quantidade', metricKey: 'vendas_quantidade', label: 'Quantidade de vendas', kind: 'inteiro', aggregate: { fn: 'count_distinct', expr: sql`s.id` } },
    { key: 'quantidade_itens', metricKey: 'vendas_itens_quantidade', label: 'Quantidade vendida dos itens', kind: 'milesimos', aggregate: { fn: 'sum', expr: sql`s.quantidade_milli` } },
  ]),
  filters: Object.freeze<DatasetFilter[]>([
    { key: 'cliente', label: 'Clientes', kind: 'em_lista', valueType: 'uuid', sql: uuidInFilter(sql`s.party_id`) },
    { key: 'produto', label: 'Produtos', kind: 'em_lista', valueType: 'uuid', sql: productOrVariantFilter(sql`s.item_id`) },
    { key: 'vendedor', label: 'Vendedores', kind: 'em_lista', valueType: 'uuid', sql: uuidInFilter(sql`s.salesperson_id`) },
    { key: 'canal', label: 'Canais', kind: 'em_lista', valueType: 'lista_fechada', allowedValues: Object.freeze(['vendas', 'pdv']), sql: textInFilter(sql`s.canal`) },
    { key: 'origem', label: 'Origens da venda', kind: 'em_lista', valueType: 'lista_fechada', allowedValues: SALES_ORIGINS, sql: textInFilter(sql`s.origin`) },
    { key: 'descricao', label: 'Descrição do item contém', kind: 'texto_contem', valueType: 'texto', sql: textContainsFilter(sql`s.description`) },
  ]),
  limitations: Object.freeze<string[]>([
    'Faturamento = vendas confirmadas de Vendas (data de emissão) + vendas concluídas do caixa (dia em que a venda chegou ao servidor); cancelada, orçamento e pedido não entram.',
    'A venda do PDV conta UMA vez, pelo caixa; a cópia dela em Vendas fica fora (a mesma regra do relatório de vendas por canal).',
    'Faturamento após descontos: as devoluções NÃO estão descontadas; CBS, IBS, IPI e ICMS-ST cobrados do cliente já ficam de fora. Para ver o faturamento já sem as devoluções, use o relatório Vendas por canal da biblioteca.',
    'Valor do item já com os descontos (no caixa, com o desconto da venda rateado pelo maior resto), sem frete nem outros custos: o total por canal da biblioteca inclui o frete de Vendas.',
    'Canal PDV só para quem vê o caixa; "só os seus" do caixa = os turnos que você abriu; unidade do caixa: só sem unidade e as suas (o dono vê todas).',
    'Vendas de Vendas não têm unidade de negócio: somam a empresa inteira (ou só as vendas de quem vê, no perfil "só os seus").',
    'No caixa, o vendedor é o operador do turno e o produto sem cadastro aparece pelo nome do item; o filtro de vendedor usa o cadastro de vendedores (Vendas).',
    'Cada variação sai numa linha com o nome do produto e da variação; o filtro por produto traz também as variações dele.',
    'Quantidade de Vendas com mais de 3 casas é arredondada por item em milésimos (NBR 5891).',
  ]),
  partial: (scope) => isOwnOnly(scope.access, 'sales') || !posVisible(scope) || isOwnOnly(scope.access, 'pos') || (!scope.isOwner && scope.businessUnitIds !== 'all'),
});
