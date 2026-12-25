import { Loader2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";

import { dateTimeBr } from "../../detail/labels";
import { transportErrorInfo, type CarrierSettings, type TransportErrorInfo } from "../../transport/api";
import { useCarrierSettings, useSaveCarrierRntrc } from "../../transport/hooks";
import { TransportProblemAlert } from "../../transport/shared";
import { ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote, type SectionEstablishment } from "../shared";

/**
 * FIX-O16 (itens 1 e 3): a situação mostrada é a do emissor do CT-e deste estabelecimento (o servidor pergunta a ele). Três
 * casos: declarou que tem o RNTRC no cofre; ainda não declarou; não foi possível perguntar agora (fora do ar) — este último
 * nunca vira "não", e oferece conferir de novo. FIX-O18 (R7): CT-e e MDF-e podem sair por emissores diferentes; a tela só afirma o que
 * leu (o emissor do CT-e) — o do MDF-e é conferido na emissão.
 */
function EmitterRntrcStatus({ settings, onRetry, retrying }: { settings: CarrierSettings; onRetry: () => void; retrying: boolean }) {
  if (settings.rntrcEmitterUnavailable) {
    return (
      <div className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3" role="status">
        <p>
          Não foi possível confirmar agora com o emissor do CT-e deste estabelecimento se o RNTRC está no cofre dele. Tente de novo em
          instantes; enquanto isso, o CT-e deste estabelecimento não é enviado. O MDF-e é conferido com o emissor dele na hora de emitir.
        </p>
        <Button type="button" size="sm" variant="outline" onClick={onRetry} disabled={retrying} aria-busy={retrying}>Conferir de novo</Button>
      </div>
    );
  }
  return (
    <p>
      {settings.rntrcConfiguredAtEmitter
        ? "O emissor do CT-e deste estabelecimento informou que tem o RNTRC no cofre dele."
        : "O emissor do CT-e deste estabelecimento ainda não informou ter o RNTRC no cofre dele."}
    </p>
  );
}

/**
 * F4-M8a + FIX-O9 (e) — transportador (RNTRC). O RNTRC (registro do transportador na ANTT, 8 dígitos) é cadastrado POR
 * ESTABELECIMENTO no servidor (`/api/fiscal/v2/carrier-settings/:establishmentId`, com a trilha de auditoria) e vai no pedido do CT-e e do
 * MDF-e (JUNCAO-R27-W1); só sem ele importa o que o emissor diz ter guardado. A tela só lê e grava o que o servidor confere: o formato (8
 * dígitos) é validado lá e a mensagem dele aparece como veio. Sem RNTRC, o CT-e volta com o aviso e nada é enviado; no MDF-e, só o
 * de quem presta o serviço de transporte (emitente prestador) precisa dele — o MDF-e de carga própria sai sem RNTRC.
 */
export function CarrierSection({ establishment }: { establishment: SectionEstablishment }) {
  const companyZone = useCompanyZone();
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
              {query.data.updatedAt ? ` (alterado em ${dateTimeBr(query.data.updatedAt, companyZone)}${query.data.updatedByName ? ` por ${query.data.updatedByName}` : ""})` : ""}.
            </p>
          ) : (
            <p>{`Nenhum RNTRC cadastrado para ${establishment.name}.`}</p>
          )}
          {query.data.rntrc ? (
            <p>Este número vai no CT-e e no MDF-e de {establishment.name}.</p>
          ) : (
            <EmitterRntrcStatus settings={query.data} onRetry={() => void query.refetch()} retrying={query.isFetching} />
          )}
          {!query.data.rntrc && !query.data.rntrcConfiguredAtEmitter && !query.data.rntrcEmitterUnavailable ? (
            <p className="text-muted-foreground">Sem o RNTRC, o CT-e volta com o aviso e nada é enviado. O MDF-e é conferido com o emissor dele na hora de emitir.</p>
          ) : null}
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
