import { createHash } from 'node:crypto';

import { BoundedRotationVerifierAdapter, hashRotationVerifierAccount } from './rotation-verifier.runtime.js';

import type { RotationVerifierContext, RotationVerifierProbeEvidence } from './rotation-verifier.contracts.js';

type OAuthErrorPayload = { error?: unknown };
// F0-B5b: o único OAuth da v1 é o Google Workspace (login e agenda).
type OAuthProvider = 'google';
type OAuthProviderConfig = {
  provider: OAuthProvider;
  componentKey: 'GOOGLE_CLIENT_SECRET';
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  tokenUrl: string;
};

export class OAuthRotationVerifier extends BoundedRotationVerifierAdapter {
  readonly id = 'oauth-providers';
  readonly scope = 'oauth' as const;
  readonly componentKeys: readonly 'GOOGLE_CLIENT_SECRET'[];
  readonly providerAccountHash: string;
  private readonly providers: readonly OAuthProviderConfig[];

  constructor(
    env: Readonly<Record<string, string | undefined>>,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    super();
    this.providers = [
      configuredGoogleProvider(env),
    ].filter((provider): provider is OAuthProviderConfig => provider !== undefined);
    if (this.providers.length === 0) throw new Error('OAUTH_PROVIDER_CREDENTIALS_REQUIRED');
    this.componentKeys = this.providers.map(({ componentKey }) => componentKey);
    this.providerAccountHash = hashRotationVerifierAccount(
      this.providers.map(({ provider, clientId }) => `${provider}:${clientId}`).join(','),
    );
  }

  protected async probe(signal: AbortSignal, _context: RotationVerifierContext): Promise<RotationVerifierProbeEvidence> {
    const evidence = await Promise.all(this.providers.map(async (provider) => {
      const body = new URLSearchParams({
        client_id: provider.clientId,
        client_secret: provider.clientSecret,
        grant_type: 'authorization_code',
        code: 'dz23-invalid-authorization-code-for-credential-verification',
        redirect_uri: provider.redirectUri,
        code_verifier: 'dz23_rotation_verifier_code_verifier_000000000000000000000000',
      });
      const response = await this.fetcher(provider.tokenUrl, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        redirect: 'error',
        signal,
      });
      const payload = await boundedJson(response);
      if (response.status !== 400 || payload.error !== 'invalid_grant') {
        throw new Error(`OAUTH_CREDENTIAL_PROBE_REJECTED_${provider.componentKey}`);
      }
      return {
        componentKey: provider.componentKey,
        provider: provider.provider,
        status: response.status,
        responseCodeHash: createHash('sha256').update(payload.error).digest('hex'),
      };
    }));
    return {
      code: 'OAUTH_CLIENT_CREDENTIALS_VERIFIED',
      evidenceMaterialHash: createHash('sha256').update(JSON.stringify(evidence)).digest('hex'),
    };
  }
}

function configuredGoogleProvider(
  env: Readonly<Record<string, string | undefined>>,
): OAuthProviderConfig | undefined {
  const prefix = 'GOOGLE';
  const componentKey: OAuthProviderConfig['componentKey'] = 'GOOGLE_CLIENT_SECRET';
  const secret = env[componentKey]?.trim();
  if (!secret) return undefined;
  const clientId = required(env, `${prefix}_CLIENT_ID`);
  const redirectUri = required(env, `${prefix}_REDIRECT_URI`);
  if (!/^\S{8,16384}$/u.test(secret)) throw new Error(`OAUTH_PROVIDER_CREDENTIAL_INVALID_${componentKey}`);
  const parsedRedirect = new URL(redirectUri);
  const safeLoopbackHttp = parsedRedirect.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(parsedRedirect.hostname);
  if (!(parsedRedirect.protocol === 'https:' || safeLoopbackHttp)
    || parsedRedirect.username || parsedRedirect.password || parsedRedirect.hash) {
    throw new Error(`OAUTH_PROVIDER_REDIRECT_INVALID_${prefix}`);
  }
  return {
    provider: 'google',
    componentKey,
    clientId,
    clientSecret: secret,
    redirectUri: parsedRedirect.toString(),
    tokenUrl: 'https://oauth2.googleapis.com/token',
  };
}

function required(env: Readonly<Record<string, string | undefined>>, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`OAUTH_PROVIDER_CONFIGURATION_REQUIRED_${key}`);
  return value;
}

async function boundedJson(response: Response): Promise<OAuthErrorPayload> {
  const declaredLength = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > 32_768) throw new Error('OAUTH_PROVIDER_RESPONSE_TOO_LARGE');
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (!contentType.includes('application/json')) throw new Error('OAUTH_PROVIDER_RESPONSE_INVALID');
  const raw = await response.text();
  if (Buffer.byteLength(raw, 'utf8') > 32_768) throw new Error('OAUTH_PROVIDER_RESPONSE_TOO_LARGE');
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('OAUTH_PROVIDER_RESPONSE_INVALID');
  return parsed as OAuthErrorPayload;
}
