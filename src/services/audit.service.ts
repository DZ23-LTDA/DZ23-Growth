import { api } from "@/lib/api";

/**
 * F1-D4 — cliente da trilha de auditoria (rotas da F1-D2). Consulta e exportação exigem `audit.view`
 * no servidor; o histórico de um registro (F1-D3) exige poder ver o registro. O escopo (inquilino e
 * empresa) é sempre o da sessão. Datas sem hora valem como dia inteiro no fuso da empresa (`to` incluído).
 * Desde a F1-D3 o servidor manda `actorName` (só o nome de exibição).
 */
export interface AuditFilters {
  /** AAAA-MM-DD (dia inteiro, fuso da empresa). */
  from?: string;
  /** AAAA-MM-DD (dia inteiro, fuso da empresa). */
  to?: string;
  actorId?: string;
  resource?: string;
  recordId?: string;
}

/** SEG-K3-4: a mudança veio por uma conexão (IA), em nome de `actorId`. */
export interface AuditViaDto {
  connectionId: string;
  clientName: string;
  functionKey: string;
  operationId: string | null;
}

export interface AuditEventDto {
  id: string;
  occurredAt: string;
  actorId: string;
  actorKind: string;
  actorName?: string | null;
  action: string;
  resource: string;
  recordId: string | null;
  summary: string;
  changes: Record<string, [unknown, unknown]> | null;
  /** F1-FIX5: o perfil não vê a área do evento — resumo genérico, sem `changes` nem registro. */
  restricted?: boolean;
  /** FIX-O15A (R4-B-04): a quantidade do estoque saiu do resumo e de `changes` por contagem cega ativa (quem lê não aprova inventário). */
  blindCount?: boolean;
  requestId: string | null;
  ipHash: string | null;
  /** Só vem quando foi feito por uma IA conectada. */
  via?: AuditViaDto;
}

export interface AuditPage {
  items: AuditEventDto[];
  nextCursor: string | null;
}

export const AUDIT_FILTER_KEYS = ["from", "to", "actorId", "resource", "recordId"] as const;
export const AUDIT_PAGE_SIZE = 50;

interface Envelope<T> {
  data?: T;
}

function unwrap<T>(value: Envelope<T> | T): T {
  if (value && typeof value === "object" && "data" in value) return (value as Envelope<T>).data as T;
  return value as T;
}

const options = { retry: false, skipGlobalErrorHandler: true } as const;

/** Só os filtros preenchidos (sem espaços sobrando) vão para a query string. */
export function auditFiltersToQuery(filters: AuditFilters): Record<string, string> {
  const query: Record<string, string> = {};
  for (const key of AUDIT_FILTER_KEYS) {
    const value = filters[key]?.trim();
    if (value) query[key] = value;
  }
  return query;
}

export const AuditApiClient = {
  async list(filters: AuditFilters, cursor?: string): Promise<AuditPage> {
    const page = unwrap(await api.get<Envelope<AuditPage>>("/api/audit", {
      ...options,
      query: { ...auditFiltersToQuery(filters), ...(cursor ? { cursor } : {}), limit: AUDIT_PAGE_SIZE },
    }));
    return { items: page.items ?? [], nextCursor: page.nextCursor ?? null };
  },

  async exportCsv(filters: AuditFilters): Promise<Blob> {
    return api.get<Blob>("/api/audit/export.csv", {
      ...options,
      query: auditFiltersToQuery(filters),
      responseType: "blob",
      timeoutMs: 120_000,
    });
  },

  /**
   * F1-D3: histórico de UM registro pela rota própria (`GET /api/audit/records/:resource/:recordId`),
   * liberada para quem pode VER o registro (não exige `audit.view`). `resource` é o recurso do
   * cadastro (`contacts`, `products`, `finance`...). Até 100 eventos, mais novos primeiro.
   */
  async recordHistory(resource: string, recordId: string): Promise<AuditEventDto[]> {
    const path = `/api/audit/records/${encodeURIComponent(resource)}/${encodeURIComponent(recordId)}`;
    const page = unwrap(await api.get<Envelope<{ items?: AuditEventDto[] }>>(path, options));
    return page.items ?? [];
  },
};
