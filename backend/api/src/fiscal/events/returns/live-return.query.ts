/**
 * R-27-37: devolução com nota viva (em andamento ou autorizada) de uma venda. Cancelar a venda desfaria estoque, comissão e
 * cobrança que a devolução já desfez. A nota original pode estar cancelada: a devolução dela continua valendo.
 */

import { sql } from 'drizzle-orm';

import { LIVE_FISCAL_STATUSES } from '../../issuance/state-machine.js';

import type { SQL } from 'drizzle-orm';

const live = sql.raw(`ARRAY[${LIVE_FISCAL_STATUSES.map((status) => `'${status}'`).join(', ')}]::text[]`);

export const SALE_HAS_LIVE_RETURN = 'Esta venda tem devolução com nota autorizada ou em andamento. Cancelar a venda agora desfaria o mesmo valor duas vezes. '
  + 'Se a devolução foi um engano, cancele a nota dela antes (Notas fiscais › a devolução › Cancelar); senão, deixe a venda como está.';

/** `originals`: condição sobre as notas originais, com o nome `d` (tabela `fiscal_documents`). */
export const liveReturnQuery = (scope: { tenantId: string; companyId: string }, originals: SQL): SQL => sql`SELECT f.id::text AS id, f.type, f.canonical_status AS status, f.number,
    f.series, f.attempt, f.created_at
  FROM public.fiscal_documents AS d
  JOIN public.fiscal_return_requests AS r ON r.tenant_id = d.tenant_id AND r.company_id = d.company_id AND r.original_document_id = d.id AND r.kind = 'devolucao'
  JOIN public.fiscal_documents AS f ON f.tenant_id = r.tenant_id AND f.company_id = r.company_id AND f.model_version = 2 AND f.origin_kind = 'devolucao'
    AND f.origin_id = r.id::text AND f.canonical_status = ANY (${live})
  WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND ${originals}
  ORDER BY f.created_at DESC LIMIT 1`;
