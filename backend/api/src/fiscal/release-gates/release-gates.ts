/**
 * R27-A1: a trava única de emissão para fatos da Reforma Tributária (R-27-01, R-27-05; REQ-R27-004 e 005).
 *
 * - Só o arquivo versionado `backend/data/liberacao-fiscal/reforma-2027.json` abre. Ele entra no programa por `import` (vai junto no
 *   `dist`): não há leitura de disco, de variável de ambiente nem do banco. Carregar regra ou alíquota no catálogo não muda nada aqui.
 * - Quem decide é a data do FATO, que a origem já entrega no fuso do estabelecimento. O relógio não entra. Fato anterior a
 *   `vigoraDesde`: sempre aberto. A data de início está no arquivo, não no código.
 * - Combinação que não está no arquivo, valor desconhecido, data fora do formato ou perfil incoerente: fechado.
 * - Devolução e complementar valem pela data da nota ORIGINAL (LC 214/2025, art. 12, § 7º, e art. 17: base e alíquota da operação
 *   original): devolver em 2027 uma nota de 2026 é permitido. Cancelar e corrigir não passam por aqui: são eventos de nota que já existe.
 * - Arquivo malformado ou linha sem prova derruba a carga: o servidor não sobe com uma liberação que ninguém consegue explicar.
 */
import releaseFile from '../../../../data/liberacao-fiscal/reforma-2027.json' with { type: 'json' };
import { FISCAL_MODEL_INFO } from '../../../../shared/src/fiscal-document-models.js';
import { FISCAL_PURPOSES } from '../issuance/fiscal-document.types.js';
import { DOCUMENT_KINDS, FISCAL_PROVIDER_IDS } from '../providers/fiscal-provider.port.js';
import { isCalendarDate } from '../tax-rules/tax-rule.model.js';
import { GATE_CONDITIONS, GATE_PRICE_MODES, GATE_TAXPAYERS } from './release-gates.types.js';

import type { FiscalOriginSnapshot, FiscalPurpose } from '../issuance/fiscal-document.types.js';
import type { FiscalProfileVersion } from '../profile/fiscal-profile.types.js';
import type { DocumentKind } from '../providers/fiscal-provider.port.js';
import type { GateAnswer, GateCondition, GateQuestion, GateRelease, GateScreening, GateTaxpayer, ReleaseGates } from './release-gates.types.js';

export const RELEASE_GATES_FORMAT = 'dz23-liberacao-fiscal/1';

/* ------------------------------------------------------------------------------------------------
 * Carga do arquivo
 * ---------------------------------------------------------------------------------------------- */

const record = (value: unknown): Record<string, unknown> | null =>
  (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null);
const isOneOf = <T extends string>(list: readonly T[], value: unknown): value is T => typeof value === 'string' && (list as readonly string[]).includes(value);

const invalid = (problem: string) => new Error(`Arquivo de liberação fiscal inválido: ${problem} Corrija backend/data/liberacao-fiscal/reforma-2027.json.`);

function listOf<T extends string>(allowed: readonly T[], value: unknown, field: string, at: string): readonly T[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => isOneOf(allowed, item)) || new Set(value).size !== value.length) {
    throw invalid(`${at}: "${field}" é uma lista sem repetição de ${allowed.join(', ')}.`);
  }
  return Object.freeze([...value]) as readonly T[];
}

/** No Simples da guia única e no MEI não há CBS/IBS por fora: o modo de preço não muda a nota. */
const priceModeApplies = (taxpayer: GateTaxpayer) => taxpayer !== 'simples_guia_unica' && taxpayer !== 'mei';

const RELEASE_FIELDS: readonly string[] = ['contribuinte', 'modelo', 'modoPreco', 'finalidades', 'emissores', 'condicoesAceitas', 'evidencia', 'liberadoEm'];

function parseRelease(raw: unknown, at: string): GateRelease {
  const line = record(raw);
  if (!line) throw invalid(`${at} não é um objeto.`);
  const unknown = Object.keys(line).filter((field) => !RELEASE_FIELDS.includes(field));
  if (unknown.length > 0) throw invalid(`${at}: campo desconhecido (${unknown.join(', ')}).`);
  const { contribuinte: taxpayer, modelo: model, modoPreco: priceMode, evidencia: evidence, liberadoEm: releasedOn } = line;
  if (!isOneOf(GATE_TAXPAYERS, taxpayer)) throw invalid(`${at}: contribuinte desconhecido.`);
  if (!isOneOf(DOCUMENT_KINDS, model)) throw invalid(`${at}: modelo desconhecido.`);
  if (typeof evidence !== 'string' || evidence.trim() === '') throw invalid(`${at}: falta "evidencia" (onde está a prova).`);
  if (!isCalendarDate(releasedOn)) throw invalid(`${at}: "liberadoEm" é a data da liberação (AAAA-MM-DD).`);
  if (priceModeApplies(taxpayer) ? !isOneOf(GATE_PRICE_MODES, priceMode) : priceMode !== null) {
    throw invalid(`${at}: "modoPreco" é null para o Simples na guia única e o MEI, e "inclui" ou "sem" para os demais.`);
  }
  return Object.freeze({
    taxpayer, model, priceMode: priceMode as GateRelease['priceMode'],
    purposes: listOf(FISCAL_PURPOSES, line.finalidades, 'finalidades', at),
    providers: listOf(FISCAL_PROVIDER_IDS, line.emissores, 'emissores', at),
    acceptedConditions: line.condicoesAceitas === undefined ? [] : listOf(GATE_CONDITIONS, line.condicoesAceitas, 'condicoesAceitas', at),
    evidence: evidence.trim(), releasedOn,
  });
}

/** Trava a partir do conteúdo do arquivo. Os testes passam um conteúdo em memória; a produção só usa `productionReleaseGates`. */
export function createReleaseGates(content: unknown): ReleaseGates {
  const file = record(content);
  if (file?.formato !== RELEASE_GATES_FORMAT) throw invalid(`"formato" tem de ser ${RELEASE_GATES_FORMAT}.`);
  if (!isCalendarDate(file.vigoraDesde)) throw invalid('"vigoraDesde" é a data do primeiro fato travado (AAAA-MM-DD).');
  const startsOn = file.vigoraDesde;
  const models = listOf(DOCUMENT_KINDS, file.modelos, 'modelos', 'arquivo');
  if (!Array.isArray(file.liberacoes)) throw invalid('"liberacoes" é uma lista (vazia = nada liberado).');
  const releases = file.liberacoes.map((line, index) => parseRelease(line, `liberacoes[${index}]`));
  const keys = releases.map((line) => `${line.taxpayer}|${line.model}|${line.priceMode}`);
  if (new Set(keys).size !== keys.length) throw invalid('há duas linhas para o mesmo contribuinte, modelo e modo de preço.');

  const beforeStart = (factDate: string) => isCalendarDate(factDate) && factDate < startsOn;
  return Object.freeze({
    startsOn, models, releases: Object.freeze(releases),
    check(question: GateQuestion): GateAnswer {
      if (beforeStart(question.factDate)) return { open: true };
      const line = isCalendarDate(question.factDate) ? releases.find((item) => item.taxpayer === question.taxpayer && item.model === question.model
        && (item.priceMode === null || item.priceMode === question.priceMode) && item.purposes.includes(question.purpose) && item.providers.includes(question.provider)) : undefined;
      if (!line) return closed(startsOn, question, null);
      const condition = question.conditions.find((item) => !line.acceptedConditions.includes(item));
      return condition === undefined ? { open: true } : closed(startsOn, question, condition);
    },
    screen(question: GateScreening): GateAnswer {
      if (beforeStart(question.factDate)) return { open: true };
      const possible = isCalendarDate(question.factDate) && releases.some((item) => item.model === question.model && item.purposes.includes(question.purpose)
        && (question.taxpayer === undefined || item.taxpayer === question.taxpayer));
      return possible ? { open: true } : closed(startsOn, question, null);
    },
  });
}

/* ------------------------------------------------------------------------------------------------
 * Mensagens (o que travou e o que a pessoa faz)
 * ---------------------------------------------------------------------------------------------- */

export const TAXPAYER_LABEL: Readonly<Record<GateTaxpayer, string>> = {
  simples_guia_unica: 'empresa do Simples Nacional que paga tudo na guia única',
  simples_por_fora: 'empresa do Simples Nacional que paga CBS e IBS por fora da guia',
  simples_excesso_sublimite: 'empresa do Simples Nacional que passou do limite de faturamento do estado',
  mei: 'MEI',
  lucro_presumido: 'empresa do Lucro Presumido',
  lucro_real: 'empresa do Lucro Real',
  imune_isenta: 'empresa imune ou isenta',
};

const CONDITION_REASON: Readonly<Record<GateCondition, string>> = {
  ipi_ou_st_por_fora: 'a nota tem IPI ou ICMS de substituição tributária somado ao preço, e essa conta com a CBS e o IBS ainda não foi liberada',
  contrato_atravessa_virada: 'a cobrança do contrato venceu antes de os impostos novos valerem e o período do contrato é depois, e o contador ainda não confirmou qual data vale para o imposto',
  imposto_seletivo: 'a nota tem Imposto Seletivo, e essa conta ainda não foi liberada',
};

export const brDate = (date: string) => date.split('-').reverse().join('/');
export function dayBefore(date: string): string {
  const day = new Date(`${date}T00:00:00.000Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

function closed(startsOn: string, question: Partial<GateQuestion> & GateScreening, condition: GateCondition | null): GateAnswer {
  const { factDate, model, purpose, taxpayer } = question;
  const label = isOneOf(DOCUMENT_KINDS, model) ? FISCAL_MODEL_INFO[model].label : 'documento fiscal';
  const what = purpose === 'devolucao' || purpose === 'complementar' ? 'da nota original' : 'da operação';
  const when = isCalendarDate(factDate) ? `a data ${what} é ${brDate(factDate)}` : `a data ${what} não está clara`;
  const who = taxpayer ? `para ${TAXPAYER_LABEL[taxpayer]}` : taxpayer === null ? 'para o regime tributário cadastrado neste estabelecimento' : 'para este tipo de documento';
  const reason = condition ? CONDITION_REASON[condition] : `a emissão com os impostos novos (CBS e IBS), que valem desde ${brDate(startsOn)}, ainda não foi liberada ${who}`;
  return {
    open: false,
    gateId: ['r27', taxpayer ?? 'contribuinte', model, question.priceMode ?? 'modo', purpose, question.provider ?? 'emissor', ...(condition ? [condition] : [])].join(':'),
    message: `Este documento (${label}) não vai sair pelo DZ23: ${when}, e ${reason}. Nada foi enviado e nenhum número foi usado.`,
    nextStep: `Emita por outro sistema autorizado e avise o seu contador. Documentos com data até ${brDate(dayBefore(startsOn))} continuam saindo por aqui.`,
  };
}

export class FiscalReleaseBlockedError extends Error {
  readonly code = 'FISCAL_RELEASE_BLOCKED';
  readonly expose = true;
  readonly statusCode = 409;
  readonly details: { gateId: string; factDate: string; model: string; nextStep: string };

  constructor(answer: Extract<GateAnswer, { open: false }>, question: Pick<GateQuestion, 'factDate' | 'model'>) {
    super(`${answer.message} ${answer.nextStep}`);
    this.name = 'FiscalReleaseBlockedError';
    this.details = { gateId: answer.gateId, factDate: question.factDate, model: question.model, nextStep: answer.nextStep };
  }
}

/* ------------------------------------------------------------------------------------------------
 * O que a emissão pergunta
 * ---------------------------------------------------------------------------------------------- */

/**
 * Contribuinte do perfil fiscal. Só as combinações coerentes (as que o cadastro aceita) viram um contribuinte; qualquer outra — inclusive
 * MEI ou excesso de sublimite "por fora", que ninguém provou — volta `null` e fica travada.
 */
export function gateTaxpayerOf(profile: Pick<FiscalProfileVersion, 'regime' | 'crt' | 'ibsCbsRegime'>): GateTaxpayer | null {
  switch (`${profile.regime}|${profile.crt}|${profile.ibsCbsRegime}`) {
    case 'simples_nacional|1|simples': return 'simples_guia_unica';
    case 'simples_nacional|1|simples_hibrido': return 'simples_por_fora';
    case 'simples_excesso_sublimite|2|simples': return 'simples_excesso_sublimite';
    case 'mei|4|simples': return 'mei';
    case 'lucro_presumido|3|regular': return 'lucro_presumido';
    case 'lucro_real|3|regular': return 'lucro_real';
    case 'imune_isenta|3|regular': return 'imune_isenta';
    default: return null;
  }
}

/** O perfil que o cálculo usou, no insumo do snapshot: NF-e, NFC-e e NFS-e em `emitter`; CT-e, NFCom e NFGas em `establishment`. Sem ele (MDF-e, DC-e): `null`. */
export function gateTaxpayerOfCalculation(input: unknown): GateTaxpayer | null {
  const source = record(input);
  const profile = record(record(source?.emitter)?.profile) ?? record(record(source?.establishment)?.profile);
  return profile ? gateTaxpayerOf(profile as unknown as FiscalProfileVersion) : null;
}

/** Data que a trava olha: a do fato; na devolução e na complementar, a da nota original que o SERVIDOR leu no pedido. */
export function gateFactDateOf(origin: Pick<FiscalOriginSnapshot, 'kind' | 'factDate' | 'payload'>): string {
  if (origin.kind !== 'devolucao' && origin.kind !== 'complementar') return origin.factDate;
  const original = record(origin.payload.fiscal)?.originalFactDate;
  return isCalendarDate(original) ? original : origin.factDate;
}

export function gateConditionsOf(origin: Pick<FiscalOriginSnapshot, 'kind' | 'payload'>, calculationResult: unknown, startsOn: string): GateCondition[] {
  const items = record(calculationResult)?.items;
  const charged = new Set((Array.isArray(items) ? items : []).flatMap((item) => {
    const taxes = record(item)?.taxes;
    return (Array.isArray(taxes) ? taxes : []).map(record).filter((line) => typeof line?.amountCents === 'number' && line.amountCents > 0 && line.informative !== true)
      .map((line) => line!.taxKind);
  }));
  const conditions: GateCondition[] = [];
  if (charged.has('ipi') || charged.has('icms_st')) conditions.push('ipi_ou_st_por_fora');
  if (charged.has('is')) conditions.push('imposto_seletivo');
  // Vencimento antes da virada com período depois (PEND-143). A baixa antes da virada, com vencimento depois, é da R27-C3.
  const installments = record(origin.payload.origin)?.installments;
  if (origin.kind === 'contrato_ciclo' && Array.isArray(installments)
    && installments.some((item) => typeof record(item)?.dueDate === 'string' && (record(item)!.dueDate as string) < startsOn)) conditions.push('contrato_atravessa_virada');
  return conditions;
}

/* ------------------------------------------------------------------------------------------------
 * A trava de produção
 * ---------------------------------------------------------------------------------------------- */

export const productionReleaseGates: ReleaseGates = createReleaseGates(releaseFile);

/** A resposta do arquivo versionado para uma combinação (R27-B4 usa para avisar antes de confirmar a venda). */
export function releaseGate(question: GateQuestion): GateAnswer {
  return productionReleaseGates.check(question);
}

/** Recusa cedo na emissão: lança se nada no arquivo poderia abrir este documento. */
export function screenRelease(gates: ReleaseGates, question: { origin: FiscalOriginSnapshot; model: DocumentKind; purpose: FiscalPurpose; taxpayer?: GateTaxpayer | null }): void {
  const asked: GateScreening = { factDate: gateFactDateOf(question.origin), model: question.model, purpose: question.purpose,
    ...(question.taxpayer === undefined ? {} : { taxpayer: question.taxpayer }) };
  const answer = gates.screen(asked);
  if (!answer.open) throw new FiscalReleaseBlockedError(answer, asked);
}

/** Decisão final da emissão: lança se a combinação inteira não está liberada; senão devolve a passagem que a reserva exige. */
export function assertReleased(gates: ReleaseGates, question: Omit<GateQuestion, 'factDate'> & { origin: FiscalOriginSnapshot }): Extract<GateAnswer, { open: true }> {
  const { origin, ...rest } = question;
  const asked: GateQuestion = { ...rest, factDate: gateFactDateOf(origin) };
  const answer = gates.check(asked);
  if (!answer.open) throw new FiscalReleaseBlockedError(answer, asked);
  return answer;
}