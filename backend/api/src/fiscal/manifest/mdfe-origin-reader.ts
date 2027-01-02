/**
 * F4-M3: leitor da origem 'manifesto' para o serviço de emissão da D4 (porta `FiscalOriginReader`). A M3 não emite por
 * fora: a D4 chama este leitor na MESMA transação da reserva da nota (RLS da empresa), confere "só os seus" pelo dono
 * devolvido aqui e a regra "uma nota viva por origem".
 *
 * Devolve o manifesto na versão atual com a frota resolvida (veículo de tração, reboques, condutores ATIVOS), os
 * contratantes e os proprietários dos veículos de terceiro (cadastro F2), o emitente (estabelecimento A3), se o RNTRC
 * está configurado no emissor (sim/não; o número nunca vem) e os nomes dos municípios pela tabela oficial do IBGE. O
 * `payload` leva o CPF dos condutores (o leiaute exige): fica só no servidor, nunca vai ao navegador, à trilha nem ao
 * snapshot do cálculo. O MDF-e não tem destinatário (`recipientPartyId` nulo).
 */
import { toVehicleView } from '../fleet/fleet.types.js';
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { ManifestError } from './manifest.types.js';

import type { FiscalOriginReader, FiscalOriginSnapshot } from '../issuance/fiscal-document.types.js';
import type { Vehicle } from '../fleet/fleet.types.js';
import type { CarrierRntrcFlags } from '../transport/carrier-settings.js';
import type { ManifestBackend, ManifestEmitterSnapshot, ManifestPartySnapshot } from './manifest.repository.js';
import type { Manifest, ManifestRow, ManifestScope } from './manifest.types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface MdfeDriverSnapshot {
  id: string;
  name: string;
  /** Só no servidor (leiaute `condutor/CPF`). */
  cpf: string;
}

export interface MdfeOriginPayload {
  manifest: Omit<Manifest, 'status'>;
  emitter: ManifestEmitterSnapshot;
  /** Cofre do emissor e cadastro do DZ23 (sim/não). O portão escolhe pelo emissor do modelo (FIX-O10, item 5). */
  carrier: CarrierRntrcFlags;
  vehicle: Vehicle;
  trailers: Vehicle[];
  drivers: MdfeDriverSnapshot[];
  contractors: ManifestPartySnapshot[];
  /** Proprietários dos veículos de terceiro (partyId → pessoa). */
  owners: Record<string, ManifestPartySnapshot>;
  /** Código IBGE → nome oficial (null = fora da tabela carregada). */
  cityNames: Record<string, string | null>;
}

/** Lê o manifesto e resolve tudo o que o MDF-e precisa. `owner` = "só os seus" (prévia). */
export async function readManifestOrigin<Tx>(
  backend: ManifestBackend<Tx>, tx: Tx, scope: ManifestScope, id: string, owner?: string,
): Promise<{ row: ManifestRow; payload: MdfeOriginPayload }> {
  if (typeof id !== 'string' || !UUID.test(id)) throw new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND', 'O manifesto não foi encontrado nesta empresa. Confira a lista de manifestos.');
  const row = await backend.repository.findById(tx, scope, id.toLowerCase(), owner);
  if (!row) throw new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND', 'O manifesto não foi encontrado nesta empresa. Confira a lista de manifestos.');
  const emitter = await backend.repository.emitter(tx, scope, row.establishmentId);
  if (!emitter) throw new FiscalIssuanceError('FISCAL_ESTABLISHMENT_NOT_FOUND');

  const vehicles = await backend.fleet.vehiclesByIds(tx, scope, [row.vehicleId, ...row.trailerIds]);
  const tractor = vehicles.find((vehicle) => vehicle.id === row.vehicleId && vehicle.active && vehicle.kind === 'tracao');
  if (!tractor) throw new ManifestError('MDFE_VEHICLE_NOT_FOUND', 'O veículo de tração do manifesto não está mais ativo na frota. Corrija o manifesto antes de emitir.');
  const trailers = row.trailerIds.map((trailerId) => vehicles.find((vehicle) => vehicle.id === trailerId && vehicle.active && vehicle.kind === 'reboque'));
  if (trailers.some((trailer) => !trailer)) throw new ManifestError('MDFE_VEHICLE_NOT_FOUND', 'Um reboque do manifesto não está mais ativo na frota. Corrija o manifesto antes de emitir.');

  const driverRows = await backend.fleet.driversByIds(tx, scope, row.driverIds);
  const drivers = row.driverIds.map((driverId) => driverRows.find((driver) => driver.id === driverId && driver.active));
  if (drivers.some((driver) => !driver)) throw new ManifestError('MDFE_DRIVER_NOT_FOUND', 'Um condutor do manifesto não está mais ativo no cadastro. Corrija o manifesto antes de emitir.');

  const ownerIds = [...new Set([tractor, ...trailers].flatMap((vehicle) => (vehicle?.ownerPartyId ? [vehicle.ownerPartyId] : [])))];
  const partyIds = [...new Set([...row.contractorPartyIds, ...ownerIds])];
  const parties = await backend.repository.partySnapshots(tx, scope, partyIds);
  const missing = partyIds.filter((partyId) => !parties.some((party) => party.partyId === partyId));
  if (missing.length > 0) {
    throw new ManifestError('MDFE_PARTY_NOT_FOUND', 'Uma pessoa do manifesto (contratante ou proprietário de veículo) não está mais no cadastro. Corrija antes de emitir.', { partyIds: missing });
  }

  const cities = [...new Set([...row.loadingCities, ...row.unloading.map((item) => item.cityIbge), ...(emitter.cityIbge ? [emitter.cityIbge] : [])])];
  const cityNames: Record<string, string | null> = {};
  for (const city of cities) cityNames[city] = await backend.municipalities.nameOf(scope, city, row.factDate, tx);

  const carrier = await backend.repository.carrierSettings(tx, scope, row.establishmentId);
  const { tenantId: _t, companyId: _c, createIdempotencyKeyHash: _k, createRequestHash: _h, lastUpdateKeyHash: _u, lastUpdateRequestHash: _r, status: _s, ...manifest } = row;
  return {
    row,
    payload: {
      manifest,
      emitter,
      carrier,
      vehicle: toVehicleView(tractor),
      trailers: trailers.map((trailer) => toVehicleView(trailer!)),
      drivers: drivers.map((driver) => ({ id: driver!.id, name: driver!.name, cpf: driver!.cpf })),
      contractors: row.contractorPartyIds.map((partyId) => parties.find((party) => party.partyId === partyId)!),
      owners: Object.fromEntries(ownerIds.map((partyId) => [partyId, parties.find((party) => party.partyId === partyId)!])),
      cityNames,
    },
  };
}

export function createMdfeOriginReader<Tx>(backend: ManifestBackend<Tx>): FiscalOriginReader {
  return {
    async read(tx, scope, origin, actor): Promise<FiscalOriginSnapshot> {
      if (origin.kind !== 'manifesto') throw new FiscalIssuanceError('FISCAL_ORIGIN_KIND_NOT_AVAILABLE', undefined, { originKind: origin.kind });
      const { row, payload } = await readManifestOrigin(backend, tx as Tx, scope, origin.id, actor.ownOnly ? actor.actorId : undefined);
      return {
        kind: 'manifesto',
        id: row.id,
        ownerUserId: row.ownerId,
        factDate: row.factDate,
        recipientPartyId: null,
        referencedDocumentId: null,
        payload: payload as unknown as Readonly<Record<string, unknown>>,
      };
    },
  };
}
