import type { DashboardResource, DashboardSummaryDto } from "./dashboard.service";

/**
 * The panel used to say "Alguns indicadores estão temporariamente indisponíveis"
 * for every partial load, and offered a link into the very area the reader was
 * not allowed to open. The two causes read identically to the owner: one is a
 * fault that may clear on its own, the other never will without an
 * administrator. The backend already distinguishes them per dataset; only the
 * screen did not.
 */

const RESOURCE_LABEL: Record<DashboardResource, string> = {
  customers: "Clientes",
  opportunities: "Funil",
  sales: "Vendas",
  finance: "Financeiro",
  tasks: "Tarefas",
  automations: "Automações",
  whatsapp: "Atendimento",
  modules: "Módulos",
};

export type AvailabilityNotice = {
  tone: "permission" | "fault";
  title: string;
  detail: string;
  /** Areas withheld for lack of permission; never linked to from the panel. */
  deniedResources: DashboardResource[];
};

export function buildAvailabilityNotice(
  summary: Pick<DashboardSummaryDto, "availability" | "datasets"> | undefined,
): AvailabilityNotice | null {
  if (!summary || summary.availability !== "partial") return null;

  const withheld = summary.datasets.filter((dataset) => dataset.status === "unavailable");
  // Partial but without per-dataset detail: still say so. Silence would let an
  // incomplete panel pass for a complete one, which is the failure this whole
  // notice exists to prevent.
  if (withheld.length === 0) {
    return {
      tone: "fault",
      title: "Não foi possível carregar alguns indicadores",
      detail: "Os valores exibidos continuam reais; nada incompleto aparece como zero.",
      deniedResources: [],
    };
  }

  const denied = withheld.filter((dataset) => dataset.reasonCode === "PERMISSION_DENIED");
  const faulty = withheld.filter((dataset) => dataset.reasonCode !== "PERMISSION_DENIED");
  const names = (list: typeof withheld) => list.map((dataset) => RESOURCE_LABEL[dataset.resource]).join(", ");

  // Permission wins the headline: it is the one the owner can act on, by asking
  // an administrator rather than by waiting.
  if (denied.length > 0) {
    const extra = faulty.length > 0 ? ` Além disso, não foi possível carregar: ${names(faulty)}.` : "";
    return {
      tone: "permission",
      title: denied.length === 1
        ? `Você não tem acesso a ${names(denied)}`
        : "Você não tem acesso a algumas áreas",
      detail: `${names(denied)} ${denied.length === 1 ? "fica" : "ficam"} fora do painel porque seu perfil não tem permissão. Peça a um administrador da empresa para liberar.${extra}`,
      deniedResources: denied.map((dataset) => dataset.resource),
    };
  }

  return {
    tone: "fault",
    title: "Não foi possível carregar alguns indicadores",
    detail: `${names(faulty)} não respondeu agora. Os valores exibidos continuam reais; nada incompleto aparece como zero.`,
    deniedResources: [],
  };
}
