import { sql } from 'drizzle-orm';

import { SALES_ORIGINS } from '../../../../../shared/src/sales.js';
import { decideAccess } from '../../../access-control/access-policy.js';
import { salesBaseExcludingMirrors } from '../../library/sales-channel.reader.js';
import { accessWithOwnerFilter, isOwnOnly, milliHalfEven, textContainsFilter, textInFilter, unitScopeCondition, uuidInFilter } from '../compile.js';
import { productOrVariantFilter, variantNameJoin } from './variant-name.js';

import type { SQL } from 'drizzle-orm';
import type { Period } from '../../../../../shared/src/report-period.js';
import type { Dataset, DatasetDimension, DatasetFilter, DatasetMeasure, DatasetScope } from '../dataset.types.js';

/*
 * F6-B3 → F6-D1 — conjunto `vendas_itens` (REQ-F6-010, REQ-F6-036; ADR-0009 §2.7): itens das vendas, com a MESMA regra de
 * contagem única do relatório de vendas por canal da biblioteca (C5, `library/sales.report.ts`). Na onda 4 a D1 passou a ser
 * dona deste arquivo e trocou a base (antes: só `sales_documents`, com a venda do PDV entrando pelo espelho):
 *   - canal Vendas = itens das vendas confirmadas de Vendas pela data de emissão SEM os espelhos do PDV
 *     (`salesBaseExcludingMirrors` da C5): cancelada não entra; valor do item líquido de desconto (o da linha e o rateado do
 *     cabeçalho), sem frete nem outros custos — a regra da F2-C8 por item;
 *   - canal PDV = itens das vendas CONCLUÍDAS do caixa (`pos_sales`/`pos_sale_items`), pelo dia da venda no fuso da empresa (a regra
 *     do relatório do caixa, F5-R1); valor do item = arredondamento NBR 5891 de quantidade × preço − desconto do item − a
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

const UUID_TEXT = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

/** O caixa (canal PDV) entra para quem vê: `pos.view` (o dono sempre). */
const posVisible = (scope: DatasetScope): boolean => decideAccess(scope.actorId, scope.access, { resource: 'pos', action: 'view' }).allowed;

/**
 * Os itens dos dois canais, cada linha já com a venda dela, no escopo de quem vê em cada canal e no período. F6-H2: venda e item saem
 * JUNTOS de cada canal. Em dois blocos ligados depois (`s` × `i`), o banco não estimava a ligação e, com LIMIT, comparava cada venda
 * com todos os itens (mais de 15 s em "dia + produto" com 100 mil vendas).
 * PDV: valor do item pela regra do relatório do caixa — `round_half_even(qtd_milésimos × preço ÷ 1000)
 * − desconto do item − parte do desconto da venda`; o desconto da venda é rateado pelo MAIOR RESTO (piso de cada parte;
 * o que sobra, um centavo por vez, para os maiores restos; empate → o item que veio antes), só quando há desconto e algum
 * item positivo. O rateio é por venda, então deixar uma venda inteira de fora não muda nenhuma parte das outras.
 * Quantidade `numeric(12,3)` × 1000 é exata. `item_id` = a variação, quando há (o caixa já grava o id dela).
 */
function soldItems(scope: DatasetScope, period: Period): SQL {
  const salesConditions: SQL[] = [salesBaseExcludingMirrors(scope, 'd'), sql`d.issue_date BETWEEN ${period.from}::date AND ${period.to}::date`];
  if (isOwnOnly(scope.access, 'sales')) salesConditions.push(sql`d.owner_id = ${scope.actorId}`);
  const sales = sql`SELECT d.tenant_id, d.company_id, d.id, 'vendas'::text AS canal, d.origin, d.party_id, 'Cliente sem cadastro'::text AS cliente_rotulo,
      d.salesperson_id, 'Sem vendedor'::text AS vendedor_rotulo, d.issue_date,
      COALESCE(i.variant_id, i.item_id) AS item_id, i.description, NULL::text AS nome_item, ${milliHalfEven(sql`i.quantity`)} AS quantidade_milli,
      ((i.line_total - i.allocated_discount) * 100)::bigint AS valor_cents
    FROM public.sales_documents AS d
    JOIN public.sales_document_items AS i ON i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id
    WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND ${sql.join(salesConditions, sql` AND `)}`;
  if (!posVisible(scope)) return sales;

  const posConditions: SQL[] = [
    sql`ps.tenant_id = ${scope.tenantId}`, sql`ps.company_id = ${scope.companyId}`, sql`ps.deleted_at IS NULL`, sql`ps.status = 'concluida'`,
    sql`ps.business_date BETWEEN ${period.from}::date AND ${period.to}::date`,
  ];
  const units = unitScopeCondition(sql`ps.business_unit_id`, scope);
  if (units) posConditions.push(units);
  if (isOwnOnly(scope.access, 'pos')) posConditions.push(sql`r.created_by = ${scope.actorId}`);
  const pos = sql`SELECT k.tenant_id, k.company_id, k.sale_id AS id, 'pdv'::text AS canal, 'pdv'::text AS origin,
      CASE WHEN k.client_id ~ ${UUID_TEXT} THEN pg_catalog.lower(k.client_id)::uuid END AS party_id,
      CASE WHEN k.client_id IS NULL THEN 'Sem cliente informado' ELSE 'Cliente do caixa sem cadastro' END AS cliente_rotulo,
      NULL::uuid AS salesperson_id, COALESCE('Caixa: ' || k.operator, 'Caixa sem operador') AS vendedor_rotulo, k.business_date AS issue_date,
      k.item_id, k.nome AS description, k.nome AS nome_item, k.quantidade_milli,
      k.linha_cents - k.parte_piso - CASE WHEN k.posicao_resto <= k.sobra THEN 1 ELSE 0 END AS valor_cents
    FROM (
      SELECT w.*, ROW_NUMBER() OVER (PARTITION BY w.sale_id ORDER BY w.resto DESC, w.ordem ASC) AS posicao_resto,
             w.desconto_rateado - (SUM(w.parte_piso) OVER (PARTITION BY w.sale_id))::bigint AS sobra
        FROM (
          SELECT b.*,
                 CASE WHEN b.rateia THEN (b.desconto_venda * b.linha_cents) / b.soma_linhas ELSE 0 END AS parte_piso,
                 CASE WHEN b.rateia THEN (b.desconto_venda * b.linha_cents) % b.soma_linhas ELSE 0 END AS resto,
                 CASE WHEN b.rateia THEN b.desconto_venda ELSE 0 END AS desconto_rateado
            FROM (
              SELECT l.*, (SUM(l.linha_cents) OVER (PARTITION BY l.sale_id))::bigint AS soma_linhas,
                     (l.desconto_venda > 0 AND bool_or(l.linha_cents > 0) OVER (PARTITION BY l.sale_id)
                       AND SUM(l.linha_cents) OVER (PARTITION BY l.sale_id) > 0) AS rateia
                FROM (
                  SELECT ps.tenant_id, ps.company_id, pi.sale_id, ps.client_id, r.operator, ps.business_date, pi.name AS nome, ps.discount_cents AS desconto_venda,
                         CASE WHEN pi.product_id ~ ${UUID_TEXT} THEN pg_catalog.lower(pi.product_id)::uuid END AS item_id,
                         (pi.quantity * 1000)::bigint AS quantidade_milli,
                         ROW_NUMBER() OVER (PARTITION BY pi.sale_id ORDER BY pi.created_at, pi.id) AS ordem,
                         (g.bruto / 1000) + CASE WHEN (g.bruto % 1000) * 2 > 1000 OR ((g.bruto % 1000) * 2 = 1000 AND (g.bruto / 1000) % 2 = 1) THEN 1 ELSE 0 END
                           - pi.discount_cents AS linha_cents
                    FROM public.pos_sale_items AS pi
                    JOIN public.pos_sales AS ps ON ps.tenant_id = pi.tenant_id AND ps.company_id = pi.company_id AND ps.id = pi.sale_id
                    LEFT JOIN public.pos_cash_registers AS r ON r.tenant_id = ps.tenant_id AND r.company_id = ps.company_id AND r.id = ps.register_id
                    CROSS JOIN LATERAL (SELECT (pi.quantity * 1000)::bigint * pi.unit_price_cents AS bruto) AS g
                   WHERE pi.tenant_id = ${scope.tenantId} AND pi.company_id = ${scope.companyId} AND ${sql.join(posConditions, sql` AND `)}
                ) AS l
            ) AS b
        ) AS w
    ) AS k`;
  return sql`${sales} UNION ALL ${pos}`;
}

export const VENDAS_ITENS_DATASET: Dataset = Object.freeze<Dataset>({
  key: 'vendas_itens',
  label: 'Vendas por item',
  module: 'vendas',
  access: (actorId, access) => accessWithOwnerFilter(actorId, access, 'sales'),
  base: (scope, period) => sql`FROM public.companies AS emp
    JOIN (${soldItems(scope, period)}) AS s ON TRUE
    LEFT JOIN public.catalog_items AS p ON p.tenant_id = s.tenant_id AND p.company_id = s.company_id AND p.id = s.item_id
    ${variantNameJoin(scope, sql`s.item_id`)}
    LEFT JOIN public.parties AS pa ON pa.tenant_id = s.tenant_id AND pa.company_id = s.company_id AND pa.id = s.party_id
    LEFT JOIN public.salespeople AS sp ON sp.tenant_id = s.tenant_id AND sp.company_id = s.company_id AND sp.id = s.salesperson_id
    WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND emp.tenant_id = ${scope.tenantId} AND emp.id::text = ${scope.companyId}`,
  periodColumn: () => sql`s.issue_date`,
  periodGrain: 'dia',
  periodBasis: 'emissao',
  dimensions: Object.freeze<DatasetDimension[]>([
    { key: 'produto', label: 'Produto', kind: 'texto', sql: sql`COALESCE(p.name, pv.nome, s.nome_item, 'Produto sem cadastro')`, groupKey: sql`s.item_id` },
    { key: 'cliente', label: 'Cliente', kind: 'texto', sql: sql`COALESCE(pa.name, s.cliente_rotulo)`, groupKey: sql`s.party_id` },
    { key: 'vendedor', label: 'Vendedor', kind: 'texto', sql: sql`COALESCE(sp.name, s.vendedor_rotulo)`, groupKey: sql`s.salesperson_id` },
    { key: 'canal', label: 'Canal', kind: 'texto', sql: sql`s.canal` },
    { key: 'origem', label: 'Origem da venda', kind: 'texto', sql: sql`s.origin` },
    { key: 'dia', label: 'Dia da emissão', kind: 'data', sql: sql`to_char(s.issue_date, 'YYYY-MM-DD')` },
    { key: 'mes', label: 'Mês da emissão', kind: 'mes', sql: sql`to_char(s.issue_date, 'YYYY-MM')` },
  ]),
  measures: Object.freeze<DatasetMeasure[]>([
    { key: 'faturamento_liquido', metricKey: 'vendas_itens_faturamento', label: 'Faturamento após descontos', kind: 'centavos', aggregate: { fn: 'sum', expr: sql`s.valor_cents` } },
    { key: 'vendas_quantidade', metricKey: 'vendas_quantidade', label: 'Quantidade de vendas', kind: 'inteiro', aggregate: { fn: 'count_distinct', expr: sql`s.id` } },
    { key: 'quantidade_itens', metricKey: 'vendas_itens_quantidade', label: 'Quantidade vendida', kind: 'milesimos', aggregate: { fn: 'sum', expr: sql`s.quantidade_milli` } },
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
    'Faturamento = vendas confirmadas de Vendas (data de emissão) + vendas concluídas do caixa (dia da venda no fuso da empresa); cancelada, orçamento e pedido não entram.',
    'A venda do PDV conta UMA vez, pelo caixa; a cópia dela em Vendas fica fora (a mesma regra do relatório de vendas por canal).',
    'Faturamento após descontos: as devoluções NÃO estão descontadas. Para ver o faturamento já sem as devoluções, use o relatório Vendas por canal da biblioteca.',
    'Valor do item já com os descontos (no caixa, com o desconto da venda rateado pelo maior resto), sem frete nem outros custos: o total por canal da biblioteca inclui o frete de Vendas.',
    'Canal PDV só para quem vê o caixa; "só os seus" do caixa = os turnos que você abriu; unidade do caixa: só sem unidade e as suas (o dono vê todas).',
    'Vendas de Vendas não têm unidade de negócio: somam a empresa inteira (ou só as vendas de quem vê, no perfil "só os seus").',
    'No caixa, o vendedor é o operador do turno e o produto sem cadastro aparece pelo nome do item; o filtro de vendedor usa o cadastro de vendedores (Vendas).',
    'Cada variação sai numa linha com o nome do produto e da variação; o filtro por produto traz também as variações dele.',
    'Quantidade de Vendas com mais de 3 casas é arredondada por item em milésimos (NBR 5891).',
  ]),
  partial: (scope) => isOwnOnly(scope.access, 'sales') || !posVisible(scope) || isOwnOnly(scope.access, 'pos') || (!scope.isOwner && scope.businessUnitIds !== 'all'),
});
