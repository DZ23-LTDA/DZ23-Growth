/**
 * F5-E4: faturamento da OS pela venda. `createServiceOrderBillingService` sobre o módulo da OS e a porta de Vendas;
 * `salesServiceBillingPort` liga a porta ao `SalesService` da F2 (as MESMAS portas de recebíveis, comissões e estoque que a
 * tela de Vendas usa).
 */
import type { SalesInstallment } from '../../../../shared/src/sales.js';
import type { PreparedConfirmedSale, SalesContext, SalesService } from '../../sales/sales.service.js';
import type { ServiceOrderContext } from '../service-order.types.js';
import type { BilledSale, BillingSaleRequest, ServiceOrderBillingSalePort } from './billing.service.js';

export * from './billing.service.js';

/**
 * A venda da OS é feita em nome de quem fatura (a trilha da venda e a da OS saem com a mesma pessoa, na transação da OS).
 * O perfil já foi decidido na rota (`service_orders: aprovar`): a venda não confere o perfil de Vendas de novo
 * (`authorize` livre, como a venda do contrato e a do PDV), e quem aprova o faturamento aprova os preços e descontos que a
 * OS trazia (`canApprove`). Limite de crédito estourado continua recusado (sem liberação automática).
 */
function salesContextOf(ctx: ServiceOrderContext, transaction?: unknown): SalesContext {
  return {
    scope: { tenantId: ctx.tenantId, companyId: ctx.companyId },
    actorId: ctx.actorId,
    canApprove: true,
    authorize: () => undefined,
    audit: (event, salesTransaction) => ctx.audit(event, salesTransaction ?? transaction),
  };
}

function billed(sale: { id: string; number: number; status: string; totals: { totalCents: number } }): BilledSale {
  return { id: sale.id, number: sale.number, status: sale.status, totalCents: sale.totals.totalCents };
}

function isPrepared(value: unknown): value is PreparedConfirmedSale {
  return typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'string' && 'prepared' in value;
}

/**
 * Porta do faturamento sobre o `SalesService`. `salesTx`: a transação de Vendas a partir da transação da OS — no Postgres é
 * a MESMA (`DatabaseTransaction`, padrão identidade); na memória, a marca da transação de vendas.
 */
export function salesServiceBillingPort<Tx>(sales: SalesService<Tx>): ServiceOrderBillingSalePort<Tx>;
export function salesServiceBillingPort<Tx, SalesTx>(sales: SalesService<SalesTx>, options: { salesTx: (tx: Tx) => SalesTx }): ServiceOrderBillingSalePort<Tx>;
export function salesServiceBillingPort(sales: SalesService<unknown>, options: { salesTx?: (tx: unknown) => unknown } = {}): ServiceOrderBillingSalePort<unknown> {
  const salesTx = options.salesTx ?? ((tx: unknown) => tx);
  const prepareSale = (ctx: ServiceOrderContext, request: BillingSaleRequest) => sales.prepareConfirmedSale(salesContextOf(ctx), {
    // R27: a nota que não vai sair volta na prévia; a venda só é gravada com a ciência de quem fatura.
    onFiscalBlock: 'report',
    ...(request.acknowledgeFiscalBlock ? { acknowledgeFiscalBlock: request.acknowledgeFiscalBlock } : {}),
    partyId: request.customerPartyId,
    issueDate: request.issueDate,
    items: request.lines.map((line) => ({
      itemId: line.itemId, description: line.description, quantity: line.quantity, unitPriceCents: line.unitPriceCents,
      ...(line.discountCents > 0 ? { discountCents: line.discountCents } : {}),
    })),
    installments: request.installments.map((installment): SalesInstallment => ({ ...installment })),
    internalNotes: `Faturamento da ordem de serviço ${request.serviceOrderNumber}`,
    origin: 'ordem_servico',
    serviceOrderId: request.serviceOrderId,
    idempotencyKey: request.idempotencyKey,
    // F5-J2-FIX: a natureza da operação escolhida no faturamento (a mesma coluna que a tela de Vendas preenche).
    ...(request.fiscalOperation ? { fiscalOperationNature: request.fiscalOperation.nature } : {}),
    ...(request.fiscalOperation?.ruleId ? { fiscalOperationRuleId: request.fiscalOperation.ruleId } : {}),
  });
  return {
    prepare: prepareSale,
    async price(ctx: ServiceOrderContext, request: BillingSaleRequest) {
      const prepared = await prepareSale(ctx, request);
      return {
        agreedCents: prepared.agreedCents, taxesOnTopCents: prepared.taxesOnTopCents, ...(prepared.taxes ? { taxes: prepared.taxes } : {}), totalCents: prepared.totalCents,
        installments: (prepared.prepared.draft.installments ?? []).map((item): SalesInstallment => ({ ...item })), fiscalBlock: prepared.fiscalBlock, prepared,
      };
    },
    async confirm(tx: unknown, ctx: ServiceOrderContext, prepared: unknown) {
      if (!isPrepared(prepared)) throw new TypeError('SERVICE_ORDER_BILLING_PREPARED_SALE_INVALID');
      return billed(await sales.confirmPreparedSaleInTransaction(salesTx(tx), salesContextOf(ctx, tx), prepared));
    },
    async findByServiceOrder(tx: unknown, ctx: ServiceOrderContext, serviceOrderId: string) {
      const sale = await sales.findActiveByServiceOrder({ tenantId: ctx.tenantId, companyId: ctx.companyId }, serviceOrderId, salesTx(tx));
      return sale ? billed(sale) : null;
    },
  };
}
