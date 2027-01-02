/**
 * R27-B6 (P9): quem compra, para a nota. Da Reforma em diante a venda a órgão público leva CBS e IBS reduzidos, que o DZ23 ainda não calcula
 * (PEND-260): a prévia avisa e a emissão recusa, em todo modelo com imposto e em toda origem. Antes disso nada é lido e nada muda.
 */
import { and, eq, isNull } from 'drizzle-orm';

import { publicBuyerRefusal } from '../../../../shared/src/public-buyer.js';
import { parties } from '../../parties/parties.schema.js';
import { gateFactDateOf } from '../release-gates/index.js';

import type { BuyerFacts, PublicBuyerCode, PublicBuyerRefusal } from '../../../../shared/src/public-buyer.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { GateTaxpayer } from '../release-gates/index.js';
import type { FiscalOriginSnapshot, FiscalScope } from './fiscal-document.types.js';

export interface IssueBuyerReader<Tx = unknown> {
  of(tx: Tx, scope: FiscalScope, partyId: string): Promise<BuyerFacts | null>;
}

const isDatabaseTransaction = (tx: unknown): tx is DatabaseTransaction =>
  typeof tx === 'object' && tx !== null && typeof (tx as { execute?: unknown }).execute === 'function';

/** Postgres: a pessoa do cadastro. Em memória, sem leitor informado: ninguém (o teste que confere isto informa o dele). */
export const issueBuyers: IssueBuyerReader = {
  async of(tx, scope, partyId) {
    if (!isDatabaseTransaction(tx)) return null;
    const [row] = await tx.select({ kind: parties.kind, name: parties.name, buyerType: parties.buyerType }).from(parties)
      .where(and(eq(parties.tenantId, scope.tenantId), eq(parties.companyId, scope.companyId), eq(parties.id, partyId), isNull(parties.deletedAt)));
    return row ?? null;
  },
};

/** Documento sem CBS nem IBS próprios. */
const WITHOUT_TAX: ReadonlySet<string> = new Set(['mdfe', 'dce']);
/** A lei deixa de fora quem recolhe na guia única (LC 214, art. 472). */
const OUTSIDE: ReadonlySet<GateTaxpayer | null> = new Set<GateTaxpayer | null>(['simples_guia_unica', 'mei']);

/** O comprador desta operação, só quando a resposta pode importar. */
export async function readIssueBuyer<Tx>(reader: IssueBuyerReader<Tx>, startsOn: string, tx: Tx, scope: FiscalScope, origin: FiscalOriginSnapshot, model: string): Promise<BuyerFacts | null> {
  if (!origin.recipientPartyId || WITHOUT_TAX.has(model) || gateFactDateOf(origin) < startsOn) return null;
  return reader.of(tx, scope, origin.recipientPartyId);
}

/** A recusa para este comprador e este contribuinte, ou `null`. */
export const buyerRefusalFor = (buyer: BuyerFacts | null | undefined, taxpayer: GateTaxpayer | null): PublicBuyerRefusal | null =>
  (OUTSIDE.has(taxpayer) ? null : publicBuyerRefusal(buyer));

export class PublicBuyerError extends Error {
  readonly expose = true;
  readonly statusCode = 409;
  readonly code: PublicBuyerCode;
  readonly details: { nextStep: string };

  constructor(refusal: PublicBuyerRefusal) {
    super(`${refusal.message} ${refusal.nextStep} Nada foi enviado.`);
    this.name = 'PublicBuyerError';
    this.code = refusal.code;
    this.details = { nextStep: refusal.nextStep };
  }
}
