import { EMITTER_CNPJ } from './purchase-xml-entry-fixtures.js';

import type { AcquisitionCreditPolicy } from '../../shared/src/acquisition-credits.js';

/**
 * FIX-CUSTO-2027: notas SINTETICAS com os grupos da reforma tributária (NT 2025.002 v1.61: `IBSCBS`, `IS`, `IBSCBSTot`, `ISTot`,
 * `vItem` e `vNFTot`; NT 2026.005: `gTribSN`). Só dado inventado; os valores dos impostos vêm prontos, como numa nota de verdade.
 */
export interface NotaItem {
  code: string; gtin?: string; ncm?: string | undefined; qty?: string; vProd: string; vDesc?: string; vFrete?: string; vICMS?: string; vPIS?: string; vCOFINS?: string; vIPI?: string; vICMSST?: string;
  vCBS?: string; vIBS?: string; vIS?: string; monoCBS?: string; monoIBS?: string; simplesCBS?: string; simplesIBS?: string; transicao408?: boolean; vItem?: string | undefined;
  rastro?: Array<{ code: string; qty: string; dVal: string }>;
}
export interface NotaTotais {
  vProd: string; vDesc?: string; vFrete?: string; vIPI?: string; vST?: string; vNF: string; vCBS?: string; vIBS?: string; vIS?: string; monoCBS?: string; monoIBS?: string;
  /** Ausente = a nota não traz o vNFTot. */
  vNFTot?: string | undefined;
}
export interface Nota { accessKey: string; dhEmi?: string | undefined; crt?: string; itens: NotaItem[]; totais: NotaTotais }

const tag = (name: string, value: string | undefined): string => (value === undefined ? '' : `<${name}>${value}</${name}>`);

function reformaDoItem(item: NotaItem): string {
  const regular = item.vCBS === undefined && item.vIBS === undefined && !item.transicao408 ? '' : `<gIBSCBS><vBC>1.00</vBC><gIBSUF><pIBSUF>0.0500</pIBSUF><vIBSUF>0.00</vIBSUF></gIBSUF><gIBSMun><pIBSMun>0.0500</pIBSMun><vIBSMun>0.00</vIBSMun></gIBSMun>${tag('vIBS', item.vIBS ?? '0.00')}<gCBS><pCBS>10.4000</pCBS>${item.transicao408 ? '<indTransicao408>1</indTransicao408>' : ''}${tag('vCBS', item.vCBS ?? '0.00')}</gCBS></gIBSCBS>`;
  const mono = item.monoCBS === undefined ? '' : `<gIBSCBSMono><gIBSMonoAdRem><gMonoPadrao><vIBSMono>${item.monoIBS}</vIBSMono></gMonoPadrao></gIBSMonoAdRem><gCBSMonoAdRem><gMonoPadrao><vCBSMono>${item.monoCBS}</vCBSMono></gMonoPadrao></gCBSMonoAdRem><vTotIBSMonoItem>${item.monoIBS}</vTotIBSMonoItem><vTotCBSMonoItem>${item.monoCBS}</vTotCBSMonoItem></gIBSCBSMono>`;
  const simples = item.simplesCBS === undefined ? '' : `<gTribSN><gIBSSN><pIBSSN>0.0100</pIBSSN><vIBSSN>${item.simplesIBS}</vIBSSN></gIBSSN><gCBSSN><pCBSSN>1.0000</pCBSSN><vCBSSN>${item.simplesCBS}</vCBSSN></gCBSSN></gTribSN>`;
  const grupo = regular || mono || simples ? `<IBSCBS><CST>000</CST><cClassTrib>000001</cClassTrib>${regular}${mono}${simples}</IBSCBS>` : '';
  return `${item.vIS === undefined ? '' : `<IS><CSTIS>000</CSTIS><cClassTribIS>000001</cClassTribIS><vIS>${item.vIS}</vIS></IS>`}${grupo}`;
}

export function notaXml(nota: Nota): Uint8Array {
  const itens = nota.itens.map((item, index) => `<det nItem="${index + 1}"><prod><cProd>${item.code}</cProd><cEAN>${item.gtin ?? 'SEM GTIN'}</cEAN><xProd>${item.code} SINTETICO</xProd>${tag('NCM', item.ncm)}<uCom>UN</uCom><qCom>${item.qty ?? '10.0000'}</qCom><vUnCom>1.00</vUnCom>${tag('vProd', item.vProd)}${tag('vFrete', item.vFrete)}${tag('vDesc', item.vDesc)}${(item.rastro ?? []).map((lot) => `<rastro><nLote>${lot.code}</nLote><qLote>${lot.qty}</qLote><dFab>2026-12-01</dFab><dVal>${lot.dVal}</dVal></rastro>`).join('')}</prod>
<imposto>${item.vICMSST === undefined ? `<ICMS><ICMS00><orig>0</orig><CST>00</CST><vICMS>${item.vICMS ?? '0.00'}</vICMS></ICMS00></ICMS>` : `<ICMS><ICMS10><orig>0</orig><CST>10</CST><vICMS>${item.vICMS ?? '0.00'}</vICMS><vICMSST>${item.vICMSST}</vICMSST></ICMS10></ICMS>`}${item.vIPI === undefined ? '' : `<IPI><cEnq>999</cEnq><IPITrib><CST>50</CST><vIPI>${item.vIPI}</vIPI></IPITrib></IPI>`}${item.vPIS === undefined ? '' : `<PIS><PISAliq><CST>01</CST><vPIS>${item.vPIS}</vPIS></PISAliq></PIS>`}${item.vCOFINS === undefined ? '' : `<COFINS><COFINSAliq><CST>01</CST><vCOFINS>${item.vCOFINS}</vCOFINS></COFINSAliq></COFINS>`}${reformaDoItem(item)}</imposto>${tag('vItem', item.vItem)}</det>`).join('\n');
  const t = nota.totais;
  const ibscbs = t.vCBS === undefined && t.monoCBS === undefined ? '' : `<IBSCBSTot><vBCIBSCBS>1.00</vBCIBSCBS>${t.vCBS === undefined ? '' : `<gIBS><gIBSUF><vIBSUF>0.00</vIBSUF></gIBSUF><gIBSMun><vIBSMun>0.00</vIBSMun></gIBSMun>${tag('vIBS', t.vIBS)}</gIBS><gCBS>${tag('vCBS', t.vCBS)}</gCBS>`}${t.monoCBS === undefined ? '' : `<gMono><vIBSMono>${t.monoIBS}</vIBSMono><vCBSMono>${t.monoCBS}</vCBSMono><vIBSMonoReten>0.00</vIBSMonoReten><vCBSMonoReten>0.00</vCBSMonoReten><vIBSMonoRet>0.00</vIBSMonoRet><vCBSMonoRet>0.00</vCBSMonoRet></gMono>`}</IBSCBSTot>`;
  return new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe"><NFe><infNFe Id="NFe${nota.accessKey}"><ide>${tag('dhEmi', nota.dhEmi)}<tpAmb>1</tpAmb></ide><emit><CNPJ>${EMITTER_CNPJ}</CNPJ>${tag('CRT', nota.crt ?? '3')}</emit>
${itens}
<total><ICMSTot>${tag('vProd', t.vProd)}${tag('vFrete', t.vFrete)}${tag('vDesc', t.vDesc)}${tag('vIPI', t.vIPI)}${tag('vST', t.vST)}${tag('vNF', t.vNF)}</ICMSTot>${t.vIS === undefined ? '' : `<ISTot><vIS>${t.vIS}</vIS></ISTot>`}${ibscbs}${tag('vNFTot', t.vNFTot)}</total>
<infAdic><infCpl>XML SINTETICO de teste (FIX-CUSTO-2027)</infCpl></infAdic></infNFe></NFe></nfeProc>`);
}

/** Chave SINTETICA da nota de número `n` do emitente dos testes. */
export const chaveNota = (n: number, anoMes = '2701'): string => `35${anoMes}${EMITTER_CNPJ}55001${String(2_027_000 + n).padStart(9, '0')}1${String(n).padStart(8, '0')}${n % 10}`;

/** Nota de 31/12/2026 com CBS e IBS de teste (0,9 % e 0,1 %): em 2026 eles não mudam nada. Os mesmos produtos da nota da FIX-PEND-78. */
export const NOTA_2026_KEY = chaveNota(26, '2612');
export function nota2026Xml(dhEmi: string | undefined = '2026-12-31T23:30:00-03:00'): Uint8Array {
  return notaXml({
    accessKey: NOTA_2026_KEY, ...(dhEmi ? { dhEmi } : {}),
    itens: [
      { code: 'PARAF-SINT-01', gtin: '7891234567895', qty: '100.0000', vProd: '1000.00', vICMS: '180.00', vIPI: '50.00', vPIS: '16.50', vCOFINS: '76.00', vCBS: '7.38', vIBS: '0.82' },
      { code: 'PORCA-SINT-02', qty: '3.0000', vProd: '333.33', vICMS: '40.00', vICMSST: '15.00', vPIS: '5.50', vCOFINS: '25.33', vCBS: '2.64', vIBS: '0.29' },
    ],
    totais: { vProd: '1333.33', vFrete: '10.00', vIPI: '50.00', vST: '15.00', vNF: '1408.33', vCBS: '10.02', vIBS: '1.11', vNFTot: '1408.33' },
  });
}

export const POLICIES_2026: Readonly<Record<string, AcquisitionCreditPolicy | null>> = {
  simples: { regime: 'simples_nacional', pisCofinsRegime: 'simples' },
  presumido: { regime: 'lucro_presumido', pisCofinsRegime: 'cumulativo' },
  real: { regime: 'lucro_real', pisCofinsRegime: 'nao_cumulativo' },
  semPerfil: null,
};