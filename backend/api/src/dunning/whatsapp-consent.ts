import { sql } from 'drizzle-orm';

import { businessDateOf, businessToday } from '../../../shared/src/business-date.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { ConsentService, DrizzleMessagingPolicyRepository, MessagingError, MessagingPolicyService, dunningWhatsappPolicy, dunningWhatsappPolicyMany } from '../messaging-policy/index.js';
import { normalizeBrazilPhone } from './channels/channel.port.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/index.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';
import type { ConsentEvent, ConsentSubject, RecordConsentInput } from '../messaging-policy/index.js';
import type { DunningSkipReason } from './channels/channel.port.js';
import type { DunningVisibility } from './dunning.repository.js';
import type { DunningServiceDeps } from './dunning.service.js';

/**
 * F7-B1 (R-F7-32): autorização do cliente para a cobrança por WhatsApp.
 *
 * `exigida` é a regra de toda empresa. `transicao` só existe para quem já cobrava por WhatsApp quando a migração 20270101000400 rodou:
 * a régua continua como estava (a falta de registro não barra) e a empresa vê o aviso e a contagem. Ligar a exigência é só de ida: a
 * trava está no banco. Em nenhum dos dois modos sai mensagem para quem pediu para parar.
 *
 * F7-B7 (R-F7-48): a transição dura `DUNNING_CONSENT_TRANSITION_DAYS` dias, contados no dia da empresa a partir de `created_at` (a
 * entrada da versão). O modo que vale é calculado na leitura: vencido o prazo, a autorização é exigida mesmo que a rotina atrase.
 */
/** O prazo da transição, em dias. É o único lugar: mudar aqui muda a contagem, os avisos e a virada (PEND-153). */
export const DUNNING_CONSENT_TRANSITION_DAYS = 30;
/** Faltando quantos dias o sino avisa, do mais urgente para o menos. */
const ALERT_DAYS = [1, 7, 15] as const;
/** Quem assina a virada feita pelo prazo. */
const DEADLINE_ACTOR = 'sistema:regua-cobranca-autorizacao';
const DAY_MS = 86_400_000;

export type ConsentDeadline = { date: string; daysLeft: number };
/** `date`: primeiro dia em que a autorização é exigida. `daysLeft` zero ou menos: já é. */
export function consentDeadline(startedAt: Date, now: Date, timeZone: string): ConsentDeadline {
  const day = (date: string) => Date.parse(`${date}T00:00:00.000Z`);
  const limit = day(businessDateOf(startedAt, timeZone)) + DUNNING_CONSENT_TRANSITION_DAYS * DAY_MS;
  return { date: new Date(limit).toISOString().slice(0, 10), daysLeft: Math.round((limit - day(businessToday(now, timeZone))) / DAY_MS) };
}
/** O aviso do sino: um por marco, sempre com o mesmo id enquanto o marco vale. */
export function consentAlert(deadline: ConsentDeadline): { id: string; deadline: string; daysLeft: number } | null {
  if (deadline.daysLeft <= 0) return null;
  const mark = ALERT_DAYS.find((days) => deadline.daysLeft <= days);
  return mark === undefined ? null : { id: `whatsapp-autorizacao:${deadline.date}:${mark}`, deadline: deadline.date, daysLeft: deadline.daysLeft };
}

export type DunningConsentMode = 'transicao' | 'exigida';
export type WhatsappPolicy = DunningServiceDeps<DatabaseTransaction>['whatsappPolicy'];
export type DunningConsentSituation = {
  mode: DunningConsentMode;
  activatedAt: string | null;
  /** Só na transição: o dia em que a autorização passa a ser exigida e quantos dias faltam. */
  deadline: string | null;
  daysLeft: number | null;
  /** Clientes com parcela a receber em aberto e telefone, que ainda não pediram para sair. */
  customers: number;
  /** Destes, os que deixam de receber por WhatsApp quando a autorização é exigida. */
  withoutConsent: number;
  template: { name: string; language: string; approved: boolean } | null;
  warning: string | null;
};
export type ManualCollectionItem = {
  partyId: string; partyName: string; openCents: number; oldestDueDate: string;
  installments: Array<{ installmentId: string; dueDate: string; openCents: number }>;
};
export type BatchConsentResult = { partyId: string; status: 'registrada' | 'ja_registrada' | 'nao_registrada'; code?: string };

const ERRORS = {
  DUNNING_CONSENT_COUNT_CHANGED: 'O número de clientes sem autorização mudou. Confira de novo antes de ligar.',
  DUNNING_CONSENT_ALREADY_REQUIRED: 'A exigência de autorização já está ligada.',
  DUNNING_CONSENT_TEMPLATE_NOT_APPROVED: 'O modelo da cobrança não aparece como aprovado. Atualize a lista de modelos em Configurações antes de ligar; senão, nenhuma cobrança sairia por WhatsApp.',
} as const;
export class DunningConsentError extends Error {
  readonly statusCode = 409;
  readonly expose = true;

  constructor(readonly code: keyof typeof ERRORS, readonly details: Record<string, unknown> = {}) {
    super(ERRORS[code]);
    this.name = 'DunningConsentError';
  }
}

const inScope = (scope: FinanceScope, alias: 'c' | 'p' | 'i' | 'm' | 's') => sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId}`;
const jsonList = (values: readonly string[]) => sql`(SELECT jsonb_array_elements_text(${JSON.stringify(values)}::jsonb))`;

export async function dunningConsentMode(tx: DatabaseTransaction, scope: FinanceScope, now: Date = new Date()): Promise<{ mode: DunningConsentMode; activatedAt: string | null; transition: ConsentDeadline | null }> {
  const row = (await tx.execute(sql`SELECT c.mode, c.activated_at, c.created_at FROM public.messaging_dunning_consent AS c WHERE ${inScope(scope, 'c')}`)).rows[0] as
    { mode: DunningConsentMode; activated_at: Date | string | null; created_at: Date | string } | undefined;
  const activatedAt = row?.activated_at ? new Date(row.activated_at).toISOString() : null;
  // Sem linha é empresa nova: nasce exigindo.
  if (row?.mode !== 'transicao') return { mode: 'exigida', activatedAt, transition: null };
  const transition = consentDeadline(new Date(row.created_at), now, await readCompanyTimeZone(tx, scope));
  return { mode: transition.daysLeft > 0 ? 'transicao' : 'exigida', activatedAt, transition };
}

/** O que ainda não era conferido antes da F7: só isto a transição deixa passar. */
const NEW_RULES: readonly DunningSkipReason[] = ['whatsapp_sem_consentimento', 'whatsapp_sem_modelo_aprovado'];

/** A política da A3 na régua, com a transição de quem já cobrava. Erro de leitura sobe: a régua não envia. */
export function dunningConsentPolicy(now: () => Date = () => new Date()): WhatsappPolicy {
  const decide = dunningWhatsappPolicy(new MessagingPolicyService(new DrizzleMessagingPolicyRepository()));
  return async (tx, scope, message) => {
    const reason = await decide(tx, scope, message);
    if (reason === null || !NEW_RULES.includes(reason)) return reason;
    return (await dunningConsentMode(tx, scope, now())).mode === 'transicao' ? null : reason;
  };
}

export type DunningConsentContext = {
  actorId: string;
  audit: (tx: DatabaseTransaction, event: { action: string; resource: string; recordId?: string; summary: string; after: Record<string, unknown> }) => Promise<void>;
  authorize: (subject: ConsentSubject) => boolean;
};

export class DunningConsentService {
  private readonly repository = new DrizzleMessagingPolicyRepository();
  private readonly policyMany = dunningWhatsappPolicyMany(this.repository);
  private readonly consents: ConsentService<DatabaseTransaction>;

  constructor(private readonly transaction: <T>(scope: FinanceScope, work: (tx: DatabaseTransaction) => Promise<T>) => Promise<T>, private readonly now: () => Date = () => new Date()) {
    this.consents = new ConsentService({ repository: this.repository, transaction });
  }

  situation(scope: FinanceScope): Promise<DunningConsentSituation> {
    return this.transaction(scope, (tx) => this.read(tx, scope));
  }

  private async read(tx: DatabaseTransaction, scope: FinanceScope): Promise<DunningConsentSituation> {
    const { mode, activatedAt, transition } = await dunningConsentMode(tx, scope, this.now());
    const running = mode === 'transicao' ? transition : null;
    const policy = (await tx.execute(sql`SELECT p.whatsapp_template_name AS name, p.whatsapp_template_language AS language FROM public.fin_dunning_policies AS p
      WHERE ${inScope(scope, 'p')} AND p.is_default`)).rows[0] as { name: string | null; language: string } | undefined;
    const template = policy?.name ? await this.repository.findTemplate(tx, scope, policy.name, policy.language) : null;
    const { customers, withoutConsent } = await this.count(tx, scope);
    return {
      mode, activatedAt, deadline: running?.date ?? null, daysLeft: running?.daysLeft ?? null, customers, withoutConsent,
      template: policy?.name ? { name: policy.name, language: policy.language, approved: template?.status === 'APPROVED' && template.supported } : null,
      warning: mode === 'transicao'
        ? `A cobrança por WhatsApp ainda sai para ${withoutConsent} cliente(s) sem autorização registrada. A Meta exige a autorização e pode bloquear o número da empresa. Registre as autorizações que você já tem. Em ${running!.date.split('-').reverse().join('/')} a autorização passa a ser exigida, e quem ficar sem ela vai para a lista de cobrar à mão.`
        : null,
    };
  }

  /**
   * Quem deixaria de receber. A resposta de cada cliente vem da mesma decisão que a régua usa, lida em lote: o número de consultas não
   * cresce com o número de clientes. Quem não tem nenhum registro de autorização nem contato ligado não pode ter permissão.
   */
  private async count(tx: DatabaseTransaction, scope: FinanceScope): Promise<{ customers: number; withoutConsent: number }> {
    const rows = (await tx.execute(sql`
      SELECT p.id, COALESCE(bc.phone, p.mobile, p.phone) AS phone,
             (EXISTS (SELECT 1 FROM public.messaging_consent_events AS s WHERE s.tenant_id = p.tenant_id AND s.company_id = p.company_id AND s.party_id = p.id)
              OR EXISTS (SELECT 1 FROM public.inbox_contacts AS c WHERE c.tenant_id = p.tenant_id AND c.company_id = p.company_id AND c.party_id = p.id)) AS known
        FROM public.parties AS p
        LEFT JOIN LATERAL (SELECT c.phone FROM public.party_contacts AS c WHERE c.tenant_id = p.tenant_id AND c.company_id = p.company_id AND c.party_id = p.id
          AND c.deleted_at IS NULL AND c.is_billing ORDER BY c.position, c.created_at LIMIT 1) AS bc ON true
       WHERE ${inScope(scope, 'p')} AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM public.fin_party_dunning_prefs AS pr WHERE pr.tenant_id = p.tenant_id AND pr.company_id = p.company_id AND pr.party_id = p.id
           AND (pr.opted_out OR (pr.channels IS NOT NULL AND NOT ('whatsapp' = ANY (pr.channels)))))
         AND EXISTS (SELECT 1 FROM public.fin_documents AS d JOIN public.fin_installments AS i ON i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id
           WHERE d.tenant_id = p.tenant_id AND d.company_id = p.company_id AND d.party_id = p.id AND d.direction = 'receber' AND d.status = 'ativo'
             AND i.status IN ('aberta', 'parcial') AND NOT i.dunning_paused)`)).rows as Array<{ id: string; phone: string | null; known: boolean }>;
    const reachable = rows.flatMap((row) => { const phone = normalizeBrazilPhone(row.phone); return phone ? [{ partyId: row.id, phone, known: row.known }] : []; });
    const answers = await this.policyMany(tx, scope, reachable.filter((row) => row.known));
    let customers = 0;
    let withoutConsent = 0;
    for (const { partyId } of reachable) {
      const reason = answers.has(partyId) ? answers.get(partyId) : 'whatsapp_sem_consentimento';
      if (reason === 'cliente_optou_por_nao_receber') continue;
      customers += 1;
      if (reason === 'whatsapp_sem_consentimento') withoutConsent += 1;
    }
    return { customers, withoutConsent };
  }

  /** Avisos do sino (R-F7-48): no máximo um, o do marco atual. */
  alerts(scope: FinanceScope): Promise<Array<{ id: string; deadline: string; daysLeft: number; withoutConsent: number }>> {
    return this.transaction(scope, async (tx) => {
      const { transition } = await dunningConsentMode(tx, scope, this.now());
      const alert = transition ? consentAlert(transition) : null;
      return alert ? [{ ...alert, withoutConsent: (await this.count(tx, scope)).withoutConsent }] : [];
    });
  }

  /** O prazo venceu: grava a virada, uma vez, com quem ficou sem autorização. `false` = não havia o que virar. */
  expireTransition(scope: FinanceScope, audit: DunningConsentContext['audit']): Promise<boolean> {
    return this.transaction(scope, async (tx) => {
      const { mode, transition } = await dunningConsentMode(tx, scope, this.now());
      if (!transition || mode === 'transicao') return false;
      const { withoutConsent } = await this.count(tx, scope);
      const saved = await tx.execute(sql`
        UPDATE public.messaging_dunning_consent AS c SET mode = 'exigida', activated_at = ${this.now().toISOString()}::timestamptz, activated_by = ${DEADLINE_ACTOR}, without_consent = ${withoutConsent}
         WHERE ${inScope(scope, 'c')} AND c.mode = 'transicao' RETURNING c.mode`);
      if (saved.rows.length !== 1) return false;
      await audit(tx, { action: 'dunning.whatsapp_consent.required', resource: 'fin_dunning_policies', summary: 'Cobrança por WhatsApp passou a exigir autorização: o prazo acabou', after: { mode: 'exigida', withoutConsent, deadline: transition.date } });
      return true;
    });
  }

  /** Liga a exigência, só de ida, depois de quem liga confirmar o número que viu. */
  activate(scope: FinanceScope, seen: number, context: Pick<DunningConsentContext, 'actorId' | 'audit'>): Promise<DunningConsentSituation> {
    return this.transaction(scope, async (tx) => {
      const before = await this.read(tx, scope);
      if (before.activatedAt) throw new DunningConsentError('DUNNING_CONSENT_ALREADY_REQUIRED');
      if (before.withoutConsent !== seen) throw new DunningConsentError('DUNNING_CONSENT_COUNT_CHANGED', { withoutConsent: before.withoutConsent });
      if (before.template && !before.template.approved) throw new DunningConsentError('DUNNING_CONSENT_TEMPLATE_NOT_APPROVED');
      const saved = await tx.execute(sql`
        INSERT INTO public.messaging_dunning_consent AS c (tenant_id, company_id, mode, activated_at, activated_by, without_consent)
        VALUES (${scope.tenantId}, ${scope.companyId}, 'exigida', pg_catalog.now(), ${context.actorId}, ${seen})
        ON CONFLICT (tenant_id, company_id) DO UPDATE SET mode = 'exigida', activated_at = EXCLUDED.activated_at, activated_by = EXCLUDED.activated_by, without_consent = EXCLUDED.without_consent
          WHERE c.mode = 'transicao'
        RETURNING c.mode`);
      if (saved.rows.length !== 1) throw new DunningConsentError('DUNNING_CONSENT_ALREADY_REQUIRED');
      await context.audit(tx, { action: 'dunning.whatsapp_consent.required', resource: 'fin_dunning_policies', summary: 'Cobrança por WhatsApp passou a exigir autorização registrada', after: { mode: 'exigida', withoutConsent: seen } });
      return this.read(tx, scope);
    });
  }

  /**
   * "Cobrar à mão": parcelas em aberto cujo WhatsApp foi pulado por falta de autorização e que nenhum outro canal alcançou nem vai
   * alcançar. Alimenta a tela e o sino. Some sozinha quando a parcela é paga ou outra mensagem sai.
   */
  manualCollection(scope: FinanceScope, visibility: DunningVisibility): Promise<{ count: number; items: ManualCollectionItem[] }> {
    return this.transaction(scope, async (tx) => {
      const conditions: SQL[] = [];
      if (visibility.ownerId !== undefined) conditions.push(sql`i.owner_id = ${visibility.ownerId}`);
      if (visibility.costCenterIds !== 'all') conditions.push(sql`NOT EXISTS (SELECT 1 FROM public.fin_allocations AS a WHERE a.tenant_id = i.tenant_id AND a.company_id = i.company_id
        AND a.document_id = i.document_id AND (a.cost_center_id IS NULL OR a.cost_center_id::text NOT IN ${jsonList(visibility.costCenterIds)}))`);
      if (visibility.bankAccountIds !== 'all') conditions.push(sql`(i.expected_bank_account_id IS NULL OR i.expected_bank_account_id::text IN ${jsonList(visibility.bankAccountIds)})`);
      const rows = (await tx.execute(sql`
        SELECT p.id AS party_id, p.name, i.id, i.due_date::text AS due_date, (i.amount_cents - i.paid_cents)::text AS open_cents
          FROM public.fin_installments AS i
          JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
          JOIN public.parties AS p ON p.tenant_id = d.tenant_id AND p.company_id = d.company_id AND p.id = d.party_id
         WHERE ${inScope(scope, 'i')} AND d.direction = 'receber' AND d.status = 'ativo' AND i.status IN ('aberta', 'parcial') AND NOT i.dunning_paused
           AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
           AND EXISTS (SELECT 1 FROM public.fin_dunning_messages AS m WHERE m.tenant_id = i.tenant_id AND m.company_id = i.company_id AND m.installment_id = i.id
             AND m.channel = 'whatsapp' AND m.status = 'pulada' AND m.skip_reason = 'whatsapp_sem_consentimento')
           AND NOT EXISTS (SELECT 1 FROM public.fin_dunning_messages AS m WHERE m.tenant_id = i.tenant_id AND m.company_id = i.company_id AND m.installment_id = i.id
             AND m.status IN ('enviada', 'agendada'))
           ${conditions.length > 0 ? sql`AND ${sql.join(conditions, sql` AND `)}` : sql``}
         ORDER BY i.due_date, i.id LIMIT 1000`)).rows as Array<{ party_id: string; name: string; id: string; due_date: string; open_cents: string }>;
      const items = new Map<string, ManualCollectionItem>();
      for (const row of rows) {
        const item = items.get(row.party_id) ?? { partyId: row.party_id, partyName: row.name, openCents: 0, oldestDueDate: row.due_date, installments: [] };
        const openCents = Number(row.open_cents);
        item.openCents += openCents;
        item.installments.push({ installmentId: row.id, dueDate: row.due_date, openCents });
        items.set(row.party_id, item);
      }
      return { count: items.size, items: [...items.values()] };
    });
  }

  /**
   * Autorizações que a empresa já tem no papel, na ficha ou no contrato. Uma transação e um evento por cliente, com a origem, o texto
   * mostrado e quem registrou. Quem pediu para sair NÃO volta por aqui: só uma a uma, na ficha da pessoa.
   */
  async recordBatch(scope: FinanceScope, input: { partyIds: readonly string[]; key: string } & Pick<RecordConsentInput, 'origin' | 'occurredAt'> & { noticeText: string }, context: DunningConsentContext): Promise<BatchConsentResult[]> {
    const results: BatchConsentResult[] = [];
    for (const partyId of new Set(input.partyIds.map((id) => id.toLowerCase()))) {
      try {
        const current = await this.consents.view(scope, { partyId }, { authorize: context.authorize });
        if (current.status.utilidade.status === 'revogado' || current.dunningOptOut) { results.push({ partyId, status: 'nao_registrada', code: 'MESSAGING_OPTED_OUT' }); continue; }
        const saved = await this.consents.record(scope, { partyId }, {
          action: 'concedido', purpose: 'utilidade', origin: input.origin, noticeText: input.noticeText, idempotencyKey: `lote:${input.key}:${partyId}`, ...(input.occurredAt ? { occurredAt: input.occurredAt } : {}),
        }, { actorId: context.actorId, authorize: context.authorize, audit: (tx, event) => this.auditBatch(tx, scope, partyId, event, context) });
        results.push({ partyId, status: saved.replayed ? 'ja_registrada' : 'registrada' });
      } catch (error) {
        // Um cliente com problema não derruba os outros; falha que não é do cliente (banco, trilha) sobe.
        if (!(error instanceof MessagingError)) throw error;
        results.push({ partyId, status: 'nao_registrada', code: error.code });
      }
    }
    return results;
  }

  private async auditBatch(tx: DatabaseTransaction, scope: FinanceScope, partyId: string, event: ConsentEvent, context: DunningConsentContext): Promise<void> {
    // O SAIR pode ter chegado entre a conferência e aqui: o evento anterior ao nosso diz, e a transação inteira volta.
    const subject = await this.repository.partySubject(tx, scope, partyId);
    const previous = subject ? (await this.repository.listEvents(tx, scope, subject, 2))[1] : undefined;
    if (previous?.action === 'revogado') throw new MessagingError('MESSAGING_CONSENT_INVALID', { reason: 'revogado' });
    await context.audit(tx, { action: 'messaging.consent.granted', resource: 'parties', recordId: partyId, summary: 'Autorização de mensagens registrada em lote',
      after: { eventId: event.id, purpose: event.purpose, origin: event.origin, batch: true } });
  }
}
