/**
 * F4-FOCUS-PONTE: envelope do contrato v2 do MDF-e (58, modal rodoviário) — o mesmo que o builder da F4-M3
 * (`manifest/mdfe-document.builder.ts`) monta para o `open_notas_br` — traduzido para o corpo de `POST /v2/mdfe` da Focus.
 *
 * Fontes (cópias em `evidencias/F04/FOCUS-PONTE/fontes/`): `focus-doc-api/reference_emitir_mdfe.md` (MdfeRequest:
 * `data_emissao`, `cnpj_emitente`; o modal vai em `modal_rodoviario`) e as tabelas de campos da Focus (campo da API ↔ tag
 * XML) `focus-campos/mdfe__MDFeXML` e `mdfe__TransporteRodoviarioXML`. Cada tag do envelope vai ao campo da Focus que tem
 * a MESMA tag no MESMO grupo; tag sem campo documentado fica sem ler e o `finish()` recusa com `FOCUS_PAYLOAD_UNMAPPED`.
 * O RNTRC do emitente não vem no envelope (credencial do emissor): sai da conexão da Focus (`ctx.rntrc`), exigido só do
 * prestador de serviço de transporte (tpEmit diferente de 2).
 */
import { put, requireCityName } from '../focus-envelope.js';
import { FocusPayloadError } from '../focus-payload.mapper.js';

import type { FocusEnvelopeReader, FocusEnvelopeTranslator, FocusTranslationContext } from '../focus-envelope.js';

type Body = Record<string, unknown>;

const RNTRC_FIELD = 'modal_rodoviario.registro_nacional_transporte';
const RNTRC_MISSING = 'O RNTRC do transportador não está cadastrado no estabelecimento (Configurações fiscais > Transportador) nem na conexão da Focus NFe desta empresa. Nada foi enviado.';
const CARGA_PROPRIA = '2';
const RODOVIARIO = '1';

function missing(field: string, what: string): never {
  throw new FocusPayloadError('FOCUS_PAYLOAD_INVALID', `${what} para a Focus NFe ausente no documento (campo ${field}); nada foi enviado.`, field);
}

/** Texto que a Focus marca como obrigatório; ausente → recusa, nada é enviado. */
function need(node: FocusEnvelopeReader, path: string, max?: number): string {
  const value = node.has(path) ? node.text(path, max === undefined ? {} : { max }) : undefined;
  return value ?? missing(`${node.path}.${path}`, 'Campo obrigatório');
}

function requiredGroup(node: FocusEnvelopeReader, path: string): FocusEnvelopeReader {
  return node.child(path) ?? missing(`${node.path}.${path}`, 'Grupo obrigatório');
}

/** Município `{ codigo, nome }`: nome oficial do envelope; sem ele, da tabela do IBGE do DZ23. */
async function city(ctx: FocusTranslationContext, node: FocusEnvelopeReader, codeTag: string, nameTag: string, field: string): Promise<Body> {
  const codigo = need(node, codeTag);
  const nome = node.text(nameTag, { max: 60 }) ?? await requireCityName(ctx, codigo, field);
  return { codigo, nome };
}

/** CPF ou CNPJ (a Focus exige um dos dois) nos campos `cpf<sufixo>` / `cnpj<sufixo>`. */
function putDocument(out: Body, node: FocusEnvelopeReader, cpfKey: string, cnpjKey: string): void {
  if (node.has('CPF')) put(out, cpfKey, node.text('CPF'));
  else put(out, cnpjKey, need(node, 'CNPJ'));
}

async function putEmitente(out: Body, ctx: FocusTranslationContext, emitente: FocusEnvelopeReader): Promise<void> {
  put(out, 'cnpj_emitente', need(emitente, 'CNPJ'));
  put(out, 'inscricao_estadual_emitente', need(emitente, 'IE'));
  put(out, 'nome_emitente', need(emitente, 'xNome', 60));
  const ender = requiredGroup(emitente, 'enderEmit');
  put(out, 'logradouro_emitente', need(ender, 'xLgr', 60));
  put(out, 'numero_emitente', need(ender, 'nro', 60));
  put(out, 'complemento_emitente', ender.text('xCpl', { max: 60 }));
  put(out, 'bairro_emitente', need(ender, 'xBairro', 60));
  const code = need(ender, 'cMun');
  put(out, 'codigo_municipio_emitente', code);
  put(out, 'municipio_emitente', ender.text('xMun', { max: 60 }) ?? await requireCityName(ctx, code, 'municipio_emitente'));
  put(out, 'cep_emitente', ender.text('CEP'));
  put(out, 'uf_emitente', need(ender, 'UF'));
}

/** Proprietário do veículo de terceiro (`prop`): todos os campos viram obrigatórios na Focus quando o grupo existe. */
function putOwner(out: Body, prop: FocusEnvelopeReader | null, suffix: string, rntrcKey: string): void {
  if (!prop) return;
  putDocument(out, prop, `cpf_proprietario${suffix}`, `cnpj_proprietario${suffix}`);
  put(out, rntrcKey, need(prop, 'RNTRC'));
  put(out, `razao_social_proprietario${suffix}`, need(prop, 'xNome', 60));
  put(out, `inscricao_estadual_proprietario${suffix}`, need(prop, 'IE'));
  put(out, `uf_proprietario${suffix}`, need(prop, 'UF'));
  put(out, `tipo_proprietario${suffix}`, need(prop, 'tpProp'));
}

/** `veicTracao` nos campos `*_veiculo` de `modal_rodoviario`. */
function putTractor(modal: Body, tracao: FocusEnvelopeReader): void {
  put(modal, 'placa_veiculo', need(tracao, 'placa'));
  put(modal, 'renavam_veiculo', tracao.text('RENAVAM'));
  put(modal, 'tara_veiculo', need(tracao, 'tara'));
  put(modal, 'capacidade_kg_veiculo', tracao.text('capKG'));
  put(modal, 'capacidade_m3_veiculo', tracao.text('capM3'));
  putOwner(modal, tracao.child('prop'), '_veiculo', 'rntrc_proprietario_veiculo');
  const condutores = tracao.items('condutor').map((condutor) => ({ nome: need(condutor, 'xNome', 60), cpf: need(condutor, 'CPF') }));
  if (condutores.length === 0) missing(`${tracao.path}.condutor`, 'Condutor');
  put(modal, 'condutores', condutores);
  put(modal, 'tipo_rodado_veiculo', tracao.text('tpRod'));
  put(modal, 'tipo_carroceria_veiculo', need(tracao, 'tpCar'));
  put(modal, 'uf_licenciamento_veiculo', need(tracao, 'UF'));
}

/** `veicReboque` (0-3) na coleção `veiculos_reboque`. */
function trailer(reboque: FocusEnvelopeReader): Body {
  const out: Body = {};
  put(out, 'placa', need(reboque, 'placa'));
  put(out, 'renavam', reboque.text('RENAVAM'));
  put(out, 'tara', need(reboque, 'tara'));
  put(out, 'capacidade_kg', need(reboque, 'capKG'));
  put(out, 'capacidade_m3', reboque.text('capM3'));
  putOwner(out, reboque.child('prop'), '', 'rntrc');
  put(out, 'tipo_carroceria', need(reboque, 'tpCar'));
  put(out, 'uf_licenciamento', need(reboque, 'UF'));
  return out;
}

function contractor(node: FocusEnvelopeReader): Body {
  const out: Body = {};
  put(out, 'nome', node.text('xNome', { max: 60 }));
  putDocument(out, node, 'cpf', 'cnpj');
  return out;
}

/** `seg` na coleção `seguros_carga` (infResp, infSeg, nApol, nAver). */
function insurance(seg: FocusEnvelopeReader): Body {
  const out: Body = {};
  const resp = seg.child('infResp');
  if (resp) {
    put(out, 'responsavel_seguro', resp.text('respSeg'));
    put(out, 'cnpj_responsavel', resp.text('CNPJ'));
    put(out, 'cpf_responsavel', resp.text('CPF'));
  }
  const insurer = seg.child('infSeg');
  if (insurer) {
    put(out, 'nome_seguradora', insurer.text('xSeg', { max: 30 }));
    put(out, 'cnpj_seguradora', insurer.text('CNPJ'));
  }
  put(out, 'numero_apolice', seg.text('nApol', { max: 20 }));
  put(out, 'numero_averbacao', seg.texts('nAver'));
  return out;
}

async function unloading(ctx: FocusTranslationContext, mun: FocusEnvelopeReader): Promise<Body> {
  const out = await city(ctx, mun, 'cMunDescarga', 'xMunDescarga', 'municipios_descarregamento.nome');
  put(out, 'conhecimentos_transporte', mun.items('infCTe').map((cte) => ({ chave_cte: need(cte, 'chCTe') })));
  put(out, 'notas_fiscais', mun.items('infNFe').map((nfe) => ({ chave_nfe: need(nfe, 'chNFe') })));
  return out;
}

function rntrcOf(ctx: FocusTranslationContext): string {
  if (ctx.rntrc === null || ctx.rntrc.trim() === '') throw new FocusPayloadError('FOCUS_PAYLOAD_INVALID', RNTRC_MISSING, RNTRC_FIELD);
  return ctx.rntrc.trim();
}

/** MDF-e (58, modal rodoviário) → corpo de `POST /v2/mdfe`. */
export const translateMdfe: FocusEnvelopeTranslator = async (envelope, ctx) => {
  const out: Body = { data_emissao: envelope.dhEmi };
  const doc = envelope.documento;
  const ide = requiredGroup(doc, 'ide');
  ide.skip('cUF', 'a Focus preenche o código da UF do emitente (sem campo na API)');
  if (ide.peek('modal') !== RODOVIARIO) {
    throw new FocusPayloadError('FOCUS_PAYLOAD_INVALID',
      'O MDF-e pela Focus NFe só é montado no modal rodoviário (campo documento.ide.modal); nada foi enviado.', 'documento.ide.modal');
  }
  ide.skip('modal', 'o modal rodoviário vai pelo grupo modal_rodoviario da Focus (sem campo de modal na API)');
  const tpEmit = need(ide, 'tpEmit');
  put(out, 'emitente', tpEmit);
  put(out, 'tipo_transporte', ide.text('tpTransp'));
  put(out, 'uf_inicio', need(ide, 'UFIni'));
  put(out, 'uf_fim', need(ide, 'UFFim'));
  const carregamento: Body[] = [];
  for (const mun of ide.items('infMunCarrega')) carregamento.push(await city(ctx, mun, 'cMunCarrega', 'xMunCarrega', 'municipios_carregamento.nome'));
  put(out, 'municipios_carregamento', carregamento);
  put(out, 'percursos', ide.items('infPercurso').map((percurso) => ({ uf_percurso: need(percurso, 'UFPer') })));
  put(out, 'carregamento_posterior', ide.text('indCarregaPosterior'));

  await putEmitente(out, ctx, envelope.emitente);

  const descarregamento: Body[] = [];
  for (const mun of doc.items('infDoc.infMunDescarga')) descarregamento.push(await unloading(ctx, mun));
  put(out, 'municipios_descarregamento', descarregamento);
  put(out, 'seguros_carga', doc.items('seg').map(insurance));

  const prodPred = doc.child('prodPred');
  if (prodPred) {
    put(out, 'tipo_carga', prodPred.text('tpCarga'));
    put(out, 'descricao_produto', prodPred.text('xProd', { max: 120 }));
    put(out, 'codigo_ncm_produto', prodPred.text('NCM'));
  }

  const tot = requiredGroup(doc, 'tot');
  put(out, 'quantidade_total_cte', tot.text('qCTe'));
  put(out, 'quantidade_total_nfe', tot.text('qNFe'));
  put(out, 'valor_total_carga', tot.cents('vCarga_cents', { required: true }));
  put(out, 'codigo_unidade_medida_peso_bruto', need(tot, 'cUnid'));
  put(out, 'peso_bruto', tot.dec('qCarga_dec'));

  doc.skip('infModal.versaoModal', 'a versão do modal é fixa do leiaute e a Focus preenche (sem campo na API)');
  const rodo = requiredGroup(doc, 'infModal.rodo');
  const modal: Body = {};
  if (tpEmit !== CARGA_PROPRIA) put(modal, 'registro_nacional_transporte', rntrcOf(ctx));
  put(modal, 'contratantes', rodo.items('infANTT.infContratante').map(contractor));
  putTractor(modal, requiredGroup(rodo, 'veicTracao'));
  put(modal, 'veiculos_reboque', rodo.items('veicReboque').map(trailer));
  out.modal_rodoviario = modal;

  envelope.finish();
  return out;
};
