import { sql } from 'drizzle-orm';

import { platformSender } from '../../email/sender-policy.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';

/*
 * Segundo fator obrigatório (DEC-90) para dono, administrador e quem mexe com dinheiro, contratos, notas, acessos, consulta de crédito ou pedidos de privacidade, e para todos na empresa que
 * assim pedir. Quem precisa e até quando é decidido no banco (função second_factor_state), por pessoa e não por empresa: trocar de
 * empresa, de aparelho ou de papel não recomeça o prazo.
 *
 *   not_required  a pessoa não precisa
 *   recommended   precisa, mas ainda não é exigido (ou ela não tem como ativar agora): usa tudo, com o convite para ativar
 *   protected     tem chave de acesso ou aplicativo, e a sessão foi provada com ele
 *   grace         nunca ativou e está dentro dos 7 dias: usa tudo, com aviso
 *   setup         o prazo acabou e não há método: só ativa
 *   confirm       há método, mas esta sessão não o usou: só confirma, dentro ou fora do prazo
 *   review        só restam chaves suspensas pela redefinição de senha: só reativa ou usa um código de recuperação, dentro ou fora do prazo
 *
 * A exigência começa quando o primeiro e-mail de verdade sai pelo provedor: sem e-mail, quem perdesse o aparelho ou entrasse por convite
 * ficaria preso. Depois de começar, não há volta: se o e-mail parar, quem já tem método continua precisando dele.
 *
 * Chave de acesso e aplicativo contam. Código por mensagem de texto não conta, e códigos de recuperação sozinhos também não.
 */
export type SecondFactorStatus = 'not_required' | 'recommended' | 'protected' | 'grace' | 'setup' | 'confirm' | 'review';
export type SecondFactorState = { required: boolean; status: SecondFactorStatus; dueAt: string | null };
/** O que o banco responde sobre a pessoa e a sessão. */
export type SecondFactorFacts = {
  required: boolean; dueAt: Date | null; overdue: boolean; activePasskeys: number; suspendedPasskeys: number; totp: boolean; proven: boolean;
  enforced: boolean;
  /** false: sem e-mail comprovado e sem envio de e-mail, a pessoa não tem como cadastrar um método. */
  canEnroll: boolean;
};
/** Por que a exigência ainda não vale, ou por que um e-mail não sairia agora. */
export type EmailProblem = 'EMAIL_PROVIDER_NOT_CONFIGURED' | 'EMAIL_SENDER_NOT_ALLOWED';
/** `stopsAt`: quando a chave de integração de quem a criou para; null: não para. `waitingNotice`: o prazo venceu e nenhum aviso foi entregue; `stopsAt` é o limite. */
export type KeyStop = { stopsAt: string | null; stopped: boolean; waitingNotice: boolean };
/** O envio de e-mail visto deste servidor. `error`: a proteção já é exigida e ele não consegue mandar. */
export type EmailHealth = { status: 'ok' | 'error' | 'not_configured'; reasonCode: EmailProblem | null };

const NOT_REQUIRED: SecondFactorState = Object.freeze({ required: false, status: 'not_required', dueAt: null });
const DOES_NOT_STOP: KeyStop = Object.freeze({ stopsAt: null, stopped: false, waitingNotice: false });
/** De quanto em quanto tempo se pergunta de novo enquanto não vale, e se escreve no registro o motivo. */
const ENFORCED_RECHECK_MS = 60_000;
const REASON_LOG_MS = 60 * 60_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

/** Situações em que a pessoa usa o sistema inteiro. */
export function secondFactorAllowsUse(status: SecondFactorStatus): boolean {
  return status === 'not_required' || status === 'recommended' || status === 'protected' || status === 'grace';
}

/** A sessão nasceu, ou foi confirmada, com os dois fatores? Chave que não conferiu a pessoa precisa da senha junto. */
export function provesSecondFactor(authenticationMethods: readonly string[]): boolean {
  return ['webauthn', 'otp', 'recovery'].some((mark) => authenticationMethods.includes(mark))
    || (authenticationMethods.includes('hwk') && authenticationMethods.includes('pwd'));
}

export function secondFactorStateFrom(facts: SecondFactorFacts): SecondFactorState {
  if (!facts.required) return NOT_REQUIRED;
  const state = (status: SecondFactorStatus): SecondFactorState => ({ required: true, status, dueAt: facts.dueAt?.toISOString() ?? null });
  const hasMethod = facts.activePasskeys > 0 || facts.totp;
  if (!facts.enforced) return { required: true, status: hasMethod ? 'protected' : 'recommended', dueAt: null };
  if (hasMethod) return state(facts.proven ? 'protected' : 'confirm');
  if (facts.suspendedPasskeys > 0 && !facts.proven) return state('review');
  if (!facts.overdue) return state('grace');
  return state(facts.canEnroll ? 'setup' : 'recommended');
}

export class SecondFactorPolicy {
  private enforcedSince: Date | undefined;
  private checkedAt = 0;
  private reasonLoggedAt = 0;

  /** `production`: sem banco não há resposta, e quem chama responde 503. Fora dela, sem banco, nada é exigido: chave de acesso só existe nele. */
  constructor(
    private readonly database: DatabaseService, private readonly production: boolean,
    private readonly config?: Pick<ConfigService, 'get'>, private readonly log?: Record<'warn' | 'error', (payload: object, message: string) => void>,
  ) {}

  /** Já é exigido? Uma vez sim, sempre sim. Sem conseguir ler, lança: quem chama recusa. */
  async enforced(): Promise<boolean> {
    if (this.enforcedSince) return true;
    if (Date.now() - this.checkedAt < ENFORCED_RECHECK_MS) return false;
    if (!await this.available()) return false;
    const result = await this.database.getClient().execute(sql`SELECT public.second_factor_enforced_since() AS since`);
    const since = (result.rows as Array<{ since: string | Date | null }>)[0]?.since;
    if (since) {
      this.enforcedSince = new Date(since);
      const reasonCode = this.emailProblem();
      if (reasonCode) {
        this.log?.error(
          { event: 'second_factor_api_without_email', reasonCode },
          'o segundo fator já é exigido e a API não está configurada para mandar e-mail: confira RESEND_API_KEY e SMTP_FROM neste processo',
        );
      }
    }
    this.checkedAt = Date.now();
    if (!since && Date.now() - this.reasonLoggedAt > REASON_LOG_MS) {
      this.reasonLoggedAt = Date.now();
      this.log?.warn(
        { event: 'second_factor_only_recommended', reasonCode: this.emailProblem() ?? 'EMAIL_DELIVERY_NOT_CONFIRMED' },
        'o segundo fator está só recomendado: a exigência começa depois do primeiro e-mail aceito pelo provedor',
      );
    }
    return Boolean(since);
  }

  /** undefined: este servidor está configurado para mandar e-mail. */
  emailProblem(): EmailProblem | undefined {
    if (!this.config?.get('RESEND_API_KEY')) return 'EMAIL_PROVIDER_NOT_CONFIGURED';
    return platformSender(this.config) ? undefined : 'EMAIL_SENDER_NOT_ALLOWED';
  }

  async emailHealth(): Promise<EmailHealth> {
    const reasonCode = this.emailProblem() ?? null;
    if (!reasonCode) return { status: 'ok', reasonCode };
    return { status: await this.enforced() ? 'error' : 'not_configured', reasonCode };
  }

  /** Também começa o prazo, na primeira vez em que a pessoa precisa. */
  async stateOf(userId: string, sessionId?: string): Promise<SecondFactorState> {
    if (!await this.available() || (!this.production && !UUID.test(userId))) return NOT_REQUIRED;
    const enforced = await this.enforced();
    const result = await this.database.getClient().execute(sql`
      SELECT required, due_at, overdue, active_passkeys, suspended_passkeys, totp, proven, email_proven
        FROM public.second_factor_state(${userId}::uuid, ${sessionId && UUID.test(sessionId) ? sessionId : null}::uuid, ${enforced})
    `);
    const row = (result.rows as Array<Record<string, unknown>>)[0];
    if (!row) throw new Error('SECOND_FACTOR_STATE_UNREADABLE');
    return secondFactorStateFrom({
      required: row.required === true,
      dueAt: row.due_at ? new Date(row.due_at as string | Date) : null,
      overdue: row.overdue === true,
      activePasskeys: Number(row.active_passkeys),
      suspendedPasskeys: Number(row.suspended_passkeys),
      totp: row.totp === true,
      proven: row.proven === true,
      enforced,
      canEnroll: row.email_proven === true || this.emailProblem() === undefined,
    });
  }

  /** Esta sessão usou o segundo fator. Vale até ela acabar; a troca de empresa leva a marca junto. */
  async markSession(sessionId: string): Promise<void> {
    if (!await this.available() || !UUID.test(sessionId)) return;
    await this.database.withSessionScope({ sessionId }, (transaction) => transaction.execute(sql`
      UPDATE public.auth_sessions SET second_factor_at = now() WHERE id = ${sessionId}::uuid AND status = 'active'
    `));
  }

  /** Esta sessão já usou o segundo fator? */
  async sessionProven(sessionId: string): Promise<boolean> {
    if (!UUID.test(sessionId) || !await this.available()) return false;
    const result = await this.database.withSessionScope({ sessionId }, (transaction) => transaction.execute(sql`
      SELECT second_factor_at IS NOT NULL AS proven FROM public.auth_sessions WHERE id = ${sessionId}::uuid AND status = 'active'
    `));
    return (result.rows as Array<{ proven: boolean }>)[0]?.proven === true;
  }

  /**
   * Chave de integração de quem não ativou a proteção: quando para. Para depois do prazo e de um dia inteiro com o aviso entregue ao
   * criador ou a um dono; sem aviso entregue, 30 dias depois do prazo. Quem fica sem método depois de 30 dias ou mais protegido tem
   * 7 dias desde a remoção; com menos, vale a data anterior. `use`: a chave está sendo usada agora, e o prazo do criador começa se ainda não começou.
   */
  async keyStopOf(userId: string, use: boolean): Promise<KeyStop> {
    if (!UUID.test(userId) || !await this.available() || !await this.enforced()) return DOES_NOT_STOP;
    const result = await this.database.getClient().execute(sql`
      SELECT stops_at, stopped, waiting_notice FROM public.second_factor_key_stop(${userId}::uuid, true, ${use})
    `);
    const row = (result.rows as Array<{ stops_at: string | Date | null; stopped: boolean; waiting_notice: boolean }>)[0];
    if (!row) throw new Error('SECOND_FACTOR_KEY_STOP_UNREADABLE');
    return { stopsAt: row.stops_at ? new Date(row.stops_at).toISOString() : null, stopped: row.stopped, waitingNotice: row.waiting_notice };
  }

  private async available(): Promise<boolean> {
    const health = await this.database.health();
    if (health.status === 'connected') return true;
    if (this.production) throw new Error('SECOND_FACTOR_STATE_UNAVAILABLE');
    return false;
  }
}
