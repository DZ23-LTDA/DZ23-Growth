import { useState } from "react";
import { Search } from "lucide-react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/features/catalog/fields";
import { partyResultsHook } from "@/features/finance/hooks";
import { SearchPicker } from "@/features/sales/SearchPicker";

import { FISCAL_STATUSES, type FiscalEstablishment, type FiscalStatus } from "./api";
import type { FiscalFilterValues } from "./filter-values";

const STATUS_FILTER_LABELS: Record<FiscalStatus, string> = {
  rascunho: "Rascunhos",
  enviando: "Enviando",
  processando: "Processando",
  autorizada: "Autorizadas",
  rejeitada: "Rejeitadas",
  denegada: "Denegadas",
  erro_envio: "Não enviadas",
  cancelamento_pendente: "Cancelamento em andamento",
  cancelada: "Canceladas",
  situacao_incerta: "Situação incerta",
  em_contingencia: "Em contingência",
};

const useCustomerResults = partyResultsHook("receber");

export interface FiscalFiltersProps {
  values: FiscalFilterValues;
  onChange: (patch: Partial<FiscalFilterValues>) => void;
  onClear: () => void;
  filtered: boolean;
  /** Estabelecimentos da empresa (só quem vê a configuração fiscal os recebe; com um só, o filtro não aparece). */
  establishments: readonly FiscalEstablishment[];
  /** Quem não vê clientes não busca por cliente. */
  canPickCustomer: boolean;
}

/**
 * Filtros da lista de notas: busca (número, chave ou referência), situação e período de emissão (data do fato); em
 * "Mais filtros", estabelecimento e cliente. Quem filtra é o servidor: a tela só manda os valores.
 */
export function FiscalFilters({ values, onChange, onClear, filtered, establishments, canPickCustomer }: FiscalFiltersProps) {
  const showEstablishment = establishments.length > 1;
  const hasMore = showEstablishment || canPickCustomer;
  const [moreOpen, setMoreOpen] = useState(Boolean(values.establishmentId || values.partyId));

  return (
    <section aria-label="Filtros" className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_12rem_9rem_9rem_auto]">
        <Field label="Buscar">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden="true" />
            <Input className="pl-8" value={values.q} placeholder="Número, chave, referência ou cliente" onChange={(event) => onChange({ q: event.target.value })} />
          </div>
        </Field>
        <Field label="Situação">
          <NativeSelect value={values.status} onChange={(event) => onChange({ status: event.target.value as FiscalStatus | "" })}>
            <option value="">Todas</option>
            {FISCAL_STATUSES.map((status) => <option key={status} value={status}>{STATUS_FILTER_LABELS[status]}</option>)}
          </NativeSelect>
        </Field>
        <Field label="Emissão de"><Input type="date" value={values.from} onChange={(event) => onChange({ from: event.target.value })} /></Field>
        <Field label="Emissão até"><Input type="date" value={values.to} onChange={(event) => onChange({ to: event.target.value })} /></Field>
        <div className="flex items-end gap-2">
          {hasMore ? <Button type="button" variant="outline" aria-expanded={moreOpen} onClick={() => setMoreOpen((open) => !open)}>Mais filtros</Button> : null}
          {filtered ? <Button type="button" variant="ghost" onClick={onClear}>Limpar</Button> : null}
        </div>
      </div>
      {hasMore && moreOpen ? (
        <div className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-2">
          {showEstablishment ? (
            <Field label="Estabelecimento">
              <NativeSelect value={values.establishmentId} onChange={(event) => onChange({ establishmentId: event.target.value })}>
                <option value="">Todos</option>
                {establishments.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </NativeSelect>
            </Field>
          ) : null}
          {canPickCustomer ? (
            <SearchPicker
              label="Cliente"
              value={values.partyName}
              chosen={Boolean(values.partyId)}
              listLabel="Clientes encontrados"
              placeholder="Digite o nome"
              onChange={(text) => onChange({ partyName: text, partyId: "" })}
              onPick={(option) => onChange({ partyId: option.id, partyName: option.label })}
              useResults={useCustomerResults}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
