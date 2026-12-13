import { describe, expect, it } from 'vitest';

import { createDceOriginReader } from '../api/src/fiscal/dce/dce-origin-reader.js';
import { createMdfeOriginReader } from '../api/src/fiscal/manifest/index.js';
import { DCE_SCOPE, dceHarness, declarationInput } from './helpers/dce-harness.js';
import { COMPANY_A, TENANT, manifestCtx, manifestSeed, mdfeHarness, prestadorInput, seedFleet } from './helpers/manifest-fixtures.js';

/*
 * F4-FIX-O18 (achado da conferência dos leitores de origem): o leitor do MDF-e e o da DC-e liam o NOME do município pela tabela
 * oficial com conexão própria (`FiscalReferenceService`), com a transação da emissão (ou do preparo) aberta — o mesmo defeito do
 * M-1 (FIX-O17), num caminho que o teste de lá não pegava. Agora o nome é lido na transação de quem chama (`tx`). Dados SINTETICOS.
 */
const TX = Object.freeze({ marca: 'transacao-SINTETICA' });

describe('FIX-O18: nome do município lido NA transação do leitor de origem', () => {
  it('MDF-e: todo nome de município (carga, descarga, emitente) é pedido com a transação do leitor', async () => {
    const harness = mdfeHarness({ seed: manifestSeed() });
    const fleet = await seedFleet(harness.manifests);
    const { manifest } = await harness.service.create(manifestCtx(), {
      ...prestadorInput({ tractor: fleet.tractor.id, driver: fleet.driver1.id, trailer: fleet.trailer.id }), idempotencyKey: 'manifesto-fix-o18-municipio-SINTETICO',
    });
    const seen: unknown[] = [];
    const base = harness.manifests.municipalities;
    const manifests = { ...harness.manifests, municipalities: {
      nameOf: (scope: Parameters<typeof base.nameOf>[0], city: string, factDate: string, tx?: unknown) => { seen.push(tx); return base.nameOf(scope, city, factDate); },
    } };
    await createMdfeOriginReader(manifests).read(TX, { tenantId: TENANT, companyId: COMPANY_A }, { kind: 'manifesto', id: manifest.id }, { actorId: 'x' });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((tx) => tx === TX)).toBe(true);
  });

  it('DC-e: o nome do município do emitente é pedido com a transação do leitor', async () => {
    const dce = dceHarness();
    const declaration = await dce.service.create(dce.actor(), declarationInput());
    const seen: unknown[] = [];
    const base = dce.backend.municipalities;
    const backend = { ...dce.backend, municipalities: {
      nameOf: (scope: Parameters<typeof base.nameOf>[0], city: string, factDate: string, tx?: unknown) => { seen.push(tx); return base.nameOf(scope, city, factDate); },
    } };
    await createDceOriginReader({ backend }).read(TX, DCE_SCOPE, { kind: 'declaracao_conteudo', id: declaration.id }, { actorId: 'x' });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((tx) => tx === TX)).toBe(true);
  });
});
