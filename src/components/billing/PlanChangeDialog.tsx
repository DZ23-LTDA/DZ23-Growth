import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, TriangleAlert } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useCompanyZone } from "@/contexts/company-zone";
import { CYCLE_PERIOD, centsLabel, planChoiceLabel } from "@/features/billing/plan-change-labels";
import { useSubscription } from "@/features/billing/useSubscription";
import { friendlyMessage } from "@/lib/http/errorMapper";
import { formatInstant } from "@/lib/instante";
import {
  BillingApiClient,
  type PlanChangeQuoteDto,
  type PlanChangeResultDto,
  type PlanChoiceDto,
} from "@/services/billing/billing-api-client";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  current: PlanChoiceDto;
  target: PlanChoiceDto;
}

const LIMIT_TEXT: Record<PlanChangeQuoteDto["limits"][number]["key"], (used: number, limit: number) => string> = {
  users: (used, limit) => `Usuários: o plano novo permite ${limit} e hoje são ${used}. Desative ${used - limit} em Usuários.`,
  companies: (used, limit) => `Empresas: o plano novo permite ${limit} e hoje são ${used}. Reveja ${used - limit} em Empresas.`,
};

/** Troca de plano na mesma assinatura. Os valores vêm da Stripe; o plano só muda com a cobrança confirmada. */
export function PlanChangeDialog({ open, onOpenChange, current, target }: Props) {
  const zone = useCompanyZone();
  const queryClient = useQueryClient();
  const { billingScope, buildPreview } = useSubscription();
  const choice = { planCode: target.planCode, interval: target.interval };
  const quote = useQuery({
    queryKey: ["billing", "plan-change-quote", billingScope.companyId, target.planCode, target.interval],
    queryFn: () => BillingApiClient.previewPlanChange({ ...billingScope, ...choice }),
    enabled: open,
    // O valor muda com o dia: cada abertura calcula de novo.
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const change = useMutation({
    mutationFn: ({ amountNowCents, prorationDate }: PlanChangeQuoteDto) =>
      BillingApiClient.changePlan({ ...billingScope, ...choice, amountNowCents, ...(prorationDate === null ? {} : { prorationDate }) }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["billing", "plan-change"] });
      void queryClient.invalidateQueries({ queryKey: ["billing", "license"] });
    },
    // Recusou ou não confirmou: mostra o motivo e busca o valor de agora.
    onError: () => void quote.refetch(),
  });
  const { lostFeatures, unlockedFeatures } = buildPreview(target.planCode, target.interval);
  const day = (value: string | null) => formatInstant(value, zone, "data");
  const data = quote.data;
  const later = data?.timing === "next_period";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{change.data ? RESULT_TITLES[change.data.outcome] : "Trocar de plano"}</DialogTitle>
          <DialogDescription>
            {change.data ? planChoiceLabel(target) : `De ${planChoiceLabel(current)}, para ${planChoiceLabel(target)}`}.
          </DialogDescription>
        </DialogHeader>

        {change.data ? (
          <Result result={change.data} day={day} />
        ) : quote.isPending || (quote.isFetching && !data) ? (
          <p role="status" className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Calculando o valor…
          </p>
        ) : (
          <div className="space-y-4 text-sm">
            {change.isError && <p role="alert" className="font-medium text-destructive">{friendlyMessage(change.error)}</p>}
            {!data ? (
              <div className="space-y-3">
                {!change.isError && <p role="alert">{friendlyMessage(quote.error)}</p>}
                <Button size="sm" variant="outline" onClick={() => void quote.refetch()}>Calcular de novo</Button>
              </div>
            ) : (
              <>
                <dl className="grid gap-3 rounded-lg border border-border p-4 sm:grid-cols-2">
                  <div>
                    <dt className="text-muted-foreground">Paga agora</dt>
                    <dd className="text-xl font-bold">{centsLabel(data.amountNowCents)}</dd>
                    {data.creditLeftCents > 0 && (
                      <dd className="text-muted-foreground">Sobram {centsLabel(data.creditLeftCents)}: crédito para as próximas cobranças.</dd>
                    )}
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Passa a pagar</dt>
                    <dd className="text-xl font-bold">{centsLabel(data.recurringCents)}</dd>
                    <dd className="text-muted-foreground">
                      {CYCLE_PERIOD[data.interval]}{data.nextChargeAt ? `, a partir de ${day(data.nextChargeAt)}` : ""}
                    </dd>
                  </div>
                </dl>
                <p>
                  {later
                    ? `A troca vale a partir de ${day(data.effectiveAt)}. Até lá tudo continua como está, e você pode desistir. O período já pago não é devolvido.`
                    : data.amountNowCents > 0
                      ? "Você paga só a diferença deste período. O plano novo entra assim que o pagamento for confirmado; se ele for recusado, o plano atual continua."
                      : "O plano novo entra agora, sem cobrança neste momento."}
                </p>
                {data.replacesScheduled && <p>Esta troca substitui a que já estava marcada.</p>}
                {data.limits.length > 0 && (
                  <div role="note" className="space-y-1 rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-950">
                    <p className="flex items-center gap-2 font-semibold"><TriangleAlert className="h-4 w-4" aria-hidden /> O uso atual não cabe no plano novo</p>
                    <ul className="list-disc pl-5">
                      {data.limits.map(({ key, used, limit }) => <li key={key}>{LIMIT_TEXT[key](used, limit)}</li>)}
                    </ul>
                    <p>Nada é apagado. Enquanto passar do limite, não dá para incluir outros.</p>
                  </div>
                )}
                <Features title="Você ganha" items={unlockedFeatures} />
                <Features title="Deixa de ter (os dados continuam guardados)" items={lostFeatures} />
              </>
            )}
          </div>
        )}

        <DialogFooter>
          {change.data ? (
            <Button onClick={() => onOpenChange(false)}>Fechar</Button>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancelar</Button>
              {data && (
                <Button onClick={() => change.mutate(data)} disabled={change.isPending || quote.isFetching}>
                  {change.isPending
                    ? "Confirmando…"
                    : later
                      ? `Trocar em ${day(data.effectiveAt)}`
                      : data.amountNowCents > 0
                        ? `Pagar ${centsLabel(data.amountNowCents)} e trocar`
                        : "Trocar agora"}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const RESULT_TITLES: Record<PlanChangeResultDto["outcome"], string> = {
  applied: "Plano trocado",
  scheduled: "Troca marcada",
  payment_required: "Falta confirmar o pagamento",
};

function Result({ result, day }: { result: PlanChangeResultDto; day: (value: string) => string }) {
  if (result.outcome === "payment_required") {
    return (
      <div role="status" className="space-y-3 text-sm">
        <p>O pagamento de {centsLabel(result.amountCents)} foi recusado ou o banco pediu a sua confirmação. Você continua no plano atual, sem cobrança.</p>
        <p>Abra o pagamento e confirme no banco ou use outro cartão até {day(result.expiresAt)}, ou desista da troca na página de planos.</p>
        {result.payUrl && (
          <Button asChild size="sm"><a href={result.payUrl} target="_blank" rel="noreferrer">Concluir pagamento</a></Button>
        )}
      </div>
    );
  }
  return (
    <p role="status" className="flex items-start gap-2 text-sm">
      <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-hidden />
      {result.outcome === "applied"
        ? `Pronto. Agora vale ${planChoiceLabel(result)}.`
        : `${planChoiceLabel(result)} passa a valer em ${day(result.effectiveAt)}. Você pode desistir até lá na página de planos.`}
    </p>
  );
}

function Features({ title, items }: { title: string; items: Array<{ id: string; label: string }> }) {
  if (items.length === 0) return null;
  return (
    <div>
      <h3 className="font-semibold">{title}</h3>
      <ul className="mt-1 grid list-disc gap-1 pl-5 sm:grid-cols-2">
        {items.map((item) => <li key={item.id}>{item.label}</li>)}
      </ul>
    </div>
  );
}
