import { useEffect } from "react";
import { ShieldAlert } from "lucide-react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { refreshSecondFactor } from "@/services/auth/second-factor-state";
import { useAuthStore } from "@/stores/authStore";

/** A abertura da página já perguntou: a mesma resposta não é pedida de novo. */
const JUST_ANSWERED_MS = 15_000;

/** Quem precisa proteger a conta vê por onde e, com o prazo correndo, até quando. O servidor diz quem é e qual a data. */
export function SecondFactorNotice() {
  const zone = useCompanyZone();
  const secondFactor = useAuthStore((state) => state.secondFactor);
  const recommended = secondFactor?.status === "recommended";
  const running = recommended || secondFactor?.status === "grace";
  // Quem acabou de ativar, aqui ou em outro aparelho, não continua vendo o aviso.
  useEffect(() => { if (running && Date.now() - useAuthStore.getState().secondFactorAt > JUST_ANSWERED_MS) void refreshSecondFactor().catch(() => undefined); }, [running]);
  if (!running || (!recommended && !secondFactor.dueAt)) return null;

  return (
    <section aria-label="Proteção da conta" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/40 bg-warning/10 p-3">
      <div className="flex min-w-0 items-start gap-2">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <div>
          <p className="text-sm font-medium">Proteja a sua conta{recommended ? "" : ` até ${formatInstant(secondFactor.dueAt, zone, "completo")}`}</p>
          <p className="text-sm text-muted-foreground">
            Sua conta tem acesso a dados importantes da empresa, e a senha sozinha não basta. Crie uma chave de acesso (rosto, digital ou PIN).
            {recommended ? " Por enquanto é uma recomendação: nada é bloqueado." : " Até lá, tudo funciona; depois, você entra só para ativar."}
          </p>
        </div>
      </div>
      <Button asChild size="sm"><Link to="/dashboard/configuracoes?section=seguranca">Proteger agora</Link></Button>
    </section>
  );
}
