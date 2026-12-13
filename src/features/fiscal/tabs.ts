/**
 * F4-I1: abas de "Notas fiscais" por ramo (DEC-63, REQ-F4-115). O ramo muda a ORDEM e o destaque: as abas principais
 * são as que o servidor devolve em `primary` (`GET /api/fiscal/v2/models`); todo outro modelo com emissor fica em
 * "Mais tipos". Nada some, e modelo sem motor (NF3e, NFAg, BP-e, GTV-e) nunca é anunciado (REQ-F4-114).
 */
import { createElement, type ReactNode } from "react";

import type { AccessAction, AccessResource } from "@/features/access/useAccess";

import { FISCAL_DOCUMENT_MODELS, FISCAL_MODEL_INFO, hasEngine, modelsForBranch, type FiscalDocumentModel } from "../../../backend/shared/src/fiscal-document-models";

import type { FiscalModelsInfo } from "./api";
import { DcePanel } from "./dce/DcePanel";
import { GasPanel } from "./gas/GasPanel";
import { ReceivedList } from "./received/ReceivedList";
import { ReformaTab } from "./reforma/ReformaTab";
import { NfcomPanel } from "./telecom/NfcomPanel";
import { isTransportModel } from "./transport/api";
import { ManifestsList } from "./transport/ManifestsList";
import { TransportServicesList } from "./transport/TransportServicesList";

export const ALL_TAB_ID = "todas";

/** Nomes das abas que o plano define; os demais modelos usam o rótulo do catálogo (CT-e, MDF-e, NFCom…). */
const TAB_LABELS: Partial<Record<FiscalDocumentModel, string>> = {
  nfe: "Produto (NF-e)",
  nfce: "Consumidor (NFC-e)",
  nfse: "Serviço (NFS-e)",
  // F4-M8a: o transporte tem a prestação e o manifesto como operações de origem, logo acima das notas emitidas.
  cte: "Transporte (CT-e)",
  cteos: "Transporte (CT-e OS)",
  mdfe: "Manifestos (MDF-e)",
  // F4-M8b: NFCom e NFGas são abas do ramo (telecom e gás canalizado); a DC-e nunca é aba: fica em "Mais tipos".
  nfcom: "Comunicação (NFCom)",
  nfgas: "Gás (NFGas)",
};

/**
 * F4-M8a/M8b: o que a aba (ou o item de "Mais tipos") do modelo mostra ANTES da lista de notas emitidas. Têm painel: o transporte
 * (prestações para o CT-e, CT-e OS e CT-e Simplificado; manifestos para o MDF-e), a NFCom (ciclos do contrato), a NFGas (unidades,
 * leituras e ciclos) e a DC-e (declarações de conteúdo). Os demais modelos seguem só com a lista.
 */
export function modelPanel(model: FiscalDocumentModel): ReactNode {
  if (isTransportModel(model)) return createElement(TransportServicesList, { model });
  if (model === "mdfe") return createElement(ManifestsList);
  if (model === "nfcom") return createElement(NfcomPanel);
  if (model === "nfgas") return createElement(GasPanel);
  if (model === "dce") return createElement(DcePanel);
  return null;
}

export const modelLabel = (model: FiscalDocumentModel): string => FISCAL_MODEL_INFO[model].label;

/** Aba que outras tarefas acrescentam por uma linha em {@link FISCAL_EXTRA_TABS} (Recebidas na I4, Reforma na I6). */
export interface FiscalExtraTab {
  id: string;
  label: string;
  /** O mesmo acesso que a aba exige; sem ele, ela não aparece. */
  access: { resource: AccessResource; action: AccessAction };
  render: () => ReactNode;
}

/** Junção: cada tarefa de tela acrescenta UMA linha aqui. */
export const FISCAL_EXTRA_TABS: readonly FiscalExtraTab[] = [
  { id: "recebidas", label: "Recebidas", access: { resource: "fiscal_received", action: "view" }, render: () => createElement(ReceivedList) },
  { id: "reforma", label: "Reforma Tributária", access: { resource: "fiscal", action: "view" }, render: () => createElement(ReformaTab) },
];

/**
 * F4-SRV-TELAS: modelos que a mesma aba cobre. "Serviço (NFS-e)" mostra a NFS-e municipal E a Nacional (a pessoa não precisa
 * saber qual modelo a prefeitura usa); o servidor filtra pelos dois (`types`).
 */
const SERVICE_MODELS: readonly FiscalDocumentModel[] = ["nfse", "nfse_nacional"];

export type FiscalTab =
  | { id: string; kind: "model"; label: string; model: FiscalDocumentModel; models: FiscalDocumentModel[] }
  | { id: typeof ALL_TAB_ID; kind: "all"; label: string }
  | { id: string; kind: "extra"; label: string; extra: FiscalExtraTab };

export interface FiscalMoreType {
  model: FiscalDocumentModel;
  label: string;
}

export interface FiscalTabs {
  tabs: FiscalTab[];
  more: FiscalMoreType[];
}

/**
 * Abas e "Mais tipos" da empresa. Sem a resposta do servidor (modelos fora do ar), vale o padrão do ramo não definido:
 * nunca um conjunto menor (DEC-63).
 */
export function buildFiscalTabs(
  models: Pick<FiscalModelsInfo, "primary" | "more"> | null,
  can: (resource: AccessResource, action: AccessAction) => boolean,
  extras: readonly FiscalExtraTab[] = FISCAL_EXTRA_TABS,
  /** F4-M8a: `hasVehicles` — a empresa tem veículo cadastrado; só então o MDF-e de carga própria ganha aba (senão fica em "Mais tipos"). */
  options: { hasVehicles?: boolean } = {},
): FiscalTabs {
  // F4-J2: quem não vê as notas EMITIDAS (o comprador, que só manifesta as recebidas) fica só com as abas extras que pode ver.
  if (!can("fiscal", "view")) {
    return { tabs: extras.filter((extra) => can(extra.access.resource, extra.access.action)).map((extra) => ({ id: extra.id, kind: "extra" as const, label: extra.label, extra })), more: [] };
  }
  const layout = models ?? modelsForBranch(null, null);
  const primary = layout.primary.filter(hasEngine);
  const tabs: FiscalTab[] = [];
  for (const model of primary) {
    if (SERVICE_MODELS.includes(model)) {
      if (tabs.some((tab) => tab.kind === "model" && tab.models.length > 1)) continue;
      tabs.push({ id: "nfse", kind: "model", label: TAB_LABELS.nfse!, model: "nfse", models: [...SERVICE_MODELS] });
      continue;
    }
    tabs.push({ id: model, kind: "model", label: TAB_LABELS[model] ?? modelLabel(model), model, models: [model] });
  }
  // DEC-63: comércio e indústria só veem o MDF-e em destaque quando têm veículo cadastrado (carga própria); sem veículo, "Mais tipos".
  if (options.hasVehicles && hasEngine("mdfe") && !tabs.some((tab) => tab.kind === "model" && tab.model === "mdfe")) {
    tabs.push({ id: "mdfe", kind: "model", label: TAB_LABELS.mdfe!, model: "mdfe", models: ["mdfe"] });
  }
  tabs.push({ id: ALL_TAB_ID, kind: "all", label: "Todas" });
  for (const extra of extras) {
    if (can(extra.access.resource, extra.access.action)) tabs.push({ id: extra.id, kind: "extra", label: extra.label, extra });
  }
  // "Mais tipos": os que o servidor põe em `more` primeiro, depois todo outro modelo com emissor, na ordem do catálogo.
  const listed = new Set<FiscalDocumentModel>(tabs.flatMap((tab) => (tab.kind === "model" ? tab.models : [])));
  const ordered = [...layout.more, ...FISCAL_DOCUMENT_MODELS].filter(hasEngine);
  const more: FiscalMoreType[] = [];
  for (const model of ordered) {
    if (listed.has(model)) continue;
    listed.add(model);
    more.push({ model, label: modelLabel(model) });
  }
  return { tabs, more };
}
