import { describe, expect, it } from 'vitest';

import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { InMemoryFinancePartyReader } from '../api/src/finance/ledger/ledger.service.js';
import { createRecurrencesJob } from '../api/src/finance/recurrences/recurrences.job.js';
import {
  RecurrencesService,
  inMemoryRecurrencesBackend,
  recurrenceDocumentId,
  recurrenceOccurrenceDate,
} from '../api/src/finance/recurrences/recurrences.service.js';
import { InMemoryFinanceSetupRepository, defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/index.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { RecurrenceContext, RecurrenceCreateInput } from '../api/src/finance/recurrences/recurrences.service.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';

/*
 * F3-B8: lançamentos recorrentes em memória (o Postgres real está em finance-recurrences.integration.test.ts).
 *   - calendário: mensal no dia 31 cai no último dia do mês curto (28/02) e volta ao 31 (31/03); semanal,
 *     quinzenal e anual; fim até data (inclusive) e N vezes;
 *   - geração: cada ocorrência vira UM título (origem 'recorrencia', vencimento e competência da ocorrência,
 *     id pela chave HKDF da ocorrência); N vezes encerra depois da última; rodar de novo não duplica; duas
 *     rodadas ao mesmo tempo geram um título por ocorrência; falha ao criar o título desfaz a ocorrência;
 *   - API do serviço: validação, escopo do perfil, idempotência, pausar/retomar (pula o que venceu parado),
 *     encerrar (final) e visibilidade ("só os seus" → 404 para o título de outro).
 */
const SCOPE = { tenantId: 'tenant-b8', companyId: 'company-b8' };
const OTHER = { tenantId: 'tenant-b8', companyId: 'company-b8-outra' };
const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const SELLER: EffectiveAccess = {
  profileId: 'vendedor', profileName: 'Vendedor', isOwner: false,
  grants: [{ resource: 'finance_receivables', actions: ['view', 'create', 'edit'], ownOnly: true }],
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};

/** Meio-dia em Brasília do dia pedido. */
const at = (date: string) => new Date(`${date}T15:00:00Z`);

async function fixture(start = '2027-01-01') {
  let clock = at(start);
  const now = () => clock;
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  for (const scope of [SCOPE, OTHER]) await setup.provisionDefaults(scope);
  const backend = inMemoryRecurrencesBackend({ setup, ledger, parties, now });
  const service = new RecurrencesService({ backend, now });
  const events: AuditEvent[] = [];
  const systemEvents: AuditEvent[] = [];
  const context = (actorId = 'dona', access: EffectiveAccess = OWNER, scope = SCOPE): RecurrenceContext => ({
    scope, actorId, access, audit: async (event) => { events.push(event as AuditEvent); },
  });
  const generate = (scope = SCOPE, audit = async (event: AuditEvent) => { systemEvents.push(event); }) =>
    service.generateDue(scope, { now: clock, audit: (event) => audit(event) });
  const documents = async (scope = SCOPE) => (await ledger.listTitles(undefined, scope, { page: 1, pageSize: 200 },
    { costCenterIds: 'all', bankAccountIds: 'all' })).items;
  return { setup, ledger, parties, backend, service, events, systemEvents, context, generate, documents, setNow: (date: string) => { clock = at(date); } };
}

const rent = (over: Partial<RecurrenceCreateInput> = {}): RecurrenceCreateInput => ({
  idempotencyKey: 'aluguel-chave-0001',
  direction: 'pagar',
  description: 'Aluguel da loja',
  frequency: 'mensal',
  dayOfMonth: 31,
  startDate: '2027-02-01',
  end: { mode: 'sem_fim' },
  template: { allocations: [{ categoryId: defaultCategoryId(SCOPE, 'aluguel'), amountCents: 250_000 }] },
  ...over,
});

describe('F3-B8: calendário da recorrência', () => {
  const base = { frequency: 'mensal' as const, dayOfMonth: 31, startDate: '2027-01-31', end: { mode: 'sem_fim' as const } };

  it('mensal no dia 31: último dia do mês curto e volta ao 31 (31/01, 28/02, 31/03, 30/04)', () => {
    expect([0, 1, 2, 3].map((index) => recurrenceOccurrenceDate(base, index))).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
  });

  it('mensal começa no mês seguinte quando o dia já passou do início', () => {
    expect(recurrenceOccurrenceDate({ ...base, dayOfMonth: 10, startDate: '2027-01-15' }, 0)).toBe('2027-02-10');
  });

  it('semanal e quinzenal contam a partir do início; anual no dia pedido (29/02 só em ano bissexto)', () => {
    expect([0, 1, 2].map((index) => recurrenceOccurrenceDate({ frequency: 'semanal', dayOfMonth: null, startDate: '2027-03-01', end: { mode: 'sem_fim' } }, index)))
      .toEqual(['2027-03-01', '2027-03-08', '2027-03-15']);
    expect([0, 1].map((index) => recurrenceOccurrenceDate({ frequency: 'quinzenal', dayOfMonth: null, startDate: '2027-12-25', end: { mode: 'sem_fim' } }, index)))
      .toEqual(['2027-12-25', '2028-01-08']);
    expect([0, 1].map((index) => recurrenceOccurrenceDate({ frequency: 'anual', dayOfMonth: 29, startDate: '2027-02-01', end: { mode: 'sem_fim' } }, index)))
      .toEqual(['2027-02-28', '2028-02-29']);
  });

  it('fim até a data (inclui o próprio dia) e N vezes', () => {
    const until = { ...base, dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'ate_data' as const, date: '2027-03-10' } };
    expect([0, 1, 2, 3].map((index) => recurrenceOccurrenceDate(until, index))).toEqual(['2027-01-10', '2027-02-10', '2027-03-10', null]);
    const times = { ...base, end: { mode: 'n_vezes' as const, count: 3 } };
    expect([2, 3].map((index) => recurrenceOccurrenceDate(times, index))).toEqual(['2027-03-31', null]);
  });
});

describe('F3-B8: geração dos títulos', () => {
  it('aluguel mensal no dia 31 gera 28/02 e 31/03 (5 dias antes), com origem recorrência e a chave da ocorrência', async () => {
    const f = await fixture('2027-01-20');
    const { recurrence } = await f.service.create(f.context(), rent());
    expect(recurrence.nextDate).toBe('2027-02-28');
    expect(recurrence.status).toBe('ativa');

    expect(await f.generate()).toMatchObject({ processed: 0, failed: 0 }); // 20/01: 28/02 − 5 ainda não chegou
    f.setNow('2027-03-31');
    expect(await f.generate()).toMatchObject({ processed: 2, failed: 0 });
    const docs = await f.documents();
    expect(docs.map((row) => [row.dueDate, row.amountCents, row.origin])).toEqual([['2027-02-28', 250_000, 'recorrencia'], ['2027-03-31', 250_000, 'recorrencia']]);
    const first = await f.ledger.findDocument(undefined, SCOPE, recurrenceDocumentId(SCOPE, recurrence.id, 1));
    expect(first?.document).toMatchObject({ direction: 'pagar', competenceDate: '2027-02-28', origin: 'recorrencia', ownerId: 'dona', description: 'Aluguel da loja',
      originRef: `${recurrence.id}:1` });
    const after = await f.service.get(f.context(), recurrence.id);
    expect(after).toMatchObject({ generatedCount: 2, nextDate: '2027-04-30', status: 'ativa' });
    expect(after.runs.map((run) => [run.occurrence, run.competence, run.dueDate])).toEqual([[1, '2027-02', '2027-02-28'], [2, '2027-03', '2027-03-31']]);
    expect(f.systemEvents.map((event) => event.action)).toEqual(['finance.document.create', 'finance.recurrence.generate', 'finance.document.create', 'finance.recurrence.generate']);

    // Rodar de novo no mesmo dia não duplica.
    expect(await f.generate()).toMatchObject({ processed: 0, failed: 0 });
    expect(await f.documents()).toHaveLength(2);
  });

  it('n_vezes: 3 encerra depois da 3ª e não gera mais', async () => {
    const f = await fixture('2027-01-01');
    const { recurrence } = await f.service.create(f.context(), rent({ dayOfMonth: 10, startDate: '2027-01-01', end: { mode: 'n_vezes', count: 3 } }));
    f.setNow('2027-12-31');
    expect(await f.generate()).toMatchObject({ processed: 3, failed: 0 });
    expect(await f.service.get(f.context(), recurrence.id)).toMatchObject({ generatedCount: 3, nextDate: null, status: 'encerrada' });
    expect(await f.generate()).toMatchObject({ processed: 0 });
    expect((await f.documents()).map((row) => row.dueDate)).toEqual(['2027-01-10', '2027-02-10', '2027-03-10']);
  });

  it('duas rodadas ao mesmo tempo geram um título por ocorrência', async () => {
    const f = await fixture('2027-01-01');
    await f.service.create(f.context(), rent({ dayOfMonth: 5, startDate: '2027-01-01' }));
    f.setNow('2027-03-02');
    const [left, right] = await Promise.all([f.generate(), f.generate()]);
    expect(left.processed + right.processed).toBe(3);
    expect((await f.documents()).map((row) => row.dueDate)).toEqual(['2027-01-05', '2027-02-05', '2027-03-05']);
  });

  it('falha ao criar o título desfaz a linha da ocorrência (e não mexe nos contadores)', async () => {
    const f = await fixture('2027-01-01');
    const { recurrence } = await f.service.create(f.context(), rent({ dayOfMonth: 5, startDate: '2027-01-01' }));
    f.setNow('2027-01-03');
    const failing = async () => { throw Object.assign(new Error('trilha fora do ar'), { code: 'AUDIT_WRITE_FAILED' }); };
    expect(await f.generate(SCOPE, failing)).toMatchObject({ processed: 0, failed: 1, errors: ['AUDIT_WRITE_FAILED'] });
    const after = await f.service.get(f.context(), recurrence.id);
    expect(after).toMatchObject({ generatedCount: 0, nextDate: '2027-01-05', status: 'ativa' });
    expect(after.runs).toEqual([]);
    // Com a trilha de volta, a mesma ocorrência sai (a chave é a mesma: um título só).
    expect(await f.generate()).toMatchObject({ processed: 1, failed: 0 });
    expect((await f.service.get(f.context(), recurrence.id)).runs.map((run) => run.occurrence)).toEqual([1]);
  });

  it('a rotina do worker roda por empresa e devolve processadas e falhas', async () => {
    const f = await fixture('2027-01-01');
    await f.service.create(f.context(), rent({ dayOfMonth: 5, startDate: '2027-01-01' }));
    const job = createRecurrencesJob(() => ({ service: f.service, audit: async () => undefined }));
    expect(job.name).toBe('recorrencias');
    expect(job.everyMs).toBe(60 * 60 * 1000);
    const warnings: unknown[] = [];
    const ctx = { now: at('2027-01-04'), scope: SCOPE, database: undefined as unknown as FinanceJobContext['database'], checkpoint: async () => undefined,
      logger: { info: () => undefined, warn: (payload: unknown) => { warnings.push(payload); }, error: () => undefined } } satisfies FinanceJobContext;
    expect(await job.run(ctx)).toEqual({ processed: 1, failed: 0 });
    expect(await job.run({ ...ctx, scope: OTHER })).toEqual({ processed: 0, failed: 0 });
  });
});

describe('F3-B8: cadastro, idempotência e situação', () => {
  it('valida frequência, dia, fim e início; sem ocorrência possível → 422', async () => {
    const f = await fixture('2027-01-20');
    const code = async (input: RecurrenceCreateInput) => f.service.create(f.context(), input).then(() => 'ok', (error: { code?: string }) => error.code);
    expect(await code(rent({ dayOfMonth: null }))).toBe('RECURRENCE_INVALID');
    expect(await code(rent({ frequency: 'semanal', dayOfMonth: 3 }))).toBe('RECURRENCE_INVALID');
    expect(await code(rent({ end: { mode: 'n_vezes', count: 0 } }))).toBe('RECURRENCE_INVALID');
    expect(await code(rent({ end: { mode: 'ate_data', date: '2027-01-31' } }))).toBe('RECURRENCE_INVALID');
    expect(await code(rent({ end: { mode: 'ate_data', date: '2027-02-27' } }))).toBe('RECURRENCE_NO_OCCURRENCE');
    expect(await code(rent({ startDate: '2025-06-01' }))).toBe('RECURRENCE_INVALID');
    expect(await code(rent({ generateDaysBefore: 61 }))).toBe('RECURRENCE_INVALID');
  });

  it('categoria de outro tipo ou de outra empresa, conta desconhecida e multa de pessoa física acima de 2 % são recusadas', async () => {
    const f = await fixture('2027-01-20');
    const code = async (input: RecurrenceCreateInput) => f.service.create(f.context(), input).then(() => 'ok', (error: { code?: string }) => error.code);
    expect(await code(rent({ template: { allocations: [{ categoryId: defaultCategoryId(SCOPE, 'servicos'), amountCents: 100 }] } }))).toBe('RECURRENCE_REF_INVALID');
    expect(await code(rent({ template: { allocations: [{ categoryId: defaultCategoryId(OTHER, 'aluguel'), amountCents: 100 }] } }))).toBe('RECURRENCE_REF_INVALID');
    expect(await code(rent({ template: { allocations: [{ categoryId: defaultCategoryId(SCOPE, 'aluguel'), amountCents: 100 }],
      expectedBankAccountId: defaultBankAccountId(OTHER) } }))).toBe('RECURRENCE_REF_INVALID');
    f.parties.add(SCOPE, { id: '0b7d7d4e-1a1a-4b4b-8c8c-000000000001', kind: 'pf', documentKind: 'cpf' });
    expect(await code(rent({ direction: 'receber', partyId: '0b7d7d4e-1a1a-4b4b-8c8c-000000000001',
      template: { allocations: [{ categoryId: defaultCategoryId(SCOPE, 'servicos'), amountCents: 100 }], fineBp: 300 } }))).toBe('FINANCE_CONSUMER_FINE_LIMIT');
    expect(await code(rent({ partyId: '0b7d7d4e-1a1a-4b4b-8c8c-000000000999' }))).toBe('RECURRENCE_REF_INVALID');
  });

  it('centro de custo fora do escopo do perfil → 403 FINANCE_SCOPE_DENIED', async () => {
    const f = await fixture('2027-01-20');
    const center = await f.setup.saveCostCenter(undefined, SCOPE, { name: 'Loja Centro' }, 'dona');
    const restricted: EffectiveAccess = { ...OWNER, isOwner: false, grants: [{ resource: 'finance_payables', actions: ['view', 'create', 'edit'], ownOnly: false }],
      scopes: { bankAccountIds: 'all', costCenterIds: ['outro-centro'] } };
    const error = await f.service.create(f.context('financeiro', restricted), rent({
      template: { allocations: [{ categoryId: defaultCategoryId(SCOPE, 'aluguel'), costCenterId: center.id, amountCents: 100 }] },
    })).catch((caught: unknown) => caught as { code?: string; statusCode?: number });
    expect(error).toMatchObject({ code: 'FINANCE_SCOPE_DENIED', statusCode: 403 });
  });

  it('mesma chave e mesmo corpo devolve a mesma recorrência; corpo diferente → 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const f = await fixture('2027-01-20');
    const first = await f.service.create(f.context(), rent());
    const again = await f.service.create(f.context(), rent());
    expect(again).toMatchObject({ replayed: true, recurrence: { id: first.recurrence.id } });
    expect(first.replayed).toBe(false);
    await expect(f.service.create(f.context(), rent({ description: 'Outro aluguel' }))).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', statusCode: 422 });
    expect(f.events.filter((event) => event.action === 'finance.recurrence.create')).toHaveLength(1);
  });

  it('pausar não gera; retomar pula o que venceu parado; encerrar é final', async () => {
    const f = await fixture('2027-01-01');
    const { recurrence } = await f.service.create(f.context(), rent({ dayOfMonth: 10, startDate: '2027-01-01' }));
    await f.service.pause(f.context(), recurrence.id, {});
    f.setNow('2027-03-15');
    expect(await f.generate()).toMatchObject({ processed: 0 });
    const resumed = await f.service.resume(f.context(), recurrence.id, {});
    expect(resumed).toMatchObject({ status: 'ativa', skippedCount: 3, generatedCount: 0, nextDate: '2027-04-10' });
    f.setNow('2027-04-06');
    expect(await f.generate()).toMatchObject({ processed: 1 });
    expect((await f.service.get(f.context(), recurrence.id)).runs.map((run) => [run.occurrence, run.dueDate])).toEqual([[4, '2027-04-10']]);

    await expect(f.service.resume(f.context(), recurrence.id, {})).rejects.toMatchObject({ code: 'RECURRENCE_STATUS_INVALID', statusCode: 409 });
    const ended = await f.service.end(f.context(), recurrence.id, { reason: 'Mudamos de loja' });
    expect(ended).toMatchObject({ status: 'encerrada', nextDate: null });
    await expect(f.service.update(f.context(), recurrence.id, { description: 'Novo' })).rejects.toMatchObject({ code: 'RECURRENCE_ENDED', statusCode: 409 });
    await expect(f.service.pause(f.context(), recurrence.id, {})).rejects.toMatchObject({ code: 'RECURRENCE_ENDED' });
    expect(f.events.map((event) => event.action)).toEqual(['finance.recurrence.create', 'finance.recurrence.pause', 'finance.recurrence.resume', 'finance.recurrence.end']);
  });

  it('alterar o valor vale para as próximas; N vezes abaixo do que já passou → 422', async () => {
    const f = await fixture('2027-01-01');
    const { recurrence } = await f.service.create(f.context(), rent({ dayOfMonth: 5, startDate: '2027-01-01', end: { mode: 'n_vezes', count: 5 } }));
    f.setNow('2027-01-15');
    await f.generate();
    const template = { allocations: [{ categoryId: defaultCategoryId(SCOPE, 'aluguel'), amountCents: 260_000 }] };
    // FIX-REV-E: sem versão → 400; com a de antes da geração → 409 (foi o robô); com a de agora, grava.
    await expect(f.service.update(f.context(), recurrence.id, { template })).rejects.toMatchObject({ statusCode: 400, code: 'RECURRENCE_VERSION_REQUIRED' });
    await expect(f.service.update(f.context(), recurrence.id, { template, version: recurrence.version })).rejects.toMatchObject({ statusCode: 409, code: 'RECURRENCE_CHANGED', details: { changedBy: 'geracao_automatica' } });
    const { version } = (await f.service.list(f.context(), {})).items[0]!;
    const updated = await f.service.update(f.context(), recurrence.id, { template, version });
    expect(updated.totalCents).toBe(260_000);
    f.setNow('2027-02-03');
    await f.generate();
    expect((await f.documents()).map((row) => row.amountCents)).toEqual([250_000, 260_000]);
    await expect(f.service.update(f.context(), recurrence.id, { end: { mode: 'n_vezes', count: 1 } })).rejects.toMatchObject({ code: 'RECURRENCE_INVALID' });
    const shortened = await f.service.update(f.context(), recurrence.id, { end: { mode: 'n_vezes', count: 2 } });
    expect(shortened).toMatchObject({ status: 'encerrada', nextDate: null });
  });

  it('"só os seus": o vendedor vê e muda só as recorrências dele; a de outra pessoa é 404', async () => {
    const f = await fixture('2027-01-20');
    const income = (key: string) => rent({ idempotencyKey: key, direction: 'receber',
      template: { allocations: [{ categoryId: defaultCategoryId(SCOPE, 'servicos'), amountCents: 9_900 }] } });
    const mine = await f.service.create(f.context('vendedor-1', SELLER), income('chave-do-vendedor-1'));
    const theirs = await f.service.create(f.context('dona'), income('chave-da-dona-0001'));
    expect((await f.service.list(f.context('vendedor-1', SELLER), {})).items.map((item) => item.id)).toEqual([mine.recurrence.id]);
    await expect(f.service.get(f.context('vendedor-1', SELLER), theirs.recurrence.id)).rejects.toMatchObject({ code: 'RECURRENCE_NOT_FOUND', statusCode: 404 });
    await expect(f.service.pause(f.context('vendedor-1', SELLER), theirs.recurrence.id, {})).rejects.toMatchObject({ code: 'RECURRENCE_NOT_FOUND' });
    // Sem a direção a pagar, a despesa é 403 ao criar.
    await expect(f.service.create(f.context('vendedor-1', SELLER), rent({ idempotencyKey: 'chave-do-vendedor-2' }))).rejects.toMatchObject({ statusCode: 403 });
    // Outra empresa não enxerga.
    await expect(f.service.get(f.context('dona', OWNER, OTHER), mine.recurrence.id)).rejects.toMatchObject({ code: 'RECURRENCE_NOT_FOUND' });
  });
});
