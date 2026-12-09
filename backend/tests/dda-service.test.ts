import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { boletoAmountCents, isValidLinhaDigitavel } from '../shared/src/boleto.js';
import { DdaError } from '../api/src/banking/dda/index.js';
import { createDdaSyncJob, DDA_SYNC_JOB } from '../api/src/banking/dda/dda-sync.job.js';
import { startPartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import { COMPANY_CNPJ, ddaWorld, scopedAccess } from './helpers/dda-fixtures.js';

import type { DatabaseService } from '../api/src/database/index.js';
import type { PartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';

/*
 * F3-D6: DDA com o SIMULADOR do parceiro (HTTP em loopback, o mesmo adaptador da produção no modo simulador).
 *   - 3 boletos novos guardados; sincronizar de novo não duplica;
 *   - lançar cria título a pagar origem 'dda' com a linha digitável válida na parcela (forma boleto) e
 *     cria/acha o fornecedor pelo documento; clique duplo devolve o mesmo título;
 *   - vincular a título já lançado (mesmo fornecedor e valor) não cria outro; sugestão ±5 dias;
 *   - linha inválida vem com aviso e não é lançada nem vinculada;
 *   - ignorar com motivo; parcela paga → boleto 'pago' na sincronização;
 *   - sem parceiro: 503 PAYMENT_PARTNER_NOT_CONFIGURED "Pronto, aguardando credencial";
 *   - escopo de centro de custo do perfil vale (falha fechado).
 */
let simulator: PartnerSimulator;

beforeAll(async () => {
  simulator = await startPartnerSimulator();
});

afterAll(async () => {
  await simulator.close();
});

async function errorOf(promise: Promise<unknown>): Promise<{ code: string; statusCode: number; message: string }> {
  try {
    await promise;
  } catch (error) {
    const failure = error as { code?: string; statusCode?: number; message?: string };
    return { code: failure.code ?? 'SEM_CODIGO', statusCode: failure.statusCode ?? 0, message: failure.message ?? '' };
  }
  return { code: 'NO_ERROR', statusCode: 0, message: '' };
}

/** Cada teste com um simulador limpo do ponto de vista da empresa: boletos novos só deste teste. */
async function freshWorld() {
  const world = await ddaWorld({ simulator });
  const before = await world.service.sync(world.context());
  return { world, baseline: before.created };
}

describe('F3-D6: sincronização do DDA', () => {
  it('guarda 3 boletos novos (situação novo, linha válida) e sincronizar de novo não duplica', async () => {
    const { world } = await freshWorld();
    const created = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 3 });
    const first = await world.service.sync(world.context());
    expect(first.created).toBe(3);
    const list = await world.service.list(world.context(), { status: 'novo', page: 1, pageSize: 100 });
    const ids = created.map((item) => item.providerBoletoId);
    const mine = list.items.filter((item) => ids.includes(item.providerBoletoId));
    expect(mine).toHaveLength(3);
    for (const item of mine) {
      expect(item.status).toBe('novo');
      expect(item.linhaValida).toBe(true);
      expect(item.warning).toBeNull();
      expect(item.canLaunch).toBe(true);
      expect(item.provider).toBe('parceiro_asaas');
    }

    const again = await world.service.sync(world.context());
    expect(again.created).toBe(0);
    expect(again.existing).toBeGreaterThanOrEqual(3);
    expect(world.backend.repository.count(world.scope)).toBe(list.total);
    // A sincronização da linha de base (freshWorld) e as duas deste teste: uma trilha por rodada.
    expect(world.audits.filter((event) => event.action === 'payment.dda.sync')).toHaveLength(3);
  });

  it('boleto com linha digitável inválida vem com aviso e não é lançado nem vinculado', async () => {
    const { world } = await freshWorld();
    const created = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 2, withInvalidLine: true });
    await world.service.sync(world.context());
    const list = await world.service.list(world.context(), { page: 1, pageSize: 200 });
    const bad = list.items.find((item) => item.providerBoletoId === created[1]!.providerBoletoId)!;
    expect(bad.linhaValida).toBe(false);
    expect(bad.canLaunch).toBe(false);
    expect(bad.warning).toMatch(/linha digitável não confere/iu);

    const titlesBefore = await world.payablesCount();
    const failure = await errorOf(world.service.launch(world.context(), bad.id, { categoryId: world.category, costCenterId: world.centerA }));
    expect(failure.code).toBe('DDA_LINHA_INVALIDA');
    expect(failure.statusCode).toBe(422);
    expect(await world.payablesCount()).toBe(titlesBefore);
    const after = (await world.service.list(world.context(), { page: 1, pageSize: 200 })).items.find((item) => item.id === bad.id)!;
    expect(after.status).toBe('novo');
  });

  it('sem parceiro configurado: buscar → 503 PAYMENT_PARTNER_NOT_CONFIGURED "Pronto, aguardando credencial"', async () => {
    const world = await ddaWorld({ simulator: null });
    const failure = await errorOf(world.service.sync(world.context()));
    expect(failure.code).toBe('PAYMENT_PARTNER_NOT_CONFIGURED');
    expect(failure.statusCode).toBe(503);
    expect(failure.message).toMatch(/Pronto, aguardando credencial/u);
  });

  it('F3-FIX11: sem parceiro, LISTAR funciona — lista vazia com o motivo (partner.configured false), sem 503', async () => {
    const world = await ddaWorld({ simulator: null });
    const list = await world.service.list(world.context(), { page: 1, pageSize: 50 });
    expect(list).toMatchObject({ items: [], total: 0, partner: { configured: false } });
    expect(list.partner.message).toMatch(/Pronto, aguardando credencial/u);
  });

  it('F3-FIX11: com parceiro, a lista diz partner.configured true (sem mensagem)', async () => {
    const world = await ddaWorld({ simulator });
    expect((await world.service.list(world.context(), { page: 1, pageSize: 50 })).partner).toEqual({ configured: true, message: null });
  });
});

describe('F3-D6: lançar como conta a pagar', () => {
  it('cria título a pagar origem dda com a linha digitável válida na parcela e cria o fornecedor pelo documento', async () => {
    const { world } = await freshWorld();
    const [created] = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 1 });
    await world.service.sync(world.context());
    const boleto = (await world.service.list(world.context(), { page: 1, pageSize: 200 })).items.find((item) => item.providerBoletoId === created!.providerBoletoId)!;
    const titlesBefore = await world.payablesCount();

    const result = await world.service.launch(world.context(), boleto.id, { categoryId: world.category, costCenterId: world.centerA });
    expect(result.replayed).toBe(false);
    expect(result.boleto.status).toBe('lancado');
    expect(result.boleto.installmentId).toBe(result.installmentId);
    expect(await world.payablesCount()).toBe(titlesBefore + 1);

    const aggregate = (await world.ledger.findDocument(undefined, world.scope, result.documentId))!;
    expect(aggregate.document.direction).toBe('pagar');
    expect(aggregate.document.origin).toBe('dda');
    expect(aggregate.document.originRef).toBe(`dda:${boleto.id}`);
    expect(aggregate.document.totalCents).toBe(boleto.amountCents);
    expect(aggregate.document.notes).toContain(boleto.linhaDigitavel);
    expect(aggregate.installments).toHaveLength(1);
    expect(aggregate.installments[0]!.paymentMethod).toBe('boleto');
    expect(aggregate.installments[0]!.dueDate).toBe(boleto.dueDate);
    expect(aggregate.installments[0]!.amountCents).toBe(boleto.amountCents);
    // A linha digitável da parcela (no boleto ligado) é válida e embute o valor do título.
    expect(isValidLinhaDigitavel(result.boleto.linhaDigitavel)).toBe(true);
    expect(boletoAmountCents(result.boleto.linhaDigitavel)).toBe(aggregate.installments[0]!.amountCents);

    // Fornecedor criado pelo documento do beneficiário e ligado ao título.
    const supplier = await world.backend.suppliers.findByDocument(undefined, world.scope, boleto.beneficiaryDocument);
    expect(supplier).not.toBeNull();
    expect(aggregate.document.partyId).toBe(supplier!.id);
    expect(result.boleto.partyId).toBe(supplier!.id);
    expect(world.audits.map((event) => event.action)).toEqual(expect.arrayContaining(['party.create', 'finance.document.create', 'payment.dda.launch']));
  });

  it('clique duplo devolve o mesmo título; outro corpo depois de lançado → 409; segundo boleto do mesmo fornecedor acha o cadastro', async () => {
    const { world } = await freshWorld();
    const [created] = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 1 });
    await world.service.sync(world.context());
    const boleto = (await world.service.list(world.context(), { page: 1, pageSize: 200 })).items.find((item) => item.providerBoletoId === created!.providerBoletoId)!;
    const input = { categoryId: world.category, costCenterId: world.centerA };
    const [a, b] = await Promise.all([world.service.launch(world.context(), boleto.id, input), world.service.launch(world.context(), boleto.id, input)]);
    expect(a.documentId).toBe(b.documentId);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    const other = await errorOf(world.service.launch(world.context(), boleto.id, { categoryId: world.category, costCenterId: world.centerB }));
    expect(other.code).toBe('DDA_ALREADY_DECIDED');
    expect(other.statusCode).toBe(409);
    const ignore = await errorOf(world.service.ignore(world.context(), boleto.id, { reason: 'Mudei de ideia' }));
    expect(ignore.code).toBe('DDA_ALREADY_DECIDED');
  });

  it('acha o fornecedor que já existe pelo documento (não cria outro)', async () => {
    const { world } = await freshWorld();
    const [created] = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 1 });
    await world.service.sync(world.context());
    const boleto = (await world.service.list(world.context(), { page: 1, pageSize: 200 })).items.find((item) => item.providerBoletoId === created!.providerBoletoId)!;
    world.backend.suppliers.add(world.scope, { id: '0f0e0d0c-0b0a-4000-8000-000000000001', name: 'Fornecedor já cadastrado', document: boleto.beneficiaryDocument });
    const result = await world.service.launch(world.context(), boleto.id, { categoryId: world.category, costCenterId: world.centerA });
    expect(result.boleto.partyId).toBe('0f0e0d0c-0b0a-4000-8000-000000000001');
    expect(world.audits.map((event) => event.action)).not.toContain('party.create');
  });

  it('perfil restrito a um centro de custo não lança em outro centro (403) e não vê o boleto ligado fora do escopo', async () => {
    const { world } = await freshWorld();
    const created = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 2 });
    await world.service.sync(world.context());
    const list = (await world.service.list(world.context(), { page: 1, pageSize: 200 })).items;
    const [first, second] = created.map((item) => list.find((row) => row.providerBoletoId === item.providerBoletoId)!);
    const restricted = world.context('user-restrito', scopedAccess({ bankAccountIds: 'all', costCenterIds: [world.centerA] }));
    const denied = await errorOf(world.service.launch(restricted, first!.id, { categoryId: world.category, costCenterId: world.centerB }));
    expect(denied.code).toBe('FINANCE_SCOPE_DENIED');
    expect(denied.statusCode).toBe(403);

    await world.service.launch(world.context(), second!.id, { categoryId: world.category, costCenterId: world.centerB });
    const seen = await world.service.list(restricted, { page: 1, pageSize: 200 });
    expect(seen.items.some((item) => item.id === second!.id)).toBe(false);
    expect(seen.items.some((item) => item.id === first!.id)).toBe(true);
    expect(seen.partial).toBe(true);
  });
  it('F3-FIX5: lista com escopo restrito conta e pagina DEPOIS de filtrar (total = só o visível; página cheia)', async () => {
    const { world } = await freshWorld();
    const created = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 3 });
    await world.service.sync(world.context());
    const all = (await world.service.list(world.context(), { page: 1, pageSize: 200 })).items;
    const mine = created.map((item) => all.find((row) => row.providerBoletoId === item.providerBoletoId)!);
    // Dois boletos lançados no centro B: ficam fora do escopo de quem só vê o centro A.
    await world.service.launch(world.context(), mine[0]!.id, { categoryId: world.category, costCenterId: world.centerB });
    await world.service.launch(world.context(), mine[1]!.id, { categoryId: world.category, costCenterId: world.centerB });
    const ownerTotal = (await world.service.list(world.context(), { page: 1, pageSize: 1 })).total;
    const restricted = world.context('user-restrito', scopedAccess({ bankAccountIds: 'all', costCenterIds: [world.centerA] }));
    const first = await world.service.list(restricted, { page: 1, pageSize: 1 });
    expect(first.total).toBe(ownerTotal - 2);
    const seen: string[] = [];
    for (let page = 1; page <= first.total; page += 1) {
      const result = await world.service.list(restricted, { page, pageSize: 1 });
      expect(result.items).toHaveLength(1);
      expect(result.total).toBe(first.total);
      seen.push(result.items[0]!.id);
    }
    expect(new Set(seen).size).toBe(first.total);
    expect(seen).not.toContain(mine[0]!.id);
    expect(seen).not.toContain(mine[1]!.id);
    expect(seen).toContain(mine[2]!.id);
    expect((await world.service.list(restricted, { page: first.total + 1, pageSize: 1 })).items).toEqual([]);
  });
});

describe('F3-D6: vincular a título já lançado', () => {
  it('sugere o título aberto do mesmo fornecedor e valor (±5 dias) e vincular não cria outro título', async () => {
    const { world } = await freshWorld();
    const [created] = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 1 });
    await world.service.sync(world.context());
    const boleto = (await world.service.list(world.context(), { page: 1, pageSize: 200 })).items.find((item) => item.providerBoletoId === created!.providerBoletoId)!;
    const partyId = '0f0e0d0c-0b0a-4000-8000-000000000002';
    world.backend.suppliers.add(world.scope, { id: partyId, name: 'Fornecedor do contrato', document: boleto.beneficiaryDocument });
    const shift = (days: number) => new Date(Date.parse(`${boleto.dueDate}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    await world.payable({ partyId, amountCents: boleto.amountCents, dueDate: shift(9) }); // fora da janela de ±5 dias
    const installmentId = await world.payable({ partyId, amountCents: boleto.amountCents, dueDate: shift(3) });
    const wrongAmount = await world.payable({ partyId, amountCents: boleto.amountCents + 100, dueDate: shift(0) });

    const listed = (await world.service.list(world.context(), { page: 1, pageSize: 200 })).items.find((item) => item.id === boleto.id)!;
    expect(listed.suggestion?.installmentId).toBe(installmentId);

    const amount = await errorOf(world.service.link(world.context(), boleto.id, { installmentId: wrongAmount }));
    expect(amount.code).toBe('DDA_LINK_AMOUNT_MISMATCH');
    expect(amount.statusCode).toBe(422);

    const titlesBefore = await world.payablesCount();
    const linked = await world.service.link(world.context(), boleto.id, { installmentId });
    expect(linked.boleto.status).toBe('vinculado');
    expect(linked.boleto.installmentId).toBe(installmentId);
    expect(linked.boleto.partyId).toBe(partyId);
    expect(await world.payablesCount()).toBe(titlesBefore);
    const replay = await world.service.link(world.context(), boleto.id, { installmentId });
    expect(replay.replayed).toBe(true);
  });

  it('recusa título de outro fornecedor e parcela já ligada a outro boleto', async () => {
    const { world } = await freshWorld();
    const created = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 2 });
    await world.service.sync(world.context());
    const list = (await world.service.list(world.context(), { page: 1, pageSize: 200 })).items;
    const [first, second] = created.map((item) => list.find((row) => row.providerBoletoId === item.providerBoletoId)!);
    const stranger = '0f0e0d0c-0b0a-4000-8000-000000000003';
    world.backend.suppliers.add(world.scope, { id: stranger, name: 'Outro fornecedor', document: '11444777000161' });
    const otherSupplier = await world.payable({ partyId: stranger, amountCents: first!.amountCents, dueDate: first!.dueDate });
    const mismatch = await errorOf(world.service.link(world.context(), first!.id, { installmentId: otherSupplier }));
    expect(mismatch.code).toBe('DDA_LINK_SUPPLIER_MISMATCH');

    const launched = await world.service.launch(world.context(), first!.id, { categoryId: world.category, costCenterId: world.centerA });
    const busy = await errorOf(world.service.link(world.context(), second!.id, { installmentId: launched.installmentId }));
    expect(['DDA_INSTALLMENT_ALREADY_LINKED', 'DDA_LINK_AMOUNT_MISMATCH', 'DDA_LINK_SUPPLIER_MISMATCH']).toContain(busy.code);
  });
});

describe('F3-D6: ignorar e pago', () => {
  it('ignorar exige motivo e grava a decisão; parcela paga vira boleto pago na sincronização', async () => {
    const { world } = await freshWorld();
    const created = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 2 });
    await world.service.sync(world.context());
    const list = (await world.service.list(world.context(), { page: 1, pageSize: 200 })).items;
    const [first, second] = created.map((item) => list.find((row) => row.providerBoletoId === item.providerBoletoId)!);

    const noReason = await errorOf(world.service.ignore(world.context(), first!.id, { reason: ' ' }));
    expect(noReason.code).toBe('DDA_INPUT_INVALID');
    const ignored = await world.service.ignore(world.context(), first!.id, { reason: 'Boleto em duplicidade, já pago por outro meio' });
    expect(ignored.boleto.status).toBe('ignorado');
    expect(ignored.boleto.ignoreReason).toBe('Boleto em duplicidade, já pago por outro meio');

    const launched = await world.service.launch(world.context(), second!.id, { categoryId: world.category, costCenterId: world.centerA });
    await world.titles.settle(undefined, { actorId: 'dono', access: 'system', via: 'api' }, world.scope, {
      installmentId: launched.installmentId, paidOn: '2026-12-03', bankAccountId: world.account, method: 'boleto', principalCents: second!.amountCents,
      fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `baixa-${launched.installmentId}`,
    });
    const report = await world.service.sync(world.context());
    expect(report.paid).toBe(1);
    const after = (await world.service.list(world.context(), { page: 1, pageSize: 200 })).items.find((item) => item.id === second!.id)!;
    expect(after.status).toBe('pago');
  });

  it('boleto inexistente ou de outra empresa → 404 DDA_BOLETO_NOT_FOUND', async () => {
    const { world } = await freshWorld();
    const failure = await errorOf(world.service.ignore(world.context(), '0f0e0d0c-0b0a-4000-8000-0000000000ff', { reason: 'Não reconheço' }));
    expect(failure.code).toBe('DDA_BOLETO_NOT_FOUND');
    expect(failure.statusCode).toBe(404);
    expect(DdaError).toBeDefined();
  });
});

describe('F3-D6: rotina dda-sync do worker do financeiro', () => {
  const ctx = (scope: { tenantId: string; companyId: string }) => ({
    now: new Date('2026-12-03T10:30:00.000Z'), scope, database: undefined as unknown as DatabaseService, checkpoint: async () => undefined,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });

  it('diária a partir das 7h, nome dda-sync; guarda os novos como sistema e não duplica na segunda rodada', async () => {
    const { world } = await freshWorld();
    const job = createDdaSyncJob(() => ({ service: world.service }));
    expect(job.name).toBe(DDA_SYNC_JOB);
    expect(DDA_SYNC_JOB).toBe('dda-sync');
    expect(job.everyMs).toBe(24 * 60 * 60 * 1000);
    expect(job.notBeforeHour).toBe(7);
    simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 3 });
    const first = await job.run(ctx(world.scope));
    expect(first).toEqual({ processed: 3, failed: 0 });
    const second = await job.run(ctx(world.scope));
    expect(second).toEqual({ processed: 0, failed: 0 });
  });

  it('sem parceiro (ou PAYMENT_BATCH_PROVIDER=none): não faz nada e não falha', async () => {
    const world = await ddaWorld({ simulator: null });
    expect(await createDdaSyncJob(() => ({ service: world.service })).run(ctx(world.scope))).toEqual({ processed: 0, failed: 0 });
    expect(await createDdaSyncJob(() => null).run(ctx(world.scope))).toEqual({ processed: 0, failed: 0 });
  });
});
