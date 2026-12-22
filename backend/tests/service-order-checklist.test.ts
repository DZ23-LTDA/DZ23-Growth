import { describe, expect, it, vi } from 'vitest';

import { createServiceOrderModule, inMemoryServiceOrderBackend, ServiceOrderError } from '../api/src/service-orders/index.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { CapturedAudit } from './helpers/service-order-sintetico.js';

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
  return { clock, module, ctx, backend };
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

/*
 * FIX-O11C (REQ-F5-081): tela de modelos de checklist — o servidor passa a editar, reordenar (a ordem dos itens é a do vetor),
 * desativar e reativar o modelo, e a ter item obrigatório. Modelo desativado não recebe resposta nova; as respostas já dadas
 * guardam o rótulo e o tipo do momento.
 */
describe('FIX-O11C: editar, reordenar, desativar o modelo e item obrigatório', () => {
  it('edita nome e itens (a ordem do vetor é a ordem da tela) e guarda o obrigatório; o item sem "required" não é obrigatório', async () => {
    const { module, ctx } = fixture();
    const created = await module.checklist.createTemplate(ctx(), { name: 'Entrada SINTETICO', items: [{ key: 'a', label: 'A', type: 'texto' }, { key: 'b', label: 'B', type: 'sim_nao', required: true }] });
    expect(created.items).toEqual([{ key: 'a', label: 'A', type: 'texto', required: false }, { key: 'b', label: 'B', type: 'sim_nao', required: true }]);
    const updated = await module.checklist.updateTemplate(ctx(), created.id, {
      name: '  Entrada nova SINTETICO ', items: [{ key: 'b', label: 'B', type: 'sim_nao', required: true }, { key: 'a', label: 'A2', type: 'texto', required: false }, { key: 'c', label: 'C', type: 'numero' }],
    });
    expect(updated).toMatchObject({ id: created.id, name: 'Entrada nova SINTETICO', active: true });
    expect(updated.items.map((item) => item.key)).toEqual(['b', 'a', 'c']);
    expect((await module.checklist.listTemplates(ctx()))[0]!.items.map((item) => item.label)).toEqual(['B', 'A2', 'C']);
  });

  it('desativa e reativa sem mexer nos itens; o modelo continua na lista com active false', async () => {
    const { module, ctx } = fixture();
    const created = await module.checklist.createTemplate(ctx(), template);
    const off = await module.checklist.updateTemplate(ctx(), created.id, { active: false });
    expect(off).toMatchObject({ active: false, name: template.name });
    expect(off.items).toHaveLength(3);
    expect((await module.checklist.listTemplates(ctx())).map((row) => row.active)).toEqual([false]);
    expect((await module.checklist.updateTemplate(ctx(), created.id, { active: true })).active).toBe(true);
  });

  it('edição inválida (vazia, sem itens, chave repetida, active não booleano) → 422; modelo alheio ou inexistente → 404 UNKNOWN; "só os seus" → 403', async () => {
    const { module, ctx } = fixture();
    const created = await module.checklist.createTemplate(ctx(), template);
    const foreign = await module.checklist.createTemplate(ctx('dono-1', { scope: OTHER }), template);
    expect(await codeOf(module.checklist.updateTemplate(ctx(), created.id, {}))).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID');
    expect(await codeOf(module.checklist.updateTemplate(ctx(), created.id, { items: [] }))).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID');
    expect(await codeOf(module.checklist.updateTemplate(ctx(), created.id, { items: [template.items[0]!, template.items[0]!] }))).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID');
    expect(await codeOf(module.checklist.updateTemplate(ctx(), created.id, { name: ' ' }))).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID');
    expect(await codeOf(module.checklist.updateTemplate(ctx(), created.id, { active: 'nao' as unknown as boolean }))).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID');
    expect(await codeOf(module.checklist.updateTemplate(ctx(), created.id, { items: [{ key: 'a', label: 'A', type: 'texto', required: 'sim' as unknown as boolean }] }))).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID');
    // FIX-O12D (T-O11-07): o modelo do CAMINHO que não existe vira 404 (código próprio); o 422 fica para o modelo do corpo do checklist da OS.
    expect(await codeOf(module.checklist.updateTemplate(ctx(), foreign.id, { active: false }))).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_UNKNOWN');
    expect(await codeOf(module.checklist.updateTemplate(ctx(), 'nao-e-uuid', { active: false }))).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_UNKNOWN');
    expect(await codeOf(module.checklist.updateTemplate(ctx('tecnico-1', { ownOnly: true }), created.id, { active: false }))).toBe('ACCESS_OWN_ONLY');
  });

  it('modelo desativado não recebe resposta nova (422 NOT_FOUND); as respostas já dadas ficam', async () => {
    const { module, ctx } = fixture();
    const created = await module.checklist.createTemplate(ctx(), template);
    const { order } = await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Defeito SINTETICO' }, 'chave-checklist-0010-sintetico');
    await module.checklist.answer(ctx(), order.id, { templateId: created.id, answers: [{ itemKey: 'liga', value: true }] });
    await module.checklist.updateTemplate(ctx(), created.id, { active: false });
    expect(await codeOf(module.checklist.answer(ctx(), order.id, { templateId: created.id, answers: [{ itemKey: 'liga', value: false }] }))).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_NOT_FOUND');
    expect((await module.orders.get(ctx(), order.id)).checklist).toHaveLength(1);
  });

  it('item obrigatório: o servidor recusa salvar o modelo na OS sem ele (somando o que já foi respondido); item removido do modelo não trava', async () => {
    const { module, ctx } = fixture();
    const created = await module.checklist.createTemplate(ctx(), { name: 'Com obrigatório SINTETICO', items: [{ key: 'liga', label: 'Liga?', type: 'sim_nao', required: true }, { key: 'obs', label: 'Observação', type: 'texto' }] });
    const { order } = await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Defeito SINTETICO' }, 'chave-checklist-0011-sintetico');
    expect(await codeOf(module.checklist.answer(ctx(), order.id, { templateId: created.id, answers: [{ itemKey: 'obs', value: 'riscado' }] }))).toBe('SERVICE_ORDER_CHECKLIST_ANSWER_INVALID');
    await module.checklist.answer(ctx(), order.id, { templateId: created.id, answers: [{ itemKey: 'liga', value: true }] });
    // Já respondido antes: responder só a observação depois vale.
    const later = await module.checklist.answer(ctx(), order.id, { templateId: created.id, answers: [{ itemKey: 'obs', value: 'riscado' }] });
    expect(later.checklist.map((row) => row.itemKey)).toEqual(['liga', 'obs']);
  });
});

/*
 * FIX-O12D (triagem O11, lote 3): trava de leitura na edição do modelo (T-O11-05), trilha com os dois lados (T-O11-06 a)
 * e recusa que lista TODOS os obrigatórios que faltam (T-O11-06 b).
 */
describe('FIX-O12D: edição do modelo travada, trilha completa e obrigatórios faltantes de uma vez', () => {
  it('T-O11-05: só a edição do modelo lê com trava (lock: true); responder o checklist não trava o modelo', async () => {
    const { module, ctx, backend } = fixture();
    const created = await module.checklist.createTemplate(ctx(), template);
    const spy = vi.spyOn(backend.repository, 'findTemplate');
    await module.checklist.updateTemplate(ctx(), created.id, { name: 'Outro nome SINTETICO' });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![3]).toEqual({ lock: true });
    spy.mockClear();
    const { order } = await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Defeito SINTETICO' }, 'chave-checklist-0020-sintetico');
    await module.checklist.answer(ctx(), order.id, { templateId: created.id, answers: [{ itemKey: 'liga', value: true }] });
    expect(spy).toHaveBeenCalled();
    for (const call of spy.mock.calls) expect(call[3]?.lock ?? false).toBe(false);
  });

  it('T-O11-06 (a): a trilha da edição grava nome, ativo e itens (chave, tipo, obrigatório) nos dois lados', async () => {
    const { module, ctx: plain } = fixture();
    const audits: CapturedAudit[] = [];
    const ctx = serviceOrderContext(SCOPE, 'dono-1', { ownOnly: false, audits });
    const created = await module.checklist.createTemplate(plain(), { name: 'Trilha SINTETICO', items: [{ key: 'a', label: 'Texto muito longo A', type: 'texto' }, { key: 'b', label: 'B', type: 'sim_nao' }] });
    await module.checklist.updateTemplate(ctx, created.id, {
      name: 'Trilha nova SINTETICO', items: [{ key: 'a', label: 'Texto muito longo A', type: 'texto', required: true }, { key: 'b', label: 'B', type: 'numero' }],
    });
    const event = audits.map((audit) => audit.event).find((candidate) => candidate.action === 'service_orders.checklist_template_updated');
    expect(event?.before).toEqual({
      name: 'Trilha SINTETICO', active: true, itemCount: 2,
      items: [{ key: 'a', type: 'texto', required: false }, { key: 'b', type: 'sim_nao', required: false }],
    });
    expect(event?.after).toEqual({
      name: 'Trilha nova SINTETICO', active: true, itemCount: 2,
      items: [{ key: 'a', type: 'texto', required: true }, { key: 'b', type: 'numero', required: false }],
    });
  });

  it('T-O11-06 (b): salvar com três obrigatórios faltando → 422 lista as três chaves e os rótulos (até 5), não só a primeira', async () => {
    const { module, ctx } = fixture();
    const created = await module.checklist.createTemplate(ctx(), {
      name: 'Três SINTETICO',
      items: [{ key: 'a', label: 'Item A', type: 'texto', required: true }, { key: 'b', label: 'Item B', type: 'sim_nao', required: true }, { key: 'c', label: 'Item C', type: 'numero', required: true }, { key: 'd', label: 'Item D', type: 'texto' }],
    });
    const { order } = await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Defeito SINTETICO' }, 'chave-checklist-0021-sintetico');
    let error: unknown;
    try {
      await module.checklist.answer(ctx(), order.id, { templateId: created.id, answers: [{ itemKey: 'd', value: 'x' }] });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ServiceOrderError);
    const failure = error as ServiceOrderError;
    expect(failure.code).toBe('SERVICE_ORDER_CHECKLIST_ANSWER_INVALID');
    expect(failure.statusCode).toBe(422);
    expect(failure.details).toMatchObject({ itemKey: 'a', required: true, missingKeys: ['a', 'b', 'c'] });
    expect(failure.message).toContain('"Item A", "Item B", "Item C"');
  });
});
