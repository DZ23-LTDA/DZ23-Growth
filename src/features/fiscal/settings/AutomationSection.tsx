import { Loader2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAccess } from "@/features/access/useAccess";

import { fiscalErrorInfo } from "../api";

import type { DeliverySettings } from "./api";
import { useDeliverySettings, usePutDeliverySettings } from "./hooks";
import { ProblemNote, ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote, type SectionEstablishment } from "./shared";
import { FIELD_ERROR, dateOnly } from "./text";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

/**
 * F4-I5 — envio automático da nota autorizada ao cliente e ao contador. Padrão: desligado. Ligar vale só para as notas
 * autorizadas depois do momento em que foi ligado (o servidor guarda a data de corte). Mudar exige `fiscal_setup.approve`.
 * A emissão automática (emitir sem a pessoa conferir a prévia) tem a seção própria, `AutoIssueSection`.
 */
export function AutomationSection({ establishment }: { establishment: SectionEstablishment }) {
  const { can } = useAccess();
  const canApprove = can("fiscal_setup", "approve");
  const settings = useDeliverySettings(establishment.id, true);

  return (
    <SettingsSection id="envio-automatico" title="Envio automático da nota" description={`Quando ligado, o DZ23 envia ao cliente e ao contador a nota autorizada de ${establishment.name}, com links curtos para o XML e o PDF.`}>
      {settings.isPending ? <SectionLoading title="Carregando o envio automático…" /> : null}
      {settings.isError ? <SectionProblem error={settings.error} onRetry={() => void settings.refetch()} /> : null}
      {settings.data ? <DeliveryForm key={settings.data.establishmentId} establishmentId={establishment.id} current={settings.data} canApprove={canApprove} /> : null}
    </SettingsSection>
  );
}

function DeliveryForm({ establishmentId, current, canApprove }: { establishmentId: string; current: DeliverySettings; canApprove: boolean }) {
  const companyZone = useCompanyZone();
  const save = usePutDeliverySettings(establishmentId);
  const busyRef = useRef(false);
  const nonceRef = useRef(0);
  const [customer, setCustomer] = useState(current.autoSendCustomer);
  const [accountant, setAccountant] = useState(current.autoSendAccountant);
  const [email, setEmail] = useState(current.accountantEmail ?? "");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ message: string; nonce: number } | null>(null);
  const [saved, setSaved] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const trimmed = email.trim();
    setSaved(false);
    if (accountant && trimmed === "") {
      setEmailError("Informe o e-mail do contador.");
      return;
    }
    if (trimmed !== "" && !EMAIL.test(trimmed)) {
      setEmailError("Esse e-mail não parece certo.");
      return;
    }
    setEmailError(null);
    busyRef.current = true;
    setProblem(null);
    try {
      await save.mutateAsync({ autoSendCustomer: customer, autoSendAccountant: accountant, accountantEmail: trimmed === "" ? null : trimmed });
      setSaved(true);
    } catch (error) {
      nonceRef.current += 1;
      setProblem({ message: fiscalErrorInfo(error).message, nonce: nonceRef.current });
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} noValidate aria-label="Envio automático" className="space-y-3">
      <div className="space-y-2">
        <div className="flex items-start gap-2">
          <Checkbox id="envio-cliente" checked={customer} disabled={!canApprove} onCheckedChange={(value) => setCustomer(value === true)} className="mt-0.5" />
          <Label htmlFor="envio-cliente" className="font-normal">Enviar a nota autorizada ao cliente</Label>
        </div>
        <div className="flex items-start gap-2">
          <Checkbox id="envio-contador" checked={accountant} disabled={!canApprove} onCheckedChange={(value) => setAccountant(value === true)} className="mt-0.5" />
          <Label htmlFor="envio-contador" className="font-normal">Enviar a nota autorizada ao contador</Label>
        </div>
      </div>
      <div className="max-w-md space-y-1">
        <Field label="E-mail do contador">
          <Input type="email" value={email} disabled={!canApprove} autoComplete="off" onChange={(event) => setEmail(event.target.value)} aria-invalid={emailError ? true : undefined} aria-describedby={emailError ? "envio-email-erro" : undefined} />
        </Field>
        {emailError ? <p id="envio-email-erro" className={FIELD_ERROR}>{emailError}</p> : null}
      </div>
      {current.autoSince ? <p className="text-sm text-muted-foreground">Ligado desde {dateOnly(current.autoSince, companyZone)}. Vale só para as notas autorizadas depois dessa data.</p> : <p className="text-sm text-muted-foreground">Vale só para as notas autorizadas depois de ligar; as anteriores não são enviadas sozinhas.</p>}
      {problem ? <ProblemNote focusKey={problem.nonce}>{problem.message}</ProblemNote> : null}
      {saved ? <SuccessNote>Envio automático salvo.</SuccessNote> : null}
      {canApprove ? (
        <Button type="submit" disabled={save.isPending} aria-busy={save.isPending}>
          {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          Salvar envio automático
        </Button>
      ) : (
        <ReadOnlyNote>Só quem aprova as configurações fiscais liga ou desliga o envio automático. Peça a quem administra a empresa.</ReadOnlyNote>
      )}
    </form>
  );
}
