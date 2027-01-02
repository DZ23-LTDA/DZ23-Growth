/**
 * R-27-37: devolução viva de uma venda: com nota em andamento ou autorizada, ou guardada à espera da nota (o dinheiro já entrou). Cancelar a venda
 * desfaria estoque, comissão e cobrança que a devolução já desfez. A nota original pode estar cancelada: a devolução dela continua valendo.
 */

import { sql } from 'drizzle-orm';

import { LIVE_FISCAL_STATUSES } from '../../issuance/state-machine.js';

import type { SQL } from 'drizzle-orm';

const live = sql.raw(`ARRAY[${LIVE_FISCAL_STATUSES.map((status) => `'${status}'`).join(', ')}]::text[]`);

/** Situação que a devolução guardada mostra no lugar da situação da nota, que ainda não existe. */
export const HELD_RETURN_STATUS = 'guardada';

export const SALE_HAS_LIVE_RETURN = 'Esta venda tem devolução com nota autorizada ou em andamento. Cancelar a venda agora desfaria o mesmo valor duas vezes. '
  + 'Se a devolução foi um engano, cancele a nota dela antes (Notas fiscais › a devolução › Cancelar); senão, deixe a venda como está.';
export const SALE_HAS_HELD_RETURN = 'Esta venda tem devolução guardada, à espera da nota, e o dinheiro dela já entrou no financeiro. Cancelar a venda agora desfaria o mesmo valor '
  + 'duas vezes. Se a devolução foi um engano, desfaça antes (Notas fiscais › a nota da venda › Desfazer devolução guardada); senão, deixe a venda como está.';
export const liveReturnMessage = (status: string) => (status === HELD_RETURN_STATUS ? SALE_HAS_HELD_RETURN : SALE_HAS_LIVE_RETURN);

/** O pedido `r` (tabela `fiscal_return_requests`) foi guardado, não foi desfeito e a nota dele não foi cancelada depois. */
export const heldReturnStands = sql`(EXISTS (SELECT 1 FROM public.fiscal_return_holds AS g WHERE g.tenant_id = r.tenant_id AND g.company_id = r.company_id AND g.request_id = r.id AND g.event = 'guardada')
    AND NOT EXISTS (SELECT 1 FROM public.fiscal_return_holds AS g WHERE g.tenant_id = r.tenant_id AND g.company_id = r.company_id AND g.request_id = r.id AND g.event = 'desfeita')
    AND NOT EXISTS (SELECT 1 FROM public.fiscal_documents AS n WHERE n.tenant_id = r.tenant_id AND n.company_id = r.company_id AND n.model_version = 2 AND n.origin_kind = 'devolucao'
                     AND n.origin_id = r.id::text AND n.canonical_status = 'cancelada'))`;

/** `originals`: condição sobre as notas originais, com o nome `d` (tabela `fiscal_documents`). */
export const liveReturnQuery = (scope: { tenantId: string; companyId: string }, originals: SQL): SQL => sql`SELECT COALESCE(f.id, r.id)::text AS id, COALESCE(f.type, 'nfe') AS type,
    COALESCE(f.canonical_status, ${HELD_RETURN_STATUS}::text) AS status, f.number, f.series, COALESCE(f.attempt, 1) AS attempt, COALESCE(f.created_at, r.created_at) AS created_at
  FROM public.fiscal_documents AS d
  JOIN public.fiscal_return_requests AS r ON r.tenant_id = d.tenant_id AND r.company_id = d.company_id AND r.original_document_id = d.id AND r.kind = 'devolucao'
  LEFT JOIN public.fiscal_documents AS f ON f.tenant_id = r.tenant_id AND f.company_id = r.company_id AND f.model_version = 2 AND f.origin_kind = 'devolucao'
    AND f.origin_id = r.id::text AND f.canonical_status = ANY (${live})
  WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND ${originals} AND (f.id IS NOT NULL OR ${heldReturnStands})
  ORDER BY (f.id IS NULL), COALESCE(f.created_at, r.created_at) DESC LIMIT 1`;
