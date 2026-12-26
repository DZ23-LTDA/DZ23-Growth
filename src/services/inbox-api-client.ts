import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import type { InboxMessage, InboxThread } from "@/stores/inboxStore";

interface Envelope<T> {
  data: T;
}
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
  /** R-F7-55: situação e motivo em linguagem simples, escritos pelo servidor. */
  deliveryLabel?: string;
  reason?: { code: string; message: string; nextStep: string };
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
/** FIX-F7-W2B: pessoa da empresa, só com id e nome. */
export type InboxPerson = { id: string; name: string };
export type InboxThreadChange = { unreadCount: 0 } | { assigneeActorId: string | null };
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
export type InboxQuality = {
  volume: number; resolved: number; firstResponseAverageMinutes?: number; resolutionAverageMinutes?: number;
  slaBreaches: number; reopened: number; transferred: number; csatAverage?: number; nps?: number;
};
/** R-F7-55: o contato da conversa e o cadastro ligado a ele, com o acesso de quem pede (painel do cliente, F7-B2). */
export type InboxContactStatus = "automatico" | "confirmado" | "sugerido" | "ambiguo" | "recusado" | "sem_vinculo";
export type InboxContact = { restricted: true } | {
  restricted: false; id: string; displayName: string; status: InboxContactStatus;
  party: { partyId: string; name: string | null; state: "ativo" | "arquivado" | "anonimizado" | "excluido" } | null;
  suggestions: Array<{ partyId: string; name: string; documentMasked: string | null; match: "exato" | "nono_digito" }>;
};
/** PONTOS-W2: a oportunidade escolhida na conversa é a que vem com `linked: true`. */
export type InboxOpportunity = { id: string; title: string; valueCents: number; status: string; stageId: string; expectedCloseDate?: string; linked: boolean };
export type InboxContactPanel = {
  contact: InboxContact | null; canEditContact: boolean;
  opportunities: { restricted: true } | { restricted: false; items: InboxOpportunity[] };
  canChooseOpportunity: boolean;
};
const contactPath = (conversationId: string, action: string) => `/api/inbox/v2/conversations/${encodeURIComponent(conversationId)}/${action}${companyQuery()}`;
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
  (({ urgent: "Urgente", high: "Alta", normal: "Média", low: "Baixa" }) as const)[value];
const priorityFromUi = (value: InboxThread["priority"]): CanonicalConversation["priority"] =>
  (({ Urgente: "urgent", Alta: "high", "Média": "normal", Baixa: "low" }) as const)[value];
/** R-F7-55: só a mensagem que sai tem situação de entrega para explicar. */
const deliveryText = (value: CanonicalMessage): Pick<InboxMessage, "deliveryLabel" | "reason"> => ({
  ...(value.direction === "outbound" && value.deliveryLabel ? { deliveryLabel: value.deliveryLabel } : {}),
  ...(value.direction === "outbound" && value.reason ? { reason: value.reason } : {}),
});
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
  ...deliveryText(value),
});
const thread = (value: CanonicalConversation): InboxThread => ({
  id: value.id,
  version: value.version,
  customer: value.customerName,
  channel: channelToUi(value.channel),
  priority: priorityToUi(value.priority),
  status: statusToUi(value.status),
  assignee: value.assigneeActorId ?? null,
  tags: [
    ...(value.recipient?.phone ? [`wa:${value.recipient.phone}`] : []),
    ...(value.channel === "meta_whatsapp" || value.channel === "evolution" ? [`provider:${value.channel}`] : []),
  ],
  unread: value.unreadCount > 0,
  unreadCount: value.unreadCount,
  slaDueAt: value.firstResponseDueAt ?? value.resolutionDueAt ?? "9999-12-31T23:59:59.999Z",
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
  async contactPanel(conversationId: string): Promise<InboxContactPanel> {
    const { contact, canEditContact, opportunities, canChooseOpportunity } = (await api.get<Envelope<InboxContactPanel>>(contactPath(conversationId, "panel"), options)).data;
    return { contact, canEditContact, opportunities, canChooseOpportunity };
  },
  /** PONTOS-W2: a conversa tem uma oportunidade escolhida, guardada no servidor; `null` tira a escolha. */
  async chooseOpportunity(conversationId: string, opportunityId: string | null): Promise<string | null> {
    return (await api.put<Envelope<{ opportunityId: string | null }>>(contactPath(conversationId, "chosen-opportunity"), { opportunityId }, options)).data.opportunityId;
  },
  /** `confirm` aceita uma das sugestões; `link` liga qualquer cadastro que a pessoa pode ver. */
  async setContact(conversationId: string, action: "confirm" | "link", partyId: string): Promise<InboxContact> {
    return (await api.post<Envelope<{ contact: InboxContact }>>(contactPath(conversationId, `contact/${action}`), { partyId }, options)).data.contact;
  },
  async refuseContact(conversationId: string): Promise<InboxContact> {
    return (await api.post<Envelope<{ contact: InboxContact }>>(contactPath(conversationId, "contact/refuse"), {}, options)).data.contact;
  },
  async listThreads() {
    return (
      await api.get<Envelope<CanonicalConversation[]>>(
        `/api/inbox/conversations${companyQuery()}`,
        options,
      )
    ).data.map(thread);
  },
  /** Quem pode receber a conversa agora. */
  async listAssignees(conversationId: string): Promise<InboxPerson[]> {
    return (await api.get<Envelope<InboxPerson[]>>(`/api/inbox/v2/conversations/${encodeURIComponent(conversationId)}/assignees${companyQuery()}`, options)).data;
  },
  /** FIX-F7-W2C: as pessoas da empresa que podem atender, para escolher quem entra numa fila. */
  async listAttendants(): Promise<InboxPerson[]> {
    return (await api.get<Envelope<InboxPerson[]>>(`/api/inbox/v2/attendants${companyQuery()}`, options)).data;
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
  /** FIX-F7-W2C: grava só o que mudou, sobre a versão que a pessoa viu. O resto da conversa não vai no pedido. */
  async changeThread(id: string, expectedVersion: number, change: InboxThreadChange): Promise<InboxThread> {
    return thread((await api.patch<Envelope<CanonicalConversation>>(`/api/inbox/conversations/${encodeURIComponent(id)}${companyQuery()}`, { expectedVersion, ...change }, options)).data);
  },
  /** Com a conversa como estava (`before`), a prioridade só vai no pedido quando foi ela que mudou. */
  async updateThread(value: InboxThread, before?: InboxThread): Promise<InboxThread | null> {
    const result = await api.patch<Envelope<CanonicalConversation>>(
      `/api/inbox/conversations/${encodeURIComponent(value.id)}${companyQuery()}`,
      {
        expectedVersion: value.version ?? 1,
        status: statusFromUi(value.status),
        ...(before?.priority === value.priority ? {} : { priority: priorityFromUi(value.priority) }),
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
