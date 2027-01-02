import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { InMemoryAccountingEventStore } from '../api/src/accounting-events/index.js';
import * as periodLock from '../api/src/finance/period-lock/index.js';
import { InMemoryFinanceLedgerRepository, lateFactId } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository, defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/index.js';
import { CANCELLED_RETURNS_BATCH, CancelledReturnsService, SettlementLinkService } from '../api/src/fiscal/settlement/index.js';
import * as compare from '../shared/src/report-compare.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { CancelledReturnNote, CancelledReturnsBackend } from '../api/src/fiscal/settlement/index.js';

/* R27 DIN-1, revisão: regras puras, ligações obrigatórias, rotas e contrato. O Postgres real está em r27-din1-revisao.integration.test.ts. */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const uuid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

describe('data do que nunca foi pago (R-DIN-06 e R-DIN-07)', () => {
  const base = { originalDate: '2025-12-20', today: '2026-02-03' };
  it.each([
    ['mês aberto: o próprio mês', { ...base, closedThrough: null }, '2025-12-20'],
    ['mês aberto com outro fechado antes: o próprio mês', { ...base, closedThrough: '2025-11-30' }, '2025-12-20'],
    ['mês fechado: hoje', { ...base, closedThrough: '2025-12-31' }, '2026-02-03'],
    ['mês fechado até depois de hoje: o primeiro dia aberto', { ...base, closedThrough: '2026-02-28' }, '2026-03-01'],
    ['mês próprio aberto, título de mês fechado: hoje, junto com o título', { ...base, titleDates: ['2025-11-28'], closedThrough: '2025-11-30' }, '2026-02-03'],
    ['mês próprio fechado, título de mês aberto: a data do título, o primeiro mês aberto entre os dois', { ...base, titleDates: ['2026-01-10'], closedThrough: '2025-12-31' }, '2026-01-10'],
    ['mês próprio e do título fechados: hoje, junto com o título', { ...base, titleDates: ['2025-11-28'], closedThrough: '2025-12-31' }, '2026-02-03'],
    ['mês próprio e do título abertos: o próprio mês', { ...base, titleDates: ['2025-11-28'], closedThrough: null }, '2025-12-20'],
    ['outra regra, mês aberto: hoje', { ...base, closedThrough: null, rule: 'dia_em_que_acontece' as const }, '2026-02-03'],
    ['outra regra, mês fechado: hoje', { ...base, closedThrough: '2025-12-31', rule: 'dia_em_que_acontece' as const }, '2026-02-03'],
    ['nunca antes do original', { ...base, originalDate: '2026-03-10', closedThrough: null, rule: 'dia_em_que_acontece' as const }, '2026-03-10'],
  ])('%s', (_name, input, expected) => expect(periodLock.cancellationDate(input)).toBe(expected));

  it('a regra que vale hoje é a decidida', () => expect(periodLock.CANCELLATION_DATE_RULE).toBe('mes_proprio_se_aberto'));
});

describe('prazo médio com estorno de baixa de antes do período', () => {
  it.each([
    ['sem estorno, igual à média de sempre', [{ valueCents: 100_000, days: 5 }, { valueCents: 100_000, days: 20 }], 12],
    ['estorno parcial desconta a baixa com os dias dela', [{ valueCents: 300_000, days: 10 }, { valueCents: -100_000, days: 20 }], 5],
    ['só estorno: sem base', [{ valueCents: -100_000, days: 20 }], null],
    ['baixas e estornos se anulam: sem base', [{ valueCents: 100_000, days: 3 }, { valueCents: -100_000, days: 20 }], null],
    ['soma dos dias negativa: sem base', [{ valueCents: 200_000, days: 3 }, { valueCents: -100_000, days: 20 }], null],
    ['nada no período: sem base', [], null],
  ])('%s', (_name, items, expected) => expect(compare.netWeightedAverageDays(items)).toBe(expected));

  it('dias negativos continuam recusados, e a média sem estorno continua recusando valor negativo', () => {
    expect(() => compare.netWeightedAverageDays([{ valueCents: 1, days: -1 }])).toThrow();
    expect(() => compare.weightedAverageDays([{ valueCents: -1, days: 1 }])).toThrow();
  });
});

describe('pendência: uma por fato', () => {
  const now = () => new Date('2026-01-10T15:00:00.000Z');
  const actor: FinanceActor = { actorId: 'pessoa', access: 'system', via: 'api' };
  async function fixture() {
    const scope = { tenantId: randomUUID(), companyId: randomUUID() };
    const setup = new InMemoryFinanceSetupRepository({ now });
    await setup.provisionDefaults(scope);
    const repository = new InMemoryFinanceLedgerRepository({ setup, now });
    const ledger = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger: repository, setup, now, events: new InMemoryAccountingEventStore(), audit: async () => undefined }));
    return { scope, repository, ledger };
  }
  const fact = { source: 'cobranca', subjectKind: 'baixa' as const, subjectId: uuid(1), documentId: null, factDate: '2025-12-20', postedOn: '2026-01-10', direction: 'receber' as const, ownerId: 'x', createdBy: 'x' };

  it.each([0, -1, 1.5, Number.NaN])('valor %s é recusado com erro claro, antes do banco', async (amountCents) => {
    const { scope, repository } = await fixture();
    await expect(repository.insertLateFact('tx', scope, { ...fact, amountCents })).rejects.toMatchObject({ code: 'FINANCE_LEDGER_INVALID' });
  });

  it('o identificador é o do fato: a origem não o muda, porque o mesmo lançamento não chega por duas origens', async () => {
    const { scope, repository } = await fixture();
    await repository.insertLateFact('tx', scope, { ...fact, amountCents: 100 });
    await repository.insertLateFact('tx', scope, { ...fact, source: 'conciliacao', amountCents: 100 });
    const views = { receber: 'all', pagar: 'all', other: 'all' } as const;
    const page = await new periodLock.InMemoryFinancePeriodRepository(repository, now).listLateFacts('tx', scope, views, { status: 'aberta', page: 1, pageSize: 10 });
    expect(page.items).toHaveLength(1);
    const ids = [lateFactId(scope, fact), lateFactId(scope, { ...fact, subjectId: uuid(2) }), lateFactId(scope, { ...fact, subjectKind: 'titulo' }), lateFactId(scope, { ...fact, kind: 'credito_usado' }),
      lateFactId({ ...scope, companyId: randomUUID() }, fact)];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('a data real do pagamento atrasado fica na pendência, ao lado da data em que entrou', async () => {
    const { scope, repository, ledger } = await fixture();
    const view = await ledger.createDocument(undefined, actor, scope, { direction: 'receber', description: 'Venda', competenceDate: '2026-01-05', origin: 'manual', ownerId: 'x',
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: 10_001 }], installments: [{ dueDate: '2026-01-20', amountCents: 10_001 }], idempotencyKey: 'titulo-revisao-1' });
    repository.setClosedThrough(scope, '2025-12-31');
    const paid = await ledger.settle(undefined, { ...actor, via: 'cobranca' }, scope, { installmentId: view.installments[0]!.id, paidOn: '2025-12-29', bankAccountId: defaultBankAccountId(scope), method: 'pix',
      principalCents: 10_001, fineCents: 0, interestCents: 0, discountCents: 0, source: 'cobranca', idempotencyKey: 'baixa-revisao-1' });
    expect(paid.settlement.paidOn).toBe('2026-01-10');
    expect(await repository.findLateFact(undefined, scope, { subjectKind: 'baixa', subjectId: paid.settlement.id })).toMatchObject({ factDate: '2025-12-29', postedOn: '2026-01-10', amountCents: 10_001 });
  });
});

describe('ligações obrigatórias', () => {
  it('sem quem desfaça a devolução, o serviço nem é criado: o cancelamento nunca diz que deu certo sem desfazer', () => {
    const undoReturn = async () => undefined;
    const deps = { fiscal: {}, links: {}, finance: {}, calculations: {} } as unknown as ConstructorParameters<typeof SettlementLinkService>[0];
    expect(() => new SettlementLinkService(deps)).toThrow('FISCAL_RETURN_CANCELLATION_NOT_CONFIGURED');
    expect(() => new SettlementLinkService({ ...deps, returns: { undoReturn } } as unknown as typeof deps), 'sem quem tire de novo do estoque').toThrow('FISCAL_RETURN_CANCELLATION_NOT_CONFIGURED');
    expect(() => new SettlementLinkService({ ...deps, returns: { undoReturn }, stock: { undoReturn } } as unknown as typeof deps)).not.toThrow();
  });

  it('com o contrato fiscal desligado e sem a rotina, o app sobe; a rota da rotina não existe', async () => {
    const context = await buildTestApp({}, { ...accessTestMemberData(), financeCancelledReturns: {} as never });
    closers.push(() => context.close());
    await context.app.ready();
    // A mesma resposta de qualquer endereço do financeiro que não existe (a rota geral dos registros antigos responde 410).
    const answers = await Promise.all(['cancelled-returns', 'endereco-que-nao-existe'].map((path) => sendAs(context.app, 'dono-1', { method: 'GET', url: `/api/finance/${path}` })));
    expect(answers.map((answer) => answer.statusCode)).toEqual([410, 410]);
    expect(context.app.hasRoute({ method: 'GET', url: '/api/finance/cancelled-returns' })).toBe(false);
    expect((await sendAs(context.app, 'dono-1', { method: 'GET', url: '/api/finance/period-lock' })).statusCode).toBe(200);
  });
});

describe('rotina das canceladas: leitura por páginas', () => {
  const zero = { reversedCents: 0, cancelledCreditCents: 0, usedCreditCents: 0, blockedCents: 0 };
  function fake(count: number, pending: (index: number) => boolean) {
    const all = Array.from({ length: count }, (_unused, index): CancelledReturnNote => ({ fiscalDocumentId: uuid(index + 1), originalDocumentId: uuid(900_000 + index), number: String(index + 1), series: '1', documentCents: 1, cancelledOn: '2026-12-15' }));
    const pages: Array<{ after: string | null; limit: number }> = [];
    let planned = 0;
    const backend: CancelledReturnsBackend = {
      notes: async (_tx, _scope, page) => {
        pages.push(page);
        const from = page?.after ? all.findIndex((note) => note.fiscalDocumentId === page.after) + 1 : 0;
        return all.slice(from, from + (page?.limit ?? all.length));
      },
      transaction: (_scope, work) => work('tx'), auditTransaction: () => undefined,
      cancellations: { plan: async (_tx, _scope, id) => { planned += 1; return pending(Number(id.slice(-12))) ? { ...zero, reversedCents: 1 } : zero; }, lock: async () => undefined, undoReturn: async () => zero },
    };
    return { service: new CancelledReturnsService(backend), pages, planned: () => planned };
  }

  it('lê no máximo uma página por vez e continua de onde parou até achar as que faltam', async () => {
    const { service, pages } = fake(CANCELLED_RETURNS_BATCH * 2 + 1, (index) => index > CANCELLED_RETURNS_BATCH * 2);
    const preview = await service.preview(SCOPE);
    expect(preview.items.map((item) => item.fiscalDocumentId)).toEqual([uuid(CANCELLED_RETURNS_BATCH * 2 + 1)]);
    expect(pages).toEqual([null, uuid(CANCELLED_RETURNS_BATCH), uuid(CANCELLED_RETURNS_BATCH * 2)].map((after) => ({ after, limit: CANCELLED_RETURNS_BATCH })));
  });

  it('com mais de 100 a acertar, para na 101ª em vez de conferir todas', async () => {
    const { service, planned } = fake(CANCELLED_RETURNS_BATCH * 5, () => true);
    const preview = await service.preview(SCOPE);
    expect([preview.items.length, preview.more, planned()]).toEqual([CANCELLED_RETURNS_BATCH, true, CANCELLED_RETURNS_BATCH + 1]);
  });
});

describe('rotas: permissão, corpo e contrato para as IAs', () => {
  const only = (...actions: Array<'view' | 'edit' | 'approve'>): EffectiveAccess => ({ ...EMPTY_ACCESS, scopes: { bankAccountIds: 'all', costCenterIds: 'all' }, grants: [{ resource: 'finance_setup', actions, ownOnly: false }] });
  async function app(access: Record<string, EffectiveAccess> = {}) {
    const actors: Array<string | undefined> = [];
    const now = () => new Date('2026-01-10T15:00:00.000Z');
    const ledger = new InMemoryFinanceLedgerRepository({ setup: new InMemoryFinanceSetupRepository({ now }), now });
    const context = await buildTestApp({}, { ...accessTestMemberData(), financePeriodLock: { now, audit: { record: async () => undefined },
      backend: { repository: new periodLock.InMemoryFinancePeriodRepository(ledger, now), transaction: (_scope: unknown, work: (tx: unknown) => Promise<never>, actorId?: string) => { actors.push(actorId); return work('tx'); }, auditTransaction: () => undefined } } });
    closers.push(() => context.close());
    await context.app.ready();
    const own = context.app.access.forRequest.bind(context.app.access);
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => access[request.actor!.id] ?? own(request));
    return { app: context.app, actors };
  }
  const PREVIEW = '/api/finance/period-lock/preview';
  const closing = { action: 'fechar', closedThrough: '2025-12-31' };

  it('para a prévia, editar OU aprovar basta; só ver não basta', async () => {
    const { app: server } = await app({ 'admin-1': only('view', 'edit'), 'financeiro-1': only('view', 'approve'), 'leitura-1': only('view') });
    const status = async (actor: 'admin-1' | 'financeiro-1' | 'leitura-1') => (await sendAs(server, actor, { method: 'POST', url: PREVIEW, payload: closing })).statusCode;
    expect([await status('admin-1'), await status('financeiro-1'), await status('leitura-1')]).toEqual([200, 200, 403]);
  });

  it('só aprovar não fecha; só editar não reabre', async () => {
    const { app: server } = await app({ 'admin-1': only('view', 'edit'), 'financeiro-1': only('view', 'approve') });
    const body = { closedThrough: '2025-12-31', previewHash: 'a'.repeat(64), idempotencyKey: 'chave-revisao', reason: 'Motivo' };
    expect((await sendAs(server, 'financeiro-1', { method: 'POST', url: '/api/finance/period-lock/close', payload: body })).statusCode).toBe(403);
    expect((await sendAs(server, 'admin-1', { method: 'POST', url: '/api/finance/period-lock/reopen', payload: body })).statusCode).toBe(403);
  });

  it('fechar sem dizer até quando → 422, sem gravar', async () => {
    const { app: server } = await app();
    const response = await sendAs(server, 'dono-1', { method: 'POST', url: PREVIEW, payload: { action: 'fechar', closedThrough: null } });
    expect([response.statusCode, errorCode(response.body)]).toEqual([422, 'FINANCE_PERIOD_INVALID']);
  });

  it('fechar grava em nome de quem está na sessão', async () => {
    const { app: server, actors } = await app();
    const preview = JSON.parse((await sendAs(server, 'dono-1', { method: 'POST', url: PREVIEW, payload: closing })).body).data.preview;
    actors.length = 0;
    const closed = await sendAs(server, 'dono-1', { method: 'POST', url: '/api/finance/period-lock/close', payload: { closedThrough: '2025-12-31', previewHash: preview.previewHash, idempotencyKey: 'chave-revisao-1' } });
    expect(closed.statusCode, closed.body).toBe(201);
    expect(actors).toEqual(['dono-1']);
  });

  it('o contrato da API descreve o corpo das cinco gravações e o id da pendência', async () => {
    const { app: server } = await app();
    type Operation = { parameters?: Array<{ name: string; required?: boolean }>; requestBody?: { content?: Record<string, { schema?: { required?: string[]; properties?: Record<string, unknown> } }> } };
    const paths = (server.swagger() as unknown as { paths: Record<string, { post?: Operation }> }).paths;
    const bodyOf = (path: string) => { const schema = paths[path]?.post?.requestBody?.content?.['application/json']?.schema; return [Object.keys(schema?.properties ?? {}).sort(), [...(schema?.required ?? [])].sort()]; };
    expect(bodyOf(PREVIEW)).toEqual([['action', 'closedThrough'], ['action', 'closedThrough']]);
    expect(bodyOf('/api/finance/period-lock/close')).toEqual([['closedThrough', 'idempotencyKey', 'previewHash', 'reason'], ['closedThrough', 'idempotencyKey', 'previewHash']]);
    expect(bodyOf('/api/finance/period-lock/reopen')).toEqual([['closedThrough', 'idempotencyKey', 'previewHash', 'reason'], ['closedThrough', 'idempotencyKey', 'previewHash', 'reason']]);
    expect(bodyOf('/api/finance/late-facts/{id}/resolve')).toEqual([['note'], ['note']]);
    expect(bodyOf('/api/finance/cancelled-returns/fix')).toEqual([['previewHash'], ['previewHash']]);
    expect(paths['/api/finance/late-facts/{id}/resolve']!.post!.parameters).toMatchObject([{ name: 'id', required: true }]);
  });

  it('corpo errado continua recusado pelo servidor com VALIDATION_ERROR, depois da permissão', async () => {
    const { app: server } = await app({ 'leitura-1': only('view') });
    for (const payload of [{ action: 'fechar', closedThrough: 20251231 }, { action: 'fechar' }, { ...closing, outro: 1 }, []]) {
      const response = await sendAs(server, 'dono-1', { method: 'POST', url: PREVIEW, payload: payload as object });
      expect([response.statusCode, errorCode(response.body)], JSON.stringify(payload)).toEqual([400, 'VALIDATION_ERROR']);
      expect((await sendAs(server, 'leitura-1', { method: 'POST', url: PREVIEW, payload: payload as object })).statusCode).toBe(403);
    }
  });
});