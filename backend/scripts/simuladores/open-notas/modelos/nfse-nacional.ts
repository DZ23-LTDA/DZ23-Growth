/**
 * F4-D3b: NFS-e Nacional no simulador v2 (ONB-120/123). A "SEFIN" do simulador apura vBC = vServ − vDescIncond e
 * vISSQN = NBR 5891(vBC × pAliq) e devolve em `apurado_pela_autoridade` (ONB-014) — regra SINTÉTICA do simulador para o
 * DZ23 conferir a comparação; não é a regra oficial de apuração (ONB-014 [A CONFIRMAR] no Anexo I v1.02).
 * Endurecido (tradutor do DZ23): recusa a DPS sem os obrigatórios do XSD v1.02 (`TCInfDPS`, `TCServ`, `TCCServ`,
 * `TCTribMunicipal`, `TCTribTotal`, `TCRegTrib`; `tiposComplexos_v1.02.xsd`) que são do contribuinte — série, número e
 * `verAplic` são do emissor (ONB-023) e `tpAmb` vem do ambiente do envelope.
 */
import { taxOf } from '../../../../shared/src/fiscal-math.js';
import { ehObjeto, pegar, type Conferencias, type Detalhe } from '../envelope.js';
import type { ModeloSimulado } from './index.js';

/** Tomador no exterior (DPS v1.01, TCInfoPessoa NIF | cNaoNIF): endereço TCEnderExt com cPais ISO, cEndPost, xCidade e xEstProvReg. */
function regraTomadorExterior(documento: Record<string, unknown>): Detalhe[] {
  const toma = documento.toma as Record<string, unknown> | undefined;
  if (!toma || (toma.NIF === undefined && toma.cNaoNIF === undefined)) return [];
  const problemas: Detalhe[] = [];
  if (toma.NIF !== undefined && (typeof toma.NIF !== 'string' || toma.NIF.length < 1 || toma.NIF.length > 40)) problemas.push({ campo: 'toma.NIF', problema: '1 a 40 caracteres' });
  if (toma.cNaoNIF !== undefined && !['0', '1', '2'].includes(String(toma.cNaoNIF))) problemas.push({ campo: 'toma.cNaoNIF', problema: '0, 1 ou 2' });
  const ext = (toma.end as Record<string, unknown> | undefined)?.endExt as Record<string, unknown> | undefined;
  if (typeof ext?.cPais !== 'string' || !/^[A-Z]{2}$/u.test(ext.cPais)) problemas.push({ campo: 'toma.end.endExt.cPais', problema: 'ISO 3166 alfa-2' });
  for (const campo of ['cEndPost', 'xCidade', 'xEstProvReg']) {
    if (typeof ext?.[campo] !== 'string' || (ext[campo] as string).trim() === '') problemas.push({ campo: `toma.end.endExt.${campo}`, problema: 'obrigatório (TCEnderExt)' });
  }
  return problemas;
}

export function conferenciasNfse(municipal: boolean): Conferencias {
  return {
    obrigatorios: [
      ...(municipal ? ['cMun'] : []), 'cLocEmi', 'dCompet', 'tpEmit', 'serv.locPrest', 'serv.cServ.cTribNac', 'serv.cServ.cNBS', 'serv.cServ.xDescServ',
      'valores.vServPrest.vServ_cents', 'valores.trib.tribMun.tribISSQN', 'valores.trib.tribMun.tpRetISSQN', 'valores.trib.totTrib',
    ],
    obrigatoriosEmitente: ['regTrib.opSimpNac', 'regTrib.regEspTrib'],
    itens: null, somas: [], aritmetica: [],
    regrasDocumento: [regraTomadorExterior],
  };
}

export function apurarIss(documento: Record<string, unknown>): Record<string, number> {
  const vServ = pegar(documento, 'valores.vServPrest.vServ_cents').find((item) => typeof item === 'number');
  const desconto = pegar(documento, 'valores.vDescCondIncond.vDescIncond_cents').find((item) => typeof item === 'number');
  const pAliq = pegar(documento, 'valores.trib.tribMun.pAliq_ppm').find((item) => typeof item === 'number');
  if (typeof vServ !== 'number') return {};
  const vBC = vServ - (typeof desconto === 'number' ? desconto : 0);
  const trib = pegar(documento, 'valores.trib.tribMun').find(ehObjeto);
  return { vBC_cents: vBC, ...(typeof pAliq === 'number' && trib ? { vISSQN_cents: taxOf(vBC, pAliq) } : {}) };
}

export const nfseNacional: ModeloSimulado = {
  tipo: 'nfse_nacional', rota: 'nfse-nacional', mod: null, prova: 'chave50', digitosProtocolo: null, cStatAutorizado: '100',
  procRoot: 'NFSe', docRoot: 'infNFSe', representacao: 'DANFSe', inutilizacao: false, recebidos: true, contingencia: [],
  leiaute: { versao: '1.02', pacote: 'NFSe_v1.02' }, conferencias: conferenciasNfse(false), apurar: apurarIss,
};
