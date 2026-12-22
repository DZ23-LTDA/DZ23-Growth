import { describe, expect, it } from 'vitest';

import { ConsentService, InMemoryMessagingPolicyRepository, MessagingPolicyService, canonicalPhone, dunningWhatsappPolicy, subjectHash } from '../api/src/messaging-policy/index.js';

import type { MemoryContact, PolicyRequest, RecordConsentInput } from '../api/src/messaging-policy/index.js';

/*
 * F7-A3 (REQ-F7-007, 008 e 009): consentimento da PESSOA, em qualquer identidade, com o mesmo código que roda no Postgres.
 * Dados SINTETICO.
 */
const A = { tenantId: 't-sintetico', companyId: 'empresa-a' };
const B = { tenantId: 't-sintetico', companyId: 'empresa-b' };
const F = '5511987654321';
const OTHER = '5511900001111';
const BSUID = 'BR.13491208655302741918';
const START = new Date('2027-01-04T12:00:00.000Z');
const NOTICE = 'Aceito receber avisos e ofertas da Loja SINTETICA pelo WhatsApp.';
const grant = (over: Partial<RecordConsentInput> = {}): RecordConsentInput => ({ action: 'concedido', purpose: 'todas', origin: 'presencial', noticeText: NOTICE, ...over });
const revoke = (over: Partial<RecordConsentInput> = {}): RecordConsentInput => ({ action: 'revogado', purpose: 'todas', origin: 'telefone', ...over });

function setup() {
  const repository = new InMemoryMessagingPolicyRepository();
  let now = START;
  repository.clock = () => now;
  const consents = new ConsentService({ repository, transaction: (scope, work) => repository.transaction(scope, work) });
  const policy = new MessagingPolicyService(repository);
  let sequence = 0;
  const id = () => `00000000-0000-4000-8000-${String((sequence += 1)).padStart(12, '0')}`;
  const contact = (identities: Array<[string, string]>, over: Partial<MemoryContact> = {}) => {
    const row: MemoryContact = { ...A, id: id(), channel: 'meta_whatsapp', externalId: identities[0]?.[1] ?? id(), phone: null, partyId: null, mergedIntoId: null, assignees: [], ...over };
    repository.contacts.push(row);
    for (const [kind, value] of identities) repository.identities.push({ tenantId: row.tenantId, companyId: row.companyId, contactId: row.id, kind, value, replaced: false });
    return row;
  };
  const party = (phone: string | null, over: Record<string, unknown> = {}) => {
    const row = { ...A, id: id(), phone, ownerId: 'u1', active: true, dunningOptedOut: false, dunningChannels: null as string[] | null, ...over };
    repository.parties.push(row);
    return row;
  };
  const inbound = (contactId: string, body: string, over: Record<string, unknown> = {}) => {
    const row = { ...A, id: id(), contactId, channel: 'meta_whatsapp' as const, direction: 'inbound', kind: 'text', body, createdAt: now, ...over };
    repository.messages.push(row);
    return row;
  };
  repository.templates.push({ ...A, id: id(), name: 'cobranca_vencida', language: 'pt_BR', category: 'utilidade', bodyText: 'Olá {{1}}', variables: ['1'], supported: true, status: 'APPROVED', metaTemplateId: '1', syncedAt: START });
  const can = (to: PolicyRequest['to'], over: Partial<PolicyRequest> = {}, scope = A) => repository.transaction(scope, async (tx) => {
    const decision = await policy.canSend(tx, scope, {
      to, channel: 'meta_whatsapp', kind: 'modelo', initiative: 'empresa', category: 'utilidade', template: { name: 'cobranca_vencida', language: 'pt_BR', params: ['Ana'] }, ...over,
    });
    return decision.allowed ? decision.mode : decision.code;
  });
  const reply = { kind: 'livre', initiative: 'resposta', template: null } as const;
  const record = (contactId: string, value: RecordConsentInput, scope = A) => consents.record(scope, { contactId }, value, { actorId: 'atendente-1' });
  const word = (messageId: string, scope = A) => repository.transaction(scope, (tx) => consents.applyInboundMessage(tx, scope, messageId));
  return { repository, consents, policy, contact, party, inbound, can, reply, record, word, advance: (ms: number) => { now = new Date(now.getTime() + ms); }, get now() { return now; } };
}

describe('registro do consentimento', () => {
  it('guarda quando, como, por quem e o texto mostrado; revogar não exige texto; nada some da trilha', async () => {
    const t = setup();
    const { id } = t.contact([['telefone', F]]);
    expect(await t.can({ contactId: id })).toBe('MESSAGING_CONSENT_REQUIRED');
    const given = await t.record(id, grant({ evidenceMessageId: t.inbound(id, 'Aceito').id }));
    expect(given.event).toMatchObject({ action: 'concedido', purpose: 'todas', origin: 'presencial', noticeText: NOTICE, createdBy: 'atendente-1', occurredAt: START, recordedAt: START });
    expect(await t.can({ contactId: id })).toBe('modelo');
    t.advance(1000);
    await t.record(id, revoke());
    expect(await t.can({ contactId: id })).toBe('MESSAGING_OPTED_OUT');
    t.advance(1000);
    await t.record(id, grant());
    expect(await t.can({ contactId: id })).toBe('modelo');
    const view = await t.consents.view(A, { contactId: id });
    expect(view.events.map((event) => event.action)).toEqual(['concedido', 'revogado', 'concedido']);
    expect(view.status).toMatchObject({ utilidade: { status: 'concedido' }, marketing: { status: 'concedido' } });
  });

  it('dar exige o texto mostrado; data no futuro, origem reservada e prova de outro contato são recusadas', async () => {
    const t = setup();
    const { id } = t.contact([['telefone', F]]);
    const stranger = t.inbound(t.contact([['telefone', OTHER]]).id, 'Aceito');
    const cases: Array<[RecordConsentInput, string, number]> = [
      [grant({ noticeText: '  ' }), 'MESSAGING_CONSENT_NOTICE_REQUIRED', 422],
      [{ action: 'concedido', purpose: 'todas', origin: 'presencial' }, 'MESSAGING_CONSENT_NOTICE_REQUIRED', 422],
      [grant({ occurredAt: new Date(START.getTime() + 60_000) }), 'MESSAGING_CONSENT_INVALID', 422],
      [grant({ evidenceMessageId: stranger.id }), 'MESSAGING_CONSENT_INVALID', 422],
      [{ ...revoke(), origin: 'palavra' } as unknown as RecordConsentInput, 'MESSAGING_CONSENT_INVALID', 422],
    ];
    for (const [value, code, statusCode] of cases) await expect(t.record(id, value)).rejects.toMatchObject({ code, statusCode });
    expect(t.repository.events).toHaveLength(0);
  });

  it('a mesma chave devolve o mesmo registro; com outro conteúdo, 409', async () => {
    const t = setup();
    const { id } = t.contact([['telefone', F]]);
    const first = await t.record(id, grant({ idempotencyKey: 'chave-SINTETICA-1' }));
    const again = await t.record(id, grant({ idempotencyKey: 'chave-SINTETICA-1' }));
    expect([first.replayed, again.replayed, again.event.id]).toEqual([false, true, first.event.id]);
    await expect(t.record(id, revoke({ idempotencyKey: 'chave-SINTETICA-1' }))).rejects.toMatchObject({ code: 'MESSAGING_CONSENT_KEY_REUSED', statusCode: 409 });
    expect(t.repository.events).toHaveLength(1);
  });

  it('por finalidade: utilidade não libera marketing; sair de marketing não corta utilidade; voltar só em utilidade mantém marketing barrado', async () => {
    const t = setup();
    const { id } = t.contact([['telefone', F]]);
    const status = async () => {
      const { status: value } = await t.consents.view(A, { contactId: id });
      return [value.utilidade.status, value.marketing.status];
    };
    await t.record(id, grant({ purpose: 'utilidade' }));
    expect(await status()).toEqual(['concedido', 'sem_registro']);
    await t.record(id, grant({ purpose: 'marketing' }));
    await t.record(id, revoke({ purpose: 'marketing' }));
    expect(await status()).toEqual(['concedido', 'revogado']);
    await t.record(id, revoke());
    await t.record(id, grant({ purpose: 'utilidade' }));
    expect(await status()).toEqual(['concedido', 'revogado']);
  });

  it('empresa B não vê, não grava e não herda; contato inexistente responde igual', async () => {
    const t = setup();
    const { id } = t.contact([['telefone', F]]);
    const inB = t.contact([['telefone', F]], B);
    await t.record(id, revoke());
    for (const target of [id, '00000000-0000-4000-8000-999999999999']) {
      await expect(t.record(target, grant(), B)).rejects.toMatchObject({ code: 'MESSAGING_CONTACT_NOT_FOUND', statusCode: 404 });
      await expect(t.consents.view(B, { contactId: target })).rejects.toMatchObject({ statusCode: 404 });
      await expect(t.can({ contactId: target }, {}, B)).rejects.toMatchObject({ statusCode: 404 });
    }
    expect((await t.consents.view(B, { contactId: inB.id })).status.utilidade.status).toBe('sem_registro');
  });
});

describe('a palavra SAIR', () => {
  it('bloqueia, repete sem duplicar e não confunde frase comum', async () => {
    const t = setup();
    const { id } = t.contact([['telefone', F]]);
    await t.record(id, grant());
    t.advance(1000);
    expect(await t.word(t.inbound(id, 'vou sair às 18h').id)).toEqual({ optOut: false });
    expect(await t.can({ contactId: id })).toBe('modelo');
    const message = t.inbound(id, ' Sair. 🙏');
    const first = await t.word(message.id);
    expect(first).toMatchObject({ optOut: true, created: true });
    expect(await t.word(message.id)).toEqual({ ...first, created: false });
    expect(t.repository.events.at(-1)).toMatchObject({ action: 'revogado', purpose: 'todas', origin: 'palavra', evidenceMessageId: message.id, createdBy: 'sistema:opt-out', noticeText: null });
    expect(JSON.stringify(t.repository.events)).not.toMatch(/Sair\.|5511987654321/u);
    expect(await t.can({ contactId: id })).toBe('MESSAGING_OPTED_OUT');
    expect(await t.can({ contactId: id }, t.reply)).toBe('MESSAGING_OPTED_OUT');
    expect(await t.can({ contactId: id }, { ...t.reply, initiative: 'confirmacao_saida' })).toBe('livre');
    t.advance(1000);
    t.inbound(id, 'Oi, uma dúvida');
    expect(await t.can({ contactId: id }, t.reply)).toBe('livre');
    expect(await t.can({ contactId: id })).toBe('MESSAGING_OPTED_OUT');
  });

  it('mensagem nossa, de áudio ou de outra empresa não descadastra', async () => {
    const t = setup();
    const { id } = t.contact([['telefone', F]]);
    expect(await t.word(t.inbound(id, 'SAIR', { direction: 'outbound' }).id)).toEqual({ optOut: false });
    expect(await t.word(t.inbound(id, 'SAIR', { kind: 'audio' }).id)).toEqual({ optOut: false });
    await expect(t.word(t.inbound(id, 'SAIR').id, B)).rejects.toMatchObject({ statusCode: 404 });
    expect(t.repository.events).toHaveLength(0);
  });
});

describe('o bloqueio é da pessoa', () => {
  it('saiu pelo telefone, depois só aparece o BSUID; e o contrário', async () => {
    const t = setup();
    const known = t.contact([['telefone', F], ['bsuid', BSUID]]);
    await t.word(t.inbound(known.id, 'SAIR').id);
    // Outro canal da empresa, conhecido só por uma das identidades.
    for (const identity of [['telefone', F], ['bsuid', BSUID]] as Array<[string, string]>) {
      const other = t.contact([identity], { channel: 'evolution' });
      expect(await t.can({ contactId: other.id })).toBe('MESSAGING_OPTED_OUT');
    }
  });

  it('o nono dígito não esconde o bloqueio', async () => {
    expect(canonicalPhone('551187654321')).toBe(F);
    expect(canonicalPhone('+55 (11) 98765-4321')).toBe(F);
    expect(canonicalPhone('551133334444')).toBe('551133334444');
    expect(canonicalPhone('15551234567')).toBe('15551234567');
    expect(subjectHash(A, 'telefone', '551187654321')).toBe(subjectHash(A, 'telefone', F));
    expect(subjectHash(B, 'telefone', F)).not.toBe(subjectHash(A, 'telefone', F));
    const t = setup();
    await t.word(t.inbound(t.contact([['telefone', '551187654321']]).id, 'SAIR').id);
    expect(await t.can({ contactId: t.contact([['telefone', F]], { channel: 'evolution' }).id })).toBe('MESSAGING_OPTED_OUT');
  });

  it('juntar contatos: basta um bloqueado para o contato que fica estar bloqueado, em qualquer direção', async () => {
    for (const blockedStays of [true, false]) {
      const t = setup();
      const blocked = t.contact([['telefone', F]]);
      const allowed = t.contact([['bsuid', BSUID]]);
      await t.word(t.inbound(blocked.id, 'SAIR').id);
      // O consentimento é MAIS NOVO que o bloqueio, mas de outro contato: na dúvida, bloqueia.
      await t.record(allowed.id, grant());
      expect(await t.can({ contactId: allowed.id })).toBe('modelo');
      const [stays, leaves] = blockedStays ? [blocked, allowed] : [allowed, blocked];
      t.repository.merge(leaves.id, stays.id);
      for (const id of [stays.id, leaves.id]) expect(await t.can({ contactId: id })).toBe('MESSAGING_OPTED_OUT');
      // E o telefone sair do contato depois da junção não desfaz.
      t.repository.releaseIdentity(stays.id, 'telefone', F);
      expect(await t.can({ contactId: stays.id })).toBe('MESSAGING_OPTED_OUT');
      await t.record(stays.id, grant());
      expect(await t.can({ contactId: stays.id })).toBe('modelo');
    }
  });

  it('J-4: na junção o bloqueio passa e o consentimento não; o de quem fica continua valendo', async () => {
    const t = setup();
    const { id: partyId } = t.party(F);
    const absorbed = t.contact([['telefone', F]], { partyId });
    const stays = t.contact([['bsuid', BSUID]], { partyId });
    await t.record(absorbed.id, grant());
    t.repository.merge(absorbed.id, stays.id);
    for (const to of [{ contactId: stays.id }, { contactId: absorbed.id }, { partyId, phone: F }]) expect(await t.can(to)).toBe('MESSAGING_CONSENT_REQUIRED');
    const u = setup();
    const gone = u.contact([['telefone', F]]);
    const kept = u.contact([['bsuid', BSUID]]);
    await u.record(kept.id, grant());
    u.repository.merge(gone.id, kept.id);
    expect(await u.can({ contactId: gone.id })).toBe('modelo');
  });

  it('número que mudou de dono: o novo dono não herda o consentimento, e o antigo continua bloqueado', async () => {
    const t = setup();
    const old = t.contact([['telefone', F], ['bsuid', 'BR.111']]);
    await t.record(old.id, grant());
    t.repository.releaseIdentity(old.id, 'telefone', F);
    const fresh = t.contact([['telefone', F], ['bsuid', 'BR.222']]);
    expect(await t.can({ contactId: fresh.id })).toBe('MESSAGING_CONSENT_REQUIRED');
    expect(await t.can({ contactId: old.id })).toBe('modelo');
    await t.record(old.id, revoke());
    await t.record(fresh.id, grant());
    expect(await t.can({ contactId: fresh.id })).toBe('modelo');
    expect(await t.can({ contactId: old.id })).toBe('MESSAGING_OPTED_OUT');
  });

  it('dois contatos do mesmo cadastro: o bloqueio de um barra o outro até ele mesmo consentir; quem saiu continua fora', async () => {
    const t = setup();
    const { id: partyId } = t.party(F);
    const one = t.contact([['telefone', F]], { partyId });
    const two = t.contact([['telefone', OTHER]], { partyId });
    await t.record(two.id, grant());
    await t.word(t.inbound(one.id, 'SAIR').id);
    expect(await t.can({ contactId: two.id })).toBe('MESSAGING_OPTED_OUT');
    await t.record(two.id, grant());
    expect(await t.can({ contactId: two.id })).toBe('modelo');
    expect(await t.can({ contactId: one.id })).toBe('MESSAGING_OPTED_OUT');
  });
});

describe('cobrança por cadastro (régua)', () => {
  it('vale o bloqueio e o consentimento do contato ligado; sem registro não envia', async () => {
    const t = setup();
    const { id: partyId } = t.party(F);
    const to = { partyId, phone: F };
    expect(await t.can(to)).toBe('MESSAGING_CONSENT_REQUIRED');
    const { id } = t.contact([['telefone', F]], { partyId });
    await t.record(id, grant({ purpose: 'utilidade' }));
    expect(await t.can(to)).toBe('modelo');
    await t.word(t.inbound(id, 'SAIR').id);
    expect(await t.can(to)).toBe('MESSAGING_OPTED_OUT');
  });

  it('bloqueio vale mesmo com o contato ainda não ligado ao cadastro; consentimento, não', async () => {
    const t = setup();
    const { id: partyId } = t.party(F);
    const { id } = t.contact([['telefone', F]]);
    await t.record(id, grant());
    expect(await t.can({ partyId, phone: F })).toBe('MESSAGING_CONSENT_REQUIRED');
    await t.word(t.inbound(id, 'SAIR').id);
    expect(await t.can({ partyId, phone: F })).toBe('MESSAGING_OPTED_OUT');
  });

  it('consentimento registrado no cadastro, para quem nunca escreveu, vale só para aquele telefone', async () => {
    const t = setup();
    const { id: partyId } = t.party(F);
    await t.consents.record(A, { partyId }, grant({ purpose: 'utilidade' }), { actorId: 'u1' });
    expect(await t.can({ partyId, phone: F })).toBe('modelo');
    expect(await t.can({ partyId, phone: OTHER })).toBe('MESSAGING_CONSENT_REQUIRED');
    await t.consents.record(A, { partyId }, revoke(), { actorId: 'u1' });
    for (const phone of [F, OTHER]) expect(await t.can({ partyId, phone })).toBe('MESSAGING_OPTED_OUT');
    const { id: noPhone } = t.party(null);
    await expect(t.consents.record(A, { partyId: noPhone }, grant(), { actorId: 'u1' })).rejects.toMatchObject({ code: 'MESSAGING_PHONE_REQUIRED', statusCode: 422 });
  });

  it('a saída da régua (link ou SAIR na cobrança) e "WhatsApp fora dos canais" barram o que a empresa inicia', async () => {
    const t = setup();
    for (const over of [{ dunningOptedOut: true }, { dunningChannels: ['email'] }]) {
      const phone = `55119${String(70_000_000 + t.repository.parties.length)}`;
      const { id: partyId } = t.party(phone, over);
      const linked = t.contact([['telefone', phone]], { partyId });
      await t.record(linked.id, grant());
      expect(await t.can({ partyId, phone })).toBe('MESSAGING_OPTED_OUT');
      expect(await t.can({ contactId: linked.id })).toBe('MESSAGING_OPTED_OUT');
      const loose = t.contact([['telefone', phone]], { channel: 'evolution' });
      await t.record(loose.id, grant());
      expect(await t.can({ contactId: loose.id })).toBe('MESSAGING_OPTED_OUT');
    }
  });
});

describe('a régua pula só o WhatsApp, com o motivo', () => {
  it('sem consentimento, saiu, modelo fora de uso, variável a menos, cadastro inexistente; queda do banco sobe', async () => {
    const t = setup();
    const { id: partyId } = t.party(F);
    const skip = (over: Record<string, unknown> = {}, template: Record<string, unknown> = {}) => t.repository.transaction(A, (tx) => dunningWhatsappPolicy(t.policy)(tx, A, {
      partyId, phone: F, template: { name: 'cobranca_vencida', language: 'pt_BR', params: ['Ana'], ...template }, ...over,
    }));
    expect(await skip()).toBe('whatsapp_sem_consentimento');
    await t.consents.record(A, { partyId }, grant({ purpose: 'utilidade' }), { actorId: 'u1' });
    expect(await skip()).toBeNull();
    expect(await skip({}, { name: 'outro' })).toBe('whatsapp_sem_modelo_aprovado');
    expect(await skip({}, { params: [] })).toBe('whatsapp_sem_modelo_aprovado');
    expect(await skip({ partyId: '00000000-0000-4000-8000-999999999999' })).toBe('sem_contato');
    await t.consents.record(A, { partyId }, revoke(), { actorId: 'u1' });
    expect(await skip()).toBe('cliente_optou_por_nao_receber');
    t.repository.states = async () => { throw new Error('banco fora'); };
    await expect(skip()).rejects.toThrow('banco fora');
  });
});

describe('a decisão usa o banco e falha fechada', () => {
  it('a janela é a do canal pedido e do cliente; mensagem nossa não abre', async () => {
    const t = setup();
    const { id } = t.contact([['telefone', F]]);
    expect(await t.can({ contactId: id }, t.reply)).toBe('MESSAGING_WINDOW_CLOSED');
    t.inbound(id, 'nossa', { direction: 'outbound' });
    t.inbound(id, 'aviso', { kind: 'system' });
    t.inbound(id, 'outro canal', { channel: 'evolution' });
    expect(await t.can({ contactId: id }, t.reply)).toBe('MESSAGING_WINDOW_CLOSED');
    t.inbound(id, 'Oi');
    t.advance(86_399_999);
    expect(await t.can({ contactId: id }, t.reply)).toBe('livre');
    t.advance(1);
    expect(await t.can({ contactId: id }, t.reply)).toBe('MESSAGING_WINDOW_CLOSED');
  });

  it('modelo inexistente ou de outra empresa não envia; erro de leitura sobe e não vira permissão', async () => {
    const t = setup();
    const { id } = t.contact([['telefone', F]]);
    await t.record(id, grant());
    for (const template of [null, { name: 'nao_existe', language: 'pt_BR', params: [] }, { name: 'cobranca_vencida', language: 'en_US', params: ['Ana'] }]) {
      expect(await t.can({ contactId: id }, { template })).toBe('MESSAGING_TEMPLATE_NOT_APPROVED');
    }
    await expect(t.can({ contactId: id }, { template: { name: 'cobranca_vencida', language: 'pt_BR', params: [] } })).rejects.toMatchObject({ code: 'MESSAGING_TEMPLATE_PARAMS_INVALID', statusCode: 422 });
    t.repository.states = async () => { throw new Error('banco fora'); };
    await expect(t.can({ contactId: id })).rejects.toThrow('banco fora');
  });
});
