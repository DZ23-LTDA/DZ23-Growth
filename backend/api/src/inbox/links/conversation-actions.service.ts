import { createHmac, randomUUID } from 'node:crypto';

import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { CrmService, salesQuoteGateway } from '../../crm/crm.service.js';
import { CRM_LIMITS } from '../../crm/crm.types.js';
import { toFiscalDocumentView } from '../../fiscal/issuance/index.js';
import { ChargeError, ChargesService } from '../../payments/charges/index.js';
import { purchaseFingerprint } from '../../purchases/purchase-fingerprint.js';
import { decidePartyView } from '../../routes/parties/party-access.js';
import { SalesService, salesDocumentNotFound } from '../../sales/sales.service.js';
import { InboxError } from '../inbox.types.js';
import { matchContact, phonesOf } from './contact-match.js';
import { AUTO_LINK_ACTOR, LinksService, applyAutoLink } from './links.service.js';

import type { SalesDocument } from '../../../../shared/src/sales.js';
import type { CrmContext, CrmLookups, CrmOpportunityInput, CrmStore } from '../../crm/crm.service.js';
import type { CrmOpportunity } from '../../crm/crm.types.js';
import type { FiscalActorContext, FiscalDocumentV2, FiscalIssuanceBackend } from '../../fiscal/issuance/index.js';
import type { OriginFiscalService, OriginPreviewResult } from '../../fiscal/origins/index.js';
import type { ChargeContext, ChargeView } from '../../payments/charges/index.js';
import type { SalesContext, SalesServiceOptions } from '../../sales/sales.service.js';
import type { InboxScope } from '../inbox.types.js';
import type { ContactState } from './contact-match.js';
import type { ConversationLink, ConversationTargetKind, LinkedConversation, LinksStore } from './links.repository.js';
import type { LinkContext, LinkedContactView } from './links.service.js';

/**
 * F7-B2: da conversa ao negócio. Cada ação chama o serviço que já existe (venda, funil, cobrança, nota) e grava o vínculo com a
 * conversa NA MESMA TRANSAÇÃO do registro: o repositório que o serviço usa é embrulhado, por pedido, só no método que insere.
 * Falhou um, desfaz o outro. Nenhuma regra desses serviços se repete aqui.
 *
 * Um registro por chave, venha o segundo clique da mesma pessoa ou de outra: a chave do vínculo é única na empresa, e quem
 * chega depois espera, desfaz o que fez e devolve o registro de quem chegou antes.
 */
export const CONVERSATION_ACTIONS = ['opportunity', 'quote', 'sale', 'charge', 'invoice'] as const;
export type ActionName = (typeof CONVERSATION_ACTIONS)[number];
export const ACTION_TARGET: Readonly<Record<ActionName, ConversationTargetKind>> = {
  opportunity: 'oportunidade', quote: 'orcamento', sale: 'venda', charge: 'cobranca', invoice: 'nota',
};

export type ActionContexts = { links: LinkContext; sales: SalesContext; crm: CrmContext; charge: ChargeContext; fiscal: FiscalActorContext };
export type SaleActionBody = Omit<Parameters<SalesService['create']>[1], 'kind' | 'idempotencyKey' | 'partyId' | 'origin'>;
export type OpportunityActionBody = Omit<CrmOpportunityInput, 'idempotencyKey' | 'partyId'>;
export type ChargeActionBody = Omit<Parameters<ChargesService['create']>[2], 'idempotencyKey'>;
export type InvoicePreviewBody = { saleId: string; type: string; establishmentId?: string };
export type InvoiceActionBody = InvoicePreviewBody & { previewHash: string };
export type ActionInput<B> = { conversationId: string; key: string; body: B };
export type ActionResult<R> = { result: R; replayed: boolean };

export type ConversationActionsDependencies<Tx> = {
  store: LinksStore<Tx>;
  /** Segredo do servidor de onde sai a chave de cada botão. */
  keySecret: string;
  now?: () => Date;
  sales: SalesServiceOptions<unknown>;
  crm: { store: CrmStore<unknown>; lookups: CrmLookups };
  charges: ConstructorParameters<typeof ChargesService<unknown>>[0];
  /** Cliente do título da parcela, lido no razão; `null` = parcela sem cliente ou inexistente. */
  installmentParty(scope: InboxScope, installmentId: string): Promise<string | null>;
  fiscal: { backend: FiscalIssuanceBackend; serviceFor(backend: FiscalIssuanceBackend): Pick<OriginFiscalService, 'preview' | 'issue'> };
};

type Bind = (tx: unknown, targetId: string) => Promise<void>;
type Opened = { conversation: LinkedConversation; contact: ContactState | undefined; partyId: string | null };
type Work<R> = { needsContact: boolean; create(key: string, opened: Opened, bind: Bind): Promise<ActionResult<R> & { id: string }>; replay(link: ConversationLink): Promise<R> };

const outdated = () => new InboxError('INBOX_ACTION_OUTDATED', 'A conversa mudou desde que você abriu. Atualize e tente de novo.', 409);
const needsContact = () => new InboxError('INBOX_ACTION_NEEDS_CONTACT', 'Confirme o cadastro deste contato antes de continuar.', 409);
const targetNotFound = () => new InboxError('INBOX_LINK_TARGET_NOT_FOUND', 'Registro não encontrado.', 404);

/**
 * A chave de um botão, entregue pelo painel: muda quando a conversa ganha ou perde um registro daquele tipo. Duas pessoas com a
 * mesma tela têm a mesma chave; a tela velha não cria um segundo registro sem querer.
 */
export function actionKey(secret: string, scope: InboxScope, conversationId: string, action: ActionName, links: ReadonlyArray<Pick<ConversationLink, 'id' | 'kind'>>): string {
  const state = links.filter((link) => link.kind === ACTION_TARGET[action]).map((link) => link.id).sort();
  return createHmac('sha256', secret).update(JSON.stringify(['f7-b2', scope.tenantId, scope.companyId, conversationId, action, state])).digest('hex').slice(0, 32);
}

/** Sem ver o atendimento → 403. Conversa de outra empresa, ou de colega para quem só vê as suas → o mesmo 404 da inexistente. */
export async function openConversationToView<Tx>(store: LinksStore<Tx>, tx: Tx, ctx: LinkContext, id: string): Promise<LinkedConversation> {
  const general = decideAccess(ctx.actorId, ctx.access, { resource: 'inbox', action: 'view' });
  if (!general.allowed) throw new AccessDeniedError(general.code, accessDeniedMessage(general.code, { resource: 'inbox', action: 'view' }));
  const conversation = await store.conversation(tx, ctx.scope, id);
  const record = conversation?.assigneeActorId ? { ownerId: conversation.assigneeActorId } : {};
  if (!conversation || !decideAccess(ctx.actorId, ctx.access, { resource: 'inbox', action: 'view', record }).allowed) {
    throw new InboxError('INBOX_CONVERSATION_NOT_FOUND', 'Conversa não encontrada.', 404);
  }
  return conversation;
}

/** O cadastro que libera negócio: ligado (sozinho ou por pessoa), vivo e visível a quem pede. Sugestão nunca. */
export async function usableParty<Tx>(store: LinksStore<Tx>, tx: Tx, ctx: LinkContext, contact: ContactState | undefined): Promise<string | null> {
  if (!contact?.partyId || (contact.partyLinkStatus !== 'automatico' && contact.partyLinkStatus !== 'confirmado')) return null;
  const party = await store.party(tx, ctx.scope, contact.partyId);
  return party && !party.deleted && !party.anonymized && decidePartyView(ctx.actorId, ctx.access, party).allowed ? party.id : null;
}

/**
 * R-F7-25: o vínculo automático vale enquanto o telefone apontar para um cadastro só. Reavaliado a cada uso (painel, confirmação
 * e ação), porque o cadastro muda sem avisar o atendimento. Escolha de pessoa nunca muda aqui. Só trava e grava quando mudou.
 */
export async function reviewContactLink<Tx>(store: LinksStore<Tx>, tx: Tx, scope: InboxScope, contactId: string, now: Date): Promise<ContactState | undefined> {
  const seen = await store.contact(tx, scope, contactId);
  if (!seen || seen.partyLinkStatus === 'confirmado' || seen.partyLinkStatus === 'recusado') return seen;
  if (seen.partyLinkStatus !== 'automatico') {
    if (!(await applyAutoLink(store, tx, seen, { now, dryRun: true })).changed) return seen;
    const locked = await store.contact(tx, scope, contactId, { lock: true });
    if (locked) await applyAutoLink(store, tx, locked, { now, dryRun: false });
    return store.contact(tx, scope, contactId);
  }
  if (!await autoLinkChange(store, tx, seen)) return seen;
  const contact = await store.contact(tx, scope, contactId, { lock: true });
  const match = contact && await autoLinkChange(store, tx, contact);
  if (!contact || !match) return contact;
  const linked = match.status !== 'sem_vinculo';
  await store.updateContact(tx, scope, contact.id, {
    partyId: match.partyId ?? null, partyLinkStatus: match.status, partyLinkedBy: linked ? AUTO_LINK_ACTOR : null, partyLinkedAt: linked ? now : null,
  }, now);
  const conversationId = await store.latestConversationId(tx, scope, contact.id);
  await store.audit(tx, {
    tenantId: scope.tenantId, companyId: scope.companyId, id: randomUUID(), ...(conversationId ? { conversationId } : {}), actorId: AUTO_LINK_ACTOR, action: 'contact.party_matched',
    metadata: {
      contactId: contact.id, fromStatus: contact.partyLinkStatus, toStatus: match.status, candidates: match.candidates.length,
      ...(contact.partyId ? { fromPartyId: contact.partyId } : {}), ...(match.partyId ? { partyId: match.partyId } : {}),
    }, createdAt: now,
  });
  return store.contact(tx, scope, contactId);
}

/** O que o telefone diz hoje, se for diferente do vínculo automático gravado. */
async function autoLinkChange<Tx>(store: LinksStore<Tx>, tx: Tx, contact: ContactState) {
  const phone = phonesOf(contact)[0];
  if (contact.partyLinkStatus !== 'automatico' || !phone) return null;
  const match = await matchContact(store, tx, contact, contact.identities, { trusted: !await store.phoneHeldByOther(tx, contact, contact.channel, phone, contact.id) });
  if (match.status === 'automatico' && match.partyId === contact.partyId) return null;
  if (match.candidates.length > 0 || !contact.partyId) return match;
  // Excluído ou anonimizado, o cadastro perde o telefone: continua ligado, para a conversa dizer a situação dele. Não libera negócio.
  const current = await store.party(tx, contact, contact.partyId);
  return current && (current.deleted || current.anonymized) ? null : match;
}

export class ConversationActionsService<Tx> {
  private readonly links: LinksService<Tx>;

  constructor(private readonly deps: ConversationActionsDependencies<Tx>) {
    if (Buffer.byteLength(deps.keySecret, 'utf8') < 32) throw new Error('INBOX_ACTION_KEY_SECRET_WEAK');
    this.links = new LinksService(deps.store, deps.now ? { now: deps.now } : {});
  }

  /** A pessoa confirma uma sugestão, ou liga a outro cadastro que pode ver. Antes, o vínculo automático é reavaliado. */
  async setContact(ctx: LinkContext, conversationId: string, how: 'confirm' | 'link', partyId: string): Promise<LinkedContactView> {
    await this.open(ctx, conversationId);
    return how === 'confirm' ? this.links.confirmContact(ctx, { conversationId, partyId }) : this.links.linkContact(ctx, { conversationId, partyId });
  }

  /** Recusa a sugestão ou desliga o cadastro. Só quem vê o cadastro mexe nele. */
  async refuseContact(ctx: LinkContext, conversationId: string): Promise<LinkedContactView> {
    await this.open(ctx, conversationId);
    const { contact } = await this.links.timelineFor(ctx, conversationId);
    const suggestions = await this.links.suggestionsFor(ctx, conversationId);
    if (contact?.partyRestricted || (suggestions.restricted && suggestions.candidates.length === 0)) throw new InboxError('INBOX_LINK_PARTY_NOT_FOUND', 'Cadastro não encontrado.', 404);
    return suggestions.status === 'sugerido' || suggestions.status === 'ambiguo' ? this.links.refuseSuggestion(ctx, conversationId) : this.links.unlinkContact(ctx, conversationId);
  }

  opportunity(ctx: ActionContexts, input: ActionInput<OpportunityActionBody>): Promise<ActionResult<CrmOpportunity>> {
    const service = (bind?: Bind) => {
      const { store, lookups } = this.deps.crm;
      const repository = !bind ? store.repository : overriding(store.repository, {
        insertOpportunity: async (...args) => {
          const created = await store.repository.insertOpportunity(...args);
          await bind(args[0], created.id);
          return created;
        },
      });
      return new CrmService<unknown>({
        store: overriding(store, { repository }), lookups, quotes: salesQuoteGateway(new SalesService(this.deps.sales), this.deps.sales.store.repository), ...(this.deps.now ? { now: this.deps.now } : {}),
      });
    };
    return this.run(ctx, 'opportunity', input, {
      needsContact: false,
      create: async (idempotencyKey, { contact, partyId }, bind) => {
        const contactName = input.body.contactName ?? contact?.displayName.slice(0, CRM_LIMITS.maxTitleLength);
        const result = await service(bind).createOpportunity(ctx.crm, { ...input.body, idempotencyKey, ...(partyId ? { partyId } : {}), ...(contactName ? { contactName } : {}) });
        return { result, id: result.id, replayed: false };
      },
      replay: async (link) => (await service().getOpportunity(ctx.crm, link.targetId)).opportunity,
    });
  }

  quote(ctx: ActionContexts, input: ActionInput<SaleActionBody>): Promise<ActionResult<SalesDocument>> {
    return this.salesDocument(ctx, 'quote', 'orcamento', input);
  }

  sale(ctx: ActionContexts, input: ActionInput<SaleActionBody>): Promise<ActionResult<SalesDocument>> {
    return this.salesDocument(ctx, 'sale', 'venda', input);
  }

  charge(ctx: ActionContexts, input: ActionInput<ChargeActionBody>): Promise<ActionResult<ChargeView>> {
    const { scope } = ctx.links;
    const { backend } = this.deps.charges;
    const service = (bind?: Bind) => new ChargesService<unknown>(!bind ? this.deps.charges : {
      ...this.deps.charges,
      backend: overriding(backend, {
        repository: overriding(backend.repository, {
          insert: async (...args) => {
            const outcome = await backend.repository.insert(...args);
            if (outcome === 'inserted') await bind(args[0], args[2].id);
            return outcome;
          },
        }),
      }),
    });
    return this.run(ctx, 'charge', input, {
      needsContact: true,
      create: async (idempotencyKey, { partyId }, bind) => {
        if (await this.deps.installmentParty(scope, input.body.installmentId) !== partyId) throw new ChargeError('FINANCE_INSTALLMENT_NOT_FOUND');
        const { charge, replayed } = await service(bind).create(ctx.charge, scope, { ...input.body, idempotencyKey });
        return { result: charge, id: charge.id, replayed };
      },
      // Quem criou repete pelo próprio serviço, que termina um envio interrompido; o colega só lê.
      replay: async (link) => (link.createdBy === ctx.charge.actorId
        ? (await service().create(ctx.charge, scope, { ...input.body, idempotencyKey: link.idempotencyKey })).charge
        : service().get(ctx.charge, scope, link.targetId)),
    });
  }

  /** A prévia da F4, só para venda do cadastro ligado. Não grava nada. */
  async invoicePreview(ctx: ActionContexts, input: { conversationId: string; body: InvoicePreviewBody }): Promise<OriginPreviewResult> {
    const { opened } = await this.open(ctx.links, input.conversationId);
    if (!opened.partyId) throw needsContact();
    await this.assertSale(ctx, opened.partyId, input.body.saleId);
    const { saleId, ...body } = input.body;
    return this.deps.fiscal.serviceFor(this.deps.fiscal.backend).preview(ctx.fiscal, { kind: 'venda', id: saleId }, body);
  }

  /** A emissão da F4, com a prévia conferida por quem pede; as travas do motor (inclusive a de 2027) são as dele. */
  invoice(ctx: ActionContexts, input: ActionInput<InvoiceActionBody>): Promise<ActionResult<FiscalDocumentV2>> {
    const { backend } = this.deps.fiscal;
    const { saleId, ...body } = input.body;
    const issue = async (idempotencyKey: string, link: Bind) => {
      let linked = false;
      const bind: Bind = async (tx, id) => { await link(tx, id); linked = true; };
      return this.deps.fiscal.serviceFor(overriding(backend, {
        repository: overriding(backend.repository, {
          insertReservation: async (...args) => {
            const inserted = await backend.repository.insertReservation(...args);
            if (inserted) await bind(args[0], args[1].id);
            return inserted;
          },
          // Reenvio da mesma nota (não chegou à autoridade): a linha já existe e só volta a `enviando`. O vínculo entra nesta transação,
          // antes de falar com o emissor: quem clicar enquanto isso acha a chave usada e recebe a mesma nota, não "já emitida".
          applyOutcome: async (...args) => {
            const updated = await backend.repository.applyOutcome(...args);
            if (updated && !linked && args[4].status === 'enviando') await bind(args[0], updated.id);
            return updated;
          },
        }),
      })).issue(ctx.fiscal, { kind: 'venda', id: saleId }, { ...body, idempotencyKey });
    };
    return this.run(ctx, 'invoice', input, {
      needsContact: true,
      create: async (idempotencyKey, { partyId }, bind) => {
        await this.assertSale(ctx, partyId!, saleId);
        const { document, replayed } = await issue(idempotencyKey, bind);
        return { result: document, id: document.id, replayed };
      },
      // Lê a nota, nunca emite: no reenvio com a mesma referência a nota guarda a chave da primeira vez, e pedir a emissão de novo daria "já emitida".
      replay: async (link) => {
        const { scope } = ctx.links;
        const row = await backend.transaction(scope, (tx) => backend.repository.findById(tx, scope, link.targetId, ctx.fiscal.ownOnly ? ctx.fiscal.actorId : undefined));
        if (!row) throw targetNotFound();
        return toFiscalDocumentView(row);
      },
    });
  }

  private salesDocument(ctx: ActionContexts, action: 'quote' | 'sale', kind: 'orcamento' | 'venda', input: ActionInput<SaleActionBody>): Promise<ActionResult<SalesDocument>> {
    const { store } = this.deps.sales;
    return this.run(ctx, action, input, {
      needsContact: true,
      create: async (idempotencyKey, { partyId }, bind) => {
        const repository = overriding(store.repository, {
          create: async (...args) => {
            const created = await store.repository.create(...args);
            await bind(args[0], created.id);
            return created;
          },
        });
        const result = await new SalesService<unknown>({ ...this.deps.sales, store: overriding(store, { repository }) }).create(ctx.sales, { ...input.body, kind, idempotencyKey, partyId: partyId! });
        return { result, id: result.id, replayed: false };
      },
      replay: async (link) => {
        const document = await store.repository.get(ctx.sales.scope, link.targetId);
        if (!document) throw salesDocumentNotFound();
        ctx.sales.authorize(document.ownerId, 'view');
        return document;
      },
    });
  }

  private async run<R>(ctx: ActionContexts, action: ActionName, input: ActionInput<unknown>, work: Work<R>): Promise<ActionResult<R>> {
    const key = `conversa:${input.conversationId}:${action}:${input.key}`;
    const requestHash = purchaseFingerprint({ action, body: input.body });
    const { opened, used, links } = await this.open(ctx.links, input.conversationId, key);
    if (used) return this.replay(ctx.links, used, action, requestHash, work);
    if (work.needsContact && !opened.partyId) throw needsContact();
    if (input.key !== actionKey(this.deps.keySecret, ctx.links.scope, opened.conversation.id, action, links)) throw outdated();

    let bound = false;
    try {
      const { id, ...done } = await work.create(key, opened, async (tx, targetId) => {
        // O serviço abriu esta transação; o vínculo entra nela. `Tx` é o mesmo tipo nos dois lados (banco ou memória).
        await this.bind(tx as Tx, ctx.links, opened, { action, key, targetId, requestHash });
        bound = true;
      });
      if (!bound) await this.ensureLink(ctx.links, opened, { action, key, targetId: id, requestHash });
      return { ...done, replayed: done.replayed || !bound };
    } catch (error) {
      // Depois do vínculo gravado o erro é desta ação (ex.: o provedor recusou). Antes dele, outra pessoa pode ter chegado primeiro.
      const winner = bound ? undefined : await this.deps.store.transaction(ctx.links.scope, (tx) => this.deps.store.linkByKey(tx, ctx.links.scope, key));
      if (!winner) throw error;
      return this.replay(ctx.links, winner, action, requestHash, work);
    }
  }

  /** Abre a conversa e reavalia o contato. A recusa sai fora daqui, para a reavaliação ficar gravada. */
  private open(ctx: LinkContext, conversationId: string, key?: string): Promise<{ opened: Opened; used: ConversationLink | undefined; links: ConversationLink[] }> {
    const { store } = this.deps;
    return store.transaction(ctx.scope, async (tx) => {
      const conversation = await openConversationToView(store, tx, ctx, conversationId);
      const contact = conversation.contactId ? await reviewContactLink(store, tx, ctx.scope, conversation.contactId, this.now()) : undefined;
      // Os vínculos antes da chave: se outra pessoa gravar no meio, a chave aparece como usada, nunca como velha.
      const links = await store.links(tx, ctx.scope, conversation.id);
      const used = key ? await store.linkByKey(tx, ctx.scope, key) : undefined;
      return { opened: { conversation, contact, partyId: await usableParty(store, tx, ctx, contact) }, used, links };
    });
  }

  private async replay<R>(ctx: LinkContext, link: ConversationLink, action: ActionName, requestHash: string, work: Work<R>): Promise<ActionResult<R>> {
    const created = await this.deps.store.transaction(ctx.scope, async (tx) => (await this.deps.store.events(tx, ctx.scope, link.conversationId, ['conversation.link_created'], 1000))
      .find((event) => event.metadata.linkId === link.id));
    const saved = created?.metadata.requestHash;
    if (link.kind !== ACTION_TARGET[action] || (saved !== undefined && saved !== requestHash)) {
      throw new InboxError('INBOX_IDEMPOTENCY_CONFLICT', 'Esta ação já foi feita com outros dados. Atualize a conversa.', 409);
    }
    try {
      return { result: await work.replay(link), replayed: true };
    } catch (error) {
      // O registro é de um colega que quem pede não vê: diz só que a conversa mudou.
      const status = (error as { statusCode?: unknown }).statusCode;
      throw status === 403 || status === 404 ? outdated() : error;
    }
  }

  /** Na transação do registro. O contato é relido sem trava: trocar o cadastro depois não muda o negócio feito. */
  private async bind(tx: Tx, ctx: LinkContext, opened: Opened, input: { action: ActionName; key: string; targetId: string; requestHash: string }): Promise<void> {
    const { store } = this.deps;
    if (opened.partyId) {
      const contact = await store.contact(tx, ctx.scope, opened.contact!.id);
      if (contact?.partyId !== opened.partyId) throw outdated();
    }
    const now = this.now();
    const kind = ACTION_TARGET[input.action];
    // Já ligado por outra chave (nota reenviada na mesma linha): o vínculo é trocado. Sem isso a chave do botão não andaria e o
    // próximo reenvio seria tomado por repetição.
    const old = (await store.links(tx, ctx.scope, opened.conversation.id)).find((link) => !link.unlinkedAt && link.kind === kind && link.targetId === input.targetId);
    if (old) await store.closeLink(tx, ctx.scope, old.id, { at: now, actorId: ctx.actorId });
    const link = await store.insertLink(tx, ctx.scope, {
      id: randomUUID(), conversationId: opened.conversation.id, kind, targetId: input.targetId, idempotencyKey: input.key, createdAt: now, createdBy: ctx.actorId, unlinkedAt: null, unlinkedBy: null,
    });
    if (!link) throw outdated();
    await store.audit(tx, {
      tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId, id: randomUUID(), conversationId: opened.conversation.id, actorId: ctx.actorId,
      action: 'conversation.link_created', metadata: { linkId: link.id, kind, targetId: input.targetId, requestHash: input.requestHash }, createdAt: now,
    });
  }

  /** O serviço devolveu um registro que já existia (repetição): ele ganha o vínculo aqui. */
  private ensureLink(ctx: LinkContext, opened: Opened, input: { action: ActionName; key: string; targetId: string; requestHash: string }): Promise<void> {
    const { store } = this.deps;
    return store.transaction(ctx.scope, async (tx) => {
      const used = await store.linkByKey(tx, ctx.scope, input.key);
      if (used) {
        if (used.targetId !== input.targetId) throw outdated();
        return;
      }
      await this.bind(tx, ctx, { ...opened, partyId: null }, input);
    });
  }

  /** Inexistente, de outro cliente ou de colega (para quem só vê os seus) → a mesma resposta. */
  private async assertSale(ctx: ActionContexts, partyId: string, saleId: string): Promise<void> {
    const sale = await this.deps.sales.store.repository.get(ctx.sales.scope, saleId);
    if (!sale || sale.kind !== 'venda' || sale.partyId !== partyId || (ctx.fiscal.ownOnly && sale.ownerId !== ctx.fiscal.actorId)) throw targetNotFound();
    if (sale.origin !== 'pdv' || ctx.links.access.isOwner === true) return;
    const units = ctx.links.businessUnitIds === 'all' ? [] : ctx.links.businessUnitIds.map((id) => id.toLowerCase());
    const target = await this.deps.store.transaction(ctx.links.scope, (tx) => this.deps.store.target(tx, ctx.links.scope, 'venda', sale.id), units);
    if (!target || target.unitId === undefined || (target.unitId !== null && !units.includes(target.unitId.toLowerCase()))) throw targetNotFound();
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
}

/** O mesmo objeto com alguns membros trocados; os demais continuam ligados ao original. */
function overriding<T extends object>(target: T, patch: Partial<T>): T {
  return new Proxy({} as T, {
    get: (_empty, name) => {
      if (Object.hasOwn(patch, name)) return Reflect.get(patch, name);
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    has: (_empty, name) => name in target,
  });
}
