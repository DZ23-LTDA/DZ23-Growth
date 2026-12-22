import { IntegrationConnectionError, normalizeIntegrationProviderError } from "./integration-connection.errors.js";
import { assertSafeIntegrationBaseUrl } from "./integration-base-url.security.js";
import {
  validateResendCredentials,
  validateSmtpCredentials,
} from "./email-integration.consumer.js";
import { OLLAMA_CLOUD_BASE_URL, validateOllamaCredentials } from "./ollama-integration.consumer.js";
import { validateMetaWhatsAppCredentials } from "./meta-whatsapp-integration.consumer.js";
import { fetchPinnedPublicUrl } from '../security/public-network-fetch.js';
import {
  ASAAS_CONNECTION_BASE_URL,
  ASAAS_CREDENTIAL_FIELDS,
  ASAAS_OPTIONAL_FIELDS,
  PIX_BCB_CREDENTIAL_FIELDS,
  PIX_BCB_OPTIONAL_FIELDS,
  STRIPE_CONNECT_CREDENTIAL_FIELDS,
  asaasCredentialValidator,
  validatePixBcbCredentials,
  validateStripeConnectCredentials,
} from './payment-provider-credentials.js';
import {
  type IntegrationProviderId,
  type IntegrationCredentialSetValidator,
  type IntegrationScope,
  type IntegrationValidationResult,
  type IntegrationValidator,
} from "./integration-connection.types.js";
import { isProviderError } from "../fiscal/providers/provider-errors.js";
import { validateOpenNotasCredential } from "../fiscal/providers/open-notas/open-notas.adapter.js";
import {
  OPEN_NOTAS_SIMULATOR_DEFAULT_URL,
  resolveOpenNotasMode,
  type OpenNotasMode,
} from "../fiscal/providers/open-notas/open-notas.config.js";
import { marketplaceIntegrationDefinitions } from "../marketplaces/connection-definitions.js";

export interface IntegrationProviderDefinition {
  id: IntegrationProviderId;
  displayName: string;
  defaultBaseUrl?: string;
  requiresCustomBaseUrl?: boolean;
  validate: IntegrationValidator;
  credentialFields?: readonly string[];
  optionalCredentialFields?: readonly string[];
  validateCredentialSet?: IntegrationCredentialSetValidator;
  /**
   * Provedor que aceita os dois caminhos (chave simples e conjunto): nome do campo do conjunto que É a chave
   * simples. Com ele, quem lê a chave simples a recebe também de uma conexão por conjunto, e quem lê o conjunto
   * recebe `{ [campo]: chave }` de uma conexão por chave simples.
   */
  simpleKeyField?: string;
}

/** RNTRC do transportador (registro na ANTT): 8 dígitos. */
const RNTRC_PATTERN = /^\d{8}$/;

export interface IntegrationProviderRegistryOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  /**
   * F4-D5 (DEC-69): emissor fiscal `open_notas_br`. A URL do serviço vem do ambiente (OPEN_NOTAS_BR_*), nunca da
   * empresa; a chave da empresa é conferida contra o CNPJ da matriz dela (`companyCnpj`): chave cujo certificado A1 é de
   * outra raiz de CNPJ é recusada (FIX-O2). Sem esta opção (ou com o modo `none`), conectar responde 409.
   */
  openNotas?: OpenNotasConnectionOptions;
}

export interface OpenNotasConnectionOptions {
  NODE_ENV: string;
  OPEN_NOTAS_BR_MODE?: OpenNotasMode | undefined;
  OPEN_NOTAS_BR_BASE_URL?: string | undefined;
  /** CNPJ (14 posições) da matriz da empresa; `null` = ainda sem estabelecimento cadastrado. */
  companyCnpj(scope: IntegrationScope): Promise<string | null>;
}

/** F4-D5: confere a chave do `open_notas_br` da empresa (GET /v1/me e /v1/me/certificados), sem custo. */
function openNotasValidator(options: OpenNotasConnectionOptions | undefined, fetcher: typeof fetch | undefined, timeoutMs: number): IntegrationValidator {
  return async (context) => {
    const mode = options ? resolveOpenNotasMode(options) : 'none';
    if (!options || mode === 'none') {
      throw new IntegrationConnectionError("INTEGRATION_PROVIDER_NOT_CONFIGURED", "O emissor fiscal open_notas_br não está ligado neste servidor.", 409);
    }
    if (context.baseUrl !== undefined) {
      throw new IntegrationConnectionError("INTEGRATION_BASE_URL_NOT_ALLOWED", "O endereço do open_notas_br é do servidor; informe só a chave de API.", 400);
    }
    const cnpj = context.scope ? await options.companyCnpj(context.scope) : null;
    if (!cnpj) {
      throw new IntegrationConnectionError("INTEGRATION_COMPANY_DOCUMENT_REQUIRED", "Cadastre o CNPJ da matriz em Estabelecimentos antes de conectar o emissor fiscal.", 409);
    }
    const baseUrl = options.OPEN_NOTAS_BR_BASE_URL ?? (mode === "simulador" ? OPEN_NOTAS_SIMULATOR_DEFAULT_URL : undefined);
    if (!baseUrl) throw new IntegrationConnectionError("INTEGRATION_PROVIDER_NOT_CONFIGURED", "O emissor fiscal open_notas_br não está ligado neste servidor.", 409);
    try {
      await validateOpenNotasCredential({ mode, baseUrl, apiKey: requiredApiKey(context.apiKey), expectedCnpj: cnpj, timeoutMs, ...(fetcher ? { fetch: fetcher } : {}) });
    } catch (error) {
      if (error instanceof IntegrationConnectionError) throw error;
      if (isProviderError(error)) {
        if (error.code === "FISCAL_PROVIDER_CREDENTIAL_REJECTED") throw new IntegrationConnectionError("INTEGRATION_CREDENTIAL_REJECTED", error.message, 400);
        if (error.code === "FISCAL_PROVIDER_UNREACHABLE") throw new IntegrationConnectionError("INTEGRATION_PROVIDER_UNREACHABLE", "Integration provider could not be reached.", 502);
      }
      throw new IntegrationConnectionError("INTEGRATION_PROVIDER_UNAVAILABLE", "Integration provider is temporarily unavailable.", 502);
    }
    return { accountLabel: mode === "simulador" ? "open_notas_br (simulador)" : "open_notas_br" };
  };
}

interface ProviderRequest {
  path: string;
  method?: "GET" | "POST";
  headers: Record<string, string>;
}

export { assertSafeIntegrationBaseUrl } from './integration-base-url.security.js';

function requiredApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length < 8 || trimmed.length > 8192) {
    throw new IntegrationConnectionError(
      "INTEGRATION_API_KEY_INVALID",
      "Integration API key is invalid.",
      400,
    );
  }
  return trimmed;
}

async function readFailure(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  return text.slice(0, 200).replace(/[^\x20-\x7E]/g, " ");
}

function providerRejection(response: Response): IntegrationConnectionError {
  if (response.status === 401) {
    return new IntegrationConnectionError("INTEGRATION_CREDENTIAL_REJECTED", "Integration provider rejected the credential.", 400);
  }
  if (response.status === 403) {
    return new IntegrationConnectionError("INTEGRATION_PROVIDER_PERMISSION_DENIED", "Integration credential does not have the required permission.", 400);
  }
  if (response.status === 429) {
    return new IntegrationConnectionError("INTEGRATION_PROVIDER_RATE_LIMITED", "Integration provider rate limit was reached.", 429);
  }
  if (response.status === 404 || response.status === 405) {
    return new IntegrationConnectionError("INTEGRATION_PROVIDER_ENDPOINT_REJECTED", "Integration provider endpoint rejected the validation request.", 502);
  }
  if (response.status >= 500) {
    return new IntegrationConnectionError("INTEGRATION_PROVIDER_UNAVAILABLE", "Integration provider is temporarily unavailable.", 502);
  }
  return new IntegrationConnectionError("INTEGRATION_PROVIDER_REQUEST_REJECTED", "Integration provider rejected the validation request.", 400);
}

export class IntegrationProviderRegistry {
  private readonly definitions: ReadonlyMap<
    IntegrationProviderId,
    IntegrationProviderDefinition
  >;

  constructor(options: IntegrationProviderRegistryOptions = {}) {
    const fetcher = options.fetch ?? fetch;
    const timeoutMs = options.timeoutMs ?? 8_000;
    const requestValidator = (
      defaultBaseUrl: string | undefined,
      buildRequest: (apiKey: string) => ProviderRequest,
    ): IntegrationValidator => {
      return async (context): Promise<IntegrationValidationResult> => {
        const baseUrl = context.baseUrl
          ? assertSafeIntegrationBaseUrl(context.baseUrl)
          : defaultBaseUrl;
        if (!baseUrl) {
          throw new IntegrationConnectionError(
            "INTEGRATION_BASE_URL_REQUIRED",
            "A base URL is required for this provider.",
            400,
          );
        }
        const request = buildRequest(requiredApiKey(context.apiKey));
        const timeout = AbortSignal.timeout(timeoutMs);
        const signal = AbortSignal.any([context.signal, timeout]);
        let response: Response;
        try {
          const deadline = new Promise<never>((_, reject) => {
            const rejectTimeout = () => reject(timeout.reason ?? new DOMException("Provider request timed out", "TimeoutError"));
            if (timeout.aborted) rejectTimeout();
            else timeout.addEventListener("abort", rejectTimeout, { once: true });
          });
          response = await Promise.race([
            fetchPinnedPublicUrl(new URL(request.path, `${baseUrl}/`), {
              method: request.method ?? "GET",
              headers: request.headers,
              signal,
              redirect: "error",
            }, fetcher),
            deadline,
          ]);
        } catch (error) {
          throw normalizeIntegrationProviderError(error, timeout.aborted);
        }
        if (!response.ok) {
          await readFailure(response);
          throw providerRejection(response);
        }
        return {};
      };
    };

    const bearer = (path: string): ((apiKey: string) => ProviderRequest) =>
      (apiKey) => ({
        path,
        headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
      });
    const focusTokenValidator = requestValidator("https://api.focusnfe.com.br", (apiKey) => ({
      path: "/v2/empresas",
      headers: {
        authorization: `Basic ${Buffer.from(`${apiKey}:`).toString("base64")}`,
        accept: "application/json",
      },
    }));
    const definitions: IntegrationProviderDefinition[] = [
      {
        id: "meta_whatsapp",
        displayName: "Meta WhatsApp Cloud API",
        defaultBaseUrl: "https://graph.facebook.com",
        credentialFields: ["accessToken", "phoneNumberId", "wabaId", "verifyToken", "appSecret"],
        validate: async () => {
          throw new IntegrationConnectionError(
            "INTEGRATION_CREDENTIAL_SET_REQUIRED",
            "Meta WhatsApp requires a credential set.",
            400,
          );
        },
        validateCredentialSet: async (context) => validateMetaWhatsAppCredentials(
          context.credentials,
          { fetch: fetcher, timeoutMs, signal: context.signal },
        ),
      },
      {
        // Evolution API is self-hosted: the company informs its own public HTTPS
        // server and the global API key, sent in the documented `apikey` header.
        id: "evolution",
        displayName: "Evolution API (WhatsApp)",
        requiresCustomBaseUrl: true,
        validate: requestValidator(undefined, (apiKey) => ({
          path: "/instance/fetchInstances",
          headers: { apikey: apiKey, accept: "application/json" },
        })),
      },
      {
        id: "focus_nfe",
        displayName: "Focus NFe",
        defaultBaseUrl: "https://api.focusnfe.com.br",
        validate: focusTokenValidator,
        // Conjunto opcional: token + RNTRC do transportador (CT-e/MDF-e pela Focus exigem `modal_rodoviario.rntrc`).
        // O RNTRC fica só no cofre cifrado da conexão; nunca em tabela comum.
        credentialFields: ["apiKey"],
        optionalCredentialFields: ["rntrc"],
        simpleKeyField: "apiKey",
        validateCredentialSet: async (context) => {
          const rntrc = context.credentials.rntrc;
          if (rntrc !== undefined && !RNTRC_PATTERN.test(rntrc)) {
            throw new IntegrationConnectionError(
              "INTEGRATION_RNTRC_INVALID",
              "RNTRC inválido: informe os 8 dígitos do registro da ANTT",
              400,
            );
          }
          return focusTokenValidator({
            providerId: context.providerId,
            apiKey: context.credentials.apiKey ?? "",
            ...(context.baseUrl ? { baseUrl: context.baseUrl } : {}),
            signal: context.signal,
            ...(context.scope ? { scope: context.scope } : {}),
          });
        },
      },
      {
        // Stripe is the only payment provider (D10) and is operated by DZ23 at
        // platform level; companies never store their own Stripe key here.
        id: "stripe",
        displayName: "Stripe",
        defaultBaseUrl: "https://api.stripe.com",
        validate: async () => {
          throw new IntegrationConnectionError(
            "INTEGRATION_PROVIDER_PLATFORM_MANAGED",
            "Stripe is managed by DZ23 and does not accept company credentials.",
            400,
          );
        },
      },
      {
        id: "resend",
        displayName: "Resend",
        defaultBaseUrl: "https://api.resend.com",
        credentialFields: ["apiKey", "fromEmail"],
        optionalCredentialFields: ["fromName"],
        validate: async () => {
          throw new IntegrationConnectionError(
            "INTEGRATION_CREDENTIAL_SET_REQUIRED",
            "Resend requires an API key and verified sender email.",
            400,
          );
        },
        validateCredentialSet: async (context) => {
          const account = await validateResendCredentials(context.credentials, {
            signal: context.signal,
            timeoutMs,
            fetch: fetcher,
          });
          return { accountLabel: account.label };
        },
      },
      {
        id: "smtp",
        displayName: "SMTP",
        credentialFields: [
          "host",
          "port",
          "secure",
          "username",
          "password",
          "fromEmail",
        ],
        optionalCredentialFields: ["fromName"],
        validate: async () => {
          throw new IntegrationConnectionError(
            "INTEGRATION_CREDENTIAL_SET_REQUIRED",
            "SMTP requires server and sender credentials.",
            400,
          );
        },
        validateCredentialSet: async (context) => {
          const account = await validateSmtpCredentials(context.credentials, {
            signal: context.signal,
            timeoutMs,
          });
          return { accountLabel: account.label };
        },
      },
      {
        // Google Workspace (login and calendar) is connected only through the
        // OAuth flow in /api/integration-oauth; it never accepts an API key.
        id: "google_workspace",
        displayName: "Google Workspace",
        validate: async () => {
          throw new IntegrationConnectionError(
            "INTEGRATION_OAUTH_REQUIRED",
            "Google Workspace must be connected through OAuth.",
            400,
          );
        },
      },
      {
        id: "deepseek",
        displayName: "DeepSeek",
        defaultBaseUrl: "https://api.deepseek.com",
        validate: requestValidator("https://api.deepseek.com", bearer("/models")),
      },
      {
        id: "ollama_cloud",
        displayName: "Ollama Cloud",
        defaultBaseUrl: OLLAMA_CLOUD_BASE_URL,
        credentialFields: ["model", "bearerToken"],
        validate: async () => {
          throw new IntegrationConnectionError(
            "INTEGRATION_CREDENTIAL_SET_REQUIRED",
            "Ollama Cloud requires a model and an API key.",
            400,
          );
        },
        validateCredentialSet: async (context) => validateOllamaCredentials(
          context.credentials,
          context.baseUrl ?? OLLAMA_CLOUD_BASE_URL,
          {
            signal: context.signal,
            timeoutMs,
          },
        ),
      },
      // F3-E1: cobrança. Cada empresa guarda a própria credencial (cifrada); a chave de plataforma do
      // Stripe continua no ambiente (provedor `stripe` acima). Ver payment-provider-credentials.ts.
      {
        id: "pix_bcb",
        displayName: "Pix (API Pix do Banco Central, PSP da empresa)",
        requiresCustomBaseUrl: true,
        credentialFields: PIX_BCB_CREDENTIAL_FIELDS,
        optionalCredentialFields: PIX_BCB_OPTIONAL_FIELDS,
        validate: async () => {
          throw new IntegrationConnectionError("INTEGRATION_CREDENTIAL_SET_REQUIRED", "Pix requires a credential set.", 400);
        },
        validateCredentialSet: validatePixBcbCredentials,
      },
      {
        id: "parceiro_asaas",
        displayName: "Asaas (boleto híbrido e Pix)",
        defaultBaseUrl: ASAAS_CONNECTION_BASE_URL,
        credentialFields: ASAAS_CREDENTIAL_FIELDS,
        optionalCredentialFields: ASAAS_OPTIONAL_FIELDS,
        validate: async () => {
          throw new IntegrationConnectionError("INTEGRATION_CREDENTIAL_SET_REQUIRED", "Asaas requires a credential set.", 400);
        },
        validateCredentialSet: asaasCredentialValidator(options.fetch ? { fetch: options.fetch, timeoutMs } : { timeoutMs }),
      },
      {
        id: "stripe_connect",
        displayName: "Stripe (conta conectada da empresa)",
        credentialFields: STRIPE_CONNECT_CREDENTIAL_FIELDS,
        validate: async () => {
          throw new IntegrationConnectionError("INTEGRATION_CREDENTIAL_SET_REQUIRED", "Stripe Connect requires the connected account id.", 400);
        },
        validateCredentialSet: validateStripeConnectCredentials,
      },
      // F4-D5 (DEC-69): emissor fiscal principal. Chave de API por empresa, cifrada; URL do serviço no ambiente.
      {
        id: "open_notas_br",
        displayName: "Emissor fiscal (open_notas_br)",
        validate: openNotasValidator(options.openNotas, options.fetch, timeoutMs),
      },
      // F7-A6: as sete lojas. Sem adaptador real, conectar responde 409 CONNECTION_REQUIRED (nada é gravado).
      ...marketplaceIntegrationDefinitions(),
    ];
    this.definitions = new Map(definitions.map((item) => [item.id, item]));
  }

  get(providerId: IntegrationProviderId): IntegrationProviderDefinition {
    const definition = this.definitions.get(providerId);
    if (!definition) {
      throw new IntegrationConnectionError(
        "INTEGRATION_PROVIDER_UNSUPPORTED",
        "Integration provider is not supported.",
        404,
      );
    }
    return definition;
  }

  list(): IntegrationProviderDefinition[] {
    return [...this.definitions.values()];
  }
}
