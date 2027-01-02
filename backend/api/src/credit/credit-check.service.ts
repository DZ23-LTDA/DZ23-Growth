import { hkdfSync } from 'node:crypto';

import { isTransientDatabaseError } from '../database/transient-error.js';
import { creditProviderNotConfigured, creditStatusFor, isCreditReport, CreditProviderError } from './credit-check.port.js';

import type { AuditEvent } from '../audit-trail/index.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { PartyScope } from '../parties/index.js';
import type { CreditCheckProvider, CreditReport } from './credit-check.port.js';
import type { CreditCheck, CreditChecksStore, CreditParty } from './credit-checks.repository.js';

/**
 * F2-B5: regras da consulta de crédito que não dependem de HTTP.
 *
 *   1. Dinheiro nunca sai sem confirmação humana (regra 0.8): sem `confirmCost: true` → 400
 *      CREDIT_COST_CONFIRMATION_REQUIRED com o custo estimado; nada chamado, nada gravado.
 *   2. A mesma `idempotencyKey` (mesma pessoa que pede, mesma empresa e pessoa consultada) devolve a
 *      mesma consulta: o id é derivado da chave e a pessoa consultada fica travada na transação, então
 *      dois cliques simultâneos geram UMA cobrança.
 *   3. Consulta de menos de 30 dias é reaproveitada (`reused: true`, nada cobrado), salvo `force`.
 *   4. Sem provedor (CREDIT_PROVIDER=none) → 503 "pronta, aguardando credencial".
 *   5. Consulta feita: grava o resumo, muda `parties.credit_status` pela recomendação e grava
 *      `credit.check` na trilha, tudo na mesma transação. A trilha NÃO leva o resultado detalhado.
 *
 * O provedor é chamado FORA da transação: a conferência termina antes, e a fila da pessoa e da chave continua
 * por uma trava da conexão (`transactionThen`), então dois cliques ainda geram UMA cobrança. Custo conhecido: se a
 * gravação ou a auditoria falharem DEPOIS da resposta paga, a consulta já foi cobrada pelo provedor e não fica
 * registrada (falha fechada: nada sem auditoria).
 */
export const CREDIT_REUSE_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const HISTORY_LIMIT_MAX = 100;

export type CreditApiErrorCode =
  | 'CREDIT_COST_CONFIRMATION_REQUIRED'
  | 'CREDIT_PARTY_DOCUMENT_REQUIRED'
  | 'CREDIT_IDEMPOTENCY_KEY_REUSED'
  | 'CREDIT_PARTY_ANONYMIZED'
  | 'CREDIT_CHECK_NOT_RECORDED'
  | 'PARTY_NOT_FOUND'
  | 'ACCESS_ACTION_DENIED';

/** `{ code, message }` (+ `details`) com status HTTP; o tratador de erros da API devolve como veio. */
export class CreditApiError extends Error {
  readonly expose = true;

  constructor(
    readonly statusCode: number,
    readonly code: CreditApiErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'CreditApiError';
  }
}

export function creditPartyNotFound(): CreditApiError {
  return new CreditApiError(404, 'PARTY_NOT_FOUND', 'Cadastro não encontrado. Confira o endereço ou volte para a lista.');
}

/**
 * Id da consulta pedida com `idempotencyKey`: inquilino + empresa + quem pede + pessoa + chave.
 * Formato UUID versão 8 (RFC 9562, definido pela aplicação), como o id idempotente das pessoas (B3).
 */
export function idempotentCreditCheckId(scope: PartyScope, actorId: string, partyId: string, idempotencyKey: string): string {
  // Derivação determinística (HKDF-SHA256, 16 bytes): mesma entrada → mesmo id. Não é hash de senha
  // (CodeQL js/insufficient-password-hash): é a chave de idempotência virando identificador. A troca
  // de derivação (v1 era SHA-256 direto) não quebra repetição antiga: o replay é decidido pela CHAVE
  // gravada (`findByIdempotencyKey`), não pelo id.
  const material = `f2-b5:credit-check\u0000${scope.tenantId}\u0000${scope.companyId}\u0000${actorId}\u0000${partyId}\u0000${idempotencyKey}`;
  const hex = Buffer.from(hkdfSync('sha256', material, 'dz23:credit-check-id:v2', '', 16)).toString('hex');
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function creditPartyAnonymized(): CreditApiError {
  return new CreditApiError(422, 'CREDIT_PARTY_ANONYMIZED', 'Este cadastro foi anonimizado (LGPD). A consulta de crédito e o histórico dele não ficam mais disponíveis.');
}

export type CreditAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

export type CreditWriteContext = {
  scope: PartyScope;
  actorId: string;
  audit: CreditAuditWriter;
  /** Reconfere, DENTRO da transação e com a pessoa travada, se quem pede pode consultar esta pessoa. */
  authorize: (party: CreditParty) => void;
};

export type CreditCheckCommand = { confirmCost?: boolean; force?: boolean; idempotencyKey: string };

export type CreditCheckResult = { check: CreditCheck; reused: boolean };

type Prepared = { done: CreditCheckResult } | { ask: { provider: CreditCheckProvider; document: Parameters<CreditCheckProvider['check']>[0]['document'] } };

type PaidCheck = { id: string; partyId: string; report: CreditReport; idempotencyKey: string };

/** Cada tentativa já espera até o limite de trava do banco. */
const RECORD_ATTEMPTS = 3;

export class CreditCheckService<Tx = unknown> {
  private readonly store: CreditChecksStore<Tx>;
  private readonly provider: CreditCheckProvider | null;
  private readonly costHintCents: number | null;
  private readonly now: () => Date;

  constructor(dependencies: { store: CreditChecksStore<Tx>; provider: CreditCheckProvider | null; costHintCents: number | null; now?: () => Date }) {
    this.store = dependencies.store;
    this.provider = dependencies.provider;
    this.costHintCents = dependencies.costHintCents;
    this.now = dependencies.now ?? (() => new Date());
  }

  get costHint(): number | null {
    return this.costHintCents;
  }

  getParty(scope: PartyScope, partyId: string): Promise<CreditParty | null> {
    return this.store.getParty(scope, partyId);
  }

  history(scope: PartyScope, partyId: string, limit = 50): Promise<CreditCheck[]> {
    return this.store.list(scope, partyId, Math.min(Math.max(Math.trunc(limit), 1), HISTORY_LIMIT_MAX));
  }

  async request(context: CreditWriteContext, partyId: string, command: CreditCheckCommand): Promise<CreditCheckResult> {
    if (command.confirmCost !== true) {
      throw new CreditApiError(400, 'CREDIT_COST_CONFIRMATION_REQUIRED', this.costHintCents === null
        ? 'A consulta de crédito é paga ao provedor (custo do contrato com a Serasa). Confirme o custo para consultar.'
        : 'A consulta de crédito é paga ao provedor. Confirme o custo estimado para consultar.', { costHintCents: this.costHintCents });
    }
    const { scope, actorId } = context;
    const id = idempotentCreditCheckId(scope, actorId, partyId, command.idempotencyKey);

    return this.store.transactionThen<Prepared, CreditCheckResult>(scope, async (tx, queue) => {
      // A fila antes da leitura: o segundo pedido igual só lê depois que o primeiro gravou.
      await queue(`chave:${command.idempotencyKey}`);
      await queue(`pessoa:${partyId}`);
      const party = await this.store.lockParty(tx, scope, partyId);
      if (!party) throw creditPartyNotFound();
      context.authorize(party);
      // F2-FIX1 (achado 5, LGPD): pessoa anonimizada não é consultada, nem por repetição, nem por
      // reaproveitamento da consulta recente (que traria o resultado de quem foi anonimizado).
      if (party.anonymized) throw creditPartyAnonymized();

      // F2-FIX1 (achado 4): a chave é conferida ANTES do provedor (a trava da chave fica até o fim da
      // transação). Mesma chave, mesma pessoa consultada e mesmo pedinte: a mesma consulta, sem nova
      // cobrança nem nova auditoria. Mesma chave em outra consulta: 409 sem chamar (e pagar) o provedor.
      const sameKey = await this.store.findByIdempotencyKey(tx, scope, command.idempotencyKey);
      if (sameKey) {
        if (sameKey.partyId === partyId && sameKey.requestedBy === actorId) return { done: { check: sameKey, reused: false } };
        throw idempotencyKeyReused();
      }

      if (!command.force) {
        const recent = await this.store.latestSince(tx, scope, partyId, new Date(this.now().getTime() - CREDIT_REUSE_WINDOW_DAYS * DAY_MS));
        if (recent) return { done: { check: recent, reused: true } };
      }

      if (!party.document) {
        throw new CreditApiError(422, 'CREDIT_PARTY_DOCUMENT_REQUIRED', 'Esta pessoa não tem CPF nem CNPJ no cadastro. Preencha o documento para consultar o crédito.');
      }
      if (!this.provider) throw creditProviderNotConfigured();
      return { ask: { provider: this.provider, document: { kind: party.document.kind, value: party.document.value } } };
    }, async (prepared) => {
      if ('done' in prepared) return prepared.done;
      const { provider, document } = prepared.ask;
      const report = await provider.check({ document, purpose: 'concessao_credito' });
      if (!isCreditReport(report) || report.provider !== provider.id) {
        throw new CreditProviderError('CREDIT_PROVIDER_INVALID_RESPONSE', 'O provedor devolveu um relatório em formato inesperado. Nada foi gravado; avise o suporte do DZ23.', 502);
      }
      return this.recordPaid(context, { id, partyId, report, idempotencyKey: command.idempotencyKey });
    });
  }

  /** A consulta já foi paga: o banco ocupado não pode virar um convite a pagar de novo. Insiste; se não der, diz para não repetir. */
  private async recordPaid(context: CreditWriteContext, done: PaidCheck): Promise<CreditCheckResult> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.record(context, done);
      } catch (error) {
        if (!isTransientDatabaseError(error)) throw error;
        if (attempt === RECORD_ATTEMPTS) {
          throw new CreditApiError(503, 'CREDIT_CHECK_NOT_RECORDED',
            'A consulta foi feita e cobrada pelo provedor, mas o resultado não foi gravado. Não consulte de novo agora: avise o suporte do DZ23.');
        }
      }
    }
  }

  /** Grava a consulta feita, a situação da pessoa e a trilha, tudo junto. A pessoa pode ter mudado durante a consulta: confere de novo. */
  private async record(context: CreditWriteContext, done: PaidCheck): Promise<CreditCheckResult> {
    const { scope, actorId } = context;
    const { id, partyId, report, idempotencyKey } = done;
    return this.store.transaction(scope, async (tx) => {
      const party = await this.store.lockParty(tx, scope, partyId);
      if (!party) throw creditPartyNotFound();
      if (party.anonymized) throw creditPartyAnonymized();
      // A tentativa anterior pode ter gravado e a resposta se perdeu.
      const saved = await this.store.findById(tx, scope, id);
      if (saved) return { check: saved, reused: false };
      let check: CreditCheck;
      try {
        check = await this.store.insert(tx, scope, { id, partyId, report, requestedBy: actorId, idempotencyKey, createdAt: this.now() });
      } catch (error) {
        // Mesma chave com outra pessoa consultada (id diferente, chave igual): recusa sem gravar.
        if (isIdempotencyConflict(error)) throw idempotencyKeyReused();
        throw error;
      }
      await this.store.setPartyCreditStatus(tx, scope, partyId, creditStatusFor(report.recommendation), actorId);
      await context.audit({
        action: 'credit.check',
        resource: 'parties',
        recordId: partyId,
        // Sem o resultado (score, faixa, recomendação, valores): só o fato da consulta.
        summary: `Consulta de crédito feita (${report.provider === 'serasa' ? 'Serasa' : 'simulador'}) para ${party.name}`,
        after: { creditCheckId: check.id, provider: report.provider, legalBasis: check.legalBasis },
        scope,
      }, this.store.auditTransaction(tx));
      return { check, reused: false };
    });
  }
}

function idempotencyKeyReused(): CreditApiError {
  return new CreditApiError(409, 'CREDIT_IDEMPOTENCY_KEY_REUSED', 'Esta chave de envio já foi usada em outra consulta. Recarregue a tela e consulte de novo.');
}

function isIdempotencyConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.message === 'CREDIT_CHECK_DUPLICATE') return true;
  const pg = error as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  const code = pg.code ?? pg.cause?.code;
  const constraint = pg.constraint ?? pg.cause?.constraint;
  return code === '23505' && (constraint === 'credit_checks_idempotency_key' || constraint === 'credit_checks_pkey');
}
