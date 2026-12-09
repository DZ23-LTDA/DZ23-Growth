import { useId } from "react";

import {
  BRANCH_LABELS,
  BRANCH_PROFILES,
  type BranchProfile,
  type BranchProfileKey,
} from "@/app/modules/branch-profiles";
import { MODULE_REGISTRY } from "@/app/modules/registry";
import type { ModuleId } from "@/app/modules/types";

const MODULE_LABELS = new Map<ModuleId, string>(MODULE_REGISTRY.map((entry) => [entry.id, entry.label]));

function labelOf(id: ModuleId): string {
  return MODULE_LABELS.get(id) ?? id;
}

/** Primeiro item do menu depois do Início, que é sempre o primeiro. */
function firstAfterHome(profile: BranchProfile): ModuleId | undefined {
  return profile.menuOrder.find((id) => id !== "inicio");
}

export interface BranchPreviewProps {
  /** Ramo gravado hoje; `null` no primeiro cadastro. */
  current: BranchProfileKey | null | undefined;
  /** Ramo que o dono está escolhendo. */
  next: BranchProfileKey;
}

/**
 * Prévia do que muda ao escolher um ramo (F1-A5; usada no cadastro da F1-F1 e nas
 * configurações). Deixa claro que nada é desligado (DEC-63).
 */
export function BranchPreview({ current, next }: BranchPreviewProps) {
  const headingId = useId();
  const highlightsId = useId();
  const nextProfile = BRANCH_PROFILES[next];
  const currentProfile = current ? BRANCH_PROFILES[current] : null;

  const nextFirst = firstAfterHome(nextProfile);
  const sameStart = currentProfile !== null && firstAfterHome(currentProfile) === nextFirst;
  const menuLine = nextFirst
    ? `${sameStart ? "O menu continua começando por" : "O menu passa a começar por"} ${labelOf(nextFirst)}`
    : null;

  return (
    <section aria-labelledby={headingId} className="space-y-3 rounded-lg border border-border bg-muted/40 p-4 text-sm">
      <h2 id={headingId} className="text-base font-semibold text-foreground">
        Como fica para {BRANCH_LABELS[next]}
      </h2>

      {menuLine ? <p className="text-foreground">{menuLine}</p> : null}

      {nextProfile.highlighted.length > 0 ? (
        <div className="space-y-1">
          <p id={highlightsId} className="text-muted-foreground">
            Em destaque para o seu ramo
          </p>
          <ul aria-labelledby={highlightsId} className="flex flex-wrap gap-2">
            {nextProfile.highlighted.map((id) => (
              <li key={id} className="rounded-md border border-border bg-background px-2 py-1 text-foreground">
                {labelOf(id)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <p className="text-foreground">
        Seus itens passam a se chamar <strong>{nextProfile.terms.item}</strong>.
      </p>

      <p className="font-medium text-foreground">Nada é desligado — o que não é do seu ramo fica em “Mais” e você pode fixar no menu.</p>
    </section>
  );
}
