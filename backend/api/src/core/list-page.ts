import { z } from 'zod';

/** Página de uma lista: `page` e `pageSize` na consulta (200 por padrão e no máximo), `page`, `pageSize` e `hasMore` no `meta` da resposta. */
export const listPageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(200),
});
export type ListPage = z.infer<typeof listPageQuerySchema>;
export type RowWindow = { limit: number; offset: number };

/** O que pedir ao banco: uma linha a mais, só para saber se há outra página. */
export const rowWindow = ({ page, pageSize }: ListPage): RowWindow => ({ limit: pageSize + 1, offset: (page - 1) * pageSize });

export function pageOf<T>(rows: readonly T[], { page, pageSize }: ListPage): { items: T[]; meta: { page: number; pageSize: number; hasMore: boolean } } {
  return { items: rows.slice(0, pageSize), meta: { page, pageSize, hasMore: rows.length > pageSize } };
}
