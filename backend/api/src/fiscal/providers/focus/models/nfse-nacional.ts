/**
 * F4-FOCUS-PONTE: envelope do contrato v2 da NFS-e Nacional — `documento` = filhos de infDPS do leiaute oficial (DPS v1.02,
 * XSD v1.02) com `_cents`/`_ppm`, como `open-notas/v2/models/nfse-nacional.ts` confere; `emitente` = o prestador (grupo
 * prest) — traduzido para o corpo da DPS na API v2 da Focus NFe (`POST /v2/nfsen`).
 *
 * Fonte da tabela FECHADA "tag → campo": a tabela oficial de campos da Focus (`evidencias/F04/FOCUS-PONTE/fontes/
 * focus-campos/nfse_nacional__EmissaoDPSXml`), que dá a tag XML de cada campo da API; o grupo da tag vem do sufixo do
 * campo (`_prestador`, `_tomador`, `_destinatario`, `_intermediario`, `_obra`, `_evento`...) e da descrição. Tag sem
 * campo documentado fica sem ler e o `finish()` recusa com `FOCUS_PAYLOAD_UNMAPPED` (nada é inventado). A tabela da Focus
 * não traz nome de município na DPS: só códigos IBGE.
 */
import { put } from '../focus-envelope.js';
import { FocusPayloadError } from '../focus-payload.mapper.js';

import type { FocusEnvelopeReader, FocusEnvelopeTranslator } from '../focus-envelope.js';

type Body = Record<string, unknown>;
/** [caminho da tag no envelope (a unidade sai do sufixo), campo da Focus, obrigatório na tabela da Focus]. */
type Row = readonly [path: string, key: string, required?: boolean];

function read(node: FocusEnvelopeReader, path: string, required: boolean): string | undefined {
  if (path.endsWith('_cents')) return node.cents(path, { required });
  if (path.endsWith('_ppm')) return node.ppm(path, { required });
  return node.text(path, { required });
}

function putRows(out: Body, node: FocusEnvelopeReader | null, rows: readonly Row[]): void {
  if (!node) return;
  for (const [path, key, required = false] of rows) put(out, key, read(node, path, required));
}

function requiredGroup(node: FocusEnvelopeReader, path: string): FocusEnvelopeReader {
  const group = node.child(path);
  if (group) return group;
  const field = `${node.path}.${path}`;
  throw new FocusPayloadError('FOCUS_PAYLOAD_INVALID', `Grupo obrigatório para a Focus NFe ausente no documento (campo ${field}); nada foi enviado.`, field);
}

/** Endereço TCEndereco/TCEnderObraEvento (endNac ou endExt + logradouro) nos campos `<campo>_<sufixo>`. */
function addressRows(base: string, suffix: string): Row[] {
  return [
    [`${base}endNac.cMun`, `codigo_municipio_${suffix}`], [`${base}endNac.CEP`, `cep_${suffix}`],
    [`${base}endExt.cPais`, `codigo_pais_ext_${suffix}`], [`${base}endExt.cEndPost`, `cep_ext_${suffix}`],
    [`${base}endExt.xCidade`, `nome_cidade_ext_${suffix}`], [`${base}endExt.xEstProvReg`, `regiao_ext_${suffix}`],
    [`${base}xLgr`, `logradouro_${suffix}`], [`${base}nro`, `numero_${suffix}`], [`${base}xCpl`, `complemento_${suffix}`],
    [`${base}xBairro`, `bairro_${suffix}`],
  ];
}

/** Pessoa (TCInfoPessoa / TCRTCInfoDest). `registry`: a Focus só tem CAEPF e IM para prestador, tomador e intermediário. */
function personRows(suffix: string, registry: boolean): Row[] {
  return [
    ['CNPJ', `cnpj_${suffix}`], ['CPF', `cpf_${suffix}`], ['NIF', `nif_${suffix}`], ['cNaoNIF', `motivo_ausencia_nif_${suffix}`],
    ...(registry ? [['CAEPF', `caepf_${suffix}`], ['IM', `inscricao_municipal_${suffix}`]] as const : []),
    ['xNome', `razao_social_${suffix}`], ...addressRows('end.', suffix), ['fone', `telefone_${suffix}`], ['email', `email_${suffix}`],
  ];
}

const PRESTADOR_ROWS: readonly Row[] = [
  ...personRows('prestador', true),
  ['regTrib.opSimpNac', 'codigo_opcao_simples_nacional', true], ['regTrib.regApTribSN', 'regime_tributario_simples_nacional'],
  ['regTrib.regEspTrib', 'regime_especial_tributacao', true],
];

/** infDPS: identificação, substituição, indDest, serviço (local, código, comércio exterior, obra, evento, complemento). */
const DPS_ROWS: readonly Row[] = [
  ['serie', 'serie_dps', true], ['nDPS', 'numero_dps', true], ['dCompet', 'data_competencia', true], ['tpEmit', 'emitente_dps', true],
  ['finNFSe', 'finalidade_emissao'], ['cLocEmi', 'codigo_municipio_emissora', true],
  ['subst.chSubstda', 'chave_nfse_substituida'], ['subst.cMotivo', 'codigo_justificativa_substituicao'], ['subst.xMotivo', 'motivo_substituicao'],
  ['indDest', 'indicador_destinatario'],
  ['serv.locPrest.cLocPrestacao', 'codigo_municipio_prestacao'], ['serv.locPrest.cPaisPrestacao', 'codigo_pais_prestacao'],
  ['serv.cServ.cTribNac', 'codigo_tributacao_nacional_iss', true], ['serv.cServ.cTribMun', 'codigo_tributacao_municipal_iss'],
  ['serv.cServ.cNBS', 'codigo_nbs'], ['serv.cServ.cIntContrib', 'codigo_interno_contribuinte'],
  ['serv.cServ.xDescServ', 'descricao_servico', true],
  ['serv.comExt.mdPrestacao', 'modo_prestacao'], ['serv.comExt.vincPrest', 'vinculo_negocio'], ['serv.comExt.tpMoeda', 'codigo_moeda'],
  ['serv.comExt.mecAFComexP', 'mecanismo_comercio_ext_prestador'], ['serv.comExt.mecAFComexT', 'mecanismo_comercio_ext_tomador'],
  ['serv.comExt.movTempBens', 'movimentacao_temporaria_bens'], ['serv.comExt.mdic', 'mdic'],
  ['serv.obra.inscImobFisc', 'inscricao_imobiliaria'], ['serv.obra.cObra', 'codigo_obra'], ['serv.obra.cCIB', 'codigo_cib_obra'],
  ['serv.obra.end.CEP', 'cep_obra'], ['serv.obra.end.endExt.cEndPost', 'cep_ext_obra'], ['serv.obra.end.endExt.xCidade', 'nome_cidade_ext_obra'],
  ['serv.obra.end.endExt.xEstProvReg', 'regiao_ext_obra'], ['serv.obra.end.xLgr', 'logradouro_obra'], ['serv.obra.end.nro', 'numero_obra'],
  ['serv.obra.end.xCpl', 'complemento_obra'], ['serv.obra.end.xBairro', 'bairro_obra'],
  ['serv.atvEvento.xNome', 'nome_evento'], ['serv.atvEvento.dtIni', 'data_inicio_evento'], ['serv.atvEvento.dtFim', 'data_fim_evento'],
  ['serv.atvEvento.idAtvEvt', 'codigo_evento'], ['serv.atvEvento.end.CEP', 'cep_evento'],
  ['serv.atvEvento.end.endExt.cEndPost', 'cep_ext_evento'], ['serv.atvEvento.end.endExt.xCidade', 'nome_cidade_ext_evento'],
  ['serv.atvEvento.end.endExt.xEstProvReg', 'regiao_ext_evento'], ['serv.atvEvento.end.xLgr', 'logradouro_evento'],
  ['serv.atvEvento.end.nro', 'numero_evento'], ['serv.atvEvento.end.xCpl', 'complemento_evento'], ['serv.atvEvento.end.xBairro', 'bairro_evento'],
  ['serv.infoCompl.idDocTec', 'codigo_documento_tecnico'], ['serv.infoCompl.docRef', 'documento_referencia'],
  ['serv.infoCompl.xPed', 'pedido_compra'], ['serv.infoCompl.xInfComp', 'informacoes_complementares'],
];

/** valores: serviço, descontos, ISSQN (tribMun), PIS/COFINS e retenções (tribFed) e total aproximado (totTrib). */
const VALORES_ROWS: readonly Row[] = [
  ['vServPrest.vReceb_cents', 'valor_recebido_intermediario'], ['vServPrest.vServ_cents', 'valor_servico', true],
  ['vDescCondIncond.vDescIncond_cents', 'desconto_incondicionado'], ['vDescCondIncond.vDescCond_cents', 'desconto_condicionado'],
  ['trib.tribMun.tribISSQN', 'tributacao_iss'], ['trib.tribMun.cPaisResult', 'codigo_pais_exportacao'],
  ['trib.tribMun.tpImunidade', 'tipo_imunidade'], ['trib.tribMun.exigSusp.tpSusp', 'tipo_exigibilidade_suspensao'],
  ['trib.tribMun.exigSusp.nProcesso', 'numero_processo_suspensao'], ['trib.tribMun.BM.nBM', 'numero_beneficio_municipal'],
  ['trib.tribMun.BM.vRedBCBM_cents', 'valor_reducao_base_calculo'], ['trib.tribMun.BM.pRedBCBM_ppm', 'percentual_reducao_base_calculo'],
  ['trib.tribMun.tpRetISSQN', 'tipo_retencao_iss'], ['trib.tribMun.pAliq_ppm', 'percentual_aliquota_relativa_municipio'],
  ['trib.tribFed.piscofins.CST', 'situacao_tributaria_pis_cofins'], ['trib.tribFed.piscofins.vBCPisCofins_cents', 'base_calculo_pis_cofins'],
  ['trib.tribFed.piscofins.pAliqPis_ppm', 'aliquota_pis'], ['trib.tribFed.piscofins.pAliqCofins_ppm', 'aliquota_cofins'],
  ['trib.tribFed.piscofins.vPis_cents', 'valor_pis'], ['trib.tribFed.piscofins.vCofins_cents', 'valor_cofins'],
  ['trib.tribFed.piscofins.tpRetPisCofins', 'tipo_retencao_pis_cofins'],
  ['trib.tribFed.vRetCP_cents', 'valor_cp'], ['trib.tribFed.vRetIRRF_cents', 'valor_irrf'], ['trib.tribFed.vRetCSLL_cents', 'valor_csll'],
  ['trib.totTrib.vTotTrib.vTotTribFed_cents', 'valor_total_tributos_federais'],
  ['trib.totTrib.vTotTrib.vTotTribEst_cents', 'valor_total_tributos_estaduais'],
  ['trib.totTrib.vTotTrib.vTotTribMun_cents', 'valor_total_tributos_municipais'],
  ['trib.totTrib.pTotTrib.pTotTribFed_ppm', 'percentual_total_tributos_federais'],
  ['trib.totTrib.pTotTrib.pTotTribEst_ppm', 'percentual_total_tributos_estaduais'],
  ['trib.totTrib.pTotTrib.pTotTribMun_ppm', 'percentual_total_tributos_municipais'],
  ['trib.totTrib.indTotTrib', 'indicador_total_tributacao'], ['trib.totTrib.pTotTribSN_ppm', 'percentual_total_tributos_simples_nacional'],
];

/** IBSCBS da DPS (RTC): operação, ente governamental e classificação/diferimento do IBS/CBS. */
const IBS_CBS_ROWS: readonly Row[] = [
  ['indFinal', 'consumidor_final'], ['cIndOp', 'codigo_indicador_operacao'], ['tpOper', 'tipo_operacao_governamental'],
  ['tpEnteGov', 'tipo_ente_governamental'],
  ['valores.trib.CST', 'ibs_cbs_situacao_tributaria', true], ['valores.trib.cClassTrib', 'ibs_cbs_classificacao_tributaria', true],
  ['valores.trib.gIBSCBS.cCredPres', 'ibs_cbs_credito_codigo_classificacao'],
  ['valores.trib.gIBSCBS.gTribRegular.CSTReg', 'ibs_cbs_situacao_tributaria_regular'],
  ['valores.trib.gIBSCBS.gTribRegular.cClassTribReg', 'ibs_cbs_classificacao_tributaria_regular'],
  ['valores.trib.gIBSCBS.gDif.pDifUF_ppm', 'ibs_uf_percentual_diferimento'],
  ['valores.trib.gIBSCBS.gDif.pDifMun_ppm', 'ibs_mun_percentual_diferimento'],
  ['valores.trib.gIBSCBS.gDif.pDifCBS_ppm', 'cbs_percentual_diferimento'],
];

/** NFS-e Nacional (DPS) → corpo de `POST /v2/nfsen`. */
export const translateNfseNacional: FocusEnvelopeTranslator = async (envelope) => {
  const out: Body = {};
  const doc = envelope.documento;
  doc.skip('tpAmb', 'o ambiente é o do servidor da Focus da conexão (homologação ou produção), sem campo na API da DPS');
  doc.skip('verAplic', 'a Focus preenche a versão do aplicativo emissor da DPS (sem campo na API)');
  doc.skip('dhEmi', 'a data de emissão vai do dhEmi do envelope (campo data_emissao)');
  put(out, 'data_emissao', envelope.dhEmi);
  putRows(out, doc, DPS_ROWS);
  putRows(out, envelope.emitente, PRESTADOR_ROWS);
  putRows(out, doc.child('toma'), personRows('tomador', true));
  putRows(out, doc.child('dest'), personRows('destinatario', false));
  putRows(out, doc.child('interm'), personRows('intermediario', true));
  put(out, 'itens_pedido_compra', doc.texts('serv.infoCompl.gItemPed.xItemPed').map((item) => ({ numero_item_compra: item })));
  putRows(out, requiredGroup(doc, 'valores'), VALORES_ROWS);
  const ibsCbs = doc.child('IBSCBS');
  putRows(out, ibsCbs, IBS_CBS_ROWS);
  if (ibsCbs) put(out, 'chaves_nfse_referenciadas', ibsCbs.texts('gRefNFSe.refNFSe').map((chave) => ({ chave_nfse: chave })));
  envelope.finish();
  return out;
};
