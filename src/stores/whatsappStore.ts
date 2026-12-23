import { create } from "zustand";
import { persist } from "zustand/middleware";
import { runtime } from "@/config/runtime";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import { ApiError } from "@/lib/http/ApiError";
import { InboxApiClient, type InboxThreadChange } from "@/services/inbox-api-client";
import { consolidateWhatsAppThreads } from "@/lib/whatsappIdentity";
import { normalizeUnreadCount } from "@/stores/inboxUnread";
import { useAuthStore } from "@/stores/authStore";
import type { InboxThread, InboxMessage } from "@/stores/inboxStore";
import type {
  WaAssignee,
  WaConversation,
  WaMessage,
  WaMessageStatus,
  WaMessageType,
  WhatsappInstance,
  WhatsappMode,
  WhatsappStatus,
} from "@/types/sofia";

const uid = () => Math.random().toString(36).slice(2, 10);

const seedConversations = (): WaConversation[] => [
  {
    id: uid(),
    contactName: "Ana Souza",
    phoneNumber: "+55 11 98765-4321",
    lastMessageAt: new Date(Date.now() - 1000 * 60 * 5).toISOString(),
    unreadCount: 2,
    assignedTo: "me",
    messages: [
      { id: uid(), direction: "in", body: "Oi! Vi o anuncio, ainda tem disponibilidade?", type: "text", status: "read", createdAt: new Date(Date.now() - 1000 * 60 * 12).toISOString() },
      { id: uid(), direction: "out", body: "Oi Ana! Sim, temos. Posso te enviar a tabela?", type: "text", status: "read", createdAt: new Date(Date.now() - 1000 * 60 * 10).toISOString() },
      { id: uid(), direction: "in", body: "Pode mandar, por favor.", type: "text", status: "delivered", createdAt: new Date(Date.now() - 1000 * 60 * 5).toISOString() },
    ],
  },
  {
    id: uid(),
    contactName: "Bruno Lima",
    phoneNumber: "+55 21 99234-1122",
    lastMessageAt: new Date(Date.now() - 1000 * 60 * 60).toISOString(),
    unreadCount: 0,
    assignedTo: "sofia",
    messages: [
      { id: uid(), direction: "in", body: "Bom dia, qual o prazo de entrega?", type: "text", status: "read", createdAt: new Date(Date.now() - 1000 * 60 * 65).toISOString() },
      { id: uid(), direction: "out", body: "Bom dia, Bruno! Em ate 2 dias uteis para sua regiao.", type: "text", status: "read", createdAt: new Date(Date.now() - 1000 * 60 * 60).toISOString() },
    ],
  },
];

interface State extends WhatsappInstance {
  loading: boolean;
  error: string | null;
  loadConversations: (options?: { silent?: boolean }) => Promise<void>;
  setStatus: (status: WhatsappStatus) => void;
  setMode: (mode: WhatsappMode) => void;
  simulateConnect: () => void;
  disconnect: () => void;
  addAgent: (name: string) => void;
  removeAgent: (name: string) => void;
  addQuickReply: (shortcut: string, message: string) => void;
  removeQuickReply: (id: string) => void;
  sync: () => void;
  startConversation: (phoneNumber: string, contactName?: string, provider?: "meta_whatsapp" | "evolution") => Promise<string | null>;
  sendMessage: (
    conversationId: string,
    body: string,
    type?: WaMessageType,
    attachment?: { mediaName: string; mediaDataUrl: string; mediaMime: string; mediaAssetId?: string },
  ) => Promise<WaMessageStatus | false>;
  receiveMessage: (conversationId: string, body: string) => void;
  markConversationRead: (conversationId: string) => void;
  setAssignee: (conversationId: string, assignee: Exclude<WaAssignee, "colleague">) => void;
}

function toWaMessage(message: InboxMessage): WaMessage {
  return {
    id: message.id,
    direction: message.author === "customer" ? "in" : "out",
    body: message.body,
    type: message.messageType === "image" ? "image" : message.messageType === "audio" || message.messageType === "document" ? "file" : "text",
    // Missing provider status must never be presented as delivered/sent. The
    // REST contract normally supplies it; queued is the only honest fallback
    // until the outbox records a provider receipt or failure.
    status: deliveryStatus(message.deliveryStatus, message.author === "customer" ? "delivered" : "queued"),
    createdAt: message.at,
  };
}

function toInboxMessage(message: WaMessage): InboxMessage {
  return {
    id: message.id,
    author: message.direction === "in" ? "customer" : "agent",
    body: message.body,
    at: message.createdAt,
    deliveryStatus: message.status,
  };
}

function readThreadTag(thread: InboxThread, prefix: string): string | undefined {
  return thread.tags
    .find((tag) => tag.startsWith(prefix))
    ?.slice(prefix.length)
    .trim() || undefined;
}

function readThreadProvider(thread: InboxThread): WaConversation["provider"] {
  const provider = readThreadTag(thread, "provider:");
  return provider === "meta_whatsapp" || provider === "evolution" ? provider : undefined;
}

function assigneeOf(actorId: string | null): WaAssignee {
  if (!actorId) return null;
  if (actorId === "Sofia") return "sofia";
  return actorId === useAuthStore.getState().user?.id ? "me" : "colleague";
}

function threadToConversation(thread: InboxThread): WaConversation {
  const phoneNumber = readThreadTag(thread, "wa:") ?? "";
  const lastMessage = thread.messages.at(-1);

  return {
    id: thread.id,
    contactName: thread.customer,
    phoneNumber,
    ...(readThreadProvider(thread) ? { provider: readThreadProvider(thread) } : {}),
    ...(readThreadTag(thread, "channel:") ? { channelKey: readThreadTag(thread, "channel:") } : {}),
    lastMessageAt: lastMessage?.at ?? thread.updatedAt,
    unreadCount: normalizeUnreadCount(thread.unreadCount, thread.unread),
    assignedTo: assigneeOf(thread.assignee),
    assigneeActorId: thread.assignee,
    ...(thread.version ? { version: thread.version } : {}),
    messages: thread.messages.map(toWaMessage),
  };
}

function conversationToThread(conversation: WaConversation): InboxThread {
  const createdAt = conversation.messages[0]?.createdAt ?? conversation.lastMessageAt;

  return {
    id: conversation.id,
    customer: conversation.contactName,
    channel: "WhatsApp",
    priority: "Média",
    status: conversation.assignedTo ? "Em atendimento" : "Aberta",
    assignee: conversation.assignedTo === "sofia" ? "Sofia"
      : conversation.assignedTo === "me" ? conversation.assigneeActorId ?? useAuthStore.getState().user?.id ?? null
        : conversation.assignedTo === "colleague" ? conversation.assigneeActorId ?? null : null,
    tags: [
      ...(conversation.phoneNumber ? [`wa:${conversation.phoneNumber}`] : []),
      ...(conversation.provider ? [`provider:${conversation.provider}`] : []),
      ...(conversation.channelKey ? [`channel:${conversation.channelKey}`] : []),
    ],
    unread: conversation.unreadCount > 0,
    unreadCount: normalizeUnreadCount(conversation.unreadCount, conversation.unreadCount > 0),
    slaDueAt: new Date(Date.now() + 4 * 60 * 60_000).toISOString(),
    createdAt,
    updatedAt: conversation.lastMessageAt,
    messages: conversation.messages.map(toInboxMessage),
    notes: [],
  };
}

/**
 * FIX-F7-W2C: grava só a mudança, sobre a versão que a pessoa viu. Se um colega gravou antes, vale o que está no servidor; marcar como
 * lida não disputa com ninguém e é refeita uma vez sobre a versão nova.
 */
async function persistChange(conversationId: string, change: InboxThreadChange, again = "unreadCount" in change): Promise<void> {
  const find = () => useWhatsappStore.getState().conversations.find((item) => item.id === conversationId);
  const version = find()?.version;
  if (!runtime.USE_REST_API || !version) return;
  try {
    const saved = await InboxApiClient.changeThread(conversationId, version, change);
    useWhatsappStore.setState((state) => ({
      conversations: patchConversation(state.conversations, conversationId, (item) => ({ ...item, version: saved.version })),
    }));
  } catch (error) {
    await useWhatsappStore.getState().loadConversations({ silent: true });
    if (!again || !(error instanceof ApiError) || error.httpStatus !== 409 || !find()?.unreadCount) return;
    useWhatsappStore.setState((state) => ({ conversations: patchConversation(state.conversations, conversationId, (item) => ({ ...item, unreadCount: 0 })) }));
    await persistChange(conversationId, change, false);
  }
}

function patchConversation(
  conversations: WaConversation[],
  conversationId: string,
  mut: (conversation: WaConversation) => WaConversation,
) {
  return conversations.map((conversation) => (
    conversation.id === conversationId ? mut(conversation) : conversation
  ));
}

function deliveryStatus(status: string | undefined, fallback: WaMessageStatus): WaMessageStatus {
  if (status === "queued" || status === "sent" || status === "delivered" || status === "read" || status === "failed") return status;
  return fallback;
}

function e164(value: string): string {
  return `+${value.replace(/\D/gu, "")}`;
}

export const useWhatsappStore = create<State>()(
  persist(
    (set) => ({
      status: "disconnected",
      number: runtime.USE_REST_API ? "Backend DZ23" : undefined,
      lastSync: undefined,
      mode: "hybrid",
      queue: runtime.USE_REST_API ? [] : ["Ana Souza", "Bruno Lima", "Carla Dias"],
      quickReplies: runtime.USE_REST_API
        ? []
        : [
            { id: uid(), shortcut: "/oi", message: "Ola! Como posso ajudar voce hoje?" },
            { id: uid(), shortcut: "/preco", message: "Posso te enviar a tabela de planos com os valores atualizados?" },
          ],
      conversations: runtime.USE_REST_API ? [] : seedConversations(),
      loading: false,
      error: null,
      loadConversations: async (options) => {
        if (!runtime.USE_REST_API) return;
        if (!options?.silent) set({ loading: true, error: null });

        try {
          const threads = consolidateWhatsAppThreads(await InboxApiClient.listThreads());
          set({
            conversations: threads
              .filter((thread) => thread.channel === "WhatsApp")
              .map(threadToConversation),
            loading: false,
            error: null,
            lastSync: new Date().toISOString(),
          });
        } catch {
          set((state) => ({
            conversations: options?.silent ? state.conversations : [],
            loading: false,
            error: options?.silent ? state.error : "Não foi possível carregar conversas reais do WhatsApp.",
          }));
        }
      },
      setStatus: (status) => {
        if (runtime.USE_REST_API) return;
        set({ status });
      },
      setMode: (mode) => {
        if (runtime.USE_REST_API) return;
        set({ mode });
      },
      simulateConnect: () => {
        if (runtime.USE_REST_API) return;
        set({
          status: "connected",
          number: "+55 11 99876-4421",
          lastSync: new Date().toISOString(),
        });
      },
      disconnect: () => {
        if (runtime.USE_REST_API) return;
        set({ status: "disconnected", number: undefined, lastSync: undefined });
      },
      addAgent: (name) => {
        if (runtime.USE_REST_API) return;
        set((state) => ({ queue: [...state.queue, name] }));
      },
      removeAgent: (name) => {
        if (runtime.USE_REST_API) return;
        set((state) => ({ queue: state.queue.filter((agent) => agent !== name) }));
      },
      addQuickReply: (shortcut, message) => {
        if (runtime.USE_REST_API) return;
        set((state) => ({ quickReplies: [...state.quickReplies, { id: uid(), shortcut, message }] }));
      },
      removeQuickReply: (id) => {
        if (runtime.USE_REST_API) return;
        set((state) => ({ quickReplies: state.quickReplies.filter((reply) => reply.id !== id) }));
      },
      sync: () => {
        if (runtime.USE_REST_API) {
          void useWhatsappStore.getState().loadConversations();
          return;
        }

        set({ lastSync: new Date().toISOString() });
      },
      startConversation: async (phoneNumber, contactName, provider) => {
        const id = uid();
        const now = new Date().toISOString();
        const normalizedPhone = e164(phoneNumber);
        const conversation: WaConversation = {
          id,
          contactName: contactName?.trim() || normalizedPhone,
          phoneNumber: normalizedPhone,
          ...(provider ? { provider } : {}),
          lastMessageAt: now,
          unreadCount: 0,
          assignedTo: "me",
          messages: [],
        };

        if (runtime.USE_REST_API) {
          const { id: _id, ...threadInput } = conversationToThread(conversation);
          void _id;
          try {
            const created = await InboxApiClient.createThread(threadInput, {
              ...(provider ? { provider } : {}),
              recipientPhone: normalizedPhone,
            });
            if (!created) {
              set({ error: "Não foi possível registrar a conversa no backend." });
              return null;
            }
            const saved = threadToConversation(created);
            set((state) => ({
              conversations: state.conversations.some((item) => e164(item.phoneNumber) === normalizedPhone)
                ? state.conversations.map((item) => e164(item.phoneNumber) === normalizedPhone ? saved : item)
                : [saved, ...state.conversations],
              error: null,
            }));
            return saved.id;
          } catch {
            set({ error: "Não foi possível iniciar a conversa pelo backend." });
            return null;
          }
        }

        set((state) => {
          const existing = state.conversations.find((item) => e164(item.phoneNumber) === normalizedPhone);
          if (existing) return state;

          return { conversations: [conversation, ...state.conversations] };
        });

        return id;
      },
      sendMessage: async (conversationId, body, type = "text", attachment) => {
        const now = new Date().toISOString();
        const message: WaMessage = {
          id: uid(),
          direction: "out",
          body,
          type,
          status: "sent",
          createdAt: now,
          ...(attachment ?? {}),
        };

        if (runtime.USE_REST_API) {
          if (type !== "text" && !attachment?.mediaAssetId) {
            set({ error: "O anexo precisa ser enviado com segurança antes da mensagem." });
            return false;
          }

          const conversation = useWhatsappStore.getState().conversations.find((item) => item.id === conversationId);
          if (!conversation?.phoneNumber) {
            set({ error: "Conversa sem telefone valido para envio real." });
            return false;
          }

          try {
            const saved = await InboxApiClient.addMessage(
              conversationId,
              body,
              "outbound",
              `ui-message-${uid()}-${Date.now()}`,
              attachment?.mediaAssetId
                ? { kind: type === "image" ? "image" : "document", mediaAssetId: attachment.mediaAssetId }
                : undefined,
            );

            set((state) => {
              const conversations = patchConversation(state.conversations, conversationId, (item) => ({
                ...item,
                lastMessageAt: saved.createdAt,
                messages: [...item.messages, {
                  ...message,
                  id: saved.id,
                  createdAt: saved.createdAt,
                  status: deliveryStatus(saved.deliveryStatus, "queued"),
                }],
              }));
              return { conversations, error: null };
            });
            return deliveryStatus(saved.deliveryStatus, "queued");
          } catch {
            set({ error: "Mensagem nao foi enviada pelo backend." });
            return false;
          }
        }

        set((state) => {
          const conversations = patchConversation(state.conversations, conversationId, (conversation) => ({
            ...conversation,
            lastMessageAt: now,
            messages: [...conversation.messages, message],
          }));
          return { conversations };
        });
        return "sent";
      },
      receiveMessage: (conversationId, body) => {
        if (runtime.USE_REST_API) return;
        set((state) => {
          const now = new Date().toISOString();
          const conversations = patchConversation(state.conversations, conversationId, (conversation) => ({
            ...conversation,
            lastMessageAt: now,
            unreadCount: conversation.unreadCount + 1,
            messages: [
              ...conversation.messages,
              {
                id: uid(),
                direction: "in",
                body,
                type: "text",
                status: "delivered",
                createdAt: now,
              },
            ],
          }));
          return { conversations };
        });
      },
      markConversationRead: (conversationId) => {
        // Conversa já lida não grava: subir a versão à toa recusaria o Assumir de um colega.
        if (!useWhatsappStore.getState().conversations.find((item) => item.id === conversationId)?.unreadCount) return;
        set((state) => ({ conversations: patchConversation(state.conversations, conversationId, (conversation) => ({ ...conversation, unreadCount: 0 })) }));
        void persistChange(conversationId, { unreadCount: 0 });
      },
      setAssignee: (conversationId, assignee) => {
        const assigneeActorId = assignee === "sofia" ? "Sofia" : assignee === "me" ? useAuthStore.getState().user?.id ?? null : null;
        set((state) => ({ conversations: patchConversation(state.conversations, conversationId, (conversation) => ({ ...conversation, assignedTo: assignee, assigneeActorId })) }));
        void persistChange(conversationId, { assigneeActorId });
      },
    }),
    {
      name: "sofia.whatsapp",
      storage: tenantStorage,
      version: 3,
      migrate: (state) => {
        const value = state as Partial<State> | undefined;
        if (!runtime.USE_REST_API) return value ?? {};

        return {
          ...(value ?? {}),
          status: "disconnected",
          number: undefined,
          lastSync: null,
          conversations: [],
          queue: [],
          quickReplies: [],
          loading: false,
          error: null,
        };
      },
      partialize: (state) => runtime.USE_REST_API
        ? {
            mode: state.mode,
          }
        : state,
    },
  ),
);

registerTenantStore(useWhatsappStore);
