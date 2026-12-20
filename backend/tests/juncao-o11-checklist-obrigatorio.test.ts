import { describe, expect, it } from 'vitest';

import { createServiceOrderModule, inMemoryServiceOrderBackend, ServiceOrderError } from '../api/src/service-orders/index.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

/*
 * JUNCAO-O11 (REQ-F5-081, Ruling R-JO11-2): item OBRIGATÓRIO do checklist em branco impede a OS de sair da execução
 * (→ aguardando_aceite) e de ser concluída (→ concluida). O modelo "em uso" é o que a OS começou a responder; modelo
 * desativado não trava. Recusa 409 SERVICE_ORDER_CHECKLIST_REQUIRED_PENDING, em pt-BR, com os itens, e nada muda na OS.
 */
const SCOPE = { tenantId: 'tenant-jo11', companyId: 'company-a' };
const CUSTOMER = '11111111-1111-4111-8111-111111111111';

function fixture() {
  const clock = { at: new Date('2026-12-20T12:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const backend = inMemoryServiceOrderBackend();
  backend.repository.addParty(SCOPE, CUSTOMER);
  backend.repository.addMember(SCOPE, 'tecnico-1');
  const module = createServiceOrderModule({ backend, storage: new MemoryServiceOrderStorage(), clock });
  const ctx = () => serviceOrderContext(SCOPE, 'dono-1', { ownOnly: false });
  // Sem exigência de aceite: concluir é a transição direta (o aceite tem a mesma guarda, pela mesma porta).
  const ready = module.orders.updateSettings(ctx(), { acceptanceRequired: false });
  return { module, ctx, ready };
}

async function failure(promise: Promise<unknown>): Promise<ServiceOrderError | string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof ServiceOrderError ? error : `inesperado:${(error as Error).message}`;
  }
  return 'SEM_ERRO';
}

async function openStarted(module: ReturnType<typeof fixture>['module'], ctx: ReturnType<typeof fixture>['ctx'], key: string) {
  const template = await module.checklist.createTemplate(ctx(), { name: 'Entrada SINTETICO', items: [{ key: 'obs', label: 'Observação', type: 'texto' }] });
  const { order } = await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Defeito SINTETICO' }, key);
  await module.checklist.answer(ctx(), order.id, { templateId: template.id, answers: [{ itemKey: 'obs', value: 'riscado' }] });
  // Depois das respostas, o modelo ganha um item obrigatório (a OS ainda não o respondeu).
  await module.checklist.updateTemplate(ctx(), template.id, {
    items: [{ key: 'obs', label: 'Observação', type: 'texto' }, { key: 'liga', label: 'O equipamento liga?', type: 'sim_nao', required: true }],
  });
  return { template, order };
}

describe('JUNCAO-O11: item obrigatório do checklist em branco impede concluir a OS', () => {
  it('sair da execução (→ aguardando_aceite) com obrigatório em branco → 409 em pt-BR com o item; respondido, passa e conclui', async () => {
    const { module, ctx, ready } = fixture();
    await ready;
    const { template, order } = await openStarted(module, ctx, 'chave-jo11-0001-sintetico');
    await module.orders.transition(ctx(), order.id, 'em_execucao');
    const refused = await failure(module.orders.transition(ctx(), order.id, 'aguardando_aceite'));
    expect(refused).toBeInstanceOf(ServiceOrderError);
    const error = refused as ServiceOrderError;
    expect(error.code).toBe('SERVICE_ORDER_CHECKLIST_REQUIRED_PENDING');
    expect(error.statusCode).toBe(409);
    expect(error.message).toBe('Responda no checklist o item obrigatório "O equipamento liga?" antes de concluir a ordem de serviço.');
    expect(error.details).toEqual({ pending: [{ templateId: template.id, templateName: 'Entrada SINTETICO', itemKey: 'liga', label: 'O equipamento liga?' }], pendingCount: 1 });
    expect((await module.orders.get(ctx(), order.id)).status).toBe('em_execucao');

    await module.checklist.answer(ctx(), order.id, { templateId: template.id, answers: [{ itemKey: 'liga', value: true }] });
    await module.orders.transition(ctx(), order.id, 'aguardando_aceite');
    expect((await module.orders.transition(ctx(), order.id, 'concluida')).order.status).toBe('concluida');
  });

  it('concluir (aguardando_aceite → concluida) com obrigatório que surgiu depois → 409; voltar para a execução, responder e concluir', async () => {
    const { module, ctx, ready } = fixture();
    await ready;
    const template = await module.checklist.createTemplate(ctx(), { name: 'Saída SINTETICO', items: [{ key: 'obs', label: 'Observação', type: 'texto' }] });
    const { order } = await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Defeito SINTETICO' }, 'chave-jo11-0002-sintetico');
    await module.checklist.answer(ctx(), order.id, { templateId: template.id, answers: [{ itemKey: 'obs', value: 'ok' }] });
    await module.orders.transition(ctx(), order.id, 'em_execucao');
    await module.orders.transition(ctx(), order.id, 'aguardando_aceite');
    await module.checklist.updateTemplate(ctx(), template.id, {
      items: [{ key: 'obs', label: 'Observação', type: 'texto' }, { key: 'teste', label: 'Teste final feito?', type: 'sim_nao', required: true }, { key: 'lacre', label: 'Lacre', type: 'texto', required: true }],
    });
    const refused = await failure(module.orders.transition(ctx(), order.id, 'concluida'));
    expect((refused as ServiceOrderError).code).toBe('SERVICE_ORDER_CHECKLIST_REQUIRED_PENDING');
    expect((refused as ServiceOrderError).message).toBe('Responda no checklist os itens obrigatórios "Teste final feito?", "Lacre" antes de concluir a ordem de serviço.');
    expect((await module.orders.get(ctx(), order.id)).status).toBe('aguardando_aceite');

    await module.orders.transition(ctx(), order.id, 'em_execucao', { reason: 'Faltou o checklist SINTETICO' });
    await module.checklist.answer(ctx(), order.id, { templateId: template.id, answers: [{ itemKey: 'teste', value: true }, { itemKey: 'lacre', value: 'L-1' }] });
    await module.orders.transition(ctx(), order.id, 'aguardando_aceite');
    expect((await module.orders.transition(ctx(), order.id, 'concluida')).order.status).toBe('concluida');
  });

  // FIX-O12D (T-O11-04): a resposta só vale para o item se o TIPO guardado for o do modelo atual.
  it('FIX-O12D: modelo editado trocando o TIPO do item obrigatório (sim_nao → numero): a resposta antiga não vale; responder de novo no tipo novo libera', async () => {
    const { module, ctx, ready } = fixture();
    await ready;
    const template = await module.checklist.createTemplate(ctx(), { name: 'Tipo SINTETICO', items: [{ key: 'liga', label: 'O equipamento liga?', type: 'sim_nao' }] });
    const { order } = await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Defeito SINTETICO' }, 'chave-jo11-0005-sintetico');
    await module.checklist.answer(ctx(), order.id, { templateId: template.id, answers: [{ itemKey: 'liga', value: true }] });
    await module.checklist.updateTemplate(ctx(), template.id, { items: [{ key: 'liga', label: 'Quantos volts?', type: 'numero', required: true }] });
    await module.orders.transition(ctx(), order.id, 'em_execucao');
    const refused = await failure(module.orders.transition(ctx(), order.id, 'aguardando_aceite'));
    expect(refused).toBeInstanceOf(ServiceOrderError);
    expect((refused as ServiceOrderError).code).toBe('SERVICE_ORDER_CHECKLIST_REQUIRED_PENDING');
    expect((refused as ServiceOrderError).statusCode).toBe(409);
    expect((refused as ServiceOrderError).message).toBe('Responda no checklist o item obrigatório "Quantos volts?" antes de concluir a ordem de serviço.');
    expect((refused as ServiceOrderError).details).toEqual({ pending: [{ templateId: template.id, templateName: 'Tipo SINTETICO', itemKey: 'liga', label: 'Quantos volts?' }], pendingCount: 1 });
    expect((await module.orders.get(ctx(), order.id)).status).toBe('em_execucao');

    await module.checklist.answer(ctx(), order.id, { templateId: template.id, answers: [{ itemKey: 'liga', value: '127' }] });
    await module.orders.transition(ctx(), order.id, 'aguardando_aceite');
    expect((await module.orders.transition(ctx(), order.id, 'concluida')).order.status).toBe('concluida');
  });

  it('FIX-O12D: ao salvar o checklist, a resposta de tipo antigo também não cobre o obrigatório (422 com a chave pendente)', async () => {
    const { module, ctx, ready } = fixture();
    await ready;
    const template = await module.checklist.createTemplate(ctx(), {
      name: 'Tipo salvar SINTETICO', items: [{ key: 'liga', label: 'O equipamento liga?', type: 'sim_nao' }, { key: 'obs', label: 'Observação', type: 'texto' }],
    });
    const { order } = await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Defeito SINTETICO' }, 'chave-jo11-0006-sintetico');
    await module.checklist.answer(ctx(), order.id, { templateId: template.id, answers: [{ itemKey: 'liga', value: true }] });
    await module.checklist.updateTemplate(ctx(), template.id, {
      items: [{ key: 'liga', label: 'Quantos volts?', type: 'numero', required: true }, { key: 'obs', label: 'Observação', type: 'texto' }],
    });
    const refused = await failure(module.checklist.answer(ctx(), order.id, { templateId: template.id, answers: [{ itemKey: 'obs', value: 'riscado' }] }));
    expect((refused as ServiceOrderError).code).toBe('SERVICE_ORDER_CHECKLIST_ANSWER_INVALID');
    expect((refused as ServiceOrderError).details).toMatchObject({ itemKey: 'liga', missingKeys: ['liga'] });
  });

  it('modelo desativado não trava; OS sem checklist começado não trava (a OS não guarda modelo na abertura)', async () => {
    const { module, ctx, ready } = fixture();
    await ready;
    const { template, order } = await openStarted(module, ctx, 'chave-jo11-0003-sintetico');
    await module.checklist.updateTemplate(ctx(), template.id, { active: false });
    await module.orders.transition(ctx(), order.id, 'em_execucao');
    await module.orders.transition(ctx(), order.id, 'aguardando_aceite');
    expect((await module.orders.transition(ctx(), order.id, 'concluida')).order.status).toBe('concluida');

    await module.checklist.createTemplate(ctx(), { name: 'Outro SINTETICO', items: [{ key: 'x', label: 'X', type: 'sim_nao', required: true }] });
    const { order: plain } = await module.orders.open(ctx(), { customerPartyId: CUSTOMER, reportedIssue: 'Defeito SINTETICO' }, 'chave-jo11-0004-sintetico');
    await module.orders.transition(ctx(), plain.id, 'em_execucao');
    await module.orders.transition(ctx(), plain.id, 'aguardando_aceite');
    expect((await module.orders.transition(ctx(), plain.id, 'concluida')).order.status).toBe('concluida');
  });
});
