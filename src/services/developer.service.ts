import { useDeveloperStore } from "@/stores/developerStore";
import { useContactsStore } from "@/stores/contactsStore";
import { useProductsStore } from "@/stores/productsStore";
import { runtime } from "@/config/runtime";
import { api } from "@/lib/api";
import type {
  ApiEndpointDoc,
  ApiKey,
  ApiKeyPermission,
  ApiKeyUsageKind,
  ApiLog,
  ApiTesterRequest,
  ApiTesterResponse,
  DeveloperEnvironment,
  HttpMethod,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookEventName,
} from "@/types/developer";

function secureRandomToken(bytes = 24): string {
  const values = new Uint8Array(bytes);
  crypto.getRandomValues(values);
  return Array.from(values, (value) => value.toString(36).padStart(2, "0")).join("");
}

const uid = () => `${Date.now().toString(36)}_${secureRandomToken(8)}`;
const now = () => new Date().toISOString();

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
}

interface CreateApiKeyResponse {
  apiKey: ApiKey;
  oneTimeToken: string;
}

interface CreateWebhookResponse {
  webhook: WebhookEndpoint;
  oneTimeSecret?: string;
}

function unwrap<T>(value: ApiEnvelope<T> | T): T {
  if (value && typeof value === "object" && "data" in value) {
    return (value as ApiEnvelope<T>).data as T;
  }
  return value as T;
}

function assertDeveloperBackendAvailable(action: string) {
  if (!runtime.USE_REST_API) return;
  throw new Error(`${action} exige o contrato backend oficial de Developers/API.`);
}

function makeToken(env: DeveloperEnvironment) {
  const prefix = env === "production" ? "dz23_live_" : "dz23_test_";
  const body = secureRandomToken(24);
  const full = `${prefix}${body}`;
  const masked = `${prefix}${"•".repeat(20)}${body.slice(-4)}`;
  return { full, masked, prefix };
}

export const API_BASE_URL = runtime.API_URL || "https://api.dz23.com.br";

export const developerService = {
  // -------- API Keys
  async listApiKeys(): Promise<ApiKey[]> {
    if (runtime.USE_REST_API) {
      const result = await api.get<ApiEnvelope<ApiKey[]>>("/api/developer/api-keys", {
        retry: false,
      });
      return unwrap(result);
    }

    return useDeveloperStore.getState().apiKeys;
  },

  async createApiKey(input: {
    name: string;
    description?: string;
    environment: DeveloperEnvironment;
    permissions: ApiKeyPermission[];
    usageKind?: ApiKeyUsageKind;
    expiresAt?: string;
    ipAllowlist?: string[];
  }): Promise<CreateApiKeyResponse> {
    if (runtime.USE_REST_API) {
      const result = await api.post<ApiEnvelope<CreateApiKeyResponse>>("/api/developer/api-keys", input, {
        retry: false,
      });
      return unwrap(result);
    }

    const { full, masked, prefix } = makeToken(input.environment);
    const apiKey: ApiKey = {
      id: uid(),
      name: input.name,
      description: input.description,
      environment: input.environment,
      prefix,
      maskedToken: masked,
      permissions: input.permissions,
      usageKind: input.usageKind ?? "ia",
      ipAllowlist: input.ipAllowlist ?? [],
      active: true,
      expiresAt: input.expiresAt,
      createdAt: now(),
    };
    useDeveloperStore.getState().upsertApiKey(apiKey);
    developerService.createApiLog({
      type: "auth",
      endpoint: "/v1/auth/keys",
      method: "POST",
      status: 201,
      latencyMs: 12,
      environment: input.environment,
      apiKeyId: apiKey.id,
      apiKeyName: apiKey.name,
      payloadSummary: `created key ${apiKey.name}`,
    });
    return { apiKey, oneTimeToken: full };
  },

  async updateApiKey(id: string, patch: Partial<ApiKey>): Promise<ApiKey | undefined> {
    if (runtime.USE_REST_API) {
      const result = await api.patch<ApiEnvelope<ApiKey>>(`/api/developer/api-keys/${id}`, patch, {
        retry: false,
        skipGlobalErrorHandler: true,
      });
      return unwrap(result);
    }

    const current = useDeveloperStore.getState().apiKeys.find((k) => k.id === id);
    if (!current) return;
    useDeveloperStore.getState().upsertApiKey({ ...current, ...patch });
    return { ...current, ...patch };
  },

  async toggleApiKey(id: string): Promise<ApiKey | undefined> {
    if (runtime.USE_REST_API) {
      const result = await api.post<ApiEnvelope<ApiKey>>(`/api/developer/api-keys/${id}/toggle`, undefined, {
        retry: false,
      });
      return unwrap(result);
    }

    const current = useDeveloperStore.getState().apiKeys.find((k) => k.id === id);
    if (!current) return;
    useDeveloperStore.getState().upsertApiKey({ ...current, active: !current.active });
    return { ...current, active: !current.active };
  },

  async revokeApiKey(id: string): Promise<void> {
    if (runtime.USE_REST_API) {
      await api.delete(`/api/developer/api-keys/${id}`, {
        retry: false,
      });
      return;
    }

    useDeveloperStore.getState().removeApiKey(id);
  },

  async rotateApiKey(id: string): Promise<string | null> {
    if (runtime.USE_REST_API) {
      const result = await api.post<ApiEnvelope<CreateApiKeyResponse>>(`/api/developer/api-keys/${id}/rotate`, undefined, {
        retry: false,
        skipGlobalErrorHandler: true,
      });
      return unwrap(result).oneTimeToken;
    }

    const current = useDeveloperStore.getState().apiKeys.find((k) => k.id === id);
    if (!current) return null;
    const { full, masked, prefix } = makeToken(current.environment);
    useDeveloperStore.getState().upsertApiKey({ ...current, maskedToken: masked, prefix });
    return full;
  },

  // -------- Webhooks
  async listWebhooks(): Promise<WebhookEndpoint[]> {
    if (runtime.USE_REST_API) {
      const result = await api.get<ApiEnvelope<WebhookEndpoint[]>>("/api/developer/webhooks", {
        retry: false,
      });
      return unwrap(result);
    }

    return useDeveloperStore.getState().webhooks;
  },

  async createWebhook(input: Omit<WebhookEndpoint, "id" | "createdAt" | "secretMasked"> & { secret?: string }): Promise<CreateWebhookResponse> {
    if (runtime.USE_REST_API) {
      const { secret: _secret, ...payload } = input;
      const result = await api.post<ApiEnvelope<CreateWebhookResponse>>("/api/developer/webhooks", payload, {
        retry: false,
      });
      return unwrap(result);
    }

    const secret = input.secret ?? `whsec_${secureRandomToken(32)}`;
    const masked = `whsec_${"•".repeat(16)}${secret.slice(-4)}`;
    const wh: WebhookEndpoint = {
      ...input,
      id: uid(),
      secretMasked: masked,
      createdAt: now(),
    };
    useDeveloperStore.getState().upsertWebhook(wh);
    return { webhook: wh, oneTimeSecret: secret };
  },

  async updateWebhook(id: string, patch: Partial<WebhookEndpoint>): Promise<WebhookEndpoint | undefined> {
    if (runtime.USE_REST_API) {
      const result = await api.patch<ApiEnvelope<WebhookEndpoint>>(`/api/developer/webhooks/${id}`, patch, {
        retry: false,
      });
      return unwrap(result);
    }

    const current = useDeveloperStore.getState().webhooks.find((w) => w.id === id);
    if (!current) return;
    useDeveloperStore.getState().upsertWebhook({ ...current, ...patch });
    return { ...current, ...patch };
  },

  async deleteWebhook(id: string): Promise<void> {
    if (runtime.USE_REST_API) {
      await api.delete(`/api/developer/webhooks/${id}`, {
        retry: false,
      });
      return;
    }

    useDeveloperStore.getState().removeWebhook(id);
  },

  async toggleWebhook(id: string): Promise<WebhookEndpoint | undefined> {
    if (runtime.USE_REST_API) {
      const result = await api.post<ApiEnvelope<WebhookEndpoint>>(`/api/developer/webhooks/${id}/toggle`, undefined, {
        retry: false,
      });
      return unwrap(result);
    }

    const current = useDeveloperStore.getState().webhooks.find((w) => w.id === id);
    if (!current) return;
    useDeveloperStore.getState().upsertWebhook({ ...current, active: !current.active });
    return { ...current, active: !current.active };
  },

  async testWebhook(id: string, event: WebhookEventName = "contact.created"): Promise<WebhookDelivery | null> {
    if (runtime.USE_REST_API) {
      const result = await api.post<ApiEnvelope<WebhookDelivery>>(`/api/developer/webhooks/${id}/test`, { event }, {
        retry: false,
      });
      return unwrap(result);
    }

    const wh = useDeveloperStore.getState().webhooks.find((w) => w.id === id);
    if (!wh) return null;
    const okRoll = Math.random() > 0.15;
    const delivery: WebhookDelivery = {
      id: uid(),
      webhookId: wh.id,
      event,
      status: okRoll ? 200 : 500,
      ok: okRoll,
      durationMs: 50 + Math.floor(Math.random() * 350),
      payload: developerService.examplePayload(event),
      responseSnippet: okRoll ? `{"ok":true}` : `{"error":"endpoint_unreachable"}`,
      createdAt: now(),
    };
    useDeveloperStore.getState().addDelivery(delivery);
    useDeveloperStore.getState().upsertWebhook({ ...wh, lastDeliveryAt: delivery.createdAt });
    developerService.createApiLog({
      type: "webhook",
      method: "POST",
      endpoint: wh.url,
      status: delivery.status,
      latencyMs: delivery.durationMs,
      environment: wh.environment,
      payloadSummary: `event ${event}`,
      error: okRoll ? undefined : "endpoint_unreachable",
    });
    return delivery;
  },

  // -------- Logs
  async listApiLogs(): Promise<ApiLog[]> {
    if (runtime.USE_REST_API) {
      const result = await api.get<ApiEnvelope<ApiLog[]>>("/api/developer/logs", { retry: false });
      return unwrap(result);
    }
    return useDeveloperStore.getState().logs;
  },

  createApiLog(input: Omit<ApiLog, "id" | "createdAt">): ApiLog {
    const log: ApiLog = { ...input, id: uid(), createdAt: now() };
    useDeveloperStore.getState().addLog(log);
    return log;
  },

  async clearApiLogs(): Promise<number> {
    if (runtime.USE_REST_API) {
      const result = await api.delete<ApiEnvelope<{ deleted: number }>>("/api/developer/logs", { retry: false });
      return unwrap(result).deleted;
    }
    useDeveloperStore.getState().clearLogs();
    return 0;
  },

  exportApiLogsCsv(logs: ApiLog[]): string {
    const head = ["createdAt", "type", "method", "endpoint", "status", "latencyMs", "environment", "apiKeyName", "error"];
    const rows = logs.map((l) =>
      head.map((k) => JSON.stringify((l as unknown as Record<string, unknown>)[k] ?? "")).join(","),
    );
    return [head.join(","), ...rows].join("\n");
  },

  // -------- Events & Tester
  listApiEvents(): { name: WebhookEventName; description: string; module: string }[] {
    return EVENT_CATALOG;
  },

  examplePayload(event: WebhookEventName): unknown {
    return {
      id: uid(),
      event,
      createdAt: now(),
      data: EVENT_SAMPLES[event] ?? { sample: true },
    };
  },

  async dispatchEvent(event: WebhookEventName, environment: DeveloperEnvironment): Promise<WebhookDelivery[]> {
    if (runtime.USE_REST_API) {
      const result = await api.post<ApiEnvelope<{ eventId: string; matched: number; deliveries: WebhookDelivery[] }>>("/api/developer/events/dispatch", { event, environment }, { retry: false });
      return unwrap(result).deliveries;
    }
    const webhooks = useDeveloperStore.getState().webhooks.filter((w) => w.active && w.events.includes(event));
    if (webhooks.length === 0) {
      // still log it
      developerService.createApiLog({
        type: "webhook",
        method: "POST",
        endpoint: `(no subscribers)`,
        status: 0,
        latencyMs: 0,
        environment: "sandbox",
        payloadSummary: `event ${event}`,
      });
      return [];
    }
    const deliveries = await Promise.all(webhooks.map((w) => developerService.testWebhook(w.id, event)));
    return deliveries.filter(Boolean) as WebhookDelivery[];
  },

  async testEndpoint(req: ApiTesterRequest): Promise<ApiTesterResponse> {
    if (runtime.USE_REST_API) {
      return executePublicApiRequest(req);
    }
    const start = performance.now();
    let body: unknown = { ok: true, endpoint: req.endpoint, method: req.method };
    let status = 200;

    // Light routing for read endpoints — integrates with tenant stores
    try {
      if (req.method === "GET" && /^\/v1\/contacts\/?$/.test(req.endpoint)) {
        const data = useContactsStore.getState().clients;
        body = { data, page: 1, total: data.length };
      } else if (req.method === "GET" && /^\/v1\/products\/?$/.test(req.endpoint)) {
        const data = useProductsStore.getState().products;
        body = { data, page: 1, total: data.length };
      } else if (req.method === "POST" && /^\/v1\/contacts\/?$/.test(req.endpoint)) {
        const parsed = req.body ? JSON.parse(req.body) : {};
        const created = useContactsStore.getState().create({ name: "Sem nome", ...parsed });
        body = created;
        status = 201;
      } else if (req.method === "POST" && /^\/v1\/products\/?$/.test(req.endpoint)) {
        const parsed = req.body ? JSON.parse(req.body) : {};
        const created = useProductsStore.getState().create({ name: "Sem nome", sku: "SKU", price: 0, stock: 0, ...parsed });
        body = created;
        status = 201;
      } else if (req.method === "POST" && /^\/v1\/sofia\/chat\/?$/.test(req.endpoint)) {
        if (req.body) JSON.parse(req.body);
        status = 503;
        body = {
          error: "sofia_backend_required",
          message: "Use a API DZ23 oficial para acionar a Sofia. O console local nao gera respostas de IA.",
        };
      } else if (req.method === "POST" && /^\/v1\/whatsapp\/send-message\/?$/.test(req.endpoint)) {
        if (req.body) JSON.parse(req.body);
        status = 503;
        body = {
          error: "whatsapp_backend_required",
          message: "Envio WhatsApp deve passar pelo backend DZ23 e provider configurado.",
        };
      } else if (!/^\/v1\//.test(req.endpoint)) {
        status = 404;
        body = { error: "not_found" };
      }
    } catch (e) {
      status = 400;
      body = { error: "invalid_json", detail: (e as Error).message };
    }

    const duration = Math.round(performance.now() - start) + 20;
    const curl = developerService.generateCurl(req);
    developerService.createApiLog({
      type: status >= 400 ? "error" : "request",
      method: req.method,
      endpoint: req.endpoint,
      status,
      latencyMs: duration,
      environment: req.environment,
      payloadSummary: req.body ? req.body.slice(0, 200) : undefined,
      error: status >= 400 ? (body as { error?: string }).error : undefined,
    });
    return { status, durationMs: duration, body, curl };
  },

  generateCurl(req: ApiTesterRequest): string {
    const url = `${API_BASE_URL}${req.endpoint}`;
    const headerLines = Object.entries(req.headers)
      .map(([k, v]) => ` -H '${k}: ${k.toLowerCase() === "authorization" ? "Bearer $DZ23_API_KEY" : v}'`)
      .join("");
    const bodyPart = req.body ? ` -d '${req.body.replace(/'/g, "'\\''")}'` : "";
    return `curl -X ${req.method} '${url}'${headerLines}${bodyPart}`;
  },

};

const PUBLIC_TESTER_ENDPOINTS = new Set(["POST /api/sofia/message"]);
const PUBLIC_TESTER_HEADERS = new Set(["authorization", "content-type", "x-request-id"]);
const MAX_TESTER_BODY_BYTES = 32 * 1024;

async function executePublicApiRequest(req: ApiTesterRequest): Promise<ApiTesterResponse> {
  const endpoint = normalizeTesterEndpoint(req.endpoint);
  if (!PUBLIC_TESTER_ENDPOINTS.has(`${req.method} ${endpoint}`)) {
    throw new Error("DEVELOPER_TESTER_ENDPOINT_NOT_ALLOWED");
  }
  const headers = normalizeTesterHeaders(req.headers);
  const body = normalizeTesterBody(req.body);
  const startedAt = performance.now();
  const response = await fetch(`${API_BASE_URL}${endpoint}`, {
    method: req.method,
    headers,
    body,
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
  const responseText = await response.text();
  let responseBody: unknown = null;
  if (responseText) {
    try { responseBody = JSON.parse(responseText); }
    catch { responseBody = { message: responseText.slice(0, 4_000) }; }
  }
  return {
    status: response.status,
    durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
    body: responseBody,
    curl: developerService.generateCurl({ ...req, endpoint }),
  };
}

function normalizeTesterEndpoint(value: string): string {
  const endpoint = value.trim();
  if (!endpoint.startsWith("/") || endpoint.includes("?") || endpoint.includes("#") || endpoint.includes("\\")) {
    throw new Error("DEVELOPER_TESTER_ENDPOINT_INVALID");
  }
  return endpoint.replace(/\/+$/u, "") || "/";
}

function normalizeTesterHeaders(input: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(input)) {
    const name = rawName.trim().toLowerCase();
    if (!PUBLIC_TESTER_HEADERS.has(name)) throw new Error("DEVELOPER_TESTER_HEADER_NOT_ALLOWED");
    const value = rawValue.trim();
    if (!value || /[\r\n]/u.test(value)) throw new Error("DEVELOPER_TESTER_HEADER_INVALID");
    headers[name] = value;
  }
  if (!/^Bearer\s+dz23_(?:test|live)_[A-Za-z0-9_-]{20,}$/u.test(headers.authorization ?? "")) {
    throw new Error("DEVELOPER_TESTER_API_KEY_INVALID");
  }
  headers["content-type"] = "application/json";
  return headers;
}

function normalizeTesterBody(value: string | undefined): string {
  const body = value?.trim() || "{}";
  if (new TextEncoder().encode(body).byteLength > MAX_TESTER_BODY_BYTES) {
    throw new Error("DEVELOPER_TESTER_BODY_TOO_LARGE");
  }
  const parsed = JSON.parse(body) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("DEVELOPER_TESTER_BODY_INVALID");
  }
  return JSON.stringify(parsed);
}

export const EVENT_CATALOG: { name: WebhookEventName; description: string; module: string }[] = [
  { name: "contact.created", description: "Novo contato criado", module: "Contatos" },
  { name: "contact.updated", description: "Contato atualizado", module: "Contatos" },
  { name: "contact.deleted", description: "Contato removido", module: "Contatos" },
  { name: "product.created", description: "Novo produto criado", module: "Produtos" },
  { name: "product.updated", description: "Produto atualizado", module: "Produtos" },
  { name: "product.deleted", description: "Produto removido", module: "Produtos" },
  { name: "deal.created", description: "Nova oportunidade", module: "CRM" },
  { name: "deal.updated", description: "Oportunidade atualizada", module: "CRM" },
  { name: "deal.won", description: "Oportunidade ganha", module: "CRM" },
  { name: "deal.lost", description: "Oportunidade perdida", module: "CRM" },
  { name: "task.created", description: "Nova tarefa", module: "Tarefas" },
  { name: "task.completed", description: "Tarefa concluída", module: "Tarefas" },
  { name: "invoice.created", description: "Fatura criada", module: "Financeiro" },
  { name: "invoice.paid", description: "Fatura paga", module: "Financeiro" },
  { name: "sale.created", description: "Venda registrada", module: "PDV" },
  { name: "stock.low", description: "Estoque mínimo atingido", module: "Estoque" },
  { name: "appointment.created", description: "Agendamento criado", module: "Agenda" },
  { name: "whatsapp.message.received", description: "Mensagem recebida no WhatsApp", module: "WhatsApp" },
  { name: "whatsapp.message.sent", description: "Mensagem enviada no WhatsApp", module: "WhatsApp" },
  { name: "document.signed", description: "Documento assinado", module: "Documentos" },
  { name: "sofia.insight.created", description: "Novo insight gerado pela Sofia", module: "Sofia AI" },
  { name: "module.activated", description: "Módulo ativado", module: "Marketplace" },
  { name: "module.deactivated", description: "Módulo desativado", module: "Marketplace" },
];

const EVENT_SAMPLES: Partial<Record<WebhookEventName, unknown>> = {
  "contact.created": { id: "ct_123", name: "Maria Silva", email: "maria@empresa.com", phone: "+5511999999999" },
  "product.created": { id: "pr_123", sku: "SKU-001", name: "Café 250g", price: 29.9 },
  "deal.won": { id: "dl_123", title: "Venda Acme", amount: 1500.0, stage: "won" },
  "invoice.paid": { id: "inv_123", amount: 199.0, status: "paid", method: "pix" },
  "sale.created": { id: "sl_123", total: 89.9, items: 2, payment: "credit" },
  "whatsapp.message.received": { from: "+5511999999999", text: "Olá, gostaria de saber sobre..." },
};

export const ENDPOINT_DOCS: ApiEndpointDoc[] = [
  {
    method: "POST",
    path: "/api/sofia/message",
    description: "Envia uma mensagem ao canal público da Sofia vinculado à empresa da chave.",
    permissions: ["modules:read"],
    requestExample: {
      channelKey: "seu-canal-publico",
      contactId: "cliente-externo-123",
      contactName: "Maria",
      type: "text",
      text: "Olá, Sofia!",
    },
    responseExample: { success: true, data: { status: "processed" } },
    errors: [
      { code: 401, message: "Chave ausente ou inválida." },
      { code: 403, message: "Permissão, IP ou canal fora do escopo da empresa." },
      { code: 429, message: "Limite de requisições excedido." },
    ],
  },
] as const;

export const SDK_EXAMPLES = [
  {
    language: "javascript", label: "JavaScript",
    auth: `const apiKey = process.env.DZ23_API_KEY;`,
    request: `await fetch("${API_BASE_URL}/api/sofia/message", {\n  method: "POST",\n  headers: { Authorization: \`Bearer \${apiKey}\`, "Content-Type": "application/json" },\n  body: JSON.stringify({ channelKey: "seu-canal-publico", contactId: "cliente-123", type: "text", text: "Olá, Sofia!" })\n});`,
    webhookVerification: `// Calcule HMAC-SHA256 de "<X-DZ23-Timestamp>.<corpo bruto>" e compare com X-DZ23-Signature.`,
  },
  {
    language: "python", label: "Python",
    auth: `api_key = os.environ["DZ23_API_KEY"]`,
    request: `requests.post("${API_BASE_URL}/api/sofia/message", headers={"Authorization": f"Bearer {api_key}"}, json={"channelKey": "seu-canal-publico", "contactId": "cliente-123", "type": "text", "text": "Olá, Sofia!"})`,
    webhookVerification: `# Calcule HMAC-SHA256 de "<X-DZ23-Timestamp>.<corpo bruto>" antes de decodificar o JSON.`,
  },
  {
    language: "curl", label: "cURL",
    auth: `# export DZ23_API_KEY=dz23_live_...`,
    request: `curl -X POST ${API_BASE_URL}/api/sofia/message \\\n -H "Authorization: Bearer $DZ23_API_KEY" \\\n -H "Content-Type: application/json" \\\n -d '{"channelKey":"seu-canal-publico","contactId":"cliente-123","type":"text","text":"Olá, Sofia!"}'`,
    webhookVerification: `# Configure uma URL HTTPS em Webhooks e valide X-DZ23-Signature.`,
  },
] as const;
