import { describe, expect, it } from 'vitest';

import { InMemoryLinksStore, LinksService, backfillContacts, replaceChannelIdentity, resolveChannelContact } from '../api/src/inbox/links/index.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { ConversationTargetKind, LinkContext, ResolveChannelContactInput } from '../api/src/inbox/links/index.js';

/* F7-A1 (REQ-F7-004, 005 e 006): vínculos na memória, com o mesmo código que roda no Postgres. Dados SINTETICO. */
const A = { tenantId: 't-sintetico', companyId: 'empresa-a' };
const B = { tenantId: 't-sintetico', companyId: 'empresa-b' };
const NOW = new Date('2027-01-04T12:00:00Z');
const F = '5511987654321';
const BSUID = 'BR.13491208655302741918';
type Grant = [EffectiveAccess['grants'][number]['resource'], EffectiveAccess['grants'][number]['actions'], boolean?];
const access = (grants: Grant[], extra: Partial<EffectiveAccess> = {}): EffectiveAccess => ({
  profileId: 'p', profileName: 'SINTETICO', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  grants: grants.map(([resource, actions, ownOnly]) => ({ resource, actions, ownOnly: ownOnly ?? false })), ...extra,
});
const FULL = access([['inbox', ['view', 'edit']], ['customers', ['view', 'edit']], ['sales', ['view']], ['charges', ['view']], ['fiscal', ['view']]]);
const ctx = (over: Partial<LinkContext> = {}): LinkContext => ({ scope: A, actorId: 'u1', access: FULL, businessUnitIds: [], ...over });

function setup() {
  const store = new InMemoryLinksStore();
  let sequence = 0;
  const id = () => `00000000-0000-4000-8000-${String((sequence += 1)).padStart(12, '0')}`;
  const service = new LinksService(store, { now: () => NOW });
  const party = (phone: string | null, over: Partial<InMemoryLinksStore['parties'][number]> = {}) => {
    const row: InMemoryLinksStore['parties'][number] = {
      ...A, id: id(), name: `Cliente SINTETICO ${sequence}`, roles: ['customer'], ownerId: 'u1', active: true,
      phones: phone ? [phone] : [], document: null, anonymized: false, deleted: false, ...over,
    };
    store.parties.push(row);
    return row;
  };
  const resolve = (over: Partial<ResolveChannelContactInput> = {}) => store.transaction(A, (tx) => resolveChannelContact(store, tx, {
    scope: A, channel: 'meta_whatsapp', externalId: F, displayName: 'Pessoa SINTETICA', phone: F, identities: [{ kind: 'telefone', value: F }],
    newContactId: id(), at: NOW, ...over,
  }));
  const conversation = (contactId: string | null, over: Partial<InMemoryLinksStore['conversations'][number]> = {}) => {
    const row: InMemoryLinksStore['conversations'][number] = {
      ...A, id: id(), contactId, channel: 'meta_whatsapp', assigneeActorId: null, providerConversationId: null, updatedAt: NOW, ...over,
    };
    store.conversations.push(row);
    return row;
  };
  const target = (kind: ConversationTargetKind, over: Partial<InMemoryLinksStore['targets'][number]> = {}) => {
    const row: InMemoryLinksStore['targets'][number] = {
      ...A, id: id(), kind, ownerId: 'u1', pdv: false, unitId: null, costCenterIds: [], bankAccountId: null, ...over,
    };
    store.targets.push(row);
    return row;
  };
  const opened = async (phone = F) => {
    const { contact } = await resolve({ externalId: phone, phone, identities: [{ kind: 'telefone', value: phone }] });
    return { contact, conversation: conversation(contact.id) };
  };
  return { store, service, id, party, resolve, conversation, target, opened };
}
const both = (phone = F, stable = BSUID) => ({ externalId: phone, phone, identities: [{ kind: 'telefone' as const, value: phone }, { kind: 'bsuid' as const, value: stable }] });
const onlyBsuid = (stable = BSUID) => ({ externalId: stable, phone: null, identities: [{ kind: 'bsuid' as const, value: stable }] });

describe('identidades do contato (J-3)', () => {
  it('telefone num aviso, BSUID noutro e os dois juntos no terceiro: um contato, com tudo o que havia', async () => {
    const { store, service, resolve, conversation, party } = setup();
    const known = party('+55 11 98765-4321');
    const phone = (await resolve()).contact;
    const bsuid = (await resolve(onlyBsuid())).contact;
    expect(phone.id).not.toBe(bsuid.id);
    const c1 = conversation(phone.id, { assigneeActorId: 'atendente-1' });
    const c2 = conversation(bsuid.id, { assigneeActorId: 'atendente-2' });
    await service.autoLinkContact(A, phone.id);
    const result = await resolve(both());
    expect(result).toMatchObject({ outcome: 'unido', contact: { id: phone.id, partyId: known.id, partyLinkStatus: 'automatico' } });
    expect(store.conversations.map((row) => [row.id, row.contactId, row.assigneeActorId])).toEqual([[c1.id, phone.id, 'atendente-1'], [c2.id, phone.id, 'atendente-2']]);
    expect(store.contacts.find((row) => row.id === bsuid.id)).toMatchObject({ mergedIntoId: phone.id });
    expect(store.trail.filter((row) => row.action === 'contact.merged').map((row) => row.conversationId).sort()).toEqual([c1.id, c2.id].sort());
    for (const next of [{}, onlyBsuid(), both()]) expect(await resolve(next)).toMatchObject({ outcome: 'existente', contact: { id: phone.id } });
    expect(JSON.stringify(store.trail)).not.toContain(F);
    expect(JSON.stringify(store.trail)).not.toContain(BSUID);
  });

  it('mesmo telefone com outro BSUID é outra pessoa: conversa e cadastro ficam com a antiga, sem mandar mensagem à nova', async () => {
    const { store, service, resolve, conversation, party } = setup();
    party(F);
    const old = (await resolve(both(F, 'BR.111'))).contact;
    const thread = conversation(old.id, { providerConversationId: F });
    await service.autoLinkContact(A, old.id);
    const result = await resolve(both(F, 'BR.222'));
    expect(result.outcome).toBe('numero_reatribuido');
    expect(result.contact).toMatchObject({ externalId: F, partyId: null });
    expect(result.contact.id).not.toBe(old.id);
    expect(store.contacts.find((row) => row.id === old.id)).toMatchObject({ externalId: 'BR.111', phone: null, partyLinkStatus: 'automatico' });
    expect(store.conversations.find((row) => row.id === thread.id)).toMatchObject({ contactId: old.id, providerConversationId: null });
    // O telefone já foi de outra pessoa: o cadastro é só sugestão.
    expect(await service.autoLinkContact(A, result.contact.id)).toMatchObject({ status: 'sugerido' });
    expect(await resolve(onlyBsuid('BR.111'))).toMatchObject({ contact: { id: old.id } });
    expect(await resolve()).toMatchObject({ contact: { id: result.contact.id } });
  });

  it('contatos ligados a cadastros diferentes não se juntam; o aviso vai para o do BSUID e a conferência é anotada uma vez', async () => {
    const { store, resolve, conversation, party } = setup();
    const phone = (await resolve()).contact;
    const bsuid = (await resolve(onlyBsuid())).contact;
    const thread = conversation(bsuid.id);
    for (const contact of [phone, bsuid]) Object.assign(store.contacts.find((row) => row.id === contact.id)!, { partyId: party(null).id, partyLinkStatus: 'confirmado' });
    for (let round = 0; round < 2; round += 1) expect(await resolve(both())).toMatchObject({ outcome: 'revisar', contact: { id: bsuid.id } });
    expect(store.contacts.filter((row) => row.mergedIntoId)).toEqual([]);
    expect(store.trail.filter((row) => row.action === 'contact.identity_review')).toMatchObject([{ conversationId: thread.id }]);
  });

  it('BSUID conhecido num número novo e livre: o contato acompanha a pessoa', async () => {
    const { store, resolve } = setup();
    const { contact } = await resolve(both());
    const moved = await resolve(both('5511900001111'));
    expect(moved).toMatchObject({ outcome: 'existente', contact: { id: contact.id, externalId: '5511900001111', phone: '5511900001111' } });
    expect(store.identities.find((row) => row.value === F)).toMatchObject({ replacedAt: NOW, replacedBy: store.identities.find((row) => row.value === '5511900001111')!.id });
  });

  it('contato antigo sem identidade gravada é achado pelo endereço, com e sem o "+"', async () => {
    const { store, resolve, id } = setup();
    const legacy: InMemoryLinksStore['contacts'][number] = {
      ...A, id: id(), channel: 'meta_whatsapp', externalId: `+${F}`, displayName: 'SINTETICO', phone: `+${F}`, partyId: null,
      partyLinkStatus: 'sem_vinculo', partyLinkedBy: null, partyLinkedAt: null, mergedIntoId: null, createdAt: NOW,
    };
    store.contacts.push(legacy);
    expect(await resolve(both())).toMatchObject({ contact: { id: legacy.id } });
    expect(store.identities.filter((row) => row.contactId === legacy.id).map((row) => row.kind).sort()).toEqual(['bsuid', 'telefone']);
  });

  it('nome de usuário nunca junta: quando muda de dono, só a identidade troca', async () => {
    const { store, resolve } = setup();
    const user = { kind: 'usuario' as const, value: 'maria' };
    const one = (await resolve({ ...onlyBsuid('BR.1'), identities: [{ kind: 'bsuid', value: 'BR.1' }, user] })).contact;
    const two = (await resolve({ ...onlyBsuid('BR.2'), identities: [{ kind: 'bsuid', value: 'BR.2' }, user] })).contact;
    expect(two.id).not.toBe(one.id);
    expect(store.identities.filter((row) => row.kind === 'usuario' && !row.replacedAt)).toMatchObject([{ contactId: two.id }]);
  });

  it('troca avisada pela Meta: a identidade antiga aponta a nova', async () => {
    const { store, resolve } = setup();
    const { contact } = await resolve(onlyBsuid('BR.1'));
    await store.transaction(A, (tx) => replaceChannelIdentity(store, tx, { scope: A, channel: 'meta_whatsapp', contactId: contact.id, next: [{ kind: 'bsuid', value: 'BR.2' }, { kind: 'telefone', value: F }], at: NOW }));
    const old = store.identities.find((row) => row.value === 'BR.1')!;
    expect(old.replacedBy).toBe(store.identities.find((row) => row.value === 'BR.2')!.id);
    expect(await resolve(both(F, 'BR.2'))).toMatchObject({ outcome: 'existente', contact: { id: contact.id } });
  });
});

describe('contato ligado ao cadastro', () => {
  it('anonimizado e excluído nunca entram; o telefone digitado no chat do site só sugere', async () => {
    const { service, party, resolve, opened } = setup();
    party(F, { anonymized: true });
    party(F, { deleted: true });
    const { contact } = await opened();
    expect(await service.autoLinkContact(A, contact.id)).toMatchObject({ status: 'sem_vinculo', changed: false });
    party(F);
    const web = (await resolve({ channel: 'web_chat', externalId: 'sessao-1', identities: [{ kind: 'web', value: 'sessao-1' }] })).contact;
    expect(await service.autoLinkContact(A, web.id)).toMatchObject({ status: 'sugerido' });
  });

  it('R-F7-03: ambíguo não mostra cadastro nenhum; quem vê clientes recebe só o mínimo para escolher', async () => {
    const { service, party, opened } = setup();
    const document = { kind: 'cpf' as const, value: '52998224725' };
    const [p1, p2] = [party(F, { document }), party(F, { ownerId: 'colega' })];
    const { contact, conversation } = await opened();
    await service.autoLinkContact(A, contact.id);
    const timeline = await service.timelineFor(ctx(), conversation.id);
    expect(timeline.contact).toEqual({ id: contact.id, channel: 'meta_whatsapp', displayName: 'Pessoa SINTETICA', partyLinkStatus: 'ambiguo', party: null, partyRestricted: false });
    for (const secret of [p1.id, p1.name, p2.id, p2.name, document.value]) expect(JSON.stringify(timeline)).not.toContain(secret);
    expect(await service.suggestionsFor(ctx(), conversation.id)).toEqual({
      status: 'ambiguo', restricted: false,
      candidates: [
        { partyId: p1.id, name: p1.name, documentMasked: '***.982.247-**', match: 'exato' },
        { partyId: p2.id, name: p2.name, documentMasked: null, match: 'exato' },
      ],
    });
    const blind = ctx({ access: access([['inbox', ['view', 'edit']]]) });
    expect(await service.suggestionsFor(blind, conversation.id)).toEqual({ status: 'ambiguo', restricted: true, candidates: [] });
    const own = ctx({ access: access([['inbox', ['view', 'edit']], ['customers', ['view'], true]]) });
    expect(await service.suggestionsFor(own, conversation.id)).toMatchObject({ restricted: true, candidates: [{ partyId: p1.id }] });
    await expect(service.confirmContact(own, { conversationId: conversation.id, partyId: p2.id })).rejects.toMatchObject({ code: 'INBOX_LINK_PARTY_NOT_FOUND', statusCode: 404 });
    await expect(service.confirmContact(blind, { conversationId: conversation.id, partyId: p1.id })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('confirmar, desligar e a trilha; desligado não volta sozinho', async () => {
    const { store, service, party, opened } = setup();
    const known = party('11 8765-4321');
    const { contact, conversation } = await opened();
    expect(await service.autoLinkContact(A, contact.id)).toMatchObject({ status: 'sugerido' });
    expect(store.contacts[0]!.partyId).toBeNull();
    const stranger = party('11 90000-0000');
    await expect(service.confirmContact(ctx(), { conversationId: conversation.id, partyId: stranger.id })).rejects.toMatchObject({ code: 'INBOX_LINK_SUGGESTION_STALE', statusCode: 409 });
    expect(await service.confirmContact(ctx(), { conversationId: conversation.id, partyId: known.id })).toMatchObject({ partyLinkStatus: 'confirmado', party: { partyId: known.id, state: 'ativo' } });
    expect(await service.unlinkContact(ctx(), conversation.id)).toMatchObject({ partyLinkStatus: 'recusado', party: null });
    expect(await service.autoLinkContact(A, contact.id)).toMatchObject({ status: 'recusado', changed: false });
    expect(await service.linkContact(ctx(), { conversationId: conversation.id, partyId: stranger.id })).toMatchObject({ partyLinkStatus: 'confirmado', party: { partyId: stranger.id } });
    expect(store.trail.map((row) => [row.action, row.actorId])).toEqual([
      ['contact.party_matched', 'sistema:vinculo-contato'], ['contact.party_confirmed', 'u1'], ['contact.party_unlinked', 'u1'], ['contact.party_confirmed', 'u1'],
    ]);
  });

  it('recusar a sugestão', async () => {
    const { service, party, opened } = setup();
    party('551187654321');
    const { contact, conversation } = await opened();
    await service.autoLinkContact(A, contact.id);
    expect(await service.refuseSuggestion(ctx(), conversation.id)).toMatchObject({ partyLinkStatus: 'recusado' });
    await expect(service.refuseSuggestion(ctx(), conversation.id)).rejects.toMatchObject({ code: 'INBOX_LINK_NO_SUGGESTION', statusCode: 409 });
  });

  it('arquivar, anonimizar ou excluir o cliente não quebra a conversa', async () => {
    const { service, party, opened } = setup();
    const known = party(F);
    const { contact, conversation } = await opened();
    await service.autoLinkContact(A, contact.id);
    const shown = async () => (await service.timelineFor(ctx(), conversation.id)).contact!.party;
    known.active = false;
    expect(await shown()).toEqual({ partyId: known.id, name: known.name, state: 'arquivado' });
    Object.assign(known, { anonymized: true, name: 'Titular anonimizado LGPD-1', phones: [] });
    expect(await shown()).toEqual({ partyId: known.id, name: 'Titular anonimizado LGPD-1', state: 'anonimizado' });
    expect(await service.autoLinkContact(A, contact.id)).toMatchObject({ status: 'automatico', changed: false });
    known.deleted = true;
    expect(await shown()).toEqual({ partyId: known.id, name: null, state: 'excluido' });
    await expect(service.linkContact(ctx(), { conversationId: conversation.id, partyId: known.id })).rejects.toMatchObject({ code: 'INBOX_LINK_PARTY_NOT_FOUND' });
  });

  it('quem não vê clientes sabe que há vínculo, sem o nome', async () => {
    const { service, party, opened } = setup();
    const known = party(F);
    const { contact, conversation } = await opened();
    await service.autoLinkContact(A, contact.id);
    const view = await service.timelineFor(ctx({ access: access([['inbox', ['view']]]) }), conversation.id);
    expect(view.contact).toMatchObject({ partyLinkStatus: 'automatico', party: null, partyRestricted: true });
    expect(JSON.stringify(view)).not.toContain(known.name);
    expect(JSON.stringify(view)).not.toContain(known.id);
  });
});

describe('ligação inicial', () => {
  it('5 contatos: 2 idênticos, 1 ambíguo, 1 nono dígito e 1 sem par; repetir não muda nada; simulação não grava', async () => {
    const { store, party, opened } = setup();
    for (const phone of ['11 91111-1111', '11 92222-2222', '11 93333-3333', '11 93333-3333', '11 8444-4444']) party(phone);
    for (const phone of ['5511911111111', '5511922222222', '5511933333333', '5511984444444', '5511955555555']) await opened(phone);
    const before = JSON.stringify([store.contacts, store.identities, store.trail]);
    const counts = { automatico: 2, ambiguo: 1, sugerido: 1, sem_vinculo: 1, confirmado: 0, recusado: 0 };
    const run = (dryRun: boolean) => backfillContacts(store, A, { dryRun, batchSize: 2, now: () => NOW });
    expect(await run(true)).toEqual({ total: 5, changed: 4, identitiesAdded: 0, counts });
    expect(JSON.stringify([store.contacts, store.identities, store.trail])).toBe(before);
    expect(await run(false)).toEqual({ total: 5, changed: 4, identitiesAdded: 0, counts });
    expect(await run(false)).toEqual({ total: 5, changed: 0, identitiesAdded: 0, counts });
    expect((await backfillContacts(store, B, { dryRun: false, batchSize: 2, now: () => NOW })).total).toBe(0);
  });
});

describe('vínculos da conversa', () => {
  const link = (service: LinksService<unknown>, context: LinkContext, conversationId: string, row: { id: string; kind: ConversationTargetKind }, idempotencyKey = 'chave-sintetica-0001') =>
    service.linkConversation(context, { conversationId, kind: row.kind, targetId: row.id, idempotencyKey });

  it('mesma chave ou mesmo alvo → o mesmo vínculo; chave com outro alvo → 409; desligar guarda a linha e a trilha', async () => {
    const { store, service, target, opened } = setup();
    const { conversation } = await opened();
    const [sale, other] = [target('venda'), target('venda')];
    const first = await link(service, ctx(), conversation.id, sale);
    expect(await link(service, ctx(), conversation.id, sale)).toEqual(first);
    expect((await link(service, ctx(), conversation.id, sale, 'chave-sintetica-0002')).id).toBe(first.id);
    await expect(link(service, ctx(), conversation.id, other)).rejects.toMatchObject({ code: 'INBOX_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    expect((await service.timelineFor(ctx(), conversation.id)).links).toMatchObject([{ id: first.id, kind: 'venda', targetId: sale.id }]);
    for (let round = 0; round < 2; round += 1) await service.unlinkConversation(ctx(), { conversationId: conversation.id, linkId: first.id });
    expect(store.storedLinks).toMatchObject([{ id: first.id, unlinkedAt: NOW, unlinkedBy: 'u1' }]);
    const timeline = await service.timelineFor(ctx(), conversation.id);
    expect(timeline.links).toEqual([]);
    expect(timeline.events.map((row) => row.action).sort()).toEqual(['conversation.link_created', 'conversation.link_removed']);
    expect((await link(service, ctx(), conversation.id, sale, 'chave-sintetica-0003')).id).not.toBe(first.id);
  });

  it('alvo de outra empresa, inexistente, de outro tipo ou venda de colega → o mesmo 404', async () => {
    const { service, target, opened } = setup();
    const { conversation } = await opened();
    const own = ctx({ access: access([['inbox', ['view', 'edit']], ['sales', ['view'], true]]) });
    const notFound = { code: 'INBOX_LINK_TARGET_NOT_FOUND', statusCode: 404 };
    for (const row of [target('venda', B), { id: '00000000-0000-4000-8000-999999999999', kind: 'venda' as const }, { ...target('venda'), kind: 'orcamento' as const }, { id: 'nao-uuid', kind: 'venda' as const }]) await expect(link(service, ctx(), conversation.id, row)).rejects.toMatchObject(notFound);
    for (const kind of ['oportunidade', 'orcamento', 'pedido', 'venda'] as const) await expect(link(service, own, conversation.id, target(kind, { ownerId: 'colega' }))).rejects.toMatchObject(notFound);
    await expect(link(service, own, conversation.id, target('venda'))).resolves.toMatchObject({ kind: 'venda' });
  });

  it('unidade: a venda do caixa de outra unidade não existe para quem não é dono; lista vazia = só sem unidade', async () => {
    const { service, target, opened } = setup();
    const { conversation } = await opened();
    const sale = target('venda', { pdv: true, unitId: 'unidade-2' });
    const loose = target('venda', { pdv: true });
    for (const units of [[], ['unidade-1'], 'all' as const]) await expect(link(service, ctx({ businessUnitIds: units }), conversation.id, sale)).rejects.toMatchObject({ statusCode: 404 });
    await link(service, ctx(), conversation.id, loose);
    await link(service, ctx({ businessUnitIds: ['unidade-2'] }), conversation.id, sale, 'chave-sintetica-0002');
    const seen = await service.timelineFor(ctx({ businessUnitIds: ['unidade-1'] }), conversation.id);
    expect(seen.links.map((row) => row.targetId)).toEqual([loose.id]);
    expect(seen.partial).toBe(true);
    expect(JSON.stringify(seen)).not.toContain(sale.id);
    const owner = ctx({ actorId: 'dona', access: access([], { isOwner: true }) });
    expect((await service.timelineFor(owner, conversation.id)).links).toHaveLength(2);
  });

  it('cobrança segue dono, centro de custo e conta; nota segue o dono da origem', async () => {
    const { service, target, opened } = setup();
    const { conversation } = await opened();
    const scoped = ctx({ access: { ...FULL, scopes: { costCenterIds: ['cc1'], bankAccountIds: ['b1'] } } });
    for (const over of [{ costCenterIds: ['cc2'] }, { costCenterIds: [null] }, { costCenterIds: ['cc1', 'cc2'] }, { costCenterIds: ['cc1'], bankAccountId: 'b2' }]) await expect(link(service, scoped, conversation.id, target('cobranca', over))).rejects.toMatchObject({ statusCode: 404 });
    await link(service, scoped, conversation.id, target('cobranca', { costCenterIds: ['cc1'], bankAccountId: 'b1' }));
    const own = ctx({ access: access([['inbox', ['view', 'edit']], ['fiscal', ['view'], true], ['charges', ['view'], true]]) });
    for (const ownerId of ['colega', null]) await expect(link(service, own, conversation.id, target('nota', { ownerId }))).rejects.toMatchObject({ statusCode: 404 });
    await expect(link(service, own, conversation.id, target('cobranca', { ownerId: 'colega' }))).rejects.toMatchObject({ statusCode: 404 });
    await expect(link(service, own, conversation.id, target('nota'), 'chave-sintetica-0002')).resolves.toMatchObject({ kind: 'nota' });
  });

  it('conversa: sem acesso 403; só leitura não liga; "só as suas" e outra empresa → 404', async () => {
    const { store, service, target, opened } = setup();
    const { conversation } = await opened();
    const sale = target('venda');
    await expect(service.timelineFor(ctx({ access: access([['sales', ['view']]]) }), conversation.id)).rejects.toMatchObject({ statusCode: 403 });
    await expect(link(service, ctx({ access: access([['inbox', ['view']], ['sales', ['view']]]) }), conversation.id, sale)).rejects.toMatchObject({ statusCode: 403 });
    const own = ctx({ access: access([['inbox', ['view', 'edit'], true], ['sales', ['view']]]) });
    await expect(link(service, own, conversation.id, sale)).rejects.toMatchObject({ code: 'INBOX_CONVERSATION_NOT_FOUND', statusCode: 404 });
    await expect(service.timelineFor(ctx({ scope: B }), conversation.id)).rejects.toMatchObject({ code: 'INBOX_CONVERSATION_NOT_FOUND', statusCode: 404 });
    store.conversations.find((row) => row.id === conversation.id)!.assigneeActorId = 'u1';
    await expect(link(service, own, conversation.id, sale)).resolves.toMatchObject({ kind: 'venda' });
  });

  it('PONTOS-W2: escolher a oportunidade troca a anterior; repetir não grava de novo; tirar guarda a linha e a trilha', async () => {
    const { store, service, opened, target } = setup();
    const { conversation } = await opened();
    const [first, second, sale] = [target('oportunidade'), target('oportunidade'), target('venda')];
    await service.linkConversation(ctx(), { conversationId: conversation.id, kind: 'venda', targetId: sale.id, idempotencyKey: 'venda-da-conversa' });
    const active = () => store.storedLinks.filter((link) => !link.unlinkedAt).map((link) => link.targetId);
    const choose = (opportunityId: string | null, who = ctx()) => service.chooseOpportunity(who, { conversationId: conversation.id, opportunityId });
    expect(await choose(first.id)).toEqual({ opportunityId: first.id });
    expect(await choose(first.id, ctx({ actorId: 'u2' }))).toEqual({ opportunityId: first.id });
    expect(active()).toEqual([sale.id, first.id]);
    await choose(second.id);
    expect(active()).toEqual([sale.id, second.id]);
    expect(await choose(null)).toEqual({ opportunityId: null });
    await choose(null);
    expect(active()).toEqual([sale.id]);
    // Escolher de novo uma que já foi tirada abre outro vínculo.
    await choose(first.id);
    expect(active()).toEqual([sale.id, first.id]);
    expect(store.trail.filter((row) => row.metadata.kind === 'oportunidade').map((row) => row.action)).toEqual(
      ['conversation.link_created', 'conversation.link_removed', 'conversation.link_created', 'conversation.link_removed', 'conversation.link_created']);
  });

  it('PONTOS-W2: oportunidade de colega ou de outra empresa → 404 e nada muda; a de colega já ligada não é tirada nem anunciada', async () => {
    const { store, service, opened, target } = setup();
    const { conversation } = await opened();
    const [mine, colleague, foreign] = [target('oportunidade'), target('oportunidade', { ownerId: 'u2' }), target('oportunidade', { ...B })];
    const own = ctx({ access: access([['inbox', ['view', 'edit']], ['sales', ['view'], true]]) });
    await service.chooseOpportunity(ctx(), { conversationId: conversation.id, opportunityId: colleague.id });
    for (const opportunityId of [colleague.id, foreign.id, conversation.id]) {
      await expect(service.chooseOpportunity(own, { conversationId: conversation.id, opportunityId })).rejects.toMatchObject({ code: 'INBOX_LINK_TARGET_NOT_FOUND', statusCode: 404 });
    }
    await service.chooseOpportunity(own, { conversationId: conversation.id, opportunityId: mine.id });
    expect(store.storedLinks.filter((link) => !link.unlinkedAt).map((link) => link.targetId)).toEqual([colleague.id, mine.id]);
    const readOnly = ctx({ access: access([['inbox', ['view']], ['sales', ['view']]]) });
    await expect(service.chooseOpportunity(readOnly, { conversationId: conversation.id, opportunityId: null })).rejects.toMatchObject({ code: 'ACCESS_ACTION_DENIED' });
  });

  it('chave de idempotência inválida → 400', async () => {
    const { service, target, opened } = setup();
    const { conversation } = await opened();
    await expect(link(service, ctx(), conversation.id, target('venda'), 'x')).rejects.toMatchObject({ code: 'INBOX_LINK_KEY_INVALID', statusCode: 400 });
  });
});
