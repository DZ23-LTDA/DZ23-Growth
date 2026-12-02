import type { CrmOpportunity, CrmPipeline, CrmStage } from "./api";

/** F2-G10 — dados sintéticos do funil para os testes (sem pessoa real). */
function stage(id: string, name: string, position: number, probabilityBp: number, kind: CrmStage["kind"]): CrmStage {
  return { id, pipelineId: "p1", name, position, probabilityBp, kind, createdAt: "", updatedAt: "" };
}

export const STAGES = {
  novo: stage("s-novo", "Novo lead", 0, 1000, "aberta"),
  qualificado: stage("s-qual", "Qualificado", 1, 3000, "aberta"),
  proposta: stage("s-prop", "Proposta", 2, 6000, "aberta"),
  ganho: stage("s-ganho", "Fechado ganho", 3, 10000, "ganha"),
  perdido: stage("s-perdido", "Perdido", 4, 0, "perdida"),
};

export const PIPELINE: CrmPipeline = {
  id: "p1",
  name: "Funil de vendas",
  isDefault: true,
  position: 0,
  createdAt: "",
  updatedAt: "",
  stages: [STAGES.novo, STAGES.qualificado, STAGES.proposta, STAGES.ganho, STAGES.perdido],
};

export function opportunity(partial: Partial<CrmOpportunity> & Pick<CrmOpportunity, "id" | "title">): CrmOpportunity {
  return {
    pipelineId: "p1",
    stageId: STAGES.novo.id,
    valueCents: 0,
    ownerId: "u-ana",
    status: "aberta",
    position: 0,
    isDemo: false,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    ...partial,
  };
}

export const CESTA = opportunity({
  id: "o-cesta",
  title: "Cestas de Natal",
  partyId: "c-mercado",
  valueCents: 150000,
  salespersonId: "v-ana",
  expectedCloseDate: "2026-12-20",
});

export const UNIFORMES = opportunity({
  id: "o-uniformes",
  title: "Uniformes 2027",
  contactName: "Joana (sem cadastro)",
  valueCents: 82050,
  position: 1,
});
