/**
 * NFS-e (municipal e Nacional): do `dz23-documento-fiscal/1` para uma VISÃO NORMALIZADA do serviço, que os emissores só
 * "desenham" (DPS v1.02 no open_notas_br — `open-notas/v2/translate/nfse.ts`; corpo próprio da Focus para a NFS-e
 * municipal — `focus/translate/nfse.ts`). Fontes: DPS v1.02 (XSD `tiposComplexos_v1.02.xsd` e Anexo I,
 * `evidencias/F04/K1/fontes/nfse-esquemas-xsd-v1.02`, `nfse-anexo-i-dps-v1.02`).
 *
 * Tabela das decisões (campo ← documento do DZ23):
 *   competência (dCompet) ← dataFato · local de emissão (cLocEmi) ← município do estabelecimento · local da prestação
 *   (cLocPrestacao) ← cabecalho.municipioIssIbge, senão o do estabelecimento (LC 116, art. 3º, caput — a mesma regra do motor)
 *   serviço: um por DPS (TCServ tem um cServ só) — os itens têm de ter o mesmo código (LC 116, cTribNac, NBS), a mesma
 *   alíquota e a mesma retenção do ISS; a descrição junta as descrições dos itens
 *   cTribNac ← item.codigoTributacaoNacional (cadastro do serviço, tabela oficial `ctribnac` — Anexo B; falta → recusa)
 *   cTribMun ← operacao.codigoTributacaoMunicipal · cNBS ← item.nbs · item da LC 116 ← item.lc116
 *   vServ ← Σ valor bruto · vDescIncond ← Σ (desconto do item + desconto rateado) · vServ − vDescIncond = total do motor
 *   ISS: tribISSQN 1 (operação tributável: só com linha `iss`); tpRetISSQN 1 não retido / 2 retido pelo tomador; pAliq só
 *   quando o ISS é cobrado nesta nota (não só destacado, caso do Simples sem retenção)
 *   PIS/COFINS próprios ← linhas `pis`/`cofins` (CST 01/02); retenções ← linhas `pis_retido`, `cofins_retido`, `csll`,
 *   `irrf`, `inss` (vRetCP = INSS); tpRetPisCofins pela combinação retida (TSTipoRetPISCofins 0..9)
 *   regime do prestador: Simples ME/EPP → opSimpNac 3 (regApTribSN 1; excesso de sublimite 2); MEI → 2; demais → 1;
 *   regEspTrib 0 (o perfil fiscal do DZ23 não tem regime especial de tributação)
 *   IBS/CBS da DPS ← item.reforma (CST e cClassTrib), indFinal ← destinatario.consumidorFinal, cIndOp ← item.indOp
 *   conferência (ONB-014): vBC = Σ base do ISS e vISSQN = Σ ISS cobrado (o emissor devolve o que a SEFIN apurou)
 * Recusas: sem tomador identificado; tomador no exterior sem NIF (nem o motivo) ou sem o endereço completo (ONB-T16); ISS não tributável (imunidade,
 * exportação, não incidência) sem campo no documento; despesas acessórias rateadas no serviço (a DPS não tem o campo).
 */
import {
  approximateTotalOf,
  identificationOf,
  invalidDocument,
  linesOf,
  missing,
  optionalText,
  requireText,
  unsupported,
  type Dz23Address,
  type Dz23FiscalDocument,
  type Dz23Item,
} from './dz23-document.js';

export interface NfseAddressView {
  street: string;
  number: string;
  complement: string | null;
  district: string;
  cityIbge: string;
  uf: string | null;
  zip: string;
}

/** ONB-T16: endereço do tomador no exterior (DPS v1.01, TCEnderExt: cPais ISO 3166 alfa-2, cEndPost, xCidade, xEstProvReg). */
export interface NfseForeignAddressView {
  countryIso: string;
  postalCode: string;
  city: string;
  region: string;
  street: string;
  number: string;
  complement: string | null;
  district: string;
}

export interface NfseView {
  model: 'nfse' | 'nfse_nacional';
  dhEmi: string;
  competence: string;
  emitterCityIbge: string;
  serviceCityIbge: string;
  emitter: {
    cnpj: string; name: string; municipalRegistration: string | null; address: NfseAddressView | null;
    opSimpNac: '1' | '2' | '3'; regApTribSN: '1' | '2' | null; regEspTrib: '0'; simplesNacional: boolean; mei: boolean;
  };
  /**
   * ONB-T16: `nif` = NIF do tomador no exterior; `sem_nif` = `document` é o motivo (cNaoNIF 0, 1 ou 2). No exterior o endereço vai
   * em `foreignAddress` (TCEnderExt) e `address` fica nulo.
   */
  taker: {
    documentKind: 'cnpj' | 'cpf' | 'nif' | 'sem_nif'; document: string; name: string; email: string | null; municipalRegistration: string | null;
    address: NfseAddressView | null; foreignAddress: NfseForeignAddressView | null;
  };
  service: { lc116: string; cTribNac: string | null; cTribMun: string | null; nbs: string | null; description: string; indOp: string | null };
  values: {
    grossCents: number;
    discountCents: number;
    iss: { withheld: boolean; charged: boolean; ratePpm: number; baseCents: number; valueCents: number };
    pisCofins: null | { cst: string; baseCents: number; pisRatePpm: number; cofinsRatePpm: number; pisCents: number; cofinsCents: number };
    withheld: { pisCents: number; cofinsCents: number; csllCents: number; irrfCents: number; inssCents: number };
    retPisCofins: '0' | '3' | '4' | '5' | '6' | '7' | '8' | '9';
    /** Lei 12.741/2012 (`vTotTrib`); `null` = sem tabela vigente. */
    approximateTaxes: { federalCents: number; stateCents: number; cityCents: number } | null;
  };
  ibsCbs: null | { cst: string; cClassTrib: string; indFinal: '0' | '1'; cIndOp: string | null };
  conference: Record<string, number>;
}

const same = <T>(values: readonly T[], field: string, what: string): T => {
  const first = values[0]!;
  if (values.some((value) => JSON.stringify(value) !== JSON.stringify(first))) {
    unsupported(field, `A DPS leva um serviço só: os itens desta nota têm ${what} diferentes. Emita uma nota por serviço.`);
  }
  return first;
};

function addressOf(address: Dz23Address | null): NfseAddressView | null {
  if (!address || address.pais !== 'BR') return null;
  const zip = address.cep?.replace(/\D/gu, '') ?? '';
  if (!address.logradouro || !address.numero || !address.bairro || !address.municipioIbge || !/^\d{7}$/u.test(address.municipioIbge) || zip.length !== 8) return null;
  return {
    street: address.logradouro.trim().slice(0, 255), number: address.numero.trim().slice(0, 60), complement: optionalText(address.complemento, 156) ?? null,
    district: address.bairro.trim().slice(0, 60), cityIbge: address.municipioIbge, uf: address.uf, zip,
  };
}

/**
 * ONB-T16: tomador no exterior (DPS v1.01, TCInfoPessoa): NIF do cadastro OU o motivo de não ter (cNaoNIF); endereço TCEnderExt
 * com o país ISO 3166 alfa-2 do cadastro (o mesmo código da DPS), o código postal, a cidade e o estado/província/região.
 */
function foreignTakerOf(party: NonNullable<ReturnType<typeof identificationOf>['destinatario']>): { kind: 'nif' | 'sem_nif'; document: string; address: NfseForeignAddressView } {
  const field = 'identificacao.destinatario';
  const nif = optionalText(party.nif ?? null, 40) ?? null;
  if (nif === null && !party.motivoSemNif) {
    missing(`${field}.nif`, 'Tomador no exterior: falta o NIF (identificação fiscal do país dele) ou o motivo de não ter. Complete o cadastro do cliente.');
  }
  const address = party.endereco;
  if (!address || !/^[A-Z]{2}$/u.test(address.pais) || address.pais === 'BR') {
    missing(`${field}.endereco.pais`, 'Tomador no exterior: falta o endereço com o país (código de 2 letras). Complete o cadastro do cliente.');
  }
  const need = (value: string | null | undefined, key: string, what: string): string =>
    requireText(value, `${field}.endereco.${key}`, `Tomador no exterior: falta ${what} do endereço. Complete o cadastro do cliente.`);
  return {
    kind: nif !== null ? 'nif' : 'sem_nif',
    document: nif ?? party.motivoSemNif!,
    address: {
      countryIso: address.pais, postalCode: need(address.cep, 'cep', 'o código postal').slice(0, 11), city: need(address.cidade, 'cidade', 'a cidade').slice(0, 60),
      region: need(address.uf, 'uf', 'o estado, província ou região').slice(0, 60), street: need(address.logradouro, 'logradouro', 'o logradouro').slice(0, 255),
      number: need(address.numero, 'numero', 'o número').slice(0, 60), complement: optionalText(address.complemento, 156) ?? null,
      district: need(address.bairro, 'bairro', 'o bairro (ou região)').slice(0, 60),
    },
  };
}

/** Código combinado de retenção de PIS/COFINS/CSLL (XSD v1.02, TSTipoRetPISCofins). */
function retentionCode(pis: boolean, cofins: boolean, csll: boolean): NfseView['values']['retPisCofins'] {
  if (pis && cofins) return csll ? '3' : '4';
  if (pis) return csll ? '9' : '5';
  if (cofins) return csll ? '7' : '6';
  return csll ? '8' : '0';
}

const sumOf = (items: readonly Dz23Item[], kind: string) => items.reduce((acc, item) => acc + linesOf(item, kind).reduce((sum, line) => sum + line.valorCents, 0), 0);

/** Documento do DZ23 → visão normalizada da NFS-e. Lança `FiscalTranslationError` (nunca visão incompleta). */
export function nfseViewOf(doc: Dz23FiscalDocument, model: 'nfse' | 'nfse_nacional'): NfseView {
  const identification = identificationOf(doc);
  const party = identification.destinatario;
  if (!party) missing('identificacao.destinatario', 'A NFS-e precisa do tomador identificado (CPF ou CNPJ). Escolha o cliente e emita de novo.');
  const foreign = doc.destinatario.tipo === 'exterior' && !party.documento ? foreignTakerOf(party) : null;
  if (!party.documento && !foreign) missing('identificacao.destinatario.documento', 'Falta o CPF ou CNPJ do tomador. Complete o cadastro do cliente.');
  const items = doc.itens;
  items.forEach((item, index) => {
    if (item.rateio.freteCents > 0 || item.rateio.seguroCents > 0 || item.rateio.outrasCents > 0) {
      unsupported(`itens[${index}].rateio`, 'Frete, seguro ou outras despesas rateadas no serviço: a DPS não tem campo para despesas acessórias. Tire as '
        + 'despesas da venda de serviço ou fale com o contador.');
    }
    if (linesOf(item, 'iss').length !== 1) {
      unsupported(`itens[${index}].impostos.iss`, 'Serviço sem ISS tributável (imunidade, exportação ou não incidência) ainda não vai no documento do DZ23.');
    }
  });
  const issLines = items.map((item) => linesOf(item, 'iss')[0]!);
  const lc116 = same(items.map((item) => item.lc116), 'itens', 'itens da LC 116');
  if (!lc116 || !/^\d{4}$/u.test(lc116)) missing('itens[0].lc116', 'Falta o item da lista de serviços (LC 116) no cadastro do serviço. Complete o serviço.');
  const cTribNac = same(items.map((item) => item.codigoTributacaoNacional ?? null), 'itens', 'códigos de tributação nacional');
  const nbs = same(items.map((item) => item.nbs), 'itens', 'códigos NBS');
  const reform = same(items.map((item) => item.reforma ?? null), 'itens', 'classificações do IBS/CBS');
  const indOp = same(items.map((item) => item.indOp), 'itens', 'indicadores de operação');
  const withheld = same(issLines.map((line) => line.retido), 'itens', 'retenções do ISS');
  const charged = same(issLines.map((line) => !line.informativo || line.retido), 'itens', 'formas de cobrança do ISS');
  const issRate = same(issLines.map((line) => line.aliquotaPpm), 'itens', 'alíquotas do ISS');

  const grossCents = items.reduce((acc, item) => acc + item.valorBrutoCents, 0);
  const discountCents = items.reduce((acc, item) => acc + item.descontoCents + item.rateio.descontoCents, 0);
  if (grossCents - discountCents !== doc.totais.documentoCents) {
    invalidDocument('totais.documentoCents', 'O total do serviço (valor menos descontos) difere do total calculado pelo motor. Abra a prévia e emita de novo.');
  }
  const pisLines = items.flatMap((item) => linesOf(item, 'pis'));
  const cofinsLines = items.flatMap((item) => linesOf(item, 'cofins'));
  let pisCofins: NfseView['values']['pisCofins'] = null;
  if (pisLines.length > 0 || cofinsLines.length > 0) {
    if (pisLines.length !== items.length || cofinsLines.length !== items.length) invalidDocument('itens', 'PIS e COFINS calculados só em parte dos itens.');
    const cst = same([...pisLines, ...cofinsLines].map((line) => line.cst), 'itens', 'CSTs de PIS/COFINS');
    if (cst !== '01' && cst !== '02') invalidDocument('itens', 'CST de PIS/COFINS com valor fora de 01/02.');
    pisCofins = {
      cst, baseCents: pisLines.reduce((acc, line) => acc + line.baseCents, 0),
      pisRatePpm: same(pisLines.map((line) => line.aliquotaPpm), 'itens', 'alíquotas de PIS'),
      cofinsRatePpm: same(cofinsLines.map((line) => line.aliquotaPpm), 'itens', 'alíquotas de COFINS'),
      pisCents: pisLines.reduce((acc, line) => acc + line.valorCents, 0), cofinsCents: cofinsLines.reduce((acc, line) => acc + line.valorCents, 0),
    };
  }
  const retained = {
    pisCents: sumOf(items, 'pis_retido'), cofinsCents: sumOf(items, 'cofins_retido'), csllCents: sumOf(items, 'csll'), irrfCents: sumOf(items, 'irrf'),
    inssCents: sumOf(items, 'inss'),
  };
  const emitter = identification.emitente;
  const regime = doc.estabelecimento.regime;
  const simples = regime === 'simples_nacional' || regime === 'simples_excesso_sublimite';
  const issBase = issLines.reduce((acc, line) => acc + line.baseCents, 0);
  const issValue = issLines.reduce((acc, line) => acc + line.valorCents, 0);
  const description = items.map((item) => item.descricao.trim()).filter((text) => text !== '').join('; ');
  return {
    model,
    dhEmi: identification.dhEmi,
    competence: doc.dataFato,
    emitterCityIbge: doc.estabelecimento.municipioIbge,
    serviceCityIbge: doc.cabecalho.municipioIssIbge ?? doc.estabelecimento.municipioIbge,
    emitter: {
      cnpj: requireText(emitter.cnpj, 'identificacao.emitente.cnpj', 'Falta o CNPJ do estabelecimento prestador.'),
      name: requireText(emitter.nome, 'identificacao.emitente.nome', 'Falta o nome do estabelecimento prestador.').slice(0, 300),
      municipalRegistration: optionalText(emitter.inscricaoMunicipal, 15) ?? null,
      address: addressOf(emitter.endereco),
      opSimpNac: simples ? '3' : regime === 'mei' ? '2' : '1',
      regApTribSN: regime === 'simples_nacional' ? '1' : regime === 'simples_excesso_sublimite' ? '2' : null,
      regEspTrib: '0',
      simplesNacional: simples || regime === 'mei',
      mei: regime === 'mei',
    },
    taker: {
      ...(foreign ? { documentKind: foreign.kind, document: foreign.document } : { documentKind: party.documento!.tipo, document: party.documento!.valor }),
      foreignAddress: foreign?.address ?? null,
      name: requireText(party.nome, 'identificacao.destinatario.nome', 'Falta o nome do tomador.').slice(0, 300),
      email: optionalText(party.email, 80) ?? null, municipalRegistration: optionalText(party.inscricaoMunicipal, 15) ?? null,
      address: foreign ? null : addressOf(party.endereco),
    },
    service: {
      lc116,
      cTribNac,
      cTribMun: optionalText(doc.operacao.codigoTributacaoMunicipal, 20) ?? null,
      nbs,
      description: requireText(description, 'itens[0].descricao', 'Falta a descrição do serviço.').slice(0, 2000),
      indOp,
    },
    values: {
      grossCents,
      discountCents,
      iss: { withheld, charged, ratePpm: issRate, baseCents: issBase, valueCents: issValue },
      pisCofins,
      withheld: retained,
      retPisCofins: retentionCode(retained.pisCents > 0, retained.cofinsCents > 0, retained.csllCents > 0),
      approximateTaxes: approximateTotalOf(doc),
    },
    ibsCbs: reform ? { cst: reform.cst, cClassTrib: reform.cClassTrib, indFinal: doc.destinatario.consumidorFinal ? '1' : '0', cIndOp: indOp } : null,
    conference: { vBC_cents: issBase, ...(charged ? { vISSQN_cents: issValue } : {}) },
  };
}
