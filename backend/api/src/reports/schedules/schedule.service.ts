import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { AuditWriteError } from '../../audit-trail/audit-writer.js';
import { assertReportsTouch, reportsActionAllowed, reportsActsOnAnyOwner, reportsTouchAllowed, unstorableTextPath } from '../builder/definitions.service.js';
import { MAX_REPORT_PAGE_SIZE, ReportEngineError, pageWindow, parsePageRequest, resolveBaseFilters } from '../engine/index.js';
import { EXPORT_MAX_FILTERS_BYTES, canonicalJson, sha256Hex } from '../export/export-files.js';
import { ReportExportServiceError } from '../export/export.service.js';
import { nextOccurrences } from './occurrences.js';
import { resolveScheduleSource, scheduleReachReader } from './recipient-reach.js';

import type { AccessAction } from '../../access-control/access.types.js';
import type { AuditEvent } from '../../audit-trail/audit-trail.service.js';
import type { ReportCreateBlocked } from '../builder/definitions.service.js';
import type { AnyLibraryReport, ReportScope } from '../engine/index.js';
import type { ExportAuditContext, ExportContext, ExportSourceRef, RequesterAccessResolver } from '../export/export.service.js';
import type { ScheduleFrequency } from './occurrences.js';
import type { ScheduleReach, ScheduleSourceDeps } from './recipient-reach.js';
import type {
  CompanyScope, DeliveryStatus, ReportScheduleBackend, ScheduleEventKind, ScheduleMember, ScheduleSource, ScheduleStatus, StoredDelivery, StoredSchedule,
} from './schedule.repository.js';

/**
 * F6-E1 (REQ-F6-018, REQ-F6-019, REQ-F6-022; R-F6-01; ADR-0009 §2.9): os envios agendados e a autorização vinculada.
 *
 * - Criar (relatórios: criar) nasce `aguardando_autorizacao`; destinatários são de 1 a 20 pessoas com vínculo ativo na empresa.
 * - Autorizar é só de quem tem relatórios: autorizar sem "só os seus" (dono e administrador), com a prévia e o `previewHash`: o
 *   hash cobre a versão, a fonte, os filtros, o formato, a frequência e os destinatários; mudou → `409 REPORT_PREVIEW_STALE`.
 *   Nenhuma rotina autoriza nada.
 * - Qualquer edição grava versão nova (com a lista de destinatários dela) e volta a `aguardando_autorizacao`.
 * - Pausar e encerrar: o dono do agendamento ou quem autoriza. Retomar só com a mesma configuração autorizada; se quem pausou foi
 *   outra pessoa, o dono do agendamento precisa poder autorizar.
 * - Ver: o próprio, aqueles de que é destinatário e, para quem autoriza, todos. O resto é o mesmo 404. Quem só recebe não vê a
 *   lista dos colegas nem as entregas deles.
 * - Toda mudança grava o evento do agendamento e a trilha `reports.schedule.*` na mesma transação.
 */

export type ReportScheduleErrorCode =
  | 'REPORT_SCHEDULE_REQUEST_INVALID'
  | 'REPORT_SCHEDULE_NOT_FOUND'
  | 'REPORT_SCHEDULE_RECIPIENT_INVALID'
  | 'REPORT_SCHEDULE_RECIPIENTS_LIMIT'
  | 'REPORT_SCHEDULE_STATE_INVALID'
  | 'REPORT_CONCURRENT_UPDATE'
  | 'REPORT_PREVIEW_STALE'
  | 'REPORT_IDEMPOTENCY_CONFLICT';

export const SCHEDULE_MAX_RECIPIENTS = 20;
/** Os formatos que o banco aceita (B1). O PDF é gerado pela exportação a partir da junção da E2. */
export const SCHEDULE_FORMATS: readonly string[] = Object.freeze(['csv', 'xlsx', 'pdf']);

const ERRORS: Readonly<Record<ReportScheduleErrorCode, { status: number; message: string }>> = Object.freeze({
  REPORT_SCHEDULE_REQUEST_INVALID: { status: 400, message: 'Pedido fora do formato. Confira o nome, o relatório, a frequência (com o dia certo) e o horário (HH:MM).' },
  REPORT_SCHEDULE_NOT_FOUND: { status: 404, message: 'Envio agendado não encontrado nesta empresa. Confira a lista de envios agendados.' },
  REPORT_SCHEDULE_RECIPIENT_INVALID: { status: 422, message: 'Há destinatário que não é membro ativo desta empresa. Escolha só pessoas da lista de membros.' },
  REPORT_SCHEDULE_RECIPIENTS_LIMIT: { status: 422, message: `Um envio agendado tem de 1 a ${SCHEDULE_MAX_RECIPIENTS} destinatários. Ajuste a lista.` },
  REPORT_SCHEDULE_STATE_INVALID: { status: 409, message: 'O envio agendado não está numa situação que permita isto. Recarregue a página; se ele foi editado, peça uma nova autorização.' },
  REPORT_CONCURRENT_UPDATE: { status: 409, message: 'Outra pessoa mudou este envio depois que você abriu. Recarregue a página e refaça a alteração.' },
  REPORT_PREVIEW_STALE: { status: 409, message: 'O envio mudou depois da prévia. Abra a prévia de novo, confira e autorize.' },
  REPORT_IDEMPOTENCY_CONFLICT: { status: 409, message: 'Essa chave de repetição já foi usada num pedido diferente. Gere outra chave para um pedido novo.' },
});

export class ReportScheduleServiceError extends Error {
  readonly statusCode: number;
  readonly expose = true;

  constructor(readonly code: ReportScheduleErrorCode, readonly details: Record<string, unknown> = {}) {
    super(ERRORS[code].message);
    this.name = 'ReportScheduleServiceError';
    this.statusCode = ERRORS[code].status;
  }
}

/** Por que a rotina suspendeu, com a próxima ação. */
export const SUSPENSION_MESSAGES = Object.freeze({
  dono_fora_da_empresa: 'Quem criou este envio não é mais membro ativo da empresa. Crie outro envio com um responsável atual.',
  dono_sem_permissao: 'Quem criou este envio não pode mais criar relatórios. Ajuste o perfil da pessoa e autorize de novo.',
  fonte_indisponivel: 'O relatório deste envio foi arquivado ou quem criou o envio não tem mais acesso a ele. Escolha outro relatório ou ajuste o acesso e autorize de novo.',
  modulo_desligado: 'O módulo deste relatório está desligado nesta empresa (ou fora do plano), então ninguém conseguiria abrir o arquivo. Ligue o módulo e autorize de novo.',
  autorizacao_invalida: 'A configuração não é mais a que foi autorizada. Confira a prévia e autorize de novo.',
});
export type SuspensionReason = keyof typeof SUSPENSION_MESSAGES;

/* ------------------------------------------------------------------------------------------------
 * Fonte e autorização (também usadas pela rotina)
 * ---------------------------------------------------------------------------------------------- */

/** A fonte vista por uma pessoa mora em `recipient-reach.ts`, junto da regra de quem recebe. */
export { canViewReports, resolveScheduleSource } from './recipient-reach.js';
export type { ScheduleSourceDeps } from './recipient-reach.js';

/** O que a autorização cobre. A rotina recalcula antes de enviar: linha diferente da autorizada não envia. */
export function scheduleAuthorizationHash(row: StoredSchedule): string {
  return sha256Hex(canonicalJson({
    kind: 'report_schedule_authorization', scheduleId: row.id, version: row.version, name: row.name, source: row.source, filters: row.filters, format: row.format,
    frequency: row.frequency, weekday: row.weekday, monthDay: row.monthDay, localTime: row.localTime, timeZone: row.timeZone, recipients: [...row.recipients].sort(),
  }));
}

/** Grava o evento da trilha na transação; sem trilha, a mudança é recusada (falha fechada). */
export async function recordScheduleAudit<Tx>(backend: ReportScheduleBackend<Tx>, audit: ExportAuditContext, event: AuditEvent, tx: Tx): Promise<void> {
  if (!audit.sink) throw new AuditWriteError();
  try {
    await backend.recordAudit(audit.sink, audit.request, event, tx);
  } catch (error) {
    throw error instanceof AuditWriteError ? error : new AuditWriteError(error);
  }
}

/** Resumo do agendamento para a trilha: configuração e ids de destinatários; nunca e-mail nem dado do relatório. */
export function scheduleAuditFields(row: StoredSchedule): Record<string, unknown> {
  return {
    name: row.name, source: row.source, filters: row.filters, format: row.format, frequency: row.frequency, weekday: row.weekday, monthDay: row.monthDay, localTime: row.localTime,
    timeZone: row.timeZone, recipients: row.recipients, status: row.status, version: row.version,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Corpo dos pedidos
 * ---------------------------------------------------------------------------------------------- */

const NAME = z.string().trim().min(1).max(120);
const SOURCE = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('biblioteca'), reportKey: z.string().min(3).max(61) }),
  z.strictObject({ kind: z.literal('personalizado'), definitionId: z.string().uuid().transform((id) => id.toLowerCase()) }),
]);
const FILTERS = z.record(z.string(), z.union([z.string().max(500), z.array(z.string().max(200)).max(100)]));
const RECIPIENTS = z.array(z.string().trim().min(1).max(200)).max(1_000);
const TIMING = {
  frequency: z.enum(['diaria', 'semanal', 'mensal']),
  weekday: z.number().int().min(1).max(7).optional(),
  monthDay: z.number().int().min(1).max(28).optional(),
  localTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u),
};
const createBody = z.strictObject({
  name: NAME, source: SOURCE, format: z.string().max(10), filters: FILTERS.optional(), ...TIMING, recipients: RECIPIENTS,
  idempotencyKey: z.string().regex(/^[\x21-\x7e]{16,128}$/u).optional(),
});
/** A fonte não muda (crie outro envio); `definitionVersion` troca a versão do relatório personalizado. */
const editBody = z.strictObject({
  expectedVersion: z.number().int().min(1), name: NAME.optional(), format: z.string().max(10).optional(), filters: FILTERS.optional(), frequency: TIMING.frequency.optional(),
  weekday: TIMING.weekday, monthDay: TIMING.monthDay, localTime: TIMING.localTime.optional(), recipients: RECIPIENTS.optional(), definitionVersion: z.number().int().min(1).optional(),
});
const authorizeBody = z.strictObject({ previewHash: z.string().regex(/^[0-9a-f]{64}$/u) });

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const bad = unstorableTextPath(raw);
  if (bad !== null) throw new ReportScheduleServiceError('REPORT_SCHEDULE_REQUEST_INVALID', { issues: [{ path: bad.join('.').slice(0, 80), code: 'invalid_text' }] });
  const parsed = schema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  // Só caminho e código: o texto recebido não volta na resposta.
  throw new ReportScheduleServiceError('REPORT_SCHEDULE_REQUEST_INVALID', {
    issues: parsed.error.issues.slice(0, 20).map((issue) => ({ path: issue.path.map(String).join('.').slice(0, 80), code: issue.code })),
  });
}

/* ------------------------------------------------------------------------------------------------
 * Saída
 * ---------------------------------------------------------------------------------------------- */

/**
 * FIX-F6-RISCO c: o que a pessoa pode fazer com o envio, dito PELO SERVIDOR com as mesmas regras das rotas (como as definições do
 * construtor): a tela só mostra o botão que vier `true`. As rotas conferem tudo de novo.
 */
export interface ScheduleCapabilities { edit: boolean; authorize: boolean; pause: boolean; resume: boolean; close: boolean }

/** `canWrite` é o papel que grava na empresa (RBAC), que toda rota de escrita exige antes do perfil; sem ele, nenhuma ação é oferecida. */
export type ScheduleContext = ExportContext & { canWrite?: boolean };

export interface ReportScheduleView {
  id: string;
  capabilities: ScheduleCapabilities;
  name: string;
  ownerId: string;
  isMine: boolean;
  source: ScheduleSource;
  filters: Record<string, unknown>;
  format: string;
  frequency: ScheduleFrequency;
  weekday: number | null;
  monthDay: number | null;
  localTime: string;
  timeZone: string;
  status: ScheduleStatus;
  version: number;
  authorizedBy: string | null;
  authorizedAt: string | null;
  suspendedReason: string | null;
  suspendedMessage: string | null;
  nextOccurrenceAt: string | null;
  recipients: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ReportDeliveryView {
  id: string;
  scheduleVersion: number;
  occurrenceKey: string;
  recipientUserId: string;
  status: DeliveryStatus;
  reason: string | null;
  exportId: string | null;
  provider: string | null;
  createdAt: string;
}

export interface AuthorizationSummary {
  nome: string;
  versao: number;
  fonte: ScheduleSource & { titulo: string };
  filtros: Record<string, unknown>;
  formato: string;
  frequencia: { tipo: ScheduleFrequency; diaSemana: number | null; diaMes: number | null; hora: string; fuso: string };
  proximasOcorrencias: Array<{ key: string; at: string }>;
  /** `semAcesso` (FIX-REV-B, B7): com o acesso de agora, esta pessoa não receberia. Ausente = o servidor não conferiu. */
  destinatarios: Array<{ userId: string; name: string | null; temEmail: boolean; semAcesso?: boolean }>;
  /** Quantos destinatários não receberiam por falta de acesso, com o que fazer; `null` = todos têm acesso. Fora do hash. */
  semAcesso?: { quantidade: number; mensagem: string } | null;
  aviso: string;
}

const deliveryView = (row: StoredDelivery): ReportDeliveryView => ({
  id: row.id, scheduleVersion: row.scheduleVersion, occurrenceKey: row.occurrenceKey, recipientUserId: row.recipientUserId, status: row.status, reason: row.reason,
  exportId: row.exportId, provider: row.provider, createdAt: row.createdAt,
});

/** O aviso da prévia: quantos não receberiam e o que fazer antes de autorizar. */
function withoutAccess(row: StoredSchedule, reach: ScheduleReach): { quantidade: number; mensagem: string } | null {
  const count = reach.blocked.length;
  if (count === 0) return null;
  const total = row.recipients.length;
  const who = `${count} de ${total} ${total === 1 ? 'destinatário' : 'destinatários'} não ${count === 1 ? 'vai' : 'vão'} receber este envio`;
  if (reach.ownerBlocked) {
    return { quantidade: count, mensagem: `${who}: quem criou o envio não tem mais acesso a este relatório, e o envio seria suspenso. Ajuste o acesso dessa pessoa ou crie outro envio.` };
  }
  const fix = row.source.kind === 'personalizado'
    ? 'Se o relatório é privado, compartilhe-o com a empresa antes de autorizar; se não é, ajuste o perfil dessas pessoas ou tire-as da lista.'
    : 'Ajuste o perfil dessas pessoas ou tire-as da lista antes de autorizar.';
  return { quantidade: count, mensagem: `${who}, porque o acesso de hoje não abre este relatório. ${fix}` };
}

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const notFound = () => new ReportScheduleServiceError('REPORT_SCHEDULE_NOT_FOUND');
const invalidState = (status: ScheduleStatus) => new ReportScheduleServiceError('REPORT_SCHEDULE_STATE_INVALID', { status });
const companyOf = (scope: CompanyScope): CompanyScope => ({ tenantId: scope.tenantId, companyId: scope.companyId });

type AccessScope = Pick<ReportScope, 'actorId' | 'access'>;

function denied(scope: AccessScope, action: AccessAction): AccessDeniedError {
  const code = reportsActionAllowed(scope, action) ? 'ACCESS_OWN_ONLY' : 'ACCESS_ACTION_DENIED';
  return new AccessDeniedError(code, accessDeniedMessage(code, { resource: 'reports', action }));
}

/** R-F6-01: autorizar = relatórios: autorizar sem "só os seus" (dono e administrador). */
export function assertReportsAuthorize(scope: AccessScope): void {
  if (!reportsActsOnAnyOwner(scope, 'approve')) throw denied(scope, 'approve');
}

export interface ReportScheduleServiceDeps<Tx> extends ScheduleSourceDeps {
  backend: ReportScheduleBackend<Tx>;
  clock: () => Date;
  moduleEnabled?: (scope: CompanyScope, moduleId: string) => Promise<boolean>;
  /** A pessoa tem algum conjunto de dados do construtor ao alcance (acesso e módulo)? Ele também é fonte de envio. Sem ele, só a biblioteca conta. */
  hasDataset?: (scope: ReportScope) => Promise<boolean>;
  /** O acesso ATUAL de cada destinatário (o mesmo da rotina), para a prévia dizer quem não receberia. Sem ele, a prévia não confere. */
  requesterAccess?: RequesterAccessResolver;
  ids?: () => string;
}

type Change = { row: StoredSchedule; kind: ScheduleEventKind; action: string; summary: string; previewHash?: string };

export class ReportScheduleService<Tx> {
  private readonly ids: () => string;

  constructor(private readonly deps: ReportScheduleServiceDeps<Tx>) {
    this.ids = deps.ids ?? (() => randomUUID());
  }

  /* -------------------------------- criar e editar -------------------------------- */

  async create(ctx: ScheduleContext, body: unknown): Promise<{ schedule: ReportScheduleView; replayed: boolean }> {
    const { scope } = ctx;
    if (!reportsActionAllowed(scope, 'create')) throw denied(scope, 'create');
    const request = parse(createBody, body);
    const { report, source } = await this.usableSource(scope, request.source);
    const at = this.deps.clock().toISOString();
    const row: StoredSchedule = {
      ...companyOf(scope), id: this.ids(), ownerId: scope.actorId, name: request.name, source, filters: this.filtersOf(scope, report, request.filters ?? {}),
      format: this.formatOf(request.format), ...this.timingOf(request), timeZone: scope.timeZone, status: 'aguardando_autorizacao', authorizationHash: null, authorizedBy: null,
      authorizedAt: null, suspendedReason: null, version: 1, nextOccurrenceAt: null, idempotencyKey: request.idempotencyKey ?? null, requestFingerprint: null, createdAt: at,
      updatedAt: at, createdBy: scope.actorId, updatedBy: null, recipients: this.recipientsOf(request.recipients),
    };
    if (row.idempotencyKey !== null) {
      row.requestFingerprint = sha256Hex(canonicalJson({ name: row.name, source: request.source, filters: row.filters, format: row.format, ...this.timingOf(request), recipients: row.recipients }));
    }
    const repository = this.deps.backend.repository;
    const saved = await this.deps.backend.transaction(scope, async (tx) => {
      const replay = async () => {
        const existing = row.idempotencyKey === null ? null : await repository.findByKey(tx, scope, scope.actorId, row.idempotencyKey);
        if (!existing) return null;
        if (existing.requestFingerprint !== row.requestFingerprint) throw new ReportScheduleServiceError('REPORT_IDEMPOTENCY_CONFLICT');
        return { row: existing, replayed: true };
      };
      const before = await replay();
      if (before) return before;
      await this.assertMembers(tx, scope, row.recipients);
      if (!(await repository.insert(tx, row))) {
        const raced = await replay();
        if (raced) return raced;
        throw new ReportScheduleServiceError('REPORT_IDEMPOTENCY_CONFLICT');
      }
      await this.record(tx, ctx, { row, kind: 'criado', action: 'created', summary: `Envio agendado "${row.name}" criado; aguarda autorização.` });
      return { row, replayed: false };
    });
    return this.out(ctx, saved);
  }

  async edit(ctx: ScheduleContext, id: string, body: unknown): Promise<{ schedule: ReportScheduleView }> {
    const { scope } = ctx;
    const request = parse(editBody, body);
    // A fonte é conferida com o acesso de quem edita, antes de abrir a transação da escrita.
    const before = await this.visible(scope, id);
    assertReportsTouch(scope, before.ownerId, 'edit');
    const { report, source } = await this.usableSource(scope, before.source.kind === 'personalizado'
      ? { ...before.source, ...(request.definitionVersion === undefined ? {} : { definitionVersion: request.definitionVersion }) } : before.source);
    const changed = await this.mutate(ctx, id, async (tx, current) => {
      assertReportsTouch(scope, current.ownerId, 'edit');
      if (current.version !== request.expectedVersion) throw new ReportScheduleServiceError('REPORT_CONCURRENT_UPDATE');
      if (current.status === 'encerrado') throw invalidState(current.status);
      const timing = this.timingOf({
        frequency: request.frequency ?? current.frequency, localTime: request.localTime ?? current.localTime,
        // Ao trocar a frequência, o dia antigo não vale mais: precisa vir no pedido.
        weekday: request.weekday ?? (request.frequency === undefined ? current.weekday ?? undefined : undefined),
        monthDay: request.monthDay ?? (request.frequency === undefined ? current.monthDay ?? undefined : undefined),
      });
      const row: StoredSchedule = {
        ...current, ...timing, source, name: request.name ?? current.name, format: request.format === undefined ? current.format : this.formatOf(request.format),
        filters: request.filters === undefined ? current.filters : this.filtersOf(scope, report, request.filters), timeZone: scope.timeZone,
        recipients: request.recipients === undefined ? current.recipients : this.recipientsOf(request.recipients), version: current.version + 1,
        status: 'aguardando_autorizacao', authorizationHash: null, authorizedBy: null, authorizedAt: null, suspendedReason: null, nextOccurrenceAt: null,
      };
      await this.assertMembers(tx, scope, row.recipients);
      return { row, kind: 'editado', action: 'edited', summary: `Envio agendado "${row.name}" editado (versão ${row.version}); aguarda nova autorização.` };
    });
    return { schedule: changed.schedule };
  }

  /* ---------------------------------- autorização ---------------------------------- */

  async authorizationPreview(ctx: ExportContext, id: string): Promise<{ previewHash: string; resumo: AuthorizationSummary }> {
    const { scope } = ctx;
    assertReportsAuthorize(scope);
    const row = await this.visible(scope, id);
    this.assertAuthorizable(row);
    const { report } = await this.usableSource(scope, row.source);
    const members = await this.deps.backend.transaction(scope, (tx) => this.assertMembers(tx, scope, row.recipients));
    const { requesterAccess } = this.deps;
    const reach = requesterAccess
      ? await scheduleReachReader({ ...this.deps, requesterAccess }, companyOf(scope), { timeZone: scope.timeZone, now: this.deps.clock() })(row, members) : null;
    return {
      previewHash: scheduleAuthorizationHash(row),
      resumo: {
        nome: row.name, versao: row.version, fonte: { ...row.source, titulo: report.title }, filtros: row.filters, formato: row.format,
        frequencia: { tipo: row.frequency, diaSemana: row.weekday, diaMes: row.monthDay, hora: row.localTime, fuso: row.timeZone },
        proximasOcorrencias: nextOccurrences(row, this.deps.clock(), row.timeZone, 3).map((item) => ({ key: item.key, at: item.at.toISOString() })),
        destinatarios: row.recipients.map((userId) => ({ userId, name: members.get(userId)?.name ?? null, temEmail: Boolean(members.get(userId)?.email),
          ...(reach ? { semAcesso: reach.blocked.includes(userId) } : {}) })),
        ...(reach ? { semAcesso: withoutAccess(row, reach) } : {}),
        aviso: 'Cada pessoa recebe por e-mail só o nome, o período e o link; o arquivo é gerado com o acesso dela e fica dentro do DZ23.',
      },
    };
  }

  async authorize(ctx: ScheduleContext, id: string, body: unknown): Promise<{ schedule: ReportScheduleView; replayed: boolean }> {
    const { scope } = ctx;
    assertReportsAuthorize(scope);
    const { previewHash } = parse(authorizeBody, body);
    const before = await this.visible(scope, id);
    if (before.status !== 'encerrado') await this.usableSource(scope, before.source);
    return this.mutate(ctx, id, async (tx, current) => {
      if (scheduleAuthorizationHash(current) !== previewHash) throw new ReportScheduleServiceError('REPORT_PREVIEW_STALE');
      if (current.status === 'ativo' && current.authorizationHash === previewHash) return null;
      this.assertAuthorizable(current);
      await this.assertMembers(tx, scope, current.recipients);
      const now = this.deps.clock();
      return {
        row: {
          ...current, status: 'ativo', authorizationHash: previewHash, authorizedBy: scope.actorId, authorizedAt: now.toISOString(), suspendedReason: null,
          nextOccurrenceAt: this.nextAfter(current, now),
        },
        kind: 'autorizado', action: 'authorized', previewHash, summary: `Envio agendado "${current.name}" autorizado (versão ${current.version}, ${current.recipients.length} destinatário(s)).`,
      };
    });
  }

  /* ------------------------------- pausar, retomar, encerrar ------------------------------- */

  async pause(ctx: ScheduleContext, id: string): Promise<{ schedule: ReportScheduleView; replayed: boolean }> {
    return this.mutate(ctx, id, async (_tx, current) => {
      this.assertOperate(ctx.scope, current);
      if (current.status === 'pausado') return null;
      if (current.status !== 'ativo') throw invalidState(current.status);
      return { row: { ...current, status: 'pausado', nextOccurrenceAt: null }, kind: 'pausado', action: 'paused', summary: `Envio agendado "${current.name}" pausado.` };
    });
  }

  async resume(ctx: ScheduleContext, id: string): Promise<{ schedule: ReportScheduleView; replayed: boolean }> {
    const { scope } = ctx;
    return this.mutate(ctx, id, async (_tx, current) => {
      this.assertOperate(scope, current);
      if (current.status === 'ativo') return null;
      if (current.status !== 'pausado') throw invalidState(current.status);
      if (current.updatedBy !== scope.actorId && !reportsActsOnAnyOwner(scope, 'approve')) throw denied(scope, 'approve');
      if (current.authorizationHash !== scheduleAuthorizationHash(current)) throw invalidState(current.status);
      return {
        row: { ...current, status: 'ativo', nextOccurrenceAt: this.nextAfter(current, this.deps.clock()) }, kind: 'retomado', action: 'resumed',
        summary: `Envio agendado "${current.name}" retomado; o que venceu durante a pausa não é enviado.`,
      };
    });
  }

  async close(ctx: ScheduleContext, id: string): Promise<{ schedule: ReportScheduleView; replayed: boolean }> {
    return this.mutate(ctx, id, async (_tx, current) => {
      assertReportsTouch(ctx.scope, current.ownerId, 'delete');
      if (current.status === 'encerrado') return null;
      return { row: { ...current, status: 'encerrado', nextOccurrenceAt: null }, kind: 'encerrado', action: 'closed', summary: `Envio agendado "${current.name}" encerrado.` };
    });
  }

  /* ---------------------------------- leitura ---------------------------------- */

  /**
   * `capabilities.create`: a pessoa pode criar envio e tem ao menos uma fonte ao alcance (J2-D26); só a falta de fonte sai em `createBlocked`.
   * A fonte de cada envio é conferida uma vez por fonte (`sourceCheck`).
   */
  async list(ctx: ScheduleContext): Promise<{ items: ReportScheduleView[]; capabilities: { create: boolean }; createBlocked?: ReportCreateBlocked }> {
    const { scope } = ctx;
    this.assertView(scope);
    const rows = await this.deps.backend.transaction(scope, (tx) => this.deps.backend.repository.list(tx, scope, {
      limit: 200, ...(reportsActsOnAnyOwner(scope, 'approve') ? {} : { visibleTo: scope.actorId }),
    }));
    const usable = this.sourceCheck(scope);
    const items: ReportScheduleView[] = [];
    for (const row of rows) items.push(await this.view(ctx, row, usable));
    const mayCreate = ctx.canWrite === true && reportsActionAllowed(scope, 'create');
    const create = mayCreate && await this.hasSource(scope, usable);
    return { items, capabilities: { create }, ...(mayCreate && !create ? { createBlocked: 'sem_fonte' as const } : {}) };
  }

  /** Algum relatório da biblioteca ou conjunto do construtor que a pessoa usaria agora. */
  private async hasSource(scope: ReportScope, usable: (source: ScheduleSource) => Promise<boolean>): Promise<boolean> {
    for (const report of this.deps.reports) if (await usable({ kind: 'biblioteca', reportKey: report.key })) return true;
    return this.deps.hasDataset ? this.deps.hasDataset(scope) : false;
  }

  async get(ctx: ScheduleContext, id: string): Promise<{ schedule: ReportScheduleView }> {
    return { schedule: await this.view(ctx, await this.visible(ctx.scope, id)) };
  }

  async deliveries(ctx: ExportContext, id: string, query: { page?: unknown; pageSize?: unknown }): Promise<{ items: ReportDeliveryView[]; page: number; pageSize: number; total: number }> {
    const { scope } = ctx;
    const row = await this.visible(scope, id);
    const page = parsePageRequest(query, 100);
    const found = await this.deps.backend.transaction(scope, (tx) => this.deps.backend.repository.deliveries(tx, scope, row.id, {
      ...pageWindow(page), ...(this.manages(scope, row) ? {} : { recipient: scope.actorId }),
    }));
    return { items: found.items.map(deliveryView), ...page, total: found.total };
  }

  /* ---------------------------------- internos ---------------------------------- */

  /** Trava a linha, confere que a pessoa a vê, aplica a mudança e grava linha, evento e trilha juntos. `null` = nada a mudar. */
  private async mutate(ctx: ScheduleContext, id: string, change: (tx: Tx, current: StoredSchedule) => Promise<Change | null>): Promise<{ schedule: ReportScheduleView; replayed: boolean }> {
    const { scope } = ctx;
    this.assertView(scope);
    if (!UUID_TEXT.test(id)) throw notFound();
    const saved = await this.deps.backend.transaction(scope, async (tx) => {
      const current = await this.deps.backend.repository.lock(tx, scope, id);
      if (!current || !this.sees(scope, current)) throw notFound();
      const applied = await change(tx, current);
      if (!applied) return { row: current, replayed: true };
      const row = { ...applied.row, updatedAt: this.deps.clock().toISOString(), updatedBy: scope.actorId };
      await this.deps.backend.repository.save(tx, row, current.version);
      await this.record(tx, ctx, { ...applied, row }, current);
      return { row, replayed: false };
    });
    return this.out(ctx, saved);
  }

  /** A resposta sai depois da transação: conferir a fonte pode ler o relatório personalizado, e não se abre segunda conexão dentro da primeira. */
  private async out(ctx: ScheduleContext, saved: { row: StoredSchedule; replayed: boolean }): Promise<{ schedule: ReportScheduleView; replayed: boolean }> {
    return { schedule: await this.view(ctx, saved.row), replayed: saved.replayed };
  }

  private async record(tx: Tx, ctx: ExportContext, change: Change, before?: StoredSchedule): Promise<void> {
    const { row } = change;
    await this.deps.backend.repository.addEvent(tx, row, {
      id: this.ids(), scheduleId: row.id, kind: change.kind, actorId: ctx.scope.actorId, scheduleVersion: row.version, previewHash: change.previewHash ?? null, reason: null,
      createdAt: row.updatedAt,
    });
    await recordScheduleAudit(this.deps.backend, ctx.audit, {
      action: `reports.schedule.${change.action}`, resource: 'report_schedules', recordId: row.id, scope: companyOf(row), actorId: ctx.scope.actorId, summary: change.summary,
      ...(before ? { before: scheduleAuditFields(before) } : {}),
      after: { ...scheduleAuditFields(row), ...(change.previewHash ? { previewHash: change.previewHash } : {}) },
    }, tx);
  }

  private async visible(scope: ReportScope, id: string): Promise<StoredSchedule> {
    this.assertView(scope);
    if (!UUID_TEXT.test(id)) throw notFound();
    const row = await this.deps.backend.transaction(scope, (tx) => this.deps.backend.repository.get(tx, scope, id));
    if (!row || !this.sees(scope, row)) throw notFound();
    return row;
  }

  private assertView(scope: ReportScope): void {
    if (!reportsActionAllowed(scope, 'view')) throw denied(scope, 'view');
  }

  /** O dono do agendamento ou quem autoriza. */
  private manages(scope: ReportScope, row: StoredSchedule): boolean {
    return row.ownerId === scope.actorId || reportsActsOnAnyOwner(scope, 'approve');
  }

  private sees(scope: ReportScope, row: StoredSchedule): boolean {
    return this.manages(scope, row) || row.recipients.includes(scope.actorId);
  }

  private assertOperate(scope: ReportScope, row: StoredSchedule): void {
    if (reportsActsOnAnyOwner(scope, 'approve')) return;
    if (row.ownerId !== scope.actorId || !reportsActionAllowed(scope, 'edit')) throw denied(scope, row.ownerId === scope.actorId ? 'edit' : 'approve');
  }

  private assertAuthorizable(row: StoredSchedule): void {
    if (row.status !== 'aguardando_autorizacao' && row.status !== 'suspenso') throw invalidState(row.status);
  }

  /** A fonte que a pessoa pode usar: sem acesso ou módulo desligado → o mesmo 404 do relatório inexistente; fonte restrita → 403. */
  private async usableSource(scope: ReportScope, ref: ExportSourceRef): Promise<{ report: AnyLibraryReport; source: ScheduleSource }> {
    const found = await resolveScheduleSource(this.deps, scope, ref);
    if (!found) throw new ReportEngineError('REPORT_NOT_FOUND');
    if (!found.access.allowed) {
      if (found.access.code === 'ACCESS_ACTION_DENIED') throw new ReportEngineError('REPORT_NOT_FOUND');
      throw new AccessDeniedError(found.access.code, accessDeniedMessage(found.access.code, { resource: 'reports', action: 'view' }));
    }
    if (this.deps.moduleEnabled && !(await this.deps.moduleEnabled(companyOf(scope), found.report.module))) throw new ReportEngineError('REPORT_NOT_FOUND');
    return found;
  }

  private formatOf(format: string): string {
    if (!SCHEDULE_FORMATS.includes(format)) throw new ReportExportServiceError('REPORT_EXPORT_FORMAT_INVALID');
    return format;
  }

  private timingOf(input: { frequency: ScheduleFrequency; weekday?: number | undefined; monthDay?: number | undefined; localTime: string }): Pick<StoredSchedule, 'frequency' | 'weekday' | 'monthDay' | 'localTime'> {
    const weekday = input.weekday ?? null;
    const monthDay = input.monthDay ?? null;
    if ((weekday !== null) !== (input.frequency === 'semanal') || (monthDay !== null) !== (input.frequency === 'mensal')) {
      throw new ReportScheduleServiceError('REPORT_SCHEDULE_REQUEST_INVALID', { issues: [{ path: input.frequency === 'mensal' ? 'monthDay' : 'weekday', code: 'frequency_mismatch' }] });
    }
    return { frequency: input.frequency, weekday, monthDay, localTime: input.localTime };
  }

  private recipientsOf(list: readonly string[]): string[] {
    const unique = [...new Set(list)].sort();
    if (unique.length < 1 || unique.length > SCHEDULE_MAX_RECIPIENTS) throw new ReportScheduleServiceError('REPORT_SCHEDULE_RECIPIENTS_LIMIT', { maximum: SCHEDULE_MAX_RECIPIENTS });
    return unique;
  }

  private async assertMembers(tx: Tx, scope: ReportScope, recipients: readonly string[]): Promise<Map<string, ScheduleMember>> {
    const members = await this.deps.backend.repository.members(tx, scope, recipients);
    const invalid = recipients.filter((userId) => !members.has(userId));
    if (invalid.length > 0) throw new ReportScheduleServiceError('REPORT_SCHEDULE_RECIPIENT_INVALID', { recipients: invalid });
    return members;
  }

  /**
   * Os filtros do agendamento, conferidos pelo esquema do relatório. O período fica RELATIVO (ex.: "mês atual"): cada ocorrência
   * resolve o dela. Página e comparação não entram: o arquivo leva todas as linhas do período, sem comparação (como na D2).
   */
  private filtersOf(scope: ReportScope, report: AnyLibraryReport, raw: Record<string, unknown>): Record<string, unknown> {
    const { page: _page, pageSize: _pageSize, comparison: _comparison, companyId: _companyId, ...query } = raw;
    const { base, rest } = resolveBaseFilters(query, scope.today, MAX_REPORT_PAGE_SIZE, { longPeriod: report.longPeriod });
    const parsed = report.filters.safeParse({ ...rest, ...base, comparison: 'nenhuma', page: 1, pageSize: MAX_REPORT_PAGE_SIZE });
    if (!parsed.success) {
      throw new ReportEngineError('REPORT_QUERY_INVALID', { issues: parsed.error.issues.slice(0, 20).map((issue) => ({ path: issue.path.map(String).join('.'), code: issue.code })) });
    }
    const preset = query.preset ?? 'mes_atual';
    const stored = JSON.parse(canonicalJson({
      ...rest, preset, granularity: base.granularity, ...(preset === 'personalizado' ? { from: base.period.from, to: base.period.to } : {}),
    })) as Record<string, unknown>;
    if (Buffer.byteLength(JSON.stringify(stored), 'utf8') > EXPORT_MAX_FILTERS_BYTES) throw new ReportEngineError('REPORT_QUERY_INVALID', { reason: 'filtros_grandes_demais' });
    return stored;
  }

  private nextAfter(row: StoredSchedule, now: Date): string {
    return nextOccurrences(row, now, row.timeZone, 1)[0]!.at.toISOString();
  }

  /** A pessoa usaria esta fonte agora (acesso ao relatório e módulo ligado)? Falha do banco sobe: não é um "não". */
  private sourceCheck(scope: ReportScope): (source: ScheduleSource) => Promise<boolean> {
    const known = new Map<string, Promise<boolean>>();
    return (source) => {
      const key = canonicalJson(source);
      const found = known.get(key) ?? this.usableSource(scope, source).then(() => true, (error: unknown) => {
        if (error instanceof AccessDeniedError || (error instanceof ReportEngineError && error.code === 'REPORT_NOT_FOUND')) return false;
        throw error;
      });
      known.set(key, found);
      return found;
    };
  }

  private async capabilitiesOf(ctx: ScheduleContext, row: StoredSchedule, usable: (source: ScheduleSource) => Promise<boolean>): Promise<ScheduleCapabilities> {
    const { scope } = ctx;
    if (ctx.canWrite !== true) return { edit: false, authorize: false, pause: false, resume: false, close: false };
    const authorizes = reportsActsOnAnyOwner(scope, 'approve');
    const operates = authorizes || (row.ownerId === scope.actorId && reportsActionAllowed(scope, 'edit'));
    const edit = row.status !== 'encerrado' && reportsTouchAllowed(scope, row.ownerId, 'edit');
    const authorize = authorizes && (row.status === 'aguardando_autorizacao' || row.status === 'suspenso');
    const source = (edit || authorize) && await usable(row.source);
    return {
      edit: edit && source, authorize: authorize && source, pause: operates && row.status === 'ativo',
      // Pausado por outra pessoa: só quem autoriza retoma (a mesma regra de `resume`).
      resume: operates && row.status === 'pausado' && (authorizes || row.updatedBy === scope.actorId) && row.authorizationHash === scheduleAuthorizationHash(row),
      close: row.status !== 'encerrado' && reportsTouchAllowed(scope, row.ownerId, 'delete'),
    };
  }

  private async view(ctx: ScheduleContext, row: StoredSchedule, usable = this.sourceCheck(ctx.scope)): Promise<ReportScheduleView> {
    const { scope } = ctx;
    const reason = row.suspendedReason;
    return {
      id: row.id, name: row.name, ownerId: row.ownerId, isMine: row.ownerId === scope.actorId, source: row.source, filters: row.filters, format: row.format, frequency: row.frequency,
      weekday: row.weekday, monthDay: row.monthDay, localTime: row.localTime, timeZone: row.timeZone, status: row.status, version: row.version, authorizedBy: row.authorizedBy,
      authorizedAt: row.authorizedAt, suspendedReason: reason,
      suspendedMessage: reason !== null && Object.hasOwn(SUSPENSION_MESSAGES, reason) ? SUSPENSION_MESSAGES[reason as SuspensionReason] : null,
      nextOccurrenceAt: row.nextOccurrenceAt, recipients: this.manages(scope, row) ? row.recipients : row.recipients.filter((userId) => userId === scope.actorId),
      createdAt: row.createdAt, updatedAt: row.updatedAt, capabilities: await this.capabilitiesOf(ctx, row, usable),
    };
  }
}
