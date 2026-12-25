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

/** `notSeen`: áreas que o Início mostra fora do resumo (agenda, estoque, notas…) e que o perfil da pessoa não vê (J2-D13). */
export function buildAvailabilityNotice(
  summary: Pick<DashboardSummaryDto, "availability" | "datasets"> | undefined,
  notSeen: readonly string[] = [],
): AvailabilityNotice | null {
  if (!summary) return null;
  const partial = summary.availability === "partial";
  if (!partial && notSeen.length === 0) return null;

  const withheld = partial ? summary.datasets.filter((dataset) => dataset.status === "unavailable") : [];
  // Partial but without per-dataset detail: still say so. Silence would let an
  // incomplete panel pass for a complete one, which is the failure this whole
  // notice exists to prevent.
  const unexplained = partial && withheld.length === 0;
  if (unexplained && notSeen.length === 0) {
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
  const areas = [...denied.map((dataset) => RESOURCE_LABEL[dataset.resource]), ...notSeen];
  if (areas.length > 0) {
    const extra = faulty.length > 0
      ? ` Além disso, não foi possível carregar: ${names(faulty)}.`
      : unexplained ? " Não foi possível carregar alguns indicadores; os valores exibidos continuam reais." : "";
    return {
      tone: "permission",
      title: areas.length === 1
        ? `Você não tem acesso a ${areas[0]}`
        : "Você não tem acesso a algumas áreas",
      detail: `${areas.join(", ")} ${areas.length === 1 ? "fica" : "ficam"} fora do painel porque seu perfil não tem permissão. Peça a um administrador da empresa para liberar.${extra}`,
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
