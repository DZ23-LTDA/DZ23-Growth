import { sql } from 'drizzle-orm';

import { INSTALLMENT_STATUSES, businessToday } from '../../../shared/src/finance.js';
import { businessTimeZoneOf } from '../companies/business-time-zone.js';
import { allocateProportionally } from '../../../shared/src/money.js';
import { SALES_LIMITS } from '../../../shared/src/sales.js';
import { loadProfile } from '../access-control/access.repository.js';
import { FALLBACK_PRESET_KEY, PRESET_PROFILES, TENANT_ROLE_PRESETS, presetKeyForMembershipRole } from '../access-control/presets.js';
import { readPosMirrorMarker } from '../commissions/pos-commission.bridge.js';
import { PostgresPriceCompositionRepository } from '../fiscal/price-composition/composition.repository.js';
import { SalesError } from '../sales/sales.errors.js';
import { InMemoryFinanceLedgerRepository, isLedgerUuid, overdueCutoff } from './ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps, postgresFinanceLedgerDeps } from './ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository } from './setup/index.js';
import { SALE_TAX_CATEGORIES } from './setup/system-categories.js';

import type { InstallmentStatus } from '../../../shared/src/finance.js';
import type { SaleTaxSplit } from '../../../shared/src/price-tax.js';
import type { SalesDocument, SalesInstallment } from '../../../shared/src/sales.js';
import type { EffectiveAccess, PresetProfileKey } from '../access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { ReceivableStatus, ReceivablesPort, SaleReceivableStatus } from '../sales/sales.ports.js';
import type { SalesScope } from '../sales/sales.types.js';
import type { DocumentAggregate, FinanceLedgerRepository, InstallmentRow, TitleRow } from './ledger/index.js';
import type { DocumentView, FinanceActor, FinanceLedgerAuditWriter, FinanceVia, InstallmentPlan } from './ledger/ledger.service.js';
import type { FinanceSetupRepository } from './setup/index.js';

/**
 * F3-C1: a venda confirmada vira UM documento a receber no razão (`FinanceLedgerService.createDocument`),
 * não mais títulos em JSON (o adaptador da F2 saiu no corte, F3-C5). Vendas não muda:
 * continua falando pela `ReceivablesPort` (`sales/sales.ports.ts`).
 *
 * - Documento: origem `venda` (ou `contrato` quando a venda veio de um contrato), `originRef` = id da
 *   venda, dono = dono da venda, competência = emissão da venda, parcelas = as parcelas da venda (as de
 *   valor zero são puladas), forma de pagamento de cada parcela.
 * - Rateio por categoria: a categoria de receita da venda (ativa no razão) com o total; sem ela, por tipo
 *   de item (produto e kit → `vendas_produtos`, serviço → `servicos`) com `allocateProportionally` sobre o
 *   total da venda (desconto, frete e outros custos entram na proporção). Centro de custo da venda (se for
 *   do razão) em todas as linhas.
 * - R27: com a conta do preço gravada, a receita é o líquido de cada linha, e o imposto cobrado do cliente
 *   (CBS e IBS; IPI e ICMS-ST) vai para categorias de sistema fora do resultado.
 * - Conta esperada: a da venda, a do contrato ou a padrão da empresa (só contas ativas do razão). O ESCOPO
 *   de quem confirma (conta bancária e centro de custo do perfil) é conferido pelo serviço do razão: fora
 *   → 403 `FINANCE_SCOPE_DENIED`, também na venda de contrato.
 * - Idempotência: a venda é travada (advisory lock) e, se já tem vínculo, devolve as mesmas parcelas — com
 *   a mesma chave do efeito ou outra; o documento tem chave fixa pela venda (`venda:<id>`) e o banco tem
 *   UNIQUE (origin, origin_ref). Um vínculo por parcela em `sales_receivable_links.fin_installment_id`.
 * - Ids antigos (até o corte, C5): categoria, centro ou conta da venda que não são do razão (os do JSON
 *   da F1/F2) caem na regra padrão (tipo do item, sem centro, conta padrão). Vínculo antigo (só título
 *   JSON) é lido pela parcela de MESMO id (a C3 migra o registro com o id dele).
 * - Cancelar: cancela pelo serviço (`via` = origem do documento) as parcelas abertas sem recebimento; as
 *   pagas, com recebimento parcial e as renegociadas ficam e contam em `paid`. Trocar o dono (H3): o
 *   documento e as parcelas abertas, também os títulos que o PDV lançou para a venda do PDV e os títulos
 *   das renegociações. Renegociar pela venda (pendência da B3): `renegotiateForSale`.
 */

export type LedgerReceivablesErrorCode =
  | 'RECEIVABLES_SALE_NOT_CONFIRMED'
  | 'RECEIVABLES_EFFECT_KEY_INVALID'
  | 'RECEIVABLES_SCOPE_MISSING'
  | 'RECEIVABLES_SALE_HAS_NO_RECEIVABLES'
  | 'RECEIVABLES_INSTALLMENT_NOT_IN_SALE'
  | 'RECEIVABLES_PRICE_MISMATCH';

const errorInfo: Record<LedgerReceivablesErrorCode, { message: string; statusCode: number }> = {
  RECEIVABLES_SALE_NOT_CONFIRMED: { message: 'Só venda confirmada gera contas a receber. Confirme a venda antes.', statusCode: 409 },
  RECEIVABLES_EFFECT_KEY_INVALID: { message: 'Chave do efeito inválida (de 8 a 200 caracteres). Tente de novo pela venda.', statusCode: 422 },
  RECEIVABLES_SCOPE_MISSING: { message: 'Não foi possível identificar a empresa da operação. Entre de novo e tente outra vez.', statusCode: 500 },
  RECEIVABLES_SALE_HAS_NO_RECEIVABLES: { message: 'Esta venda não tem contas a receber no Financeiro. Atualize a tela.', statusCode: 404 },
  RECEIVABLES_INSTALLMENT_NOT_IN_SALE: { message: 'Escolha só parcelas desta venda. Atualize a tela e tente de novo.', statusCode: 404 },
  RECEIVABLES_PRICE_MISMATCH: { message: 'O total da venda não bate com a conta dos impostos gravada. Nada foi lançado: abra a venda de novo e confirme outra vez.', statusCode: 409 },
};

export class LedgerReceivablesError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: LedgerReceivablesErrorCode, message?: string) {
    super(message ?? errorInfo[code].message);
    this.name = 'LedgerReceivablesError';
    this.statusCode = errorInfo[code].statusCode;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Ficha do cliente (F2-FIX7): o mesmo contrato do adaptador antigo, lido do razão.
 * ---------------------------------------------------------------------------------------------- */

export const LEDGER_PARTY_RECEIVABLE_FILTERS = ['aberta', 'vencida', 'paga', 'cancelada', 'em_aberto'] as const;
export type LedgerPartyReceivableFilter = (typeof LEDGER_PARTY_RECEIVABLE_FILTERS)[number];

export interface LedgerPartyReceivablesQuery {
  status?: LedgerPartyReceivableFilter;
  page: number;
  pageSize: number;
}

export interface LedgerPartyReceivable {
  id: string;
  description: string;
  amountCents: number;
  paidCents: number;
  openCents: number;
  dueDate: string | null;
  status: ReceivableStatus;
  origin: string | null;
  saleId: string | null;
  saleNumber: number | null;
  installment: number | null;
  installments: number | null;
}

export interface LedgerPartyReceivablesPage {
  items: LedgerPartyReceivable[];
  total: number;
}

/** Leitura dos títulos da pessoa (ficha do cliente): o adaptador do razão e a porta em memória dos testes. */
export interface LedgerPartyReceivablesReader {
  listForParty(scope: SalesScope, partyId: string, query: LedgerPartyReceivablesQuery): Promise<LedgerPartyReceivablesPage>;
}

/* ------------------------------------------------------------------------------------------------
 * Armazenamento das ligações da venda (o resto é o razão da B2/B3)
 * ---------------------------------------------------------------------------------------------- */

export interface LedgerSaleLink {
  installment: number;
  finInstallmentId: string | null;
  workspaceRecordId: string | null;
  effectKey: string;
}

export type CatalogItemKind = 'produto' | 'servico' | 'kit';

/**
 * O que é só de vendas (vínculos, venda, contrato, catálogo, PDV); escritas na transação de quem chama.
 * Postgres: `PostgresLedgerReceivablesStore`; memória: `InMemoryLedgerReceivablesStore` (testes).
 */
export interface LedgerReceivablesStore<Tx> {
  /** Empresa da transação (a mesma do RLS). */
  scopeOf(tx: Tx): Promise<SalesScope>;
  /** Serializa efeitos da mesma venda até o fim da transação. */
  lockSale(tx: Tx, scope: SalesScope, saleId: string): Promise<void>;
  /** Quem atualizou a venda por último (confirmou, cancelou, trocou o dono). */
  saleActor(tx: Tx, scope: SalesScope, saleId: string): Promise<string | undefined>;
  links(tx: Tx, scope: SalesScope, saleId: string): Promise<LedgerSaleLink[]>;
  /** Os vínculos de várias vendas numa leitura só; a venda sem vínculo fica de fora. */
  linksOfSales(tx: Tx, scope: SalesScope, saleIds: readonly string[]): Promise<Map<string, LedgerSaleLink[]>>;
  insertLinks(tx: Tx, scope: SalesScope, input: { saleId: string; effectKey: string; actorId: string; links: Array<{ installment: number; finInstallmentId: string }> }): Promise<void>;
  /** Tipo de cada item do catálogo (os que não acharem ficam de fora). */
  itemKinds(tx: Tx, scope: SalesScope, itemIds: readonly string[]): Promise<Map<string, CatalogItemKind>>;
  contractBankAccountId(tx: Tx, scope: SalesScope, contractId: string): Promise<string | null>;
  /** R27: a conta do preço gravada para a venda (venda, ciclo de contrato ou OS). `null` = não há. */
  priceSplit(tx: Tx, scope: SalesScope, saleId: string): Promise<SaleTaxSplit | null>;
  /** `SELECT … FOR UPDATE` da pessoa (limite de crédito sem corrida). */
  lockParty(tx: Tx, scope: SalesScope, partyId: string): Promise<void>;
  /** Documento de cada parcela do razão (as que existem nesta empresa). */
  installmentDocuments(tx: Tx, scope: SalesScope, installmentIds: readonly string[]): Promise<Map<string, string>>;
  /** Documento da renegociação de cada parcela renegociada. */
  renegotiatedInto(tx: Tx, scope: SalesScope, installmentIds: readonly string[]): Promise<Map<string, string>>;
  /**
   * FIX-O21A (T-O20-01/T-O20-06): itens da renegociação de cada título novo (TODAS as parcelas antigas que viraram aquele título,
   * com o aberto de cada uma na hora da renegociação, `fin_renegotiation_items.open_cents`): base do rateio do recebido.
   */
  renegotiationItems(tx: Tx, scope: SalesScope, documentIds: readonly string[]): Promise<Map<string, RenegotiationChainItem[]>>;
  /**
   * FIX-O22A (T-O21-02): parcelas de cada título, em lote (no Postgres, UMA consulta para todos os títulos do nível), com os ids em
   * minúsculas e as parcelas na ordem do número: a leitura da cadeia de renegociação, no adaptador e no embrulho do PDV.
   */
  renegotiationInstallments(tx: Tx, scope: SalesScope, documentIds: readonly string[]): Promise<Map<string, RenegotiationChainInstallment[]>>;
  /** Só a memória precisa: no Postgres a renegociação já está em `fin_renegotiation_items`. */
  noteRenegotiation(tx: Tx, scope: SalesScope, installmentIds: readonly string[], documentId: string): Promise<void>;
  /** Títulos que o PDV lançou para a venda espelho do PDV (H3: sem vínculo, mudam de dono pela marca). */
  pdvDocumentIds(tx: Tx, scope: SalesScope, saleId: string): Promise<string[]>;
}

/** Acesso de quem age (para o escopo de conta e centro de custo); `system` = sem limite. */
export type SaleActorAccessResolver<Tx> = (tx: Tx, scope: SalesScope, actorId: string) => Promise<EffectiveAccess | 'system'>;

export interface LedgerReceivablesDeps<Tx> {
  store: LedgerReceivablesStore<Tx>;
  ledger: FinanceLedgerRepository<Tx>;
  setup: FinanceSetupRepository<Tx>;
  service: FinanceLedgerService<Tx>;
  /** Leitura sem a transação de quem chama: abre uma no escopo da empresa. */
  transaction<T>(scope: SalesScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  actorAccess: SaleActorAccessResolver<Tx>;
  now?: () => Date;
}

const EFFECT_KEY_MIN = 8;
const EFFECT_KEY_MAX = 200;
const RENEGOTIATION_KEY_MAX = 150;
const SYSTEM_ACTOR = 'sistema:vendas';
const ALL_VISIBLE = { costCenterIds: 'all', bankAccountIds: 'all' } as const;
const TITLES_PAGE = 200;

/** Chave fixa do documento da venda (o id do documento sai dela por HKDF no serviço do razão). */
export function saleDocumentKey(saleId: string): string {
  return `venda:${saleId.toLowerCase()}`;
}

/** R27 (PEND-146): o título só com o IPI e o ICMS-ST de uma venda cobrada sem eles. */
export function saleTaxesKey(saleId: string): string {
  return `venda-tributos:${saleId.toLowerCase()}`;
}

export interface SaleTaxSupplement { documentId: string; installmentId: string; amountCents: number; dueDate: string; method: string | null; status: string }

export class LedgerReceivablesAdapter<Tx = DatabaseTransaction> implements ReceivablesPort<Tx> {
  private readonly now: () => Date;

  constructor(private readonly deps: LedgerReceivablesDeps<Tx>) {
    this.now = deps.now ?? (() => new Date());
  }

  async createForSale(tx: Tx, input: { sale: SalesDocument; party: { id: string; name: string }; effectKey: string; actorId?: string }): Promise<{ receivableIds: string[] }> {
    const { sale, party } = input;
    const effectKey = typeof input.effectKey === 'string' ? input.effectKey.trim() : '';
    if (effectKey.length < EFFECT_KEY_MIN || effectKey.length > EFFECT_KEY_MAX) throw new LedgerReceivablesError('RECEIVABLES_EFFECT_KEY_INVALID');
    if (sale.kind !== 'venda' || sale.status !== 'confirmada') throw new LedgerReceivablesError('RECEIVABLES_SALE_NOT_CONFIRMED');
    if (!isLedgerUuid(sale.id)) throw new SalesError('SALES_INVALID');
    assertInstallmentsMatch(sale);

    const { store } = this.deps;
    const scope = await store.scopeOf(tx);
    await store.lockSale(tx, scope, sale.id);
    const existing = await store.links(tx, scope, sale.id);
    if (existing.length > 0) return { receivableIds: existing.map(linkTarget) };

    const payable = [...sale.installments].filter((installment) => installment.amountCents > 0).sort((a, b) => a.number - b.number);
    if (payable.length === 0) return { receivableIds: [] };
    const actorId = input.actorId ?? await store.saleActor(tx, scope, sale.id) ?? sale.ownerId;
    const via: FinanceVia = sale.contractId || sale.origin === 'contrato' ? 'contrato' : 'venda';
    const key = saleDocumentKey(sale.id);

    let installments: InstallmentRow[];
    const already = await this.deps.ledger.findByIdempotencyKey(tx, scope, 'document', key);
    if (already) {
      installments = (await this.loadDocument(tx, scope, already)).installments;
    } else {
      const access = await this.deps.actorAccess(tx, scope, actorId);
      const refs = await this.saleRefs(tx, scope, sale);
      const methods = new Set(payable.map((installment) => installment.method));
      const view = await this.deps.service.createDocument(tx, { actorId, access, via }, scope, {
        direction: 'receber',
        partyId: party.id,
        description: `Venda nº ${sale.number}`,
        ...(via === 'venda' ? { documentNumber: String(sale.number) } : {}),
        competenceDate: sale.issueDate,
        origin: via,
        originRef: sale.id.toLowerCase(),
        ownerId: sale.ownerId,
        allocations: refs.allocations,
        installments: payable.map((installment) => ({ dueDate: installment.dueDate, amountCents: installment.amountCents })),
        ...(refs.bankAccountId ? { expectedBankAccountId: refs.bankAccountId } : {}),
        ...(methods.size === 1 ? { paymentMethod: payable[0]!.method } : {}),
        idempotencyKey: key,
      });
      installments = view.installments;
      if (methods.size > 1) {
        for (const [index, row] of installments.entries()) {
          await this.deps.ledger.updateInstallment(tx, scope, row.id, { paymentMethod: payable[index]!.method, updatedBy: actorId });
        }
      }
    }
    const sorted = [...installments].sort((a, b) => a.number - b.number);
    const links = payable.map((installment, index) => ({ installment: installment.number, finInstallmentId: sorted[index]!.id }));
    await store.insertLinks(tx, scope, { saleId: sale.id, effectKey, actorId, links });
    return { receivableIds: links.map((link) => link.finInstallmentId) };
  }

  /**
   * R27 (PEND-146): cobra a diferença entre a nota e a venda já confirmada, num título à parte, fora da receita. A venda e o título dela não
   * mudam. Uma vez por venda (repetir devolve o mesmo).
   */
  async createTaxSupplement(tx: Tx, input: { sale: SalesDocument; amountCents: number; dueDate: string; actorId: string }): Promise<{ documentId: string }> {
    const { sale, actorId } = input;
    if (sale.kind !== 'venda' || sale.status !== 'confirmada') throw new LedgerReceivablesError('RECEIVABLES_SALE_NOT_CONFIRMED');
    const { store, setup } = this.deps;
    const scope = await store.scopeOf(tx);
    await store.lockSale(tx, scope, sale.id);
    const category = await setup.ensureSystemCategory(tx, scope, SALE_TAX_CATEGORIES.otherCollected.key);
    await setup.ensureSystemCategory(tx, scope, SALE_TAX_CATEGORIES.otherPaid.key);
    const { bankAccountId, allocations } = await this.saleRefs(tx, scope, sale);
    const costCenterId = allocations[0]?.costCenterId;
    const method = [...sale.installments].sort((a, b) => a.number - b.number).at(-1)?.method;
    const view = await this.deps.service.createDocument(tx, { actorId, access: await this.deps.actorAccess(tx, scope, actorId), via: 'venda' }, scope, {
      direction: 'receber', partyId: sale.partyId, description: `IPI e ICMS-ST da venda nº ${sale.number}`, documentNumber: String(sale.number), competenceDate: sale.issueDate,
      origin: 'manual', ownerId: sale.ownerId, allocations: [{ categoryId: category.id, ...(costCenterId ? { costCenterId } : {}), amountCents: input.amountCents }],
      installments: [{ dueDate: input.dueDate, amountCents: input.amountCents }], ...(bankAccountId ? { expectedBankAccountId: bankAccountId } : {}),
      ...(method ? { paymentMethod: method } : {}), idempotencyKey: saleTaxesKey(sale.id),
    });
    return { documentId: view.document.id };
  }

  /** O título da diferença de imposto da venda; `null` = não foi cobrada à parte. */
  async taxSupplementOf(tx: Tx, input: { saleId: string }): Promise<SaleTaxSupplement | null> {
    const scope = await this.deps.store.scopeOf(tx);
    const id = await this.deps.ledger.findByIdempotencyKey(tx, scope, 'document', saleTaxesKey(input.saleId));
    if (!id) return null;
    const { document, installments: [row] } = await this.loadDocument(tx, scope, id);
    return { documentId: document.id, installmentId: row!.id, amountCents: row!.amountCents, dueDate: row!.dueDate, method: row!.paymentMethod, status: row!.status };
  }

  async cancelForSale(tx: Tx, input: { saleId: string; reason: string; actorId?: string }): Promise<{ cancelled: number; paid: number }> {
    if (!isLedgerUuid(input.saleId)) return { cancelled: 0, paid: 0 };
    const { store } = this.deps;
    const scope = await store.scopeOf(tx);
    await store.lockSale(tx, scope, input.saleId);
    const ids = (await store.links(tx, scope, input.saleId)).map(linkTarget);
    if (ids.length === 0) return { cancelled: 0, paid: 0 };
    const taxes = await this.taxSupplementOf(tx, input);
    if (taxes) ids.push(taxes.installmentId);
    const actorId = input.actorId ?? await store.saleActor(tx, scope, input.saleId) ?? SYSTEM_ACTOR;
    const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim() : 'sem motivo informado';
    const rows = await this.deps.ledger.lockInstallments(tx, scope, ids);
    let paid = 0;
    const targets = new Map<string, string[]>();
    for (const row of rows) {
      if (row.status === 'cancelada') continue;
      if (row.status === 'paga' || row.status === 'renegociada' || row.paidCents > 0) {
        paid += 1;
        continue;
      }
      targets.set(row.documentId, [...(targets.get(row.documentId) ?? []), row.id]);
    }
    let cancelled = 0;
    for (const [documentId, installmentIds] of targets) {
      const via = viaOf((await this.loadDocument(tx, scope, documentId)).document.origin);
      const result = await this.deps.service.cancelInstallments(tx, { actorId, access: 'system', via }, scope, {
        installmentIds, reason: `Venda cancelada: ${reason}`.slice(0, 500),
      });
      cancelled += result.cancelled;
    }
    return { cancelled, paid };
  }

  async statusForSale(scope: SalesScope, saleId: string, tx?: Tx): Promise<SaleReceivableStatus[]> {
    if (!isLedgerUuid(saleId)) return [];
    return this.read(scope, tx, async (work) => {
      const links = await this.deps.store.links(work, scope, saleId);
      return links.length === 0 ? [] : (await this.statusesOf(work, scope, new Map([[saleId, links]]))).get(saleId)!;
    });
  }

  async statusForSales(scope: SalesScope, saleIds: readonly string[], tx?: Tx): Promise<Map<string, SaleReceivableStatus[]>> {
    return this.read(scope, tx, async (work) => {
      const bySale = new Map(saleIds.map((saleId): [string, SaleReceivableStatus[]] => [saleId, []]));
      const links = await this.deps.store.linksOfSales(work, scope, saleIds.filter(isLedgerUuid));
      for (const [saleId, statuses] of await this.statusesOf(work, scope, links)) bySale.set(saleId, statuses);
      return bySale;
    });
  }

  /** As parcelas vinculadas a cada venda, lidas juntas: o número de consultas não depende de quantas vendas são. */
  private async statusesOf(work: Tx, scope: SalesScope, linksOf: ReadonlyMap<string, readonly LedgerSaleLink[]>): Promise<Map<string, SaleReceivableStatus[]>> {
    if (linksOf.size === 0) return new Map();
    const today = businessToday(this.now(), await businessTimeZoneOf(this.deps.setup, work, scope));
    const rows = await this.installmentRows(work, scope, [...linksOf.values()].flat().map(linkTarget));
    // FIX-O21A (T-O20-01): a parcela renegociada segue a cadeia (título novo renegociado de novo) até as folhas.
    const renegotiated = await resolveRenegotiationChains([...rows.values()].filter((row) => row.status === 'renegociada').map((row) => row.id),
      this.chainReads(work, scope), today);
    const statusOf = (link: LedgerSaleLink): SaleReceivableStatus => {
      const id = linkTarget(link);
      const row = rows.get(id.toLowerCase());
      if (!row) return { installment: link.installment, receivableId: id, status: 'cancelada' as const, amountCents: 0, paidCents: 0, dueDate: '' };
      if (row.status === 'renegociada') {
        // FIX-O21A (T-O20-06 / D-O20-01): pago = o pago antes da renegociação + a parte do principal pago nos títulos novos
        // (rateada por open_cents e limitada ao aberto antigo): com desconto, a comissão libera só o que entrou.
        // FIX-O22A (T-O21-04): a mesma função do embrulho do PDV (`renegotiatedPaidCents`), seja qual for o status.
        const chain = renegotiated.get(row.id);
        return {
          installment: link.installment, receivableId: id, status: chain?.status ?? 'aberta', amountCents: row.amountCents,
          paidCents: renegotiatedPaidCents({ amountCents: row.amountCents, paidBeforeCents: row.paidCents, receivedCents: chain?.receivedCents ?? 0 }),
          dueDate: row.dueDate,
        };
      }
      const status = installmentStatus(row, today);
      return {
        installment: link.installment,
        receivableId: id,
        status,
        amountCents: row.amountCents,
        paidCents: status === 'paga' ? Math.max(row.paidCents, row.amountCents) : row.paidCents,
        dueDate: row.dueDate,
      };
    };
    return new Map([...linksOf].map(([saleId, links]) => [saleId, links.map(statusOf)]));
  }

  async openAmountForParty(scope: SalesScope, partyId: string, tx?: Tx): Promise<number> {
    return (await this.receivableTotalsForParty(scope, partyId, tx)).openCents;
  }

  /**
   * FIX-O22A (T-O21-03, decisão do coordenador; substitui o `overdueAmountForParty` da FIX-O21A): "Em aberto" e "Vencido" da pessoa
   * no razão (todas as origens a receber) numa leitura só — os dois somatórios da MESMA `listTitles`, na mesma transação e com o
   * mesmo corte de dia útil no fuso da empresa: o vencido nunca passa do aberto. Com `tx`, trava a pessoa (limite de crédito).
   */
  async receivableTotalsForParty(scope: SalesScope, partyId: string, tx?: Tx): Promise<{ openCents: number; overdueCents: number }> {
    if (!isLedgerUuid(partyId)) return { openCents: 0, overdueCents: 0 };
    if (tx) await this.deps.store.lockParty(tx, scope, partyId);
    return this.read(scope, tx, async (work) => {
      const today = businessToday(this.now(), await businessTimeZoneOf(this.deps.setup, work, scope));
      const { sums } = await this.deps.ledger.listTitles(work, scope, { direction: 'receber', partyId, pageSize: 1, today }, ALL_VISIBLE);
      return { openCents: sums.openCents, overdueCents: Math.min(sums.overdueCents, sums.openCents) };
    });
  }

  async transferOwner(tx: Tx, input: { saleId: string; ownerId: string; actorId?: string }): Promise<{ moved: number }> {
    const ownerId = typeof input.ownerId === 'string' ? input.ownerId.trim() : '';
    if (!isLedgerUuid(input.saleId) || !ownerId) return { moved: 0 };
    const { store } = this.deps;
    const scope = await store.scopeOf(tx);
    await store.lockSale(tx, scope, input.saleId);
    const ids = (await store.links(tx, scope, input.saleId)).map(linkTarget);
    const documentIds = new Set<string>();
    for (const documentId of (await store.installmentDocuments(tx, scope, ids)).values()) documentIds.add(documentId);
    for (const documentId of (await store.renegotiatedInto(tx, scope, ids)).values()) documentIds.add(documentId);
    for (const documentId of await store.pdvDocumentIds(tx, scope, input.saleId)) documentIds.add(documentId.toLowerCase());
    if (documentIds.size === 0) return { moved: 0 };
    const actorId = input.actorId ?? await store.saleActor(tx, scope, input.saleId) ?? SYSTEM_ACTOR;
    let moved = 0;
    for (const documentId of [...documentIds].sort()) {
      const aggregate = await this.loadDocument(tx, scope, documentId);
      const open = aggregate.installments.filter((row) => (row.status === 'aberta' || row.status === 'parcial') && row.ownerId !== ownerId);
      if (aggregate.document.ownerId === ownerId && open.length === 0) continue;
      if (aggregate.document.status !== 'ativo' && open.length === 0) continue;
      await this.deps.service.transferOwner(tx, { actorId, access: 'system', via: viaOf(aggregate.document.origin) }, scope, { documentIds: [documentId], ownerId });
      moved += open.length;
    }
    return { moved };
  }

  /**
   * Pendência da B3: renegociar recebível de venda PELA VENDA (pela API do Financeiro o título é travado).
   * Sem `installmentIds`, todas as parcelas da venda em aberto. A chave vira `vr:<venda>:<chave>`
   * (repetir devolve a mesma renegociação). O título novo (origem `renegociacao`) herda rateio e dono.
   */
  async renegotiateForSale(tx: Tx, input: {
    saleId: string; installmentIds?: string[]; adjustmentCents: number; reason: string; installments: InstallmentPlan; idempotencyKey: string;
    actorId?: string; access?: EffectiveAccess | 'system';
  }): Promise<DocumentView> {
    const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
    if (key.length < EFFECT_KEY_MIN || key.length > RENEGOTIATION_KEY_MAX) {
      throw new LedgerReceivablesError('RECEIVABLES_EFFECT_KEY_INVALID', `Chave da renegociação inválida (de ${EFFECT_KEY_MIN} a ${RENEGOTIATION_KEY_MAX} caracteres).`);
    }
    if (!isLedgerUuid(input.saleId)) throw new LedgerReceivablesError('RECEIVABLES_SALE_HAS_NO_RECEIVABLES');
    const { store } = this.deps;
    const scope = await store.scopeOf(tx);
    await store.lockSale(tx, scope, input.saleId);
    const ids = (await store.links(tx, scope, input.saleId)).map((link) => linkTarget(link).toLowerCase());
    if (ids.length === 0) throw new LedgerReceivablesError('RECEIVABLES_SALE_HAS_NO_RECEIVABLES');
    const rows = await this.installmentRows(tx, scope, ids);
    const requested = input.installmentIds === undefined
      ? ids.filter((id) => ['aberta', 'parcial'].includes(rows.get(id)?.status ?? ''))
      : input.installmentIds.map((id) => (typeof id === 'string' ? id.toLowerCase() : ''));
    if (requested.length === 0 || requested.some((id) => !ids.includes(id))) throw new LedgerReceivablesError('RECEIVABLES_INSTALLMENT_NOT_IN_SALE');
    const first = rows.get(requested[0]!);
    if (!first) throw new LedgerReceivablesError('RECEIVABLES_INSTALLMENT_NOT_IN_SALE');
    const via = viaOf((await this.loadDocument(tx, scope, first.documentId)).document.origin);
    const actorId = input.actorId ?? await store.saleActor(tx, scope, input.saleId) ?? SYSTEM_ACTOR;
    const view = await this.deps.service.renegotiate(tx, { actorId, access: input.access ?? 'system', via }, scope, {
      installmentIds: requested, adjustmentCents: input.adjustmentCents, reason: input.reason, installments: input.installments,
      idempotencyKey: `vr:${input.saleId.toLowerCase()}:${key}`,
    });
    await store.noteRenegotiation(tx, scope, requested, view.document.id);
    return view;
  }

  /** F2-FIX7: parcelas a receber da pessoa no razão (todas as origens), para a ficha do cliente. */
  async listForParty(scope: SalesScope, partyId: string, query: LedgerPartyReceivablesQuery): Promise<LedgerPartyReceivablesPage> {
    if (!isLedgerUuid(partyId)) return { items: [], total: 0 };
    const rows = await this.deps.transaction(scope, async (tx) => {
      const today = businessToday(this.now(), await businessTimeZoneOf(this.deps.setup, tx, scope));
      const all: TitleRow[] = [];
      for (let page = 1; ; page += 1) {
        const list = await this.deps.ledger.listTitles(tx, scope, { direction: 'receber', partyId, page, pageSize: TITLES_PAGE, today }, ALL_VISIBLE);
        all.push(...list.items);
        if (list.items.length < TITLES_PAGE || all.length >= list.total) break;
      }
      return all;
    });
    const items = rows.filter((row) => row.status !== 'renegociada').map((row): LedgerPartyReceivable => {
      const status: ReceivableStatus = row.status === 'paga' || row.status === 'cancelada' ? row.status : row.overdue ? 'vencida' : 'aberta';
      const fromSale = (row.origin === 'venda' || row.origin === 'contrato') && isLedgerUuid(row.originRef);
      const saleNumber = row.origin === 'venda' && row.documentNumber && /^\d{1,15}$/u.test(row.documentNumber) ? Number(row.documentNumber) : null;
      return {
        id: row.installmentId,
        description: (row.installmentsCount > 1 ? `${row.description} · parcela ${row.number}/${row.installmentsCount}` : row.description).slice(0, 200),
        amountCents: row.amountCents,
        paidCents: status === 'paga' ? Math.max(row.paidCents, row.amountCents) : row.paidCents,
        openCents: status === 'aberta' || status === 'vencida' ? row.openCents : 0,
        dueDate: row.dueDate,
        status,
        origin: row.origin,
        saleId: fromSale ? row.originRef : null,
        saleNumber,
        installment: row.number,
        installments: row.installmentsCount,
      };
    });
    return pageLedgerPartyReceivables(items, query);
  }

  /* ------------------------------------------- apoio ------------------------------------------ */

  private async read<T>(scope: SalesScope, tx: Tx | undefined, work: (tx: Tx) => Promise<T>): Promise<T> {
    return tx ? work(tx) : this.deps.transaction(scope, work);
  }

  private async loadDocument(tx: Tx, scope: SalesScope, id: string): Promise<DocumentAggregate> {
    const aggregate = await this.deps.ledger.findDocument(tx, scope, id);
    if (!aggregate) throw new LedgerReceivablesError('RECEIVABLES_SALE_HAS_NO_RECEIVABLES');
    return aggregate;
  }

  /** Parcelas do razão pelo id, sem travar. */
  private async installmentRows(tx: Tx, scope: SalesScope, ids: readonly string[]): Promise<Map<string, InstallmentRow>> {
    return new Map((await this.deps.ledger.readInstallments(tx, scope, [...ids])).map((row) => [row.id, row]));
  }

  /**
   * FIX-O21A (T-O20-01): leituras da cadeia de renegociação, na transação de quem chama, todas pelo armazenamento (Postgres, com
   * tenant_id/company_id): ligação parcela → título novo e itens da renegociação (`fin_renegotiation_items` + `fin_documents`).
   * FIX-O22A (T-O21-02): as parcelas dos títulos também, em lote (`renegotiationInstallments`, uma consulta por nível no Postgres,
   * a mesma do embrulho do PDV), e não mais `findDocument` título por título (5 consultas cada).
   */
  private chainReads(tx: Tx, scope: SalesScope): RenegotiationChainReads {
    return {
      into: (ids) => this.deps.store.renegotiatedInto(tx, scope, ids),
      itemsOf: (documentIds) => this.deps.store.renegotiationItems(tx, scope, documentIds),
      installmentsOf: (documentIds) => this.deps.store.renegotiationInstallments(tx, scope, documentIds),
    };
  }

  /** Rateio e conta esperada da venda, só com o que é do razão desta empresa. */
  private async saleRefs(tx: Tx, scope: SalesScope, sale: SalesDocument): Promise<{
    allocations: Array<{ categoryId: string; costCenterId?: string; amountCents: number }>; bankAccountId: string | null;
  }> {
    const { setup, store } = this.deps;
    const total = sale.totals.totalCents;
    const split = await store.priceSplit(tx, scope, sale.id);
    if (split ? split.payableCents !== total : (sale.totals.taxesOnTopCents ?? 0) !== 0) throw new LedgerReceivablesError('RECEIVABLES_PRICE_MISMATCH');
    const revenue = split ? split.netCents : total;
    const centers = new Set((await setup.listCostCenters(tx, scope, { active: true })).map((center) => center.id));
    const center = sale.costCenterId && centers.has(sale.costCenterId.toLowerCase()) ? sale.costCenterId.toLowerCase() : undefined;
    const withCenter = (categoryId: string, amountCents: number) => ({ categoryId, ...(center ? { costCenterId: center } : {}), amountCents });

    const income = new Set((await setup.listCategories(tx, scope, { kind: 'receita', active: true })).map((category) => category.id));
    let allocations: Array<{ categoryId: string; costCenterId?: string; amountCents: number }>;
    if (sale.financeCategoryId && income.has(sale.financeCategoryId.toLowerCase())) {
      allocations = [withCenter(sale.financeCategoryId.toLowerCase(), revenue)];
    } else {
      const kinds = await store.itemKinds(tx, scope, [...new Set(sale.items.map((item) => item.itemId))]);
      let productWeight = 0;
      let serviceWeight = 0;
      const netOf = new Map(split?.lines.map((line) => [line.itemId.toLowerCase(), line.netCents]));
      for (const item of sale.items) {
        const net = split ? netOf.get(item.id.toLowerCase()) ?? 0 : Math.max(0, (item.lineTotalCents ?? 0) - (item.allocatedDiscountCents ?? 0));
        if (kinds.get(item.itemId.toLowerCase()) === 'servico') serviceWeight += net;
        else productWeight += net;
      }
      if (productWeight + serviceWeight === 0) productWeight = 1;
      const [products, services] = allocateProportionally(revenue, [productWeight, serviceWeight]) as [number, number];
      allocations = [];
      if (products > 0) allocations.push(withCenter((await setup.categoryBySystemKey(tx, scope, 'vendas_produtos')).id, products));
      if (services > 0) allocations.push(withCenter((await setup.categoryBySystemKey(tx, scope, 'servicos')).id, services));
    }
    if (split) {
      const { collected, paid, otherCollected, otherPaid } = SALE_TAX_CATEGORIES;
      for (const [key, paidKey, amountCents] of [[collected.key, paid.key, split.cbsCents + split.ibsCents], [otherCollected.key, otherPaid.key, split.otherOnTopCents ?? 0]] as const) {
        if (amountCents === 0) continue;
        allocations.push(withCenter((await setup.ensureSystemCategory(tx, scope, key)).id, amountCents));
        // A categoria da guia nasce junto: quem cobrou vai recolher, e sem ela o recolhimento cairia numa despesa.
        await setup.ensureSystemCategory(tx, scope, paidKey);
      }
      allocations = allocations.filter((allocation) => allocation.amountCents > 0);
    }

    const accounts = (await setup.listBankAccounts(tx, scope, { active: true })).filter((account) => account.active);
    const active = new Set(accounts.map((account) => account.id));
    const pick = (id: string | null | undefined) => (id && active.has(id.toLowerCase()) ? id.toLowerCase() : null);
    const contractAccount = sale.contractId && isLedgerUuid(sale.contractId) ? await store.contractBankAccountId(tx, scope, sale.contractId) : null;
    const bankAccountId = pick(sale.bankAccountId) ?? pick(contractAccount) ?? accounts.find((account) => account.isDefault)?.id ?? null;
    return { allocations, bankAccountId };
  }
}

/** Origem do documento → `via` do serviço (a própria origem destrava as mudanças dela). */
function viaOf(origin: string): FinanceVia {
  return origin === 'contrato' || origin === 'pdv' || origin === 'comissao' || origin === 'migracao' ? origin : 'venda';
}

function linkTarget(link: LedgerSaleLink): string {
  return (link.finInstallmentId ?? link.workspaceRecordId)!;
}

/**
 * Situação da parcela para a venda: vencida = aberta/parcial depois do próximo dia útil do vencimento (A2). `today` é o dia da
 * empresa (`businessToday` no fuso dela). FIX-O19B (T-O18-02): exportada para o embrulho da venda do PDV
 * (`pos/pos-ledger-receivables.ts`) usar a mesma regra, em vez de uma cópia.
 */
export function installmentStatus(row: Pick<InstallmentRow, 'status' | 'dueDate'>, today: string): ReceivableStatus {
  if (row.status === 'paga') return 'paga';
  if (row.status === 'cancelada') return 'cancelada';
  return row.dueDate <= overdueCutoff(today) ? 'vencida' : 'aberta';
}

/**
 * Situação, para a venda, da parcela renegociada, a partir das parcelas do título novo: paga se todas foram pagas, cancelada se
 * todas foram canceladas, senão vencida (alguma passou do corte de dia útil, `installmentStatus`) ou aberta. `today` é o dia da
 * empresa. FIX-O20A (T-O19-01): extraída de `renegotiationOutcomes` (mesmo comportamento) e exportada para o embrulho da venda do
 * PDV (`pos/pos-ledger-receivables.ts`) usar a mesma regra, em vez de uma cópia.
 *
 * FIX-O21A (O-03, decisão D-O20-01): parcelas canceladas são descartadas ao decidir `paga` (alguma paga e o resto cancelado → paga;
 * antes ficava `aberta` para sempre). O pago real, em centavos, vem de `resolveRenegotiationChains` (`receivedCents`): a comissão
 * por recebimento libera só a parte que entrou. Desde a FIX-O21A as linhas são as FOLHAS da cadeia de renegociação.
 */
export function renegotiationOutcome(rows: readonly Pick<InstallmentRow, 'status' | 'dueDate'>[], today: string): ReceivableStatus {
  if (rows.length > 0 && rows.every((row) => row.status === 'cancelada')) return 'cancelada';
  if (rows.some((row) => row.status === 'paga') && rows.every((row) => row.status === 'paga' || row.status === 'cancelada')) return 'paga';
  return rows.some((row) => installmentStatus(row, today) === 'vencida') ? 'vencida' : 'aberta';
}

/**
 * FIX-O22A (T-O21-04 / R11-O-02, decisão do coordenador): pago, para a venda, da parcela renegociada = o dinheiro que realmente
 * entrou: o pago dela antes da renegociação + o principal recebido nos títulos novos (`resolveRenegotiationChains`), nunca acima do
 * valor da parcela e nunca negativo. A MESMA conta no adaptador do razão e no embrulho da venda do PDV, seja qual for o status
 * (título novo cancelado ou não achado: conta o pago antes, que entrou e não foi estornado). Centavos inteiros.
 */
export function renegotiatedPaidCents(input: { amountCents: number; paidBeforeCents: number; receivedCents: number }): number {
  return Math.max(0, Math.min(input.amountCents, Math.max(0, input.paidBeforeCents) + Math.max(0, input.receivedCents)));
}

/* ------------------------------------------------------------------------------------------------
 * FIX-O21A (T-O20-01 / R10-M-01): renegociação em cadeia
 * ---------------------------------------------------------------------------------------------- */

/** Quantos títulos de renegociação, um depois do outro, a leitura segue a partir da parcela da venda. */
export const RENEGOTIATION_CHAIN_MAX_DEPTH = 8;

/**
 * Folha posta no lugar do que não se resolve (passou do limite, ciclo, parcela renegociada sem título novo achado): aberta e sem
 * vencimento real. Falha fechada: nunca vira `paga` (não libera comissão), `cancelada` nem `vencida` por palpite.
 */
const UNRESOLVED_LEAF: Pick<InstallmentRow, 'status' | 'dueDate'> = { status: 'aberta', dueDate: '9999-12-31' };

/** Parcela de um título da cadeia (centavos inteiros). */
export interface RenegotiationChainInstallment {
  id: string;
  status: InstallmentStatus;
  dueDate: string;
  amountCents: number;
  paidCents: number;
}

/** Item da renegociação: parcela antiga que virou o título novo e o aberto dela na hora (`fin_renegotiation_items.open_cents`). */
export interface RenegotiationChainItem {
  installmentId: string;
  openCents: number;
}

/**
 * Leituras injetadas, em lote por nível (sem N+1 por parcela), na transação de quem chama: `into` (parcela → título novo),
 * `itemsOf` (título novo → todas as parcelas antigas dele, com o aberto) e `installmentsOf` (título → parcelas).
 */
export interface RenegotiationChainReads {
  into(installmentIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
  itemsOf(documentIds: readonly string[]): Promise<ReadonlyMap<string, readonly RenegotiationChainItem[]>>;
  installmentsOf(documentIds: readonly string[]): Promise<ReadonlyMap<string, readonly RenegotiationChainInstallment[]>>;
}

/**
 * Resultado da parcela renegociada: a situação (regra `renegotiationOutcome` sobre as folhas da cadeia) e o principal recebido nos
 * títulos novos atribuído a ela (T-O20-06): rateio, pelo aberto de cada parcela antiga (`open_cents`, maior resto), do principal
 * pago no título novo — que, para uma parcela dele também renegociada, é o pago dela antes + a parte dela no título seguinte —,
 * limitado ao aberto da parcela antiga (juros e multa da renegociação não aumentam a comissão; desconto diminui). O pago da
 * parcela para a venda é o pago dela antes da renegociação + `receivedCents` (`renegotiatedPaidCents`). FIX-O22A (T-O21-01): o
 * juro/multa sai também em pagamento parcial (só a parte do principal de cada pagamento entra no rateio).
 */
export interface RenegotiationChainOutcome {
  status: ReceivableStatus;
  receivedCents: number;
}

interface ChainEvaluation {
  leaves: Array<Pick<InstallmentRow, 'status' | 'dueDate'>>;
  receivedCents: number;
}

const UNRESOLVED: ChainEvaluation = { leaves: [UNRESOLVED_LEAF], receivedCents: 0 };

/**
 * Segue, para cada parcela renegociada (`installmentIds`), a cadeia de títulos novos até as parcelas "folha" (as que não foram
 * renegociadas). Em largura, nível a nível (três leituras por nível, em lote), até `RENEGOTIATION_CHAIN_MAX_DEPTH` títulos; o
 * conjunto de títulos já visitados no caminho corta ciclo. Parcela sem título novo achado na raiz fica FORA do resultado (o
 * chamador decide: `aberta` no adaptador, `cancelada` no embrulho do PDV); no meio da cadeia, vira a folha aberta sem vencimento.
 */
export async function resolveRenegotiationChains(
  installmentIds: readonly string[], reads: RenegotiationChainReads, today: string,
): Promise<Map<string, RenegotiationChainOutcome>> {
  const roots = [...new Set(installmentIds.map((id) => id.toLowerCase()))].sort();
  const result = new Map<string, RenegotiationChainOutcome>();
  if (roots.length === 0) return result;

  const next = new Map<string, string>();
  const items = new Map<string, RenegotiationChainItem[]>();
  const titles = new Map<string, RenegotiationChainInstallment[]>();
  let frontier = roots;
  for (let depth = 1; depth <= RENEGOTIATION_CHAIN_MAX_DEPTH && frontier.length > 0; depth += 1) {
    const found = await reads.into(frontier);
    const wanted = new Set(frontier);
    for (const [from, documentId] of found) if (wanted.has(from.toLowerCase())) next.set(from.toLowerCase(), documentId.toLowerCase());
    const documents = [...new Set(frontier.flatMap((id) => (next.has(id) ? [next.get(id)!] : [])))].filter((id) => !titles.has(id)).sort();
    if (documents.length === 0) break;
    const itemRows = await reads.itemsOf(documents);
    const installmentRows = await reads.installmentsOf(documents);
    const byDocument = <T>(rows: ReadonlyMap<string, readonly T[]>) => new Map([...rows].map(([id, list]) => [id.toLowerCase(), list] as const));
    const itemsByDocument = byDocument(itemRows);
    const installmentsByDocument = byDocument(installmentRows);
    for (const documentId of documents) {
      items.set(documentId, (itemsByDocument.get(documentId) ?? []).map((item) => ({ installmentId: item.installmentId.toLowerCase(), openCents: item.openCents }))
        .sort((left, right) => (left.installmentId < right.installmentId ? -1 : left.installmentId > right.installmentId ? 1 : 0)));
      titles.set(documentId, (installmentsByDocument.get(documentId) ?? []).map((row) => ({ ...row, id: row.id.toLowerCase() })));
    }
    frontier = [...new Set(documents.flatMap((documentId) => titles.get(documentId)!
      .filter((row) => row.status === 'renegociada' && !next.has(row.id)).map((row) => row.id)))].sort();
  }

  /**
   * Parte do recebido do título `documentId` que cabe à parcela antiga `installmentId`, limitada ao aberto dela.
   *
   * FIX-O22A (T-O21-01, D-O20-01 estendida ao pagamento parcial): só o PRINCIPAL conta. Quando o título novo vale mais que a soma
   * dos abertos das parcelas antigas (juros/multa da renegociação), o recebido é primeiro dividido, pelo maior resto, entre
   * principal (a soma dos abertos) e acréscimo (o resto do valor do título, contando TODAS as parcelas dele, também canceladas e
   * renegociadas); só a parte do principal segue para o rateio por `open_cents`. Desconto ou valor igual: o recebido inteiro, como
   * antes. Exemplo: aberto 4000, título de 4400 em 2 de 2200, uma paga → 2200 × 4000/4400 = 2000 (antes 2200).
   */
  const shareOf = (installmentId: string, documentId: string, receivedCents: number): number => {
    const list = items.get(documentId) ?? [];
    const index = list.findIndex((item) => item.installmentId === installmentId);
    if (index < 0 || receivedCents <= 0 || list.every((item) => item.openCents <= 0)) return 0;
    const openTotal = list.reduce((sum, item) => sum + Math.max(0, item.openCents), 0);
    const titleTotal = (titles.get(documentId) ?? []).reduce((sum, row) => sum + Math.max(0, row.amountCents), 0);
    const principalCents = titleTotal > openTotal ? allocateProportionally(receivedCents, [openTotal, titleTotal - openTotal])[0]! : receivedCents;
    if (principalCents <= 0) return 0;
    const shares = allocateProportionally(principalCents, list.map((item) => Math.max(0, item.openCents)));
    return Math.min(Math.max(0, list[index]!.openCents), shares[index]!);
  };

  const memo = new Map<string, ChainEvaluation>();
  const evaluate = (documentId: string, depth: number, path: ReadonlySet<string>): ChainEvaluation => {
    if (depth > RENEGOTIATION_CHAIN_MAX_DEPTH || path.has(documentId) || !titles.has(documentId)) return UNRESOLVED;
    const key = `${documentId}@${depth}`;
    const cached = memo.get(key);
    if (cached) return cached;
    const inner = new Set(path).add(documentId);
    const leaves: ChainEvaluation['leaves'] = [];
    let receivedCents = 0;
    for (const row of titles.get(documentId)!) {
      if (row.status === 'renegociada') {
        const target = next.get(row.id);
        const sub = target === undefined ? UNRESOLVED : evaluate(target, depth + 1, inner);
        leaves.push(...sub.leaves);
        receivedCents += Math.max(0, row.paidCents) + (target === undefined ? 0 : shareOf(row.id, target, sub.receivedCents));
      } else {
        leaves.push(row);
        // Principal abatido: a parcela paga conta o valor dela (como no resto da venda); cancelada não conta (não libera).
        receivedCents += row.status === 'cancelada' ? 0 : row.status === 'paga' ? Math.max(row.paidCents, row.amountCents) : Math.max(0, row.paidCents);
      }
    }
    const evaluation = { leaves: leaves.length > 0 ? leaves : [UNRESOLVED_LEAF], receivedCents };
    memo.set(key, evaluation);
    return evaluation;
  };

  for (const root of roots) {
    const documentId = next.get(root);
    if (documentId === undefined) continue;
    const evaluation = evaluate(documentId, 1, new Set());
    result.set(root, { status: renegotiationOutcome(evaluation.leaves, today), receivedCents: shareOf(root, documentId, evaluation.receivedCents) });
  }
  return result;
}

/** Ordem da ficha: vencimento, nº da venda, parcela e id; filtra e pagina. */
export function pageLedgerPartyReceivables(items: readonly LedgerPartyReceivable[], query: LedgerPartyReceivablesQuery): LedgerPartyReceivablesPage {
  const wanted = query.status === undefined ? null
    : query.status === 'em_aberto' ? new Set<ReceivableStatus>(['aberta', 'vencida']) : new Set<ReceivableStatus>([query.status]);
  const filtered = items.filter((item) => wanted === null || wanted.has(item.status)).sort((a, b) => {
    if (a.dueDate !== b.dueDate) {
      if (a.dueDate === null) return 1;
      if (b.dueDate === null) return -1;
      return a.dueDate < b.dueDate ? -1 : 1;
    }
    const bySale = (a.saleNumber ?? Number.MAX_SAFE_INTEGER) - (b.saleNumber ?? Number.MAX_SAFE_INTEGER);
    if (bySale !== 0) return bySale;
    const byInstallment = (a.installment ?? 0) - (b.installment ?? 0);
    if (byInstallment !== 0) return byInstallment;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const start = (query.page - 1) * query.pageSize;
  return { items: filtered.slice(start, start + query.pageSize), total: filtered.length };
}

/**
 * F2-FIX6 (item 6): confere as parcelas ANTES de gravar: quantidade até o limite, números de 1 a N sem
 * repetir nem pular, data AAAA-MM-DD que existe, valor inteiro não negativo e soma igual ao total.
 */
function assertInstallmentsMatch(sale: SalesDocument): void {
  const installments: SalesInstallment[] = Array.isArray(sale.installments) ? sale.installments : [];
  if (installments.length > SALES_LIMITS.maxInstallments) throw new SalesError('SALES_INSTALLMENTS_INVALID');
  const numbers = new Set<number>();
  let sum = 0;
  for (const installment of installments) {
    if (!installment || typeof installment !== 'object'
      || !Number.isSafeInteger(installment.amountCents) || installment.amountCents < 0
      || !Number.isInteger(installment.number) || installment.number < 1 || installment.number > installments.length
      || numbers.has(installment.number) || !isRealDate(installment.dueDate)) {
      throw new SalesError('SALES_INSTALLMENTS_INVALID');
    }
    numbers.add(installment.number);
    sum += installment.amountCents;
  }
  if (sum !== sale.totals.totalCents) throw new SalesError('SALES_INSTALLMENTS_MISMATCH');
}

function isRealDate(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

const uuidArray = (ids: readonly string[]) => sql`pg_catalog.string_to_array(${ids.filter(isLedgerUuid).map((id) => id.toLowerCase()).join(',')}, ',')::uuid[]`;

/** `bigint` de centavos lido como texto → inteiro seguro; outra coisa é dado corrompido: falha fechada (nunca `Number` de `numeric`). */
function centsFromDatabase(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d{1,16}$/u.test(value)) {
    const big = BigInt(value);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(big);
  }
  throw new Error(`RECEIVABLES_CENTS_OUT_OF_RANGE:${String(value)}`);
}

/** Situação da parcela como o razão grava (`CHECK` da tabela); outra coisa é dado corrompido: falha fechada. */
function knownInstallmentStatus(value: unknown): InstallmentStatus {
  const known = INSTALLMENT_STATUSES.find((status) => status === value);
  if (known === undefined) throw new Error(`RECEIVABLES_INSTALLMENT_STATUS_INVALID:${String(value)}`);
  return known;
}

/**
 * FIX-O21A (T-O20-01): leituras da cadeia de renegociação no Postgres, todas na transação recebida (a RLS dela) e com o
 * tenant_id/company_id do `scope` explícitos em cada consulta. O embrulho da venda do PDV usa estas; desde a FIX-O22A (T-O21-02) o
 * adaptador usa as mesmas três do armazenamento (uma consulta por nível cada).
 */
export function postgresRenegotiationChainReads(tx: DatabaseTransaction, scope: SalesScope): RenegotiationChainReads {
  const store = new PostgresLedgerReceivablesStore();
  return {
    into: (ids) => store.renegotiatedInto(tx, scope, ids),
    itemsOf: (documentIds) => store.renegotiationItems(tx, scope, documentIds),
    installmentsOf: (documentIds) => store.renegotiationInstallments(tx, scope, documentIds),
  };
}

/** Vínculos em `sales_receivable_links`, sempre no escopo da empresa (RLS) e com tenant_id/company_id explícitos. */
export class PostgresLedgerReceivablesStore implements LedgerReceivablesStore<DatabaseTransaction> {
  private readonly compositions = new PostgresPriceCompositionRepository();

  async priceSplit(tx: DatabaseTransaction, scope: SalesScope, saleId: string): Promise<SaleTaxSplit | null> {
    return this.compositions.findForSale(tx, scope, saleId);
  }

  async scopeOf(tx: DatabaseTransaction): Promise<SalesScope> {
    const result = await tx.execute(sql`
      SELECT pg_catalog.current_setting('dz23.tenant_id', true) AS tenant_id,
             pg_catalog.current_setting('dz23.company_id', true) AS company_id
    `);
    const row = result.rows[0] as { tenant_id?: unknown; company_id?: unknown } | undefined;
    const tenantId = typeof row?.tenant_id === 'string' ? row.tenant_id.trim() : '';
    const companyId = typeof row?.company_id === 'string' ? row.company_id.trim() : '';
    if (!tenantId || !companyId) throw new LedgerReceivablesError('RECEIVABLES_SCOPE_MISSING');
    return { tenantId, companyId };
  }

  async lockSale(tx: DatabaseTransaction, scope: SalesScope, saleId: string): Promise<void> {
    // A mesma chave do adaptador da F2: os dois adaptadores nunca correm juntos na mesma venda.
    await tx.execute(sql`
      SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`sales-receivables:${scope.tenantId}:${scope.companyId}:${saleId}`}, 0))
    `);
  }

  async saleActor(tx: DatabaseTransaction, scope: SalesScope, saleId: string): Promise<string | undefined> {
    const result = await tx.execute(sql`
      SELECT updated_by FROM public.sales_documents
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${saleId}::uuid
       LIMIT 1
    `);
    const actor = (result.rows[0] as { updated_by?: unknown } | undefined)?.updated_by;
    return typeof actor === 'string' && actor.trim() ? actor.trim() : undefined;
  }

  async links(tx: DatabaseTransaction, scope: SalesScope, saleId: string): Promise<LedgerSaleLink[]> {
    return (await this.linksOfSales(tx, scope, [saleId])).get(saleId.toLowerCase()) ?? [];
  }

  async linksOfSales(tx: DatabaseTransaction, scope: SalesScope, saleIds: readonly string[]): Promise<Map<string, LedgerSaleLink[]>> {
    const found = new Map<string, LedgerSaleLink[]>();
    if (!saleIds.some(isLedgerUuid)) return found;
    const result = await tx.execute(sql`
      SELECT sale_id::text AS sale_id, installment, fin_installment_id::text AS fin_installment_id, workspace_record_id::text AS workspace_record_id, effect_key
        FROM public.sales_receivable_links
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND sale_id = ANY (${uuidArray(saleIds)})
       ORDER BY sale_id, installment
    `);
    for (const raw of result.rows) {
      const row = raw as { sale_id: string; installment: number | string; fin_installment_id: string | null; workspace_record_id: string | null; effect_key: string };
      found.set(row.sale_id, [...(found.get(row.sale_id) ?? []),
        { installment: Number(row.installment), finInstallmentId: row.fin_installment_id, workspaceRecordId: row.workspace_record_id, effectKey: row.effect_key }]);
    }
    return found;
  }

  async insertLinks(tx: DatabaseTransaction, scope: SalesScope, input: {
    saleId: string; effectKey: string; actorId: string; links: Array<{ installment: number; finInstallmentId: string }>;
  }): Promise<void> {
    for (const link of input.links) {
      await tx.execute(sql`
        INSERT INTO public.sales_receivable_links (tenant_id, company_id, sale_id, installment, fin_installment_id, effect_key, created_by, updated_by)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${input.saleId}::uuid, ${link.installment}, ${link.finInstallmentId}::uuid,
                ${input.effectKey}, ${input.actorId}, ${input.actorId})
      `);
    }
  }

  async itemKinds(tx: DatabaseTransaction, scope: SalesScope, itemIds: readonly string[]): Promise<Map<string, CatalogItemKind>> {
    if (!itemIds.some(isLedgerUuid)) return new Map();
    const result = await tx.execute(sql`
      SELECT id::text AS id, type FROM public.catalog_items
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ANY (${uuidArray(itemIds)})
    `);
    return new Map(result.rows.map((raw) => {
      const row = raw as { id: string; type: CatalogItemKind };
      return [row.id.toLowerCase(), row.type];
    }));
  }

  async contractBankAccountId(tx: DatabaseTransaction, scope: SalesScope, contractId: string): Promise<string | null> {
    const result = await tx.execute(sql`
      SELECT bank_account_id FROM public.sales_contracts
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${contractId}::uuid
       LIMIT 1
    `);
    const value = (result.rows[0] as { bank_account_id?: unknown } | undefined)?.bank_account_id;
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  async lockParty(tx: DatabaseTransaction, scope: SalesScope, partyId: string): Promise<void> {
    await tx.execute(sql`
      SELECT 1 FROM public.parties
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${partyId}::uuid
       FOR UPDATE
    `);
  }

  async installmentDocuments(tx: DatabaseTransaction, scope: SalesScope, installmentIds: readonly string[]): Promise<Map<string, string>> {
    if (!installmentIds.some(isLedgerUuid)) return new Map();
    const result = await tx.execute(sql`
      SELECT id::text AS id, document_id::text AS document_id FROM public.fin_installments
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ANY (${uuidArray(installmentIds)})
    `);
    return new Map(result.rows.map((raw) => [(raw as { id: string }).id, (raw as { document_id: string }).document_id]));
  }

  async renegotiatedInto(tx: DatabaseTransaction, scope: SalesScope, installmentIds: readonly string[]): Promise<Map<string, string>> {
    if (!installmentIds.some(isLedgerUuid)) return new Map();
    const result = await tx.execute(sql`
      SELECT item.installment_id::text AS installment_id, doc.id::text AS document_id
        FROM public.fin_renegotiation_items AS item
        JOIN public.fin_documents AS doc
          ON doc.tenant_id = item.tenant_id AND doc.company_id = item.company_id AND doc.renegotiation_id = item.renegotiation_id
       WHERE item.tenant_id = ${scope.tenantId} AND item.company_id = ${scope.companyId} AND item.installment_id = ANY (${uuidArray(installmentIds)})
    `);
    return new Map(result.rows.map((raw) => [(raw as { installment_id: string }).installment_id, (raw as { document_id: string }).document_id]));
  }

  async renegotiationItems(tx: DatabaseTransaction, scope: SalesScope, documentIds: readonly string[]): Promise<Map<string, RenegotiationChainItem[]>> {
    if (!documentIds.some(isLedgerUuid)) return new Map();
    const result = await tx.execute(sql`
      SELECT doc.id::text AS document_id, item.installment_id::text AS installment_id, item.open_cents::text AS open_cents
        FROM public.fin_documents AS doc
        JOIN public.fin_renegotiation_items AS item
          ON item.tenant_id = doc.tenant_id AND item.company_id = doc.company_id AND item.renegotiation_id = doc.renegotiation_id
       WHERE doc.tenant_id = ${scope.tenantId} AND doc.company_id = ${scope.companyId} AND doc.id = ANY (${uuidArray(documentIds)})
       ORDER BY doc.id, item.installment_id
    `);
    const map = new Map<string, RenegotiationChainItem[]>();
    for (const raw of result.rows) {
      const row = raw as { document_id: string; installment_id: string; open_cents: unknown };
      const documentId = row.document_id.toLowerCase();
      map.set(documentId, [...(map.get(documentId) ?? []), { installmentId: row.installment_id.toLowerCase(), openCents: centsFromDatabase(row.open_cents) }]);
    }
    return map;
  }

  /**
   * FIX-O21A (T-O20-01): parcelas dos títulos, em lote (uma consulta), com tenant_id/company_id explícitos: leitura da cadeia do
   * embrulho do PDV (`postgresRenegotiationChainReads`) e, desde a FIX-O22A (T-O21-02), do adaptador. Situação fora do `CHECK` da
   * tabela = dado corrompido: falha fechada.
   */
  async renegotiationInstallments(tx: DatabaseTransaction, scope: SalesScope, documentIds: readonly string[]): Promise<Map<string, RenegotiationChainInstallment[]>> {
    if (!documentIds.some(isLedgerUuid)) return new Map();
    const result = await tx.execute(sql`
      SELECT document_id::text AS document_id, id::text AS id, status, due_date::text AS due_date,
             amount_cents::text AS amount_cents, paid_cents::text AS paid_cents
        FROM public.fin_installments
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND document_id = ANY (${uuidArray(documentIds)})
       ORDER BY document_id, number, id
    `);
    const map = new Map<string, RenegotiationChainInstallment[]>();
    for (const raw of result.rows) {
      const row = raw as { document_id: string; id: string; status: unknown; due_date: unknown; amount_cents: unknown; paid_cents: unknown };
      const documentId = row.document_id.toLowerCase();
      map.set(documentId, [...(map.get(documentId) ?? []), {
        id: row.id.toLowerCase(), status: knownInstallmentStatus(row.status), dueDate: String(row.due_date),
        amountCents: centsFromDatabase(row.amount_cents), paidCents: centsFromDatabase(row.paid_cents),
      }]);
    }
    return map;
  }

  async noteRenegotiation(): Promise<void> {
    // fin_renegotiation_items já liga a parcela antiga ao título novo.
  }

  async pdvDocumentIds(tx: DatabaseTransaction, scope: SalesScope, saleId: string): Promise<string[]> {
    const sales = await tx.execute(sql`
      SELECT internal_notes FROM public.sales_documents
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${saleId}::uuid AND origin = 'pdv' AND kind = 'venda'
       LIMIT 1
    `);
    const posSaleId = readPosMirrorMarker((sales.rows[0] as { internal_notes?: string | null } | undefined)?.internal_notes ?? null);
    if (!posSaleId || !isLedgerUuid(posSaleId)) return [];
    const pos = posSaleId.toLowerCase();
    // Convenção com a C2: o título do PDV tem origin_ref = <venda do PDV> ou <venda do PDV>:<pagamento>.
    const result = await tx.execute(sql`
      SELECT id::text AS id FROM public.fin_documents
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND origin = 'pdv'
         AND (origin_ref = ${pos} OR pg_catalog.starts_with(origin_ref, ${`${pos}:`}))
    `);
    return result.rows.map((raw) => (raw as { id: string }).id);
  }
}

/**
 * Acesso de quem confirma, lido NA transação da venda (sem outra conexão), na ordem do `AccessService`
 * (F1-C3): dono/administrador ativo do inquilino → perfil pronto; senão o perfil gravado no vínculo
 * ativo com a empresa; senão o perfil pronto do papel da empresa (desconhecido → somente leitura). Ator
 * do sistema (`sistema:*`/`system:*`) não tem escopo.
 */
export function postgresSaleActorAccess(): SaleActorAccessResolver<DatabaseTransaction> {
  return async (tx, scope, actorId) => {
    if (/^(sistema|system):/u.test(actorId)) return 'system';
    const roles = await tx.execute(sql`
      SELECT (SELECT tm.role FROM public.tenant_memberships AS tm
               WHERE tm.tenant_id = ${scope.tenantId} AND tm.user_id = ${actorId} AND tm.status = 'active' LIMIT 1) AS tenant_role,
             (SELECT cm.role FROM public.company_memberships AS cm
               WHERE cm.tenant_id = ${scope.tenantId} AND cm.company_id = ${scope.companyId} AND cm.user_id = ${actorId} AND cm.status = 'active' LIMIT 1) AS company_role
    `);
    const row = roles.rows[0] as { tenant_role?: string | null; company_role?: string | null } | undefined;
    const tenantRole = row?.tenant_role ?? null;
    if (tenantRole && Object.hasOwn(TENANT_ROLE_PRESETS, tenantRole)) return presetAccess(tx, scope, TENANT_ROLE_PRESETS[tenantRole]!);
    const member = await tx.execute(sql`
      SELECT profile.id::text AS id, profile.name, profile.preset_key, profile.is_system
        FROM public.company_memberships AS membership
        JOIN public.access_profiles AS profile
          ON profile.tenant_id = membership.tenant_id AND profile.company_id = membership.company_id AND profile.id = membership.access_profile_id
       WHERE membership.tenant_id = ${scope.tenantId} AND membership.company_id = ${scope.companyId}
         AND membership.user_id = ${actorId} AND membership.status = 'active'
       LIMIT 1
    `);
    const stored = await loadProfile(tx, member.rows[0] as Parameters<typeof loadProfile>[1]);
    if (stored) return storedAccess(stored);
    const companyRole = row?.company_role ?? null;
    return presetAccess(tx, scope, companyRole ? presetKeyForMembershipRole(null, companyRole) : FALLBACK_PRESET_KEY);
  };
}

type StoredProfile = NonNullable<Awaited<ReturnType<typeof loadProfile>>>;

function storedAccess(profile: StoredProfile): EffectiveAccess {
  return {
    profileId: profile.id,
    profileName: profile.name,
    isOwner: profile.isSystem && profile.presetKey === 'dono',
    grants: profile.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: {
      bankAccountIds: profile.scopes.bankAccountIds === 'all' ? 'all' : [...profile.scopes.bankAccountIds],
      costCenterIds: profile.scopes.costCenterIds === 'all' ? 'all' : [...profile.scopes.costCenterIds],
    },
  };
}

async function presetAccess(tx: DatabaseTransaction, scope: SalesScope, key: PresetProfileKey): Promise<EffectiveAccess> {
  const result = await tx.execute(sql`
    SELECT profile.id::text AS id, profile.name, profile.preset_key, profile.is_system
      FROM public.access_profiles AS profile
     WHERE profile.tenant_id = ${scope.tenantId} AND profile.company_id = ${scope.companyId} AND profile.is_system AND profile.preset_key = ${key}
     LIMIT 1
  `);
  const stored = await loadProfile(tx, result.rows[0] as Parameters<typeof loadProfile>[1]);
  if (stored) return storedAccess(stored);
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

/** Requisição sintética da trilha (o ator e a empresa vêm do evento). */
const AUDIT_REQUEST = { id: 'vendas:recebiveis', ip: undefined, headers: {}, authenticated: false } as unknown as Parameters<NonNullable<AuditSink['recordInTransaction']>>[0];

/** Trilha do razão na transação da venda: o evento leva quem agiu (e `system` para `sistema:*`). */
export function salesLedgerAuditWriter(sink: AuditSink | undefined): FinanceLedgerAuditWriter<DatabaseTransaction> {
  return async (event: AuditEvent, tx, actor) => {
    if (!sink) return;
    if (!sink.recordInTransaction) throw new Error('Trilha sem gravação na transação da venda.');
    await sink.recordInTransaction(AUDIT_REQUEST, {
      ...event, actorId: actor.actorId, actorKind: /^(sistema|system):/u.test(actor.actorId) ? 'system' : 'user',
    }, tx);
  };
}

/** Adaptador real para `app.ts` (e os workers): razão no Postgres, trilha na transação da venda. */
export function createLedgerReceivablesAdapter(database: DatabaseService, options: { audit?: AuditSink; now?: () => Date } = {}): LedgerReceivablesAdapter<DatabaseTransaction> {
  const deps = postgresFinanceLedgerDeps({ audit: salesLedgerAuditWriter(options.audit), ...(options.now ? { now: options.now } : {}) });
  return new LedgerReceivablesAdapter<DatabaseTransaction>({
    store: new PostgresLedgerReceivablesStore(),
    ledger: deps.ledger,
    setup: deps.setup,
    service: new FinanceLedgerService(deps),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    actorAccess: postgresSaleActorAccess(),
    ...(options.now ? { now: options.now } : {}),
  });
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes e app de teste)
 * ---------------------------------------------------------------------------------------------- */

export type InMemoryLedgerReceivablesTransaction = { scope: SalesScope };

const companyKey = (scope: SalesScope) => `${scope.tenantId}\u0000${scope.companyId}`;

/** Vínculos e dados de vendas em memória; transação = `{ scope }`. */
export class InMemoryLedgerReceivablesStore implements LedgerReceivablesStore<unknown> {
  private readonly linkRows = new Map<string, Array<LedgerSaleLink & { saleId: string; createdBy: string }>>();
  private readonly actors = new Map<string, string>();
  private readonly kinds = new Map<string, Map<string, CatalogItemKind>>();
  private readonly contracts = new Map<string, string>();
  private readonly splits = new Map<string, SaleTaxSplit>();
  private readonly renegotiations = new Map<string, string>();
  private readonly pdv = new Map<string, string[]>();
  private readonly locked = new Map<string, string[]>();

  constructor(private readonly ledger: FinanceLedgerRepository<unknown>) {}

  async scopeOf(tx: unknown): Promise<SalesScope> {
    const scope = (tx as Partial<InMemoryLedgerReceivablesTransaction> | null)?.scope;
    if (!scope?.tenantId || !scope.companyId) throw new LedgerReceivablesError('RECEIVABLES_SCOPE_MISSING');
    return scope;
  }

  async lockSale(): Promise<void> {
    // Memória: as chamadas já são em série.
  }

  async saleActor(_tx: unknown, scope: SalesScope, saleId: string): Promise<string | undefined> {
    return this.actors.get(`${companyKey(scope)}\u0000${saleId}`);
  }

  async links(_tx: unknown, scope: SalesScope, saleId: string): Promise<LedgerSaleLink[]> {
    return (this.linkRows.get(companyKey(scope)) ?? []).filter((link) => link.saleId === saleId)
      .sort((a, b) => a.installment - b.installment)
      .map(({ installment, finInstallmentId, workspaceRecordId, effectKey }) => ({ installment, finInstallmentId, workspaceRecordId, effectKey }));
  }

  async linksOfSales(tx: unknown, scope: SalesScope, saleIds: readonly string[]): Promise<Map<string, LedgerSaleLink[]>> {
    const found = new Map<string, LedgerSaleLink[]>();
    for (const saleId of saleIds) {
      const links = await this.links(tx, scope, saleId);
      if (links.length > 0) found.set(saleId, links);
    }
    return found;
  }

  async insertLinks(_tx: unknown, scope: SalesScope, input: { saleId: string; effectKey: string; actorId: string; links: Array<{ installment: number; finInstallmentId: string }> }): Promise<void> {
    const rows = this.linkRows.get(companyKey(scope)) ?? [];
    for (const link of input.links) {
      if (rows.some((row) => (row.saleId === input.saleId && row.installment === link.installment) || row.finInstallmentId === link.finInstallmentId)) {
        throw new Error('sales_receivable_links: vínculo repetido');
      }
      rows.push({ saleId: input.saleId, installment: link.installment, finInstallmentId: link.finInstallmentId, workspaceRecordId: null, effectKey: input.effectKey, createdBy: input.actorId });
    }
    this.linkRows.set(companyKey(scope), rows);
  }

  async itemKinds(_tx: unknown, scope: SalesScope, itemIds: readonly string[]): Promise<Map<string, CatalogItemKind>> {
    const known = this.kinds.get(companyKey(scope)) ?? new Map();
    return new Map(itemIds.map((id) => id.toLowerCase()).filter((id) => known.has(id)).map((id) => [id, known.get(id)!]));
  }

  setPriceSplit(scope: SalesScope, saleId: string, split: SaleTaxSplit): void {
    this.splits.set(`${companyKey(scope)}\u0000${saleId}`, split);
  }

  async priceSplit(_tx: unknown, scope: SalesScope, saleId: string): Promise<SaleTaxSplit | null> {
    return this.splits.get(`${companyKey(scope)}\u0000${saleId}`) ?? null;
  }

  async contractBankAccountId(_tx: unknown, scope: SalesScope, contractId: string): Promise<string | null> {
    return this.contracts.get(`${companyKey(scope)}\u0000${contractId}`) ?? null;
  }

  async lockParty(_tx: unknown, scope: SalesScope, partyId: string): Promise<void> {
    const list = this.locked.get(companyKey(scope)) ?? [];
    if (!list.includes(partyId)) list.push(partyId);
    this.locked.set(companyKey(scope), list);
  }

  async installmentDocuments(tx: unknown, scope: SalesScope, installmentIds: readonly string[]): Promise<Map<string, string>> {
    const ids = installmentIds.filter(isLedgerUuid);
    const map = new Map<string, string>();
    for (const id of ids) {
      const [row] = await this.ledger.lockInstallments(tx, scope, [id]);
      if (row) map.set(row.id, row.documentId);
    }
    return map;
  }

  async renegotiatedInto(tx: unknown, scope: SalesScope, installmentIds: readonly string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    let fromLedger: Map<string, string> | undefined;
    for (const id of installmentIds) {
      const noted = this.renegotiations.get(`${companyKey(scope)}\u0000${id.toLowerCase()}`);
      // FIX-O21A (T-O20-01): a renegociação feita direto no Financeiro (sem passar pela venda) também liga, como no Postgres.
      const documentId = noted ?? (fromLedger ??= await this.ledgerRenegotiations(tx, scope)).get(id.toLowerCase());
      if (documentId) map.set(id.toLowerCase(), documentId);
    }
    return map;
  }

  async renegotiationItems(tx: unknown, scope: SalesScope, documentIds: readonly string[]): Promise<Map<string, RenegotiationChainItem[]>> {
    const map = new Map<string, RenegotiationChainItem[]>();
    for (const documentId of documentIds.filter(isLedgerUuid).map((id) => id.toLowerCase())) {
      const renegotiationId = (await this.ledger.findDocument(tx, scope, documentId))?.document.renegotiationId;
      const renegotiation = renegotiationId ? await this.ledger.findRenegotiation(tx, scope, renegotiationId) : null;
      if (!renegotiation) continue;
      // Memória: o aberto do item é o da parcela antiga, congelada como `renegociada` (valor − pago), o mesmo gravado no Postgres.
      const rows = await this.ledger.lockInstallments(tx, scope, renegotiation.installmentIds);
      map.set(documentId, rows.map((row) => ({ installmentId: row.id.toLowerCase(), openCents: row.amountCents - row.paidCents }))
        .sort((left, right) => (left.installmentId < right.installmentId ? -1 : 1)));
    }
    return map;
  }

  /**
   * FIX-O22A (T-O21-02): parcelas dos títulos, na mesma forma do Postgres (ids em minúsculas, parcelas pelo número e id; id que
   * não é do razão é ignorado). Memória: um laço sobre o razão em memória (no Postgres é uma consulta só).
   */
  async renegotiationInstallments(tx: unknown, scope: SalesScope, documentIds: readonly string[]): Promise<Map<string, RenegotiationChainInstallment[]>> {
    const map = new Map<string, RenegotiationChainInstallment[]>();
    for (const documentId of [...new Set(documentIds.filter(isLedgerUuid).map((id) => id.toLowerCase()))].sort()) {
      const aggregate = await this.ledger.findDocument(tx, scope, documentId);
      if (!aggregate) continue;
      map.set(documentId, [...aggregate.installments]
        .sort((left, right) => left.number - right.number || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
        .map(({ id, status, dueDate, amountCents, paidCents }) => ({ id: id.toLowerCase(), status, dueDate, amountCents, paidCents })));
    }
    return map;
  }

  /** Parcela antiga → título novo, lido do razão em memória (títulos de origem `renegociacao` → renegociação → parcelas). */
  private async ledgerRenegotiations(tx: unknown, scope: SalesScope): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const documents = new Set<string>();
    for (let page = 1; ; page += 1) {
      const list = await this.ledger.listTitles(tx, scope, { origin: 'renegociacao', page, pageSize: TITLES_PAGE, today: '2000-01-01' }, ALL_VISIBLE);
      for (const row of list.items) documents.add(row.documentId.toLowerCase());
      if (list.items.length < TITLES_PAGE) break;
    }
    for (const documentId of [...documents].sort()) {
      const renegotiationId = (await this.ledger.findDocument(tx, scope, documentId))?.document.renegotiationId;
      const renegotiation = renegotiationId ? await this.ledger.findRenegotiation(tx, scope, renegotiationId) : null;
      for (const installmentId of renegotiation?.installmentIds ?? []) map.set(installmentId.toLowerCase(), documentId);
    }
    return map;
  }

  async noteRenegotiation(_tx: unknown, scope: SalesScope, installmentIds: readonly string[], documentId: string): Promise<void> {
    for (const id of installmentIds) this.renegotiations.set(`${companyKey(scope)}\u0000${id.toLowerCase()}`, documentId);
  }

  async pdvDocumentIds(_tx: unknown, scope: SalesScope, saleId: string): Promise<string[]> {
    return [...(this.pdv.get(`${companyKey(scope)}\u0000${saleId}`) ?? [])];
  }

  // ---- apoio dos testes ----
  linksOf(scope: SalesScope): LedgerSaleLink[] {
    return (this.linkRows.get(companyKey(scope)) ?? []).map(({ installment, finInstallmentId, workspaceRecordId, effectKey }) => ({ installment, finInstallmentId, workspaceRecordId, effectKey }));
  }
  setSaleActor(scope: SalesScope, saleId: string, actorId: string): void {
    this.actors.set(`${companyKey(scope)}\u0000${saleId}`, actorId);
  }
  setItemTypes(scope: SalesScope, kinds: Record<string, CatalogItemKind>): void {
    this.kinds.set(companyKey(scope), new Map(Object.entries(kinds).map(([id, kind]) => [id.toLowerCase(), kind])));
  }
  setContractBankAccount(scope: SalesScope, contractId: string, accountId: string): void {
    this.contracts.set(`${companyKey(scope)}\u0000${contractId}`, accountId);
  }
  setPdvDocuments(scope: SalesScope, saleId: string, documentIds: string[]): void {
    this.pdv.set(`${companyKey(scope)}\u0000${saleId}`, [...documentIds]);
  }
  lockedParties(scope: SalesScope): string[] {
    return [...(this.locked.get(companyKey(scope)) ?? [])];
  }
}

export interface InMemoryLedgerReceivables {
  adapter: LedgerReceivablesAdapter<unknown>;
  store: InMemoryLedgerReceivablesStore;
  ledger: InMemoryFinanceLedgerRepository;
  setup: InMemoryFinanceSetupRepository;
  parties: InMemoryFinancePartyReader;
  service: FinanceLedgerService<unknown>;
  events: Array<{ action: string; actorId: string; scope: SalesScope }>;
  /** Acesso de um ator (padrão: sem limite). */
  setAccess(actorId: string, access: EffectiveAccess | 'system'): void;
}

/** Razão, cadastros, pessoas e o adaptador em memória, ligados como no Postgres. */
export function inMemoryLedgerReceivables(options: { now?: () => Date } = {}): InMemoryLedgerReceivables {
  const setup = new InMemoryFinanceSetupRepository(options.now ? { now: options.now } : {});
  const ledger = new InMemoryFinanceLedgerRepository({ setup, ...(options.now ? { now: options.now } : {}) });
  const parties = new InMemoryFinancePartyReader();
  const events: InMemoryLedgerReceivables['events'] = [];
  const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({
    ledger, setup, parties, ...(options.now ? { now: options.now } : {}),
    audit: async (event, _tx, actor) => {
      events.push({ action: event.action, actorId: actor.actorId, scope: event.scope as SalesScope });
    },
  }));
  const store = new InMemoryLedgerReceivablesStore(ledger);
  const access = new Map<string, EffectiveAccess | 'system'>();
  const adapter = new LedgerReceivablesAdapter<unknown>({
    store, ledger, setup, service,
    transaction: (scope, work) => work({ scope }),
    actorAccess: async (_tx, _scope, actorId) => access.get(actorId) ?? 'system',
    ...(options.now ? { now: options.now } : {}),
  });
  return { adapter, store, ledger, setup, parties, service, events, setAccess: (actorId, value) => access.set(actorId, value) };
}

export type { FinanceActor };
