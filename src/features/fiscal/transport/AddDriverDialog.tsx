import { useState } from "react";

import { Field } from "@/components/ds/Field";
import { FieldError, NativeSelect } from "@/features/catalog/fields";

import type { FiscalDocument } from "../api";

import { previewAddDriver, type DriverPreview, type MdfeEventResult } from "./api";
import { EventDialog } from "./EventDialog";
import { outcomeText, useEventFlow } from "./event-flow";
import { useAddMdfeDriver, useDrivers } from "./hooks";

export interface AddDriverDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  document: FiscalDocument;
  /** Condutores que o MDF-e já tem (do manifesto e os incluídos por evento): não são oferecidos de novo. */
  includedDriverIds: readonly string[];
}

/**
 * F4-M8a — incluir condutor no MDF-e autorizado (evento 110114). O CPF só aparece mascarado (o servidor nunca devolve o número
 * inteiro). "Incluído" só quando o servidor devolve o evento registrado; sem resposta final a tela diz que a autoridade ainda não confirmou.
 */
export function AddDriverDialog({ open, onOpenChange, document, includedDriverIds }: AddDriverDialogProps) {
  const drivers = useDrivers(open);
  const [driverId, setDriverId] = useState("");
  const [error, setError] = useState<string | undefined>();
  const add = useAddMdfeDriver(document.id);
  const options = (drivers.data ?? []).filter((driver) => driver.active && !includedDriverIds.includes(driver.id));

  const flow = useEventFlow<DriverPreview, MdfeEventResult>({
    prefix: "incluir-condutor",
    fingerprint: driverId,
    loadPreview: () => previewAddDriver(document.id, driverId),
    confirm: (preview, idempotencyKey) => add.mutateAsync({ driverId, previewHash: preview.previewHash, idempotencyKey }),
  });

  const check = () => {
    if (!driverId) {
      setError("Escolha o condutor que entra no MDF-e.");
      return;
    }
    setError(undefined);
    void flow.check();
  };

  return (
    <EventDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Incluir condutor"
      description="Acrescenta um condutor ao MDF-e já autorizado. Nada é enviado até você conferir e confirmar."
      flow={flow}
      onCheck={check}
      confirmLabel="Incluir o condutor"
      resultLabel="Resultado da inclusão"
      previewView={(preview) => (
        <>
          <p className="font-medium">{preview.driver.name} · {preview.driver.cpfMasked}</p>
          <p className="text-xs text-muted-foreground">Fonte: {preview.source}</p>
        </>
      )}
      resultView={(result) => outcomeText(result.outcome, {
        done: "Condutor incluído no MDF-e.",
        rejected: "O condutor não foi incluído.",
        waiting: "A autoridade ainda não confirmou a inclusão do condutor. O DZ23 consulta de novo sozinho; você não precisa pedir outra vez.",
      })}
    >
      <div className="space-y-1">
        <Field label="Condutor">
          <NativeSelect value={driverId} onChange={(event) => setDriverId(event.target.value)} aria-invalid={error ? true : undefined}>
            <option value="">Escolha o condutor</option>
            {options.map((driver) => <option key={driver.id} value={driver.id}>{driver.name} ({driver.cpfMasked})</option>)}
          </NativeSelect>
        </Field>
        <FieldError id="erro-condutor" message={error} />
        {drivers.isError ? <p role="alert" className="text-xs text-danger">Não foi possível ler os condutores. Feche e abra de novo.</p> : null}
        {drivers.isSuccess && options.length === 0 ? <p className="text-xs text-muted-foreground">Todos os condutores ativos já estão no MDF-e. Cadastre outro em Configurações fiscais.</p> : null}
      </div>
    </EventDialog>
  );
}
