import { cn } from "@/lib/utils";

interface Props {
  value: "monthly" | "sixMonth" | "yearly";
  onChange: (v: "monthly" | "sixMonth" | "yearly") => void;
}

export function BillingCycleToggle({ value, onChange }: Props) {
  return (
    // F0-E1: com três ciclos e os selos de desconto, a linha passava da tela em 320/360px
    // (verify:responsivo). Em tela estreita quebra em duas linhas e encolhe o espaçamento.
    <div className="inline-flex max-w-full flex-wrap items-center justify-center gap-1 rounded-2xl border border-border bg-card p-1 shadow-sm sm:gap-2 sm:rounded-full">
      {(["monthly", "sixMonth", "yearly"] as const).map((opt) => {
        const active = value === opt;
        return (
          <button
            key={opt}
            type="button"
            onClick={() => onChange(opt)}
            className={cn(
              "relative whitespace-nowrap rounded-full px-3 py-1.5 text-sm font-medium transition-all sm:px-4",
              active
                ? "bg-primary text-primary-foreground shadow"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {opt === "monthly" ? "Mensal" : opt === "sixMonth" ? "Semestral" : "Anual"}
            {opt !== "monthly" && (
              <span
                className={cn(
                  "ml-2 rounded-full px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide",
                  active
                    ? "bg-primary-foreground/20 text-primary-foreground"
                    : "bg-emerald-100 text-emerald-700",
                )}
              >
                {opt === "sixMonth" ? "−15%" : "−30%"}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
