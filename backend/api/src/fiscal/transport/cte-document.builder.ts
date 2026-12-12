/**
 * F4-M1: monta o documento do CT-e (57), CT-e OS (67) e CT-e Simplificado (57, tpCTe 5) para o adaptador v2 do
 * `open_notas_br` (envelope ONB-010 a 015: `{ calculo: { id }, dhEmi, emitente, documento }`).
 *
 * Fonte de cada grupo e tag: MOC CT-e 4.00 Anexo I e o PL CT-e 4.00 (schemas da NT 2026.004 RTC v1.01,
 * `evidencias/F04/K2/fontes/cte-schemas-nt-2026-004-v1.01`): `cteTiposBasico_v4.00.xsd` (TCTe, TCTeOS, TCTeSimp) e
 * `cteModalRodoviario*_v4.00.xsd`. CT-e Simplificado: NT CT-e 2024.002 v1.05 (`toma` 0–4, `det` 1–999, `total`).
 * Nomes = tag oficial + sufixo de unidade (ONB-012): dinheiro `_cents`, alíquota `_ppm`, quantidade `_dec`.
 *
 * - O IMPOSTO vem SÓ do cálculo (`CteTaxCalculation`, porta da M2): o builder nunca lê alíquota, base ou valor de tributo
 *   da prestação. ICMS no grupo do leiaute que o cálculo escolheu (ICMS00, ICMS20, ICMS45, ICMS60, ICMS90, ICMSOutraUF,
 *   ICMSSN); IBS/CBS no grupo IBSCBS (NT CT-e 2025.001 v1.14b) — no simplificado, por entrega (`det/IBSCBS`).
 * - O que é do emissor fica fora: número, código numérico, DV, ambiente (`tpAmb` vem do envelope), série (padrão do
 *   emissor por CNPJ e modelo, ONB-023), nomes de município (tabela IBGE do emissor) e o RNTRC (credencial cifrada no
 *   `open_notas_br`, ONB-073: o grupo `rodo` vai vazio e o emissor preenche).
 * - Confere de novo, antes de enviar, o que a prestação já conferiu: componentes = valor da prestação [decisão DZ23],
 *   valor a receber ≤ valor da prestação (Anexo I G047), CT-e OS sem carga e sem documentos.
 * Função pura: sem relógio (o `dhEmi` vem pronto do compositor), sem rede.
 */
import { UF_IBGE, TRANSPORT_MODEL_BY_KIND, TransportServiceError } from './transport-service.types.js';

import type { FiscalOriginSnapshot } from '../issuance/fiscal-document.types.js';
import type { ProviderDocument } from '../providers/fiscal-provider.port.js';
import type { TaxCalculationSnapshotInput } from '../tax-engine/calculation.repository.js';
import type { TransportCarrierSettings, TransportEmitterSnapshot, TransportPartySnapshot } from './transport-service.repository.js';
import type { TransportDocumentType, TransportService, TransportProblem } from './transport-service.types.js';

/** Versão do leiaute que o builder segue (PL CT-e 4.00 com a NT 2026.004 RTC v1.01). */
export const CTE_LAYOUT_VERSION = '4.00';
export const CTE_PROCESS_VERSION = 'DZ23-F4-M1';

/** Corpo da origem 'prestacao_transporte' (lido no servidor pelo `cteOriginReader`). */
export interface CteOriginPayload {
  service: Omit<TransportService, 'status'>;
  parties: Record<string, TransportPartySnapshot>;
  emitter: TransportEmitterSnapshot;
  carrier: TransportCarrierSettings;
}

/**
 * Resultado do cálculo do transporte (porta da M2). Os grupos vêm prontos em tag + unidade; o builder só os coloca no
 * lugar do leiaute.
 */
export interface CteTaxCalculation {
  /** Snapshot do motor (C1): o id do cálculo sai dele (`taxCalculationId`). */
  calculation: TaxCalculationSnapshotInput;
  /** Id do snapshot (o mesmo que a D4 grava). */
  calculationId: string;
  /** Hash da prévia mostrada na tela (regra 6). */
  previewHash: string;
  /** Data e hora de emissão com fuso do estabelecimento (ISO 8601). */
  dhEmi: string;
  /** CRT do emitente pelo perfil fiscal (C2): 1 Simples, 2 Simples excesso, 3 normal, 4 MEI. */
  emitterCrt: '1' | '2' | '3' | '4';
  /** Grupo `imp/ICMS` com UM filho (ICMS00, ICMS20, ICMS45, ICMS60, ICMS90, ICMSOutraUF ou ICMSSN). */
  icms: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** `imp/ICMSUFFim` (partilha com a UF de término), quando a regra mandar. */
  icmsUfFim?: Readonly<Record<string, unknown>> | null;
  /** `imp/IBSCBS` (CT-e e CT-e OS). */
  ibsCbs?: Readonly<Record<string, unknown>> | null;
  /** `det/IBSCBS` por entrega do simplificado (mesma ordem das entregas). */
  deliveriesIbsCbs?: ReadonlyArray<Readonly<Record<string, unknown>> | null>;
  /** `total/IBSCBSTot` do simplificado. */
  ibsCbsTotals?: Readonly<Record<string, unknown>> | null;
  /** `vTotTrib` (Lei 12.741/2012), quando o cálculo informar. */
  totTribCents?: number | null;
  /** `vTotDFe` (vTPrest + IBS + CBS), quando o cálculo informar. */
  totDFeCents?: number | null;
  /** Totais do documento para a D4 (documento, retido, líquido esperado). */
  totals: { documentCents: number; withheldCents: number; expectedNetCents: number };
}

const invalid = (problems: TransportProblem[]) => new TransportServiceError('FISCAL_TRANSPORT_INVALID',
  `O CT-e não pode ser montado: ${problems.map((item) => `${item.field}: ${item.problem}`).join('; ')}. Corrija e emita de novo; nada foi enviado.`, { problems });

const ROLE_TO_TOMA: Readonly<Record<string, string>> = Object.freeze({ remetente: '0', expedidor: '1', recebedor: '2', destinatario: '3', outro: '4' });
const TP_SERV: Readonly<Record<string, string>> = Object.freeze({
  normal: '0', subcontratacao: '1', redespacho: '2', redespacho_intermediario: '3', vinculado_multimodal: '4',
  transporte_pessoas: '6', transporte_valores: '7', excesso_bagagem: '8',
});
const IND_IE: Readonly<Record<string, string>> = Object.freeze({ contribuinte: '1', isento: '2', nao_contribuinte: '9' });

function readPayload(origin: FiscalOriginSnapshot): CteOriginPayload {
  const payload = origin.payload as Partial<CteOriginPayload>;
  if (origin.kind !== 'prestacao_transporte' || !payload?.service || !payload.parties || !payload.emitter || !payload.carrier) {
    throw invalid([{ field: 'origin', problem: 'a origem não é uma prestação de transporte lida pelo servidor' }]);
  }
  return payload as CteOriginPayload;
}

/** Documento (CNPJ/CPF) do ator; estrangeiro → CNPJ com zeros (Anexo I: "empresa não estabelecida no Brasil"). */
function documentOf(party: TransportPartySnapshot, field: string, out: TransportProblem[]): Record<string, string> {
  if (party.kind === 'estrangeiro') return { CNPJ: '00000000000000' };
  if (party.documentKind === 'cnpj' && party.documentValue) return { CNPJ: party.documentValue };
  if (party.documentKind === 'cpf' && party.documentValue) return { CPF: party.documentValue };
  out.push({ field, problem: `a pessoa ${party.name} está sem CPF/CNPJ no cadastro`, source: 'MOC CT-e 4.00 Anexo I (CNPJ ou CPF do ator)' });
  return {};
}

function addressOf(party: TransportPartySnapshot, field: string, out: TransportProblem[]): Record<string, unknown> {
  const address = party.address;
  if (!address || !address.street || !address.number || !address.district || !address.cityIbge || !address.uf) {
    out.push({ field, problem: `a pessoa ${party.name} está sem endereço completo (logradouro, número, bairro, município IBGE e UF)`,
      source: 'MOC CT-e 4.00 Anexo I (TEndereco)' });
    return {};
  }
  return compact({
    xLgr: address.street, nro: address.number, xCpl: address.complement, xBairro: address.district, cMun: address.cityIbge,
    CEP: address.postalCode, UF: address.uf, ...(address.country && address.country !== 'BR' ? { cPais: address.country } : {}),
  });
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null && item !== undefined && item !== ''));
}

/** Grupo de um ator (rem, exped, receb, dest, toma4/toma) com o endereço na tag do grupo. */
function actorGroup(party: TransportPartySnapshot, addressTag: string, field: string, out: TransportProblem[]): Record<string, unknown> {
  return compact({
    ...documentOf(party, field, out),
    IE: party.stateRegistration,
    xNome: party.name,
    xFant: party.tradeName,
    fone: party.phone ? party.phone.replace(/\D/gu, '') || null : null,
    [addressTag]: addressOf(party, `${field}.${addressTag}`, out),
    email: party.email,
  });
}

function partyFor(payload: CteOriginPayload, role: string): TransportPartySnapshot | null {
  const link = payload.service.parties.find((party) => party.role === role);
  return link ? payload.parties[link.partyId] ?? null : null;
}

function takerParty(payload: CteOriginPayload): TransportPartySnapshot | null {
  const role = payload.service.taker === 'outro' ? 'tomador_outro' : payload.service.taker;
  return partyFor(payload, role);
}

function emitenteOf(emitter: TransportEmitterSnapshot, crt: string, out: TransportProblem[]): Record<string, unknown> {
  if (!emitter.uf || !emitter.cityIbge || !emitter.street || !emitter.number || !emitter.district) {
    out.push({ field: 'emitente', problem: 'o estabelecimento emitente está sem endereço fiscal completo (Configurações fiscais)', source: 'MOC CT-e 4.00 Anexo I (enderEmit)' });
  }
  return compact({
    CNPJ: emitter.cnpj, IE: emitter.stateRegistration, xNome: emitter.name, CRT: crt,
    enderEmit: compact({ xLgr: emitter.street, nro: emitter.number, xCpl: emitter.complement, xBairro: emitter.district, cMun: emitter.cityIbge,
      CEP: emitter.postalCode, UF: emitter.uf }),
  });
}

function assertValues(service: CteOriginPayload['service'], out: TransportProblem[]): void {
  if (service.components.length > 0) {
    const sum = service.components.reduce((total, component) => total + component.valueCents, 0);
    if (sum !== service.serviceValueCents) {
      out.push({ field: 'vPrest.Comp', problem: `os componentes somam ${sum} e vTPrest é ${service.serviceValueCents}`, source: '[decisão DZ23] ONB-013' });
    }
  }
  if (service.receivableCents > service.serviceValueCents) {
    out.push({ field: 'vPrest.vRec', problem: 'valor a receber maior que o valor da prestação', source: 'MOC CT-e 4.00 Anexo I G047 (rejeição 531)' });
  }
}

function idePart(payload: CteOriginPayload, mod: '57' | '67', tpCTe: '0' | '5'): Record<string, unknown> {
  const { service, emitter } = payload;
  return {
    cUF: emitter.uf ? UF_IBGE[emitter.uf] : undefined,
    CFOP: service.cfop,
    natOp: service.operationNature,
    mod,
    tpImp: '1',
    tpEmis: '1',
    tpCTe,
    procEmi: '0',
    verProc: CTE_PROCESS_VERSION,
    cMunEnv: emitter.cityIbge,
    UFEnv: emitter.uf,
    modal: '01',
  };
}

/** Parte do valor a receber de cada entrega, proporcional ao valor da entrega (maior resto) [decisão DZ23]. */
export function allocateReceivable(receivableCents: number, values: readonly number[]): number[] {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (total === 0) return values.map((_, index) => (index === 0 ? receivableCents : 0));
  const exact = values.map((value) => BigInt(receivableCents) * BigInt(value));
  const shares = exact.map((value) => Number(value / BigInt(total)));
  let rest = receivableCents - shares.reduce((sum, value) => sum + value, 0);
  const order = exact.map((value, index) => ({ index, remainder: Number(value % BigInt(total)) }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const { index } of order) {
    if (rest <= 0) break;
    shares[index]! += 1;
    rest -= 1;
  }
  return shares;
}

function impGroup(calc: CteTaxCalculation, withIbsCbs: boolean, out: TransportProblem[]): Record<string, unknown> {
  const names = Object.keys(calc.icms ?? {});
  if (names.length !== 1 || !/^ICMS(00|20|45|60|90|OutraUF|SN)$/u.test(names[0]!)) {
    out.push({ field: 'imp.ICMS', problem: 'o cálculo tem de trazer exatamente um grupo de ICMS do CT-e (ICMS00, 20, 45, 60, 90, OutraUF ou SN)',
      source: 'MOC CT-e 4.00 Anexo I (imp/ICMS, TImp)' });
  }
  return compact({
    ICMS: calc.icms ? JSON.parse(JSON.stringify(calc.icms)) as Record<string, unknown> : null,
    vTotTrib_cents: calc.totTribCents ?? null,
    ICMSUFFim: calc.icmsUfFim ?? null,
    IBSCBS: withIbsCbs ? calc.ibsCbs ?? null : null,
    vTotDFe_cents: withIbsCbs ? calc.totDFeCents ?? null : null,
  });
}

function cargoGroup(service: CteOriginPayload['service']): Record<string, unknown> {
  const cargo = service.cargo!;
  return {
    vCarga_cents: cargo.valueCents,
    proPred: cargo.predominantProduct,
    infQ: cargo.quantities.map((quantity) => ({ cUnid: quantity.unit, tpMed: quantity.type, qCarga_dec: quantity.quantityDec })),
  };
}

function buildCte(payload: CteOriginPayload, calc: CteTaxCalculation, out: TransportProblem[]): Record<string, unknown> {
  const { service } = payload;
  const taker = takerParty(payload);
  const ide: Record<string, unknown> = {
    ...idePart(payload, '57', '0'),
    tpServ: TP_SERV[service.serviceType],
    cMunIni: service.startCityIbge, UFIni: service.startUf, cMunFim: service.endCityIbge, UFFim: service.endUf,
    retira: '1',
    indIEToma: taker ? IND_IE[taker.taxpayer] : undefined,
  };
  if (service.taker === 'outro') {
    ide.toma4 = taker ? { toma: '4', ...actorGroup(taker, 'enderToma', 'toma4', out) } : undefined;
  } else {
    ide.toma3 = { toma: ROLE_TO_TOMA[service.taker] };
  }
  const groups: Record<string, unknown> = {};
  for (const [role, tag, addressTag] of [['remetente', 'rem', 'enderReme'], ['expedidor', 'exped', 'enderExped'], ['recebedor', 'receb', 'enderReceb'],
    ['destinatario', 'dest', 'enderDest']] as const) {
    const party = partyFor(payload, role);
    if (party) groups[tag] = actorGroup(party, addressTag, tag, out);
  }
  if (!service.cargo) out.push({ field: 'infCTeNorm.infCarga', problem: 'carga obrigatória no CT-e', source: 'MOC CT-e 4.00 Anexo I (infCarga 1–1)' });
  return compact({
    ide: compact(ide),
    ...groups,
    vPrest: compact({ vTPrest_cents: service.serviceValueCents, vRec_cents: service.receivableCents,
      Comp: service.components.length > 0 ? service.components.map((component) => ({ xNome: component.name, vComp_cents: component.valueCents })) : null }),
    imp: impGroup(calc, true, out),
    infCTeNorm: compact({
      infCarga: service.cargo ? cargoGroup(service) : null,
      infDoc: service.transportedKeys.length > 0 ? { infNFe: service.transportedKeys.map((chave) => ({ chave })) } : null,
      infModal: { versaoModal: CTE_LAYOUT_VERSION, rodo: {} },
    }),
  });
}

function buildCteOs(payload: CteOriginPayload, calc: CteTaxCalculation, out: TransportProblem[]): Record<string, unknown> {
  const { service } = payload;
  if (service.cargo) out.push({ field: 'infCarga', problem: 'o CT-e OS não aceita infCarga', source: 'MOC CT-e 4.00 Anexo I (leiaute do CT-e OS)' });
  if (service.transportedKeys.length > 0) out.push({ field: 'infDoc', problem: 'o CT-e OS não tem documentos transportados', source: 'MOC CT-e 4.00 Anexo I (leiaute do CT-e OS)' });
  const taker = takerParty(payload);
  if (!taker) out.push({ field: 'toma', problem: 'tomador obrigatório no CT-e OS', source: 'MOC CT-e 4.00 Anexo I (toma)' });
  const tpServ = service.osService ? TP_SERV[service.osService] : undefined;
  return compact({
    ide: compact({
      ...idePart(payload, '67', '0'),
      tpServ,
      indIEToma: taker ? IND_IE[taker.taxpayer] : undefined,
      cMunIni: service.startCityIbge, UFIni: service.startUf, cMunFim: service.endCityIbge, UFFim: service.endUf,
    }),
    toma: taker ? actorGroup(taker, 'enderToma', 'toma', out) : null,
    vPrest: compact({ vTPrest_cents: service.serviceValueCents, vRec_cents: service.receivableCents,
      Comp: service.components.length > 0 ? service.components.map((component) => ({ xNome: component.name, vComp_cents: component.valueCents })) : null }),
    imp: impGroup(calc, true, out),
    infCTeNorm: compact({
      infServico: { xDescServ: service.serviceDescription },
      // Modal obrigatório para pessoas e bagagem (Anexo I, CT-e OS); TAF/registro estadual ficam no cofre do emissor.
      infModal: tpServ === '6' || tpServ === '8' ? { versaoModal: CTE_LAYOUT_VERSION, rodoOS: {} } : null,
    }),
  });
}

function buildCteSimplificado(payload: CteOriginPayload, calc: CteTaxCalculation, out: TransportProblem[]): Record<string, unknown> {
  const { service } = payload;
  const taker = takerParty(payload);
  if (!taker) out.push({ field: 'toma', problem: 'tomador obrigatório no CT-e Simplificado', source: 'NT CT-e 2024.002 v1.05 (toma)' });
  if (!service.cargo) out.push({ field: 'infCarga', problem: 'carga obrigatória no simplificado', source: 'NT CT-e 2024.002 v1.05 (infCarga)' });
  if (service.deliveries.length === 0) out.push({ field: 'det', problem: 'ao menos uma entrega', source: 'NT CT-e 2024.002 v1.05 (det 1–999)' });
  const receivable = allocateReceivable(service.receivableCents, service.deliveries.map((delivery) => delivery.valueCents));
  const det = service.deliveries.map((delivery, index) => compact({
    cMunIni: service.startCityIbge,
    cMunFim: delivery.endCityIbge ?? service.endCityIbge,
    vPrest_cents: delivery.valueCents,
    vRec_cents: receivable[index],
    IBSCBS: calc.deliveriesIbsCbs?.[index] ?? null,
    infNFe: delivery.transportedKeys.map((chNFe) => ({ chNFe })),
  }));
  return compact({
    ide: compact({
      ...idePart(payload, '57', '5'),
      tpServ: TP_SERV[service.serviceType],
      UFIni: service.startUf, UFFim: service.endUf,
      retira: '1',
    }),
    toma: taker ? { toma: ROLE_TO_TOMA[service.taker], indIEToma: IND_IE[taker.taxpayer], ...actorGroup(taker, 'enderToma', 'toma', out) } : null,
    infCarga: service.cargo ? cargoGroup(service) : null,
    det,
    infModal: { versaoModal: CTE_LAYOUT_VERSION, rodo: {} },
    imp: impGroup(calc, false, out),
    total: compact({
      vTPrest_cents: service.serviceValueCents,
      vTRec_cents: service.receivableCents,
      IBSCBSTot: calc.ibsCbsTotals ?? null,
      vTotDFe_cents: calc.totDFeCents ?? null,
    }),
  });
}

/**
 * Documento do modelo (envelope do contrato v2 sem referência — a D4 manda a referência). Recusa com
 * 422 FISCAL_TRANSPORT_INVALID e a lista do que falta, sem enviar nada.
 */
export function buildCteDocument(origin: FiscalOriginSnapshot, calc: CteTaxCalculation): ProviderDocument {
  const payload = readPayload(origin);
  const type: TransportDocumentType = TRANSPORT_MODEL_BY_KIND[payload.service.kind];
  const out: TransportProblem[] = [];
  assertValues(payload.service, out);
  const documento = type === 'cte' ? buildCte(payload, calc, out) : type === 'cteos' ? buildCteOs(payload, calc, out) : buildCteSimplificado(payload, calc, out);
  const emitente = emitenteOf(payload.emitter, calc.emitterCrt, out);
  if (out.length > 0) throw invalid(out);
  return Object.freeze({ calculo: { id: calc.calculationId }, dhEmi: calc.dhEmi, emitente, documento });
}

