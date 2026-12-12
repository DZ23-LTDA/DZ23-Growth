import { describe, expect, it } from 'vitest';

import {
  OPEN_MANIFESTS_JOB,
  createMdfeOriginReader,
  createOpenManifestsJob,
  mdfePreviewHash,
  openDaysSince,
  scanOpenManifests,
} from '../api/src/fiscal/manifest/index.js';
import { APARECIDA, COMPANY_A, FakeMdfeProvider, TENANT, cargaPropriaInput, fiscalCtx, manifestCtx, mdfeHarness, seedFleet, withOpenManifests } from './helpers/manifest-fixtures.js';

import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';
import type { MdfeOriginPayload } from '../api/src/fiscal/manifest/index.js';

/*
 * F4-M3 (REQ-F4-109): rotina `manifestos-abertos` — alerta do sino "manifesto aberto há N dias", UM por MDF-e por dia,
 * pelo estado guardado no DZ23 (PEND-68: a consulta de não encerrados ainda não tem rota no contrato, ONB-172); se o
 * provedor oferecer `listOpenManifests`, a lista dele manda. Nunca emite, encerra nem cancela. SINTETICO.
 */
const scope = { tenantId: TENANT, companyId: COMPANY_A };
const day = (iso: string) => new Date(iso);

async function openMdfe(provider?: FakeMdfeProvider) {
  const harness = mdfeHarness(provider ? { provider } : {});
  const fleet = await seedFleet(harness.manifests);
  const { manifest } = await harness.service.create(manifestCtx(), {
    ...cargaPropriaInput({ tractor: fleet.tractor.id, driver: fleet.driver1.id }), idempotencyKey: 'manifesto-aberto-SINTETICO',
  });
  const origin = await createMdfeOriginReader(harness.manifests).read(undefined, scope, { kind: 'manifesto', id: manifest.id }, { actorId: 'x' });
  const { document } = await harness.issuance.issue(fiscalCtx(), {
    origin: { kind: 'manifesto', id: manifest.id }, type: 'mdfe', establishmentId: manifest.establishmentId,
    previewHash: mdfePreviewHash(origin.payload as unknown as MdfeOriginPayload), idempotencyKey: 'emissao-mdfe-aberto-SINTETICO',
  });
  return { harness, fleet, manifest, document };
}

describe('rotina manifestos-abertos', () => {
  it('conta dias inteiros desde a autorização', () => {
    expect(openDaysSince('2026-12-10T15:00:01.000Z', day('2026-12-11T15:00:00.000Z'))).toBe(0);
    expect(openDaysSince('2026-12-10T15:00:01.000Z', day('2026-12-13T16:00:00.000Z'))).toBe(3);
  });

  it('manifesto aberto há 3 dias gera um alerta por dia, não mais', async () => {
    const { harness, document, manifest } = await openMdfe();
    const deps = { backend: harness.backend, manifests: harness.manifests };
    // Menos de 1 dia: sem alerta.
    expect(await scanOpenManifests(deps, scope, day('2026-12-11T10:00:00.000Z'), '2026-12-11')).toEqual({ open: 1, alerted: 0, source: 'dz23' });
    // Dias 1, 2 e 3: um alerta por dia, mesmo rodando várias vezes no mesmo dia.
    for (const [at, today] of [['2026-12-11T16:00:00.000Z', '2026-12-11'], ['2026-12-12T16:00:00.000Z', '2026-12-12'], ['2026-12-13T16:00:00.000Z', '2026-12-13']] as const) {
      expect((await scanOpenManifests(deps, scope, day(at), today)).alerted).toBe(1);
      expect((await scanOpenManifests(deps, scope, day(at), today)).alerted).toBe(0);
    }
    const alerts = await harness.manifests.repository.listOpenAlerts(undefined, scope);
    expect(alerts).toHaveLength(3);
    expect(alerts.map((alert) => [alert.alertDate, alert.openDays]).sort()).toEqual([['2026-12-11', 1], ['2026-12-12', 2], ['2026-12-13', 3]]);
    expect(alerts.every((alert) => alert.documentId === document.id && alert.manifestId === manifest.id && alert.accessKey === document.accessKey)).toBe(true);
    // A rotina nunca fala com o provedor para emitir, encerrar ou cancelar.
    expect(harness.provider.events).toHaveLength(0);
    expect(harness.provider.cancelled).toHaveLength(0);
  });

  it('MDF-e encerrado (protocolo do 110112) não gera alerta', async () => {
    const { harness, document } = await openMdfe();
    harness.setNow(day('2026-12-11T13:00:00.000Z'));
    const input = { uf: 'GO', cityIbge: APARECIDA, closedOn: '2026-12-11' };
    const preview = await harness.events.previewClose(fiscalCtx(), document.id, input);
    await harness.events.close(fiscalCtx(), document.id, { ...input, previewHash: preview.previewHash, idempotencyKey: 'encerrar-rotina-SINTETICO' });
    expect(await scanOpenManifests({ backend: harness.backend, manifests: harness.manifests }, scope, day('2026-12-14T16:00:00.000Z'), '2026-12-14'))
      .toEqual({ open: 0, alerted: 0, source: 'dz23' });
  });

  it('com a porta listOpenManifests do provedor, a lista dele manda (PEND-68 opcional)', async () => {
    const provider = withOpenManifests(new FakeMdfeProvider(), []);
    const { harness } = await openMdfe(provider);
    const report = await scanOpenManifests({ backend: harness.backend, manifests: harness.manifests, providers: harness.providers }, scope, day('2026-12-13T16:00:00.000Z'), '2026-12-13');
    expect(report).toEqual({ open: 0, alerted: 0, source: 'provedor' });
  });

  it('sem a porta (adaptador atual) vale o estado do DZ23', async () => {
    const { harness } = await openMdfe();
    const report = await scanOpenManifests({ backend: harness.backend, manifests: harness.manifests, providers: harness.providers }, scope, day('2026-12-13T16:00:00.000Z'), '2026-12-13');
    expect(report).toEqual({ open: 1, alerted: 1, source: 'dz23' });
  });

  it('a rotina reconsulta os eventos pendentes e depois alerta; sem roteador, só alerta', async () => {
    const { harness } = await openMdfe();
    const calls: string[] = [];
    const job = createOpenManifestsJob(async () => ({
      scan: { backend: harness.backend, manifests: harness.manifests },
      events: { async reconcilePending() { calls.push('reconcile'); return { processed: 0, registered: 0, failed: 0 }; } },
      audit: async () => undefined,
    }));
    expect(job.name).toBe(OPEN_MANIFESTS_JOB);
    expect(job.everyMs).toBe(15 * 60_000);
    const ctx = { now: day('2026-12-12T16:00:00.000Z'), today: '2026-12-12', scope, timeZone: 'America/Sao_Paulo' } as unknown as FinanceJobContext;
    expect(await job.run(ctx)).toEqual({ processed: 1, failed: 0 });
    expect(calls).toEqual(['reconcile']);
    const withoutRouter = createOpenManifestsJob(async () => ({ scan: { backend: harness.backend, manifests: harness.manifests }, events: null, audit: async () => undefined }));
    expect(await withoutRouter.run({ ...ctx, now: day('2026-12-13T16:00:00.000Z'), today: '2026-12-13' } as unknown as FinanceJobContext)).toEqual({ processed: 1, failed: 0 });
  });
});
