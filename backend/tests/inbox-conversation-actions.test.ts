import { afterEach, describe, expect, it, vi } from 'vitest';

import { CrmService, inMemoryCrmStore, salesQuoteGateway } from '../api/src/crm/crm.service.js';
import { FiscalIssuanceService } from '../api/src/fiscal/issuance/index.js';
import { OriginFiscalService } from '../api/src/fiscal/origins/index.js';
import { ConversationActionsService, actionKey, reviewContactLink } from '../api/src/inbox/links/conversation-actions.service.js';
import { CustomerPanelService } from '../api/src/inbox/links/customer-panel.service.js';
import { InMemoryLinksStore, LinksService, derivedIdentities } from '../api/src/inbox/links/index.js';
import { ChargesService, InMemoryChargesRepository } from '../api/src/payments/charges/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { idempotentSalesId } from '../api/src/sales/sales.service.js';
import { authorizedOutcome, outcome, syntheticRequestVault } from './helpers/fiscal-issuance-fakes.js';
import { CHARGES_SECRET, FakePaymentProvider, chargeInstallment, fakePaymentRouter } from './helpers/charges-fixtures.js';
import { NFE_RULE, NOW, TODAY, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { SalesService, SalesServiceOptions } from '../api/src/sales/sales.service.js';
import type { CrmStore } from '../api/src/crm/crm.service.js';
import type { ActionContexts, ActionName } from '../api/src/inbox/links/conversation-actions.service.js';
import type { ContactState, PartyLinkStatus } from '../api/src/inbox/links/index.js';

/* F7-B2 (REQ-F7-005, 014 e 056): da conversa ao negócio, em memória. Dados SINTETICOS; nenhum provedor real. */
const COMPANY = { tenantId: '7f1c0000-0000-4000-8000-000000000001', companyId: '7f1c0000-0000-4000-8000-0000000000a1' };
const CONVERSATION = '7f1c0000-0000-4000-8000-0000000000c1';
const CONTACT = '7f1c0000-0000-4000-8000-0000000000d1';
const OTHER_PARTY = '7f1c0000-0000-4000-8000-0000000000e2';
const PARCELA = '22222222-2222-4222-8222-222222222222';
const PHONE = '5511987654321';
const SECRET = 'segredo-de-teste-com-mais-de-32-bytes!!';
const FULL: EffectiveAccess = { profileId: 'p', profileName: 'SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

afterEach(() => vi.restoreAllMocks());

async function montar(status: PartyLinkStatus = 'confirmado') {
  const h = await salesFiscalHarness(COMPANY);
  const store = new InMemoryLinksStore();
  const partyRow = (id: string, over: Partial<InMemoryLinksStore['parties'][number]> = {}) => {
    store.parties.push({ ...COMPANY, id, name: 'Cliente SINTETICO', roles: ['customer'], ownerId: 'user-dono', active: true, anonymized: false, deleted: false, phones: [PHONE], document: null, ...over });
  };
  partyRow(h.cliente.id);
  const contact: Omit<ContactState, 'identities'> & { mergedIntoId: null } = {
    ...COMPANY, id: CONTACT, channel: 'meta_whatsapp', externalId: PHONE, displayName: 'Pessoa SINTETICA', phone: PHONE,
    partyId: status === 'confirmado' || status === 'automatico' ? h.cliente.id : null, partyLinkStatus: status, partyLinkedBy: null, partyLinkedAt: null,
    createdAt: new Date(NOW), mergedIntoId: null,
  };
  store.contacts.push(contact);
  store.conversations.push({ ...COMPANY, id: CONVERSATION, contactId: CONTACT, assigneeActorId: null, channel: 'meta_whatsapp', providerConversationId: PHONE, updatedAt: new Date(NOW) });

  const provider = new FakePaymentProvider();
  const charges = new InMemoryChargesRepository({ now: () => new Date(NOW) });
  charges.seedCompany(COMPANY, 'Empresa SINTETICA');
  charges.seedInstallment(COMPANY, { ...chargeInstallment({ installmentId: PARCELA, ownerId: 'user-dono', amountCents: 9980, dueDate: '2026-12-30' }), partyId: h.cliente.id });
  // Uma transação por vez: o desfazer da memória é um retrato inteiro.
  let queue: Promise<unknown> = Promise.resolve();
  const inQueue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(() => charges.atomically(work));
    queue = run.catch(() => undefined);
    return run;
  };
  const installmentParty = vi.fn(async (_scope: unknown, id: string) => (id === PARCELA ? h.cliente.id : null));
  // O alvo de cada vínculo lido de onde ele mora, como a consulta do banco faz.
  store.target = async (_tx, _scope, kind, id) => {
    const at = (ownerId: string | null, pdv = false) => ({ ...COMPANY, kind, id, ownerId, pdv, unitId: null, costCenterIds: [], bankAccountId: null });
    if (kind === 'cobranca') return charges.all().some((row) => row.id === id) ? at('user-dono') : undefined;
    if (kind === 'nota') {
      const row = await h.fiscal.transaction(COMPANY, (tx) => h.fiscal.repository.findById(tx, COMPANY, id));
      return row ? at(row.originOwnerId) : undefined;
    }
    if (kind === 'oportunidade') return at((await crmStore.repository.getOpportunity(COMPANY, id))?.ownerId ?? null);
    const row = await h.salesRepository.get(COMPANY, id);
    return row ? at(row.ownerId, row.origin === 'pdv') : undefined;
  };
  const crmStore = inMemoryCrmStore();
  const lookups = { parties: h.parties, catalog: h.catalog, pricing: new InMemoryPricingRepository() };
  const service = new ConversationActionsService({
    store, keySecret: SECRET, now: () => new Date(NOW),
    sales: {
      store: h.store, lookups, receivables: new RecordingReceivablesPort(COMPANY), commissions: new RecordingCommissionsPort(), inventory: new RecordingInventoryPort(), today: () => TODAY,
    } as SalesServiceOptions<unknown>,
    crm: { store: crmStore as CrmStore<unknown>, lookups },
    charges: {
      backend: { repository: charges, publicScope: charges, transaction: (_scope, work) => inQueue(() => work(undefined)) }, router: fakePaymentRouter(provider),
      tokenSecret: CHARGES_SECRET, publicBaseUrl: 'https://app.dz23.test', now: () => new Date(NOW),
    },
    installmentParty,
    fiscal: {
      backend: h.fiscal,
      serviceFor: (backend) => new OriginFiscalService({
        backend, origins: h.origins, drafts: h.drafts, preview: h.preview, links: h.links,
        issuance: new FiscalIssuanceService({ backend, origins: h.origins, composer: h.issuanceComposer, calculations: h.calculationSink, providers: h.providers, quota: h.quota, clock: { now: () => new Date(NOW) }, requestVault: syntheticRequestVault() }),
      }),
    },
  });

  const titles = vi.fn(async () => [{ installmentId: PARCELA, documentId: 'd1', number: 1, installmentsCount: 1, dueDate: '2026-12-30', openCents: 9980 }]);
  const panel = new CustomerPanelService({
    store, links: new LinksService(store, { now: () => new Date(NOW) }), keySecret: SECRET, now: () => new Date(NOW), titles,
    crm: new CrmService<unknown>({ store: crmStore as CrmStore<unknown>, lookups, quotes: salesQuoteGateway(h.sales as SalesService<unknown>, h.salesRepository) }),
    sales: h.salesRepository, invoices: h.fiscal,
    charges: new ChargesService<unknown>({ backend: { repository: charges, publicScope: charges, transaction: (_scope, work) => inQueue(() => work(undefined)) }, router: fakePaymentRouter(provider),
      tokenSecret: CHARGES_SECRET, publicBaseUrl: 'https://app.dz23.test', now: () => new Date(NOW) }),
  });
  const open = (ctx: ActionContexts) => panel.panel(ctx, { charges: { ...(ctx.links.access.isOwner ? {} : { ownerId: ctx.links.actorId }), costCenterIds: 'all', bankAccountIds: 'all' }, invoicesOwnOnly: !ctx.links.access.isOwner }, CONVERSATION);
  const contexts = (actorId = 'user-dono', access: EffectiveAccess = FULL): ActionContexts => {
    const sales = h.salesContext(actorId);
    return {
      links: { scope: COMPANY, actorId, access, businessUnitIds: 'all' }, sales,
      crm: { scope: COMPANY, actorId, audit: async () => undefined, sales, authorize: () => undefined },
      charge: { actorId, audit: async () => undefined, authorize: () => undefined }, fiscal: h.actor(actorId),
    };
  };
  const key = (action: ActionName) => actionKey(SECRET, COMPANY, CONVERSATION, action, store.storedLinks.filter((link) => link.conversationId === CONVERSATION));
  const items = [{ itemId: h.mesa.id, quantity: '2', unitPriceCents: 4990 }];
  const input = <B extends object>(action: ActionName, body: B, k = key(action)) => ({ conversationId: CONVERSATION, key: k, body });
  const salesCount = async () => (await h.salesRepository.list(COMPANY, {})).items.length;
  return { h, store, service, contexts, key, items, input, salesCount, provider, charges, installmentParty, partyRow, open, titles, contact: () => store.contacts[0]! };
}
const errorOf = (work: Promise<unknown>) => work.then(() => 'sem erro', (error: { code?: string; statusCode?: number }) => `${error.statusCode} ${error.code}`);

describe('F7-B2: da conversa ao negócio', () => {
  it('jornada inteira: um de cada, valores em centavos; repetir com as mesmas chaves devolve os mesmos ids', async () => {
    const t = await montar();
    const ctx = t.contexts();
    const jornada = async (keys?: Record<string, string>) => {
      const used: Record<string, string> = {};
      const k = (action: ActionName) => (used[action] = keys?.[action] ?? t.key(action));
      const opportunity = await t.service.opportunity(ctx, t.input('opportunity', { title: 'Mesas SINTETICO', valueCents: 9980 }, k('opportunity')));
      const sale = await t.service.sale(ctx, t.input('sale', { items: t.items, fiscalOperationRuleId: NFE_RULE }, k('sale')));
      const charge = await t.service.charge(ctx, t.input('charge', { installmentId: PARCELA, kind: 'pix' as const }, k('charge')));
      const preview = await t.service.invoicePreview(ctx, { conversationId: CONVERSATION, body: { saleId: sale.result.id, type: 'nfe' } });
      const invoice = await t.service.invoice(ctx, t.input('invoice', { saleId: sale.result.id, type: 'nfe', previewHash: preview.previewHash }, k('invoice')));
      return { used, replayed: [opportunity, sale, charge, invoice].map((r) => r.replayed), ids: [opportunity.result.id, sale.result.id, charge.result.id, invoice.result.id], sale: sale.result, charge: charge.result };
    };
    const first = await jornada();
    expect(first.replayed).toEqual([false, false, false, false]);
    expect([first.sale.totals.totalCents, first.charge.amountCents, first.sale.partyId]).toEqual([9980, 9980, t.h.cliente.id]);
    const again = await jornada(first.used);
    expect(again.ids).toEqual(first.ids);
    expect(again.replayed).toEqual([true, true, true, true]);
    expect(t.store.storedLinks.map((link) => [link.kind, link.targetId])).toEqual([['oportunidade', first.ids[0]], ['venda', first.ids[1]], ['cobranca', first.ids[2]], ['nota', first.ids[3]]]);
    expect([await t.salesCount(), t.charges.all().length, t.h.provider.issued.length]).toEqual([1, 1, 1]);
    expect(t.store.storedLinks[1]!.idempotencyKey).toBe(`conversa:${CONVERSATION}:sale:${first.used.sale}`);
  });

  it('dois cliques e duas pessoas: um registro só', async () => {
    const t = await montar();
    const k = t.key('sale');
    const clicks = await Promise.all(['user-dono', 'user-dono', 'colega'].map((actor) => t.service.sale(t.contexts(actor), t.input('sale', { items: t.items }, k))));
    expect(new Set(clicks.map((click) => click.result.id)).size).toBe(1);
    expect(await t.salesCount()).toBe(1);
    const c = t.key('charge');
    const charges = await Promise.all(['user-dono', 'user-dono', 'colega'].map((actor) => t.service.charge(t.contexts(actor), t.input('charge', { installmentId: PARCELA, kind: 'pix' as const }, c))));
    expect(new Set(charges.map((charge) => charge.result.id)).size).toBe(1);
    expect([t.charges.all().length, t.store.storedLinks.length]).toEqual([1, 2]);
  });

  it('mesma chave com outro conteúdo, ou chave de tela velha → 409, nada criado', async () => {
    const t = await montar();
    const k = t.key('sale');
    await t.service.sale(t.contexts(), t.input('sale', { items: t.items }, k));
    expect(await errorOf(t.service.sale(t.contexts(), t.input('sale', { items: [{ ...t.items[0]!, quantity: '3' }] }, k)))).toBe('409 INBOX_IDEMPOTENCY_CONFLICT');
    expect(await errorOf(t.service.sale(t.contexts(), t.input('sale', { items: t.items }, 'chave-inventada-0000')))).toBe('409 INBOX_ACTION_OUTDATED');
    expect(await t.salesCount()).toBe(1);
    // A segunda venda de verdade usa a chave nova do painel.
    await t.service.sale(t.contexts(), t.input('sale', { items: t.items }));
    expect(await t.salesCount()).toBe(2);
  });

  it.each(['sugerido', 'ambiguo', 'recusado', 'sem_vinculo'] as const)('contato %s: não libera orçamento, venda, cobrança, prévia nem nota', async (status) => {
    const t = await montar(status);
    if (status === 'sugerido') t.store.identities.push({ ...COMPANY, ...derivedIdentities('meta_whatsapp', PHONE, PHONE)[0]!, id: 'i1', contactId: 'outro', channel: 'meta_whatsapp', source: 'aviso', replacedAt: new Date(NOW), replacedBy: null });
    if (status === 'ambiguo') t.partyRow(OTHER_PARTY);
    if (status === 'sem_vinculo') t.store.parties[0]!.phones = [];
    const ctx = t.contexts();
    const sale = await t.h.sale(t.items, { ruleId: NFE_RULE });
    const attempts = [
      () => t.service.quote(ctx, t.input('quote', { items: t.items })), () => t.service.sale(ctx, t.input('sale', { items: t.items })),
      () => t.service.charge(ctx, t.input('charge', { installmentId: PARCELA, kind: 'pix' as const })),
      () => t.service.invoicePreview(ctx, { conversationId: CONVERSATION, body: { saleId: sale.id, type: 'nfe' } }),
      () => t.service.invoice(ctx, t.input('invoice', { saleId: sale.id, type: 'nfe', previewHash: 'a'.repeat(64) })),
    ];
    for (const attempt of attempts) expect(await errorOf(attempt())).toBe('409 INBOX_ACTION_NEEDS_CONTACT');
    expect(t.contact().partyLinkStatus).toBe(status);
    expect([await t.salesCount(), t.charges.all().length, t.store.storedLinks.length]).toEqual([1, 0, 0]);
    // Oportunidade é só interesse: pode nascer sem cadastro, com o nome que o canal mostra e sem dizer quem é o sugerido.
    const { result } = await t.service.opportunity(ctx, t.input('opportunity', { title: 'Interesse SINTETICO' }));
    expect([result.partyId, result.contactName]).toEqual([undefined, 'Pessoa SINTETICA']);
  });

  it('cadastro excluído ou anonimizado não libera a venda', async () => {
    for (const patch of [{ deleted: true }, { anonymized: true }]) {
      const t = await montar();
      Object.assign(t.store.parties[0]!, patch);
      expect(await errorOf(t.service.sale(t.contexts(), t.input('sale', { items: t.items })))).toBe('409 INBOX_ACTION_NEEDS_CONTACT');
    }
  });

  it('falha ao gravar o vínculo desfaz o negócio e não chama o provedor', async () => {
    const t = await montar();
    vi.spyOn(t.store, 'insertLink').mockRejectedValueOnce(new Error('queda SINTETICA'));
    await expect(t.service.sale(t.contexts(), t.input('sale', { items: t.items }))).rejects.toThrow('queda SINTETICA');
    expect(await t.salesCount()).toBe(0);
    vi.spyOn(t.store, 'insertLink').mockRejectedValueOnce(new Error('queda SINTETICA'));
    await expect(t.service.charge(t.contexts(), t.input('charge', { installmentId: PARCELA, kind: 'pix' as const }))).rejects.toThrow('queda SINTETICA');
    expect([t.charges.all().length, t.provider.calls.length, t.store.storedLinks.length]).toEqual([0, 0, 0]);
  });

  it('registro que já existia com a mesma chave ganha o vínculo na repetição', async () => {
    const t = await montar();
    const k = t.key('sale');
    const composed = `conversa:${CONVERSATION}:sale:${k}`;
    const direct = await t.h.sales.create(t.h.salesContext(), { kind: 'venda', idempotencyKey: composed, partyId: t.h.cliente.id, items: t.items });
    const { result } = await t.service.sale(t.contexts(), t.input('sale', { items: t.items }, k));
    expect([result.id, idempotentSalesId(COMPANY, 'user-dono', 'create', composed)]).toEqual([direct.id, direct.id]);
    expect(t.store.storedLinks.map((link) => link.targetId)).toEqual([direct.id]);
  });

  it('parcela de outro cliente → 404 igual à inexistente; venda de outro cliente ou de colega não vira nota', async () => {
    const t = await montar();
    t.installmentParty.mockResolvedValueOnce('outro-cliente');
    for (const installmentId of [PARCELA, CONTACT]) {
      expect(await errorOf(t.service.charge(t.contexts(), t.input('charge', { installmentId, kind: 'pix' as const })))).toBe('404 FINANCE_INSTALLMENT_NOT_FOUND');
    }
    const other = await t.h.sale(t.items, { partyId: t.h.semEndereco.id, ruleId: NFE_RULE });
    const own = await t.h.sale(t.items, { ruleId: NFE_RULE });
    const seller = { ...t.contexts('vendedor'), fiscal: t.h.actor('vendedor', true) };
    for (const [ctx, saleId] of [[t.contexts(), other.id], [t.contexts(), CONTACT], [seller, own.id]] as const) {
      expect(await errorOf(t.service.invoicePreview(ctx, { conversationId: CONVERSATION, body: { saleId, type: 'nfe' } }))).toBe('404 INBOX_LINK_TARGET_NOT_FOUND');
      expect(await errorOf(t.service.invoice(ctx, t.input('invoice', { saleId, type: 'nfe', previewHash: 'a'.repeat(64) })))).toBe('404 INBOX_LINK_TARGET_NOT_FOUND');
    }
    expect([t.charges.all().length, t.h.provider.issued.length]).toEqual([0, 0]);
  });

  it('prévia velha: a nota não sai e nada fica vinculado', async () => {
    const t = await montar();
    const sale = await t.h.sale(t.items, { ruleId: NFE_RULE });
    expect(await errorOf(t.service.invoice(t.contexts(), t.input('invoice', { saleId: sale.id, type: 'nfe', previewHash: 'b'.repeat(64) })))).toMatch(/^409 FISCAL_/u);
    expect([t.h.provider.issued.length, t.store.storedLinks.length]).toEqual([0, 0]);
  });

  it('venda de 2027: a trava do motor recusa a prévia e a nota; nada é emitido nem vinculado', async () => {
    const t = await montar();
    const sale = await t.service.sale(t.contexts(), t.input('sale', { items: t.items, fiscalOperationRuleId: NFE_RULE, issueDate: '2027-01-04' }));
    const body = { saleId: sale.result.id, type: 'nfe' };
    expect(await errorOf(t.service.invoicePreview(t.contexts(), { conversationId: CONVERSATION, body }))).toBe('422 TAX_CALCULATION_GAPS');
    expect(await errorOf(t.service.invoice(t.contexts(), t.input('invoice', { ...body, previewHash: 'b'.repeat(64) })))).toBe('422 TAX_CALCULATION_GAPS');
    expect([t.h.provider.issued.length, t.store.storedLinks.map((link) => link.kind)]).toEqual([0, ['venda']]);
  });

  it('conversa de outra empresa ou de um colega (só as suas) → o mesmo 404; sem ver o atendimento → 403', async () => {
    const t = await montar();
    const ctx = t.contexts();
    const foreign = { ...ctx, links: { ...ctx.links, scope: { ...COMPANY, companyId: '7f1c0000-0000-4000-8000-0000000000b1' } } };
    expect(await errorOf(t.service.sale(foreign, t.input('sale', { items: t.items })))).toBe('404 INBOX_CONVERSATION_NOT_FOUND');
    t.store.conversations[0]!.assigneeActorId = 'colega';
    const own = t.contexts('vendedor', { ...FULL, isOwner: false, grants: [{ resource: 'inbox', actions: ['view'], ownOnly: true }, { resource: 'customers', actions: ['view'], ownOnly: false }] });
    expect(await errorOf(t.service.sale(own, t.input('sale', { items: t.items })))).toBe('404 INBOX_CONVERSATION_NOT_FOUND');
    const none = t.contexts('vendedor', { ...FULL, isOwner: false, grants: [{ resource: 'sales', actions: ['view', 'create'], ownOnly: false }] });
    expect(await errorOf(t.service.sale(none, t.input('sale', { items: t.items })))).toBe('403 ACCESS_ACTION_DENIED');
    expect(await t.salesCount()).toBe(0);
  });

  it('cadastro que quem pede não vê não libera a venda', async () => {
    const t = await montar();
    const own = t.contexts('vendedor', { ...FULL, isOwner: false, grants: [{ resource: 'inbox', actions: ['view'], ownOnly: false }, { resource: 'customers', actions: ['view'], ownOnly: true }] });
    expect(await errorOf(t.service.sale(own, t.input('sale', { items: t.items })))).toBe('409 INBOX_ACTION_NEEDS_CONTACT');
  });

  it('vínculo trocado durante a criação → 409 e nada criado; trocado depois não muda a venda feita', async () => {
    const t = await montar();
    t.partyRow(OTHER_PARTY, { phones: [] });
    const original = t.h.salesRepository.create.bind(t.h.salesRepository);
    vi.spyOn(t.h.salesRepository, 'create').mockImplementationOnce(async (...args) => {
      Object.assign(t.contact(), { partyId: OTHER_PARTY });
      return original(...args);
    });
    const k = t.key('sale');
    expect(await errorOf(t.service.sale(t.contexts(), t.input('sale', { items: t.items }, k)))).toBe('409 INBOX_ACTION_OUTDATED');
    expect([await t.salesCount(), t.store.storedLinks.length]).toEqual([0, 0]);
    Object.assign(t.contact(), { partyId: t.h.cliente.id });
    const done = await t.service.sale(t.contexts(), t.input('sale', { items: t.items }, k));
    Object.assign(t.contact(), { partyId: OTHER_PARTY });
    const again = await t.service.sale(t.contexts(), t.input('sale', { items: t.items }, k));
    expect([again.result.id, again.result.partyId, again.replayed]).toEqual([done.result.id, t.h.cliente.id, true]);
  });

  it('a chave repetida por quem não vê o registro não diz que ele existe', async () => {
    const t = await montar();
    const k = t.key('sale');
    await t.service.sale(t.contexts(), t.input('sale', { items: t.items }, k));
    const blind = t.contexts('vendedor');
    blind.sales = { ...blind.sales, authorize: () => { throw Object.assign(new Error('SINTETICO'), { statusCode: 404, code: 'SALES_DOCUMENT_NOT_FOUND' }); } };
    expect(await errorOf(t.service.sale(blind, t.input('sale', { items: t.items }, k)))).toBe('409 INBOX_ACTION_OUTDATED');
  });

  it('venda do caixa: só o dono ou a unidade dela a vê (a nota sai pela tela do caixa, regra da F4); unidade desconhecida fica fechada', async () => {
    const t = await montar();
    const sale = await t.h.sales.create(t.h.salesContext(), { kind: 'venda', idempotencyKey: 'caixa-1', partyId: t.h.cliente.id, items: t.items, origin: 'pdv', fiscalOperationRuleId: NFE_RULE });
    // No banco a unidade pode vir indefinida (o caixa não é visível); o tipo da memória não prevê.
    let unitId: string | null | undefined = 'loja-1';
    t.store.target = async (_tx, _scope, kind, id) => ({ ...COMPANY, kind, id, ownerId: 'user-dono', pdv: true, unitId: unitId as string | null, costCenterIds: [], bankAccountId: null });
    const grants = (['inbox', 'customers', 'sales', 'fiscal'] as const).map((resource) => ({ resource, actions: ['view' as const, 'create' as const], ownOnly: false }));
    const at = (units: string[]) => { const ctx = t.contexts('vendedor', { ...FULL, isOwner: false, grants }); return { ...ctx, links: { ...ctx.links, businessUnitIds: units } }; };
    const body = { saleId: sale.id, type: 'nfe' };
    const preview = (ctx: ActionContexts) => errorOf(t.service.invoicePreview(ctx, { conversationId: CONVERSATION, body }));
    const shown = async (ctx: ActionContexts) => ((await t.open(ctx)).sales as { items: unknown[] }).items.length;
    for (const [ctx, sees] of [[at(['loja-1']), true], [at(['loja-2']), false], [at([]), false], [t.contexts(), true]] as const) {
      expect([await preview(ctx), await shown(ctx)]).toEqual(sees ? ['409 FISCAL_ORIGIN_USE_OTHER', 1] : ['404 INBOX_LINK_TARGET_NOT_FOUND', 0]);
    }
    unitId = undefined;
    expect([await preview(at(['loja-1'])), await shown(at(['loja-1']))]).toEqual(['404 INBOX_LINK_TARGET_NOT_FOUND', 0]);
  });

  it('nota que não chegou à autoridade e é reenviada na mesma linha: um vínculo vivo, chave nova, e repetir devolve a mesma nota sem emitir', async () => {
    const t = await montar();
    t.h.provider.issueScript = () => outcome('erro_envio', { providerStatus: 'erro_envio', raw: { estado: 'erro_envio', erro: { codigo: 'NAO_RECEBIDO_PELA_AUTORIDADE', reenvio_mesma_referencia: true } } });
    const sale = await t.h.sale(t.items, { ruleId: NFE_RULE });
    const { previewHash } = await t.service.invoicePreview(t.contexts(), { conversationId: CONVERSATION, body: { saleId: sale.id, type: 'nfe' } });
    const click = (key: string) => t.service.invoice(t.contexts(), t.input('invoice', { saleId: sale.id, type: 'nfe', previewHash }, key));
    const first = t.key('invoice');
    const lost = await click(first);
    expect(lost.result.status).toBe('erro_envio');
    t.h.provider.issueScript = (_reference, type) => authorizedOutcome(type);
    const second = t.key('invoice');
    const sent = await click(second);
    expect([sent.result.id, sent.result.status, second === first]).toEqual([lost.result.id, 'autorizada', false]);
    for (const key of [second, first]) expect(await click(key)).toMatchObject({ replayed: true, result: { id: lost.result.id, status: 'autorizada' } });
    expect(t.h.provider.issued).toHaveLength(2);
    expect(t.store.storedLinks.filter((link) => !link.unlinkedAt)).toHaveLength(1);
    expect(t.key('invoice')).not.toBe(second);
  });

  it('clique duplo no reenvio: quem clica enquanto o primeiro ainda está no emissor recebe a mesma nota, e ela sai uma vez só', async () => {
    const t = await montar();
    t.h.provider.issueScript = () => outcome('erro_envio', { providerStatus: 'erro_envio', raw: { estado: 'erro_envio', erro: { codigo: 'NAO_RECEBIDO_PELA_AUTORIDADE', reenvio_mesma_referencia: true } } });
    const sale = await t.h.sale(t.items, { ruleId: NFE_RULE });
    const { previewHash } = await t.service.invoicePreview(t.contexts(), { conversationId: CONVERSATION, body: { saleId: sale.id, type: 'nfe' } });
    const click = (key: string, actor?: string) => t.service.invoice(t.contexts(actor), t.input('invoice', { saleId: sale.id, type: 'nfe', previewHash }, key));
    const lost = await click(t.key('invoice'));
    const key = t.key('invoice');
    const late: Array<Promise<Awaited<ReturnType<typeof click>>>> = [];
    const issue = t.h.provider.issue.bind(t.h.provider);
    t.h.provider.issueScript = (_reference, type) => authorizedOutcome(type);
    // Ritmo controlado: o emissor só responde ao primeiro depois que os outros dois cliques tiveram resposta.
    t.h.provider.issue = async (...args) => { late.push(click(key), click(key, 'bia')); await Promise.allSettled(late); return issue(...args); };
    const first = await click(key);
    for (const answer of await Promise.all(late)) expect(answer).toMatchObject({ replayed: true, result: { id: lost.result.id, status: 'enviando' } });
    expect(first).toMatchObject({ replayed: false, result: { id: lost.result.id, status: 'autorizada' } });
    expect(t.h.provider.issued).toHaveLength(2);
    expect(t.store.storedLinks.filter((link) => !link.unlinkedAt)).toHaveLength(1);
  });

  it('nota repetida por quem só vê as suas: não é entregue', async () => {
    const t = await montar();
    const sale = await t.h.sale(t.items, { ruleId: NFE_RULE });
    const { previewHash } = await t.service.invoicePreview(t.contexts(), { conversationId: CONVERSATION, body: { saleId: sale.id, type: 'nfe' } });
    const input = t.input('invoice', { saleId: sale.id, type: 'nfe', previewHash });
    await t.service.invoice(t.contexts(), input);
    expect(await errorOf(t.service.invoice({ ...t.contexts('vendedor'), fiscal: t.h.actor('vendedor', true) }, input))).toBe('409 INBOX_ACTION_OUTDATED');
  });

  it('quem não vê o cadastro não o confirma, não o recusa e não o desliga; a resposta é a do inexistente', async () => {
    for (const status of ['confirmado', 'ambiguo'] as const) {
      const t = await montar(status);
      t.partyRow(OTHER_PARTY, { ownerId: 'colega' });
      const blind = t.contexts('terceiro', { ...FULL, isOwner: false, grants: [{ resource: 'inbox', actions: ['view', 'edit'], ownOnly: false }, { resource: 'customers', actions: ['view'], ownOnly: true }] }).links;
      expect(await errorOf(t.service.refuseContact(blind, CONVERSATION))).toBe('404 INBOX_LINK_PARTY_NOT_FOUND');
      expect(await errorOf(t.service.setContact(blind, CONVERSATION, 'link', OTHER_PARTY))).toBe('404 INBOX_LINK_PARTY_NOT_FOUND');
      expect(t.contact().partyLinkStatus).toBe(status);
    }
  });

  it('a trilha do vínculo leva só ids e código', async () => {
    const t = await montar();
    await t.service.sale(t.contexts(), t.input('sale', { items: t.items, notes: 'texto particular SINTETICO' }));
    const [event] = t.store.trail;
    expect([event!.action, Object.keys(event!.metadata).sort()]).toEqual(['conversation.link_created', ['kind', 'linkId', 'requestHash', 'targetId']]);
    expect(JSON.stringify(t.store.trail)).not.toMatch(/particular|5511987654321/u);
  });
});

describe('F7-B2 (R-F7-25): o vínculo automático é reavaliado', () => {
  const now = new Date(NOW);
  const review = (t: Awaited<ReturnType<typeof montar>>) => reviewContactLink(t.store, undefined, COMPANY, CONTACT, now);

  it('surgiu outro cadastro com o mesmo telefone: o automático vira dúvida e a venda para', async () => {
    const t = await montar('automatico');
    t.partyRow(OTHER_PARTY, { ownerId: 'colega' });
    expect(await errorOf(t.service.sale(t.contexts(), t.input('sale', { items: t.items })))).toBe('409 INBOX_ACTION_NEEDS_CONTACT');
    expect(t.contact()).toMatchObject({ partyLinkStatus: 'ambiguo', partyId: null });
    expect(t.store.trail.map((event) => event.action)).toEqual(['contact.party_matched']);
  });

  it('o telefone passou a outro cadastro: não continua no antigo', async () => {
    const t = await montar('automatico');
    t.store.parties[0]!.phones = [];
    t.partyRow(OTHER_PARTY);
    await review(t);
    expect(t.contact()).toMatchObject({ partyLinkStatus: 'automatico', partyId: OTHER_PARTY });
  });

  it('número que já foi de outra pessoa do canal: volta a sugestão', async () => {
    const t = await montar('automatico');
    t.store.identities.push({ ...COMPANY, ...derivedIdentities('meta_whatsapp', PHONE, PHONE)[0]!, id: 'i1', contactId: 'outro', channel: 'meta_whatsapp', source: 'aviso', replacedAt: now, replacedBy: null });
    await review(t);
    expect(t.contact()).toMatchObject({ partyLinkStatus: 'sugerido', partyId: null });
  });

  it('escolha de pessoa não muda; nada mudou não grava', async () => {
    for (const status of ['confirmado', 'recusado'] as const) {
      const t = await montar(status);
      t.partyRow(OTHER_PARTY);
      await review(t);
      expect(t.contact().partyLinkStatus).toBe(status);
    }
    const t = await montar('automatico');
    await review(t);
    expect([t.contact().partyLinkStatus, t.store.trail.length]).toEqual(['automatico', 0]);
  });

  it('cadastro excluído ou anonimizado perde o telefone: continua ligado, para a tela dizer a situação, e não libera venda', async () => {
    for (const patch of [{ deleted: true }, { anonymized: true }]) {
      const t = await montar('automatico');
      Object.assign(t.store.parties[0]!, patch, { phones: [] });
      await review(t);
      expect(t.contact()).toMatchObject({ partyLinkStatus: 'automatico', partyId: t.h.cliente.id });
      expect(await errorOf(t.service.sale(t.contexts(), t.input('sale', { items: t.items })))).toBe('409 INBOX_ACTION_NEEDS_CONTACT');
    }
  });

  it('a troca feita sozinha aparece para quem vê o cadastro e some para quem não vê', async () => {
    const t = await montar('automatico');
    t.partyRow(OTHER_PARTY, { ownerId: 'colega' });
    const actions = async (ctx: ActionContexts) => (await t.open(ctx)).timeline.events.map((event) => event.action);
    expect(await actions(t.contexts())).toEqual(['contact.party_matched']);
    const blind = t.contexts('terceiro', { ...FULL, isOwner: false, grants: [{ resource: 'inbox', actions: ['view'], ownOnly: false }, { resource: 'customers', actions: ['view'], ownOnly: true }] });
    expect(await actions(blind)).toEqual([]);
  });

  it('sem vínculo e surgiu o cadastro: liga sozinho', async () => {
    const t = await montar('sem_vinculo');
    await review(t);
    expect(t.contact()).toMatchObject({ partyLinkStatus: 'automatico', partyId: t.h.cliente.id });
  });
});

describe('F7-B2: painel do cliente', () => {
  const seller = (t: Awaited<ReturnType<typeof montar>>, over: EffectiveAccess['grants'] = []) => t.contexts('vendedor', { ...FULL, isOwner: false, grants: [
    { resource: 'inbox', actions: ['view'], ownOnly: false }, { resource: 'customers', actions: ['view'], ownOnly: false }, ...over] });

  it('depois da jornada mostra um de cada, ligado à conversa, com valor em centavos', async () => {
    const t = await montar();
    const ctx = t.contexts();
    const opportunity = await t.service.opportunity(ctx, t.input('opportunity', { title: 'Mesas SINTETICO', valueCents: 9980 }));
    const sale = await t.service.sale(ctx, t.input('sale', { items: t.items, fiscalOperationRuleId: NFE_RULE }));
    const charge = await t.service.charge(ctx, t.input('charge', { installmentId: PARCELA, kind: 'pix' as const }));
    const { previewHash } = await t.service.invoicePreview(ctx, { conversationId: CONVERSATION, body: { saleId: sale.result.id, type: 'nfe' } });
    const invoice = await t.service.invoice(ctx, t.input('invoice', { saleId: sale.result.id, type: 'nfe', previewHash }));
    // De outra pessoa do cadastro: aparece sem a marca de ligado.
    const other = await t.h.sale(t.items);
    const panel = await t.open(ctx);
    expect(panel.contact).toMatchObject({ restricted: false, status: 'confirmado', party: { partyId: t.h.cliente.id }, suggestions: [] });
    expect(panel.opportunities).toMatchObject({ restricted: false, hasMore: false, items: [{ id: opportunity.result.id, valueCents: 9980, linked: true }] });
    expect(panel.sales).toMatchObject({ restricted: false, items: [{ id: sale.result.id, totalCents: 9980, linked: true }, { id: other.id, linked: false }] });
    expect(panel.charges).toMatchObject({ restricted: false, items: [{ id: charge.result.id, amountCents: 9980, linked: true }] });
    expect(panel.invoices).toMatchObject({ restricted: false, items: [{ id: invoice.result.id, totalCents: 9980, linked: true }] });
    expect(panel.timeline.links.map((link) => link.kind)).toEqual(['oportunidade', 'venda', 'cobranca', 'nota']);
    // Parcela com cobrança viva não é oferecida de novo.
    expect(panel.chargeable).toEqual({ restricted: false, items: [], hasMore: false });
    expect(panel.actions.sale).toEqual({ allowed: true, key: t.key('sale') });
  });

  it('bloco sem acesso: só a marca, sem valor, contagem nem indício', async () => {
    const t = await montar();
    const full = t.contexts();
    const sale = await t.service.sale(full, t.input('sale', { items: t.items }));
    const charge = await t.service.charge(full, t.input('charge', { installmentId: PARCELA, kind: 'pix' as const }));
    const panel = await t.open(seller(t));
    for (const block of ['opportunities', 'sales', 'charges', 'chargeable', 'invoices'] as const) expect(panel[block]).toEqual({ restricted: true });
    expect(panel.timeline).toEqual({ links: [], events: [] });
    for (const action of ['opportunity', 'quote', 'sale', 'charge', 'invoice'] as const) expect(panel.actions[action]).toEqual({ allowed: false });
    expect(JSON.stringify(panel)).not.toMatch(new RegExp(`${sale.result.id}|${charge.result.id}|9980`, 'u'));
    expect(t.titles).not.toHaveBeenCalled();
    const noCustomers = await t.open(t.contexts('vendedor', { ...FULL, isOwner: false, grants: [{ resource: 'inbox', actions: ['view'], ownOnly: false }] }));
    expect(noCustomers.contact).toEqual({ restricted: true });
    expect(JSON.stringify(noCustomers)).not.toMatch(new RegExp(`Cliente SINTETICO|${t.h.cliente.id}`, 'u'));
  });

  it('parcelas para cobrar: precisa poder cobrar E ver contas a receber', async () => {
    const t = await montar();
    const cobrar = { resource: 'charges' as const, actions: ['view' as const, 'create' as const], ownOnly: false };
    const receber = { resource: 'finance_receivables' as const, actions: ['view' as const], ownOnly: false };
    expect((await t.open(seller(t, [cobrar, receber]))).chargeable).toMatchObject({ restricted: false, items: [{ installmentId: PARCELA, openCents: 9980 }] });
    expect((await t.open(seller(t, [cobrar]))).chargeable).toEqual({ restricted: true });
    expect((await t.open(seller(t, [{ ...cobrar, actions: ['view'] }, receber]))).chargeable).toEqual({ restricted: true });
  });

  it('"só os seus": vê a venda e a nota dele, nunca as do colega, nem ligadas à conversa', async () => {
    const t = await montar();
    const theirs = await t.service.sale(t.contexts(), t.input('sale', { items: t.items, fiscalOperationRuleId: NFE_RULE }));
    const { previewHash } = await t.service.invoicePreview(t.contexts(), { conversationId: CONVERSATION, body: { saleId: theirs.result.id, type: 'nfe' } });
    const invoice = await t.service.invoice(t.contexts(), t.input('invoice', { saleId: theirs.result.id, type: 'nfe', previewHash }));
    const own = seller(t, ['sales', 'fiscal', 'charges'].map((resource) => ({ resource: resource as 'sales', actions: ['view' as const, 'create' as const], ownOnly: true })));
    const mine = await t.service.sale(own, t.input('sale', { items: t.items }));
    const panel = await t.open(own);
    expect(panel.sales).toMatchObject({ restricted: false, hasMore: false, items: [{ id: mine.result.id }] });
    expect((panel.sales as { items: unknown[] }).items).toHaveLength(1);
    expect(panel.invoices).toEqual({ restricted: false, items: [], hasMore: false });
    expect(JSON.stringify(panel)).not.toMatch(new RegExp(`${theirs.result.id}|${invoice.result.id}`, 'u'));
  });

  it('vê todas as notas mas só as suas vendas: a nota do colega não aparece no bloco nem na linha do tempo (a regra da tela de notas)', async () => {
    const t = await montar();
    const theirs = await t.service.sale(t.contexts(), t.input('sale', { items: t.items, fiscalOperationRuleId: NFE_RULE }));
    const { previewHash } = await t.service.invoicePreview(t.contexts(), { conversationId: CONVERSATION, body: { saleId: theirs.result.id, type: 'nfe' } });
    const invoice = await t.service.invoice(t.contexts(), t.input('invoice', { saleId: theirs.result.id, type: 'nfe', previewHash }));
    const panel = await t.open(seller(t, [{ resource: 'sales', actions: ['view'], ownOnly: true }, { resource: 'fiscal', actions: ['view'], ownOnly: false }]));
    expect(panel.invoices).toEqual({ restricted: false, items: [], hasMore: false });
    expect(JSON.stringify(panel)).not.toContain(invoice.result.id);
    expect(JSON.stringify(await t.open(t.contexts()))).toContain(invoice.result.id);
  });

  it('sugestão: mostra só o que quem pede pode ver e pede a confirmação; nada do cadastro vaza', async () => {
    const t = await montar('ambiguo');
    t.partyRow(OTHER_PARTY, { name: 'Do colega SINTETICO', ownerId: 'colega' });
    const sale = await t.h.sale(t.items);
    const panel = await t.open(t.contexts());
    expect(panel.contact).toMatchObject({ restricted: false, status: 'ambiguo', party: null });
    expect(panel.sales).toEqual({ restricted: false, items: [], hasMore: false });
    expect(panel.actions.sale).toEqual({ allowed: false, reason: 'confirmar_cadastro' });
    expect(panel.actions.opportunity).toMatchObject({ allowed: true });
    expect(JSON.stringify(panel)).not.toContain(sale.id);
    const own = (actorId: string) => t.contexts(actorId, { ...FULL, isOwner: false, grants: [{ resource: 'inbox', actions: ['view'], ownOnly: false }, { resource: 'customers', actions: ['view'], ownOnly: true }] });
    // Vê um dos dois: para ele é uma sugestão só, sem aviso do outro. Não vê nenhum: restrito.
    expect((await t.open(own('colega'))).contact).toMatchObject({ restricted: false, status: 'sugerido', suggestions: [{ partyId: OTHER_PARTY }] });
    expect((await t.open(own('terceiro'))).contact).toEqual({ restricted: true });
  });
});