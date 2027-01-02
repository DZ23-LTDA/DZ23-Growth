import { businessToday } from '../../../shared/src/business-date.js';
import { posMoneyCents, posQuantity, resolvePosSalesperson } from '../commissions/pos-commission.bridge.js';
import { DrizzlePricingRepository } from '../pricing/pricing.repository.js';
import { NoopInventoryPort } from '../sales/noop-inventory.port.js';
import { SalesApiError, SalesService, idempotentSalesId, postgresSalesLookups, postgresSalesStore, salesTimeZoneOf } from '../sales/sales.service.js';
import { DrizzlePosCatalogPort, catalogRepositoryPosCatalog, posProductNotFound } from './pos-catalog.port.js';
import { readPosQuoteMarker, writePosQuoteMarker } from './pos-quote-marker.js';
import { posConsumerPartyId } from './pos-consumer.js';
import { DrizzlePosConsumerParties } from './pos-sales.bridge.js';
import { PosError } from './pos.errors.js';

import type { SalesDocument, SalesDocumentStatus } from '../../../shared/src/sales.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { CommissionsPort, ReceivablesPort, Scope } from '../sales/sales.ports.js';
import type { SalesContext, SalesItemCommand, SalesLookups, SalesStore } from '../sales/sales.service.js';
import type { SalesDocumentSummary } from '../sales/sales.types.js';
import type { PosCatalogPort, PosSellable } from './pos-catalog.port.js';
import type { PosConsumerParties, PosSalespeopleReader } from './pos-sales.bridge.js';

/**
 * F2-F2: os orçamentos do PDV são documentos do domínio de vendas (C4) — tipo `orcamento`, origem
 * `pdv` —, não mais `workspace_records` `pos-quotes`. Esta fachada mantém o contrato do front
 * (`Quote` de `src/types/posAdvanced.ts`) e traduz para o `SalesService`: transições, trilha na
 * mesma transação, numeração sem buraco e idempotência são as do domínio.
 *
 * Rulings (decisões, com o custo se estiverem erradas, no relatório da F2-F2):
 *   - **Nasce `enviado`.** O orçamento do caixa é entregue ao cliente na hora (o mesmo mapeamento da
 *     E3 para os antigos `aberto`), e de `enviado` o domínio deixa recusar e expirar.
 *   - **Status no contrato do PDV:** `rascunho`/`enviado`/`aprovado` → `aberto` (ou `expirado` se a
 *     validade já passou — CALCULADO na leitura, sem gravar); `recusado` → `cancelado`; `expirado`
 *     → `expirado`; `convertido` → `convertido`.
 *   - **Converter é pelo caixa.** `convertido` exige `convertedSaleId` de uma venda CONCLUÍDA do PDV.
 *     A venda (dinheiro, estoque, títulos e o espelho em Vendas) já foi feita pelo caixa: aqui não
 *     nasce venda nova nem conta a receber (`markQuoteConvertedAtPos`). O vínculo fica nas
 *     observações internas (`pdvQuote.convertedSaleId`); repetir com a mesma venda devolve o mesmo;
 *     com outra venda é 409; converter de novo em Vendas é 409.
 *   - **Expirar** grava `expirado` só quando a validade passou (antes: 409 POS_QUOTE_STILL_VALID).
 *   - **Excluir não apaga.** O domínio não apaga documento de venda: "Excluir"/"Cancelar" no PDV vira
 *     `recusado` ("Excluído no PDV") e o orçamento continua no histórico de Vendas. Convertido não
 *     se exclui (409); recusado/expirado: repetir não muda nada.
 *   - **Só orçamento do PDV.** A rota do PDV não mexe em orçamento criado na tela de Vendas (404).
 *   - **Cliente:** o do cadastro quando é cliente ativo; senão o "Consumidor final" da empresa (o
 *     mesmo da venda do PDV), com o nome digitado guardado na marca. **Vendedor:** o do cadastro pelo
 *     nome (ou o do operador), com o texto digitado guardado na marca. **Total:** o do domínio
 *     (preço e desconto digitados no caixa; o `total` enviado pelo front é só conferência).
 */

export type PosQuoteStatus = 'aberto' | 'convertido' | 'expirado' | 'cancelado';

export interface PosQuoteItem {
  productId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  discount?: number;
}

/** O `Quote` do front (reais com 2 casas, número com 4 dígitos), com o dono para "só os seus". */
export interface PosQuote {
  id: string;
  number: string;
  createdAt: string;
  validUntil: string;
  clientId?: string;
  clientName?: string;
  vendor?: string;
  items: PosQuoteItem[];
  discount: number;
  total: number;
  status: PosQuoteStatus;
  convertedSaleId?: string;
  notes?: string;
  ownerId: string;
}

export interface PosQuoteInput {
  validUntil: string;
  clientId?: string | undefined;
  clientName?: string | undefined;
  vendor?: string | undefined;
  items: Array<{ productId: string; name: string; quantity: number; unitPrice: number; discount?: number | undefined }>;
  discount: number;
  total: number;
  notes?: string | undefined;
  idempotencyKey: string;
}

export interface PosQuoteStatusInput {
  status: PosQuoteStatus;
  convertedSaleId?: string | undefined;
}

export interface PosQuotesFacadeOptions<Tx> {
  store: SalesStore<Tx>;
  lookups: SalesLookups;
  salespeople: PosSalespeopleReader;
  consumers: PosConsumerParties;
  catalog: PosCatalogPort<never>;
  /** Dia fixo (AAAA-MM-DD) da validade e da emissão, para teste. Sem ele: o dia de agora no fuso da EMPRESA. */
  today?: () => string;
}

export type PosQuoteResult = { quote: PosQuote; changed: boolean };

const OPEN_STATUSES = new Set<SalesDocumentStatus>(['rascunho', 'enviado', 'aprovado']);
/** Os orçamentos mais recentes do PDV que a aba Avançado mostra. */
const LIST_LIMIT = 200;

/** Orçamento do PDV nunca confirma venda por aqui: as portas de efeito recusam (falha fechada). */
function neverSale(): never {
  throw new Error('POS_QUOTE_NEVER_CONFIRMS_SALE');
}
const noReceivables: ReceivablesPort<unknown> = {
  createForSale: async () => neverSale(),
  cancelForSale: async () => neverSale(),
  statusForSale: async () => [],
  openAmountForParty: async () => 0,
  transferOwner: async () => neverSale(),
};
const noCommissions: CommissionsPort<unknown> = {
  onSaleConfirmed: async () => neverSale(),
  onSaleCancelled: async () => neverSale(),
};

export function posQuoteNotFound(): PosError {
  return new PosError('POS_ADVANCED_RECORD_NOT_FOUND', 'Orçamento do PDV não encontrado.', 404);
}

function notOpen(): PosError {
  return new PosError('POS_QUOTE_NOT_OPEN', 'Este orçamento não está mais aberto (foi cancelado, expirou ou já virou venda). Atualize a lista.', 409);
}

/** Centavos → reais do contrato do PDV (número com 2 casas). */
function reais(cents: number): number {
  return Number((cents / 100).toFixed(2));
}

function trimmed(value: string | undefined | null): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

type NameReader = {
  party(partyId: string): Promise<string | undefined>;
  salesperson(salespersonId: string): Promise<string | undefined>;
};

export class PosQuotesFacade<Tx = unknown> {
  private readonly service: SalesService<Tx>;

  constructor(readonly options: PosQuotesFacadeOptions<Tx>) {
    this.service = new SalesService<Tx>({
      store: options.store,
      lookups: options.lookups,
      receivables: noReceivables as ReceivablesPort<Tx>,
      commissions: noCommissions as CommissionsPort<Tx>,
      inventory: new NoopInventoryPort<Tx>(),
      ...(options.today ? { today: options.today } : {}),
    });
  }

  /** O dia de negócio da empresa (validade do orçamento). */
  private async todayOf(scope: Scope): Promise<string> {
    return this.options.today?.() ?? businessToday(new Date(), await salesTimeZoneOf(this.options.store, scope));
  }

  /** O orçamento do PDV com este id; outro documento (ou nenhum) → `null`. */
  async get(scope: Scope, id: string): Promise<SalesDocument | null> {
    const doc = await this.service.get(scope, id);
    return doc && doc.kind === 'orcamento' && doc.origin === 'pdv' ? doc : null;
  }

  /** Os orçamentos do PDV mais recentes; `ownerIds` = "só os seus" (lista vazia = nenhum). */
  async list(scope: Scope, filter: { ownerIds?: readonly string[] }): Promise<PosQuote[]> {
    if (filter.ownerIds !== undefined && filter.ownerIds.length === 0) return [];
    const { items } = await this.service.list(scope, {
      kind: 'orcamento', origin: 'pdv', ...(filter.ownerIds ? { ownerIds: filter.ownerIds } : {}), pageSize: LIST_LIMIT,
    });
    const names = this.nameReader(scope, await this.partyNames(scope, items.map((summary) => summary.partyId)));
    const today = await this.todayOf(scope);
    // Itens só dos abertos (os que o caixa pode converter), lidos juntos; os fechados vêm com `items: []`.
    const open = await this.service.getMany(scope, items.filter((summary) => OPEN_STATUSES.has(summary.status)).map((summary) => summary.id));
    const quotes: PosQuote[] = [];
    for (const summary of items) quotes.push(await this.toQuote(open.get(summary.id) ?? summary, names, today));
    return quotes;
  }

  async create(context: SalesContext, input: PosQuoteInput): Promise<PosQuoteResult & { created: boolean }> {
    const { scope, actorId } = context;
    const id = idempotentSalesId(scope, actorId, 'create', input.idempotencyKey);
    const replay = await this.service.get(scope, id);
    if (replay) {
      if (replay.kind !== 'orcamento' || replay.origin !== 'pdv') {
        throw new SalesApiError(409, 'SALES_IDEMPOTENCY_KEY_REUSED', 'Esta chave de envio já foi usada em outro documento. Recarregue a tela e envie de novo.');
      }
      context.authorize(replay.ownerId, 'view');
      return { ...(await this.result(scope, await this.ensureSent(context, replay), false)), created: false };
    }

    const sellables = new Map<string, PosSellable>();
    for (const item of input.items) {
      const productId = item.productId.trim();
      if (sellables.has(productId)) continue;
      const sellable = await this.options.catalog.getSellable(scope, productId);
      if (!sellable) throw posProductNotFound(productId);
      sellables.set(productId, sellable);
    }
    const items: SalesItemCommand[] = input.items.map((item) => {
      const sellable = sellables.get(item.productId.trim())!;
      const discountCents = posMoneyCents(item.discount ?? 0);
      return {
        itemId: sellable.itemId,
        ...(sellable.variantId ? { variantId: sellable.variantId } : {}),
        description: item.name,
        quantity: posQuantity(item.quantity),
        unitPriceCents: posMoneyCents(item.unitPrice),
        ...(discountCents > 0 ? { discountCents } : {}),
      };
    });
    const headerDiscountCents = posMoneyCents(input.discount);
    const vendor = trimmed(input.vendor);
    const match = resolvePosSalesperson({ vendor, operatorUserId: actorId, salespeople: await this.options.salespeople.list(scope) });
    const party = await this.partyFor(context, input.clientId);
    const clientName = party.consumer ? trimmed(input.clientName) : undefined;
    const internalNotes = writePosQuoteMarker(undefined, { ...(vendor ? { vendor } : {}), ...(clientName ? { clientName } : {}) });
    const notes = trimmed(input.notes);

    const doc = await this.service.create(context, {
      kind: 'orcamento',
      origin: 'pdv',
      idempotencyKey: input.idempotencyKey,
      partyId: party.id,
      ...(match.salesperson ? { salespersonId: match.salesperson.id } : {}),
      validUntil: input.validUntil,
      items,
      ...(headerDiscountCents > 0 ? { discount: { type: 'valor' as const, value: headerDiscountCents } } : {}),
      ...(notes ? { notes } : {}),
      ...(internalNotes ? { internalNotes } : {}),
    });
    const sent = await this.ensureSent(context, doc);
    return { ...(await this.result(scope, sent, true)), created: doc.id === id };
  }

  /** PATCH do PDV: `aberto` (confirma), `cancelado`, `expirado` ou `convertido` (com a venda do caixa). */
  async setStatus(context: SalesContext, id: string, input: PosQuoteStatusInput): Promise<PosQuoteResult> {
    const { scope } = context;
    const current = await this.get(scope, id);
    if (!current) throw posQuoteNotFound();
    context.authorize(current.ownerId, 'edit');
    const state = this.statusOf(current, await this.todayOf(scope));
    switch (input.status) {
      case 'cancelado':
        return this.cancelDoc(context, current);
      case 'aberto':
        if (state !== 'aberto') throw notOpen();
        return this.result(scope, current, false);
      case 'expirado': {
        if (current.status === 'expirado') return this.result(scope, current, false);
        if (state === 'aberto') throw new PosError('POS_QUOTE_STILL_VALID', 'O orçamento ainda está dentro da validade. Para encerrar antes, cancele o orçamento.', 409);
        if (state !== 'expirado') throw notOpen();
        await this.ensureSent(context, current);
        return this.result(scope, await this.service.setQuoteStatus(context, id, 'expirado', 'Validade vencida (PDV)'), true);
      }
      case 'convertido': {
        const saleId = trimmed(input.convertedSaleId);
        if (!saleId) throw new PosError('POS_QUOTE_SALE_REQUIRED', 'Para converter, finalize a venda no caixa com os itens do orçamento: ele é marcado como convertido com a venda.', 422);
        if (current.status === 'convertido') {
          if (readPosQuoteMarker(current.internalNotes)?.convertedSaleId === saleId) return this.result(scope, current, false);
          throw new PosError('POS_QUOTE_ALREADY_CONVERTED', 'Este orçamento já virou venda. Atualize a lista do caixa.', 409);
        }
        if (!OPEN_STATUSES.has(current.status)) throw notOpen();
        // F2-FIX13: a situação gravada ainda é aberta, mas a validade passou (estado calculado "expirado").
        if (state === 'expirado') {
          throw new PosError('POS_QUOTE_EXPIRED', 'Este orçamento venceu e não pode mais virar venda. Faça um orçamento novo (ou atualize a validade em Vendas) antes de converter.', 409);
        }
        if (state !== 'aberto') throw notOpen();
        const after = await this.service.markQuoteConvertedAtPos(context, id, {
          posSaleId: saleId,
          internalNotes: (locked) => writePosQuoteMarker(locked.internalNotes, { convertedSaleId: saleId }),
        });
        return this.result(scope, after, true);
      }
      default:
        throw new PosError('POS_QUOTE_STATUS_INVALID', 'Situação de orçamento desconhecida.', 400);
    }
  }

  /** DELETE do PDV: não apaga — o orçamento é recusado ("Excluído no PDV") e fica no histórico de Vendas. */
  async cancel(context: SalesContext, id: string): Promise<PosQuoteResult> {
    const current = await this.get(context.scope, id);
    if (!current) throw posQuoteNotFound();
    context.authorize(current.ownerId, 'edit');
    return this.cancelDoc(context, current);
  }

  /* ---------------------------------------------------------------------------------------------- */

  private async cancelDoc(context: SalesContext, current: SalesDocument): Promise<PosQuoteResult> {
    if (current.status === 'convertido') {
      throw new PosError('POS_QUOTE_CONVERTED', 'Este orçamento já virou venda: não dá para cancelar nem excluir. Para desfazer, cancele a venda no caixa.', 409);
    }
    if (!OPEN_STATUSES.has(current.status)) return this.result(context.scope, current, false);
    await this.ensureSent(context, current);
    return this.result(context.scope, await this.service.setQuoteStatus(context, current.id, 'recusado', 'Excluído no PDV'), true);
  }

  /** O orçamento do PDV fica `enviado`; rascunho (criação interrompida no meio) é entregue agora. */
  private async ensureSent(context: SalesContext, doc: SalesDocument): Promise<SalesDocument> {
    if (doc.status !== 'rascunho') return doc;
    try {
      return await this.service.setQuoteStatus(context, doc.id, 'enviado', 'Orçamento do PDV entregue ao cliente');
    } catch (error) {
      // Corrida (duas criações com a mesma chave): quem perdeu lê o que a outra gravou.
      const fresh = await this.service.get(context.scope, doc.id);
      if (fresh && fresh.status !== 'rascunho') return fresh;
      throw error;
    }
  }

  private async result(scope: Scope, doc: SalesDocument, changed: boolean): Promise<PosQuoteResult> {
    return { quote: await this.toQuote(doc, this.nameReader(scope), await this.todayOf(scope)), changed };
  }

  private statusOf(doc: Pick<SalesDocument, 'status' | 'validUntil'>, today: string): PosQuoteStatus {
    switch (doc.status) {
      case 'convertido': return 'convertido';
      case 'recusado': return 'cancelado';
      case 'expirado': return 'expirado';
      default: return doc.validUntil && doc.validUntil < today ? 'expirado' : 'aberto';
    }
  }

  private async partyFor(context: SalesContext, clientId: string | undefined): Promise<{ id: string; consumer: boolean }> {
    const { scope } = context;
    const wanted = trimmed(clientId);
    if (wanted) {
      const party = await this.options.lookups.parties.get(scope, wanted).catch(() => null);
      if (party && party.active && party.roles.includes('customer') && context.reachesParty?.(party) !== false) return { id: party.id, consumer: false };
    }
    const consumerId = posConsumerPartyId(scope);
    await this.options.consumers.ensure(scope, consumerId, context.actorId, context.audit);
    return { id: consumerId, consumer: true };
  }

  /** Nome dos clientes de uma lista, lidos juntos. Falha na leitura não derruba a lista: o cliente sai sem nome. */
  private async partyNames(scope: Scope, partyIds: readonly string[]): Promise<Map<string, Promise<string | undefined>>> {
    const { namesOf } = this.options.lookups.parties;
    if (!namesOf) return new Map();
    const ids = [...new Set(partyIds)];
    const names = await namesOf.call(this.options.lookups.parties, scope, ids).catch(() => new Map<string, string>());
    return new Map(ids.map((id) => [id, Promise.resolve(names.get(id))]));
  }

  /** Nomes de cliente e vendedor da empresa, lidos uma vez por lista. */
  private nameReader(scope: Scope, parties = new Map<string, Promise<string | undefined>>()): NameReader & { consumerId: string } {
    let salespeople: Promise<Map<string, string>> | null = null;
    return {
      consumerId: posConsumerPartyId(scope),
      party: (partyId) => {
        if (!parties.has(partyId)) {
          parties.set(partyId, this.options.lookups.parties.get(scope, partyId).then((party) => party?.name).catch(() => undefined));
        }
        return parties.get(partyId)!;
      },
      salesperson: async (salespersonId) => {
        salespeople ??= this.options.salespeople.list(scope)
          .then((list) => new Map(list.map((person) => [person.id, person.name])))
          .catch(() => new Map<string, string>());
        return (await salespeople).get(salespersonId);
      },
    };
  }

  private async toQuote(doc: SalesDocument | SalesDocumentSummary, names: NameReader & { consumerId: string }, today: string): Promise<PosQuote> {
    const marker = readPosQuoteMarker(doc.internalNotes) ?? {};
    const consumer = doc.partyId === names.consumerId;
    const partyName = consumer ? undefined : await names.party(doc.partyId);
    const vendor = marker.vendor ?? (doc.salespersonId ? await names.salesperson(doc.salespersonId) : undefined);
    const items = 'items' in doc ? doc.items.map((item): PosQuoteItem => {
      const discount = reais(item.discountCents ?? 0);
      return {
        productId: item.variantId ?? item.itemId,
        name: item.description,
        quantity: Number(item.quantity),
        unitPrice: reais(item.unitPriceCents),
        ...(discount > 0 ? { discount } : {}),
      };
    }) : [];
    const clientName = partyName ?? marker.clientName;
    return {
      id: doc.id,
      number: String(doc.number).padStart(4, '0'),
      createdAt: doc.createdAt,
      validUntil: doc.validUntil ?? doc.issueDate,
      ...(consumer ? {} : { clientId: doc.partyId }),
      ...(clientName ? { clientName } : {}),
      ...(vendor ? { vendor } : {}),
      items,
      discount: reais(doc.totals.discountCents),
      total: reais(doc.totals.totalCents),
      status: this.statusOf(doc, today),
      ...(marker.convertedSaleId ? { convertedSaleId: marker.convertedSaleId } : {}),
      ...(doc.notes ? { notes: doc.notes } : {}),
      ownerId: doc.ownerId,
    };
  }
}

/**
 * App sem banco (testes e desenvolvimento): a fachada sobre o MESMO armazenamento e as mesmas
 * leituras que a API de vendas recebeu (`registerSalesRoutes` com `store` e `lookups`). O "Consumidor
 * final" é criado no repositório de pessoas em memória; vendedores, pela tabela de preços em memória.
 */
export function posQuotesOverSalesStore<Tx>(store: SalesStore<Tx>, lookups: SalesLookups, today?: () => string): PosQuotesFacade<Tx> {
  type Creator = { create?: (tx: undefined, scope: Scope, input: Record<string, unknown>, actorId: string) => Promise<unknown> };
  type Lister = { listSalespeople?: (scope: Scope) => Promise<Array<{ id: string; name: string; userId?: string; active: boolean }>> };
  const parties = lookups.parties as typeof lookups.parties & Creator;
  const pricing = lookups.pricing as typeof lookups.pricing & Lister;
  return new PosQuotesFacade<Tx>({
    store,
    lookups,
    salespeople: { list: async (scope) => (pricing.listSalespeople ? pricing.listSalespeople({ tenantId: scope.tenantId, companyId: scope.companyId }) : []) },
    consumers: {
      ensure: async (scope, id, actorId) => {
        const target = { tenantId: scope.tenantId, companyId: scope.companyId };
        if (await parties.get(target, id)) return;
        if (!parties.create) throw new Error('POS_CONSUMER_PARTY_UNAVAILABLE');
        await parties.create(undefined, target, { id, kind: 'pf', roles: ['customer'], name: 'Consumidor final' }, actorId);
      },
    },
    catalog: catalogRepositoryPosCatalog(lookups.catalog),
    ...(today ? { today } : {}),
  });
}

/** Postgres: as mesmas peças do domínio de vendas (Drizzle, numeração A3, "Consumidor final" do PDV). */
export function createPostgresPosQuotesFacade(database: DatabaseService): PosQuotesFacade<DatabaseTransaction> {
  const pricing = new DrizzlePricingRepository(database);
  return new PosQuotesFacade<DatabaseTransaction>({
    store: postgresSalesStore(database),
    lookups: postgresSalesLookups(database),
    salespeople: { list: (scope) => pricing.listSalespeople({ tenantId: scope.tenantId, companyId: scope.companyId }) },
    consumers: new DrizzlePosConsumerParties(database),
    catalog: new DrizzlePosCatalogPort(database),
  });
}
