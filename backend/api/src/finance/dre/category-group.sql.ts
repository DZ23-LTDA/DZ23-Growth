import { sql } from 'drizzle-orm';

/**
 * R-DIN-05: o grupo do DRE que valia para a categoria no mês do lançamento (`e` = razão, `c` = categoria). A troca de grupo com mês fechado
 * guarda em `fin_category_closed_groups` o que o mês fechado mostrava; fora dessas faixas vale o grupo atual.
 */
export const CATEGORY_GROUP_JOIN = sql`LEFT JOIN public.fin_category_closed_groups AS gh ON gh.tenant_id = e.tenant_id AND gh.company_id = e.company_id
         AND gh.category_id = e.category_id AND e.competence > gh.after_month AND e.competence <= gh.through_month`;
export const CATEGORY_GROUP = sql`COALESCE(gh.dre_group, c.dre_group)`;
