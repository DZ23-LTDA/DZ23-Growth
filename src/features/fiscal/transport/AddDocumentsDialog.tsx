import { useState } from "react";

import { Field } from "@/components/ds/Field";
import { Textarea } from "@/components/ui/textarea";
import { FiscalCodeField } from "@/features/catalog/FiscalCodeField";
import { FieldError } from "@/features/catalog/fields";

import type { FiscalDocument } from "../api";

import { previewAddDocuments, type DocumentsPreview, type MdfeEventResult } from "./api";
import { EventDialog } from "./EventDialog";
import { outcomeText, useEventFlow } from "./event-flow";
import { useAddMdfeDocuments } from "./hooks";
import { ibgeOf, invalidKeys, parseKeys } from "./labels";

export interface AddDocumentsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  document: FiscalDocument;
  /** Município de descarga do manifesto (ponto de partida do campo). */
  defaultCityIbge?: string;
}

/**
 * F4-M8a — incluir NF-e no MDF-e com carregamento posterior (evento 110115). A NF-e só conta quando o servidor devolve o evento
 * registrado com o protocolo; a chave é conferida aqui só na forma (44 posições, dígito verificador e modelo 55).
 */
export function AddDocumentsDialog({ open, onOpenChange, document, defaultCityIbge = "" }: AddDocumentsDialogProps) {
  const [city, setCity] = useState(defaultCityIbge);
  const [text, setText] = useState("");
  const [errors, setErrors] = useState<{ city?: string; keys?: string }>({});
  const add = useAddMdfeDocuments(document.id);
  const cityIbge = ibgeOf(city);
  const keys = parseKeys(text);

  const flow = useEventFlow<DocumentsPreview, MdfeEventResult>({
    prefix: "incluir-nfe-mdfe",
    fingerprint: JSON.stringify({ cityIbge, keys }),
    loadPreview: () => previewAddDocuments(document.id, { cityIbge: cityIbge ?? "", keys }),
    confirm: (preview, idempotencyKey) => add.mutateAsync({ cityIbge: cityIbge ?? "", keys, previewHash: preview.previewHash, idempotencyKey }),
  });

  const check = () => {
    const next: typeof errors = {};
    const wrong = invalidKeys(keys, "nfe");
    if (!cityIbge) next.city = "Informe o município de descarga (código IBGE de 7 dígitos).";
    if (keys.length === 0) next.keys = "Cole ao menos uma chave de NF-e.";
    else if (wrong.length > 0) next.keys = `A chave ${wrong[0]} não é uma chave de NF-e válida (confira as 44 posições e o dígito verificador).`;
    setErrors(next);
    if (Object.keys(next).length === 0) void flow.check();
  };

  return (
    <EventDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Incluir NF-e"
      description="Acrescenta NF-e ao MDF-e com carregamento posterior. Nada é enviado até você conferir e confirmar."
      flow={flow}
      onCheck={check}
      confirmLabel="Incluir as NF-e"
      resultLabel="Resultado da inclusão"
      previewView={(preview) => (
        <>
          <p className="font-medium">{keys.length} NF-e para o município {cityIbge}.</p>
          <p className="text-xs text-muted-foreground">Fonte: {preview.source}</p>
        </>
      )}
      resultView={(result) => outcomeText(result.outcome, {
        done: "NF-e incluídas no MDF-e.",
        rejected: "As NF-e não foram incluídas.",
        waiting: "A autoridade ainda não confirmou a inclusão das NF-e. O DZ23 consulta de novo sozinho; você não precisa pedir outra vez.",
      })}
    >
      <FiscalCodeField type="ibge_municipio" label="Município de descarga (IBGE)" value={city} onChange={setCity} {...(errors.city ? { error: errors.city } : {})} />
      <div className="space-y-1">
        <Field label="Chaves das NF-e (uma por linha)">
          <Textarea rows={4} value={text} onChange={(event) => setText(event.target.value)} aria-invalid={errors.keys ? true : undefined} />
        </Field>
        <FieldError id="erro-chaves-dfe" message={errors.keys} />
      </div>
    </EventDialog>
  );
}
