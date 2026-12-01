import type { TermKey } from "@/app/modules/branch-profiles";
import { useBranchProfile } from "@/features/branch/useBranchProfile";

/** Palavra da interface no vocabulário do ramo da empresa (ex.: `item` → "Produto" ou "Serviço"). */
export function useTerm(key: TermKey): string {
  return useBranchProfile().terms[key];
}
