/**
 * F4-FOCUS-PONTE: envelope do contrato v2 da NFGas (modelo 76) — tags do leiaute oficial (MOC NFGas 1.00g, PL_NFGas
 * NT 2026.004 RTC 1.02) com `_cents`/`_ppm`/`_dec`, itens em `det[].prod`/`det[].imposto` como `open-notas/v2/models/
 * nfgas.ts` confere — traduzido para o corpo da API v2 da Focus NFe (`POST /v2/nfgas`).
 *
 * Fonte da tabela FECHADA "tag → campo": a tabela oficial de campos da Focus (`evidencias/F04/FOCUS-PONTE/fontes/
 * focus-campos/nfgas__NotaFiscalGasXML`), que dá a tag XML de cada campo da API; o grupo da tag vem do nome, da descrição
 * e do agrupamento da tabela (coleções `volumes_contratados`, `equipamentos_medicao`, `itens`, `tarifas`,
 * `processos_referenciados`, `pagamentos_vinculados`, `historicos_consumo_agencia`...). Tag sem campo documentado fica sem
 * ler e o `finish()` recusa com `FOCUS_PAYLOAD_UNMAPPED` (nada é inventado). Leituras de medidor, fatores e quantidades
 * são `_dec`; tarifa, valores e o faturado do histórico são dinheiro (`_cents`).
 */
import { put, requireCityName } from '../focus-envelope.js';
import { FocusPayloadError } from '../focus-payload.mapper.js';

import type { FocusEnvelopeReader, FocusEnvelopeTranslator, FocusTranslationContext } from '../focus-envelope.js';

type Body = Record<string, unknown>;
/** [caminho da tag no envelope (a unidade sai do sufixo), campo da Focus, obrigatório na tabela da Focus]. */
type Row = readonly [path: string, key: string, required?: boolean];

const CSRT = 'o CSRT é do sistema que gera o XML (a Focus) e é segredo: o do DZ23 nunca vai a terceiro';

function read(node: FocusEnvelopeReader, path: string, required: boolean): string | undefined {
  if (path.endsWith('_cents')) return node.cents(path, { required });
  if (path.endsWith('_ppm')) return node.ppm(path, { required });
  if (path.endsWith('_dec')) return node.dec(path, { required });
  return node.text(path, { required });
}

function putRows(out: Body, node: FocusEnvelopeReader | null, rows: readonly Row[]): void {
  if (!node) return;
  for (const [path, key, required = false] of rows) put(out, key, read(node, path, required));
}

function list(node: FocusEnvelopeReader, path: string, rows: readonly Row[]): Body[] {
  return node.items(path).map((entry) => {
    const item: Body = {};
    putRows(item, entry, rows);
    return item;
  });
}

function requiredGroup(node: FocusEnvelopeReader, path: string): FocusEnvelopeReader {
  const group = node.child(path);
  if (group) return group;
  const field = `${node.path}.${path}`;
  throw new FocusPayloadError('FOCUS_PAYLOAD_INVALID', `Grupo obrigatório para a Focus NFe ausente no documento (campo ${field}); nada foi enviado.`, field);
}

/** Tag que o leiaute repete (refDFeAnt até 99×, infCpl até 5×) e a Focus aceita uma vez só. */
function singleText(node: FocusEnvelopeReader, path: string): string | undefined {
  const texts = node.texts(path);
  if (texts.length > 1) {
    const field = `${node.path}.${path}`;
    throw new FocusPayloadError('FOCUS_PAYLOAD_INVALID', `A Focus NFe aceita um único valor neste campo (campo ${field}); nada foi enviado.`, field);
  }
  return texts[0];
}

/** Endereço (TEndeEmi) nos campos `<campo>_<sufixo>`; sem xMun, o nome oficial sai do código IBGE. */
async function putAddress(out: Body, ctx: FocusTranslationContext, ender: FocusEnvelopeReader | null, suffix: string): Promise<void> {
  if (!ender) return;
  putRows(out, ender, [
    ['xLgr', `logradouro_${suffix}`, true], ['nro', `numero_${suffix}`, true], ['xCpl', `complemento_${suffix}`],
    ['xBairro', `bairro_${suffix}`, true], ['CEP', `cep_${suffix}`], ['UF', `uf_${suffix}`, true], ['fone', `telefone_${suffix}`], ['email', `email_${suffix}`],
  ]);
  const code = ender.text('cMun', { required: true });
  put(out, `codigo_municipio_${suffix}`, code);
  const name = ender.has('xMun') ? ender.text('xMun', { max: 60 }) : await requireCityName(ctx, code, `municipio_${suffix}`);
  put(out, `municipio_${suffix}`, name);
}

const IDE_ROWS: readonly Row[] = [
  ['cUF', 'uf'], ['serie', 'serie'], ['nNF', 'numero'], ['cNF', 'codigo_unico'], ['cDV', 'digito_verificador'], ['tpEmis', 'forma_emissao'],
  ['nSiteAutoriz', 'numero_site', true], ['cMunFG', 'codigo_municipio_fato_gerador', true], ['finNFGas', 'finalidade_emissao', true],
  ['tpFat', 'tipo_faturamento', true], ['verProc', 'versao_aplicativo'], ['dhCont', 'data_entrada_contingencia'],
  ['xJust', 'motivo_entrada_contingencia'], ['gCompraGov.tpEnteGov', 'tipo_compra_governamental'],
  ['gCompraGov.pRedutor_ppm', 'perc_reducao_aliquota_compra_governamental'], ['gCompraGov.tpOperGov', 'tipo_operacao_governamental'],
  ['tpPagAnt', 'tipo_pagamento_antecipado'],
];

function putIde(out: Body, ide: FocusEnvelopeReader, dhEmi: string): void {
  ide.skip('tpAmb', 'o ambiente é o do servidor da Focus da conexão (homologação ou produção), não o que o envelope diz');
  ide.skip('mod', 'o modelo é dado pelo endpoint da Focus (/v2/nfgas)');
  ide.skip('dhEmi', 'a data de emissão vai do dhEmi do envelope (campo data_emissao)');
  put(out, 'data_emissao', dhEmi);
  putRows(out, ide, IDE_ROWS);
  put(out, 'referencia_dfe_anterior', singleText(ide, 'gCompraGov.refDFeAnt'));
}

async function putEmitente(out: Body, ctx: FocusTranslationContext, emitente: FocusEnvelopeReader): Promise<void> {
  putRows(out, emitente, [
    ['CNPJ', 'cnpj_emitente', true], ['IE', 'inscricao_estadual_emitente', true], ['xNome', 'nome_emitente', true],
    ['xFant', 'nome_fantasia_emitente'], ['ISUFEmit', 'inscricao_suframa_emitente'],
  ]);
  await putAddress(out, ctx, requiredGroup(emitente, 'enderEmit'), 'emitente');
}

async function putDestinatario(out: Body, ctx: FocusTranslationContext, dest: FocusEnvelopeReader): Promise<void> {
  putRows(out, dest, [
    ['xNome', 'nome_destinatario'], ['CNPJ', 'cnpj_destinatario'], ['CPF', 'cpf_destinatario'], ['idOutros', 'id_outros_destinatario'],
    ['IE', 'inscricao_estadual_destinatario'], ['IM', 'inscricao_municipal_destinatario'], ['cNIS', 'nis_destinatario'],
    ['NB', 'beneficio_destinatario'], ['xNomeAdicional', 'nome_adicional_destinatario'],
  ]);
  await putAddress(out, ctx, requiredGroup(dest, 'enderDest'), 'destinatario');
}

/** Atributos do infNFGas, instalacao, gSub, gFat (sem o endereço), gAgencia (sem o histórico), infAdic e gRespTec. */
const DOCUMENT_ROWS: readonly Row[] = [
  ['versao', 'versao'], ['Id', 'chave_nfgas'],
  ['instalacao.idInstalacao', 'identificacao_instalacao', true], ['instalacao.idCodCliente', 'identificacao_cliente_emitente_instalacao'],
  ['instalacao.tpInstalacao', 'tipo_instalacao', true], ['instalacao.nContrato', 'numero_contrato_instalacao'],
  ['instalacao.tpClasse', 'tipo_classe_instalacao', true], ['instalacao.xClasse', 'descricao_classe_instalacao'],
  ['instalacao.latGPS', 'latitude_gps_instalacao'], ['instalacao.longGPS', 'longitude_gps_instalacao'],
  ['instalacao.codRoteiroLeitura', 'codigo_roteiro_leitura_instalacao'],
  ['gSub.chNFGas', 'chave_nfgas_substituicao'], ['gSub.gNF.CNPJ', 'cnpj_emitente_substituicao'], ['gSub.gNF.serie', 'serie_substituicao'],
  ['gSub.gNF.nNF', 'numero_substituicao'], ['gSub.gNF.CompetEmis', 'competencia_emissao_substituicao'],
  ['gSub.gNF.CompetApur', 'competencia_apuracao_substituicao'], ['gSub.gNF.hash115', 'hash_registro_substituicao'],
  ['gSub.motSub', 'motivo_substituicao'],
  ['gFat.CompetFat', 'competencia_faturamento'], ['gFat.dVencFat', 'data_vencimento_fatura'], ['gFat.dApresFat', 'data_apresentacao_fatura'],
  ['gFat.dProxLeitura', 'data_proxima_leitura'], ['gFat.nFat', 'numero_fatura'], ['gFat.codBarras', 'codigo_barras'],
  ['gFat.codDebAuto', 'codigo_debito_automatico'], ['gFat.codBanco', 'codigo_banco'], ['gFat.codAgencia', 'codigo_agencia'],
  ['gFat.gPIX.urlQRCodePIX', 'url_qrcode_pix'], ['gFat.infAdFat', 'informacoes_adicionais_fatura'],
  ['gAgencia.nomeAgenciaAtend', 'nome_agencia'], ['gAgencia.enderAgenciaAtend', 'endereco_agencia'],
  ['gAgencia.sitioAgenciaAtend', 'sitio_agencia'], ['gAgencia.infAdReg', 'informacoes_adicionais_agencia'],
  ['infAdic.infAdFisco', 'informacoes_adicionais_fisco'],
  ['gRespTec.CNPJ', 'cnpj_responsavel_tecnico'], ['gRespTec.xContato', 'nome_responsavel_tecnico'],
  ['gRespTec.email', 'email_responsavel_tecnico'], ['gRespTec.fone', 'telefone_responsavel_tecnico'],
];

/**
 * `det`: atributos, prod (com gMedicao e gPagAntecipado), gProcRef, infAdProd e gAgregadora. `prod.gMedicao.gMedida.uMed`
 * fica fora: a Focus dá o mesmo campo `unidade_medida` ao uMed da medida e ao do produto (um apagaria o outro).
 */
const DET_ROWS: readonly Row[] = [
  ['chNFGasAnt', 'chave_nfgas_anterior'], ['nItemAnt', 'numero_item_anterior'],
  ['prod.indOrigemQtd', 'indicador_origem_quantidade', true], ['prod.gMedicao.nMed', 'numero_medicao'],
  ['prod.gMedicao.nContrat', 'numero_contrato_medicao'], ['prod.gMedicao.gMedida.vMed_dec', 'valor_medida'],
  ['prod.gMedicao.tpMotNaoLeitura', 'tipo_motivo_nao_leitura'], ['prod.gMedicao.xMotNaoLeitura', 'motivo_nao_leitura'],
  ['prod.cProd', 'codigo_produto', true], ['prod.xProd', 'descricao', true], ['prod.cClass', 'classificacao', true], ['prod.CFOP', 'cfop'],
  ['prod.uMed', 'unidade_medida', true], ['prod.qFaturada_dec', 'quantidade_faturada', true], ['prod.vItem_cents', 'valor_item', true],
  ['prod.fatorPCS_dec', 'fator_pcs'], ['prod.fatorPTZ_dec', 'fator_ptz'], ['prod.fatorP_dec', 'fator_p'], ['prod.fatorT_dec', 'fator_t'],
  ['prod.vProd_cents', 'valor_bruto', true], ['prod.vItemLiq_cents', 'valor_unitario_liquido'], ['prod.vProdLiq_cents', 'valor_liquido_produto'],
  ['prod.indDevolucao', 'indicador_devolucao'], ['prod.gPagAntecipado.chDFePagAnt', 'chave_dfe_pagamento_antecipado'],
  ['prod.gPagAntecipado.nItemPagAnt', 'numero_item_pagamento_antecipado'],
  ['gProcRef.vItem_cents', 'valor_item_referenciado'], ['gProcRef.qFaturada_dec', 'quantidade_faturada_referenciada'],
  ['gProcRef.vProd_cents', 'valor_produto_referenciado'], ['gProcRef.indDevolucao', 'indicador_devolucao_referenciada'],
  ['gProcRef.gIBSCBS.vBC_cents', 'ibs_cbs_base_calculo_sem_proc_jud'], ['gProcRef.gIBSCBS.vIBSUF_cents', 'ibs_uf_valor_sem_proc_jud'],
  ['gProcRef.gIBSCBS.vIBSMun_cents', 'ibs_mun_valor_sem_proc_jud'], ['gProcRef.gIBSCBS.vCBS_cents', 'cbs_valor_sem_proc_jud'],
  ['infAdProd', 'informacoes_adicionais_produto'],
  ['gAgregadora.cClass', 'codigo_classificacao_agregadora'], ['gAgregadora.vTotDFe_cents', 'valor_total_agregado'],
];

const TARIFA_ROWS: readonly Row[] = [
  ['dIniTarif', 'data_inicio_tarifa', true], ['dFimTarif', 'data_fim_tarifa'], ['nAto', 'numero_ato', true], ['anoAto', 'ano_ato', true],
  ['tpFaixaCons', 'tipo_faixa_consumo', true], ['vTarifAplic_cents', 'valor_tarifa_aplicada', true],
];

/** Grupos ICMS da NFGas (`icms_situacao_tributaria`: 00, 10, 20, 40, 41, 51, 60, 70, 90); tag sem campo fica sem ler. */
const ICMS_GROUPS: ReadonlySet<string> = new Set(['ICMS00', 'ICMS10', 'ICMS20', 'ICMS40', 'ICMS51', 'ICMS60', 'ICMS70', 'ICMS90']);
const ICMS_ROWS: readonly Row[] = [
  ['CST', 'icms_situacao_tributaria', true], ['vBC_cents', 'icms_base_calculo'], ['pICMS_ppm', 'icms_aliquota'], ['vICMS_cents', 'icms_valor'],
  ['pFCP_ppm', 'icms_fcp_percentual'], ['vFCP_cents', 'icms_fcp_valor'], ['pRedBC_ppm', 'icms_reducao_base_calculo'],
  ['vICMSDeson_cents', 'icms_valor_desonerado'], ['cBenef', 'icms_codigo_beneficio_fiscal'], ['vBCST_cents', 'icms_base_calculo_st'],
  ['pICMSST_ppm', 'icms_aliquota_st'], ['vICMSST_cents', 'icms_valor_st'], ['pFCPST_ppm', 'icms_fcp_percentual_st'],
  ['vFCPST_cents', 'icms_fcp_valor_st'], ['vBCSTRet_cents', 'icms_base_calculo_st_retido'], ['pICMSSTRet_ppm', 'icms_aliquota_st_retido'],
  ['vICMSSubstituto_cents', 'icms_valor_substituto'], ['vBCFCPSTRet_cents', 'icms_base_calculo_fcp_st_retido'],
  ['pFCPSTRet_ppm', 'icms_fcp_percentual_st_retido'], ['vFCPSTRet_cents', 'icms_fcp_valor_st_retido'],
  ['pRedBCEfet_ppm', 'icms_reducao_base_calculo_efetiva'], ['vBCEfet_cents', 'icms_base_calculo_efetiva'],
  ['pICMSEfet_ppm', 'icms_aliquota_efetiva'], ['vICMSEfet_cents', 'icms_valor_efetivo'], ['pDif_ppm', 'icms_percentual_diferimento'],
  ['vICMSOp_cents', 'icms_valor_operacao'], ['vICMSDif_cents', 'icms_valor_diferido'],
];

/** `imposto`: origem, ICMS previsto, sem CST, IBS/CBS (NT 2026.004 RTC), PIS, COFINS, retenções e taxa regulatória. */
const IMPOSTO_ROWS: readonly Row[] = [
  ['orig', 'origem_mercadoria'], ['gICMSPrevistoPagtoAntecip.vICMSPrevisto_cents', 'icms_valor_previsto'], ['indSemCST', 'sem_situacao_tributaria'],
  ['IBSCBS.CST', 'ibs_cbs_situacao_tributaria', true], ['IBSCBS.cClassTrib', 'ibs_cbs_classificacao_tributaria', true],
  ['IBSCBS.indDoacao', 'ibs_cbs_indicacao_doacao'], ['IBSCBS.gIBSCBS.vBC_cents', 'ibs_cbs_base_calculo'],
  ['IBSCBS.gIBSCBS.gIBSUF.pIBSUF_ppm', 'ibs_uf_aliquota'], ['IBSCBS.gIBSCBS.gIBSUF.gDif.pDif_ppm', 'ibs_uf_percentual_diferimento'],
  ['IBSCBS.gIBSCBS.gIBSUF.gDif.vDif_cents', 'ibs_uf_valor_diferido'], ['IBSCBS.gIBSCBS.gIBSUF.gDevTrib.pDevTrib_ppm', 'ibs_uf_percentual_devolvido'],
  ['IBSCBS.gIBSCBS.gIBSUF.gDevTrib.vDevTrib_cents', 'ibs_uf_valor_tributo_devolvido'],
  ['IBSCBS.gIBSCBS.gIBSUF.gRed.pRedAliq_ppm', 'ibs_uf_percentual_reducao_aliquota'],
  ['IBSCBS.gIBSCBS.gIBSUF.gRed.pAliqEfet_ppm', 'ibs_uf_aliquota_efetiva'], ['IBSCBS.gIBSCBS.gIBSUF.vIBSUF_cents', 'ibs_uf_valor'],
  ['IBSCBS.gIBSCBS.gIBSMun.pIBSMun_ppm', 'ibs_mun_aliquota'], ['IBSCBS.gIBSCBS.gIBSMun.gDif.pDif_ppm', 'ibs_mun_percentual_diferimento'],
  ['IBSCBS.gIBSCBS.gIBSMun.gDif.vDif_cents', 'ibs_mun_valor_diferido'], ['IBSCBS.gIBSCBS.gIBSMun.gDevTrib.pDevTrib_ppm', 'ibs_mun_percentual_devolvido'],
  ['IBSCBS.gIBSCBS.gIBSMun.gDevTrib.vDevTrib_cents', 'ibs_mun_valor_tributo_devolvido'],
  ['IBSCBS.gIBSCBS.gIBSMun.gRed.pRedAliq_ppm', 'ibs_mun_percentual_reducao_aliquota'],
  ['IBSCBS.gIBSCBS.gIBSMun.gRed.pAliqEfet_ppm', 'ibs_mun_aliquota_efetiva'], ['IBSCBS.gIBSCBS.gIBSMun.vIBSMun_cents', 'ibs_mun_valor'],
  ['IBSCBS.gIBSCBS.vIBS_cents', 'ibs_valor_total'],
  ['IBSCBS.gIBSCBS.gCBS.pCBS_ppm', 'cbs_aliquota'], ['IBSCBS.gIBSCBS.gCBS.gDif.pDif_ppm', 'cbs_percentual_diferimento'],
  ['IBSCBS.gIBSCBS.gCBS.gDif.vDif_cents', 'cbs_valor_diferido'], ['IBSCBS.gIBSCBS.gCBS.gDevTrib.pDevTrib_ppm', 'cbs_percentual_devolvido'],
  ['IBSCBS.gIBSCBS.gCBS.gDevTrib.vDevTrib_cents', 'cbs_valor_tributo_devolvido'],
  ['IBSCBS.gIBSCBS.gCBS.gRed.pRedAliq_ppm', 'cbs_percentual_reducao_aliquota'], ['IBSCBS.gIBSCBS.gCBS.gRed.pAliqEfet_ppm', 'cbs_aliquota_efetiva'],
  ['IBSCBS.gIBSCBS.gCBS.gALCZFMCBS.pAliqEfetRegCBS_ppm', 'alczfm_cbs_aliquota_efetiva'],
  ['IBSCBS.gIBSCBS.gCBS.gALCZFMCBS.vTribRegCBS_cents', 'alczfm_cbs_valor_efetivo'], ['IBSCBS.gIBSCBS.gCBS.vCBS_cents', 'cbs_valor'],
  ['IBSCBS.gIBSCBS.gTribRegular.CSTReg', 'ibs_cbs_situacao_tributaria_regular'],
  ['IBSCBS.gIBSCBS.gTribRegular.cClassTribReg', 'ibs_cbs_classificacao_tributaria_regular'],
  ['IBSCBS.gIBSCBS.gTribRegular.pAliqEfetRegIBSUF_ppm', 'ibs_aliquota_efetiva_regular_uf'],
  ['IBSCBS.gIBSCBS.gTribRegular.vTribRegIBSUF_cents', 'ibs_valor_tributo_regular_uf'],
  ['IBSCBS.gIBSCBS.gTribRegular.pAliqEfetRegIBSMun_ppm', 'ibs_aliquota_efetiva_regular_municipio'],
  ['IBSCBS.gIBSCBS.gTribRegular.vTribRegIBSMun_cents', 'ibs_valor_tributo_regular_municipio'],
  ['IBSCBS.gIBSCBS.gTribRegular.pAliqEfetRegCBS_ppm', 'cbs_aliquota_efetiva_regular'],
  ['IBSCBS.gIBSCBS.gTribRegular.vTribRegCBS_cents', 'cbs_valor_tributo_regular'],
  ['IBSCBS.gIBSCBS.gTribCompraGov.pAliqIBSUF_ppm', 'ibs_aliquota_competencia_uf'],
  ['IBSCBS.gIBSCBS.gTribCompraGov.vTribIBSUF_cents', 'ibs_valor_tributo_calculado_uf'],
  ['IBSCBS.gIBSCBS.gTribCompraGov.pAliqIBSMun_ppm', 'ibs_aliquota_competencia_municipio'],
  ['IBSCBS.gIBSCBS.gTribCompraGov.vTribIBSMun_cents', 'ibs_valor_tributo_calculado_municipio'],
  ['IBSCBS.gIBSCBS.gTribCompraGov.pAliqCBS_ppm', 'cbs_aliquota_compra_governamental'],
  ['IBSCBS.gIBSCBS.gTribCompraGov.vTribCBS_cents', 'cbs_valor_tributo_calculado'],
  ['IBSCBS.gEstornoCred.vIBSEstCred_cents', 'ibs_valor_estorno_credito'], ['IBSCBS.gEstornoCred.vCBSEstCred_cents', 'cbs_valor_estorno_credito'],
  ['PIS.CST', 'pis_situacao_tributaria'], ['PIS.vBC_cents', 'pis_base_calculo'], ['PIS.pPIS_ppm', 'pis_aliquota_porcentual'], ['PIS.vPIS_cents', 'pis_valor'],
  ['COFINS.CST', 'cofins_situacao_tributaria'], ['COFINS.vBC_cents', 'cofins_base_calculo'],
  ['COFINS.pCOFINS_ppm', 'cofins_aliquota_porcentual'], ['COFINS.vCOFINS_cents', 'cofins_valor'],
  ['retTrib.vRetPIS_cents', 'pis_valor_retido'], ['retTrib.vRetCofins_cents', 'cofins_valor_retido'],
  ['retTrib.vRetCSLL_cents', 'csll_valor_retido'], ['retTrib.vIRRF_cents', 'irrf_valor_retido'],
  ['TxReg.vBC_cents', 'taxa_regulatoria_base_calculo'], ['TxReg.pTaxa_ppm', 'taxa_regulatoria_aliquota_porcentual'],
  ['TxReg.vTaxa_cents', 'taxa_regulatoria_valor'],
];

const TOTAL_ROWS: readonly Row[] = [
  ['vProd_cents', 'valor_produtos', true], ['vProdLiq_cents', 'valor_produtos_liquido'],
  ['ICMSTot.vBC_cents', 'icms_base_calculo'], ['ICMSTot.vICMS_cents', 'icms_valor_total'], ['ICMSTot.vICMSDeson_cents', 'icms_valor_total_desonerado'],
  ['ICMSTot.vFCP_cents', 'fcp_valor_total'], ['ICMSTot.vBCST_cents', 'icms_base_calculo_st'], ['ICMSTot.vST_cents', 'icms_valor_total_st'],
  ['ICMSTot.vFCPST_cents', 'fcp_valor_total_st'],
  ['vRetTribTot.vRetPIS_cents', 'pis_valor_retido'], ['vRetTribTot.vRetCofins_cents', 'cofins_valor_retido'],
  ['vRetTribTot.vRetCSLL_cents', 'csll_valor_retido'], ['vRetTribTot.vIRRF_cents', 'irrf_valor_retido'],
  ['vCOFINS_cents', 'cofins_valor'], ['vPIS_cents', 'pis_valor'], ['vTxReg_cents', 'taxa_regulatoria_valor'], ['vNF_cents', 'valor_total', true],
  ['IBSCBSTot.vBCIBSCBS_cents', 'ibs_cbs_base_calculo'],
  ['IBSCBSTot.gIBS.gIBSUF.vDif_cents', 'ibs_uf_valor_total_diferimento'], ['IBSCBSTot.gIBS.gIBSUF.vDevTrib_cents', 'ibs_uf_valor_total_devolucao'],
  ['IBSCBSTot.gIBS.gIBSUF.vIBSUF_cents', 'ibs_uf_valor_total'],
  ['IBSCBSTot.gIBS.gIBSMun.vDif_cents', 'ibs_mun_valor_total_diferimento'], ['IBSCBSTot.gIBS.gIBSMun.vDevTrib_cents', 'ibs_mun_valor_total_devolucao'],
  ['IBSCBSTot.gIBS.gIBSMun.vIBSMun_cents', 'ibs_mun_valor_total'], ['IBSCBSTot.gIBS.vIBS_cents', 'ibs_valor_total'],
  ['IBSCBSTot.gCBS.vDif_cents', 'cbs_valor_total_diferimento'], ['IBSCBSTot.gCBS.vDevTrib_cents', 'cbs_valor_total_devolucao'],
  ['IBSCBSTot.gCBS.vCBS_cents', 'cbs_valor_total'],
  ['IBSCBSTot.gEstornoCred.vIBSEstCred_cents', 'ibs_valor_total_credito_estornado'],
  ['IBSCBSTot.gEstornoCred.vCBSEstCred_cents', 'cbs_valor_total_credito_estornado'], ['vTotDFe_cents', 'valor_total_dfe'],
];

/** Um grupo ICMS conhecido por item; outro grupo (ou mais de um) fica sem ler e o `finish()` recusa. */
function putIcms(out: Body, imposto: FocusEnvelopeReader): void {
  const names = Object.keys(imposto.peek() as Record<string, unknown>).filter((name) => name.startsWith('ICMS'));
  const name = names.length === 1 ? names[0]! : undefined;
  if (name === undefined || !ICMS_GROUPS.has(name)) return;
  putRows(out, imposto.child(name), ICMS_ROWS);
}

function putItem(det: FocusEnvelopeReader, index: number): Body {
  const out: Body = { numero_item: det.text('nItem') ?? String(index + 1) };
  put(out, 'tarifas', list(det, 'gTarif', TARIFA_ROWS));
  putRows(out, det, DET_ROWS);
  const imposto = det.child('imposto');
  if (imposto) {
    putIcms(out, imposto);
    putRows(out, imposto, IMPOSTO_ROWS);
  }
  put(out, 'processos_referenciados', list(det, 'gProcRef.gProc', [['tpProc', 'tipo_processo', true], ['nProcesso', 'numero_processo', true]]));
  return out;
}

function historico(hist: FocusEnvelopeReader): Body {
  const out: Body = {};
  putRows(out, hist, [['xHistorico', 'historico', true]]);
  put(out, 'consumos', list(hist, 'gCons', [
    ['CompetFat', 'competencia_faturamento', true], ['uMed', 'unidade_medida', true], ['qtdDias', 'quantidade_dias', true],
    ['medDiaria_dec', 'media_diaria'], ['consumo_dec', 'consumo'], ['vFat_cents', 'valor_faturado', true],
  ]));
  putRows(out, hist, [['medMensal_dec', 'media_mensal', true]]);
  return out;
}

/** NFGas (76) → corpo de `POST /v2/nfgas`. */
export const translateNfgas: FocusEnvelopeTranslator = async (envelope, ctx) => {
  const out: Body = {};
  const doc = envelope.documento;
  putIde(out, requiredGroup(doc, 'ide'), envelope.dhEmi);
  await putEmitente(out, ctx, envelope.emitente);
  await putDestinatario(out, ctx, requiredGroup(doc, 'dest'));
  putRows(out, doc, DOCUMENT_ROWS);
  await putAddress(out, ctx, doc.child('gFat.enderCorresp'), 'correspondencia');
  doc.skip('gRespTec.idCSRT', CSRT);
  doc.skip('gRespTec.hashCSRT', CSRT);
  put(out, 'volumes_contratados', list(doc, 'gVolContrat', [
    ['nContrat', 'numero_contratado', true], ['tpVolContrat', 'tipo_volume_contratado', true], ['qUnidContrat_dec', 'quantidade_unidade_contratada', true],
  ]));
  put(out, 'equipamentos_medicao', list(doc, 'gMed', [
    ['nMed', 'numero_medicao', true], ['idEqp', 'identificacao_equipamento', true], ['dMedAnt', 'data_medicao_anterior', true],
    ['vMedAnt_dec', 'valor_medicao_anterior', true], ['dMedAtu', 'data_medicao_atual', true], ['vMedAtu_dec', 'valor_medicao_atual', true],
    ['tpEqp', 'tipo_equipamento', true], ['tpMedidor', 'tipo_medidor'],
  ]));
  put(out, 'itens', doc.items('det').map(putItem));
  putRows(out, requiredGroup(doc, 'total'), TOTAL_ROWS);
  put(out, 'pagamentos_vinculados', list(doc, 'pgtoVinc.pgto', [
    ['nPag', 'numero_pagamento', true], ['idTransacao', 'identificador_transacao', true], ['tpMeioPgto', 'tipo_meio_pagamento', true],
    ['CNPJReceb', 'cnpj_recebedor', true], ['CNPJBasePSP', 'cnpj_base_psp', true],
  ]));
  put(out, 'historicos_consumo_agencia', doc.items('gAgencia.gHistCons').map(historico));
  put(out, 'autorizados_download_xml', list(doc, 'autXML', [['CNPJ', 'cnpj'], ['CPF', 'cpf']]));
  put(out, 'informacoes_adicionais_contribuinte', singleText(doc, 'infAdic.infCpl'));
  envelope.finish();
  return out;
};
