/**
 * FIX-F5-O3 (B2, B3): pedaços de SQL dos repositórios do estoque (Postgres).
 *
 * - `uuidList`: lista de UUID como UM parâmetro `uuid[]`, para `coluna = ANY(…)` (no lugar de `coluna::text IN (…)`, que
 *   converte cada id em texto e impede o índice). Quem chama filtra os ids (UUID válido) e trata a lista vazia ANTES (retorno
 *   antecipado: lista vazia nunca vira "sem filtro").
 * - `pageTotal`: o total da lista paginada. `count(*) OVER ()` só vem nas linhas da página; numa página além do fim não há
 *   linha e o total saía 0. Aí conta de novo com o mesmo `FROM … WHERE` (na mesma transação).
 */
import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/connection/client.js';

export const uuidList = (values: readonly string[]): SQL => sql`${`{${values.map((value) => value.toLowerCase()).join(',')}}`}::uuid[]`;

export async function pageTotal(tx: DatabaseTransaction, rows: ReadonlyArray<Record<string, unknown>>, offset: number, fromWhere: SQL): Promise<number> {
  if (rows.length > 0) return Number(rows[0]!.total);
  if (offset <= 0) return 0;
  const result = await tx.execute(sql`SELECT count(*)::text AS total ${fromWhere}`);
  return Number((result.rows as Array<Record<string, unknown>>)[0]?.total ?? 0);
}
