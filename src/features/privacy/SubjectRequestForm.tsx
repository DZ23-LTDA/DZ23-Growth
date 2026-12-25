import { CheckCircle2 } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import { formatDateBR } from "@/features/parties/format";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import {
  CHANNEL_LABELS,
  SUBJECT_REQUEST_CHANNELS,
  SUBJECT_REQUEST_TYPES,
  TYPE_LABELS,
  privacyErrorMessage,
  type SubjectRequest,
  type SubjectRequestChannel,
  type SubjectRequestType,
} from "./api";
import { useOpenSubjectRequest } from "./hooks";

export interface SubjectRequestFormProps {
  /** Cadastro ligado ao pedido (ficha da pessoa); sem ele, o pedido fica sem pessoa (H3 aceita). */
  partyId?: string;
  defaultRequesterName?: string;
  onCancel: () => void;
  onRegistered?: (request: SubjectRequest) => void;
}

interface FormErrors {
  requesterName?: string;
  type?: string;
}

/**
 * F2-H4 — registrar um pedido do titular (LGPD art. 18). Mostra o protocolo e o prazo de 15 dias
 * que o servidor devolve. Repetir o envio depois de uma falha leva a mesma chave de idempotência:
 * o servidor devolve o mesmo pedido em vez de abrir outro.
 */
export function SubjectRequestForm({ partyId, defaultRequesterName = "", onCancel, onRegistered }: SubjectRequestFormProps) {
  const companyZone = useCompanyZone();
  const baseId = useId();
  const ids = { name: `${baseId}-nome`, type: `${baseId}-tipo`, channel: `${baseId}-canal`, details: `${baseId}-detalhes` };
  const [requesterName, setRequesterName] = useState(defaultRequesterName);
  const [type, setType] = useState<SubjectRequestType | "">("");
  const [channel, setChannel] = useState<SubjectRequestChannel>("email");
  const [details, setDetails] = useState("");
  const [errors, setErrors] = useState<FormErrors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [registered, setRegistered] = useState<SubjectRequest | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const typeRef = useRef<HTMLSelectElement>(null);
  const keeper = useMemo(() => createIdempotencyKeeper("lgpd"), []);
  const open = useOpenSubjectRequest();

  if (registered) {
    return (
      <div className="space-y-3">
        <div role="status" className="flex gap-2 rounded-md border border-border bg-muted p-3 text-sm text-foreground">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
          <div className="space-y-1">
            <p className="font-medium">Pedido registrado: protocolo {registered.protocol}.</p>
            <p>Prazo de resposta ao titular: {formatDateBR(registered.dueAt, companyZone)} (15 dias). Informe o protocolo a quem pediu.</p>
          </div>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>Fechar</Button>
      </div>
    );
  }

  const submit = () => {
    if (open.isPending) return;
    const found: FormErrors = {};
    if (!requesterName.trim()) found.requesterName = "Escreva quem fez o pedido.";
    if (!type) found.type = "Escolha o tipo de pedido.";
    setErrors(found);
    if (found.requesterName) { nameRef.current?.focus(); return; }
    if (found.type || !type) { typeRef.current?.focus(); return; }
    setServerError(null);
    const fields = { requesterName: requesterName.trim(), channel, type, details: details.trim(), ...(partyId ? { partyId } : {}) };
    open.mutate(
      { ...fields, idempotencyKey: keeper.keyFor(JSON.stringify(fields)) },
      {
        onSuccess: (request) => {
          keeper.reset();
          setRegistered(request);
          onRegistered?.(request);
        },
        onError: (failure) => setServerError(privacyErrorMessage(failure, "Não foi possível registrar agora. Tente de novo em instantes.")),
      },
    );
  };

  return (
    <form
      noValidate
      className="space-y-3"
      onSubmit={(event) => { event.preventDefault(); submit(); }}
    >
      <Field label="Quem pediu" id={ids.name}>
        <Input
          ref={nameRef}
          value={requesterName}
          maxLength={200}
          autoComplete="off"
          aria-invalid={errors.requesterName ? true : undefined}
          aria-describedby={errors.requesterName ? `${ids.name}-erro` : undefined}
          onChange={(event) => { setRequesterName(event.target.value); setErrors((current) => ({ ...current, requesterName: undefined })); }}
        />
      </Field>
      <FieldError id={`${ids.name}-erro`} message={errors.requesterName} />

      <Field label="Tipo de pedido" id={ids.type}>
        <NativeSelect
          ref={typeRef}
          value={type}
          aria-invalid={errors.type ? true : undefined}
          aria-describedby={errors.type ? `${ids.type}-erro` : undefined}
          onChange={(event) => { setType(event.target.value as SubjectRequestType | ""); setErrors((current) => ({ ...current, type: undefined })); }}
        >
          <option value="">Escolha…</option>
          {SUBJECT_REQUEST_TYPES.map((value) => <option key={value} value={value}>{TYPE_LABELS[value]}</option>)}
        </NativeSelect>
      </Field>
      <FieldError id={`${ids.type}-erro`} message={errors.type} />

      <Field label="Canal" id={ids.channel}>
        <NativeSelect value={channel} onChange={(event) => setChannel(event.target.value as SubjectRequestChannel)}>
          {SUBJECT_REQUEST_CHANNELS.map((value) => <option key={value} value={value}>{CHANNEL_LABELS[value]}</option>)}
        </NativeSelect>
      </Field>

      <Field label="Detalhes (opcional)" id={ids.details}>
        <Textarea rows={3} maxLength={5000} value={details} onChange={(event) => setDetails(event.target.value)} />
      </Field>

      <p className="text-xs text-muted-foreground">O prazo de resposta é de 15 dias a partir de hoje (LGPD art. 19).</p>

      {serverError ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-foreground">{serverError}</p> : null}

      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={open.isPending}>{open.isPending ? "Registrando…" : "Registrar"}</Button>
        <Button type="button" size="sm" variant="outline" onClick={onCancel} disabled={open.isPending}>Cancelar</Button>
      </div>
    </form>
  );
}
