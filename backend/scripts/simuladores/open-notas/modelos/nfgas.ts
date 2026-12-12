/**
 * F4-D3b + F4-M6: NFGas (76) no simulador v2 — o lado do `open_notas_br`, escrito à parte do adaptador do DZ23. Campos de
 * ocorrência 1-1 do leiaute que o cliente informa (MOC NFGas 1.00g Anexo I): ide (mod 76, cMunFG, finNFGas, tpFat), dest,
 * por item prod (indOrigemQtd, cProd, xProd, cClass, uMed, qFaturada, vItem, vProd) e imposto (orig, IBSCBS), totais
 * (G126/G128/G135/G137), gFat no faturamento normal (campo 383) e as regras do medidor: G180 (rej. 520) tpEqp 1 exige
 * tpMedidor; G181 (rej. 521) tpEqp 2 não informa; rej. 522 classe 99 exige xClasse.
 */
import type { Detalhe } from '../envelope.js';
import type { ModeloSimulado } from './index.js';

const objeto = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function medidores(documento: Record<string, unknown>): Detalhe[] {
  const problemas: Detalhe[] = [];
  (Array.isArray(documento.gMed) ? documento.gMed : []).forEach((medidor, indice) => {
    if (!objeto(medidor)) return;
    if (medidor.tpEqp === '1' && !medidor.tpMedidor) problemas.push({ campo: `gMed[${indice}].tpMedidor`, problema: 'obrigatório para medidor (rejeição 520)' });
    if (medidor.tpEqp === '2' && medidor.tpMedidor !== undefined) problemas.push({ campo: `gMed[${indice}].tpMedidor`, problema: 'proibido para conversor (rejeição 521)' });
  });
  const instalacao = documento.instalacao;
  if (objeto(instalacao) && instalacao.tpClasse === '99' && !instalacao.xClasse) problemas.push({ campo: 'instalacao.xClasse', problema: 'obrigatório na classe 99 (rejeição 522)' });
  return problemas;
}

function fatura(documento: Record<string, unknown>): Detalhe[] {
  const ide = objeto(documento.ide) ? documento.ide : {};
  if (ide.tpFat !== '1' && ide.tpFat !== '3') return [];
  const gFat = objeto(documento.gFat) ? documento.gFat : {};
  return ['CompetFat', 'dVencFat', 'dProxLeitura', 'codBarras'].filter((campo) => !gFat[campo]).map((campo) => ({ campo: `gFat.${campo}`, problema: 'obrigatório (campo 383)' }));
}

export const nfgas: ModeloSimulado = {
  tipo: 'nfgas', rota: 'nfgas', mod: '76', prova: 'chave44', digitosProtocolo: 16, cStatAutorizado: '100',
  procRoot: 'nfgasProc', docRoot: 'NFGas', representacao: 'DANFGas', inutilizacao: false, recebidos: false, contingencia: ['offline'],
  leiaute: { versao: '1.00', pacote: 'PL_NFGas_100e' },
  conferencias: {
    obrigatorios: ['ide', 'ide.mod', 'ide.cMunFG', 'ide.finNFGas', 'ide.tpFat', 'dest.xNome', 'dest.enderDest.cMun', 'dest.enderDest.UF', 'det',
      'total.vProd_cents', 'total.vNF_cents', 'total.IBSCBSTot', 'total.vTotDFe_cents'],
    obrigatoriosPorItem: ['prod.indOrigemQtd', 'prod.cProd', 'prod.xProd', 'prod.cClass', 'prod.uMed', 'prod.qFaturada_dec', 'prod.vItem_cents', 'prod.vProd_cents',
      'imposto.orig', 'imposto.IBSCBS'],
    iguais: [['ide.mod', '76']],
    itens: 'det',
    somas: [
      ['total.vProd_cents', 'prod.vProd_cents'], ['total.ICMSTot.vBC_cents', 'imposto.ICMS*.vBC_cents'],
      ['total.ICMSTot.vICMS_cents', 'imposto.ICMS*.vICMS_cents'], ['total.vPIS_cents', 'imposto.PIS.vPIS_cents'],
      ['total.vCOFINS_cents', 'imposto.COFINS.vCOFINS_cents'],
    ],
    aritmetica: [
      { grupo: 'imposto.ICMS*', base: 'vBC_cents', aliquota: 'pICMS_ppm', valor: 'vICMS_cents' },
      { grupo: 'imposto.PIS', base: 'vBC_cents', aliquota: 'pPIS_ppm', valor: 'vPIS_cents' },
      { grupo: 'imposto.COFINS', base: 'vBC_cents', aliquota: 'pCOFINS_ppm', valor: 'vCOFINS_cents' },
    ],
    regrasDocumento: [medidores, fatura],
  },
};
