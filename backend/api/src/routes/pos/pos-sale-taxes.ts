import { AuditWriteError } from '../../audit-trail/audit-writer.js';

import type { FastifyInstance } from 'fastify';
import type { SaleV2ServiceOptions } from '../../pos/sales-v2/index.js';

/** R27: a venda do caixa pergunta o tributo à ponte com Vendas, que usa a conta única do preço. */
export function posSaleTaxesOf(app: FastifyInstance): NonNullable<SaleV2ServiceOptions['taxes']> {
  return (ctx, sale) => app.posSales.taxesOf({
    scope: { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId, businessUnitIds: [...(ctx.scope.businessUnitIds ?? [])] },
    sale, actorId: ctx.actorId,
    audit: ctx.audit ?? (async () => { throw new AuditWriteError(new Error('trilha de auditoria não registrada')); }),
  });
}
