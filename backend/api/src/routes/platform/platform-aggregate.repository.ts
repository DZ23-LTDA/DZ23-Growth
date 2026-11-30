import { sql } from 'drizzle-orm';

import type { FastifyInstance } from 'fastify';
import type { DatabaseService } from '../../database/index.js';
import type { PlatformAggregateAvailability, PlatformAggregateOrigem, PlatformAggregateRow } from './platform-aggregate.types.js';

export interface PlatformAggregateRepository {
  /** F0-G (B1): `platformActorId` é o platform_owner autenticado; vira dz23.platform_actor_id na transação. */
  loadSnapshot(platformActorId: string): Promise<PlatformAggregateSnapshot>;
}

export type PlatformAggregateSnapshot = {
  readonly rows: readonly PlatformAggregateRow[];
  readonly availability: Readonly<Record<PlatformAggregateOrigem, PlatformAggregateAvailability>>;
};

type RawAggregateRow = {
  origem: string;
  id: string;
  tenantId: string | null;
  nome: string | null;
  vertical: string | null;
  status: string | null;
  contatoTelefone: string | null;
  servicos: number | string | null;
  profissionais: number | string | null;
};

const ORIGENS = new Set<string>(['core']);

/** Lê o inventário de organizações do Core direto do banco do DZ23. */
export class SqlPlatformAggregateRepository implements PlatformAggregateRepository {
  constructor(private readonly database: DatabaseService) {}

  async loadSnapshot(platformActorId: string): Promise<PlatformAggregateSnapshot> {
    // F0-G (B1): a função recusa transação sem dz23.platform_actor_id (mesma guarda da C4b).
    const result = await this.database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
      SELECT
        'core'::text AS "origem",
        tenant.id::text AS "id",
        tenant.id::text AS "tenantId",
        COALESCE(tenant.name::text, '') AS "nome",
        'core'::text AS "vertical",
        COALESCE(tenant.status::text, 'desconhecido') AS "status",
        NULL::text AS "contatoTelefone",
        0::int AS "servicos",
        0::int AS "profissionais"
      FROM dz23_api.list_platform_tenant_inventory() AS tenant
      ORDER BY "nome"
    `));

    return {
      rows: (result.rows as RawAggregateRow[]).map(toRow),
      availability: { core: 'available' },
    };
  }
}

function toRow(raw: RawAggregateRow): PlatformAggregateRow {
  if (!ORIGENS.has(raw.origem)) {
    throw new Error('PLATFORM_AGGREGATE_ORIGEM_INVALID');
  }

  return {
    origem: raw.origem as PlatformAggregateOrigem,
    id: raw.id,
    tenantId: raw.tenantId ?? null,
    nome: raw.nome ?? '',
    vertical: raw.vertical ?? 'desconhecido',
    status: raw.status ?? 'desconhecido',
    contatoTelefone: raw.contatoTelefone ?? null,
    servicos: toCount(raw.servicos),
    profissionais: toCount(raw.profissionais),
  };
}

function toCount(value: number | string | null): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

/**
 * Costura de teste: uma aplicação, um repositório injetado.
 *
 * Existe para os testes de rota exercitarem contrato, autorização e máscara sem
 * exigir PostgreSQL. Em produção o mapa fica vazio e o
 * repositório SQL é construído na hora.
 */
const repositoryOverrides = new WeakMap<FastifyInstance, PlatformAggregateRepository>();

export function setPlatformAggregateRepository(
  app: FastifyInstance,
  repository: PlatformAggregateRepository | undefined,
): void {
  if (repository === undefined) {
    repositoryOverrides.delete(app);
    return;
  }

  repositoryOverrides.set(app, repository);
}

export function resolvePlatformAggregateRepository(app: FastifyInstance): PlatformAggregateRepository {
  const override = repositoryOverrides.get(app);
  if (override) return override;

  return new SqlPlatformAggregateRepository(app.database);
}
