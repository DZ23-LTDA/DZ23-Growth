import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { PendingProtectionList } from "@/components/security/PendingProtectionList";
import { SecondFactorRequestList, type SecondFactorRequestSource } from "@/components/security/SecondFactorRequestList";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ApiError } from "@/lib/http/ApiError";
import { TeamSecondFactorApiClient } from "@/services/team-second-factor.service";

/** Proteção das contas da equipe: pedir de todos e decidir o pedido de quem perdeu o aparelho. */
export function TeamSecondFactorSection({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const policyKey = ["team-second-factor", companyId, "policy"];
  const policy = useQuery({ queryKey: policyKey, queryFn: () => TeamSecondFactorApiClient.policy(), retry: false });
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const source: SecondFactorRequestSource = {
    queryKey: ["team-second-factor", companyId, "requests"],
    list: () => TeamSecondFactorApiClient.requests(),
    resolve: (id, resolution) => TeamSecondFactorApiClient.resolve(id, resolution),
  };

  async function save(requiredForAll: boolean) {
    setSaving(true);
    setNotice(null);
    try {
      queryClient.setQueryData(policyKey, await TeamSecondFactorApiClient.savePolicy(requiredForAll));
      setNotice({ tone: "ok", text: requiredForAll ? "Pronto. Cada pessoa tem 7 dias para ativar, uma vez só: quem já teve esse prazo ativa na próxima entrada." : "Pronto. A proteção voltou a ser pedida só de quem precisa sempre." });
      void queryClient.invalidateQueries({ queryKey: ["team-second-factor", companyId, "people"] });
    } catch (error) {
      const cancelled = ApiError.from(error).details?.serverCode === "AUTH_STEP_UP_CANCELLED";
      setNotice({ tone: "error", text: cancelled ? "Nada mudou: a confirmação foi cancelada." : "Não foi possível salvar. Nada mudou; tente de novo." });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="protecao-equipe-titulo" className="space-y-3">
      <h2 id="protecao-equipe-titulo" className="text-base font-semibold">Proteção das contas da equipe</h2>
      <p className="text-sm text-muted-foreground">
        Dono, administrador e quem mexe com dinheiro, contratos, notas, acessos, consulta de crédito ou pedidos de privacidade sempre precisam de chave de acesso ou aplicativo autenticador, além da senha. Isso não pode ser desligado.
      </p>
      {policy.isPending ? <p role="status" className="text-sm text-muted-foreground">Carregando a proteção da equipe...</p> : null}
      {policy.isError ? (
        <div role="alert" className="space-y-2 text-sm">
          <p>Não foi possível carregar a proteção da equipe.</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void policy.refetch()}>Tentar de novo</Button>
        </div>
      ) : null}
      {policy.data ? (
        <div className="flex items-center gap-3 rounded-lg border border-border bg-card p-3">
          <Switch id="second-factor-for-all" checked={policy.data.requiredForAll} disabled={saving} onCheckedChange={(checked) => void save(checked)} />
          <Label htmlFor="second-factor-for-all">Pedir também de todas as outras pessoas da empresa</Label>
        </div>
      ) : null}
      {notice ? <p role={notice.tone === "ok" ? "status" : "alert"} className={notice.tone === "ok" ? "text-sm" : "text-sm text-destructive"}>{notice.text}</p> : null}
      <PendingProtectionList companyId={companyId} />
      <SecondFactorRequestList
        source={source}
        intro="Estas pessoas da sua equipe perderam o aparelho ou não reconhecem a verificação. Fale com cada uma por outro meio antes de liberar: a senha atual cai, e ela cria outra pelo link do e-mail."
      />
    </section>
  );
}
