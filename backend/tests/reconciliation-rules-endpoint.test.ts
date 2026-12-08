import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import { actorId, buildReconciliationFixture } from './helpers/reconciliation-api-fixture.js';

/*
 * F3-D5: regras de conciliação pela API (sem banco).
 *   GET   /api/finance/reconciliation-rules?active&direction     reconciliation.view
 *   POST  /api/finance/reconciliation-rules                      reconciliation.edit (idempotente pela chave)
 *   PATCH /api/finance/reconciliation-rules/:id                  reconciliation.edit
 *   POST  /api/finance/reconciliation-rules/:id/deactivate       reconciliation.edit
 * Texto normalizado (sem acento, minúsculo, sem pontuação); categoria do tipo da direção; conta da regra no
 * escopo do perfil (fora → 404, e a regra some da lista de quem não vê a conta).
 */
type Fixture = Awaited<ReturnType<typeof buildReconciliationFixture>>;
const fixtures: Fixture[] = [];
afterEach(async () => {
  while (fixtures.length) await fixtures.pop()!.app.close();
});
async function fixture(): Promise<Fixture> {
  const built = await buildReconciliationFixture();
  fixtures.push(built);
  return built;
}
const key = () => `k-${randomUUID()}`;
const RULES = '/api/finance/reconciliation-rules';

describe('F3-D5: regras de conciliação — permissão', () => {
  it('vendedor → 403; contador lê (200) mas não cria, não edita nem desativa (403)', async () => {
    const { request, tarifas } = await fixture();
    expect((await request('vendedor', 'GET', RULES)).status).toBe(403);
    expect((await request('contador', 'GET', RULES)).status).toBe(200);
    const body = { idempotencyKey: key(), matchText: 'tarifa pacote', direction: 'pagar', categoryId: tarifas.id };
    expect((await request('contador', 'POST', RULES, body)).status).toBe(403);
    expect((await request('contador', 'PATCH', `${RULES}/${randomUUID()}`, { action: 'conciliar_automatico' })).status).toBe(403);
    expect((await request('contador', 'POST', `${RULES}/${randomUUID()}/deactivate`, {})).status).toBe(403);
  });
});

describe('F3-D5: regras de conciliação — criar, editar e desativar', () => {
  it('cria com o texto normalizado (201); a mesma chave devolve a mesma regra (200); mesmo texto ativo com outra chave → 409', async () => {
    const { request, tarifas, auditStore } = await fixture();
    const body = { idempotencyKey: key(), matchText: '  Tarifa   PACOTE! Serviços ', direction: 'pagar', categoryId: tarifas.id };
    const created = await request('financeiro', 'POST', RULES, body);
    expect(created.status).toBe(201);
    expect(created.body.data.rule).toMatchObject({ matchText: 'tarifa pacote servicos', direction: 'pagar', categoryId: tarifas.id, action: 'sugerir', active: true,
      hits: 0, bankAccountId: null, createdBy: actorId('financeiro') });
    const replay = await request('financeiro', 'POST', RULES, body);
    expect(replay.status).toBe(200);
    expect(replay.body.data.rule.id).toBe(created.body.data.rule.id);
    const duplicate = await request('financeiro', 'POST', RULES, { ...body, idempotencyKey: key() });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error?.code).toBe('RECONCILIATION_RULE_DUPLICATE');
    expect(auditStore.rows.filter((row) => row.action === 'reconciliation.rule_created')).toHaveLength(1);

    const list = await request('contador', 'GET', RULES);
    expect(list.body.data.items.map((rule: { id: string }) => rule.id)).toEqual([created.body.data.rule.id]);
  });

  it('recusa: texto com menos de 3 letras (422), categoria de receita numa regra de saída (422), faixa invertida (422), campo desconhecido (400)', async () => {
    const { request, tarifas, receita } = await fixture();
    const base = { matchText: 'tarifa pacote', direction: 'pagar', categoryId: tarifas.id };
    const text = await request('financeiro', 'POST', RULES, { ...base, idempotencyKey: key(), matchText: ' a.b! ' });
    expect(text.status).toBe(422);
    expect(text.body.error?.code).toBe('RECONCILIATION_RULE_TEXT_INVALID');
    const kind = await request('financeiro', 'POST', RULES, { ...base, idempotencyKey: key(), categoryId: receita.id });
    expect(kind.status).toBe(422);
    expect(kind.body.error?.code).toBe('RECONCILIATION_INPUT_INVALID');
    const unknownCategory = await request('financeiro', 'POST', RULES, { ...base, idempotencyKey: key(), categoryId: randomUUID() });
    expect(unknownCategory.status).toBe(422);
    const range = await request('financeiro', 'POST', RULES, { ...base, idempotencyKey: key(), amountMinCents: 2000, amountMaxCents: 1000 });
    expect(range.status).toBe(422);
    expect(range.body.error?.code).toBe('RECONCILIATION_INPUT_INVALID');
    expect((await request('financeiro', 'POST', RULES, { ...base, idempotencyKey: key(), extra: true })).status).toBe(400);
    expect((await request('financeiro', 'POST', RULES, { ...base })).status).toBe(400);
  });

  it('edita a ação para conciliar_automatico e a faixa; a sugestão da linha passa a vir da regra', async () => {
    const { request, tarifas, accountA, addLine, auditStore } = await fixture();
    const created = await request('financeiro', 'POST', RULES, { idempotencyKey: key(), matchText: 'tarifa pacote', direction: 'pagar', categoryId: tarifas.id });
    const id = created.body.data.rule.id as string;
    const patched = await request('financeiro', 'PATCH', `${RULES}/${id}`, { action: 'conciliar_automatico', amountMaxCents: 5_000, bankAccountId: accountA.id });
    expect(patched.status).toBe(200);
    expect(patched.body.data.rule).toMatchObject({ id, action: 'conciliar_automatico', amountMaxCents: 5_000, amountMinCents: null, bankAccountId: accountA.id });
    const event = auditStore.rows.find((row) => row.action === 'reconciliation.rule_updated');
    expect(event).toMatchObject({ actorId: actorId('financeiro'), resource: 'fin_reconciliation_rules', recordId: id });
    expect(JSON.stringify(event!.changes)).toContain('conciliar_automatico');

    const line = addLine({ bankAccountId: accountA.id, postedOn: '2027-04-10', amountCents: -1_590, description: 'TARIFA PACOTE 04/2027' });
    const list = await request('financeiro', 'GET', `/api/finance/reconciliation?bankAccountId=${accountA.id}`);
    expect(list.body.data.items.find((item: { id: string }) => item.id === line).suggestions[0]).toMatchObject({ kind: 'titulo_novo_por_regra', ruleId: id });

    const cleared = await request('financeiro', 'PATCH', `${RULES}/${id}`, { amountMaxCents: null, bankAccountId: null });
    expect(cleared.body.data.rule).toMatchObject({ amountMaxCents: null, bankAccountId: null });
    expect((await request('financeiro', 'PATCH', `${RULES}/${id}`, {})).status).toBe(400);
    expect((await request('financeiro', 'PATCH', `${RULES}/${id}`, { direction: 'receber' })).status).toBe(400);
    expect((await request('financeiro', 'PATCH', `${RULES}/${id}`, { amountMinCents: 9_000, amountMaxCents: 100 })).status).toBe(422);
    const missing = await request('financeiro', 'PATCH', `${RULES}/${randomUUID()}`, { action: 'sugerir' });
    expect(missing.status).toBe(404);
    expect(missing.body.error?.code).toBe('RECONCILIATION_RULE_NOT_FOUND');
  });

  it('desativa (200; repetir não muda nada); ?active=true não traz a desativada', async () => {
    const { request, tarifas, auditStore } = await fixture();
    const created = await request('financeiro', 'POST', RULES, { idempotencyKey: key(), matchText: 'tarifa doc', direction: 'pagar', categoryId: tarifas.id });
    const id = created.body.data.rule.id as string;
    const off = await request('financeiro', 'POST', `${RULES}/${id}/deactivate`, {});
    expect(off.status).toBe(200);
    expect(off.body.data.rule).toMatchObject({ id, active: false });
    expect((await request('financeiro', 'POST', `${RULES}/${id}/deactivate`, {})).status).toBe(200);
    expect(auditStore.rows.filter((row) => row.action === 'reconciliation.rule_deactivated')).toHaveLength(1);
    expect((await request('financeiro', 'GET', `${RULES}?active=true`)).body.data.items).toEqual([]);
    expect((await request('financeiro', 'GET', `${RULES}?active=false`)).body.data.items).toHaveLength(1);
    // Desativada, o mesmo texto pode ser criado de novo.
    expect((await request('financeiro', 'POST', RULES, { idempotencyKey: key(), matchText: 'tarifa doc', direction: 'pagar', categoryId: tarifas.id })).status).toBe(201);
  });
});

describe('F3-D5: regras de conciliação — escopo de conta', () => {
  it('quem só vê a conta B não cria regra na conta A (404), não vê nem edita a regra da A (404), mas vê a regra sem conta', async () => {
    const { request, tarifas, accountA, accountB } = await fixture();
    const base = { matchText: 'tarifa pacote', direction: 'pagar', categoryId: tarifas.id };
    const denied = await request('contaB', 'POST', RULES, { ...base, idempotencyKey: key(), bankAccountId: accountA.id });
    expect(denied.status).toBe(404);
    expect(denied.body.error?.code).toBe('FINANCE_BANK_ACCOUNT_NOT_FOUND');
    const ofA = await request('financeiro', 'POST', RULES, { ...base, idempotencyKey: key(), bankAccountId: accountA.id });
    const general = await request('financeiro', 'POST', RULES, { ...base, idempotencyKey: key(), matchText: 'tarifa doc' });
    const ofB = await request('contaB', 'POST', RULES, { ...base, idempotencyKey: key(), bankAccountId: accountB.id });
    expect(ofB.status).toBe(201);

    const list = await request('contaB', 'GET', RULES);
    expect(list.body.data.items.map((rule: { id: string }) => rule.id).sort()).toEqual([general.body.data.rule.id, ofB.body.data.rule.id].sort());
    expect((await request('contaB', 'PATCH', `${RULES}/${ofA.body.data.rule.id}`, { action: 'sugerir' })).status).toBe(404);
    expect((await request('contaB', 'POST', `${RULES}/${ofA.body.data.rule.id}/deactivate`, {})).status).toBe(404);
    // Mudar a regra geral para a conta A também é recusado (a conta não existe para ele).
    expect((await request('contaB', 'PATCH', `${RULES}/${general.body.data.rule.id}`, { bankAccountId: accountA.id })).status).toBe(404);
  });
});

describe('F3-FIX5: regra GLOBAL (sem conta) só com escopo de todas as contas', () => {
  it('perfil restrito a contas não cria regra global (403), não a edita nem desativa (403) e não torna regra da sua conta global (403); ainda a vê na lista', async () => {
    const { request, tarifas, accountB } = await fixture();
    const base = { matchText: 'tarifa pacote', direction: 'pagar', categoryId: tarifas.id };
    const denied = await request('contaB', 'POST', RULES, { ...base, idempotencyKey: key() });
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code).toBe('RECONCILIATION_GLOBAL_RULE_DENIED');
    expect(denied.body.error?.message).toContain('todas as contas');

    const general = await request('financeiro', 'POST', RULES, { ...base, idempotencyKey: key(), matchText: 'tarifa doc', action: 'sugerir' });
    expect(general.status).toBe(201);
    const generalId = general.body.data.rule.id as string;
    const patchGeneral = await request('contaB', 'PATCH', `${RULES}/${generalId}`, { action: 'conciliar_automatico' });
    expect(patchGeneral.status).toBe(403);
    expect(patchGeneral.body.error?.code).toBe('RECONCILIATION_GLOBAL_RULE_DENIED');
    // Prender a regra global na própria conta também é mexer nela.
    expect((await request('contaB', 'PATCH', `${RULES}/${generalId}`, { bankAccountId: accountB.id })).status).toBe(403);
    expect((await request('contaB', 'POST', `${RULES}/${generalId}/deactivate`, {})).status).toBe(403);
    const after = await request('financeiro', 'GET', RULES);
    expect(after.body.data.items.find((rule: { id: string }) => rule.id === generalId)).toMatchObject({ action: 'sugerir', active: true, bankAccountId: null });

    const ofB = await request('contaB', 'POST', RULES, { ...base, idempotencyKey: key(), bankAccountId: accountB.id });
    expect(ofB.status).toBe(201);
    const toGlobal = await request('contaB', 'PATCH', `${RULES}/${ofB.body.data.rule.id}`, { bankAccountId: null });
    expect(toGlobal.status).toBe(403);
    expect(toGlobal.body.error?.code).toBe('RECONCILIATION_GLOBAL_RULE_DENIED');
    // A regra da conta dele continua editável.
    expect((await request('contaB', 'PATCH', `${RULES}/${ofB.body.data.rule.id}`, { action: 'conciliar_automatico' })).status).toBe(200);
    // Ler continua: a regra global vale também para a conta dele.
    const list = await request('contaB', 'GET', RULES);
    expect(list.body.data.items.map((rule: { id: string }) => rule.id)).toContain(generalId);
  });

  it('o dono e quem vê todas as contas continuam criando e editando regra global', async () => {
    const { request, tarifas } = await fixture();
    const created = await request('dono', 'POST', RULES, { idempotencyKey: key(), matchText: 'tarifa pix', direction: 'pagar', categoryId: tarifas.id });
    expect(created.status).toBe(201);
    expect((await request('financeiro', 'PATCH', `${RULES}/${created.body.data.rule.id}`, { action: 'conciliar_automatico' })).status).toBe(200);
  });
});

describe('F3-FIX5: chave de idempotência da regra com outro corpo', () => {
  it('mesma chave e mesmo corpo (texto normalizado igual) → 200 a mesma regra; mesma chave com outro corpo → 422 IDEMPOTENCY_KEY_REUSED e nada muda', async () => {
    const { request, tarifas, accountA, auditStore } = await fixture();
    const body = { idempotencyKey: key(), matchText: 'Tarifa Pacote', direction: 'pagar', categoryId: tarifas.id, amountMaxCents: 5_000 };
    const created = await request('financeiro', 'POST', RULES, body);
    expect(created.status).toBe(201);
    const same = await request('financeiro', 'POST', RULES, { ...body, matchText: '  tarifa   PACOTE ' });
    expect(same.status).toBe(200);
    expect(same.body.data).toMatchObject({ replayed: true, rule: { id: created.body.data.rule.id } });
    for (const changed of [{ matchText: 'tarifa doc' }, { amountMaxCents: 6_000 }, { bankAccountId: accountA.id }, { action: 'conciliar_automatico' }, { direction: 'receber' }]) {
      const reused = await request('financeiro', 'POST', RULES, { ...body, ...changed });
      expect(reused.status, JSON.stringify(changed)).toBe(422);
      expect(reused.body.error?.code).toBe('IDEMPOTENCY_KEY_REUSED');
    }
    expect(auditStore.rows.filter((row) => row.action === 'reconciliation.rule_created')).toHaveLength(1);
    const rules = await request('financeiro', 'GET', RULES);
    expect(rules.body.data.items).toEqual([expect.objectContaining({ id: created.body.data.rule.id, matchText: 'tarifa pacote', amountMaxCents: 5_000, bankAccountId: null })]);
  });
});
