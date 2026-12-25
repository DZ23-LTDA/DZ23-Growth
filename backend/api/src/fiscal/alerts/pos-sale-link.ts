/**
 * R27-AVISO: a venda do caixa por trás da venda espelho (`sales_documents.origin = 'pdv'`, marca `{"pdvSaleId": ...}`), a mesma regra
 * nos dois avisos de venda sem nota. Venda do caixa cancelada ou apagada não é venda a notar: o espelho sai da conta, e a nota
 * ligada a ela não serve de nota dele. Linha escondida pela RLS (caixa de outra unidade) não tira o espelho aqui; quem precisa
 * tirar soma a sua condição de unidade.
 *
 * Os trechos usam `d` para `sales_documents`, `mirror.pos_key` para a id da venda do caixa em texto e `ps` para `pos_sales`.
 */
import { sql } from 'drizzle-orm';

export const POS_SALE_JOIN = sql`CROSS JOIN LATERAL (SELECT CASE WHEN d.origin = 'pdv' AND pg_catalog.pg_input_is_valid(d.internal_notes, 'jsonb')
                                            THEN pg_catalog.lower(d.internal_notes::jsonb ->> 'pdvSaleId') END AS pos_key) AS mirror
            LEFT JOIN public.pos_sales AS ps ON ps.tenant_id = d.tenant_id AND ps.company_id = d.company_id AND ps.id::text = mirror.pos_key`;

export const POS_SALE_STANDS = sql`(ps.id IS NULL OR (ps.status <> 'cancelada' AND ps.deleted_at IS NULL))`;
