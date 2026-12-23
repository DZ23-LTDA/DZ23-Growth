import { idempotentSalesId } from '../sales/idempotent-sales-id.js';

import type { SalesScope } from '../sales/sales.types.js';

/** Quem grava o espelho da venda do caixa em Vendas (`pos-sales.bridge.ts`). */
export const POS_SYSTEM_ACTOR = 'sistema:pdv';

/** Id do documento espelho da venda do PDV: o mesmo para qualquer operador e repetição. Sem serviço de escrita, para os relatórios poderem usar. */
export function posMirrorSaleId(scope: SalesScope, posSaleId: string): string {
  return idempotentSalesId(scope, POS_SYSTEM_ACTOR, 'confirmed', `pdv-venda:${posSaleId}`);
}
