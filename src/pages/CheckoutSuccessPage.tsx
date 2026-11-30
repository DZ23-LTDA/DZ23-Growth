import { ArrowRight, CheckCircle2, Clock } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { Button } from "@/components/ui/button";
import { PLANS_CATALOG } from "@/features/billing/catalog";
import { usePageTitle } from "@/hooks/usePageTitle";

export function CheckoutSuccessPage() {
  usePageTitle("Pagamento recebido");
  const [params] = useSearchParams();
  const planId = params.get("plan");
  const firstAccess = params.get("firstAccess") === "1";
  const plan = PLANS_CATALOG.find((p) => p.id === planId);

  return (
    <div className="mx-auto flex min-h-[60vh] max-w-xl flex-col items-center justify-center px-6 py-16 text-center">
      <CheckCircle2 className="h-14 w-14 text-emerald-500" />
      <h1 className="mt-6 text-3xl font-black">Pagamento recebido!</h1>
      <p className="mt-2 text-muted-foreground">
        {plan ? `Estamos criando seu workspace no plano ${plan.name}.` : "Sua assinatura foi confirmada."}
      </p>
      <div className="mt-4 inline-flex items-center gap-2 rounded-full border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-800">
        <Clock className="h-3.5 w-3.5" />
        {firstAccess
          ? "Assim que o webhook confirmar, enviaremos o link de primeiro acesso por e-mail."
          : "A ativacao final depende da confirmacao do webhook de pagamento e pode levar alguns segundos."}
      </div>
      <div className="mt-8 flex flex-wrap justify-center gap-3">
        <Button asChild>
          <Link to="/auth/login">
            Ir para login <ArrowRight className="ml-2 h-4 w-4" />
          </Link>
        </Button>
        <Button asChild variant="outline">
          <Link to="/#precos">Ver planos</Link>
        </Button>
      </div>
    </div>
  );
}
