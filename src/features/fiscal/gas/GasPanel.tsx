import { Gauge } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";

import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";

import { fiscalErrorInfo } from "../api";
import { dateBr } from "../format";
import { fiscalSetupLink } from "../paths";
import { UtilityCycleIssue } from "../utility/UtilityCycleIssue";

import { GAS_METER_TYPES, type GasUnit } from "./api";
import { useGasReadings, useGasUnits } from "./hooks";
import { formatDecimalText } from "./labels";
import { ReadingDialog } from "./ReadingDialog";

const meterText = (unit: GasUnit) => (unit.meter.equipmentType === "1"
  ? `Medidor${unit.meter.meterType ? ` · ${GAS_METER_TYPES.find(([code]) => code === unit.meter.meterType)?.[1] ?? unit.meter.meterType}` : ""}`
  : "Conversor");

/**
 * F4-M8b — NFGas (modelo 76) do ciclo do contrato e das leituras do medidor. A aba "Gás (NFGas)" é do ramo de gás canalizado (DEC-63);
 * em "Mais tipos" qualquer empresa com o modelo habilitado alcança a mesma tela. O consumo (atual − anterior) e a prévia dos impostos
 * vêm do servidor; a unidade consumidora e o medidor de cada contrato são cadastrados nas Configurações fiscais.
 */
export function GasPanel() {
  const { can } = useAccess();
  const canView = can("fiscal", "view");
  const units = useGasUnits(canView);

  const body = () => {
    if (!canView) return <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as notas fiscais. Peça acesso a quem administra a empresa." />;
    if (units.isPending) return <ScreenState kind="loading" title="Carregando as unidades consumidoras…" />;
    if (units.isError) {
      const info = fiscalErrorInfo(units.error);
      return info.forbidden ? (
        <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as notas fiscais. Peça acesso a quem administra a empresa." />
      ) : (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as unidades" description={info.message} action={{ label: "Tentar de novo", onClick: () => void units.refetch() }} />
      );
    }
    if ((units.data ?? []).length === 0) {
      return (
        <div className="space-y-3">
          <ScreenState kind="empty" headingLevel="h2" title="Nenhuma unidade consumidora cadastrada" description="A leitura do medidor e a NFGas dependem da unidade consumidora do contrato: instalação e medidor." />
          <Button asChild variant="outline" size="sm"><Link to={fiscalSetupLink("unidades-gas")}>Abrir o cadastro das unidades</Link></Button>
        </div>
      );
    }
    return (
      <div className="space-y-4">
        {(units.data ?? []).map((unit) => <UnitCard key={unit.id} unit={unit} />)}
      </div>
    );
  };

  return (
    <section aria-labelledby="gas-titulo" className="space-y-4">
      <div className="space-y-1">
        <h2 id="gas-titulo" className="text-lg font-semibold">Gás canalizado (NFGas)</h2>
        <p className="text-sm text-muted-foreground">A NFGas nasce do ciclo de cobrança do contrato e da leitura do medidor do mês. O consumo é calculado pelo servidor.</p>
      </div>
      {body()}
      {canView ? (
        <section aria-labelledby="gas-ciclos" className="space-y-3">
          <h3 id="gas-ciclos" className="font-semibold">Ciclos do contrato</h3>
          <UtilityCycleIssue model="nfgas" />
        </section>
      ) : null}
    </section>
  );
}

function UnitCard({ unit }: { unit: GasUnit }) {
  const { can } = useAccess();
  const canCreate = can("fiscal", "create");
  const readings = useGasReadings(unit.id);
  const [open, setOpen] = useState(false);
  const items = readings.data ?? [];
  const last = items.at(-1) ?? null;
  const titleId = `unidade-${unit.id}`;

  return (
    <section aria-labelledby={titleId} className="space-y-3 rounded-lg border border-border p-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h3 id={titleId} className="flex items-center gap-1.5 break-words font-semibold"><Gauge className="size-4 shrink-0" aria-hidden="true" />Unidade {unit.unitCode}</h3>
          <p className="text-xs text-muted-foreground">{meterText(unit)} · {unit.meter.serial}</p>
        </div>
        {canCreate && readings.isSuccess ? <Button type="button" size="sm" onClick={() => setOpen(true)}>Lançar leitura</Button> : null}
      </div>
      {readings.isPending ? <p role="status" className="text-muted-foreground">Carregando as leituras…</p> : null}
      {readings.isError ? (
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
          <p>Não foi possível carregar as leituras.</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void readings.refetch()}>Tentar de novo</Button>
        </div>
      ) : null}
      {readings.isSuccess && items.length === 0 ? <p className="text-muted-foreground">Nenhuma leitura lançada ainda. A primeira leitura é a base das seguintes.</p> : null}
      {readings.isSuccess && items.length > 0 ? (
        <ul aria-label="Leituras do medidor" className="divide-y divide-border rounded-md border border-border">
          {[...items].reverse().slice(0, 6).map((reading) => (
            <li key={reading.id} className="break-words p-2 tabular-nums">
              {`${dateBr(reading.readOn)} · leitura ${formatDecimalText(reading.currentDec)} (anterior ${formatDecimalText(reading.previousDec)}) · consumo ${formatDecimalText(reading.consumptionDec)}`}
            </li>
          ))}
        </ul>
      ) : null}
      {open ? <ReadingDialog open onOpenChange={setOpen} unit={unit} last={last} /> : null}
    </section>
  );
}
