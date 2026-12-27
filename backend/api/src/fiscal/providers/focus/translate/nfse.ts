/**
 * NFS-e municipal → entrada do mapeador da Focus (`FocusNfseDocumentInput`; o corpo sai de `toFocusPayload`). As
 * DECISÕES estão em `translation/nfse-view.ts`; aqui a tabela "visão → campo da Focus"
 * (`evidencias/F04/K1/fontes/focus-doc-api/reference_emitir_nfse.md`, NFSeRequest, Prestador, Tomador, Endereco, Servico):
 *
 *   data_emissao ← dhEmi · natureza_operacao ← 1 (tributação no município) quando o ISS é do município do prestador, 2 fora
 *   optante_simples_nacional ← regime · regime_especial_tributacao ← 5 (MEI) / 6 (ME/EPP do Simples); demais sem o campo
 *   prestador{cnpj, inscricao_municipal, codigo_municipio} · tomador{cnpj|cpf, razao_social, email, inscricao_municipal,
 *   endereco{logradouro, numero, complemento, bairro, codigo_municipio, uf, cep}}
 *   servico{valor_servicos, desconto_incondicionado, iss_retido, valor_iss (cobrado), valor_iss_retido, base_calculo,
 *   aliquota, item_lista_servico (LC 116, 4 dígitos), codigo_tributario_municipio, discriminacao, codigo_municipio (local
 *   da prestação), valor_pis/valor_cofins/valor_csll/valor_ir/valor_inss = RETENÇÕES do tomador (campos de valores da
 *   NFS-e ABRASF)}
 * A NFS-e Nacional pela Focus (`/v2/nfsen`) exige série e número da DPS, que no DZ23 são do emissor (ONB-023): recusa.
 */
import { missing, unsupported } from '../../translation/dz23-document.js';

import type { FocusNfseDocumentInput } from '../focus-payload.mapper.js';
import type { NfseView } from '../../translation/nfse-view.js';

const positive = (value: number): number | undefined => (value > 0 ? value : undefined);

/** NFS-e Nacional pela Focus: `serie_dps` e `numero_dps` são obrigatórios na tabela da Focus e o DZ23 não numera (ONB-023). */
export function refuseFocusNfseNacional(): never {
  return unsupported('numero_dps', 'A NFS-e Nacional pela Focus NFe exige a série e o número da DPS, e no DZ23 a numeração é do emissor (contrato ONB-023). '
    + 'Emita a NFS-e Nacional pelo emissor do DZ23.');
}

/** Visão da NFS-e municipal → `FocusNfseDocumentInput`. */
export function focusNfseInputOf(view: NfseView): FocusNfseDocumentInput {
  if (view.model !== 'nfse') refuseFocusNfseNacional();
  const municipalRegistration = view.emitter.municipalRegistration;
  if (!municipalRegistration) {
    missing('identificacao.emitente.inscricaoMunicipal', 'A NFS-e pela Focus exige a inscrição municipal do prestador. Informe a IM do estabelecimento em '
      + 'Configurações fiscais.');
  }
  const taker = view.taker;
  // ONB-T16: a documentação da NFS-e da Focus (Tomador: cpf | cnpj) não mostra o tomador no exterior (NIF, endereço fora do Brasil).
  if (taker.documentKind !== 'cnpj' && taker.documentKind !== 'cpf') {
    unsupported('identificacao.destinatario.nif', 'Tomador no exterior: a NFS-e pela Focus não tem campo documentado para o NIF nem para o endereço fora do Brasil. '
      + 'Emita pelo emissor do DZ23 (NFS-e Nacional).');
  }
  const values = view.values;
  const iss = values.iss;
  const service: FocusNfseDocumentInput['service'] = {
    amountCents: values.grossCents,
    issWithheld: iss.withheld,
    listItem: view.service.lc116,
    description: view.service.description,
    cityCode: view.serviceCityIbge,
    issBaseCents: iss.baseCents,
    ...(iss.charged ? { issRatePpm: iss.ratePpm } : {}),
    ...(iss.charged && !iss.withheld ? { issCents: iss.valueCents } : {}),
    ...(iss.withheld ? { issWithheldCents: iss.valueCents } : {}),
    ...(values.discountCents > 0 ? { unconditionalDiscountCents: values.discountCents } : {}),
    ...(view.service.cTribMun ? { municipalTaxCode: view.service.cTribMun } : {}),
  };
  const retained = {
    pisCents: positive(values.withheld.pisCents), cofinsCents: positive(values.withheld.cofinsCents), csllCents: positive(values.withheld.csllCents),
    irCents: positive(values.withheld.irrfCents), inssCents: positive(values.withheld.inssCents),
  };
  for (const [key, value] of Object.entries(retained)) if (value !== undefined) (service as Record<string, unknown>)[key] = value;
  return {
    kind: 'nfse',
    issuedAt: view.dhEmi,
    operationNature: view.serviceCityIbge === view.emitterCityIbge ? '1' : '2',
    simplesNacional: view.emitter.simplesNacional,
    ...(view.emitter.mei ? { specialRegime: '5' as const } : view.emitter.simplesNacional ? { specialRegime: '6' as const } : {}),
    provider: { cnpj: view.emitter.cnpj, municipalRegistration, cityCode: view.emitterCityIbge },
    taker: {
      document: { type: taker.documentKind, value: taker.document }, name: taker.name,
      ...(taker.email ? { email: taker.email } : {}),
      ...(taker.municipalRegistration ? { municipalRegistration: taker.municipalRegistration } : {}),
      ...(taker.address ? { address: {
        street: taker.address.street, number: taker.address.number, ...(taker.address.complement ? { complement: taker.address.complement } : {}),
        district: taker.address.district, cityCode: taker.address.cityIbge, ...(taker.address.uf ? { uf: taker.address.uf } : {}), zip: taker.address.zip,
      } } : {}),
    },
    service,
  };
}
