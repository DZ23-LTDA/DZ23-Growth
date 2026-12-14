import { describe, expect, it } from 'vitest';

import { createServiceOrderModule, inMemoryServiceOrderBackend, ServiceOrderError } from '../api/src/service-orders/index.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

/*
 * F5-E1: checklist da OS — modelos por empresa (itens `sim_nao | texto | numero`) e respostas por OS com quem e quando.
 * Responder muda o conteúdo da OS (versão + 1); a partir de aguardando_aceite a resposta não muda mais.
 */
const SCOPE = { tenantId: 'tenant-e1', companyId: 'company-a' };
const OTHER = { tenantId: 'tenant-e1', companyId: 'company-b' };
const CUSTOMER = '11111111-1111-4111-8111-111111111111';

function fixture() {
  const clock = { at: new Date('2026-12-13T12:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const backend = inMemoryServiceOrderBackend();
  for (const scope of [SCOPE, OTHER]) {
    backend.repository.addParty(scope, CUSTOMER);
    // FIX-F5-O1: técnico precisa ser membro ativo da empresa.
    for (const member of ['tecnico-1', 'tecnico-2']) backend.repository.addMember(scope, member);
  }
  const module = createServiceOrderModule({ backend, storage: new MemoryServiceOrderStorage(), clock });
  const ctx = (actor = 'dono-1', options: { ownOnly?: boolean; scope?: typeof SCOPE } = {}) =>
    serviceOrderContext(options.scope ?? SCOPE, actor, { ownOnly: options.ownOnly ?? false });
  return { clock, module, ctx };
}

const template = {
  name: 'Entrada de equipamento SINTETICO',
  items: [
    { key: 'liga', label: 'O equipamento liga?', type: 'sim_nao' as const },
    { key: 'acessorios', label: 'Acessórios entregues', type: 'texto' as const },
    { key: 'tensao', label: 'Tensão medida (V)', type: 'numero' as const },
  ],
};

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof ServiceOrderError ? error.code : `inesperado:${(error as Error).message}`;
  }
  return 'SEM_ERRO';
}

describe('F5-E1: checklist da OS', () => {
  it('cria modelos por empresa e lista em ordem determinística (nome, id); a empresa B não vê o da A', async () => {
    const { module, ctx } = fixture();
    const created = await module.checklist.createTemplate(ctx(), template);
    await module.checklist.createTemplate(ctx(), { ...template, name: 'Abertura SINTETICO' });
    expect(created).toMatchObject({ name: template.name, active: true, items: template.items });
    expect((await module.checklist.listTemplates(ctx())).map((row) => row.name)).toEqual(['Abertura SINTETICO', template.name]);
    expect(await module.checklist.listTemplates(ctx('dono-1', { scope: OTHER }))).toEqual([]);
  });

  it('modelo inválido (chave repetida, tipo desconhecido, sem itens) → 422 SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID', async () => {
    const { module, ctx } = fixture();
    expect(await codeOf(module.checklist.createTemplate(ctx(), { name: 'x', items: [] }))).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID');
    expect(await codeOf(module.checklist.createTemplate(ctx(), { name: 'x', items: [template.items[0]!, template.items[0]!] }))).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID');
    expect(await codeOf(module.checklist.createTemplate(ctx(), { name: 'x', items: [{ key: 'a', label: 'A', type: 'foto' }] }))).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID');
  });

  it('modelo é cadastro da empresa: "só os seus" não cria (403 ACCESS_OWN_ONLY)', async () => {
    const { module, ctx } = fixture();
    expect(await codeOf(module.checklist.createTemplate(ctx('tecnico-1', { ownOnly: true }), template))).toBe('ACCESS_OWN_ONLY');
  });

  it('responde com quem e quando, pelo tipo de cada item; responder de novo substitui e sobe a versão', async () => {
    const { module, ctx, clock } = fixture();
    const created = await module.checklist.createTemplate(ctx(), template);
    const { order } = await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Defeito SINTETICO', technicianMemberId: 'tecnico-1' }, 'chave-checklist-0001-sintetico');
    const tecnico = ctx('tecnico-1', { ownOnly: true });
    const first = await module.checklist.answer(tecnico, order.id, {
      templateId: created.id,
      answers: [{ itemKey: 'liga', value: false }, { itemKey: 'acessorios', value: 'Cabo de força SINTETICO' }, { itemKey: 'tensao', value: '127.5' }],
    });
    expect(first.version).toBe(2);
    expect(first.checklist).toEqual([
      { templateId: created.id, itemKey: 'acessorios', label: 'Acessórios entregues', type: 'texto', value: 'Cabo de força SINTETICO', answeredBy: 'tecnico-1', answeredAt: clock.at.toISOString() },
      { templateId: created.id, itemKey: 'liga', label: 'O equipamento liga?', type: 'sim_nao', value: false, answeredBy: 'tecnico-1', answeredAt: clock.at.toISOString() },
      { templateId: created.id, itemKey: 'tensao', label: 'Tensão medida (V)', type: 'numero', value: '127.5', answeredBy: 'tecnico-1', answeredAt: clock.at.toISOString() },
    ]);
    clock.at = new Date('2026-12-13T13:00:00.000Z');
    const second = await module.checklist.answer(ctx(), order.id, { templateId: created.id, answers: [{ itemKey: 'liga', value: true }] });
    expect(second.version).toBe(3);
    expect(second.checklist.find((row) => row.itemKey === 'liga')).toMatchObject({ value: true, answeredBy: 'dono-1', answeredAt: '2026-12-13T13:00:00.000Z' });
    expect(second.checklist).toHaveLength(3);
  });

  it('resposta do tipo errado, item fora do modelo ou modelo de outra empresa → 422; OS alheia → 404', async () => {
    const { module, ctx } = fixture();
    const created = await module.checklist.createTemplate(ctx(), template);
    const foreign = await module.checklist.createTemplate(ctx('dono-1', { scope: OTHER }), template);
    const { order } = await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Defeito SINTETICO', technicianMemberId: 'tecnico-2' }, 'chave-checklist-0002-sintetico');
    expect(await codeOf(module.checklist.answer(ctx(), order.id, { templateId: created.id, answers: [{ itemKey: 'liga', value: 'sim' }] }))).toBe('SERVICE_ORDER_CHECKLIST_ANSWER_INVALID');
    expect(await codeOf(module.checklist.answer(ctx(), order.id, { templateId: created.id, answers: [{ itemKey: 'tensao', value: '12,5' }] }))).toBe('SERVICE_ORDER_CHECKLIST_ANSWER_INVALID');
    expect(await codeOf(module.checklist.answer(ctx(), order.id, { templateId: created.id, answers: [{ itemKey: 'cor', value: 'azul' }] }))).toBe('SERVICE_ORDER_CHECKLIST_ANSWER_INVALID');
    expect(await codeOf(module.checklist.answer(ctx(), order.id, { templateId: foreign.id, answers: [{ itemKey: 'liga', value: true }] }))).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_NOT_FOUND');
    expect(await codeOf(module.checklist.answer(ctx('tecnico-1', { ownOnly: true }), order.id, { templateId: created.id, answers: [{ itemKey: 'liga', value: true }] })))
      .toBe('SERVICE_ORDER_NOT_FOUND');
  });

  it('a partir de aguardando_aceite a resposta não muda (409 SERVICE_ORDER_NOT_EDITABLE)', async () => {
    const { module, ctx } = fixture();
    const created = await module.checklist.createTemplate(ctx(), template);
    const { order } = await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Defeito SINTETICO' }, 'chave-checklist-0003-sintetico');
    await module.orders.transition(ctx(), order.id, 'em_execucao');
    await module.orders.transition(ctx(), order.id, 'aguardando_aceite');
    expect(await codeOf(module.checklist.answer(ctx(), order.id, { templateId: created.id, answers: [{ itemKey: 'liga', value: true }] }))).toBe('SERVICE_ORDER_NOT_EDITABLE');
  });
});
