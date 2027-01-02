import type {
  InboxAuditEvent,
  InboxBusinessHour,
  InboxConversation,
  InboxHoliday,
  InboxLabel,
  InboxMacro,
  InboxMessage,
  InboxQueue,
  InboxScope,
  InboxTeam,
  InboxTeamMember,
} from './inbox.types.js';
import type { RowWindow } from '../core/list-page.js';

export type ConversationQuery = { assigneeActorId?: string; window?: RowWindow };

export type InboxConversationPatch = Omit<Partial<InboxConversation>, 'assigneeActorId'> & {
  assigneeActorId?: string | null;
};

export interface InboxRepository {
  /** As mais movimentadas primeiro; `assigneeActorId` traz só as atribuídas à pessoa. */
  listConversations(scope: InboxScope, query?: ConversationQuery): Promise<InboxConversation[]>;
  findConversation(scope: InboxScope, id: string): Promise<InboxConversation | undefined>;
  createConversation(value: InboxConversation, audit: InboxAuditEvent): Promise<InboxConversation>;
  compareAndSwapConversation(input: {
    scope: InboxScope;
    id: string;
    expectedVersion: number;
    patch: InboxConversationPatch;
    audit: InboxAuditEvent;
  }): Promise<InboxConversation | undefined>;
  listMessages(scope: InboxScope, conversationId: string): Promise<InboxMessage[]>;
  listMessagesByConversationIds(
    scope: InboxScope,
    conversationIds: readonly string[],
  ): Promise<Map<string, InboxMessage[]>>;
  findMessageByIdempotency(
    scope: InboxScope,
    conversationId: string,
    key: string,
  ): Promise<InboxMessage | undefined>;
  /** Responsável de cada conversa que tem este anexo (sem responsável: `null`); vazio: nenhuma conversa o usa. */
  listAttachmentAssignees(scope: InboxScope, mediaAssetId: string): Promise<Array<string | null>>;
  createMessage(value: InboxMessage, audit: InboxAuditEvent): Promise<InboxMessage>;
  listQueues(scope: InboxScope): Promise<InboxQueue[]>;
  createQueue(value: InboxQueue, audit: InboxAuditEvent): Promise<InboxQueue>;
  /** FUSO-3: fuso da empresa, o valor inicial do horário de atendimento de uma fila nova. Sem ela (memória), o padrão do produto. */
  businessTimeZone?(scope: InboxScope): Promise<string>;
  findQueue(scope: InboxScope, id: string): Promise<InboxQueue | undefined>;
  updateQueue(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxQueue>,
    audit: InboxAuditEvent,
  ): Promise<InboxQueue | undefined>;
  deleteQueue(scope: InboxScope, id: string, audit: InboxAuditEvent): Promise<boolean>;
  listTeams(scope: InboxScope): Promise<InboxTeam[]>;
  saveTeam(value: InboxTeam, audit: InboxAuditEvent): Promise<InboxTeam>;
  updateTeam(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxTeam>,
    audit: InboxAuditEvent,
  ): Promise<InboxTeam | undefined>;
  deleteTeam(scope: InboxScope, id: string, audit: InboxAuditEvent): Promise<boolean>;
  listMembers(scope: InboxScope, queueId: string): Promise<InboxTeamMember[]>;
  saveMember(value: InboxTeamMember, audit: InboxAuditEvent): Promise<InboxTeamMember>;
  deleteMember(scope: InboxScope, id: string, audit: InboxAuditEvent): Promise<boolean>;
  listBusinessHours(scope: InboxScope, queueId: string): Promise<InboxBusinessHour[]>;
  replaceBusinessHours(
    scope: InboxScope,
    queueId: string,
    values: InboxBusinessHour[],
    audit: InboxAuditEvent,
  ): Promise<InboxBusinessHour[]>;
  listHolidays(scope: InboxScope, queueId: string): Promise<InboxHoliday[]>;
  saveHoliday(value: InboxHoliday, audit: InboxAuditEvent): Promise<InboxHoliday>;
  updateHoliday(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxHoliday>,
    audit: InboxAuditEvent,
  ): Promise<InboxHoliday | undefined>;
  deleteHoliday(scope: InboxScope, id: string, audit: InboxAuditEvent): Promise<boolean>;
  listLabels(scope: InboxScope): Promise<InboxLabel[]>;
  saveLabel(value: InboxLabel, audit: InboxAuditEvent): Promise<InboxLabel>;
  updateLabel(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxLabel>,
    audit: InboxAuditEvent,
  ): Promise<InboxLabel | undefined>;
  deleteLabel(scope: InboxScope, id: string, audit: InboxAuditEvent): Promise<boolean>;
  listMacros(scope: InboxScope): Promise<InboxMacro[]>;
  saveMacro(value: InboxMacro, audit: InboxAuditEvent): Promise<InboxMacro>;
  updateMacro(
    scope: InboxScope,
    id: string,
    patch: Partial<InboxMacro>,
    audit: InboxAuditEvent,
  ): Promise<InboxMacro | undefined>;
  deleteMacro(scope: InboxScope, id: string, audit: InboxAuditEvent): Promise<boolean>;
  activeAssignments(scope: InboxScope, actorId: string): Promise<number>;
  recordAudit(event: InboxAuditEvent): Promise<void>;
  findAuditByIdempotency(scope: InboxScope, conversationId: string, action: string, idempotencyHash: string): Promise<InboxAuditEvent | undefined>;
  listAudit(
    scope: InboxScope,
    filters?: { conversationId?: string; action?: string; limit?: number },
  ): Promise<InboxAuditEvent[]>;
}
