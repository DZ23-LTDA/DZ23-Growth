/**
 * F3-F1 — cartão de saúde das integrações (item 27 da F2), consumindo:
 *   GET  /api/integrations/providers            → { items: ProviderStatusCard[], canCheck } (settings.view)
 *   POST /api/integrations/providers/:id/check  → ProviderStatusCard (settings.edit; 1 por minuto → 429)
 * Quem decide é o servidor (modo, saúde e permissão); a tela só mostra. A verificação nunca gera custo.
 */
import { api } from "@/lib/api";
import type {
  ProviderHealthResult,
  ProviderHealthStatus,
  ProviderIntegrationGroup,
  ProviderIntegrationMode,
  ProviderStatusCard,
} from "@/pages/settings/integration-status";

export interface ProviderStatusList {
  items: ProviderStatusCard[];
  canCheck: boolean;
}

const OPTIONS = { skipGlobalErrorHandler: true } as const;
const MODES: readonly ProviderIntegrationMode[] = ["real", "simulador", "sem_credencial", "desligado"];
const GROUPS: readonly ProviderIntegrationGroup[] = ["financeiro", "cadastros", "mensagens"];
const STATUSES: readonly ProviderHealthStatus[] = ["ok", "degradado", "falha", "nao_configurado"];

function unwrap(raw: unknown): unknown {
  return raw && typeof raw === "object" && "success" in raw && "data" in raw ? (raw as { data: unknown }).data : raw;
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);

function parseHealth(raw: unknown): ProviderHealthResult | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (!STATUSES.includes(value.status as ProviderHealthStatus) || !text(value.checkedAt)) return null;
  return {
    status: value.status as ProviderHealthStatus,
    checkedAt: value.checkedAt as string,
    latencyMs: typeof value.latencyMs === "number" && Number.isFinite(value.latencyMs) ? value.latencyMs : null,
    message: text(value.message) ?? "",
  };
}

/** Cartão fora do formato é descartado (nunca vira "pronto" por engano). */
export function parseProviderCard(raw: unknown): ProviderStatusCard | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const id = text(value.id);
  const name = text(value.name);
  if (!id || !name || !MODES.includes(value.mode as ProviderIntegrationMode)) return null;
  return {
    id,
    name,
    group: GROUPS.includes(value.group as ProviderIntegrationGroup) ? (value.group as ProviderIntegrationGroup) : "financeiro",
    mode: value.mode as ProviderIntegrationMode,
    health: parseHealth(value.health),
    lastSuccessAt: text(value.lastSuccessAt),
    nextAction: text(value.nextAction),
  };
}

export async function fetchProviderStatuses(): Promise<ProviderStatusList> {
  const data = unwrap(await api.get<unknown>("/api/integrations/providers", { ...OPTIONS, retry: false }));
  const value = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const items = Array.isArray(value.items) ? value.items.map(parseProviderCard).filter((item): item is ProviderStatusCard => item !== null) : [];
  return { items, canCheck: value.canCheck === true };
}

export async function checkProvider(id: string): Promise<ProviderStatusCard> {
  const card = parseProviderCard(unwrap(await api.post<unknown>(`/api/integrations/providers/${encodeURIComponent(id)}/check`, undefined, { ...OPTIONS, retry: false })));
  if (!card) throw new Error("Resposta inesperada do servidor ao verificar o provedor.");
  return card;
}
