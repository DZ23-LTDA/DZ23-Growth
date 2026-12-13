import { Loader2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { transportErrorInfo, type Driver, type TransportErrorInfo } from "../../transport/api";
import { useDrivers, useSaveDriver } from "../../transport/hooks";
import { TransportProblemAlert } from "../../transport/shared";
import { ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote } from "../shared";
import { FIELD_ERROR } from "../text";

/**
 * F4-M8a — condutores do MDF-e. O CPF é dado pessoal (LGPD): vai ao servidor uma vez, no cadastro; o campo é esvaziado antes do
 * envio terminar e o servidor só devolve o CPF mascarado (`***.456.789-**`). O número não é estado do React nem fica no cache.
 */
export function DriversSection() {
  const { can } = useAccess();
  const canEdit = can("fiscal_setup", "edit");
  const drivers = useDrivers();
  const items = drivers.data ?? [];

  return (
    <SettingsSection id="condutores" title="Condutores" description="Quem dirige o veículo do MDF-e. O CPF é dado pessoal: depois de salvo, só aparece mascarado.">
      {drivers.isPending ? <SectionLoading title="Carregando os condutores…" /> : null}
      {drivers.isError ? <SectionProblem error={drivers.error} onRetry={() => void drivers.refetch()} /> : null}
      {drivers.isSuccess ? (
        <>
          {items.length === 0 ? (
            <div className="space-y-1 text-sm">
              <p className="font-medium">Nenhum condutor cadastrado</p>
              <p className="text-muted-foreground">O MDF-e rodoviário precisa de pelo menos um condutor. Cadastre abaixo.</p>
            </div>
          ) : (
            <ul aria-label="Condutores" className="divide-y divide-border rounded-md border border-border">
              {items.map((driver) => <DriverItem key={driver.id} driver={driver} canEdit={canEdit} />)}
            </ul>
          )}
          {canEdit ? <DriverForm /> : <ReadOnlyNote>Só quem pode editar as configurações fiscais cadastra e desativa condutores.</ReadOnlyNote>}
        </>
      ) : null}
    </SettingsSection>
  );
}

function DriverItem({ driver, canEdit }: { driver: Driver; canEdit: boolean }) {
  const save = useSaveDriver();
  const [keeper] = useState(() => createIdempotencyKeeper("condutor"));
  const [problem, setProblem] = useState<TransportErrorInfo | null>(null);
  const toggle = async () => {
    setProblem(null);
    try {
      await save.mutateAsync({ id: driver.id, body: { active: !driver.active, expectedRowVersion: driver.rowVersion, idempotencyKey: keeper.keyFor(`${driver.id}:${driver.rowVersion}:${!driver.active}`) } });
      keeper.reset();
    } catch (error) {
      setProblem(transportErrorInfo(error));
    }
  };
  return (
    <li className="space-y-2 p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="break-words font-medium">{driver.name}</span>
          <span className="ml-2 tabular-nums text-muted-foreground">{driver.cpfMasked}</span>
          {driver.active ? null : <span className="ml-2 text-xs text-muted-foreground">Inativo</span>}
        </div>
        {canEdit ? (
          <Button type="button" size="sm" variant="outline" disabled={save.isPending} aria-label={`${driver.active ? "Desativar" : "Ativar"} ${driver.name}`} onClick={() => void toggle()}>
            {driver.active ? "Desativar" : "Ativar"}
          </Button>
        ) : null}
      </div>
      {problem ? <TransportProblemAlert info={problem} /> : null}
    </li>
  );
}

function DriverForm() {
  const save = useSaveDriver();
  const [keeper] = useState(() => createIdempotencyKeeper("condutor"));
  const cpfRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  const [name, setName] = useState("");
  const [errors, setErrors] = useState<{ name?: string; cpf?: string }>({});
  const [problem, setProblem] = useState<TransportErrorInfo | null>(null);
  const [savedName, setSavedName] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const cpf = cpfRef.current?.value.replace(/\D/gu, "") ?? "";
    const next: typeof errors = {};
    if (name.trim().length < 2) next.name = "Informe o nome do condutor (de 2 a 60 letras).";
    if (cpf.length !== 11) next.cpf = "O CPF tem 11 dígitos.";
    setErrors(next);
    setSavedName(null);
    if (next.name || next.cpf) return;
    // O CPF vai numa variável local e o campo é esvaziado antes de o envio terminar.
    if (cpfRef.current) cpfRef.current.value = "";
    busyRef.current = true;
    setProblem(null);
    try {
      await save.mutateAsync({ body: { name: name.trim(), cpf, idempotencyKey: keeper.keyFor(`${name.trim()}:${cpf}`) } });
      keeper.reset();
      setSavedName(name.trim());
      setName("");
    } catch (error) {
      setProblem(transportErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} noValidate aria-label="Cadastrar condutor" className="space-y-3 border-t border-border pt-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Field label="Nome do condutor"><Input value={name} maxLength={60} autoComplete="off" onChange={(event) => setName(event.target.value)} aria-invalid={errors.name ? true : undefined} /></Field>
          {errors.name ? <p className={FIELD_ERROR}>{errors.name}</p> : null}
        </div>
        <div className="space-y-1">
          <Field label="CPF do condutor"><Input ref={cpfRef} inputMode="numeric" maxLength={14} autoComplete="off" spellCheck={false} aria-invalid={errors.cpf ? true : undefined} /></Field>
          {errors.cpf ? <p className={FIELD_ERROR}>{errors.cpf}</p> : null}
        </div>
      </div>
      {problem ? <TransportProblemAlert info={problem} /> : null}
      {savedName ? <SuccessNote>Condutor {savedName} cadastrado. O CPF não aparece mais na tela.</SuccessNote> : null}
      <Button type="submit" disabled={save.isPending} aria-busy={save.isPending}>
        {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Cadastrar condutor
      </Button>
    </form>
  );
}
