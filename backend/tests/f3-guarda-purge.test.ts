import { describe, expect, it } from 'vitest';

import {
  PRIVACY_PURGE_BATCH,
  PRIVACY_PURGE_DEFAULT_MODE,
  PRIVACY_PURGE_JOB,
  createPrivacyPurgeJob,
  privacyPurgeModeFrom,
  runPrivacyPurge,
} from '../api/src/privacy/retention/retention-purge.job.js';
import { DELETED_RECORD_RESOURCES } from '../api/src/privacy/retention/deleted-records.js';
import { workspaceRecordResources } from '../api/src/workspace-records/workspace-records.types.js';
import { PRIVACY_JOBS } from '../api/src/scheduler/privacy-jobs.js';

import type { PrivacyPurgeCounts, PrivacyPurgeMode, PrivacyPurgeRuntime } from '../api/src/privacy/retention/retention-purge.job.js';
import type { DeletedRecordsBatch } from '../api/src/privacy/retention/deleted-records.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';

/*
 * F3-EXPURGO: a rotina do worker que elimina ao fim da guarda (em memória; o Postgres está em f3-guarda.integration.test.ts).
 *   - modo SIMULAR por padrão (decisão F3-GUARDA-D1: até a dona ratificar a matriz, PEND-07): só conta;
 *   - modo real só com PRIVACY_PURGE_MODE=real (qualquer outro valor → simular);
 *   - real: lotes pequenos até acabar (ou o teto de lotes), um evento de trilha por lote que eliminou, só com contagens.
 */
const scope = { tenantId: 't-1', companyId: 'c-1' };

function counts(mode: PrivacyPurgeMode, eliminated: number, remaining: number, files = 0): PrivacyPurgeCounts {
  return {
    runId: `run-${Math.random().toString(36).slice(2)}`, mode, businessDate: '2026-12-09', policyVersion: 1,
    retentionRecords: { expired: eliminated + remaining, held: 1, postponed: 0, eliminated },
    statementFiles: { expired: files, held: 0, postponed: 0, eliminated: mode === 'real' ? files : 0 },
    providerNotices: { pastPolicy: 0, bodyStored: false, eliminated: 0 },
    ledgerPendingDecision: 4,
    remaining,
  };
}

function fakeRuntime(script: PrivacyPurgeCounts[], texts: DeletedRecordsBatch[] = []) {
  const calls: Array<{ mode: PrivacyPurgeMode; limit: number }> = [];
  const audits: Array<Omit<AuditEvent, 'scope'>> = [];
  const runtime: PrivacyPurgeRuntime<string> = {
    transaction: async (_scope, work) => work('tx'),
    purgeBatch: async (_tx, _scope, mode, limit) => {
      calls.push({ mode, limit });
      const next = script.shift();
      if (!next) throw new Error('sem roteiro');
      return next;
    },
    purgeDeletedRecords: async () => ({ runId: 'run-d', expired: 0, held: 0, eliminated: 0, remaining: 0 }),
    purgeTeamChatTexts: async () => texts.shift() ?? { runId: 'run-t', expired: 0, held: 0, eliminated: 0, remaining: 0 },
    audit: async (_scope, event) => { audits.push(event); },
  };
  return { runtime, calls, audits };
}

describe('texto antigo de conversa da equipe', () => {
  it('sai em lotes, com um evento de trilha por lote, e o relatório soma o que saiu', async () => {
    const lot = (eliminated: number, remaining: number): DeletedRecordsBatch => ({ runId: 'run-t', expired: eliminated + remaining, held: 1, eliminated, remaining });
    const { runtime, audits } = fakeRuntime([counts('real', 0, 0)], [lot(2, 1), lot(1, 0)]);
    const report = await runPrivacyPurge(runtime, scope, 'real', async () => undefined, { limit: 2 });
    expect(report.teamChatTexts).toEqual({ expired: 0, held: 1, eliminated: 3 });
    expect(audits.map((event) => event.summary)).toEqual([
      'Eliminação definitiva: 2 texto(s) antigo(s) de conversa da equipe que passaram do prazo de guarda; 1 para o próximo lote.',
      'Eliminação definitiva: 1 texto(s) antigo(s) de conversa da equipe que passaram do prazo de guarda; 0 para o próximo lote.',
    ]);
  });
});

describe('F3-EXPURGO: modo', () => {
  it('padrão é simular; só "real" (exato) COM a ratificação da matriz liga a eliminação (F3-FIX9 item 14)', () => {
    expect(PRIVACY_PURGE_DEFAULT_MODE).toBe('simular');
    expect(privacyPurgeModeFrom(undefined)).toBe('simular');
    expect(privacyPurgeModeFrom('')).toBe('simular');
    expect(privacyPurgeModeFrom('REAL')).toBe('simular');
    expect(privacyPurgeModeFrom('sim')).toBe('simular');
    expect(privacyPurgeModeFrom('real')).toBe('simular');
    expect(privacyPurgeModeFrom('real', 'true')).toBe('real');
  });

  it('a rotina está registrada para a junção do worker (nome em kebab-case, 1 vez por dia)', () => {
    expect(PRIVACY_JOBS.map((job) => job.name)).toEqual([PRIVACY_PURGE_JOB]);
    expect(PRIVACY_PURGE_JOB).toBe('lgpd-expurgo-guarda');
    expect(PRIVACY_JOBS[0]!.everyMs).toBe(24 * 60 * 60 * 1000);
  });
});

describe('SEG-13: registro excluído no dia a dia', () => {
  const batches = (script: Array<[expired: number, eliminated: number]>, held = 0) => {
    const asked: Array<{ mode: PrivacyPurgeMode; limit: number }> = [];
    const run = async (_tx: string, _scope: unknown, mode: PrivacyPurgeMode, limit: number) => {
      asked.push({ mode, limit });
      const [expired, eliminated] = script.shift()!;
      return { runId: `run-${asked.length}`, expired, held, eliminated, remaining: mode === 'real' ? expired - eliminated : 0 };
    };
    return { asked, run };
  };

  it('simular: uma contagem, nada eliminado, nenhuma trilha', async () => {
    const { runtime, audits } = fakeRuntime([counts('simular', 0, 0)]);
    const { asked, run } = batches([[3, 0]]);
    const report = await runPrivacyPurge({ ...runtime, purgeDeletedRecords: run }, scope, 'simular', async () => undefined);
    expect(asked).toEqual([{ mode: 'simular', limit: PRIVACY_PURGE_BATCH }]);
    expect(report.deletedRecords).toEqual({ expired: 3, held: 0, eliminated: 0 });
    expect(audits).toEqual([]);
  });

  it('real: lotes até acabar, com uma trilha por lote que só tem contagens', async () => {
    const { runtime, audits } = fakeRuntime([counts('real', 0, 0)]);
    const { asked, run } = batches([[5, 2], [3, 2], [1, 1]]);
    const report = await runPrivacyPurge({ ...runtime, purgeDeletedRecords: run }, scope, 'real', async () => undefined, { limit: 2 });
    expect(asked).toHaveLength(3);
    expect(report.deletedRecords).toEqual({ expired: 0, held: 0, eliminated: 5 });
    expect(audits.map((event) => [event.action, event.recordId, event.actorKind])).toEqual([1, 2, 3].map((n) => ['privacy.retention.purge', `run-${n}`, 'system']));
    expect(audits[0]!.after).toEqual({ runId: 'run-1', expired: 5, held: 0, eliminated: 2, remaining: 3 });
  });

  it('real: para no teto de lotes e quando um processo segura tudo', async () => {
    const capped = batches([[9, 1], [8, 1], [7, 1]]);
    await runPrivacyPurge({ ...fakeRuntime([counts('real', 0, 0)]).runtime, purgeDeletedRecords: capped.run }, scope, 'real', async () => undefined, { limit: 1, maxBatches: 2 });
    expect(capped.asked).toHaveLength(2);
    const waiting = batches([[0, 0]], 4);
    const report = await runPrivacyPurge({ ...fakeRuntime([counts('real', 0, 0)]).runtime, purgeDeletedRecords: waiting.run }, scope, 'real', async () => undefined);
    expect(waiting.asked).toHaveLength(1);
    expect(report.deletedRecords).toEqual({ expired: 0, held: 4, eliminated: 0 });
  });

  it('só entra o que nenhuma lei manda guardar', () => {
    const kept = workspaceRecordResources.filter((resource) => !(DELETED_RECORD_RESOURCES as readonly string[]).includes(resource));
    expect(kept).toEqual([
      'contacts', 'products', 'deals', 'finance', 'finance-categories', 'finance-cost-centers', 'inventory', 'documents', 'contracts', 'purchases', 'modules',
      'health-score-settings', 'companies', 'users', 'financial-documents', 'pos-suspended-sales', 'pos-quotes', 'pos-returns', 'pos-commission-rules',
      'pos-commissions', 'pos-operators', 'pos-audit',
    ]);
  });
});

describe('F3-EXPURGO: rodada por empresa', () => {
  it('simular: uma chamada, nada eliminado, nenhuma trilha (o banco grava a simulação em privacy_purge_runs)', async () => {
    const { runtime, calls, audits } = fakeRuntime([{ ...counts('simular', 0, 0), retentionRecords: { expired: 1, held: 1, postponed: 0, eliminated: 0 } }]);
    const report = await runPrivacyPurge(runtime, scope, 'simular', async () => undefined);
    expect(calls).toEqual([{ mode: 'simular', limit: PRIVACY_PURGE_BATCH }]);
    expect(audits).toEqual([]);
    expect(report).toMatchObject({ mode: 'simular', batches: 1, eliminated: 0, wouldEliminate: 1, held: 1 });
  });

  it('real: lotes até acabar; um evento de trilha por lote que eliminou, só com contagens (sem dado pessoal)', async () => {
    const { runtime, calls, audits } = fakeRuntime([counts('real', 2, 1, 1), counts('real', 1, 0)]);
    let checkpoints = 0;
    const report = await runPrivacyPurge(runtime, scope, 'real', async () => { checkpoints += 1; }, { limit: 2 });
    expect(calls).toEqual([{ mode: 'real', limit: 2 }, { mode: 'real', limit: 2 }]);
    // Dois lotes da guarda e as conferências dos excluídos no dia a dia e dos textos antigos da equipe.
    expect(checkpoints).toBe(4);
    expect(report).toMatchObject({ mode: 'real', batches: 2, eliminated: 4 });
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({ action: 'privacy.retention.purge', resource: 'privacy_requests', actorKind: 'system' });
    expect(audits[0]!.summary).toMatch(/2 registro\(s\) de guarda e 1 arquivo\(s\) de extrato eliminados/u);
    expect(audits[0]!.summary).toMatch(/razão e trilha de auditoria não são apagados/u);
  });

  it('real: para no teto de lotes mesmo com resto (a próxima rodada continua)', async () => {
    const { runtime, calls } = fakeRuntime([counts('real', 1, 5), counts('real', 1, 4), counts('real', 1, 3)]);
    const report = await runPrivacyPurge(runtime, scope, 'real', async () => undefined, { limit: 1, maxBatches: 2 });
    expect(calls).toHaveLength(2);
    expect(report).toMatchObject({ batches: 2, eliminated: 2, remaining: 4 });
  });

  it('a rotina do worker usa o modo do ambiente montado e devolve processed = eliminados', async () => {
    const { runtime } = fakeRuntime([counts('simular', 0, 0)]);
    const job = createPrivacyPurgeJob(() => ({ runtime, mode: 'simular' }));
    const ctx = { now: new Date('2026-12-09T12:00:00Z'), scope, logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      checkpoint: async () => undefined } as unknown as FinanceJobContext;
    expect(await job.run(ctx)).toEqual({ processed: 0, failed: 0 });
  });
});
