import { useId, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { useAccess } from "@/features/access/useAccess";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ApiError } from "@/lib/http/ApiError";

import { inventoryErrorInfo, type InventorySettings } from "./api";
import { useInventorySettings, useSaveInventorySettings } from "./hooks";
import { InlineError, QueryProblem } from "./parts";

/**
 * FIX-O7 P-e — Configurações › Estoque: "reservar no pedido de venda" e "dias de alerta de validade" da empresa
 * (`GET/PUT /api/inventory/v2/settings`). A tela mostra o que o servidor guardou e manda a escolha com a versão que leu: se
 * alguém salvou antes (409), avisa e recarrega os valores atuais em vez de gravar por cima. Quem decide quem grava é o servidor
 * (`inventory.edit`, empresa inteira; "só os seus" recebe 403).
 */
export function InventorySettingsForm() {
  const query = useInventorySettings();
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  if (query.isPending || (query.isError && !query.data)) return <QueryProblem query={query} loading="Carregando as configurações do estoque…" />;
  // A versão na chave refaz o formulário com os valores do servidor sempre que eles mudam (depois de salvar ou de um 409).
  return (
    <SettingsFields
      key={query.data.version}
      settings={query.data}
      notice={staleNotice}
      onSaved={() => setStaleNotice(null)}
      onStale={(message) => { setStaleNotice(message); void query.refetch(); }}
    />
  );
}

function SettingsFields({ settings, notice, onSaved, onStale }: {
  settings: InventorySettings;
  notice: string | null;
  onSaved: () => void;
  onStale: (message: string) => void;
}) {
  const formId = useId();
  const hintId = useId();
  const { can } = useAccess();
  const canEdit = can("inventory", "edit");
  const save = useSaveInventorySettings();
  const [reserve, setReserve] = useState(settings.reserveOnSalesOrder);
  const [daysText, setDaysText] = useState(String(settings.expiryAlertDays));
  const [problem, setProblem] = useState<string | null>(null);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!canEdit || save.isPending) return;
    setProblem(null);
    const text = daysText.trim();
    if (!/^\d+$/u.test(text)) return setProblem("Informe os dias de alerta como um número inteiro de dias (por exemplo, 30).");
    save.mutate({ reserveOnSalesOrder: reserve, expiryAlertDays: Number(text), expectedVersion: settings.version }, {
      onSuccess: () => { onSaved(); toast.success("Configurações do estoque salvas."); },
      onError: (error) => {
        const info = inventoryErrorInfo(error);
        // Outra pessoa salvou antes (409): recarrega os valores atuais e a pessoa decide de novo; nada é gravado por cima.
        if (error instanceof ApiError && error.httpStatus === 409) return onStale(`${info.message} Os valores atuais foram carregados de novo.`);
        setProblem(info.message);
      },
    });
  }

  return (
    <section aria-labelledby={`${formId}-titulo`} className="space-y-4 rounded-md border border-border p-4">
      <h2 id={`${formId}-titulo`} className="text-lg font-semibold">Reservas e validade</h2>
      <form id={formId} onSubmit={submit} noValidate className="space-y-4">
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4"
            checked={reserve}
            disabled={!canEdit}
            aria-describedby={hintId}
            onChange={(event) => setReserve(event.target.checked)}
          />
          <span>Reservar o estoque no pedido de venda</span>
        </label>
        <p id={hintId} className="text-xs text-muted-foreground">
          Ligado, o pedido de venda aberto já reserva a quantidade no depósito padrão de venda (ela sai do disponível).
        </p>
        <Field label="Dias de alerta de validade" className="w-full sm:w-64">
          <Input inputMode="numeric" autoComplete="off" value={daysText} disabled={!canEdit} onChange={(event) => setDaysText(event.target.value)} />
        </Field>
        <p className="text-xs text-muted-foreground">De 1 a 365. O lote entra no alerta de validade quando faltar este número de dias para vencer.</p>
        <InlineError>{problem ?? notice}</InlineError>
        {canEdit ? (
          <Button type="submit" disabled={save.isPending} aria-busy={save.isPending}>{save.isPending ? "Salvando…" : "Salvar configurações"}</Button>
        ) : (
          <p className="text-sm text-muted-foreground">Só quem edita o estoque muda estas opções. Peça a quem administra a empresa.</p>
        )}
      </form>
    </section>
  );
}
