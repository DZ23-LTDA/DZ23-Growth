import { randomUUID } from 'node:crypto';

import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { installmentVisible } from '../../finance/ledger/title-visibility.js';
import { decidePartyView, maskPartyCpf } from '../../routes/parties/party-access.js';
import { decideSalesRecord } from '../../sales/sales-access.js';
import { InboxError } from '../inbox.types.js';
import { matchContact, phonesOf } from './contact-match.js';
import { CONVERSATION_TARGET_KINDS } from './links.repository.js';

import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { PartyDocument } from '../../parties/index.js';
import type { InboxChannel, InboxScope } from '../inbox.types.js';
import type { ContactMatch, ContactState, PartyLinkStatus, PhoneMatch } from './contact-match.js';
import type { ConversationLink, ConversationTarget, ConversationTargetKind, LinkedConversation, LinkedParty, LinksStore } from './links.repository.js';

/**
 * F7-A1: vínculos do atendimento. Não conhece HTTP: a rota (B2) monta o `LinkContext` com o acesso lido na hora.
 *
 * R-F7-03: enquanto a dúvida não é resolvida por uma pessoa, só `suggestionsFor` traz dado de cadastro — nome e documento
 * mascarado — e só dos cadastros que quem pede já pode ver. As demais respostas trazem a situação e nada mais.
 */
export type LinkContext = {
  scope: InboxScope;
  actorId: string;
  access: EffectiveAccess;
  /** Unidades de quem pede. Só o dono vê todas; lista vazia = só o que não tem unidade. */
  businessUnitIds: readonly string[] | 'all';
};
export type LinkedPartyView = { partyId: string; name: string | null; state: 'ativo' | 'arquivado' | 'anonimizado' | 'excluido' };
export type LinkedContactView = {
  id: string; channel: InboxChannel; displayName: string; partyLinkStatus: PartyLinkStatus;
  party: LinkedPartyView | null;
  /** Há cadastro ligado, mas quem pede não pode vê-lo. */
  partyRestricted: boolean;
};
export type SuggestionsView = {
  status: PartyLinkStatus;
  /** Há sugestão que quem pede não pode ver. */
  restricted: boolean;
  candidates: Array<{ partyId: string; name: string; documentMasked: string | null; match: PhoneMatch }>;
};
export type ConversationLinkView = Pick<ConversationLink, 'id' | 'kind' | 'targetId' | 'createdAt' | 'createdBy'>;
export type ConversationTimeline = {
  contact: LinkedContactView | null;
  links: ConversationLinkView[];
  events: Array<{ at: Date; action: string; actorId: string; kind?: ConversationTargetKind; targetId?: string }>;
  /** Algum vínculo ficou de fora pelo acesso de quem pede. */
  partial: boolean;
};
export type LinkConversationInput = { conversationId: string; kind: ConversationTargetKind; targetId: string; idempotencyKey: string };

export const AUTO_LINK_ACTOR = 'sistema:vinculo-contato';
const TIMELINE_ACTIONS = ['contact.party_matched', 'contact.party_confirmed', 'contact.party_refused', 'contact.party_unlinked', 'contact.merged',
  'contact.phone_released', 'contact.identity_review', 'conversation.link_created', 'conversation.link_removed'];
const UNDECIDED: readonly PartyLinkStatus[] = ['sem_vinculo', 'sugerido', 'ambiguo'];

export class LinksService<Tx> {
  constructor(private readonly store: LinksStore<Tx>, private readonly options: { now?: () => Date } = {}) {}

  /** Casamento automático (C1 e ligação inicial). Vínculo decidido, por máquina ou por pessoa, não é reavaliado. */
  autoLinkContact(scope: InboxScope, contactId: string): Promise<{ status: PartyLinkStatus; changed: boolean }> {
    return this.store.transaction(scope, async (tx) => {
      const contact = await this.store.contact(tx, scope, contactId, { lock: true });
      if (!contact) throw new InboxError('INBOX_LINK_CONTACT_NOT_FOUND', 'Contato não encontrado.', 404);
      return applyAutoLink(this.store, tx, contact, { now: this.now(), dryRun: false });
    });
  }

  suggestionsFor(ctx: LinkContext, conversationId: string): Promise<SuggestionsView> {
    return this.run(ctx, async (tx) => {
      const { contact } = await this.openContact(tx, ctx, conversationId, 'view');
      if (contact.partyLinkStatus !== 'sugerido' && contact.partyLinkStatus !== 'ambiguo') return { status: contact.partyLinkStatus, restricted: false, candidates: [] };
      const { candidates } = await matchOf(this.store, tx, contact);
      const visible = candidates.filter((candidate) => decidePartyView(ctx.actorId, ctx.access, candidate).allowed);
      return {
        status: contact.partyLinkStatus, restricted: visible.length < candidates.length,
        candidates: visible.map(({ partyId, name, document, match }) => ({ partyId, name, documentMasked: maskDocument(document), match })),
      };
    });
  }

  /** A pessoa escolhe uma das sugestões. */
  confirmContact(ctx: LinkContext, input: { conversationId: string; partyId: string }): Promise<LinkedContactView> {
    return this.run(ctx, async (tx) => {
      const { conversation, contact } = await this.openContact(tx, ctx, input.conversationId, 'edit');
      const party = await this.visibleParty(tx, ctx, input.partyId);
      if (contact.partyLinkStatus === 'confirmado' && contact.partyId === party.id) return this.contactView(tx, ctx, contact);
      assertSuggestion(contact);
      const { candidates } = await matchOf(this.store, tx, contact);
      if (!candidates.some((candidate) => candidate.partyId === party.id)) {
        throw new InboxError('INBOX_LINK_SUGGESTION_STALE', 'Esta sugestão mudou. Atualize a conversa e escolha de novo.', 409);
      }
      return this.setParty(tx, ctx, conversation, contact, party.id);
    });
  }

  /** A pessoa liga o contato a qualquer cadastro que pode ver, com ou sem sugestão. */
  linkContact(ctx: LinkContext, input: { conversationId: string; partyId: string }): Promise<LinkedContactView> {
    return this.run(ctx, async (tx) => {
      const { conversation, contact } = await this.openContact(tx, ctx, input.conversationId, 'edit');
      const party = await this.visibleParty(tx, ctx, input.partyId);
      if (contact.partyLinkStatus === 'confirmado' && contact.partyId === party.id) return this.contactView(tx, ctx, contact);
      return this.setParty(tx, ctx, conversation, contact, party.id);
    });
  }

  refuseSuggestion(ctx: LinkContext, conversationId: string): Promise<LinkedContactView> {
    return this.run(ctx, async (tx) => {
      const { conversation, contact } = await this.openContact(tx, ctx, conversationId, 'edit');
      assertSuggestion(contact);
      return this.setRefused(tx, ctx, conversation, contact, 'contact.party_refused');
    });
  }

  /** Desliga do cadastro. Fica `recusado`: o casamento automático não religa. */
  unlinkContact(ctx: LinkContext, conversationId: string): Promise<LinkedContactView> {
    return this.run(ctx, async (tx) => {
      const { conversation, contact } = await this.openContact(tx, ctx, conversationId, 'edit');
      if (!contact.partyId) return this.contactView(tx, ctx, contact);
      return this.setRefused(tx, ctx, conversation, contact, 'contact.party_unlinked');
    });
  }

  linkConversation(ctx: LinkContext, input: LinkConversationInput): Promise<ConversationLinkView> {
    return this.run(ctx, (tx) => this.linkConversationIn(tx, ctx, input));
  }

  /** O mesmo, na transação de quem cria o alvo (aberta com `store.transaction` e as unidades de quem pede). */
  async linkConversationIn(tx: Tx, ctx: LinkContext, input: LinkConversationInput): Promise<ConversationLinkView> {
    const idempotencyKey = input.idempotencyKey.trim();
    if (idempotencyKey.length < 8 || idempotencyKey.length > 300) throw new InboxError('INBOX_LINK_KEY_INVALID', 'A chave de idempotência precisa ter de 8 a 300 caracteres.', 400);
    const conversation = await this.openConversation(tx, ctx, input.conversationId, 'edit');
    const target = CONVERSATION_TARGET_KINDS.includes(input.kind) ? await this.store.target(tx, ctx.scope, input.kind, input.targetId) : undefined;
    if (!target || !targetVisible(ctx, target)) throw new InboxError('INBOX_LINK_TARGET_NOT_FOUND', 'Registro não encontrado.', 404);
    const sameTarget = (link: ConversationLink) => link.conversationId === conversation.id && link.kind === target.kind && link.targetId === target.id;
    const byKey = async () => {
      const used = await this.store.linkByKey(tx, ctx.scope, idempotencyKey);
      if (used && !sameTarget(used)) throw new InboxError('INBOX_IDEMPOTENCY_CONFLICT', 'Esta chave de idempotência já foi usada em outro vínculo.', 409);
      return used;
    };
    const used = await byKey();
    if (used) return linkView(used);
    const now = this.now();
    const created = await this.store.insertLink(tx, ctx.scope, {
      id: randomUUID(), conversationId: conversation.id, kind: target.kind, targetId: target.id, idempotencyKey, createdAt: now, createdBy: ctx.actorId, unlinkedAt: null, unlinkedBy: null,
    });
    if (!created) {
      const winner = await byKey() ?? (await this.store.links(tx, ctx.scope, conversation.id)).find((link) => !link.unlinkedAt && sameTarget(link));
      if (!winner) throw new InboxError('INBOX_LINK_CONFLICT', 'O vínculo mudou ao mesmo tempo. Tente de novo.', 409);
      return linkView(winner);
    }
    await this.audit(tx, ctx, conversation.id, 'conversation.link_created', { linkId: created.id, kind: created.kind, targetId: created.targetId }, now);
    return linkView(created);
  }

  /**
   * PONTOS-W2: a oportunidade desta conversa, escolhida entre as que já existem. É uma só: escolher troca, `null` tira. O vínculo
   * antigo fica guardado e na trilha. A que quem pede não pode ver não é tirada nem anunciada.
   */
  chooseOpportunity(ctx: LinkContext, input: { conversationId: string; opportunityId: string | null }): Promise<{ opportunityId: string | null }> {
    return this.run(ctx, async (tx) => {
      const conversation = await this.openConversation(tx, ctx, input.conversationId, 'edit', { lock: true });
      const visible = async (id: string) => {
        const target = await this.store.target(tx, ctx.scope, 'oportunidade', id);
        return target && targetVisible(ctx, target) ? target.id : undefined;
      };
      const chosen = input.opportunityId === null ? null : await visible(input.opportunityId);
      if (chosen === undefined) throw new InboxError('INBOX_LINK_TARGET_NOT_FOUND', 'Registro não encontrado.', 404);
      const active = (await this.store.links(tx, ctx.scope, conversation.id)).filter((link) => link.kind === 'oportunidade' && !link.unlinkedAt);
      const now = this.now();
      for (const link of active) {
        if (link.targetId === chosen || !await visible(link.targetId)) continue;
        if (await this.store.closeLink(tx, ctx.scope, link.id, { at: now, actorId: ctx.actorId })) {
          await this.audit(tx, ctx, conversation.id, 'conversation.link_removed', { linkId: link.id, kind: link.kind, targetId: link.targetId }, now);
        }
      }
      if (chosen !== null && !active.some((link) => link.targetId === chosen)) {
        const id = randomUUID();
        const created = await this.store.insertLink(tx, ctx.scope, {
          id, conversationId: conversation.id, kind: 'oportunidade', targetId: chosen, idempotencyKey: `escolha:${id}`, createdAt: now, createdBy: ctx.actorId, unlinkedAt: null, unlinkedBy: null,
        });
        if (!created) throw new InboxError('INBOX_LINK_CONFLICT', 'O vínculo mudou ao mesmo tempo. Tente de novo.', 409);
        await this.audit(tx, ctx, conversation.id, 'conversation.link_created', { linkId: id, kind: 'oportunidade', targetId: chosen }, now);
      }
      return { opportunityId: chosen };
    });
  }

  unlinkConversation(ctx: LinkContext, input: { conversationId: string; linkId: string }): Promise<void> {
    return this.run(ctx, async (tx) => {
      const conversation = await this.openConversation(tx, ctx, input.conversationId, 'edit');
      const link = (await this.store.links(tx, ctx.scope, conversation.id)).find((row) => row.id === input.linkId);
      const target = link && await this.store.target(tx, ctx.scope, link.kind, link.targetId);
      if (!link || !target || !targetVisible(ctx, target)) throw new InboxError('INBOX_LINK_NOT_FOUND', 'Vínculo não encontrado.', 404);
      const now = this.now();
      if (await this.store.closeLink(tx, ctx.scope, link.id, { at: now, actorId: ctx.actorId })) {
        await this.audit(tx, ctx, conversation.id, 'conversation.link_removed', { linkId: link.id, kind: link.kind, targetId: link.targetId }, now);
      }
    });
  }

  timelineFor(ctx: LinkContext, conversationId: string): Promise<ConversationTimeline> {
    return this.run(ctx, async (tx) => {
      const conversation = await this.openConversation(tx, ctx, conversationId, 'view');
      const contact = conversation.contactId ? await this.store.contact(tx, ctx.scope, conversation.contactId) : undefined;
      const all = await this.store.links(tx, ctx.scope, conversation.id);
      const visible = new Set<string>();
      for (const link of all) {
        const target = await this.store.target(tx, ctx.scope, link.kind, link.targetId);
        if (target && targetVisible(ctx, target)) visible.add(link.id);
      }
      const active = all.filter((link) => !link.unlinkedAt);
      const events = (await this.store.events(tx, ctx.scope, conversation.id, TIMELINE_ACTIONS, 100)).flatMap((event) => {
        const link = all.find((row) => row.id === event.metadata.linkId);
        if (event.action.startsWith('conversation.') && (!link || !visible.has(link.id))) return [];
        return [{ at: event.createdAt, action: event.action, actorId: event.actorId, ...(link ? { kind: link.kind, targetId: link.targetId } : {}) }];
      });
      return {
        contact: contact ? await this.contactView(tx, ctx, contact) : null,
        links: active.filter((link) => visible.has(link.id)).map(linkView), events,
        partial: active.some((link) => !visible.has(link.id)),
      };
    });
  }

  private now() {
    return this.options.now?.() ?? new Date();
  }

  private run<T>(ctx: LinkContext, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.store.transaction(ctx.scope, work, unitsOf(ctx));
  }

  /** Sem a ação em conversas → 403, antes de ler. Conversa que a pessoa não vê → o mesmo 404 da inexistente. */
  private async openConversation(tx: Tx, ctx: LinkContext, id: string, action: 'view' | 'edit', options: { lock?: boolean } = {}): Promise<LinkedConversation> {
    const decide = (wanted: 'view' | 'edit', record?: { ownerId?: string }) => decideAccess(ctx.actorId, ctx.access, { resource: 'inbox', action: wanted, ...(record ? { record } : {}) });
    const deny = (code: 'ACCESS_ACTION_DENIED' | 'ACCESS_OWN_ONLY' | 'ACCESS_SCOPE_DENIED') => new AccessDeniedError(code, accessDeniedMessage(code, { resource: 'inbox', action }));
    const general = decide(action);
    if (!general.allowed) throw deny(general.code);
    const conversation = await this.store.conversation(tx, ctx.scope, id, options);
    const record = conversation?.assigneeActorId ? { ownerId: conversation.assigneeActorId } : {};
    if (!conversation || !decide('view', record).allowed) throw new InboxError('INBOX_CONVERSATION_NOT_FOUND', 'Conversa não encontrada.', 404);
    const exact = decide(action, record);
    if (!exact.allowed) throw deny(exact.code);
    return conversation;
  }

  private async openContact(tx: Tx, ctx: LinkContext, conversationId: string, action: 'view' | 'edit'): Promise<{ conversation: LinkedConversation; contact: ContactState }> {
    const conversation = await this.openConversation(tx, ctx, conversationId, action);
    const contact = conversation.contactId ? await this.store.contact(tx, ctx.scope, conversation.contactId, { lock: action === 'edit' }) : undefined;
    if (!contact) throw new InboxError('INBOX_LINK_CONTACT_MISSING', 'Esta conversa não tem contato do canal para ligar ao cadastro.', 409);
    return { conversation, contact };
  }

  private async visibleParty(tx: Tx, ctx: LinkContext, partyId: string): Promise<LinkedParty> {
    const party = await this.store.party(tx, ctx.scope, partyId);
    if (!party || party.deleted || party.anonymized || !decidePartyView(ctx.actorId, ctx.access, party).allowed) throw new InboxError('INBOX_LINK_PARTY_NOT_FOUND', 'Cadastro não encontrado.', 404);
    return party;
  }

  private async setParty(tx: Tx, ctx: LinkContext, conversation: LinkedConversation, contact: ContactState, partyId: string): Promise<LinkedContactView> {
    const now = this.now();
    const link = { partyId, partyLinkStatus: 'confirmado' as const, partyLinkedBy: ctx.actorId, partyLinkedAt: now };
    await this.store.updateContact(tx, ctx.scope, contact.id, link, now);
    await this.audit(tx, ctx, conversation.id, 'contact.party_confirmed', {
      contactId: contact.id, partyId, fromStatus: contact.partyLinkStatus, ...(contact.partyId ? { fromPartyId: contact.partyId } : {}),
    }, now);
    return this.contactView(tx, ctx, { ...contact, ...link });
  }

  private async setRefused(tx: Tx, ctx: LinkContext, conversation: LinkedConversation, contact: ContactState, action: 'contact.party_refused' | 'contact.party_unlinked'): Promise<LinkedContactView> {
    const now = this.now();
    const link = { partyId: null, partyLinkStatus: 'recusado' as const, partyLinkedBy: ctx.actorId, partyLinkedAt: now };
    await this.store.updateContact(tx, ctx.scope, contact.id, link, now);
    await this.audit(tx, ctx, conversation.id, action, { contactId: contact.id, fromStatus: contact.partyLinkStatus, ...(contact.partyId ? { fromPartyId: contact.partyId } : {}) }, now);
    return this.contactView(tx, ctx, { ...contact, ...link });
  }

  /** O cadastro anonimizado, arquivado ou excluído continua ligado: a conversa abre e diz a situação. */
  private async contactView(tx: Tx, ctx: LinkContext, contact: ContactState): Promise<LinkedContactView> {
    const party = contact.partyId ? await this.store.party(tx, ctx.scope, contact.partyId) : undefined;
    const allowed = party !== undefined && decidePartyView(ctx.actorId, ctx.access, party).allowed;
    return {
      id: contact.id, channel: contact.channel, displayName: contact.displayName, partyLinkStatus: contact.partyLinkStatus,
      party: party && allowed ? { partyId: party.id, name: party.deleted ? null : party.name, state: party.deleted ? 'excluido' : party.anonymized ? 'anonimizado' : party.active ? 'ativo' : 'arquivado' } : null,
      partyRestricted: contact.partyId !== null && !allowed,
    };
  }

  private audit(tx: Tx, ctx: LinkContext, conversationId: string, action: string, metadata: Record<string, unknown>, at: Date) {
    return this.store.audit(tx, { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId, id: randomUUID(), conversationId, actorId: ctx.actorId, action, metadata, createdAt: at });
  }
}

/** Candidatos de agora. No chat do site o telefone é digitado por quem escreve; e número que já foi de outro contato pode ter outro dono: só sugerem. */
async function matchOf<Tx>(store: LinksStore<Tx>, tx: Tx, contact: ContactState): Promise<ContactMatch> {
  if (contact.channel === 'web_chat') {
    const typed = contact.phone?.replace(/\D/gu, '') ?? '';
    const value = contact.phone?.trim().startsWith('+') || typed.length > 11 ? typed : `55${typed}`;
    return matchContact(store, tx, contact, typed ? [{ kind: 'telefone', value }] : [], { trusted: false });
  }
  const phone = phonesOf(contact)[0];
  return matchContact(store, tx, contact, contact.identities, { trusted: phone !== undefined && !await store.phoneHeldByOther(tx, contact, contact.channel, phone, contact.id) });
}

export async function applyAutoLink<Tx>(store: LinksStore<Tx>, tx: Tx, contact: ContactState, options: { now: Date; dryRun: boolean }): Promise<{ status: PartyLinkStatus; changed: boolean }> {
  if (!UNDECIDED.includes(contact.partyLinkStatus)) return { status: contact.partyLinkStatus, changed: false };
  const match = await matchOf(store, tx, contact);
  if (match.status === contact.partyLinkStatus) return { status: match.status, changed: false };
  if (!options.dryRun) {
    const linked = match.status !== 'sem_vinculo';
    await store.updateContact(tx, contact, contact.id, {
      partyId: match.partyId ?? null, partyLinkStatus: match.status, partyLinkedBy: linked ? AUTO_LINK_ACTOR : null, partyLinkedAt: linked ? options.now : null,
    }, options.now);
    const conversationId = await store.latestConversationId(tx, contact, contact.id);
    await store.audit(tx, {
      tenantId: contact.tenantId, companyId: contact.companyId, id: randomUUID(), ...(conversationId ? { conversationId } : {}), actorId: AUTO_LINK_ACTOR, action: 'contact.party_matched',
      metadata: { contactId: contact.id, fromStatus: contact.partyLinkStatus, toStatus: match.status, candidates: match.candidates.length, ...(match.partyId ? { partyId: match.partyId } : {}) }, createdAt: options.now,
    });
  }
  return { status: match.status, changed: true };
}

function assertSuggestion(contact: ContactState): void {
  if (contact.partyLinkStatus !== 'sugerido' && contact.partyLinkStatus !== 'ambiguo') {
    throw new InboxError('INBOX_LINK_NO_SUGGESTION', 'Este contato não tem sugestão de cadastro para confirmar ou recusar.', 409);
  }
}

/** `'all'` de quem não é dono vale lista vazia (falha fechada). O dono não depende da lista: `targetVisible` o libera. */
function unitsOf(ctx: LinkContext): string[] {
  return Array.isArray(ctx.businessUnitIds) ? ctx.businessUnitIds.filter((id): id is string => typeof id === 'string').map((id) => id.toLowerCase()) : [];
}

/** O acesso da fonte: o mesmo da rota de cada registro, mais a unidade do caixa. */
function targetVisible(ctx: LinkContext, target: ConversationTarget): boolean {
  if (ctx.access.isOwner === true) return true;
  if (target.pdv && (target.unitId === undefined || (target.unitId !== null && !unitsOf(ctx).includes(target.unitId.toLowerCase())))) return false;
  if (target.kind === 'nota') return decideAccess(ctx.actorId, ctx.access, { resource: 'fiscal', action: 'view', record: target.ownerId ? { ownerId: target.ownerId } : {} }).allowed;
  if (!target.ownerId) return false;
  if (target.kind !== 'cobranca') return decideSalesRecord(ctx.actorId, ctx.access, target.ownerId, 'view').allowed;
  if (!decideAccess(ctx.actorId, ctx.access, { resource: 'charges', action: 'view', record: { ownerId: target.ownerId } }).allowed) return false;
  const ids = (value: unknown): readonly string[] | 'all' => (value === 'all' ? 'all' : Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string').map((id) => id.toLowerCase()) : []);
  return installmentVisible({ ownerId: target.ownerId, expectedBankAccountId: target.bankAccountId }, target.costCenterIds.map((costCenterId) => ({ costCenterId })),
    { costCenterIds: ids(ctx.access.scopes?.costCenterIds), bankAccountIds: ids(ctx.access.scopes?.bankAccountIds) });
}

const linkView = ({ id, kind, targetId, createdAt, createdBy }: ConversationLink): ConversationLinkView => ({ id, kind, targetId, createdAt, createdBy });

/** CPF sempre mascarado, até para quem edita o cadastro: aqui basta diferenciar. CNPJ não é dado pessoal. */
function maskDocument(document: PartyDocument | null): string | null {
  if (!document) return null;
  return document.kind === 'cpf' ? maskPartyCpf(document.value) : document.value;
}
