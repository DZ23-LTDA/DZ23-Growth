import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CnpjLookupField } from "@/components/forms/CnpjLookupField";
import type { CnpjLookupStatus } from "@/services/hooks/useCnpjLookup";
import { CepLookupField } from "@/components/forms/CepLookupField";
import { PageHeader } from "@/components/ds/PageHeader";
import { PasskeyInvite } from "@/components/auth/PasskeyInvite";
import { passkeySupported } from "@/services/auth/passkey-errors";
import { AppLogo } from "@/components/layout/AppLogo";
import { BranchPreview } from "@/features/branch/BranchPreview";
import { BRANCH_LABELS } from "@/app/modules/branch-profiles";
import { runtime } from "@/config/runtime";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useTenant } from "@/hooks/useTenant";
import { useAuthStore } from "@/stores/authStore";
import {
  CompanySettingsApiClient,
  type BranchSource,
  type BusinessBranch,
  type BusinessSubtype,
  type CompanySettingsPatch,
} from "@/services/company-settings.service";
import {
  OperationalOnboardingApiClient,
  type BusinessTypeId,
  type OperationalOnboardingPayload,
} from "@/services/operational-onboarding.service";
import { AdditionalCompanyApiClient, type AdditionalCompanyPayload } from "@/services/additional-company.service";
import type { CnpjLookupResult, CnpjTaxRegimeHint } from "@/types/publicApis";
import { BRANCH_SUBTYPES } from "../../backend/shared/src/business-branch";
import { formatCnpj, normalizeCnpj } from "../../backend/shared/src/cnpj";

/**
 * Primeiro uso (F1-F1): CNPJ → ramo sugerido pelo CNAE (com motivo e prévia) → pronto.
 *
 * Risco 4 do plano: a base pública pode não conhecer o CNPJ (alfanumérico novo, recém-aberto),
 * mostrar a empresa baixada, estar fora do ar ou lenta. Nada disso trava o cadastro: a consulta
 * é só uma ajuda, todos os campos seguem editáveis, o botão "Continuar" nunca espera a consulta e,
 * sem sugestão, o ramo é escolhido na mão com a mesma prévia. O ramo só muda ordem e destaque
 * (DEC-63): nada é desligado e dá para trocar depois em Configurações.
 *
 * F2-H1 (`?modo=nova-empresa`): o mesmo cadastro cria OUTRA empresa no mesmo login
 * (`POST /api/companies/additional`, que já grava configurações e plano operacional dela), troca a
 * sessão para ela (`switchTenant`) e termina no Início dela. Nada da empresa atual é alterado.
 */

const STEPS = ["Sua empresa", "Seu ramo", "Pronto"] as const;
type StepIndex = 0 | 1 | 2;

interface BranchOption {
  id: BusinessBranch;
  description: string;
}

const BRANCH_OPTIONS: readonly BranchOption[] = [
  { id: "comercio", description: "Vende produtos: loja, mercado, distribuidora ou loja virtual." },
  { id: "servicos", description: "Atende clientes: escritório, oficina, consultoria, obras." },
  { id: "industria", description: "Fabrica o que vende." },
  { id: "misto", description: "Vende produtos e também presta serviços (ex.: lanchonete, assistência com peças)." },
];

/**
 * Textos de cada subtipo. QUAIS subtipos cada ramo tem vem de `BRANCH_SUBTYPES` (backend/shared,
 * a mesma tabela da validação do servidor; F1-FIX3 item 8); aqui ficam só o nome e a explicação.
 */
const SUBTYPE_TEXTS: Readonly<Record<BusinessSubtype, { label: string; description: string }>> = {
  varejo: { label: "Loja / varejo", description: "Vende direto ao consumidor." },
  atacado: { label: "Atacado / distribuidora", description: "Vende para outras empresas." },
  alimentacao_varejo: { label: "Minimercado", description: "Mercearia, padaria, açougue, hortifrúti." },
  loja_virtual: { label: "Loja virtual", description: "Vende pela internet ou fora de loja." },
  servicos_profissionais: { label: "Serviços profissionais", description: "Escritório, consultoria, tecnologia, contabilidade." },
  assistencia_tecnica: { label: "Assistência técnica", description: "Oficina, conserto e manutenção." },
  obras_instalacoes: { label: "Obras e instalações", description: "Construção, reforma, elétrica, hidráulica." },
  servicos_gerais: { label: "Outros serviços", description: "Limpeza, eventos, educação e outros." },
  // F4-M7: subtipos fiscais. Só mudam quais modelos de nota ficam à vista em "Notas fiscais"; o menu é o do ramo.
  transporte_carga: { label: "Transporte de carga", description: "Transportadora: frete, entregas e cargas (CT-e e MDF-e)." },
  transporte_passageiros: { label: "Transporte de passageiros", description: "Ônibus, fretamento e excursões." },
  telecom: { label: "Telecomunicações", description: "Internet, telefonia e TV por assinatura." },
  fabricacao_leve: { label: "Fabricação", description: "Produz e vende o que fabrica." },
  gas_canalizado: { label: "Gás canalizado", description: "Produz ou distribui gás por rede." },
};

function subtypeOptionsOf(branch: BusinessBranch): Array<{ id: BusinessSubtype; label: string; description: string }> {
  return BRANCH_SUBTYPES[branch].map((id) => ({ id, ...SUBTYPE_TEXTS[id] }));
}

const SUBTYPE_LABELS = new Map<BusinessSubtype, string>(
  Object.entries(SUBTYPE_TEXTS).map(([id, text]) => [id as BusinessSubtype, text.label]),
);

/** `businessType` do plano operacional que sai do ramo (contrato de /api/onboarding/operational/*). */
function businessTypeOf(branch: BusinessBranch): BusinessTypeId {
  if (branch === "servicos") return "servicos";
  if (branch === "misto") return "servicos_e_comercio";
  return "comercio";
}

const TAX_REGIME_TEXT: Record<Exclude<CnpjTaxRegimeHint, null>, string> = {
  mei: "Regime sugerido: MEI — confirme com seu contador",
  simples: "Regime sugerido: Simples Nacional — confirme com seu contador",
  nao_optante: "Regime sugerido: fora do Simples (Lucro Presumido ou Real) — confirme com seu contador",
};

/** Chave de repetição do cadastro de empresa nova: uma por tela, a mesma em toda nova tentativa. */
function newCompanyIdempotencyKey(): string {
  const random = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `nova-empresa-${random}`;
}

/** Horário padrão enviado ao plano operacional; o dono ajusta depois em Configurações. */
const DEFAULT_HOURS = "Seg-Sex 09h-18h";

interface BranchChoice {
  branch: BusinessBranch;
  subtype: BusinessSubtype | null;
  source: BranchSource;
}

interface CompanyForm {
  cnpj: string;
  legalName: string;
  name: string;
  phone: string;
  cep: string;
  address: string;
}

interface Place {
  city?: string;
  state?: string;
  cityIbge?: string;
}

/** Andamento da consulta de um CNPJ (14 posições, normalizado), vindo de `onStatusChange`. */
interface LookupSnapshot {
  cnpj: string;
  status: CnpjLookupStatus;
  message: string | null;
}

function branchTitle(branch: BusinessBranch, subtype: BusinessSubtype | null): string {
  const subtypeLabel = subtype ? SUBTYPE_LABELS.get(subtype) : undefined;
  return subtypeLabel ? `${BRANCH_LABELS[branch]} · ${subtypeLabel}` : BRANCH_LABELS[branch];
}

/** "4712100" → "4712-1/00"; outros formatos voltam como vieram. */
function formatCnaeCode(code: string): string {
  const digits = code.replace(/\D/g, "");
  if (digits.length !== 7) return code;
  return `${digits.slice(0, 4)}-${digits.slice(4, 5)}/${digits.slice(5)}`;
}

function formatCompanyAddress(data: CnpjLookupResult): string {
  const street = [data.logradouro, data.numero].filter(Boolean).join(", ");
  return [street, data.complemento, data.bairro, data.municipio, data.uf].filter(Boolean).join(" · ");
}

function clip(value: string, max: number): string {
  return value.trim().slice(0, max);
}

export function OnboardingPage() {
  const [searchParams] = useSearchParams();
  const newCompanyMode = searchParams.get("modo") === "nova-empresa";
  usePageTitle(newCompanyMode ? "Adicionar empresa" : "Configuração inicial");
  const navigate = useNavigate();
  const [inviteAccessKey, setInviteAccessKey] = useState(false);
  const queryClient = useQueryClient();
  const { tenant, switchTenant } = useTenant();
  const idempotencyKeyRef = useRef<string>(newCompanyIdempotencyKey());
  const onboardingRequired = useAuthStore((state) => state.onboardingRequired);
  const setOnboardingState = useAuthStore((state) => state.setOnboardingState);

  const [step, setStep] = useState<StepIndex>(0);
  const [noCnpj, setNoCnpj] = useState(false);
  const [company, setCompany] = useState<CompanyForm>({
    cnpj: "",
    legalName: "",
    // Empresa nova: o nome da empresa atual não serve.
    name: newCompanyMode ? "" : tenant.company.name ?? "",
    phone: "",
    cep: "",
    address: "",
  });
  const [place, setPlace] = useState<Place>({});
  const [lookup, setLookup] = useState<CnpjLookupResult | null>(null);
  const [branchMode, setBranchMode] = useState<"suggested" | "manual">("manual");
  const [manualBranch, setManualBranch] = useState<BusinessBranch | null>(null);
  const [manualSubtype, setManualSubtype] = useState<BusinessSubtype | null>(null);
  const [choice, setChoice] = useState<BranchChoice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const firstRender = useRef(true);
  const ids = {
    noCnpj: useId(),
    cnpj: useId(),
    legalName: useId(),
    name: useId(),
    phone: useId(),
    cep: useId(),
    address: useId(),
    stepHeading: useId(),
    suggestion: useId(),
    branchLegend: useId(),
    subtypeLegend: useId(),
  };

  const normalizedCnpj = noCnpj ? null : normalizeCnpj(company.cnpj);
  const lookupForCnpj = lookup && normalizedCnpj && normalizeCnpj(lookup.cnpj) === normalizedCnpj ? lookup : null;
  const suggestion = lookupForCnpj?.branchSuggestion ?? null;

  // F1-FIX3 item 9: o `CnpjLookupField` avisa o andamento por `onStatusChange` (consultando, achou,
  // falhou) e a tela mostra, não só num aviso que some. O andamento fica preso ao CNPJ consultado:
  // trocar o CNPJ no campo some com a mensagem da consulta anterior.
  const [lookupSnapshot, setLookupSnapshot] = useState<LookupSnapshot | null>(null);
  const cnpjRef = useRef<string | null>(normalizedCnpj);
  cnpjRef.current = normalizedCnpj;
  const lookupState = normalizedCnpj && lookupSnapshot?.cnpj === normalizedCnpj ? lookupSnapshot : undefined;

  function handleLookupStatus(status: CnpjLookupStatus, lookupError?: Error) {
    const cnpj = cnpjRef.current;
    if (!cnpj) return;
    setLookupSnapshot({ cnpj, status, message: lookupError?.message ?? null });
  }

  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    headingRef.current?.focus();
  }, [step]);

  function goTo(next: StepIndex) {
    setError(null);
    setStep(next);
  }

  function handleResolved(data: CnpjLookupResult) {
    setLookup(data);
    setCompany((current) => ({
      ...current,
      legalName: data.razaoSocial || current.legalName,
      name: data.nomeFantasia || data.razaoSocial || current.name,
      phone: data.telefone || current.phone,
      cep: data.cep?.replace(/\D/g, "") || current.cep,
      address: formatCompanyAddress(data) || current.address,
    }));
    setPlace((current) => ({
      city: data.municipio || current.city,
      state: data.uf || current.state,
      cityIbge: data.codigoMunicipioIbge || current.cityIbge,
    }));
  }

  function submitCompany() {
    if (company.name.trim().length < 2) {
      setError("Informe o nome da empresa (pelo menos 2 letras) para continuar.");
      return;
    }
    if (!noCnpj) {
      if (!company.cnpj.trim()) {
        setError("Informe o CNPJ ou marque \"Ainda não tenho CNPJ / sou pessoa física\".");
        return;
      }
      if (!normalizedCnpj) {
        setError("CNPJ inválido. Confira os 14 caracteres e os dois dígitos finais.");
        return;
      }
    }
    setBranchMode(suggestion ? "suggested" : "manual");
    goTo(1);
  }

  function confirmSuggestion() {
    if (!suggestion) return;
    setChoice({ branch: suggestion.branch, subtype: suggestion.subtype, source: "cnae" });
    goTo(2);
  }

  function submitManualBranch() {
    if (!manualBranch) {
      setError("Escolha o ramo da empresa para continuar. Dá para trocar depois em Configurações.");
      return;
    }
    setChoice({ branch: manualBranch, subtype: manualSubtype, source: "manual" });
    goTo(2);
  }

  function selectBranch(branch: BusinessBranch) {
    setManualBranch(branch);
    setManualSubtype(null);
    setError(null);
  }

  function buildSettingsPatch(selected: BranchChoice): CompanySettingsPatch {
    const patch: CompanySettingsPatch = {
      businessBranch: selected.branch,
      businessSubtype: selected.subtype,
      branchSource: selected.source,
    };
    if (normalizedCnpj) {
      patch.cnpj = formatCnpj(normalizedCnpj);
      if (company.legalName.trim()) patch.legalName = clip(company.legalName, 240);
      patch.tradeName = clip(company.name, 240);
    }
    if (lookupForCnpj) {
      if (lookupForCnpj.cnaePrimary?.code) patch.cnae = clip(lookupForCnpj.cnaePrimary.code, 240);
      if (lookupForCnpj.legalNature) patch.legalNature = clip(lookupForCnpj.legalNature, 240);
      if (lookupForCnpj.situacao) patch.registrationStatus = clip(lookupForCnpj.situacao, 240);
    }
    if (company.phone.trim()) patch.phone = clip(company.phone, 240);
    if (company.address.trim()) patch.address = clip(company.address, 500);
    const cepDigits = company.cep.replace(/\D/g, "");
    if (cepDigits.length === 8) patch.postalCode = cepDigits;
    if (place.city) patch.city = clip(place.city, 240);
    if (place.state) patch.state = clip(place.state, 240);
    if (place.cityIbge && /^\d{7}$/.test(place.cityIbge)) patch.municipalityCode = place.cityIbge;
    return patch;
  }

  function buildOperationalPayload(selected: BranchChoice): OperationalOnboardingPayload {
    // O cadastro novo não pergunta canais, cobrança nem atendimento: viram missões do Início (F2).
    // Por isso vai o mínimo que não liga nada sozinho (sem canal, sem Sofia).
    return {
      companyName: clip(company.name, 160),
      businessType: businessTypeOf(selected.branch),
      settings: {
        ...(normalizedCnpj ? { cnpj: formatCnpj(normalizedCnpj) } : {}),
        segment: BRANCH_LABELS[selected.branch],
        ...(company.phone.trim() ? { phone: clip(company.phone, 40) } : {}),
        ...(company.address.trim() ? { address: clip(company.address, 500) } : {}),
        businessHours: DEFAULT_HOURS,
      },
      requestedModules: [],
      wantsSofia: false,
      offeringDescription: "",
      teamSize: "solo",
      channels: [],
      billingMethods: [],
      attendance: "humano",
      hours: DEFAULT_HOURS,
    };
  }

  function buildAdditionalCompanyPayload(selected: BranchChoice): AdditionalCompanyPayload {
    const patch = buildSettingsPatch(selected);
    const tradeName = clip(company.name, 240);
    const legalName = company.legalName.trim() ? clip(company.legalName, 240) : tradeName;
    const payload: AdditionalCompanyPayload = {
      legalName,
      ...(legalName !== tradeName ? { tradeName } : {}),
      businessBranch: selected.branch,
      ...(selected.subtype ? { businessSubtype: selected.subtype } : {}),
      branchSource: selected.source,
      idempotencyKey: idempotencyKeyRef.current,
    };
    for (const key of ["cnpj", "phone", "address", "postalCode", "city", "state", "municipalityCode", "cnae", "legalNature", "registrationStatus"] as const) {
      const value = patch[key];
      if (typeof value === "string" && value) payload[key] = value;
    }
    return payload;
  }

  async function createNewCompany(selected: BranchChoice) {
    if (!runtime.USE_REST_API) {
      setError("Adicionar empresa precisa de conexão com o DZ23. Confira a conexão e tente de novo.");
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    let companyId: string;
    try {
      ({ companyId } = await AdditionalCompanyApiClient.create(buildAdditionalCompanyPayload(selected)));
    } catch (failure) {
      const reason = failure instanceof Error && failure.message.trim() ? failure.message.trim() : "Tente de novo; se continuar, confira a conexão.";
      setError(`Não foi possível criar a empresa. ${reason}`);
      savingRef.current = false;
      setSaving(false);
      return;
    }
    try {
      // A troca reemite a sessão na empresa nova e leva ao Início dela (TenantProvider).
      await switchTenant(companyId);
      toast.success("Empresa criada", { description: "Você já está nela. O Início mostra os primeiros passos para o ramo." });
    } catch {
      setError("A empresa foi criada, mas não deu para entrar nela agora. Escolha-a no seletor de empresas, no topo da tela.");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function finish() {
    if (savingRef.current || !choice) return;
    if (newCompanyMode) {
      await createNewCompany(choice);
      return;
    }
    const companyId = tenant.company.id;
    if (!companyId) {
      setError("Não foi possível identificar a empresa ativa. Entre de novo e tente outra vez.");
      return;
    }
    if (!runtime.USE_REST_API) {
      setError("O cadastro precisa de conexão com o DZ23 para salvar. Confira a conexão e tente de novo.");
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      // 1) Ramo e dados da empresa (A4). 2) Plano operacional de sempre: plano → revisão → conclusão.
      await CompanySettingsApiClient.update(companyId, buildSettingsPatch(choice));
      const payload = buildOperationalPayload(choice);
      const plan = await OperationalOnboardingApiClient.plan(payload);
      const reviewed = { ...payload, deploymentPlanId: plan.id };
      await OperationalOnboardingApiClient.review(reviewed);
      const completion = await OperationalOnboardingApiClient.complete(reviewed);
      setOnboardingState({ onboardingRequired: completion.onboardingRequired, nextRoute: completion.nextRoute });
      await queryClient.invalidateQueries({ queryKey: ["company-settings", companyId] });
      toast.success("Cadastro concluído", { description: "Seu Início já mostra os primeiros passos para o seu ramo." });
      // Só no primeiro acesso: quem já tinha conta e revê a configuração não recebe o convite.
      if (onboardingRequired && passkeySupported()) setInviteAccessKey(true);
      else navigate("/dashboard");
    } catch {
      setError("Não foi possível salvar o cadastro. Tente de novo; se continuar, confira a conexão.");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  if (inviteAccessKey) {
    return (
      <main id="conteudo" className="min-h-screen bg-muted/40 px-4 py-6 sm:p-6">
        <PasskeyInvite email={useAuthStore.getState().user?.email ?? ""} onDone={() => navigate("/dashboard")} />
      </main>
    );
  }

  const stepTitle = STEPS[step];

  return (
    // F1-I2: tela avulsa (fora do shell) também tem o marco principal da página.
    <main id="conteudo" className="min-h-screen bg-muted/40 px-4 py-6 sm:p-6">
      <div className="mx-auto max-w-3xl">
        <div className="mb-4 flex items-center justify-between gap-3">
          <AppLogo variant="full" size={32} />
          {newCompanyMode ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => navigate("/dashboard")}>
              Cancelar
            </Button>
          ) : !onboardingRequired ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => navigate("/dashboard")}>
              Pular configuração
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">Configuração obrigatória do primeiro acesso</span>
          )}
        </div>

        <PageHeader
          title={newCompanyMode ? "Adicionar empresa" : "Configuração inicial"}
          description={newCompanyMode
            ? "Outra empresa no mesmo login, em três passos. Você vira o dono dela e entra nela no fim."
            : "Três passos rápidos. Tudo pode ser mudado depois em Configurações."}
        />

        <ol aria-label="Etapas do cadastro" className="mb-4 grid grid-cols-3 gap-2 text-xs text-muted-foreground">
          {STEPS.map((label, index) => (
            <li
              key={label}
              aria-current={index === step ? "step" : undefined}
              className={`rounded-full border px-2 py-1 text-center ${index === step ? "border-primary bg-primary/10 font-semibold text-foreground" : ""}`}
            >
              {index + 1}. {label}
            </li>
          ))}
        </ol>

        <section aria-labelledby={ids.stepHeading} className="space-y-4 rounded-lg border border-border bg-background p-4 sm:p-6">
          <h2 id={ids.stepHeading} ref={headingRef} tabIndex={-1} className="text-lg font-semibold text-foreground">
            {stepTitle}
          </h2>

          {step === 0 ? (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Com o CNPJ, buscamos os dados na base pública e sugerimos o seu ramo. Os dados encontrados continuam editáveis.
              </p>

              <div className="flex items-center gap-2">
                <input
                  id={ids.noCnpj}
                  type="checkbox"
                  className="h-4 w-4 accent-primary"
                  checked={noCnpj}
                  onChange={(event) => {
                    setNoCnpj(event.target.checked);
                    setError(null);
                  }}
                />
                {/* F1-I3: rótulo alto o bastante para o toque (alvo ≥ 24 px junto com a caixa). */}
                <Label htmlFor={ids.noCnpj} className="py-2">Ainda não tenho CNPJ / sou pessoa física</Label>
              </div>

              {!noCnpj ? (
                <>
                  <Field id={ids.cnpj} label="CNPJ">
                    <CnpjLookupField
                      id={ids.cnpj}
                      value={company.cnpj}
                      onChange={(cnpj) => setCompany((current) => ({ ...current, cnpj }))}
                      onResolved={handleResolved}
                      onStatusChange={handleLookupStatus}
                    />
                  </Field>
                  <div
                    role="status"
                    aria-label="Situação da consulta do CNPJ"
                    aria-live="polite"
                    className="text-sm"
                  >
                    <LookupStatus state={lookupState} result={lookupForCnpj} />
                  </div>
                  <Field id={ids.legalName} label="Razão social">
                    <Input
                      id={ids.legalName}
                      value={company.legalName}
                      onChange={(event) => setCompany((current) => ({ ...current, legalName: event.target.value }))}
                    />
                  </Field>
                </>
              ) : null}

              <Field id={ids.name} label="Nome da empresa *" hint={noCnpj ? "Pode ser o seu nome ou o nome do seu negócio." : "Como os clientes conhecem a empresa (nome fantasia)."}>
                <Input
                  id={ids.name}
                  value={company.name}
                  aria-required="true"
                  onChange={(event) => setCompany((current) => ({ ...current, name: event.target.value }))}
                />
              </Field>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field id={ids.phone} label="Telefone">
                  <Input
                    id={ids.phone}
                    type="tel"
                    value={company.phone}
                    onChange={(event) => setCompany((current) => ({ ...current, phone: event.target.value }))}
                  />
                </Field>
                <Field id={ids.cep} label="CEP">
                  <CepLookupField
                    id={ids.cep}
                    value={company.cep}
                    onChange={(cep) => setCompany((current) => ({ ...current, cep }))}
                    onResolved={(data) => {
                      setCompany((current) => ({
                        ...current,
                        cep: data.cep,
                        address: [data.street, data.neighborhood, data.city, data.state].filter(Boolean).join(", "),
                      }));
                      setPlace({ city: data.city, state: data.state, cityIbge: data.ibgeCode });
                    }}
                  />
                </Field>
              </div>

              <Field id={ids.address} label="Endereço">
                <Input
                  id={ids.address}
                  value={company.address}
                  placeholder="Preenchido pelo CNPJ ou pelo CEP"
                  onChange={(event) => setCompany((current) => ({ ...current, address: event.target.value }))}
                />
              </Field>

              {lookupForCnpj ? <CompanyFacts result={lookupForCnpj} /> : null}
            </div>
          ) : null}

          {step === 1 ? (
            <div className="space-y-4">
              {branchMode === "suggested" && suggestion ? (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <section aria-labelledby={ids.suggestion} className="space-y-3 rounded-lg border border-primary/40 bg-primary/5 p-4 text-sm">
                    <h3 id={ids.suggestion} className="text-base font-semibold text-foreground">Sugestão para a sua empresa</h3>
                    <p className="text-foreground">
                      Sugerimos <strong>{branchTitle(suggestion.branch, suggestion.subtype)}</strong>
                      {lookupForCnpj?.cnaePrimary?.code ? ` porque o CNAE principal é ${formatCnaeCode(lookupForCnpj.cnaePrimary.code)}.` : "."}
                    </p>
                    <p className="text-muted-foreground">Motivo: {suggestion.reason}</p>
                    <div className="flex flex-wrap gap-2">
                      <Button type="button" onClick={confirmSuggestion}>Confirmar</Button>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => {
                          setBranchMode("manual");
                          setError(null);
                        }}
                      >
                        Escolher outro ramo
                      </Button>
                    </div>
                  </section>
                  <BranchPreview current={null} next={suggestion.branch} />
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div className="space-y-4">
                    <p className="text-sm text-muted-foreground">
                      {noCnpj
                        ? "Escolha o ramo que mais parece com a sua empresa. Dá para mudar depois em Configurações."
                        : suggestion
                          ? "Escolha o ramo que mais parece com a sua empresa. Dá para mudar depois em Configurações."
                          : "Não conseguimos sugerir um ramo pelo CNPJ. Escolha o ramo que mais parece com a sua empresa — dá para mudar depois em Configurações."}
                    </p>
                    <fieldset className="space-y-2">
                      <legend id={ids.branchLegend} className="mb-2 text-sm font-medium text-foreground">Ramo</legend>
                      {BRANCH_OPTIONS.map((option) => (
                        <ChoiceRadio
                          key={option.id}
                          name="business-branch"
                          value={option.id}
                          label={BRANCH_LABELS[option.id]}
                          description={option.description}
                          checked={manualBranch === option.id}
                          onSelect={() => selectBranch(option.id)}
                        />
                      ))}
                    </fieldset>
                    {manualBranch && BRANCH_SUBTYPES[manualBranch].length > 0 ? (
                      <fieldset className="space-y-2">
                        <legend id={ids.subtypeLegend} className="mb-2 text-sm font-medium text-foreground">
                          Tipo de negócio <span className="font-normal text-muted-foreground">(opcional)</span>
                        </legend>
                        {subtypeOptionsOf(manualBranch).map((option) => (
                          <ChoiceRadio
                            key={option.id}
                            name="business-subtype"
                            value={option.id}
                            label={option.label}
                            description={option.description}
                            checked={manualSubtype === option.id}
                            onSelect={() => setManualSubtype(option.id)}
                          />
                        ))}
                      </fieldset>
                    ) : null}
                  </div>
                  {manualBranch ? (
                    <BranchPreview current={null} next={manualBranch} />
                  ) : (
                    <p className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">
                      Escolha um ramo para ver como fica o seu menu.
                    </p>
                  )}
                </div>
              )}
            </div>
          ) : null}

          {step === 2 && choice ? (
            <div className="space-y-3 text-sm">
              <dl className="grid grid-cols-1 gap-x-4 gap-y-2 rounded-md border border-border bg-muted/30 p-3 sm:grid-cols-[auto_1fr]">
                <dt className="font-medium text-foreground">Empresa</dt>
                <dd>{company.name.trim()}</dd>
                <dt className="font-medium text-foreground">CNPJ</dt>
                <dd>{normalizedCnpj ? formatCnpj(normalizedCnpj) : "Sem CNPJ por enquanto"}</dd>
                <dt className="font-medium text-foreground">Ramo</dt>
                <dd>{branchTitle(choice.branch, choice.subtype)}</dd>
                <dt className="font-medium text-foreground">Como foi escolhido</dt>
                <dd>{choice.source === "cnae" ? "Sugestão pelo CNAE, confirmada por você" : "Escolhido por você"}</dd>
              </dl>
              <p className="text-muted-foreground">
                Ao concluir, abrimos o Início com os primeiros passos para o seu ramo. Nada é desligado: todas as telas continuam no menu.
              </p>
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-foreground">
              {error}
            </p>
          ) : null}

          <div className="flex flex-wrap justify-between gap-2 pt-2">
            {step > 0 ? (
              <Button type="button" variant="outline" disabled={saving} onClick={() => goTo((step - 1) as StepIndex)}>
                Voltar
              </Button>
            ) : (
              <span />
            )}
            {step === 0 ? (
              <Button type="button" onClick={submitCompany}>Continuar</Button>
            ) : null}
            {step === 1 && !(branchMode === "suggested" && suggestion) ? (
              <Button type="button" onClick={submitManualBranch}>Continuar</Button>
            ) : null}
            {step === 2 ? (
              <Button type="button" onClick={() => void finish()} disabled={saving}>
                {saving ? "Salvando…" : newCompanyMode ? "Criar empresa e ir para o Início" : "Concluir e ir para o Início"}
              </Button>
            ) : null}
          </div>
        </section>
      </div>
    </main>
  );
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function ChoiceRadio({
  name,
  value,
  label,
  description,
  checked,
  onSelect,
}: {
  name: string;
  value: string;
  label: string;
  description: string;
  checked: boolean;
  onSelect: () => void;
}) {
  const id = useId();
  const descriptionId = useId();
  return (
    <div className={`flex items-start gap-3 rounded-md border p-3 ${checked ? "border-primary bg-primary/5" : "border-border"}`}>
      <input
        id={id}
        type="radio"
        name={name}
        value={value}
        checked={checked}
        onChange={onSelect}
        aria-describedby={descriptionId}
        className="mt-0.5 h-4 w-4 accent-primary"
      />
      <div className="space-y-0.5">
        <label htmlFor={id} className="text-sm font-medium text-foreground">{label}</label>
        <p id={descriptionId} className="text-xs text-muted-foreground">{description}</p>
      </div>
    </div>
  );
}

function LookupStatus({ state, result }: { state: LookupSnapshot | undefined; result: CnpjLookupResult | null }) {
  if (state?.status === "pending") {
    return (
      <p className="text-muted-foreground">
        Consultando a base pública… Se demorar, você pode continuar preenchendo e escolher o ramo na próxima etapa.
      </p>
    );
  }
  if (state?.status === "error") {
    return (
      <p className="text-foreground">
        {state.message ?? "Não foi possível consultar o CNPJ agora."} Você pode seguir: complete os campos abaixo e escolha o ramo na próxima etapa.
      </p>
    );
  }
  if (result) {
    const status = result.situacao?.trim();
    const inactive = status && status.toUpperCase() !== "ATIVA";
    return (
      <div className="space-y-1">
        <p className="text-foreground">Dados encontrados. Confira e corrija o que precisar.</p>
        {inactive ? (
          <p className="text-foreground">
            A base pública mostra este CNPJ como {status}. Confira com seu contador — o cadastro continua normalmente.
          </p>
        ) : null}
      </div>
    );
  }
  return null;
}

function CompanyFacts({ result }: { result: CnpjLookupResult }) {
  const secondary = result.cnaeSecondary ?? [];
  const regime = result.taxRegimeHint ? TAX_REGIME_TEXT[result.taxRegimeHint] : null;
  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3 text-sm">
      <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr]">
        {result.cnaePrimary?.code ? (
          <>
            <dt className="font-medium text-foreground">Atividade principal</dt>
            <dd>{`${formatCnaeCode(result.cnaePrimary.code)} — ${result.cnaePrimary.description}`}</dd>
          </>
        ) : null}
        {secondary.length > 0 ? (
          <>
            <dt className="font-medium text-foreground">Atividades secundárias</dt>
            <dd>
              <ul className="space-y-0.5">
                {secondary.map((cnae) => (
                  <li key={cnae.code}>{`${formatCnaeCode(cnae.code)} — ${cnae.description}`}</li>
                ))}
              </ul>
            </dd>
          </>
        ) : null}
        {result.legalNature ? (
          <>
            <dt className="font-medium text-foreground">Natureza jurídica</dt>
            <dd>{result.legalNature}</dd>
          </>
        ) : null}
      </dl>
      {regime ? <p className="text-foreground">{regime}</p> : null}
    </div>
  );
}
