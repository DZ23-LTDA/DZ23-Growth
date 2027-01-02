import { randomUUID } from 'node:crypto';

import { localTimeOf } from '../../../../shared/src/business-date.js';
import { sameAsMissing } from '../../access-control/record-access.js';
import { DEFAULT_BUSINESS_TIME_ZONE } from '../../companies/business-time-zone.js';
import { eraseMustWait, holdSummary, holdsInForce, waitingFor } from './legal-holds.js';
import { anonymizationResponseText, planPartyAnonymization } from './party-anonymizer.js';
import { buildPartyPersonalDataExport } from './party-personal-data.export.js';
import {
  ANONYMIZING_REQUEST_TYPES,
  EMPTY_FINANCE_COUNTS,
  EMPTY_FISCAL_COUNTS,
  EMPTY_POS_COUNTS,
  PrivacySubjectError,
  SOFIA_MEMORY_UNCHECKED_TEXT,
  SUBJECT_REQUEST_DUE_DAYS,
  SUBJECT_REQUEST_DUE_SOON_DAYS,
  privacyErrors,
} from './subject-requests.types.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { PartyPersonalDataExport } from './party-personal-data.export.js';
import type {
  AnonymizationOutcome,
  LegalHold,
  LegalHoldReason,
  LinkedPartyAnonymizer,
  PendingErases,
  PrivacyParty,
  PrivacySubjectsStore,
  SubjectRequest,
  SubjectRequestChannel,
  SubjectRequestListItem,
  SubjectRequestListQuery,
  SubjectRequestType,
  SubjectScope,
} from './subject-requests.types.js';

/**
 * F2-H3: serviço da LGPD do titular. Regras de negócio sobre a unidade de trabalho
 * (`PrivacySubjectsStore`, Postgres ou memória); acesso por perfil é da rota, e o acesso à PESSOA
 * (ver o cadastro) chega pronto em `authorizeParty` e é reconferido dentro da transação.
 *
 * Auditoria (na mesma transação; falha desfaz): `privacy.subject.request|complete|refuse|export|anonymize`,
 * recurso `privacy_requests`, sem dado pessoal no resumo (só protocolo, tipo e contagens).
 */

const DAY_MS = 86_400_000;

export function formatSubjectProtocol(year: number, sequence: number): string {
  if (!Number.isInteger(year) || year < 2000 || year > 9999) throw new Error('PRIVACY_PROTOCOL_YEAR_INVALID');
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > 999_999) throw privacyErrors.protocolExhausted();
  return `LGPD-${year}-${String(sequence).padStart(6, '0')}`;
}

export function subjectRequestDueAt(openedAt: Date): Date {
  return new Date(openedAt.getTime() + SUBJECT_REQUEST_DUE_DAYS * DAY_MS);
}

/** Ano do protocolo no relógio da empresa (o pedido de 31/12 às 22h é do ano que termina). */
export function protocolYear(now: Date, timeZone: string): number {
  return Number(localTimeOf(now, timeZone).date.slice(0, 4));
}

export function withDueInfo(request: SubjectRequest, now: Date): SubjectRequestListItem {
  const daysToDue = Math.ceil((Date.parse(request.dueAt) - now.getTime()) / DAY_MS);
  const open = request.status === 'aberto' || request.status === 'em_andamento';
  return { ...request, daysToDue, dueSoon: open && daysToDue <= SUBJECT_REQUEST_DUE_SOON_DAYS };
}

export type PrivacyAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

export type PrivacyContext = {
  scope: SubjectScope;
  actorId: string;
  audit: PrivacyAuditWriter;
  /** Lança (403) quando quem pede não vê a pessoa. Reconferido na transação, com a pessoa travada. */
  authorizeParty: (party: PrivacyParty) => void;
};

export interface OpenSubjectRequestCommand {
  requesterName: string;
  channel: SubjectRequestChannel;
  type: SubjectRequestType;
  partyId?: string;
  details?: string;
  idempotencyKey?: string;
}

export interface AnonymizationResult {
  /** `anonymizedAt` nulo: nada foi apagado, o pedido está aguardando (`request.legalHold`). */
  party: Omit<AnonymizationOutcome['party'], 'anonymizedAt'> & { anonymizedAt: string | null };
  request: SubjectRequest;
  erased: string[];
  retained: string[];
  retention: { count: number };
  cleared: AnonymizationOutcome['cleared'];
  /** FIX-F5-O1: o que cada módulo ligado anonimizou (ex.: `{ resource: 'service_orders', anonymized: 1 }`). */
  linked: LinkedAnonymizationResult[];
}

export type LinkedAnonymizationResult = Omit<Awaited<ReturnType<LinkedPartyAnonymizer>>, 'pendingErase'>;

/** Pedido que estava aguardando um processo, depois da tentativa de seguir. */
export interface ResumedRequest {
  request: SubjectRequest;
  /** O que ainda impede, em português para a tela. */
  blockedBy?: string;
}

/** Nova tentativa do que faltava: o cadastro já tinha saído antes, então esta chamada não limpou mais nada nele. */
const NOTHING_CLEARED: AnonymizationOutcome['cleared'] = Object.freeze({
  addresses: 0, contacts: 0, creditChecks: 0, importRows: 0, opportunities: 0, refreshedSearch: 0, legacyRecords: 0, legacyActivityEvents: 0, contracts: 0, lostReasons: 0,
  stageHistoryReasons: 0, salesDocuments: 0, contractAdjustments: 0, quoteLinks: 0, quoteEmails: 0, quoteDecisionEvents: 0,
  finance: EMPTY_FINANCE_COUNTS, fiscal: EMPTY_FISCAL_COUNTS, pos: EMPTY_POS_COUNTS,
});

/**
 * Nome legível de cada recurso que um módulo ligado anonimiza (FIX-F5-O2: o texto ao titular nunca mostra nome interno de
 * sistema — nem o recurso técnico nem a classe de guarda). Módulo novo entra aqui com o nome que a pessoa reconhece.
 */
// FIX-F5-O3 (B8): sem a entrada de `service_orders` — a OS tem texto próprio abaixo (a entrada nunca era lida).
const LINKED_RESOURCE_NAMES: Readonly<Record<string, string>> = {
  appointments: 'Agendamentos',
};

/** Frases da resposta ao titular para o que os módulos ligados anonimizaram (só o que mudou algo). As conversas têm a frase da tarefa, no fim; aqui, só a que não foi procurada. */
export function linkedAnonymizationResponseText(linked: readonly LinkedAnonymizationResult[]): string[] {
  const noPhone = linked.some((item) => item.noPhone === true) ? ['O seu cadastro não tinha telefone, e por isso nenhuma conversa foi procurada por número.'] : [];
  const noEmail = linked.some((item) => item.noEmail === true) ? ['O seu cadastro não tinha e-mail, e por isso as conversas do chat do site em que só o e-mail foi informado não foram procuradas.'] : [];
  return [...noPhone, ...noEmail, ...linked.filter((item) => item.anonymized > 0 && item.resource !== 'conversations').map((item) => {
    if (item.resource === 'service_orders') {
      return `Ordens de serviço: ${item.anonymized} aceite(s) do cliente com nome e documento trocados pelo rótulo; a ordem de serviço e o resumo aceito ficam guardados; as fotos e o traço da assinatura ficam guardados por 5 anos depois do fechamento da ordem de serviço (CDC art. 27) e então são apagados.`;
    }
    const name = Object.prototype.hasOwnProperty.call(LINKED_RESOURCE_NAMES, item.resource) ? LINKED_RESOURCE_NAMES[item.resource] : undefined;
    return name === undefined
      ? `Outros registros do sistema: ${item.anonymized} anonimizado(s).`
      : `${name}: ${item.anonymized} registro(s) anonimizado(s).`;
  })];
}

export class PrivacySubjectsService<Tx = unknown> {
  constructor(
    private readonly store: PrivacySubjectsStore<Tx>,
    private readonly now: () => Date = () => new Date(),
    /** Junção F5 onda 1: anonimizações de outros módulos (aceite da OS), na MESMA transação do pedido. */
    private readonly linkedAnonymizers: readonly LinkedPartyAnonymizer<Tx>[] = [],
    /** SEG-13: o que é achado pelos dados do cadastro (conversas, pelo telefone) sai ANTES de o cadastro ser limpo. */
    private readonly erasersBeforeParty: readonly LinkedPartyAnonymizer<Tx>[] = [],
    /** SEG-13: o que é apagado fora do banco depois do COMMIT; o pedido só fecha quando acabar. */
    private readonly pendingErases?: PendingErases<Tx>,
  ) {}

  /** FUSO-3: o fuso da empresa, na transação aberta (memória sem fuso: o padrão do produto). */
  private async timeZone(tx: Tx, scope: SubjectScope): Promise<string> {
    return this.store.businessTimeZone ? this.store.businessTimeZone(tx, scope) : DEFAULT_BUSINESS_TIME_ZONE;
  }

  /** Registra o pedido. A mesma `idempotencyKey` devolve o mesmo pedido (`replayed: true`). */
  async open(context: PrivacyContext, command: OpenSubjectRequestCommand): Promise<{ request: SubjectRequest; replayed: boolean }> {
    const { scope, actorId } = context;
    const key = command.idempotencyKey ?? null;
    if (key) {
      const replay = await this.store.findByIdempotencyKey(undefined, scope, key);
      if (replay) return { request: await this.authorizedReplay(context, replay, command), replayed: true };
    }
    if (command.partyId) {
      const party = await this.store.getParty(undefined, scope, command.partyId);
      if (!party) throw privacyErrors.partyNotFound();
      context.authorizeParty(party);
    }
    try {
      const request = await this.store.transaction(scope, async (tx) => {
        if (command.partyId) {
          const party = await this.store.getParty(tx, scope, command.partyId, true);
          if (!party) throw privacyErrors.partyNotFound();
          context.authorizeParty(party);
        }
        const openedAt = this.now();
        const year = protocolYear(openedAt, await this.timeZone(tx, scope));
        const protocol = formatSubjectProtocol(year, await this.store.nextProtocolNumber(tx, scope, year));
        const created = await this.store.insertRequest(tx, scope, {
          id: randomUUID(),
          protocol,
          partyId: command.partyId ?? null,
          requesterName: command.requesterName,
          channel: command.channel,
          type: command.type,
          details: command.details ?? null,
          openedAt,
          dueAt: subjectRequestDueAt(openedAt),
          idempotencyKey: key,
          actorId,
        });
        await context.audit({
          action: 'privacy.subject.request',
          resource: 'privacy_requests',
          recordId: created.id,
          summary: `Pedido do titular registrado: ${created.protocol} (${created.type})`,
          scope,
        }, this.store.auditTransaction(tx));
        return created;
      });
      return { request, replayed: false };
    } catch (error) {
      // Corrida com a mesma chave: quem perdeu devolve o pedido de quem ganhou.
      if (key && isUniqueViolation(error)) {
        const replay = await this.store.findByIdempotencyKey(undefined, scope, key);
        if (replay) return { request: await this.authorizedReplay(context, replay, command), replayed: true };
      }
      throw error;
    }
  }

  /**
   * F2-FIX9: o replay da chave devolve o pedido (com `details`/`response`) só a quem vê o titular,
   * como o registro novo; antes, quem conhecesse a chave e o id da pessoa recebia o pedido sem checar.
   */
  private async authorizedReplay(context: PrivacyContext, replay: SubjectRequest, command: OpenSubjectRequestCommand): Promise<SubjectRequest> {
    const request = this.assertReplay(replay, command);
    if (request.partyId) {
      const party = await this.store.getParty(undefined, context.scope, request.partyId);
      if (!party) throw privacyErrors.partyNotFound();
      context.authorizeParty(party);
    }
    return request;
  }

  async list(scope: SubjectScope, query: SubjectRequestListQuery): Promise<{ items: SubjectRequestListItem[]; total: number; page: number; pageSize: number }> {
    const now = this.now();
    const { items, total } = await this.store.listRequests(scope, query, now);
    return { items: items.map((item) => withDueInfo(item, now)), total, page: query.page, pageSize: query.pageSize };
  }

  async get(scope: SubjectScope, id: string): Promise<SubjectRequest | null> {
    return this.store.getRequest(undefined, scope, id);
  }

  /** Conclui (`response`) ou recusa (`reason`) o pedido. Fechado não reabre (409). */
  async close(context: PrivacyContext, id: string, status: 'concluido' | 'recusado', text: string): Promise<SubjectRequest> {
    const { scope, actorId } = context;
    return this.store.transaction(scope, async (tx) => {
      const current = await this.store.getRequest(tx, scope, id, true);
      if (!current) throw privacyErrors.requestNotFound();
      if (current.status === 'concluido' || current.status === 'recusado') throw privacyErrors.requestClosed();
      if (current.erasePending) throw privacyErrors.erasePending();
      if (current.pendingDoubts) throw privacyErrors.doubtsPending(current.pendingDoubts);
      if (current.legalHold && status === 'concluido') throw privacyErrors.legalHold();
      if (current.partyId) {
        const party = await this.store.getParty(tx, scope, current.partyId);
        if (party) context.authorizeParty(party);
      }
      const closed = await this.store.closeRequest(tx, scope, id, { status, response: text, at: this.now(), actorId });
      await context.audit({
        action: status === 'concluido' ? 'privacy.subject.complete' : 'privacy.subject.refuse',
        resource: 'privacy_requests',
        recordId: closed.id,
        summary: status === 'concluido' ? `Pedido do titular concluído: ${closed.protocol}` : `Pedido do titular recusado: ${closed.protocol}`,
        scope,
      }, this.store.auditTransaction(tx));
      return closed;
    });
  }

  /** Exporta os dados pessoais da pessoa. A trilha registra quem exportou (sem os dados). */
  async exportPersonalData(context: PrivacyContext, partyId: string): Promise<PartyPersonalDataExport> {
    const { scope } = context;
    const party = await this.store.getParty(undefined, scope, partyId);
    if (!party) throw privacyErrors.partyNotFound();
    context.authorizeParty(party);
    const source = await this.store.loadPersonalData(scope, partyId);
    if (!source) throw privacyErrors.partyNotFound();
    const exported = buildPartyPersonalDataExport(source, this.now());
    await this.store.transaction(scope, async (tx) => {
      await context.audit({
        action: 'privacy.subject.export',
        resource: 'privacy_requests',
        recordId: partyId,
        summary: `Dados pessoais do titular exportados (${exported.addresses.length} endereço(s), ${exported.contacts.length} contato(s), ${exported.sales.count} documento(s) de venda)`,
        scope,
      }, this.store.auditTransaction(tx));
    });
    return exported;
  }

  /**
   * Anonimiza a pessoa pelo pedido `requestId` (de anonimização ou eliminação, em aberto, da mesma
   * pessoa ou ainda sem pessoa). Com pendência no financeiro (título aberto a receber ou a pagar, cobrança
   * ativa, Pix Automático vivo, pagamento sem título): 409 PARTY_HAS_OPEN_FINANCE (F3-H1); com contrato
   * recorrente ativo ou suspenso: 409 PARTY_HAS_ACTIVE_CONTRACTS (F2-FIX12). Tudo numa
   * transação: cadastro, guarda legal, limpeza do rastro (inclusive do financeiro), pedido concluído e auditoria.
   * SEG-13: com algo a apagar por etapas ou em dúvida, o pedido fica em andamento (`erasePending`, `pendingDoubts`) até a tarefa acabar; ela roda logo
   * depois do COMMIT e, se falhar, sozinha mais tarde. Repetir a chamada com o mesmo pedido tenta de novo na hora.
   * R-SEG-19: com processo aberto ligado à pessoa, nada é apagado e o pedido fica aguardando (`legalHold`).
   */
  async anonymize(context: PrivacyContext, partyId: string, command: { requestId: string; confirm?: boolean }): Promise<AnonymizationResult> {
    if (command.confirm !== true) throw privacyErrors.confirmationRequired();
    const { scope, actorId } = context;
    const party = await this.store.getParty(undefined, scope, partyId);
    if (!party) throw privacyErrors.partyNotFound();
    context.authorizeParty(party);
    const waiting = await this.store.getRequest(undefined, scope, command.requestId);
    if ((waiting?.erasePending || waiting?.pendingDoubts) && waiting.partyId === partyId) {
      return {
        party: { id: party.id, name: party.name, anonymizedAt: party.anonymizedAt ?? waiting.updatedAt, retentionUntil: null },
        request: await this.resumeErase(scope, waiting), erased: [], retained: [], retention: { count: 0 }, cleared: NOTHING_CLEARED, linked: [],
      };
    }

    const result = await this.store.transaction(scope, async (tx): Promise<AnonymizationResult> => {
      const request = await this.store.getRequest(tx, scope, command.requestId, true);
      if (!request) throw privacyErrors.requestNotFound();
      if (request.status === 'concluido' || request.status === 'recusado') throw privacyErrors.requestClosed();
      if (!ANONYMIZING_REQUEST_TYPES.includes(request.type)) throw privacyErrors.typeMismatch();
      if (request.partyId !== null && request.partyId !== partyId) throw privacyErrors.partyMismatch();

      const locked = await this.store.getParty(tx, scope, partyId, true);
      if (!locked) throw privacyErrors.partyNotFound();
      context.authorizeParty(locked);
      const at = this.now();
      const audit = (event: AuditEvent) => context.audit(event, this.store.auditTransaction(tx));
      const mustWait = (records?: ReadonlyArray<{ source: string; sourceId: string }>) => (locked.anonymizedAt !== null ? Promise.resolve(false)
        : eraseMustWait(this.store, tx, { scope, request, partyId, actorId, audit, ...(records ? { records } : {}) }));
      const wait = async (): Promise<AnonymizationResult> => ({
        party: { id: locked.id, name: locked.name, anonymizedAt: null, retentionUntil: null }, request: await this.store.startRequest(tx, scope, request.id, { partyId, actorId }),
        erased: [], retained: [], retention: { count: 0 }, cleared: NOTHING_CLEARED, linked: [],
      });
      if (await mustWait()) return wait();
      const plan = planPartyAnonymization({
        party: { id: locked.id, name: locked.name, document: locked.document, anonymizedAt: locked.anonymizedAt },
        protocol: request.protocol,
        sales: await this.store.salesOf(tx, scope, partyId),
        // F3-FIX8 (E): sem `receivables` aqui — a leitura antiga (workspace_records) saiu na F3-FIX7a. Quem BLOQUEIA a
        // anonimização com título em aberto é `finance` (abaixo): `financeOf` conta, por título da pessoa, as parcelas
        // `aberta`/`parcial` de fin_installments (`documents[].openInstallments`, a receber E a pagar), e
        // `planPartyAnonymization` recusa com 409 PARTY_HAS_OPEN_FINANCE (`openFinanceSummary`), com ou sem cobrança viva.
        // A função do banco (f3_anonymize_party_finance) confere de novo (defesa em profundidade).
        contracts: await this.store.contractsOf(tx, scope, partyId),
        // F3-H1: o financeiro novo, lido ANTES de qualquer gravação (o nome e o documento ainda estão no cadastro).
        finance: await this.store.financeOf(tx, scope, partyId),
        // F4-H5: as notas da pessoa (nota em trânsito recusa; a nota e o XML ficam como estão).
        fiscal: await this.store.fiscalOf(tx, scope, partyId),
        now: at,
        timeZone: await this.timeZone(tx, scope),
      });
      // Processo ligado a uma linha de extrato ou a outro registro que só o plano liga à pessoa.
      if (await mustWait(plan.retention)) return wait();
      const linkedInput: Parameters<LinkedPartyAnonymizer<Tx>>[1] = {
        scope, partyId, actorId, requestId: request.id,
        audit,
      };
      const linked: LinkedAnonymizationResult[] = [];
      let pendingErase: string | undefined;
      for (const erase of this.erasersBeforeParty) {
        const { pendingErase: jobId, ...erased } = await erase(tx, linkedInput);
        pendingErase ??= jobId;
        linked.push(erased);
      }
      const outcome = await this.store.anonymize(tx, scope, {
        partyId,
        previousName: locked.name,
        previousDocument: locked.document,
        contracts: { retainedIds: plan.contracts.retainedIds },
        anonymizedName: plan.anonymizedName,
        protocol: request.protocol,
        partyRetentionUntil: plan.partyRetentionUntil,
        // F3-GUARDA: cada registro leva a base legal DA CLASSE (já no item do plano); o pedido fica com a base geral.
        retention: plan.retention.map((item) => ({ ...item, requestId: request.id, partyId })),
        at,
        actorId,
      });
      // Junção F5 onda 1: o que outros módulos guardam do titular (aceite da OS) sai no mesmo COMMIT; falha desfaz tudo.
      for (const anonymizeLinked of this.linkedAnonymizers) linked.push(await anonymizeLinked(tx, linkedInput));
      // FIX-F5-O1: a resposta ao titular também cita o que os outros módulos anonimizaram (aceite da OS).
      // Sem tarefa, ninguém fala da memória no fim: a ressalva entra já.
      const unchecked = pendingErase === undefined && linked.some((item) => item.memoryUnchecked === true) ? [SOFIA_MEMORY_UNCHECKED_TEXT] : [];
      const response = [anonymizationResponseText(plan), ...linkedAnonymizationResponseText(linked), ...unchecked].join(' ');
      let closed: SubjectRequest;
      if (pendingErase !== undefined && this.pendingErases) {
        await this.pendingErases.hold(tx, scope, pendingErase, { response, legalBasis: plan.legalBasis });
        closed = await this.store.startRequest(tx, scope, request.id, { partyId, actorId });
      } else {
        closed = await this.store.closeRequest(tx, scope, request.id, {
          status: 'concluido', response, legalBasis: plan.legalBasis, ...(request.partyId === null ? { partyId } : {}), at, actorId,
        });
      }
      const finance = outcome.cleared.finance;
      await context.audit({
        action: 'privacy.subject.anonymize',
        resource: 'privacy_requests',
        recordId: request.id,
        summary: `Titular anonimizado pelo pedido ${request.protocol}: ${outcome.cleared.addresses} endereço(s), ${outcome.cleared.contacts} contato(s), `
          + `${outcome.cleared.creditChecks} consulta(s) de crédito e ${outcome.cleared.importRows} linha(s) de importação limpos; `
          // F3-H1: o financeiro (só contagens): fica guardado com o rótulo no lugar do nome.
          + `financeiro: ${finance.documents} título(s), ${finance.charges} cobrança(s), ${finance.bankTransactions} linha(s) de extrato e `
          + `${finance.pixMandates} Pix Automático(s) mascarados e guardados; ${plan.retention.length} registro(s) guardados por obrigação legal; `
          // F4-H5: o fiscal (só contagens): nota e XML intactos; fora do documento, o que saiu.
          + `fiscal: ${outcome.cleared.fiscal.documents} nota(s) intacta(s) (guarda fiscal), ${outcome.cleared.fiscal.providerRequests} corpo(s) de envio cifrado(s) apagado(s), `
          + `${outcome.cleared.fiscal.deliveries} envio(s) com o e-mail removido e ${outcome.cleared.fiscal.autoIssuePendings} pendência(s) da emissão automática redigida(s)`,
        after: { partyId, retentionUntil: plan.partyRetentionUntil, retainedRecords: plan.retention.length, cleared: outcome.cleared,
          // F3-FIX7a: linhas de extrato só com o nome, deixadas sem mascarar por haver homônimo na empresa.
          ambiguousBankTransactions: plan.ambiguousBankTransactions },
        scope,
      }, this.store.auditTransaction(tx));
      return {
        party: outcome.party,
        request: closed,
        erased: plan.erased,
        retained: plan.retained,
        retention: { count: plan.retention.length },
        cleared: outcome.cleared,
        linked,
      };
    });
    return result.request.erasePending || result.request.pendingDoubts ? { ...result, request: await this.resumeErase(scope, result.request) } : result;
  }

  /** Processos registrados para a pessoa, os abertos primeiro. */
  async listLegalHolds(context: PrivacyContext, partyId: string): Promise<LegalHold[]> {
    const party = await this.store.getParty(undefined, context.scope, partyId);
    if (!party) throw privacyErrors.partyNotFound();
    context.authorizeParty(party);
    return this.store.listLegalHolds(context.scope, partyId);
  }

  /** Registra um processo da pessoa. Ela fica travada até o fim: o apagamento em curso termina antes ou já vê o processo. */
  async openLegalHold(context: PrivacyContext, partyId: string, input: { reason: LegalHoldReason; reference?: string; previousPhones?: readonly string[] }): Promise<LegalHold> {
    const { scope, actorId } = context;
    return this.store.transaction(scope, async (tx) => {
      const party = await this.store.getParty(tx, scope, partyId, true);
      if (!party) throw privacyErrors.partyNotFound();
      context.authorizeParty(party);
      const hold = await this.store.insertLegalHold(tx, scope, { partyId, reason: input.reason, reference: input.reference ?? null, ...(input.previousPhones ? { previousPhones: input.previousPhones } : {}), actorId });
      await context.audit({ action: 'privacy.legal_hold.open', resource: 'privacy_requests', recordId: hold.id, summary: 'Processo ligado a um cadastro registrado: o apagamento dos dados dele espera', after: { partyId, motivo: hold.reason }, scope },
        this.store.auditTransaction(tx));
      return hold;
    });
  }

  /** Encerra o processo e retoma na hora os pedidos que ele segurava. */
  async releaseLegalHold(context: PrivacyContext, id: string): Promise<{ hold: LegalHold; resumed: ResumedRequest[] }> {
    const { scope, actorId } = context;
    const hold = await this.store.transaction(scope, async (tx) => {
      const current = await this.store.getLegalHold(tx, scope, id, true);
      if (!current) throw privacyErrors.legalHoldNotFound();
      if (current.partyId !== null) {
        const party = await this.store.getParty(tx, scope, current.partyId);
        // Processo de pessoa que ele não vê: o mesmo 404 do processo inexistente.
        if (party) sameAsMissing(() => context.authorizeParty(party), privacyErrors.legalHoldNotFound);
      }
      if (current.releasedAt !== null) throw privacyErrors.legalHoldReleased();
      const released = await this.store.releaseLegalHold(tx, scope, id, actorId);
      await context.audit({ action: 'privacy.legal_hold.release', resource: 'privacy_requests', recordId: id, summary: 'Processo ligado a um cadastro encerrado', after: { partyId: current.partyId, motivo: current.reason }, scope },
        this.store.auditTransaction(tx));
      return released;
    });
    return { hold, resumed: await this.resumeSuspended(context, await this.store.suspendedRequests(scope, hold.partyId ?? undefined)) };
  }

  /**
   * Quem administra a empresa decide seguir com o apagamento mesmo com processo aberto. Vale só para os processos que a pessoa viu
   * (holdIds): se a lista mudou, nada é decidido e a resposta traz a de agora.
   */
  async decideSuspended(context: PrivacyContext, requestId: string, input: { reason: string; holdIds: readonly string[] }): Promise<ResumedRequest> {
    const { scope, actorId } = context;
    const outcome = await this.store.transaction(scope, async (tx): Promise<{ partyId: string } | { changed: LegalHold[] }> => {
      const request = await this.store.getRequest(tx, scope, requestId, true);
      if (!request) throw privacyErrors.requestNotFound();
      if (request.status === 'concluido' || request.status === 'recusado') throw privacyErrors.requestClosed();
      if (!request.legalHold || request.partyId === null) throw privacyErrors.notSuspended();
      const party = await this.store.getParty(tx, scope, request.partyId, true);
      if (!party) throw privacyErrors.partyNotFound();
      context.authorizeParty(party);
      const holds = await holdsInForce(this.store, tx, { scope, partyId: party.id, suspension: await this.store.suspensionOf(tx, scope, requestId) });
      const { reasons, holdIds } = waitingFor(holds);
      if (holdIds.join() !== [...new Set(input.holdIds)].sort().join()) {
        if (holds.length > 0) await this.store.suspendErase(tx, scope, { requestId, partyId: party.id, reasons, holdIds, actorId });
        return { changed: holds };
      }
      await this.store.decideSuspension(tx, scope, { requestId, reason: input.reason, holdIds, actorId });
      await context.audit({
        action: 'privacy.subject.hold_decision', resource: 'privacy_requests', recordId: requestId,
        summary: `Decidido seguir com o apagamento do pedido ${request.protocol} mesmo com processo aberto`, after: { motivo: input.reason, processos: holds.map(({ id, reason }) => ({ id, motivo: reason })) }, scope,
      }, this.store.auditTransaction(tx));
      return { partyId: party.id };
    });
    if ('changed' in outcome) throw privacyErrors.legalHoldsChanged(outcome.changed.map(holdSummary));
    return (await this.resumeSuspended(context, [{ requestId, partyId: outcome.partyId }]))[0]!;
  }

  /** O que não puder seguir agora (conta em aberto, por exemplo) volta com o motivo e continua no pedido, para tentar depois. */
  private async resumeSuspended(context: PrivacyContext, waiting: ReadonlyArray<{ requestId: string; partyId: string }>): Promise<ResumedRequest[]> {
    const resumed: ResumedRequest[] = [];
    for (const { requestId, partyId } of waiting) {
      try {
        resumed.push({ request: (await this.anonymize(context, partyId, { requestId, confirm: true })).request });
      } catch (error) {
        const request = await this.store.getRequest(undefined, context.scope, requestId);
        if (request) resumed.push({ request, blockedBy: error instanceof PrivacySubjectError ? error.message : 'Não foi possível retomar o apagamento agora. Tente de novo em instantes pelo cadastro da pessoa.' });
      }
    }
    return resumed;
  }

  private async resumeErase(scope: SubjectScope, request: SubjectRequest): Promise<SubjectRequest> {
    await this.pendingErases?.resume(scope, request.id);
    return (await this.store.getRequest(undefined, scope, request.id)) ?? request;
  }

  private assertReplay(replay: SubjectRequest, command: OpenSubjectRequestCommand): SubjectRequest {
    if (replay.type !== command.type || replay.channel !== command.channel || (replay.partyId ?? undefined) !== (command.partyId ?? undefined)) {
      throw privacyErrors.idempotencyReused();
    }
    return replay;
  }
}

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    if ((current as { code?: unknown }).code === '23505') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
