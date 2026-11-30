import { useMemo } from "react";
import { Slider } from "@/components/ui/slider";
import { PLAN_BY_ID, recommendPlanBySeats } from "@/features/billing/catalog";
import type { SubscriptionPlanId } from "@/types/subscription";

const STEPS = [1, 5, 10, 20, 50, 100];

interface Props {
  seats: number;
  onChange: (seats: number) => void;
  onRecommend?: (planId: SubscriptionPlanId) => void;
}

export function SeatSlider({ seats, onChange, onRecommend }: Props) {
  const recommended = useMemo(() => recommendPlanBySeats(seats), [seats]);
  const recPlan = PLAN_BY_ID[recommended];
  const selectedStepIndex = useMemo(() => {
    const exactIndex = STEPS.indexOf(seats);
    if (exactIndex >= 0) return exactIndex;
    return STEPS.reduce(
      (nearest, value, index) => Math.abs(value - seats) < Math.abs(STEPS[nearest]! - seats) ? index : nearest,
      0,
    );
  }, [seats]);

  return (
    <div className="rounded-2xl border border-border bg-card p-6 shadow-sm">
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-3">
        <div>
          <h3 className="text-lg font-semibold">Quantos colaboradores sua empresa possui?</h3>
          <p className="text-sm text-muted-foreground">
            Recomendamos o plano ideal conforme o tamanho do time.
          </p>
        </div>
        <div className="text-right">
          <div className="text-xs uppercase tracking-wider text-muted-foreground">Plano recomendado</div>
          <div className="text-lg font-bold text-primary">
            {recPlan.emoji} {recPlan.name}
          </div>
        </div>
      </div>

      <Slider
        value={[selectedStepIndex]}
        min={0}
        max={STEPS.length - 1}
        step={1}
        onValueChange={(v) => {
          const next = STEPS[v[0] ?? 0] ?? STEPS[0]!;
          onChange(next);
          onRecommend?.(recommendPlanBySeats(next));
        }}
        thumbAriaLabel="Quantidade de colaboradores"
        className="my-5"
      />
      <div className="flex justify-between text-[11px] text-muted-foreground">
        {STEPS.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => onChange(s)}
            className="rounded px-1.5 py-0.5 hover:bg-accent hover:text-foreground"
          >
            {s === 100 ? "100+" : s}
          </button>
        ))}
      </div>
      <div className="mt-4 text-center text-sm">
        <span className="text-muted-foreground">Você selecionou </span>
        <span className="font-semibold">{seats === 100 ? "100+" : seats} colaboradores</span>
      </div>
    </div>
  );
}
