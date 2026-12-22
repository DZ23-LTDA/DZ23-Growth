import { useState } from "react";

import { Field } from "@/components/ds/Field";
import { Input } from "@/components/ui/input";

import { AbcChart } from "./AbcChart";
import type { AnalyticsFilters } from "./api";
import { useLocationOptions } from "./hooks";
import { NativeSelect } from "./parts";
import { ReplenishmentList } from "./ReplenishmentList";
import { TurnoverTable } from "./TurnoverTable";

/**
 * F5-F3 — aba Indicadores: curva ABC (Pareto + tabela), giro e cobertura, e reposição com sugestão de compra. Os filtros
 * ficam numa linha só, acima dos três blocos, e valem para os três. Sem datas, o servidor usa os últimos 30 dias.
 */
export function IndicatorsTab() {
  const locations = useLocationOptions();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [locationId, setLocationId] = useState("");
  const filters: AnalyticsFilters = { ...(from ? { from } : {}), ...(to ? { to } : {}), ...(locationId ? { locationId } : {}) };
  // FIX-O8 G-19: trocar o recorte (período ou depósito) recomeça os três blocos: página 1 e, na reposição, a seleção do pedido.
  const cut = `${from}|${to}|${locationId}`;

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="De" className="w-full sm:w-44">
          <Input type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
        </Field>
        <Field label="Até" className="w-full sm:w-44">
          <Input type="date" value={to} onChange={(event) => setTo(event.target.value)} />
        </Field>
        <Field label="Depósito" className="w-full sm:w-56">
          <NativeSelect value={locationId} onChange={(event) => setLocationId(event.target.value)}>
            <option value="">Toda a empresa</option>
            {locations.map((location) => <option key={location.id} value={location.id}>{location.label}</option>)}
          </NativeSelect>
        </Field>
        <p className="w-full text-xs text-muted-foreground">Sem datas, vale o período padrão: os últimos 30 dias até hoje.</p>
      </div>

      <section aria-labelledby="indicador-abc" className="space-y-3">
        <h2 id="indicador-abc" className="text-lg font-semibold">Curva ABC</h2>
        <AbcChart key={cut} filters={filters} />
      </section>
      <section aria-labelledby="indicador-giro" className="space-y-3">
        <h2 id="indicador-giro" className="text-lg font-semibold">Giro e cobertura</h2>
        <TurnoverTable key={cut} filters={filters} />
      </section>
      <section aria-labelledby="indicador-reposicao" className="space-y-3">
        <h2 id="indicador-reposicao" className="text-lg font-semibold">Reposição</h2>
        <ReplenishmentList key={cut} filters={filters} />
      </section>
    </div>
  );
}
