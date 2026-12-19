import { useId, useMemo } from "react";

import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAccess } from "@/features/access/useAccess";
import { useCustomerSearch } from "@/features/sales/hooks";
import { SearchPicker, type SearchPickerOption } from "@/features/sales/SearchPicker";

import type { SaleDetails } from "./sale-details";

const VENDOR_MAX = 120;
const OBSERVATIONS_MAX = 500;

function useCustomerResults(term: string) {
  const query = useCustomerSearch(term);
  const data = useMemo(() => query.data?.map((customer): SearchPickerOption => {
    const document = typeof customer.document === "string" ? customer.document : customer.document?.value;
    return { id: customer.id, label: customer.name, detail: customer.tradeName ?? document };
  }), [query.data]);
  return { data, isFetching: query.isFetching, isError: query.isError, isSuccess: query.isSuccess };
}

/**
 * Campos da venda: cliente (busca de clientes já existente em Vendas; vazio = consumidor), vendedor e observações. Quem não vê
 * clientes vê só o nome trazido do orçamento, sem buscar (o servidor negaria a busca).
 */
export function SaleDetailsFields({ value, onChange }: { value: SaleDetails; onChange: (next: SaleDetails) => void }) {
  const { can } = useAccess();
  const canSearch = can("customers", "view");
  const id = useId();
  return (
    <fieldset className="space-y-2 rounded-md border p-2">
      <legend className="px-1 text-sm font-medium">Dados da venda</legend>
      {canSearch ? (
        <SearchPicker
          label="Cliente da venda"
          value={value.clientName}
          chosen={value.clientId !== null}
          placeholder="Nome, CPF ou CNPJ (vazio = consumidor)"
          listLabel="Clientes encontrados"
          useResults={useCustomerResults}
          onChange={(text) => onChange({ ...value, clientName: text, clientId: null })}
          onPick={(option) => onChange({ ...value, clientId: option.id, clientName: option.label })}
        />
      ) : (
        <div className="space-y-1">
          <label htmlFor={`${id}-cliente`} className="text-sm">Cliente da venda</label>
          <Input id={`${id}-cliente`} value={value.clientName} readOnly placeholder="Consumidor" />
        </div>
      )}
      <div className="space-y-1">
        <label htmlFor={`${id}-vendedor`} className="text-sm">Vendedor</label>
        <Input id={`${id}-vendedor`} maxLength={VENDOR_MAX} value={value.vendor} onChange={(event) => onChange({ ...value, vendor: event.target.value })} />
      </div>
      <div className="space-y-1">
        <label htmlFor={`${id}-obs`} className="text-sm">Observações da venda</label>
        <Textarea id={`${id}-obs`} rows={2} maxLength={OBSERVATIONS_MAX} value={value.observations} onChange={(event) => onChange({ ...value, observations: event.target.value })} />
      </div>
    </fieldset>
  );
}
