import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";
import type { PipelineColumn } from "@/types/domain";

import { listPipelines, type CrmOpportunity, type CrmStage } from "./api";
import { useCrmCompanyId } from "./hooks";
import { crmKeys } from "./keys";

/**
 * F2-I4 — oportunidades do funil novo (`/api/crm/opportunities`, C7) para os painéis que antes liam
 * o recurso antigo `deals` (Atendimento, Sofia no atendimento, Agenda, Tarefas, Financeiro, Saúde do
 * negócio, Agentes). Todas as etapas de todos os funis, com o nome da etapa ao lado. "Só os seus"
 * vale no servidor: o vendedor recebe só as dele.
 */
export interface OpportunityOption extends CrmOpportunity {
  stageName: string;
  stageKind: CrmStage["kind"];
  /** Probabilidade da etapa em pontos-base (5000 = 50%). */
  probabilityBp: number;
}

export const OPPORTUNITY_LOOKUP_PAGE_SIZE = 500;

const QUIET = { skipGlobalErrorHandler: true } as const;

function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

export async function listOpportunityOptions(): Promise<OpportunityOption[]> {
  const [pipelines, page] = await Promise.all([
    listPipelines(),
    api.get("/api/crm/opportunities", { query: { pageSize: OPPORTUNITY_LOOKUP_PAGE_SIZE }, ...QUIET }),
  ]);
  const stages = new Map<string, CrmStage>();
  for (const pipeline of pipelines) for (const stage of pipeline.stages ?? []) stages.set(stage.id, stage);
  const data = unwrap<{ items?: CrmOpportunity[] }>(page);
  const items = Array.isArray(data?.items) ? data.items : [];
  return items.map((item) => {
    const stage = stages.get(item.stageId);
    return { ...item, stageName: stage?.name ?? "Etapa", stageKind: stage?.kind ?? item.status, probabilityBp: stage?.probabilityBp ?? 0 };
  });
}

export function useOpportunityOptions(options: { enabled?: boolean } = {}) {
  const companyId = useCrmCompanyId();
  const enabled = options.enabled ?? true;
  return useQuery({
    queryKey: [...crmKeys.opportunityLists(companyId), "lookup"] as const,
    queryFn: listOpportunityOptions,
    enabled,
    staleTime: 30_000,
    retry: false,
    select: (data: OpportunityOption[]) => (enabled ? data : []),
  });
}

/**
 * Oportunidades agrupadas por etapa no formato de colunas que a Saúde do negócio já calcula. O id
 * da coluna leva o tipo da etapa (`ganha:<nome>`), assim a etapa ganha é reconhecida mesmo com nome
 * próprio ("Contrato assinado").
 */
export function opportunitiesToColumns(rows: readonly OpportunityOption[]): PipelineColumn[] {
  const columns = new Map<string, PipelineColumn>();
  for (const row of rows) {
    const id = `${row.stageKind}:${row.stageName}`;
    let column = columns.get(id);
    if (!column) {
      column = { id, title: row.stageName, accent: "bg-primary", deals: [] };
      columns.set(id, column);
    }
    column.deals.push({
      id: row.id,
      company: row.title,
      contact: row.contactName ?? row.title,
      phone: "",
      value: row.valueCents / 100,
      source: "Funil",
      probability: Math.round(row.probabilityBp / 100),
      owner: row.salespersonId ?? "",
      priority: "Média",
      lastInteraction: row.updatedAt,
      ...(row.partyId ? { clientId: row.partyId } : {}),
      ...(row.notes ? { notes: row.notes } : {}),
    });
  }
  return [...columns.values()];
}
