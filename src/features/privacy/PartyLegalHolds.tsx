import { useId, useState } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCompanyZone } from "@/contexts/company-zone";
import { NativeSelect } from "@/features/catalog/fields";
import { formatDateBR } from "@/features/parties/format";

import { announceResumed } from "./announce-resumed";
import { LEGAL_HOLD_LABELS, privacyErrorMessage, type LegalHold, type LegalHoldReason } from "./api";
import { useLegalHolds, useOpenLegalHold, useReleaseLegalHold } from "./hooks";

/**
 * R-SEG-19 — processos ligados à pessoa. Enquanto houver um aberto, o apagamento dos dados dela espera; encerrar retoma na hora.
 * Só para quem administra os pedidos de privacidade (o servidor confere de novo).
 */
export function PartyLegalHolds({ partyId }: { partyId: string }) {
  const zone = useCompanyZone();
  const titleId = useId();
  const reasonId = useId();
  const referenceId = useId();
  const phonesId = useId();
  const holds = useLegalHolds(partyId);
  const open = useOpenLegalHold(partyId);
  const release = useReleaseLegalHold();
  const [adding, setAdding] = useState(false);
  const [closing, setClosing] = useState<string | null>(null);
  const [reason, setReason] = useState<LegalHoldReason>("processo_judicial");
  const [reference, setReference] = useState("");
  const [phones, setPhones] = useState("");
  const items = holds.data?.items ?? [];
  const unreadable = holds.data?.unreadablePhones ?? [];

  const add = () => {
    if (open.isPending) return;
    open.mutate({ reason, reference, previousPhones: phones }, {
      onSuccess: () => { toast.success("Processo registrado", { description: "O apagamento dos dados desta pessoa espera até ele ser encerrado." }); setAdding(false); setReference(""); setPhones(""); },
      onError: (error) => toast.error("Não foi possível registrar o processo", { description: privacyErrorMessage(error, "Tente de novo em instantes.") }),
    });
  };
  const close = (hold: LegalHold) => release.mutate(hold.id, {
    onSuccess: ({ resumed }) => {
      setClosing(null);
      toast.success("Processo encerrado");
      resumed.forEach(announceResumed);
    },
    onError: (error) => toast.error("Não foi possível encerrar o processo", { description: privacyErrorMessage(error, "Tente de novo em instantes.") }),
  });

  return (
    <section className="space-y-2" aria-labelledby={titleId}>
      <h3 id={titleId} className="text-sm font-semibold text-foreground">Processos ligados a esta pessoa</h3>
      <p className="text-sm text-muted-foreground">Registre aqui processo na Justiça, fiscalização ou parcelamento que envolva os dados dela. Enquanto estiver aberto, nada é apagado.</p>
      {unreadable.length > 0 ? (
        <p role="note" className="break-words rounded-md border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">
          Não dá para ler {unreadable.length === 1 ? "este telefone" : "estes telefones"} do cadastro: {unreadable.join("; ")}. Corrija na ficha, com DDD (ou, se for de outro país, com + e o código do país): sem isso, as conversas desse número não são encontradas nem ficam guardadas por um processo.
        </p>
      ) : null}
      {holds.isPending ? <ScreenState kind="loading" title="Carregando os processos…" /> : holds.isError ? (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os processos" description="Confira a internet e tente de novo." action={{ label: "Tentar de novo", onClick: () => void holds.refetch() }} />
      ) : items.length === 0 ? <p className="text-sm text-muted-foreground">Nenhum processo registrado.</p> : (
        <ul aria-label="Processos ligados a esta pessoa" className="space-y-2">
          {items.map((hold) => {
            const name = `${LEGAL_HOLD_LABELS[hold.reason]}${hold.reference ? ` ${hold.reference}` : ""}`;
            return (
              <li key={hold.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 text-sm">
                <span className="min-w-0 break-words text-foreground">
                  {name} · {hold.releasedAt ? `encerrado em ${formatDateBR(hold.releasedAt, zone)}` : `aberto, registrado em ${formatDateBR(hold.createdAt, zone)}`}
                </span>
                {hold.releasedAt ? null : closing === hold.id ? (
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-foreground">Encerrar? Os apagamentos que esperavam por ele continuam agora e não têm volta.</span>
                    <Button type="button" size="sm" variant="destructive" disabled={release.isPending} aria-label={`Confirmar o encerramento: ${name}`} onClick={() => close(hold)}>{release.isPending ? "Encerrando…" : "Encerrar"}</Button>
                    <Button type="button" size="sm" variant="outline" disabled={release.isPending} onClick={() => setClosing(null)}>Cancelar</Button>
                  </span>
                ) : (
                  <Button type="button" size="sm" variant="outline" aria-label={`Encerrar: ${name}`} onClick={() => setClosing(hold.id)}>Encerrar processo</Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {adding ? (
        <form className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-2" aria-label="Registrar processo" onSubmit={(event) => { event.preventDefault(); add(); }}>
          <Field label="Tipo" id={reasonId}>
            <NativeSelect value={reason} onChange={(event) => setReason(event.target.value as LegalHoldReason)}>
              {Object.entries(LEGAL_HOLD_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </NativeSelect>
          </Field>
          <Field label="Número ou referência (opcional)" id={referenceId}>
            <Input value={reference} maxLength={200} autoComplete="off" onChange={(event) => setReference(event.target.value)} />
          </Field>
          <Field className="sm:col-span-2" label="Telefones antigos (opcional)" id={phonesId}>
            <Input value={phones} maxLength={400} autoComplete="off" aria-describedby={`${phonesId}-ajuda`} onChange={(event) => setPhones(event.target.value)} />
          </Field>
          <p id={`${phonesId}-ajuda`} className="text-sm text-muted-foreground sm:col-span-2">As conversas dos telefones do cadastro já ficam guardadas. Se a pessoa usou outro número antes, escreva aqui com DDD (ou, se for de outro país, com + e o código do país), separados por vírgula; sem isso, as conversas dele podem ser apagadas.</p>
          <div className="flex flex-wrap gap-2 sm:col-span-2">
            <Button type="submit" size="sm" disabled={open.isPending}>{open.isPending ? "Registrando…" : "Registrar"}</Button>
            <Button type="button" size="sm" variant="outline" disabled={open.isPending} onClick={() => setAdding(false)}>Cancelar</Button>
          </div>
        </form>
      ) : (
        <Button type="button" size="sm" variant="outline" onClick={() => setAdding(true)}>Registrar processo</Button>
      )}
    </section>
  );
}
