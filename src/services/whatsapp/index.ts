import type { WhatsappStatus } from "@/types/sofia";
import { useWhatsappStore } from "@/stores/whatsappStore";
import { runtime } from "@/config/runtime";
import { api } from "@/lib/api";

const delay = (ms = 200) => new Promise((r) => setTimeout(r, ms));

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
}

interface SendWhatsAppTestMessageResponse {
  provider: "meta_whatsapp" | "evolution";
  status: "sent" | "skipped" | "failed";
  messageId?: string;
  reasonCode?: string;
}

export type SendWhatsAppProvider = SendWhatsAppTestMessageResponse["provider"];

export interface SendWhatsAppTestMessageResult extends SendWhatsAppTestMessageResponse {
  ok: boolean;
  at: string;
}

function unwrap<T>(value: ApiEnvelope<T> | T): T {
  if (value && typeof value === "object" && "data" in value) {
    return (value as ApiEnvelope<T>).data as T;
  }

  return value as T;
}

export async function createWhatsAppInstance() {
  if (runtime.USE_REST_API) {
    throw new Error("WHATSAPP_PROVIDER_REQUIRED");
  }
  await delay();
  useWhatsappStore.setState({ status: "connecting" });
  return { id: "dev-whatsapp-instance", createdAt: new Date().toISOString() };
}

export async function getWhatsAppQRCode() {
  if (runtime.USE_REST_API) {
    throw new Error("WHATSAPP_PROVIDER_REQUIRED");
  }
  await delay();
  return { qr: "DEV-QR-CODE", expiresIn: 60 };
}

export async function getWhatsAppStatus(): Promise<WhatsappStatus> {
  await delay();
  return useWhatsappStore.getState().status;
}

export async function disconnectWhatsApp() {
  await delay();
  useWhatsappStore.getState().disconnect();
}

export async function sendTestMessage(
  to: string,
  body: string,
  options: { provider?: SendWhatsAppProvider; channelKey?: string } = {},
): Promise<SendWhatsAppTestMessageResult> {
  if (runtime.USE_REST_API) {
    const result = await api.post<ApiEnvelope<SendWhatsAppTestMessageResponse>>(
      "/api/whatsapp/test-message",
      {
        to,
        text: body,
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.channelKey ? { channelKey: options.channelKey } : {}),
      },
      {
        retry: false,
        skipGlobalErrorHandler: true,
      },
    );

    return {
      ok: unwrap(result).status === "sent",
      ...unwrap(result),
      at: new Date().toISOString(),
    };
  }

  await delay();
  void to;
  void body;
  return {
    ok: true,
    provider: options.provider ?? "meta_whatsapp",
    status: "sent",
    at: new Date().toISOString(),
  };
}
