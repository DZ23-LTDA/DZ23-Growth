import { postgresFiscalIssuanceBackend } from './fiscal-document.repository.js';

import type { DatabaseService } from '../../database/index.js';
import type { FiscalIssuanceBackend } from './fiscal-document.repository.js';
import type { FiscalScope } from './fiscal-document.types.js';

/**
 * F4-H5 (REQ-F4-081, LGPD): prazo MÁXIMO de guarda do corpo da 1ª transmissão (`fiscal_documents.provider_request`, cifrado,
 * com CPF e endereço do destinatário e do condutor). O corpo existe só para o reenvio com a MESMA referência (ONB-021); o
 * serviço já o apaga quando a nota sai da incerteza. Nota presa (situação incerta, contingência, processando, ou erro de envio
 * que o emissor disse não ter) guardava o corpo sem fim.
 *
 * Ruling da H5 (evidencias/F04/H5H6/README.md): 30 dias da reserva da nota (`created_at`, o instante em que o corpo foi
 * gravado). Passa com folga do maior prazo de transmissão de nota emitida em contingência previsto no manual de contingência da
 * NF-e (168 horas) e de 4 semanas de reconsultas. Depois disso, o reenvio com a mesma referência deixa de existir: se o
 * emissor disser que não tem a nota, a tentativa nova (referência nova, `retry`) resolve. A nota, a situação e o XML nunca
 * mudam (o gatilho de guarda só deixa apagar o corpo).
 *
 * Rotina `corpo-envio-vencido` do worker fiscal, uma vez por dia de negócio de cada empresa (madrugada local), como dz23_app
 * com RLS da empresa da rodada. Cada nota numa transação própria, pela versão da linha (quem mudou a nota no meio ganha).
 */
export const PROVIDER_REQUEST_RETENTION_JOB = 'corpo-envio-vencido';
export const PROVIDER_REQUEST_MAX_RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
const BATCH = 200;

/** Quem registra a falha da rodada (o logger do worker); só recebe dados SANITIZADOS. */
export interface ProviderRequestRetentionLogger {
  error(payload: Record<string, unknown>, message: string): void;
}

/**
 * FIX-O9 (item 24): o motivo da falha sem payload nem dado pessoal — só o nome da classe do erro e o código (SQLSTATE ou código
 * do domínio, se for texto curto de letras, dígitos e `_`). A mensagem do erro NUNCA vai para o log (pode trazer o corpo).
 */
function sanitizedFailure(error: unknown): { errorName: string; errorCode: string | null } {
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,60}$/u.test(error.name) ? error.name : 'desconhecido';
  const code = (error as { code?: unknown } | null)?.code;
  return { errorName: name, errorCode: typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/u.test(code) ? code : null };
}

export async function purgeStaleProviderRequests<Tx>(backend: FiscalIssuanceBackend<Tx>, scope: FiscalScope, now: Date,
  options: { limit?: number; logger?: ProviderRequestRetentionLogger } = {}): Promise<{ processed: number; failed: number }> {
  const before = new Date(now.getTime() - PROVIDER_REQUEST_MAX_RETENTION_DAYS * DAY_MS);
  const due = await backend.transaction(scope, (tx) => backend.repository.staleProviderRequests(tx, scope, before, options.limit ?? BATCH));
  let processed = 0;
  let failed = 0;
  for (const item of due) {
    try {
      const cleared = await backend.transaction(scope, (tx) => backend.repository.clearProviderRequest(tx, scope, item.id, item.rowVersion, now));
      if (cleared) processed += 1;
    } catch (error) {
      failed += 1;
      options.logger?.error({ event: 'fiscal_provider_request_purge_failed', documentId: item.id, ...sanitizedFailure(error) },
        'não foi possível apagar o corpo vencido da 1ª transmissão; a próxima rodada tenta de novo');
    }
  }
  return { processed, failed };
}

export type ProviderRequestRetentionJobContext = {
  now: Date;
  scope: { tenantId: string; companyId: string };
  database: DatabaseService;
  logger?: ProviderRequestRetentionLogger;
};

export const providerRequestRetentionFiscalJob = {
  name: PROVIDER_REQUEST_RETENTION_JOB,
  everyMs: 24 * 60 * 60 * 1000,
  oncePerBusinessDay: true,
  notBeforeHour: 2,
  async run(ctx: ProviderRequestRetentionJobContext): Promise<{ processed: number; failed: number }> {
    return purgeStaleProviderRequests(postgresFiscalIssuanceBackend(ctx.database), { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId }, ctx.now,
      ctx.logger ? { logger: ctx.logger } : {});
  },
} as const;
