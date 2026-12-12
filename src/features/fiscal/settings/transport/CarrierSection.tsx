import { Loader2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";

import { dateTimeBr } from "../../detail/labels";
import { transportErrorInfo, type TransportErrorInfo } from "../../transport/api";
import { useCarrierSettings, useSaveCarrierRntrc } from "../../transport/hooks";
import { TransportProblemAlert } from "../../transport/shared";
import { ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote, type SectionEstablishment } from "../shared";

/**
 * F4-M8a + FIX-O9 (e) — transportador (RNTRC). O RNTRC (registro do transportador na ANTT, 8 dígitos) é cadastrado POR
 * ESTABELECIMENTO no servidor (`/api/fiscal/v2/carrier-settings/:establishmentId`, com a trilha de auditoria): a emissão pela Focus
 * usa este número; o emissor principal pode tê-lo no cofre dele. A tela só lê e grava o que o servidor confere: o formato (8
 * dígitos) é validado lá e a mensagem dele aparece como veio. Sem RNTRC, o CT-e e o MDF-e voltam com o aviso e nada é enviado.
 */
export function CarrierSection({ establishment }: { establishment: SectionEstablishment }) {
  const { can } = useAccess();
  const canEdit = can("fiscal_setup", "edit");
  const query = useCarrierSettings(establishment.id);
  const save = useSaveCarrierRntrc(establishment.id);
  const fieldRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  const [problem, setProblem] = useState<TransportErrorInfo | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const run = async (rntrc: string | null) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    setDone(null);
    try {
      const saved = await save.mutateAsync(rntrc);
      if (fieldRef.current) fieldRef.current.value = "";
      setDone(saved.rntrc ? `RNTRC salvo: ${saved.rntrc}.` : "RNTRC removido deste estabelecimento.");
    } catch (error) {
      setProblem(transportErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(fieldRef.current?.value.trim() ?? "");
  };

  return (
    <SettingsSection
      id="transportador"
      title="Transportador (RNTRC)"
      description={`Registro do transportador na ANTT, exigido no CT-e e no MDF-e de ${establishment.name}.`}
    >
      {query.isPending ? <SectionLoading title="Carregando o RNTRC…" /> : null}
      {query.isError ? <SectionProblem error={query.error} onRetry={() => void query.refetch()} /> : null}
      {query.data ? (
        <div className="space-y-3 text-sm">
          {query.data.rntrc ? (
            <p>
              RNTRC cadastrado: <span className="font-medium tabular-nums">{query.data.rntrc}</span>
              {query.data.updatedAt ? ` (alterado em ${dateTimeBr(query.data.updatedAt)}${query.data.updatedByName ? ` por ${query.data.updatedByName}` : ""})` : ""}.
            </p>
          ) : (
            <p>
              {`Nenhum RNTRC cadastrado para ${establishment.name}.`}
              {query.data.rntrcConfiguredAtEmitter ? " O emissor informou que tem o RNTRC no cofre dele." : " Sem ele, o CT-e e o MDF-e voltam com o aviso e nada é enviado."}
            </p>
          )}
          {canEdit ? (
            <form onSubmit={submit} noValidate aria-label="RNTRC do transportador" className="space-y-3 border-t border-border pt-3">
              <Field label="RNTRC do transportador (8 dígitos)">
                <Input ref={fieldRef} inputMode="numeric" autoComplete="off" maxLength={20} aria-invalid={problem ? true : undefined} />
              </Field>
              {problem ? <TransportProblemAlert info={problem} /> : null}
              {done ? <SuccessNote>{done}</SuccessNote> : null}
              <div className="flex flex-wrap gap-2">
                <Button type="submit" disabled={save.isPending} aria-busy={save.isPending}>
                  {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                  Salvar RNTRC
                </Button>
                {query.data.rntrc ? (
                  <Button type="button" variant="outline" disabled={save.isPending} onClick={() => void run(null)}>Remover o RNTRC</Button>
                ) : null}
              </div>
            </form>
          ) : (
            <ReadOnlyNote>Só quem pode editar as configurações fiscais grava o RNTRC. Peça a quem administra a empresa.</ReadOnlyNote>
          )}
        </div>
      ) : null}
    </SettingsSection>
  );
}
