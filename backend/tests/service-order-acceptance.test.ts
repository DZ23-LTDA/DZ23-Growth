import { describe, expect, it } from 'vitest';

import {
  ANONYMIZED_SIGNER_NAME,
  MAX_SIGNATURE_BYTES,
  canonicalServiceOrderJson,
  createServiceOrderModule,
  inMemoryServiceOrderBackend,
  normalizeServiceOrderContent,
  serviceOrderContentSha256,
  SERVICE_ORDER_CONTENT_HASH_VERSION,
  ServiceOrderError,
} from '../api/src/service-orders/index.js';
import { MemoryServiceOrderStorage, serviceOrderContext, syntheticJpeg, syntheticPng } from './helpers/service-order-sintetico.js';

import type { CapturedAudit } from './helpers/service-order-sintetico.js';
import type { ServiceOrderContent } from '../api/src/service-orders/index.js';

/*
 * F5-E1: aceite do cliente (decisão 15 do plano: imagem do traço OU nome digitado + nome + documento opcional + data/hora
 * + SHA-256 do conteúdo canônico da OS no momento do aceite). A tela mostra o resumo e manda o hash; o servidor recalcula e
 * compara (mudou → 409 SERVICE_ORDER_CONTENT_CHANGED); o traço (PNG até 512 KiB) vira anexo `assinatura` da OS; o aceite
 * conclui a OS. LGPD do titular: anonimiza nome e documento do aceite sem apagar a OS e sem mudar o hash.
 */
const SCOPE = { tenantId: 'tenant-e1', companyId: 'company-a' };
const CUSTOMER = '11111111-1111-4111-8111-111111111111';
const OTHER_CUSTOMER = '11111111-1111-4111-8111-111111111112';
const PRODUCT = '22222222-2222-4222-8222-222222222222';

function fixture() {
  const clock = { at: new Date('2026-12-13T12:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const backend = inMemoryServiceOrderBackend();
  backend.repository.addParty(SCOPE, CUSTOMER);
  backend.repository.addParty(SCOPE, OTHER_CUSTOMER);
  backend.repository.addProduct(SCOPE, PRODUCT);
  for (const member of ['dono-1', 'tecnico-1']) backend.repository.addMember(SCOPE, member);
  const storage = new MemoryServiceOrderStorage();
  const module = createServiceOrderModule({ backend, storage, clock });
  const audits: CapturedAudit[] = [];
  const ctx = (actor = 'dono-1', ownOnly = false) => serviceOrderContext(SCOPE, actor, { ownOnly, audits });
  const ready = async (key: string, customer = CUSTOMER) => {
    const template = await module.checklist.createTemplate(ctx(), { name: `Checklist ${key}`, items: [{ key: 'liga', label: 'Liga?', type: 'sim_nao' }] });
    const { order } = await module.orders.open(ctx(), {
      customerPartyId: customer, technicianMemberId: 'tecnico-1', reportedIssue: 'Não liga SINTETICO',
      equipment: { description: 'Notebook SINTETICO', serial: null }, diagnosis: 'Fonte SINTETICO',
      items: [{ kind: 'peca', productId: PRODUCT, description: 'Fonte', qtyMilli: 1000, unitPriceCents: 15000 }, { kind: 'servico', description: 'Troca', qtyMilli: 1000, unitPriceCents: 5000 }],
    }, key);
    await module.checklist.answer(ctx(), order.id, { templateId: template.id, answers: [{ itemKey: 'liga', value: true }] });
    await module.attachments.addPhoto(ctx(), order.id, { mimeType: 'image/jpeg', body: syntheticJpeg(key) });
    await module.orders.transition(ctx(), order.id, 'em_execucao');
    await module.orders.transition(ctx(), order.id, 'aguardando_aceite');
    return order.id;
  };
  return { clock, storage, module, audits, ctx, ready };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof ServiceOrderError ? error.code : `inesperado:${(error as Error).message}`;
  }
  return 'SEM_ERRO';
}

describe('F5-E1: hash do conteúdo da OS (content-hash.ts)', () => {
  const content: ServiceOrderContent = {
    orderId: 'os-1', number: 'OS-000001', customerPartyId: 'cliente-1', reportedIssue: 'Não liga', equipment: { description: 'Notebook', serial: null }, diagnosis: 'Fonte',
    items: [
      { id: 'b', kind: 'servico', productId: null, description: 'Troca', qtyMilli: 1000, unitPriceCents: 5000, discountCents: 0, totalCents: 5000, locationId: null },
      { id: 'a', kind: 'peca', productId: 'p', description: 'Fonte', qtyMilli: 1000, unitPriceCents: 15000, discountCents: 0, totalCents: 15000, locationId: 'deposito-1' },
    ],
    totalCents: 20000,
    checklist: [{ templateId: 't', itemKey: 'liga', type: 'sim_nao', value: true }],
    photoIds: ['f2', 'f1'],
  };

  it('JSON canônico: chaves em ordem, sem espaço; o mesmo conteúdo dá o mesmo hash', () => {
    expect(canonicalServiceOrderJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}');
    const first = serviceOrderContentSha256(content);
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
    expect(serviceOrderContentSha256({ ...content, items: [...content.items].reverse(), photoIds: [...content.photoIds].reverse() })).toBe(first);
  });

  it('hash muda quando item, total, equipamento, diagnóstico, checklist ou foto mudam', () => {
    const base = serviceOrderContentSha256(content);
    const variants: ServiceOrderContent[] = [
      { ...content, totalCents: 20001 },
      { ...content, diagnosis: 'Outra' },
      { ...content, equipment: { description: 'Notebook', serial: 'SN' } },
      { ...content, items: [content.items[0]!, { ...content.items[1]!, qtyMilli: 2000 }] },
      { ...content, checklist: [{ ...content.checklist[0]!, value: false }] },
      { ...content, photoIds: ['f1'] },
    ];
    for (const variant of variants) expect(serviceOrderContentSha256(variant)).not.toBe(base);
  });

  it('FIX-F5-O1: o hash cobre também o defeito relatado, o depósito das peças e o cliente (versão 2 do hash), cada campo sozinho', () => {
    expect(SERVICE_ORDER_CONTENT_HASH_VERSION).toBe(2);
    const base = serviceOrderContentSha256(content);
    const variants: Array<[string, ServiceOrderContent]> = [
      ['defeito relatado', { ...content, reportedIssue: 'Não liga e esquenta' }],
      ['depósito da peça', { ...content, items: [content.items[0]!, { ...content.items[1]!, locationId: 'deposito-2' }] }],
      ['peça sem depósito', { ...content, items: [content.items[0]!, { ...content.items[1]!, locationId: null }] }],
      ['cliente', { ...content, customerPartyId: 'cliente-2' }],
    ];
    for (const [label, variant] of variants) expect(serviceOrderContentSha256(variant), label).not.toBe(base);
    // O JSON canônico leva a versão 2 e os campos novos.
    const canonical = canonicalServiceOrderJson({ version: SERVICE_ORDER_CONTENT_HASH_VERSION, ...normalizeServiceOrderContent(content) });
    expect(canonical).toContain('"version":2');
    expect(canonical).toContain('"reportedIssue":"Não liga"');
    expect(canonical).toContain('"customerPartyId":"cliente-1"');
    expect(canonical).toContain('"locationId":"deposito-1"');
  });
});

describe('FIX-F5-O1: aceite repetido e documento de quem assina', () => {
  it('mesmo hash e nome, mas documento ou traço diferentes → 409 SERVICE_ORDER_ALREADY_ACCEPTED (não é replay)', async () => {
    const { module, ctx, ready } = fixture();
    const orderId = await ready('chave-aceite-replay-0001-sintetico');
    const { contentSha256 } = await module.acceptance.preview(ctx(), orderId);
    const signature = syntheticPng('traco-original');
    await module.acceptance.accept(ctx(), orderId, { signerName: 'Cliente SINTETICO', signerDocument: '12345678909', signaturePng: signature, contentSha256 });
    // O MESMO aceite (nome, documento e traço) é replay.
    const same = await module.acceptance.accept(ctx(), orderId, { signerName: 'Cliente SINTETICO', signerDocument: '12345678909', signaturePng: signature, contentSha256 });
    expect(same.replayed).toBe(true);
    expect(await codeOf(module.acceptance.accept(ctx(), orderId, { signerName: 'Cliente SINTETICO', signerDocument: '98765432100', signaturePng: signature, contentSha256 })))
      .toBe('SERVICE_ORDER_ALREADY_ACCEPTED');
    expect(await codeOf(module.acceptance.accept(ctx(), orderId, { signerName: 'Cliente SINTETICO', signaturePng: signature, contentSha256 })))
      .toBe('SERVICE_ORDER_ALREADY_ACCEPTED');
    expect(await codeOf(module.acceptance.accept(ctx(), orderId, { signerName: 'Cliente SINTETICO', signerDocument: '12345678909', signaturePng: syntheticPng('outro-traco'), contentSha256 })))
      .toBe('SERVICE_ORDER_ALREADY_ACCEPTED');
    expect(await codeOf(module.acceptance.accept(ctx(), orderId, { signerName: 'Cliente SINTETICO', signerDocument: '12345678909', contentSha256 })))
      .toBe('SERVICE_ORDER_ALREADY_ACCEPTED');
  });

  it('com chave de repetição: a mesma chave e o mesmo aceite = replay; a mesma chave com outro documento → 409 de repetição', async () => {
    const { module, ctx, ready } = fixture();
    const orderId = await ready('chave-aceite-replay-0002-sintetico');
    const { contentSha256 } = await module.acceptance.preview(ctx(), orderId);
    const body = { signerName: 'Cliente SINTETICO', signerDocument: '12345678909', contentSha256, idempotencyKey: 'chave-do-aceite-0001-sintetico' };
    expect((await module.acceptance.accept(ctx(), orderId, body)).replayed).toBe(false);
    expect((await module.acceptance.accept(ctx(), orderId, body)).replayed).toBe(true);
    expect(await codeOf(module.acceptance.accept(ctx(), orderId, { ...body, signerDocument: '98765432100' }))).toBe('SERVICE_ORDER_IDEMPOTENCY_CONFLICT');
  });

  it('CPF ou CNPJ de quem assina com dígito verificador errado → 422 SERVICE_ORDER_SIGNER_INVALID; CNPJ (também alfanumérico) válido passa', async () => {
    const { module, ctx, ready } = fixture();
    const orderId = await ready('chave-aceite-documento-sintetico');
    const { contentSha256 } = await module.acceptance.preview(ctx(), orderId);
    for (const signerDocument of ['12345678900', '11111111111', '11222333000180', '12ABC34501DE30']) {
      expect(await codeOf(module.acceptance.accept(ctx(), orderId, { signerName: 'Cliente SINTETICO', signerDocument, contentSha256 })), signerDocument)
        .toBe('SERVICE_ORDER_SIGNER_INVALID');
    }
    const accepted = await module.acceptance.accept(ctx(), orderId, { signerName: 'Empresa SINTETICO', signerDocument: '11222333000181', contentSha256 });
    expect(accepted.order.acceptance).toMatchObject({ signerDocument: '11222333000181' });
    const other = await ready('chave-aceite-documento-alfa-sintetico');
    const alpha = await module.acceptance.accept(ctx(), other, { signerName: 'Empresa Alfa SINTETICO', signerDocument: '12ABC34501DE35', contentSha256: (await module.acceptance.preview(ctx(), other)).contentSha256 });
    expect(alpha.order.acceptance).toMatchObject({ signerDocument: '12ABC34501DE35' });
  });
});

describe('F5-E1: aceite do cliente', () => {
  it('a prévia do aceite mostra o conteúdo e o hash; aceitar com o hash grava o traço e conclui a OS', async () => {
    const { module, ctx, ready, storage, clock } = fixture();
    const orderId = await ready('chave-aceite-0001-sintetico');
    const preview = await module.acceptance.preview(ctx('tecnico-1', true), orderId);
    expect(preview.contentSha256).toBe(serviceOrderContentSha256(preview.content));
    expect(preview.content.items).toHaveLength(2);
    expect(preview.content.photoIds).toHaveLength(1);
    const signature = syntheticPng('traco');
    const accepted = await module.acceptance.accept(ctx('tecnico-1', true), orderId, {
      signerName: 'Cliente SINTETICO', signerDocument: '12345678909', signaturePng: signature, contentSha256: preview.contentSha256,
    });
    expect(accepted.order.status).toBe('concluida');
    expect(accepted.order.acceptance).toMatchObject({
      kind: 'assinatura', signerName: 'Cliente SINTETICO', signerDocument: '12345678909', signedAt: clock.at.toISOString(),
      contentSha256: preview.contentSha256, anonymized: false,
    });
    expect(accepted.order.acceptance?.signatureDocumentId).toMatch(/^[0-9a-f-]{36}$/u);
    expect([...storage.objects.values()].some((object) => object.contentType === 'image/png')).toBe(true);
    // O hash do aceite é estável: recalculado depois, dá o mesmo.
    expect((await module.acceptance.preview(ctx(), orderId)).contentSha256).toBe(preview.contentSha256);
  });

  it('aceite com hash de conteúdo antigo → 409 SERVICE_ORDER_CONTENT_CHANGED', async () => {
    const { module, ctx, ready } = fixture();
    const orderId = await ready('chave-aceite-0002-sintetico');
    const stale = (await module.acceptance.preview(ctx(), orderId)).contentSha256;
    await module.orders.transition(ctx(), orderId, 'em_execucao', { reason: 'Faltou um item' });
    const current = await module.orders.get(ctx(), orderId);
    await module.orders.update(ctx(), orderId, { diagnosis: 'Fonte e cabo SINTETICO' }, current.version);
    await module.orders.transition(ctx(), orderId, 'aguardando_aceite');
    const failure = await module.acceptance.accept(ctx(), orderId, { signerName: 'Cliente SINTETICO', signaturePng: syntheticPng(), contentSha256: stale })
      .catch((error: ServiceOrderError) => error);
    expect(failure).toMatchObject({ code: 'SERVICE_ORDER_CONTENT_CHANGED', statusCode: 409 });
    expect((failure as ServiceOrderError).details?.currentContentSha256).toBe((await module.acceptance.preview(ctx(), orderId)).contentSha256);
    expect((await module.orders.get(ctx(), orderId)).status).toBe('aguardando_aceite');
  });

  it('aceite por nome digitado (sem traço) fica marcado como nome_digitado', async () => {
    const { module, ctx, ready } = fixture();
    const orderId = await ready('chave-aceite-0003-sintetico');
    const { contentSha256 } = await module.acceptance.preview(ctx(), orderId);
    const accepted = await module.acceptance.accept(ctx(), orderId, { signerName: 'Cliente Digitado SINTETICO', contentSha256 });
    expect(accepted.order.acceptance).toMatchObject({ kind: 'nome_digitado', signatureDocumentId: null, signerDocument: null });
  });

  it('aceite só em aguardando_aceite; segundo aceite com o mesmo hash é replay, com outro → 409', async () => {
    const { module, ctx, ready } = fixture();
    const orderId = await ready('chave-aceite-0004-sintetico');
    const { contentSha256 } = await module.acceptance.preview(ctx(), orderId);
    await module.acceptance.accept(ctx(), orderId, { signerName: 'Cliente SINTETICO', contentSha256 });
    const again = await module.acceptance.accept(ctx(), orderId, { signerName: 'Cliente SINTETICO', contentSha256 });
    expect(again.replayed).toBe(true);
    expect(await codeOf(module.acceptance.accept(ctx(), orderId, { signerName: 'Outro SINTETICO', contentSha256: 'f'.repeat(64) }))).toBe('SERVICE_ORDER_ALREADY_ACCEPTED');
    const { order } = await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Outra SINTETICO' }, 'chave-aceite-0005-sintetico');
    expect(await codeOf(module.acceptance.accept(ctx(), order.id, { signerName: 'Cliente SINTETICO', contentSha256 }))).toBe('SERVICE_ORDER_INVALID_TRANSITION');
  });

  it('traço que não é PNG ou passa de 512 KiB → 422 SERVICE_ORDER_SIGNATURE_INVALID; nome vazio → 422', async () => {
    const { module, ctx, ready } = fixture();
    const orderId = await ready('chave-aceite-0006-sintetico');
    const { contentSha256 } = await module.acceptance.preview(ctx(), orderId);
    expect(MAX_SIGNATURE_BYTES).toBe(512 * 1024);
    expect(await codeOf(module.acceptance.accept(ctx(), orderId, { signerName: 'Cliente', signaturePng: syntheticJpeg(), contentSha256 }))).toBe('SERVICE_ORDER_SIGNATURE_INVALID');
    const big = new Uint8Array(MAX_SIGNATURE_BYTES + 1);
    big.set(syntheticPng());
    expect(await codeOf(module.acceptance.accept(ctx(), orderId, { signerName: 'Cliente', signaturePng: big, contentSha256 }))).toBe('SERVICE_ORDER_SIGNATURE_INVALID');
    expect(await codeOf(module.acceptance.accept(ctx(), orderId, { signerName: '   ', contentSha256 }))).toBe('SERVICE_ORDER_SIGNER_INVALID');
  });

  it('a trilha do aceite não leva nome nem documento de quem assinou', async () => {
    const { module, ctx, ready, audits } = fixture();
    const orderId = await ready('chave-aceite-0007-sintetico');
    const { contentSha256 } = await module.acceptance.preview(ctx(), orderId);
    await module.acceptance.accept(ctx(), orderId, { signerName: 'Fulana SINTETICO', signerDocument: '98765432100', signaturePng: syntheticPng(), contentSha256 });
    const accepted = audits.find((entry) => entry.event.action === 'service_orders.accepted');
    expect(accepted).toMatchObject({ inTransaction: true, event: { recordId: orderId } });
    expect(JSON.stringify(audits)).not.toMatch(/Fulana|98765432100/u);
  });

  it('LGPD anonimiza o aceite e mantém a OS', async () => {
    const { module, ctx, ready } = fixture();
    const orderId = await ready('chave-aceite-0008-sintetico');
    const otherId = await ready('chave-aceite-0009-sintetico', OTHER_CUSTOMER);
    for (const id of [orderId, otherId]) {
      const { contentSha256 } = await module.acceptance.preview(ctx(), id);
      await module.acceptance.accept(ctx(), id, { signerName: 'Titular SINTETICO', signerDocument: '12345678909', signaturePng: syntheticPng(id), contentSha256 });
    }
    const before = await module.orders.get(ctx(), orderId);
    const result = await module.acceptance.anonymizeCustomer(ctx(), CUSTOMER);
    expect(result).toEqual({ anonymized: 1 });
    const after = await module.orders.get(ctx(), orderId);
    expect(after).toMatchObject({ id: orderId, status: 'concluida', totalCents: before.totalCents, items: before.items });
    expect(after.acceptance).toMatchObject({ signerName: ANONYMIZED_SIGNER_NAME, signerDocument: null, anonymized: true, contentSha256: before.acceptance?.contentSha256 });
    // O hash continua o mesmo (o conteúdo da OS não inclui o nome de quem assinou) e a outra pessoa não é tocada.
    expect((await module.acceptance.preview(ctx(), orderId)).contentSha256).toBe(before.acceptance?.contentSha256);
    expect((await module.orders.get(ctx(), otherId)).acceptance).toMatchObject({ signerName: 'Titular SINTETICO', anonymized: false });
    // Repetir não muda nada.
    expect(await module.acceptance.anonymizeCustomer(ctx(), CUSTOMER)).toEqual({ anonymized: 0 });
    expect((await module.orders.events(ctx(), orderId)).at(-1)).toMatchObject({ kind: 'aceite_anonimizado' });
  });
});
