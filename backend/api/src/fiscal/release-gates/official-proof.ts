/**
 * A prova que abre a produção numa linha da trava: a nota aprovada na homologação oficial e o sim da dona.
 *
 * O repositório é público, então a prova tem duas partes:
 * - Na linha (`producao`): o resumo SHA-256 do retorno da autoridade, o ambiente, a UF, o mês e o dia do sim. Nada que identifique a empresa.
 *   Linha malformada derruba a carga (`declaredProof`).
 * - Fora do repositório: o retorno inteiro (o protocolo de autorização ou, na NFS-e nacional, a nota), que a partida lê e entrega aqui. Chave,
 *   CNPJ, protocolo, dia, ambiente e situação saem dele (MOC 7.0, Visão Geral, 2.2.6; NT Conjunta 2025.001). Sem ele, diferente do resumo ou
 *   fora das regras, a linha continua só com simulação e homologação, e `missing` diz o que falta, sem repetir nenhum valor.
 *
 * O que não dá para conferir aqui: se o retorno saiu mesmo da Sefaz. Quem confere é a pessoa que grava a linha, no portal de homologação.
 */
import { isValidCnpj } from '../../../../shared/src/cnpj.js';
import { FISCAL_MODEL_INFO } from '../../../../shared/src/fiscal-document-models.js';
import { isValidAccessKey } from '../../../../shared/src/fiscal-keys.js';
import { UF_IBGE } from '../providers/translation/dz23-document.js';
import { isCalendarDate } from '../tax-rules/tax-rule.model.js';

import type { DocumentKind } from '../providers/fiscal-provider.port.js';
import type { GateProduction, OfficialReply } from './release-gates.types.js';

const FIELDS: readonly string[] = ['resumo', 'ambiente', 'uf', 'mes', 'simDaDonaEm'];
const SIMULATED = /simula/iu;
/** Chave da NFS-e nacional: município (7), ambiente gerador, tipo de inscrição, inscrição (14), número (13), AAMM (4), código e dígito. Sem fonte oficial do dígito, só a forma. */
const NATIONAL_KEY = /^[0-9]{9}[0-9A-Z]{14}[0-9]{22}[0-9A-Z]{4}[0-9]$/u;

interface ProofLine { model: DocumentKind; releasedOn: string; startsOn: string; today: string }
type Facts = { stateCode: string; cnpj: string; month: string; protocolDigits: number | null; protocols: string[]; days: string[] };
/** Regra que o retorno não cumpriu. O texto vai para o log: nunca leva valor do retorno. */
class Unproven extends Error {}

/** O texto de cada `<nome>` do retorno. */
const textOf = (xml: string, name: string): string[] => [...xml.matchAll(new RegExp(`<(?:[A-Za-z0-9]+:)?${name}(?:\\s[^>]*)?>([^<]*)<`, 'gu'))].map((match) => match[1]!.trim());
/** O valor único da lista; vazio ou valores diferentes não provam nada. */
function only(values: readonly string[], missing: string): string {
  const [first] = values;
  if (!first || values.some((value) => value !== first)) throw new Unproven(missing);
  return first;
}

/** A parte que está no repositório: só a forma. */
export function declaredProof(raw: unknown, line: { model: DocumentKind; evidence: string }, refused: (what: string) => Error): GateProduction {
  const proof = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  if (!proof) throw refused(`"producao" é um objeto com ${FIELDS.join(', ')}`);
  const unknown = Object.keys(proof).filter((field) => !FIELDS.includes(field));
  if (unknown.length > 0) throw refused(`campo desconhecido (${unknown.join(', ')}); o retorno da autoridade e o que identifica a empresa ficam fora do repositório`);
  const { resumo: digest, ambiente: environment, uf, mes: month, simDaDonaEm: ownerApprovedOn } = proof;
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/u.test(digest)) throw refused('"resumo" é o SHA-256 do arquivo do retorno (64 letras minúsculas e números)');
  if (environment !== 'homologacao') throw refused('"ambiente" é homologacao');
  if (typeof uf !== 'string' || !Object.hasOwn(UF_IBGE, uf)) throw refused('"uf" é a sigla do estado da nota');
  if (typeof month !== 'string' || !isCalendarDate(`${month}-01`)) throw refused('"mes" é o mês da aprovação (AAAA-MM)');
  if (!isCalendarDate(ownerApprovedOn)) throw refused('"simDaDonaEm" é a data do sim (AAAA-MM-DD)');
  if (SIMULATED.test(line.evidence)) throw refused('prova de simulação não serve');
  const info = FISCAL_MODEL_INFO[line.model];
  if ((info.accessKeyModel === null || info.protocolDigits === null) && info.proof !== 'chave50_dhproc') {
    throw refused(`${info.label} do município não tem chave nem protocolo nacional: não há prova que o DZ23 saiba conferir`);
  }
  return Object.freeze({ digest, uf, month, ownerApprovedOn });
}

/** O que falta para a linha abrir a produção; `null` = o retorno guardado é o do resumo e cumpre as regras. */
export function missingProof(declared: GateProduction, line: ProofLine, replies: readonly OfficialReply[]): string | null {
  const reply = replies.find((item) => item.digest === declared.digest);
  if (!reply) return 'nenhum retorno guardado confere com o resumo da linha';
  try {
    checkReply(reply.text, declared, line);
    return null;
  } catch (error) {
    if (error instanceof Unproven) return error.message;
    throw error;
  }
}

function checkReply(reply: string, declared: GateProduction, line: ProofLine): void {
  const info = FISCAL_MODEL_INFO[line.model];
  const facts = factsOf(reply, line.model);
  if (UF_IBGE[declared.uf] !== facts.stateCode) throw new Unproven('a nota do retorno é de outro estado');
  if (!isValidCnpj(facts.cnpj)) throw new Unproven('a chave do retorno não tem um CNPJ válido');
  const approvedOn = only(facts.days, 'o retorno não diz um único dia de aprovação');
  if (!isCalendarDate(approvedOn)) throw new Unproven('o dia da aprovação no retorno não é uma data');
  const month = approvedOn.slice(0, 7);
  if (month !== declared.month || facts.month !== month.slice(2).replace('-', '')) throw new Unproven('o mês da linha, o da chave e o da aprovação não são o mesmo');
  if (approvedOn < line.startsOn) throw new Unproven('a nota foi aprovada antes das regras que a linha libera');
  if (approvedOn > line.today || declared.ownerApprovedOn > line.today) throw new Unproven('a aprovação ou o sim da dona tem data depois de hoje');
  if (declared.ownerApprovedOn < approvedOn) throw new Unproven('o sim da dona é de antes da aprovação da nota');
  if (line.releasedOn < approvedOn) throw new Unproven('"liberadoEm" é de antes da aprovação da nota');
  if (only(textOf(reply, 'tpAmb'), NOT_HOMOLOGATION) !== '2') throw new Unproven(NOT_HOMOLOGATION);
  const statuses = textOf(reply, 'cStat');
  const authorized = info.authorizedStatusCodes.length > 0 ? info.authorizedStatusCodes : ['100'];
  if (statuses.length === 0 || !statuses.every((status) => authorized.includes(status))) throw new Unproven('o retorno não é de nota autorizada (cStat)');
  const protocol = only(facts.protocols, 'o retorno não tem um único protocolo');
  if (!/^[0-9]+$/u.test(protocol) || (facts.protocolDigits !== null && protocol.length !== facts.protocolDigits)) throw new Unproven(`o protocolo do retorno não tem a forma do protocolo de ${info.label}`);
}
const NOT_HOMOLOGATION = 'o retorno não é da homologação (tpAmb 2)';

/** O que a chave e o retorno dizem, conforme o modelo da linha (a forma da linha já garantiu que o modelo tem prova). */
function factsOf(reply: string, model: DocumentKind): Facts {
  const info = FISCAL_MODEL_INFO[model];
  const days = (name: string) => textOf(reply, name).map((instant) => instant.slice(0, 10));
  if (info.accessKeyModel !== null && info.protocolDigits !== null) {
    const keys = [...reply.matchAll(/<(?:[A-Za-z0-9]+:)?ch(?:NFe|CTe|MDFe|NFCom|NFGas|DCe)(?:\s[^>]*)?>([^<]*)</gu)].map((match) => match[1]!.trim());
    const key = only(keys, 'o retorno não tem uma única chave de acesso');
    if (!isValidAccessKey(key) || /^(.)\1+$/u.test(key)) throw new Unproven('a chave do retorno não tem 44 posições com o dígito verificador certo');
    if (key.slice(20, 22) !== info.accessKeyModel) throw new Unproven(`a chave do retorno não é de ${info.label} (modelo ${info.accessKeyModel})`);
    return { stateCode: key.slice(0, 2), month: key.slice(2, 6), cnpj: key.slice(6, 20), protocolDigits: info.protocolDigits, protocols: textOf(reply, 'nProt'), days: days('dhRecbto') };
  }
  const key = only([...reply.matchAll(/\sId="NFS([^"]*)"/gu)].map((match) => match[1]!), 'o retorno não tem uma única chave de acesso');
  if (!NATIONAL_KEY.test(key)) throw new Unproven('a chave do retorno não tem as 50 posições da NFS-e nacional');
  return { stateCode: key.slice(0, 2), month: key.slice(36, 40), cnpj: key.slice(9, 23), protocolDigits: null, protocols: textOf(reply, 'nNFSe'), days: days('dhProc') };
}
