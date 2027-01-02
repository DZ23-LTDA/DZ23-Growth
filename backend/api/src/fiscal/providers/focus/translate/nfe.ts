/**
 * NF-e e NFC-e → entrada do mapeador da Focus (`FocusNfeDocumentInput`; o corpo final sai de `toFocusPayload`, o único
 * lugar em que centavos viram decimal). As DECISÕES estão em `translation/nfe-view.ts`; aqui só a tabela "visão → campo
 * da Focus" (nomes da tabela oficial `evidencias/F04/D2/fontes/focus-campos-nfe/campos-nfe-NotaFiscalXML.html` e de
 * `evidencias/F04/K1/fontes/focus-doc-api/reference_emitir_nfe.md`, `reference_emitir_nfce.md`):
 *
 *   natureza_operacao ← natOp · data_emissao ← dhEmi · tipo_documento ← tpNF · finalidade_emissao ← finNFe
 *   local_destino ← idDest · consumidor_final ← indFinal · presenca_comprador ← indPres · indicador_intermediario ← indIntermed
 *   modalidade_frete ← modFrete · cnpj_emitente, inscricao_estadual_emitente, regime_tributario_emitente (CRT; 4/MEI vai
 *   como 1 — a tabela da Focus só tem 1, 2 e 3), nome_emitente (o endereço do emitente a Focus usa o do cadastro dela)
 *   cnpj_/cpf_destinatario, nome_, indicador_inscricao_estadual_, inscricao_estadual_, email_destinatario, logradouro_,
 *   numero_, complemento_, bairro_, municipio_ (nome oficial do IBGE pelo DZ23), codigo_municipio_, uf_, cep_destinatario
 *   items[]: numero_item, codigo_produto, codigo_barras_comercial, descricao, codigo_ncm, cest, codigo_beneficio_fiscal,
 *   cfop, unidade_comercial/tributavel, quantidade_comercial/tributavel, valor_unitario_comercial/tributavel, valor_bruto,
 *   valor_frete, valor_seguro, valor_desconto, valor_outras_despesas, icms_* (situação = CST ou CSOSN), fcp_*, partilha
 *   (`icms_*_uf_destino`), ipi_* com ipi_codigo_enquadramento_legal (cEnq, ONB-T13), pis_*, cofins_*, ibs_cbs_* (docs_ibs-e-cbs.md)
 *   formas_pagamento[]: forma_pagamento, valor_pagamento, indicador_pagamento, descricao_pagamento, tipo_integracao
 *   totais: valor_produtos, valor_frete, valor_seguro, valor_desconto, valor_outras_despesas, valor_total, icms_*, fcp_*,
 *   valor_ipi, valor_pis, valor_cofins, ibs_valor_total, cbs_valor_total · informacoes_adicionais_contribuinte ← infCpl
 *
 * Devolução (finNFe 4) e complementar (2): `notas_referenciadas[].chave_nfe` ← referencias (tag refNFe, NotaReferenciadaXML da
 * tabela oficial `campos-nfe-NotaFiscalXML.html`); tipo_documento ← tpNF (entrada/saída pelo CFOP da regra de devolução).
 */
import { missing, unsupported } from '../../translation/dz23-document.js';

import type { FocusTranslationContext } from '../focus-envelope.js';
import type { FocusAddressInput, FocusNfeDocumentInput, FocusNfeItemInput } from '../focus-payload.mapper.js';
import type { NfeAddressView, NfeItemView, NfeView } from '../../translation/nfe-view.js';

async function cityNameOf(ctx: FocusTranslationContext, cityIbge: string, field: string): Promise<string> {
  const name = await ctx.cityName(cityIbge);
  if (!name || name.trim() === '') {
    return missing(field, `O município ${cityIbge} não está na tabela oficial do IBGE carregada no DZ23 (a Focus pede o nome do município). Carregue as tabelas fiscais.`);
  }
  return name.trim().slice(0, 60);
}

async function addressOf(view: NfeAddressView, ctx: FocusTranslationContext, field: string): Promise<FocusAddressInput> {
  // ONB-T16: no exterior, sem UF (`uf_destinatario` "deve ser omitido em operações com o exterior") e sem município; vai o país.
  if (view.country) {
    return { street: view.street, number: view.number, ...(view.complement ? { complement: view.complement } : {}), district: view.district,
      countryCode: view.country.code, countryName: view.country.name };
  }
  return {
    street: view.street, number: view.number, ...(view.complement ? { complement: view.complement } : {}), district: view.district,
    cityName: await cityNameOf(ctx, view.cityIbge, `${field}.municipioIbge`), cityCode: view.cityIbge, uf: view.uf, ...(view.zip ? { zip: view.zip } : {}),
  };
}

function itemOf(item: NfeItemView): FocusNfeItemInput {
  const icms = item.icms;
  // R27-JAN: a tabela da Focus não tem CRT 4 (o MEI vai como 1); a devolução do MEI com CSOSN 900 não foi provada ali.
  if (icms.group === 'ICMSSN900') unsupported(`itens[${item.number - 1}].impostos.icms`, 'Devolução do MEI com CSOSN 900 não sai pela Focus. Emita pelo emissor fiscal.');
  const { pis, cofins } = item;
  if (!pis || !cofins) return unsupported('tributosExtintos', 'A Focus ainda não leva a nota sem PIS e COFINS. Emita pelo emissor fiscal.');
  const out: FocusNfeItemInput = {
    number: item.number, productCode: item.code, description: item.description, ncm: item.ncm, cfop: item.cfop, unit: item.unit, quantity: item.quantityDec,
    unitPriceCents: item.unitCents, grossCents: item.grossCents,
    ...(item.discountCents > 0 ? { discountCents: item.discountCents } : {}),
    ...(item.freightCents > 0 ? { freightCents: item.freightCents } : {}),
    ...(item.insuranceCents > 0 ? { insuranceCents: item.insuranceCents } : {}),
    ...(item.otherCents > 0 ? { otherCents: item.otherCents } : {}),
    ...(item.gtin ? { gtin: item.gtin } : {}),
    ...(item.cest ? { cest: item.cest } : {}),
    ...(item.cBenef ? { benefitCode: item.cBenef } : {}),
    icms: {
      origin: icms.orig, cst: icms.code,
      ...(icms.baseCents !== undefined ? { modBC: '3', baseCents: icms.baseCents, ratePpm: icms.ratePpm!, valueCents: icms.valueCents! } : {}),
      ...(icms.baseReductionPpm !== undefined ? { baseReductionPpm: icms.baseReductionPpm } : {}),
      ...(icms.creditRatePpm !== undefined ? { simplesCredit: { ratePpm: icms.creditRatePpm, valueCents: icms.creditCents! } } : {}),
      ...(icms.fcp ? { fcp: { ...(icms.group === 'ICMS00' ? {} : { baseCents: icms.fcp.baseCents }), ratePpm: icms.fcp.ratePpm, valueCents: icms.fcp.valueCents } } : {}),
      ...(icms.st ? { st: { modBCST: icms.st.modBCST, mvaPpm: icms.st.mvaPpm, ...(icms.st.baseReductionPpm !== null ? { baseReductionPpm: icms.st.baseReductionPpm } : {}),
        baseCents: icms.st.baseCents, ratePpm: icms.st.ratePpm, valueCents: icms.st.valueCents } } : {}),
    },
    pis: pis.group === 'Aliq' ? { cst: pis.cst, baseCents: pis.baseCents, ratePpm: pis.ratePpm, valueCents: pis.valueCents } : { cst: pis.cst },
    cofins: cofins.group === 'Aliq'
      ? { cst: cofins.cst, baseCents: cofins.baseCents, ratePpm: cofins.ratePpm, valueCents: cofins.valueCents } : { cst: cofins.cst },
  };
  // ONB-T13: ipi_situacao_tributaria, ipi_base_calculo, ipi_aliquota, ipi_valor e ipi_codigo_enquadramento_legal (cEnq; tabela de campos da Focus).
  if (item.ipi) {
    const ipi = item.ipi;
    out.ipi = ipi.group === 'IPITrib'
      ? { cst: ipi.cst, baseCents: ipi.baseCents, ratePpm: ipi.ratePpm, valueCents: ipi.valueCents, legalFramework: ipi.cEnq }
      : { cst: ipi.cst, legalFramework: ipi.cEnq };
  }
  if (item.ufDest) {
    const dest = item.ufDest;
    out.ufDest = {
      baseCents: dest.baseCents, internalRatePpm: dest.internalRatePpm, interstateRatePpm: dest.interstateRatePpm, sharePpm: dest.sharePpm, icmsCents: dest.icmsCents,
      ...(dest.fcp ? { fcpBaseCents: dest.fcp.baseCents, fcpRatePpm: dest.fcp.ratePpm, fcpCents: dest.fcp.valueCents } : {}),
    };
  }
  if (item.ibsCbs) {
    if (!item.ibsCbs.values) {
      unsupported(`itens[${item.number - 1}].reforma`, 'IBS/CBS sem destaque (só CST e cClassTrib): a documentação da Focus não mostra o grupo sem valores. '
        + 'Emita pelo emissor fiscal.');
    }
    const values = item.ibsCbs.values;
    out.ibsCbs = {
      cst: item.ibsCbs.cst, classification: item.ibsCbs.cClassTrib, baseCents: values.baseCents, ibsUfRatePpm: values.ibsUf.ratePpm, ibsUfCents: values.ibsUf.valueCents,
      ibsMunRatePpm: values.ibsMun.ratePpm, ibsMunCents: values.ibsMun.valueCents, cbsRatePpm: values.cbs.ratePpm, cbsCents: values.cbs.valueCents,
      ...(values.ibsUf.reduction || values.ibsMun.reduction || values.cbs.reduction ? { reductions: {
        ...(values.ibsUf.reduction ? { ibsUf: values.ibsUf.reduction } : {}), ...(values.ibsMun.reduction ? { ibsMun: values.ibsMun.reduction } : {}),
        ...(values.cbs.reduction ? { cbs: values.cbs.reduction } : {}) } } : {}),
    };
  }
  return out;
}

/** Só os totais com valor (o mapeador escreve o que veio definido; `exactOptionalPropertyTypes`). */
function definedOnly<T extends Record<string, number | undefined>>(value: T): { [K in keyof T]?: number } {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as { [K in keyof T]?: number };
}

const positive = (value: number): number | undefined => (value > 0 ? value : undefined);

/** Visão da NF-e/NFC-e → `FocusNfeDocumentInput`. */
export async function focusNfeInputOf(view: NfeView, ctx: FocusTranslationContext): Promise<FocusNfeDocumentInput> {
  const recipient = view.recipient;
  const totals = view.totals;
  const crt = view.emitter.crt === '4' ? 1 : Number(view.emitter.crt) as 1 | 2 | 3;
  const input: FocusNfeDocumentInput = {
    kind: view.model,
    operationNature: view.natOp,
    issuedAt: view.dhEmi,
    documentType: Number(view.tpNF) as 0 | 1,
    purpose: Number(view.finNFe) as 1 | 2 | 3 | 4,
    ...(view.references.length > 0 ? { referencedAccessKeys: [...view.references] } : {}),
    destination: Number(view.idDest) as 1 | 2 | 3,
    finalConsumer: Number(view.indFinal) as 0 | 1,
    buyerPresence: Number(view.indPres) as 0 | 1 | 9,
    ...(view.indIntermed !== null ? { intermediaryIndicator: 0 as const } : {}),
    freightMode: Number(view.modFrete) as 0 | 9,
    emitter: { cnpj: view.emitter.cnpj, stateRegistration: view.emitter.stateRegistration, taxRegime: crt, name: view.emitter.name },
    items: view.items.map(itemOf),
    totals: {
      productsCents: totals.productsCents, totalCents: totals.documentCents, icmsBaseCents: totals.icmsBaseCents, icmsCents: totals.icmsCents,
      pisCents: totals.pisCents, cofinsCents: totals.cofinsCents,
      ...definedOnly({
        freightCents: positive(totals.freightCents), insuranceCents: positive(totals.insuranceCents), discountCents: positive(totals.discountCents),
        otherCents: positive(totals.otherCents), fcpCents: positive(totals.fcpCents), icmsUfDestCents: positive(totals.icmsUfDestCents),
        fcpUfDestCents: positive(totals.fcpUfDestCents), icmsUfRemetCents: totals.icmsUfDestCents > 0 ? 0 : undefined,
        ibsCents: totals.ibsCbs ? totals.ibsCbs.ibsUfCents + totals.ibsCbs.ibsMunCents : undefined, cbsCents: totals.ibsCbs?.cbsCents,
        stBaseCents: positive(totals.stBaseCents), stCents: positive(totals.stCents), ipiCents: positive(totals.ipiCents),
      }),
    },
    payments: view.payments.map((payment) => ({
      method: payment.tPag, amountCents: payment.valorCents, indicator: payment.indPag, ...(payment.xPag ? { description: payment.xPag } : {}),
      ...(payment.card ? { integration: '2' as const } : {}),
    })),
    ...(view.additionalInfo ? { additionalInfo: view.additionalInfo } : {}),
  };
  if (recipient) {
    if (recipient.documentKind === 'estrangeiro' && recipient.document === '') {
      unsupported('identificacao.destinatario.nif', 'Destinatário no exterior sem NIF: a Focus pede o id_estrangeiro_destinatario (5 a 20 caracteres). Emita pelo '
        + 'emissor fiscal ou informe o NIF no cadastro do cliente.');
    }
    input.recipient = {
      document: { type: recipient.documentKind, value: recipient.document }, name: recipient.name, stateRegistrationIndicator: Number(recipient.indIEDest) as 1 | 2 | 9,
      ...(recipient.stateRegistration ? { stateRegistration: recipient.stateRegistration } : {}),
      ...(recipient.email ? { email: recipient.email } : {}),
      ...(recipient.address ? { address: await addressOf(recipient.address, ctx, 'identificacao.destinatario.endereco') } : {}),
    };
  }
  return input;
}
