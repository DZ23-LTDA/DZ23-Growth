import { useCompanyZone } from "@/contexts/company-zone";
import type { GuardDevice } from "./api";
import { formatDateTimeBR, plural } from "./format";

/**
 * F5-D7 (ADR-0008 §2.9) — o que a guarda do fechamento acusou: os aparelhos do terminal, quantas vendas cada um tem sem enviar
 * e a venda mais antiga (ou "sem sinal": aparelho sem notícia há mais de 5 minutos conta como talvez com venda pendente).
 */
export function GuardSummary({ devices, asAlert = false }: { devices: GuardDevice[]; asAlert?: boolean }) {
  const companyZone = useCompanyZone();
  return (
    <div role={asAlert ? "alert" : undefined} className="space-y-1 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
      <p className="font-medium">{`${plural(devices.length, "aparelho", "aparelhos")} deste caixa com vendas sem enviar ou sem sinal.`}</p>
      <ul className="space-y-1 text-xs">
        {devices.map((device) => (
          <li key={device.deviceId}>
            {`Aparelho final ${device.deviceId.slice(-4)}: ${plural(device.pendingCount, "venda sem enviar", "vendas sem enviar")}`}
            {device.oldestSoldAt ? `; a mais antiga de ${formatDateTimeBR(device.oldestSoldAt, companyZone)}` : ""}
            {device.lastHeartbeatAt ? `; último sinal ${formatDateTimeBR(device.lastHeartbeatAt, companyZone)}` : "; sem sinal recente"}
          </li>
        ))}
      </ul>
      <p className="text-xs">Sincronize os aparelhos ou peça a um gerente para forçar o fechamento.</p>
    </div>
  );
}
