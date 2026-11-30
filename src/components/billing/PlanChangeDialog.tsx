import { useEffect, useState } from "react";
import { ArrowRight, Check, Loader2, Sparkles, TriangleAlert } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useSubscription } from "@/features/billing/useSubscription";
import type { BillingCycle, SubscriptionPlanId } from "@/types/subscription";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  toPlanId: SubscriptionPlanId | null;
  cycle: BillingCycle;
}

const MIGRATION_STEPS = [
  "Preparando migração...",
  "Liberando recursos...",
  "Atualizando permissões...",
  "Sincronizando licença...",
  "Concluído.",
];

function formatBRL(v: number | null) {
  if (v === null) return "Configuração pendente";
  return v.toLocaleString("pt-BR", { style: "currency", currency: "BRL", minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function PlanChangeDialog({ open, onOpenChange, toPlanId, cycle }: Props) {
  const { buildPreview, changePlan } = useSubscription();
  const [stage, setStage] = useState<"preview" | "migrating" | "done">("preview");
  const [step, setStep] = useState(0);

  useEffect(() => {
    if (open) {
      setStage("preview");
      setStep(0);
    }
  }, [open, toPlanId]);

  if (!toPlanId) return null;
  const preview = buildPreview(toPlanId, cycle);
  const { fromPlan, toPlan, unlockedFeatures, lostFeatures, isDowngrade, yearlySavings } = preview;

  async function runMigration() {
    if (!toPlanId) return;
    setStage("migrating");
    for (let i = 0; i < MIGRATION_STEPS.length - 1; i++) {
      setStep(i);
      await new Promise((r) => setTimeout(r, 550));
    }
    await changePlan(toPlanId, cycle);
    setStep(MIGRATION_STEPS.length - 1);
    setStage("done");
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {isDowngrade ? (
              <>
                <TriangleAlert className="h-5 w-5 text-amber-500" />
                Downgrade de plano
              </>
            ) : (
              <>
                <Sparkles className="h-5 w-5 text-primary" />
                Upgrade de plano
              </>
            )}
          </DialogTitle>
          <DialogDescription>
            {isDowngrade
                ? "Você está reduzindo seu plano. Confira o que ficará indisponível."
                : "Confira o que você libera ao atualizar."}
          </DialogDescription>
        </DialogHeader>

        {stage === "preview" && (
          <div className="space-y-5 animate-fade-in">
            <div className="flex items-center justify-between gap-4 rounded-xl bg-muted/50 p-4">
              <div className="text-center">
                <div className="text-xs uppercase text-muted-foreground">Atual</div>
                <div className="mt-1 text-lg font-semibold">
                  {fromPlan.emoji} {fromPlan.name}
                </div>
              </div>
              <ArrowRight className="h-5 w-5 shrink-0 text-muted-foreground" />
              <div className="text-center">
                <div className="text-xs uppercase text-muted-foreground">Novo</div>
                <div className="mt-1 text-lg font-semibold">
                  {toPlan.emoji} {toPlan.name}
                </div>
              </div>
              <div className="text-center">
                <div className="text-xs uppercase text-muted-foreground">
                  {cycle === "yearly" ? "Anual" : cycle === "sixMonth" ? "Semestral" : "Mensal"}
                </div>
                <div className="mt-1 text-lg font-bold">
                  {formatBRL(cycle === "yearly" ? toPlan.price.yearlyTotal : cycle === "sixMonth" ? toPlan.price.sixMonthTotal : toPlan.price.monthly)}
                </div>
                {yearlySavings && yearlySavings > 0 && (
                  <div className="text-[11px] font-medium text-emerald-600">
                    Economia {formatBRL(yearlySavings)}/ano
                  </div>
                )}
              </div>
            </div>

            {unlockedFeatures.length > 0 && (
              <div>
                <div className="mb-2 text-sm font-semibold text-emerald-700">
                  ✨ Recursos liberados ({unlockedFeatures.length})
                </div>
                <ul className="grid grid-cols-1 gap-1 text-sm sm:grid-cols-2">
                  {unlockedFeatures.map((f) => (
                    <li key={f.id} className="flex items-center gap-2">
                      <Check className="h-4 w-4 text-emerald-600" /> {f.label}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {lostFeatures.length > 0 && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 p-4">
                <div className="mb-2 text-sm font-semibold text-amber-800">
                  ⚠ Ficarão indisponíveis ({lostFeatures.length})
                </div>
                <ul className="grid grid-cols-1 gap-1 text-sm sm:grid-cols-2">
                  {lostFeatures.map((f) => (
                    <li key={f.id} className="flex items-center gap-2 text-amber-900">
                      • {f.label}
                    </li>
                  ))}
                </ul>
                <p className="mt-3 text-xs text-amber-800">
                  Os dados permanecem armazenados. As funcionalidades ficam indisponíveis até novo upgrade.
                </p>
              </div>
            )}
          </div>
        )}

        {stage === "migrating" && (
          <div className="space-y-3 py-6 animate-fade-in">
            {MIGRATION_STEPS.slice(0, -1).map((label, i) => (
              <div
                key={label}
                className={cn(
                  "flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors",
                  i < step && "text-muted-foreground",
                  i === step && "bg-primary/5 font-medium text-primary",
                )}
              >
                {i < step ? (
                  <Check className="h-4 w-4 text-emerald-600" />
                ) : i === step ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <span className="h-4 w-4 rounded-full border-2 border-muted-foreground/30" />
                )}
                {label}
              </div>
            ))}
          </div>
        )}

        {stage === "done" && (
          <div className="flex flex-col items-center gap-3 py-6 animate-scale-in">
            <div className="grid h-14 w-14 place-items-center rounded-full bg-emerald-100">
              <Check className="h-7 w-7 text-emerald-600" />
            </div>
            <div className="text-center">
              <div className="text-lg font-bold">Migração concluída</div>
              <div className="text-sm text-muted-foreground">
                Você agora está no plano {toPlan.emoji} {toPlan.name}.
              </div>
            </div>
          </div>
        )}

        <DialogFooter>
          {stage === "preview" && (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                Cancelar
              </Button>
              <Button onClick={runMigration} variant={isDowngrade ? "destructive" : "default"}>
                {isDowngrade ? "Confirmar downgrade" : "Atualizar plano"}
              </Button>
            </>
          )}
          {stage === "done" && (
            <Button onClick={() => onOpenChange(false)}>Continuar</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
