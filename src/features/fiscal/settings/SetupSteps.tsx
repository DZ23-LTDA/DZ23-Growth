import { AlertCircle, CheckCircle2, CircleDashed } from "lucide-react";

import { useFiscalModels } from "../hooks";
import { ISSUER_BLOCKED, ISSUER_STATE_TEXT, issuerState, productionView, usesOnlyReserve } from "../issuer-setup";
import type { FiscalModelsInfo, ReserveChoice } from "../api";
import { useAccess } from "@/features/access/useAccess";
import { useBusinessDay } from "@/hooks/useBusinessDay";

import { useCertificateView, useFiscalProfile, useOperationRulesList } from "./hooks";
import type { SettingsEstablishment } from "./api";

/** `simulated`: a parte existe, mas é de mentira (emissor em simulação) — nunca conta como pronta. */
type StepState = "done" | "missing" | "waiting" | "checking" | "unknown" | "simulated";

interface Step {
  id: string;
  title: string;
  anchor: string;
  state: StepState;
  text: string;
  /** Frase do aviso do topo quando tudo o que se confere está pronto; sem ela vale a frase do ambiente. */
  ready?: string;
}

const ICON: Record<StepState, { icon: typeof CheckCircle2; className: string }> = {
  done: { icon: CheckCircle2, className: "text-success" },
  missing: { icon: AlertCircle, className: "text-warning" },
  waiting: { icon: CircleDashed, className: "text-muted-foreground" },
  checking: { icon: CircleDashed, className: "text-muted-foreground" },
  unknown: { icon: CircleDashed, className: "text-muted-foreground" },
  simulated: { icon: AlertCircle, className: "text-warning" },
};

interface QueryLike {
  isPending: boolean;
  isError: boolean;
}

/** Não afirmamos o que não sabemos: carregando é "conferindo"; erro de leitura é "não deu para conferir", nunca "falta". */
function unsure(query: QueryLike): StepState | null {
  if (query.isPending) return "checking";
  if (query.isError) return "unknown";
  return null;
}

const UNSURE_TEXT: Partial<Record<StepState, string>> = { checking: "Conferindo…", unknown: "Não deu para conferir agora. Veja a seção abaixo." };

/** O emissor é ligado pelo DZ23 (F7-ON-AUTO): "preparando" é espera, não tarefa da pessoa; produção só é "pronto" quando liberada. */
function issuerStep(info: FiscalModelsInfo | undefined, environment: string | null, reserve: ReserveChoice | null, establishment: { isHeadOffice?: boolean; timeZone?: string | null }): Step {
  const base = { id: "emissor", title: "Emissor e ambiente", anchor: "emissor" };
  if (info && usesOnlyReserve(info, reserve)) {
    const text = "As notas deste estabelecimento saem pela Focus NFe. Confira a conexão dela em Integrações.";
    return { ...base, state: "done", text, ready: `O cadastro está completo. ${text}` };
  }
  const state = info ? issuerState(info.provider) : "desconhecido";
  const text = ISSUER_STATE_TEXT[state];
  if (!info || state === "desconhecido") return { ...base, state: "unknown", text };
  if (ISSUER_BLOCKED.has(state)) return { ...base, state: "missing", text };
  if (state === "preparando" || state === "demorando") return { ...base, state: "waiting", text };
  if (state === "simulacao") return { ...base, state: "simulated", text };
  if (environment === "producao") {
    const { released, notice } = productionView(info, establishment, reserve, establishment.timeZone ?? null);
    const rest = notice ? ` ${notice}` : "";
    if (!released) return { ...base, state: "waiting", text: `Emissor pronto.${rest}` };
    return { ...base, state: "done", text: `Emissor pronto. Emissão valendo liberada para: ${released}.${rest}`, ready: `Tudo pronto para emitir em produção: ${released}.${rest}` };
  }
  return { ...base, state: "done", text: environment ? `Emissor pronto (ambiente de homologação)` : "Emissor pronto" };
}

/**
 * F4-I5 — passo a passo da configuração fiscal ("dados da empresa e IE → regime → certificado → emissor e ambiente → regras"),
 * com o que falta em destaque. Só lê o que o servidor diz (as mesmas consultas das seções); erro ao ler nunca vira "falta".
 */
export function SetupSteps({ establishments, establishment }: { establishments: readonly SettingsEstablishment[]; establishment: SettingsEstablishment | null }) {
  // FUSO-TELAS: regime pelo dia do ESTABELECIMENTO em foco; regras de operação pelo dia da EMPRESA. Sem dia, a consulta fica
  // desligada e o passo mostra "Não deu para conferir agora" (nunca "falta").
  const day = useBusinessDay({ timeZone: establishment?.timeZone ?? null });
  const companyDay = useBusinessDay();
  const id = establishment?.id ?? "";
  const profile = useFiscalProfile(id, day.today);
  const certificate = useCertificateView(id);
  const rules = useOperationRulesList(companyDay.today);
  const models = useFiscalModels();
  const { can } = useAccess();
  const canFiscal = can("fiscal");

  const active = establishments.filter((item) => item.active);
  const incomplete = active.filter((item) => item.missingFiscalData.length > 0);

  const steps: Step[] = [];
  if (active.length === 0) {
    steps.push({ id: "estabelecimentos", title: "Dados da empresa e inscrição estadual", anchor: "estabelecimentos", state: "missing", text: "Falta: cadastre o estabelecimento que vai emitir." });
  } else if (incomplete.length > 0) {
    steps.push({ id: "estabelecimentos", title: "Dados da empresa e inscrição estadual", anchor: "estabelecimentos", state: "missing", text: `Falta: complete o cadastro de ${incomplete.map((item) => item.name).join(", ")}.` });
  } else {
    steps.push({ id: "estabelecimentos", title: "Dados da empresa e inscrição estadual", anchor: "estabelecimentos", state: "done", text: "Pronto" });
  }

  const needsEstablishment = (stepId: string, title: string, anchor: string): Step => ({ id: stepId, title, anchor, state: "waiting", text: "Depois de cadastrar o estabelecimento." });

  if (!establishment) {
    steps.push(needsEstablishment("regime", "Regime tributário", "regime"), needsEstablishment("certificado", "Certificado digital A1", "certificado"));
  } else {
    const regimeUnsure = day.state === "error" ? "unknown" : unsure(profile);
    steps.push(regimeUnsure
      ? { id: "regime", title: "Regime tributário", anchor: "regime", state: regimeUnsure, text: UNSURE_TEXT[regimeUnsure] ?? "" }
      : profile.data?.profile
        ? { id: "regime", title: "Regime tributário", anchor: "regime", state: "done", text: "Pronto" }
        : { id: "regime", title: "Regime tributário", anchor: "regime", state: "missing", text: "Falta: informe o regime e a data de início." });

    const certificateUnsure = unsure(certificate);
    const view = certificate.data;
    steps.push(certificateUnsure
      ? { id: "certificado", title: "Certificado digital A1", anchor: "certificado", state: certificateUnsure, text: UNSURE_TEXT[certificateUnsure] ?? "" }
      : view?.certificate === null
        ? { id: "certificado", title: "Certificado digital A1", anchor: "certificado", state: "missing", text: "Falta: envie o certificado digital A1." }
        : view?.expired
          ? { id: "certificado", title: "Certificado digital A1", anchor: "certificado", state: "missing", text: "Falta: o certificado está vencido; envie um novo." }
          : { id: "certificado", title: "Certificado digital A1", anchor: "certificado", state: "done", text: "Pronto" });
  }

  const environment = profile.data?.profile?.emissionEnvironment ?? null;
  // Sem o perfil não se sabe por onde o estabelecimento emite: não dá para cobrar nem afirmar nada sobre o emissor.
  const providerUnsure = canFiscal ? unsure(models) ?? (establishment ? unsure(profile) : null) : "unknown";
  steps.push(providerUnsure
    ? { id: "emissor", title: "Emissor e ambiente", anchor: "emissor", state: providerUnsure, text: canFiscal ? UNSURE_TEXT[providerUnsure] ?? "" : "Restrito ao seu perfil: o emissor só aparece para quem vê as notas fiscais." }
    : issuerStep(models.data, environment, profile.data?.profile ?? null, establishment ?? {}));

  const rulesUnsure = companyDay.state === "error" ? "unknown" : unsure(rules);
  steps.push(rulesUnsure
    ? { id: "regras", title: "Regras por operação", anchor: "regras", state: rulesUnsure, text: UNSURE_TEXT[rulesUnsure] ?? "" }
    : (rules.data?.length ?? 0) === 0
      ? { id: "regras", title: "Regras por operação", anchor: "regras", state: "missing", text: "Falta: crie as regras por operação." }
      : { id: "regras", title: "Regras por operação", anchor: "regras", state: "done", text: "Pronto" });

  const missing = steps.filter((step) => step.state === "missing");
  const checking = steps.some((step) => step.state === "checking");
  const issuerWaiting = steps.find((step) => step.id === "emissor" && step.state === "waiting");
  const banner = missing.length > 0
    ? `Falta configurar: ${missing.map((step) => step.title).join(", ")}.`
    : checking
      ? "Conferindo a configuração…"
      : issuerWaiting && steps.every((step) => step === issuerWaiting || step.state === "done")
        ? issuerWaiting.text
      : !steps.every((step) => step.state === "done" || step.state === "simulated")
        ? "Alguma parte não pôde ser conferida agora. Veja as seções abaixo."
        : steps.some((step) => step.state === "simulated")
          ? "O cadastro está completo, mas o emissor está em simulação: as notas não têm valor fiscal."
          : steps.find((step) => step.id === "emissor")?.ready ?? "Tudo pronto para emitir em homologação (sem valor fiscal).";
  const bannerClass = missing.length > 0 || steps.some((step) => step.state === "simulated") ? "border-warning/40 bg-warning/10" : "border-border bg-muted/40";

  return (
    <div className="space-y-3">
      <p role="status" aria-label="Situação da configuração" className={`rounded-md border p-3 text-sm font-medium ${bannerClass}`}>{banner}</p>
      <ol aria-label="Passo a passo da configuração fiscal" className="space-y-1.5">
        {steps.map((step, index) => {
          const { icon: Icon, className } = ICON[step.state];
          return (
            <li key={step.id} className="flex items-start gap-3 rounded-md border border-border p-3 text-sm">
              <Icon className={`mt-0.5 size-5 shrink-0 ${className}`} aria-hidden="true" />
              <div className="min-w-0">
                <p className="font-medium">
                  <span className="mr-1.5 text-muted-foreground">{index + 1}.</span>
                  <a href={`#${step.anchor}`} className="underline-offset-2 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{step.title}</a>
                </p>
                <p className={step.state === "missing" || step.state === "simulated" ? "font-medium text-warning" : "text-muted-foreground"}>{step.text}</p>
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
