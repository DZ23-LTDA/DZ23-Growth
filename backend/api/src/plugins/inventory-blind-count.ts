import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { InventoryLedgerError } from '../inventory/ledger/index.js';

import type { FastifyRequest } from 'fastify';
import type { BlindCount } from '../inventory/counts/blind-counts.repository.js';
import type { InventoryLedgerErrorCode } from '../inventory/ledger/index.js';

/**
 * FIX-O10C (1B-B-04) + FIX-O11A (REQ-F5-025): contagem cega também no servidor. Enquanto houver contagem CEGA ativa (aberta,
 * contando, em revisão) de um depósito, quem NÃO aprova inventário (o dono e quem aprova veem tudo: são quem confere a
 * diferença) não lê a quantidade daquele saldo — nem o que deixaria deduzi-la — por nenhuma leitura de estoque: saldos e
 * extrato (FIX-O10C), lotes, análises (giro e reposição) e a rota antiga de movimentos (FIX-O11A). PDV e Vendas continuam
 * mostrando (Ruling R-O10C, registrado). Este módulo é o recorte compartilhado.
 * FIX-O13B (R2-M-02): também nas ESCRITAS e PRÉVIAS do estoque — prévia da transferência e da produção, o 409 de falta de
 * estoque (movimento manual, reserva, bloqueio, transferência, produção) e o 201 do movimento manual.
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

/* ------------------------------------------------------------------------------------------------
 * FIX-O13B (R2-M-02): as rotas de ESCRITA e de PRÉVIA também não revelam o saldo em contagem cega.
 * ---------------------------------------------------------------------------------------------- */

type ShortageCode = Extract<InventoryLedgerErrorCode, 'INVENTORY_INSUFFICIENT_STOCK' | 'INVENTORY_LOT_EXPIRED'>;

/**
 * Mensagens do 409 de falta de estoque para quem conta: o MESMO código, sem quantidade (o disponível e o vencido sairiam do
 * texto e dos detalhes — "disponível 37,000" é o saldo que a contagem cega esconde).
 */
export const BLIND_SHORTAGE_MESSAGES: Readonly<Record<ShortageCode, string>> = {
  INVENTORY_INSUFFICIENT_STOCK: 'Estoque insuficiente para esta operação. Este produto está em contagem cega: a quantidade disponível não é mostrada até '
    + 'a contagem terminar. Reduza a quantidade ou peça a quem aprova o inventário para conferir.',
  INVENTORY_LOT_EXPIRED: 'Não há o bastante em lotes dentro da validade: parte do saldo está vencida e não sai por esta operação. Este produto está em '
    + 'contagem cega: a quantidade não é mostrada até a contagem terminar.',
};

function isShortage(error: unknown): error is InventoryLedgerError & { code: ShortageCode } {
  return error instanceof InventoryLedgerError && Object.hasOwn(BLIND_SHORTAGE_MESSAGES, error.code);
}

/**
 * O 409 de falta de estoque como quem pede pode ver: produto em contagem cega (no depósito do erro ou na empresa; o erro sem
 * produto conta como em contagem — falha fechada) → mesmo código, mensagem genérica, detalhes sem `availableQtyMilli` e
 * `expiredQtyMilli`, e `blindCount: true`. Os outros erros e quem vê o saldo (`NO_BLIND_SCOPE`) recebem o original.
 */
export function blindShortage(error: unknown, blind: BlindScope): unknown {
  if (!isShortage(error) || !blind.active) return error;
  const details = error.details ?? {};
  const productId = typeof details.productId === 'string' ? details.productId : null;
  const locationId = typeof details.locationId === 'string' ? details.locationId : null;
  if (productId !== null && !blind.hidesCompany(productId) && !blind.hides(locationId, productId)) return error;
  return new InventoryLedgerError(error.code, BLIND_SHORTAGE_MESSAGES[error.code], {
    ...(productId !== null ? { productId } : {}), ...(locationId !== null ? { locationId } : {}), ...('lotId' in details ? { lotId: details.lotId } : {}),
    ...(typeof details.requestedQtyMilli === 'number' ? { requestedQtyMilli: details.requestedQtyMilli } : {}), blindCount: true,
  });
}

/**
 * Roda a escrita; se ela falhar por falta de estoque, troca o erro pelo de quem pede (`blindShortage`). O recorte só é lido
 * nessa falha (`blindOf`, numa transação nova: a da escrita já desfez tudo). Se a leitura do recorte falhar, sobe ESSE erro
 * (nunca o original com o número).
 */
export async function withBlindShortage<T>(work: () => Promise<T>, blindOf: () => Promise<BlindScope>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!isShortage(error)) throw error;
    throw blindShortage(error, await blindOf());
  }
}

/** Linha de prévia (transferência, produção) com o disponível do depósito e o estimado da empresa. */
type PreviewLine = { productId: string; availableQtyMilli: number; sufficient: boolean; estimatedValueCents?: number | null };

/**
 * A linha da prévia para quem pede: produto em contagem cega NO DEPÓSITO → sem disponível e sem "suficiente" (os dois dão o
 * saldo; repetir a prévia mudando a quantidade acharia o número); em contagem na EMPRESA → sem o estimado (nulo quando a
 * empresa não tem a quantidade, outra pista do saldo).
 */
export function blindPreviewLine<T extends PreviewLine>(line: T, locationId: string, blind: BlindScope): { line: T | (Partial<T> & { blindCount: true }); location: boolean; company: boolean } {
  const location = blind.hides(locationId, line.productId);
  const company = blind.hidesCompany(line.productId);
  if (!location && !company) return { line, location, company };
  return { line: withoutFields(line, [...(location ? ['availableQtyMilli', 'sufficient'] : []), ...(company ? ['estimatedValueCents'] : [])]), location, company };
}
