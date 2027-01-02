import { pagePath, readAllPages } from "@/lib/all-pages";
import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import type { InboxMessage, InboxThread } from "@/stores/inboxStore";

interface Envelope<T> {
  data: T;
}
type PagedEnvelope<T> = Envelope<T[]> & { meta?: { hasMore?: boolean } };
type CanonicalMessage = {
  id: string;
  direction: "inbound" | "outbound" | "internal";
  body: string;
  authorActorId?: string;
  kind: "text" | "audio" | "image" | "document" | "system";
  deliveryStatus: "accepted" | "queued" | "sent" | "delivered" | "read" | "failed" | "uncertain";
  createdAt: string;
  mediaAssetId?: string;
  /** F0-D8d: reenvio manual da mensagem original com este id. */
  resendOfMessageId?: string;
};
type CanonicalConversation = {
  id: string;
  customerName: string;
  channel: "meta_whatsapp" | "evolution" | "web_chat";
  status: "open" | "pending" | "assigned" | "resolved";
  priority: "low" | "normal" | "high" | "urgent";
  assigneeActorId?: string;
  version: number;
  unreadCount: number;
  firstResponseDueAt?: string;
  resolutionDueAt?: string;
  createdAt: string;
  updatedAt: string;
  /** O número desta conversa mudou de dono: ela é só histórico. */
  numberChanged?: boolean;
  recipient?: { externalId: string; displayName: string; phone?: string; email?: string };
  providerConversationId?: string;
  messages?: CanonicalMessage[];
};
export type InboxQueueConfig = {
  id: string;
  name: string;
  routingMode: "manual" | "round_robin" | "least_loaded" | "sla";
  maxConcurrentPerAgent: number;
  timezone: string;
  active: boolean;
};
export type InboxTeamConfig = { id: string; queueId: string; name: string; active: boolean };
export type InboxMacroConfig = { id: string; title: string; body: string; active: boolean };
export type InboxLabelConfig = { id: string; name: string; color: string };
export type InboxMemberConfig = {
  id: string;
  queueId: string;
  teamId: string;
  actorId: string;
  capacity: number;
  availability: "online" | "busy" | "offline";
};
export type InboxBusinessHourConfig = {
  id: string;
  queueId: string;
  weekday: number;
  opensAt: string;
  closesAt: string;
};
export type InboxHolidayConfig = { id: string; queueId: string; holidayDate: string; name: string };
export type InboxAuditConfig = { id: string; actorId: string; action: string; createdAt: string; metadata?: Record<string, unknown> };
export type InboxIntelligence = {
  intent: string; urgency: "low" | "normal" | "high" | "critical"; sentiment: "negative" | "neutral" | "positive";
  summary: string; suggestedReply: string; action: "suggest" | "handoff"; approvalRequired: boolean;
  reasonCode: string; contextStatus: "available" | "unavailable";
  contextReferences: Array<{ domain: string; recordId: string; label: string }>;
};
export type NumberChangeResult = {
  conversations: number; unsentMessages: number;
  /** Quantos cadastros ainda têm o número; quais, só para quem vê todos os cadastros. */
  partiesWithNumber: number; parties?: Array<{ id: string; name: string }>;
  /** Até quando dá para desfazer. */
  undoUntil?: string;
};
export type InboxQuality = {
  volume: number; resolved: number; firstResponseAverageMinutes?: number; resolutionAverageMinutes?: number;
  slaBreaches: number; reopened: number; transferred: number; csatAverage?: number; nps?: number;
};
const companyQuery = () => {
  const companyId = useAuthStore.getState().selectedCompanyId;
  if (!companyId) throw new Error("INBOX_COMPANY_REQUIRED");
  return `?companyId=${encodeURIComponent(companyId)}`;
};
const options = { retry: false, skipGlobalErrorHandler: true } as const;
const channelToUi = (value: CanonicalConversation["channel"]): InboxThread["channel"] =>
  value === "web_chat" ? "Chat" : "WhatsApp";
const channelFromUi = (value: InboxThread["channel"], whatsappProvider?: "meta_whatsapp" | "evolution"): CanonicalConversation["channel"] =>
  value === "Chat" ? "web_chat" : whatsappProvider ?? "meta_whatsapp";
const statusToUi = (value: CanonicalConversation["status"]): InboxThread["status"] =>
  (
    ({
      open: "Aberta",
      pending: "Aguardando",
      assigned: "Em atendimento",
      resolved: "Resolvida",
    }) as const
  )[value];
const statusFromUi = (value: InboxThread["status"]): CanonicalConversation["status"] =>
  (
    ({
      Aberta: "open",
      Aguardando: "pending",
      "Em atendimento": "assigned",
      Resolvida: "resolved",
    }) as const
  )[value];
const priorityToUi = (value: CanonicalConversation["priority"]): InboxThread["priority"] =>
  value === "urgent" || value === "high" ? "Alta" : value === "normal" ? "Média" : "Baixa";
const priorityFromUi = (value: InboxThread["priority"]): CanonicalConversation["priority"] =>
  value === "Alta" ? "high" : value === "Média" ? "normal" : "low";
const message = (value: CanonicalMessage): InboxMessage => ({
  id: value.id,
  author:
    value.direction === "inbound"
      ? "customer"
      : value.direction === "internal"
        ? "system"
        : "agent",
  body: value.body,
  at: value.createdAt,
  deliveryStatus: value.deliveryStatus,
  messageType: value.kind === "system" ? "unknown" : value.kind,
  ...(value.resendOfMessageId ? { resendOfMessageId: value.resendOfMessageId } : {}),
  // F0-D8e: o anexo guardado acompanha a mensagem (não some ao recarregar a conversa).
  ...(value.mediaAssetId ? { mediaAssetId: value.mediaAssetId } : {}),
});
const thread = (value: CanonicalConversation): InboxThread => ({
  id: value.id,
  version: value.version,
  customer: value.customerName,
  channel: channelToUi(value.channel),
  priority: priorityToUi(value.priority),
  status: statusToUi(value.status),
  assignee: value.assigneeActorId ?? null,
  ...(value.numberChanged ? { numberChanged: true } : {}),
  tags: [
    ...(value.recipient?.phone && !value.numberChanged ? [`wa:${value.recipient.phone}`] : []),
    ...(value.channel === "meta_whatsapp" || value.channel === "evolution" ? [`provider:${value.channel}`] : []),
  ],
  unread: value.unreadCount > 0,
  unreadCount: value.unreadCount,
  slaDueAt: value.firstResponseDueAt ?? value.resolutionDueAt ?? value.updatedAt,
  createdAt: value.createdAt,
  updatedAt: value.updatedAt,
  messages: (value.messages ?? []).filter((item) => item.direction !== "internal").map(message),
  notes: (value.messages ?? [])
    .filter((item) => item.direction === "internal")
    .map((item) => ({
      id: item.id,
      author: item.authorActorId ?? "Equipe",
      body: item.body,
      at: item.createdAt,
    })),
});

export const InboxApiClient = {
  async listThreads() {
    const path = `/api/inbox/conversations${companyQuery()}`;
    return (await readAllPages((page) => api.get<PagedEnvelope<CanonicalConversation>>(pagePath(path, page), options))).map(thread);
  },
  async listQueues() {
    return (
      await api.get<Envelope<InboxQueueConfig[]>>(`/api/inbox/queues${companyQuery()}`, options)
    ).data;
  },
  async listTeams() {
    return (
      await api.get<Envelope<InboxTeamConfig[]>>(`/api/inbox/teams${companyQuery()}`, options)
    ).data;
  },
  async listLabels() {
    return (
      await api.get<Envelope<InboxLabelConfig[]>>(`/api/inbox/labels${companyQuery()}`, options)
    ).data;
  },
  async listMacros() {
    return (
      await api.get<Envelope<InboxMacroConfig[]>>(`/api/inbox/macros${companyQuery()}`, options)
    ).data;
  },
  async listMembers(queueId: string) {
    return (
      await api.get<Envelope<InboxMemberConfig[]>>(
        `/api/inbox/members${companyQuery()}&queueId=${encodeURIComponent(queueId)}`,
        options,
      )
    ).data;
  },
  async listBusinessHours(queueId: string) {
    return (
      await api.get<Envelope<InboxBusinessHourConfig[]>>(
        `/api/inbox/queues/${encodeURIComponent(queueId)}/business-hours${companyQuery()}`,
        options,
      )
    ).data;
  },
  async listHolidays(queueId: string) {
    return (
      await api.get<Envelope<InboxHolidayConfig[]>>(
        `/api/inbox/queues/${encodeURIComponent(queueId)}/holidays${companyQuery()}`,
        options,
      )
    ).data;
  },
  async listAudit() {
    return (
      await api.get<Envelope<InboxAuditConfig[]>>(
        `/api/inbox/audit${companyQuery()}&limit=30`,
        options,
      )
    ).data;
  },
  async analyze(conversationId: string, text: string) {
    return (await api.post<Envelope<InboxIntelligence>>(
      `/api/inbox/conversations/${encodeURIComponent(conversationId)}/intelligence${companyQuery()}`,
      { text }, options,
    )).data;
  },
  async quality() {
    return (await api.get<Envelope<InboxQuality>>(`/api/inbox/quality${companyQuery()}`, options)).data;
  },
  async submitSurvey(conversationId: string, survey: { kind: "csat"; score: number } | { kind: "nps"; score: number }, idempotencyKey: string) {
    return (await api.post<Envelope<{ submitted: true; duplicate: boolean }>>(
      `/api/inbox/conversations/${encodeURIComponent(conversationId)}/surveys${companyQuery()}`,
      survey, { ...options, idempotencyKey },
    )).data;
  },
  async createQueue(input: {
    name: string;
    routingMode: InboxQueueConfig["routingMode"];
    maxConcurrentPerAgent: number;
    /** Sem fuso, o servidor usa o da empresa (FUSO-3). */
    timezone?: string;
  }) {
    return (
      await api.post<Envelope<InboxQueueConfig>>(
        `/api/inbox/queues${companyQuery()}`,
        input,
        options,
      )
    ).data;
  },
  async createTeam(input: { queueId: string; name: string }) {
    return (
      await api.post<Envelope<InboxTeamConfig>>(`/api/inbox/teams${companyQuery()}`, input, options)
    ).data;
  },
  async createLabel(input: { name: string; color: string }) {
    return (
      await api.post<Envelope<InboxLabelConfig>>(
        `/api/inbox/labels${companyQuery()}`,
        input,
        options,
      )
    ).data;
  },
  async createMacro(input: { title: string; body: string }) {
    return (
      await api.post<Envelope<InboxMacroConfig>>(
        `/api/inbox/macros${companyQuery()}`,
        input,
        options,
      )
    ).data;
  },
  async saveMember(input: Omit<InboxMemberConfig, "id">) {
    return (
      await api.put<Envelope<InboxMemberConfig>>(
        `/api/inbox/members${companyQuery()}`,
        input,
        options,
      )
    ).data;
  },
  async replaceBusinessHours(
    queueId: string,
    windows: Array<Pick<InboxBusinessHourConfig, "weekday" | "opensAt" | "closesAt">>,
  ) {
    return (
      await api.put<Envelope<InboxBusinessHourConfig[]>>(
        `/api/inbox/queues/${encodeURIComponent(queueId)}/business-hours${companyQuery()}`,
        { windows },
        options,
      )
    ).data;
  },
  async createHoliday(queueId: string, input: { holidayDate: string; name: string }) {
    return (
      await api.post<Envelope<InboxHolidayConfig>>(
        `/api/inbox/queues/${encodeURIComponent(queueId)}/holidays${companyQuery()}`,
        input,
        options,
      )
    ).data;
  },
  async update(
    kind: "queues" | "teams" | "holidays" | "labels" | "macros",
    id: string,
    input: Record<string, unknown>,
  ) {
    return (
      await api.patch<Envelope<unknown>>(
        `/api/inbox/${kind}/${encodeURIComponent(id)}${companyQuery()}`,
        input,
        options,
      )
    ).data;
  },
  async remove(
    kind: "queues" | "teams" | "members" | "holidays" | "labels" | "macros",
    id: string,
  ) {
    return (
      await api.delete<Envelope<{ deleted: true; changed: boolean }>>(
        `/api/inbox/${kind}/${encodeURIComponent(id)}${companyQuery()}`,
        options,
      )
    ).data;
  },
  async createThread(
    value: Omit<InboxThread, "id">,
    route?: { provider?: "meta_whatsapp" | "evolution"; recipientPhone?: string },
  ): Promise<InboxThread | null> {
    const queue = (await this.listQueues())[0];
    if (!queue) throw new Error("INBOX_QUEUE_REQUIRED");
    const result = await api.post<Envelope<CanonicalConversation>>(
      `/api/inbox/conversations${companyQuery()}`,
      {
        queueId: queue.id,
        customerName: value.customer,
        channel: channelFromUi(value.channel, route?.provider),
        priority: priorityFromUi(value.priority),
        ...(route?.recipientPhone ? {
          recipient: { externalId: route.recipientPhone, phone: route.recipientPhone },
          providerConversationId: route.recipientPhone,
        } : {}),
      },
      options,
    );
    return thread(result.data);
  },
  async updateThread(value: InboxThread): Promise<InboxThread | null> {
    const result = await api.patch<Envelope<CanonicalConversation>>(
      `/api/inbox/conversations/${encodeURIComponent(value.id)}${companyQuery()}`,
      {
        expectedVersion: value.version ?? 1,
        status: statusFromUi(value.status),
        priority: priorityFromUi(value.priority),
        assigneeActorId: value.assignee,
        unreadCount: value.unread ? Math.max(1, value.unreadCount ?? 1) : 0,
      },
      options,
    );
    return {
      ...thread(result.data),
      tags: value.tags,
      messages: value.messages,
      notes: value.notes,
      ...(value.clientId ? { clientId: value.clientId } : {}),
      ...(value.dealId ? { dealId: value.dealId } : {}),
    };
  },
  async addMessage(
    id: string,
    body: string,
    direction: "outbound" | "internal",
    idempotencyKey: string,
    media?: { kind: "audio" | "image" | "document"; mediaAssetId: string },
  ) {
    const result = await api.post<Envelope<CanonicalMessage>>(
      `/api/inbox/conversations/${encodeURIComponent(id)}/messages${companyQuery()}`,
      { body, direction, ...(media ?? {}) },
      { ...options, headers: { "Idempotency-Key": idempotencyKey } },
    );
    return result.data;
  },
  /**
   * F0-D8c (DEC-52): reenvio EXPLÍCITO de uma mensagem com envio incerto. O backend cria uma
   * nova mensagem (nova linha na fila) e audita; o Idempotency-Key evita duplo clique.
   */
  async resendMessage(conversationId: string, messageId: string, idempotencyKey: string) {
    const result = await api.post<Envelope<CanonicalMessage>>(
      `/api/inbox/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/resend${companyQuery()}`,
      {},
      { ...options, headers: { "Idempotency-Key": idempotencyKey } },
    );
    return result.data;
  },
  /** A equipe disse que o número mudou de dono: o histórico fica separado e a próxima mensagem abre uma conversa nova. */
  async numberChanged(conversationId: string) {
    return (await api.post<Envelope<NumberChangeResult>>(`/api/inbox/conversations/${encodeURIComponent(conversationId)}/number-changed${companyQuery()}`, {}, options)).data;
  },
  /** Desfaz a troca em até 30 dias; o servidor diz por que não quando não dá. */
  async undoNumberChange(conversationId: string) {
    return (await api.post<Envelope<{ conversations: number }>>(`/api/inbox/conversations/${encodeURIComponent(conversationId)}/number-changed/undo${companyQuery()}`, {}, options)).data;
  },
  async sendWhatsAppText(input: {
    to: string;
    text: string;
    provider?: "meta_whatsapp" | "evolution";
    channelKey?: string;
  }) {
    const result = await api.post<
      Envelope<{ status: "sent" | "skipped" | "failed"; reasonCode?: string }>
    >("/api/whatsapp/test-message", input, options);
    return result.data;
  },
};
