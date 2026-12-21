import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { InventoryLedgerError } from '../inventory/ledger/index.js';
import { postgresHoldBackend } from '../inventory/reservations/hold.backend.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseService } from '../database/index.js';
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
 * FIX-O14B (R3-B-02/03, Ruling R-O14B-01): a escrita manual de quem não aprova em produto com contagem cega ativa no depósito
 * é recusada (409 INVENTORY_COUNT_IN_PROGRESS); a OS esconde o número no 409 da peça.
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

/* ------------------------------------------------------------------------------------------------
 * FIX-O14B (R3-B-03, Ruling R-O14B-01): ESCRITA manual em produto com contagem cega ativa no depósito, por quem não aprova
 * inventário, é recusada antes de gravar (409 INVENTORY_COUNT_IN_PROGRESS). Esconder o número no 409 de falta (O13B) ainda
 * deixava achar o saldo por tentativas que gravam (reservas sucessivas decrescentes) e pelo rateio FEFO por lote na resposta.
 * Vale para reserva e bloqueio manuais, movimento manual, transferência e produção. PDV, Vendas e a OS seguem (Ruling R-O10C;
 * a OS só esconde o número — R3-B-02). Quem aprova (e o dono) escreve normalmente: é quem confere a diferença.
 * ---------------------------------------------------------------------------------------------- */

export const INVENTORY_COUNT_IN_PROGRESS_MESSAGE = 'Este produto está em contagem cega neste depósito. Reserva, bloqueio, movimento manual, '
  + 'transferência e produção dele ficam parados até a contagem terminar. Espere o fim da contagem ou peça a quem aprova o inventário.';

/** 409 de escrita manual recusada durante a contagem cega (sem número nenhum: só o que a pessoa pediu). */
export class InventoryCountInProgressError extends Error {
  readonly code = 'INVENTORY_COUNT_IN_PROGRESS' as const;
  readonly statusCode = 409;
  readonly expose = true;

  constructor(readonly details: { locationId: string; productIds: string[]; blindCount: true }) {
    super(INVENTORY_COUNT_IN_PROGRESS_MESSAGE);
    this.name = 'InventoryCountInProgressError';
  }
}

/**
 * Recusa a escrita se algum dos produtos está em contagem cega NO depósito para quem pede (`NO_BLIND_SCOPE` = quem aprova:
 * passa sempre). Chamar só depois de conferir que o depósito está ao alcance (o 404 do inexistente vem antes).
 */
export function refuseDuringBlindCount(blind: BlindScope, locationId: string, productIds: readonly string[]): void {
  if (!blind.active) return;
  const hidden = [...new Set(productIds.map((id) => id.toLowerCase()))].filter((productId) => blind.hides(locationId, productId)).sort();
  if (hidden.length > 0) throw new InventoryCountInProgressError({ locationId: locationId.toLowerCase(), productIds: hidden, blindCount: true });
}

/**
 * A conferência que a transferência e a produção chamam dentro da transação da conclusão, antes de gravar (`beforePost`): lê
 * as contagens dos depósitos tocados e recusa o primeiro com produto em contagem cega para quem pede.
 */
export function blindWriteGuard<Tx>(request: FastifyRequest, reader: BlindCountsReader<Tx> | undefined, scope: { tenantId: string; companyId: string }) {
  return async (tx: Tx, touched: ReadonlyArray<{ locationId: string; productIds: readonly string[] }>): Promise<void> => {
    const blind = await blindScopeFor(request, reader, tx, scope, [...new Set(touched.map((entry) => entry.locationId.toLowerCase()))]);
    for (const entry of touched) refuseDuringBlindCount(blind, entry.locationId, entry.productIds);
  };
}

/**
 * FIX-O14B (R3-B-02): fonte do recorte para rotas FORA do estoque (a OS), que não têm o backend do estoque à mão: lê as
 * contagens cegas ativas de todos os depósitos da empresa numa transação curta. Sem fonte (composição que esqueceu a porta),
 * quem não aprova recebe tudo oculto (falha fechada, como a FIX-O12B).
 */
export type BlindScopeSource = (request: FastifyRequest, scope: { tenantId: string; companyId: string }) => Promise<BlindScope>;

export function blindScopeSourceOf<Tx>(port: {
  transaction<T>(scope: { tenantId: string; companyId: string }, work: (tx: Tx) => Promise<T>): Promise<T>;
  allLocationIds(tx: Tx, scope: { tenantId: string; companyId: string }): Promise<string[]>;
  blindCounts: BlindCountsReader<Tx>;
}): BlindScopeSource {
  return (request, scope) => port.transaction(scope, async (tx) => blindScopeFor(request, port.blindCounts, tx, scope, await port.allLocationIds(tx, scope)));
}

/** A fonte no Postgres (RLS do dz23_app, só leitura): depósitos da empresa e contagens cegas ativas deles. */
export function postgresBlindScopeSource(database: DatabaseService): BlindScopeSource {
  const holds = postgresHoldBackend(database);
  return blindScopeSourceOf({
    transaction: (scope, work) => holds.transaction(scope, work),
    allLocationIds: async (tx, scope) => (await holds.repository.allLocations(tx, scope)).map((location) => location.id),
    blindCounts: holds.blindCounts,
  });
}

export async function blindScopeFrom(source: BlindScopeSource | undefined, request: FastifyRequest, scope: { tenantId: string; companyId: string }): Promise<BlindScope> {
  if (source) return source(request, scope);
  return (await seesBlindCounts(request)) ? NO_BLIND_SCOPE : HIDE_ALL_BLIND_SCOPE;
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
