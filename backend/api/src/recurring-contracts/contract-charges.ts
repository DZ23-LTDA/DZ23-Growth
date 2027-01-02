/**
 * R27-B6 (C3): quanto o cliente vai pagar por cobrança do contrato, para a pessoa conferir antes. É a mesma conta da rotina de cobrança
 * (`priceSale`), sem gravar nada.
 */
import { randomUUID } from 'node:crypto';

import { DEFAULT_PRICE_TAX_MODE } from '../../../shared/src/price-tax.js';
import { CommissionsService, drizzleCommissionStore } from '../commissions/index.js';
import { createLedgerFinanceRefs } from '../finance/ledger-finance-refs.js';
import { createLedgerReceivablesAdapter } from '../finance/ledger-receivables.adapter.js';
import { postgresSalePricePort } from '../fiscal/origins/sale-price.js';
import { defaultFiscalPreviewService, postgresFiscalPreviewContext } from '../plugins/fiscal-preview.js';
import { NoopInventoryPort } from '../sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../sales/sales.service.js';
import { salesServiceBillingPort } from './billing.job.js';
import { contractAmountCents } from './contracts.service.js';

import type { PriceTaxMode } from '../../../shared/src/price-tax.js';
import type { AuditSink } from '../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { BuyerNaturePort } from '../fiscal/origins/buyer-nature.js';
import type { SaleEmitterPort } from '../fiscal/origins/sale-emitter.js';
import type { SaleFiscalBlock } from '../sales/sale-price.port.js';
import type { SalesRepository } from '../sales/sales.types.js';
import type { ContractsScope } from './contracts.repository.js';
import type { RecurringContract } from './contracts.types.js';

export interface ContractCharge {
  competence: string;
  agreedCents: number;
  taxesOnTopCents: number;
  totalCents: number;
  /** `null` = a nota pode sair. */
  fiscalBlock: SaleFiscalBlock | null;
}

export interface ContractChargePort {
  /** O modo de preço da empresa: com ele nasce o contrato novo. */
  defaultPriceTaxMode(scope: ContractsScope): Promise<PriceTaxMode>;
  /** Recusa (422) quando o preço é sem imposto e não dá para calcular o que soma por fora. */
  charge(scope: ContractsScope, contract: RecurringContract, cycle: { competence: string; dueDate: string }): Promise<ContractCharge>;
}

export function salesServiceChargePort<Tx>(sales: SalesService<Tx>, settings: Pick<SalesRepository<Tx>, 'getSettings'>): ContractChargePort {
  const billing = salesServiceBillingPort<Tx>(sales, async () => undefined);
  return {
    async defaultPriceTaxMode(scope) {
      return (await settings.getSettings(scope)).priceTaxMode ?? DEFAULT_PRICE_TAX_MODE;
    },
    async charge(scope, contract, { competence, dueDate }) {
      const { agreedCents, taxesOnTopCents, totalCents, fiscalBlock } = await billing.priceSale(scope, {
        contract, competence, dueDate, issueDate: dueDate, amountCents: contractAmountCents(contract), idempotencyKey: `previa:${contract.id}:${competence}`, billingId: randomUUID(),
      }, 'report');
      return { competence, agreedCents, taxesOnTopCents, totalCents, fiscalBlock };
    },
  };
}

/**
 * As vendas do contrato no Postgres: título no razão, comissão, cadastros do financeiro e a conta única do preço. O estoque não sai por aqui: a prévia
 * só calcula, e o gerador baixa a mercadoria logo depois da venda (`contract-stock.ts`).
 */
export function postgresContractSales(database: DatabaseService, audit: AuditSink | undefined, emitter: SaleEmitterPort, nature: BuyerNaturePort): SalesService<DatabaseTransaction> {
  const clock = { now: () => new Date() };
  const receivables = createLedgerReceivablesAdapter(database, audit ? { audit } : {});
  return new SalesService<DatabaseTransaction>({
    store: postgresSalesStore(database),
    lookups: { ...postgresSalesLookups(database), finance: createLedgerFinanceRefs(database) },
    receivables,
    commissions: new CommissionsService(drizzleCommissionStore(database), { receivables }),
    inventory: new NoopInventoryPort<DatabaseTransaction>(),
    price: postgresSalePricePort(database, defaultFiscalPreviewService({ database }, clock), postgresFiscalPreviewContext({ database }, clock), clock, emitter, nature),
  });
}
