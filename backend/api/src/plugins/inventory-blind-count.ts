import { sql } from 'drizzle-orm';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../database/index.js';
import type { LedgerSqlClient } from '../inventory/ledger/index.js';

/**
 * FIX-O10C (1B-B-04) + FIX-O11A (REQ-F5-025): contagem cega também no servidor. Enquanto houver contagem CEGA ativa (aberta,
 * contando, em revisão) de um depósito, quem NÃO aprova inventário (o dono e quem aprova veem tudo: são quem confere a
 * diferença) não lê a quantidade daquele saldo — nem o que deixaria deduzi-la — por nenhuma leitura de estoque: saldos e
 * extrato (FIX-O10C), lotes, análises (giro e reposição) e a rota antiga de movimentos (FIX-O11A). PDV e Vendas continuam
 * mostrando (Ruling R-O10C, registrado). Este módulo é o recorte compartilhado.
 */
export type BlindCount = { locationId: string; productIds: string[] | null };
export type BlindCountsReader<Tx> = (tx: Tx, scope: { tenantId: string; companyId: string }, locationIds: readonly string[]) => Promise<BlindCount[]>;

export interface BlindScope {
  /** Alguma contagem cega ativa corta algo para esta pessoa. */
  active: boolean;
  /** O saldo do produto NESTE depósito some (depósito inteiro em contagem ou o produto no recorte dela). */
  hides(locationId: string | null, productId: string): boolean;
  /** O saldo da EMPRESA do produto some (ele está em contagem em algum depósito; depósito inteiro esconde todos). */
  hidesCompany(productId: string): boolean;
  /** FIX-O11A (triagem O10, I1-c): os produtos cuja quantidade da empresa some (`'all'` = todos) — filtros por quantidade os ignoram. */
  companyHiddenProducts: 'all' | readonly string[];
}

export const NO_BLIND_SCOPE: BlindScope = Object.freeze({ active: false, hides: () => false, hidesCompany: () => false, companyHiddenProducts: [] });

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Contagens cegas ativas dos depósitos (RLS do dz23_app; só leitura). */
export async function postgresBlindCounts(tx: LedgerSqlClient, scope: { tenantId: string; companyId: string }, locationIds: readonly string[]): Promise<BlindCount[]> {
  const ids = locationIds.filter((id) => UUID_TEXT.test(id)).map((id) => id.toLowerCase());
  if (ids.length === 0) return [];
  const result = await (tx as DatabaseTransaction).execute(sql`SELECT c.location_id::text AS location_id, c.product_ids::text[] AS product_ids FROM public.inventory_counts AS c
    WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.blind AND c.status IN ('aberta', 'contando', 'em_revisao')
      AND c.location_id = ANY(${`{${ids.join(',')}}`}::uuid[]) ORDER BY c.location_id, c.id`);
  return (result.rows as Array<{ location_id: string; product_ids: string[] | null }>).map((row) => ({
    locationId: String(row.location_id).toLowerCase(), productIds: row.product_ids ? row.product_ids.map((id) => String(id).toLowerCase()) : null,
  }));
}

/** Contagens cegas ativas de TODOS os depósitos da empresa (a rota antiga de movimentos não tem depósito na linha). */
export async function postgresCompanyBlindCounts(tx: LedgerSqlClient, scope: { tenantId: string; companyId: string }): Promise<BlindCount[]> {
  const result = await (tx as DatabaseTransaction).execute(sql`SELECT c.location_id::text AS location_id, c.product_ids::text[] AS product_ids FROM public.inventory_counts AS c
    WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.blind AND c.status IN ('aberta', 'contando', 'em_revisao')
    ORDER BY c.location_id, c.id`);
  return (result.rows as Array<{ location_id: string; product_ids: string[] | null }>).map((row) => ({
    locationId: String(row.location_id).toLowerCase(), productIds: row.product_ids ? row.product_ids.map((id) => String(id).toLowerCase()) : null,
  }));
}

/** Quem vê a quantidade mesmo com contagem cega: o dono e quem aprova inventário. Sem perfil resolvido: não vê (falha fechada). */
export async function seesBlindCounts(request: FastifyRequest): Promise<boolean> {
  try {
    const access = await request.server.access.forRequest(request);
    return access.isOwner === true || decideAccess(request.actor?.id ?? '', access, { resource: 'inventory', action: 'approve' }).allowed;
  } catch (error) {
    if (!(error instanceof AccessContextError)) throw error;
    return false;
  }
}

/** Monta o recorte a partir das contagens cegas ativas (sem contagem: nada some). */
export function blindScopeOf(counts: readonly BlindCount[]): BlindScope {
  if (counts.length === 0) return NO_BLIND_SCOPE;
  const wholeLocations = new Set(counts.filter((count) => count.productIds === null).map((count) => count.locationId.toLowerCase()));
  const listed = new Set(counts.flatMap((count) => (count.productIds ?? []).map((productId) => `${count.locationId.toLowerCase()}|${productId.toLowerCase()}`)));
  const listedProducts = new Set(counts.flatMap((count) => (count.productIds ?? []).map((productId) => productId.toLowerCase())));
  return {
    active: true,
    hides: (locationId, productId) => locationId !== null && (wholeLocations.has(locationId.toLowerCase()) || listed.has(`${locationId.toLowerCase()}|${productId.toLowerCase()}`)),
    hidesCompany: (productId) => wholeLocations.size > 0 || listedProducts.has(productId.toLowerCase()),
    companyHiddenProducts: wholeLocations.size > 0 ? 'all' : [...listedProducts].sort(),
  };
}

/**
 * O recorte para quem pede: quem aprova (e o dono) vê tudo; os outros, sem as quantidades em contagem cega. FIX-O11A (triagem O10,
 * I1-b): `locationIds` são TODOS os depósitos da empresa (não só os que a pessoa vê) — a contagem num depósito de outra unidade
 * também esconde a quantidade da EMPRESA; a linha de cada depósito só aparece se ele for visível.
 */
export async function blindScopeFor<Tx>(request: FastifyRequest, reader: BlindCountsReader<Tx> | undefined, tx: Tx,
  scope: { tenantId: string; companyId: string }, locationIds: readonly string[]): Promise<BlindScope> {
  if (!reader || locationIds.length === 0) return NO_BLIND_SCOPE;
  if (await seesBlindCounts(request)) return NO_BLIND_SCOPE;
  return blindScopeOf(await reader(tx, scope, locationIds));
}

/** Tira do objeto os campos listados e marca `blindCount: true` (o resto da linha segue igual). */
export function withoutFields<T extends object>(item: T, fields: readonly string[]): Partial<T> & { blindCount: true } {
  const hidden = new Set(fields);
  return { ...Object.fromEntries(Object.entries(item as Record<string, unknown>).filter(([field]) => !hidden.has(field))) as Partial<T>, blindCount: true };
}
