import type { IntegrationConnectionDto } from "@/services/integration-connections.service";
import type { SofiaObservabilitySnapshot } from "@/services/observability.service";
import type { WhatsAppRuntimeStatus } from "@/services/whatsapp-runtime-api-client";

export type IntegrationHealthStatus =
  /** Configured and answering right now. */
  | "operational"
  /** Configured, but something needs attention before it fails. */
  | "attention"
  /** Configured and not answering. */
  | "down"
  /** Nothing to report because the customer never set it up. */
  | "not_configured"
  /** The check itself could not run, so we refuse to claim it is healthy. */
  | "unknown";

export type IntegrationHealthGroup = "channels" | "sofia" | "connectors";

export interface IntegrationHealthItem {
  key: string;
  name: string;
  group: IntegrationHealthGroup;
  status: IntegrationHealthStatus;
  /** One short sentence a non-technical owner can act on. Never a raw error code. */
  detail: string;
  checkedAt: string | null;
}

export interface IntegrationHealthView {
  items: IntegrationHealthItem[];
  counts: Record<IntegrationHealthStatus, number>;
}

const CONNECTOR_NAMES: Record<string, string> = {
  evolution: "Evolution API (WhatsApp)",
  focus_nfe: "Focus NFe",
  resend: "Resend",
  smtp: "Servidor SMTP",
  deepseek: "DeepSeek",
  ollama_cloud: "Ollama Cloud",
  meta_whatsapp: "WhatsApp (Meta)",
};

/**
 * Composes the three health contracts the API already exposes into one list.
 *
 * Every item comes from a live check; nothing here is a placeholder. When a
 * source is missing the item is reported as "unknown" instead of being hidden,
 * because silently dropping a connector reads as "everything is fine".
 */
export function buildIntegrationsHealth(input: {
  whatsapp: WhatsAppRuntimeStatus | undefined;
  sofia: SofiaObservabilitySnapshot | null | undefined;
  connections: IntegrationConnectionDto[] | undefined;
}): IntegrationHealthView {
  const items: IntegrationHealthItem[] = [
    ...channelItems(input.whatsapp),
    ...sofiaItems(input.sofia),
    ...connectorItems(input.connections),
  ];

  const counts: Record<IntegrationHealthStatus, number> = {
    operational: 0,
    attention: 0,
    down: 0,
    not_configured: 0,
    unknown: 0,
  };
  for (const item of items) counts[item.status] += 1;

  return { items, counts };
}

function channelItems(whatsapp: WhatsAppRuntimeStatus | undefined): IntegrationHealthItem[] {
  if (!whatsapp) {
    return [{
      key: "whatsapp",
      name: "WhatsApp",
      group: "channels",
      status: "unknown",
      detail: "Não foi possível verificar o WhatsApp agora.",
      checkedAt: null,
    }];
  }

  const items: IntegrationHealthItem[] = [];

  const evolution = whatsapp.evolution;
  items.push({
    key: "whatsapp-evolution",
    name: "WhatsApp (número próprio)",
    group: "channels",
    status: !evolution.configured
      ? "not_configured"
      : !evolution.connection.checked
        ? "unknown"
        : evolution.connection.connected
          ? "operational"
          : "down",
    detail: !evolution.configured
      ? "Ainda não conectado."
      : !evolution.connection.checked
        ? "A conexão não pôde ser verificada agora."
        : evolution.connection.connected
          ? `Conectado${evolution.connection.connectedPhoneNumber ? ` no número ${evolution.connection.connectedPhoneNumber}` : ""}.`
          : "Desconectado. Leia o QR Code novamente para voltar a receber mensagens.",
    checkedAt: null,
  });

  const meta = whatsapp.meta;
  if (meta.configured) {
    const phone = meta.phone;
    const expired = phone.codeVerificationStatus === "EXPIRED";
    items.push({
      key: "whatsapp-meta",
      name: "WhatsApp Business (Meta)",
      group: "channels",
      status: !phone.checked
        ? "unknown"
        : phone.status !== "CONNECTED"
          ? "down"
          : expired
            ? "attention"
            : "operational",
      detail: !phone.checked
        ? "O número não pôde ser verificado agora."
        : phone.status !== "CONNECTED"
          ? "O número não está conectado na Meta."
          : expired
            ? "Conectado, mas a verificação do número expirou. Renove na Meta para não perder o envio."
            : "Conectado e verificado.",
      checkedAt: null,
    });
  }

  return items;
}

function sofiaItems(sofia: SofiaObservabilitySnapshot | null | undefined): IntegrationHealthItem[] {
  // Este cartão fica na tela inicial: resposta incompleta é "não deu para verificar", nunca a página fora do ar.
  const runtime = sofia?.runtime;
  if (!runtime?.brain?.llm || !runtime.brain.rag) {
    return [{
      key: "sofia",
      name: "Sofia",
      group: "sofia",
      status: "unknown",
      detail: "Não foi possível verificar a Sofia agora.",
      checkedAt: null,
    }];
  }

  const parts: Array<{ key: string; name: string; probe: { configured: boolean; healthy: boolean | null; latencyMs: number | null; verified?: boolean }; ok: string; off: string }> = [
    { key: "sofia-llm", name: "Cérebro da Sofia", probe: runtime.brain.llm, ok: "Respondendo normalmente.", off: "Fora do ar. A Sofia não vai conseguir responder." },
    { key: "sofia-rag", name: "Memória da Sofia", probe: runtime.brain.rag, ok: "Consultando a base de conhecimento.", off: "Indisponível. A Sofia responde sem consultar seus documentos." },
  ];

  const truncation = runtime.brain.rag.vectorTruncation;

  return parts.map(({ key, name, probe, ok, off }) => {
    // Both services answer and the store accepts the writes, so nothing here
    // looks broken. The records are simply saved cut short.
    if (key === "sofia-rag" && truncation) {
      return {
        key,
        name,
        group: "sofia" as const,
        status: "attention" as const,
        detail: `Guardando informação cortada: o modelo gera ${truncation.model} posições e a base só comporta ${truncation.configured}. As buscas ficam menos precisas.`,
        checkedAt: runtime.checkedAt,
      };
    }

    return {
      key,
      name,
      group: "sofia" as const,
      status: !probe.configured
        ? "not_configured"
        : probe.healthy === null
          ? "unknown"
          : probe.healthy
            ? "operational"
            : "down",
      detail: !probe.configured
        ? "Não configurado."
        : probe.healthy === null
          ? probe.verified === false ? "Configurado, não verificado." : "Não foi possível verificar agora."
          : probe.healthy
            ? `${ok}${probe.latencyMs === null ? "" : ` (${probe.latencyMs} ms)`}`
            : off,
      checkedAt: runtime.checkedAt,
    };
  });
}

function connectorItems(connections: IntegrationConnectionDto[] | undefined): IntegrationHealthItem[] {
  if (!connections) {
    return [{
      key: "connectors",
      name: "Aplicativos conectados",
      group: "connectors",
      status: "unknown",
      detail: "Não foi possível listar os aplicativos conectados agora.",
      checkedAt: null,
    }];
  }

  return connections.map((connection) => ({
    key: `connector-${connection.providerId}`,
    name: CONNECTOR_NAMES[connection.providerId] ?? connection.providerId,
    group: "connectors" as const,
    status: connection.status === "connected"
      ? "operational"
      : connection.status === "pending_verification"
        ? "attention"
        : "down",
    detail: connection.status === "connected"
      ? "Conectado."
      : connection.status === "pending_verification"
        ? "Aguardando confirmação da conexão."
        : "Com erro. Reconecte para voltar a sincronizar.",
    checkedAt: connection.lastTestedAt ?? null,
  }));
}
