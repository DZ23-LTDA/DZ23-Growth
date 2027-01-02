/**
 * R27-A1: a trava única de emissão para fatos da Reforma Tributária (R-27-01, R-27-05; REQ-R27-004 e 005).
 *
 * - Só o arquivo versionado `backend/data/liberacao-fiscal/reforma-2027.json` abre. Ele entra no programa por `import` (vai junto no
 *   `dist`): não há leitura de disco, de variável de ambiente nem do banco. Carregar regra ou alíquota no catálogo não muda nada aqui.
 * - Quem decide são duas datas, no fuso do estabelecimento: a do FATO, que a origem entrega, e a da EMISSÃO, que quem pergunta informa
 *   (R-27-25; a resposta não usa relógio). As duas antes de `vigoraDesde`: sempre aberto. Operação anterior emitida a partir dela
 *   (devolução, complementar ou nota tardia): só a linha própria dela em `liberacoesOperacaoAnterior`, até a validade (R-27-28, R-27-31);
 *   linha de `liberacoes` nunca a abre. A data de início está no arquivo, não no código.
 * - A linha abre simulação e homologação. Produção pede, na própria linha, o resumo do retorno da homologação oficial e o sim da dona
 *   (`producao`), e o retorno guardado fora do repositório, que a partida lê e entrega (`proveProductionGates`, `official-proof.ts`). Sem o
 *   retorno, ou se ele não confere, a produção continua fechada e `unproven` diz o que falta.
 * - Nota tardia: a data da operação é digitada e não prova nada. Só abre se o SERVIDOR gravou a operação antes de `vigoraDesde`
 *   (`recordedOn`), e nunca na emissão automática: a nota pode já ter saído por outro sistema, e quem confere isso é uma pessoa.
 * - Combinação que não está no arquivo, valor desconhecido, data fora do formato ou perfil incoerente: fechado.
 * - Devolução e complementar valem pela data da nota ORIGINAL (LC 214/2025, art. 12, § 7º, e art. 17: base e alíquota da operação
 *   original) e, como todo documento, pela data da emissão. Cancelar e corrigir não passam por aqui: são eventos de nota que já existe.
 * - Arquivo malformado derruba a carga: o servidor não sobe com uma liberação que ninguém consegue explicar.
 */
import releaseFile from '../../../../data/liberacao-fiscal/reforma-2027.json' with { type: 'json' };
import { FISCAL_MODEL_INFO } from '../../../../shared/src/fiscal-document-models.js';
import { DEFAULT_BUSINESS_TIME_ZONE, businessDateOf } from '../../../../shared/src/business-date.js';
import { FISCAL_PURPOSES } from '../issuance/fiscal-document.types.js';
import { DOCUMENT_KINDS, FISCAL_ENVIRONMENTS, FISCAL_PROVIDER_IDS } from '../providers/fiscal-provider.port.js';
import { reformCharges } from '../tax-rules/reform-calendar.js';
import { isCalendarDate } from '../tax-rules/tax-rule.model.js';
import { declaredProof, missingProof as missingProductionProof } from './official-proof.js';
import { GATE_CONDITIONS, GATE_LATE_OPERATIONS, GATE_PRICE_MODES, GATE_TAXPAYERS } from './release-gates.types.js';

import type { FiscalOriginSnapshot, FiscalPurpose } from '../issuance/fiscal-document.types.js';
import type { FiscalProfileVersion } from '../profile/fiscal-profile.types.js';
import type { DocumentKind, FiscalEnvironment } from '../providers/fiscal-provider.port.js';
import type {
  GateAnswer,
  GateCondition,
  GateLateOperation,
  GateLateRelease,
  GateProduction,
  GateQuestion,
  GateRelease,
  GateScreening,
  GateTaxpayer,
  OfficialReply,
  ReleaseGates,
  UnprovenRelease,
} from './release-gates.types.js';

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

/** Motivo da recusa da operação de antes emitida depois (R-27-25). Não é condição que uma linha aceite: quem abre é a lista própria. */
const LATE = 'emitida_depois_da_virada';
/** A linha da nota tardia serve, mas o servidor só gravou a operação depois (ou nunca). */
const UNPROVEN = 'gravada_depois_da_virada';
/** A linha serve e a operação é mesmo de antes, mas ninguém conferiu. */
const UNATTENDED = 'nota_tardia_automatica';
type LateReason = typeof LATE | typeof UNPROVEN | typeof UNATTENDED;

/** No Simples da guia única e no MEI não há CBS/IBS por fora: o modo de preço não muda a nota. */
const priceModeApplies = (taxpayer: GateTaxpayer) => taxpayer !== 'simples_guia_unica' && taxpayer !== 'mei';

/** O que a carga sabe: a data de início do arquivo, o dia de hoje e os retornos guardados fora do repositório. `unproven` e `provenBy` são preenchidos linha a linha. */
type FileLoad = { startsOn: string; today: string; replies: readonly OfficialReply[]; unproven: UnprovenRelease[]; provenBy: Map<string, GateTaxpayer> };

/** A prova que abre a produção (`official-proof.ts`). Ausente ou sem o retorno que confere = a linha só vale em simulação e homologação. */
function parseProduction(raw: unknown, line: { taxpayer: GateTaxpayer; model: DocumentKind; evidence: string; releasedOn: string }, load: FileLoad, at: string): GateProduction | null {
  if (raw === undefined) return null;
  const refused = (what: string) => invalid(`${at}: a produção só abre com a nota aprovada na homologação oficial e o sim da dona: ${what}.`);
  const declared = declaredProof(raw, line, refused);
  // O protocolo não diz o regime: ao menos, a mesma nota não serve para dois.
  if ((load.provenBy.get(declared.digest) ?? line.taxpayer) !== line.taxpayer) throw refused('a mesma nota não prova mais de um contribuinte');
  load.provenBy.set(declared.digest, line.taxpayer);
  const missing = missingProductionProof(declared, { ...line, startsOn: load.startsOn, today: load.today }, load.replies);
  if (missing === null) return declared;
  load.unproven.push(Object.freeze({ at, taxpayer: line.taxpayer, model: line.model, missing }));
  return null;
}

const RELEASE_FIELDS: readonly string[] = ['contribuinte', 'modelo', 'modoPreco', 'finalidades', 'emissores', 'condicoesAceitas', 'fatoAte', 'evidencia', 'liberadoEm', 'producao'];

function parseRelease(raw: unknown, at: string, load: FileLoad): GateRelease {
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
  if (line.fatoAte !== undefined && !isCalendarDate(line.fatoAte)) throw invalid(`${at}: "fatoAte" é o último dia do fato que a linha abre (AAAA-MM-DD).`);
  return Object.freeze({
    taxpayer, model, priceMode: priceMode as GateRelease['priceMode'],
    purposes: listOf(FISCAL_PURPOSES, line.finalidades, 'finalidades', at),
    providers: listOf(FISCAL_PROVIDER_IDS, line.emissores, 'emissores', at),
    acceptedConditions: line.condicoesAceitas === undefined ? [] : listOf(GATE_CONDITIONS, line.condicoesAceitas, 'condicoesAceitas', at),
    factUntil: line.fatoAte ?? null, evidence: evidence.trim(), releasedOn, production: parseProduction(line.producao, { taxpayer, model, evidence, releasedOn }, load, at),
  });
}

const LATE_FIELDS: readonly string[] = ['operacao', 'contribuinte', 'modelo', 'emissores', 'condicoesAceitas', 'evidencia', 'liberadoEm', 'validaAte', 'producao'];

function parseLateRelease(raw: unknown, at: string, load: FileLoad): GateLateRelease {
  const { startsOn } = load;
  const line = record(raw);
  if (!line) throw invalid(`${at} não é um objeto.`);
  const unknown = Object.keys(line).filter((field) => !LATE_FIELDS.includes(field));
  if (unknown.length > 0) throw invalid(`${at}: campo desconhecido (${unknown.join(', ')}).`);
  const { operacao: operation, contribuinte: taxpayer, modelo: model, evidencia: evidence, liberadoEm: releasedOn, validaAte: validUntil } = line;
  if (!isOneOf(GATE_LATE_OPERATIONS, operation)) throw invalid(`${at}: "operacao" é uma de ${GATE_LATE_OPERATIONS.join(', ')}.`);
  if (!isOneOf(GATE_TAXPAYERS, taxpayer)) throw invalid(`${at}: contribuinte desconhecido.`);
  if (!isOneOf(DOCUMENT_KINDS, model)) throw invalid(`${at}: modelo desconhecido.`);
  if (operation !== 'nota_tardia' && model !== 'nfe') throw invalid(`${at}: modelo errado (devolução e complementar saem sempre em NF-e).`);
  if (typeof evidence !== 'string' || evidence.trim() === '') throw invalid(`${at}: falta "evidencia" (onde está a prova).`);
  if (!isCalendarDate(releasedOn)) throw invalid(`${at}: "liberadoEm" é a data da liberação (AAAA-MM-DD).`);
  if (!isCalendarDate(validUntil) || validUntil < startsOn || validUntil < releasedOn) {
    throw invalid(`${at}: "validaAte" é obrigatória: o último dia de emissão (AAAA-MM-DD), a partir de ${startsOn} e de "liberadoEm".`);
  }
  return Object.freeze({
    operation, taxpayer, model, providers: listOf(FISCAL_PROVIDER_IDS, line.emissores, 'emissores', at),
    acceptedConditions: line.condicoesAceitas === undefined ? [] : listOf(GATE_CONDITIONS, line.condicoesAceitas, 'condicoesAceitas', at),
    evidence: evidence.trim(), releasedOn, validUntil, production: parseProduction(line.producao, { taxpayer, model, evidence, releasedOn }, load, at),
  });
}

/** Finalidade do documento → operação anterior. As demais finalidades não têm liberação possível. */
const LATE_OPERATION: Readonly<Partial<Record<FiscalPurpose, GateLateOperation>>> = { devolucao: 'devolucao', complementar: 'complementar', normal: 'nota_tardia' };

const FILE_FIELDS: readonly string[] = ['formato', 'observacao', 'vigoraDesde', 'modelos', 'liberacoes', 'liberacoesOperacaoAnterior'];

/** Trava a partir do conteúdo do arquivo. Os testes passam um conteúdo em memória; a produção só usa `productionReleaseGates`. `today`: só para recusar prova com data futura. `replies`: os retornos da autoridade lidos na partida. */
export function createReleaseGates(content: unknown, today: string = businessDateOf(new Date(), DEFAULT_BUSINESS_TIME_ZONE), replies: readonly OfficialReply[] = []): ReleaseGates {
  const file = record(content);
  if (file?.formato !== RELEASE_GATES_FORMAT) throw invalid(`"formato" tem de ser ${RELEASE_GATES_FORMAT}.`);
  const unknown = Object.keys(file).filter((field) => !FILE_FIELDS.includes(field));
  if (unknown.length > 0) throw invalid(`campo desconhecido (${unknown.join(', ')}).`);
  if (!isCalendarDate(file.vigoraDesde)) throw invalid('"vigoraDesde" é a data do primeiro fato travado (AAAA-MM-DD).');
  const startsOn = file.vigoraDesde;
  const load: FileLoad = { startsOn, today, replies, unproven: [], provenBy: new Map() };
  const models = listOf(DOCUMENT_KINDS, file.modelos, 'modelos', 'arquivo');
  if (!Array.isArray(file.liberacoes)) throw invalid('"liberacoes" é uma lista (vazia = nada liberado).');
  const releases = file.liberacoes.map((line, index) => parseRelease(line, `liberacoes[${index}]`, load));
  const keys = releases.map((line) => `${line.taxpayer}|${line.model}|${line.priceMode}`);
  if (new Set(keys).size !== keys.length) throw invalid('há duas linhas para o mesmo contribuinte, modelo e modo de preço.');
  const lateLines = file.liberacoesOperacaoAnterior ?? [];
  if (!Array.isArray(lateLines)) throw invalid('"liberacoesOperacaoAnterior" é uma lista (ausente ou vazia = nada liberado).');
  const lateReleases = lateLines.map((line, index) => parseLateRelease(line, `liberacoesOperacaoAnterior[${index}]`, load));
  const lateKeys = lateReleases.map((line) => `${line.operation}|${line.taxpayer}|${line.model}`);
  if (new Set(lateKeys).size !== lateKeys.length) throw invalid('há duas linhas para a mesma operação anterior, contribuinte e modelo.');

  /** Produção só com a prova na linha; ambiente desconhecido não abre. Ausente (recusa cedo) = ainda não se sabe. */
  const opensIn = (line: GateRelease | GateLateRelease, environment: GateScreening['environment']) =>
    environment === undefined || (isOneOf(FISCAL_ENVIRONMENTS, environment) && (environment !== 'producao' || line.production !== null));
  const covers = (line: GateRelease, { factDate }: GateScreening) => line.factUntil === null || factDate <= line.factUntil;
  const before = (date: unknown) => isCalendarDate(date) && date < startsOn;
  const known = ({ factDate, issuedOn }: GateScreening) => isCalendarDate(factDate) && isCalendarDate(issuedOn);
  const freeByDate = ({ factDate, issuedOn }: GateScreening) => before(factDate) && before(issuedOn);
  /** Operação de antes, emitida depois (R-27-25). */
  const isLate = ({ factDate, issuedOn }: GateScreening) => before(factDate) && isCalendarDate(issuedOn) && issuedOn >= startsOn;
  /** Linhas da operação anterior que servem à pergunta, vencidas ou não (contribuinte não informado = qualquer um). */
  const lateLinesFor = (question: GateScreening) => lateReleases.filter((item) => item.operation === LATE_OPERATION[question.purpose] && item.model === question.model
    && (question.taxpayer === undefined || item.taxpayer === question.taxpayer));
  /** O que falta à nota tardia além da linha; devolução e complementar valem pela nota original. */
  const missingProof = ({ purpose, recordedOn, automatic }: GateScreening): LateReason | null =>
    (LATE_OPERATION[purpose] !== 'nota_tardia' ? null : !before(recordedOn) ? UNPROVEN : automatic ? UNATTENDED : null);
  const closedLate = (question: Partial<GateQuestion> & GateScreening, lines: readonly GateLateRelease[]) =>
    closed(startsOn, question, LATE, lines.map((item) => item.validUntil).filter((until) => until < question.issuedOn).sort().at(-1));
  return Object.freeze({
    startsOn, models, releases: Object.freeze(releases), lateReleases: Object.freeze(lateReleases), unproven: Object.freeze(load.unproven),
    check(question: GateQuestion): GateAnswer {
      if (freeByDate(question)) return { open: true };
      const late = isLate(question);
      const lateLine = late ? lateLinesFor(question).filter((item) => item.providers.includes(question.provider)) : [];
      // Antes do início da cobrança a CBS e o IBS não mudam o preço, e a venda não tem modo de preço: serve a linha de qualquer um dos dois.
      const line = late ? lateLine.find((item) => question.issuedOn <= item.validUntil)
        : known(question) ? releases.find((item) => item.taxpayer === question.taxpayer && item.model === question.model
          && (item.priceMode === null || item.priceMode === question.priceMode || (question.priceMode === null && !reformCharges(question.factDate))) && item.purposes.includes(question.purpose) && item.providers.includes(question.provider) && covers(item, question)) : undefined;
      if (!line) return late ? closedLate(question, lateLine) : closed(startsOn, question, null);
      const unproven = late ? missingProof(question) : null;
      if (unproven) return closed(startsOn, question, unproven);
      if (!opensIn(line, question.environment)) return closed(startsOn, question, late ? LATE : null);
      // Contrato que atravessa a virada é dúvida de fato de depois; na operação anterior a data já é a de antes.
      const condition = question.conditions.find((item) => !line.acceptedConditions.includes(item) && !(late && item === 'contrato_atravessa_virada'));
      return condition === undefined ? { open: true } : closed(startsOn, question, condition);
    },
    screen(question: GateScreening): GateAnswer {
      if (freeByDate(question)) return { open: true };
      if (isLate(question)) {
        const lines = lateLinesFor(question);
        if (!lines.some((item) => question.issuedOn <= item.validUntil && opensIn(item, question.environment))) return closedLate(question, lines);
        const unproven = question.recordedOn === undefined ? null : missingProof(question);
        return unproven ? closed(startsOn, question, unproven) : { open: true };
      }
      const possible = known(question) && releases.some((item) => item.model === question.model && item.purposes.includes(question.purpose)
        && covers(item, question) && opensIn(item, question.environment) && (question.taxpayer === undefined || item.taxpayer === question.taxpayer));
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

/** Por que a operação anterior não sai e o que fazer. Devolução e complementar esperam a liberação; a nota tardia tem prazo. */
function lateText(startsOn: string, { purpose }: GateScreening, who: string, expiredOn: string | undefined): { reason: string; nextStep: string } {
  const other = 'Se não puder esperar, emita por outro sistema autorizado. A operação continua guardada aqui; tentar de novo agora não muda o resultado.';
  const expired = expiredOn === undefined ? '' : `; a liberação para isso valeu até ${brDate(expiredOn)}`;
  if (purpose === 'devolucao' || purpose === 'complementar') {
    return { reason: `a ${purpose === 'devolucao' ? 'devolução' : 'nota complementar'} de nota anterior a ${brDate(startsOn)} ainda não foi liberada ${who}${expired}`,
      nextStep: `Fale com o seu contador. ${other}` };
  }
  return { reason: `a nota de uma operação anterior a ${brDate(startsOn)} ainda não foi liberada ${who}${expired}`,
    nextStep: `A nota desta operação tinha de sair até ${brDate(expiredOn ?? dayBefore(startsOn))}. Fale com o seu contador. ${other}` };
}

const isLateReason = (condition: GateCondition | LateReason | null): condition is LateReason => condition === LATE || condition === UNPROVEN || condition === UNATTENDED;

/** A nota tardia que a linha abriria, mas que pede o contador ou uma pessoa. */
function pendingText(startsOn: string, { recordedOn }: GateScreening, missing: typeof UNPROVEN | typeof UNATTENDED): { reason: string; nextStep: string } {
  const limit = brDate(dayBefore(startsOn));
  const mark = 'marque a venda como nota emitida por outro sistema';
  if (missing === UNATTENDED) {
    return { reason: `nota de operação até ${limit} não sai sozinha depois dessa data: ela pode já ter saído por outro sistema`,
      nextStep: `Confira se esta operação já teve nota. Se não teve, abra a venda e emita por ela; se teve, ${mark}.` };
  }
  return { reason: `${isCalendarDate(recordedOn) ? `ela só foi gravada no DZ23 em ${brDate(recordedOn)}` : `não há nada gravado no DZ23 até ${limit} que prove essa data`}, e a data digitada não basta para usar as regras de antes de ${brDate(startsOn)}`,
    nextStep: `Fale com o seu contador. Se a operação é mesmo de antes de ${brDate(startsOn)}, emita por outro sistema autorizado e ${mark}; se é de depois, cancele e registre com a data certa. Tentar de novo agora não muda o resultado.` };
}

function closed(startsOn: string, question: Partial<GateQuestion> & GateScreening, condition: GateCondition | LateReason | null, expiredOn?: string): GateAnswer {
  const { factDate, issuedOn, model, purpose, taxpayer } = question;
  const label = isOneOf(DOCUMENT_KINDS, model) ? FISCAL_MODEL_INFO[model].label : 'documento fiscal';
  const what = purpose === 'devolucao' || purpose === 'complementar' ? 'da nota original' : 'da operação';
  const when = isCalendarDate(factDate) ? `a data ${what} é ${brDate(factDate)}` : `a data ${what} não está clara`;
  const who = taxpayer ? `para ${TAXPAYER_LABEL[taxpayer]}` : taxpayer === null ? 'para o regime tributário cadastrado neste estabelecimento' : 'para este tipo de documento';
  const late = condition === LATE ? lateText(startsOn, question, who, expiredOn) : condition === UNPROVEN || condition === UNATTENDED ? pendingText(startsOn, question, condition) : null;
  const reason = late ? late.reason
    : condition && !isLateReason(condition) ? CONDITION_REASON[condition] : `a emissão com os impostos novos (CBS e IBS), que valem desde ${brDate(startsOn)}, ainda não foi liberada ${who}`;
  return {
    open: false,
    gateId: ['r27', taxpayer ?? 'contribuinte', model, question.priceMode ?? 'modo', purpose, question.provider ?? 'emissor', ...(question.environment === 'producao' ? ['producao'] : []),
      ...(condition ? [condition] : [])].join(':'),
    message: `Este documento (${label}) não vai sair pelo DZ23: ${when}${isLateReason(condition) ? `, a nota sairia em ${brDate(issuedOn)}` : ''}, e ${reason}. Nada foi enviado e nenhum número foi usado.`,
    nextStep: late ? late.nextStep
      : `Emita por outro sistema autorizado e avise o seu contador.${isCalendarDate(issuedOn) && issuedOn < startsOn
        ? ` Documentos com data até ${brDate(dayBefore(startsOn))} continuam saindo por aqui.` : ''}`,
  };
}

export class FiscalReleaseBlockedError extends Error {
  readonly code = 'FISCAL_RELEASE_BLOCKED';
  readonly expose = true;
  readonly statusCode = 409;
  readonly details: { gateId: string; factDate: string; issuedOn: string; model: string; nextStep: string; taskId?: string; held?: object };

  /** `held`: a operação que ficou guardada como tarefa, com o que a pessoa lê sobre ela. */
  constructor(answer: Extract<GateAnswer, { open: false }>, question: Pick<GateQuestion, 'factDate' | 'issuedOn' | 'model'>, held?: { taskId: string; notice: string; held?: object }) {
    super(`${answer.message} ${held?.notice ?? answer.nextStep}`);
    this.name = 'FiscalReleaseBlockedError';
    this.details = { gateId: answer.gateId, factDate: question.factDate, issuedOn: question.issuedOn, model: question.model, nextStep: held?.notice ?? answer.nextStep,
      ...(held ? { taskId: held.taskId } : {}), ...(held?.held ? { held: held.held } : {}) };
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

type GateOrigin = Pick<FiscalOriginSnapshot, 'kind' | 'factDate' | 'recordedAt' | 'recordedOn' | 'payload'>;

/** Data do fato para a trava: a da operação; na devolução e na complementar, a da nota original que o SERVIDOR leu no pedido. */
export function gateFactDateOf(origin: GateOrigin): string {
  if (origin.kind !== 'devolucao' && origin.kind !== 'complementar') return origin.factDate;
  const original = record(origin.payload.fiscal)?.originalFactDate;
  return isCalendarDate(original) ? original : origin.factDate;
}

/** Dia em que o servidor gravou a operação, no fuso do estabelecimento (a venda do caixa já traz o dela, no fuso do caixa); `null` = a origem não tem esse registro. */
export function gateRecordedOnOf({ recordedAt, recordedOn }: GateOrigin, timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): string | null {
  if (recordedOn !== undefined) return recordedOn;
  const at = recordedAt ? new Date(recordedAt) : null;
  return at && !Number.isNaN(at.getTime()) ? businessDateOf(at, timeZone) : null;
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

let loaded = createReleaseGates(releaseFile);

/** A trava do arquivo versionado. Enquanto a partida não entrega os retornos da autoridade, nenhuma linha abre produção. */
export const productionReleaseGates: ReleaseGates = Object.freeze({
  get startsOn() { return loaded.startsOn; },
  get models() { return loaded.models; },
  get releases() { return loaded.releases; },
  get lateReleases() { return loaded.lateReleases; },
  get unproven() { return loaded.unproven; },
  check: (question: GateQuestion) => loaded.check(question),
  screen: (question: GateScreening) => loaded.screen(question),
});

/** Só a partida chama (`homologation-replies.ts`): confere de novo o MESMO arquivo versionado com os retornos lidos. Retorno que nenhum resumo pede não abre nada. */
export function proveProductionGates(replies: readonly OfficialReply[]): ReleaseGates {
  loaded = createReleaseGates(releaseFile, undefined, replies);
  return productionReleaseGates;
}

/** A resposta do arquivo versionado para uma combinação (R27-B4 usa para avisar antes de confirmar a venda). */
export function releaseGate(question: GateQuestion): GateAnswer {
  return productionReleaseGates.check(question);
}

/** O fuso é o do estabelecimento; `automatic` = quem pede é o sistema. */
type AskedOrigin<Origin = GateOrigin> = { origin: Origin; timeZone?: string | undefined; automatic?: boolean };
const askedOf = ({ origin, timeZone }: AskedOrigin) => ({ factDate: gateFactDateOf(origin), recordedOn: gateRecordedOnOf(origin, timeZone) });

/** A pergunta da recusa cedo, com o que a origem lida no servidor já responde. */
export function screeningOf({ origin, timeZone, ...rest }: AskedOrigin & { issuedOn: string; model: GateScreening['model']; purpose: FiscalPurpose; taxpayer?: GateTaxpayer | null;
  environment?: FiscalEnvironment }): GateScreening {
  return { ...rest, ...askedOf({ origin, timeZone }) };
}

/** Recusa cedo na emissão: lança se nada no arquivo poderia abrir este documento. */
export function screenRelease(gates: ReleaseGates, question: Parameters<typeof screeningOf>[0]): void {
  const asked = screeningOf(question);
  const answer = gates.screen(asked);
  if (!answer.open) throw new FiscalReleaseBlockedError(answer, asked);
}

/** Decisão final da emissão: lança se a combinação inteira não está liberada; senão devolve a passagem que a reserva exige. */
export function assertReleased(gates: ReleaseGates, question: Omit<GateQuestion, 'factDate' | 'recordedOn'> & AskedOrigin<FiscalOriginSnapshot>): Extract<GateAnswer, { open: true }> {
  const { origin, timeZone, ...rest } = question;
  const asked: GateQuestion = { ...rest, ...askedOf({ origin, timeZone }) };
  const answer = gates.check(asked);
  if (!answer.open) throw new FiscalReleaseBlockedError(answer, asked);
  return answer;
}