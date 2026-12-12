import { describe, expect, it } from 'vitest';

import type { FleetError } from '../api/src/fiscal/fleet/index.js';
import type { ManifestError} from '../api/src/fiscal/manifest/index.js';
import { validateManifest } from '../api/src/fiscal/manifest/index.js';
import {
  APARECIDA,
  BRASILIA,
  COMPANY_A,
  COMPANY_B,
  CONTRATANTE,
  CPF_1,
  CPF_2,
  CTE_1,
  EST_A,
  GOIANIA,
  NFE_1,
  NFE_2,
  PROPRIETARIO_CPF,
  TENANT,
  cargaPropriaInput,
  carregamentoPosteriorInput,
  fleetCtx,
  manifestCtx,
  mdfeHarness,
  prestadorInput,
  seedFleet,
  type AuditTrail,
} from './helpers/manifest-fixtures.js';

/*
 * F4-M3 (REQ-F4-109): frota (veículos e condutores) e manifesto — a origem do MDF-e. Regras com fonte do MOC MDF-e
 * 3.00b Anexo I e do PL MDF-e 3.00b; idempotência; "só os seus"; empresa B não lê a A; trava com MDF-e vivo; trilha
 * sem CPF. Dados SINTETICOS; sem banco (o Postgres fica em f4-manifestos-frota.integration.test.ts).
 */
const rejection = async <T extends Error>(promise: Promise<unknown>): Promise<T> => promise.then(() => { throw new Error('esperava erro'); }, (error: T) => error);

async function setup() {
  const harness = mdfeHarness();
  const trail: AuditTrail = [];
  const fleet = await seedFleet(harness.manifests, trail);
  return { harness, trail, fleet, ids: { tractor: fleet.tractor.id, driver: fleet.driver1.id, trailer: fleet.trailer.id } };
}

describe('frota do MDF-e: veículos e condutores', () => {
  it('cadastra tração e reboque com as regras do esquema e a placa no formato nacional', async () => {
    const { fleet } = await setup();
    expect(fleet.tractor).toMatchObject({ kind: 'tracao', plate: 'SIM1A23', wheelType: '03', bodyType: '02', ownership: 'proprio', active: true, rowVersion: 1 });
    expect(fleet.trailer).toMatchObject({ kind: 'reboque', plate: 'REB2B34', wheelType: null, capacityKg: 30_000 });
    const bad = await rejection<FleetError>(fleet.vehicles.create(fleetCtx(), {
      idempotencyKey: 'veiculo-placa-ruim-SINTETICO', establishmentId: EST_A, kind: 'tracao', plate: 'AB-12', tareKg: 1_000_000, bodyType: '09' as unknown as '00',
      ownership: 'proprio',
    }));
    expect(bad.code).toBe('FLEET_INVALID');
    const fields = (bad.details?.problems as Array<{ field: string; source?: string }>).map((problem) => problem.field);
    expect(fields).toEqual(expect.arrayContaining(['plate', 'tareKg', 'bodyType', 'wheelType']));
    expect(JSON.stringify(bad.details)).toContain('F89');
  });

  it('reboque exige capacidade em kg e não tem tpRod; terceiro exige proprietário, RNTRC e tpProp', async () => {
    const { fleet } = await setup();
    const trailer = await rejection<FleetError>(fleet.vehicles.create(fleetCtx(), {
      idempotencyKey: 'reboque-sem-capacidade-SINTETICO', establishmentId: EST_A, kind: 'reboque', plate: 'REB3C45', tareKg: 5_000, bodyType: '01',
      wheelType: '02', ownership: 'proprio',
    }));
    expect((trailer.details?.problems as Array<{ field: string }>).map((problem) => problem.field)).toEqual(expect.arrayContaining(['capacityKg', 'wheelType']));
    const third = await rejection<FleetError>(fleet.vehicles.create(fleetCtx(), {
      idempotencyKey: 'terceiro-sem-dono-SINTETICO', establishmentId: EST_A, kind: 'tracao', plate: 'TER4D56', tareKg: 5_000, bodyType: '01', wheelType: '02',
      ownership: 'terceiro',
    }));
    expect((third.details?.problems as Array<{ field: string }>).map((problem) => problem.field)).toEqual(expect.arrayContaining(['ownerPartyId', 'ownerRntrc', 'ownerType']));
    const ok = await fleet.vehicles.create(fleetCtx(), {
      idempotencyKey: 'terceiro-com-dono-SINTETICO', establishmentId: EST_A, kind: 'tracao', plate: 'TER4D56', tareKg: 5_000, bodyType: '01', wheelType: '02',
      ownership: 'terceiro', ownerPartyId: PROPRIETARIO_CPF, ownerRntrc: '12345678', ownerType: 'tac_independente',
    });
    expect(ok.vehicle).toMatchObject({ ownership: 'terceiro', ownerPartyId: PROPRIETARIO_CPF, ownerType: 'tac_independente' });
  });

  it('placa e CPF únicos por empresa; mesma chave devolve o mesmo cadastro', async () => {
    const { fleet } = await setup();
    const again = await fleet.vehicles.create(fleetCtx(), {
      idempotencyKey: 'veiculo-tracao-m3-SINTETICO', establishmentId: EST_A, kind: 'tracao', plate: 'SIM1A23', renavam: '12345678901', tareKg: 8_000,
      capacityKg: 20_000, bodyType: '02', wheelType: '03', ownership: 'proprio', uf: 'GO',
    });
    expect(again.replayed).toBe(true);
    expect(again.vehicle.id).toBe(fleet.tractor.id);
    const duplicated = await rejection<FleetError>(fleet.vehicles.create(fleetCtx(), {
      idempotencyKey: 'outra-chave-mesma-placa-SINTETICO', establishmentId: EST_A, kind: 'tracao', plate: 'sim-1a23', tareKg: 1, bodyType: '00', wheelType: '06', ownership: 'proprio',
    }));
    expect(duplicated.code).toBe('FLEET_VEHICLE_DUPLICATED');
    const driver = await rejection<FleetError>(fleet.drivers.create(fleetCtx(), { idempotencyKey: 'outro-condutor-mesmo-cpf-SINTETICO', name: 'Outro SINTETICO', cpf: '529.982.247-25' }));
    expect(driver.code).toBe('FLEET_DRIVER_DUPLICATED');
  });

  it('CPF do condutor com DV inválido é recusado (F100) e a resposta só traz o CPF mascarado', async () => {
    const { fleet } = await setup();
    const bad = await rejection<FleetError>(fleet.drivers.create(fleetCtx(), { idempotencyKey: 'condutor-cpf-ruim-SINTETICO', name: 'Condutor SINTETICO', cpf: '52998224700' }));
    expect(bad.code).toBe('FLEET_INVALID');
    expect(JSON.stringify(bad.details)).toContain('F100');
    expect(fleet.driver1.cpfMasked).toBe('***.982.247-**');
    expect(JSON.stringify(fleet.driver1)).not.toContain(CPF_1);
    const listed = await fleet.drivers.list(fleetCtx(), {});
    expect(JSON.stringify(listed)).not.toContain(CPF_1);
    expect(JSON.stringify(listed)).not.toContain(CPF_2);
  });

  it('empresa B não lê veículo nem condutor da A', async () => {
    const { fleet } = await setup();
    const scopeB = fleetCtx([], COMPANY_B);
    expect((await rejection<FleetError>(fleet.vehicles.get(scopeB, fleet.tractor.id))).code).toBe('FLEET_VEHICLE_NOT_FOUND');
    expect((await rejection<FleetError>(fleet.drivers.get(scopeB, fleet.driver1.id))).code).toBe('FLEET_DRIVER_NOT_FOUND');
    expect((await fleet.vehicles.list(scopeB, {})).total).toBe(0);
  });
});

describe('manifesto (origem do MDF-e)', () => {
  it('cria manifesto de carga própria com duas NF-e e um condutor; mesma chave devolve o mesmo', async () => {
    const { harness, ids } = await setup();
    const created = await harness.service.create(manifestCtx(), { ...cargaPropriaInput(ids), idempotencyKey: 'manifesto-carga-propria-SINTETICO' });
    expect(created.replayed).toBe(false);
    expect(created.manifest).toMatchObject({ status: 'pronto', emitterType: 'carga_propria', startUf: 'GO', endUf: 'DF', driverIds: [ids.driver], rowVersion: 1 });
    expect(created.manifest.unloading[0]).toEqual({ cityIbge: BRASILIA, cteKeys: [], nfeKeys: [NFE_1, NFE_2] });
    expect(created.manifest.cargo.quantityDec).toBe('12500.5000');
    const replay = await harness.service.create(manifestCtx(), { ...cargaPropriaInput(ids), idempotencyKey: 'manifesto-carga-propria-SINTETICO' });
    expect(replay).toMatchObject({ replayed: true, manifest: { id: created.manifest.id } });
    const conflict = await rejection<ManifestError>(harness.service.create(manifestCtx(), {
      ...cargaPropriaInput(ids, { factDate: '2026-12-11' }), idempotencyKey: 'manifesto-carga-propria-SINTETICO',
    }));
    expect(conflict.code).toBe('FISCAL_IDEMPOTENCY_CONFLICT');
  });

  it('MDF-e sem condutor → 422 MDFE_DRIVER_REQUIRED', async () => {
    const { harness, ids } = await setup();
    const error = await rejection<ManifestError>(harness.service.create(manifestCtx(), { ...cargaPropriaInput(ids, { driverIds: [] }), idempotencyKey: 'manifesto-sem-condutor-SINTETICO' }));
    expect(error.code).toBe('MDFE_DRIVER_REQUIRED');
    expect(error.statusCode).toBe(422);
  });

  it('chave com DV errado ou de modelo trocado → 422 FISCAL_ACCESS_KEY_INVALID', async () => {
    const { harness, ids } = await setup();
    const wrongDv = `${NFE_1.slice(0, 43)}${(Number(NFE_1.at(-1)) + 1) % 10}`;
    const dv = await rejection<ManifestError>(harness.service.create(manifestCtx(), {
      ...cargaPropriaInput(ids, { unloading: [{ cityIbge: BRASILIA, cteKeys: [], nfeKeys: [wrongDv] }] }), idempotencyKey: 'manifesto-dv-errado-SINTETICO',
    }));
    expect(dv.code).toBe('FISCAL_ACCESS_KEY_INVALID');
    const model = await rejection<ManifestError>(harness.service.create(manifestCtx(), {
      ...cargaPropriaInput(ids, { unloading: [{ cityIbge: BRASILIA, cteKeys: [], nfeKeys: [CTE_1] }] }), idempotencyKey: 'manifesto-modelo-trocado-SINTETICO',
    }));
    expect(model.code).toBe('FISCAL_ACCESS_KEY_INVALID');
  });

  it('regras do Anexo I: F14/F15 (tipo de emitente × documento), F26 (descarregamento sem documento), F08/F11 (município da UF), F91/F94', () => {
    const ids = { tractor: '6a000000-0000-4000-8000-000000000001', driver: '6a000000-0000-4000-8000-000000000002' };
    const sources = (input: Parameters<typeof validateManifest>[0]) => validateManifest(input).problems.map((problem) => `${problem.field} ${problem.source ?? ''}`).join('\n');
    expect(sources(cargaPropriaInput(ids, { unloading: [{ cityIbge: BRASILIA, cteKeys: [CTE_1], nfeKeys: [] }] }))).toContain('F15');
    expect(sources(prestadorInput(ids, { unloading: [{ cityIbge: APARECIDA, cteKeys: [], nfeKeys: [NFE_1] }] }))).toContain('F14');
    expect(sources(cargaPropriaInput(ids, { unloading: [{ cityIbge: BRASILIA, cteKeys: [], nfeKeys: [] }] }))).toContain('F26');
    expect(sources(cargaPropriaInput(ids, { loadingCities: [BRASILIA] }))).toContain('F08');
    expect(sources(cargaPropriaInput(ids, { unloading: [{ cityIbge: GOIANIA, cteKeys: [], nfeKeys: [NFE_1] }] }))).toContain('F11');
    expect(sources(prestadorInput(ids, { insurance: [] }))).toContain('F91');
    expect(sources(prestadorInput(ids, { contractorPartyIds: [] }))).toContain('F94');
    expect(sources(cargaPropriaInput(ids, { route: ['GO'] }))).toContain('infPercurso');
    expect(validateManifest(prestadorInput(ids)).problems).toEqual([]);
    expect(validateManifest(cargaPropriaInput(ids)).problems).toEqual([]);
  });

  it('carregamento posterior (indCarregaPosterior): só carga própria, mesma UF, um município de carregamento = descarregamento, sem documentos (F21–F27)', async () => {
    const ids = { tractor: '6a000000-0000-4000-8000-000000000001', driver: '6a000000-0000-4000-8000-000000000002' };
    const sources = (input: Parameters<typeof validateManifest>[0]) => validateManifest(input).problems.map((problem) => `${problem.field} ${problem.source ?? ''}`).join('\n');
    expect(validateManifest(carregamentoPosteriorInput(ids)).problems).toEqual([]);
    expect(sources(carregamentoPosteriorInput(ids, { emitterType: 'prestador_servico', contractorPartyIds: [CONTRATANTE] }))).toContain('F24');
    expect(sources(carregamentoPosteriorInput(ids, { endUf: 'DF', unloading: [{ cityIbge: BRASILIA, cteKeys: [], nfeKeys: [] }] }))).toContain('F22');
    expect(sources(carregamentoPosteriorInput(ids, { unloading: [{ cityIbge: APARECIDA, cteKeys: [], nfeKeys: [] }] }))).toContain('F21');
    expect(sources(carregamentoPosteriorInput(ids, { unloading: [{ cityIbge: GOIANIA, cteKeys: [], nfeKeys: [NFE_1] }] }))).toContain('F27');
    const { harness, ids: real } = await setup();
    const { manifest } = await harness.service.create(manifestCtx(), { ...carregamentoPosteriorInput(real), idempotencyKey: 'manifesto-carregamento-posterior-SINTETICO' });
    expect(manifest).toMatchObject({ laterLoading: true, unloading: [{ cityIbge: GOIANIA, cteKeys: [], nfeKeys: [] }] });
    expect((await harness.service.create(manifestCtx(), { ...cargaPropriaInput(real), idempotencyKey: 'manifesto-sem-carregamento-posterior-SINTETICO' })).manifest.laterLoading).toBe(false);
  });

  it('veículo, reboque e condutor têm de estar ativos na frota; contratante tem de existir', async () => {
    const { harness, ids, fleet } = await setup();
    const asTractor = await rejection<ManifestError>(harness.service.create(manifestCtx(), {
      ...cargaPropriaInput({ tractor: ids.trailer, driver: ids.driver }), idempotencyKey: 'manifesto-reboque-como-tracao-SINTETICO',
    }));
    expect(asTractor.code).toBe('MDFE_VEHICLE_NOT_FOUND');
    await fleet.drivers.update(fleetCtx(), ids.driver, { active: false, expectedRowVersion: 1 }, 'desativa-condutor-1-SINTETICO');
    const inactive = await rejection<ManifestError>(harness.service.create(manifestCtx(), { ...cargaPropriaInput(ids), idempotencyKey: 'manifesto-condutor-inativo-SINTETICO' }));
    expect(inactive.code).toBe('MDFE_DRIVER_NOT_FOUND');
    const party = await rejection<ManifestError>(harness.service.create(manifestCtx(), {
      ...prestadorInput({ tractor: ids.tractor, driver: fleet.driver2.id }, { contractorPartyIds: ['6a000000-0000-4000-8000-0000000000ff'] }),
      idempotencyKey: 'manifesto-contratante-inexistente-SINTETICO',
    }));
    expect(party.code).toBe('MDFE_PARTY_NOT_FOUND');
  });

  it('manifesto com MDF-e vivo não pode ser alterado → 409 FISCAL_ORIGIN_LOCKED; sem nota viva, altera com versão nova', async () => {
    const { harness, ids } = await setup();
    const { manifest } = await harness.service.create(manifestCtx(), { ...cargaPropriaInput(ids), idempotencyKey: 'manifesto-trava-SINTETICO' });
    const edited = await harness.service.update(manifestCtx(), manifest.id, { factDate: '2026-12-11', expectedRowVersion: 1 }, 'edita-manifesto-1-SINTETICO');
    expect(edited).toMatchObject({ rowVersion: 2, factDate: '2026-12-11' });
    harness.manifests.repository.markLive({ tenantId: TENANT, companyId: COMPANY_A }, manifest.id);
    const locked = await rejection<ManifestError>(harness.service.update(manifestCtx(), manifest.id, { factDate: '2026-12-12', expectedRowVersion: 2 }, 'edita-manifesto-2-SINTETICO'));
    expect(locked.code).toBe('FISCAL_ORIGIN_LOCKED');
    expect((await harness.service.get(manifestCtx(), manifest.id)).status).toBe('emitido');
  });

  it('F4-FIX-DS-C (C-04): edição sem a versão lida é recusada; reenviar a edição A depois da B não reaplica A', async () => {
    const { harness, ids } = await setup();
    const { manifest } = await harness.service.create(manifestCtx(), { ...cargaPropriaInput(ids), idempotencyKey: 'manifesto-replay-SINTETICO' });
    const blind = await rejection<ManifestError>(harness.service.update(manifestCtx(), manifest.id,
      { factDate: '2026-12-11' } as Parameters<typeof harness.service.update>[2], 'edita-sem-versao-SINTETICO'));
    expect(blind).toMatchObject({ code: 'MDFE_INVALID' });
    const editA = { factDate: '2026-12-11', expectedRowVersion: 1 };
    await harness.service.update(manifestCtx(), manifest.id, editA, 'edita-A-SINTETICO-0001');
    await harness.service.update(manifestCtx(), manifest.id, { factDate: '2026-12-12', expectedRowVersion: 2 }, 'edita-B-SINTETICO-0001');
    const replayA = await rejection<ManifestError>(harness.service.update(manifestCtx(), manifest.id, editA, 'edita-A-SINTETICO-0001'));
    expect(replayA.code).toBe('MDFE_CONCURRENT_UPDATE');
    expect(await harness.service.get(manifestCtx(), manifest.id)).toMatchObject({ rowVersion: 3, factDate: '2026-12-12' });
  });

  it('F4-FIX-DS-C (C-05): no conflito da criação (mesma chave ao mesmo tempo), "só os seus" não recebe o manifesto de outra pessoa', async () => {
    const { harness, ids } = await setup();
    const input = { ...cargaPropriaInput(ids), idempotencyKey: 'manifesto-corrida-SINTETICO' };
    await harness.service.create(manifestCtx(), input);
    // A corrida: a primeira leitura da chave não acha nada (o outro pedido ainda não gravou) e o INSERT esbarra na chave.
    const repository = harness.manifests.repository;
    const original = repository.findByIdempotencyKey.bind(repository);
    let calls = 0;
    repository.findByIdempotencyKey = async (...args) => (calls++ === 0 ? null : original(...args));
    const seller = manifestCtx([], { actorId: 'vendedor-1', ownOnly: true });
    expect((await rejection<ManifestError>(harness.service.create(seller, input))).code).toBe('MDFE_MANIFEST_NOT_FOUND');
    expect(calls).toBe(2);
  });

  it('F4-FIX-DS-C (C-10): a lista confere o MDF-e vivo da página inteira numa consulta, não uma por linha', async () => {
    const { harness, ids } = await setup();
    const first = await harness.service.create(manifestCtx(), { ...cargaPropriaInput(ids), idempotencyKey: 'manifesto-lista-1-SINTETICO' });
    await harness.service.create(manifestCtx(), { ...cargaPropriaInput(ids), idempotencyKey: 'manifesto-lista-2-SINTETICO' });
    harness.manifests.repository.markLive({ tenantId: TENANT, companyId: COMPANY_A }, first.manifest.id);
    const repository = harness.manifests.repository;
    let perRow = 0;
    const single = repository.hasLiveFiscalDocument.bind(repository);
    repository.hasLiveFiscalDocument = async (...args) => { perRow += 1; return single(...args); };
    const listed = await harness.service.list(manifestCtx(), {});
    expect(listed.total).toBe(2);
    expect(Object.fromEntries(listed.items.map((item) => [item.id === first.manifest.id ? 'vivo' : 'livre', item.status]))).toEqual({ vivo: 'emitido', livre: 'pronto' });
    expect(perRow).toBe(0);
  });

  it('vendedor "só os seus" só vê os próprios manifestos; empresa B não lê o manifesto da A', async () => {
    const { harness, ids } = await setup();
    const { manifest } = await harness.service.create(manifestCtx(), { ...cargaPropriaInput(ids), idempotencyKey: 'manifesto-do-financeiro-SINTETICO' });
    const seller = manifestCtx([], { actorId: 'vendedor-1', ownOnly: true });
    expect((await rejection<ManifestError>(harness.service.get(seller, manifest.id))).code).toBe('MDFE_MANIFEST_NOT_FOUND');
    expect((await harness.service.list(seller, {})).total).toBe(0);
    expect((await rejection<ManifestError>(harness.service.get(manifestCtx([], { companyId: COMPANY_B }), manifest.id))).code).toBe('MDFE_MANIFEST_NOT_FOUND');
  });

  it('a trilha do manifesto e da frota não leva CPF (nem mascarado)', async () => {
    const { harness, ids, trail } = await setup();
    await harness.service.create(manifestCtx(trail), { ...prestadorInput(ids), contractorPartyIds: [CONTRATANTE], idempotencyKey: 'manifesto-trilha-SINTETICO' });
    const text = JSON.stringify(trail);
    expect(trail.map((event) => event.action)).toEqual(expect.arrayContaining(['fiscal.fleet.vehicle_create', 'fiscal.fleet.driver_create', 'fiscal.manifest.create']));
    for (const cpf of [CPF_1, CPF_2, '982.247', '***.']) expect(text).not.toContain(cpf);
  });
});
