import { api, ApiError } from "@/lib/api";

export type SofiaMessageType = "text" | "audio" | "image" | "document";

export interface SofiaChatRequest {
  channelKey?: string;
  contactId?: string;
  contactName?: string;
  messageId?: string;
  type?: SofiaMessageType;
  text?: string;
  history?: Array<{
    role: "user" | "assistant";
    content: string;
  }>;
  media?: {
    id?: string;
    url?: string;
    mimeType?: string;
    sha256?: string;
    caption?: string;
    filename?: string;
    voice?: boolean;
  };
}

export interface SofiaChatReply {
  messageId: string;
  text: string;
  delivery?: {
    status?: "sent" | "skipped" | "failed";
    messageId?: string;
    reasonCode?: string;
  };
}

export interface SofiaChatResult {
  status: "queued" | "skipped" | "failed";
  reasonCode?: string;
  provider?: "native";
  channelProvider?: string;
  dispatchedMessages?: number;
  handoffQueued?: number;
  duplicateMessages?: number;
  replies: SofiaChatReply[];
}

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
  error?: {
    code?: string;
    message?: string;
  } | null;
  requestId?: string;
}

function unwrapEnvelope<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw) {
    const envelope = raw as ApiEnvelope<T>;
    if (envelope.success === false) {
      throw new ApiError({
        code: "server",
        message: envelope.error?.message ?? "Falha ao conversar com a Sofia.",
        requestId: envelope.requestId,
      });
    }
    return envelope.data as T;
  }

  if (raw && typeof raw === "object" && "data" in raw) {
    return (raw as { data: T }).data;
  }

  return raw as T;
}

function normalizeResult(value: SofiaChatResult): SofiaChatResult {
  return {
    ...value,
    replies: Array.isArray(value.replies) ? value.replies : [],
  };
}

export const SofiaApiClient = {
  async chat(input: SofiaChatRequest): Promise<SofiaChatResult> {
    const raw = await api.post<unknown>(
      "/api/sofia/chat",
      {
        type: input.type ?? "text",
        ...(input.channelKey ? { channelKey: input.channelKey } : {}),
        ...(input.contactId ? { contactId: input.contactId } : {}),
        ...(input.contactName ? { contactName: input.contactName } : {}),
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(input.text ? { text: input.text } : {}),
        ...(input.history?.length ? { history: input.history } : {}),
        ...(input.media ? { media: input.media } : {}),
      },
      {
        retry: false,
        skipGlobalErrorHandler: true,
      },
    );

    return normalizeResult(unwrapEnvelope<SofiaChatResult>(raw));
  },
};
