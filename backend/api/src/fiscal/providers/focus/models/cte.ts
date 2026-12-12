/**
 * F4-FOCUS-PONTE: envelope do contrato v2 do CT-e (57), CT-e OS (67) e CT-e Simplificado (57, tpCTe 5) — o mesmo que o
 * builder da F4-M1 (`transport/cte-document.builder.ts`) monta para o `open_notas_br` — traduzido para o corpo da API v2
 * da Focus NFe (`POST /v2/cte`, `/v2/cte_os`, `/v2/cte_simp`).
 *
 * Fontes (cópias em `evidencias/F04/FOCUS-PONTE/fontes/`): `focus-doc-api/reference_emitir_cte.md`,
 * `reference_emitir_cte_os.md` e `reference_emitir_cte_simp.md` (exemplos CteRequest, CteOsRequest e CteSimpRequest) e as
 * tabelas de campos da Focus (campo da API ↔ tag XML) em `focus-campos/cte_cteos__ConhecimentoTransporteXML`,
 * `__TransporteRodoviarioXML`, `__TransporteRodoviarioOsXML`, `__ConhecimentoTransporteSimpXML` e `__DetalheEntregaSimpXML`.
 * Cada tag do envelope vai ao campo da Focus que tem a MESMA tag no MESMO grupo; tag sem campo documentado fica sem ler e
 * o `finish()` recusa com `FOCUS_PAYLOAD_UNMAPPED` (nada é inventado).
 */
import { put, requireCityName } from '../focus-envelope.js';
import { FocusPayloadError } from '../focus-payload.mapper.js';

import type { FocusEnvelope, FocusEnvelopeReader, FocusEnvelopeTranslator, FocusTranslationContext } from '../focus-envelope.js';

type Body = Record<string, unknown>;

const RNTRC_MISSING = 'O RNTRC do transportador não está cadastrado no estabelecimento (Configurações fiscais > Transportador) nem na conexão da Focus NFe desta empresa. Nada foi enviado.';
const MODAL_VERSION = 'a versão do modal é fixa do leiaute e a Focus preenche (sem campo na API)';
const RODO_EMPTY = 'o grupo rodo vem vazio: o RNTRC é do emissor e vai em modal_rodoviario.rntrc, da conexão da Focus';

/**
 * Grupos de ICMS do CT-e com campo na Focus (`icms_*`, tabela ConhecimentoTransporteXML). O ICMSSN vai pelo CST próprio da
 * Focus `90_simples_nacional`. O ICMSOutraUF fica fora: a Focus lista o CST `90_outra_uf`, mas não documenta campo para
 * vBCOutraUF, pICMSOutraUF, vICMSOutraUF e pRedBCOutraUF (fica sem ler → FOCUS_PAYLOAD_UNMAPPED).
 */
const ICMS_FOCUS_CST: Readonly<Record<string, ((cst: string) => string) | undefined>> = Object.freeze({
  ICMS00: (cst: string) => cst,
  ICMS20: (cst: string) => cst,
  ICMS45: (cst: string) => cst,
  ICMS60: (cst: string) => cst,
  ICMS90: (cst: string) => cst,
  ICMSSN: () => '90_simples_nacional',
});

/** Grupo que a Focus exige (campos obrigatórios dentro dele); ausente → recusa, nada é enviado. */
function requiredGroup(node: FocusEnvelopeReader, path: string): FocusEnvelopeReader {
  const group = node.child(path);
  if (group) return group;
  const field = `${node.path}.${path}`;
  throw new FocusPayloadError('FOCUS_PAYLOAD_INVALID', `Grupo obrigatório para a Focus NFe ausente no documento (campo ${field}); nada foi enviado.`, field);
}

function rntrcOf(ctx: FocusTranslationContext): { rntrc: string } {
  if (ctx.rntrc === null || ctx.rntrc.trim() === '') throw new FocusPayloadError('FOCUS_PAYLOAD_INVALID', RNTRC_MISSING, 'modal_rodoviario.rntrc');
  return { rntrc: ctx.rntrc.trim() };
}

async function putCity(out: Body, ctx: FocusTranslationContext, node: FocusEnvelopeReader, tag: string, codeKey: string, nameKey: string): Promise<void> {
  const code = node.text(tag, { required: true });
  put(out, codeKey, code);
  put(out, nameKey, await requireCityName(ctx, code, nameKey));
}

/** Endereço (TEndereco/TEndeEmi) nos campos `<campo>_<sufixo>`. */
async function putAddress(out: Body, ctx: FocusTranslationContext, ender: FocusEnvelopeReader, suffix: string, withCountry: boolean): Promise<void> {
  put(out, `logradouro_${suffix}`, ender.text('xLgr', { required: true }));
  put(out, `numero_${suffix}`, ender.text('nro', { required: true }));
  put(out, `complemento_${suffix}`, ender.text('xCpl'));
  put(out, `bairro_${suffix}`, ender.text('xBairro', { required: true }));
  await putCity(out, ctx, ender, 'cMun', `codigo_municipio_${suffix}`, `municipio_${suffix}`);
  put(out, `cep_${suffix}`, ender.text('CEP'));
  put(out, `uf_${suffix}`, ender.text('UF', { required: true }));
  if (withCountry) put(out, `codigo_pais_${suffix}`, ender.text('cPais'));
}

/**
 * Ator (rem, exped, receb, dest, toma4/toma) nos campos `*_<sufixo>`. `fantasy`: a Focus só tem `nome_fantasia_*` para o
 * remetente e o tomador do CT-e/CT-e OS; nos outros o xFant fica sem ler.
 */
async function putActor(out: Body, ctx: FocusTranslationContext, node: FocusEnvelopeReader | null, addressTag: string, suffix: string,
  fantasy: boolean): Promise<void> {
  if (!node) return;
  put(out, `cnpj_${suffix}`, node.text('CNPJ'));
  put(out, `cpf_${suffix}`, node.text('CPF'));
  put(out, `inscricao_estadual_${suffix}`, node.text('IE'));
  put(out, `nome_${suffix}`, node.text('xNome', { required: true, max: 60 }));
  if (fantasy) put(out, `nome_fantasia_${suffix}`, node.text('xFant', { max: 60 }));
  put(out, `telefone_${suffix}`, node.text('fone'));
  // TEndereco é obrigatório em todo ator do CT-e 4.00 (enderReme, enderExped, enderReceb, enderDest, enderToma): sem ele, recusa.
  await putAddress(out, ctx, requiredGroup(node, addressTag), suffix, true);
  put(out, `email_${suffix}`, node.text('email', { max: 60 }));
}

async function putEmitente(out: Body, ctx: FocusTranslationContext, emitente: FocusEnvelopeReader): Promise<void> {
  put(out, 'cnpj_emitente', emitente.text('CNPJ', { required: true }));
  put(out, 'inscricao_estadual_emitente', emitente.text('IE'));
  put(out, 'nome_emitente', emitente.text('xNome', { required: true, max: 60 }));
  put(out, 'regime_tributario_emitente', emitente.text('CRT'));
  await putAddress(out, ctx, requiredGroup(emitente, 'enderEmit'), 'emitente', false);
}

/** Campos de `ide` comuns aos três modelos. */
async function putIde(out: Body, ctx: FocusTranslationContext, ide: FocusEnvelopeReader, dhEmi: string): Promise<void> {
  ide.skip('cUF', 'a Focus preenche o código da UF do emitente (sem campo na API)');
  put(out, 'cfop', ide.text('CFOP', { required: true }));
  put(out, 'natureza_operacao', ide.text('natOp', { required: true, max: 60 }));
  ide.skip('mod', 'o modelo é dado pelo endpoint da Focus (/v2/cte, /v2/cte_os, /v2/cte_simp), sem campo na API');
  ide.skip('tpImp', 'a Focus preenche o formato de impressão do DACTE (sem campo na API)');
  put(out, 'data_emissao', dhEmi);
  put(out, 'forma_emissao', ide.text('tpEmis'));
  put(out, 'tipo_documento', ide.text('tpCTe', { required: true }));
  ide.skip('procEmi', 'a Focus preenche o processo de emissão (sem campo na API)');
  ide.skip('verProc', 'a Focus preenche a versão do aplicativo emissor (sem campo na API)');
  await putCity(out, ctx, ide, 'cMunEnv', 'codigo_municipio_envio', 'municipio_envio');
  put(out, 'uf_envio', ide.text('UFEnv', { required: true }));
  put(out, 'modal', ide.text('modal', { required: true }));
  put(out, 'tipo_servico', ide.text('tpServ', { required: true }));
}

/** Início e fim da prestação (CT-e e CT-e OS). */
async function putRoute(out: Body, ctx: FocusTranslationContext, ide: FocusEnvelopeReader): Promise<void> {
  await putCity(out, ctx, ide, 'cMunIni', 'codigo_municipio_inicio', 'municipio_inicio');
  put(out, 'uf_inicio', ide.text('UFIni', { required: true }));
  await putCity(out, ctx, ide, 'cMunFim', 'codigo_municipio_fim', 'municipio_fim');
  put(out, 'uf_fim', ide.text('UFFim', { required: true }));
}

function components(node: FocusEnvelopeReader): Array<Record<string, unknown>> {
  return node.items('Comp').map((comp) => ({ nome: comp.text('xNome', { required: true, max: 15 }), valor: comp.cents('vComp_cents', { required: true }) }));
}

function putPrestacao(out: Body, vPrest: FocusEnvelopeReader): void {
  put(out, 'valor_total', vPrest.cents('vTPrest_cents', { required: true }));
  put(out, 'valor_receber', vPrest.cents('vRec_cents', { required: true }));
  put(out, 'componentes_valor', components(vPrest));
}

function putCarga(out: Body, carga: FocusEnvelopeReader | null): void {
  if (!carga) return;
  put(out, 'valor_total_carga', carga.cents('vCarga_cents'));
  put(out, 'produto_predominante', carga.text('proPred', { required: true, max: 60 }));
  put(out, 'quantidades', carga.items('infQ').map((infQ) => {
    const quantidade: Body = {};
    put(quantidade, 'codigo_unidade_medida', infQ.text('cUnid', { required: true }));
    put(quantidade, 'tipo_medida', infQ.text('tpMed', { max: 20 }));
    put(quantidade, 'quantidade', infQ.dec('qCarga_dec', { required: true }));
    return quantidade;
  }));
}

/** `imp/ICMS` (um grupo), `vTotTrib` e `ICMSUFFim`. */
function putIcms(out: Body, imp: FocusEnvelopeReader): void {
  const icms = imp.child('ICMS');
  const names = Object.keys((icms?.peek() ?? {}) as Record<string, unknown>);
  const name = names.length === 1 ? names[0]! : undefined;
  const focusCst = name === undefined ? undefined : ICMS_FOCUS_CST[name];
  if (icms && name !== undefined && focusCst) {
    const group = icms.child(name)!;
    put(out, 'icms_situacao_tributaria', focusCst(group.text('CST', { required: true })!));
    put(out, 'icms_reducao_base_calculo', group.ppm('pRedBC_ppm'));
    put(out, 'icms_base_calculo', group.cents('vBC_cents'));
    put(out, 'icms_aliquota', group.ppm('pICMS_ppm'));
    put(out, 'icms_valor', group.cents('vICMS_cents'));
    put(out, 'icms_base_calculo_retido_st', group.cents('vBCSTRet_cents'));
    put(out, 'icms_valor_retido_st', group.cents('vICMSSTRet_cents'));
    put(out, 'icms_aliquota_retido_st', group.ppm('pICMSSTRet_ppm'));
    put(out, 'icms_valor_credito_presumido', group.cents('vCred_cents'));
    put(out, 'icms_indicador_simples_nacional', group.text('indSN'));
    put(out, 'icms_valor_desonerado', group.cents('vICMSDeson_cents'));
    put(out, 'icms_codigo_beneficio_fiscal', group.text('cBenef', { max: 10 }));
  }
  put(out, 'valor_total_tributos', imp.cents('vTotTrib_cents'));
  const fim = imp.child('ICMSUFFim');
  if (!fim) return;
  put(out, 'icms_base_calculo_uf_fim', fim.cents('vBCUFFim_cents'));
  put(out, 'icms_percentual_fcp_uf_fim', fim.ppm('pFCPUFFim_ppm'));
  put(out, 'icms_aliquota_interna_uf_fim', fim.ppm('pICMSUFFim_ppm'));
  put(out, 'icms_aliquota_interestadual_uf_fim', fim.ppm('pICMSInter_ppm'));
  put(out, 'icms_valor_total_fcp_uf_fim', fim.cents('vFCPUFFim_cents'));
  put(out, 'icms_valor_partilha_uf_fim', fim.cents('vICMSUFFim_cents'));
  put(out, 'icms_valor_partilha_uf_inicio', fim.cents('vICMSUFIni_cents'));
}

/** gIBSUF / gIBSMun / gCBS com gDif, gDevTrib e gRed (NT CT-e 2025.001) nos campos planos `<prefixo>_*` da Focus. */
function putIbsCbsShare(out: Body, share: FocusEnvelopeReader | null, prefix: string, rateTag: string, valueTag: string): void {
  if (!share) return;
  put(out, `${prefix}_aliquota`, share.ppm(rateTag));
  put(out, `${prefix}_percentual_diferimento`, share.ppm('gDif.pDif_ppm'));
  put(out, `${prefix}_valor_diferido`, share.cents('gDif.vDif_cents'));
  put(out, `${prefix}_valor_tributo_devolvido`, share.cents('gDevTrib.vDevTrib_cents'));
  put(out, `${prefix}_percentual_reducao_aliquota`, share.ppm('gRed.pRedAliq_ppm'));
  put(out, `${prefix}_aliquota_efetiva`, share.ppm('gRed.pAliqEfet_ppm'));
  put(out, `${prefix}_valor`, share.cents(valueTag));
}

/** `imp/IBSCBS` (CT-e e CT-e OS). */
function putIbsCbs(out: Body, ibsCbs: FocusEnvelopeReader | null): void {
  if (!ibsCbs) return;
  put(out, 'ibs_cbs_situacao_tributaria', ibsCbs.text('CST', { required: true }));
  put(out, 'ibs_cbs_classificacao_tributaria', ibsCbs.text('cClassTrib', { required: true }));
  const group = ibsCbs.child('gIBSCBS');
  if (!group) return;
  put(out, 'ibs_cbs_base_calculo', group.cents('vBC_cents'));
  putIbsCbsShare(out, group.child('gIBSUF'), 'ibs_uf', 'pIBSUF_ppm', 'vIBSUF_cents');
  putIbsCbsShare(out, group.child('gIBSMun'), 'ibs_mun', 'pIBSMun_ppm', 'vIBSMun_cents');
  put(out, 'ibs_valor_total', group.cents('vIBS_cents'));
  putIbsCbsShare(out, group.child('gCBS'), 'cbs', 'pCBS_ppm', 'vCBS_cents');
}

/** `imp` do CT-e e do CT-e OS: ICMS, IBS/CBS e `vTotDFe`. */
function putImp(out: Body, imp: FocusEnvelopeReader): void {
  putIcms(out, imp);
  putIbsCbs(out, imp.child('IBSCBS'));
  put(out, 'valor_total_dfe', imp.cents('vTotDFe_cents'));
}

function nfes(node: FocusEnvelopeReader, path: string, tag: string): Array<Record<string, unknown>> {
  return node.items(path).map((nfe) => ({ chave_nfe: nfe.text(tag, { required: true }) }));
}

/** Descarta o grupo do modal só quando vem vazio; com conteúdo, fica sem ler e o `finish()` recusa (nada cai calado). */
function skipEmpty(node: FocusEnvelopeReader, path: string, reason: string): void {
  const value = node.peek(path);
  if (typeof value === 'object' && value !== null && Object.keys(value).length === 0) node.skip(path, reason);
}

function finished(envelope: FocusEnvelope, out: Body): Body {
  envelope.finish();
  return out;
}

/** CT-e (57, tpCTe 0, modal rodoviário) → corpo de `POST /v2/cte`. */
export const translateCte: FocusEnvelopeTranslator = async (envelope, ctx) => {
  const out: Body = {};
  const doc = envelope.documento;
  const ide = requiredGroup(doc, 'ide');
  await putIde(out, ctx, ide, envelope.dhEmi);
  await putRoute(out, ctx, ide);
  put(out, 'retirar_mercadoria', ide.text('retira'));
  put(out, 'indicador_inscricao_estadual_tomador', ide.text('indIEToma'));
  put(out, 'tomador', ide.text('toma3.toma'));
  const toma4 = ide.child('toma4');
  if (toma4) {
    put(out, 'tomador', toma4.text('toma', { required: true }));
    await putActor(out, ctx, toma4, 'enderToma', 'tomador', true);
  }
  await putEmitente(out, ctx, envelope.emitente);
  await putActor(out, ctx, doc.child('rem'), 'enderReme', 'remetente', true);
  await putActor(out, ctx, doc.child('exped'), 'enderExped', 'expedidor', false);
  await putActor(out, ctx, doc.child('receb'), 'enderReceb', 'recebedor', false);
  await putActor(out, ctx, doc.child('dest'), 'enderDest', 'destinatario', false);
  putPrestacao(out, requiredGroup(doc, 'vPrest'));
  putImp(out, requiredGroup(doc, 'imp'));
  const norm = requiredGroup(doc, 'infCTeNorm');
  putCarga(out, norm.child('infCarga'));
  put(out, 'nfes', nfes(norm, 'infDoc.infNFe', 'chave'));
  norm.skip('infModal.versaoModal', MODAL_VERSION);
  skipEmpty(norm, 'infModal.rodo', RODO_EMPTY);
  out.modal_rodoviario = rntrcOf(ctx);
  return finished(envelope, out);
};

/** CT-e OS (67) → corpo de `POST /v2/cte_os` (exemplo CteOsRequest; campos da tabela do CT-e). */
export const translateCteOs: FocusEnvelopeTranslator = async (envelope, ctx) => {
  const out: Body = {};
  const doc = envelope.documento;
  const ide = requiredGroup(doc, 'ide');
  await putIde(out, ctx, ide, envelope.dhEmi);
  put(out, 'indicador_inscricao_estadual_tomador', ide.text('indIEToma'));
  await putRoute(out, ctx, ide);
  await putEmitente(out, ctx, envelope.emitente);
  await putActor(out, ctx, requiredGroup(doc, 'toma'), 'enderToma', 'tomador', true);
  putPrestacao(out, requiredGroup(doc, 'vPrest'));
  putImp(out, requiredGroup(doc, 'imp'));
  const norm = requiredGroup(doc, 'infCTeNorm');
  put(out, 'descricao_servico', norm.text('infServico.xDescServ'));
  norm.skip('infModal.versaoModal', MODAL_VERSION);
  skipEmpty(norm, 'infModal.rodoOS',
    'o grupo rodoOS vem vazio: TAF/registro estadual ficam com o emissor (a Focus não marca taf nem numero_registro_estadual como obrigatórios)');
  return finished(envelope, out);
};

/** CT-e Simplificado (57, tpCTe 5) → corpo de `POST /v2/cte_simp` (entregas em `detalhes`). */
export const translateCteSimplificado: FocusEnvelopeTranslator = async (envelope, ctx) => {
  const out: Body = {};
  const doc = envelope.documento;
  const ide = requiredGroup(doc, 'ide');
  await putIde(out, ctx, ide, envelope.dhEmi);
  put(out, 'uf_inicio', ide.text('UFIni', { required: true }));
  put(out, 'uf_fim', ide.text('UFFim', { required: true }));
  put(out, 'recebedor_retira', ide.text('retira'));
  await putEmitente(out, ctx, envelope.emitente);
  const toma = requiredGroup(doc, 'toma');
  put(out, 'servico_tomador', toma.text('toma', { required: true }));
  put(out, 'indicador_inscricao_estadual_tomador', toma.text('indIEToma', { required: true }));
  await putActor(out, ctx, toma, 'enderToma', 'tomador', false);
  putCarga(out, requiredGroup(doc, 'infCarga'));
  const detalhes: Body[] = [];
  for (const [index, det] of doc.items('det').entries()) {
    const item: Body = { numero_item: index + 1 };
    await putCity(item, ctx, det, 'cMunIni', 'codigo_municipio_inicio', 'municipio_inicio');
    await putCity(item, ctx, det, 'cMunFim', 'codigo_municipio_fim', 'municipio_fim');
    put(item, 'valor_prestacao', det.cents('vPrest_cents', { required: true }));
    put(item, 'valor_receber', det.cents('vRec_cents', { required: true }));
    put(item, 'componentes_valor', components(det));
    put(item, 'nfes', nfes(det, 'infNFe', 'chNFe'));
    detalhes.push(item);
  }
  put(out, 'detalhes', detalhes);
  doc.skip('infModal.versaoModal', MODAL_VERSION);
  skipEmpty(doc, 'infModal.rodo', RODO_EMPTY);
  putIcms(out, requiredGroup(doc, 'imp'));
  const total = requiredGroup(doc, 'total');
  put(out, 'valor_total_prestacao', total.cents('vTPrest_cents', { required: true }));
  put(out, 'valor_total_receber', total.cents('vTRec_cents', { required: true }));
  put(out, 'valor_total_dfe', total.cents('vTotDFe_cents'));
  out.modal_rodoviario = rntrcOf(ctx);
  return finished(envelope, out);
};
