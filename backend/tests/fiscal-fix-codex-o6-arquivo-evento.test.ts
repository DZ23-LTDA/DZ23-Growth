import { describe, expect, it } from 'vitest';

import { MdfeEventsService, previewMdfeIssue } from '../api/src/fiscal/manifest/index.js';
import { cargaPropriaInput, fiscalCtx, manifestCtx, mdfeHarness, registeredEvent, seedFleet } from './helpers/manifest-fixtures.js';

import type { FiscalArchiveContext, FiscalFileStoreInput } from '../api/src/fiscal/archive/archive.types.js';

/*
 * FIX-CODEX-O6 (C8): o XML do evento do MDF-e que o emissor só entrega na resposta do pedido (Focus: inclusão de condutor,
 * inclusão de DF-e, encerramento) é entregue ao arquivo fiscal na PRIMEIRA leitura, ligado à nota e ao evento registrado
 * (é por esse evento que o arquivo o devolve depois). Provedor falso SINTETICO.
 */
describe('FIX-CODEX-O6 C8: XML do evento do MDF-e guardado na primeira leitura', () => {
  async function authorized() {
    const harness = mdfeHarness();
    const fleet = await seedFleet(harness.manifests, []);
    const { manifest } = await harness.service.create(manifestCtx(), { ...cargaPropriaInput({ tractor: fleet.tractor.id, driver: fleet.driver1.id }), idempotencyKey: 'manifesto-c8-SINTETICO' });
    const preview = await previewMdfeIssue(harness.manifests, manifestCtx(), manifest.id);
    const { document } = await harness.issuance.issue(fiscalCtx(), {
      origin: preview.origin, type: preview.type, establishmentId: preview.establishmentId, previewHash: preview.previewHash, idempotencyKey: 'emissao-mdfe-c8-SINTETICO',
    });
    harness.setNow(new Date('2026-12-11T13:00:00.000Z'));
    const stored: Array<{ ctx: FiscalArchiveContext; input: FiscalFileStoreInput }> = [];
    const archive = { store: async (_tx: unknown, ctx: FiscalArchiveContext, input: FiscalFileStoreInput) => { stored.push({ ctx, input }); return { fileId: 'arquivo-SINTETICO', sha256: 'a'.repeat(64), replay: false }; } };
    const events = new MdfeEventsService({ backend: harness.backend, manifests: harness.manifests, providers: harness.providers, clock: harness.clock, archive });
    return { harness, fleet, document, events, stored };
  }

  it('inclusão de condutor registrada: os bytes vão ao arquivo como xml_evento do evento gravado, sem baixar de novo', async () => {
    const { harness, fleet, document, events, stored } = await authorized();
    const xml = new Uint8Array(Buffer.from('<procEventoMDFe>SINTETICO SIMULADOR-DZ23</procEventoMDFe>', 'utf8'));
    harness.provider.eventScript = (kind) => ({ ...registeredEvent(kind), xml });
    const preview = await events.previewAddDriver(fiscalCtx(), document.id, { driverId: fleet.driver2.id });
    const result = await events.addDriver(fiscalCtx(), document.id, { driverId: fleet.driver2.id, previewHash: preview.previewHash, idempotencyKey: 'incluir-condutor-c8-SINTETICO' });
    expect(result.event).toMatchObject({ kind: 'inclusao_condutor', result: 'registrado' });
    expect(stored).toHaveLength(1);
    expect(stored[0]!.input).toEqual({ documentId: document.id, kind: 'xml_evento', eventId: result.event.id, body: xml, source: document.providerId });
    expect(stored[0]!.ctx).toMatchObject({ actorKind: 'pessoa', ownOnly: false });
  });

  it('evento sem prova (incerto) não guarda nada', async () => {
    const { harness, fleet, document, events, stored } = await authorized();
    harness.provider.eventScript = () => ({ status: 'situacao_incerta', raw: {}, xml: new Uint8Array([60]) });
    const preview = await events.previewAddDriver(fiscalCtx(), document.id, { driverId: fleet.driver2.id });
    await events.addDriver(fiscalCtx(), document.id, { driverId: fleet.driver2.id, previewHash: preview.previewHash, idempotencyKey: 'incluir-condutor-c8-incerto-SINTETICO' });
    expect(stored).toHaveLength(0);
  });
});
