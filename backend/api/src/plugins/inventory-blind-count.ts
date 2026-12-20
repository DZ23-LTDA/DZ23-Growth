import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';

import type { FastifyRequest } from 'fastify';
import type { BlindCount } from '../inventory/counts/blind-counts.repository.js';

/**
 * FIX-O10C (1B-B-04) + FIX-O11A (REQ-F5-025): contagem cega também no servidor. Enquanto houver contagem CEGA ativa (aberta,
 * contando, em revisão) de um depósito, quem NÃO aprova inventário (o dono e quem aprova veem tudo: são quem confere a
 * diferença) não lê a quantidade daquele saldo — nem o que deixaria deduzi-la — por nenhuma leitura de estoque: saldos e
 * extrato (FIX-O10C), lotes, análises (giro e reposição) e a rota antiga de movimentos (FIX-O11A). PDV e Vendas continuam
 * mostrando (Ruling R-O10C, registrado). Este módulo é o recorte compartilhado.
 */
export type { BlindCount };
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

/**
 * FIX-O12B (T-O11-08): falha FECHADA. Sem a porta que lê as contagens cegas (composição de teste ou futura que esqueceu de
 * injetá-la), não dá para saber o que está em contagem: para quem não aprova, toda quantidade do recorte some.
 */
export const HIDE_ALL_BLIND_SCOPE: BlindScope = Object.freeze({ active: true, hides: () => true, hidesCompany: () => true, companyHiddenProducts: 'all' as const });

// JUNCAO-O12: as leituras do Postgres moraram aqui; agora vivem no domínio da contagem (as análises usam sem depender de plugin).
export { postgresBlindCounts, postgresCompanyBlindCounts } from '../inventory/counts/blind-counts.repository.js';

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
 * FIX-O12B (T-O11-08): sem `reader`, quem não aprova recebe tudo oculto (`HIDE_ALL_BLIND_SCOPE`), nunca o saldo.
 */
export async function blindScopeFor<Tx>(request: FastifyRequest, reader: BlindCountsReader<Tx> | undefined, tx: Tx,
  scope: { tenantId: string; companyId: string }, locationIds: readonly string[]): Promise<BlindScope> {
  if (locationIds.length === 0) return NO_BLIND_SCOPE;
  if (await seesBlindCounts(request)) return NO_BLIND_SCOPE;
  if (!reader) return HIDE_ALL_BLIND_SCOPE;
  return blindScopeOf(await reader(tx, scope, locationIds));
}

/** Tira do objeto os campos listados e marca `blindCount: true` (o resto da linha segue igual). */
export function withoutFields<T extends object>(item: T, fields: readonly string[]): Partial<T> & { blindCount: true } {
  const hidden = new Set(fields);
  return { ...Object.fromEntries(Object.entries(item as Record<string, unknown>).filter(([field]) => !hidden.has(field))) as Partial<T>, blindCount: true };
}
