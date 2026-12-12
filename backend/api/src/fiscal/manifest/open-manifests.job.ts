/**
 * F4-M3: rotina `manifestos-abertos` do worker fiscal (`worker:fiscal`). A cada 15 min, por empresa:
 *  1. reconsulta os eventos de encerramento e de inclusão de condutor sem prova (`MdfeEventsService.reconcilePending`):
 *     reenvia com a MESMA chave de idempotência ao provedor que emitiu e grava o resultado — "encerrado" só com o
 *     protocolo do 110112;
 *  2. alerta de manifesto aberto: cada MDF-e autorizado e não encerrado há 1 dia ou mais ganha UM alerta por dia
 *     ("manifesto aberto há N dias") em `fiscal_manifest_open_alerts` — a fonte do sino (I7). A SEFAZ recusa MDF-e novo
 *     com manifesto não encerrado há mais de 5 dias para a placa (rej. 462) ou há mais de 30 dias para o emitente
 *     (rej. 686) — MOC MDF-e 3.00b Anexo I.
 *
 * De onde vem "aberto" (PEND-68, ONB-172 sem rota no contrato): do estado guardado no DZ23 (MDF-e autorizado sem o
 * protocolo do encerramento). Se o provedor oferecer `listOpenManifests` (porta opcional da D1b; serviço "Consulta MDF-e
 * não encerrados", MOC MDF-e 3.00b §4.4), a lista dele manda: só os MDF-e que o provedor diz abertos geram alerta; se a
 * chamada falhar, vale o estado do DZ23. Nunca emite, encerra nem cancela por conta própria (regra 6): só consulta e
 * alerta. Sem o roteador de provedores ligado, só o passo 2 roda (pelo estado do DZ23).
 *
 * Junção (`scheduler/fiscal-jobs.ts`):
 *   import { openManifestsFiscalJob } from '../fiscal/manifest/open-manifests.job.js';
 *   … FISCAL_JOBS = [..., openManifestsFiscalJob];
 * e em `scheduler/fiscal.main.ts`: `useOpenManifestsProviders(() => fiscalProviders.router);`.
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { fiscalReferenceMunicipalityNames } from '../dce/dce-data.js';
import { FiscalReferenceService, PostgresFiscalReferenceRepository } from '../../fiscal-reference/index.js';
import { postgresFiscalIssuanceBackend } from '../issuance/fiscal-document.repository.js';
import { postgresManifestBackend } from './manifest.repository.js';
import { MdfeEventsService } from './mdfe-events.service.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { FiscalIssuanceBackend } from '../issuance/fiscal-document.repository.js';
import type { FiscalDocumentRow, FiscalProviderResolver, FiscalScope } from '../issuance/fiscal-document.types.js';
import type { ManifestBackend } from './manifest.repository.js';
import type { MdfeSystemAudit } from './mdfe-events.service.js';

export const OPEN_MANIFESTS_JOB = 'manifestos-abertos';
export const OPEN_MANIFESTS_EVERY_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

export interface OpenManifestsScanDeps<Tx = unknown> {
  backend: FiscalIssuanceBackend<Tx>;
  manifests: ManifestBackend<Tx>;
  /** Roteador da D5 (porta opcional `listOpenManifests` do provedor). Sem ele: estado do DZ23. */
  providers?: FiscalProviderResolver | null;
}

export interface OpenManifestsScanReport {
  open: number;
  alerted: number;
  /** De onde veio a lista de abertos: o estado do DZ23 ou o provedor. */
  source: 'dz23' | 'provedor';
}

/** Dias inteiros desde a autorização. */
export function openDaysSince(authorizedAt: string, now: Date): number {
  const at = Date.parse(authorizedAt);
  return Number.isFinite(at) ? Math.floor((now.getTime() - at) / DAY_MS) : 0;
}

/** Referências que o provedor diz abertas, por estabelecimento; `null` = sem a porta ou a chamada falhou. */
async function providerOpenReferences(providers: FiscalProviderResolver, scope: FiscalScope, rows: readonly FiscalDocumentRow[]): Promise<Set<string> | null> {
  const references = new Set<string>();
  const asked = new Set<string>();
  for (const row of rows) {
    const key = `${row.providerId}|${row.environment}|${row.establishmentId}`;
    if (asked.has(key)) continue;
    asked.add(key);
    try {
      const resolved = await providers.forDocument(scope, row);
      if (!resolved.client.listOpenManifests) return null;
      for (const item of await resolved.client.listOpenManifests(resolved.context, { cnpj: resolved.context.emitterCnpj })) references.add(item.reference);
    } catch {
      return null;
    }
  }
  return references;
}

/**
 * Alerta "manifesto aberto há N dias" — um por MDF-e por dia (`today` = dia de negócio da empresa). Devolve quantos
 * MDF-e estão abertos e quantos alertas novos foram gravados.
 */
export async function scanOpenManifests<Tx>(deps: OpenManifestsScanDeps<Tx>, scope: FiscalScope, now: Date, today: string): Promise<OpenManifestsScanReport> {
  // F4-FIX-DS-C (C-07): só os MDF-e ainda abertos, numa consulta (sem varrer todos os autorizados nem parar em 10.000).
  const candidates = await deps.backend.transaction(scope, async (tx) => {
    const open: FiscalDocumentRow[] = [];
    for (const id of await deps.manifests.repository.openMdfes(tx, scope)) {
      const row = await deps.backend.repository.findById(tx, scope, id);
      if (row && row.origin.kind === 'manifesto' && row.authorizedAt) open.push(row);
    }
    return open;
  });
  const fromProvider = deps.providers && candidates.length > 0 ? await providerOpenReferences(deps.providers, scope, candidates) : null;
  const open = fromProvider ? candidates.filter((row) => fromProvider.has(row.reference)) : candidates;
  const alerted = await deps.manifests.transaction(scope, async (tx) => {
    let count = 0;
    for (const row of open) {
      const days = openDaysSince(row.authorizedAt!, now);
      if (days < 1) continue;
      const inserted = await deps.manifests.repository.insertOpenAlert(tx, scope, {
        manifestId: row.origin.id, documentId: row.id, alertDate: today, openDays: days, authorizedAt: row.authorizedAt!, accessKey: row.accessKey,
      });
      if (inserted) count += 1;
    }
    return count;
  });
  return { open: open.length, alerted, source: fromProvider ? 'provedor' : 'dz23' };
}

/* ------------------------------------------------------------------------------------------------
 * Rotina do worker
 * ---------------------------------------------------------------------------------------------- */

export interface OpenManifestsRuntime<Tx = unknown> {
  scan: OpenManifestsScanDeps<Tx>;
  /** Sem roteador de provedores: `null` (não reconsulta eventos). */
  events: Pick<MdfeEventsService<Tx>, 'reconcilePending'> | null;
  audit: MdfeSystemAudit;
}

export function createOpenManifestsJob(runtime: (ctx: FinanceJobContext) => Promise<OpenManifestsRuntime | null>): FinanceJob {
  return {
    name: OPEN_MANIFESTS_JOB,
    everyMs: OPEN_MANIFESTS_EVERY_MS,
    async run(ctx) {
      const built = await runtime(ctx);
      if (!built) return { processed: 0, failed: 0 };
      const reconciled = built.events ? await built.events.reconcilePending(ctx.scope, { audit: built.audit }) : { processed: 0, registered: 0, failed: 0 };
      const scanned = await scanOpenManifests(built.scan, ctx.scope, ctx.now, ctx.today);
      return { processed: reconciled.processed + scanned.alerted, failed: reconciled.failed };
    },
  };
}

type ProvidersFactory = (ctx: FinanceJobContext) => FiscalProviderResolver | null;
const providerFactory: { current: ProvidersFactory } = { current: () => null };

/** Liga o roteador de provedores (D5) a esta rotina (`fiscal.main.ts` chama antes da primeira rodada). */
export function useOpenManifestsProviders(factory: ProvidersFactory): void {
  providerFactory.current = factory;
}

/** Monta a rotina com o ambiente do processo (dados pelo papel dz23_app, RLS da empresa da rodada). */
export async function defaultOpenManifestsRuntime(ctx: FinanceJobContext): Promise<OpenManifestsRuntime<DatabaseTransaction>> {
  const providers = providerFactory.current(ctx);
  const backend = postgresFiscalIssuanceBackend(ctx.database);
  const manifests = postgresManifestBackend(ctx.database, fiscalReferenceMunicipalityNames(new FiscalReferenceService({ repository: new PostgresFiscalReferenceRepository(ctx.database) })));
  const config = ConfigService.fromEnv();
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const systemRequest = { id: `worker:${OPEN_MANIFESTS_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const audit: MdfeSystemAudit = (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, {
    ...event, scope, actorKind: 'system', actorId: 'sistema:manifestos-abertos',
  }, tx as DatabaseTransaction | undefined);
  const clock = { now: () => new Date(ctx.now.getTime()) };
  return {
    scan: { backend, manifests, providers },
    events: providers ? new MdfeEventsService({ backend, manifests, providers, clock }) : null,
    audit,
  };
}

export const openManifestsFiscalJob: FinanceJob = createOpenManifestsJob(defaultOpenManifestsRuntime as (ctx: FinanceJobContext) => Promise<OpenManifestsRuntime | null>);
