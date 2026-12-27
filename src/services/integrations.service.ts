// Integration catalog and dev-only connection state.
//
// Production exposes the provider catalog but never stores OAuth/API-key state
// in the browser. Real connection flows must go through backend endpoints with
// encryption, audit trail and rotation.

import { useCallback, useEffect, useState } from "react";
import { LOAD_DEV_FIXTURES, USE_REST_API } from "@/config/runtime";
import type {
  IntegrationAuditEvent,
  IntegrationCategory,
  IntegrationConnection,
  IntegrationProvider,
  IntegrationStatus,
} from "@/types/integrations";

const OAUTH_REDIRECT = "/dashboard/configuracoes/integracoes/oauth/retorno";

export const INTEGRATION_PROVIDERS: IntegrationProvider[] = [
  {
    id: "google_workspace",
    name: "Google Workspace",
    vendor: "Google",
    category: "productivity",
    authKinds: ["oauth"],
    primaryAuth: "oauth",
    shortDescription: "Login com Google e sincronização da Google Agenda.",
    permissions: [
      { id: "events_read", label: "Ver eventos", description: "Lista eventos da agenda principal." },
      { id: "events_write", label: "Criar eventos", description: "Cria eventos a partir de tarefas e reuniões.", sensitive: true },
    ],
    oauth: { scopes: ["openid", "email", "calendar"], redirectPath: OAUTH_REDIRECT, usePkce: true },
    logoInitials: "GW",
    availability: "operational",
    scope: "company",
  },
  {
    id: "resend",
    name: "Resend",
    vendor: "Resend",
    category: "communication",
    authKinds: ["api_key"],
    primaryAuth: "api_key",
    shortDescription: "Envie e-mails transacionais usando um remetente verificado no Resend.",
    permissions: [
      {
        id: "send",
        label: "Enviar e-mails",
        description: "Envia mensagens usando somente o remetente autorizado nesta empresa.",
        sensitive: true,
      },
    ],
    advancedApiKey: {
      label: "API Key",
      placeholder: "re_••••",
      helpUrl: "https://resend.com/api-keys",
    },
    logoInitials: "Re",
    availability: "operational",
    scope: "company",
  },
  {
    id: "smtp",
    name: "Servidor SMTP",
    vendor: "E-mail da sua empresa",
    category: "communication",
    authKinds: ["api_key"],
    primaryAuth: "api_key",
    shortDescription: "Use o servidor de e-mail da sua empresa para enviar mensagens pelo DZ23.",
    permissions: [
      {
        id: "send",
        label: "Enviar e-mails",
        description: "Autentica no servidor informado e envia pelo remetente autorizado.",
        sensitive: true,
      },
    ],
    advancedApiKey: {
      label: "Senha SMTP",
      placeholder: "••••••••",
    },
    logoInitials: "SM",
    availability: "operational",
    scope: "company",
  },
  {
    id: "evolution",
    name: "WhatsApp / Evolution",
    vendor: "Evolution API",
    category: "communication",
    authKinds: ["api_key", "webhook"],
    primaryAuth: "api_key",
    shortDescription: "Conecte instâncias Evolution para automações de WhatsApp.",
    permissions: [
      { id: "send_msg", label: "Enviar mensagens", description: "Envia mensagens em nome da instância conectada.", sensitive: true },
      { id: "receive_msg", label: "Receber mensagens", description: "Recebe eventos via webhook." },
    ],
    advancedApiKey: { label: "API Key global da Evolution", placeholder: "Cole a AUTHENTICATION_API_KEY do servidor" },
    logoInitials: "Wa",
    availability: "operational",
    scope: "company",
    availabilityNote: "Informe a URL pública HTTPS e a chave do seu servidor Evolution; o pareamento das instâncias volta para Configurações › Integrações na F1.",
  },
  {
    id: "meta_whatsapp",
    name: "WhatsApp oficial (Meta)",
    vendor: "Meta",
    category: "communication",
    authKinds: ["api_key", "webhook"],
    primaryAuth: "api_key",
    shortDescription: "Conecte e valide um número oficial da WhatsApp Cloud API.",
    permissions: [
      { id: "send_msg", label: "Enviar mensagens", description: "Envia mensagens pelo número oficial autorizado.", sensitive: true },
      { id: "receive_msg", label: "Receber mensagens", description: "Recebe eventos assinados pela Meta via webhook." },
    ],
    advancedApiKey: { label: "Token permanente da Meta", placeholder: "EA••••" },
    logoInitials: "WM",
    availability: "managed",
    scope: "platform",
    availabilityNote: "O número oficial da Meta é configurado pelo Suporte DZ23; a empresa não informa credenciais aqui.",
  },
  {
    id: "stripe",
    name: "Stripe",
    vendor: "Stripe",
    category: "payments",
    authKinds: ["oauth", "api_key"],
    primaryAuth: "oauth",
    shortDescription: "Assinatura do DZ23. Ainda sem pagamento real testado.",
    permissions: [
      { id: "read", label: "Ler cobranças e clientes", description: "Consulta objetos da conta Stripe." },
      { id: "write", label: "Criar cobranças e assinaturas", description: "Gera checkouts em seu nome.", sensitive: true },
    ],
    oauth: { scopes: ["read_write"], redirectPath: OAUTH_REDIRECT },
    advancedApiKey: { label: "Secret Key", placeholder: "sk_••••" },
    logoInitials: "St",
    availability: "managed",
    scope: "platform",
    availabilityNote: "Checkout e assinaturas gerenciados pelo DZ23; não é uma conexão BYOK do cliente.",
  },
  {
    id: "webhooks",
    name: "Webhooks",
    vendor: "Você mesmo",
    category: "developer",
    authKinds: ["webhook"],
    primaryAuth: "webhook",
    shortDescription: "Envie eventos para qualquer URL HTTPS.",
    permissions: [
      { id: "emit", label: "Emitir eventos", description: "Envia payloads assinados HMAC." },
    ],
    logoInitials: "Wh",
    availability: "operational",
    scope: "tenant",
    managementPath: "/dashboard/desenvolvedores",
    availabilityNote: "Endpoints, assinatura e eventos no painel API & Desenvolvedores.",
  },
  {
    id: "api_keys",
    name: "Chaves de integração",
    vendor: "DZ23",
    category: "developer",
    authKinds: ["api_key"],
    primaryAuth: "api_key",
    shortDescription: "Chaves programáticas para automações internas.",
    permissions: [
      { id: "full", label: "Acesso total via chave", description: "Escopo definido no momento da criação.", sensitive: true },
    ],
    advancedApiKey: { label: "Chave gerada", placeholder: "dz23_pat_••••" },
    logoInitials: "Ak",
    availability: "operational",
    scope: "tenant",
    managementPath: "/dashboard/desenvolvedores",
    availabilityNote: "Criação, escopo, revogação e auditoria no painel API & Desenvolvedores.",
  },
  {
    id: "deepseek", name: "DeepSeek", vendor: "DeepSeek", category: "ai",
    authKinds: ["api_key"], primaryAuth: "api_key", shortDescription: "Modelos de raciocínio e código compatíveis com a API OpenAI.",
    permissions: [{ id: "inference", label: "Inferência de IA", description: "Processa prompts autorizados.", sensitive: true }],
    advancedApiKey: { label: "API Key", placeholder: "sk-••••", helpUrl: "https://platform.deepseek.com/api_keys" }, logoInitials: "Ds", availability: "operational", scope: "company",
  },
  {
    id: "ollama_cloud",
    name: "Ollama Cloud",
    vendor: "Ollama",
    category: "ai",
    authKinds: ["api_key"],
    primaryAuth: "api_key",
    shortDescription: "Alternativa da Sofia ao DeepSeek, com modelos do Ollama Cloud.",
    permissions: [{ id: "inference", label: "Inferência de IA", description: "Processa prompts autorizados no Ollama Cloud.", sensitive: true }],
    advancedApiKey: { label: "Modelo e chave de API", placeholder: "Cole a chave do Ollama Cloud", helpUrl: "https://ollama.com/settings/keys" },
    logoInitials: "Ol",
    availability: "operational",
    scope: "company",
  },
  {
    id: "focus_nfe",
    name: "Focus NFe",
    vendor: "Focus NFe",
    category: "fiscal",
    authKinds: ["api_key", "webhook"],
    primaryAuth: "api_key",
    shortDescription: "NF-e, NFC-e, NFS-e, CT-e e MDF-e por API.",
    permissions: [{ id: "fiscal_issue", label: "Emitir e consultar", description: "Emite, consulta e cancela documentos fiscais.", sensitive: true }],
    advancedApiKey: { label: "Token", placeholder: "focus_••••", helpUrl: "https://focusnfe.com.br/doc/" },
    logoInitials: "FN",
    availabilityNote: "Ainda sem nota emitida de verdade.",
  },
  {
    // F4-J2 (DEC-69): o emissor fiscal principal. Só a chave da empresa entra aqui; o endereço do serviço é do servidor.
    id: "open_notas_br",
    name: "Emissor fiscal (open_notas_br)",
    vendor: "open_notas_br",
    category: "fiscal",
    authKinds: ["api_key"],
    primaryAuth: "api_key",
    shortDescription: "Emissor principal de NF-e, NFC-e, NFS-e e dos outros modelos. A chave é conferida contra o CNPJ da matriz.",
    permissions: [{ id: "fiscal_issue", label: "Emitir e consultar", description: "Emite, consulta e cancela documentos fiscais.", sensitive: true }],
    advancedApiKey: { label: "Chave de API", placeholder: "Cole a chave do emissor" },
    logoInitials: "ON",
    availabilityNote: "Ainda sem nota emitida de verdade.",
  },
];

// ------------------------------ In-memory store (dev/mock) ---------------

type Listener = () => void;

class IntegrationsMemoryStore {
  private connections = new Map<string, IntegrationConnection>();
  private audit: IntegrationAuditEvent[] = [];
  private listeners = new Set<Listener>();

  subscribe(fn: Listener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit() {
    this.listeners.forEach((fn) => fn());
  }
  private log(providerId: string, kind: IntegrationAuditEvent["kind"], message: string) {
    this.audit.unshift({
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      providerId,
      kind,
      message,
      actor: "Você",
      at: new Date().toISOString(),
    });
    this.audit = this.audit.slice(0, 50);
  }

  get(providerId: string) {
    return this.connections.get(providerId);
  }
  getAudit(providerId?: string) {
    return providerId ? this.audit.filter((a) => a.providerId === providerId) : this.audit;
  }
  setStatus(providerId: string, status: IntegrationStatus) {
    const current = this.connections.get(providerId);
    if (current) {
      this.connections.set(providerId, { ...current, status });
      this.emit();
    }
  }
  connectOAuth(providerId: string, opts: { accountLabel?: string; scopes?: string[] } = {}) {
    const now = new Date();
    const expires = new Date(now.getTime() + 1000 * 60 * 60 * 24 * 30);
    this.connections.set(providerId, {
      id: `conn_${providerId}_${now.getTime()}`,
      providerId,
      status: "connected",
      mode: "oauth",
      accountLabel: opts.accountLabel ?? "Você",
      connectedBy: "Você",
      connectedAt: now.toISOString(),
      lastSyncAt: now.toISOString(),
      expiresAt: expires.toISOString(),
      grantedScopes: opts.scopes ?? [],
    });
    this.log(providerId, "connected", "Conta conectada via OAuth no ambiente local.");
    this.emit();
  }
  connectApiKey(providerId: string, opts: { label?: string } = {}) {
    const now = new Date();
    this.connections.set(providerId, {
      id: `conn_${providerId}_${now.getTime()}`,
      providerId,
      status: "advanced_mode",
      mode: "api_key",
      accountLabel: opts.label ?? "Chave manual",
      connectedBy: "Você",
      connectedAt: now.toISOString(),
    });
    this.log(providerId, "manual_key_added", "Chave manual adicionada (modo avançado).");
    this.emit();
  }
  disconnect(providerId: string) {
    if (this.connections.delete(providerId)) {
      this.log(providerId, "disconnected", "Acesso revogado.");
      this.emit();
    }
  }
  markExpired(providerId: string) {
    this.setStatus(providerId, "requires_reconnect");
    this.log(providerId, "sync_error", "Token expirado. Reconecte a integração.");
  }
}

const store = new IntegrationsMemoryStore();

// ------------------------------ Public API -------------------------------

export function listProviders(): IntegrationProvider[] {
  return INTEGRATION_PROVIDERS;
}
export function getProvider(id: string): IntegrationProvider | undefined {
  return INTEGRATION_PROVIDERS.find((p) => p.id === id);
}
export function providersByCategory(): Record<IntegrationCategory, IntegrationProvider[]> {
  const out = {} as Record<IntegrationCategory, IntegrationProvider[]>;
  for (const p of INTEGRATION_PROVIDERS) {
    (out[p.category] ??= []).push(p);
  }
  return out;
}

function useForceRender() {
  const [, set] = useState(0);
  useEffect(() => {
    const unsub = store.subscribe(() => set((n) => n + 1));
    return () => {
      unsub();
    };
  }, []);
}

export function useIntegrationConnection(providerId: string) {
  useForceRender();
  return store.get(providerId);
}
export function useIntegrationAudit(providerId?: string) {
  useForceRender();
  return store.getAudit(providerId);
}

export function useIntegrationActions(providerId: string) {
  return {
    connectOAuth: useCallback(
      (opts?: { accountLabel?: string; scopes?: string[] }) => {
        if (USE_REST_API || !LOAD_DEV_FIXTURES) return;
        store.setStatus(providerId, "connecting");
        setTimeout(() => store.connectOAuth(providerId, opts ?? {}), 700);
      },
      [providerId],
    ),
    connectApiKey: useCallback(
      (label?: string) => {
        if (USE_REST_API || !LOAD_DEV_FIXTURES) return;
        store.connectApiKey(providerId, { label });
      },
      [providerId],
    ),
    disconnect: useCallback(() => {
      if (USE_REST_API) return;
      store.disconnect(providerId);
    }, [providerId]),
    markExpired: useCallback(() => {
      if (USE_REST_API) return;
      store.markExpired(providerId);
    }, [providerId]),
    reconnect: useCallback(() => {
      if (USE_REST_API || !LOAD_DEV_FIXTURES) return;
      store.setStatus(providerId, "connecting");
      setTimeout(() => store.connectOAuth(providerId, {}), 500);
    }, [providerId]),
  };
}
