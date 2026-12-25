import { useState } from "react";

import { FUSO_PADRAO } from "@/lib/date-br";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { Field } from "@/components/ds/Field";
import { Input } from "@/components/ui/input";
import { FiscalCodeField } from "@/features/catalog/FiscalCodeField";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import { useBusinessDayField } from "@/hooks/useBusinessDay";

import type { FiscalDocument } from "../api";
import { dateBr } from "../format";

import { previewClose, type ClosePreview, type Manifest, type MdfeEventResult } from "./api";
import { EventDialog } from "./EventDialog";
import { outcomeText, useEventFlow } from "./event-flow";
import { useCloseMdfe } from "./hooks";
import { ibgeOf, UFS } from "./labels";

export interface CloseManifestDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  document: FiscalDocument;
  /** O manifesto de origem: o fim do percurso é o ponto de partida dos campos (a pessoa confere e muda se for o caso). */
  manifest?: Manifest | null;
}

/**
 * F4-M8a — encerrar o MDF-e (evento 110112): UF, município e data do encerramento, prévia do servidor e confirmação com o
 * `previewHash`. "Encerrado" só aparece quando o servidor devolve o encerramento com o protocolo do evento; sem resposta final
 * da autoridade a tela diz que o pedido foi enviado e aguarda.
 */
export function CloseManifestDialog({ open, onOpenChange, document, manifest }: CloseManifestDialogProps) {
  const [uf, setUf] = useState(manifest?.endUf ?? "");
  const [city, setCity] = useState(manifest?.unloading.at(-1)?.cityIbge ?? "");
  // FUSO-3: a data do encerramento é a de BRASÍLIA (dtEnc do leiaute): o servidor recusa dia futuro contando por Brasília, então a
  // empresa em Noronha, já no dia seguinte, não pode receber o dia dela como sugestão. Acompanha a virada até a pessoa escolher.
  const closedField = useBusinessDayField({ timeZone: FUSO_PADRAO });
  const closedOn = closedField.value;
  const [errors, setErrors] = useState<{ uf?: string; city?: string; closedOn?: string }>({});
  const close = useCloseMdfe(document.id);
  const cityIbge = ibgeOf(city);

  const flow = useEventFlow<ClosePreview, MdfeEventResult>({
    prefix: "encerrar-mdfe",
    fingerprint: JSON.stringify({ uf, cityIbge, closedOn }),
    loadPreview: () => previewClose(document.id, { uf, cityIbge: cityIbge ?? "", closedOn }),
    confirm: (preview, idempotencyKey) => close.mutateAsync({ uf, cityIbge: cityIbge ?? "", closedOn, previewHash: preview.previewHash, idempotencyKey }),
  });

  const check = () => {
    const next: typeof errors = {};
    if (!uf) next.uf = "Escolha a UF de encerramento.";
    if (!cityIbge) next.city = "Informe o município de encerramento (código IBGE de 7 dígitos).";
    if (!closedOn) next.closedOn = "Informe a data do encerramento.";
    setErrors(next);
    if (Object.keys(next).length === 0) void flow.check();
  };

  return (
    <EventDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Encerrar MDF-e"
      description="Informe onde e quando a viagem terminou. Nada é enviado até você conferir e confirmar."
      flow={flow}
      onCheck={check}
      confirmLabel="Encerrar o MDF-e"
      resultLabel="Resultado do encerramento"
      previewView={(preview) => (
        <>
          <p className="font-medium">Encerrar em {uf}, município {cityIbge}, em {dateBr(closedOn)}.</p>
          <p className="text-xs text-muted-foreground">Fonte: {preview.source}</p>
        </>
      )}
      resultView={(result) => outcomeText(result.outcome, {
        done: result.closure.state === "encerrado"
          ? `MDF-e encerrado. Protocolo do evento: ${result.closure.protocol ?? result.outcome.protocol ?? "—"}.`
          : "Encerramento pedido: aguardando a autoridade. O DZ23 consulta de novo sozinho; você não precisa pedir outra vez.",
        rejected: "O MDF-e não foi encerrado.",
        waiting: "Encerramento pedido: aguardando a autoridade. O DZ23 consulta de novo sozinho; você não precisa pedir outra vez.",
      })}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Field label="UF de encerramento">
            <NativeSelect value={uf} onChange={(event) => setUf(event.target.value)} aria-invalid={errors.uf ? true : undefined}>
              <option value="">UF</option>
              {UFS.map((item) => <option key={item} value={item}>{item}</option>)}
            </NativeSelect>
          </Field>
          <FieldError id="erro-uf-encerramento" message={errors.uf} />
        </div>
        <div className="space-y-1">
          <Field label="Data do encerramento">
            <Input type="date" value={closedOn} onChange={(event) => closedField.set(event.target.value)} aria-invalid={errors.closedOn ? true : undefined} />
          </Field>
          <BusinessDayNotice day={closedField.day} />
          <FieldError id="erro-data-encerramento" message={errors.closedOn} />
        </div>
        <div className="sm:col-span-2">
          <FiscalCodeField type="ibge_municipio" label="Município de encerramento (IBGE)" value={city} onChange={setCity} {...(errors.city ? { error: errors.city } : {})} />
        </div>
      </div>
    </EventDialog>
  );
}
