import { createHash, randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import {
  InMemoryQuoteShareLinks,
  PublicQuoteRateLimiter,
  QUOTE_EMAIL_HOURLY_LIMIT,
  QUOTE_SHARE_MAX_DAYS,
  QuoteShareError,
  QuoteShareService,
  SimulatedQuoteEmailSender,
  hashQuoteToken,
  quoteLinkExpiry,
} from '../api/src/sales/quote-share.service.js';
import { inMemorySalesStore } from '../api/src/sales/sales.service.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { QuoteShareContext } from '../api/src/sales/quote-share.service.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';

/*
 * F2-C9: orçamento por link — serviço sem banco (o Postgres real está em
 * quote-share.integration.test.ts, banco dz23_f2_c9):
 *   - o token (32 bytes aleatórios, base64url) só sai na criação; o repositório guarda só o SHA-256;
 *   - link vencido, revogado, de orçamento convertido/expirado ou inexistente: o mesmo 404;
 *   - decisão aprovada muda o orçamento para `aprovado`, grava auditoria `system` com o nome;
 *     segunda decisão diferente 409 QUOTE_ALREADY_DECIDED; a mesma decisão repetida devolve o mesmo
 *     resultado (idempotente) sem segunda auditoria;
 *   - a resposta pública não traz custo, observação interna, dono nem ids internos;
 *   - e-mail só pela porta (simulador), exige o link ativo do orçamento, 20 por hora por empresa.
 */
const scope = { tenantId: 'tenant-c9', companyId: 'empresa-a' };
const otherScope = { tenantId: 'tenant-c9', companyId: 'empresa-b' };
const BASE = 'https://app.exemplo.test';
const TODAY = '2026-12-02';
const START = new Date('2026-12-02T15:00:00.000Z');

async function fixture(options: { email?: boolean } = {}) {
  const store = inMemorySalesStore();
  const parties = new InMemoryPartiesRepository();
  const links = new InMemoryQuoteShareLinks();
  const email = new SimulatedQuoteEmailSender();
  let clock = START.getTime();
  const cliente = await parties.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Bom Ltda' }, 'user-dono');
  const service = new QuoteShareService({
    store,
    links,
    parties,
    seller: { seller: async (s) => (s.companyId === scope.companyId ? { name: 'Loja do Teste', email: 'contato@loja.exemplo.test', city: 'Curitiba', state: 'PR' } : { name: 'Outra' }) },
    ...(options.email === false ? {} : { email }),
    publicBaseUrl: BASE,
    ipHashKey: 'chave-de-teste-do-hash-de-ip-com-32+caracteres',
    now: () => new Date(clock),
    today: () => new Date(clock).toISOString().slice(0, 10),
  });
  const audits: Array<{ event: AuditEvent }> = [];
  const context = (actorId = 'user-dono', denied = false): QuoteShareContext => ({
    scope,
    actorId,
    audit: async (event) => { audits.push({ event }); },
    authorize: () => { if (denied) throw new QuoteShareError('QUOTE_SHARE_NOT_ALLOWED'); },
  });
  let number = 0;
  async function quote(overrides: Partial<SalesDocumentDraft> = {}, inScope = scope) {
    number += 1;
    return store.transaction(inScope, (tx) => store.repository.create(tx, inScope, {
      kind: 'orcamento',
      number,
      partyId: cliente.id,
      issueDate: TODAY,
      validUntil: '2026-12-20',
      ownerId: 'user-dono',
      items: [{ itemId: randomUUID(), description: 'Consultoria', quantity: '2', unitPriceCents: 10000, costCents: 4000 }],
      notes: 'Entrega em 5 dias úteis.',
      internalNotes: 'Margem apertada, não dar mais desconto.',
      fiscalNotes: 'Nota de serviço.',
      ...overrides,
    } as SalesDocumentDraft, 'user-dono'));
  }
  const tokenOf = (url: string) => url.slice(`${BASE}/orcamento/`.length);
  const advance = (ms: number) => { clock += ms; };
  return { store, parties, links, email, service, audits, context, quote, tokenOf, advance, cliente };
}

async function errorOf(promise: Promise<unknown>): Promise<QuoteShareError & { statusCode: number; code: string }> {
  try {
    await promise;
  } catch (error) {
    return error as QuoteShareError & { statusCode: number; code: string };
  }
  throw new Error('esperava erro');
}

describe('F2-C9: criar e revogar o link', () => {
  it('o token só sai na criação (32 bytes base64url); o repositório guarda só o SHA-256', async () => {
    const f = await fixture();
    const doc = await f.quote();
    const shared = await f.service.share(f.context(), doc.id);
    expect(shared.url.startsWith(`${BASE}/orcamento/`)).toBe(true);
    const token = f.tokenOf(shared.url);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    const stored = JSON.stringify(f.links.dump());
    expect(stored).not.toContain(token);
    expect(stored).toContain(createHash('sha256').update(token).digest('hex'));
    expect(hashQuoteToken(token)).toBe(createHash('sha256').update(token).digest('hex'));
    // A trilha também não leva o token.
    expect(JSON.stringify(f.audits)).not.toContain(token);
    expect(f.audits.map((row) => row.event.action)).toContain('sales.quote.share');
  });

  it('gerar o link marca o orçamento em rascunho como enviado', async () => {
    const f = await fixture();
    const doc = await f.quote();
    await f.service.share(f.context(), doc.id);
    expect((await f.store.repository.get(scope, doc.id))?.status).toBe('enviado');
  });

  it('expira no fim da validade do orçamento (Brasília), no máximo 60 dias; sem validade, 60 dias', async () => {
    expect(QUOTE_SHARE_MAX_DAYS).toBe(60);
    expect(quoteLinkExpiry('2026-12-20', START)?.toISOString()).toBe('2026-12-21T02:59:59.999Z');
    expect(quoteLinkExpiry('2027-12-31', START)?.toISOString()).toBe(new Date(START.getTime() + 60 * 86_400_000).toISOString());
    expect(quoteLinkExpiry(undefined, START)?.toISOString()).toBe(new Date(START.getTime() + 60 * 86_400_000).toISOString());
    expect(quoteLinkExpiry('2026-12-01', START)).toBeNull();
    const f = await fixture();
    const doc = await f.quote();
    expect((await f.service.share(f.context(), doc.id)).expiresAt).toBe('2026-12-21T02:59:59.999Z');
  });

  it('só orçamento em rascunho, enviado ou aprovado; validade vencida 422; quem não pode editar não gera', async () => {
    const f = await fixture();
    const sale = await f.quote({ kind: 'pedido', status: 'aberto' } as Partial<SalesDocumentDraft>);
    expect((await errorOf(f.service.share(f.context(), sale.id))).code).toBe('QUOTE_SHARE_NOT_ALLOWED');
    const old = await f.quote({ issueDate: '2026-11-01', validUntil: '2026-11-30' });
    const expired = await errorOf(f.service.share(f.context(), old.id));
    expect([expired.statusCode, expired.code]).toEqual([422, 'QUOTE_SHARE_EXPIRED']);
    const doc = await f.quote();
    expect((await errorOf(f.service.share(f.context('user-x', true), doc.id))).code).toBe('QUOTE_SHARE_NOT_ALLOWED');
    expect((await errorOf(f.service.share(f.context(), randomUUID()))).code).toBe('SALES_DOCUMENT_NOT_FOUND');
  });

  it('gerar de novo revoga o link anterior; revogar deixa o link em 404', async () => {
    const f = await fixture();
    const doc = await f.quote();
    const first = f.tokenOf((await f.service.share(f.context(), doc.id)).url);
    const second = f.tokenOf((await f.service.share(f.context(), doc.id)).url);
    expect((await errorOf(f.service.publicView(first))).code).toBe('QUOTE_LINK_NOT_FOUND');
    expect((await f.service.publicView(second)).quote.number).toBe(doc.number);
    expect(await f.service.revoke(f.context(), doc.id)).toEqual({ revoked: 1 });
    expect(await f.service.revoke(f.context(), doc.id)).toEqual({ revoked: 0 });
    expect((await errorOf(f.service.publicView(second))).code).toBe('QUOTE_LINK_NOT_FOUND');
  });
});

describe('F2-C9: página pública', () => {
  it('mostra empresa, cliente, itens, totais, validade e condições — sem custo, observação interna, dono nem ids internos', async () => {
    const f = await fixture();
    const doc = await f.quote({ installments: [{ number: 1, dueDate: '2026-12-30', amountCents: 20000, method: 'pix' }] });
    const token = f.tokenOf((await f.service.share(f.context(), doc.id)).url);
    const view = await f.service.publicView(token);
    expect(view.seller.name).toBe('Loja do Teste');
    expect(view.customer.name).toBe('Cliente Bom Ltda');
    expect(view.quote).toMatchObject({ number: doc.number, status: 'enviado', issueDate: TODAY, validUntil: '2026-12-20', notes: 'Entrega em 5 dias úteis.' });
    expect(view.quote.items).toEqual([{ description: 'Consultoria', quantity: '2', unitPriceCents: 10000, discountCents: 0, totalCents: 20000 }]);
    expect(view.quote.totals.totalCents).toBe(20000);
    expect(view.quote.installments).toEqual([{ number: 1, dueDate: '2026-12-30', amountCents: 20000, method: 'pix' }]);
    expect(view.decision).toBeNull();
    const json = JSON.stringify(view);
    for (const forbidden of ['costCents', 'internalNotes', 'fiscalNotes', 'ownerId', 'partyId', 'itemId', doc.id, 'Margem apertada', 'Nota de serviço', 'user-dono', 'tokenHash']) {
      expect(json, forbidden).not.toContain(forbidden);
    }
  });

  it('registra quando o cliente abriu pela primeira vez', async () => {
    const f = await fixture();
    const doc = await f.quote();
    const token = f.tokenOf((await f.service.share(f.context(), doc.id)).url);
    expect(f.links.dump()[0]?.viewedAt).toBeUndefined();
    await f.service.publicView(token);
    const first = f.links.dump()[0]?.viewedAt;
    expect(first).toBe(START.toISOString());
    f.advance(60_000);
    await f.service.publicView(token);
    expect(f.links.dump()[0]?.viewedAt).toBe(first);
  });

  it('token inválido, revogado, vencido, de orçamento convertido ou expirado: o mesmo 404 QUOTE_LINK_NOT_FOUND', async () => {
    const f = await fixture();
    const invalid = await errorOf(f.service.publicView('curto'));
    expect([invalid.statusCode, invalid.code]).toEqual([404, 'QUOTE_LINK_NOT_FOUND']);
    const unknown = await errorOf(f.service.publicView('A'.repeat(43)));
    expect(unknown.message).toBe(invalid.message);

    const vencido = await f.quote();
    const vencidoToken = f.tokenOf((await f.service.share(f.context(), vencido.id)).url);
    const convertido = await f.quote();
    const convertidoToken = f.tokenOf((await f.service.share(f.context(), convertido.id)).url);
    await f.store.transaction(scope, (tx) => f.store.repository.transition(tx, scope, convertido.id, 'convertido', 'user-dono'));
    expect((await errorOf(f.service.publicView(convertidoToken))).code).toBe('QUOTE_LINK_NOT_FOUND');
    expect((await errorOf(f.service.decide(convertidoToken, { decision: 'aprovado', name: 'Maria' }, { ip: '203.0.113.9', audit: async () => undefined }))).code).toBe('QUOTE_LINK_NOT_FOUND');

    const expirado = await f.quote();
    const expiradoToken = f.tokenOf((await f.service.share(f.context(), expirado.id)).url);
    await f.store.transaction(scope, (tx) => f.store.repository.transition(tx, scope, expirado.id, 'expirado', 'user-dono'));
    expect((await errorOf(f.service.publicView(expiradoToken))).code).toBe('QUOTE_LINK_NOT_FOUND');

    expect((await f.service.publicView(vencidoToken)).quote.number).toBe(vencido.number);
    f.advance(20 * 86_400_000); // passa de 2026-12-20 (fim da validade)
    const expired = await errorOf(f.service.publicView(vencidoToken));
    expect([expired.statusCode, expired.code, expired.message]).toEqual([404, 'QUOTE_LINK_NOT_FOUND', invalid.message]);
  });

  it('link de outra empresa não vaza: o mesmo hash não resolve noutra empresa', async () => {
    const f = await fixture();
    const doc = await f.quote({}, otherScope);
    const shared = await f.service.share({ ...f.context(), scope: otherScope }, doc.id);
    const view = await f.service.publicView(f.tokenOf(shared.url));
    expect(view.seller.name).toBe('Outra');
  });
});

describe('F2-C9: decisão do cliente', () => {
  it('aprovar muda o orçamento para aprovado e grava auditoria de sistema com o nome informado; o IP vai só como hash', async () => {
    const f = await fixture();
    const doc = await f.quote();
    const token = f.tokenOf((await f.service.share(f.context(), doc.id)).url);
    const audits: Array<{ event: AuditEvent; tx: unknown }> = [];
    const result = await f.service.decide(token, { decision: 'aprovado', name: '  Maria   Souza ', comment: 'Pode faturar.' }, {
      ip: '203.0.113.9',
      audit: async (event, tx) => { audits.push({ event, tx }); },
    });
    expect(result).toMatchObject({ decision: 'aprovado', status: 'aprovado', number: doc.number, decidedBy: 'Maria Souza' });
    expect((await f.store.repository.get(scope, doc.id))?.status).toBe('aprovado');
    expect(audits).toHaveLength(1);
    const event = audits[0]!.event;
    expect(event.action).toBe('sales.quote.public_decision');
    expect(event.actorKind).toBe('system');
    expect(event.scope).toEqual(scope);
    expect(event.recordId).toBe(doc.id);
    expect(event.after).toMatchObject({ status: 'aprovado', decision: 'aprovado', decidedByName: 'Maria Souza' });
    expect(event.summary).toContain('Maria Souza');
    const link = f.links.dump()[0]!;
    expect(link).toMatchObject({ decision: 'aprovado', decisionName: 'Maria Souza', decisionComment: 'Pode faturar.' });
    expect(link.decisionIpHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(f.links.dump())).not.toContain('203.0.113.9');
    const events = await f.store.repository.listEvents(scope, doc.id);
    expect(events.at(-1)).toMatchObject({ fromStatus: 'enviado', toStatus: 'aprovado' });
    expect(events.at(-1)?.reason).toContain('Maria Souza');
    expect((await f.service.publicView(token)).decision).toMatchObject({ decision: 'aprovado', name: 'Maria Souza' });
  });

  it('segunda decisão diferente: 409 QUOTE_ALREADY_DECIDED; a mesma repetida devolve o mesmo resultado sem nova auditoria', async () => {
    const f = await fixture();
    const doc = await f.quote();
    const token = f.tokenOf((await f.service.share(f.context(), doc.id)).url);
    let audits = 0;
    const meta = { ip: '203.0.113.9', audit: async () => { audits += 1; } };
    const first = await f.service.decide(token, { decision: 'aprovado', name: 'Maria Souza' }, meta);
    const again = await f.service.decide(token, { decision: 'aprovado', name: 'Maria Souza' }, meta);
    expect(again).toEqual(first);
    expect(audits).toBe(1);
    const refused = await errorOf(f.service.decide(token, { decision: 'recusado', name: 'Maria Souza' }, meta));
    expect([refused.statusCode, refused.code]).toEqual([409, 'QUOTE_ALREADY_DECIDED']);
    expect((await errorOf(f.service.decide(token, { decision: 'aprovado', name: 'Outra Pessoa' }, meta))).code).toBe('QUOTE_ALREADY_DECIDED');
    expect((await f.store.repository.get(scope, doc.id))?.status).toBe('aprovado');
    expect((await f.store.repository.listEvents(scope, doc.id)).filter((event) => event.toStatus === 'aprovado')).toHaveLength(1);
  });

  it('recusar muda para recusado; orçamento já recusado pela empresa: 409', async () => {
    const f = await fixture();
    const doc = await f.quote();
    const token = f.tokenOf((await f.service.share(f.context(), doc.id)).url);
    const result = await f.service.decide(token, { decision: 'recusado', name: 'João', comment: 'Achei caro.' }, { ip: '198.51.100.1', audit: async () => undefined });
    expect(result.status).toBe('recusado');
    const other = await f.quote();
    const otherToken = f.tokenOf((await f.service.share(f.context(), other.id)).url);
    await f.store.transaction(scope, (tx) => f.store.repository.transition(tx, scope, other.id, 'recusado', 'user-dono'));
    expect((await errorOf(f.service.decide(otherToken, { decision: 'aprovado', name: 'João' }, { ip: '198.51.100.1', audit: async () => undefined }))).code).toBe('QUOTE_ALREADY_DECIDED');
  });

  it('F2-FIX14: orçamento já aprovado pela empresa: o cliente não aprova nem recusa pelo link (409 QUOTE_DECISION_CLOSED), nada muda', async () => {
    const f = await fixture();
    const doc = await f.quote();
    const token = f.tokenOf((await f.service.share(f.context(), doc.id)).url);
    await f.store.transaction(scope, (tx) => f.store.repository.transition(tx, scope, doc.id, 'aprovado', 'user-dono'));
    const before = (await f.store.repository.listEvents(scope, doc.id)).length;
    const audits: unknown[] = [];
    const meta = { ip: '198.51.100.1', audit: async (event: unknown) => { audits.push(event); } };
    for (const decision of ['recusado', 'aprovado'] as const) {
      const error = await errorOf(f.service.decide(token, { decision, name: 'Ana' }, meta));
      expect([error.statusCode, error.code]).toEqual([409, 'QUOTE_DECISION_CLOSED']);
    }
    expect((await f.store.repository.get(scope, doc.id))?.status).toBe('aprovado');
    expect((await f.store.repository.listEvents(scope, doc.id)).length).toBe(before);
    expect(f.links.dump()[0]?.decidedAt).toBeUndefined();
    expect(audits).toHaveLength(0);
    // A página pública continua mostrando o orçamento (aprovado), sem decisão do cliente.
    expect((await f.service.publicView(token)).decision).toBeNull();
  });

  it('falha da auditoria desfaz a decisão (nada gravado)', async () => {
    const f = await fixture();
    const doc = await f.quote();
    const token = f.tokenOf((await f.service.share(f.context(), doc.id)).url);
    await expect(f.service.decide(token, { decision: 'aprovado', name: 'Ana' }, { ip: '198.51.100.1', audit: async () => { throw new Error('trilha fora'); } })).rejects.toThrow();
    expect((await f.store.repository.get(scope, doc.id))?.status).toBe('enviado');
    expect(f.links.dump()[0]?.decidedAt).toBeUndefined();
  });

  it('nome obrigatório (2 a 200 caracteres, sem controle) e comentário até 1.000: 400 QUOTE_DECISION_INVALID', async () => {
    const f = await fixture();
    const doc = await f.quote();
    const token = f.tokenOf((await f.service.share(f.context(), doc.id)).url);
    const meta = { ip: '198.51.100.1', audit: async () => undefined };
    for (const input of [
      { decision: 'aprovado' as const, name: ' ' },
      { decision: 'aprovado' as const, name: 'A' },
      { decision: 'aprovado' as const, name: 'x'.repeat(201) },
      { decision: 'aprovado' as const, name: 'Ana\u0000' },
      { decision: 'aprovado' as const, name: 'Ana', comment: 'c'.repeat(1001) },
      { decision: 'talvez' as 'aprovado', name: 'Ana' },
    ]) {
      const error = await errorOf(f.service.decide(token, input, meta));
      expect([error.statusCode, error.code], JSON.stringify(input)).toEqual([400, 'QUOTE_DECISION_INVALID']);
    }
  });
});

describe('F2-C9: envio por e-mail (porta com simulador)', () => {
  it('sem porta de e-mail: 503 QUOTE_EMAIL_NOT_CONFIGURED', async () => {
    const f = await fixture({ email: false });
    const doc = await f.quote();
    const shared = await f.service.share(f.context(), doc.id);
    const error = await errorOf(f.service.sendEmail(f.context(), doc.id, { to: 'cliente@exemplo.test', url: shared.url }));
    expect([error.statusCode, error.code]).toEqual([503, 'QUOTE_EMAIL_NOT_CONFIGURED']);
  });

  it('exige o link ativo DESTE orçamento; envia texto com o link e a validade; auditoria com o e-mail mascarado', async () => {
    const f = await fixture();
    const doc = await f.quote();
    const other = await f.quote();
    expect((await errorOf(f.service.sendEmail(f.context(), doc.id, { to: 'cliente@exemplo.test', url: `${BASE}/orcamento/${'B'.repeat(43)}` }))).code).toBe('QUOTE_LINK_REQUIRED');
    const otherUrl = (await f.service.share(f.context(), other.id)).url;
    expect((await errorOf(f.service.sendEmail(f.context(), doc.id, { to: 'cliente@exemplo.test', url: otherUrl }))).code).toBe('QUOTE_LINK_REQUIRED');
    const shared = await f.service.share(f.context(), doc.id);
    const sent = await f.service.sendEmail(f.context(), doc.id, { to: 'Cliente@Exemplo.test', url: shared.url, message: 'Segue o orçamento combinado.' });
    expect(sent).toMatchObject({ provider: 'simulador', recipient: 'c***@exemplo.test' });
    expect(f.email.outbox).toHaveLength(1);
    const mail = f.email.outbox[0]!;
    expect(mail.to).toBe('cliente@exemplo.test');
    expect(mail.subject).toBe(`Orçamento nº ${doc.number} — Loja do Teste`);
    expect(mail.text).toContain(shared.url);
    expect(mail.text).toContain('Segue o orçamento combinado.');
    expect(mail.text).toContain('20/12/2026');
    expect(mail.text).not.toContain('Margem apertada');
    const audit = f.audits.find((row) => row.event.action === 'sales.quote.email')!;
    expect(audit.event.summary).toContain('c***@exemplo.test');
    expect(JSON.stringify(audit)).not.toContain('cliente@exemplo.test');
    expect(JSON.stringify(audit)).not.toContain(f.tokenOf(shared.url));
    // Link revogado: não envia.
    await f.service.revoke(f.context(), doc.id);
    expect((await errorOf(f.service.sendEmail(f.context(), doc.id, { to: 'cliente@exemplo.test', url: shared.url }))).code).toBe('QUOTE_LINK_REQUIRED');
  });

  it('destinatário inválido: 400 QUOTE_EMAIL_INVALID; falha do provedor: 502 e nada contado', async () => {
    const f = await fixture();
    const doc = await f.quote();
    const shared = await f.service.share(f.context(), doc.id);
    expect((await errorOf(f.service.sendEmail(f.context(), doc.id, { to: 'não é e-mail', url: shared.url }))).code).toBe('QUOTE_EMAIL_INVALID');
    expect((await errorOf(f.service.sendEmail(f.context(), doc.id, { to: 'a@b.test\r\nBcc: x@y.test', url: shared.url }))).code).toBe('QUOTE_EMAIL_INVALID');
    f.email.failNext = new Error('smtp fora');
    const failed = await errorOf(f.service.sendEmail(f.context(), doc.id, { to: 'cliente@exemplo.test', url: shared.url }));
    expect([failed.statusCode, failed.code]).toEqual([502, 'QUOTE_EMAIL_FAILED']);
    expect(f.links.dumpEmails()).toHaveLength(0);
    expect(f.audits.filter((row) => row.event.action === 'sales.quote.email')).toHaveLength(0);
  });

  it('F2-FIX14: a chave do provedor deriva da chave do pedido, da empresa e do link (estável na nova tentativa, nunca a chave crua)', async () => {
    const f = await fixture();
    const doc = await f.quote();
    const shared = await f.service.share(f.context(), doc.id);
    // Primeira tentativa: o provedor falha depois de aceitar (resposta perdida); nada é registrado.
    f.email.failNext = new Error('tempo esgotado');
    await errorOf(f.service.sendEmail(f.context(), doc.id, { to: 'cliente@exemplo.test', url: shared.url, idempotencyKey: 'envio-fix14-0001' }));
    // Nova tentativa da MESMA ação: mesma chave do provedor (o provedor não manda de novo).
    await f.service.sendEmail(f.context(), doc.id, { to: 'cliente@exemplo.test', url: shared.url, idempotencyKey: 'envio-fix14-0001' });
    expect(f.email.outbox).toHaveLength(1);
    const providerKey = f.email.outbox[0]!.idempotencyKey;
    expect(providerKey).toMatch(/^[0-9a-f]{64}$/u);
    expect(providerKey).not.toContain('envio-fix14-0001');
    // Link novo (o anterior é revogado): a mesma chave do pedido vira outra chave no provedor.
    const renewed = await f.service.share(f.context(), doc.id);
    await f.service.sendEmail(f.context(), doc.id, { to: 'cliente@exemplo.test', url: renewed.url, idempotencyKey: 'envio-fix14-0002' });
    expect(f.email.outbox).toHaveLength(2);
    expect(f.email.outbox[1]!.idempotencyKey).not.toBe(providerKey);
  });

  it('mesma chave de envio: um e-mail só e a mesma resposta', async () => {
    const f = await fixture();
    const doc = await f.quote();
    const shared = await f.service.share(f.context(), doc.id);
    const first = await f.service.sendEmail(f.context(), doc.id, { to: 'cliente@exemplo.test', url: shared.url, idempotencyKey: 'envio-c9-0001' });
    const again = await f.service.sendEmail(f.context(), doc.id, { to: 'cliente@exemplo.test', url: shared.url, idempotencyKey: 'envio-c9-0001' });
    expect(again).toEqual(first);
    expect(f.email.outbox).toHaveLength(1);
  });

  it(`limite de ${QUOTE_EMAIL_HOURLY_LIMIT} por hora por empresa: o seguinte responde 429 com Retry-After; passada a hora, volta`, async () => {
    expect(QUOTE_EMAIL_HOURLY_LIMIT).toBe(20);
    const f = await fixture();
    const doc = await f.quote();
    const shared = await f.service.share(f.context(), doc.id);
    for (let index = 0; index < 20; index += 1) {
      await f.service.sendEmail(f.context(), doc.id, { to: `cliente${index}@exemplo.test`, url: shared.url });
    }
    const limited = await errorOf(f.service.sendEmail(f.context(), doc.id, { to: 'mais@exemplo.test', url: shared.url }));
    expect([limited.statusCode, limited.code]).toEqual([429, 'QUOTE_EMAIL_RATE_LIMITED']);
    expect(Number(limited.responseHeaders?.['Retry-After'])).toBeGreaterThan(0);
    expect(f.email.outbox).toHaveLength(20);
    f.advance(60 * 60_000 + 1);
    await f.service.sendEmail(f.context(), doc.id, { to: 'mais@exemplo.test', url: shared.url });
    expect(f.email.outbox).toHaveLength(21);
  });
});

describe('F2-C9: limite das rotas públicas', () => {
  it('30 por minuto por chave; a 31ª espera; depois da janela libera', () => {
    let now = 0;
    const limiter = new PublicQuoteRateLimiter({ limit: 30, windowMs: 60_000, now: () => now });
    for (let index = 0; index < 30; index += 1) expect(limiter.consume('203.0.113.9').allowed).toBe(true);
    const blocked = limiter.consume('203.0.113.9');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(limiter.consume('198.51.100.7').allowed).toBe(true);
    now = 60_001;
    expect(limiter.consume('203.0.113.9').allowed).toBe(true);
  });
});
