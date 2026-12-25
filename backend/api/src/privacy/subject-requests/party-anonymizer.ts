import {
  ANONYMIZATION_ERASED_ITEMS as SHARED_ANONYMIZATION_ERASED_ITEMS,
  CRM_LOST_REASON_REMOVED,
  CRM_STANDARD_LOST_REASONS,
} from '../../../../shared/src/privacy-anonymization.js';
import { DEFAULT_BUSINESS_TIME_ZONE, businessToday } from '../../../../shared/src/business-date.js';
import { RETENTION_SOURCE_CLASS, retentionUntil } from '../retention/retention-policy.js';
import {
  ANONYMIZATION_LEGAL_BASIS,
  EMPTY_FINANCE_SNAPSHOT,
  EMPTY_FISCAL_SNAPSHOT,
  privacyErrors,
} from './subject-requests.types.js';

import { readPosQuoteMarker } from '../../pos/pos-quote-marker.js';

import type { PartyDocument } from '../../parties/index.js';
import type { ContractSnapshot, FinanceSnapshot, FiscalSnapshot, OpenFinanceSummary, ReceivableSnapshot, RetentionPlanItem, SaleSnapshot } from './subject-requests.types.js';

/**
 * F2-H3: plano da anonimização do titular — função pura (não lê banco nem requisição).
 *
 * O que APAGA do cadastro: endereços, contatos, e-mail, telefones, data de nascimento, observações,
 * tags, nome fantasia, documento, inscrições e limite/situação de crédito; o nome vira
 * "Titular anonimizado <protocolo>" (nas telas e nas buscas). Fora do cadastro: consultas de crédito,
 * linhas brutas de planilha importada e o contato/observações das oportunidades do funil.
 *
 * O que a lei manda GUARDAR (LGPD art. 16, I): nome e documento ligados a cada venda/pedido e a cada
 * conta a receber da pessoa, pelo prazo da CLASSE DOCUMENTAL (F3-GUARDA, `../retention/retention-policy.ts`): título
 * (classe 1) até 31/12 do 5º ano depois do fato (CTN art. 173, I; mínimo legal, a validar); contrato e Pix Automático
 * pela classe 6; linha de extrato pela classe 3, e conciliada segue o título. Cada registro leva a classe, a versão e a
 * base legal da classe. Orçamento não é documento fiscal: não guarda. Sem data, conta do dia de negócio da
 * anonimização (São Paulo; guarda a mais, nunca a menos).
 *
 * Com título em aberto (nem pago nem cancelado — situação vazia ou desconhecida conta como aberta,
 * falha fechada) a anonimização é recusada (409): a cobrança ainda precisa do titular.
 *
 * F2-FIX11 — contratos recorrentes (sales_contracts.terms guarda o nome e as seções copiadas pela E3):
 *   - COM cobrança gerada (qualquer status, inclusive removido): entra na guarda como os documentos
 *     acima (nome e documento em privacy_retention_records, fonte `sales_contract`, até 31/12 do 5º
 *     ano da última cobrança); o texto do contrato fica, com o nome e o documento trocados pelo
 *     genérico (`redactPartyTraces`).
 *   - SEM cobrança (rascunho, ou removido antes de cobrar): não há obrigação a provar — termos ficam
 *     só com o que não identifica a pessoa (`erasedContractTerms`) e as observações saem.
 * Funil: motivo de perda livre vira "Motivo removido (LGPD)"; o motivo padrão da tela fica (também no
 * histórico de etapas, F2-FIX12, pela função dz23_private.privacy_redact_stage_history).
 *
 * F2-FIX12: contrato recorrente ATIVO ou SUSPENSO (não removido) recusa a anonimização (409
 * PARTY_HAS_ACTIVE_CONTRACTS, com os números), como o título em aberto: o gerador de cobranças (D4)
 * nunca cobra pessoa anonimizada. Encerrado, rascunho e removido não bloqueiam.
 *
 * F3-H1 — financeiro novo (razão da F3, `finance`):
 *   - RECUSA (409 PARTY_HAS_OPEN_FINANCE, dizendo o que resolver) com parcela aberta a receber OU a pagar,
 *     cobrança criando/ativa, Pix Automático vivo ou pagamento sem título pendente: alguém ainda precisa do
 *     titular para cobrar, pagar, devolver ou autorizar;
 *   - GUARDA cada título (com as baixas, o razão e as cobranças dele), cada linha de extrato e cada Pix
 *     Automático da pessoa pelo prazo da classe (F3-GUARDA: título e extrato até 31/12 do 5º ano depois do fato, no
 *     mínimo; extrato conciliado segue o título; Pix Automático pela classe do contrato). O nome e o documento que
 *     saem das telas ficam no registro de guarda; a linha de extrato guarda o nome e o documento da
 *     contraparte como vieram do banco (só CPF/CNPJ válido de formato entra como documento).
 */

export interface AnonymizationInput {
  party: { id: string; name: string; document: PartyDocument | null; anonymizedAt: string | null };
  protocol: string;
  sales: SaleSnapshot[];
  /**
   * Títulos no formato antigo (F2, workspace_records). F3-FIX7a: o serviço não lê mais (os títulos estão no razão,
   * em `finance`); fica opcional para o plano continuar puro e testável com dados antigos.
   */
  receivables?: ReceivableSnapshot[];
  /** F2-FIX11: contratos recorrentes da pessoa (vivos e removidos). */
  contracts: ContractSnapshot[];
  /** F3-H1: o financeiro novo da pessoa (ausente = nada no razão). */
  finance?: FinanceSnapshot;
  /** F4-H5: as notas fiscais em que a pessoa é destinatária (ausente = nenhuma). */
  fiscal?: FiscalSnapshot;
  now: Date;
  /** FUSO-3: fuso da empresa, para o "hoje" que serve de reserva quando um fato não tem data (padrão do produto se ausente). */
  timeZone?: string;
}

export interface AnonymizationPlan {
  anonymizedName: string;
  retention: RetentionPlanItem[];
  /** A maior data de guarda (AAAA-MM-DD) ou `null` quando nada precisa ser guardado. */
  partyRetentionUntil: string | null;
  /** F2-FIX11: contratos com guarda (texto com o nome trocado) e sem guarda (texto limpo). */
  contracts: { retainedIds: string[]; erasedIds: string[] };
  /** O que sai (para a resposta do pedido e a tela). */
  erased: string[];
  /** O que fica, e por quê (vazio quando nada fica). */
  retained: string[];
  /** F3-FIX7a: linhas de extrato só com o nome (homônimo na empresa) que ficaram sem mascarar. */
  ambiguousBankTransactions: number;
  /**
   * F4-H5: notas fiscais da pessoa que ficam como estão, com o XML (guarda fiscal, classe 5). Não entram em
   * privacy_retention_records: o XML guardado já é o registro (nome e documento ficam nele, imutáveis).
   */
  fiscalDocuments: number;
  /** F4-H5: fim da guarda da classe 5 da nota mais recente (`null` sem nota). */
  fiscalRetentionUntil: string | null;
  legalBasis: string;
}

/** O que a anonimização apaga — a MESMA lista da tela (backend/shared/src/privacy-anonymization.ts). */
export const ANONYMIZATION_ERASED_ITEMS: readonly string[] = SHARED_ANONYMIZATION_ERASED_ITEMS;

/** Pendência anotada na resposta do pedido: a F7 cuida destes lugares. */
export const ANONYMIZATION_PENDING_NOTE = 'Pendência (F7): Caixa de entrada e memória da Sofia ainda não são limpas por este pedido.';

const RETAINED_SALE_KINDS: ReadonlySet<SaleSnapshot['kind']> = new Set(['venda', 'pedido']);

export function anonymizedPartyName(protocol: string): string {
  return `Titular anonimizado ${protocol}`;
}

/**
 * F3-GUARDA: o item de guarda de uma fonte pela política da classe (o prazo nunca é calculado fora dela). A trava da
 * guarda estendida não entra aqui: a anonimização já recusa pendência do financeiro (409) e o expurgo confere as travas
 * no dia em que o prazo vence (`dz23_private.privacy_retention_record_holds`).
 */
function retentionItem(
  source: RetentionPlanItem['source'], sourceId: string, retained: Pick<RetentionPlanItem, 'retainedName' | 'retainedDocument'>,
  factDate: string, linkedFactDates: readonly string[] = [],
): RetentionPlanItem {
  const linkedUntil = linkedFactDates.map((date) => retentionUntil('titulo', { factDate: date }).until);
  const decision = retentionUntil(RETENTION_SOURCE_CLASS[source], { factDate, linkedUntil });
  return {
    source, sourceId, ...retained,
    // Sem trava aqui, o prazo sempre existe.
    retentionUntil: decision.until!,
    policyClass: decision.policyClass, policyVersion: decision.policyVersion, legalBasis: decision.legalBasis,
  };
}

const SETTLED_RECEIVABLE_STATUSES: ReadonlySet<string> = new Set(['paga', 'pago', 'cancelada', 'cancelado']);

/** Aberto = nem pago nem cancelado (vazio ou desconhecido conta como aberto). */
export function isOpenReceivableStatus(status: string): boolean {
  // F2-FIX9: o Financeiro também grava "pago"/"cancelado" (a trava de título aceita os dois); antes
  // o título liquidado nessas grafias contava como aberto e recusava o pedido do titular.
  return !SETTLED_RECEIVABLE_STATUSES.has(status.trim().toLowerCase());
}

function receivableReferenceDate(receivable: ReceivableSnapshot, now: Date, timeZone: string): string {
  if (receivable.dueDate && /^\d{4}-\d{2}-\d{2}/u.test(receivable.dueDate)) return receivable.dueDate;
  if (receivable.createdAt && /^\d{4}-\d{2}-\d{2}/u.test(receivable.createdAt)) return receivable.createdAt;
  return businessToday(now, timeZone);
}

/** F3-H1: pendências do financeiro novo (todas, para a resposta dizer o que resolver). */
export function openFinanceSummary(finance: FinanceSnapshot): OpenFinanceSummary {
  const open = (direction: 'receber' | 'pagar') => finance.documents
    .filter((document) => document.direction === direction)
    .reduce((sum, document) => sum + Math.max(0, document.openInstallments), 0);
  return {
    openReceivables: open('receber'),
    openPayables: open('pagar'),
    activeCharges: finance.activeCharges,
    activePixMandates: finance.activePixMandates,
    pendingUnappliedPayments: finance.pendingUnappliedPayments,
  };
}

/**
 * F3-H1: documento que entra na guarda a partir do texto do banco: CPF (11 dígitos) ou CNPJ (12 letras ou
 * dígitos + 2 dígitos, o alfanumérico de 2026). Outro formato não é documento de pessoa: fica de fora.
 */
export function retentionDocumentOf(raw: string | null | undefined): PartyDocument | null {
  const value = (raw ?? '').toUpperCase().replace(/[^0-9A-Z]/gu, '');
  if (/^[0-9]{11}$/u.test(value)) return { kind: 'cpf', value };
  if (/^[0-9A-Z]{12}[0-9]{2}$/u.test(value)) return { kind: 'cnpj', value };
  return null;
}

/**
 * F3-H1: o fato mais recente (AAAA-MM-DD) entre as datas dadas; nenhuma válida → o dia de negócio de `now` no fuso da empresa
 * (F3-GUARDA, ADR-0002 §5: antes era o dia UTC; guarda a mais).
 */
export function financeFactDate(dates: ReadonlyArray<string | null | undefined>, now: Date = new Date(), timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): string {
  const valid = dates.filter((date): date is string => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}/u.test(date)).map((date) => date.slice(0, 10));
  return valid.length === 0 ? businessToday(now, timeZone) : valid.reduce((latest, date) => (date > latest ? date : latest));
}

export function planPartyAnonymization(input: AnonymizationInput): AnonymizationPlan {
  const { party, protocol, now, timeZone = DEFAULT_BUSINESS_TIME_ZONE } = input;
  const finance = input.finance ?? EMPTY_FINANCE_SNAPSHOT;
  if (party.anonymizedAt) throw privacyErrors.alreadyAnonymized();
  const pending = openFinanceSummary(finance);
  if (Object.values(pending).some((count) => count > 0)) throw privacyErrors.openFinance(pending);
  const legacyReceivables = input.receivables ?? [];
  const open = legacyReceivables.filter((receivable) => isOpenReceivableStatus(receivable.status));
  if (open.length > 0) throw privacyErrors.openReceivables(open.length);
  const active = input.contracts.filter(isBillingContract);
  if (active.length > 0) throw privacyErrors.activeContracts(active.map((contract) => contract.number).sort((a, b) => a - b));
  // F4-H5: nota da pessoa em trânsito na autoridade — o corpo cifrado ainda pode ser preciso para o reenvio.
  const fiscal = input.fiscal ?? EMPTY_FISCAL_SNAPSHOT;
  if (fiscal.pendingDocuments > 0) throw privacyErrors.pendingFiscal(fiscal.pendingDocuments);

  const document = party.document ? { kind: party.document.kind, value: party.document.value } : null;
  const retain = (source: RetentionPlanItem['source'], sourceId: string, date: string): RetentionPlanItem =>
    retentionItem(source, sourceId, { retainedName: party.name, retainedDocument: document ? { ...document } : null }, date);

  const ambiguous = Math.max(0, Math.trunc(Number(finance.ambiguousBankTransactions ?? 0)) || 0);
  const billed = input.contracts.filter(hasBilling);
  const retention: RetentionPlanItem[] = [
    ...input.sales.filter((sale) => RETAINED_SALE_KINDS.has(sale.kind)).map((sale) => retain('sales_document', sale.id, sale.issueDate)),
    ...legacyReceivables.map((receivable) => retain('receivable', receivable.id, receivableReferenceDate(receivable, now, timeZone))),
    ...billed.map((contract) => retain('sales_contract', contract.id, contractReferenceDate(contract, now, timeZone))),
    ...finance.documents.map((item) => retain('fin_document', item.id, financeFactDate([item.factDate], now, timeZone))),
    // F3-GUARDA: classe 3; conciliada com título, segue o título (o maior prazo).
    ...finance.bankTransactions.map((item) => retentionItem('fin_bank_transaction', item.id, {
      retainedName: item.counterpartyName?.trim() ? item.counterpartyName.trim() : party.name,
      retainedDocument: retentionDocumentOf(item.counterpartyDocument),
    }, financeFactDate([item.postedOn], now, timeZone), (item.linkedFactDates ?? []).filter((date) => /^\d{4}-\d{2}-\d{2}/u.test(date)))),
    ...finance.pixMandates.map((item) => retain('fin_pix_mandate', item.id, financeFactDate([item.factDate], now, timeZone))),
  ];
  // F4-H5: a nota fiscal e o XML ficam como estão (LGPD art. 16, I; classe 5 `nota_fiscal`, do dia da autorização); o cadastro
  // anonimizado fica guardado até o fim da guarda da nota mais recente.
  const fiscalRetentionUntil = fiscal.documents.reduce<string | null>((latest, item) => {
    const until = retentionUntil('nota_fiscal', { factDate: financeFactDate([item.factDate], now, timeZone) }).until;
    return until !== null && (latest === null || until > latest) ? until : latest;
  }, null);
  const recordsUntil = retention.reduce<string | null>((latest, item) => (latest === null || item.retentionUntil > latest ? item.retentionUntil : latest), null);
  const partyRetentionUntil = fiscalRetentionUntil !== null && (recordsUntil === null || fiscalRetentionUntil > recordsUntil) ? fiscalRetentionUntil : recordsUntil;
  const count = (source: RetentionPlanItem['source']) => retention.filter((item) => item.source === source).length;
  const sales = count('sales_document');
  const receivables = count('receivable');
  const contracts = count('sales_contract');
  const financeRetention = retention.filter((item) => item.source.startsWith('fin_'));
  const salesRetention = retention.filter((item) => !item.source.startsWith('fin_'));
  const latest = (items: readonly RetentionPlanItem[]) => items.reduce<string | null>((max, item) => (max === null || item.retentionUntil > max ? item.retentionUntil : max), null);
  const retained = [
    ...(salesRetention.length === 0 ? [] : [
      `nome e documento ligados a ${sales} venda(s)/pedido(s), ${receivables} conta(s) a receber e ${contracts} contrato(s) com cobrança, até ${latest(salesRetention)} (guarda pela matriz por classe documental)`,
    ]),
    // F3-H1: o financeiro novo fica (com o nome e o documento só na guarda; as telas mostram o rótulo).
    ...(financeRetention.length === 0 ? [] : [
      `nome e documento ligados a ${count('fin_document')} título(s) do financeiro (com baixas, razão e cobranças), ${count('fin_bank_transaction')} linha(s) de extrato e ${count('fin_pix_mandate')} Pix Automático(s), até ${latest(financeRetention)} (guarda pela matriz por classe documental)`,
    ]),
    // F4-H5: a nota e o XML não mudam; o motivo legal fica na resposta do pedido.
    ...(fiscal.documents.length === 0 ? [] : [
      `${fiscal.documents.length} nota(s) fiscal(is) em que a pessoa é destinatária, com o XML, sem nenhuma alteração (obrigação de guarda fiscal: LGPD art. 16, I; matriz de guarda classe 5, nota fiscal), até ${fiscalRetentionUntil}`,
    ]),
  ];

  return {
    anonymizedName: anonymizedPartyName(protocol),
    retention,
    partyRetentionUntil,
    erased: [...ANONYMIZATION_ERASED_ITEMS],
    retained,
    ambiguousBankTransactions: ambiguous,
    fiscalDocuments: fiscal.documents.length,
    fiscalRetentionUntil,
    contracts: {
      retainedIds: billed.map((contract) => contract.id),
      erasedIds: input.contracts.filter((contract) => !hasBilling(contract)).map((contract) => contract.id),
    },
    legalBasis: ANONYMIZATION_LEGAL_BASIS,
  };
}

/** F2-FIX12: contrato que o gerador ainda cobra (ativo) ou pode voltar a cobrar (suspenso). */
const BILLING_CONTRACT_STATUSES: ReadonlySet<string> = new Set(['ativo', 'suspenso']);

function isBillingContract(contract: ContractSnapshot): boolean {
  return !contract.deleted && BILLING_CONTRACT_STATUSES.has(contract.status);
}

/** Contrato com cobrança gerada (pelo contador ou pela lista): há obrigação a provar. */
function hasBilling(contract: ContractSnapshot): boolean {
  return contract.billings > 0;
}

/** Guarda do contrato conta da última cobrança; sem data, do dia de negócio (guarda a mais, nunca a menos). */
function contractReferenceDate(contract: ContractSnapshot, now: Date, timeZone: string): string {
  return contract.lastBillingDate && /^\d{4}-\d{2}-\d{2}/u.test(contract.lastBillingDate) ? contract.lastBillingDate : businessToday(now, timeZone);
}

/* ------------------------------------------------------------------------------------------------
 * F2-FIX11: texto livre de contratos e do funil
 * ---------------------------------------------------------------------------------------------- */

/** Título que entra no lugar do título do contrato sem guarda (o mesmo da cópia antiga, FIX10). */
export const ANONYMIZED_CONTRACT_TITLE = 'Contrato de titular anonimizado';
/** O que entra no lugar do documento no texto do contrato com guarda. */
export const REDACTED_DOCUMENT_TEXT = 'documento guardado no registro de guarda';

/** Chaves dos termos (formato da cópia da E3) que não identificam a pessoa — o resto sai. */
const NEUTRAL_TERM_KEYS = ['origem', 'valor', 'statusAntigo', 'assinadoEm', 'dealId', 'invoiceId'] as const;

/**
 * Termos do contrato SEM guarda: fica só o que não identifica a pessoa; o título vira genérico.
 * Nome do cliente, seções, versões, eventos, envelope e qualquer outra chave saem. Nada sobrou: `null`.
 */
export function erasedContractTerms(terms: unknown): Record<string, unknown> | null {
  if (terms === null || typeof terms !== 'object' || Array.isArray(terms)) return null;
  const source = terms as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const key of NEUTRAL_TERM_KEYS) {
    if (source[key] !== undefined && source[key] !== null) kept[key] = source[key];
  }
  if (typeof source.titulo === 'string' && source.titulo.trim()) kept.titulo = ANONYMIZED_CONTRACT_TITLE;
  return Object.keys(kept).length > 0 ? kept : null;
}

/** Conectores do nome que sozinhos não identificam ninguém (não são trocados). */
const NAME_CONNECTORS: ReadonlySet<string> = new Set(['da', 'de', 'di', 'do', 'du', 'das', 'dos', 'e', 'y', 'van', 'von', 'del', 'la', 'le']);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** F2-FIX13: o que entra no lugar do e-mail, do telefone e do endereço no texto guardado. */
export const REDACTED_EMAIL_TEXT = 'e-mail removido';
export const REDACTED_PHONE_TEXT = 'telefone removido';
export const REDACTED_ADDRESS_TEXT = 'endereço removido';

/**
 * O que identifica a pessoa no texto livre. `emails`, `phones` e `addresses` (F2-FIX13) vêm do
 * cadastro, dos contatos e dos endereços lidos ANTES de apagar (o repositório monta).
 */
export interface PartyTraces {
  name: string;
  document: PartyDocument | null;
  emails?: readonly string[];
  phones?: readonly string[];
  /** F2-FIX17: o endereço inteiro (complemento, bairro, cidade com a UF junto e o código IBGE), não só rua, número e CEP. */
  addresses?: ReadonlyArray<PartyAddressTraces>;
}

export interface PartyAddressTraces {
  street?: string | null;
  number?: string | null;
  postalCode?: string | null;
  complement?: string | null;
  district?: string | null;
  city?: string | null;
  state?: string | null;
  cityIbge?: string | null;
}

/** Texto do endereço como sequência de palavras (espaços flexíveis); curto demais (menos de 3 letras) não vira padrão. */
function phrasePattern(value: string | null | undefined): string | null {
  const words = value?.trim().split(/\s+/u).filter(Boolean) ?? [];
  if (words.join(' ').length < 3) return null;
  return words.map(escapeRegExp).join('\\s+');
}

/** Qualquer e-mail (o da pessoa, o do contato ou outro): no texto de um titular anonimizado, sai. */
const ANY_EMAIL_PATTERN = '[\\p{L}\\p{N}._%+\\-]+@[\\p{L}\\p{N}\\-]+(?:\\.[\\p{L}\\p{N}\\-]+)+';
/** Separadores aceitos entre os dígitos de telefone e CEP ("(11) 3333-4444", "13010-000"). */
const DIGIT_GAP = '[\\s().\\-]{0,3}';

function digitsOf(value: string | null | undefined): string {
  return (value ?? '').replace(/\D/gu, '');
}

function digitPattern(digits: string): string {
  return digits.split('').join(DIGIT_GAP);
}

/**
 * Texto do contrato COM guarda (e observações de venda/pedido, F2-FIX13): troca, em qualquer
 * profundidade do JSON (ou num texto solto), o nome inteiro, cada parte do nome (palavra inteira, sem
 * os conectores), o documento (com ou sem máscara), qualquer e-mail, os telefones da pessoa e dos
 * contatos (com ou sem máscara, com ou sem DDD e +55) e o endereço (rua, com o número, e CEP).
 * Chaves, números que não são da pessoa e o resto do texto ficam. O nome e o documento ficam só na guarda.
 * Uma passada só (uma expressão com alternativas, a mais longa primeiro): o texto que entra não é
 * relido — parte do nome igual a uma palavra do genérico ("Titular") não o troca de novo.
 */
export function redactPartyTraces(value: unknown, traces: PartyTraces, replacement: string): unknown {
  const words = traces.name.trim().split(/\s+/u).filter(Boolean);
  const alternatives: Array<{ pattern: string; by: string }> = [];
  // E-mail primeiro: "maria@exemplo.test" sai inteiro (não só a parte "maria").
  for (const email of traces.emails ?? []) {
    if (email.trim()) alternatives.push({ pattern: escapeRegExp(email.trim()), by: REDACTED_EMAIL_TEXT });
  }
  alternatives.push({ pattern: ANY_EMAIL_PATTERN, by: REDACTED_EMAIL_TEXT });
  if (words.length > 0) alternatives.push({ pattern: words.map(escapeRegExp).join('\\s+'), by: replacement });
  const characters = traces.document?.value.replace(/[^0-9A-Za-z]/gu, '') ?? '';
  if (characters.length >= 8) alternatives.push({ pattern: characters.split('').map(escapeRegExp).join('[.\\-/\\s]?'), by: REDACTED_DOCUMENT_TEXT });
  const phones = new Set<string>();
  for (const phone of traces.phones ?? []) {
    let digits = digitsOf(phone);
    if (digits.startsWith('55') && digits.length >= 12) digits = digits.slice(2);
    if (digits.length < 8) continue;
    phones.add(digits);
    // Com DDD guardado, o texto pode trazer só o número local.
    if (digits.length >= 10) phones.add(digits.slice(2));
  }
  for (const digits of [...phones].sort((a, b) => b.length - a.length)) {
    alternatives.push({ pattern: `(?:\\+?55${DIGIT_GAP})?\\(?${digitPattern(digits)}`, by: REDACTED_PHONE_TEXT });
  }
  for (const address of traces.addresses ?? []) {
    const street = address.street?.trim().split(/\s+/u).filter(Boolean) ?? [];
    if (street.join(' ').length >= 4) {
      const number = address.number?.trim();
      const tail = number ? `(?:,?\\s*(?:n[º°o.]?\\s*)?${escapeRegExp(number)})?` : '';
      alternatives.push({ pattern: street.map(escapeRegExp).join('\\s+') + tail, by: REDACTED_ADDRESS_TEXT });
    }
    const postal = digitsOf(address.postalCode);
    if (postal.length === 8) alternatives.push({ pattern: digitPattern(postal), by: REDACTED_ADDRESS_TEXT });
    // F2-FIX17: complemento, bairro e cidade (com a UF colada: "Campinas/SP", "Campinas - SP", "Campinas, SP").
    // A UF sozinha não sai (duas letras apagariam qualquer "SP" do texto).
    for (const part of [address.complement, address.district]) {
      const pattern = phrasePattern(part);
      if (pattern) alternatives.push({ pattern, by: REDACTED_ADDRESS_TEXT });
    }
    const city = phrasePattern(address.city);
    if (city) {
      const state = address.state?.trim();
      const tail = state && /^[A-Za-z]{2}$/u.test(state) ? `(?:\\s*[/,\\-–]\\s*${escapeRegExp(state)})?` : '';
      alternatives.push({ pattern: city + tail, by: REDACTED_ADDRESS_TEXT });
    }
    const ibge = digitsOf(address.cityIbge);
    if (ibge.length === 7) alternatives.push({ pattern: ibge, by: REDACTED_ADDRESS_TEXT });
  }
  for (const word of words) {
    if (word.length >= 3 && !NAME_CONNECTORS.has(word.toLocaleLowerCase('pt-BR'))) alternatives.push({ pattern: escapeRegExp(word), by: replacement });
  }
  // Palavra inteira (letra ou número colado não conta), sem diferença de maiúsculas.
  const expression = new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives.map(({ pattern }) => `(${pattern})`).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
  const redactText = (text: string) => text.replace(expression, (...match: unknown[]) => {
    const index = match.slice(1, alternatives.length + 1).findIndex((group) => group !== undefined);
    return alternatives[index]?.by ?? replacement;
  });
  const walk = (current: unknown): unknown => {
    if (typeof current === 'string') return redactText(current);
    if (Array.isArray(current)) return current.map(walk);
    if (current !== null && typeof current === 'object') {
      return Object.fromEntries(Object.entries(current as Record<string, unknown>).map(([key, item]) => [key, walk(item)]));
    }
    return current;
  };
  return walk(value);
}

/**
 * F2-FIX13: observações do documento de venda da pessoa anonimizada.
 *   - Orçamento (não é documento fiscal, sem guarda): observações e observações fiscais saem; das
 *     internas fica só a marca do PDV com o vendedor e a venda que converteu (o nome digitado no caixa
 *     vira o genérico; o texto antigo `note` sai); texto livre nas internas sai.
 *   - Venda e pedido (guarda legal): o texto fica, com `redactPartyTraces` (nome, documento, e-mail,
 *     telefone e endereço trocados).
 */
export function anonymizedSalesDocumentText(
  doc: { kind: 'orcamento' | 'pedido' | 'venda'; notes: string | null; internalNotes: string | null; fiscalNotes: string | null },
  traces: PartyTraces,
  replacement: string,
): { notes: string | null; internalNotes: string | null; fiscalNotes: string | null } {
  if (doc.kind === 'orcamento') {
    const marker = readPosQuoteMarker(doc.internalNotes);
    const kept = marker ? {
      ...(marker.vendor ? { vendor: marker.vendor } : {}),
      ...(marker.clientName ? { clientName: replacement } : {}),
      ...(marker.convertedSaleId ? { convertedSaleId: marker.convertedSaleId } : {}),
    } : {};
    return { notes: null, internalNotes: Object.keys(kept).length > 0 ? JSON.stringify({ pdvQuote: kept }) : null, fiscalNotes: null };
  }
  const redact = (text: string | null) => (text === null ? null : redactPartyTraces(text, traces, replacement) as string);
  return { notes: redact(doc.notes), internalNotes: redact(doc.internalNotes), fiscalNotes: redact(doc.fiscalNotes) };
}

/**
 * Motivos de perda que ficam (os da tela, o da cópia antiga da E3 e o próprio texto de removido). A
 * mesma lista vai para a função do histórico de etapas (F2-FIX12), que compara sem caixa e sem espaço.
 */
export const KEPT_LOST_REASONS_LIST: readonly string[] = Object.freeze([...CRM_STANDARD_LOST_REASONS, 'Motivo não informado no funil antigo', CRM_LOST_REASON_REMOVED]);
const KEPT_LOST_REASONS: ReadonlySet<string> = new Set(KEPT_LOST_REASONS_LIST.map((reason) => reason.toLocaleLowerCase('pt-BR')));

/** Motivo de perda na anonimização: o padrão fica como está; texto livre (pode citar a pessoa) sai. */
export function anonymizedLostReason(reason: string | null): string | null {
  // F2-FIX13: em branco não cita ninguém — fica como está (como na função do histórico de etapas).
  if (reason === null || reason.trim() === '') return reason;
  return KEPT_LOST_REASONS.has(reason.trim().toLocaleLowerCase('pt-BR')) ? reason : CRM_LOST_REASON_REMOVED;
}

/** Texto gravado na resposta do pedido (sem dado pessoal: só o que saiu, o que ficou e a pendência). */
export function anonymizationResponseText(plan: AnonymizationPlan): string {
  const parts = [
    `Cadastro anonimizado. Apagado: ${plan.erased.join(', ')}.`,
    plan.retained.length > 0 ? `Guardado por obrigação legal: ${plan.retained.join('; ')}.` : 'Nada precisou ser guardado por obrigação legal.',
    `Base legal da guarda: ${plan.legalBasis}.`,
    // F3-FIX7a: homônimo sem documento não é mascarado (seria dado de outra pessoa); fica registrado aqui.
    ...(plan.ambiguousBankTransactions > 0 ? [
      `Extrato: ${plan.ambiguousBankTransactions} linha(s) de extrato só com o nome, sem documento, ficaram como estão porque há outra pessoa com o mesmo nome na empresa (homônimo); não dá para saber de quem são. Confira pela conciliação.`,
    ] : []),
    ANONYMIZATION_PENDING_NOTE,
  ];
  return parts.join(' ');
}
