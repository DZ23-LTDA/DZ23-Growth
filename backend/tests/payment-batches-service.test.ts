import { describe, expect, it } from 'vitest';

import { paidOnOf } from '../api/src/payments/batches/index.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { BATCH_NOW, batchWorld, scopedAccess } from './helpers/payment-batches-fixtures.js';

import type { BatchWorld } from './helpers/payment-batches-fixtures.js';

/*
 * F3-E8: serviço do pagamento em lote em memória (o Postgres está em payment-batches.integration.test.ts).
 * Regra 0.8: dinheiro nunca sai sem humano. Pessoas: "montador" monta; "aprovador1" e "aprovador2" aprovam.
 * Relógio fixo em 03/12/2026; boletos sintéticos com DV válido; parceiro falso idempotente por paymentId.
 */
async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return String((error as { code?: unknown }).code ?? 'sem-codigo');
  }
}

async function approvedBatch(world: BatchWorld, amounts: number[], options: { methods?: Array<'boleto' | 'pix_chave'> } = {}) {
  const items = [];
  for (const [index, amount] of amounts.entries()) {
    const installmentId = await world.payable(amount);
    const method = options.methods?.[index] ?? 'boleto';
    items.push({ installmentId, method, target: method === 'boleto' ? world.boleto(amount) : `fornecedor${index}@exemplo.test` });
  }
  const created = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', items, idempotencyKey: `lote-${Math.random()}` });
  const id = created.detail.batch.id;
  await world.service.submit(world.context('montador'), id);
  let detail = await world.service.approve(world.context('aprovador1'), id, { itemsHash: created.detail.batch.itemsHash });
  if (detail.batch.status !== 'aprovado') detail = await world.service.approve(world.context('aprovador2'), id, { itemsHash: created.detail.batch.itemsHash });
  return { id, detail, items };
}

describe('F3-E8: lote e alçada', () => {
  it('lote de R$ 8.000,00 exige 2 aprovações; de R$ 3.000,00, uma', async () => {
    const world = await batchWorld();
    const big = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-grande-01',
      items: [{ installmentId: await world.payable(300_000), method: 'boleto', target: world.boleto(300_000) },
        { installmentId: await world.payable(500_000), method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    expect(big.detail.batch).toMatchObject({ status: 'rascunho', totalCents: 800_000, requiredApprovals: 2, revision: 1, number: 1 });
    const submitted = await world.service.submit(world.context('montador'), big.detail.batch.id);
    expect(submitted.batch.status).toBe('aguardando_aprovacao');
    const first = await world.service.approve(world.context('aprovador1'), big.detail.batch.id, { itemsHash: big.detail.batch.itemsHash });
    expect(first).toMatchObject({ batch: { status: 'aguardando_aprovacao' }, approvalsCount: 1 });
    const second = await world.service.approve(world.context('aprovador2'), big.detail.batch.id, { itemsHash: big.detail.batch.itemsHash });
    expect(second).toMatchObject({ batch: { status: 'aprovado' }, approvalsCount: 2 });

    const small = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-pequeno-01',
      items: [{ installmentId: await world.payable(300_000), method: 'boleto', target: world.boleto(300_000) }] });
    expect(small.detail.batch).toMatchObject({ requiredApprovals: 1, number: 2 });
    await world.service.submit(world.context('montador'), small.detail.batch.id);
    expect((await world.service.approve(world.context('aprovador1'), small.detail.batch.id, { itemsHash: small.detail.batch.itemsHash })).batch.status).toBe('aprovado');
  });

  it('alçada da empresa vale (3 aprovações acima de R$ 10.000,00) e faixa inválida é recusada', async () => {
    const world = await batchWorld();
    await world.service.putPolicies(world.context('dono'), [
      { minCents: 0, maxCents: 1_000_000, requiredApprovals: 1 }, { minCents: 1_000_001, maxCents: null, requiredApprovals: 3 }]);
    expect(await codeOf(world.service.putPolicies(world.context('dono'), [{ minCents: 0, maxCents: 100, requiredApprovals: 1 }]))).toBe('APPROVAL_POLICY_INVALID');
    expect((await world.service.getPolicies(world.context('dono'))).policies.map((policy) => policy.requiredApprovals)).toEqual([1, 3]);
    const created = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-alcada-03',
      items: [{ installmentId: await world.payable(1_200_000), method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    expect(created.detail.batch.requiredApprovals).toBe(3);
    expect((await batchWorld().then((other) => other.service.getPolicies(other.context('dono'))))).toMatchObject({ isDefault: true });
  });

  it('quem criou não aprova (403); a mesma pessoa não aprova duas vezes (409)', async () => {
    const world = await batchWorld();
    const created = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-pessoas-01',
      items: [{ installmentId: await world.payable(800_000), method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    await world.service.submit(world.context('montador'), created.detail.batch.id);
    const own = world.service.approve(world.context('montador'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash });
    await expect(own).rejects.toMatchObject({ code: 'PAYMENT_APPROVER_IS_CREATOR', statusCode: 403 });
    await world.service.approve(world.context('aprovador1'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash });
    await expect(world.service.approve(world.context('aprovador1'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash }))
      .rejects.toMatchObject({ code: 'PAYMENT_APPROVAL_DUPLICATE', statusCode: 409 });
    expect((await world.service.get(world.context('aprovador1'), created.detail.batch.id)).batch.status).toBe('aguardando_aprovacao');
  });

  it('trocar um item depois de 1 aprovação apaga a aprovação; quem trocou também não aprova; hash antigo → 409', async () => {
    const world = await batchWorld();
    const first = await world.payable(300_000);
    const second = await world.payable(500_000);
    const created = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-troca-01',
      items: [{ installmentId: first, method: 'boleto', target: world.boleto(300_000) }, { installmentId: second, method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    const id = created.detail.batch.id;
    const oldHash = created.detail.batch.itemsHash;
    await world.service.submit(world.context('montador'), id);
    expect((await world.service.approve(world.context('aprovador1'), id, { itemsHash: oldHash })).approvalsCount).toBe(1);

    const edited = await world.service.editItems(world.context('aprovador2'), id, {
      items: [{ installmentId: first, method: 'boleto', target: world.boleto(300_000) }, { installmentId: second, method: 'pix_chave', target: 'outra-chave@exemplo.test' }] });
    expect(edited.batch).toMatchObject({ status: 'aguardando_aprovacao', revision: 2, itemsUpdatedBy: 'aprovador2' });
    expect(edited.batch.itemsHash).not.toBe(oldHash);
    expect(edited.approvalsCount).toBe(0);
    expect(edited.approvals).toHaveLength(0);
    expect(edited.previousApprovals.map((row) => row.approverId)).toEqual(['aprovador1']);
    expect(edited.items.filter((item) => item.active).map((item) => item.line)).toEqual([3, 4]);

    await expect(world.service.approve(world.context('aprovador1'), id, { itemsHash: oldHash })).rejects.toMatchObject({ code: 'PAYMENT_APPROVAL_STALE', statusCode: 409 });
    await expect(world.service.approve(world.context('aprovador2'), id, { itemsHash: edited.batch.itemsHash })).rejects.toMatchObject({ code: 'PAYMENT_APPROVER_IS_CREATOR' });
    await world.service.approve(world.context('aprovador1'), id, { itemsHash: edited.batch.itemsHash });
    const done = await world.service.approve(world.context('aprovador3'), id, { itemsHash: edited.batch.itemsHash });
    expect(done.batch.status).toBe('aprovado');

    // Mesmo aprovado, mudar a data volta o lote para aprovação.
    const moved = await world.service.editItems(world.context('montador'), id, { items: edited.items.filter((item) => item.active)
      .map((item) => ({ installmentId: item.installmentId, method: item.method, target: item.target })), scheduledFor: '2026-12-11' });
    expect(moved.batch).toMatchObject({ status: 'aguardando_aprovacao', revision: 3, approvedAt: null });
  });

  it('enviar sem as aprovações → 409 PAYMENT_BATCH_NOT_APPROVED e nada sai', async () => {
    const world = await batchWorld();
    const created = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-sem-aprovar',
      items: [{ installmentId: await world.payable(800_000), method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    await expect(world.service.send(world.context('montador'), created.detail.batch.id)).rejects.toMatchObject({ code: 'PAYMENT_BATCH_NOT_APPROVED', statusCode: 409 });
    await world.service.submit(world.context('montador'), created.detail.batch.id);
    await world.service.approve(world.context('aprovador1'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash });
    await expect(world.service.send(world.context('aprovador1'), created.detail.batch.id)).rejects.toMatchObject({ code: 'PAYMENT_BATCH_NOT_APPROVED' });
    expect(world.partner!.calls).toHaveLength(0);
  });

  it('mesma parcela em dois lotes recusada; depois do cancelamento do primeiro, entra no segundo', async () => {
    const world = await batchWorld();
    const installmentId = await world.payable(300_000);
    const item = { installmentId, method: 'pix_chave' as const, target: 'fornecedor@exemplo.test' };
    const first = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-dup-0001', items: [item] });
    await expect(world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-dup-0002', items: [item] }))
      .rejects.toMatchObject({ code: 'PAYMENT_BATCH_INSTALLMENT_IN_OTHER_BATCH', statusCode: 409, details: { installmentIds: [installmentId] } });
    await world.service.cancel(world.context('montador'), first.detail.batch.id, { reason: 'Montado errado' });
    const second = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-dup-0002', items: [item] });
    expect(second.detail.batch.status).toBe('rascunho');
    // Repetir a chave com o mesmo corpo devolve o mesmo lote; com outro corpo → 422.
    expect((await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-dup-0002', items: [item] })))
      .toMatchObject({ replayed: true, detail: { batch: { id: second.detail.batch.id } } });
    expect(await codeOf(world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-11', idempotencyKey: 'lote-dup-0002', items: [item] })))
      .toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('linha digitável com valor diferente do título, linha inválida ou chave Pix inválida → erro por item, nada gravado', async () => {
    const world = await batchWorld();
    const a = await world.payable(300_000);
    const b = await world.payable(500_000);
    const c = await world.payable(70_000);
    const error = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-alvo-0001', items: [
      { installmentId: a, method: 'boleto', target: world.boleto(300_100) },
      { installmentId: b, method: 'pix_chave', target: 'não é chave' },
      { installmentId: c, method: 'boleto', target: '123' },
    ] }).catch((caught: unknown) => caught as { code: string; details: { items: Array<{ line: number; code: string }> } });
    expect(error).toMatchObject({ code: 'PAYMENT_BATCH_ITEMS_INVALID' });
    expect(error.details.items.map((item) => [item.line, item.code])).toEqual([
      [1, 'PAYMENT_TARGET_AMOUNT_MISMATCH'], [2, 'PAYMENT_TARGET_INVALID'], [3, 'PAYMENT_TARGET_INVALID']]);
    expect((await world.service.list(world.context('montador'), { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it('só parcela a pagar em aberto: a receber ou paga → 409; conta fora do escopo do perfil → 422; parcela de centro fora do escopo → 404', async () => {
    const world = await batchWorld();
    const receivable = await world.titles.createDocument(undefined, { actorId: 'dono', access: 'system', via: 'api' }, world.scope, {
      direction: 'receber', description: 'Venda', competenceDate: '2026-12-01', origin: 'manual', ownerId: 'dono',
      allocations: [{ categoryId: defaultCategoryId(world.scope, 'servicos'), costCenterId: world.centerA, amountCents: 10_000 }],
      installments: [{ dueDate: '2026-12-15', amountCents: 10_000 }], idempotencyKey: 'receber-0001' });
    expect(await codeOf(world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-receber-1',
      items: [{ installmentId: receivable.installments[0]!.id, method: 'pix_chave', target: 'fornecedor@exemplo.test' }] }))).toBe('PAYMENT_BATCH_INSTALLMENT_NOT_PAYABLE');
    const paid = await world.payable(20_000);
    await world.titles.settle(undefined, { actorId: 'dono', access: 'system', via: 'api' }, world.scope, { installmentId: paid, paidOn: '2026-12-03',
      bankAccountId: world.account, method: 'pix', source: 'manual', idempotencyKey: 'baixa-paga-0001' });
    expect(await codeOf(world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-pago-0001',
      items: [{ installmentId: paid, method: 'pix_chave', target: 'fornecedor@exemplo.test' }] }))).toBe('PAYMENT_BATCH_INSTALLMENT_NOT_PAYABLE');
    const onlyReserve = scopedAccess({ bankAccountIds: [world.otherAccount], costCenterIds: 'all' });
    expect(await codeOf(world.service.create(world.context('restrito', onlyReserve), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-escopo-1',
      items: [{ installmentId: await world.payable(10_000), method: 'pix_chave', target: 'fornecedor@exemplo.test' }] }))).toBe('PAYMENT_BATCH_ACCOUNT_INVALID');
    const onlyCenterA = scopedAccess({ bankAccountIds: 'all', costCenterIds: [world.centerA] });
    expect(await codeOf(world.service.create(world.context('restrito', onlyCenterA), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-escopo-2',
      items: [{ installmentId: await world.payable(10_000, '2026-12-15', world.centerB), method: 'pix_chave', target: 'fornecedor@exemplo.test' }] }))).toBe('FINANCE_INSTALLMENT_NOT_FOUND');
    // Lote de outra conta não aparece para quem só vê a conta reserva.
    const visible = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-escopo-3',
      items: [{ installmentId: await world.payable(10_000), method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    expect(await codeOf(world.service.get(world.context('restrito', onlyReserve), visible.detail.batch.id))).toBe('PAYMENT_BATCH_NOT_FOUND');
    expect((await world.service.list(world.context('restrito', onlyReserve), { page: 1, pageSize: 50 })).items).toHaveLength(0);
  });
  it('F3-FIX5: lista de lotes com escopo de centro conta e pagina DEPOIS de filtrar (total = só o visível)', async () => {
    const world = await batchWorld();
    const make = async (center: string, key: string) => world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10',
      idempotencyKey: key, items: [{ installmentId: await world.payable(10_000, '2026-12-15', center), method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    const visible = await make(world.centerA, 'lote-centro-a-1');
    await make(world.centerB, 'lote-centro-b-1');
    await make(world.centerB, 'lote-centro-b-2');
    expect((await world.service.list(world.context('montador'), { page: 1, pageSize: 50 })).total).toBe(3);
    const onlyCenterA = scopedAccess({ bankAccountIds: 'all', costCenterIds: [world.centerA] });
    const first = await world.service.list(world.context('restrito', onlyCenterA), { page: 1, pageSize: 1 });
    expect(first).toMatchObject({ total: 1, partial: true });
    expect(first.items.map((batch) => batch.id)).toEqual([visible.detail.batch.id]);
    expect((await world.service.list(world.context('restrito', onlyCenterA), { page: 2, pageSize: 1 })).items).toEqual([]);
  });
});

describe('F3-E8: envio e eventos do parceiro', () => {
  it('envia com paymentId = id do item; enviar duas vezes não paga duas vezes; payment.executed dá baixa uma vez', async () => {
    const world = await batchWorld();
    const { id, detail } = await approvedBatch(world, [300_000, 500_000], { methods: ['boleto', 'pix_chave'] });
    expect(detail.batch.status).toBe('aprovado');
    const sent = await world.service.send(world.context('aprovador1'), id);
    expect(sent.summary).toMatchObject({ sent: 2, scheduled: 2, failed: 0, attention: null });
    expect(sent.detail.batch.status).toBe('enviado');
    expect(world.partner!.calls.map((call) => call.paymentId).sort()).toEqual(sent.detail.items.map((item) => item.id).sort());
    expect(world.partner!.calls.every((call) => call.scheduledFor === '2026-12-10')).toBe(true);
    expect(sent.detail.items.map((item) => item.status)).toEqual(['agendado', 'agendado']);

    const again = await world.service.send(world.context('aprovador1'), id);
    expect(again.summary.sent).toBe(0);
    expect(world.partner!.calls).toHaveLength(2);
    expect(world.partner!.distinctPayments).toBe(2);

    const [boletoItem, pixItem] = sent.detail.items;
    const owner = await world.service.ownerOf('parceiro', boletoItem!.providerPaymentId!);
    expect(owner).toEqual(world.scope);
    expect(await world.service.ownerOf('parceiro_asaas', 'bill:desconhecido')).toBeNull();
    const event = { eventId: 'evt-1', type: 'payment.executed' as const, providerPaymentId: boletoItem!.providerPaymentId!, occurredAt: '2026-12-10 09:30:00' };
    await world.service.apply(undefined, world.scope, event);
    await world.service.apply(undefined, world.scope, { ...event, eventId: 'evt-1-repetido' });
    const settlements = (await world.ledger.findDocument(undefined, world.scope, (await world.ledger.lockInstallments(undefined, world.scope, [boletoItem!.installmentId]))[0]!.documentId))!.settlements;
    expect(settlements).toHaveLength(1);
    expect(settlements[0]).toMatchObject({ source: 'lote', sourceRef: boletoItem!.providerPaymentId, paidOn: '2026-12-10', principalCents: 300_000, method: 'boleto',
      bankAccountId: world.account, totalCents: 300_000 });
    const afterOne = await world.service.get(world.context('aprovador1'), id);
    expect(afterOne.items[0]).toMatchObject({ status: 'pago', settlementId: settlements[0]!.id });
    expect(afterOne.batch.status).toBe('enviado');

    await world.service.apply(undefined, world.scope, { eventId: 'evt-2', type: 'payment.executed', providerPaymentId: pixItem!.providerPaymentId!, occurredAt: '2026-12-10T13:00:00Z' });
    const finished = await world.service.get(world.context('aprovador1'), id);
    expect(finished.batch.status).toBe('concluido');
    expect(world.audits.filter((entry) => entry.action === 'payment.batch.item_paid').map((entry) => entry.actorId)).toEqual(['sistema:lote', 'sistema:lote']);
  });

  it('falha de um item não impede os outros; payment.failed marca falhou; lote termina parcial e a parcela fica livre', async () => {
    const world = await batchWorld();
    const { id, detail } = await approvedBatch(world, [100_000, 200_000, 300_000], { methods: ['pix_chave', 'pix_chave', 'pix_chave'] });
    world.partner!.failFor(detail.items[0]!.id, 'PAYMENT_PROVIDER_REJECTED', 'Chave Pix não encontrada no DICT.');
    const sent = await world.service.send(world.context('aprovador1'), id);
    expect(sent.summary).toMatchObject({ sent: 3, scheduled: 2, failed: 1 });
    expect(sent.detail.items.map((item) => [item.status, item.active])).toEqual([['falhou', false], ['agendado', true], ['agendado', true]]);
    expect(sent.detail.items[0]!.failureReason).toBe('Chave Pix não encontrada no DICT.');

    await world.service.apply(undefined, world.scope, { eventId: 'evt-f', type: 'payment.failed', providerPaymentId: sent.detail.items[1]!.providerPaymentId!,
      occurredAt: '2026-12-10 09:00:00', failureReason: 'Saldo insuficiente' });
    await world.service.apply(undefined, world.scope, { eventId: 'evt-p', type: 'payment.executed', providerPaymentId: sent.detail.items[2]!.providerPaymentId!, occurredAt: '2026-12-10 09:00:00' });
    const after = await world.service.get(world.context('aprovador1'), id);
    expect(after.items.map((item) => item.status)).toEqual(['falhou', 'falhou', 'pago']);
    expect(after.batch.status).toBe('parcial');
    // A parcela que falhou pode entrar em outro lote.
    const reuse = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-de-novo-1',
      items: [{ installmentId: after.items[0]!.installmentId, method: 'pix_chave', target: 'chave-certa@exemplo.test' }] });
    expect(reuse.detail.batch.status).toBe('rascunho');
  });

  it('o motivo do aviso do parceiro entra no item e na trilha sem endereço, marcação nem dado pessoal', async () => {
    const world = await batchWorld();
    const { id } = await approvedBatch(world, [100_000, 200_000], { methods: ['pix_chave', 'pix_chave'] });
    const sent = await world.service.send(world.context('aprovador1'), id);
    const fail = (index: number, eventId: string, failureReason: string) => world.service.apply(undefined, world.scope, {
      eventId, type: 'payment.failed', providerPaymentId: sent.detail.items[index]!.providerPaymentId!, occurredAt: '2026-12-10 09:00:00', failureReason,
    });
    await fail(0, 'evt-1', 'Conta encerrada de <b>ana@banco.com.br</b>, CPF 529.982.247-25. Veja https://parceiro.example/x');
    await fail(1, 'evt-2', '<img src=x>');
    // Falha avisada depois da baixa: o motivo vai só para a trilha.
    const paid = await approvedBatch(world, [300_000], { methods: ['pix_chave'] });
    const paidItem = (await world.service.send(world.context('aprovador1'), paid.id)).detail.items[0]!;
    const late = { providerPaymentId: paidItem.providerPaymentId!, occurredAt: '2026-12-10 09:00:00' };
    await world.service.apply(undefined, world.scope, { eventId: 'evt-3', type: 'payment.executed', ...late });
    await world.service.apply(undefined, world.scope, { eventId: 'evt-4', type: 'payment.failed', ...late, failureReason: 'Estorno pedido por ana@banco.com.br' });
    expect(world.audits.find((entry) => entry.action === 'payment.batch.item_reverted')).toMatchObject({ after: { reason: expect.stringContaining('Estorno pedido por') } });
    const after = await world.service.get(world.context('aprovador1'), id);
    expect(after.items[0]!.failureReason).toContain('Conta encerrada de');
    expect(after.items[1]!.failureReason).toBe('O parceiro informou que o pagamento falhou.');
    expect(JSON.stringify([after.items, world.audits])).not.toMatch(/ana@|529\.982|parceiro\.example|<b>|<img/u);
  });

  it('PAYMENT_CANCEL_UNCONFIRMED = precisa de humano: item a conferir, lote para e avisa; nada mais sai até resolver', async () => {
    const world = await batchWorld();
    const { id, detail } = await approvedBatch(world, [100_000, 200_000, 300_000], { methods: ['pix_chave', 'pix_chave', 'pix_chave'] });
    world.partner!.failFor(detail.items[1]!.id, 'PAYMENT_CANCEL_UNCONFIRMED', 'O DZ23 pediu o cancelamento, mas o parceiro não confirmou.');
    const sent = await world.service.send(world.context('aprovador1'), id);
    expect(sent.summary.attention).toContain('não confirmou');
    expect(sent.detail.batch).toMatchObject({ status: 'interrompido', attentionReason: expect.stringContaining('Linha 2') });
    expect(sent.detail.items.map((item) => item.status)).toEqual(['agendado', 'verificar', 'pendente']);
    expect(world.partner!.calls).toHaveLength(2);
    await expect(world.service.send(world.context('aprovador1'), id)).rejects.toMatchObject({ code: 'PAYMENT_BATCH_NEEDS_REVIEW', statusCode: 409 });
    expect(world.partner!.calls).toHaveLength(2);
    expect(world.audits.map((entry) => entry.action)).toContain('payment.batch.attention');

    const resolved = await world.service.resolveItem(world.context('aprovador2'), id, 2, { outcome: 'nao_pago', reason: 'Conferido no painel do parceiro: cancelado.' });
    expect(resolved.batch.status).toBe('enviado');
    expect(resolved.items[1]).toMatchObject({ status: 'falhou', active: false });
    const resumed = await world.service.send(world.context('aprovador1'), id);
    expect(resumed.summary.sent).toBe(1);
    expect(resumed.detail.items.map((item) => item.status)).toEqual(['agendado', 'falhou', 'agendado']);
  });

  it('item a conferir resolvido como pago dá baixa com o id informado', async () => {
    const world = await batchWorld();
    const { id, detail } = await approvedBatch(world, [100_000], { methods: ['pix_chave'] });
    world.partner!.failFor(detail.items[0]!.id, 'PAYMENT_CANCEL_UNCONFIRMED', 'Já executado no parceiro.');
    await world.service.send(world.context('aprovador1'), id);
    await expect(world.service.resolveItem(world.context('aprovador1'), id, 1, { outcome: 'pago', reason: 'conferi' })).rejects.toMatchObject({ code: 'PAYMENT_BATCH_INPUT_INVALID' });
    const resolved = await world.service.resolveItem(world.context('aprovador1'), id, 1, { outcome: 'pago', providerPaymentId: 'transfer:abc123', reason: 'Pago no parceiro.' });
    expect(resolved.items[0]).toMatchObject({ status: 'pago', providerPaymentId: 'transfer:abc123', settlementId: expect.any(String) });
    expect(resolved.batch.status).toBe('concluido');
  });

  it('boleto vencido no envio exige nova aprovação: 409 e nada sai; trocar o boleto volta o lote para aprovação', async () => {
    let now = BATCH_NOW;
    const world = await batchWorld({ now: () => now });
    const installmentId = await world.payable(300_000, '2026-12-08');
    const created = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-04', idempotencyKey: 'lote-vencido-1',
      items: [{ installmentId, method: 'boleto', target: world.boleto(300_000, '2026-12-08') }] });
    await world.service.submit(world.context('montador'), created.detail.batch.id);
    await world.service.approve(world.context('aprovador1'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash });
    now = new Date('2026-12-09T15:00:00.000Z');
    await expect(world.service.send(world.context('aprovador1'), created.detail.batch.id))
      .rejects.toMatchObject({ code: 'PAYMENT_BATCH_BOLETO_OVERDUE', details: { lines: [1] } });
    expect(world.partner!.calls).toHaveLength(0);
    const fixed = await world.service.editItems(world.context('montador'), created.detail.batch.id, {
      items: [{ installmentId, method: 'boleto', target: world.boleto(300_000, '2026-12-11') }], scheduledFor: '2026-12-10' });
    expect(fixed.batch).toMatchObject({ status: 'aguardando_aprovacao', revision: 2 });
    await world.service.approve(world.context('aprovador1'), created.detail.batch.id, { itemsHash: fixed.batch.itemsHash });
    expect((await world.service.send(world.context('aprovador1'), created.detail.batch.id)).summary.sent).toBe(1);
  });

  it('resultado incerto: o item fica enviando; reenvio antes de 2 min não chama; depois reconsulta com o MESMO paymentId', async () => {
    let now = BATCH_NOW;
    const world = await batchWorld({ now: () => now });
    const { id, detail } = await approvedBatch(world, [100_000, 200_000], { methods: ['pix_chave', 'pix_chave'] });
    world.partner!.failNext('PAYMENT_PROVIDER_TIMEOUT', 'O parceiro não respondeu em 10 segundos.');
    const first = await world.service.send(world.context('aprovador1'), id);
    expect(first.summary).toMatchObject({ sent: 1, uncertain: 1 });
    expect(first.detail.items.map((item) => item.status)).toEqual(['enviando', 'pendente']);
    expect(first.detail.items[0]!.failureReason).toContain('Sem confirmação do parceiro');

    now = new Date(BATCH_NOW.getTime() + 60_000);
    const early = await world.service.send(world.context('aprovador1'), id);
    expect(early.summary.sent).toBe(1);
    expect(world.partner!.calls.map((call) => call.paymentId)).toEqual([detail.items[0]!.id, detail.items[1]!.id]);

    now = new Date(BATCH_NOW.getTime() + 3 * 60_000);
    const later = await world.service.send(world.context('aprovador1'), id);
    expect(later.summary.sent).toBe(1);
    expect(world.partner!.calls.map((call) => call.paymentId)).toEqual([detail.items[0]!.id, detail.items[1]!.id, detail.items[0]!.id]);
    expect(later.detail.items.map((item) => item.status)).toEqual(['agendado', 'agendado']);
  });

  it('dois envios ao mesmo tempo: a trava por item deixa só um chamar o parceiro', async () => {
    const world = await batchWorld();
    const { id } = await approvedBatch(world, [100_000, 200_000, 300_000], { methods: ['pix_chave', 'pix_chave', 'pix_chave'] });
    world.partner!.delayMs = 20;
    const [a, b] = await Promise.all([world.service.send(world.context('aprovador1'), id), world.service.send(world.context('aprovador2'), id)]);
    expect(a.summary.sent + b.summary.sent).toBe(3);
    expect(world.partner!.calls).toHaveLength(3);
    expect(new Set(world.partner!.calls.map((call) => call.paymentId)).size).toBe(3);
  });

  it('pago na hora pelo parceiro: baixa no envio; título mudou depois da aprovação: item falha sem sair dinheiro', async () => {
    const world = await batchWorld();
    const { id, detail } = await approvedBatch(world, [100_000, 200_000], { methods: ['pix_chave', 'pix_chave'] });
    // Alguém baixou a parcela 2 à mão depois da aprovação.
    await world.titles.settle(undefined, { actorId: 'dono', access: 'system', via: 'api' }, world.scope, { installmentId: detail.items[1]!.installmentId, paidOn: '2026-12-03',
      bankAccountId: world.account, method: 'pix', source: 'manual', idempotencyKey: 'baixa-manual-1' });
    world.partner!.nextStatus = 'pago';
    const sent = await world.service.send(world.context('aprovador1'), id);
    expect(sent.detail.items.map((item) => item.status)).toEqual(['pago', 'falhou']);
    expect(sent.detail.items[1]!.failureReason).toContain('O título mudou depois da aprovação');
    expect(world.partner!.calls).toHaveLength(1);
    expect(sent.detail.batch.status).toBe('parcial');
  });

  it('recusar: lote recusado, parcelas livres; cancelar depois do envio → 409; sem parceiro → 503 e nada muda', async () => {
    const world = await batchWorld({ partner: null });
    const installmentId = await world.payable(100_000);
    const created = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-recusa-01',
      items: [{ installmentId, method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    await world.service.submit(world.context('montador'), created.detail.batch.id);
    await expect(world.service.reject(world.context('aprovador1'), created.detail.batch.id, { reason: '' })).rejects.toMatchObject({ code: 'PAYMENT_BATCH_INPUT_INVALID' });
    const rejected = await world.service.reject(world.context('aprovador1'), created.detail.batch.id, { reason: 'Fornecedor errado' });
    expect(rejected.batch.status).toBe('recusado');
    expect(rejected.items[0]).toMatchObject({ status: 'cancelado', active: false });

    const next = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: 'lote-recusa-02',
      items: [{ installmentId, method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    await world.service.submit(world.context('montador'), next.detail.batch.id);
    await world.service.approve(world.context('aprovador1'), next.detail.batch.id, { itemsHash: next.detail.batch.itemsHash });
    await expect(world.service.send(world.context('aprovador1'), next.detail.batch.id)).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_NOT_CONFIGURED', statusCode: 503 });
    expect((await world.service.get(world.context('aprovador1'), next.detail.batch.id)).batch.status).toBe('aprovado');
  });

  it('dia do pagamento em Brasília a partir do evento', () => {
    expect(paidOnOf('2026-12-10 23:30:00', BATCH_NOW)).toBe('2026-12-10');
    expect(paidOnOf('2026-12-11T01:30:00Z', BATCH_NOW)).toBe('2026-12-10');
    expect(paidOnOf('lixo', BATCH_NOW)).toBe('2026-12-03');
  });
});

describe('F3-FIX4 (7.2): lote concluído não esconde item pago sem baixa', () => {
  it('item pago no parceiro cuja baixa não entrou → lote "concluido" COM o alerta no lote (attentionReason), visível no detalhe', async () => {
    const world = await batchWorld();
    const { id } = await approvedBatch(world, [100_000], { methods: ['pix_chave'] });
    const sent = await world.service.send(world.context('aprovador1'), id);
    const item = sent.detail.items[0]!;
    // Alguém baixou a parcela por outro caminho (conciliação) antes do aviso do parceiro chegar.
    await world.titles.settle(undefined, { actorId: 'dono', access: 'system', via: 'conciliacao' }, world.scope, { installmentId: item.installmentId, paidOn: '2026-12-10',
      bankAccountId: world.account, method: 'pix', source: 'conciliacao', idempotencyKey: 'conc-fix4-0001' });
    await world.service.apply(undefined, world.scope, { eventId: 'evt-fix4', type: 'payment.executed', providerPaymentId: item.providerPaymentId!, occurredAt: '2026-12-10 09:00:00' });
    const after = await world.service.get(world.context('aprovador1'), id);
    expect(after.items[0]).toMatchObject({ status: 'pago', settlementId: null, failureReason: expect.stringContaining('baixa não entrou') });
    expect(after.batch.status).toBe('concluido');
    expect(after.batch.attentionReason).toEqual(expect.stringContaining('sem baixa'));
    expect(after.batch.attentionReason).toEqual(expect.stringContaining('linha 1'));
    expect(world.audits.map((entry) => entry.action)).toContain('payment.batch.finish');
  });

  it('todos pagos e baixados → "concluido" sem alerta', async () => {
    const world = await batchWorld();
    const { id } = await approvedBatch(world, [100_000], { methods: ['pix_chave'] });
    const sent = await world.service.send(world.context('aprovador1'), id);
    await world.service.apply(undefined, world.scope, { eventId: 'evt-fix4-ok', type: 'payment.executed', providerPaymentId: sent.detail.items[0]!.providerPaymentId!, occurredAt: '2026-12-10 09:00:00' });
    const after = await world.service.get(world.context('aprovador1'), id);
    expect(after.batch).toMatchObject({ status: 'concluido', attentionReason: null });
  });
});
