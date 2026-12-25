import { Loader2, Plus } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RestrictedField, RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { FiscalCodeField } from "@/features/catalog/FiscalCodeField";
import { NativeSelect } from "@/features/catalog/fields";
import { useContracts, usePartyNames } from "@/features/sales/hooks";
import type { ContractSummary } from "@/features/sales/api";

import { normalizeFiscalCode } from "../../../../../backend/shared/src/fiscal-codes";

import { cadastroErrorInfo, NFCOM_SERVICE_TYPES, NFCOM_SUBSCRIBER_TYPES, type CadastroErrorInfo, type NfcomSubscriber } from "../../telecom/api";
import { useNfcomSubscribers, useSaveNfcomSubscriber } from "../../telecom/hooks";
import { TransportProblemAlert } from "../../transport/shared";
import { UFS } from "../../transport/labels";
import { ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote } from "../shared";
import { FIELD_ERROR } from "../text";

const labelOf = (table: ReadonlyArray<readonly [string, string]>, code: string) => table.find(([item]) => item === code)?.[1] ?? code;

type Errors = Partial<Record<"contract" | "code" | "city" | "terminal", string>>;

/**
 * F4-M8b — assinante da NFCom de cada contrato (código, tipo de assinante, tipo de serviço, município da instalação e terminal
 * principal). O servidor confere o leiaute (MOC NFCom 1.00a Anexo I) e a versão; o 409 recarrega o cadastro e avisa.
 */
export function NfcomSubscribersSection() {
  const { can } = useAccess();
  const canEdit = can("fiscal_setup", "edit");
  const subscribers = useNfcomSubscribers();
  const canContracts = can("contracts");
  const contracts = useContracts({}, { enabled: canContracts });
  const items = contracts.data ?? [];
  const names = usePartyNames(can("customers") || can("suppliers") ? items.map((contract) => contract.partyId) : []);
  const [editing, setEditing] = useState<{ subscriber: NfcomSubscriber | null } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [problem, setProblem] = useState<CadastroErrorInfo | null>(null);
  const contractName = (id: string) => {
    const contract = items.find((item) => item.id === id);
    return contract ? `Contrato nº ${contract.number}${names.get(contract.partyId) ? ` · ${names.get(contract.partyId)}` : ""}` : "Contrato";
  };

  return (
    <SettingsSection id="assinantes-nfcom" title="NFCom — assinantes dos contratos" description="Quem recebe a NFCom de cada contrato: código do assinante, tipos e o município onde o serviço é prestado.">
      {subscribers.isPending ? <SectionLoading title="Carregando os assinantes…" /> : null}
      {subscribers.isError ? <SectionProblem error={subscribers.error} onRetry={() => void subscribers.refetch()} /> : null}
      {subscribers.isSuccess ? (
        <>
          {(subscribers.data ?? []).length === 0 ? (
            <div className="space-y-1 text-sm">
              <p className="font-medium">Nenhum assinante cadastrado</p>
              <p className="text-muted-foreground">A NFCom do ciclo precisa do assinante do contrato. Cadastre abaixo.</p>
            </div>
          ) : (
            <ul aria-label="Assinantes" className="divide-y divide-border rounded-md border border-border">
              {(subscribers.data ?? []).map((subscriber) => (
                <li key={subscriber.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                  <div className="min-w-0">
                    <p className="break-words font-medium">{contractName(subscriber.contractId)}</p>
                    <p className="text-muted-foreground">
                      {subscriber.subscriberCode} · {labelOf(NFCOM_SUBSCRIBER_TYPES, subscriber.subscriberType)} · {labelOf(NFCOM_SERVICE_TYPES, subscriber.serviceType)}
                    </p>
                  </div>
                  {canEdit ? (
                    <Button type="button" size="sm" variant="outline" aria-label={`Editar o assinante de ${contractName(subscriber.contractId)}`} onClick={() => { setSaved(null); setProblem(null); setEditing({ subscriber }); }}>
                      Editar assinante
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {problem ? <TransportProblemAlert info={problem}>{problem.versionConflict ? <p className="text-foreground">Lemos o cadastro de novo. Abra o assinante outra vez, confira e repita a alteração.</p> : null}</TransportProblemAlert> : null}
          {saved ? <SuccessNote>{saved}</SuccessNote> : null}
          {canContracts ? null : <RestrictedNote what="você não vê os contratos, então os assinantes aparecem sem o contrato e não dá para cadastrar um novo" />}
          {canEdit ? (
            // FIX-O9 (15): os contratos são a base do cadastro — carregando, o formulário espera; falhou, o aviso traz Tentar de novo.
            editing && canContracts && contracts.isPending ? <SectionLoading title="Carregando os contratos…" />
            : editing && contracts.isError ? <SectionProblem error={contracts.error} onRetry={() => void contracts.refetch()} />
            : editing ? (
              <SubscriberForm
                key={`${editing.subscriber?.contractId ?? "novo"}:${editing.subscriber?.rowVersion ?? 0}`}
                subscriber={editing.subscriber}
                contracts={items}
                canContracts={canContracts}
                taken={new Set((subscribers.data ?? []).map((item) => item.contractId))}
                contractName={contractName}
                onCancel={() => setEditing(null)}
                onSaved={(message) => { setEditing(null); setSaved(message); setProblem(null); }}
                onProblem={(info) => { setEditing(null); setSaved(null); setProblem(info); }}
              />
            ) : !canContracts ? null : <Button type="button" onClick={() => { setSaved(null); setProblem(null); setEditing({ subscriber: null }); }}><Plus aria-hidden="true" />Cadastrar assinante</Button>
          ) : <ReadOnlyNote>Só quem pode editar as configurações fiscais cadastra o assinante da NFCom.</ReadOnlyNote>}
        </>
      ) : null}
    </SettingsSection>
  );
}

interface FormProps {
  subscriber: NfcomSubscriber | null;
  contracts: ContractSummary[];
  canContracts: boolean;
  taken: ReadonlySet<string>;
  contractName: (id: string) => string;
  onCancel: () => void;
  onSaved: (message: string) => void;
  onProblem: (info: CadastroErrorInfo) => void;
}

function SubscriberForm({ subscriber, contracts, canContracts, taken, contractName, onCancel, onSaved, onProblem }: FormProps) {
  const save = useSaveNfcomSubscriber();
  const busyRef = useRef(false);
  const [contractId, setContractId] = useState(subscriber?.contractId ?? "");
  const [code, setCode] = useState(subscriber?.subscriberCode ?? "");
  const [type, setType] = useState(subscriber?.subscriberType ?? "1");
  const [service, setService] = useState(subscriber?.serviceType ?? "4");
  const [city, setCity] = useState(subscriber?.serviceAddressCityIbge ?? "");
  const [terminal, setTerminal] = useState(subscriber?.mainTerminal ?? "");
  const [terminalUf, setTerminalUf] = useState(subscriber?.mainTerminalUf ?? "");
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<CadastroErrorInfo | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const next: Errors = {};
    const ibge = normalizeFiscalCode("ibge_municipio", city.trim());
    if (!contractId) next.contract = "Escolha o contrato.";
    if (code.trim() === "" || code.trim().length > 15) next.code = "O código do assinante tem de 1 a 15 caracteres.";
    if (ibge === null) next.city = "Informe o município da instalação (código IBGE de 7 dígitos).";
    if (terminal.trim() !== "" && !/^\d{7,12}$/u.test(terminal.trim())) next.terminal = "O terminal principal tem de 7 a 12 dígitos.";
    setErrors(next);
    if (Object.keys(next).length > 0 || ibge === null) return;
    setProblem(null);
    busyRef.current = true;
    try {
      await save.mutateAsync({
        contractId,
        body: {
          subscriberCode: code.trim(),
          subscriberType: type,
          serviceType: service,
          serviceAddressCityIbge: ibge,
          ...(terminal.trim() ? { mainTerminal: terminal.trim(), mainTerminalUf: terminalUf || null } : {}),
          ...(subscriber ? { expectedRowVersion: subscriber.rowVersion } : {}),
        },
      });
      onSaved(`Assinante salvo: ${contractName(contractId)}.`);
    } catch (failure) {
      const info = cadastroErrorInfo(failure);
      if (info.versionConflict) onProblem(info);
      else setProblem(info);
    } finally {
      busyRef.current = false;
    }
  };

  const available = contracts.filter((contract) => contract.id === subscriber?.contractId || !taken.has(contract.id));

  return (
    <form onSubmit={(event) => void submit(event)} noValidate aria-label="Assinante da NFCom" className="space-y-3 border-t border-border pt-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          {canContracts ? <Field label="Contrato do assinante">
            <NativeSelect value={contractId} disabled={subscriber !== null} onChange={(event) => setContractId(event.target.value)} aria-invalid={errors.contract ? true : undefined}>
              <option value="">Escolha o contrato</option>
              {available.map((contract) => <option key={contract.id} value={contract.id}>{contractName(contract.id)}</option>)}
            </NativeSelect>
          </Field> : <RestrictedField label="Contrato do assinante" what="você não vê os contratos; o contrato já gravado continua" />}
          {errors.contract ? <p className={FIELD_ERROR}>{errors.contract}</p> : null}
        </div>
        <div className="space-y-1">
          <Field label="Código do assinante"><Input value={code} maxLength={15} autoComplete="off" onChange={(event) => setCode(event.target.value)} aria-invalid={errors.code ? true : undefined} /></Field>
          {errors.code ? <p className={FIELD_ERROR}>{errors.code}</p> : null}
        </div>
        <Field label="Tipo de assinante">
          <NativeSelect value={type} onChange={(event) => setType(event.target.value)}>
            {NFCOM_SUBSCRIBER_TYPES.map(([item, label]) => <option key={item} value={item}>{label}</option>)}
          </NativeSelect>
        </Field>
        <Field label="Tipo de serviço">
          <NativeSelect value={service} onChange={(event) => setService(event.target.value)}>
            {NFCOM_SERVICE_TYPES.map(([item, label]) => <option key={item} value={item}>{label}</option>)}
          </NativeSelect>
        </Field>
        <FiscalCodeField type="ibge_municipio" label="Município da instalação do serviço (IBGE)" value={city} onChange={setCity} {...(errors.city ? { error: errors.city } : {})} />
        <div className="space-y-1">
          <Field label="Terminal principal (opcional)"><Input inputMode="numeric" value={terminal} maxLength={12} onChange={(event) => setTerminal(event.target.value)} aria-invalid={errors.terminal ? true : undefined} /></Field>
          {errors.terminal ? <p className={FIELD_ERROR}>{errors.terminal}</p> : null}
        </div>
        <Field label="UF do terminal (opcional)">
          <NativeSelect value={terminalUf} onChange={(event) => setTerminalUf(event.target.value)}>
            <option value="">UF</option>
            {UFS.map((uf) => <option key={uf} value={uf}>{uf}</option>)}
          </NativeSelect>
        </Field>
      </div>
      {problem ? <TransportProblemAlert info={problem} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={save.isPending} aria-busy={save.isPending}>
          {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          Salvar assinante
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>Cancelar</Button>
      </div>
    </form>
  );
}
