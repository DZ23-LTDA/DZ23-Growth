import { api } from "@/lib/api";

export type ProviderRuntimeStatus = "configured" | "partial" | "not_configured";
export type EvolutionConnectionState = "open" | "connecting" | "close" | "unknown";

export interface WhatsAppProviderRuntimeStatus {
  status: ProviderRuntimeStatus;
  configured: boolean;
  webhookUrl: string;
  required: Record<string, boolean>;
  optional: Record<string, boolean>;
}

export interface SofiaRouteRuntimeStatus {
  checked: boolean;
  active: boolean;
  companyScoped: boolean;
  project?: string;
  displayName?: string;
}

export interface WhatsAppRuntimeStatus {
  management: {
    canManageInstance: boolean;
    reasonCode?: "ROLE_REQUIRED" | "COMPANY_CONTEXT_REQUIRED";
  };
  meta: WhatsAppProviderRuntimeStatus & {
    apiVersion: string;
    callbackUrl: string;
    outboundConfigured: boolean;
    signatureValidationConfigured: boolean;
    phone: {
      checked: boolean;
      status?: string;
      codeVerificationStatus?: string;
      qualityRating?: string;
      platformType?: string;
      messagingLimitTier?: string;
      errorCode?: string;
    };
  };
  evolution: WhatsAppProviderRuntimeStatus & {
    instanceDefaultConfigured: boolean;
    connection: {
      state: EvolutionConnectionState;
      connected: boolean;
      checked: boolean;
      connectedPhoneNumber?: string;
      errorCode?: string;
    };
  };
  sofia: {
    nativePipelineEnabled: boolean;
    inboundCanReply: boolean;
    routes?: {
      meta: SofiaRouteRuntimeStatus;
      evolution: SofiaRouteRuntimeStatus;
    };
  };
}

export interface EvolutionConnectResult {
  instanceName: string;
  state: EvolutionConnectionState;
  qrCode?: string;
  pairingCode?: string;
}

export interface EvolutionStateResult {
  instanceName: string;
  state: EvolutionConnectionState;
  connected: boolean;
  connectedPhoneNumber?: string;
}

export interface EvolutionActivationResult {
  instanceName: string;
  active: boolean;
}

export interface MetaActivationResult {
  phoneNumberId: string;
  active: boolean;
}

export type WhatsAppSelectableProvider = "meta_whatsapp" | "evolution";
export interface WhatsAppChannelPreferenceResult {
  provider: WhatsAppSelectableProvider | null;
  options: Array<{ provider: WhatsAppSelectableProvider; connected: boolean; label: string; displayNumber?: string; reasonCode?: string }>;
}

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
}

function unwrap<T>(value: ApiEnvelope<T> | T): T {
  if (value && typeof value === "object" && "data" in value) {
    return (value as ApiEnvelope<T>).data as T;
  }

  return value as T;
}

export const WhatsAppRuntimeApiClient = {
  async getChannelPreference(): Promise<WhatsAppChannelPreferenceResult> {
    return unwrap(await api.get<ApiEnvelope<WhatsAppChannelPreferenceResult>>(
      "/api/whatsapp/channel-preference",
      { retry: false, skipGlobalErrorHandler: true },
    ));
  },

  async setChannelPreference(provider: WhatsAppSelectableProvider): Promise<WhatsAppChannelPreferenceResult> {
    return unwrap(await api.put<ApiEnvelope<WhatsAppChannelPreferenceResult>>(
      "/api/whatsapp/channel-preference",
      { provider },
      { retry: false, skipGlobalErrorHandler: true },
    ));
  },
  async getStatus(): Promise<WhatsAppRuntimeStatus> {
    const result = await api.get<ApiEnvelope<WhatsAppRuntimeStatus>>("/api/whatsapp/status", {
      retry: false,
      skipGlobalErrorHandler: true,
    });

    const status = unwrap(result);
    return {
      ...status,
      evolution: {
        ...status.evolution,
        connection: {
          ...status.evolution.connection,
          connected: status.evolution.connection.state === "open",
        },
      },
    };
  },

  async connectEvolution(): Promise<EvolutionConnectResult> {
    const result = await api.post<ApiEnvelope<EvolutionConnectResult>>(
      "/api/whatsapp/evolution/connect",
      undefined,
      { retry: false, skipGlobalErrorHandler: true },
    );

    return unwrap(result);
  },

  async getEvolutionConnectionState(): Promise<EvolutionStateResult> {
    const result = await api.get<ApiEnvelope<EvolutionStateResult>>(
      "/api/whatsapp/evolution/connection-state",
      { retry: false, skipGlobalErrorHandler: true },
    );

    const state = unwrap(result);
    return {
      ...state,
      connected: state.state === "open",
    };
  },

  async disconnectEvolution(): Promise<void> {
    await api.post<ApiEnvelope<unknown>>(
      "/api/whatsapp/evolution/disconnect",
      undefined,
      { retry: false, skipGlobalErrorHandler: true },
    );
  },

  async activateEvolutionSofia(): Promise<EvolutionActivationResult> {
    const result = await api.post<ApiEnvelope<EvolutionActivationResult>>(
      "/api/whatsapp/evolution/activate",
      undefined,
      { retry: false, skipGlobalErrorHandler: true },
    );
    return unwrap(result);
  },

  async activateMetaSofia(): Promise<MetaActivationResult> {
    const result = await api.post<ApiEnvelope<MetaActivationResult>>(
      "/api/whatsapp/meta/activate",
      undefined,
      { retry: false, skipGlobalErrorHandler: true },
    );
    return unwrap(result);
  },

  async deleteMetaConnection(): Promise<void> {
    await api.delete<ApiEnvelope<unknown>>(
      "/api/whatsapp/meta/connection",
      { retry: false, skipGlobalErrorHandler: true },
    );
  },

  async deleteEvolutionInstance(): Promise<void> {
    await api.delete<ApiEnvelope<unknown>>(
      "/api/whatsapp/evolution/instance",
      { retry: false, skipGlobalErrorHandler: true },
    );
  },
};
