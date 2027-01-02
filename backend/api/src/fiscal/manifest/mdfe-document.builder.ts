/**
 * F4-M3: corpo do MDF-e (modelo 58, modal rodoviário) no contrato v2 do `open_notas_br` (envelope ONB-010 a 015:
 * `{ calculo: { id }, dhEmi, emitente, documento }`), montado SÓ no servidor a partir da origem 'manifesto'.
 *
 * Fonte de cada grupo e tag: MOC MDF-e 3.00b Anexo I (leiaute e regras) e PL MDF-e 3.00b NT 2025.001 v1.05
 * (`mdfeTiposBasico_v3.00.xsd`, `mdfeModalRodoviario_v3.00.xsd`) — `evidencias/F04/K2/fontes/mdfe-*`:
 *  - `ide`: cUF, tpEmit (1 prestador, 2 carga própria), tpTransp (1 ETC, 2 TAC, 3 CTC, quando houver), modal 1
 *    (rodoviário), UFIni, UFFim, infMunCarrega (cMunCarrega, xMunCarrega), infPercurso (UFPer) e indCarregaPosterior (1 no
 *    carregamento posterior: descarregamento sem documento, F27). Número, série, cMDF,
 *    cDV, tpEmis, procEmi e verProc são do provedor e da autoridade (ONB-023): não vão no corpo;
 *  - `infModal/rodo`: infANTT/infContratante (F94), veicTracao (placa, RENAVAM, tara, capKG, capM3, prop, condutor 1-10,
 *    tpRod, tpCar, UF), veicReboque 0-3. O RNTRC do EMITENTE é credencial do emissor (ONB-073): o `open_notas_br` põe o
 *    valor do cofre; o DZ23 só confere que está configurado (prestador, tpEmit 1);
 *  - `infDoc/infMunDescarga` (cMunDescarga, xMunDescarga, infCTe/chCTe, infNFe/chNFe);
 *  - `seg` (infResp, infSeg, nApol, nAver), `prodPred` (tpCarga, xProd, NCM) e `tot` (qCTe, qNFe, vCarga, cUnid, qCarga);
 *  - SEM grupo de tributo (o MDF-e não tem imposto) e sem `AccountingEvent` (H3).
 * Regras conferidas aqui antes de enviar (todas com a fonte): F18/F19 (tipo de transportador × proprietário do veículo),
 * F72 (IE do emitente), município fora da tabela oficial (F09/F12), RNTRC configurado para o prestador, condutor 1-10.
 * Função pura: sem relógio, sem rede.
 */
import { createHash } from 'node:crypto';

import { canonicalManifestJson } from './manifest.service.js';
import {
  MANIFEST_UF_IBGE,
  MDFE_C_UNID,
  MDFE_RESP_SEG,
  MDFE_TP_EMIT,
  MDFE_TP_TRANSP,
  ManifestError,
} from './manifest.types.js';
import { VEHICLE_OWNER_TYPE_CODE } from '../fleet/fleet.types.js';
import { rntrcSatisfied } from '../transport/carrier-settings.js';

import type { FiscalProviderId, ProviderDocument } from '../providers/fiscal-provider.port.js';
import type { Vehicle } from '../fleet/fleet.types.js';
import type { ManifestPartySnapshot } from './manifest.repository.js';
import type { ManifestProblem } from './manifest.types.js';
import type { MdfeOriginPayload } from './mdfe-origin-reader.js';

type Out = Record<string, unknown>;

const ANEXO = 'MOC MDF-e 3.00b Anexo I';
/** Versão do leiaute do modal rodoviário (`infModal/versaoModal`). */
export const MDFE_MODAL_VERSION = '3.00';

function compact(value: Out): Out {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null && item !== undefined && item !== ''));
}

function fit(value: string, max: number): string {
  return value.trim().slice(0, max).trim();
}

function documentOf(party: Pick<ManifestPartySnapshot, 'documentKind' | 'documentValue'>): Out {
  const digits = (party.documentValue ?? '').replace(/[^0-9A-Z]/gu, '');
  return party.documentKind === 'cpf' ? { CPF: digits } : { CNPJ: digits };
}

/**
 * Confere o que o leiaute exige e o manifesto sozinho não garante. Lança 409/422 com a fonte; nada é enviado.
 * `provider` (FIX-O10, item 5; FIX-O11): o emissor do MDF-e — pelo open_notas_br (padrão), o RNTRC do prestador no cadastro do
 * DZ23 (vai no pedido, JUNCAO-R27-W1) ou no cofre que ele declarar; pela Focus, o cadastro do estabelecimento no DZ23 ou o RNTRC da conexão da Focus (não o cofre do open_notas_br).
 */
export function assertMdfeComposable(payload: MdfeOriginPayload, provider: FiscalProviderId = 'open_notas_br'): void {
  const out: ManifestProblem[] = [];
  const { manifest, emitter } = payload;
  if (manifest.emitterType === 'prestador_servico' && !rntrcSatisfied(payload.carrier, provider)) throw new ManifestError('MDFE_RNTRC_NOT_CONFIGURED');
  if (payload.drivers.length === 0) throw new ManifestError('MDFE_DRIVER_REQUIRED');
  if (payload.drivers.length > 10) out.push({ field: 'driverIds', problem: 'até 10 condutores', source: 'PL MDF-e 3.00b: condutor 1-10' });
  if (!emitter.stateRegistration) out.push({ field: 'emitente.IE', problem: 'IE do emitente obrigatória', source: `${ANEXO}: F72 (rej. 229)` });
  if (!emitter.uf || !MANIFEST_UF_IBGE[emitter.uf] || !emitter.cityIbge || !emitter.street || !emitter.number || !emitter.district) {
    out.push({ field: 'emitente.enderEmit', problem: 'o estabelecimento emitente está sem endereço fiscal completo (Configurações fiscais)', source: `${ANEXO}: enderEmit` });
  }
  const unknownCities = Object.entries(payload.cityNames).filter(([, name]) => !name).map(([city]) => city);
  if (unknownCities.length > 0) {
    throw new ManifestError('MDFE_CITY_UNKNOWN', undefined, { cities: unknownCities, source: `${ANEXO}: F09 (rej. 405) e F12 (rej. 406) município inexistente na tabela do IBGE` });
  }
  const tractorOwner = payload.vehicle.ownerPartyId ? payload.owners[payload.vehicle.ownerPartyId] : undefined;
  if (tractorOwner) {
    if (tractorOwner.documentKind === 'cpf' && manifest.carrierType !== 'tac') {
      out.push({ field: 'carrierType', problem: 'proprietário do veículo de tração com CPF: tipo de transportador TAC', source: `${ANEXO}: F18 (rej. 743)` });
    }
    if (tractorOwner.documentKind === 'cnpj' && manifest.carrierType !== 'etc' && manifest.carrierType !== 'ctc') {
      out.push({ field: 'carrierType', problem: 'proprietário do veículo de tração com CNPJ: tipo de transportador ETC ou CTC', source: `${ANEXO}: F19 (rej. 744)` });
    }
  }
  for (const vehicle of [payload.vehicle, ...payload.trailers]) {
    const owner = vehicle.ownerPartyId ? payload.owners[vehicle.ownerPartyId] : undefined;
    if (vehicle.ownership === 'terceiro' && (!owner || !owner.documentValue || !owner.address?.uf)) {
      out.push({ field: `vehicle.${vehicle.plate}.prop`, problem: 'proprietário com CPF/CNPJ e UF no cadastro', source: 'PL MDF-e 3.00b (mdfeModalRodoviario): prop' });
    }
  }
  if (out.length > 0) throw new ManifestError('MDFE_INVALID', undefined, { problems: out });
}

function propOf(vehicle: Vehicle, owners: MdfeOriginPayload['owners']): Out | null {
  if (vehicle.ownership !== 'terceiro' || !vehicle.ownerPartyId) return null;
  const owner = owners[vehicle.ownerPartyId]!;
  return compact({
    ...documentOf(owner),
    RNTRC: vehicle.ownerRntrc,
    xNome: fit(owner.name, 60),
    IE: owner.stateRegistration ?? 'ISENTO',
    UF: owner.address?.uf,
    tpProp: vehicle.ownerType ? VEHICLE_OWNER_TYPE_CODE[vehicle.ownerType] : null,
  });
}

function vehicleOf(vehicle: Vehicle, owners: MdfeOriginPayload['owners']): Out {
  return compact({
    placa: vehicle.plate,
    RENAVAM: vehicle.renavam,
    tara: vehicle.tareKg,
    capKG: vehicle.capacityKg,
    capM3: vehicle.capacityM3,
    prop: propOf(vehicle, owners),
  });
}

export interface MdfeBuildContext {
  /** Id do snapshot do cálculo (C1) — sem tributo, liga a nota ao momento da prévia (ONB-015). */
  calculationId: string;
  /** dhEmi no fuso do estabelecimento. */
  dhEmi: string;
}

/** Monta o corpo do MDF-e. Chame `assertMdfeComposable` antes (o compositor chama). */
export function buildMdfeDocument(payload: MdfeOriginPayload, context: MdfeBuildContext): ProviderDocument {
  const { manifest, emitter, cityNames } = payload;
  const name = (city: string) => fit(cityNames[city] ?? '', 60);
  const ide = compact({
    cUF: MANIFEST_UF_IBGE[emitter.uf ?? ''] ?? null,
    tpEmit: MDFE_TP_EMIT[manifest.emitterType],
    tpTransp: manifest.carrierType ? MDFE_TP_TRANSP[manifest.carrierType] : null,
    modal: '1',
    UFIni: manifest.startUf,
    UFFim: manifest.endUf,
    infMunCarrega: manifest.loadingCities.map((city) => ({ cMunCarrega: city, xMunCarrega: name(city) })),
    infPercurso: manifest.route.length > 0 ? manifest.route.map((uf) => ({ UFPer: uf })) : null,
    // Carregamento posterior (Anexo I F21–F27): os documentos entram pelo evento 110115.
    indCarregaPosterior: manifest.laterLoading ? '1' : null,
  });

  const contractors = payload.contractors.map((party) => compact({ xNome: fit(party.name, 60), ...documentOf(party) }));
  const veicTracao = {
    ...vehicleOf(payload.vehicle, payload.owners),
    condutor: payload.drivers.map((driver) => ({ xNome: fit(driver.name, 60), CPF: driver.cpf })),
    ...compact({ tpRod: payload.vehicle.wheelType, tpCar: payload.vehicle.bodyType, UF: payload.vehicle.uf }),
  };
  const rodo = compact({
    infANTT: contractors.length > 0 ? { infContratante: contractors } : null,
    veicTracao,
    veicReboque: payload.trailers.length > 0
      ? payload.trailers.map((trailer) => ({ ...vehicleOf(trailer, payload.owners), ...compact({ tpCar: trailer.bodyType, UF: trailer.uf }) }))
      : null,
  });

  const infMunDescarga = manifest.unloading.map((item) => compact({
    cMunDescarga: item.cityIbge,
    xMunDescarga: name(item.cityIbge),
    infCTe: item.cteKeys.length > 0 ? item.cteKeys.map((chCTe) => ({ chCTe })) : null,
    infNFe: item.nfeKeys.length > 0 ? item.nfeKeys.map((chNFe) => ({ chNFe })) : null,
  }));
  const qCTe = manifest.unloading.reduce((total, item) => total + item.cteKeys.length, 0);
  const qNFe = manifest.unloading.reduce((total, item) => total + item.nfeKeys.length, 0);

  const seg = manifest.insurance.map((item) => compact({
    infResp: compact({
      respSeg: MDFE_RESP_SEG[item.responsible],
      ...(item.responsible === 'contratante' && item.responsibleDocument
        ? (item.responsibleDocument.length === 11 ? { CPF: item.responsibleDocument } : { CNPJ: item.responsibleDocument }) : {}),
    }),
    infSeg: item.insurerName || item.insurerCnpj ? compact({ xSeg: item.insurerName ? fit(item.insurerName, 30) : null, CNPJ: item.insurerCnpj }) : null,
    nApol: item.policy,
    nAver: item.endorsements.length > 0 ? [...item.endorsements] : null,
  }));

  const documento = compact({
    ide,
    infModal: { versaoModal: MDFE_MODAL_VERSION, rodo },
    infDoc: { infMunDescarga },
    seg: seg.length > 0 ? seg : null,
    prodPred: manifest.cargo.predominantProduct && manifest.cargo.cargoType
      ? compact({ tpCarga: manifest.cargo.cargoType, xProd: fit(manifest.cargo.predominantProduct, 120), NCM: manifest.cargo.ncm })
      : null,
    tot: compact({
      qCTe: qCTe > 0 ? qCTe : null,
      qNFe: qNFe > 0 ? qNFe : null,
      vCarga_cents: manifest.cargo.valueCents,
      cUnid: MDFE_C_UNID[manifest.cargo.unit],
      qCarga_dec: manifest.cargo.quantityDec,
    }),
  });

  const emitente = compact({
    CNPJ: emitter.cnpj,
    IE: emitter.stateRegistration,
    xNome: fit(emitter.name, 60),
    enderEmit: compact({
      xLgr: emitter.street, nro: emitter.number, xCpl: emitter.complement, xBairro: emitter.district, cMun: emitter.cityIbge,
      xMun: emitter.cityIbge ? name(emitter.cityIbge) : null, CEP: emitter.postalCode, UF: emitter.uf,
    }),
  });
  return Object.freeze({ calculo: { id: context.calculationId }, dhEmi: context.dhEmi, emitente, documento });
}

/**
 * `previewHash` da prévia do MDF-e: o manifesto na versão lida e a frota resolvida (o CPF entra só no hash, nunca na
 * resposta). Mudou o manifesto, um veículo, um condutor ou um contratante depois da prévia → a D4 recusa
 * (409 FISCAL_PREVIEW_STALE).
 */
export function mdfePreviewHash(payload: MdfeOriginPayload): string {
  return createHash('sha256').update(canonicalManifestJson({ operation: 'mdfe-preview', payload }), 'utf8').digest('hex');
}

/** Resumo da prévia para a tela (sem CPF inteiro). */
export function mdfePreviewSummary(payload: MdfeOriginPayload): Record<string, unknown> {
  const { manifest } = payload;
  return {
    manifestId: manifest.id,
    rowVersion: manifest.rowVersion,
    emitterType: manifest.emitterType,
    laterLoading: manifest.laterLoading,
    startUf: manifest.startUf,
    endUf: manifest.endUf,
    route: manifest.route,
    loadingCities: manifest.loadingCities.map((city) => ({ cityIbge: city, name: payload.cityNames[city] ?? null })),
    unloading: manifest.unloading.map((item) => ({ cityIbge: item.cityIbge, name: payload.cityNames[item.cityIbge] ?? null, ctes: item.cteKeys.length, nfes: item.nfeKeys.length })),
    vehicle: { plate: payload.vehicle.plate, ownership: payload.vehicle.ownership },
    trailers: payload.trailers.map((trailer) => trailer.plate),
    drivers: payload.drivers.map((driver) => ({ id: driver.id, name: driver.name, cpfMasked: `***.${driver.cpf.slice(3, 6)}.${driver.cpf.slice(6, 9)}-**` })),
    cargo: manifest.cargo,
    taxes: 'sem tributo (MDF-e)',
  };
}
