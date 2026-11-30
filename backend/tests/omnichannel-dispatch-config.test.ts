import { describe, expect, it } from 'vitest';

import { loadEnv, loadOmnichannelWorkerEnvironment } from '../api/src/config/env.js';
import { FunctionOmnichannelOutboxLeaseStore, OMNICHANNEL_WORKER_SERVICE_NAME } from '../api/src/omnichannel/index.js';
import { InternalServiceAuthProvider } from '../api/src/security/internal-auth/internal-service-auth.provider.js';
import { validEnv } from './helpers/env.js';

import type { FastifyRequest } from 'fastify';

/*
 * F0-D8c (DEC-52): o nome de serviço do worker é exclusivo dele, e o mapa de tokens por nome não
 * cai na cadeia de protótipos.
 */
const internalToken = 'dz23-test-internal-token-7fcd6a9e4b218530';
const workerToken = 'dz23-omni-worker-token-3b9f0c2d7e8a4f61a5c2e7d1';

describe('configuração do envio pelo worker dedicado (F0-D8c)', () => {
  it('proíbe INTERNAL_SERVICE_NAME (e a lista de nomes) igual ao nome do worker', () => {
    expect(() => loadEnv(validEnv({ INTERNAL_SERVICE_NAME: OMNICHANNEL_WORKER_SERVICE_NAME }))).toThrow(/INTERNAL_SERVICE_NAME/u);
    expect(() => loadEnv(validEnv({ INTERNAL_SERVICE_ALLOWED_NAMES: `dz23-internal,${OMNICHANNEL_WORKER_SERVICE_NAME}` }))).toThrow(/INTERNAL_SERVICE_ALLOWED_NAMES/u);
    expect(loadEnv(validEnv({ INTERNAL_SERVICE_NAME: 'dz23-internal' })).INTERNAL_SERVICE_NAME).toBe('dz23-internal');
  });

  it('nome de serviço da cadeia de protótipos não acha token (nem quebra a validação)', () => {
    const provider = new InternalServiceAuthProvider({
      token: internalToken, serviceName: 'dz23-internal', allowedNames: ['dz23-internal'],
      namedTokens: { [OMNICHANNEL_WORKER_SERVICE_NAME]: workerToken },
      routeAllowlist: { [OMNICHANNEL_WORKER_SERVICE_NAME]: ['POST /x'] },
    });
    for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      const request = { headers: { 'x-internal-service-token': workerToken, 'x-internal-service-name': name } } as unknown as FastifyRequest;
      expect(provider.authenticate(request), name).toEqual({ valid: false, errorCode: 'INTERNAL_SERVICE_NOT_ALLOWED' });
    }
    const worker = { headers: { 'x-internal-service-token': workerToken, 'x-internal-service-name': OMNICHANNEL_WORKER_SERVICE_NAME } } as unknown as FastifyRequest;
    expect(provider.authenticate(worker)).toMatchObject({ valid: true, identity: { serviceName: OMNICHANNEL_WORKER_SERVICE_NAME, allowedRoutes: ['POST /x'] } });
  });

  it('lease store com lista de efeitos vazia é engano de configuração (não vira só inbound)', () => {
    const pool = { query: async () => ({ rows: [] }), connect: async () => ({ query: async () => ({ rows: [] }), release: () => undefined }) };
    expect(() => new FunctionOmnichannelOutboxLeaseStore(pool, { effects: [] })).toThrow('OMNICHANNEL_OUTBOX_EFFECTS_REQUIRED');
    expect(() => new FunctionOmnichannelOutboxLeaseStore(pool)).not.toThrow();
  });

  it('o processo do worker recebe o prazo do provedor e o modo (senão a trava de prazo/modo não vê o valor configurado)', () => {
    const picked = loadOmnichannelWorkerEnvironment({ SOFIA_CHANNEL_SEND_TIMEOUT_MS: '2000', OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'dedicated', DATABASE_URL: 'postgresql://app@db/dz23', JWT_SECRET: 'x' });
    expect(picked).toEqual({ SOFIA_CHANNEL_SEND_TIMEOUT_MS: '2000', OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'dedicated' });
  });
});
