import { useQuery } from "@tanstack/react-query";
import { ShieldAlert } from "lucide-react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { runtime } from "@/config/runtime";
import { TotpApiClient } from "@/services/auth/totp-api-client";
import { useAuthStore } from "@/stores/authStore";

/** Quem é dono ou administra a empresa e entra só com a senha vê o convite para ligar a verificação em duas etapas. */
export function SecondFactorNotice() {
  const role = useAuthStore((state) => state.effectiveRole);
  const userId = useAuthStore((state) => state.user?.id);
  const asks = runtime.USE_REST_API && (role === "admin" || role === "platform_owner");
  const status = useQuery({
    queryKey: ["auth", "totp-status", userId],
    queryFn: () => TotpApiClient.status(),
    enabled: asks,
    staleTime: 5 * 60_000,
    retry: false,
  });

  // Sem a resposta do servidor não há aviso: a tela não afirma o que não sabe.
  if (!asks || status.data?.enabled !== false) return null;

  return (
    <section aria-label="Proteção da conta" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/40 bg-warning/10 p-3">
      <div className="flex min-w-0 items-start gap-2">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <div>
          <p className="text-sm font-medium">Sua conta está protegida só pela senha</p>
          <p className="text-sm text-muted-foreground">Você administra a empresa. Ligue a verificação em duas etapas para que a senha sozinha não baste para entrar.</p>
        </div>
      </div>
      <Button asChild size="sm" variant="outline"><Link to="/dashboard/configuracoes?section=seguranca">Ligar verificação em duas etapas</Link></Button>
    </section>
  );
}