import { describe, expect, it } from 'vitest';

import { InMemoryFiscalArchiveRepository } from '../api/src/fiscal/archive/in-memory-archive.repository.js';
import { ARCHIVED_EVENT_KINDS } from '../api/src/fiscal/archive/archive.types.js';
import { MdfeEventsService, previewMdfeIssue } from '../api/src/fiscal/manifest/index.js';
import { APARECIDA, COMPANY_A, TENANT, cargaPropriaInput, fiscalCtx, manifestCtx, mdfeHarness, registeredEvent, seedFleet } from './helpers/manifest-fixtures.js';

import type { FiscalArchiveContext, FiscalFileStoreInput } from '../api/src/fiscal/archive/archive.types.js';

/*
 * F4-FIX-O7 (item 1): a guarda legal do XML de evento do MDF-e (encerramento, condutor, DF-e) e do CT-e não depende do log.
 * O nSeqEvento do emissor é gravado com o evento registrado, na MESMA transação, e a rotina `arquivo-fiscal-pendente` repesca
 * o evento registrado que ficou sem `xml_evento` — falhou a guarda da primeira leitura (Focus) ou o emissor não manda o XML na
 * resposta (open_notas_br). Provedor falso SINTETICO.
 */
const SCOPE = { tenantId: TENANT, companyId: COMPANY_A };

async function authorized(options: { failArchive: boolean }) {
  const harness = mdfeHarness();
  const fleet = await seedFleet(harness.manifests, []);
  const { manifest } = await harness.service.create(manifestCtx(), { ...cargaPropriaInput({ tractor: fleet.tractor.id, driver: fleet.driver1.id }), idempotencyKey: 'manifesto-o7-SINTETICO' });
  const preview = await previewMdfeIssue(harness.manifests, manifestCtx(), manifest.id);
  const { document } = await harness.issuance.issue(fiscalCtx(), {
    origin: preview.origin, type: preview.type, establishmentId: preview.establishmentId, previewHash: preview.previewHash, idempotencyKey: 'emissao-mdfe-o7-SINTETICO',
  });
  harness.setNow(new Date('2026-12-11T13:00:00.000Z'));
  const stored: FiscalFileStoreInput[] = [];
  const archive = {
    store: async (_tx: unknown, _ctx: FiscalArchiveContext, input: FiscalFileStoreInput) => {
      if (options.failArchive) throw Object.assign(new Error('arquivo fora do ar (SINTETICO)'), { code: 'FISCAL_ARCHIVE_STORAGE_FAILED' });
      stored.push(input);
      return { fileId: 'arquivo-SINTETICO', sha256: 'a'.repeat(64), replay: false };
    },
  };
  const events = new MdfeEventsService({ backend: harness.backend, manifests: harness.manifests, providers: harness.providers, clock: harness.clock, archive });
  const pendingArchive = new InMemoryFiscalArchiveRepository(harness.backend, {});
  return { harness, fleet, document, events, stored, pendingArchive };
}

describe('F4-FIX-O7 item 1: guarda do XML de evento do MDF-e nasce com o evento', () => {
  it('a guarda da 1ª leitura falhou: o evento registrado vira pendência da rotina, com o nSeqEvento do emissor', async () => {
    const { harness, fleet, document, events, pendingArchive } = await authorized({ failArchive: true });
    harness.provider.eventScript = (kind) => ({ ...registeredEvent(kind), sequence: 2, xml: new Uint8Array(Buffer.from('<procEventoMDFe>SINTETICO</procEventoMDFe>')) });
    const preview = await events.previewAddDriver(fiscalCtx(), document.id, { driverId: fleet.driver2.id });
    const result = await events.addDriver(fiscalCtx(), document.id, { driverId: fleet.driver2.id, previewHash: preview.previewHash, idempotencyKey: 'incluir-condutor-o7-SINTETICO' });
    expect(result.event).toMatchObject({ kind: 'inclusao_condutor', result: 'registrado' });
    expect(harness.backend.memory.eventProviderSequence(result.event.id)).toBe(2);
    const pending = await pendingArchive.pending(undefined, SCOPE, 50, '2026-12-11T13:00:00.000Z');
    expect(pending.filter((item) => item.missing === 'xml_evento')).toEqual([
      expect.objectContaining({ missing: 'xml_evento', event: { id: result.event.id, kind: 'inclusao_condutor', sequence: 2 } }),
    ]);
  });

  it('emissor sem o XML na resposta (open_notas_br): o encerramento registrado já nasce pendente para a rotina', async () => {
    const { harness, document, events, stored, pendingArchive } = await authorized({ failArchive: false });
    harness.provider.eventScript = (kind) => registeredEvent(kind);
    const preview = await events.previewClose(fiscalCtx(), document.id, { uf: 'GO', cityIbge: APARECIDA, closedOn: '2026-12-11' });
    const result = await events.close(fiscalCtx(), document.id, { uf: 'GO', cityIbge: APARECIDA, closedOn: '2026-12-11', previewHash: preview.previewHash, idempotencyKey: 'encerrar-o7-SINTETICO' });
    expect(result.event).toMatchObject({ kind: 'encerramento', result: 'registrado' });
    expect(stored).toHaveLength(0);
    const pending = await pendingArchive.pending(undefined, SCOPE, 50, '2026-12-11T13:00:00.000Z');
    expect(pending.filter((item) => item.missing === 'xml_evento')).toEqual([
      expect.objectContaining({ event: { id: result.event.id, kind: 'encerramento', sequence: 1 } }),
    ]);
  });

  it('evento sem prova (incerto) não vira pendência de guarda', async () => {
    const { harness, fleet, document, events, pendingArchive } = await authorized({ failArchive: true });
    harness.provider.eventScript = () => ({ status: 'situacao_incerta', raw: {} });
    const preview = await events.previewAddDriver(fiscalCtx(), document.id, { driverId: fleet.driver2.id });
    await events.addDriver(fiscalCtx(), document.id, { driverId: fleet.driver2.id, previewHash: preview.previewHash, idempotencyKey: 'incluir-condutor-o7-incerto-SINTETICO' });
    const pending = await pendingArchive.pending(undefined, SCOPE, 50, '2026-12-11T13:00:00.000Z');
    expect(pending.filter((item) => item.missing === 'xml_evento')).toEqual([]);
  });

  it('a lista da rotina cobre todo evento com XML que o DZ23 registra (MDF-e e CT-e)', () => {
    for (const kind of ['cancelamento', 'cce', 'encerramento', 'inclusao_condutor', 'inclusao_dfe', 'comprovante_entrega', 'cancelamento_comprovante_entrega']) {
      expect(Object.hasOwn(ARCHIVED_EVENT_KINDS, kind), kind).toBe(true);
    }
    expect(ARCHIVED_EVENT_KINDS.cce).toBe('carta_correcao');
  });
});
