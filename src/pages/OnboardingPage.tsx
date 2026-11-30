import { cloneElement, useRef, useState, type ReactElement } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { CnpjLookupField } from "@/components/forms/CnpjLookupField";
import { CepLookupField } from "@/components/forms/CepLookupField";
import { runtime } from "@/config/runtime";
import { AppLogo } from "@/components/layout/AppLogo";
import { usePageTitle } from "@/hooks/usePageTitle";
import { OperationalOnboardingApiClient, type BusinessTypeId, type DeploymentPlan, type NicheId, type OperationalOnboardingPayload } from "@/services/operational-onboarding.service";
import { useTenant } from "@/hooks/useTenant";
import { useAuthStore } from "@/stores/authStore";

// Perfis neutros do ERP. Os ids são os mesmos do backend; businessType é o valor enviado à API.
const NICHES: ReadonlyArray<{ id: NicheId; label: string; description: string; businessType: BusinessTypeId }> = [
  { id: "servicos", label: "Serviços", description: "Atende clientes com agenda, contratos e cobrança.", businessType: "servicos" },
  { id: "comercio", label: "Comércio", description: "Vende produtos com estoque, caixa e nota fiscal.", businessType: "comercio" },
  { id: "servicos_e_comercio", label: "Serviços e comércio", description: "Presta serviços e também vende produtos.", businessType: "servicos_e_comercio" },
];
// F0-B7 (DEC-44): só os canais de atendimento da v1.
const CHANNELS = ["WhatsApp", "Chat"] as const;
const BILLING_METHODS = ["PIX", "Boleto", "Cartão", "Dinheiro", "Transferência", "Assinatura"] as const;
const TEAM_SIZES = [
  { value: "solo", label: "Só eu" },
  { value: "2-5", label: "2 a 5 pessoas" },
  { value: "6-20", label: "6 a 20 pessoas" },
  { value: "21-50", label: "21 a 50 pessoas" },
  { value: "51+", label: "Mais de 50 pessoas" },
] as const;

export function OnboardingPage() {
  usePageTitle("Configuração inicial");
  const navigate = useNavigate();
  const { tenant } = useTenant();
  const onboardingRequired = useAuthStore((state) => state.onboardingRequired);
  const setOnboardingState = useAuthStore((state) => state.setOnboardingState);
  const [step, setStep] = useState(0);
  const [company, setCompany] = useState({
    name: tenant.company.name,
    phone: "",
    site: "",
    cnpj: "",
    cep: "",
    address: "",
  });
  const [nicheId, setNicheId] = useState<NicheId | "">("");
  const selectedNiche = NICHES.find((item) => item.id === nicheId);
  const [offeringDescription, setOfferingDescription] = useState("");
  const [teamSize, setTeamSize] = useState<(typeof TEAM_SIZES)[number]["value"]>("solo");
  const [channels, setChannels] = useState<Array<(typeof CHANNELS)[number]>>(["WhatsApp"]);
  const [billingMethods, setBillingMethods] = useState<Array<(typeof BILLING_METHODS)[number]>>(["PIX"]);
  const [attendance, setAttendance] = useState("hibrido");
  const [hours, setHours] = useState("Seg-Sex 09h-18h");
  const [saving, setSaving] = useState(false);
  const [deploymentPlan, setDeploymentPlan] = useState<DeploymentPlan | null>(null);
  const savingRef = useRef(false);
  const wantsWhatsApp = channels.includes("WhatsApp");
  const wantsSofia = attendance !== "humano";

  const steps = ["Empresa", "Negócio", "Operação", "Atendimento", "Finalizar"];

  const next = async () => {
    if (step === 0 && !company.name.trim()) {
      toast.error("Informe o nome da empresa para continuar.");
      return;
    }
    if (step === 1 && !selectedNiche) {
      toast.error("Escolha o tipo de negócio para preparar seu DZ23.");
      return;
    }
    if (step === 3) {
      if (!selectedNiche) {
        toast.error("Escolha o tipo de negócio para preparar seu DZ23.");
        return;
      }
      if (!runtime.USE_REST_API) {
        toast.error("Não foi possível preparar o plano de implantação sem conexão com o DZ23.");
        return;
      }
      setSaving(true);
      try {
        setDeploymentPlan(await OperationalOnboardingApiClient.plan(buildPayload(selectedNiche)));
        setStep(4);
      } catch {
        toast.error("Não foi possível preparar sua recomendação.", { description: "Revise os dados e tente novamente." });
      } finally {
        setSaving(false);
      }
      return;
    }
    setStep((s) => Math.min(s + 1, steps.length - 1));
  };
  const back = () => setStep((s) => Math.max(s - 1, 0));
  const skip = () => {
    if (onboardingRequired) return;
    navigate("/dashboard");
  };

  function toggleValue<T extends string>(value: T, current: T[], update: (next: T[]) => void) {
    update(current.includes(value) ? current.filter((item) => item !== value) : [...current, value]);
  }

  function buildPayload(niche: (typeof NICHES)[number]): OperationalOnboardingPayload {
    const companyName = company.name.trim();
    return {
      companyName,
      businessType: niche.businessType,
      settings: {
        ...(company.cnpj.trim() ? { cnpj: company.cnpj.trim() } : {}),
        segment: niche.label,
        ...(company.phone.trim() ? { phone: company.phone.trim() } : {}),
        ...(company.site.trim() ? { website: company.site.trim() } : {}),
        ...(company.address.trim() ? { address: company.address.trim() } : company.cep.trim() ? { address: `CEP ${company.cep.trim()}` } : {}),
        ...(hours.trim() ? { businessHours: hours.trim() } : {}),
      },
      requestedModules: [],
      wantsSofia,
      offeringDescription: offeringDescription.trim(),
      teamSize,
      channels,
      billingMethods,
      attendance: attendance as "sofia" | "humano" | "hibrido",
      hours: hours.trim(),
    };
  }

  async function finish() {
    if (savingRef.current) return;
    const companyId = tenant.company.id;
    const companyName = company.name.trim();
    if (!companyId || !companyName) {
      toast.error("Não foi possível identificar a empresa ativa.");
      return;
    }
    if (!deploymentPlan || !selectedNiche) {
      toast.error("Revise o plano de implantação antes de salvar.");
      return;
    }
    savingRef.current = true;
    setSaving(true);
    if (runtime.USE_REST_API) {
      try {
        const reviewedPayload = { ...buildPayload(selectedNiche), deploymentPlanId: deploymentPlan.id };
        await OperationalOnboardingApiClient.review(reviewedPayload);
        const completion = await OperationalOnboardingApiClient.complete(reviewedPayload);
        setOnboardingState({
          onboardingRequired: completion.onboardingRequired,
          nextRoute: completion.nextRoute,
        });
        if (completion.activationStatus === "plan_upgrade_required") {
          toast.warning("Configuração inicial concluída", {
            description: `${completion.activatedModules.length} módulos foram configurados. ${completion.unavailableModules.length} dependem de um plano compatível e permanecem desativados até o upgrade.`,
          });
          navigate("/dashboard/planos");
        } else if (wantsWhatsApp) {
          toast.success("Dados da empresa salvos", {
            description: `${completion.activatedModules.length} módulos foram configurados. Agora conecte o WhatsApp; a Sofia só será ativada após confirmação do backend.`,
          });
          navigate("/dashboard/whatsapp");
        } else {
          toast.success("Configuração inicial salva", {
            description: `${completion.activatedModules.length} módulos foram configurados. Você poderá conectar canais e ativar a Sofia depois.`,
          });
          navigate("/dashboard");
        }
      } catch {
        toast.error("Não foi possível salvar a configuração inicial.", {
          description: "Tente novamente em instantes.",
        });
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
      return;
    }

    setSaving(false);
    savingRef.current = false;
    toast.error("Configuração indisponível", {
      description: "O onboarding exige conexão com o backend oficial para salvar e auditar os dados da empresa.",
    });
  }

  return (
    <div className="min-h-screen bg-muted/40 p-6">
      <div className="mx-auto max-w-2xl">
        <div className="mb-6 flex items-center justify-between">
          <AppLogo variant="full" size={32} />
          {!onboardingRequired ? (
            <button className="text-xs text-muted-foreground hover:text-foreground" onClick={skip}>Pular configuração</button>
          ) : (
            <span className="text-xs text-muted-foreground">Configuração obrigatória do primeiro acesso</span>
          )}
        </div>
        <div className="sofia-surface p-6">
          <div className="mb-6 flex items-center gap-2 overflow-x-auto pb-1 text-xs text-muted-foreground">
            {steps.map((s, i) => (
              <div key={s} className={`min-w-24 flex-1 rounded-full border px-2 py-1 text-center ${i === step ? "border-primary bg-primary/10 font-semibold text-foreground" : ""}`}>
                {i + 1}. {s}
              </div>
            ))}
          </div>

          {step === 0 && (
            <div className="space-y-3">
              <h2 className="text-lg font-semibold">Dados da empresa</h2>
              <Labeled id="company-name" label="Nome da empresa *"><Input value={company.name} onChange={(e) => setCompany({ ...company, name: e.target.value })} /></Labeled>
              <Labeled id="company-phone" label="Telefone"><Input value={company.phone} onChange={(e) => setCompany({ ...company, phone: e.target.value })} /></Labeled>
              <Labeled id="company-site" label="Site"><Input value={company.site} onChange={(e) => setCompany({ ...company, site: e.target.value })} /></Labeled>
              <div className="grid grid-cols-2 gap-3">
                <Labeled id="company-cnpj" label="CNPJ"><CnpjLookupField id="company-cnpj" value={company.cnpj} onChange={(cnpj) => setCompany((current) => ({ ...current, cnpj }))} onResolved={(data) => setCompany((current) => ({
                  ...current,
                  cnpj: data.cnpj,
                  name: data.nomeFantasia || data.razaoSocial,
                  phone: data.telefone || current.phone,
                  cep: data.cep?.replace(/\D/g, "") || current.cep,
                  address: formatCompanyAddress(data) || current.address,
                }))} /></Labeled>
                <Labeled id="company-cep" label="CEP"><CepLookupField id="company-cep" value={company.cep} onChange={(cep) => setCompany((current) => ({ ...current, cep }))} onResolved={(data) => setCompany((current) => ({
                  ...current,
                  cep: data.cep,
                  address: [data.street, data.neighborhood, data.city, data.state].filter(Boolean).join(", "),
                }))} /></Labeled>
              </div>
              <Labeled id="company-address" label="Endereço"><Input value={company.address} onChange={(e) => setCompany({ ...company, address: e.target.value })} placeholder="Preenchido automaticamente pelo CNPJ ou CEP" /></Labeled>
              <p className="text-xs text-muted-foreground">Use o botão de busca ao lado do CNPJ. Os dados encontrados serão preenchidos automaticamente e continuam editáveis.</p>
            </div>
          )}

          {step === 1 && (
            <div className="space-y-3">
              <h2 className="text-lg font-semibold">Conte como sua empresa trabalha</h2>
              <p className="text-sm text-muted-foreground">A Sofia usa estas respostas para sugerir módulos e automações úteis, sem ativar ações perigosas sozinha.</p>
              <div>
                <Label className="mb-2 block">Qual é o tipo do seu negócio?</Label>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {NICHES.map((niche) => (
                    <button key={niche.id} type="button" aria-pressed={nicheId === niche.id} onClick={() => setNicheId(niche.id)} className={`rounded-md border p-3 text-left text-sm hover:bg-muted/40 ${nicheId === niche.id ? "border-primary bg-primary/10" : ""}`}>
                      <span className="block font-medium">{niche.label}</span>
                      <span className="mt-1 block text-xs text-muted-foreground">{niche.description}</span>
                    </button>
                  ))}
                </div>
              </div>
              <Labeled id="offering-description" label="O que sua empresa vende ou faz?">
                <Textarea value={offeringDescription} maxLength={500} onChange={(event) => setOfferingDescription(event.target.value)} placeholder="Ex.: manutenção de equipamentos e venda de peças, com atendimento presencial e pelo WhatsApp" />
              </Labeled>
              <div>
                <Label className="mb-2 block">Quantas pessoas trabalham na empresa?</Label>
                <RadioGroup value={teamSize} onValueChange={(value) => setTeamSize(value as typeof teamSize)} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {TEAM_SIZES.map((option) => <label key={option.value} className="flex items-center gap-2 rounded-md border p-3 text-sm"><RadioGroupItem value={option.value} />{option.label}</label>)}
                </RadioGroup>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3">
              <h2 className="text-lg font-semibold">Canais e cobrança</h2>
              <p className="text-sm text-muted-foreground">O pacote essencial do seu negócio será instalado automaticamente. Aqui você informa apenas como já trabalha.</p>
              <ChoiceGrid title="Canais usados" values={CHANNELS} selected={channels} onToggle={(value) => toggleValue(value, channels, setChannels)} />
              <ChoiceGrid title="Como recebe dos clientes" values={BILLING_METHODS} selected={billingMethods} onToggle={(value) => toggleValue(value, billingMethods, setBillingMethods)} />
              <div className="rounded-md border bg-primary/5 p-3 text-sm"><b>Pacote automático:</b> {selectedNiche?.label ?? "escolha o tipo de negócio"}. Depois do primeiro acesso, módulos extras podem ser instalados pelo painel de módulos.</div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold">Como será o atendimento?</h2>
              <RadioGroup value={attendance} onValueChange={setAttendance}>
                {[
                  { v: "sofia", l: "Sofia atende primeiro" },
                  { v: "humano", l: "Humano atende primeiro" },
                  { v: "hibrido", l: "Híbrido (Sofia + humano)" },
                ].map((o) => (
                  <label key={o.v} className="flex items-center gap-2 rounded-md border p-3 text-sm">
                    <RadioGroupItem value={o.v} />
                    {o.l}
                  </label>
                ))}
              </RadioGroup>
              <Labeled id="business-hours" label="Horário de atendimento"><Input value={hours} onChange={(e) => setHours(e.target.value)} /></Labeled>
            </div>
          )}

          {step === 4 && (
            <div className="space-y-3">
              <h2 className="text-lg font-semibold">Revise a configuração</h2>
              <p className="text-sm text-muted-foreground">
                Salvar estes dados não ativa a Sofia automaticamente.
                {wantsWhatsApp ? " Na próxima etapa, conecte e confirme o WhatsApp da empresa." : ""}
              </p>
              <div className="rounded-md border bg-muted/30 p-3 text-sm">
                <div><b>Empresa:</b> {company.name || "—"}</div>
                <div><b>Atividade:</b> {offeringDescription || "—"}</div>
                <div><b>Equipe:</b> {TEAM_SIZES.find((item) => item.value === teamSize)?.label}</div>
                <div><b>Canais:</b> {channels.join(", ") || "—"}</div>
                <div><b>Cobrança:</b> {billingMethods.join(", ") || "—"}</div>
                <div><b>Tipo de negócio:</b> {selectedNiche?.label || "—"}</div>
                <div><b>Pacote preparado:</b> {selectedNiche?.label || "—"} · módulos adicionais continuam disponíveis no painel</div>
                <div><b>Atendimento:</b> {attendance} · {hours}</div>
              </div>
              {deploymentPlan ? (
                <div className="rounded-md border p-3 text-sm">
                  <div className="font-semibold">Plano recomendado para revisão</div>
                  <div className="mt-1 text-muted-foreground">
                    {deploymentPlan.industryPack.variationName} · versão {deploymentPlan.industryPack.version}
                  </div>
                  <div className="mt-2"><b>Capacidades:</b> {deploymentPlan.recommendedModules.map(moduleLabel).join(", ")}</div>
                  <div><b>Próximos passos:</b> {deploymentPlan.configurationSteps.length} configurações guiadas</div>
                  {deploymentPlan.recommendedIntegrations.length > 0 ? <div><b>Conexões sugeridas:</b> {deploymentPlan.recommendedIntegrations.map(integrationLabel).join(", ")}</div> : null}
                  <p className="mt-2 text-xs text-muted-foreground">Nada será considerado conectado ou operacional até a validação correspondente.</p>
                </div>
              ) : null}
            </div>
          )}

          <div className="mt-6 flex justify-between">
            <Button variant="outline" onClick={back} disabled={step === 0 || saving}>Voltar</Button>
            {step < steps.length - 1 ? (
              <Button onClick={() => void next()} disabled={saving}>{saving ? "Preparando..." : "Próximo"}</Button>
            ) : (
              <Button onClick={finish} disabled={saving}>
                {saving ? "Salvando..." : wantsWhatsApp ? "Salvar e conectar WhatsApp" : "Salvar configuração"}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

const MODULE_LABELS: Record<string, string> = {
  contacts: "Clientes", crm: "Relacionamento comercial", products: "Produtos e serviços", tasks: "Tarefas",
  finance: "Financeiro", whatsapp: "WhatsApp", inbox: "Atendimento", "sofia-ai": "Sofia",
  calendar: "Agenda", inventory: "Estoque", purchases: "Compras", pos: "Caixa e vendas",
  documents: "Documentos", contracts: "Contratos", fiscal: "Notas fiscais", reports: "Relatórios",
};

function moduleLabel(id: string): string { return MODULE_LABELS[id] ?? id.replaceAll("-", " "); }
function integrationLabel(id: string): string {
  return ({ "whatsapp-provider": "conta do WhatsApp", "email-provider": "envio de e-mail", "payment-provider": "meio de pagamento" } as Record<string, string>)[id] ?? id;
}

function Labeled({ id, label, children }: { id: string; label: string; children: ReactElement<{ id?: string }> }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {cloneElement(children, { id })}
    </div>
  );
}

function ChoiceGrid<T extends string>({ title, values, selected, onToggle }: { title: string; values: readonly T[]; selected: T[]; onToggle: (value: T) => void }) {
  return (
    <div>
      <Label className="mb-2 block">{title}</Label>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {values.map((value) => <label key={value} className="flex cursor-pointer items-center gap-2 rounded-md border p-3 text-sm hover:bg-muted/40"><Checkbox checked={selected.includes(value)} onCheckedChange={() => onToggle(value)} />{value}</label>)}
      </div>
    </div>
  );
}

function formatCompanyAddress(data: { logradouro?: string; numero?: string; complemento?: string; bairro?: string; municipio?: string; uf?: string }): string {
  const street = [data.logradouro, data.numero].filter(Boolean).join(", ");
  return [street, data.complemento, data.bairro, data.municipio, data.uf].filter(Boolean).join(" · ");
}
