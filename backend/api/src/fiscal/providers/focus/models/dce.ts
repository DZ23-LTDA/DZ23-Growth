/**
 * F4-FOCUS-PONTE: envelope do contrato v2 da DC-e (modelo 99) — o mesmo que o builder da F4-M4
 * (`dce/dce-document.builder.ts`) monta para o `open_notas_br` — traduzido para o corpo de `POST /v2/dce` da Focus NFe.
 *
 * Fontes (cópias em `evidencias/F04/FOCUS-PONTE/fontes/`): `focus-doc-api/reference_emitir_dce.md` (DceRequest: grupos do
 * papel do emitente `*_marketplace` e `*_transportadora`) e a tabela de campos da Focus (campo da API ↔ tag XML)
 * `focus-campos/dce__DeclaracaoConteudoXML`. Na Focus o grupo `emit` da DC-e (usuário emitente, dono do bem) é o
 * "remetente"; o `emitente` do envelope (quem assina) vai em `cnpj_emitente`/`nome_emitente`. Cada tag do envelope vai ao
 * campo da Focus que tem a MESMA tag no MESMO grupo; tag sem campo documentado fica sem ler e o `finish()` recusa com
 * `FOCUS_PAYLOAD_UNMAPPED`.
 */
import { put, requireCityName } from '../focus-envelope.js';
import { FocusPayloadError } from '../focus-payload.mapper.js';

import type { FocusEnvelopeReader, FocusEnvelopeTranslator, FocusTranslationContext } from '../focus-envelope.js';

type Body = Record<string, unknown>;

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

/**
 * Remetente (`emit`/`enderEmit`) ou destinatário (`dest`/`enderDest`) nos campos `*_<sufixo>`. O país é obrigatório na
 * Focus só para o remetente.
 */
async function putParty(out: Body, ctx: FocusTranslationContext, node: FocusEnvelopeReader, addressTag: string, suffix: string,
  countryRequired: boolean): Promise<void> {
  if (node.has('CPF')) put(out, `cpf_${suffix}`, node.text('CPF'));
  else put(out, `cnpj_${suffix}`, need(node, 'CNPJ'));
  put(out, `nome_${suffix}`, need(node, 'xNome', 60));
  const ender = requiredGroup(node, addressTag);
  put(out, `logradouro_${suffix}`, need(ender, 'xLgr', 60));
  put(out, `numero_${suffix}`, need(ender, 'nro', 60));
  put(out, `complemento_${suffix}`, ender.text('xCpl', { max: 60 }));
  put(out, `bairro_${suffix}`, need(ender, 'xBairro', 60));
  const code = need(ender, 'cMun');
  put(out, `codigo_municipio_${suffix}`, code);
  put(out, `municipio_${suffix}`, ender.text('xMun', { max: 60 }) ?? await requireCityName(ctx, code, `municipio_${suffix}`));
  put(out, `uf_${suffix}`, need(ender, 'UF'));
  put(out, `cep_${suffix}`, need(ender, 'CEP'));
  put(out, `codigo_pais_${suffix}`, countryRequired ? need(ender, 'cPais') : ender.text('cPais'));
  put(out, `nome_pais_${suffix}`, countryRequired ? need(ender, 'xPais', 60) : ender.text('xPais', { max: 60 }));
  put(out, `telefone_${suffix}`, ender.text('fone'));
}

/** Papel do emitente (D01 a D17): Marketplace e Transportadora têm campos próprios; EmpEmisProp é o próprio emitente. */
function putRole(out: Body, doc: FocusEnvelopeReader, issuer: { cnpj: string; nome: string }): void {
  const marketplace = doc.child('Marketplace');
  if (marketplace) {
    put(out, 'cnpj_marketplace', need(marketplace, 'CNPJ'));
    put(out, 'nome_marketplace', need(marketplace, 'xNome', 60));
    put(out, 'site_marketplace', marketplace.text('Site', { max: 120 }));
  }
  const carrier = doc.child('Transportadora');
  if (carrier) {
    put(out, 'cnpj_transportadora', need(carrier, 'CNPJ'));
    put(out, 'nome_transportadora', need(carrier, 'xNome', 60));
  }
  const own = doc.child('EmpEmisProp');
  if (!own) return;
  for (const [tag, expected] of [['CNPJ', issuer.cnpj], ['xNome', issuer.nome]] as const) {
    if (need(own, tag, 60) === expected) continue;
    const field = `${own.path}.${tag}`;
    throw new FocusPayloadError('FOCUS_PAYLOAD_INVALID',
      `Na emissão própria o grupo EmpEmisProp tem de ser o emitente que assina, que vai em cnpj_emitente/nome_emitente na Focus NFe (campo ${field}); nada foi enviado.`,
      field);
  }
}

function item(det: FocusEnvelopeReader): Body {
  const prod = requiredGroup(det, 'prod');
  const out: Body = {};
  put(out, 'numero', need(det, 'nItem'));
  put(out, 'descricao_produto', need(prod, 'xProd', 120));
  put(out, 'codigo_ncm', need(prod, 'NCM'));
  put(out, 'quantidade', prod.dec('qCom_dec', { required: true }));
  put(out, 'valor_unitario', prod.cents('vUnCom_cents', { required: true }));
  put(out, 'valor_produto', prod.cents('vProd_cents', { required: true }));
  put(out, 'informacoes_adicionais', det.text('infAdProd', { max: 500 }));
  return out;
}

/** DC-e (99) → corpo de `POST /v2/dce`. */
export const translateDce: FocusEnvelopeTranslator = async (envelope, ctx) => {
  const out: Body = {};
  const issuer = { cnpj: need(envelope.emitente, 'CNPJ'), nome: need(envelope.emitente, 'xNome', 60) };
  put(out, 'cnpj_emitente', issuer.cnpj);
  put(out, 'nome_emitente', issuer.nome);
  put(out, 'data_emissao', envelope.dhEmi);
  const doc = envelope.documento;
  const ide = requiredGroup(doc, 'ide');
  put(out, 'serie', ide.text('serie', { max: 3 }));
  ide.skip('cUF', 'a Focus preenche o código da UF do usuário emitente (sem campo na API)');
  put(out, 'tipo_emitente', need(ide, 'tpEmit'));
  putRole(out, doc, issuer);
  await putParty(out, ctx, requiredGroup(doc, 'emit'), 'enderEmit', 'remetente', true);
  const dest = requiredGroup(doc, 'dest');
  await putParty(out, ctx, dest, 'enderDest', 'destinatario', false);
  put(out, 'email_destinatario', dest.text('email', { max: 60 }));
  const itens = doc.items('det').map(item);
  if (itens.length === 0) missing(`${doc.path}.det`, 'Item');
  put(out, 'itens', itens);
  put(out, 'valor_total', requiredGroup(doc, 'total').cents('vDC_cents', { required: true }));
  const transp = requiredGroup(doc, 'transp');
  put(out, 'modalidade_transporte', need(transp, 'modTrans'));
  put(out, 'cnpj_transporte', transp.text('CNPJTransp'));
  put(out, 'informacoes_adicionais', doc.text('infAdic.infCpl', { max: 5000 }));
  const infDec = requiredGroup(doc, 'infDec');
  put(out, 'observacao1', need(infDec, 'xObs1', 2000));
  put(out, 'observacao2', need(infDec, 'xObs2', 5000));
  envelope.finish();
  return out;
};
