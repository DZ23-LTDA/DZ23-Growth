/**
 * F4-FOCUS-PONTE: envelope do contrato v2 da NFCom (modelo 62) — tags do leiaute oficial (MOC NFCom 1.00a, PL_NFCOM_1.00
 * NT 2026.004 RTC 1.02) com `_cents`/`_ppm`/`_dec`, como `open-notas/v2/models/nfcom.ts` confere — traduzido para o corpo
 * da API v2 da Focus NFe (`POST /v2/nfcom`).
 *
 * Fonte da tabela FECHADA "tag → campo": a tabela oficial de campos da Focus (`evidencias/F04/FOCUS-PONTE/fontes/
 * focus-campos/nfcom__NotaFiscalComunicacaoXML`), que dá a tag XML de cada campo da API; o grupo da tag vem do nome e da
 * descrição do campo e do agrupamento da tabela (coleções `itens`, `icms_uf_dest`, `identificadores_processos`...). O
 * exemplo do OpenAPI (`focus-doc-api/reference_emitir_nfcom.md`) traz campos genéricos que não estão na tabela (ex.:
 * `quantidade`, `valor_unitario`, `codigo_ncm`) e não é usado. Tag sem campo documentado fica sem ler e o `finish()`
 * recusa com `FOCUS_PAYLOAD_UNMAPPED` (nada é inventado).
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

/** Texto que o leiaute repete (ex.: infCpl até 5×) e a Focus aceita uma vez só. */
function singleText(node: FocusEnvelopeReader, path: string): string | undefined {
  const texts = node.texts(path);
  if (texts.length > 1) {
    const field = `${node.path}.${path}`;
    throw new FocusPayloadError('FOCUS_PAYLOAD_INVALID', `A Focus NFe aceita um único texto neste campo (campo ${field}); nada foi enviado.`, field);
  }
  return texts[0];
}

/** Endereço (TEndeEmi/TEndeDest) nos campos `<campo>_<sufixo>`; sem xMun, o nome oficial sai do código IBGE. */
async function putAddress(out: Body, ctx: FocusTranslationContext, ender: FocusEnvelopeReader | null, suffix: string, withCountry: boolean): Promise<void> {
  if (!ender) return;
  putRows(out, ender, [
    ['xLgr', `logradouro_${suffix}`, true], ['nro', `numero_${suffix}`, true], ['xCpl', `complemento_${suffix}`],
    ['xBairro', `bairro_${suffix}`, true], ['CEP', `cep_${suffix}`], ['UF', `uf_${suffix}`, true], ['fone', `telefone_${suffix}`], ['email', `email_${suffix}`],
  ]);
  const code = ender.text('cMun', { required: true });
  put(out, `codigo_municipio_${suffix}`, code);
  const name = ender.has('xMun') ? ender.text('xMun', { max: 60 }) : await requireCityName(ctx, code, `municipio_${suffix}`);
  put(out, `municipio_${suffix}`, name);
  if (withCountry) putRows(out, ender, [['cPais', `codigo_pais_${suffix}`], ['xPais', `pais_${suffix}`]]);
}

const IDE_ROWS: readonly Row[] = [
  ['serie', 'serie'], ['nNF', 'numero'], ['nSiteAutoriz', 'numero_site', true], ['cMunFG', 'municipio', true],
  ['finNFCom', 'finalidade_nfcom'], ['tpFat', 'tipo_faturamento'], ['verProc', 'versao_aplicativo'], ['indPrePago', 'indicador_prepago'],
  ['indCessaoMeiosRede', 'indicador_cessao'], ['dhCont', 'data_entrada_contingencia'], ['xJust', 'motivo_entrada_contingencia'],
  ['gCompraGov.tpEnteGov', 'tipo_compra_governamental'], ['gCompraGov.pRedutor_ppm', 'perc_reducao_aliquota_compra_governamental'],
  ['gCompraGov.tpOperGov', 'tipo_operacao_governamental'],
];

function putIde(out: Body, ide: FocusEnvelopeReader, dhEmi: string): void {
  ide.skip('cUF', 'a Focus preenche o código da UF do emitente (sem campo na API da NFCom)');
  ide.skip('tpAmb', 'o ambiente é o do servidor da Focus da conexão (homologação ou produção), sem campo na API');
  ide.skip('mod', 'o modelo é dado pelo endpoint da Focus (/v2/nfcom), sem campo na API');
  ide.skip('cNF', 'a Focus gera o código numérico da chave de acesso (sem campo na API da NFCom)');
  ide.skip('cDV', 'a Focus calcula o dígito verificador da chave de acesso (sem campo na API da NFCom)');
  ide.skip('tpEmis', 'a Focus define a forma de emissão; a contingência vai em dhCont/xJust (sem campo tpEmis na API da NFCom)');
  ide.skip('dhEmi', 'a data de emissão vai do dhEmi do envelope (campo data_emissao)');
  put(out, 'data_emissao', dhEmi);
  putRows(out, ide, IDE_ROWS);
  put(out, 'chaves_acesso_dfe_anteriores', ide.texts('gCompraGov.refDFeAnt').map((chave) => ({ chave_dfe: chave })));
}

async function putEmitente(out: Body, ctx: FocusTranslationContext, emitente: FocusEnvelopeReader): Promise<void> {
  putRows(out, emitente, [
    ['CNPJ', 'cnpj_emitente', true], ['IE', 'inscricao_estadual_emitente'], ['IEUFDest', 'ie_virtual_emitente'],
    ['CRT', 'regime_tributario_emitente'], ['xNome', 'nome_emitente', true], ['xFant', 'nome_fantasia_emitente'],
  ]);
  await putAddress(out, ctx, requiredGroup(emitente, 'enderEmit'), 'emitente', false);
}

async function putDestinatario(out: Body, ctx: FocusTranslationContext, dest: FocusEnvelopeReader): Promise<void> {
  putRows(out, dest, [
    ['xNome', 'nome_destinatario', true], ['CNPJ', 'cnpj_destinatario'], ['CPF', 'cpf_destinatario'],
    ['idOutros', 'outra_indificacao_destinatario'], ['indIEDest', 'indicador_ie_destinatario', true],
    ['IE', 'inscricao_estadual_destinatario'], ['IM', 'inscricao_municipal_destinatario'],
  ]);
  await putAddress(out, ctx, requiredGroup(dest, 'enderDest'), 'destinatario', true);
}

/** assinante, gSub, gCofat, gFidelidade, gFat (sem o endereço), gFatCentral, infAdic.infAdFisco e gRespTec. */
const DOCUMENT_ROWS: readonly Row[] = [
  ['assinante.iCodAssinante', 'codigo_assinante', true], ['assinante.tpAssinante', 'tipo_assinante', true],
  ['assinante.tpServUtil', 'tipo_servico', true], ['assinante.nContrato', 'numero_contato_assinante'],
  ['assinante.dContratoIni', 'data_inicio_contrato'], ['assinante.dContratoFim', 'data_fim_contrato'],
  ['assinante.NroTermPrinc', 'terminal_principal'], ['assinante.cUFPrinc', 'uf_terminal_principal'],
  ['assinante.NroTermAdic', 'terminal_adicional'], ['assinante.cUFAdic', 'uf_terminal_adicional'],
  ['gSub.chNFCom', 'chave_nfcom_original'], ['gSub.gNF.CNPJ', 'cnpj_emitente_substituicao'], ['gSub.gNF.mod', 'modelo_substituicao'],
  ['gSub.gNF.serie', 'serie_substituicao'], ['gSub.gNF.nNF', 'numero_substituicao'], ['gSub.gNF.CompetEmis', 'data_emissao_substituicao'],
  ['gSub.gNF.hash115', 'hash_registro_substituicao'], ['gSub.motSub', 'motivo_substituicao'],
  ['gCofat.chNFComLocal', 'chave_nfcom_local'],
  ['gFidelidade.qtdSaldoPts', 'saldo_pontos'], ['gFidelidade.dRefSaldoPts', 'data_afericao_pontos'],
  ['gFidelidade.qtdPtsResg', 'pontos_resgate'], ['gFidelidade.dRefResgPts', 'data_resgate_pontos'],
  ['gFat.CompetFat', 'data_faturamento'], ['gFat.dVencFat', 'data_vencimento_fatura'], ['gFat.dPerUsoIni', 'data_uso_inicial'],
  ['gFat.dPerUsoFim', 'data_uso_final'], ['gFat.codBarras', 'codigo_barras'], ['gFat.codDebAuto', 'codigo_debito_automatico'],
  ['gFat.codBanco', 'codigo_banco'], ['gFat.codAgencia', 'codigo_agencia'], ['gFat.gPIX.urlQRCodePIX', 'url_qrcode_pix'],
  ['gFatCentral.CNPJ', 'cnpj_emitente_centralizado'], ['gFatCentral.cUF', 'uf_emitente_centralizado'],
  ['infAdic.infAdFisco', 'informacoes_adicionais_fisco'],
  ['gRespTec.CNPJ', 'cnpj_responsavel_tecnico'], ['gRespTec.xContato', 'nome_responsavel_tecnico'],
  ['gRespTec.email', 'email_responsavel_tecnico'], ['gRespTec.fone', 'telefone_responsavel_tecnico'],
];

/** `det`: atributos, prod, gProcRef, gRessarc e infAdProd. */
const DET_ROWS: readonly Row[] = [
  ['chNFComAnt', 'chave_nfcom_anterior'], ['nItemAnt', 'numero_item_anterior'],
  ['prod.cProd', 'codigo_produto', true], ['prod.xProd', 'descricao', true], ['prod.cClass', 'classificacao', true], ['prod.CFOP', 'cfop'],
  ['prod.CNPJLD', 'cnpj_ld'], ['prod.uMed', 'unidade_medida', true], ['prod.qFaturada_dec', 'quantidade_faturada', true],
  ['prod.vItem_cents', 'valor_item', true], ['prod.vDesc_cents', 'valor_desconto'], ['prod.vOutro_cents', 'valor_outras_despesas'],
  ['prod.vProd_cents', 'valor_total_item', true], ['prod.dExpiracao', 'data_expiracao_credito'], ['prod.indDevolucao', 'indicador_devolucao'],
  ['gProcRef.vItem_cents', 'valor_item_processo'], ['gProcRef.qFaturada_dec', 'quantidade_faturada_processo'],
  ['gProcRef.vProd_cents', 'valor_total_processo'], ['gProcRef.vDesc_cents', 'valor_desconto_processo'],
  ['gProcRef.vOutro_cents', 'outras_despesas_processo'], ['gProcRef.indDevolucao', 'indicador_devolucao_processo'],
  ['gProcRef.vBC_cents', 'base_calculo_processo'], ['gProcRef.pICMS_ppm', 'icms_aliquota_processo'], ['gProcRef.vICMS_cents', 'icms_valor_processo'],
  ['gProcRef.vPIS_cents', 'pis_valor_processo'], ['gProcRef.vCOFINS_cents', 'cofins_valor_processo'], ['gProcRef.vFCP_cents', 'fcp_valor_processo'],
  ['gRessarc.tpRessarc', 'tipo_ressarcimento'], ['gRessarc.dRef', 'data_ressarcimento'], ['gRessarc.nProcesso', 'numero_processo_ressarcimento'],
  ['gRessarc.nProtReclama', 'numero_protocolo_ressarcimento'], ['gRessarc.xObs', 'observacoes_ressarcimento'],
  ['infAdProd', 'informacoes_adicionais'],
];

/** Grupos ICMS da NFCom com campo na Focus (`icms_situacao_tributaria` lista 00, 20, 40, 41, 51, 90 e 90_simples_nacional). */
const ICMS_GROUPS: ReadonlySet<string> = new Set(['ICMS00', 'ICMS20', 'ICMS40', 'ICMS51', 'ICMS90', 'ICMSSN']);
const ICMS_ROWS: readonly Row[] = [
  ['vBC_cents', 'icms_base_calculo'], ['pICMS_ppm', 'icms_aliquota'], ['vICMS_cents', 'icms_valor'], ['pFCP_ppm', 'icms_fcp_percentual'],
  ['vFCP_cents', 'icms_fcp_valor'], ['pRedBC_ppm', 'icms_reducao_base_calculo'], ['vICMSDeson_cents', 'icms_valor_desonerado'],
  ['cBenef', 'icms_codigo_beneficio_fiscal'], ['indSN', 'icms_indicador_simples_nacional'],
];

/** `imposto`: ICMS previsto, PIS, COFINS, FUST, FUNTTEL, retenções e IBS/CBS (NT 2025.001 RTC). */
const IMPOSTO_ROWS: readonly Row[] = [
  ['gICMSPrevistoPagtoAntecip.vICMSPrevisto_cents', 'icms_valor_previsto'],
  ['PIS.CST', 'pis_situacao_tributaria'], ['PIS.vBC_cents', 'pis_base_calculo'], ['PIS.pPIS_ppm', 'pis_aliquota_porcentual'], ['PIS.vPIS_cents', 'pis_valor'],
  ['COFINS.CST', 'cofins_situacao_tributaria'], ['COFINS.vBC_cents', 'cofins_base_calculo'],
  ['COFINS.pCOFINS_ppm', 'cofins_aliquota_porcentual'], ['COFINS.vCOFINS_cents', 'cofins_valor'],
  ['FUST.vBC_cents', 'fust_base_calculo'], ['FUST.pFUST_ppm', 'fust_aliquota_porcentual'], ['FUST.vFUST_cents', 'fust_valor'],
  ['FUNTTEL.vBC_cents', 'funttel_base_calculo'], ['FUNTTEL.pFUNTTEL_ppm', 'funttel_aliquota_porcentual'], ['FUNTTEL.vFUNTTEL_cents', 'funttel_valor'],
  ['retTrib.vRetPIS_cents', 'pis_valor_retido'], ['retTrib.vRetCofins_cents', 'cofins_valor_retido'], ['retTrib.vRetCSLL_cents', 'csll_valor_retido'],
  ['retTrib.vBCIRRF_cents', 'irrf_base_calculo'], ['retTrib.vIRRF_cents', 'irrf_valor_retido'],
  ['IBSCBS.CST', 'ibs_cbs_situacao_tributaria'], ['IBSCBS.cClassTrib', 'ibs_cbs_classificacao_tributaria'],
  ['IBSCBS.gIBSCBS.vBC_cents', 'ibs_cbs_base_calculo'],
  ['IBSCBS.gIBSCBS.gIBSUF.pIBSUF_ppm', 'ibs_uf_aliquota'], ['IBSCBS.gIBSCBS.gIBSUF.gDif.pDif_ppm', 'ibs_uf_percentual_diferimento'],
  ['IBSCBS.gIBSCBS.gIBSUF.gDif.vDif_cents', 'ibs_uf_valor_diferido'], ['IBSCBS.gIBSCBS.gIBSUF.gDevTrib.vDevTrib_cents', 'ibs_uf_valor_tributo_devolvido'],
  ['IBSCBS.gIBSCBS.gIBSUF.gRed.pRedAliq_ppm', 'ibs_uf_percentual_reducao_aliquota'],
  ['IBSCBS.gIBSCBS.gIBSUF.gRed.pAliqEfet_ppm', 'ibs_uf_aliquota_efetiva'], ['IBSCBS.gIBSCBS.gIBSUF.vIBSUF_cents', 'ibs_uf_valor'],
  ['IBSCBS.gIBSCBS.gIBSMun.pIBSMun_ppm', 'ibs_mun_aliquota'], ['IBSCBS.gIBSCBS.gIBSMun.gDif.pDif_ppm', 'ibs_mun_percentual_diferimento'],
  ['IBSCBS.gIBSCBS.gIBSMun.gDif.vDif_cents', 'ibs_mun_valor_diferido'], ['IBSCBS.gIBSCBS.gIBSMun.gDevTrib.vDevTrib_cents', 'ibs_mun_valor_tributo_devolvido'],
  ['IBSCBS.gIBSCBS.gIBSMun.gRed.pRedAliq_ppm', 'ibs_mun_percentual_reducao_aliquota'],
  ['IBSCBS.gIBSCBS.gIBSMun.gRed.pAliqEfet_ppm', 'ibs_mun_aliquota_efetiva'], ['IBSCBS.gIBSCBS.gIBSMun.vIBSMun_cents', 'ibs_mun_valor'],
  ['IBSCBS.gIBSCBS.vIBS_cents', 'ibs_valor'],
  ['IBSCBS.gIBSCBS.gCBS.pCBS_ppm', 'cbs_aliquota'], ['IBSCBS.gIBSCBS.gCBS.gDif.pDif_ppm', 'cbs_percentual_diferimento'],
  ['IBSCBS.gIBSCBS.gCBS.gDif.vDif_cents', 'cbs_valor_diferido'], ['IBSCBS.gIBSCBS.gCBS.gDevTrib.vDevTrib_cents', 'cbs_valor_tributo_devolvido'],
  ['IBSCBS.gIBSCBS.gCBS.gRed.pRedAliq_ppm', 'cbs_percentual_reducao_aliquota'], ['IBSCBS.gIBSCBS.gCBS.gRed.pAliqEfet_ppm', 'cbs_aliquota_efetiva'],
  ['IBSCBS.gIBSCBS.gCBS.vCBS_cents', 'cbs_valor'],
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
  ['IBSCBS.gEstornoCred.vIBSEstCred_cents', 'ibs_valor_estornado'], ['IBSCBS.gEstornoCred.vCBSEstCred_cents', 'cbs_valor_estornado'],
];

const ICMS_UF_DEST_ROWS: readonly Row[] = [
  ['cUFDest', 'uf_destinatario'], ['vBCUFDest_cents', 'icms_base_calculo_uf_destino'], ['pFCPUFDest_ppm', 'fcp_percentual_uf_destino'],
  ['pICMSUFDest_ppm', 'icms_aliquota_interna_uf_destino'], ['vFCPUFDest_cents', 'fcp_valor_uf_destino'],
  ['vICMSUFDest_cents', 'icms_valor_uf_destino'], ['vICMSUFEmi_cents', 'icms_valor_uf_emissao'], ['cBenefUFDest', 'icms_beneficio_uf_destino'],
];

const TOTAL_ROWS: readonly Row[] = [
  ['vProd_cents', 'valor_produtos'], ['ICMSTot.vBC_cents', 'icms_base_calculo'], ['ICMSTot.vICMS_cents', 'icms_valor_total'],
  ['ICMSTot.vICMSDeson_cents', 'icms_valor_total_desonerado'], ['ICMSTot.vFCP_cents', 'icms_fcp_valor_total'],
  ['vCOFINS_cents', 'cofins_valor'], ['vPIS_cents', 'pis_valor'], ['vFUNTTEL_cents', 'funttel_valor'], ['vFUST_cents', 'fust_valor'],
  ['vRetTribTot.vRetPIS_cents', 'pis_valor_retido'], ['vRetTribTot.vRetCofins_cents', 'cofins_valor_retido'],
  ['vRetTribTot.vRetCSLL_cents', 'csll_valor_retido'], ['vRetTribTot.vIRRF_cents', 'irrf_valor_retido'],
  ['vDesc_cents', 'valor_desconto'], ['vOutro_cents', 'valor_outras_despesas'], ['vNF_cents', 'valor_total', true],
  ['IBSCBSTot.vBCIBSCBS_cents', 'ibs_cbs_base_calculo'],
  ['IBSCBSTot.gIBS.gIBSUF.vDif_cents', 'ibs_uf_valor_total_diferimento'], ['IBSCBSTot.gIBS.gIBSUF.vDevTrib_cents', 'ibs_uf_valor_total_devolucao'],
  ['IBSCBSTot.gIBS.gIBSUF.vIBSUF_cents', 'ibs_uf_valor_total'],
  ['IBSCBSTot.gIBS.gIBSMun.vDif_cents', 'ibs_mun_valor_total_diferimento'], ['IBSCBSTot.gIBS.gIBSMun.vDevTrib_cents', 'ibs_mun_valor_total_devolucao'],
  ['IBSCBSTot.gIBS.gIBSMun.vIBSMun_cents', 'ibs_mun_valor_total'], ['IBSCBSTot.gIBS.vIBS_cents', 'ibs_valor_total'],
  ['IBSCBSTot.gCBS.vDif_cents', 'cbs_valor_total_diferimento'], ['IBSCBSTot.gCBS.vDevTrib_cents', 'cbs_valor_total_devolucao'],
  ['IBSCBSTot.gCBS.vCBS_cents', 'cbs_valor_total'], ['vTotDFe_cents', 'ibs_cbs_valor_total'],
];

/** Um grupo ICMS conhecido por item; outro grupo (ou mais de um) fica sem ler e o `finish()` recusa. */
function putIcms(out: Body, imposto: FocusEnvelopeReader): void {
  const names = Object.keys(imposto.peek() as Record<string, unknown>).filter((name) => name.startsWith('ICMS') && name !== 'ICMSUFDest');
  const name = names.length === 1 ? names[0]! : undefined;
  if (name === undefined || !ICMS_GROUPS.has(name)) return;
  const group = imposto.child(name)!;
  const cst = group.text('CST', { required: true })!;
  put(out, 'icms_situacao_tributaria', name === 'ICMSSN' ? '90_simples_nacional' : cst);
  putRows(out, group, ICMS_ROWS);
}

function putItem(det: FocusEnvelopeReader, index: number): Body {
  const out: Body = { numero_item: det.text('nItem') ?? String(index + 1) };
  putRows(out, det, DET_ROWS);
  const imposto = requiredGroup(det, 'imposto');
  putIcms(out, imposto);
  putRows(out, imposto, IMPOSTO_ROWS);
  put(out, 'icms_uf_dest', list(imposto, 'ICMSUFDest', ICMS_UF_DEST_ROWS));
  put(out, 'identificadores_processos', list(det, 'gProcRef.gProc', [['tpProc', 'tipo_processo'], ['nProcesso', 'numero_processo']]));
  return out;
}

/** NFCom (62) → corpo de `POST /v2/nfcom`. */
export const translateNfcom: FocusEnvelopeTranslator = async (envelope, ctx) => {
  const out: Body = {};
  const doc = envelope.documento;
  putIde(out, requiredGroup(doc, 'ide'), envelope.dhEmi);
  await putEmitente(out, ctx, envelope.emitente);
  await putDestinatario(out, ctx, requiredGroup(doc, 'dest'));
  putRows(out, doc, DOCUMENT_ROWS);
  await putAddress(out, ctx, doc.child('gFat.enderCorresp'), 'entrega_fatura', false);
  doc.skip('gRespTec.idCSRT', CSRT);
  doc.skip('gRespTec.hashCSRT', CSRT);
  put(out, 'itens', doc.items('det').map(putItem));
  putRows(out, requiredGroup(doc, 'total'), TOTAL_ROWS);
  put(out, 'autorizados_download_xml', list(doc, 'autXML', [['CNPJ', 'cnpj'], ['CPF', 'cpf']]));
  put(out, 'informacoes_complementares_contribuinte', singleText(doc, 'infAdic.infCpl'));
  envelope.finish();
  return out;
};
