import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useCompanyZone } from "@/contexts/company-zone";
import { centsLabel, planChoiceLabel } from "@/features/billing/plan-change-labels";
import { planChangeQueryKey } from "@/features/billing/usePlanChange";
import { toastFromApiError } from "@/lib/http/errorMapper";
import { formatInstant } from "@/lib/instante";
import { BillingApiClient, type BillingScope, type PlanChangeStatusDto, type PlanChoiceDto } from "@/services/billing/billing-api-client";

/** Término marcado, contestação em aberto ou mensalidade devolvida: o que aconteceu e o que fazer, sem precisar clicar em nada. */
export function SubscriptionNotices({ notices }: { notices: string[] }) {
  if (!notices.length) return null;
  return (
    <section aria-labelledby="subscription-notices-title" className="rounded-xl border border-border bg-card p-5 text-sm shadow-sm">
      <h2 id="subscription-notices-title" className="text-lg font-bold">Sobre a sua assinatura</h2>
      <ul className="mt-1 space-y-2 text-muted-foreground">
        {notices.map((notice) => <li key={notice} className="break-words">{notice}</li>)}
      </ul>
    </section>
  );
}

/** Plano semestral ou anual: quando renova e por quanto, até a data, com a opção de não renovar. */
export function RenewalNotice({ renewal, scope }: { renewal: PlanChangeStatusDto["renewal"]; scope: BillingScope }) {
  const zone = useCompanyZone();
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const stop = useMutation({
    mutationFn: (subscriptionId: string) => BillingApiClient.stopRenewal({ ...scope, subscriptionId }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: planChangeQueryKey(scope.companyId) });
      setAsking(false);
      toast.success("Seu plano não vai renovar. O acesso continua até o fim do que você já pagou.");
    },
    onError: (error) => toastFromApiError(error),
  });
  if (!renewal) return null;
  const date = formatInstant(renewal.at, zone, "data");
  const amount = centsLabel(renewal.amountCents);

  return (
    <section aria-labelledby="renewal-title" className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-card p-5 text-sm shadow-sm">
      <div className="min-w-0 flex-1 basis-60">
        <h2 id="renewal-title" className="text-lg font-bold">Renovação do seu plano</h2>
        <p className="mt-1 text-muted-foreground">{planChoiceLabel(renewal)} renova em {date}, por {amount}.</p>
      </div>
      <Button size="sm" variant="outline" onClick={() => setAsking(true)}>Não renovar</Button>
      <AlertDialog open={asking} onOpenChange={(open) => { if (!stop.isPending) setAsking(open); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Não renovar o plano?</AlertDialogTitle>
            <AlertDialogDescription>
              O acesso continua até {date}, e os {amount} não serão cobrados. Depois dessa data, a empresa fica sem plano. Se mudar de ideia antes, volte a renovar pelo portal de cobrança.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={stop.isPending}>Continuar renovando</AlertDialogCancel>
            <Button variant="destructive" disabled={stop.isPending} onClick={() => stop.mutate(renewal.subscriptionId)}>
              {stop.isPending ? "Cancelando a renovação…" : "Não renovar"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

/** Troca de plano marcada para o próximo período ou esperando pagamento, com a opção de desistir. */
export function PlanChangeNotice({ status, scope }: { status: PlanChangeStatusDto; scope: BillingScope }) {
  const zone = useCompanyZone();
  const queryClient = useQueryClient();
  const undo = useMutation({
    mutationFn: () => BillingApiClient.undoPlanChange(scope),
    onSuccess: (data) => {
      queryClient.setQueryData(planChangeQueryKey(scope.companyId), data);
      toast.success("Troca desfeita. O plano atual continua.");
    },
    onError: (error) => toastFromApiError(error),
  });
  const check = useMutation({
    mutationFn: async (waiting: PlanChoiceDto) => {
      await BillingApiClient.reconcilePayment(scope);
      return { waiting, now: await BillingApiClient.getPlanChange() };
    },
    onSuccess: ({ waiting, now }) => {
      queryClient.setQueryData(planChangeQueryKey(scope.companyId), now);
      void queryClient.invalidateQueries({ queryKey: ["billing", "license"] });
      if (now.pending) toast.info("A Stripe ainda não confirmou o pagamento. Tente de novo em alguns minutos.");
      else if (now.current?.planCode === waiting.planCode && now.current.interval === waiting.interval) toast.success("Pagamento confirmado. O plano novo já vale.");
      else toast.info("O prazo para pagar terminou. O plano atual continua, sem cobrança.");
    },
    onError: (error) => toastFromApiError(error),
  });
  const { scheduled, pending } = status;
  if (!scheduled && !pending) return null;

  return (
    <section aria-labelledby="plan-change-title" className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-card p-5 text-sm shadow-sm">
      <div className="min-w-0 flex-1">
        <h2 id="plan-change-title" className="text-lg font-bold">{pending ? "Troca de plano esperando pagamento" : "Troca de plano marcada"}</h2>
        <p className="mt-1 text-muted-foreground">
          {pending
            ? `${planChoiceLabel(pending)}: falta pagar ${centsLabel(pending.amountCents)} até ${formatInstant(pending.expiresAt, zone, "data-hora")}. Enquanto isso, o plano atual continua.`
            : scheduled!.waitsDispute
              ? `${planChoiceLabel(scheduled!)} está marcado, mas espera a contestação no banco terminar. Enquanto isso, o plano atual continua e renova pelo valor dele.`
              : `${planChoiceLabel(scheduled!)} passa a valer em ${formatInstant(scheduled!.effectiveAt, zone, "data")}. Até lá o plano atual continua.`}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {pending?.payUrl && <Button asChild size="sm"><a href={pending.payUrl} target="_blank" rel="noreferrer">Pagar agora</a></Button>}
        {pending && (
          <Button size="sm" variant="outline" disabled={check.isPending} onClick={() => check.mutate(pending)}>
            {check.isPending ? "Conferindo…" : "Conferir pagamento"}
          </Button>
        )}
        <Button size="sm" variant="outline" disabled={undo.isPending} onClick={() => undo.mutate()}>
          {undo.isPending ? "Desfazendo…" : "Desistir da troca"}
        </Button>
      </div>
    </section>
  );
}
