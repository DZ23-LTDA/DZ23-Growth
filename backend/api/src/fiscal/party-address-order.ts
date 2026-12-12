import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { PartyAddressKind } from '../parties/parties.types.js';

/**
 * F4-FIX-O19 (T6, decisão R-F4-41): qual endereço do cadastro da pessoa vai como endereço do destinatário/tomador do documento
 * fiscal. Principal → cobrança → entrega; no mesmo tipo, a posição do cadastro, depois `created_at` e o id (o banco desempata;
 * nunca a ordem física da tabela). Antes, sem principal, valia o de menor posição — que podia ser o de ENTREGA.
 *
 * Vale para todo leitor que escolhe o endereço da PESSOA (venda/contrato/caixa, DC-e, CT-e). Não é a regra do local de entrega ou de
 * retirada do documento (grupo próprio, lido à parte).
 */
export const PARTY_ADDRESS_FISCAL_ORDER: readonly PartyAddressKind[] = ['principal', 'cobranca', 'entrega'];

const rankOf = (kind: string): number => {
  const index = (PARTY_ADDRESS_FISCAL_ORDER as readonly string[]).indexOf(kind);
  return index === -1 ? PARTY_ADDRESS_FISCAL_ORDER.length : index;
};

/** A posição do tipo do endereço na regra, em SQL (para o `ORDER BY`, antes de posição, `created_at` e id). */
export function partyAddressFiscalRank(kind: AnyPgColumn | SQL): SQL {
  return sql`CASE ${kind} WHEN 'principal' THEN 0 WHEN 'cobranca' THEN 1 WHEN 'entrega' THEN 2 ELSE 3 END`;
}

/**
 * O endereço da regra numa lista já lida (em memória ou do banco na ordem do cadastro): o de melhor tipo; no mesmo tipo, a menor
 * `position` quando a lista a traz, senão o primeiro da lista. `undefined` = a pessoa não tem endereço.
 */
export function pickFiscalPartyAddress<T extends { kind: string; position?: number }>(addresses: readonly T[]): T | undefined {
  let best: T | undefined;
  for (const address of addresses) {
    if (best === undefined) {
      best = address;
      continue;
    }
    const byKind = rankOf(address.kind) - rankOf(best.kind);
    const byPosition = (address.position ?? Number.MAX_SAFE_INTEGER) - (best.position ?? Number.MAX_SAFE_INTEGER);
    if (byKind < 0 || (byKind === 0 && byPosition < 0)) best = address;
  }
  return best;
}
