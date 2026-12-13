/**
 * F4-FOCUS-PONTE: envelopes do contrato v2 para os testes da ponte Focus (dados SINTÉTICOS). CT-e, MDF-e e DC-e saem dos
 * builders REAIS do DZ23 (M1, M3, M4) com os fixtures das tarefas; NFCom, NFGas e NFS-e Nacional (sem compositor ainda)
 * são envelopes do leiaute oficial que o contrato v2 aceita (`OPEN_NOTAS_V2_MODELS[modelo].build`).
 */
import { buildDceDocument } from '../../api/src/fiscal/dce/dce-document.builder.js';
import { assertMdfeComposable, buildMdfeDocument, createMdfeOriginReader } from '../../api/src/fiscal/manifest/index.js';
import { TransportServiceService, buildCteDocument, createCteOriginReader } from '../../api/src/fiscal/transport/index.js';
import { documentInput } from './dce-fixtures.js';
import { COMPANY_A as MANIFEST_COMPANY, TENANT as MANIFEST_TENANT, mdfeHarness, manifestCtx, prestadorInput, seedFleet } from './manifest-fixtures.js';
import { COMPANY_A, EST_A, TENANT, actor, cargaInput, osInput, simplificadoInput, syntheticTransportTax, transportBackend, transportSeed } from './transport-fixtures.js';

import type { DceDocumentInput } from '../../api/src/fiscal/dce/dce.types.js';
import type { FiscalOriginSnapshot } from '../../api/src/fiscal/issuance/index.js';
import type { MdfeOriginPayload } from '../../api/src/fiscal/manifest/index.js';
import type { ProviderDocument } from '../../api/src/fiscal/providers/fiscal-provider.port.js';
import type { CteOriginPayload, TransportDocumentType } from '../../api/src/fiscal/transport/index.js';

type Json = Record<string, unknown>;

/** Municípios dos fixtures (código IBGE → nome oficial) para o `cityNames` falso da Focus. */
export const FOCUS_TEST_CITIES: Readonly<Record<string, string>> = Object.freeze({
  5208707: 'Goiânia', 5201405: 'Aparecida de Goiânia', 5300108: 'Brasília', 3550308: 'São Paulo',
});

const CALCULATION_ID = '3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b';
let sequence = 0;

/** CT-e, CT-e OS ou CT-e Simplificado pelo builder real (simplificado sem IBS/CBS por entrega: a Focus não tem o campo). */
export async function cteEnvelope(type: TransportDocumentType): Promise<ProviderDocument> {
  const scope = { tenantId: TENANT, companyId: COMPANY_A };
  const knownAt = new Date('2026-12-10T15:00:00.000Z');
  const backend = transportBackend(transportSeed());
  const service = new TransportServiceService({ backend, clock: { now: () => knownAt } });
  const input = type === 'cte' ? cargaInput() : type === 'cteos' ? osInput() : simplificadoInput();
  const created = await service.create(actor(), { ...input, idempotencyKey: `chave-focus-ponte-${++sequence}-SINTETICO` });
  const origin: FiscalOriginSnapshot = await createCteOriginReader(backend.repository)
    .read(undefined, scope, { kind: 'prestacao_transporte', id: created.service.id }, { actorId: 'financeiro-1' });
  const result = await syntheticTransportTax().calculate(undefined, {
    scope, actorId: 'financeiro-1', origin, payload: origin.payload as unknown as CteOriginPayload, type, establishmentId: EST_A, knownAt,
  });
  const calc = { ...result, calculationId: CALCULATION_ID, dhEmi: '2026-12-10T12:00:00-03:00' };
  return structuredClone(buildCteDocument(origin, type === 'cte_simplificado' ? { ...calc, deliveriesIbsCbs: undefined, ibsCbsTotals: undefined } : calc));
}

/** MDF-e de prestador de serviço pelo builder real. */
export async function mdfeEnvelope(): Promise<ProviderDocument> {
  const harness = mdfeHarness();
  const fleet = await seedFleet(harness.manifests);
  const ids = { tractor: fleet.tractor.id, driver: fleet.driver1.id, trailer: fleet.trailer.id, driver2: fleet.driver2.id };
  const { manifest } = await harness.service.create(manifestCtx(), { ...prestadorInput(ids), idempotencyKey: `manifesto-focus-ponte-${++sequence}-SINTETICO` });
  const origin = await createMdfeOriginReader(harness.manifests)
    .read(undefined, { tenantId: MANIFEST_TENANT, companyId: MANIFEST_COMPANY }, { kind: 'manifesto', id: manifest.id }, { actorId: 'x' });
  const payload = origin.payload as unknown as MdfeOriginPayload;
  assertMdfeComposable(payload);
  return structuredClone(buildMdfeDocument(payload, { calculationId: CALCULATION_ID, dhEmi: '2026-12-10T12:00:00-03:00' }));
}

/** DC-e pelo builder real (itens com NCM: a Focus exige `codigo_ncm`). */
export function dceEnvelope(): ProviderDocument {
  const items: DceDocumentInput['items'] = [
    { description: 'Livro SINTETICO', ncm: '49019900', quantityDec: '2.0000', unitValueCents: 3000, additionalInfo: null },
  ];
  return structuredClone(buildDceDocument(documentInput({ items })));
}
/** NFCom SINTETICA: internet R$ 100,00 (ICMS 18 %, PIS, COFINS, FUST, FUNTTEL, IBS/CBS) + item do Simples R$ 50,50. */
export function nfcomEnvelope(): Json {
  return {
    calculo: { id: '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f' },
    dhEmi: '2026-12-10T12:00:00-03:00',
    emitente: {
      CNPJ: '11222333000181', IE: '101234567', CRT: '3', xNome: 'Telecom SINTETICA', xFant: 'TELE SINTETICA',
      enderEmit: { xLgr: 'Av. SINTETICA', nro: '1', xBairro: 'Setor SINTETICO', cMun: '5208707', CEP: '74000000', UF: 'GO', fone: '6233330000' },
    },
    documento: {
      ide: {
        cUF: '52', tpAmb: '2', mod: '62', serie: '1', nNF: '123', cNF: '1234567', cDV: '0', tpEmis: '1', nSiteAutoriz: '0',
        cMunFG: '5208707', finNFCom: '0', tpFat: '0', verProc: 'DZ23-SINTETICO',
      },
      dest: {
        xNome: 'Cliente SINTETICO', CPF: '52998224725', indIEDest: '9',
        enderDest: { xLgr: 'Rua SINTETICA', nro: '100', xBairro: 'Centro', cMun: '5201405', xMun: 'Aparecida de Goiania', CEP: '74900000', UF: 'GO', email: 'cliente@sintetico.invalid' },
      },
      assinante: { iCodAssinante: 'ASS-001', tpAssinante: '3', tpServUtil: '4', nContrato: 'CT-77', dContratoIni: '2026-01-01', NroTermPrinc: '62999990000', cUFPrinc: '52' },
      det: [
        {
          nItem: '1',
          prod: { cProd: 'PLANO-100', xProd: 'Internet 100 Mega SINTETICA', cClass: '0100401', CFOP: '5307', uMed: '4', qFaturada_dec: '1.0000', vItem_cents: 10_000, vProd_cents: 10_000 },
          imposto: {
            ICMS00: { CST: '00', vBC_cents: 10_000, pICMS_ppm: 180_000, vICMS_cents: 1_800 },
            PIS: { CST: '01', vBC_cents: 10_000, pPIS_ppm: 6_500, vPIS_cents: 65 },
            COFINS: { CST: '01', vBC_cents: 10_000, pCOFINS_ppm: 30_000, vCOFINS_cents: 300 },
            FUST: { vBC_cents: 10_000, pFUST_ppm: 10_000, vFUST_cents: 100 },
            FUNTTEL: { vBC_cents: 10_000, pFUNTTEL_ppm: 5_000, vFUNTTEL_cents: 50 },
            IBSCBS: {
              CST: '000', cClassTrib: '000001',
              gIBSCBS: {
                vBC_cents: 10_000, gIBSUF: { pIBSUF_ppm: 1_000, vIBSUF_cents: 10 }, gIBSMun: { pIBSMun_ppm: 0, vIBSMun_cents: 0 }, vIBS_cents: 10,
                gCBS: { pCBS_ppm: 9_000, vCBS_cents: 90 },
              },
            },
          },
        },
        {
          nItem: '2',
          prod: { cProd: 'SVA-01', xProd: 'Servico adicional SINTETICO', cClass: '0600101', uMed: '4', qFaturada_dec: '2.0000', vItem_cents: 2_525, vProd_cents: 5_050 },
          imposto: { ICMSSN: { CST: '90', indSN: '1' } },
          infAdProd: 'Item SINTETICO do Simples',
        },
      ],
      total: {
        vProd_cents: 15_050,
        ICMSTot: { vBC_cents: 10_000, vICMS_cents: 1_800, vICMSDeson_cents: 0, vFCP_cents: 0 },
        vCOFINS_cents: 300, vPIS_cents: 65, vFUNTTEL_cents: 50, vFUST_cents: 100,
        vRetTribTot: { vRetPIS_cents: 0, vRetCofins_cents: 0, vRetCSLL_cents: 0, vIRRF_cents: 0 },
        vDesc_cents: 0, vOutro_cents: 0, vNF_cents: 15_050,
        IBSCBSTot: {
          vBCIBSCBS_cents: 10_000,
          gIBS: { gIBSUF: { vDif_cents: 0, vDevTrib_cents: 0, vIBSUF_cents: 10 }, gIBSMun: { vDif_cents: 0, vDevTrib_cents: 0, vIBSMun_cents: 0 }, vIBS_cents: 10 },
          gCBS: { vDif_cents: 0, vDevTrib_cents: 0, vCBS_cents: 90 },
        },
        vTotDFe_cents: 15_050,
      },
      gFat: {
        CompetFat: '202612', dVencFat: '2026-12-20', dPerUsoIni: '2026-11-01', dPerUsoFim: '2026-11-30',
        codBarras: '83600000001505000000000000000000000000000000', codBanco: '001', codAgencia: '1234',
        enderCorresp: { xLgr: 'Rua SINTETICA', nro: '100', xBairro: 'Centro', cMun: '5201405', CEP: '74900000', UF: 'GO' },
      },
      autXML: [{ CNPJ: '11444777000161' }],
      infAdic: { infCpl: 'Nota SINTETICA de teste' },
      gRespTec: { CNPJ: '11444777000161', xContato: 'Responsavel SINTETICO', email: 'rt@sintetico.invalid', fone: '6233331111', idCSRT: '01', hashCSRT: 'SINTETICOhashCSRT000' },
    },
  };
}


/** NFGas SINTETICA: 50,5 m³ a R$ 5,20 (R$ 262,60), ICMS 17 %, PIS 1,65 %, COFINS 7,6 %, taxa regulatória 0,5 % e IBS/CBS. */
export function nfgasEnvelope(): Json {
  return {
    calculo: { id: '9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4' },
    dhEmi: '2026-12-10T12:00:00-03:00',
    emitente: {
      CNPJ: '11222333000181', IE: '101234567', xNome: 'Distribuidora de Gas SINTETICA',
      enderEmit: { xLgr: 'Av. SINTETICA', nro: '1', xBairro: 'Setor SINTETICO', cMun: '5208707', xMun: 'Goiania', CEP: '74000000', UF: 'GO' },
    },
    documento: {
      ide: {
        cUF: '52', tpAmb: '2', mod: '76', serie: '1', nNF: '55', cNF: '7654321', cDV: '3', tpEmis: '1', nSiteAutoriz: '0',
        cMunFG: '5208707', finNFGas: '0', tpFat: '0', verProc: 'DZ23-SINTETICO',
      },
      dest: {
        xNome: 'Condominio SINTETICO', CNPJ: '11444777000161', IE: '109876543',
        enderDest: { xLgr: 'Rua SINTETICA', nro: '100', xBairro: 'Centro', cMun: '5201405', CEP: '74900000', UF: 'GO' },
      },
      instalacao: { idInstalacao: 'INST-0001', tpInstalacao: '1', tpClasse: '1', latGPS: '-16.6869', longGPS: '-49.2648' },
      gMed: [{ nMed: '01', idEqp: 'MED-SINTETICO-1', dMedAnt: '2026-11-01', vMedAnt_dec: '1200.0000', dMedAtu: '2026-12-01', vMedAtu_dec: '1250.5000', tpEqp: '1', tpMedidor: '1' }],
      det: [{
        nItem: '1',
        gTarif: [{ dIniTarif: '2026-01-01', nAto: '0042', anoAto: '2026', tpFaixaCons: '1', vTarifAplic_cents: 520 }],
        prod: {
          indOrigemQtd: '1', gMedicao: { nMed: '01', tpMotNaoLeitura: '1', xMotNaoLeitura: 'Leitura SINTETICA estimada' },
          cProd: 'GAS-RES', xProd: 'Gas natural canalizado SINTETICO', cClass: '0100101', CFOP: '5652', uMed: '1', qFaturada_dec: '50.5000',
          vItem_cents: 520, fatorPCS_dec: '1.0000', vProd_cents: 26_260, vItemLiq_cents: 500, vProdLiq_cents: 25_250,
        },
        imposto: {
          orig: '0',
          ICMS00: { CST: '00', vBC_cents: 26_260, pICMS_ppm: 170_000, vICMS_cents: 4_464 },
          IBSCBS: {
            CST: '000', cClassTrib: '000001',
            gIBSCBS: {
              vBC_cents: 26_260, gIBSUF: { pIBSUF_ppm: 1_000, vIBSUF_cents: 26 }, gIBSMun: { pIBSMun_ppm: 0, vIBSMun_cents: 0 }, vIBS_cents: 26,
              gCBS: { pCBS_ppm: 9_000, vCBS_cents: 236 },
            },
          },
          PIS: { CST: '01', vBC_cents: 26_260, pPIS_ppm: 16_500, vPIS_cents: 433 },
          COFINS: { CST: '01', vBC_cents: 26_260, pCOFINS_ppm: 76_000, vCOFINS_cents: 1_996 },
          TxReg: { vBC_cents: 26_260, pTaxa_ppm: 5_000, vTaxa_cents: 131 },
        },
        infAdProd: 'Consumo SINTETICO',
      }],
      total: {
        vProd_cents: 26_260,
        ICMSTot: { vBC_cents: 26_260, vICMS_cents: 4_464, vICMSDeson_cents: 0, vFCP_cents: 0, vBCST_cents: 0, vST_cents: 0, vFCPST_cents: 0 },
        vRetTribTot: { vRetPIS_cents: 0, vRetCofins_cents: 0, vRetCSLL_cents: 0, vIRRF_cents: 0 },
        vCOFINS_cents: 1_996, vPIS_cents: 433, vTxReg_cents: 131, vNF_cents: 26_260,
        IBSCBSTot: {
          vBCIBSCBS_cents: 26_260,
          gIBS: { gIBSUF: { vDif_cents: 0, vDevTrib_cents: 0, vIBSUF_cents: 26 }, gIBSMun: { vDif_cents: 0, vDevTrib_cents: 0, vIBSMun_cents: 0 }, vIBS_cents: 26 },
          gCBS: { vDif_cents: 0, vDevTrib_cents: 0, vCBS_cents: 236 },
        },
        vTotDFe_cents: 26_260,
      },
      pgtoVinc: { pgto: [{ nPag: '1', idTransacao: 'TX-SINTETICA-01', tpMeioPgto: '17', CNPJReceb: '11222333000181', CNPJBasePSP: '00000000' }] },
      gFat: {
        CompetFat: '202612', dVencFat: '2026-12-20', dProxLeitura: '2027-01-02', codBarras: '83600000002626000000000000000000000000000000',
        codDebAuto: 'DEB-0001',
        enderCorresp: { xLgr: 'Rua SINTETICA', nro: '100', xBairro: 'Centro', cMun: '5208707', CEP: '74000000', UF: 'GO' },
      },
      gAgencia: {
        nomeAgenciaAtend: 'Agencia SINTETICA',
        gHistCons: [{ xHistorico: 'Consumo em m3', gCons: [{ CompetFat: '202611', uMed: '1', qtdDias: '30', consumo_dec: '48.0000', vFat_cents: 24_960 }], medMensal_dec: '48.0000' }],
      },
      infAdic: { infCpl: 'NFGas SINTETICA de teste' },
    },
  };
}


/** DPS SINTETICA: consultoria R$ 1.500,00, desconto incondicionado R$ 100,00, ISS 5 %, PIS/COFINS e IBS/CBS. */
export function nfseNacionalEnvelope(): Json {
  return {
    calculo: { id: '2b3c4d5e-6f70-4812-9a3b-4c5d6e7f8091' },
    dhEmi: '2026-12-10T12:00:00-03:00',
    emitente: {
      CNPJ: '11222333000181', IM: '12345', xNome: 'Consultoria SINTETICA',
      end: { endNac: { cMun: '5208707', CEP: '74000000' }, xLgr: 'Av. SINTETICA', nro: '1', xBairro: 'Setor SINTETICO' },
      fone: '6233330000', email: 'fiscal@sintetica.invalid',
      regTrib: { opSimpNac: '1', regEspTrib: '0' },
    },
    documento: {
      tpAmb: '2', verAplic: 'DZ23-SINTETICO', serie: '1', nDPS: '42', dCompet: '2026-12-10', tpEmit: '1', finNFSe: '0', cLocEmi: '5208707',
      toma: {
        CPF: '52998224725', xNome: 'Tomador SINTETICO',
        end: { endNac: { cMun: '5201405', CEP: '74900000' }, xLgr: 'Rua SINTETICA', nro: '100', xBairro: 'Centro' }, email: 'tomador@sintetico.invalid',
      },
      indDest: '0',
      serv: {
        locPrest: { cLocPrestacao: '5208707' },
        cServ: { cTribNac: '010701', cNBS: '115021000', xDescServ: 'Consultoria SINTETICA em sistemas' },
        infoCompl: { xPed: 'PED-01', gItemPed: { xItemPed: ['1', '2'] }, xInfComp: 'Servico SINTETICO de teste' },
      },
      valores: {
        vServPrest: { vServ_cents: 150_000 },
        vDescCondIncond: { vDescIncond_cents: 10_000 },
        trib: {
          tribMun: { tribISSQN: '1', tpRetISSQN: '1', pAliq_ppm: 50_000 },
          tribFed: { piscofins: { CST: '01', vBCPisCofins_cents: 140_000, pAliqPis_ppm: 6_500, pAliqCofins_ppm: 30_000, vPis_cents: 910, vCofins_cents: 4_200 } },
          totTrib: { indTotTrib: '0' },
        },
      },
      IBSCBS: { indFinal: '0', cIndOp: '100301', valores: { trib: { CST: '000', cClassTrib: '000001' } } },
    },
  };
}
