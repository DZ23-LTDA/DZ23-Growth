import { TriangleAlert } from "lucide-react";

import { useOpenManifestAlerts } from "./hooks";

/**
 * F4-M8a — faixa "Manifestos abertos": quantos MDF-e autorizados continuam sem encerramento, como o servidor conta. O servidor
 * grava um alerta por MDF-e aberto por dia; vale o dia mais recente (quem já foi encerrado não volta a ser alertado). Sem alerta,
 * a faixa não aparece; se a consulta falhar, a faixa some em vez de afirmar "nenhum" (não sabemos).
 */
export function OpenManifestsBanner() {
  const alerts = useOpenManifestAlerts();
  const items = alerts.data ?? [];
  if (items.length === 0) return null;
  const latest = items.reduce((day, item) => (item.alertDate > day ? item.alertDate : day), "");
  const current = items.filter((item) => item.alertDate === latest);
  const count = new Set(current.map((item) => item.documentId)).size;
  const oldest = Math.max(...current.map((item) => item.openDays));
  return (
    <div role="status" aria-label="Manifestos abertos" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
      <p>
        <span className="font-medium">{count} {count === 1 ? "manifesto aberto" : "manifestos abertos"}</span>
        {`: o mais antigo está aberto há ${oldest} ${oldest === 1 ? "dia" : "dias"}. Encerre o MDF-e quando a viagem terminar.`}
      </p>
    </div>
  );
}
