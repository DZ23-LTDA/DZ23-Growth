/**
 * Evolution API instance-management client.
 *
 * DZ23 runs a single shared Evolution instance for the whole platform
 * (EVOLUTION_INSTANCE_DEFAULT) — the same instance name already used by
 * `EvolutionWhatsAppChannelAdapter` to send messages. This client closes the
 * loop by letting an authenticated platform admin create/pair/monitor/tear
 * down that instance from inside the app instead of calling Evolution's
 * dashboard/API by hand.
 *
 * Auth model: a single global EVOLUTION_API_KEY (apikey header) is used for
 * both instance management and message sending, matching the existing
 * sofia-channel adapter. This assumes Evolution is configured with a fixed
 * global AUTHENTICATION_API_KEY (Evolution's default auth mode) rather than
 * per-instance hashes — if per-instance hashes are enforced on the Evolution
 * side, this client's calls will fail with 401 and surface that clearly.
 */

export type EvolutionConnectionState = 'open' | 'connecting' | 'close' | 'unknown';

export interface EvolutionInstanceClientConfig {
  baseUrl: string;
  apiKey?: string | undefined;
  requestTimeoutMs?: number;
  fetch?: typeof fetch;
}

export interface EvolutionCreateResult {
  qrCode?: string;
  pairingCode?: string;
  state: EvolutionConnectionState;
  created?: boolean;
  conflict?: boolean;
}

export interface EvolutionQrCodeResult {
  qrCode?: string;
  pairingCode?: string;
}

export interface EvolutionWebhookConfig {
  url: string;
  secret?: string | undefined;
  events?: string[];
}

export class EvolutionClientConfigurationError extends Error {
  readonly statusCode = 503;

  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'EvolutionClientConfigurationError';
  }
}

export class EvolutionClientRequestError extends Error {
  readonly statusCode: number;

  constructor(readonly code: string, message: string, statusCode = 502) {
    super(message);
    this.name = 'EvolutionClientRequestError';
    this.statusCode = statusCode;
  }
}

type CreateInstanceResponse = {
  instance?: { instanceName?: string; status?: string };
  qrcode?: { base64?: string; code?: string; pairingCode?: string };
  base64?: string;
  qrCode?: string;
};

type ConnectResponse = {
  base64?: string;
  qrcode?: string | { base64?: string; code?: string };
  code?: string;
  pairingCode?: string;
};

type ConnectionStateResponse = {
  instance?: { instanceName?: string; state?: string };
  state?: string;
};

type EvolutionInstanceListItem = {
  name?: string;
  instanceName?: string;
  ownerJid?: string;
  owner?: string;
  connectionStatus?: string;
  state?: string;
  instance?: { instanceName?: string; state?: string };
};

export class EvolutionInstanceClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: EvolutionInstanceClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/u, '');
    this.apiKey = config.apiKey?.trim() || undefined;
    this.requestTimeoutMs = config.requestTimeoutMs ?? 15_000;
    this.fetchImpl = config.fetch ?? fetch;
  }

  /**
   * Creates the instance (qrcode: true) and returns the QR code from the
   * creation response. If Evolution reports the instance already exists,
   * falls back to fetching a fresh QR code for it instead of failing. Some
   * Evolution states keep a closed instance without returning a QR from
   * /instance/connect; in that case we recreate the stale instance.
   */
  async createOrReconnect(instanceName: string, phoneNumber?: string): Promise<EvolutionCreateResult> {
    const created = await this.createInstance(instanceName, phoneNumber);

    if (created.conflict) {
      const qr = await this.getQrCode(instanceName);
      if (qr.qrCode || qr.pairingCode) {
        return { state: 'connecting', ...qr };
      }

      const state = await this.getConnectionState(instanceName);
      if (state === 'open') {
        return { state };
      }

      await this.deleteInstance(instanceName);
      const recreated = await this.createInstance(instanceName, phoneNumber, { allowConflict: false });
      return parseCreateResult(recreated.body);
    }

    return parseCreateResult(created.body);
  }

  /**
   * Ownership-safe provisioning. On conflict this method only reads QR/state;
   * it never deletes or recreates an instance it did not create in this call.
   */
  async createOrGet(instanceName: string, phoneNumber?: string): Promise<EvolutionCreateResult> {
    const created = await this.createInstance(instanceName, phoneNumber);
    if (!created.conflict) return { ...parseCreateResult(created.body), created: true, conflict: false };

    const qr = await this.getQrCode(instanceName);
    if (qr.qrCode || qr.pairingCode) return { state: 'connecting', ...qr, created: false, conflict: true };
    return { state: await this.getConnectionState(instanceName), created: false, conflict: true };
  }

  async getQrCode(instanceName: string): Promise<EvolutionQrCodeResult> {
    const { body } = await this.request<ConnectResponse>('GET', `/instance/connect/${encodeURIComponent(instanceName)}`);

    const rawQr = typeof body?.qrcode === 'string'
      ? body.qrcode
      : body?.qrcode?.base64 ?? body?.base64;
    const pairingCode = body?.pairingCode
      ?? (typeof body?.qrcode === 'object' ? body.qrcode?.code : undefined)
      ?? body?.code;

    return {
      ...(rawQr ? { qrCode: normalizeQrCode(rawQr) } : {}),
      ...(pairingCode ? { pairingCode } : {}),
    };
  }

  async getConnectionState(instanceName: string): Promise<EvolutionConnectionState> {
    const { body } = await this.request<ConnectionStateResponse>(
      'GET',
      `/instance/connectionState/${encodeURIComponent(instanceName)}`,
      undefined,
      { allowNotFound: true },
    );

    return normalizeState(body?.instance?.state ?? body?.state) ?? 'close';
  }

  async listInstances(): Promise<Array<{ instanceName: string; state: EvolutionConnectionState; ownerPhoneNumber?: string }>> {
    const { body } = await this.request<EvolutionInstanceListItem[]>('GET', '/instance/fetchInstances');
    if (!Array.isArray(body)) return [];
    return body.flatMap((item) => {
      const instanceName = item.name ?? item.instanceName ?? item.instance?.instanceName;
      if (!instanceName) return [];
      return [{
        instanceName,
        state: normalizeState(item.connectionStatus ?? item.state ?? item.instance?.state) ?? 'unknown',
        ...normalizeOwnerPhoneNumber(item.ownerJid ?? item.owner),
      }];
    });
  }

  async logout(instanceName: string): Promise<void> {
    await this.request('DELETE', `/instance/logout/${encodeURIComponent(instanceName)}`, undefined, { allowNotFound: true });
  }

  async deleteInstance(instanceName: string): Promise<void> {
    await this.request('DELETE', `/instance/delete/${encodeURIComponent(instanceName)}`, undefined, { allowNotFound: true });
  }

  async setWebhook(instanceName: string, config: EvolutionWebhookConfig): Promise<void> {
    await this.request('POST', `/webhook/set/${encodeURIComponent(instanceName)}`, {
      webhook: {
        url: config.url,
        enabled: true,
        webhookByEvents: false,
        webhookBase64: false,
        events: config.events ?? ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE', 'QRCODE_UPDATED'],
        ...(config.secret ? { headers: { 'x-dz23-webhook-secret': config.secret } } : {}),
      },
    });
  }

  private async createInstance(
    instanceName: string,
    phoneNumber?: string,
    options: { allowConflict?: boolean } = { allowConflict: true },
  ): Promise<{ body: CreateInstanceResponse | undefined; conflict: boolean }> {
    const requestOptions = options.allowConflict === undefined ? undefined : { allowConflict: options.allowConflict };

    return this.request<CreateInstanceResponse>('POST', '/instance/create', {
      instanceName,
      integration: 'WHATSAPP-BAILEYS',
      qrcode: true,
      ...(phoneNumber ? { number: phoneNumber } : {}),
    }, requestOptions);
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    options?: { allowConflict?: boolean; allowNotFound?: boolean },
  ): Promise<{ body: T | undefined; conflict: boolean }> {
    if (!this.apiKey) {
      throw new EvolutionClientConfigurationError(
        'EVOLUTION_API_KEY_REQUIRED',
        'Evolution API key is not configured.',
      );
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          apikey: this.apiKey,
          'content-type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });

      if (response.status === 404 && options?.allowNotFound) {
        return { body: undefined, conflict: false };
      }

      if ((response.status === 403 || response.status === 409) && options?.allowConflict) {
        return { body: undefined, conflict: true };
      }

      if (!response.ok) {
        throw new EvolutionClientRequestError(
          'EVOLUTION_REQUEST_FAILED',
          sanitizeEvolutionError(await response.text()),
          response.status >= 400 && response.status < 500 ? 400 : 502,
        );
      }

      const text = await response.text();
      const parsed = text ? JSON.parse(text) as T : undefined;
      return { body: parsed, conflict: false };
    } catch (error) {
      if (error instanceof EvolutionClientConfigurationError || error instanceof EvolutionClientRequestError) {
        throw error;
      }

      if (error instanceof Error && error.name === 'AbortError') {
        throw new EvolutionClientRequestError('EVOLUTION_TIMEOUT', 'Evolution API request timed out.', 504);
      }

      throw new EvolutionClientRequestError('EVOLUTION_UNAVAILABLE', 'Evolution API is unavailable.');
    } finally {
      clearTimeout(timeout);
    }
  }
}

function normalizeOwnerPhoneNumber(value: string | undefined): { ownerPhoneNumber?: string } {
  if (!value) return {};
  const digits = value.split('@', 1)[0]?.replace(/\D/gu, '') ?? '';
  return /^\d{8,15}$/u.test(digits) ? { ownerPhoneNumber: `+${digits}` } : {};
}

function parseCreateResult(body: CreateInstanceResponse | undefined): EvolutionCreateResult {
  const qrCode = body?.qrcode?.base64 ?? body?.base64 ?? body?.qrCode;
  const pairingCode = body?.qrcode?.pairingCode ?? body?.qrcode?.code;

  return {
    state: normalizeState(body?.instance?.status) ?? 'connecting',
    ...(qrCode ? { qrCode: normalizeQrCode(qrCode) } : {}),
    ...(pairingCode ? { pairingCode } : {}),
  };
}

function normalizeState(value: string | undefined): EvolutionConnectionState | undefined {
  if (value === 'open' || value === 'connecting' || value === 'close') return value;
  if (value === 'created') return 'connecting';
  return undefined;
}

function normalizeQrCode(value: string): string {
  return value.startsWith('data:image') ? value : `data:image/png;base64,${value}`;
}

function sanitizeEvolutionError(bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { message?: string | string[]; error?: string };
    const message = Array.isArray(parsed.message) ? parsed.message.join('; ') : parsed.message;
    return message ?? parsed.error ?? 'Evolution API request failed.';
  } catch {
    return 'Evolution API request failed.';
  }
}
