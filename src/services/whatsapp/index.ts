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
  /** F7-B1: a mensagem entra na fila; a resposta diz em que pé ela está. */
  status: "queued" | "accepted" | "sent" | "delivered" | "read" | "failed" | "uncertain" | "skipped";
  label?: string;
  messageId?: string;
  conversationId?: string;
  reasonCode?: string;
  reason?: { code: string; message: string; nextStep: string };
}

export type SendWhatsAppProvider = SendWhatsAppTestMessageResponse["provider"];

export interface SendWhatsAppTestMessageResult extends SendWhatsAppTestMessageResponse {
  /** O WhatsApp aceitou. "Na fila" ainda não é. */
  ok: boolean;
  at: string;
  /** F7-B1: o que dizer a quem enviou. Só diz "enviada" quando o WhatsApp confirma. */
  notice: { tone: "success" | "info" | "error"; text: string };
}

const PROVIDER_NAMES: Record<SendWhatsAppProvider, string> = { meta_whatsapp: "WhatsApp oficial (Meta)", evolution: "Evolution API" };

function testMessageNotice(result: SendWhatsAppTestMessageResponse): SendWhatsAppTestMessageResult["notice"] {
  const why = result.reason ? ` ${result.reason.message} ${result.reason.nextStep}` : "";
  switch (result.status) {
    case "queued":
      return { tone: "info", text: `Mensagem na fila de envio.${why || " Acompanhe pela conversa no Atendimento."}` };
    case "accepted":
      return { tone: "success", text: `Mensagem aceita pelo ${PROVIDER_NAMES[result.provider]}. A entrega ainda não foi confirmada.` };
    case "sent":
      return { tone: "success", text: "Mensagem enviada." };
    case "delivered":
    case "read":
      return { tone: "success", text: "Mensagem entregue." };
    case "uncertain":
      return { tone: "error", text: why.trim() || "Não dá para saber se a mensagem chegou. Não mande de novo ainda: confira com a pessoa." };
    default:
      return { tone: "error", text: `Mensagem não enviada.${why || " Confira a conexão do WhatsApp e tente de novo."}` };
  }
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
    let result: ApiEnvelope<SendWhatsAppTestMessageResponse> | SendWhatsAppTestMessageResponse;
    try {
      result = await api.post<ApiEnvelope<SendWhatsAppTestMessageResponse>>(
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
    } catch (error) {
      // Recusa da API (409 e 402): o texto já vem pronto para a pessoa. No resto, nem código nem texto técnico.
      const { httpStatus, message } = (error ?? {}) as { httpStatus?: number; message?: string };
      const refused = (httpStatus === 409 || httpStatus === 402) && message;
      const response = { provider: options.provider ?? "meta_whatsapp", status: "failed" } as const;
      return { ok: false, ...response, at: new Date().toISOString(), notice: refused ? { tone: "error", text: `Mensagem não enviada. ${message}` } : testMessageNotice(response) };
    }

    const response = unwrap(result);
    return {
      ok: ["accepted", "sent", "delivered", "read"].includes(response.status),
      ...response,
      at: new Date().toISOString(),
      notice: testMessageNotice(response),
    };
  }

  await delay();
  void to;
  void body;
  const response = { provider: options.provider ?? "meta_whatsapp", status: "queued" } as const;
  return { ok: false, ...response, at: new Date().toISOString(), notice: testMessageNotice(response) };
}
