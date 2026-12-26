import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { InMemoryBusinessTimeZones, companyTimeZoneSql, readCompanyTimeZone } from '../companies/business-time-zone.js';
import { versionAfter, versionAt, versionOf } from '../database/row-version.js';
import { provisionFinanceDefaults } from '../finance/setup/setup.repository.js';
import { DUNNING_CHANNELS } from './channels/channel.port.js';
import { DUNNING_TEMPLATE_KEYS } from './templates.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';
import type { DunningChannel } from './channels/channel.port.js';
import type { DunningTemplateKey } from './templates.js';

/**
 * F3-E7: repositório da régua de cobrança (migração 20261203001600_f3_regua.sql):
 *   - `fin_dunning_policies` / `fin_dunning_steps`: a política da empresa (uma padrão; a API edita a padrão) e os
 *     passos (dias em relação ao vencimento, canais, modelo). Passo removido não some: ganha `removed_at`
 *     (as mensagens antigas continuam apontando para ele);
 *   - `fin_dunning_messages`: uma linha por (parcela, passo, canal), id por HKDF; guarda SÓ o SHA-256 do corpo;
 *   - `fin_dunning_dispatches`: o despacho (um envio ao provedor, que pode agrupar várias parcelas). Índice único
 *     parcial: no máximo UM despacho vivo (enviando, enviada ou incerta) por cliente, canal e dia de Brasília;
 *   - `fin_party_dunning_prefs`: o cliente que não quer receber (ou só por alguns canais) e o hash do token do
 *     link "não quero mais receber".
 * Roda na transação de quem chama (`withTenantScope`); toda leitura filtra pela empresa e o RLS confere de novo.
 */
export const DUNNING_MESSAGE_STATUSES = ['agendada', 'enviada', 'falhou', 'cancelada', 'pulada'] as const;
export type DunningMessageStatus = (typeof DUNNING_MESSAGE_STATUSES)[number];
export const DUNNING_DISPATCH_STATUSES = ['enviando', 'enviada', 'falhou', 'incerta'] as const;
export type DunningDispatchStatus = (typeof DUNNING_DISPATCH_STATUSES)[number];
export const DUNNING_MAX_ATTEMPTS = 3;
export const DUNNING_OPT_OUT_VIA = ['usuario', 'link'] as const;

export interface DunningStepRecord {
  id: string;
  position: number;
  offsetDays: number;
  channels: DunningChannel[];
  templateKey: DunningTemplateKey;
  attachCharge: boolean;
}

export interface DunningPolicyRecord {
  id: string;
  name: string;
  isDefault: boolean;
  active: boolean;
  /** `HH:MM` (Brasília). */
  quietStart: string;
  quietEnd: string;
  allowSunday: boolean;
  /** Nome do modelo aprovado na Meta (WhatsApp); `null` = WhatsApp pulado. */
  whatsappTemplateName: string | null;
  whatsappTemplateLanguage: string;
  steps: DunningStepRecord[];
  /** FIX-REV-E: a versão lida; volta em `version` ao gravar (mudar só os passos também a muda). */
  version: string;
  updatedAt: string;
  updatedBy: string | null;
}

export type DunningPolicyPatch = Partial<Pick<DunningPolicyRecord, 'name' | 'active' | 'quietStart' | 'quietEnd' | 'allowSunday' | 'whatsappTemplateName' | 'whatsappTemplateLanguage'>>;
export type DunningStepRow = Omit<DunningStepRecord, 'id'> & { id: string };
export interface DunningStepChanges { insert: DunningStepRow[]; update: DunningStepRow[]; remove: string[] }

export interface PlanCandidate { installmentId: string; partyId: string; dueDate: string }

export interface NewDunningMessage {
  id: string;
  installmentId: string;
  stepId: string;
  partyId: string;
  channel: DunningChannel;
  scheduledFor: string;
  createdBy: string;
}

export interface DunningMessageRecord {
  id: string;
  installmentId: string;
  stepId: string;
  partyId: string;
  channel: DunningChannel;
  status: DunningMessageStatus;
  scheduledFor: string;
  sentAt: string | null;
  provider: string | null;
  providerMessageId: string | null;
  skipReason: string | null;
  errorCode: string | null;
  bodySha256: string | null;
  attempts: number;
  dispatchId: string | null;
  createdAt: string;
  updatedAt: string;
  offsetDays: number;
  templateKey: DunningTemplateKey;
  attachCharge: boolean;
  /** Canais atuais do passo (o passo pode ter mudado depois do planejamento). */
  stepChannels: DunningChannel[];
  /** O passo foi tirado da política depois do planejamento. */
  stepRemoved: boolean;
}

export interface DunningInstallmentState {
  installmentId: string;
  documentId: string;
  partyId: string | null;
  direction: 'receber' | 'pagar';
  documentStatus: string;
  status: string;
  paused: boolean;
  amountCents: number;
  paidCents: number;
  dueDate: string;
  number: number;
  installmentsCount: number;
  description: string;
  lastSettlementAt: string | null;
  ownerId: string;
  costCenterIds: Array<string | null>;
  expectedBankAccountId: string | null;
}

export interface PartyDunningPrefs {
  partyId: string;
  optedOut: boolean;
  channels: DunningChannel[] | null;
  reason: string | null;
  optedOutAt: string | null;
  optedOutVia: 'usuario' | 'link' | null;
  updatedAt: string;
  updatedBy: string | null;
}

export interface DunningPartyContact {
  partyId: string;
  name: string;
  email: string | null;
  phone: string | null;
  ownerId: string;
  roles: string[];
  prefs: PartyDunningPrefs | null;
}

/** inboxMessageId (F7-B7): a mensagem da fila única que leva a cobrança; quem sabe do resultado dela é a fila. */
export interface NewDunningDispatch { id: string; partyId: string; channel: DunningChannel; localDate: string; provider: string; attemptedAt: string; createdBy: string; inboxMessageId?: string }

export interface DunningMessagePatch {
  status?: DunningMessageStatus;
  scheduledFor?: string;
  sentAt?: string | null;
  provider?: string | null;
  providerMessageId?: string | null;
  skipReason?: string | null;
  errorCode?: string | null;
  bodySha256?: string | null;
  incrementAttempts?: boolean;
  dispatchId?: string | null;
  updatedBy: string;
}

export interface DunningMessageFilter { status?: DunningMessageStatus; from?: string; to?: string; limit: number }

/** O que o perfil vê das parcelas (igual às cobranças da E1). */
export interface DunningVisibility { ownerId?: string | undefined; costCenterIds: 'all' | readonly string[]; bankAccountIds: 'all' | readonly string[] }

export interface PartyPrefsInput { optedOut: boolean; channels: DunningChannel[] | null; reason: string | null; via: 'usuario' | 'link' }

export interface DunningRepository<Tx = unknown> {
  provisionDefaults(tx: Tx, scope: FinanceScope): Promise<void>;
  /** `lock` (FIX-REV-E): trava a política antes de ler os passos; quem grava confere a versão com ela travada. */
  defaultPolicy(tx: Tx, scope: FinanceScope, options?: { lock?: boolean }): Promise<DunningPolicyRecord | null>;
  updatePolicy(tx: Tx, scope: FinanceScope, policyId: string, patch: DunningPolicyPatch, actorId: string): Promise<void>;
  saveSteps(tx: Tx, scope: FinanceScope, policyId: string, changes: DunningStepChanges, actorId: string): Promise<void>;
  planCandidates(tx: Tx, scope: FinanceScope, fromDue: string, toDue: string): Promise<PlanCandidate[]>;
  insertMessages(tx: Tx, scope: FinanceScope, rows: readonly NewDunningMessage[]): Promise<number>;
  dueMessages(tx: Tx, scope: FinanceScope, nowIso: string, limit: number): Promise<DunningMessageRecord[]>;
  installmentStates(tx: Tx, scope: FinanceScope, ids: readonly string[]): Promise<DunningInstallmentState[]>;
  partyContacts(tx: Tx, scope: FinanceScope, ids: readonly string[]): Promise<DunningPartyContact[]>;
  liveCharges(tx: Tx, scope: FinanceScope, installmentIds: readonly string[]): Promise<Array<{ installmentId: string; chargeId: string }>>;
  companyName(tx: Tx, scope: FinanceScope): Promise<string>;
  /** F3-FUSO: fuso de negócio da empresa (IANA); opcional — sem ele, America/Sao_Paulo. */
  businessTimeZone?(tx: Tx, scope: FinanceScope): Promise<string>;
  /** Muda só as que estão num dos estados esperados; devolve quantas mudou. */
  updateMessages(tx: Tx, scope: FinanceScope, ids: readonly string[], expected: readonly DunningMessageStatus[], patch: DunningMessagePatch): Promise<number>;
  /** `taken`: já há despacho vivo do cliente nesse canal e dia (o índice único decide, mesmo em concorrência). */
  reserveDispatch(tx: Tx, scope: FinanceScope, row: NewDunningDispatch): Promise<'reserved' | 'taken'>;
  finishDispatch(tx: Tx, scope: FinanceScope, id: string, patch: { status: Exclude<DunningDispatchStatus, 'enviando'>; providerMessageId?: string | null; bodySha256?: string | null; errorCode?: string | null; updatedBy: string }): Promise<void>;
  /** Despachos 'enviando' parados desde antes de `beforeIso` viram 'incerta'; devolve os ids. */
  expireStaleDispatches(tx: Tx, scope: FinanceScope, beforeIso: string, actorId: string): Promise<string[]>;
  messagesOfDispatches(tx: Tx, scope: FinanceScope, dispatchIds: readonly string[]): Promise<DunningMessageRecord[]>;
  saveOptOutToken(tx: Tx, scope: FinanceScope, partyId: string, tokenHash: string, actorId: string): Promise<void>;
  installmentMessages(tx: Tx, scope: FinanceScope, installmentId: string): Promise<DunningMessageRecord[]>;
  listMessages(tx: Tx, scope: FinanceScope, filter: DunningMessageFilter, visibility: DunningVisibility): Promise<DunningMessageRecord[]>;
  setPaused(tx: Tx, scope: FinanceScope, installmentId: string, paused: boolean, actorId: string): Promise<boolean>;
  upsertPrefs(tx: Tx, scope: FinanceScope, partyId: string, input: PartyPrefsInput, actorId: string): Promise<PartyDunningPrefs>;
  /** Mensagens ainda não enviadas do cliente viram 'pulada' com o motivo. */
  skipPendingForParty(tx: Tx, scope: FinanceScope, partyId: string, reason: string, actorId: string, onlyChannels?: readonly DunningChannel[]): Promise<number>;
  /** Fora da transação: a página pública não tem sessão (função SECURITY DEFINER). */
  optOutScope(tokenHash: string): Promise<FinanceScope | null>;
  optOutByToken(tx: Tx, scope: FinanceScope, tokenHash: string, actorId: string): Promise<{ partyId: string; alreadyOptedOut: boolean } | null>;
  /** F3-FIX5: fora da transação (aviso do provedor, sem sessão): empresas da mensagem ENVIADA com este id. */
  replyScopes(channel: DunningChannel, providerMessageId: string): Promise<FinanceScope[]>;
  /** F3-FIX5: o cliente da mensagem enviada com este id passa a não receber (via 'link': veio pela própria mensagem). */
  optOutByProviderMessage(tx: Tx, scope: FinanceScope, channel: DunningChannel, providerMessageId: string, actorId: string, reason: string)
    : Promise<{ partyId: string; alreadyOptedOut: boolean } | null>;
}

export const DUNNING_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const HASH = /^[0-9a-f]{64}$/u;
const isUuid = (value: string) => typeof value === 'string' && DUNNING_UUID.test(value);
const uuidArray = (ids: readonly string[]) => `{${ids.filter(isUuid).map((id) => id.toLowerCase()).join(',')}}`;
const textArray = (values: readonly string[]) => `{${values.map((value) => `"${value.replace(/["\\]/gu, '')}"`).join(',')}}`;

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type PgErrorLike = { code?: string; constraint?: string; cause?: PgErrorLike };
function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();
const isoOrNull = (value: Date | string | null | undefined) => (value === null || value === undefined ? null : iso(value));

type MessageRow = {
  id: string; installment_id: string; step_id: string; party_id: string; channel: DunningChannel; status: DunningMessageStatus; scheduled_for: Date | string;
  sent_at: Date | string | null; provider: string | null; provider_message_id: string | null; skip_reason: string | null; error_code: string | null;
  body_sha256: string | null; attempts: number; dispatch_id: string | null; created_at: Date | string; updated_at: Date | string; offset_days: number;
  template_key: DunningTemplateKey; attach_charge: boolean; step_channels: DunningChannel[]; step_removed: boolean;
};

function toMessage(row: MessageRow): DunningMessageRecord {
  return {
    id: row.id, installmentId: row.installment_id, stepId: row.step_id, partyId: row.party_id, channel: row.channel, status: row.status,
    scheduledFor: iso(row.scheduled_for), sentAt: isoOrNull(row.sent_at), provider: row.provider, providerMessageId: row.provider_message_id,
    skipReason: row.skip_reason, errorCode: row.error_code, bodySha256: row.body_sha256, attempts: Number(row.attempts), dispatchId: row.dispatch_id,
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), offsetDays: Number(row.offset_days), templateKey: row.template_key, attachCharge: row.attach_charge,
    stepChannels: row.step_channels, stepRemoved: row.step_removed,
  };
}

const MESSAGE_COLUMNS = sql`m.id, m.installment_id, m.step_id, m.party_id, m.channel, m.status, m.scheduled_for, m.sent_at, m.provider, m.provider_message_id,
  m.skip_reason, m.error_code, m.body_sha256, m.attempts, m.dispatch_id, m.created_at, m.updated_at, s.offset_days, s.template_key, s.attach_charge,
  s.channels AS step_channels, (s.removed_at IS NOT NULL) AS step_removed`;
const MESSAGE_FROM = sql`public.fin_dunning_messages AS m
  JOIN public.fin_dunning_steps AS s ON s.tenant_id = m.tenant_id AND s.company_id = m.company_id AND s.id = m.step_id`;

type PrefsRow = { party_id: string; opted_out: boolean; channels: DunningChannel[] | null; reason: string | null; opted_out_at: Date | string | null; opted_out_via: 'usuario' | 'link' | null; updated_at: Date | string; updated_by: string | null };
function toPrefs(row: PrefsRow): PartyDunningPrefs {
  return { partyId: row.party_id, optedOut: row.opted_out, channels: row.channels, reason: row.reason, optedOutAt: isoOrNull(row.opted_out_at), optedOutVia: row.opted_out_via,
    updatedAt: iso(row.updated_at), updatedBy: row.updated_by };
}

export class DrizzleDunningRepository implements DunningRepository<DatabaseTransaction> {
  constructor(private readonly database?: DatabaseService) {}

  private scoped(alias: string, scope: FinanceScope): SQL {
    return sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId}`;
  }

  async provisionDefaults(tx: DatabaseTransaction, scope: FinanceScope): Promise<void> {
    await provisionFinanceDefaults(tx, scope);
  }

  async defaultPolicy(tx: DatabaseTransaction, scope: FinanceScope, options: { lock?: boolean } = {}): Promise<DunningPolicyRecord | null> {
    const rows = (await tx.execute(sql`
      SELECT p.id, p.name, p.is_default, p.active, pg_catalog.to_char(p.quiet_start, 'HH24:MI') AS quiet_start, pg_catalog.to_char(p.quiet_end, 'HH24:MI') AS quiet_end,
             p.allow_sunday, p.whatsapp_template_name, p.whatsapp_template_language, p.updated_at, p.updated_by,
             ${versionOf(sql.raw('p.updated_at'))} AS version
        FROM public.fin_dunning_policies AS p
       WHERE ${this.scoped('p', scope)} AND p.is_default
       LIMIT 1 ${options.lock ? sql`FOR UPDATE` : sql``}
    `)).rows as Array<{ id: string; name: string; is_default: boolean; active: boolean; quiet_start: string; quiet_end: string; allow_sunday: boolean;
      whatsapp_template_name: string | null; whatsapp_template_language: string; updated_at: Date | string; updated_by: string | null; version: string }>;
    const row = rows[0];
    if (!row) return null;
    const steps = (await tx.execute(sql`
      SELECT s.id, s.position, s.offset_days, s.channels, s.template_key, s.attach_charge
        FROM public.fin_dunning_steps AS s
       WHERE ${this.scoped('s', scope)} AND s.policy_id = ${row.id}::uuid AND s.removed_at IS NULL
       ORDER BY s.offset_days, s.position
    `)).rows as Array<{ id: string; position: number; offset_days: number; channels: DunningChannel[]; template_key: DunningTemplateKey; attach_charge: boolean }>;
    return {
      id: row.id, name: row.name, isDefault: row.is_default, active: row.active, quietStart: row.quiet_start, quietEnd: row.quiet_end, allowSunday: row.allow_sunday,
      whatsappTemplateName: row.whatsapp_template_name, whatsappTemplateLanguage: row.whatsapp_template_language, updatedAt: iso(row.updated_at), updatedBy: row.updated_by, version: row.version,
      steps: steps.map((step) => ({ id: step.id, position: Number(step.position), offsetDays: Number(step.offset_days), channels: step.channels,
        templateKey: step.template_key, attachCharge: step.attach_charge })),
    };
  }

  async updatePolicy(tx: DatabaseTransaction, scope: FinanceScope, policyId: string, patch: DunningPolicyPatch, actorId: string): Promise<void> {
    const sets: SQL[] = [sql`updated_by = ${actorId}`];
    if (patch.name !== undefined) sets.push(sql`name = ${patch.name}`);
    if (patch.active !== undefined) sets.push(sql`active = ${patch.active}`);
    if (patch.quietStart !== undefined) sets.push(sql`quiet_start = ${patch.quietStart}::time`);
    if (patch.quietEnd !== undefined) sets.push(sql`quiet_end = ${patch.quietEnd}::time`);
    if (patch.allowSunday !== undefined) sets.push(sql`allow_sunday = ${patch.allowSunday}`);
    if (patch.whatsappTemplateName !== undefined) sets.push(sql`whatsapp_template_name = ${patch.whatsappTemplateName}`);
    if (patch.whatsappTemplateLanguage !== undefined) sets.push(sql`whatsapp_template_language = ${patch.whatsappTemplateLanguage}`);
    await tx.execute(sql`UPDATE public.fin_dunning_policies AS p SET ${sql.join(sets, sql`, `)} WHERE ${this.scoped('p', scope)} AND p.id = ${policyId}::uuid`);
  }

  async saveSteps(tx: DatabaseTransaction, scope: FinanceScope, policyId: string, changes: DunningStepChanges, actorId: string): Promise<void> {
    // Remove antes de inserir: o índice único (política, dias) só vale para os passos vivos.
    if (changes.remove.length > 0) {
      await tx.execute(sql`
        UPDATE public.fin_dunning_steps AS s SET removed_at = pg_catalog.now(), updated_by = ${actorId}
         WHERE ${this.scoped('s', scope)} AND s.policy_id = ${policyId}::uuid AND s.id = ANY (${uuidArray(changes.remove)}::uuid[]) AND s.removed_at IS NULL
      `);
    }
    for (const step of changes.update) {
      await tx.execute(sql`
        UPDATE public.fin_dunning_steps AS s
           SET position = ${step.position}, channels = ${textArray(step.channels)}::text[], template_key = ${step.templateKey}, attach_charge = ${step.attachCharge},
               updated_by = ${actorId}
         WHERE ${this.scoped('s', scope)} AND s.policy_id = ${policyId}::uuid AND s.id = ${step.id}::uuid AND s.removed_at IS NULL
      `);
    }
    for (const step of changes.insert) {
      await tx.execute(sql`
        INSERT INTO public.fin_dunning_steps (id, tenant_id, company_id, policy_id, position, offset_days, channels, template_key, attach_charge, created_by)
        VALUES (${step.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${policyId}::uuid, ${step.position}, ${step.offsetDays}, ${textArray(step.channels)}::text[],
                ${step.templateKey}, ${step.attachCharge}, ${actorId})
      `);
    }
  }

  async planCandidates(tx: DatabaseTransaction, scope: FinanceScope, fromDue: string, toDue: string): Promise<PlanCandidate[]> {
    const rows = (await tx.execute(sql`
      SELECT i.id, d.party_id, i.due_date::text AS due_date
        FROM public.fin_installments AS i
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
       WHERE ${this.scoped('i', scope)} AND d.direction = 'receber' AND d.status = 'ativo' AND i.status IN ('aberta', 'parcial')
         AND NOT i.dunning_paused AND d.party_id IS NOT NULL AND i.due_date BETWEEN ${fromDue}::date AND ${toDue}::date
       ORDER BY i.due_date, i.id
       LIMIT 2000
    `)).rows as Array<{ id: string; party_id: string; due_date: string }>;
    return rows.map((row) => ({ installmentId: row.id, partyId: row.party_id, dueDate: row.due_date }));
  }

  async insertMessages(tx: DatabaseTransaction, scope: FinanceScope, rows: readonly NewDunningMessage[]): Promise<number> {
    let inserted = 0;
    for (const row of rows) {
      const result = await tx.execute(sql`
        INSERT INTO public.fin_dunning_messages (id, tenant_id, company_id, installment_id, step_id, party_id, channel, status, scheduled_for, created_by)
        VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.installmentId}::uuid, ${row.stepId}::uuid, ${row.partyId}::uuid, ${row.channel},
                'agendada', ${row.scheduledFor}::timestamptz, ${row.createdBy})
        ON CONFLICT DO NOTHING
      `);
      inserted += Number((result as { rowCount?: number | null }).rowCount ?? 0);
    }
    return inserted;
  }

  async dueMessages(tx: DatabaseTransaction, scope: FinanceScope, nowIso: string, limit: number): Promise<DunningMessageRecord[]> {
    const rows = (await tx.execute(sql`
      SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
       WHERE ${this.scoped('m', scope)} AND m.scheduled_for <= ${nowIso}::timestamptz
         AND ((m.status = 'agendada' AND m.dispatch_id IS NULL) OR (m.status = 'falhou' AND m.attempts < ${DUNNING_MAX_ATTEMPTS}
           -- F7-B7: WhatsApp que pode ter saído não é cobrado de novo sozinho (R-F7-47).
           AND NOT (m.channel = 'whatsapp' AND EXISTS (SELECT 1 FROM public.fin_dunning_dispatches AS d
             WHERE d.tenant_id = m.tenant_id AND d.company_id = m.company_id AND d.id = m.dispatch_id AND d.status = 'incerta'))))
       ORDER BY m.scheduled_for, m.id
       LIMIT ${limit}
    `)).rows as MessageRow[];
    return rows.map(toMessage);
  }

  async installmentStates(tx: DatabaseTransaction, scope: FinanceScope, ids: readonly string[]): Promise<DunningInstallmentState[]> {
    if (ids.length === 0) return [];
    const rows = (await tx.execute(sql`
      SELECT i.id, i.document_id, d.party_id, d.direction, d.status AS document_status, i.status, i.dunning_paused, i.amount_cents::text AS amount_cents,
             i.paid_cents::text AS paid_cents, i.due_date::text AS due_date, i.number, d.installments_count, d.description, i.owner_id, i.expected_bank_account_id,
             (SELECT pg_catalog.max(st.created_at) FROM public.fin_settlements AS st
               WHERE st.tenant_id = i.tenant_id AND st.company_id = i.company_id AND st.installment_id = i.id) AS last_settlement_at,
             COALESCE((SELECT pg_catalog.array_agg(a.cost_center_id::text ORDER BY a.line) FROM public.fin_allocations AS a
                        WHERE a.tenant_id = i.tenant_id AND a.company_id = i.company_id AND a.document_id = i.document_id), '{}'::text[]) AS cost_center_ids
        FROM public.fin_installments AS i
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
       WHERE ${this.scoped('i', scope)} AND i.id = ANY (${uuidArray(ids)}::uuid[])
    `)).rows as Array<{ id: string; document_id: string; party_id: string | null; direction: 'receber' | 'pagar'; document_status: string; status: string; dunning_paused: boolean;
      amount_cents: string; paid_cents: string; due_date: string; number: number; installments_count: number; description: string; owner_id: string;
      expected_bank_account_id: string | null; last_settlement_at: Date | string | null; cost_center_ids: Array<string | null> }>;
    return rows.map((row) => ({
      installmentId: row.id, documentId: row.document_id, partyId: row.party_id, direction: row.direction, documentStatus: row.document_status, status: row.status,
      paused: row.dunning_paused, amountCents: Number(row.amount_cents), paidCents: Number(row.paid_cents), dueDate: row.due_date, number: Number(row.number),
      installmentsCount: Number(row.installments_count), description: row.description, lastSettlementAt: isoOrNull(row.last_settlement_at), ownerId: row.owner_id,
      costCenterIds: row.cost_center_ids, expectedBankAccountId: row.expected_bank_account_id,
    }));
  }

  async partyContacts(tx: DatabaseTransaction, scope: FinanceScope, ids: readonly string[]): Promise<DunningPartyContact[]> {
    if (ids.length === 0) return [];
    const rows = (await tx.execute(sql`
      SELECT p.id, p.name, COALESCE(bc.email, p.email) AS email, COALESCE(bc.phone, p.mobile, p.phone) AS phone, p.owner_id, p.roles,
             pr.party_id AS prefs_party_id, pr.opted_out, pr.channels, pr.reason, pr.opted_out_at, pr.opted_out_via, pr.updated_at AS prefs_updated_at,
             pr.updated_by AS prefs_updated_by
        FROM public.parties AS p
        LEFT JOIN LATERAL (
          SELECT c.email, c.phone FROM public.party_contacts AS c
           WHERE c.tenant_id = p.tenant_id AND c.company_id = p.company_id AND c.party_id = p.id AND c.deleted_at IS NULL AND c.is_billing
           ORDER BY c.position, c.created_at LIMIT 1) AS bc ON true
        LEFT JOIN public.fin_party_dunning_prefs AS pr ON pr.tenant_id = p.tenant_id AND pr.company_id = p.company_id AND pr.party_id = p.id
       WHERE ${this.scoped('p', scope)} AND p.id = ANY (${uuidArray(ids)}::uuid[]) AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
    `)).rows as Array<{ id: string; name: string; email: string | null; phone: string | null; owner_id: string; roles: string[]; prefs_party_id: string | null;
      opted_out: boolean | null; channels: DunningChannel[] | null; reason: string | null; opted_out_at: Date | string | null; opted_out_via: 'usuario' | 'link' | null;
      prefs_updated_at: Date | string | null; prefs_updated_by: string | null }>;
    return rows.map((row) => ({
      partyId: row.id, name: row.name, email: row.email, phone: row.phone, ownerId: row.owner_id, roles: row.roles,
      prefs: row.prefs_party_id ? toPrefs({ party_id: row.prefs_party_id, opted_out: row.opted_out ?? false, channels: row.channels, reason: row.reason,
        opted_out_at: row.opted_out_at, opted_out_via: row.opted_out_via, updated_at: row.prefs_updated_at ?? new Date(0), updated_by: row.prefs_updated_by }) : null,
    }));
  }

  async liveCharges(tx: DatabaseTransaction, scope: FinanceScope, installmentIds: readonly string[]): Promise<Array<{ installmentId: string; chargeId: string }>> {
    if (installmentIds.length === 0) return [];
    const rows = (await tx.execute(sql`
      SELECT DISTINCT ON (c.installment_id) c.installment_id, c.id
        FROM public.fin_charges AS c
       WHERE ${this.scoped('c', scope)} AND c.installment_id = ANY (${uuidArray(installmentIds)}::uuid[]) AND c.status = 'ativa'
         AND (c.expires_at IS NULL OR c.expires_at > pg_catalog.now())
       ORDER BY c.installment_id, c.created_at DESC
    `)).rows as Array<{ installment_id: string; id: string }>;
    return rows.map((row) => ({ installmentId: row.installment_id, chargeId: row.id }));
  }

  /** F3-FUSO: o fuso da empresa (janela da régua e "hoje" do planejamento). */
  businessTimeZone(tx: DatabaseTransaction, scope: FinanceScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  async companyName(tx: DatabaseTransaction, scope: FinanceScope): Promise<string> {
    const rows = (await tx.execute(sql`SELECT name FROM public.companies WHERE tenant_id = ${scope.tenantId} AND id::text = ${scope.companyId} LIMIT 1`)).rows as Array<{ name: string }>;
    return rows[0]?.name ?? '';
  }

  async updateMessages(tx: DatabaseTransaction, scope: FinanceScope, ids: readonly string[], expected: readonly DunningMessageStatus[], patch: DunningMessagePatch): Promise<number> {
    if (ids.length === 0) return 0;
    const sets: SQL[] = [sql`updated_by = ${patch.updatedBy}`];
    if (patch.status !== undefined) sets.push(sql`status = ${patch.status}`);
    if (patch.scheduledFor !== undefined) sets.push(sql`scheduled_for = ${patch.scheduledFor}::timestamptz`);
    if (patch.sentAt !== undefined) sets.push(sql`sent_at = ${patch.sentAt}::timestamptz`);
    if (patch.provider !== undefined) sets.push(sql`provider = ${patch.provider}`);
    if (patch.providerMessageId !== undefined) sets.push(sql`provider_message_id = ${patch.providerMessageId}`);
    if (patch.skipReason !== undefined) sets.push(sql`skip_reason = ${patch.skipReason}`);
    if (patch.errorCode !== undefined) sets.push(sql`error_code = ${patch.errorCode}`);
    if (patch.bodySha256 !== undefined) sets.push(sql`body_sha256 = ${patch.bodySha256}`);
    if (patch.incrementAttempts) sets.push(sql`attempts = m.attempts + 1`);
    if (patch.dispatchId !== undefined) sets.push(sql`dispatch_id = ${patch.dispatchId}::uuid`);
    const result = await tx.execute(sql`
      UPDATE public.fin_dunning_messages AS m SET ${sql.join(sets, sql`, `)}
       WHERE ${this.scoped('m', scope)} AND m.id = ANY (${uuidArray(ids)}::uuid[]) AND m.status = ANY (${textArray(expected)}::text[])
    `);
    return Number((result as { rowCount?: number | null }).rowCount ?? 0);
  }

  async reserveDispatch(tx: DatabaseTransaction, scope: FinanceScope, row: NewDunningDispatch): Promise<'reserved' | 'taken'> {
    try {
      // SAVEPOINT: a recusa do único não estraga a transação de quem chama.
      await tx.transaction(async (inner) => {
        await inner.execute(sql`
          INSERT INTO public.fin_dunning_dispatches (id, tenant_id, company_id, party_id, channel, local_date, status, provider, attempted_at, created_by, inbox_message_id)
          VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.partyId}::uuid, ${row.channel}, ${row.localDate}::date, 'enviando', ${row.provider},
                  ${row.attemptedAt}::timestamptz, ${row.createdBy}, ${row.inboxMessageId ?? null}::uuid)
        `);
      });
      return 'reserved';
    } catch (error) {
      if (pgError(error)?.code === '23505') return 'taken';
      throw error;
    }
  }

  async finishDispatch(tx: DatabaseTransaction, scope: FinanceScope, id: string, patch: { status: Exclude<DunningDispatchStatus, 'enviando'>; providerMessageId?: string | null; bodySha256?: string | null; errorCode?: string | null; updatedBy: string }): Promise<void> {
    await tx.execute(sql`
      UPDATE public.fin_dunning_dispatches AS d
         SET status = ${patch.status}, provider_message_id = ${patch.providerMessageId ?? null}, body_sha256 = ${patch.bodySha256 ?? null},
             error_code = ${patch.errorCode ?? null}, finished_at = pg_catalog.now(), updated_by = ${patch.updatedBy}
       WHERE ${this.scoped('d', scope)} AND d.id = ${id}::uuid AND (d.status = 'enviando' OR (d.status = 'incerta' AND d.inbox_message_id IS NOT NULL AND ${patch.status}::text = 'enviada'))
    `);
  }

  async expireStaleDispatches(tx: DatabaseTransaction, scope: FinanceScope, beforeIso: string, actorId: string): Promise<string[]> {
    const rows = (await tx.execute(sql`
      UPDATE public.fin_dunning_dispatches AS d
         SET status = 'incerta', error_code = 'RESULTADO_INCERTO', finished_at = pg_catalog.now(), updated_by = ${actorId}
       WHERE ${this.scoped('d', scope)} AND d.status = 'enviando' AND d.inbox_message_id IS NULL AND d.attempted_at < ${beforeIso}::timestamptz
      RETURNING d.id
    `)).rows as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  async messagesOfDispatches(tx: DatabaseTransaction, scope: FinanceScope, dispatchIds: readonly string[]): Promise<DunningMessageRecord[]> {
    if (dispatchIds.length === 0) return [];
    const rows = (await tx.execute(sql`
      SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
       WHERE ${this.scoped('m', scope)} AND m.dispatch_id = ANY (${uuidArray(dispatchIds)}::uuid[])
    `)).rows as MessageRow[];
    return rows.map(toMessage);
  }

  async saveOptOutToken(tx: DatabaseTransaction, scope: FinanceScope, partyId: string, tokenHash: string, actorId: string): Promise<void> {
    if (!HASH.test(tokenHash)) throw new Error('DUNNING_OPT_OUT_TOKEN_INVALID');
    await tx.execute(sql`
      INSERT INTO public.fin_party_dunning_prefs AS pr (party_id, tenant_id, company_id, opted_out, opt_out_token_hash, created_by, updated_by)
      VALUES (${partyId}::uuid, ${scope.tenantId}, ${scope.companyId}, false, ${tokenHash}, ${actorId}, ${actorId})
      ON CONFLICT (party_id) DO UPDATE SET opt_out_token_hash = EXCLUDED.opt_out_token_hash, updated_by = EXCLUDED.updated_by
       WHERE pr.opt_out_token_hash IS DISTINCT FROM EXCLUDED.opt_out_token_hash
    `);
  }

  async installmentMessages(tx: DatabaseTransaction, scope: FinanceScope, installmentId: string): Promise<DunningMessageRecord[]> {
    if (!isUuid(installmentId)) return [];
    const rows = (await tx.execute(sql`
      SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
       WHERE ${this.scoped('m', scope)} AND m.installment_id = ${installmentId.toLowerCase()}::uuid
       ORDER BY m.scheduled_for, s.offset_days, m.channel
    `)).rows as MessageRow[];
    return rows.map(toMessage);
  }

  async listMessages(tx: DatabaseTransaction, scope: FinanceScope, filter: DunningMessageFilter, visibility: DunningVisibility): Promise<DunningMessageRecord[]> {
    const conditions: SQL[] = [this.scoped('m', scope)];
    if (filter.status) conditions.push(sql`m.status = ${filter.status}`);
    // F3-FUSO: o dia do filtro é o dia da empresa (fuso dela).
    if (filter.from) conditions.push(sql`m.scheduled_for >= (${filter.from}::date)::timestamp AT TIME ZONE ${companyTimeZoneSql(scope)}`);
    if (filter.to) conditions.push(sql`m.scheduled_for < ((${filter.to}::date + 1)::timestamp AT TIME ZONE ${companyTimeZoneSql(scope)})`);
    if (visibility.ownerId !== undefined) conditions.push(sql`i.owner_id = ${visibility.ownerId}`);
    if (visibility.costCenterIds !== 'all') {
      conditions.push(sql`NOT EXISTS (SELECT 1 FROM public.fin_allocations AS a
        WHERE a.tenant_id = i.tenant_id AND a.company_id = i.company_id AND a.document_id = i.document_id
          AND (a.cost_center_id IS NULL OR NOT (a.cost_center_id = ANY (${uuidArray(visibility.costCenterIds)}::uuid[]))))`);
    }
    if (visibility.bankAccountIds !== 'all') {
      conditions.push(sql`(i.expected_bank_account_id IS NULL OR i.expected_bank_account_id = ANY (${uuidArray(visibility.bankAccountIds)}::uuid[]))`);
    }
    const rows = (await tx.execute(sql`
      SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
        JOIN public.fin_installments AS i ON i.tenant_id = m.tenant_id AND i.company_id = m.company_id AND i.id = m.installment_id
       WHERE ${sql.join(conditions, sql` AND `)}
       ORDER BY m.scheduled_for DESC, m.id
       LIMIT ${filter.limit}
    `)).rows as MessageRow[];
    return rows.map(toMessage);
  }

  async setPaused(tx: DatabaseTransaction, scope: FinanceScope, installmentId: string, paused: boolean, actorId: string): Promise<boolean> {
    const result = await tx.execute(sql`
      UPDATE public.fin_installments AS i SET dunning_paused = ${paused}, updated_by = ${actorId}
       WHERE ${this.scoped('i', scope)} AND i.id = ${installmentId.toLowerCase()}::uuid AND i.status IN ('aberta', 'parcial')
    `);
    return Number((result as { rowCount?: number | null }).rowCount ?? 0) > 0;
  }

  async upsertPrefs(tx: DatabaseTransaction, scope: FinanceScope, partyId: string, input: PartyPrefsInput, actorId: string): Promise<PartyDunningPrefs> {
    const channels = input.channels === null ? null : textArray(input.channels);
    const rows = (await tx.execute(sql`
      INSERT INTO public.fin_party_dunning_prefs AS pr (party_id, tenant_id, company_id, opted_out, channels, reason, opted_out_at, opted_out_via, created_by, updated_by)
      VALUES (${partyId}::uuid, ${scope.tenantId}, ${scope.companyId}, ${input.optedOut}, ${channels}::text[], ${input.reason},
              CASE WHEN ${input.optedOut} THEN pg_catalog.now() END, CASE WHEN ${input.optedOut} THEN ${input.via} END, ${actorId}, ${actorId})
      ON CONFLICT (party_id) DO UPDATE
         SET opted_out = EXCLUDED.opted_out, channels = EXCLUDED.channels, reason = EXCLUDED.reason,
             opted_out_at = CASE WHEN EXCLUDED.opted_out THEN COALESCE(pr.opted_out_at, pg_catalog.now()) END,
             opted_out_via = CASE WHEN EXCLUDED.opted_out THEN COALESCE(pr.opted_out_via, EXCLUDED.opted_out_via) END,
             updated_by = EXCLUDED.updated_by
      RETURNING pr.party_id, pr.opted_out, pr.channels, pr.reason, pr.opted_out_at, pr.opted_out_via, pr.updated_at, pr.updated_by
    `)).rows as PrefsRow[];
    return toPrefs(rows[0]!);
  }

  async skipPendingForParty(tx: DatabaseTransaction, scope: FinanceScope, partyId: string, reason: string, actorId: string, onlyChannels?: readonly DunningChannel[]): Promise<number> {
    const channelFilter = onlyChannels ? sql` AND m.channel = ANY (${textArray(onlyChannels)}::text[])` : sql``;
    const result = await tx.execute(sql`
      UPDATE public.fin_dunning_messages AS m SET status = 'pulada', skip_reason = ${reason}, updated_by = ${actorId}
       WHERE ${this.scoped('m', scope)} AND m.party_id = ${partyId}::uuid
         AND ((m.status = 'agendada' AND m.dispatch_id IS NULL) OR m.status = 'falhou')${channelFilter}
    `);
    return Number((result as { rowCount?: number | null }).rowCount ?? 0);
  }

  async optOutScope(tokenHash: string): Promise<FinanceScope | null> {
    if (!HASH.test(tokenHash) || !this.database) return null;
    const result = await this.database.withRlsContext({}, (tx) => tx.execute(sql`
      SELECT tenant_id, company_id FROM dz23_private.fin_dunning_opt_out_scope(${tokenHash})
    `));
    const row = result.rows[0] as { tenant_id: string; company_id: string } | undefined;
    return row ? { tenantId: row.tenant_id, companyId: row.company_id } : null;
  }

  async optOutByToken(tx: DatabaseTransaction, scope: FinanceScope, tokenHash: string, actorId: string): Promise<{ partyId: string; alreadyOptedOut: boolean } | null> {
    if (!HASH.test(tokenHash)) return null;
    const before = (await tx.execute(sql`
      SELECT pr.party_id, pr.opted_out FROM public.fin_party_dunning_prefs AS pr
       WHERE ${this.scoped('pr', scope)} AND pr.opt_out_token_hash = ${tokenHash} FOR UPDATE
    `)).rows as Array<{ party_id: string; opted_out: boolean }>;
    const row = before[0];
    if (!row) return null;
    if (!row.opted_out) {
      await tx.execute(sql`
        UPDATE public.fin_party_dunning_prefs AS pr
           SET opted_out = true, opted_out_at = pg_catalog.now(), opted_out_via = 'link', reason = COALESCE(pr.reason, 'Pedido pelo link da mensagem'), updated_by = ${actorId}
         WHERE ${this.scoped('pr', scope)} AND pr.party_id = ${row.party_id}::uuid
      `);
    }
    return { partyId: row.party_id, alreadyOptedOut: row.opted_out };
  }

  async replyScopes(channel: DunningChannel, providerMessageId: string): Promise<FinanceScope[]> {
    if (!DUNNING_CHANNELS.includes(channel) || !providerMessageId || providerMessageId.length > 200 || !this.database) return [];
    // A mesma função SECURITY DEFINER do aviso de entrega (FIX4): só tenant/company das mensagens ENVIADAS.
    const result = await this.database.withRlsContext({}, (tx) => tx.execute(sql`
      SELECT tenant_id, company_id FROM dz23_private.fin_dunning_message_scope(${channel}, ${providerMessageId})
    `));
    return (result.rows as Array<{ tenant_id: string; company_id: string }>).map((row) => ({ tenantId: row.tenant_id, companyId: row.company_id }));
  }

  async optOutByProviderMessage(tx: DatabaseTransaction, scope: FinanceScope, channel: DunningChannel, providerMessageId: string, actorId: string, reason: string)
    : Promise<{ partyId: string; alreadyOptedOut: boolean } | null> {
    const found = (await tx.execute(sql`
      SELECT m.party_id FROM public.fin_dunning_messages AS m
       WHERE ${this.scoped('m', scope)} AND m.channel = ${channel} AND m.provider_message_id = ${providerMessageId} AND m.status = 'enviada'
       ORDER BY m.sent_at DESC, m.id LIMIT 1
    `)).rows as Array<{ party_id: string }>;
    const partyId = found[0]?.party_id;
    if (!partyId) return null;
    const before = (await tx.execute(sql`
      SELECT pr.opted_out FROM public.fin_party_dunning_prefs AS pr
       WHERE ${this.scoped('pr', scope)} AND pr.party_id = ${partyId}::uuid FOR UPDATE
    `)).rows as Array<{ opted_out: boolean }>;
    if (before[0]?.opted_out) return { partyId, alreadyOptedOut: true };
    await tx.execute(sql`
      INSERT INTO public.fin_party_dunning_prefs AS pr (party_id, tenant_id, company_id, opted_out, opted_out_at, opted_out_via, reason, created_by, updated_by)
      VALUES (${partyId}::uuid, ${scope.tenantId}, ${scope.companyId}, true, pg_catalog.now(), 'link', ${reason.slice(0, 500)}, ${actorId}, ${actorId})
      ON CONFLICT (party_id) DO UPDATE
         SET opted_out = true, opted_out_at = pg_catalog.now(), opted_out_via = 'link', reason = COALESCE(pr.reason, EXCLUDED.reason), updated_by = EXCLUDED.updated_by
       WHERE NOT pr.opted_out AND pr.tenant_id = EXCLUDED.tenant_id AND pr.company_id = EXCLUDED.company_id
    `);
    return { partyId, alreadyOptedOut: false };
  }
}

/* ------------------------------------------------------------------------------------------------
 * Em memória (testes de unidade e app de teste)
 * ---------------------------------------------------------------------------------------------- */

type Key = string;
const keyOf = (scope: FinanceScope, id: string): Key => `${scope.tenantId}\u0000${scope.companyId}\u0000${id.toLowerCase()}`;
const inScope = (scope: FinanceScope, key: Key) => key.startsWith(`${scope.tenantId}\u0000${scope.companyId}\u0000`);

export interface SeedInstallment {
  id: string;
  partyId: string | null;
  dueDate: string;
  amountCents: number;
  paidCents?: number;
  status?: string;
  documentStatus?: string;
  direction?: 'receber' | 'pagar';
  paused?: boolean;
  ownerId?: string;
  costCenterIds?: Array<string | null>;
  expectedBankAccountId?: string | null;
  number?: number;
  installmentsCount?: number;
  description?: string;
  lastSettlementAt?: string | null;
}

/** Igual à função de padrões da migração (o teste estático compara). */
export const DEFAULT_POLICY_STEPS: ReadonlyArray<Omit<DunningStepRecord, 'id'>> = Object.freeze([
  { position: 0, offsetDays: -3, channels: ['email'], templateKey: 'lembrete_antes', attachCharge: true },
  { position: 1, offsetDays: 0, channels: ['email', 'whatsapp'], templateKey: 'vence_hoje', attachCharge: true },
  { position: 2, offsetDays: 3, channels: ['email', 'whatsapp'], templateKey: 'atraso_leve', attachCharge: true },
  { position: 3, offsetDays: 10, channels: ['email', 'sms', 'whatsapp'], templateKey: 'atraso_medio', attachCharge: true },
  { position: 4, offsetDays: 30, channels: ['email'], templateKey: 'atraso_final', attachCharge: true },
] as Array<Omit<DunningStepRecord, 'id'>>);

type StoredMessage = Omit<DunningMessageRecord, 'offsetDays' | 'templateKey' | 'attachCharge' | 'stepChannels' | 'stepRemoved'> & { scopeKey: string };
type StoredDispatch = NewDunningDispatch & { status: DunningDispatchStatus; providerMessageId: string | null; bodySha256: string | null; errorCode: string | null; scopeKey: string };
type StoredStep = DunningStepRecord & { policyId: string; removedAt: string | null };
type StoredPrefs = PartyDunningPrefs & { tokenHash: string | null };

export class InMemoryDunningRepository implements DunningRepository<unknown> {
  private companies = new Map<string, string>();
  private readonly zones = new InMemoryBusinessTimeZones();
  private parties = new Map<Key, { id: string; name: string; email: string | null; phone: string | null; ownerId: string; roles: string[] }>();
  private installments = new Map<Key, DunningInstallmentState>();
  private charges = new Map<Key, string>();
  private policies = new Map<string, Omit<DunningPolicyRecord, 'steps'>>();
  private steps = new Map<Key, StoredStep>();
  private store = new Map<Key, StoredMessage>();
  private dispatches = new Map<Key, StoredDispatch>();
  private prefs = new Map<Key, StoredPrefs>();
  private readonly clock: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.clock = options.now ?? (() => new Date());
  }

  private scopeKey(scope: FinanceScope): string {
    return `${scope.tenantId}\u0000${scope.companyId}`;
  }

  /* --- semeadura (só testes) --- */

  seedCompany(scope: FinanceScope, name: string): void {
    this.companies.set(this.scopeKey(scope), name);
  }

  /** F3-FUSO (testes): fuso de negócio da empresa; sem ele, America/Sao_Paulo. */
  setBusinessTimeZone(scope: FinanceScope, timeZone: string): void {
    this.zones.set(scope, timeZone);
  }

  async businessTimeZone(_tx: unknown, scope: FinanceScope): Promise<string> {
    return this.zones.get(scope);
  }

  seedParty(scope: FinanceScope, party: { id: string; name: string; email: string | null; phone: string | null; ownerId?: string; roles?: string[] }): void {
    this.parties.set(keyOf(scope, party.id), { ownerId: 'user-dono', roles: ['customer'], ...party });
  }

  updateParty(scope: FinanceScope, id: string, patch: Partial<{ name: string; email: string | null; phone: string | null }>): void {
    const current = this.parties.get(keyOf(scope, id));
    if (current) this.parties.set(keyOf(scope, id), { ...current, ...patch });
  }

  seedInstallment(scope: FinanceScope, seed: SeedInstallment): void {
    const paidCents = seed.paidCents ?? 0;
    this.installments.set(keyOf(scope, seed.id), {
      installmentId: seed.id, documentId: `doc-${seed.id}`, partyId: seed.partyId, direction: seed.direction ?? 'receber', documentStatus: seed.documentStatus ?? 'ativo',
      status: seed.status ?? (paidCents > 0 ? 'parcial' : 'aberta'), paused: seed.paused ?? false, amountCents: seed.amountCents, paidCents, dueDate: seed.dueDate,
      number: seed.number ?? 1, installmentsCount: seed.installmentsCount ?? 1, description: seed.description ?? 'Título', lastSettlementAt: seed.lastSettlementAt ?? null,
      ownerId: seed.ownerId ?? 'user-dono', costCenterIds: seed.costCenterIds ?? [null], expectedBankAccountId: seed.expectedBankAccountId ?? null,
    });
  }

  updateInstallment(scope: FinanceScope, id: string, patch: Partial<DunningInstallmentState>): void {
    const current = this.installments.get(keyOf(scope, id));
    if (current) this.installments.set(keyOf(scope, id), { ...current, ...patch });
  }

  recordSettlement(scope: FinanceScope, id: string, settlement: { paidCents: number; at: string }): void {
    const current = this.installments.get(keyOf(scope, id));
    if (!current) return;
    const paidCents = Math.min(current.amountCents, current.paidCents + settlement.paidCents);
    this.installments.set(keyOf(scope, id), { ...current, paidCents, status: paidCents >= current.amountCents ? 'paga' : 'parcial', lastSettlementAt: settlement.at });
  }

  seedLiveCharge(scope: FinanceScope, installmentId: string, chargeId: string): void {
    this.charges.set(keyOf(scope, installmentId), chargeId);
  }

  setPrefs(scope: FinanceScope, partyId: string, prefs: { optedOut: boolean; channels: DunningChannel[] | null }): void {
    const current = this.prefs.get(keyOf(scope, partyId));
    this.prefs.set(keyOf(scope, partyId), { partyId, optedOut: prefs.optedOut, channels: prefs.channels, reason: null, optedOutAt: prefs.optedOut ? this.clock().toISOString() : null,
      optedOutVia: prefs.optedOut ? 'usuario' : null, updatedAt: this.clock().toISOString(), updatedBy: 'teste', tokenHash: current?.tokenHash ?? null });
  }

  setWhatsappTemplate(scope: FinanceScope, templateName: string | null): void {
    this.ensurePolicy(scope);
    const policy = this.policies.get(this.scopeKey(scope))!;
    this.policies.set(this.scopeKey(scope), { ...policy, whatsappTemplateName: templateName });
  }

  messages(scope: FinanceScope): DunningMessageRecord[] {
    return [...this.store.entries()].filter(([key]) => inScope(scope, key)).map(([, row]) => this.withStep(row)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  dispatchList(scope: FinanceScope): StoredDispatch[] {
    return [...this.dispatches.entries()].filter(([key]) => inScope(scope, key)).map(([, row]) => ({ ...row }));
  }

  tokenHashOf(scope: FinanceScope, partyId: string): string | null {
    return this.prefs.get(keyOf(scope, partyId))?.tokenHash ?? null;
  }

  async atomically<T>(work: () => Promise<T>): Promise<T> {
    const snapshot = {
      installments: new Map([...this.installments].map(([key, value]) => [key, structuredClone(value)])),
      policies: new Map([...this.policies].map(([key, value]) => [key, structuredClone(value)])),
      steps: new Map([...this.steps].map(([key, value]) => [key, structuredClone(value)])),
      store: new Map([...this.store].map(([key, value]) => [key, structuredClone(value)])),
      dispatches: new Map([...this.dispatches].map(([key, value]) => [key, structuredClone(value)])),
      prefs: new Map([...this.prefs].map(([key, value]) => [key, structuredClone(value)])),
    };
    try {
      return await work();
    } catch (error) {
      Object.assign(this, snapshot);
      throw error;
    }
  }

  private withStep(row: StoredMessage): DunningMessageRecord {
    const { scopeKey, ...rest } = row;
    const step = [...this.steps.values()].find((item) => item.id === row.stepId);
    void scopeKey;
    return { ...structuredClone(rest), offsetDays: step?.offsetDays ?? 0, templateKey: step?.templateKey ?? 'vence_hoje', attachCharge: step?.attachCharge ?? true,
      stepChannels: step ? [...step.channels] : [], stepRemoved: step ? step.removedAt !== null : true };
  }

  private ensurePolicy(scope: FinanceScope): void {
    const key = this.scopeKey(scope);
    if (this.policies.has(key)) return;
    const policyId = randomUUID();
    const at = this.clock().toISOString();
    this.policies.set(key, { id: policyId, name: 'Régua padrão', isDefault: true, active: true, quietStart: '08:00', quietEnd: '20:00', allowSunday: false,
      whatsappTemplateName: null, whatsappTemplateLanguage: 'pt_BR', version: versionAt(at), updatedAt: at, updatedBy: 'sistema:padroes-financeiro-f3' });
    for (const step of DEFAULT_POLICY_STEPS) {
      const id = randomUUID();
      this.steps.set(keyOf(scope, id), { ...structuredClone(step), id, policyId, removedAt: null });
    }
  }

  /* --- contrato --- */

  async provisionDefaults(_tx: unknown, scope: FinanceScope): Promise<void> {
    this.ensurePolicy(scope);
  }

  async defaultPolicy(_tx: unknown, scope: FinanceScope): Promise<DunningPolicyRecord | null> {
    const policy = this.policies.get(this.scopeKey(scope));
    if (!policy) return null;
    const steps = [...this.steps.entries()].filter(([key, step]) => inScope(scope, key) && step.policyId === policy.id && step.removedAt === null)
      .map(([, step]) => ({ id: step.id, position: step.position, offsetDays: step.offsetDays, channels: [...step.channels], templateKey: step.templateKey, attachCharge: step.attachCharge }))
      .sort((a, b) => a.offsetDays - b.offsetDays || a.position - b.position);
    return { ...structuredClone(policy), steps };
  }

  async updatePolicy(_tx: unknown, scope: FinanceScope, policyId: string, patch: DunningPolicyPatch, actorId: string): Promise<void> {
    const policy = this.policies.get(this.scopeKey(scope));
    if (!policy || policy.id !== policyId) return;
    const at = this.clock().toISOString();
    this.policies.set(this.scopeKey(scope), { ...policy, ...patch, version: versionAfter(at, policy.version), updatedAt: at, updatedBy: actorId });
  }

  async saveSteps(_tx: unknown, scope: FinanceScope, policyId: string, changes: DunningStepChanges): Promise<void> {
    for (const id of changes.remove) {
      const step = this.steps.get(keyOf(scope, id));
      if (step && step.policyId === policyId) this.steps.set(keyOf(scope, id), { ...step, removedAt: this.clock().toISOString() });
    }
    for (const row of changes.update) {
      const step = this.steps.get(keyOf(scope, row.id));
      if (step && step.policyId === policyId && step.removedAt === null) this.steps.set(keyOf(scope, row.id), { ...step, ...row, channels: [...row.channels] });
    }
    for (const row of changes.insert) this.steps.set(keyOf(scope, row.id), { ...row, channels: [...row.channels], policyId, removedAt: null });
  }

  async planCandidates(_tx: unknown, scope: FinanceScope, fromDue: string, toDue: string): Promise<PlanCandidate[]> {
    return [...this.installments.entries()]
      .filter(([key, row]) => inScope(scope, key) && row.direction === 'receber' && row.documentStatus === 'ativo' && (row.status === 'aberta' || row.status === 'parcial')
        && !row.paused && row.partyId !== null && row.dueDate >= fromDue && row.dueDate <= toDue)
      .map(([, row]) => ({ installmentId: row.installmentId, partyId: row.partyId!, dueDate: row.dueDate }))
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.installmentId.localeCompare(b.installmentId));
  }

  async insertMessages(_tx: unknown, scope: FinanceScope, rows: readonly NewDunningMessage[]): Promise<number> {
    let inserted = 0;
    for (const row of rows) {
      const duplicate = this.store.has(keyOf(scope, row.id)) || [...this.store.values()].some((item) => item.installmentId === row.installmentId
        && item.stepId === row.stepId && item.channel === row.channel);
      if (duplicate) continue;
      const at = this.clock().toISOString();
      this.store.set(keyOf(scope, row.id), {
        id: row.id, installmentId: row.installmentId, stepId: row.stepId, partyId: row.partyId, channel: row.channel, status: 'agendada', scheduledFor: row.scheduledFor,
        sentAt: null, provider: null, providerMessageId: null, skipReason: null, errorCode: null, bodySha256: null, attempts: 0, dispatchId: null,
        createdAt: at, updatedAt: at, scopeKey: this.scopeKey(scope),
      });
      inserted += 1;
    }
    return inserted;
  }

  async dueMessages(_tx: unknown, scope: FinanceScope, nowIso: string, limit: number): Promise<DunningMessageRecord[]> {
    const uncertain = new Set(this.dispatchList(scope).filter((row) => row.status === 'incerta').map((row) => row.id));
    return this.messages(scope)
      .filter((row) => !(row.channel === 'whatsapp' && row.status === 'falhou' && row.dispatchId !== null && uncertain.has(row.dispatchId)))
      .filter((row) => row.scheduledFor <= nowIso && ((row.status === 'agendada' && row.dispatchId === null) || (row.status === 'falhou' && row.attempts < DUNNING_MAX_ATTEMPTS)))
      .sort((a, b) => a.scheduledFor.localeCompare(b.scheduledFor) || a.id.localeCompare(b.id))
      .slice(0, limit);
  }

  async installmentStates(_tx: unknown, scope: FinanceScope, ids: readonly string[]): Promise<DunningInstallmentState[]> {
    return ids.flatMap((id) => {
      const row = this.installments.get(keyOf(scope, id));
      return row ? [structuredClone(row)] : [];
    });
  }

  async partyContacts(_tx: unknown, scope: FinanceScope, ids: readonly string[]): Promise<DunningPartyContact[]> {
    return ids.flatMap((id) => {
      const party = this.parties.get(keyOf(scope, id));
      if (!party) return [];
      const prefs = this.prefs.get(keyOf(scope, id));
      const { tokenHash: _token, ...visible } = prefs ?? ({} as StoredPrefs);
      void _token;
      return [{ partyId: party.id, name: party.name, email: party.email, phone: party.phone, ownerId: party.ownerId, roles: [...party.roles], prefs: prefs ? structuredClone(visible) as PartyDunningPrefs : null }];
    });
  }

  async liveCharges(_tx: unknown, scope: FinanceScope, installmentIds: readonly string[]): Promise<Array<{ installmentId: string; chargeId: string }>> {
    return installmentIds.flatMap((installmentId) => {
      const chargeId = this.charges.get(keyOf(scope, installmentId));
      return chargeId ? [{ installmentId, chargeId }] : [];
    });
  }

  async companyName(_tx: unknown, scope: FinanceScope): Promise<string> {
    return this.companies.get(this.scopeKey(scope)) ?? '';
  }

  async updateMessages(_tx: unknown, scope: FinanceScope, ids: readonly string[], expected: readonly DunningMessageStatus[], patch: DunningMessagePatch): Promise<number> {
    let changed = 0;
    for (const id of ids) {
      const row = this.store.get(keyOf(scope, id));
      if (!row || !expected.includes(row.status)) continue;
      const next: StoredMessage = { ...row, updatedAt: this.clock().toISOString() };
      if (patch.status !== undefined) next.status = patch.status;
      if (patch.scheduledFor !== undefined) next.scheduledFor = patch.scheduledFor;
      if (patch.sentAt !== undefined) next.sentAt = patch.sentAt;
      if (patch.provider !== undefined) next.provider = patch.provider;
      if (patch.providerMessageId !== undefined) next.providerMessageId = patch.providerMessageId;
      if (patch.skipReason !== undefined) next.skipReason = patch.skipReason;
      if (patch.errorCode !== undefined) next.errorCode = patch.errorCode;
      if (patch.bodySha256 !== undefined) next.bodySha256 = patch.bodySha256;
      if (patch.incrementAttempts) next.attempts = row.attempts + 1;
      if (patch.dispatchId !== undefined) next.dispatchId = patch.dispatchId;
      this.store.set(keyOf(scope, id), next);
      changed += 1;
    }
    return changed;
  }

  async reserveDispatch(_tx: unknown, scope: FinanceScope, row: NewDunningDispatch): Promise<'reserved' | 'taken'> {
    const taken = this.dispatchList(scope).some((item) => item.partyId === row.partyId && item.channel === row.channel && item.localDate === row.localDate
      && (item.status === 'enviando' || item.status === 'enviada' || item.status === 'incerta'));
    if (taken) return 'taken';
    this.dispatches.set(keyOf(scope, row.id), { ...row, status: 'enviando', providerMessageId: null, bodySha256: null, errorCode: null, scopeKey: this.scopeKey(scope) });
    return 'reserved';
  }

  async finishDispatch(_tx: unknown, scope: FinanceScope, id: string, patch: { status: Exclude<DunningDispatchStatus, 'enviando'>; providerMessageId?: string | null; bodySha256?: string | null; errorCode?: string | null }): Promise<void> {
    const row = this.dispatches.get(keyOf(scope, id));
    if (!row || !(row.status === 'enviando' || (row.status === 'incerta' && row.inboxMessageId && patch.status === 'enviada'))) return;
    this.dispatches.set(keyOf(scope, id), { ...row, status: patch.status, providerMessageId: patch.providerMessageId ?? null, bodySha256: patch.bodySha256 ?? null, errorCode: patch.errorCode ?? null });
  }

  async expireStaleDispatches(_tx: unknown, scope: FinanceScope, beforeIso: string): Promise<string[]> {
    const expired: string[] = [];
    for (const [key, row] of this.dispatches) {
      if (inScope(scope, key) && row.status === 'enviando' && !row.inboxMessageId && row.attemptedAt < beforeIso) {
        this.dispatches.set(key, { ...row, status: 'incerta', errorCode: 'RESULTADO_INCERTO' });
        expired.push(row.id);
      }
    }
    return expired;
  }

  async messagesOfDispatches(_tx: unknown, scope: FinanceScope, dispatchIds: readonly string[]): Promise<DunningMessageRecord[]> {
    return this.messages(scope).filter((row) => row.dispatchId !== null && dispatchIds.includes(row.dispatchId));
  }

  async saveOptOutToken(_tx: unknown, scope: FinanceScope, partyId: string, tokenHash: string, actorId: string): Promise<void> {
    const current = this.prefs.get(keyOf(scope, partyId));
    this.prefs.set(keyOf(scope, partyId), current ? { ...current, tokenHash } : { partyId, optedOut: false, channels: null, reason: null, optedOutAt: null, optedOutVia: null,
      updatedAt: this.clock().toISOString(), updatedBy: actorId, tokenHash });
  }

  async installmentMessages(_tx: unknown, scope: FinanceScope, installmentId: string): Promise<DunningMessageRecord[]> {
    return this.messages(scope).filter((row) => row.installmentId === installmentId.toLowerCase() || row.installmentId === installmentId);
  }

  async listMessages(_tx: unknown, scope: FinanceScope, filter: DunningMessageFilter, visibility: DunningVisibility): Promise<DunningMessageRecord[]> {
    return this.messages(scope).filter((row) => {
      const installment = this.installments.get(keyOf(scope, row.installmentId));
      if (!installment) return false;
      if (visibility.ownerId !== undefined && installment.ownerId !== visibility.ownerId) return false;
      if (visibility.costCenterIds !== 'all') {
        const allowed = visibility.costCenterIds;
        if (installment.costCenterIds.some((id) => id === null || !allowed.includes(id))) return false;
      }
      if (visibility.bankAccountIds !== 'all' && installment.expectedBankAccountId !== null && !visibility.bankAccountIds.includes(installment.expectedBankAccountId)) return false;
      if (filter.status && row.status !== filter.status) return false;
      if (filter.from && row.scheduledFor.slice(0, 10) < filter.from) return false;
      if (filter.to && row.scheduledFor.slice(0, 10) > filter.to) return false;
      return true;
    }).sort((a, b) => b.scheduledFor.localeCompare(a.scheduledFor)).slice(0, filter.limit);
  }

  async setPaused(_tx: unknown, scope: FinanceScope, installmentId: string, paused: boolean): Promise<boolean> {
    const row = this.installments.get(keyOf(scope, installmentId));
    if (!row || (row.status !== 'aberta' && row.status !== 'parcial')) return false;
    this.installments.set(keyOf(scope, installmentId), { ...row, paused });
    return true;
  }

  async upsertPrefs(_tx: unknown, scope: FinanceScope, partyId: string, input: PartyPrefsInput, actorId: string): Promise<PartyDunningPrefs> {
    const current = this.prefs.get(keyOf(scope, partyId));
    const at = this.clock().toISOString();
    const next: StoredPrefs = {
      partyId, optedOut: input.optedOut, channels: input.channels ? [...input.channels] : null, reason: input.reason,
      optedOutAt: input.optedOut ? (current?.optedOutAt ?? at) : null, optedOutVia: input.optedOut ? (current?.optedOutVia ?? input.via) : null,
      updatedAt: at, updatedBy: actorId, tokenHash: current?.tokenHash ?? null,
    };
    this.prefs.set(keyOf(scope, partyId), next);
    const { tokenHash: _token, ...visible } = next;
    void _token;
    return structuredClone(visible);
  }

  async skipPendingForParty(_tx: unknown, scope: FinanceScope, partyId: string, reason: string, actorId: string, onlyChannels?: readonly DunningChannel[]): Promise<number> {
    const ids = this.messages(scope).filter((row) => row.partyId === partyId && ((row.status === 'agendada' && row.dispatchId === null) || row.status === 'falhou')
      && (!onlyChannels || onlyChannels.includes(row.channel))).map((row) => row.id);
    return this.updateMessages(undefined, scope, ids, ['agendada', 'falhou'], { status: 'pulada', skipReason: reason, updatedBy: actorId });
  }

  async optOutScope(tokenHash: string): Promise<FinanceScope | null> {
    for (const [key, row] of this.prefs) {
      if (row.tokenHash === tokenHash) {
        const [tenantId, companyId] = key.split('\u0000') as [string, string];
        return { tenantId, companyId };
      }
    }
    return null;
  }

  async optOutByToken(_tx: unknown, scope: FinanceScope, tokenHash: string, actorId: string): Promise<{ partyId: string; alreadyOptedOut: boolean } | null> {
    for (const [key, row] of this.prefs) {
      if (!inScope(scope, key) || row.tokenHash !== tokenHash) continue;
      if (!row.optedOut) {
        this.prefs.set(key, { ...row, optedOut: true, optedOutAt: this.clock().toISOString(), optedOutVia: 'link', reason: row.reason ?? 'Pedido pelo link da mensagem', updatedBy: actorId });
      }
      return { partyId: row.partyId, alreadyOptedOut: row.optedOut };
    }
    return null;
  }

  async replyScopes(channel: DunningChannel, providerMessageId: string): Promise<FinanceScope[]> {
    const scopes = new Map<string, FinanceScope>();
    for (const [key, row] of this.store) {
      if (row.channel !== channel || row.providerMessageId !== providerMessageId || row.status !== 'enviada') continue;
      const [tenantId, companyId] = key.split('\u0000') as [string, string];
      scopes.set(`${tenantId}|${companyId}`, { tenantId, companyId });
    }
    return [...scopes.values()];
  }

  async optOutByProviderMessage(_tx: unknown, scope: FinanceScope, channel: DunningChannel, providerMessageId: string, actorId: string, reason: string)
    : Promise<{ partyId: string; alreadyOptedOut: boolean } | null> {
    const message = this.messages(scope).find((row) => row.channel === channel && row.providerMessageId === providerMessageId && row.status === 'enviada');
    if (!message) return null;
    const key = keyOf(scope, message.partyId);
    const current = this.prefs.get(key);
    if (current?.optedOut) return { partyId: message.partyId, alreadyOptedOut: true };
    const at = this.clock().toISOString();
    this.prefs.set(key, { partyId: message.partyId, optedOut: true, channels: current?.channels ?? null, reason: current?.reason ?? reason, optedOutAt: at, optedOutVia: 'link',
      updatedAt: at, updatedBy: actorId, tokenHash: current?.tokenHash ?? null });
    return { partyId: message.partyId, alreadyOptedOut: false };
  }
}

export { DUNNING_CHANNELS, DUNNING_TEMPLATE_KEYS };
