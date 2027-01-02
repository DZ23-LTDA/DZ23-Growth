/**
 * NFS-e Nacional e NFS-e municipal → `documento` do envelope v2 do open_notas_br (ONB-120 e ONB-132: filhos de infDPS da
 * DPS v1.02 com `_cents`/`_ppm`; o driver municipal traduz para o leiaute da prefeitura). As DECISÕES estão em
 * `translation/nfse-view.ts`; aqui só a tabela "visão → tag" (XSD `tiposComplexos_v1.02.xsd`). Função pura.
 *
 *   emitente (prest): CNPJ, IM, xNome, end{endNac{cMun, CEP}, xLgr, nro, xCpl, xBairro}, regTrib{opSimpNac, regApTribSN, regEspTrib}
 *   documento: cMun (só municipal: escolhe o driver, ONB-130), cLocEmi, dCompet, tpEmit 1 (prestador)
 *     serv{locPrest{cLocPrestacao}, cServ{cTribNac, cTribMun, cNBS, xDescServ}}
 *     toma{CNPJ|CPF, IM, xNome, end{endNac{cMun, CEP}, xLgr, nro, xCpl, xBairro}, email}
 *     valores{vServPrest{vServ_cents}, vDescCondIncond{vDescIncond_cents},
 *       trib{tribMun{tribISSQN, tpRetISSQN, pAliq_ppm}, tribFed{piscofins{CST, vBCPisCofins_cents, pAliqPis_ppm, pAliqCofins_ppm,
 *       vPis_cents, vCofins_cents, tpRetPisCofins}, vRetCP_cents, vRetIRRF_cents, vRetCSLL_cents}, totTrib{vTotTrib{vTotTribFed_cents,
 *       vTotTribEst_cents, vTotTribMun_cents} | indTotTrib 0}}}
 *     IBSCBS{indFinal, cIndOp, valores{trib{CST, cClassTrib}}}
 *   conferencia_dz23 (não vai ao emissor): vBC_cents e vISSQN_cents que o DZ23 calculou (ONB-014)
 * Número e série da DPS: do emissor (ONB-023). `tpAmb` vai pelo `ambiente` do envelope; `verAplic` é do emissor.
 */
import { missing } from '../../../translation/dz23-document.js';

import type { NfseAddressView, NfseForeignAddressView, NfseView } from '../../../translation/nfse-view.js';

type Json = Record<string, unknown>;

function compact(value: Json): Json {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null && item !== undefined && item !== ''));
}

function address(view: NfseAddressView | null): Json | undefined {
  if (!view) return undefined;
  return compact({ endNac: { cMun: view.cityIbge, CEP: view.zip }, xLgr: view.street, nro: view.number, xCpl: view.complement, xBairro: view.district });
}

/** ONB-T16: TCInfoPessoa (choice CNPJ | CPF | NIF | cNaoNIF). */
const TAKER_DOCUMENT_TAG = { cnpj: 'CNPJ', cpf: 'CPF', nif: 'NIF', sem_nif: 'cNaoNIF' } as const;

/** ONB-T16: TCEndereco com endExt (TCEnderExt: cPais ISO, cEndPost, xCidade, xEstProvReg) + logradouro, número e bairro. */
function foreignAddress(view: NfseForeignAddressView): Json {
  return compact({
    endExt: { cPais: view.countryIso, cEndPost: view.postalCode, xCidade: view.city, xEstProvReg: view.region },
    xLgr: view.street, nro: view.number, xCpl: view.complement, xBairro: view.district,
  });
}

/**
 * Tributos aproximados (Lei 12.741/2012). Sem tabela vigente, `indTotTrib` 0 ("não informado") só cabe ao MEI: a SEFIN o recusa da ME/EPP (E0712) e
 * do não optante (E0713). Nos dois o grupo não vai, e quem decide como preencher é o emissor.
 */
function totTrib(view: NfseView): Json | undefined {
  const approximate = view.values.approximateTaxes;
  if (approximate) {
    return { vTotTrib: { vTotTribFed_cents: approximate.federalCents, vTotTribEst_cents: approximate.stateCents, vTotTribMun_cents: approximate.cityCents } };
  }
  return view.emitter.opSimpNac === '2' ? { indTotTrib: '0' } : undefined;
}

/** Visão da NFS-e → `{ emitente, documento, conferencia_dz23 }` do envelope v2. */
export function renderNfseForOpenNotas(view: NfseView): { emitente: Json; documento: Json; conferencia_dz23: Record<string, number> } {
  // ONB-120: o código do serviço vem do DZ23 (o open_notas_br não escolhe nada).
  const cTribNac = view.service.cTribNac;
  if (!cTribNac || !/^\d{6}$/u.test(cTribNac)) {
    missing('itens[0].codigoTributacaoNacional', 'Falta o código de tributação nacional do serviço (cTribNac, 6 dígitos da Lista de Serviços Nacional — '
      + 'Anexo B da NFS-e Nacional) no cadastro do serviço. Abra o serviço em Produtos e serviços e escolha o código do item da LC 116 (o DZ23 sugere '
      + 'quando o item tem um código só); depois emita de novo.');
  }
  if (!view.service.nbs || !/^\d{9}$/u.test(view.service.nbs)) {
    missing('itens[0].nbs', 'Falta o código NBS (9 dígitos) no cadastro do serviço, exigido pelo contrato do emissor (ONB-120). Complete o serviço.');
  }
  const emitente = compact({
    CNPJ: view.emitter.cnpj, IM: view.emitter.municipalRegistration, xNome: view.emitter.name, end: address(view.emitter.address),
    regTrib: compact({ opSimpNac: view.emitter.opSimpNac, regApTribSN: view.emitter.regApTribSN, regEspTrib: view.emitter.regEspTrib }),
  });
  const taker = view.taker;
  const values = view.values;
  const tribFed = compact({
    piscofins: values.pisCofins ? {
      CST: values.pisCofins.cst, vBCPisCofins_cents: values.pisCofins.baseCents, pAliqPis_ppm: values.pisCofins.pisRatePpm,
      pAliqCofins_ppm: values.pisCofins.cofinsRatePpm, vPis_cents: values.pisCofins.pisCents, vCofins_cents: values.pisCofins.cofinsCents,
      tpRetPisCofins: values.retPisCofins,
    } : undefined,
    vRetCP_cents: values.withheld.inssCents || undefined,
    vRetIRRF_cents: values.withheld.irrfCents || undefined,
    // Apesar do nome, a tag leva a soma das contribuições retidas (PIS, COFINS e CSLL) que `tpRetPisCofins` indica (Anexo I v1.02, E0724).
    vRetCSLL_cents: (values.withheld.pisCents + values.withheld.cofinsCents + values.withheld.csllCents) || undefined,
  });
  const documento = compact({
    cMun: view.model === 'nfse' ? view.emitterCityIbge : undefined,
    cLocEmi: view.emitterCityIbge,
    dCompet: view.competence,
    tpEmit: '1',
    serv: {
      locPrest: { cLocPrestacao: view.serviceCityIbge },
      cServ: compact({ cTribNac, cTribMun: view.service.cTribMun, cNBS: view.service.nbs, xDescServ: view.service.description }),
    },
    toma: compact({
      [TAKER_DOCUMENT_TAG[taker.documentKind]]: taker.document, IM: taker.municipalRegistration, xNome: taker.name,
      end: taker.foreignAddress ? foreignAddress(taker.foreignAddress) : address(taker.address),
      email: taker.email,
    }),
    valores: compact({
      vServPrest: { vServ_cents: values.grossCents },
      vDescCondIncond: values.discountCents > 0 ? { vDescIncond_cents: values.discountCents } : undefined,
      trib: compact({
        tribMun: compact({ tribISSQN: '1', tpRetISSQN: values.iss.withheld ? '2' : '1', pAliq_ppm: values.iss.charged ? values.iss.ratePpm : undefined }),
        tribFed: Object.keys(tribFed).length > 0 ? tribFed : undefined,
        totTrib: totTrib(view),
      }),
    }),
    IBSCBS: view.ibsCbs ? compact({
      indFinal: view.ibsCbs.indFinal, cIndOp: view.ibsCbs.cIndOp, valores: { trib: { CST: view.ibsCbs.cst, cClassTrib: view.ibsCbs.cClassTrib } },
    }) : undefined,
  });
  return { emitente, documento, conferencia_dz23: { ...view.conference } };
}
