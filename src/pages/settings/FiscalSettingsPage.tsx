import { useEffect, useState } from "react";
import { useLocation, useSearchParams } from "react-router";

import { Field } from "@/components/ds/Field";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { AccessGate } from "@/features/access/AccessGate";
import { RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { fiscalErrorInfo } from "@/features/fiscal/api";
import { useFiscalModels } from "@/features/fiscal/hooks";
import { AutoIssueSection } from "@/features/fiscal/settings/AutoIssueSection";
import { AutomationSection } from "@/features/fiscal/settings/AutomationSection";
import { CertificateSection } from "@/features/fiscal/settings/CertificateSection";
import { CompanyTaxRulesSection } from "@/features/fiscal/settings/CompanyTaxRulesSection";
import { IcmsBaseSection } from "@/features/fiscal/settings/IcmsBaseSection";
import { EstablishmentsSection } from "@/features/fiscal/settings/EstablishmentsSection";
import { useCertificateView, useSettingsEstablishments } from "@/features/fiscal/settings/hooks";
import { NfceCscSection } from "@/features/fiscal/settings/NfceCscSection";
import { OperationRulesSection } from "@/features/fiscal/settings/OperationRulesSection";
import { ProviderSection } from "@/features/fiscal/settings/ProviderSection";
import { RegimeSection } from "@/features/fiscal/settings/RegimeSection";
import { SetupSteps } from "@/features/fiscal/settings/SetupSteps";
import { FISCAL_SETTINGS_GROUPS, TRANSPORT_SETTINGS_SECTIONS, type FiscalSettingsGroup } from "@/features/fiscal/settings/settings-sections";
import { usePageTitle } from "@/hooks/usePageTitle";

import type { SettingsEstablishment } from "@/features/fiscal/settings/api";

/** Parâmetro da URL que escolhe o estabelecimento (os avisos da lista de notas apontam para ele). */
const ESTABLISHMENT_PARAM = "estabelecimento";

/**
 * F4-I5 — Configurações › Fiscal: passo a passo (dados da empresa e IE → regime → certificado A1 → emissor e ambiente →
 * regras), com o que falta em destaque, e as seções de cada passo. A página só monta; o servidor decide o que cada pessoa
 * pode gravar (ver, editar e aprovar das configurações fiscais). O ambiente de produção só aparece para quem aprova.
 */
export function FiscalSettingsPage() {
  usePageTitle("Configurações fiscais");
  return (
    <div className="space-y-4">
      <PageHeader title="Configurações fiscais" description="O que falta para emitir notas: dados do estabelecimento, regime, certificado digital, emissor e regras." />
      <AccessGate resource="fiscal_setup">
        <FiscalSettingsBody />
      </AccessGate>
    </div>
  );
}

function FiscalSettingsBody() {
  const { can } = useAccess();
  const canFiscal = can("fiscal");
  const establishments = useSettingsEstablishments();
  const [params, setParams] = useSearchParams();
  const location = useLocation();

  const list = establishments.data ?? [];
  const active = list.filter((item) => item.active);
  const requested = params.get(ESTABLISHMENT_PARAM);
  const selected: SettingsEstablishment | null = active.find((item) => item.id === requested) ?? active[0] ?? null;
  const headOffice = active.find((item) => item.isHeadOffice) ?? null;
  const ready = establishments.isSuccess;

  // Link vindo da lista de notas (`#certificado`): depois que as seções existem, leva a pessoa até a certa.
  useEffect(() => {
    if (!ready || !location.hash) return;
    document.getElementById(location.hash.slice(1))?.scrollIntoView?.({ block: "start" });
  }, [ready, location.hash]);

  if (establishments.isPending) return <ScreenState kind="loading" title="Carregando as configurações fiscais…" />;
  if (establishments.isError) {
    const info = fiscalErrorInfo(establishments.error);
    return info.forbidden
      ? <ScreenState kind="forbidden" />
      : <ScreenState kind="error" title="Não foi possível carregar as configurações fiscais" description={info.message} action={{ label: "Tentar de novo", onClick: () => void establishments.refetch() }} />;
  }

  return (
    <div className="space-y-4">
      <SetupSteps establishments={list} establishment={selected} />
      {active.length > 1 && selected ? (
        <div className="max-w-sm">
          <Field label="Estabelecimento a configurar">
            <NativeSelect
              value={selected.id}
              onChange={(event) => setParams((current) => { const copy = new URLSearchParams(current); copy.set(ESTABLISHMENT_PARAM, event.target.value); return copy; }, { replace: true })}
            >
              {active.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </NativeSelect>
          </Field>
        </div>
      ) : null}
      <EstablishmentsSection />
      {selected ? (
        <>
          <RegimeSection key={`regime-${selected.id}`} establishment={selected} />
          <CertificateSection key={`certificado-${selected.id}`} establishment={selected} />
          <ProviderSection key={`emissor-${selected.id}`} establishment={selected} />
          <CscBranch key={`csc-${selected.id}`} establishment={selected} />
        </>
      ) : null}
      <OperationRulesSection />
      <IcmsBaseSection />
      <CompanyTaxRulesSection />
      {selected ? <AutomationSection key={`envio-${selected.id}`} establishment={selected} /> : null}
      {selected ? <AutoIssueSection key={`emissao-automatica-${selected.id}`} establishment={selected} headOffice={headOffice ? { id: headOffice.id, name: headOffice.name } : null} /> : null}
      {selected && !canFiscal ? <BranchesWithoutFiscal establishment={selected} /> : null}
      {selected && canFiscal ? FISCAL_SETTINGS_GROUPS.map((group) => <BranchGroup key={`${group.id}-${selected.id}`} group={group} establishment={selected} />) : null}
    </div>
  );
}

/**
 * F4-M8a — menu enxuto por ramo (DEC-63): as seções de um modelo de ramo (transporte; depois telecom e gás) só aparecem quando o ramo
 * usa o modelo; nos outros fica um aviso com o botão para mostrar. Nada some e nada é consultado até a pessoa pedir.
 */
function BranchGroup({ group, establishment }: { group: FiscalSettingsGroup; establishment: SettingsEstablishment }) {
  const models = useFiscalModels();
  const [forced, setForced] = useState(false);
  const primary: readonly string[] = models.data?.primary ?? [];
  // Se a consulta do ramo falhar, as seções aparecem mesmo assim: não sabemos o ramo, e é melhor mostrar de mais do que esconder.
  const used = models.isError || group.models.some((model) => primary.includes(model));
  if (models.isPending && !forced) return null;
  if (used || forced) return <>{group.sections.map((section) => <div key={section.id}>{section.render(establishment)}</div>)}</>;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">
      <p>{group.note}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => setForced(true)}>{group.showLabel}</Button>
    </div>
  );
}

/**
 * FIX-J2: o ramo, a frota, a NFCom e a NFGás pedem "Notas fiscais: ver". Quem só tem as configurações fiscais lê o motivo uma vez e
 * continua com o RNTRC, que é das configurações.
 */
function BranchesWithoutFiscal({ establishment }: { establishment: SettingsEstablishment }) {
  return (
    <>
      {TRANSPORT_SETTINGS_SECTIONS.filter((section) => section.id === "transportador").map((section) => <div key={section.id}>{section.render(establishment)}</div>)}
      <RestrictedNote what="você não vê as notas fiscais, então a frota, os condutores e os cadastros da NFCom e da NFGás não aparecem" />
    </>
  );
}

/**
 * Menu enxuto por ramo (DEC-63): o CSC da NFC-e só aparece quando o ramo usa NFC-e (ou já há CSC gravado); nos outros ramos
 * fica um aviso com o botão para mostrar. Nada some: a pessoa sempre alcança.
 */
function CscBranch({ establishment }: { establishment: SettingsEstablishment }) {
  // FIX-J2: sem "Notas fiscais: ver" o ramo não é pedido; como na falha da consulta, o CSC aparece.
  const { can } = useAccess();
  const canFiscal = can("fiscal");
  const models = useFiscalModels({ enabled: canFiscal });
  const certificate = useCertificateView(establishment.id);
  const [forced, setForced] = useState(false);
  const primary: readonly string[] = models.data?.primary ?? [];
  // Intencional: se a consulta do ramo falhar (`models.isError`), a seção do CSC aparece mesmo assim. Não sabemos o ramo, e é
  // melhor mostrar de mais do que esconder o CSC de quem precisa dele (nada some quando a consulta falha).
  const usesNfce = !canFiscal || models.isError || primary.includes("nfce");
  const configured = certificate.data?.nfceCsc != null;
  if (canFiscal && models.isPending && !forced) return null;
  if (usesNfce || configured || forced) return <NfceCscSection establishment={establishment} />;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">
      <p>O seu ramo não usa NFC-e (nota do consumidor no balcão), então o CSC fica guardado aqui.</p>
      <Button type="button" size="sm" variant="outline" onClick={() => setForced(true)}>Mostrar o CSC da NFC-e</Button>
    </div>
  );
}

export default FiscalSettingsPage;
