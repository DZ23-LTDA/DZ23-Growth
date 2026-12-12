import { Loader2, Pencil, Plus } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { fiscalErrorInfo } from "../api";
import { cnpjText } from "../reforma/format";

import type { EstablishmentInput, SettingsEstablishment } from "./api";
import { useCreateEstablishment, useSettingsEstablishments, useUpdateEstablishment } from "./hooks";
import { ProblemNote, SectionLoading, SectionProblem, SettingsSection } from "./shared";
import { FIELD_ERROR } from "./text";

const UFS = ["AC", "AL", "AM", "AP", "BA", "CE", "DF", "ES", "GO", "MA", "MG", "MS", "MT", "PA", "PB", "PE", "PI", "PR", "RJ", "RN", "RO", "RR", "RS", "SC", "SE", "SP", "TO"] as const;

/** O que o servidor chama de "dado fiscal que falta", em palavras da pessoa. */
const MISSING_LABEL: Record<string, string> = {
  cityIbge: "município (IBGE)",
  uf: "UF",
  street: "rua",
  number: "número",
  district: "bairro",
  postalCode: "CEP",
};

const LIST = new Intl.ListFormat("pt-BR", { style: "long", type: "conjunction" });

function missingText(missing: readonly string[]): string {
  const labels = missing.map((field) => MISSING_LABEL[field] ?? field);
  const text = LIST.format(labels);
  return text;
}

/**
 * F4-I5 (A3) — matriz e filiais: o cadastro fiscal de cada estabelecimento (CNPJ, inscrições, município, endereço). A lista diz
 * o que falta para emitir; cadastrar e editar exigem `fiscal_setup.editar`. O CNPJ trava no servidor depois da primeira nota.
 */
export function EstablishmentsSection() {
  const { can } = useAccess();
  const canEdit = can("fiscal_setup", "edit");
  const establishments = useSettingsEstablishments();
  const [dialog, setDialog] = useState<{ mode: "create" } | { mode: "edit"; establishment: SettingsEstablishment } | null>(null);
  const list = establishments.data ?? [];
  const hasHeadOffice = list.some((item) => item.isHeadOffice);

  return (
    <SettingsSection id="estabelecimentos" title="Estabelecimentos" description="Matriz e filiais que emitem notas. Cada nota sai pelo CNPJ e pela inscrição do estabelecimento escolhido.">
      {establishments.isPending ? <SectionLoading title="Carregando os estabelecimentos…" /> : null}
      {establishments.isError ? <SectionProblem error={establishments.error} onRetry={() => void establishments.refetch()} /> : null}
      {establishments.data ? (
        <>
          {list.length === 0 ? (
            <p className="text-sm">Nenhum estabelecimento cadastrado. Comece pela matriz: o CNPJ, a inscrição estadual e o endereço da empresa.</p>
          ) : (
            <ul aria-label="Estabelecimentos da empresa" className="space-y-2">
              {list.map((item) => (
                <li key={item.id} className="flex flex-wrap items-start justify-between gap-3 rounded-md border border-border p-3 text-sm">
                  <div className="min-w-0 space-y-1">
                    <p className="font-medium">
                      {item.name}
                      <span className="ml-2 rounded-full border border-border px-2 py-0.5 text-xs font-normal">{item.isHeadOffice ? "Matriz" : "Filial"}</span>
                      {item.active ? null : <span className="ml-2 rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-xs font-normal">Inativo</span>}
                    </p>
                    <p className="text-muted-foreground">
                      {cnpjText(item.cnpj)}
                      {item.stateRegistration ? ` · IE ${item.stateRegistration}${item.stateRegistrationUf ? ` (${item.stateRegistrationUf})` : ""}` : " · sem inscrição estadual"}
                      {item.uf ? ` · ${item.uf}` : ""}
                    </p>
                    {item.missingFiscalData.length > 0 ? (
                      <p className="font-medium text-warning">Falta informar: {missingText(item.missingFiscalData)}.</p>
                    ) : (
                      <p className="font-medium text-success">Cadastro completo para emitir</p>
                    )}
                  </div>
                  {canEdit ? (
                    <Button type="button" size="sm" variant="outline" aria-label={`Editar ${item.name}`} onClick={() => setDialog({ mode: "edit", establishment: item })}>
                      <Pencil className="mr-1.5 size-4" aria-hidden="true" />
                      Editar
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {canEdit ? (
            <Button type="button" variant="outline" onClick={() => setDialog({ mode: "create" })}>
              <Plus className="mr-1.5 size-4" aria-hidden="true" />
              Cadastrar estabelecimento
            </Button>
          ) : null}
        </>
      ) : null}
      {dialog ? <EstablishmentDialog target={dialog} hasHeadOffice={hasHeadOffice} onClose={() => setDialog(null)} /> : null}
    </SettingsSection>
  );
}

interface FormValues {
  name: string;
  cnpj: string;
  isHeadOffice: boolean;
  stateRegistration: string;
  municipalRegistration: string;
  uf: string;
  cityIbge: string;
  street: string;
  number: string;
  district: string;
  postalCode: string;
  complement: string;
}

type Errors = Partial<Record<keyof FormValues, string>>;

const digits = (value: string): string => value.replace(/\D/gu, "");
const orNull = (value: string): string | null => (value.trim() === "" ? null : value.trim());

function initial(establishment: SettingsEstablishment | null, hasHeadOffice: boolean): FormValues {
  return {
    name: establishment?.name ?? "",
    cnpj: establishment?.cnpj ?? "",
    isHeadOffice: establishment ? establishment.isHeadOffice : !hasHeadOffice,
    stateRegistration: establishment?.stateRegistration ?? "",
    municipalRegistration: establishment?.municipalRegistration ?? "",
    uf: establishment?.uf ?? "",
    cityIbge: establishment?.cityIbge ?? "",
    street: establishment?.address?.street ?? "",
    number: establishment?.address?.number ?? "",
    district: establishment?.address?.district ?? "",
    postalCode: establishment?.address?.postalCode ?? "",
    complement: establishment?.address?.complement ?? "",
  };
}

function validate(values: FormValues): Errors {
  const errors: Errors = {};
  if (values.name.trim() === "") errors.name = "Informe o nome do estabelecimento.";
  // CNPJ alfanumérico: só tira a máscara; o servidor confere o dígito verificador.
  if (values.cnpj.replace(/[.\-/\s]/gu, "").length !== 14) errors.cnpj = "O CNPJ tem 14 dígitos.";
  if (values.uf === "") errors.uf = "Escolha a UF.";
  if (digits(values.cityIbge).length !== 7) errors.cityIbge = "O município tem 7 dígitos (código IBGE).";
  if (values.street.trim() === "") errors.street = "Informe a rua.";
  if (values.number.trim() === "") errors.number = "Informe o número (ou S/N).";
  if (values.district.trim() === "") errors.district = "Informe o bairro.";
  if (digits(values.postalCode).length !== 8) errors.postalCode = "O CEP tem 8 dígitos.";
  return errors;
}

const normalizedCnpj = (value: string): string => value.replace(/[.\-/\s]/gu, "").toUpperCase();

function EstablishmentDialog({ target, hasHeadOffice, onClose }: { target: { mode: "create" } | { mode: "edit"; establishment: SettingsEstablishment }; hasHeadOffice: boolean; onClose: () => void }) {
  const original = target.mode === "edit" ? target.establishment : null;
  const create = useCreateEstablishment();
  const update = useUpdateEstablishment();
  const [keeper] = useState(() => createIdempotencyKeeper("estabelecimento"));
  const busyRef = useRef(false);
  const nonceRef = useRef(0);
  const [values, setValues] = useState<FormValues>(() => initial(original, hasHeadOffice));
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<{ message: string; nonce: number } | null>(null);
  const patch = (next: Partial<FormValues>) => setValues((current) => ({ ...current, ...next }));
  const title = original ? `Editar ${original.name}` : "Cadastrar estabelecimento";
  const pending = create.isPending || update.isPending;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const found = validate(values);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    const address = { street: values.street.trim(), number: values.number.trim(), district: values.district.trim(), postalCode: digits(values.postalCode), ...(orNull(values.complement) ? { complement: values.complement.trim() } : {}) };
    busyRef.current = true;
    setProblem(null);
    try {
      if (original) {
        const changes: Partial<EstablishmentInput> = {};
        if (values.name.trim() !== original.name) changes.name = values.name.trim();
        if (normalizedCnpj(values.cnpj) !== original.cnpj) changes.cnpj = normalizedCnpj(values.cnpj);
        if (orNull(values.stateRegistration) !== original.stateRegistration) changes.stateRegistration = orNull(values.stateRegistration);
        if (orNull(values.municipalRegistration) !== original.municipalRegistration) changes.municipalRegistration = orNull(values.municipalRegistration);
        if (values.uf !== (original.uf ?? "")) changes.uf = values.uf;
        if (digits(values.cityIbge) !== (original.cityIbge ?? "")) changes.cityIbge = digits(values.cityIbge);
        const before = original.address;
        if (!before || before.street !== address.street || before.number !== address.number || before.district !== address.district || before.postalCode !== address.postalCode || (before.complement ?? "") !== values.complement.trim()) changes.address = address;
        if (Object.keys(changes).length === 0) {
          onClose();
          return;
        }
        await update.mutateAsync({ id: original.id, data: changes });
      } else {
        const data: EstablishmentInput = {
          name: values.name.trim(),
          cnpj: normalizedCnpj(values.cnpj),
          isHeadOffice: values.isHeadOffice,
          stateRegistration: orNull(values.stateRegistration),
          stateRegistrationUf: values.uf,
          municipalRegistration: orNull(values.municipalRegistration),
          cityIbge: digits(values.cityIbge),
          uf: values.uf,
          address,
        };
        await create.mutateAsync({ data, idempotencyKey: keeper.keyFor(JSON.stringify(data)) });
        keeper.reset();
      }
      onClose();
    } catch (error) {
      nonceRef.current += 1;
      setProblem({ message: fiscalErrorInfo(error).message, nonce: nonceRef.current });
    } finally {
      busyRef.current = false;
    }
  };

  const textField = (key: keyof FormValues & string, label: string, extra: { max?: number; inputMode?: "numeric"; hint?: string } = {}) => {
    const error = errors[key as keyof FormValues];
    return (
      <div className="space-y-1">
        <Field label={label}>
          <Input value={String(values[key as keyof FormValues])} maxLength={extra.max} inputMode={extra.inputMode} autoComplete="off" onChange={(event) => patch({ [key]: event.target.value })} aria-invalid={error ? true : undefined} aria-describedby={error ? `estab-${key}-erro` : undefined} />
        </Field>
        {error ? <p id={`estab-${key}-erro`} className={FIELD_ERROR}>{error}</p> : extra.hint ? <p className="text-xs text-muted-foreground">{extra.hint}</p> : null}
      </div>
    );
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>Os dados saem na nota. O CNPJ não muda depois da primeira nota emitida pelo estabelecimento.</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} noValidate aria-label={title} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            {textField("name", "Nome do estabelecimento", { max: 300 })}
            {textField("cnpj", "CNPJ", { max: 32, hint: "Com ou sem pontos e traço." })}
            {textField("stateRegistration", "Inscrição estadual (ou ISENTO)", { max: 40 })}
            {textField("municipalRegistration", "Inscrição municipal (se houver)", { max: 60 })}
          </div>
          <div className="flex items-start gap-2">
            <Checkbox id="estab-matriz" checked={values.isHeadOffice} aria-describedby="estab-matriz-dica" disabled className="mt-0.5" />
            <Label htmlFor="estab-matriz" className="font-normal">É a matriz da empresa</Label>
            <span id="estab-matriz-dica" className="text-xs text-muted-foreground">A primeira unidade da empresa é a matriz; as seguintes são filiais.</span>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Field label="UF">
                <NativeSelect value={values.uf} onChange={(event) => patch({ uf: event.target.value })} aria-invalid={errors.uf ? true : undefined} aria-describedby={errors.uf ? "estab-uf-erro" : undefined}>
                  <option value="">Escolha a UF</option>
                  {UFS.map((uf) => <option key={uf} value={uf}>{uf}</option>)}
                </NativeSelect>
              </Field>
              {errors.uf ? <p id="estab-uf-erro" className={FIELD_ERROR}>{errors.uf}</p> : null}
            </div>
            {textField("cityIbge", "Município (código IBGE, 7 dígitos)", { max: 7, inputMode: "numeric" })}
            {textField("street", "Rua", { max: 300 })}
            {textField("number", "Número", { max: 60 })}
            {textField("district", "Bairro", { max: 300 })}
            {textField("postalCode", "CEP", { max: 9, inputMode: "numeric" })}
            {textField("complement", "Complemento (se houver)", { max: 300 })}
          </div>
          {problem ? <ProblemNote focusKey={problem.nonce}>{problem.message}</ProblemNote> : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
            <Button type="submit" disabled={pending} aria-busy={pending}>
              {pending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              Salvar estabelecimento
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
