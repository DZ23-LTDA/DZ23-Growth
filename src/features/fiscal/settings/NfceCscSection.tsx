import { Loader2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";

import { fiscalErrorInfo } from "../api";

import { saveNfceCsc } from "./api";
import { useCertificateView, useRefreshFiscalSetup } from "./hooks";
import { ProblemNote, ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote, type SectionEstablishment } from "./shared";
import { FIELD_ERROR, dateOnly } from "./text";

interface FieldErrors {
  cscId?: string;
  csc?: string;
}

/**
 * F4-I5 — CSC da NFC-e: campo SÓ DE ESCRITA. O código sai do campo para o servidor e o campo é esvaziado; o servidor nunca o
 * devolve e a tela só mostra "configurado" e o identificador público. O código não é estado do React nem `useMutation`
 * (que o guardaria no cache de envios).
 */
export function NfceCscSection({ establishment }: { establishment: SectionEstablishment }) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canEdit = can("fiscal_setup", "edit");
  const status = useCertificateView(establishment.id);

  return (
    <SettingsSection id="csc-nfce" title="CSC da NFC-e" description="Código de segurança do contribuinte, exigido pela SEFAZ para emitir a NFC-e. É uma senha: depois de salvo, o código não volta para a tela.">
      {status.isPending ? <SectionLoading title="Carregando o CSC…" /> : null}
      {status.isError ? <SectionProblem error={status.error} onRetry={() => void status.refetch()} /> : null}
      {status.data ? (
        <>
          {status.data.nfceCsc ? (
            <p className="text-sm">CSC configurado (identificador {status.data.nfceCsc.cscId}), atualizado em {dateOnly(status.data.nfceCsc.updatedAt, companyZone)}.</p>
          ) : (
            <p className="text-sm">CSC ainda não configurado para {establishment.name}.</p>
          )}
          {canEdit ? <CscForm establishmentId={establishment.id} replacing={status.data.nfceCsc !== null} /> : <ReadOnlyNote>Só quem pode editar as configurações fiscais grava o CSC.</ReadOnlyNote>}
        </>
      ) : null}
    </SettingsSection>
  );
}

function CscForm({ establishmentId, replacing }: { establishmentId: string; replacing: boolean }) {
  const refresh = useRefreshFiscalSetup();
  const cscRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  const nonceRef = useRef(0);
  const [cscId, setCscId] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [problem, setProblem] = useState<{ message: string; nonce: number } | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const code = cscRef.current?.value.trim() ?? "";
    const next: FieldErrors = {};
    if (!/^\d{1,6}$/u.test(cscId.trim())) next.cscId = "Use só números, até 6 dígitos.";
    if (!/^[A-Za-z0-9]{16,36}$/u.test(code)) next.csc = "O código tem de 16 a 36 letras e números.";
    setErrors(next);
    setSavedId(null);
    if (next.cscId || next.csc) return;
    // O código vai numa variável local e o campo é esvaziado antes de o envio terminar.
    if (cscRef.current) cscRef.current.value = "";
    busyRef.current = true;
    setProblem(null);
    setPending(true);
    try {
      const saved = await saveNfceCsc({ establishmentId, cscId: cscId.trim(), csc: code });
      setSavedId(saved.cscId);
      setCscId("");
      refresh();
    } catch (error) {
      nonceRef.current += 1;
      setProblem({ message: fiscalErrorInfo(error).message, nonce: nonceRef.current });
    } finally {
      busyRef.current = false;
      setPending(false);
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} noValidate aria-label={replacing ? "Trocar o CSC" : "Gravar o CSC"} className="space-y-3 border-t border-border pt-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Field label="Identificador do CSC">
            <Input value={cscId} inputMode="numeric" maxLength={6} autoComplete="off" onChange={(event) => setCscId(event.target.value)} aria-invalid={errors.cscId ? true : undefined} aria-describedby={errors.cscId ? "csc-id-erro" : undefined} />
          </Field>
          {errors.cscId ? <p id="csc-id-erro" className={FIELD_ERROR}>{errors.cscId}</p> : null}
        </div>
        <div className="space-y-1">
          <Field label="Código CSC">
            <Input ref={cscRef} type="password" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={36} aria-invalid={errors.csc ? true : undefined} aria-describedby={errors.csc ? "csc-codigo-erro" : undefined} />
          </Field>
          {errors.csc ? <p id="csc-codigo-erro" className={FIELD_ERROR}>{errors.csc}</p> : null}
        </div>
      </div>
      {problem ? <ProblemNote focusKey={problem.nonce}>{problem.message}</ProblemNote> : null}
      {savedId ? <SuccessNote>CSC salvo (identificador {savedId}). O código não aparece mais na tela.</SuccessNote> : null}
      <Button type="submit" disabled={pending} aria-busy={pending}>
        {pending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Salvar CSC
      </Button>
    </form>
  );
}
