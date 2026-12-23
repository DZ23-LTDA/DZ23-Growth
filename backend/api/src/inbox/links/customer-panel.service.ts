import { decideAccess } from '../../access-control/access-policy.js';
import { CONVERSATION_ACTIONS, actionKey, openConversationToView, reviewContactLink, usableParty } from './conversation-actions.service.js';

import type { SalesDocument } from '../../../../shared/src/sales.js';
import type { AccessResource } from '../../access-control/access.types.js';
import type { CrmService } from '../../crm/crm.service.js';
import type { CrmOpportunity } from '../../crm/crm.types.js';
import type { FiscalDocumentRow, FiscalIssuanceBackend } from '../../fiscal/issuance/index.js';
import type { TitleRow } from '../../finance/ledger/index.js';
import type { ChargeView, ChargeVisibility, ChargesService } from '../../payments/charges/index.js';
import type { SalesDocumentSummary, SalesRepository } from '../../sales/index.js';
import type { InboxChannel } from '../inbox.types.js';
import type { ActionContexts, ActionName } from './conversation-actions.service.js';
import type { PartyLinkStatus } from './contact-match.js';
import type { ConversationTargetKind, LinksStore } from './links.repository.js';
import type { ConversationTimeline, LinkContext, LinkedPartyView, LinksService, SuggestionsView } from './links.service.js';

/**
 * F7-B2: o painel do cliente ao lado da conversa. Cada bloco usa a leitura e o acesso da própria fonte. Sem acesso à fonte o bloco é
 * só `{ restricted: true }`: nem valor, nem quantidade. Dentro de um bloco liberado, o registro que a pessoa não pode ver (de um
 * colega, de outra unidade do caixa) não aparece nem é contado.
 */
export type PanelBlock<T> = { restricted: true } | { restricted: false; items: T[]; hasMore: boolean };
type Linked = { /** Nasceu desta conversa ou foi ligado a ela. */ linked: boolean };
export type PanelContact = { restricted: true } | {
  restricted: false; id: string; channel: InboxChannel; displayName: string; status: PartyLinkStatus; party: LinkedPartyView | null; suggestions: SuggestionsView['candidates'];
};
export type PanelAction = { allowed: false; reason?: 'confirmar_cadastro' } | { allowed: true; /** Vai no cabeçalho `Idempotency-Key`. */ key: string };
export type PanelTitle = Pick<TitleRow, 'installmentId' | 'documentId' | 'number' | 'installmentsCount' | 'dueDate' | 'openCents'>;
export type CustomerPanel = {
  conversationId: string;
  contact: PanelContact | null;
  opportunities: PanelBlock<Linked & Pick<CrmOpportunity, 'id' | 'title' | 'valueCents' | 'status' | 'stageId' | 'expectedCloseDate'>>;
  sales: PanelBlock<Linked & Pick<SalesDocument, 'id' | 'kind' | 'number' | 'status' | 'issueDate'> & { totalCents: number }>;
  charges: PanelBlock<Linked & Pick<ChargeView, 'id' | 'installmentId' | 'kind' | 'status' | 'amountCents' | 'dueDate' | 'publicUrl'>>;
  /** Parcelas em aberto do cliente que ainda podem ganhar cobrança. */
  chargeable: PanelBlock<PanelTitle>;
  invoices: PanelBlock<Linked & Pick<FiscalDocumentRow, 'id' | 'type' | 'status' | 'number' | 'series' | 'createdAt'> & { totalCents: number }>;
  timeline: Pick<ConversationTimeline, 'links' | 'events'>;
  /** Pode confirmar, recusar ou trocar o cadastro do contato. */
  canEditContact: boolean;
  /** Pode escolher, trocar ou tirar a oportunidade desta conversa. */
  canChooseOpportunity: boolean;
  actions: Record<ActionName, PanelAction>;
};

/** O recorte das telas de cobranças e de notas, calculado por elas. */
export type PanelReach = { charges: ChargeVisibility; invoicesOwnOnly: boolean };

export type CustomerPanelDependencies<Tx> = {
  store: LinksStore<Tx>;
  links: Pick<LinksService<Tx>, 'timelineFor' | 'suggestionsFor'>;
  /** O mesmo segredo de `ConversationActionsService`. */
  keySecret: string;
  now?: () => Date;
  crm: Pick<CrmService<unknown>, 'listOpportunities' | 'getOpportunity'>;
  sales: Pick<SalesRepository<unknown>, 'list' | 'get'>;
  charges: Pick<ChargesService<unknown>, 'list' | 'get'>;
  invoices: FiscalIssuanceBackend;
  /** Parcelas a receber em aberto do cliente, com a visibilidade da tela de títulos. */
  titles(who: LinkContext, partyId: string, limit: number): Promise<PanelTitle[]>;
};

const SHOWN = 10;
/** Páginas lidas de uma fonte para juntar dez registros visíveis. */
const MAX_PAGES = 5;
const ACTION_RESOURCE: Readonly<Record<ActionName, AccessResource>> = { opportunity: 'sales', quote: 'sales', sale: 'sales', charge: 'charges', invoice: 'fiscal' };
const RESTRICTED = { restricted: true } as const;

export class CustomerPanelService<Tx> {
  constructor(private readonly deps: CustomerPanelDependencies<Tx>) {}

  async panel(ctx: ActionContexts, reach: PanelReach, conversationId: string): Promise<CustomerPanel> {
    const { store, keySecret } = this.deps;
    const who = ctx.links;
    const { scope } = who;
    // Reavalia o vínculo automático (R-F7-25): a leitura grava só esse estado, que vem do cadastro.
    const { conversation, contact, partyId, allLinks } = await store.transaction(scope, async (tx) => {
      const found = await openConversationToView(store, tx, who, conversationId);
      const reviewed = found.contactId ? await reviewContactLink(store, tx, scope, found.contactId, this.deps.now?.() ?? new Date()) : undefined;
      return { conversation: found, contact: reviewed, partyId: await usableParty(store, tx, who, reviewed), allLinks: await store.links(tx, scope, found.id) };
    });
    const timeline = await this.timeline(who, conversationId, reach.invoicesOwnOnly);
    const contactView = contact ? await this.contactView(who, conversationId, timeline) : null;
    const hidden = contactView?.restricted === true;
    // Cadastro ligado e visível, mesmo arquivado ou anonimizado: os negócios dele continuam na tela.
    const listed = contactView && !contactView.restricted ? contactView.party?.partyId ?? null : null;
    const linkedIds = (...kinds: ConversationTargetKind[]) => timeline.links.filter((link) => kinds.includes(link.kind)).map((link) => link.targetId).reverse();

    const actions = Object.fromEntries(CONVERSATION_ACTIONS.map((action): [ActionName, PanelAction] => {
      if (!can(who, ACTION_RESOURCE[action], 'create')) return [action, { allowed: false }];
      if (action !== 'opportunity' && !partyId) return [action, { allowed: false, reason: 'confirmar_cadastro' }];
      return [action, { allowed: true, key: actionKey(keySecret, scope, conversation.id, action, allLinks) }];
    })) as Record<ActionName, PanelAction>;
    const record = conversation.assigneeActorId ? { ownerId: conversation.assigneeActorId } : {};
    const canEditConversation = decideAccess(who.actorId, who.access, { resource: 'inbox', action: 'edit', record }).allowed;
    return {
      conversationId: conversation.id,
      contact: contactView,
      opportunities: await this.opportunities(ctx, listed, linkedIds('oportunidade')),
      sales: await this.sales(ctx, listed, linkedIds('orcamento', 'pedido', 'venda')),
      charges: await this.charges(ctx, reach.charges, listed, linkedIds('cobranca')),
      chargeable: await this.chargeable(who, reach.charges, partyId),
      invoices: await this.invoices(ctx, reach.invoicesOwnOnly, listed, linkedIds('nota')),
      timeline: { links: timeline.links, events: hidden ? timeline.events.filter((event) => !event.action.startsWith('contact.')) : timeline.events },
      canEditContact: contact !== undefined && !hidden && seesParties(who) && canEditConversation,
      canChooseOpportunity: can(who, 'sales', 'view') && canEditConversation,
      actions,
    };
  }

  /** A linha do tempo já sai com o acesso de cada fonte; a nota segue também o "só as suas" das vendas, como na tela de notas. */
  private async timeline(who: LinkContext, conversationId: string, ownOnly: boolean): Promise<ConversationTimeline> {
    const timeline = await this.deps.links.timelineFor(who, conversationId);
    if (!ownOnly) return timeline;
    const { repository, transaction } = this.deps.invoices;
    const hidden = new Set<string>();
    for (const id of new Set([...timeline.links, ...timeline.events].flatMap((entry) => (entry.kind === 'nota' && entry.targetId ? [entry.targetId] : [])))) {
      if (!await transaction(who.scope, (tx) => repository.findById(tx, who.scope, id, who.actorId))) hidden.add(id);
    }
    return { ...timeline, links: timeline.links.filter((link) => !hidden.has(link.targetId)), events: timeline.events.filter((event) => !event.targetId || !hidden.has(event.targetId)) };
  }

  private async contactView(who: LinkContext, conversationId: string, timeline: ConversationTimeline): Promise<PanelContact> {
    const { contact } = timeline;
    if (!contact || !seesParties(who) || contact.partyRestricted) return RESTRICTED;
    const suggestions = await this.deps.links.suggestionsFor(who, conversationId);
    if (suggestions.restricted && suggestions.candidates.length === 0) return RESTRICTED;
    // Uma parte fora do acesso não é anunciada: a situação é a do que a pessoa vê.
    const status = suggestions.restricted && suggestions.candidates.length === 1 ? 'sugerido' : contact.partyLinkStatus;
    return { restricted: false, id: contact.id, channel: contact.channel, displayName: contact.displayName, status, party: contact.party, suggestions: suggestions.candidates };
  }

  private async opportunities(ctx: ActionContexts, partyId: string | null, linkedIds: string[]): Promise<CustomerPanel['opportunities']> {
    const reach = reachOf(ctx.links, 'sales');
    if (!reach) return RESTRICTED;
    return merge(linkedIds, {
      one: async (id) => (await this.deps.crm.getOpportunity(ctx.crm, id)).opportunity,
      page: async (page) => (partyId ? (await this.deps.crm.listOpportunities(ctx.crm, { partyId, ...reach.owners, page, pageSize: SHOWN + 1 })).items : []),
      visible: async () => true,
      view: ({ id, title, valueCents, status, stageId, expectedCloseDate }) => ({ id, title, valueCents, status, stageId, ...(expectedCloseDate ? { expectedCloseDate } : {}) }),
    });
  }

  private async sales(ctx: ActionContexts, partyId: string | null, linkedIds: string[]): Promise<CustomerPanel['sales']> {
    const reach = reachOf(ctx.links, 'sales');
    if (!reach) return RESTRICTED;
    const { scope } = ctx.links;
    return merge<SalesDocument | SalesDocumentSummary, { id: string } & Omit<Extract<CustomerPanel['sales'], { restricted: false }>['items'][number], 'linked'>>(linkedIds, {
      one: (id) => this.deps.sales.get(scope, id),
      page: async (page) => (partyId ? (await this.deps.sales.list(scope, { partyId, ...reach.owners, page, pageSize: SHOWN + 1 })).items : []),
      visible: async (row) => row.origin !== 'pdv' || this.unitVisible(ctx.links, row.kind, row.id),
      view: ({ id, kind, number, status, issueDate, totals }) => ({ id, kind, number, status, issueDate, totalCents: totals.totalCents }),
    });
  }

  private async charges(ctx: ActionContexts, visibility: ChargeVisibility, partyId: string | null, linkedIds: string[]): Promise<CustomerPanel['charges']> {
    if (!reachOf(ctx.links, 'charges')) return RESTRICTED;
    const { scope } = ctx.links;
    return merge<ChargeView, Omit<Extract<CustomerPanel['charges'], { restricted: false }>['items'][number], 'linked'>>(linkedIds, {
      one: (id) => this.deps.charges.get(ctx.charge, scope, id),
      page: async (page) => (partyId ? (await this.deps.charges.list(scope, { partyId, page, pageSize: SHOWN + 1 }, visibility)).items : []),
      visible: async () => true,
      view: ({ id, installmentId, kind, status, amountCents, dueDate, publicUrl }) => ({ id, installmentId, kind, status, amountCents, dueDate, publicUrl }),
    });
  }

  private async chargeable(who: LinkContext, visibility: ChargeVisibility, partyId: string | null): Promise<CustomerPanel['chargeable']> {
    if (!can(who, 'charges', 'create') || !can(who, 'finance_receivables', 'view')) return RESTRICTED;
    if (!partyId) return { restricted: false, items: [], hasMore: false };
    const live = new Set((await this.deps.charges.list(who.scope, { partyId, status: 'ativa', page: 1, pageSize: 200 }, visibility)).items.map((charge) => charge.installmentId));
    const open = (await this.deps.titles(who, partyId, 200)).filter((title) => title.openCents > 0 && !live.has(title.installmentId));
    return {
      restricted: false, hasMore: open.length > SHOWN,
      items: open.slice(0, SHOWN).map(({ installmentId, documentId, number, installmentsCount, dueDate, openCents }) => ({ installmentId, documentId, number, installmentsCount, dueDate, openCents })),
    };
  }

  private async invoices(ctx: ActionContexts, ownOnly: boolean, partyId: string | null, linkedIds: string[]): Promise<CustomerPanel['invoices']> {
    if (!can(ctx.links, 'fiscal', 'view')) return RESTRICTED;
    const { scope } = ctx.links;
    const owner = ownOnly ? ctx.links.actorId : undefined;
    const { repository, transaction } = this.deps.invoices;
    return merge<FiscalDocumentRow, Omit<Extract<CustomerPanel['invoices'], { restricted: false }>['items'][number], 'linked'>>(linkedIds, {
      one: (id) => transaction(scope, (tx) => repository.findById(tx, scope, id, owner)),
      page: async (page) => (partyId
        ? (await transaction(scope, (tx) => repository.list(tx, scope, { recipientPartyId: partyId, limit: SHOWN + 1, offset: (page - 1) * (SHOWN + 1) }, owner))).rows : []),
      visible: (row) => this.unitVisible(ctx.links, 'nota', row.id),
      view: ({ id, type, status, number, series, createdAt, totals }) => ({ id, type, status, number, series, createdAt, totalCents: totals.documentCents }),
    });
  }

  /** Registro do caixa: vale a unidade de quem pede. O dono vê todas. */
  private async unitVisible(who: LinkContext, kind: ConversationTargetKind, id: string): Promise<boolean> {
    if (who.access.isOwner === true) return true;
    const units = who.businessUnitIds === 'all' ? [] : who.businessUnitIds.map((unit) => unit.toLowerCase());
    const target = await this.deps.store.transaction(who.scope, (tx) => this.deps.store.target(tx, who.scope, kind, id), units);
    return target !== undefined && (!target.pdv || (target.unitId !== undefined && (target.unitId === null || units.includes(target.unitId.toLowerCase()))));
  }
}

/** Primeiro os ligados à conversa (já conferidos pela linha do tempo), do mais novo ao mais antigo; depois os outros do cliente. */
async function merge<Row extends { id: string }, View>(linkedIds: string[], source: {
  one(id: string): Promise<Row | null | undefined>; page(page: number): Promise<Row[]>; visible(row: Row): Promise<boolean>; view(row: Row): View;
}): Promise<{ restricted: false; items: Array<View & Linked>; hasMore: boolean }> {
  const items: Array<View & Linked> = [];
  for (const id of linkedIds.slice(0, SHOWN)) {
    const row = await source.one(id);
    if (row) items.push({ ...source.view(row), linked: true });
  }
  const others: Row[] = [];
  for (let page = 1; page <= MAX_PAGES && others.length <= SHOWN; page += 1) {
    const rows = await source.page(page);
    for (const row of rows) if (!linkedIds.includes(row.id) && await source.visible(row)) others.push(row);
    if (rows.length <= SHOWN) break;
  }
  return { restricted: false, items: [...items, ...others.slice(0, SHOWN).map((row) => ({ ...source.view(row), linked: false }))], hasMore: others.length > SHOWN || linkedIds.length > SHOWN };
}

const can = (who: LinkContext, resource: AccessResource, action: 'view' | 'create') => decideAccess(who.actorId, who.access, { resource, action }).allowed;
const seesParties = (who: LinkContext) => can(who, 'customers', 'view') || can(who, 'suppliers', 'view');

/** Sem `view` → `null`. Só concessões "só os seus" → o filtro pelo dono, feito pela fonte antes da página. */
function reachOf(who: LinkContext, resource: AccessResource): { owners: { ownerIds?: string[] } } | null {
  if (!can(who, resource, 'view')) return null;
  const everything = who.access.isOwner === true || who.access.grants.some((grant) => grant.resource === resource && grant.actions.includes('view') && grant.ownOnly !== true);
  return everything ? { owners: {} } : { owners: { ownerIds: [who.actorId] } };
}
