import { describe, expect, it, vi } from 'vitest';

vi.mock('../api/src/auth/google/google-id-token.verifier.js', () => ({
  verifyGoogleIdToken: vi.fn(),
}));
import { verifyGoogleIdToken } from '../api/src/auth/google/google-id-token.verifier.js';
import { handlePublicGoogleAuth } from '../api/src/routes/auth/public-auth.handlers.js';
import type { PublicAuthError } from '../api/src/routes/auth/public-auth.errors.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

// O cadastro gratuito do Starter saiu na D6b (código e mocks).
// Aqui o que importa é o contrato vivo: identidade OAuth desconhecida não provisiona tenant
// (provisionFromCheckout) nem ativa usuário pendente. Qualquer outra chamada ao
// provisionamento falha alto (Proxy), em vez de um mock de método que não existe mais.
type OAuthAppSpies = {
  provisionFromCheckout: ReturnType<typeof vi.fn>;
  activatePendingUser: ReturnType<typeof vi.fn>;
};

function appForUnknownIdentity(): { app: FastifyInstance; spies: OAuthAppSpies } {
  const spies: OAuthAppSpies = {
    provisionFromCheckout: vi.fn(async () => ({ userId: 'provisioned-user' })),
    activatePendingUser: vi.fn(async () => null),
  };
  const billingProvisioning = new Proxy({ provisionFromCheckout: spies.provisionFromCheckout }, {
    get(target, property) {
      if (property in target) return target[property as keyof typeof target];
      throw new Error(`billingProvisioning.${String(property)} não deveria ser usado no OAuth`);
    },
  });
  const app = {
    config: { get: vi.fn((key: string) => (key === 'GOOGLE_CLIENT_ID' ? 'test-google-client' : undefined)) },
    database: { withFederatedSubject: vi.fn(async () => []) },
    users: { getUserByEmail: vi.fn(async () => null), activatePendingUser: spies.activatePendingUser },
    billingProvisioning,
  } as unknown as FastifyInstance;
  return { app, spies };
}

describe('OAuth registration disabled', () => {
  it('blocks an unknown Google identity before provisioning a tenant', async () => {
    vi.mocked(verifyGoogleIdToken).mockResolvedValueOnce({
      subject: 'google-subject-unknown',
      email: 'unknown-google@example.invalid',
      name: 'Unknown Google',
    });
    const { app, spies } = appForUnknownIdentity();

    const reply = { setCookie: vi.fn(), clearCookie: vi.fn() } as unknown as FastifyReply;
    await expect(handlePublicGoogleAuth({
      id: 'oauth-google-test',
      headers: {},
      body: { credential: 'g'.repeat(120), acceptTerms: true },
    } as unknown as FastifyRequest, app, reply)).rejects.toMatchObject<Partial<PublicAuthError>>({
      code: 'OAUTH_REGISTRATION_DISABLED',
      statusCode: 403,
    });
    expect(spies.provisionFromCheckout).not.toHaveBeenCalled();
    expect(spies.activatePendingUser).not.toHaveBeenCalled();
  });
});
