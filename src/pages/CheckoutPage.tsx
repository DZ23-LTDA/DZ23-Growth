import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { AlertTriangle, Loader2, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { buildMailtoGeneral, buildWhatsappLink } from "@/config/company";
import { formatCpfCnpj, isValidCpfCnpjLength } from "@/lib/input-formatters";
import { PLANS_CATALOG } from "@/features/billing/catalog";
import { BillingUnavailableNotice } from "@/features/billing/BillingUnavailableNotice";
import { isBillingUnavailableError } from "@/features/billing/billing-unavailable";
import { isAutomaticCheckoutPlan } from "@/features/billing/checkoutEligibility";
import { useAuth } from "@/hooks/useAuth";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useTenant } from "@/hooks/useTenant";
import { getCheckoutRepository } from "@/services/billing/CheckoutRepository";
import { BillingApiClient, type BillingPlanDto } from "@/services/billing/billing-api-client";
import { normalizeBillingCycle, PLAN_DISPLAY_NAMES, TRIAL_DAYS } from "@matrix";
import { formatBrlCents, monthlyEquivalentCents } from "@/pages/landing-pricing";
import type { BillingCycle, SubscriptionPlanId } from "@/types/subscription";
import type { CheckoutStatus } from "@/types/checkout";

import {
  buildAuthenticatedCheckoutRequest,
  buildPublicCheckoutRequest,
  canStartCheckout,
  checkoutErrorMessage,
  isAlreadyCustomerError,
} from "./checkout-page.helpers";

const VALID_PLANS: SubscriptionPlanId[] = ["starter", "professional", "business", "enterprise"];

function parsePlan(value: string | null): SubscriptionPlanId | null {
  return value && (VALID_PLANS as string[]).includes(value) ? (value as SubscriptionPlanId) : null;
}

/**
 * Ciclo do link (A02): o mesmo normalizador do backend. Um valor que ele não
 * reconhece vira `null` e a página mostra "Ciclo inválido" — nunca o mensal.
 */
function parseCycle(value: string | null): BillingCycle | null {
  return normalizeBillingCycle(value);
}

function cycleLabel(cycle: BillingCycle): string {
  return cycle === "yearly" ? "anual" : cycle === "sixMonth" ? "semestral" : "mensal";
}

/** Centavos do ciclo publicados por GET /api/billing/plans (A01); sem eles, nada de valor. */
function publishedCents(backendPlan: BillingPlanDto | undefined, cycle: BillingCycle): number | undefined {
  const prices = backendPlan?.prices;
  const cents = prices
    ? cycle === "yearly" ? prices.yearly : cycle === "sixMonth" ? prices.sixMonth : prices.monthly
    : undefined;
  return typeof cents === "number" && Number.isFinite(cents) && cents > 0 ? cents : undefined;
}

/** Sem preço publicado pela API não há o que confirmar (auditoria Qwen, D6b). */
function hasPublishedPrice(backendPlan: BillingPlanDto | undefined, cycle: BillingCycle): boolean {
  return publishedCents(backendPlan, cycle) !== undefined;
}

function cyclePrice(backendPlan: BillingPlanDto | undefined, cycle: BillingCycle): string {
  const cents = publishedCents(backendPlan, cycle);
  return cents !== undefined
    ? (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })
    : "preço indisponível no momento";
}

/**
 * DEC-67: no semestral e no anual, o equivalente mensal e (no anual) a economia
 * sobre 12 mensalidades — sempre sobre os valores que a API publicou (A01).
 */
function CycleEquivalent({ backendPlan, cycle }: { backendPlan: BillingPlanDto | undefined; cycle: BillingCycle }) {
  if (cycle === "monthly") return null;
  const total = publishedCents(backendPlan, cycle);
  if (total === undefined) return null;
  const monthly = publishedCents(backendPlan, "monthly");
  const annualSavings = cycle === "yearly" && monthly !== undefined ? monthly * 12 - total : 0;
  const equivalent = (monthlyEquivalentCents(total, cycle) / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  return (
    <p className="mt-1 text-center text-sm text-muted-foreground">
      {`equivale a ${equivalent}/mês`}
      {annualSavings > 0 ? ` · economia de ${formatBrlCents(annualSavings)} por ano` : null}
    </p>
  );
}

export function CheckoutPage() {
  usePageTitle("Checkout");
  const [params] = useSearchParams();
  const startedRef = useRef(false);
  const auth = useAuth();
  const { tenant } = useTenant();

  const planId = useMemo(() => parsePlan(params.get("plan")), [params]);
  const parsedCycle = useMemo(() => parseCycle(params.get("cycle")), [params]);
  // Só lido depois da checagem de `parsedCycle` abaixo; o valor de reserva nunca
  // chega à API nem à tela, porque o ciclo nulo para a página em "invalid_cycle".
  const cycle: BillingCycle = parsedCycle ?? "monthly";
  const plan = useMemo(() => PLANS_CATALOG.find((item) => item.id === planId) ?? null, [planId]);

  const [status, setStatus] = useState<CheckoutStatus>("validating");
  const [billingPlans, setBillingPlans] = useState<BillingPlanDto[] | null>(null);
  const backendPlan = billingPlans?.find((item) => item.code === planId);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [alreadyCustomer, setAlreadyCustomer] = useState(false);
  const [ownerName, setOwnerName] = useState("");
  const [ownerEmail, setOwnerEmail] = useState("");
  const [companyName, setCompanyName] = useState("");
  const [phone, setPhone] = useState("");
  const [companyDocument, setCompanyDocument] = useState("");
  // Código pedido para ESTE e-mail e documento; mudar qualquer um dos dois volta ao começo.
  const [verificationId, setVerificationId] = useState<string | null>(null);
  const [trialCode, setTrialCode] = useState("");
  const [sendingCode, setSendingCode] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [privacyAccepted, setPrivacyAccepted] = useState(false);
  const [consentError, setConsentError] = useState(false);
  const [plansAttempt, setPlansAttempt] = useState(0);

  useEffect(() => {
    if (auth.loading || startedRef.current) return;

    async function run() {
      if (!planId || !plan) {
        setStatus("invalid_plan");
        return;
      }

      if (!parsedCycle) {
        setStatus("invalid_cycle");
        return;
      }

      if (planId !== "starter" && !isAutomaticCheckoutPlan(planId)) {
        setStatus("invalid_plan");
        return;
      }

      {
        try {
          const loadedPlans = await BillingApiClient.listPlans();
          setBillingPlans(loadedPlans);
          if (!canStartCheckout(loadedPlans, planId, cycle)) {
            setStatus("invalid_plan");
            return;
          }
        } catch (error) {
          if (isBillingUnavailableError(error)) {
            setStatus("billing_unavailable");
            return;
          }
          setErrorMsg("Não foi possível confirmar a disponibilidade do checkout deste plano.");
          setStatus("error");
          return;
        }
      }

      if (!auth.isAuthenticated || !auth.user) {
        setStatus("idle");
        return;
      }

      const companyId = tenant.company.id;
      const tenantId = auth.user.tenantId ?? tenant.workspace.id;

      if (!tenantId || !companyId) {
        setErrorMsg("Contexto de empresa indisponível para iniciar o checkout.");
        setStatus("error");
        return;
      }


      setStatus("idle");
    }

    void run();
  }, [auth.loading, auth.isAuthenticated, auth.user, tenant.company.id, tenant.workspace.id, planId, plan, parsedCycle, cycle, plansAttempt]);

  async function beginAuthenticatedCheckout() {
    if (startedRef.current || !auth.user || !planId || !parsedCycle) return;
    const companyId = tenant.company.id;
    const tenantId = auth.user.tenantId ?? tenant.workspace.id;
    if (!tenantId || !companyId) {
      setErrorMsg("Contexto de empresa indisponível para iniciar o checkout.");
      setStatus("error");
      return;
    }

    startedRef.current = true;
    setErrorMsg(null);
    try {
      setStatus("creating_session");
      const res = await getCheckoutRepository().createSession(buildAuthenticatedCheckoutRequest({
        tenantId,
        companyId,
        planCode: planId,
        interval: cycle,
        origin: window.location.origin,
        provider: "stripe",
      }));
      setStatus("redirecting");
      window.location.assign(res.checkoutUrl);
    } catch (error) {
      setErrorMsg(checkoutErrorMessage(error));
      startedRef.current = false;
      setStatus("idle");
    }
  }

  /** Confere o formulário; devolve false com a mensagem já na tela. */
  function publicFormReady(withTrial: boolean): boolean {
    setErrorMsg(null);
    setAlreadyCustomer(false);
    if (!parsedCycle) {
      setStatus("invalid_cycle");
      return false;
    }
    if (!ownerName.trim() || !ownerEmail.trim() || !companyName.trim()) {
      setErrorMsg("Informe nome, e-mail e empresa para continuar.");
      return false;
    }
    if (withTrial && !isValidCpfCnpjLength(companyDocument)) {
      setErrorMsg("Informe o CNPJ da empresa ou o seu CPF para o teste grátis.");
      return false;
    }
    if (!termsAccepted || !privacyAccepted) {
      setConsentError(true);
      setErrorMsg("Aceite os Termos de Uso e a Política de Privacidade para continuar.");
      return false;
    }
    setConsentError(false);
    return true;
  }

  async function sendTrialCode() {
    if (sendingCode || !publicFormReady(true)) return;
    setSendingCode(true);
    try {
      const sent = await getCheckoutRepository().requestTrialCode({ ownerEmail: ownerEmail.trim(), document: companyDocument.trim() });
      setTrialCode("");
      setVerificationId(sent.verificationId);
    } catch (error) {
      setErrorMsg(checkoutErrorMessage(error));
    } finally {
      setSendingCode(false);
    }
  }

  async function beginPublicCheckout(withTrial: boolean) {
    if (!planId || !publicFormReady(withTrial)) return;
    if (withTrial && !/^\d{6}$/u.test(trialCode)) {
      setErrorMsg("Digite o código de 6 números que enviamos ao seu e-mail.");
      return;
    }
    try {
      startedRef.current = true;
      setStatus("creating_session");
      const repo = getCheckoutRepository();
      const origin = window.location.origin;
      const billingPlans = await BillingApiClient.listPlans();
      if (!canStartCheckout(billingPlans, planId, cycle)) {
        setStatus("invalid_plan");
        startedRef.current = false;
        return;
      }
      const res = await repo.createPublicSession(buildPublicCheckoutRequest({
        ownerName,
        ownerEmail,
        companyName,
        phone,
        planCode: planId,
        interval: cycle,
        origin,
        acceptedAt: new Date().toISOString(),
        provider: "stripe",
        trial: withTrial && verificationId ? { document: companyDocument, verificationId, code: trialCode } : false,
      }));
      setStatus("redirecting");
      window.location.assign(res.checkoutUrl);
    } catch (error) {
      const raw = checkoutErrorMessage(error);
      setErrorMsg(raw === "CHECKOUT_UNAVAILABLE"
        ? "Ativação automática indisponível no momento. Tente novamente em instantes."
        : raw);
      setAlreadyCustomer(isAlreadyCustomerError(error));
      startedRef.current = false;
      setStatus("idle");
    }
  }

  return (
    <div className="mx-auto flex min-h-[60vh] max-w-xl flex-col items-center justify-center px-6 py-16 text-center">
      {status === "validating" || status === "creating_session" || status === "redirecting" ? (
        <>
          <Loader2 className="h-10 w-10 animate-spin text-primary" />
          <h1 className="mt-6 text-2xl font-bold">
            {status === "validating" && "Validando plano..."}
            {status === "creating_session" && "Criando sessão segura de pagamento..."}
            {status === "redirecting" && "Redirecionando para o checkout..."}
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {plan && parsedCycle ? `${plan.name} - cobrança ${cycleLabel(parsedCycle)}` : "Preparando..."}
          </p>
          <p className="mt-6 inline-flex items-center gap-2 text-xs text-muted-foreground">
            <ShieldCheck className="h-4 w-4" />
            Pagamento processado com segurança pelo Stripe.
          </p>
        </>
      ) : status === "idle" && plan && planId && isAutomaticCheckoutPlan(planId) ? (
        auth.isAuthenticated && auth.user ? (
          <div className="w-full text-left">
            <ShieldCheck className="mx-auto h-10 w-10 text-primary" />
            <h1 className="mt-6 text-center text-2xl font-bold">Revise antes de gerar a cobrança</h1>
            <p className="mt-2 text-center text-sm text-muted-foreground">
              {plan.name} - {cyclePrice(backendPlan, cycle)} por ciclo {cycleLabel(cycle)}
            </p>
            <CycleEquivalent backendPlan={backendPlan} cycle={cycle} />
            <div className="mt-8 rounded-lg border border-border bg-card p-5">
              <p className="font-medium">Empresa selecionada</p>
              <p className="mt-1 text-sm text-muted-foreground">{tenant.company.name || "Empresa atual"}</p>
              <p className="mt-4 text-sm text-muted-foreground">
                A cobrança somente será criada depois da sua confirmação. Abrir ou atualizar esta página não gera uma nova cobrança.
              </p>
            </div>
            {errorMsg ? <div role="alert" className="mt-4 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /><span>{errorMsg}</span></div> : null}
            <Button
              type="button"
              className="mt-5 w-full"
              disabled={!hasPublishedPrice(backendPlan, cycle)}
              onClick={() => void beginAuthenticatedCheckout()}
            >
              Confirmar e ir para pagamento
            </Button>
            <Button asChild type="button" variant="ghost" className="mt-2 w-full">
              <Link to="/#precos">Voltar e comparar planos</Link>
            </Button>
          </div>
        ) : (
        <div className="w-full text-left">
          <ShieldCheck className="mx-auto h-10 w-10 text-primary" />
          <h1 className="mt-6 text-center text-2xl font-bold">
            {`Teste o ${plan.name} com ${TRIAL_DAYS} dias grátis`}
          </h1>
          <p className="mt-2 text-center text-sm text-muted-foreground">
            {`Sem cartão para começar. Depois do teste, o plano custa ${cyclePrice(backendPlan, cycle)} por ciclo ${cycleLabel(cycle)}, se você decidir assinar.`}
          </p>
          <CycleEquivalent backendPlan={backendPlan} cycle={cycle} />
          <form
            noValidate
            className="mt-8 space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void (verificationId ? beginPublicCheckout(true) : sendTrialCode());
            }}
          >
            {errorMsg ? (
              <div
                id="checkout-erro"
                role="alert"
                className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  {errorMsg}
                  {alreadyCustomer ? (
                    <span className="mt-2 flex flex-wrap gap-4 font-medium">
                      <Link to="/auth/login" className="underline">Entrar</Link>
                      <Link to="/auth/forgot-password" className="underline">Recuperar senha</Link>
                    </span>
                  ) : null}
                </span>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="ownerName">Seu nome</Label>
              <Input id="ownerName" autoComplete="name" value={ownerName} onChange={(event) => setOwnerName(event.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ownerEmail">E-mail de acesso</Label>
              <Input id="ownerEmail" type="email" autoComplete="email" value={ownerEmail} onChange={(event) => { setOwnerEmail(event.target.value); setVerificationId(null); }} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="companyName">Nome da empresa</Label>
              <Input id="companyName" autoComplete="organization" value={companyName} onChange={(event) => setCompanyName(event.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="companyDocument">CNPJ da empresa ou seu CPF</Label>
              <Input
                id="companyDocument"
                autoComplete="off"
                aria-describedby="companyDocument-ajuda"
                value={companyDocument}
                onChange={(event) => { setCompanyDocument(formatCpfCnpj(event.target.value)); setVerificationId(null); }}
              />
              <p id="companyDocument-ajuda" className="text-xs text-muted-foreground">
                Só para o teste grátis: vale um por empresa. Guardamos apenas um código que não revela o número.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="phone">
                {planId === "starter" ? "Telefone (opcional)" : "WhatsApp de contato (opcional)"}
              </Label>
              <Input id="phone" type="tel" autoComplete="tel" value={phone} onChange={(event) => setPhone(event.target.value)} />
            </div>
            <fieldset className="space-y-3 rounded-lg border border-border bg-muted/30 p-4">
              <legend className="sr-only">Aceites obrigatórios</legend>
              <div className="flex items-start gap-3">
                <input
                  type="checkbox"
                  id="aceite-termos"
                  name="aceite-termos"
                  required
                  checked={termsAccepted}
                  onChange={(event) => setTermsAccepted(event.target.checked)}
                  aria-invalid={consentError && !termsAccepted ? true : undefined}
                  aria-describedby={consentError && !termsAccepted ? "checkout-erro" : undefined}
                  className="mt-1 h-4 w-4 shrink-0 cursor-pointer rounded border-border accent-primary"
                />
                <label htmlFor="aceite-termos" className="cursor-pointer text-sm font-normal leading-5">
                  Li e aceito os Termos de Uso do DZ23.{" "}
                  <Link to="/termos" target="_blank" className="underline">Ler os Termos</Link>
                </label>
              </div>
              <div className="flex items-start gap-3">
                <input
                  type="checkbox"
                  id="aceite-privacidade"
                  name="aceite-privacidade"
                  required
                  checked={privacyAccepted}
                  onChange={(event) => setPrivacyAccepted(event.target.checked)}
                  aria-invalid={consentError && !privacyAccepted ? true : undefined}
                  aria-describedby={consentError && !privacyAccepted ? "checkout-erro" : undefined}
                  className="mt-1 h-4 w-4 shrink-0 cursor-pointer rounded border-border accent-primary"
                />
                <label htmlFor="aceite-privacidade" className="cursor-pointer text-sm font-normal leading-5">
                  Li e aceito a Política de Privacidade e o tratamento de dados necessário para criar minha conta.{" "}
                  <Link to="/privacidade" target="_blank" className="underline">Ler a Política</Link>
                </label>
              </div>
            </fieldset>
            {verificationId ? (
              <div className="space-y-1.5 rounded-lg border border-border bg-card p-4">
                <p role="status" className="text-sm text-muted-foreground">
                  {`Enviamos um código para ${ownerEmail.trim()}. Ele vale por 15 minutos.`}
                </p>
                <Label htmlFor="trialCode">Código de 6 números</Label>
                <Input
                  id="trialCode"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  autoFocus
                  value={trialCode}
                  onChange={(event) => setTrialCode(event.target.value.replace(/\D/gu, ""))}
                />
                <Button type="button" variant="link" className="h-auto p-0" disabled={sendingCode} onClick={() => void sendTrialCode()}>
                  Enviar outro código
                </Button>
              </div>
            ) : null}
            <Button type="submit" className="w-full" disabled={sendingCode || !hasPublishedPrice(backendPlan, cycle)}>
              {verificationId ? "Confirmar código e começar" : "Começar teste grátis"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="w-full"
              disabled={sendingCode || !hasPublishedPrice(backendPlan, cycle)}
              onClick={() => void beginPublicCheckout(false)}
            >
              Contratar agora, sem teste
            </Button>
            <p className="text-center text-xs text-muted-foreground">
              {planId === "starter"
                ? "Vamos enviar um link seguro para criar sua senha e acessar o dashboard."
                : "Após a confirmação, enviaremos o link para criar sua senha e acessar o dashboard."}
            </p>
          </form>
        </div>
        )
      ) : status === "billing_unavailable" ? (
        <BillingUnavailableNotice
          headingLevel={1}
          onRetry={() => {
            setStatus("validating");
            setPlansAttempt((attempt) => attempt + 1);
          }}
        />
      ) : status === "invalid_cycle" ? (
        <>
          <AlertTriangle className="h-10 w-10 text-amber-500" />
          <h1 className="mt-6 text-2xl font-bold">Ciclo inválido</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            O link não indica um ciclo de cobrança válido (mensal, semestral ou anual). Escolha o plano e o ciclo de novo.
          </p>
          <Button asChild className="mt-6">
            <Link to="/#precos">Ver planos e ciclos</Link>
          </Button>
        </>
      ) : status === "invalid_plan" ? (
        <>
          <AlertTriangle className="h-10 w-10 text-amber-500" />
          <h1 className="mt-6 text-2xl font-bold">
            {planId === "enterprise" ? `Vamos preparar seu plano ${PLAN_DISPLAY_NAMES.enterprise}` : "Plano indisponível"}
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {planId === "enterprise"
              ? `O ${PLAN_DISPLAY_NAMES.enterprise} exige dimensionamento de usuários, integrações, implantação e SLA antes da contratação.`
              : "Este plano ainda não está disponível para ativação automática."}
          </p>
          {planId === "enterprise" ? (
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              <Button asChild>
                <a
                  href={buildWhatsappLink(`Olá, quero uma demonstração e uma proposta do plano ${PLAN_DISPLAY_NAMES.enterprise} do DZ23.`)}
                  target="_blank"
                  rel="noreferrer"
                >
                  Falar com especialista
                </a>
              </Button>
              <Button asChild variant="outline">
                <a href={buildMailtoGeneral(`Proposta ${PLAN_DISPLAY_NAMES.enterprise} DZ23`)}>Solicitar por e-mail</a>
              </Button>
              <Button asChild variant="ghost">
                <Link to="/#precos">Comparar planos</Link>
              </Button>
            </div>
          ) : (
            <Button asChild className="mt-6">
              <Link to="/#precos">Ver planos disponíveis</Link>
            </Button>
          )}
        </>
      ) : (
        <>
          <AlertTriangle className="h-10 w-10 text-destructive" />
          <h1 className="mt-6 text-2xl font-bold">Não foi possível iniciar o checkout</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {errorMsg ?? "Tente novamente em instantes."}
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <Button variant="outline" onClick={() => window.location.reload()}>
              Tentar novamente
            </Button>
            <Button asChild>
              <Link to="/#precos">Ver planos</Link>
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
