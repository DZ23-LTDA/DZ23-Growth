import { describe, expect, it } from 'vitest';

import {
  InMemorySettlementLinkStore,
  SETTLEMENT_LINK_RECOVERED_ACTION,
  SETTLEMENT_LINK_SKIPPED_ACTION,
  SettlementLinkConsumer,
  computeSettlementLink,
  createSettlementLinkJob,
  openSkippedOf,
  openSkippedPage,
} from '../api/src/fiscal/settlement/index.js';

import type { SettlementConsumerBackend } from '../api/src/fiscal/settlement/index.js';

/*
 * F4-FIX-O17 (item 2): o consumidor `fiscal-liquidacao` (conferência do vínculo nota × título) lia `seq > cursor` sem limite,
 * como a emissão automática antes do FIX-O16 (M-3): um evento gravado por uma transação ainda aberta, com `seq` MENOR que um já
 * visível, era pulado para sempre. E um erro inesperado num título parava a fila inteira da empresa.
 *
 * O log em memória deste teste segue o retrato do Postgres: cada evento nasce numa transação (xid em ordem); evento de transação
 * aberta não aparece; `xmin` = a transação aberta mais antiga, `barrier` = a próxima a nascer. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico-o17', companyId: 'company-sintetico-o17' };
const TITLE = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function eventLog() {
  let nextXid = 1n;
  let nextSeq = 0n;
  let cursor = '0';
  const open = new Map<string, bigint>();
  const events: Array<{ seq: string; title: string }> = [];
  const audits: Array<{ action: string; financeDocumentId: string; code: string | null }> = [];
  const visible = (seq: string) => !open.has(seq);
  const backend: SettlementConsumerBackend<unknown> = {
    transaction: async (_scope, work) => work(undefined),
    savepoint: async (tx, work) => work(tx),
    readCursor: async () => cursor,
    advanceCursor: async (_tx, _scope, from, to) => {
      if (BigInt(to) <= BigInt(from)) return true;
      if (cursor !== from) return false;
      cursor = to;
      return true;
    },
    listEvents: async (_tx, _scope, filter) => events
      .filter((event) => visible(event.seq) && BigInt(event.seq) > BigInt(filter.afterSeq) && (filter.upToSeq === undefined || BigInt(event.seq) <= BigInt(filter.upToSeq)))
      .slice(0, filter.limit).map((event) => ({ seq: event.seq, financeDocumentIds: [event.title] })),
    eventWatermark: async () => {
      const barrier = nextXid;
      const xmin = [...open.values()].reduce((oldest, xid) => (xid < oldest ? xid : oldest), barrier);
      const maxSeq = events.filter((event) => visible(event.seq)).reduce((max, event) => (BigInt(event.seq) > max ? BigInt(event.seq) : max), 0n);
      return { xmin: xmin.toString(), barrier: barrier.toString(), maxSeq: maxSeq.toString() };
    },
    // FIX-O18: a trilha de auditoria do título deixado para trás.
    recordSkipped: async (_tx, _scope, input) => { audits.push({ action: SETTLEMENT_LINK_SKIPPED_ACTION, financeDocumentId: input.financeDocumentId, code: input.code }); },
    recordRecovered: async (_tx, _scope, financeDocumentId) => { audits.push({ action: SETTLEMENT_LINK_RECOVERED_ACTION, financeDocumentId, code: null }); },
    // FIX-O19 (T4): a página em rodízio e a contagem sem limite (a mesma regra da loja em memória e do Postgres).
    openSkipped: async (_tx, _scope, page) => openSkippedPage(openSkippedOf(audits), page),
    countOpenSkipped: async () => openSkippedOf(audits).length,
  };
  return {
    backend,
    audits,
    cursor: () => cursor,
    /** Baixa/estorno da F3 gravado; `open` = a transação ainda não confirmou. */
    add(title: string, options: { open?: boolean } = {}) {
      nextSeq += 1n;
      const seq = nextSeq.toString();
      const xid = nextXid;
      nextXid += 1n;
      events.push({ seq, title });
      if (options.open) open.set(seq, xid);
      return seq;
    },
    commit(seq: string) {
      open.delete(seq);
    },
  };
}

function consumerOver(log: ReturnType<typeof eventLog>, recompute: (title: string) => Promise<number> = async () => 1) {
  const recomputed: string[] = [];
  const logs: Array<{ context: Record<string, unknown>; message: string }> = [];
  const consumer = new SettlementLinkConsumer({
    backend: log.backend,
    service: { recomputeForFinanceDocument: async (_tx, _scope, title) => { const count = await recompute(title); recomputed.push(title); return count; } },
    logger: { error: (context, message) => { logs.push({ context, message }); } },
  });
  return { consumer, recomputed, logs };
}

describe('F4-FIX-O17 (item 2): cursor da conferência da liquidação', () => {
  it('evento de seq menor confirmado DEPOIS que um seq maior já estava visível é conferido (o cursor não pula)', async () => {
    const log = eventLog();
    const { consumer, recomputed } = consumerOver(log);
    // Transação longa da F3: a baixa do título 1 tem o seq 1, mas só confirma depois da baixa do título 2 (seq 2).
    const slow = log.add(TITLE(1), { open: true });
    log.add(TITLE(2));
    const first = await consumer.run(SCOPE);
    // Enquanto a transação do seq 1 está aberta, o cursor não passa dele.
    expect(first).toMatchObject({ events: 0, recomputed: 0 });
    expect(log.cursor()).toBe('0');
    // Outra transação começa depois da 1ª rodada (não segura o que já estava marcado).
    const third = log.add(TITLE(3), { open: true });
    log.commit(slow);
    expect(await consumer.run(SCOPE)).toMatchObject({ events: 2, recomputed: 2 });
    expect(recomputed).toEqual([TITLE(1), TITLE(2)]);
    expect(log.cursor()).toBe('2');
    log.commit(third);
    expect(await consumer.run(SCOPE)).toMatchObject({ events: 1, recomputed: 1 });
    expect(recomputed).toEqual([TITLE(1), TITLE(2), TITLE(3)]);
    expect(log.cursor()).toBe(third);
  });

  it('erro inesperado num título não para a fila inteira: tenta 3 rodadas, depois segue para os próximos e avisa', async () => {
    const log = eventLog();
    const { consumer, recomputed, logs } = consumerOver(log, async (title) => {
      if (title === TITLE(1)) throw Object.assign(new Error('falha SINTETICO com detalhe interno que não vai para o log'), { code: 'FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED' });
      return 1;
    });
    log.add(TITLE(1));
    const good = log.add(TITLE(2));
    const reports = [];
    for (let round = 0; round < 3; round += 1) reports.push(await consumer.run(SCOPE));
    // Duas rodadas esperando (falha passageira se resolve sozinha): o cursor fica antes do evento com erro.
    expect(reports[0]).toMatchObject({ events: 0, recomputed: 0, failed: 1, skipped: 0, blocked: true });
    expect(reports[1]).toMatchObject({ events: 0, recomputed: 0, failed: 1, skipped: 0, blocked: true });
    // Na 3ª, o título com erro fica para trás (avisado) e o resto da fila anda.
    expect(reports[2]).toMatchObject({ events: 2, recomputed: 1, failed: 1, skipped: 1, blocked: false });
    expect(recomputed).toEqual([TITLE(2)]);
    expect(log.cursor()).toBe(good);
    const gaveUp = logs.filter((entry) => entry.context.event === 'fiscal.settlement_link.gave_up');
    expect(gaveUp).toHaveLength(1);
    expect(gaveUp[0]!.context).toMatchObject({ code: 'FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED', financeDocumentId: TITLE(1), attempts: 3 });
    expect(JSON.stringify(logs)).not.toContain('detalhe interno');
  });

  it('falha passageira não fica para trás: a rodada seguinte confere o título e anda', async () => {
    const log = eventLog();
    let calls = 0;
    const { consumer, recomputed, logs } = consumerOver(log, async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('conexão SINTETICO caiu'), { code: 'ECONNRESET' });
      return 1;
    });
    const only = log.add(TITLE(1));
    expect(await consumer.run(SCOPE)).toMatchObject({ events: 0, failed: 1, skipped: 0, blocked: true });
    expect(log.cursor()).toBe('0');
    expect(await consumer.run(SCOPE)).toMatchObject({ events: 1, recomputed: 1, failed: 0, skipped: 0, blocked: false });
    expect(recomputed).toEqual([TITLE(1)]);
    expect(log.cursor()).toBe(only);
    expect(logs.filter((entry) => entry.context.event === 'fiscal.settlement_link.gave_up')).toEqual([]);
  });

  it('FIX-O18: o título deixado para trás vira aviso na trilha (título + só o código), é reconferido a cada rodada e sai do aviso quando volta a conferir', async () => {
    const log = eventLog();
    let broken = true;
    const { consumer, recomputed } = consumerOver(log, async (title) => {
      if (title === TITLE(1) && broken) throw Object.assign(new Error('falha SINTETICO com detalhe interno'), { code: 'FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED' });
      return 1;
    });
    log.add(TITLE(1));
    log.add(TITLE(2));
    for (let round = 0; round < 2; round += 1) expect(await consumer.run(SCOPE)).toMatchObject({ openSkipped: 0, blocked: true });
    expect(await consumer.run(SCOPE)).toMatchObject({ skipped: 1, openSkipped: 1 });
    expect(log.audits).toEqual([{ action: 'fiscal.settlement_link.skipped', financeDocumentId: TITLE(1), code: 'FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED' }]);
    expect(JSON.stringify(log.audits)).not.toContain('detalhe interno');
    // Rodada seguinte, sem evento novo: o título é reconferido e continua falhando → continua no aviso.
    expect(await consumer.run(SCOPE)).toMatchObject({ events: 0, skipped: 0, openSkipped: 1 });
    // Corrigido o defeito: a próxima rodada confere o título e grava a volta.
    broken = false;
    expect(await consumer.run(SCOPE)).toMatchObject({ events: 0, openSkipped: 0, recomputed: 1 });
    expect(recomputed.filter((title) => title === TITLE(1))).toHaveLength(1);
    expect(log.audits.map((entry) => entry.action)).toEqual(['fiscal.settlement_link.skipped', 'fiscal.settlement_link.recovered']);
    expect(await consumer.run(SCOPE)).toMatchObject({ openSkipped: 0, recomputed: 0 });
  });

  it.each([
    ['deadlock (40P01)', { code: '40P01' }],
    ['serialização (40001)', { code: '40001' }],
    ['trava indisponível (55P03)', { code: '55P03' }],
    ['comando cancelado por tempo (57014)', { code: '57014' }],
    ['conexão caiu (classe 08: 08006)', { code: '08006' }],
    ['tempo esgotado pedindo conexão ao pool', { message: 'timeout exceeded when trying to connect' }],
    ['erro do banco embrulhado (causa 40P01)', { code: undefined, cause: { code: '40P01' } }],
  ])('FIX-O18 (S1): erro passageiro — %s — não conta rodada nem descarta: a fila espera (e a rotina fica com falha)', async (_label, shape) => {
    const log = eventLog();
    const { consumer, recomputed } = consumerOver(log, async (title) => {
      if (title === TITLE(1)) throw Object.assign(new Error(shape.message ?? 'passageiro SINTETICO'), shape);
      return 1;
    });
    log.add(TITLE(1));
    log.add(TITLE(2));
    for (let round = 0; round < 5; round += 1) {
      expect(await consumer.run(SCOPE)).toMatchObject({ events: 0, failed: 1, skipped: 0, openSkipped: 0, blocked: true });
    }
    expect(log.cursor()).toBe('0');
    expect(log.audits).toEqual([]);
    expect(recomputed).toEqual([]);
  });

  it('FIX-O18 (S3): o ponto de salvamento do vínculo em memória DESFAZ o que o título com erro gravou (o resto da página fica)', async () => {
    const store = new InMemorySettlementLinkStore();
    const backend = store.consumerBackend({ list: async () => ({ items: [], nextAfterSeq: null }), findBySource: async () => null });
    const link = (fiscalDocumentId: string) => computeSettlementLink({
      fiscal: { id: fiscalDocumentId, status: 'autorizada', totalCents: 10_000, factDate: '2026-12-10' }, withheld: {}, withholdingPending: false, notesOnTitle: [],
      splitStartsOn: null, title: null,
    });
    const good = '11111111-0000-4000-8000-000000000001';
    const bad = '11111111-0000-4000-8000-000000000002';
    await backend.savepoint(undefined, async () => { await store.links.upsert(undefined, SCOPE, link(good)); });
    await expect(backend.savepoint(undefined, async () => {
      await store.links.upsert(undefined, SCOPE, link(bad));
      throw new Error('falha SINTETICO depois de gravar');
    })).rejects.toThrow('falha SINTETICO');
    expect(await store.links.listByFiscalDocument(undefined, SCOPE, good)).toHaveLength(1);
    expect(await store.links.listByFiscalDocument(undefined, SCOPE, bad)).toEqual([]);
  });

  it('FIX-O18 (S1): erro determinístico do banco (22012) continua descartando na 3ª rodada, com o registro na trilha', async () => {
    const log = eventLog();
    const { consumer } = consumerOver(log, async (title) => {
      if (title === TITLE(1)) throw Object.assign(new Error('division by zero'), { code: '22012' });
      return 1;
    });
    log.add(TITLE(1));
    const reports = [await consumer.run(SCOPE), await consumer.run(SCOPE), await consumer.run(SCOPE)];
    expect(reports.map((report) => report.skipped)).toEqual([0, 0, 1]);
    expect(log.audits).toEqual([{ action: 'fiscal.settlement_link.skipped', financeDocumentId: TITLE(1), code: '22012' }]);
  });

  it('FIX-O18: com título deixado para trás e não reconferido, a rotina segue com falha na saúde em TODA rodada (degrada depois de 3)', async () => {
    const log = eventLog();
    const { consumer } = consumerOver(log, async (title) => {
      if (title === TITLE(1)) throw Object.assign(new Error('falha SINTETICO'), { code: 'FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED' });
      return 1;
    });
    log.add(TITLE(1));
    const job = createSettlementLinkJob(() => consumer as unknown as SettlementLinkConsumer<never>);
    const ctx = { scope: SCOPE, database: {} } as unknown as Parameters<ReturnType<typeof createSettlementLinkJob>['run']>[0];
    const codes = [];
    for (let round = 0; round < 5; round += 1) codes.push(await job.run(ctx).then(() => 'ok', (error: { code?: string }) => error.code));
    expect(codes).toEqual(['FISCAL_SETTLEMENT_LINK_RETRYING', 'FISCAL_SETTLEMENT_LINK_RETRYING', 'FISCAL_SETTLEMENT_LINK_SKIPPED',
      'FISCAL_SETTLEMENT_LINK_SKIPPED', 'FISCAL_SETTLEMENT_LINK_SKIPPED']);
  });

  it('a rotina conferencia-liquidacao fica com falha na saúde enquanto um título falha (e quando ele fica para trás)', async () => {
    const stub = (report: { events: number; recomputed: number; failed: number; skipped: number; blocked: boolean; openSkipped: number }) =>
      createSettlementLinkJob(() => ({ run: async () => report }) as unknown as SettlementLinkConsumer<never>);
    const ctx = { scope: SCOPE, database: {} } as unknown as Parameters<ReturnType<typeof createSettlementLinkJob>['run']>[0];
    expect(await stub({ events: 3, recomputed: 2, failed: 0, skipped: 0, blocked: false, openSkipped: 0 }).run(ctx)).toEqual({ processed: 2, failed: 0 });
    await expect(stub({ events: 0, recomputed: 0, failed: 1, skipped: 0, blocked: true, openSkipped: 0 }).run(ctx)).rejects.toMatchObject({ code: 'FISCAL_SETTLEMENT_LINK_RETRYING' });
    await expect(stub({ events: 2, recomputed: 1, failed: 1, skipped: 1, blocked: false, openSkipped: 1 }).run(ctx)).rejects.toMatchObject({ code: 'FISCAL_SETTLEMENT_LINK_SKIPPED' });
  });
});
