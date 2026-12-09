import { useQuery } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { useId } from "react";

import { useAccess } from "@/features/access/useAccess";
import { api } from "@/lib/api";

import { importKeys } from "./keys";

/**
 * F2-FIX16 (I-5) — aviso do corte do sistema anterior: quando a migração dos registros antigos deixou
 * algum para trás (cliente, produto, oportunidade, orçamento, contrato), a tela de Importação mostra
 * quantos e a lista, para a pessoa cadastrar de novo ou importar pela planilha. Lê
 * GET /api/legacy-migration-report (só quem administra a empresa: `settings.edit`). Sem nada pendente,
 * sem permissão ou com erro de rede: não mostra nada (o aviso não atrapalha a importação).
 */
export interface LegacyNotMigratedItem {
  resource: string;
  id: string;
  reason: string;
  label: string | null;
  /** Código do motivo (F3-J2); 'aviso' = veio para o sistema novo, só pede conferência. */
  code?: string;
}

export interface LegacyMigrationReport {
  /** F3-FIX15: só o que de fato não veio (os avisos "Migrado, confira" vieram e ficam fora). */
  notMigratedCount: number;
  /** Lista só com o que não veio. */
  items: LegacyNotMigratedItem[];
}

const RESOURCE_LABELS: Record<string, string> = {
  contacts: "Cliente ou fornecedor",
  products: "Produto ou serviço",
  "pos-commission-rules": "Regra de comissão",
  deals: "Oportunidade",
  "pos-quotes": "Orçamento",
  contracts: "Contrato",
};

const REASON_LABELS: Record<string, string> = {
  erro_banco: "erro ao gravar no sistema novo",
  cliente_ausente: "sem cliente informado",
  cliente_nao_migrado: "o cliente dele não foi trazido",
  item_ausente: "tem item que não foi trazido",
  itens_demais: "tem mais de 1.000 itens",
  id_em_uso_no_dominio_novo: "já existe um registro com o mesmo código",
};

/** F3-J2/FIX15: aviso da migração ("Migrado, confira: …"): o registro VEIO; não entra neste aviso. */
function cameWithWarning(item: LegacyNotMigratedItem): boolean {
  return item.code === "aviso" || (item.code === undefined && item.reason.startsWith("Migrado, confira"));
}

function parseReport(raw: unknown): LegacyMigrationReport {
  const value = raw && typeof raw === "object" && "data" in raw ? (raw as { data: unknown }).data : raw;
  const data = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const items = Array.isArray(data.items) ? data.items : [];
  const parsed = items
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .filter((item) => typeof item.id === "string" && typeof item.resource === "string" && typeof item.reason === "string")
      .map((item) => ({
        resource: item.resource as string,
        id: item.id as string,
        reason: item.reason as string,
        label: typeof item.label === "string" && item.label.trim() !== "" ? item.label : null,
        ...(typeof item.code === "string" && item.code !== "" ? { code: item.code } : {}),
      }));
  const missing = parsed.filter((item) => !cameWithWarning(item));
  const total = typeof data.notMigratedCount === "number" && Number.isFinite(data.notMigratedCount) ? data.notMigratedCount : 0;
  // F3-FIX15: `missingCount` (opcional) conta só o que não veio; sem ele (API antiga ou sem aviso), desconta os
  // avisos que estão na lista.
  const count = typeof data.missingCount === "number" && Number.isFinite(data.missingCount)
    ? data.missingCount
    : total - (parsed.length - missing.length);
  return { notMigratedCount: Math.max(count, missing.length, 0), items: missing };
}

export function LegacyMigrationNotice() {
  const titleId = useId();
  const { can } = useAccess();
  const allowed = can("settings", "edit");
  const report = useQuery({
    queryKey: importKeys.legacyReport,
    queryFn: async () => parseReport(await api.get<unknown>("/api/legacy-migration-report", { retry: false, skipGlobalErrorHandler: true })),
    enabled: allowed,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const data = report.data;
  if (!allowed || !data || data.notMigratedCount <= 0) return null;
  const count = data.notMigratedCount;
  const hidden = count - data.items.length;

  return (
    <section role="status" aria-labelledby={titleId} className="rounded-lg border border-warning/50 bg-warning/10 p-3 text-sm">
      <p id={titleId} className="flex items-start gap-2 font-medium">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        {count === 1
          ? "1 registro do sistema anterior não foi trazido na migração."
          : `${count.toLocaleString("pt-BR")} registros do sistema anterior não foram trazidos na migração.`}
      </p>
      <p className="mt-1 text-muted-foreground">
        Cadastre de novo ou importe por planilha. O registro antigo continua guardado; nada foi apagado.
      </p>
      <details className="mt-2">
        <summary className="min-h-6 cursor-pointer font-medium">Ver a lista</summary>
        <ul className="mt-2 space-y-1">
          {data.items.map((item) => (
            <li key={`${item.resource}:${item.id}`}>
              <span className="font-medium">{RESOURCE_LABELS[item.resource] ?? item.resource}</span>
              {": "}
              {item.label ?? `código ${item.id.slice(0, 8)}`}
              {" — "}
              {REASON_LABELS[item.reason] ?? item.reason}
            </li>
          ))}
        </ul>
        {hidden > 0 && <p className="mt-2 text-muted-foreground">E mais {hidden.toLocaleString("pt-BR")} que não cabem aqui.</p>}
      </details>
    </section>
  );
}
