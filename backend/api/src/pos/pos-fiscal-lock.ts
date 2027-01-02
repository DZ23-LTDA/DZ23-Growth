/**
 * F4-H1: a venda do caixa com NFC-e viva não é cancelada no PDV (cancele a nota antes). Na transação do cancelamento:
 * trava a linha do ESPELHO da venda (a mesma que a emissão da NFC-e trava ao ler a origem `pdv`) e confere se há nota
 * viva da origem — emissão e cancelamento da mesma venda entram em fila; nenhum dos dois passa por cima do outro.
 */

import { sql } from 'drizzle-orm';

import { liveReturnMessage, liveReturnQuery } from '../fiscal/events/returns/live-return.query.js';
import { LIVE_FISCAL_STATUSES } from '../fiscal/issuance/state-machine.js';
import { PosError } from './pos.errors.js';
import { posMirrorSaleId } from './pos-sales.bridge.js';

import type { PosScope } from './pos.types.js';

type Executor = { execute(query: ReturnType<typeof sql>): Promise<{ rows: unknown[] } | unknown[]> };

const LIVE_SQL = sql.raw(`ARRAY[${LIVE_FISCAL_STATUSES.map((status) => `'${status}'`).join(', ')}]`);

const rowsOf = (result: { rows: unknown[] } | unknown[]): unknown[] => (Array.isArray(result) ? result : result.rows);

export async function assertPosSaleWithoutLiveFiscalDocument(db: unknown, scope: PosScope, posSaleId: string): Promise<void> {
  const executor = db as Executor;
  const mirrorId = posMirrorSaleId({ tenantId: scope.tenantId, companyId: scope.companyId }, posSaleId);
  await executor.execute(sql`SELECT s.id FROM public.sales_documents AS s
    WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.id = ${mirrorId}::uuid FOR UPDATE`);
  // R-27-37: a devolução da NFC-e já desfez estoque, comissão e dinheiro; a orientação é outra, por isso vem antes.
  const returned = rowsOf(await executor.execute(liveReturnQuery(scope, sql`d.origin_kind = 'pdv' AND d.origin_id = ${posSaleId.toLowerCase()} AND d.model_version = 2`))) as Array<{ status: string }>;
  if (returned[0]) throw new PosError('SALE_LOCKED_BY_FISCAL_DOCUMENT', liveReturnMessage(returned[0].status), 409);
  const live = rowsOf(await executor.execute(sql`SELECT d.id::text AS id, d.canonical_status AS status FROM public.fiscal_documents AS d
    WHERE d.tenant_id::text = ${scope.tenantId} AND d.company_id::text = ${scope.companyId} AND d.model_version = 2
      AND d.origin_kind = 'pdv' AND d.origin_id = ${posSaleId.toLowerCase()} AND d.canonical_status = ANY (${LIVE_SQL})
    LIMIT 1`)) as Array<{ id: string; status: string }>;
  if (live[0]) {
    throw new PosError('SALE_LOCKED_BY_FISCAL_DOCUMENT',
      'Esta venda do caixa tem NFC-e em andamento ou autorizada. Cancele a nota antes (Notas fiscais › a nota › Cancelar) e depois a venda.', 409);
  }
}
