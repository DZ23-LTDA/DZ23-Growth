import { AlertCircle, RefreshCw } from "lucide-react";

import { ScreenState } from "@/components/ds/ScreenState";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { resolveProviderStatusCards } from "@/pages/settings/integration-status";

import { ProviderHealthCard } from "./ProviderHealthCard";
import { useProviderStatuses } from "./hooks";

/**
 * F3-F1 (item 27 da F2) — seção "Financeiro e cobrança" da página de integrações: um cartão por
 * provedor (Open Finance, Pix, boleto/parceiro, cartão, e-mail, SMS, WhatsApp, índices do BCB,
 * Serasa e rotinas do financeiro), com o estado que o SERVIDOR informa. Sem resposta do servidor,
 * mostra a lista de reserva marcada "Não confirmado" (nada aparece como pronto) e "Tentar de novo".
 * Só para quem tem `settings.view`; "Verificar agora" só com `settings.edit` (e o servidor confirma).
 */
export function ProviderHealthSection() {
  const { allowed, canEdit, query } = useProviderStatuses();
  if (!allowed) return null;
  const now = new Date();
  const failed = query.isError;
  const cards = query.data ? resolveProviderStatusCards(query.data.items) : failed ? resolveProviderStatusCards(null) : [];
  const canCheck = canEdit && query.data?.canCheck === true;

  return (
    <section aria-labelledby="financeiro-e-cobranca" className="space-y-4">
      <div className="space-y-1">
        <h2 id="financeiro-e-cobranca" className="text-lg font-semibold">Financeiro e cobrança</h2>
        <p className="text-sm text-muted-foreground">
          Provedores de banco, cobrança, mensagens e consultas. A verificação é gratuita: não faz consulta paga nem mexe em dado de cliente.
        </p>
      </div>
      {query.isLoading ? <ScreenState kind="loading" title="Carregando: verificando provedores…" /> : null}
      {failed ? (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Não foi possível confirmar o estado dos provedores</AlertTitle>
          <AlertDescription className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <span>A lista abaixo é só de referência e não foi confirmada pelo servidor.</span>
            <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Tentar de novo
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {cards.length > 0 ? (
        <div data-testid="provider-health-grid" className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {cards.map((card) => <ProviderHealthCard key={card.id} card={card} canCheck={canCheck} now={now} />)}
        </div>
      ) : null}
    </section>
  );
}
