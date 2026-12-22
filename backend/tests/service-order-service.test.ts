import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { createServiceOrderModule, inMemoryServiceOrderBackend, ServiceOrderError } from '../api/src/service-orders/index.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { CapturedAudit } from './helpers/service-order-sintetico.js';
import type { ServiceOrderInput } from '../api/src/service-orders/index.js';

/*
 * F5-E1: domínio da ordem de serviço, sem HTTP e sem banco (repositório em memória com transação tudo-ou-nada).
 *   - abertura numerada (OS-000001…), idempotente (mesma chave + mesmo corpo = a mesma OS; outro corpo → 409);
 *   - totais no servidor: item = NBR 5891(qtd × preço / 1000) − desconto; OS = Σ itens, em centavos;
 *   - versão otimista (versão velha → 409 SERVICE_ORDER_CONCURRENT_UPDATE); conteúdo congelado a partir de
 *     aguardando_aceite;
 *   - "só os seus": técnico e vendedor só veem e mexem nas OS em que são o técnico OU o vendedor; OS alheia → 404
 *     igual à inexistente; unidade de negócio fora do escopo também some;
 *   - leitura determinística: duas OS no mesmo instante voltam sempre na mesma ordem.
 */
const SCOPE = { tenantId: 'tenant-e1', companyId: 'company-a' };
const OTHER = { tenantId: 'tenant-e1', companyId: 'company-b' };
const CUSTOMER = '11111111-1111-4111-8111-111111111111';
const PRODUCT = '22222222-2222-4222-8222-222222222222';
const UNIT_1 = '33333333-3333-4333-8333-333333333331';
const UNIT_2 = '33333333-3333-4333-8333-333333333332';
const UNKNOWN = '44444444-4444-4444-8444-444444444444';
const MEMBERS = ['dono-1', 'admin-1', 'tecnico-1', 'tecnico-2', 'tecnico-3', 'vendedor-1', 'vendedor-2'];

function fixture(at = '2026-12-13T12:00:00.000Z') {
  const clock = { at: new Date(at), now() { return new Date(this.at.getTime()); } };
  const backend = inMemoryServiceOrderBackend();
  for (const scope of [SCOPE, OTHER]) {
    backend.repository.addParty(scope, CUSTOMER);
    backend.repository.addProduct(scope, PRODUCT);
    backend.repository.addBusinessUnit(scope, UNIT_1);
    backend.repository.addBusinessUnit(scope, UNIT_2);
    // FIX-F5-O1: técnico e vendedor precisam ser membros ativos da empresa.
    for (const member of MEMBERS) backend.repository.addMember(scope, member);
  }
  const storage = new MemoryServiceOrderStorage();
  const module = createServiceOrderModule({ backend, storage, clock });
  const audits: CapturedAudit[] = [];
  const ctx = (actor = 'dono-1', options: { ownOnly?: boolean; unitIds?: string[] | null; scope?: typeof SCOPE } = {}) =>
    serviceOrderContext(options.scope ?? SCOPE, actor, { audits, ownOnly: options.ownOnly ?? false, unitIds: options.unitIds ?? null });
  return { clock, backend, storage, module, audits, ctx };
}

const baseInput = (overrides: Partial<ServiceOrderInput> = {}): ServiceOrderInput => ({
  customerPartyId: CUSTOMER,
  technicianMemberId: 'tecnico-1',
  vendorMemberId: 'vendedor-1',
  equipment: { description: 'Impressora SINTETICO', serial: 'SN-SINTETICO-1' },
  reportedIssue: 'Não liga (SINTETICO)',
  items: [
    { kind: 'peca', productId: PRODUCT, description: 'Fonte 12V', qtyMilli: 1500, unitPriceCents: 3333, discountCents: 0 },
    { kind: 'servico', description: 'Diagnóstico', qtyMilli: 1000, unitPriceCents: 8000, discountCents: 500 },
    { kind: 'mao_de_obra', description: 'Mão de obra', qtyMilli: 2500, unitPriceCents: 12001, discountCents: 1 },
  ],
  ...overrides,
});

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof ServiceOrderError ? error.code : `inesperado:${(error as Error).message}`;
  }
  return 'SEM_ERRO';
}

describe('F5-E1: abertura, numeração e idempotência', () => {
  it('abre a OS numerada OS-000001, OS-000002 por empresa, em aberta e versão 1', async () => {
    const { module, ctx } = fixture();
    const first = await module.orders.open(ctx(), baseInput(), 'chave-os-0001-sintetico');
    const second = await module.orders.open(ctx(), baseInput(), 'chave-os-0002-sintetico');
    const otherCompany = await module.orders.open(ctx('dono-1', { scope: OTHER }), baseInput(), 'chave-os-0001-sintetico');
    expect(first.order).toMatchObject({ number: 'OS-000001', status: 'aberta', version: 1, acceptanceRequired: true, technicianMemberId: 'tecnico-1' });
    expect(second.order.number).toBe('OS-000002');
    expect(otherCompany.order.number).toBe('OS-000001');
    expect(first.replayed).toBe(false);
  });

  it('mesma chave e mesmo corpo devolvem a mesma OS (replayed); outro corpo → 409 SERVICE_ORDER_IDEMPOTENCY_CONFLICT', async () => {
    const { module, ctx } = fixture();
    const first = await module.orders.open(ctx(), baseInput(), 'chave-os-replay-sintetico');
    const again = await module.orders.open(ctx(), baseInput(), 'chave-os-replay-sintetico');
    expect(again).toMatchObject({ replayed: true, order: { id: first.order.id, number: 'OS-000001' } });
    expect(await codeOf(module.orders.open(ctx(), baseInput({ reportedIssue: 'Outro defeito SINTETICO' }), 'chave-os-replay-sintetico')))
      .toBe('SERVICE_ORDER_IDEMPOTENCY_CONFLICT');
    // A chave de outra pessoa não devolve a OS de ninguém.
    expect(await codeOf(module.orders.open(ctx('admin-1'), baseInput(), 'chave-os-replay-sintetico'))).toBe('SERVICE_ORDER_IDEMPOTENCY_CONFLICT');
    expect((await module.orders.list(ctx(), {})).total).toBe(1);
  });

  it('chave fora do formato (16–128) → 400 SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID', async () => {
    const { module, ctx } = fixture();
    expect(await codeOf(module.orders.open(ctx(), baseInput(), 'curta'))).toBe('SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID');
  });

  it('cliente, produto e unidade precisam existir na empresa', async () => {
    const { module, ctx } = fixture();
    expect(await codeOf(module.orders.open(ctx(), baseInput({ customerPartyId: UNKNOWN }), 'chave-os-cliente-sintetico'))).toBe('SERVICE_ORDER_CUSTOMER_NOT_FOUND');
    expect(await codeOf(module.orders.open(ctx(), baseInput({ items: [{ kind: 'peca', productId: UNKNOWN, description: 'x', qtyMilli: 1000, unitPriceCents: 1 }] }), 'chave-os-produto-sintetico')))
      .toBe('SERVICE_ORDER_PRODUCT_NOT_FOUND');
    expect(await codeOf(module.orders.open(ctx(), baseInput({ businessUnitId: UNKNOWN }), 'chave-os-unidade-sintetico'))).toBe('SERVICE_ORDER_BUSINESS_UNIT_NOT_FOUND');
    expect(await codeOf(module.orders.open(ctx(), baseInput({ items: [{ kind: 'peca', description: 'Peça sem produto', qtyMilli: 1000, unitPriceCents: 1 }] }), 'chave-os-peca-sintetico')))
      .toBe('SERVICE_ORDER_ITEM_INVALID');
  });

  it('a abertura grava a trilha service_orders.opened na transação, sem dado pessoal', async () => {
    const { module, ctx, audits } = fixture();
    const { order } = await module.orders.open(ctx(), baseInput(), 'chave-os-trilha-sintetico');
    const opened = audits.find((entry) => entry.event.action === 'service_orders.opened');
    expect(opened).toMatchObject({ inTransaction: true, event: { resource: 'service_orders', recordId: order.id } });
    expect(JSON.stringify(opened)).not.toContain('SN-SINTETICO-1');
  });
});

describe('F5-E1: totais no servidor', () => {
  it('total da OS = Σ itens em centavos', async () => {
    const { module, ctx } = fixture();
    const { order } = await module.orders.open(ctx(), baseInput(), 'chave-os-totais-sintetico');
    // 1,500 × 3333 = 4999,5 → 5000 (empate → par); 1,000 × 8000 − 500 = 7500; 2,500 × 12001 = 30002,5 → 30002 − 1 = 30001.
    expect(order.items.map((item) => item.totalCents)).toEqual([5000, 7500, 30001]);
    expect(order.totalCents).toBe(42501);
    expect(order.items.map((item) => item.kind)).toEqual(['peca', 'servico', 'mao_de_obra']);
  });

  it('desconto maior que o valor do item → 422 SERVICE_ORDER_ITEM_INVALID; quantidade fora dos milésimos é recusada', async () => {
    const { module, ctx } = fixture();
    expect(await codeOf(module.orders.open(ctx(), baseInput({ items: [{ kind: 'servico', description: 'x', qtyMilli: 1000, unitPriceCents: 100, discountCents: 101 }] }), 'chave-os-desconto-sintetico')))
      .toBe('SERVICE_ORDER_ITEM_INVALID');
    expect(await codeOf(module.orders.open(ctx(), baseInput({ items: [{ kind: 'servico', description: 'x', qtyMilli: 1.5, unitPriceCents: 100 }] }), 'chave-os-qtd-sintetico')))
      .toBe('SERVICE_ORDER_ITEM_INVALID');
  });

  it('editar recalcula os totais e mantém o id dos itens que ficaram', async () => {
    const { module, ctx } = fixture();
    const { order } = await module.orders.open(ctx(), baseInput(), 'chave-os-editar-sintetico');
    const [peca, servico] = order.items;
    const updated = await module.orders.update(ctx(), order.id, {
      diagnosis: 'Fonte queimada SINTETICO',
      items: [
        { id: peca!.id, kind: 'peca', productId: PRODUCT, description: 'Fonte 12V', qtyMilli: 2000, unitPriceCents: 3333 },
        { id: servico!.id, kind: 'servico', description: 'Diagnóstico', qtyMilli: 1000, unitPriceCents: 8000, discountCents: 500 },
      ],
    }, 1);
    expect(updated).toMatchObject({ version: 2, diagnosis: 'Fonte queimada SINTETICO', totalCents: 6666 + 7500 });
    expect(updated.items.map((item) => item.id)).toEqual([peca!.id, servico!.id]);
    expect(await codeOf(module.orders.update(ctx(), order.id, { items: [{ id: UNKNOWN, kind: 'servico', description: 'x', qtyMilli: 1000, unitPriceCents: 1 }] }, 2)))
      .toBe('SERVICE_ORDER_ITEM_NOT_FOUND');
  });
});

describe('F5-E1: versão otimista e conteúdo congelado', () => {
  it('versão velha → 409 SERVICE_ORDER_CONCURRENT_UPDATE', async () => {
    const { module, ctx } = fixture();
    const { order } = await module.orders.open(ctx(), baseInput(), 'chave-os-versao-sintetico');
    await module.orders.update(ctx(), order.id, { diagnosis: 'Primeira edição SINTETICO' }, 1);
    expect(await codeOf(module.orders.update(ctx(), order.id, { diagnosis: 'Edição atrasada SINTETICO' }, 1))).toBe('SERVICE_ORDER_CONCURRENT_UPDATE');
    expect(await codeOf(module.orders.transition(ctx(), order.id, 'em_execucao', { expectedVersion: 1 }))).toBe('SERVICE_ORDER_CONCURRENT_UPDATE');
    expect((await module.orders.get(ctx(), order.id)).diagnosis).toBe('Primeira edição SINTETICO');
  });

  it('a partir de aguardando_aceite o conteúdo não muda (409 SERVICE_ORDER_NOT_EDITABLE); voltar para execução exige motivo', async () => {
    const { module, ctx } = fixture();
    const { order } = await module.orders.open(ctx(), baseInput(), 'chave-os-congelada-sintetico');
    await module.orders.transition(ctx(), order.id, 'em_execucao');
    const waiting = await module.orders.transition(ctx(), order.id, 'aguardando_aceite');
    expect(waiting.order.status).toBe('aguardando_aceite');
    expect(await codeOf(module.orders.update(ctx(), order.id, { diagnosis: 'Tarde demais' }, waiting.order.version))).toBe('SERVICE_ORDER_NOT_EDITABLE');
    expect(await codeOf(module.orders.transition(ctx(), order.id, 'em_execucao'))).toBe('SERVICE_ORDER_REASON_REQUIRED');
    const back = await module.orders.transition(ctx(), order.id, 'em_execucao', { reason: 'Cliente pediu mais um serviço' });
    expect(back.order.status).toBe('em_execucao');
    const events = await module.orders.events(ctx(), order.id);
    expect(events.map((event) => event.toStatus)).toEqual(['aberta', 'em_execucao', 'aguardando_aceite', 'em_execucao']);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(events.at(-1)).toMatchObject({ kind: 'transicao', fromStatus: 'aguardando_aceite', reason: 'Cliente pediu mais um serviço' });
  });

  it('concluir sem aceite quando a empresa exige → 409 SERVICE_ORDER_ACCEPTANCE_REQUIRED; sem exigência conclui', async () => {
    const { module, ctx } = fixture();
    const { order } = await module.orders.open(ctx(), baseInput(), 'chave-os-exige-aceite-sintetico');
    await module.orders.transition(ctx(), order.id, 'em_execucao');
    await module.orders.transition(ctx(), order.id, 'aguardando_aceite');
    expect(await codeOf(module.orders.transition(ctx(), order.id, 'concluida'))).toBe('SERVICE_ORDER_ACCEPTANCE_REQUIRED');

    await module.orders.updateSettings(ctx(), { acceptanceRequired: false });
    const loose = await module.orders.open(ctx(), baseInput(), 'chave-os-sem-aceite-sintetico');
    expect(loose.order.acceptanceRequired).toBe(false);
    await module.orders.transition(ctx(), loose.order.id, 'em_execucao');
    await module.orders.transition(ctx(), loose.order.id, 'aguardando_aceite');
    expect((await module.orders.transition(ctx(), loose.order.id, 'concluida')).order.status).toBe('concluida');
    // A regra da empresa vale para as OS abertas depois dela; a primeira continua exigindo.
    expect(await codeOf(module.orders.transition(ctx(), order.id, 'concluida'))).toBe('SERVICE_ORDER_ACCEPTANCE_REQUIRED');
  });

  it('cancelar exige motivo; faturar não é desta rota (409 SERVICE_ORDER_BILLING_REQUIRED)', async () => {
    const { module, ctx } = fixture();
    const { order } = await module.orders.open(ctx(), baseInput(), 'chave-os-cancelar-sintetico');
    expect(await codeOf(module.orders.cancel(ctx(), order.id, { reason: ' ' }))).toBe('SERVICE_ORDER_REASON_REQUIRED');
    expect(await codeOf(module.orders.transition(ctx(), order.id, 'faturada'))).toBe('SERVICE_ORDER_BILLING_REQUIRED');
    const cancelled = await module.orders.cancel(ctx(), order.id, { reason: 'Cliente desistiu (SINTETICO)' });
    expect(cancelled.order).toMatchObject({ status: 'cancelada', cancelReason: 'Cliente desistiu (SINTETICO)' });
  });

  it('transição idempotente: mesma chave → mesmo resultado (replayed), sem nova versão', async () => {
    const { module, ctx } = fixture();
    const { order } = await module.orders.open(ctx(), baseInput(), 'chave-os-trans-idem-sintetico');
    const first = await module.orders.transition(ctx(), order.id, 'em_execucao', { idempotencyKey: 'chave-trans-0001-sintetico' });
    const again = await module.orders.transition(ctx(), order.id, 'em_execucao', { idempotencyKey: 'chave-trans-0001-sintetico' });
    expect(again).toMatchObject({ replayed: true, order: { status: 'em_execucao', version: first.order.version } });
    expect(await codeOf(module.orders.transition(ctx(), order.id, 'aguardando_aceite', { idempotencyKey: 'chave-trans-0001-sintetico' })))
      .toBe('SERVICE_ORDER_IDEMPOTENCY_CONFLICT');
  });
});

describe('F5-E1: "só os seus" e escopo', () => {
  it('técnico só vê e mexe nas próprias OS; id de OS alheia → 404', async () => {
    const { module, ctx } = fixture();
    const mine = await module.orders.open(ctx(), baseInput({ technicianMemberId: 'tecnico-1', vendorMemberId: null }), 'chave-os-tecnico-1-sintetico');
    const other = await module.orders.open(ctx(), baseInput({ technicianMemberId: 'tecnico-2', vendorMemberId: null }), 'chave-os-tecnico-2-sintetico');
    const tecnico = ctx('tecnico-1', { ownOnly: true });

    const list = await module.orders.list(tecnico, {});
    expect(list.orders.map((order) => order.id)).toEqual([mine.order.id]);
    expect(list.total).toBe(1);
    expect((await module.orders.get(tecnico, mine.order.id)).id).toBe(mine.order.id);
    expect((await module.orders.transition(tecnico, mine.order.id, 'em_execucao')).order.status).toBe('em_execucao');

    for (const attempt of [
      module.orders.get(tecnico, other.order.id),
      module.orders.update(tecnico, other.order.id, { diagnosis: 'x' }, 1),
      module.orders.transition(tecnico, other.order.id, 'em_execucao'),
      module.orders.events(tecnico, other.order.id),
    ]) {
      expect(await codeOf(attempt)).toBe('SERVICE_ORDER_NOT_FOUND');
    }
    // OS alheia e OS que não existe: o mesmo erro, com a mesma mensagem.
    const alheia = await module.orders.get(tecnico, other.order.id).catch((error: ServiceOrderError) => error);
    const inexistente = await module.orders.get(tecnico, UNKNOWN).catch((error: ServiceOrderError) => error);
    expect([alheia.message, (alheia as ServiceOrderError).statusCode]).toEqual([inexistente.message, (inexistente as ServiceOrderError).statusCode]);
    // Erro de estado nunca vaza antes do 404: a OS alheia em estado final continua 404.
    await module.orders.cancel(ctx(), other.order.id, { reason: 'Encerrada SINTETICO' });
    expect(await codeOf(module.orders.transition(tecnico, other.order.id, 'em_execucao'))).toBe('SERVICE_ORDER_NOT_FOUND');
  });

  it('vendedor vê as OS em que é o vendedor; quem não é nenhum dos dois não vê', async () => {
    const { module, ctx } = fixture();
    const sold = await module.orders.open(ctx(), baseInput({ technicianMemberId: 'tecnico-2', vendorMemberId: 'vendedor-1' }), 'chave-os-vendedor-sintetico');
    expect((await module.orders.get(ctx('vendedor-1', { ownOnly: true }), sold.order.id)).id).toBe(sold.order.id);
    expect(await codeOf(module.orders.get(ctx('vendedor-2', { ownOnly: true }), sold.order.id))).toBe('SERVICE_ORDER_NOT_FOUND');
    expect((await module.orders.list(ctx('vendedor-2', { ownOnly: true }), {})).orders).toEqual([]);
  });

  it('"só os seus" abre só OS sua (técnico ou vendedor) e não troca o técnico nem o vendedor', async () => {
    const { module, ctx } = fixture();
    const vendedor = ctx('vendedor-1', { ownOnly: true });
    expect(await codeOf(module.orders.open(vendedor, baseInput({ technicianMemberId: 'tecnico-2', vendorMemberId: 'vendedor-2' }), 'chave-os-alheia-sintetico')))
      .toBe('ACCESS_OWN_ONLY');
    const own = await module.orders.open(vendedor, baseInput({ technicianMemberId: 'tecnico-2', vendorMemberId: null }), 'chave-os-propria-sintetico');
    expect(own.order.vendorMemberId).toBe('vendedor-1');
    const tecnico = ctx('tecnico-2', { ownOnly: true });
    expect(await codeOf(module.orders.update(tecnico, own.order.id, { technicianMemberId: 'tecnico-3' }, own.order.version))).toBe('ACCESS_OWN_ONLY');
  });

  it('OS de outra empresa → 404 igual à inexistente', async () => {
    const { module, ctx } = fixture();
    const fromB = await module.orders.open(ctx('dono-1', { scope: OTHER }), baseInput(), 'chave-os-empresa-b-sintetico');
    expect(await codeOf(module.orders.get(ctx(), fromB.order.id))).toBe('SERVICE_ORDER_NOT_FOUND');
    expect(await codeOf(module.orders.transition(ctx(), fromB.order.id, 'em_execucao'))).toBe('SERVICE_ORDER_NOT_FOUND');
  });

  it('unidade de negócio: quem só tem a unidade 1 não vê a OS da unidade 2 e não abre nela', async () => {
    const { module, ctx } = fixture();
    const u2 = await module.orders.open(ctx(), baseInput({ businessUnitId: UNIT_2 }), 'chave-os-unidade-2-sintetico');
    const restricted = ctx('admin-1', { unitIds: [UNIT_1] });
    expect(await codeOf(module.orders.get(restricted, u2.order.id))).toBe('SERVICE_ORDER_NOT_FOUND');
    expect(await codeOf(module.orders.open(restricted, baseInput({ businessUnitId: UNIT_2 }), 'chave-os-unidade-negada-sintetico'))).toBe('SERVICE_ORDER_BUSINESS_UNIT_DENIED');
    const defaulted = await module.orders.open(restricted, baseInput(), 'chave-os-unidade-padrao-sintetico');
    expect(defaulted.order.businessUnitId).toBe(UNIT_1);
  });
});

describe('F5-E1: leitura determinística', () => {
  it('duas OS no mesmo instante voltam sempre na mesma ordem (created_at DESC, id DESC)', async () => {
    const { module, ctx } = fixture();
    const opened = [];
    for (let index = 0; index < 4; index += 1) opened.push((await module.orders.open(ctx(), baseInput(), `chave-os-ordem-${index}-sintetico`)).order);
    const expected = [...opened].sort((left, right) => (left.id < right.id ? 1 : -1)).map((order) => order.id);
    for (let round = 0; round < 3; round += 1) {
      expect((await module.orders.list(ctx(), {})).orders.map((order) => order.id)).toEqual(expected);
    }
    const counts = (await module.orders.list(ctx(), {})).counts;
    expect(counts).toMatchObject({ aberta: 4, em_execucao: 0, cancelada: 0 });
  });
});

describe('FIX-F5-O1 (M1): membro SEM unidade não vê nem mexe na OS de unidade; "empresa inteira" (null) continua vendo tudo', () => {
  it('unitIds = [] vê só a OS sem unidade: lista, detalhe, edição, transição e linha do tempo dão 404 para a OS da unidade', async () => {
    const { module, ctx } = fixture();
    const inUnit = await module.orders.open(ctx(), baseInput({ businessUnitId: UNIT_1 }), 'chave-m1-unidade-sintetico');
    const noUnit = await module.orders.open(ctx(), baseInput(), 'chave-m1-sem-unidade-sintetico');
    const noUnits = ctx('admin-1', { unitIds: [] });

    const list = await module.orders.list(noUnits, {});
    expect(list.orders.map((order) => order.id)).toEqual([noUnit.order.id]);
    expect([list.total, list.counts.aberta]).toEqual([1, 1]);
    for (const attempt of [
      module.orders.get(noUnits, inUnit.order.id),
      module.orders.update(noUnits, inUnit.order.id, { diagnosis: 'x' }, 1),
      module.orders.transition(noUnits, inUnit.order.id, 'em_execucao'),
      module.orders.events(noUnits, inUnit.order.id),
    ]) {
      expect(await codeOf(attempt)).toBe('SERVICE_ORDER_NOT_FOUND');
    }
    expect((await module.orders.get(noUnits, noUnit.order.id)).id).toBe(noUnit.order.id);
    // Quem vê a empresa inteira (dono: null) continua vendo as duas.
    expect((await module.orders.list(ctx(), {})).total).toBe(2);
  });

  it('unitIds = [] abre OS sem unidade e é recusado ao pedir uma unidade; quem tem unidade vê também a OS sem unidade', async () => {
    const { module, ctx } = fixture();
    const noUnits = ctx('admin-1', { unitIds: [] });
    expect(await codeOf(module.orders.open(noUnits, baseInput({ businessUnitId: UNIT_1 }), 'chave-m1-negada-sintetico'))).toBe('SERVICE_ORDER_BUSINESS_UNIT_DENIED');
    const opened = await module.orders.open(noUnits, baseInput(), 'chave-m1-aberta-sem-unidade-sintetico');
    expect(opened.order.businessUnitId).toBeNull();
    const unit1 = ctx('admin-1', { unitIds: [UNIT_1] });
    expect((await module.orders.get(unit1, opened.order.id)).id).toBe(opened.order.id);
    expect(await codeOf(module.orders.update(noUnits, opened.order.id, { businessUnitId: UNIT_2 }, 1))).toBe('SERVICE_ORDER_BUSINESS_UNIT_DENIED');
  });
});

describe('FIX-F5-O1: técnico e vendedor são membros ativos da empresa', () => {
  it('abrir ou editar com técnico/vendedor que não é membro → 422 SERVICE_ORDER_MEMBER_NOT_FOUND; nada gravado', async () => {
    const { module, ctx, backend } = fixture();
    expect(await codeOf(module.orders.open(ctx(), baseInput({ technicianMemberId: 'fantasma-1' }), 'chave-membro-tecnico-sintetico'))).toBe('SERVICE_ORDER_MEMBER_NOT_FOUND');
    expect(await codeOf(module.orders.open(ctx(), baseInput({ vendorMemberId: 'fantasma-2' }), 'chave-membro-vendedor-sintetico'))).toBe('SERVICE_ORDER_MEMBER_NOT_FOUND');
    // Membro de OUTRA empresa também não serve.
    backend.repository.addMember(OTHER, 'so-na-b');
    expect(await codeOf(module.orders.open(ctx(), baseInput({ technicianMemberId: 'so-na-b' }), 'chave-membro-outra-empresa-sintetico'))).toBe('SERVICE_ORDER_MEMBER_NOT_FOUND');
    expect((await module.orders.list(ctx(), {})).total).toBe(0);
    const { order } = await module.orders.open(ctx(), baseInput(), 'chave-membro-ok-sintetico');
    expect(await codeOf(module.orders.update(ctx(), order.id, { vendorMemberId: 'fantasma-3' }, 1))).toBe('SERVICE_ORDER_MEMBER_NOT_FOUND');
    expect((await module.orders.get(ctx(), order.id)).version).toBe(1);
  });

  it('quem age vale como membro (a sessão já é da empresa): "só os seus" abre a OS como vendedor sem cadastro extra', async () => {
    const { module, ctx } = fixture();
    const own = await module.orders.open(ctx('novo-vendedor', { ownOnly: true }), baseInput({ technicianMemberId: null, vendorMemberId: null }), 'chave-membro-proprio-sintetico');
    expect(own.order.vendorMemberId).toBe('novo-vendedor');
  });
});

describe('FIX-F5-O1: filtro de período pelo dia de negócio da empresa (ADR-0002), não UTC', () => {
  it('OS aberta às 22h30 de 13/12 em São Paulo (01h30 UTC de 14/12) cai no dia 13, não no 14', async () => {
    const { module, ctx, clock } = fixture('2026-12-14T01:30:00.000Z');
    const { order } = await module.orders.open(ctx(), baseInput(), 'chave-periodo-noite-sintetico');
    clock.at = new Date('2026-12-14T12:00:00.000Z');
    const morning = await module.orders.open(ctx(), baseInput(), 'chave-periodo-manha-sintetico');
    expect((await module.orders.list(ctx(), { from: '2026-12-13', to: '2026-12-13' })).orders.map((row) => row.id)).toEqual([order.id]);
    expect((await module.orders.list(ctx(), { from: '2026-12-14' })).orders.map((row) => row.id)).toEqual([morning.order.id]);
    expect((await module.orders.list(ctx(), { to: '2026-12-13' })).orders.map((row) => row.id)).toEqual([order.id]);
  });
});

describe('FIX-F5-O1: repositório Postgres sem conversão forçada de tipo', () => {
  it('order.repository.ts usa tx.execute tipado (nenhum "as unknown as")', () => {
    const source = readFileSync(new URL('../api/src/service-orders/orders/order.repository.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/as unknown as/u);
    expect(source).toContain('await tx.execute(query)');
  });
});
