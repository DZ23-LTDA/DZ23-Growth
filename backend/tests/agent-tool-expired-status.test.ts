import { describe, expect, it, vi } from 'vitest';

import { InMemoryAgentToolRepository } from '../api/src/agent-executions/index.js';
import { buildTestAgentToolService, manager, requestTool, sellerApprover, sofiaOwnOnly, TestRecordOwners } from './helpers/agent-tool-fixtures.js';

/*
 * F2-H2 (dívidas BAIXO da F1, auditoria do F1-FIX19):
 *   - `?status=expired` não mostrava as pendentes já vencidas que ninguém tinha normalizado (a
 *     consulta filtrava `status = 'expired'` antes da normalização). Agora o repositório recebe o
 *     relógio do serviço: "expiradas" inclui as pendentes vencidas (que a lista normaliza e grava) e
 *     "aguardando aprovação" deixa as vencidas de fora (não gastam a página nem o cursor);
 *   - aprovar/cancelar uma operação JÁ TERMINADA (nada vai mudar) devolvia 503 quando a leitura do
 *     registro falhava. Agora a resposta sai da operação já lida: quem a vê sem precisar do
 *     registro recebe o estado; quem dependia do registro recebe 403 AGENT_TOOL_RECORD_UNVERIFIED
 *     (falha fechada, sem "tente de novo"). Operação ainda pendente segue com 503 (pode mudar).
 */
const scope = { tenantId: 'tenant-h2', companyId: 'company-h2' };
const minutes = (value: number) => value * 60_000;

async function setup() {
  let clock = new Date('2026-12-02T10:00:00.000Z');
  const records = new TestRecordOwners();
  const repository = new InMemoryAgentToolRepository();
  const service = await buildTestAgentToolService(repository, scope, records, () => clock);
  const advance = (ms: number) => { clock = new Date(clock.getTime() + ms); return clock; };
  const statusOf = async (id: string) => (await repository.findOperation(scope, id))?.status;
  return { service, repository, records, advance, statusOf, now: () => clock };
}

describe('F2-H2: ?status=expired mostra as pendentes vencidas ainda não normalizadas', () => {
  it('a pendente vencida aparece em "expiradas" já como expirada, e fica gravada assim', async () => {
    const { service, advance, statusOf } = await setup();
    const old = await requestTool(service, scope, 'vendedor-1', manager);
    advance(minutes(31));
    expect(await statusOf(old.id)).toBe('pending_approval');
    const page = await service.listPage(scope, { status: 'expired', viewer: { actorId: 'gerente-1', access: manager } });
    expect(page.items.map((item) => [item.id, item.status])).toEqual([[old.id, 'expired']]);
    expect(await statusOf(old.id)).toBe('expired');
  });

  it('o relógio vai para o repositório junto com o estado (a consulta decide, não a página)', async () => {
    const { service, repository, now } = await setup();
    const spy = vi.spyOn(repository, 'listOperations');
    await service.listPage(scope, { status: 'expired', viewer: { actorId: 'gerente-1', access: manager } });
    expect(spy).toHaveBeenCalledWith(expect.objectContaining(scope), expect.objectContaining({ status: 'expired', now: now() }));
  });

  it('as vencidas e as já expiradas entram juntas, na ordem, respeitando o limite', async () => {
    const { service, advance, statusOf } = await setup();
    const first = await requestTool(service, scope, 'vendedor-1', manager);
    advance(minutes(31));
    // A primeira é normalizada agora (por uma leitura sem filtro); as duas seguintes não serão.
    await service.listPage(scope, { viewer: { actorId: 'gerente-1', access: manager } });
    expect(await statusOf(first.id)).toBe('expired');
    const second = await requestTool(service, scope, 'vendedor-2', manager);
    advance(minutes(1));
    const third = await requestTool(service, scope, 'vendedor-1', manager);
    advance(minutes(40));
    expect([await statusOf(second.id), await statusOf(third.id)]).toEqual(['pending_approval', 'pending_approval']);
    const pageOne = await service.listPage(scope, { status: 'expired', limit: 2, viewer: { actorId: 'gerente-1', access: manager } });
    expect(pageOne.items.map((item) => item.id)).toEqual([third.id, second.id]);
    expect(pageOne.items.every((item) => item.status === 'expired')).toBe(true);
    expect(pageOne.nextCursor).not.toBeNull();
    const pageTwo = await service.listPage(scope, { status: 'expired', limit: 2, cursor: pageOne.nextCursor!, viewer: { actorId: 'gerente-1', access: manager } });
    expect(pageTwo.items.map((item) => item.id)).toEqual([first.id]);
    expect(pageTwo.nextCursor).toBeNull();
  });

  it('"aguardando aprovação" não lê as vencidas: não sobra cursor para uma página vazia', async () => {
    const { service, advance } = await setup();
    await requestTool(service, scope, 'vendedor-1', manager);
    await requestTool(service, scope, 'vendedor-1', manager);
    advance(minutes(20));
    const fresh = [await requestTool(service, scope, 'vendedor-1', manager), await requestTool(service, scope, 'vendedor-1', manager)];
    advance(minutes(15));
    const page = await service.listPage(scope, { status: 'pending_approval', limit: 2, viewer: { actorId: 'gerente-1', access: manager } });
    expect(page.items.map((item) => item.id).sort()).toEqual(fresh.map((item) => item.id).sort());
    expect(page.nextCursor).toBeNull();
  });

  it('"só os seus" na Sofia: em "expiradas" só as próprias vencidas', async () => {
    const { service, advance } = await setup();
    const mine = await requestTool(service, scope, 'vendedor-1', sofiaOwnOnly);
    await requestTool(service, scope, 'vendedor-2', manager);
    advance(minutes(31));
    const page = await service.listPage(scope, { status: 'expired', viewer: { actorId: 'vendedor-1', access: sofiaOwnOnly } });
    expect(page.items.map((item) => item.id)).toEqual([mine.id]);
  });
});

describe('F2-H2: operação já terminada com o registro ilegível não devolve 503', () => {
  async function completedOn(ownerId: string, requestedBy: string) {
    const base = await setup();
    const recordId = base.records.add(ownerId);
    const pending = await requestTool(base.service, scope, requestedBy, manager, recordId);
    const done = await base.service.approve(scope, pending.id, 'gerente-1', 'aprova-1', manager);
    expect(done.status).toBe('completed');
    base.records.failReads = true;
    return { ...base, operation: done, recordId };
  }

  it('Sofia "só os seus" (não pediu): aprovar a concluída do colega → 403 AGENT_TOOL_RECORD_UNVERIFIED, não 503', async () => {
    const { service, operation, statusOf } = await completedOn('vendedor-2', 'vendedor-2');
    await expect(service.approve(scope, operation.id, 'vendedor-1', 'a-1', sofiaOwnOnly)).rejects.toMatchObject({ code: 'AGENT_TOOL_RECORD_UNVERIFIED', statusCode: 403 });
    await expect(service.cancel(scope, operation.id, 'vendedor-1', 'c-1', sofiaOwnOnly)).rejects.toMatchObject({ code: 'AGENT_TOOL_RECORD_UNVERIFIED', statusCode: 403 });
    expect(await statusOf(operation.id)).toBe('completed');
  });

  it('quem vê todos os registros (gerente): cancelar a concluída devolve o estado já lido (200), sem ler o registro', async () => {
    const { service, operation, statusOf } = await completedOn('vendedor-2', 'vendedor-2');
    expect((await service.cancel(scope, operation.id, 'gerente-1', 'c-1', manager)).status).toBe('completed');
    expect((await service.approve(scope, operation.id, 'gerente-1', 'a-1', manager)).status).toBe('completed');
    expect(await statusOf(operation.id)).toBe('completed');
  });

  it('vendas "só os seus" (precisa do registro): cancelar a concluída do colega → 403 AGENT_TOOL_RECORD_UNVERIFIED', async () => {
    const { service, operation } = await completedOn('vendedor-2', 'vendedor-2');
    await expect(service.cancel(scope, operation.id, 'vendedor-1', 'c-1', sellerApprover)).rejects.toMatchObject({ code: 'AGENT_TOOL_RECORD_UNVERIFIED', statusCode: 403 });
  });

  it('quem pediu: aprovar e cancelar a própria concluída devolvem o estado', async () => {
    const { service, operation } = await completedOn('vendedor-1', 'vendedor-1');
    expect((await service.approve(scope, operation.id, 'vendedor-1', 'a-1', sofiaOwnOnly)).status).toBe('completed');
    expect((await service.cancel(scope, operation.id, 'vendedor-1', 'c-1', sofiaOwnOnly)).status).toBe('completed');
  });

  it('cancelada (estado final): o gerente recebe o estado mesmo sem conseguir ler o registro', async () => {
    const { service, records } = await setup();
    const recordId = records.add('vendedor-2');
    const pending = await requestTool(service, scope, 'vendedor-2', manager, recordId);
    expect((await service.cancel(scope, pending.id, 'vendedor-2', 'c-0', manager)).status).toBe('cancelled');
    records.failReads = true;
    expect((await service.cancel(scope, pending.id, 'gerente-1', 'c-1', manager)).status).toBe('cancelled');
  });

  it('ainda pendente (pode mudar): a falha de leitura segue 503 e nada muda', async () => {
    const { service, records, statusOf } = await setup();
    const recordId = records.add('vendedor-2');
    const pending = await requestTool(service, scope, 'vendedor-2', manager, recordId);
    records.failReads = true;
    await expect(service.cancel(scope, pending.id, 'gerente-1', 'c-1', manager)).rejects.toMatchObject({ code: 'AGENT_TOOL_ACCESS_CHECK_FAILED', statusCode: 503 });
    await expect(service.approve(scope, pending.id, 'vendedor-1', 'a-1', sofiaOwnOnly)).rejects.toMatchObject({ code: 'AGENT_TOOL_ACCESS_CHECK_FAILED', statusCode: 503 });
    expect(await statusOf(pending.id)).toBe('pending_approval');
  });
});
