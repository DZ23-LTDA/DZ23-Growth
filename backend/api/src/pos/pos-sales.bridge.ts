import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { businessDateOf } from '../../../shared/src/business-date.js';
import { productionReleaseGates } from '../fiscal/release-gates/index.js';
import { CommissionsService, drizzleCommissionStore } from '../commissions/index.js';
import { posMirrorMarker, posSaleToCommissionInput, resolvePosSalesperson } from '../commissions/pos-commission.bridge.js';
import { createLedgerReceivablesAdapter } from '../finance/ledger-receivables.adapter.js';
import { createSalesInventoryWithReservations } from '../inventory/sales-inventory.wiring.js';
import { DrizzlePartiesRepository } from '../parties/parties.repository.js';
import { PartiesRepositoryError } from '../parties/parties.types.js';
import { DrizzlePricingRepository } from '../pricing/pricing.repository.js';
import { NoopInventoryPort } from '../sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore, salesTimeZoneOf } from '../sales/sales.service.js';
import { DrizzlePosCatalogPort } from './pos-catalog.port.js';
import { withPosLedgerReceivables } from './pos-ledger-receivables.js';
import { bestEffort } from './best-effort.js';
import { POS_SYSTEM_ACTOR, posMirrorSaleId } from './pos-mirror-id.js';
import { buildPosOutboxEffectKey } from './pos.integration-outbox.js';

import type { PublicBuyerRefusal } from '../../../shared/src/public-buyer.js';
import type { PosSalespersonWarning } from '../commissions/pos-commission.bridge.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { Salesperson } from '../pricing/index.js';
import type { CommissionsPort, InventoryPort, ReceivablesPort, SaleReceivableStatus, Scope } from '../sales/sales.ports.js';
import type { PosFinanceLedgerService } from '../finance/pos-finance-ledger.service.js';
import type { SaleFiscalBlock, SalePricePort, SaleReadinessPort, SaleTaxesOnTop } from '../sales/sale-price.port.js';
import type { SalesAuditWriter, SalesContext, SalesLookups, SalesStore } from '../sales/sales.service.js';
import type { PosCatalogPort, PosSellable } from './pos-catalog.port.js';
import type { PosSale, PosScope } from './pos.types.js';

/**
 * F2-F1: a venda do PDV também é gravada no domínio de vendas — um documento `venda`, origem `pdv`,
 * já confirmado — e a comissão sai da C6 (`CommissionsPort.onSaleConfirmed`) na MESMA transação do
 * documento. Sem financeiro nem estoque em dobro: o PDV já lançou os títulos (`pos_finance_ledger`) e
 * a baixa de estoque na transação da venda dele; aqui a porta de recebíveis NÃO cria título
 * (`createForSale` sem efeito) e o estoque é o da F5 (sem efeito).
 *
 * - Um espelho por venda do PDV: o id do documento é derivado só da empresa e da venda do PDV
 *   (`posMirrorSaleId`), então repetir — sincronização offline, outro operador, corrida — devolve o
 *   mesmo documento e a C6 não duplica (única por linha da venda).
 * - Cliente: a pessoa do PDV quando é cliente ativo em `parties`; senão o "Consumidor final" da
 *   empresa (id fixo por empresa, criado uma vez, com trilha).
 * - Quem grava: `sistema:pdv` (o documento é um reflexo do caixa); a trilha leva quem operou o caixa.
 *   Desconto e limite de crédito já foram decididos no caixa (o PDV aceitou a venda): o espelho não
 *   os recusa de novo (`canApprove` e `overrideCreditLimit`, com o evento de liberação na trilha).
 * - Melhor esforço DEPOIS do commit do PDV (como a comissão antiga): falha aqui nunca desfaz a venda do
 *   caixa; a repetição (mesma venda) tenta de novo.
 * - F5-D3: a venda do PDV chega aqui no formato antigo montado a partir das colunas em CENTAVOS (`cents / 100`, exato) e o
 *   espelho grava centavos inteiros (`posSaleToCommissionInput`). O estoque do espelho é a porta real da F5-B8, que ignora a
 *   origem `pdv` (o PDV já baixou pelo razão): nenhum segundo movimento.
 */
export { POS_SYSTEM_ACTOR, posMirrorSaleId };
const CONSUMER_NAME = 'Consumidor final';

export type PosSalesBridgeSkip = 'venda_cancelada' | 'item_fora_do_catalogo';

export interface PosSalesBridgeResult {
  /** `true` só quando esta chamada criou o documento (e a comissão). */
  created: boolean;
  salesDocumentId: string | null;
  salespersonId: string | null;
  /** Vendedor digitado sem cadastro (ou ambíguo): venda gravada SEM comissão. */
  warning: PosSalespersonWarning | null;
  skipped?: PosSalesBridgeSkip;
}

export interface PosConsumerParties {
  /** Garante o "Consumidor final" da empresa com este id (cria uma vez, com trilha). */
  ensure(scope: PosScope, id: string, actorId: string, audit: SalesAuditWriter): Promise<void>;
}

export interface PosSalespeopleReader {
  list(scope: PosScope): Promise<Salesperson[]>;
}

export interface PosSalesBridgeOptions<Tx> {
  store: SalesStore<Tx>;
  lookups: SalesLookups;
  /** O adaptador REAL de recebíveis (C5): o espelho só o usa para cancelar e ler; nunca cria título. */
  receivables: ReceivablesPort<Tx>;
  commissions: CommissionsPort<Tx>;
  inventory?: InventoryPort<Tx>;
  salespeople: PosSalespeopleReader;
  consumers: PosConsumerParties;
  catalog: PosCatalogPort<never>;
  /** R27: a conta única do preço. Sem ela (memória), o espelho não tem composição. */
  price?: SalePricePort<Tx> & Partial<SaleReadinessPort>;
  /** R27: acerta os títulos da venda quando a conta não ficou pronta na hora. */
  finance?: Pick<PosFinanceLedgerService<Tx>, 'splitSaleTaxes'>;
  /** R27: a hora em que a venda foi feita sem internet (`pos_sales.sold_at`); `null` = com internet. */
  offlineSoldAt?(scope: PosScope, posSaleId: string): Promise<string | null>;
  /** Quanto o caixa espera pela conta antes de concluir sem ela. */
  taxesTimeoutMs?: number;
}


/** Id fixo do "Consumidor final" da empresa. */
export function posConsumerPartyId(scope: Scope): string {
  const hex = createHash('sha256').update(`f2-f1:consumidor-final\u0000${scope.tenantId}\u0000${scope.companyId}`).digest('hex');
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Recebíveis do espelho: o PDV já lançou os títulos; criar aqui seria financeiro em dobro. */
class PosRecordedReceivablesPort<Tx> implements ReceivablesPort<Tx> {
  constructor(private readonly real: ReceivablesPort<Tx>) {}
  async createForSale(): Promise<{ receivableIds: string[] }> {
    return { receivableIds: [] };
  }
  cancelForSale(tx: Tx, input: { saleId: string; reason: string }): Promise<{ cancelled: number; paid: number }> {
    return this.real.cancelForSale(tx, input);
  }
  statusForSale(scope: Scope, saleId: string, tx?: Tx): Promise<SaleReceivableStatus[]> {
    return this.real.statusForSale(scope, saleId, tx);
  }
  openAmountForParty(scope: Scope, partyId: string, tx?: Tx): Promise<number> {
    return this.real.openAmountForParty(scope, partyId, tx);
  }
  transferOwner(tx: Tx, input: { saleId: string; ownerId: string }): Promise<{ moved: number }> {
    return this.real.transferOwner(tx, input);
  }
}

export class PosSalesBridge<Tx = unknown> {
  private readonly service: SalesService<Tx>;

  constructor(private readonly options: PosSalesBridgeOptions<Tx>) {
    this.service = new SalesService<Tx>({
      store: options.store,
      lookups: options.lookups,
      receivables: new PosRecordedReceivablesPort(options.receivables),
      commissions: options.commissions,
      inventory: options.inventory ?? new NoopInventoryPort<Tx>(),
      ...(options.price ? { price: options.price } : {}),
    });
  }

  /**
   * R27: quanto do que o cliente vai pagar é CBS e IBS, para o título já nascer separado. `null` = nada a separar ou a conta não ficou pronta a
   * tempo: a venda conclui, e a sincronização com Vendas refaz a conta, grava a composição e acerta o título. Nunca lança.
   */
  async taxesOf(input: { scope: PosScope; sale: PosSale; actorId: string; audit: SalesAuditWriter }): Promise<SaleTaxesOnTop | null> {
    if (!this.options.price) return null;
    return bestEffort(async () => (await this.prepareMirror(input, true))?.sale.taxes ?? null, this.options.taxesTimeoutMs);
  }

  /** R27: o que impede a nota do caixa hoje (`null` = nada, ou a empresa não emite pelo DZ23). */
  async fiscalReadiness(scope: Scope): Promise<SaleFiscalBlock | null> {
    return await this.options.price?.readiness?.({ tenantId: scope.tenantId, companyId: scope.companyId }, 'nfce') ?? null;
  }

  /** R27: dá para vender a este cliente? `null` = dá. `at` = quando a venda aconteceu (sem ele, agora). */
  async buyerRefusal(scope: Scope, partyId: string, at?: Date): Promise<PublicBuyerRefusal | null> {
    return await this.options.price?.buyerRefusal?.({ tenantId: scope.tenantId, companyId: scope.companyId }, partyId, at) ?? null;
  }

  async recordSale(input: { scope: PosScope; sale: PosSale; actorId: string; audit: SalesAuditWriter }): Promise<PosSalesBridgeResult> {
    const scope = { tenantId: input.scope.tenantId, companyId: input.scope.companyId };
    const { sale } = input;
    if (sale.status !== 'concluida') return { created: false, salesDocumentId: null, salespersonId: null, warning: null, skipped: 'venda_cancelada' };
    const id = posMirrorSaleId(scope, sale.id);
    const existing = await this.service.get(scope, id);
    if (existing) {
      if (existing.salespersonId || existing.status !== 'confirmada') {
        return { created: false, salesDocumentId: existing.id, salespersonId: existing.salespersonId ?? null, warning: null };
      }
      // Vendedor cadastrado depois da venda: a repetição liga o vendedor e gera a comissão (uma vez).
      const later = resolvePosSalesperson({ vendor: sale.vendor, operatorUserId: input.actorId, salespeople: await this.options.salespeople.list(scope) });
      if (!later.salesperson) return { created: false, salesDocumentId: existing.id, salespersonId: null, warning: later.warning };
      const attached = await this.attachSalesperson(scope, existing.id, later.salesperson, input.audit);
      return { created: false, salesDocumentId: existing.id, salespersonId: attached?.salespersonId ?? null, warning: null };
    }

    const mirror = await this.prepareMirror(input);
    if (!mirror) return { created: false, salesDocumentId: null, salespersonId: null, warning: null, skipped: 'item_fora_do_catalogo' };
    const { match } = mirror;
    try {
      const doc = await this.options.store.transaction(scope, async (tx) => {
        const saved = await this.service.confirmPreparedSaleInTransaction(tx, this.context(scope, input.audit), mirror.sale);
        const { taxes } = mirror.sale;
        if (taxes && this.options.finance) {
          await this.options.finance.splitSaleTaxes({ db: tx, ...scope, saleId: sale.id, actorId: input.actorId, taxes,
            effectKey: buildPosOutboxEffectKey({ ...scope, ...(sale.businessUnitId ? { businessUnitId: sale.businessUnitId } : {}), saleId: sale.id, integration: 'finance' }) });
        }
        return saved;
      });
      return { created: doc.id === id, salesDocumentId: doc.id, salespersonId: doc.salespersonId ?? null, warning: match.salesperson ? null : match.warning };
    } catch (error) {
      // Corrida (duas sincronizações da mesma venda): quem perdeu devolve o documento de quem ganhou.
      const winner = await this.service.get(scope, id);
      if (winner) return { created: false, salesDocumentId: winner.id, salespersonId: winner.salespersonId ?? null, warning: null };
      throw error;
    }
  }

  /**
   * O espelho pronto para gravar, com a conta do preço (só leitura, fora de transação); `null` = item fora do catálogo. `taxesOnly`: só interessa o
   * tributo, então a venda de antes da Reforma nem é lida.
   */
  private async prepareMirror(input: { scope: PosScope; sale: PosSale; actorId: string; audit: SalesAuditWriter }, taxesOnly = false) {
    const scope = { tenantId: input.scope.tenantId, companyId: input.scope.companyId };
    const { sale } = input;
    // FUSO-EMPRESA: o dia da venda é o da empresa, o mesmo do relatório do caixa: o gravado na venda (FIX-F6-RISCO). Sem ele (memória), calcula.
    const zone = await salesTimeZoneOf(this.options.store, scope);
    const issueDate = sale.businessDate ?? businessDateOf(soldAt(sale), zone);
    const offlineAt = taxesOnly ? null : await this.options.offlineSoldAt?.(input.scope, sale.id) ?? null;
    const soldOn = offlineAt === null ? issueDate : businessDateOf(new Date(offlineAt), zone);
    if (taxesOnly && issueDate < productionReleaseGates.startsOn) return null;
    const sellables = new Map<string, PosSellable>();
    for (const item of sale.items) {
      if (sellables.has(item.productId)) continue;
      const sellable = await this.options.catalog.getSellable(scope, item.productId);
      if (!sellable) return null;
      sellables.set(item.productId, sellable);
    }
    const match = resolvePosSalesperson({ vendor: sale.vendor, operatorUserId: input.actorId, salespeople: await this.options.salespeople.list(scope) });
    const command = posSaleToCommissionInput(sale, { partyId: await this.partyFor(scope, sale.clientId, input), salespersonId: match.salesperson?.id, issueDate, sellables });
    if (soldOn !== issueDate) command.internalNotes = posMirrorMarker(sale.id, soldOn);
    return { match, sale: await this.service.prepareConfirmedSale(this.context(scope, input.audit), { ...command, overrideCreditLimit: true }) };
  }

  /** Venda cancelada no caixa → espelho cancelado e comissão estornada (C6). Sem espelho: nada. */
  async cancelSale(input: { scope: PosScope; saleId: string; reason: string; actorId: string; audit: SalesAuditWriter }): Promise<{ cancelled: boolean; salesDocumentId: string | null }> {
    const scope = { tenantId: input.scope.tenantId, companyId: input.scope.companyId };
    const id = posMirrorSaleId(scope, input.saleId);
    const existing = await this.service.get(scope, id);
    if (!existing) return { cancelled: false, salesDocumentId: null };
    const reason = `Venda do PDV cancelada: ${input.reason}`.slice(0, 1000);
    const after = await this.service.cancel({ ...this.context(scope, input.audit), posMirror: true }, id, { reason });
    return { cancelled: after.status === 'cancelada', salesDocumentId: id };
  }

  private attachSalesperson(scope: Scope, id: string, salesperson: Salesperson, audit: SalesAuditWriter) {
    const { store } = this.options;
    return store.transaction(scope, async (tx) => {
      const current = await store.repository.lock(tx, scope, id);
      if (!current || current.salespersonId || current.status !== 'confirmada') return current;
      const { after } = await store.repository.update(tx, scope, id, { salespersonId: salesperson.id }, POS_SYSTEM_ACTOR);
      await this.options.commissions.onSaleConfirmed(tx, after);
      await audit({
        action: 'sales.sale.salesperson_from_pos',
        resource: 'sales_documents',
        recordId: id,
        summary: `Venda nº ${after.number} (PDV): vendedor ${salesperson.name} ligado depois do cadastro`,
        before: { salespersonId: null },
        after: { salespersonId: salesperson.id },
        scope,
      }, store.auditTransaction(tx));
      return after;
    });
  }

  private context(scope: Scope, audit: SalesAuditWriter): SalesContext {
    return { scope, actorId: POS_SYSTEM_ACTOR, canApprove: true, audit, authorize: () => undefined };
  }

  private async partyFor(scope: Scope, clientId: string | undefined, input: { actorId: string; audit: SalesAuditWriter }): Promise<string> {
    if (clientId) {
      const party = await this.options.lookups.parties.get(scope, clientId).catch(() => null);
      if (party && party.active && party.roles.includes('customer')) return party.id;
    }
    const consumerId = posConsumerPartyId(scope);
    await this.options.consumers.ensure(scope, consumerId, input.actorId, input.audit);
    return consumerId;
  }
}

/** O instante da venda; texto ilegível (nunca vem do banco): agora. */
function soldAt(sale: PosSale): Date {
  const parsed = new Date(sale.createdAt);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

/** Postgres: "Consumidor final" criado como cliente (pessoa física, sem documento), com trilha na mesma transação. */
export class DrizzlePosConsumerParties implements PosConsumerParties {
  private readonly repository: DrizzlePartiesRepository;

  constructor(private readonly database: DatabaseService) {
    this.repository = new DrizzlePartiesRepository(database);
  }

  async ensure(scope: PosScope, id: string, actorId: string, audit: SalesAuditWriter): Promise<void> {
    const target = { tenantId: scope.tenantId, companyId: scope.companyId };
    if (await this.repository.get(target, id)) return;
    try {
      await this.database.withTenantScope(target, async (tx: DatabaseTransaction) => {
        const exists = await tx.execute(sql`SELECT 1 FROM public.parties WHERE tenant_id = ${target.tenantId} AND company_id = ${target.companyId} AND id = ${id}::uuid LIMIT 1`);
        if (exists.rows.length > 0) return;
        const created = await this.repository.create(tx, target, {
          id, kind: 'pf', roles: ['customer'], name: CONSUMER_NAME,
          notes: 'Cliente das vendas do PDV sem cliente informado (criado automaticamente).',
        }, actorId);
        await audit({
          action: 'party.create',
          resource: 'parties',
          recordId: created.id,
          summary: `Cadastro criado (cliente): ${created.name} — vendas do PDV sem cliente`,
          after: { name: created.name, roles: created.roles, kind: created.kind },
          scope: target,
        }, tx);
      });
    } catch (error) {
      // Corrida: outra venda criou o consumidor final antes.
      if (error instanceof PartiesRepositoryError && error.code === 'PARTY_ID_CONFLICT') return;
      if (await this.repository.get(target, id)) return;
      throw error;
    }
  }
}

/**
 * Ponte do PDV no Postgres: as mesmas peças do domínio de vendas do `app.ts` (repositórios Drizzle,
 * numeração A3, recebíveis no razão (F3-C1) só para cancelar/ler/trocar o dono, comissões C6 com a leitura
 * das parcelas do PDV).
 */
export function createPostgresPosSalesBridge(database: DatabaseService, money: Pick<PosSalesBridgeOptions<DatabaseTransaction>, 'price' | 'finance'> = {}): PosSalesBridge<DatabaseTransaction> {
  // F3-C1: o espelho do PDV cancela, lê e troca o dono das parcelas no razão.
  const receivables = createLedgerReceivablesAdapter(database);
  const pricing = new DrizzlePricingRepository(database);
  const commissions = new CommissionsService(drizzleCommissionStore(database), { receivables: withPosLedgerReceivables(receivables, database) });
  return new PosSalesBridge<DatabaseTransaction>({
    store: postgresSalesStore(database),
    lookups: postgresSalesLookups(database),
    receivables,
    commissions,
    // F5-D3: o espelho passa pela porta REAL de estoque de Vendas (F5-B8), que ignora a origem `pdv` — o PDV já baixou pelo razão
    // na transação da venda; o espelho nunca baixa de novo (risco 1 do plano). Antes, o espelho usava o Noop sem passar pela regra.
    inventory: createSalesInventoryWithReservations(),
    salespeople: { list: (scope) => pricing.listSalespeople({ tenantId: scope.tenantId, companyId: scope.companyId }) },
    consumers: new DrizzlePosConsumerParties(database),
    catalog: new DrizzlePosCatalogPort(database),
    offlineSoldAt: async (scope, posSaleId) => {
      const result = await database.withTenantScope({ ...scope, businessUnitIds: [...(scope.businessUnitIds ?? [])] }, (tx) => tx.execute(sql`SELECT sold_at FROM public.pos_sales
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${posSaleId}::uuid`));
      const value = (result.rows[0] as { sold_at?: unknown } | undefined)?.sold_at;
      return value instanceof Date || typeof value === 'string' ? new Date(value).toISOString() : null;
    },
    ...money,
  });
}
