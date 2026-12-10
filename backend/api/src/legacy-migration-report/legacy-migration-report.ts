import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../database/index.js';

/**
 * F2-FIX16 (I-5): o que a cópia do legado (E3/I3) NÃO trouxe para o domínio novo, por empresa. A
 * migração 20261202003200 grava o retorno de `dz23_private.f2_sync_legacy_records` em
 * `public.legacy_migration_reports` (RLS: o app só lê a da empresa da transação); aqui se lê a contagem
 * e a lista (recurso, id, motivo e um rótulo para a pessoa achar o registro antigo).
 *
 * O rótulo vem do registro antigo (`workspace_records`, só leitura desde o corte): nome, título,
 * descrição, cliente ou número — o que a própria empresa digitou. F3-C3: o mesmo relatório traz o
 * financeiro antigo (migration '20261203001000'), cujos títulos se acham pela descrição ou pelo cliente
 * (`description`, `customer`, `customerName` do formato da ferramenta de agente). Cadastro de titular anonimizado já teve o legado limpo pela
 * LGPD (F2-FIX10), então o rótulo sai genérico ou vazio.
 */
export type LegacyMigrationScope = { tenantId: string; companyId: string };

export type LegacyNotMigratedItem = {
  resource: string;
  id: string;
  reason: string;
  label: string | null;
  /** Código do motivo, quando a migração gravou (ex.: 'aviso' = migrado, mas confira; 'valor_zero'). */
  code?: string;
};

export type LegacyMigrationReport = {
  /** Quantos registros antigos não vieram (a lista pode ser cortada em `LEGACY_REPORT_MAX_ITEMS`). */
  notMigratedCount: number;
  /**
   * F3-FIX15: quantos de fato NÃO vieram (sem os avisos "Migrado, confira", que vieram). Opcional: só aparece
   * quando há aviso na lista; sem ele, vale `notMigratedCount` (a forma da resposta fica igual à de antes).
   */
  missingCount?: number;
  items: LegacyNotMigratedItem[];
  /** Quando o relatório foi gravado (a migração); `null` sem relatório nesta empresa. */
  generatedAt: string | null;
};

export interface LegacyMigrationReportReader {
  read(scope: LegacyMigrationScope): Promise<LegacyMigrationReport>;
}

export const LEGACY_REPORT_MAX_ITEMS = 500;
const LABEL_MAX = 120;
/** F3-FIX15: aviso da C3 ("Migrado, confira: …"): o registro VEIO para o sistema novo (code 'aviso' ou, sem code, pelo texto). */
export function legacyItemCameWithWarning(item: Pick<LegacyNotMigratedItem, 'reason' | 'code'>): boolean {
  return item.code === 'aviso' || (item.code === undefined && item.reason.startsWith('Migrado, confira'));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

type ReportRow = { not_migrated: unknown; updated_at: Date | string };

/**
 * Junta os relatórios da empresa (uma linha por migração que gravou): itens válidos (recurso, id e motivo
 * em texto; id em forma de UUID), sem repetir o mesmo recurso+id (vale o último), mais o rótulo.
 */
export function summarizeLegacyReports(rows: ReadonlyArray<{ notMigrated: unknown; updatedAt: string }>, labels: ReadonlyMap<string, string>): LegacyMigrationReport {
  const byKey = new Map<string, LegacyNotMigratedItem>();
  let generatedAt: string | null = null;
  for (const row of rows) {
    if (generatedAt === null || row.updatedAt > generatedAt) generatedAt = row.updatedAt;
    const list = Array.isArray(row.notMigrated) ? row.notMigrated : [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const { resource, id, reason, code } = entry as Record<string, unknown>;
      if (typeof resource !== 'string' || typeof id !== 'string' || typeof reason !== 'string' || !UUID.test(id)) continue;
      const key = `${resource}:${id.toLowerCase()}`;
      // F3-J2: o código vai junto quando existe. A C3 grava na mesma lista os avisos ("Migrado, confira: …", code
      // 'aviso'), que VIERAM para o sistema novo; a tela precisa separá-los do que não veio.
      byKey.set(key, { resource, id: id.toLowerCase(), reason, label: labels.get(id.toLowerCase()) ?? null, ...(typeof code === 'string' && code ? { code } : {}) });
    }
  }
  const all = [...byKey.values()].sort((a, b) => a.resource.localeCompare(b.resource) || (a.label ?? '').localeCompare(b.label ?? '') || a.id.localeCompare(b.id));
  const warnings = all.filter(legacyItemCameWithWarning).length;
  return {
    notMigratedCount: all.length,
    ...(warnings > 0 ? { missingCount: all.length - warnings } : {}),
    items: all.slice(0, LEGACY_REPORT_MAX_ITEMS),
    generatedAt,
  };
}

/** Postgres: dentro de `withTenantScope` da empresa da sessão (RLS da tabela e do legado). */
export function postgresLegacyMigrationReportReader(database: DatabaseService): LegacyMigrationReportReader {
  return {
    read: (scope) => database.withTenantScope(scope, async (tx) => {
      const result = await tx.execute(sql`
        SELECT not_migrated, updated_at FROM public.legacy_migration_reports
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
         ORDER BY updated_at, migration
      `);
      const rows = (result.rows as ReportRow[]).map((row) => ({
        notMigrated: row.not_migrated,
        updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : new Date(String(row.updated_at)).toISOString(),
      }));
      const ids = new Set<string>();
      for (const row of rows) {
        for (const entry of Array.isArray(row.notMigrated) ? row.notMigrated : []) {
          const id = (entry as { id?: unknown } | null)?.id;
          if (typeof id === 'string' && UUID.test(id)) ids.add(id.toLowerCase());
        }
      }
      const labels = new Map<string, string>();
      if (ids.size > 0) {
        const found = await tx.execute(sql`
          SELECT id::text AS id,
                 pg_catalog.left(pg_catalog.btrim(COALESCE(NULLIF(data ->> 'name', ''), NULLIF(data ->> 'title', ''), NULLIF(data ->> 'clientName', ''),
                   NULLIF(data ->> 'description', ''), NULLIF(data ->> 'customer', ''), NULLIF(data ->> 'customerName', ''),
                   CASE WHEN data ? 'number' THEN 'nº ' || (data ->> 'number') END)), ${LABEL_MAX}) AS label
            FROM public.workspace_records
           WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
             AND id = ANY(${`{${[...ids].join(',')}}`}::uuid[])
        `);
        for (const row of found.rows as Array<{ id: string; label: string | null }>) {
          if (row.label && row.label.trim() !== '') labels.set(row.id.toLowerCase(), row.label);
        }
      }
      return summarizeLegacyReports(rows, labels);
    }),
  };
}

/** App de teste e desenvolvimento sem banco: relatórios guardados em memória por empresa. */
export function inMemoryLegacyMigrationReportReader(reports: ReadonlyMap<string, ReadonlyArray<{ notMigrated: unknown; updatedAt: string }>> = new Map(), labels: ReadonlyMap<string, string> = new Map()): LegacyMigrationReportReader {
  return {
    read: async (scope) => summarizeLegacyReports(reports.get(`${scope.tenantId}\u001f${scope.companyId}`) ?? [], labels),
  };
}
