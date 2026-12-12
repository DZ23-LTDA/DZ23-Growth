/**
 * F4-M8a (junção do adendo DEC-69): seções das Configurações fiscais que só um ramo usa (DEC-63, menu enxuto por ramo). Cada tarefa
 * de tela de modelo acrescenta UMA linha em {@link FISCAL_SETTINGS_GROUPS} (M8a: transporte; M8b: NFCom e NFGás).
 *
 * Um grupo aparece aberto quando o ramo da empresa usa algum dos modelos dele (ou quando o servidor não disse o ramo); nos demais
 * ramos fica um aviso com o botão para mostrar. Nada some: a pessoa sempre alcança, e nada é consultado até ela pedir.
 */
import { createElement, type ReactNode } from "react";

import type { FiscalDocumentModel } from "../../../../backend/shared/src/fiscal-document-models";

import { GasUnitsSection } from "./gas/GasUnitsSection";
import { NfcomProfilesSection } from "./telecom/NfcomProfilesSection";
import { NfcomSubscribersSection } from "./telecom/NfcomSubscribersSection";
import { CarrierSection } from "./transport/CarrierSection";
import { DriversSection } from "./transport/DriversSection";
import { VehiclesSection } from "./transport/VehiclesSection";
import type { SectionEstablishment } from "./shared";

export interface FiscalSettingsSectionDef {
  /** Âncora da seção (a mesma do `id` da seção na página). */
  id: string;
  title: string;
  render: (establishment: SectionEstablishment) => ReactNode;
}

export interface FiscalSettingsGroup {
  id: string;
  /** Modelos do ramo que usam o grupo. */
  models: readonly FiscalDocumentModel[];
  /** Frase do aviso nos ramos que não usam o grupo e texto do botão que mostra as seções. */
  note: string;
  showLabel: string;
  sections: readonly FiscalSettingsSectionDef[];
}

export const TRANSPORT_SETTINGS_SECTIONS: readonly FiscalSettingsSectionDef[] = [
  { id: "transportador", title: "Transportador (RNTRC)", render: (establishment) => createElement(CarrierSection, { establishment }) },
  { id: "veiculos", title: "Veículos", render: (establishment) => createElement(VehiclesSection, { establishment }) },
  { id: "condutores", title: "Condutores", render: () => createElement(DriversSection) },
];

/** F4-M8b: NFCom — perfil dos serviços (cClass) e assinantes dos contratos. */
export const TELECOM_SETTINGS_SECTIONS: readonly FiscalSettingsSectionDef[] = [
  { id: "perfis-nfcom", title: "NFCom — perfil dos serviços", render: () => createElement(NfcomProfilesSection) },
  { id: "assinantes-nfcom", title: "NFCom — assinantes dos contratos", render: () => createElement(NfcomSubscribersSection) },
];

/** F4-M8b: NFGás — unidade consumidora e medidor de cada contrato. */
export const GAS_SETTINGS_SECTIONS: readonly FiscalSettingsSectionDef[] = [
  { id: "unidades-gas", title: "NFGás — unidades consumidoras e medidores", render: () => createElement(GasUnitsSection) },
];

export const FISCAL_SETTINGS_GROUPS: readonly FiscalSettingsGroup[] = [
  {
    id: "transporte",
    models: ["cte", "cteos", "cte_simplificado", "mdfe"],
    note: "O seu ramo não usa CT-e nem MDF-e (transporte), então a frota e o RNTRC ficam guardados aqui.",
    showLabel: "Mostrar a frota e o RNTRC",
    sections: TRANSPORT_SETTINGS_SECTIONS,
  },
  {
    id: "telecom",
    models: ["nfcom"],
    note: "O seu ramo não usa NFCom (comunicação), então o perfil dos serviços e os assinantes ficam guardados aqui.",
    showLabel: "Mostrar o cadastro da NFCom",
    sections: TELECOM_SETTINGS_SECTIONS,
  },
  {
    id: "gas",
    models: ["nfgas"],
    note: "O seu ramo não usa NFGás (gás canalizado), então as unidades consumidoras e os medidores ficam guardados aqui.",
    showLabel: "Mostrar o cadastro da NFGás",
    sections: GAS_SETTINGS_SECTIONS,
  },
];
