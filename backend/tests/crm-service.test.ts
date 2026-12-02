import { describe, expect, it } from 'vitest';

import { AccessDeniedError } from '../api/src/access-control/require-access.js';
import { CRM_DEFAULT_STAGES, CrmApiError, CrmService, inMemoryCrmStore } from '../api/src/crm/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';

import type { SalesDocument } from '../shared/src/sales.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { CrmContext, CrmQuoteGateway, CrmQuoteInput } from '../api/src/crm/index.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';

/*
 * F2-C7: serviço do funil sem banco (o Postgres real está em crm.integration.test.ts):
 *   - funil padrão criado na primeira leitura da empresa, com as 5 etapas de hoje, uma vez só;
 *   - mover entre etapas grava histórico; etapa "ganha" fecha como ganha; "perdida" exige motivo;
 *   - orçamento pelo funil: exige cliente, sai pelo SalesService (porta), repetir devolve o mesmo,
 *     move para "Proposta"; orçamento convertido em venda marca a oportunidade como ganha na leitura;
 *   - etapa com oportunidades não sai (409 STAGE_NOT_EMPTY); o funil mantém uma etapa de cada tipo;
 *   - perder sem motivo 422; auditoria que falha desfaz a mudança.
 */
const scope = { tenantId: 'tenant-c7', companyId: 'empresa-a' };
const NOW = '2026-12-02T12:00:00.000Z';

class FakeQuotes implements CrmQuoteGateway {
  readonly created: Array<{ input: CrmQuoteInput; actorId: string }> = [];
  readonly documents = new Map<string, SalesDocument>();
  readonly sales = new Map<string, SalesDocument>();
  private seq = 0;

  async createQuote(context: SalesContext, input: CrmQuoteInput): Promise<SalesDocument> {
    const existing = [...this.documents.values()].find((doc) => doc.internalNotes === input.idempotencyKey);
    if (existing) return existing;
    this.created.push({ input, actorId: context.actorId });
    this.seq += 1;
    const doc = {
      id: `00000000-0000-4000-8000-${String(this.seq).padStart(12, '0')}`,
      kind: 'orcamento', number: this.seq, status: 'rascunho', partyId: input.partyId, issueDate: '2026-12-02',
      items: [], discount: { type: 'valor', value: 0 }, freightCents: 0, otherCostsCents: 0,
      totals: { itemsCents: 0, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 0 },
      installments: [], origin: input.origin, opportunityId: input.opportunityId, ownerId: context.actorId,
      internalNotes: input.idempotencyKey, isDemo: false, createdAt: NOW, updatedAt: NOW,
    } as unknown as SalesDocument;
    this.documents.set(doc.id, doc);
    return doc;
  }

  async getDocument(_scope: unknown, id: string): Promise<SalesDocument | null> {
    return this.documents.get(id) ?? null;
  }

  async wonSale(_scope: unknown, quoteId: string): Promise<SalesDocument | null> {
    return this.sales.get(quoteId) ?? null;
  }
}

async function fixture(options: { audit?: (event: AuditEvent) => Promise<void> } = {}) {
  const parties = new InMemoryPartiesRepository();
  const pricing = new InMemoryPricingRepository();
  const quotes = new FakeQuotes();
  const store = inMemoryCrmStore();
  const service = new CrmService({ store, lookups: { parties, pricing }, quotes, now: () => new Date(NOW) });
  const audited: AuditEvent[] = [];
  const cliente = await parties.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Bom Ltda' }, 'user-dono');
  const vendedora = await pricing.transaction((tx) => pricing.createSalesperson(tx, scope, { name: 'Vera', userId: 'user-vera', active: true }, 'user-dono'));
  const context = (actorId = 'user-dono', ownOnly = false): CrmContext => ({
    scope,
    actorId,
    audit: async (event) => {
      if (options.audit) await options.audit(event);
      audited.push(event);
    },
    authorize: (ownerId) => {
      if (ownOnly && ownerId !== actorId) throw new AccessDeniedError('ACCESS_OWN_ONLY', 'Você só pode editar registros seus em Vendas.');
    },
    sales: { scope, actorId, canApprove: false, audit: async () => undefined, authorize: () => undefined },
  });
  return { service, store, quotes, audited, cliente, vendedora, context };
}

async function expectError(promise: Promise<unknown>, status: number, code: string) {
  const error = await promise.then(() => null, (failure: unknown) => failure);
  expect(error, `esperava ${code}`).toBeInstanceOf(CrmApiError);
  expect((error as CrmApiError).code).toBe(code);
  expect((error as CrmApiError).statusCode).toBe(status);
}

describe('F2-C7: funil padrão', () => {
  it('nasce na primeira leitura com as 5 etapas de hoje, uma vez só e auditado', async () => {
    const f = await fixture();
    const [first] = await f.service.listPipelines(f.context());
    expect(first!.isDefault).toBe(true);
    expect(first!.stages.map((stage) => stage.name)).toEqual(['Novo lead', 'Qualificado', 'Proposta', 'Fechado ganho', 'Perdido']);
    expect(first!.stages.map((stage) => stage.kind)).toEqual(['aberta', 'aberta', 'aberta', 'ganha', 'perdida']);
    expect(first!.stages.map((stage) => stage.position)).toEqual([0, 1, 2, 3, 4]);
    expect(CRM_DEFAULT_STAGES).toHaveLength(5);
    const again = await f.service.listPipelines(f.context());
    expect(again).toHaveLength(1);
    expect(again[0]!.id).toBe(first!.id);
    expect(f.audited.filter((event) => event.action === 'crm.pipeline.create_default')).toHaveLength(1);
  });

  it('leituras simultâneas criam um funil só', async () => {
    const f = await fixture();
    const results = await Promise.all(Array.from({ length: 5 }, () => f.service.listPipelines(f.context())));
    expect(new Set(results.map((list) => list.map((pipeline) => pipeline.id).join()))).toEqual(new Set([results[0]![0]!.id]));
  });
});

describe('F2-C7: oportunidades e etapas', () => {
  it('cria na primeira etapa aberta do funil padrão; dono é o usuário do vendedor', async () => {
    const f = await fixture();
    const created = await f.service.createOpportunity(f.context(), { title: 'Site novo', valueCents: 150000, partyId: f.cliente.id, salespersonId: f.vendedora.id });
    const [pipeline] = await f.service.listPipelines(f.context());
    expect(created.stageId).toBe(pipeline!.stages[0]!.id);
    expect(created.status).toBe('aberta');
    expect(created.ownerId).toBe('user-vera');
    expect(created.valueCents).toBe(150000);
    const history = (await f.service.getOpportunity(f.context(), created.id)).history;
    expect(history.map((entry) => [entry.fromStageId ?? null, entry.toStageId])).toEqual([[null, created.stageId]]);
  });

  it('mover entre etapas grava histórico; etapa ganha fecha como ganha; perdida sem motivo 422', async () => {
    const f = await fixture();
    const [pipeline] = await f.service.listPipelines(f.context());
    const [lead, qualificado, , ganho, perdido] = pipeline!.stages;
    const created = await f.service.createOpportunity(f.context(), { title: 'Reforma' });
    const moved = await f.service.moveOpportunity(f.context(), created.id, { stageId: qualificado!.id, position: 0 });
    expect(moved.stageId).toBe(qualificado!.id);
    await expectError(f.service.moveOpportunity(f.context(), created.id, { stageId: perdido!.id }), 422, 'OPPORTUNITY_LOST_REASON_REQUIRED');
    const won = await f.service.moveOpportunity(f.context(), created.id, { stageId: ganho!.id });
    expect(won.status).toBe('ganha');
    expect(won.wonAt).toBe(NOW);
    const { history } = await f.service.getOpportunity(f.context(), created.id);
    expect(history.map((entry) => [entry.fromStageId ?? null, entry.toStageId, entry.toStatus])).toEqual([
      [null, lead!.id, 'aberta'],
      [lead!.id, qualificado!.id, 'aberta'],
      [qualificado!.id, ganho!.id, 'ganha'],
    ]);
  });

  it('reordena dentro da etapa pela posição pedida', async () => {
    const f = await fixture();
    const a = await f.service.createOpportunity(f.context(), { title: 'A' });
    const b = await f.service.createOpportunity(f.context(), { title: 'B' });
    const c = await f.service.createOpportunity(f.context(), { title: 'C' });
    await f.service.moveOpportunity(f.context(), c.id, { stageId: c.stageId, position: 0 });
    const list = await f.service.listOpportunities(f.context(), { stageId: c.stageId });
    expect(list.items.map((item) => item.title)).toEqual(['C', 'A', 'B']);
    expect(list.items.map((item) => item.id)).toEqual([c.id, a.id, b.id]);
  });

  it('perder exige motivo (422); com motivo fica perdida na etapa de perdidas', async () => {
    const f = await fixture();
    const created = await f.service.createOpportunity(f.context(), { title: 'Cancelado' });
    await expectError(f.service.lose(f.context(), created.id, { reason: '   ' }), 422, 'OPPORTUNITY_LOST_REASON_REQUIRED');
    const lost = await f.service.lose(f.context(), created.id, { reason: 'Preço' });
    expect(lost.status).toBe('perdida');
    expect(lost.lostReason).toBe('Preço');
    const [pipeline] = await f.service.listPipelines(f.context());
    expect(lost.stageId).toBe(pipeline!.stages.find((stage) => stage.kind === 'perdida')!.id);
  });

  it('vendedor "só os seus" não move oportunidade de colega (403 ACCESS_OWN_ONLY) e nada muda', async () => {
    const f = await fixture();
    const [pipeline] = await f.service.listPipelines(f.context());
    const created = await f.service.createOpportunity(f.context('user-colega'), { title: 'Do colega' });
    const error = await f.service.moveOpportunity(f.context('user-vera', true), created.id, { stageId: pipeline!.stages[1]!.id }).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(AccessDeniedError);
    expect((error as AccessDeniedError).code).toBe('ACCESS_OWN_ONLY');
    expect((await f.service.getOpportunity(f.context(), created.id)).opportunity.stageId).toBe(created.stageId);
  });

  it('auditoria que falha desfaz o movimento', async () => {
    let fail = false;
    const f = await fixture({ audit: async () => { if (fail) throw new Error('trilha fora'); } });
    const [pipeline] = await f.service.listPipelines(f.context());
    const created = await f.service.createOpportunity(f.context(), { title: 'X' });
    fail = true;
    await expect(f.service.moveOpportunity(f.context(), created.id, { stageId: pipeline!.stages[2]!.id })).rejects.toThrow('trilha fora');
    fail = false;
    const { opportunity, history } = await f.service.getOpportunity(f.context(), created.id);
    expect(opportunity.stageId).toBe(created.stageId);
    expect(history).toHaveLength(1);
  });
});

describe('F2-C7: orçamento pelo funil', () => {
  const items = [{ itemId: '00000000-0000-4000-8000-0000000000aa', quantity: '1' }];

  it('sem cliente vinculado: 422 OPPORTUNITY_PARTY_REQUIRED e nenhum orçamento', async () => {
    const f = await fixture();
    const created = await f.service.createOpportunity(f.context(), { title: 'Só contato', contactName: 'Ana' });
    await expectError(f.service.createQuote(f.context(), created.id, { idempotencyKey: 'chave-c7-0001', items }), 422, 'OPPORTUNITY_PARTY_REQUIRED');
    expect(f.quotes.created).toHaveLength(0);
  });

  it('gera orçamento de origem funil com a pessoa e o vendedor, move para "Proposta"; repetir devolve o mesmo', async () => {
    const f = await fixture();
    const [pipeline] = await f.service.listPipelines(f.context());
    const created = await f.service.createOpportunity(f.context(), { title: 'Site', partyId: f.cliente.id, salespersonId: f.vendedora.id });
    const first = await f.service.createQuote(f.context('user-vera'), created.id, { idempotencyKey: 'chave-c7-0002', items });
    expect(first.quote.origin).toBe('funil');
    expect(first.quote.opportunityId).toBe(created.id);
    expect(f.quotes.created[0]!.input).toMatchObject({ kind: 'orcamento', partyId: f.cliente.id, salespersonId: f.vendedora.id, opportunityId: created.id, items });
    expect(first.opportunity.quoteId).toBe(first.quote.id);
    expect(first.opportunity.stageId).toBe(pipeline!.stages.find((stage) => stage.name === 'Proposta')!.id);

    const again = await f.service.createQuote(f.context('user-vera'), created.id, { idempotencyKey: 'chave-c7-0003', items });
    expect(again.quote.id).toBe(first.quote.id);
    expect(f.quotes.created).toHaveLength(1);
    expect(f.audited.filter((event) => event.action === 'crm.opportunity.quote')).toHaveLength(1);
  });

  it('sem itens: 422 OPPORTUNITY_QUOTE_ITEMS_REQUIRED; oportunidade fechada: 409 OPPORTUNITY_CLOSED', async () => {
    const f = await fixture();
    const created = await f.service.createOpportunity(f.context(), { title: 'Site', partyId: f.cliente.id });
    await expectError(f.service.createQuote(f.context(), created.id, { idempotencyKey: 'chave-c7-0004', items: [] }), 422, 'OPPORTUNITY_QUOTE_ITEMS_REQUIRED');
    await f.service.lose(f.context(), created.id, { reason: 'Desistiu' });
    await expectError(f.service.createQuote(f.context(), created.id, { idempotencyKey: 'chave-c7-0005', items }), 409, 'OPPORTUNITY_CLOSED');
  });

  it('orçamento vinculado convertido em venda: a leitura marca a oportunidade como ganha (uma vez)', async () => {
    const f = await fixture();
    const created = await f.service.createOpportunity(f.context(), { title: 'Site', partyId: f.cliente.id });
    const { quote } = await f.service.createQuote(f.context(), created.id, { idempotencyKey: 'chave-c7-0006', items });
    f.quotes.sales.set(quote.id, { id: 'venda-1', kind: 'venda', number: 7, status: 'confirmada' } as unknown as SalesDocument);
    const list = await f.service.listOpportunities(f.context(), {});
    const won = list.items.find((item) => item.id === created.id)!;
    expect(won.status).toBe('ganha');
    expect(won.wonAt).toBe(NOW);
    const [pipeline] = await f.service.listPipelines(f.context());
    expect(won.stageId).toBe(pipeline!.stages.find((stage) => stage.kind === 'ganha')!.id);
    await f.service.listOpportunities(f.context(), {});
    expect(f.audited.filter((event) => event.action === 'crm.opportunity.win')).toHaveLength(1);
    const { history } = await f.service.getOpportunity(f.context(), created.id);
    expect(history.at(-1)!.reason).toContain('venda nº 7');
  });
});

describe('F2-C7: etapas e funis', () => {
  it('etapa com oportunidades não sai (409 STAGE_NOT_EMPTY); vazia sai; o funil mantém uma etapa de cada tipo', async () => {
    const f = await fixture();
    const [pipeline] = await f.service.listPipelines(f.context());
    const qualificado = pipeline!.stages[1]!;
    const created = await f.service.createOpportunity(f.context(), { title: 'A' });
    await f.service.moveOpportunity(f.context(), created.id, { stageId: qualificado.id });
    await expectError(f.service.deleteStage(f.context(), qualificado.id), 409, 'STAGE_NOT_EMPTY');
    await f.service.moveOpportunity(f.context(), created.id, { stageId: pipeline!.stages[0]!.id });
    await f.service.deleteStage(f.context(), qualificado.id);
    const [after] = await f.service.listPipelines(f.context());
    expect(after!.stages.map((stage) => stage.name)).toEqual(['Novo lead', 'Proposta', 'Fechado ganho', 'Perdido']);
    await expectError(f.service.deleteStage(f.context(), after!.stages.find((stage) => stage.kind === 'ganha')!.id), 409, 'CRM_STAGE_KIND_REQUIRED');
  });

  it('reordenar exige exatamente as etapas do funil', async () => {
    const f = await fixture();
    const [pipeline] = await f.service.listPipelines(f.context());
    const ids = pipeline!.stages.map((stage) => stage.id);
    await expectError(f.service.reorderStages(f.context(), pipeline!.id, ids.slice(1)), 422, 'CRM_STAGE_ORDER_MISMATCH');
    const reordered = await f.service.reorderStages(f.context(), pipeline!.id, [ids[1]!, ids[0]!, ...ids.slice(2)]);
    expect(reordered.stages.map((stage) => stage.name)).toEqual(['Qualificado', 'Novo lead', 'Proposta', 'Fechado ganho', 'Perdido']);
  });

  it('funil novo copia as etapas padrão; funil com oportunidades não sai; o padrão não sai', async () => {
    const f = await fixture();
    const [standard] = await f.service.listPipelines(f.context());
    const other = await f.service.createPipeline(f.context(), { name: 'Grandes contas' });
    expect(other.isDefault).toBe(false);
    expect(other.stages).toHaveLength(5);
    await f.service.createOpportunity(f.context(), { title: 'Z', pipelineId: other.id });
    await expectError(f.service.deletePipeline(f.context(), other.id), 409, 'CRM_PIPELINE_NOT_EMPTY');
    await expectError(f.service.deletePipeline(f.context(), standard!.id), 409, 'CRM_PIPELINE_IS_DEFAULT');
    await expectError(f.service.createPipeline(f.context(), { name: 'grandes contas' }), 409, 'CRM_NAME_DUPLICATE');
  });
});

/*
 * F2-FIX9 (onda 4, MÉDIO de integridade): criar ou mover oportunidade com o funil lido ANTES da
 * transação não pode gravar numa etapa excluída nesse meio-tempo (oportunidade órfã em etapa
 * apagada, que some do quadro). Na transação, o funil é travado e a etapa reconferida.
 */
describe('F2-FIX9: etapa excluída entre a leitura e a gravação', () => {
  async function staleStage() {
    const f = await fixture();
    const [pipeline] = await f.service.listPipelines(f.context());
    const qualificado = pipeline!.stages[1]!;
    const stale = await f.store.repository.listPipelines(scope);
    await f.service.deleteStage(f.context(), qualificado.id);
    // A próxima leitura (fora da transação) devolve o funil de antes da exclusão.
    const original = f.store.repository.listPipelines.bind(f.store.repository);
    let served = false;
    f.store.repository.listPipelines = async (...args: Parameters<typeof original>) => {
      if (served) return original(...args);
      served = true;
      return stale;
    };
    return { f, qualificado };
  }

  it('criar na etapa excluída → 404 CRM_STAGE_NOT_FOUND e nada gravado', async () => {
    const { f, qualificado } = await staleStage();
    await expectError(f.service.createOpportunity(f.context(), { title: 'Órfã', stageId: qualificado.id }), 404, 'CRM_STAGE_NOT_FOUND');
    expect((await f.service.listOpportunities(f.context(), { page: 1, pageSize: 50 })).items).toEqual([]);
  });

  it('mover para a etapa excluída → 404 CRM_STAGE_NOT_FOUND e a oportunidade fica onde estava', async () => {
    const f0 = await fixture();
    const created = await f0.service.createOpportunity(f0.context(), { title: 'A' });
    const [pipeline] = await f0.service.listPipelines(f0.context());
    const qualificado = pipeline!.stages[1]!;
    const stale = await f0.store.repository.listPipelines(scope);
    await f0.service.deleteStage(f0.context(), qualificado.id);
    const original = f0.store.repository.listPipelines.bind(f0.store.repository);
    let served = false;
    f0.store.repository.listPipelines = async (...args: Parameters<typeof original>) => {
      if (served) return original(...args);
      served = true;
      return stale;
    };
    await expectError(f0.service.moveOpportunity(f0.context(), created.id, { stageId: qualificado.id }), 404, 'CRM_STAGE_NOT_FOUND');
    expect((await f0.service.getOpportunity(f0.context(), created.id)).opportunity.stageId).toBe(pipeline!.stages[0]!.id);
  });
});

describe('F2-FIX9: vitória automática atribuída ao sistema, não a quem leu', () => {
  const items = [{ itemId: '00000000-0000-4000-8000-0000000000aa', quantity: '1' }];

  it('orçamento convertido: quem só abriu a lista não vira autor do histórico nem da trilha', async () => {
    const f = await fixture();
    const created = await f.service.createOpportunity(f.context(), { title: 'Site', partyId: f.cliente.id });
    const { quote } = await f.service.createQuote(f.context(), created.id, { idempotencyKey: 'chave-fix9-0001', items });
    f.quotes.sales.set(quote.id, { id: 'venda-9', kind: 'venda', number: 9, status: 'confirmada' } as unknown as SalesDocument);
    await f.service.listOpportunities(f.context('user-leitor'), {});
    const { history, opportunity } = await f.service.getOpportunity(f.context(), created.id);
    expect(opportunity.status).toBe('ganha');
    expect(history.at(-1)).toMatchObject({ toStatus: 'ganha', createdBy: 'system:crm' });
  });
});
