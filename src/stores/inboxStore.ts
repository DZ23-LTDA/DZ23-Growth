import { create } from "zustand";
import { persist } from "zustand/middleware";
import { runtime } from "@/config/runtime";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import { InboxApiClient } from "@/services/inbox-api-client";
import { ApiError } from "@/lib/http/ApiError";
import { nextUnreadCount } from "@/stores/inboxUnread";
import { consolidateWhatsAppThreads } from "@/lib/whatsappIdentity";
import { useAuthStore } from "@/stores/authStore";

const uid = () => Math.random().toString(36).slice(2, 10);

export type InboxChannel = "WhatsApp" | "Chat";
export type InboxStatus = "Aberta" | "Aguardando" | "Em atendimento" | "Resolvida";
export type InboxPriority = "Urgente" | "Alta" | "Média" | "Baixa";
/** Da que passa na frente para a que espera. */
export const INBOX_PRIORITIES: readonly InboxPriority[] = ["Urgente", "Alta", "Média", "Baixa"];

export interface InboxMessage {
  id: string;
  author: "customer" | "agent" | "system";
  body: string;
  at: string;
  deliveryStatus?: "accepted" | "queued" | "sent" | "delivered" | "read" | "failed" | "uncertain";
  /** R-F7-55: situação e motivo em linguagem simples, escritos pelo servidor. */
  deliveryLabel?: string;
  reason?: { code: string; message: string; nextStep: string };
  messageType?: "text" | "audio" | "image" | "document" | "unknown";
  /** F0-D8d: esta mensagem é o reenvio manual da mensagem original com este id. */
  resendOfMessageId?: string;
  /** F0-D8e: anexo guardado (assets) de uma mensagem de saída com mídia. */
  mediaAssetId?: string;
  media?: {
    url?: string;
    mimeType?: string;
    filename?: string;
    caption?: string;
    voice?: boolean;
  };
}

export interface InboxNote {
  id: string;
  author: string;
  body: string;
  at: string;
}

export interface InboxMacro {
  id: string;
  title: string;
  body: string;
}

export interface InboxThread {
  id: string;
  version?: number;
  customer: string;
  channel: InboxChannel;
  priority: InboxPriority;
  status: InboxStatus;
  assignee: string | null;
  tags: string[];
  unread: boolean;
  unreadCount?: number;
  slaDueAt: string;
  createdAt: string;
  updatedAt: string;
  clientId?: string;
  dealId?: string;
  messages: InboxMessage[];
  notes: InboxNote[];
}

const defaultMacros: InboxMacro[] = [
  { id: "m1", title: "Saudação", body: "Olá! Sou do time DZ23. Como posso ajudar?" },
  { id: "m2", title: "Envio de proposta", body: "Segue nossa proposta em anexo. Qualquer dúvida, estou por aqui." },
  { id: "m3", title: "Encerramento", body: "Obrigado pelo contato! Encerrando este atendimento. Estamos à disposição." },
];

interface State {
  threads: InboxThread[];
  macros: InboxMacro[];
  activeId: string | null;
  loading: boolean;
  error: string | null;
  partialError: string | null;
  /** F1-FIX12 item 6: a última carga das conversas foi negada (403) — a tela mostra "sem permissão". */
  forbidden: boolean;
  loadThreads: (options?: { silent?: boolean }) => Promise<void>;
  setActive: (id: string | null) => void;
  sendMessage: (id: string, body: string) => Promise<InboxMessage["deliveryStatus"] | false>;
  /** F0-D8c: reenvio explícito de uma mensagem com envio incerto (cria uma nova mensagem). */
  resendMessage: (id: string, messageId: string) => Promise<InboxMessage["deliveryStatus"] | false>;
  addNote: (id: string, body: string, author?: string) => Promise<void>;
  /** O responsável é sempre o id da pessoa; a tela mostra o nome. */
  assign: (id: string, agentId: string | null) => Promise<void>;
  take: (id: string, agentId: string) => Promise<void>;
  transfer: (id: string, agent: { id: string; name: string }) => Promise<void>;
  close: (id: string) => Promise<void>;
  resolve: (id: string) => Promise<void>;
  reopen: (id: string) => Promise<void>;
  markUnread: (id: string, unread: boolean) => Promise<void>;
  setPriority: (id: string, p: InboxPriority) => Promise<void>;
  addTag: (id: string, tag: string) => Promise<void>;
  removeTag: (id: string, tag: string) => Promise<void>;
  linkContact: (id: string, clientId: string | undefined) => Promise<void>;
  linkDeal: (id: string, dealId: string | undefined) => Promise<void>;
  addMacro: (m: Omit<InboxMacro, "id">) => void;
  updateMacro: (id: string, patch: Partial<InboxMacro>) => void;
  removeMacro: (id: string) => void;
}

function findThread(threads: InboxThread[], id: string): InboxThread | undefined {
  return threads.find((thread) => thread.id === id);
}

const threadMutationQueues = new Map<string, Promise<void>>();
let threadsLoadInFlight: { requestKey: string; promise: Promise<void> } | null = null;

function isForbiddenError(error: unknown): boolean {
  return error instanceof ApiError && (error.httpStatus === 403 || error.code === "forbidden");
}

function currentLoadKey(): string {
  const auth = useAuthStore.getState();
  const userKey = auth.sessionId ?? auth.user?.id ?? "anonymous";
  const tenantKey = auth.selectedTenantId ?? auth.tenant?.workspace.id ?? "default";
  const companyKey = auth.selectedCompanyId ?? "";
  return `${userKey}:${tenantKey}:${companyKey}`;
}

function mutateThread(
  set: (partial: State | Partial<State> | ((state: State) => State | Partial<State>)) => void,
  id: string,
  mut: (thread: InboxThread) => InboxThread,
): Promise<void> {
  const previous = threadMutationQueues.get(id) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(async () => {
    const current = findThread(useInboxStore.getState().threads, id);
    if (!current) throw new Error("Conversa não encontrada.");

    const next = { ...mut(current), updatedAt: new Date().toISOString() };
    const persisted = runtime.USE_REST_API
      ? await InboxApiClient.updateThread(next, current)
      : next;
    if (!persisted) throw new Error("O backend não confirmou a atualização da conversa.");

    set((state) => ({
      threads: state.threads.map((thread) => thread.id === id ? persisted : thread),
      error: null,
      partialError: null,
    }));
  });

  threadMutationQueues.set(id, operation);
  void operation.finally(() => {
    if (threadMutationQueues.get(id) === operation) threadMutationQueues.delete(id);
  }).catch(() => undefined);
  return operation;
}

export const useInboxStore = create<State>()(
  persist(
    (set) => ({
      threads: [],
      macros: defaultMacros,
      activeId: null,
      loading: false,
      error: null,
      partialError: null,
      forbidden: false,
      loadThreads: async (options) => {
        if (!runtime.USE_REST_API) return;
        const requestKey = currentLoadKey();
        const inFlight = threadsLoadInFlight;
        if (inFlight?.requestKey === requestKey) return inFlight.promise;

        const promise = (async () => {
          if (!options?.silent) set({ loading: true, error: null, partialError: null });

          try {
            const threads = consolidateWhatsAppThreads(await InboxApiClient.listThreads());
            if (currentLoadKey() !== requestKey) return;
            set((state) => ({
              threads,
              activeId: state.activeId && threads.some((thread) => thread.id === state.activeId)
                ? state.activeId
                : threads[0]?.id ?? null,
              loading: false,
              error: null,
              partialError: null,
              forbidden: false,
            }));
          } catch (error) {
            if (currentLoadKey() !== requestKey) return;
            // F1-FIX12 item 6: 403 é sem permissão (nada da caixa fica na tela). Outra falha mantém
            // as conversas já confirmadas, com o aviso de atualização indisponível; sem nenhuma, erro.
            if (isForbiddenError(error)) {
              set({ threads: [], activeId: null, loading: false, error: null, partialError: null, forbidden: true });
              return;
            }
            // F1-FIX15 item 5: falha que não é 403 não é "sem permissão" (o 403 anterior não vale mais).
            set((state) => ({
              loading: false,
              forbidden: false,
              error: state.threads.length > 0 ? state.error : "Não foi possível carregar conversas reais agora.",
              partialError: state.threads.length > 0 ? "Atualização temporariamente indisponível; exibindo os últimos dados confirmados." : null,
            }));
          }
        })();
        threadsLoadInFlight = { requestKey, promise };
        try {
          await promise;
        } finally {
          if (threadsLoadInFlight?.promise === promise) threadsLoadInFlight = null;
        }
      },
      setActive: (id) => {
        set({ activeId: id });
        // Conversa já lida não grava: subir a versão à toa recusaria o Assumir de um colega.
        const opened = useInboxStore.getState().threads.find((thread) => thread.id === id);
        if (id && opened && (opened.unread || (opened.unreadCount ?? 0) > 0)) {
          void mutateThread(set, id, (thread) => ({ ...thread, unread: false, unreadCount: 0 }))
            .catch(() => set({ error: "Não foi possível marcar a conversa como lida." }));
        }
      },
      sendMessage: async (id, body) => {
        const text = body.trim();
        if (!text) return false;
        const thread = useInboxStore.getState().threads.find((item) => item.id === id);
        if (!thread) return false;

        try {
          const saved = runtime.USE_REST_API
            ? await InboxApiClient.addMessage(id, text, "outbound", `ui-message-${uid()}-${Date.now()}`)
            : undefined;
          await mutateThread(set, id, (thread) => ({
            ...thread,
            status: thread.status === "Resolvida" ? "Em atendimento" : thread.status,
            messages: [...thread.messages, {
              id: saved?.id ?? uid(), author: "agent", body: text,
              at: saved?.createdAt ?? new Date().toISOString(),
              ...(saved?.deliveryStatus ? { deliveryStatus: saved.deliveryStatus } : {}),
              ...(saved?.deliveryLabel ? { deliveryLabel: saved.deliveryLabel } : {}),
              ...(saved?.reason ? { reason: saved.reason } : {}),
            }],
          }));
          return saved?.deliveryStatus ?? "sent";
        } catch {
          set({ error: "Não foi possível enfileirar e registrar a mensagem." });
          return false;
        }
      },
      resendMessage: async (id, messageId) => {
        const thread = useInboxStore.getState().threads.find((item) => item.id === id);
        const original = thread?.messages.find((item) => item.id === messageId);
        if (!thread || !original || original.deliveryStatus !== "uncertain") {
          set({ error: "Só uma mensagem com envio incerto pode ser reenviada." });
          return false;
        }
        // F0-D8d: no máximo um reenvio por mensagem original (o backend também recusa com 409).
        if (thread.messages.some((item) => item.resendOfMessageId === messageId)) {
          set({ error: "Esta mensagem já foi reenviada." });
          return false;
        }
        try {
          // Chave estável por mensagem: duplo clique ou nova tentativa depois de erro de rede
          // devolvem o mesmo reenvio, nunca outro.
          const saved = runtime.USE_REST_API
            ? await InboxApiClient.resendMessage(id, messageId, `ui-resend-${messageId}`)
            : undefined;
          const savedKind = saved?.kind && saved.kind !== "system" ? saved.kind : undefined;
          const messageType = savedKind ?? original.messageType;
          set((state) => ({
            threads: state.threads.map((item) => item.id !== id ? item : {
              ...item,
              messages: [...item.messages, {
                id: saved?.id ?? uid(), author: "agent", body: saved?.body ?? original.body,
                at: saved?.createdAt ?? new Date().toISOString(),
                ...(saved?.deliveryStatus ? { deliveryStatus: saved.deliveryStatus } : {}),
                ...(saved?.deliveryLabel ? { deliveryLabel: saved.deliveryLabel } : {}),
                ...(saved?.reason ? { reason: saved.reason } : {}),
                ...(messageType ? { messageType } : {}),
                ...(original.media ? { media: original.media } : {}),
                ...((saved?.mediaAssetId ?? original.mediaAssetId) ? { mediaAssetId: saved?.mediaAssetId ?? original.mediaAssetId } : {}),
                resendOfMessageId: messageId,
              }],
            }),
            error: null,
          }));
          return saved?.deliveryStatus ?? "queued";
        } catch {
          set({ error: "Não foi possível reenviar a mensagem." });
          return false;
        }
      },
      addNote: async (id, body, author = useAuthStore.getState().user?.id ?? "Equipe") => {
        const text = body.trim();
        if (!text) return;
        if (runtime.USE_REST_API) await InboxApiClient.addMessage(id, text, "internal", `ui-note-${uid()}-${Date.now()}`);
        await mutateThread(set, id, (thread) => ({
          ...thread,
          notes: [{ id: uid(), author, body: text, at: new Date().toISOString() }, ...thread.notes],
        }));
      },
      assign: (id, agentId) =>
        mutateThread(set, id, (thread) => ({ ...thread, assignee: agentId })),
      take: (id, agentId) =>
        mutateThread(set, id, (thread) => ({ ...thread, assignee: agentId, status: "Em atendimento" })),
      transfer: (id, agent) =>
        mutateThread(set, id, (thread) => ({
          ...thread,
          assignee: agent.id,
          status: "Em atendimento",
          messages: [
            ...thread.messages,
            { id: uid(), author: "system", body: `Atendimento transferido para ${agent.name}.`, at: new Date().toISOString() },
          ],
        })),
      close: (id) =>
        mutateThread(set, id, (thread) => ({ ...thread, status: "Resolvida" })),
      resolve: (id) =>
        mutateThread(set, id, (thread) => ({ ...thread, status: "Resolvida", unread: false, unreadCount: 0 })),
      reopen: (id) =>
        mutateThread(set, id, (thread) => ({ ...thread, status: "Aberta" })),
      markUnread: (id, unread) =>
        mutateThread(set, id, (thread) => ({ ...thread, unread, unreadCount: nextUnreadCount(unread, thread.unreadCount) })),
      setPriority: (id, priority) =>
        mutateThread(set, id, (thread) => ({ ...thread, priority })),
      addTag: async (id, tag) => {
        const text = tag.trim();
        if (!text) return;
        await mutateThread(set, id, (thread) => ({
          ...thread,
          tags: Array.from(new Set([...thread.tags, text])),
        }));
      },
      removeTag: (id, tag) =>
        mutateThread(set, id, (thread) => ({ ...thread, tags: thread.tags.filter((value) => value !== tag) })),
      linkContact: (id, clientId) =>
        mutateThread(set, id, (thread) => ({ ...thread, clientId })),
      linkDeal: (id, dealId) =>
        mutateThread(set, id, (thread) => ({ ...thread, dealId })),
      addMacro: (macro) => set((state) => ({ macros: [...state.macros, { ...macro, id: uid() }] })),
      updateMacro: (id, macroPatch) =>
        set((state) => ({ macros: state.macros.map((macro) => (macro.id === id ? { ...macro, ...macroPatch } : macro)) })),
      removeMacro: (id) => set((state) => ({ macros: state.macros.filter((macro) => macro.id !== id) })),
    }),
    {
      name: "dz23.inbox",
      storage: tenantStorage,
      version: 2,
      migrate: (state) => {
        const value = state as Partial<State> | undefined;
        if (!runtime.USE_REST_API) return value ?? {};

        return {
          ...(value ?? {}),
          threads: [],
          activeId: null,
          loading: false,
          error: null,
          partialError: null,
        };
      },
      partialize: (state) => runtime.USE_REST_API
        ? { macros: state.macros, activeId: state.activeId }
        : state,
    },
  ),
);

registerTenantStore(useInboxStore);
