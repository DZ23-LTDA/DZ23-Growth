import { HeadBucketCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { jwtVerify, SignJWT } from 'jose';

import { BoundedRotationVerifierAdapter, hashRotationVerifierAccount } from './rotation-verifier.runtime.js';

import type { RotationVerifierContext } from './rotation-verifier.contracts.js';

export interface PostgreSqlProbeClient { query(query: string): Promise<{ rows: unknown[] }> }
export interface RedisProbeClient { ping(): Promise<string> }
export interface MinioProbeClient { send(command: HeadBucketCommand | ListObjectsV2Command, options?: { abortSignal?: AbortSignal }): Promise<unknown> }

export class CorePostgresRotationVerifier extends BoundedRotationVerifierAdapter {
  readonly scope = 'core' as const;
  readonly id: 'core-postgres-app' | 'core-postgres-scheduler';
  readonly componentKeys: readonly ['DATABASE_URL'] | readonly ['DATABASE_SCHEDULER_URL'];
  readonly providerAccountHash: string;
  constructor(private readonly client: PostgreSqlProbeClient, componentKey: 'DATABASE_URL' | 'DATABASE_SCHEDULER_URL', private readonly expectedRole: string, accountIdentity: string) {
    super();
    if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(expectedRole)) throw new Error('CORE_POSTGRES_ROLE_INVALID');
    this.id = componentKey === 'DATABASE_URL' ? 'core-postgres-app' : 'core-postgres-scheduler';
    this.componentKeys = [componentKey];
    this.providerAccountHash = hashRotationVerifierAccount(accountIdentity);
  }
  protected async probe(): Promise<string> {
    const response = await this.client.query(`SELECT current_user AS role, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolinherit
      FROM pg_roles WHERE rolname = current_user`);
    const role = response.rows[0] as { role?: unknown; rolsuper?: unknown; rolcreaterole?: unknown; rolcreatedb?: unknown; rolreplication?: unknown; rolbypassrls?: unknown; rolinherit?: unknown } | undefined;
    if (role?.role !== this.expectedRole || role.rolsuper !== false || role.rolcreaterole !== false || role.rolcreatedb !== false
      || role.rolreplication !== false || role.rolbypassrls !== false || role.rolinherit !== false) {
      throw new Error('CORE_POSTGRES_UNEXPECTED_RESPONSE');
    }
    return 'CORE_POSTGRES_ROLE_VERIFIED';
  }
}

export class CoreRedisRotationVerifier extends BoundedRotationVerifierAdapter {
  readonly id = 'core-redis'; readonly scope = 'core' as const;
  readonly componentKeys = ['REDIS_URL'] as const;
  readonly providerAccountHash: string;
  constructor(private readonly client: RedisProbeClient, accountIdentity: string) { super(); this.providerAccountHash = hashRotationVerifierAccount(accountIdentity); }
  protected async probe(): Promise<string> {
    if (await this.client.ping() !== 'PONG') throw new Error('CORE_REDIS_UNEXPECTED_RESPONSE');
    return 'CORE_REDIS_PING_VERIFIED';
  }
}

export class CoreMinioRotationVerifier extends BoundedRotationVerifierAdapter {
  readonly id = 'core-minio'; readonly scope = 'core' as const;
  readonly componentKeys = ['MINIO_SECRET_KEY'] as const;
  readonly providerAccountHash: string;
  constructor(private readonly client: MinioProbeClient, private readonly bucket: string) {
    super();
    if (!bucket.trim()) throw new Error('CORE_MINIO_BUCKET_REQUIRED');
    this.providerAccountHash = hashRotationVerifierAccount(bucket);
  }
  protected async probe(signal: AbortSignal): Promise<string> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }), { abortSignal: signal });
    await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, MaxKeys: 1 }), { abortSignal: signal });
    return 'CORE_MINIO_AUTHENTICATED_HEAD_LIST_VERIFIED';
  }
}

export class CoreJwtRotationVerifier extends BoundedRotationVerifierAdapter {
  readonly id = 'core-jwt'; readonly scope = 'core' as const;
  readonly componentKeys = ['JWT_SECRET'] as const;
  readonly providerAccountHash: string;
  private readonly secret: Uint8Array;
  constructor(secret: string, private readonly issuer = 'dz23-rotation-verifier', private readonly audience = 'dz23-internal') {
    super();
    if (Buffer.byteLength(secret, 'utf8') < 32) throw new Error('CORE_JWT_SECRET_TOO_SHORT');
    this.secret = new TextEncoder().encode(secret);
    this.providerAccountHash = hashRotationVerifierAccount(`${issuer}:${audience}`);
  }
  protected async probe(): Promise<string> {
    const token = await new SignJWT({ purpose: 'rotation-verification' }).setProtectedHeader({ alg: 'HS256' }).setSubject('rotation-verifier').setIssuer(this.issuer).setAudience(this.audience).setIssuedAt().setExpirationTime('30s').sign(this.secret);
    const verified = await jwtVerify(token, this.secret, { algorithms: ['HS256'], issuer: this.issuer, audience: this.audience, subject: 'rotation-verifier' });
    if (verified.payload.purpose !== 'rotation-verification') throw new Error('CORE_JWT_CLAIM_INVALID');
    return 'CORE_JWT_SIGN_VERIFY_VERIFIED';
  }
}

export class CoreInternalTokenRotationVerifier extends BoundedRotationVerifierAdapter {
  readonly id = 'core-internal-token'; readonly scope = 'core' as const;
  readonly componentKeys = ['INTERNAL_SERVICE_TOKEN'] as const;
  readonly providerAccountHash: string;
  private readonly url: URL;
  constructor(url: string, private readonly token: string, allowedOrigins: readonly string[], private readonly fetcher: typeof fetch = fetch) {
    super();
    this.url = new URL(url);
    if (this.url.protocol !== 'https:' && !isLoopback(this.url)) throw new Error('CORE_INTERNAL_HEALTH_URL_INSECURE');
    if (this.url.pathname !== '/api/internal/rotation-verifier/probe' || this.url.search || this.url.hash) throw new Error('CORE_INTERNAL_HEALTH_URL_INVALID');
    if (!allowedOrigins.includes(this.url.origin)) throw new Error('CORE_INTERNAL_HEALTH_ORIGIN_FORBIDDEN');
    if (Buffer.byteLength(token, 'utf8') < 32) throw new Error('CORE_INTERNAL_TOKEN_TOO_SHORT');
    this.providerAccountHash = hashRotationVerifierAccount(this.url.origin);
  }
  protected async probe(signal: AbortSignal, context: RotationVerifierContext): Promise<string> {
    const response = await this.fetcher(this.url, { method: 'GET', headers: { 'x-internal-service-token': this.token, accept: 'application/json' }, redirect: 'error', signal });
    if (!response.ok) throw new Error('CORE_INTERNAL_TOKEN_REJECTED');
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
    if (!contentType.includes('application/json')) throw new Error('CORE_INTERNAL_TOKEN_RESPONSE_INVALID');
    const payload = await response.json() as {
      success?: unknown;
      data?: { status?: unknown; purpose?: unknown; serviceName?: unknown; build?: unknown };
    };
    if (payload.success !== true || payload.data?.status !== 'authenticated'
      || payload.data.purpose !== 'rotation-verifier'
      || typeof payload.data.serviceName !== 'string' || payload.data.serviceName.length === 0
      || payload.data.build !== context.expectedSourceCommit) {
      throw new Error('CORE_INTERNAL_TOKEN_RESPONSE_INVALID');
    }
    return 'CORE_INTERNAL_TOKEN_HEALTH_VERIFIED';
  }

}

function isLoopback(url: URL): boolean { return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === 'localhost'); }
