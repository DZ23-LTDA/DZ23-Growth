import { useEffect } from "react";
import { useLocation } from "react-router";

import { useAccess } from "@/features/access/useAccess";
import { posUsedOnThisDevice } from "@/features/pos/storage-keys";
import { useTenant } from "@/hooks/useTenant";

const POS_PATH = "/dashboard/caixa";

/**
 * J2-D16: venda feita sem internet também sobe quando a pessoa abre OUTRA tela que não o caixa. Não desenha nada e só carrega o envio
 * (sob demanda) em aparelho que já abriu turno nesta empresa; no caixa, quem cuida da fila é a própria tela.
 */
export function PosQueueSync() {
  const { can } = useAccess();
  const { tenant } = useTenant();
  const { pathname } = useLocation();
  const companyId = tenant?.company?.id ?? "";
  const enabled = companyId !== "" && pathname !== POS_PATH && can("pos", "create");

  useEffect(() => {
    if (!enabled || !posUsedOnThisDevice(companyId)) return undefined;
    let alive = true;
    let sync: { stop(): void } | null = null;
    const start = () => {
      if (sync) return;
      // Sem internet o pedaço pode não carregar: a volta dela tenta de novo.
      void import("@/features/pos/auto-sync").then(({ startAutoSync }) => { if (alive && !sync) sync = startAutoSync(); }, () => undefined);
    };
    start();
    window.addEventListener("online", start);
    return () => {
      alive = false;
      window.removeEventListener("online", start);
      sync?.stop();
    };
  }, [enabled, companyId]);
  return null;
}
