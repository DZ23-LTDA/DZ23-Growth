import type { ComponentType } from "react";

import { ExportsList } from "./ExportsList";
import { ReportsOverview } from "./OperationalSummary";
import { ReportBuilder } from "./ReportBuilder";
import { ReportLibraryTab } from "./ReportLibrary";
import { SavedViews } from "./SavedViews";
import { SchedulesList } from "./SchedulesList";

/**
 * F6-F1 — abas da página Relatórios (`?aba=<id>`). ARQUIVO DE JUNÇÃO a partir da F1: só o coordenador edita; a F2 e a F3
 * entregam, no relatório de cada uma, a linha exata que entra aqui (id, rótulo e o componente da aba). Nenhum item novo no menu
 * (DEC-63): tudo é aba de "Relatórios". A primeira da lista é a que abre quando o endereço não diz qual aba.
 *
 * Exemplo de linha entregue pela F2: `{ id: "meus-relatorios", label: "Meus relatórios", component: ReportBuilder },`
 */
export interface ReportsTab {
  id: string;
  label: string;
  component: ComponentType;
}

export const REPORT_TABS: readonly ReportsTab[] = Object.freeze<ReportsTab[]>([
  { id: "visao-geral", label: "Visão geral", component: ReportsOverview },
  { id: "biblioteca", label: "Biblioteca", component: ReportLibraryTab },
  { id: "meus-relatorios", label: "Meus relatórios", component: ReportBuilder },
  { id: "visoes-salvas", label: "Visões salvas", component: SavedViews },
  { id: "exportacoes", label: "Exportações", component: ExportsList },
  { id: "envios", label: "Envios agendados", component: SchedulesList },
]);
