import type { ReactNode } from "react";

import { MainLandmarkContext } from "@/components/layout/main-landmark-context";

/** F0-E1: o AppShell envolve as rotas com isto, porque ele já renderiza o <main>. */
export function MainLandmarkProvider({ children }: { children: ReactNode }) {
  return <MainLandmarkContext.Provider value={true}>{children}</MainLandmarkContext.Provider>;
}
